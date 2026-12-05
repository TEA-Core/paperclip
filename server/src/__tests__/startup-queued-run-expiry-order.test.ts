import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companySkills,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";

/**
 * Service-level property the startup and periodic ordering in server/src/index.ts
 * protects: a claimable queued run older than the 24 h bound is started by the
 * recovery pass instead of being cancelled as `queued_run_expired`. The call
 * order itself — promoteDueScheduledRetries, then resumeQueuedRuns, then
 * expireStaleQueuedRuns at startup, and resumeQueuedRuns before
 * expireStaleQueuedRuns on the periodic tick — is asserted via
 * mock.invocationCallOrder in server-startup-feedback-export.test.ts
 * ("orders queued-run recovery before expiry at startup and on the periodic tick").
 * This test drives the same three service calls in that order and asserts the
 * consumer-visible property. The expire-first contrast — the same age bound
 * does cancel a never-started run when no resume ran — is covered by
 * heartbeat-queued-run-expiry.test.ts.
 */
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping startup queued-run expiry order tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const HOUR_MS = 60 * 60 * 1000;
// The documented queued-run age bound. Spelled out rather than imported so a
// change to the bound fails this test instead of moving the seed with it.
const QUEUED_RUN_BOUND_MS = 24 * HOUR_MS;

describeEmbeddedPostgres("startup queued-run expiry ordering", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-startup-expiry-order-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(issueRecoveryActions);
    await db.delete(issueComments);
    await db.delete(companySkills);
    await db.delete(issues);
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyAndAgent() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Exec CEO",
      role: "ceo",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function seedIssue(companyId: string, agentId: string, issueNumber: number) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: `Issue ${issueNumber}`,
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      issueNumber,
      identifier: `T-${issueNumber}`,
      responsibleUserId: "responsible-user",
    });
    return issueId;
  }

  /**
   * A claimable queued run past the age bound: an idle assignee, no other
   * holder of the issue execution lock, and the run itself holding that lock —
   * the shape left behind by a long outage or a long wait behind the live-run
   * cap, which the bound must not cancel on restart.
   */
  async function seedClaimableQueuedRun(opts: {
    companyId: string;
    agentId: string;
    issueId: string;
    createdAt: Date;
  }) {
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: opts.companyId,
      agentId: opts.agentId,
      source: "automation",
      triggerDetail: "system",
      status: "queued",
      payload: { issueId: opts.issueId },
      requestedByActorType: "system",
      requestedAt: opts.createdAt,
      createdAt: opts.createdAt,
      updatedAt: opts.createdAt,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: opts.companyId,
      agentId: opts.agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: { issueId: opts.issueId, taskId: opts.issueId, wakeReason: "issue_assigned" },
      createdAt: opts.createdAt,
      updatedAt: opts.createdAt,
    });
    await db.update(agentWakeupRequests).set({ runId }).where(eq(agentWakeupRequests.id, wakeupRequestId));
    await db
      .update(issues)
      .set({ executionRunId: runId, executionAgentNameKey: "exec ceo", executionLockedAt: opts.createdAt })
      .where(eq(issues.id, opts.issueId));
    return { runId, wakeupRequestId };
  }

  it("starts a claimable queued run past the age bound instead of expiring it", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await seedIssue(companyId, agentId, 1);
    const stale = await seedClaimableQueuedRun({
      companyId,
      agentId,
      issueId,
      createdAt: new Date(Date.now() - QUEUED_RUN_BOUND_MS - HOUR_MS),
    });

    const heartbeat = heartbeatService(db);
    // The startup sequence from server/src/index.ts, in its fixed order.
    await heartbeat.promoteDueScheduledRetries();
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    const expiry = await heartbeat.expireStaleQueuedRuns();

    expect(expiry).toEqual({ expired: 0, runIds: [], pageCapReached: false });
    const run = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, stale.runId))
      .then((rows) => rows[0]!);
    expect(run.status).not.toBe("queued");
    expect(run.errorCode).not.toBe("queued_run_expired");
    const expiryActivity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.action, "heartbeat.queued_run_expired"));
    expect(expiryActivity).toHaveLength(0);
  });
});
