import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { getServerAdapter, registerServerAdapter } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres conversation failure retry tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// A failed legacy turn of a conversation adapter (hermes_local here) is stamped
// `continue_conversation_v1` and still owns its environment lease until executeRun's
// cleanup. Its release must hand the task to a counted, gate-deferrable scheduled retry
// (upstream wake-queue `conversation_retry_requested`), not an immediate successor the
// claim gate cancels as `execution_reconciliation_required`, which the stranded sweep then
// turns into a false board reconciliation hold and a blocked card.
describeEmbeddedPostgres("legacy conversation turn failure retry", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const originalAdapter = getServerAdapter("hermes_local");

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-conversation-failure-retry-");
    db = createDb(tempDb.connectionString);
    await db.insert(authUsers).values({
      id: "responsible-user",
      name: "Fixture owner",
      email: "owner@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }, 20_000);

  afterAll(async () => {
    registerServerAdapter(originalAdapter);
    await tempDb?.cleanup();
  });

  it("schedules a bounded conversation retry instead of a gate-cancelled successor", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "HermesCoder",
      role: "engineer",
      status: "idle",
      adapterType: "hermes_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Continue the conversation after a failed turn",
      status: "in_progress",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });
    const execute = vi.fn(async () => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: "boom: the CLI exited",
    }));
    registerServerAdapter({ ...originalAdapter, execute });
    const heartbeat = heartbeatService(db);
    const issueStatuses = new Set<string>();
    const recordIssueStatus = async () => {
      const [row] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
      issueStatuses.add(row.status);
    };

    const first = await heartbeat.invoke(
      agentId,
      "on_demand",
      { issueId, taskId: issueId },
      "manual",
      { actorType: "user", actorId: "responsible-user" },
    );
    expect(first).not.toBeNull();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await recordIssueStatus();

    const source = await heartbeat.getRun(first!.id);
    expect(source).toMatchObject({ status: "failed", errorCode: "adapter_failed" });
    expect(source?.resultJson).toMatchObject({ conversationContinuation: "continue_conversation_v1" });
    const successors = await db.select().from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, first!.id)));
    expect(successors).toHaveLength(1);
    const [retry] = successors;
    expect(retry).toMatchObject({ status: "scheduled_retry", retryOfRunId: first!.id, scheduledRetryAttempt: 1 });
    expect(retry.resultJson).toMatchObject({ conversationContinuation: "continue_conversation_v1" });
    expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.errorCode, "execution_reconciliation_required"),
    ))).toEqual([]);

    // The stranded sweep and the unrecoverable-execution settle see a live execution path.
    await heartbeat.reconcileStrandedAssignedIssues();
    await settleUnrecoverableExecutions(db);
    await recordIssueStatus();

    // The lease was released by executeRun's cleanup; the due retry runs the next turn.
    await heartbeat.promoteDueScheduledRetries(retry.scheduledRetryAt!);
    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await recordIssueStatus();
    expect(execute).toHaveBeenCalledTimes(2);
    expect((await heartbeat.getRun(retry.id))?.status).toBe("failed");

    await heartbeat.reconcileStrandedAssignedIssues();
    await settleUnrecoverableExecutions(db);
    await recordIssueStatus();

    const actions = await db.select({ kind: issueRecoveryActions.kind }).from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(actions.map((action) => action.kind)).not.toContain("legacy_execution_requires_reconciliation");
    expect([...issueStatuses]).not.toContain("blocked");
  }, 60_000);
});
