import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as IssueRecoveryActionsModule from "../services/issue-recovery-actions.ts";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@paperclipai/shared";
import {
  costEvents,
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySkills,
  completionContracts,
  createDb,
  documentRevisions,
  documents,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issueRecoveryActions,
  issueDocuments,
  issueMonitorRecoveryClaims,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { dispatchQuiesce } from "../services/dispatch-quiesce.ts";
import { activityService } from "../services/activity.ts";
import { companyService } from "../services/companies.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { logger } from "../middleware/logger.ts";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.ts";
import { issueService } from "../services/issues.ts";
import { applyIssueExecutionPolicyTransition, buildIssueMonitorClearedPatch, normalizeIssueExecutionPolicy, parseIssueExecutionState, setIssueExecutionPolicyMonitorScheduledBy } from "../services/issue-execution-policy.ts";
import { deliverReconciledExecutions } from "../services/execution-recovery-resolution.ts";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { resolveAndRetainRunTrustPreset } from "../services/run-trust-preset.js";

const recoveryActionHook = vi.hoisted(() => ({
  afterUpsert: null as null | (() => Promise<void>),
}));

// Lets a test run work between the recovery-action upsert and the monitor
// clear, which is where a concurrent re-arm can land in production.
vi.mock("../services/issue-recovery-actions.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof IssueRecoveryActionsModule>();
  return {
    ...actual,
    issueRecoveryActionService: (...args: Parameters<typeof actual.issueRecoveryActionService>) => {
      const service = actual.issueRecoveryActionService(...args);
      return {
        ...service,
        upsertSourceScoped: async (...upsertArgs: Parameters<typeof service.upsertSourceScoped>) => {
          const result = await service.upsertSourceScoped(...upsertArgs);
          await recoveryActionHook.afterUpsert?.();
          return result;
        },
      };
    },
  };
});


import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
// These process fixtures do not consume skills. Keep the real scheduler,
// execution lifecycle and selection snapshot, without a cold catalog expansion
// competing with the monitor's existing three-second settlement assertion.
vi.mock("../services/company-skills.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/company-skills.js")>();
  return { ...actual, companySkillService: (...args: Parameters<typeof actual.companySkillService>) => {
    const service = actual.companySkillService(...args);
    return { ...service, withRuntimeSkillEntries: async <T>(_companyId: string,
      options: Parameters<typeof service.withRuntimeSkillEntries>[1],
      consume: (entries: Awaited<ReturnType<typeof service.listRuntimeSkillEntries>>) => T | Promise<T>) => {
      await options.selectVersions?.([]);
      return consume([]);
    } };
  } };
});
const external = resolveExternalTestDatabaseUrl("PAPERCLIP_ISSUE_MONITOR_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue monitor scheduler tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue monitor scheduler", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const seededAgentIds = new Set<string>();

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-monitor-");
    db = createDb(external ?? tempDb!.connectionString);
    // Upstream execution admission authorizes the run's responsible user; seed a real active member.
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() });
  }, 20_000);

  async function waitForHeartbeatIdle(timeoutMs = 3_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const active = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')`);
      if (active.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("Timed out waiting for issue monitor heartbeat runs to settle");
  }

  async function cleanupRows() {
    // Triggering a monitor enqueues an on-demand wake, which dispatches a
    // heartbeat run fire-and-forget (startNextQueuedRunForAgent → executeRun),
    // and that run keeps writing rows after tickTimers resolves. Await the
    // in-flight executions the service tracks for exactly this purpose, the
    // same way heartbeat-issue-liveness-escalation.test.ts does.
    //
    // Draining alone is not enough here. These fixtures run a `process` adapter
    // that produces no output, so every dispatched run fails immediately and
    // terminal-run recovery re-dispatches the assigned issue, which fails again:
    // a self-feeding chain that emitted 445 run starts for one agent in 90s on
    // CI. drainActiveRunExecutions() waits until the in-flight set is empty, so
    // against an endless chain it never returns and the hook died at its 30s
    // budget. Engage the dispatch quiesce first (the lever deploys use to stop
    // starting new work while letting in-flight runs finish), so the chain has a
    // last link and the drain terminates.
    await heartbeatService(db).drainActiveRunExecutions();
    await db.delete(heartbeatRunEvents);
    await db.delete(issueRecoveryActions);
    await db.delete(issueComments);
    await db.delete(documentRevisions);
    await db.delete(issueDocuments);
    await db.delete(documents);
    await db.delete(activityLog);
    await db.delete(environmentLeases);
    await db.delete(workspaceRuntimeServices);
    await db.delete(nativeRunFinalizations);
    await db.delete(nativeRunResults);
    await db.delete(completionContracts);
    await db.delete(issues);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companyMemberships);
    await db.delete(companies);
  }

  afterEach(async () => {
    // The no-op process fixtures deliberately leave no task disposition. The
    // real lifecycle can now leave a bounded, scheduled repair after the
    // monitor assertions. Cancel that remaining work only during teardown.
    const heartbeat = heartbeatService(db);
    await heartbeat.drainActiveRunExecutions();
    const pending = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')`);
    for (const run of pending) await heartbeat.cancelRun(run.id, "Monitor fixture teardown", { suppressImmediateRecovery: true });
    await heartbeat.drainActiveRunExecutions();
    seededAgentIds.clear();
    // Hold the quiesce across every retry, not just one cleanupRows call, so a
    // failed attempt cannot hand the next one a freshly dispatched run.
    dispatchQuiesce.engage({ reason: "issue-monitor-scheduler teardown", ttlMs: 60_000 });
    try {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await cleanupRows();
          return;
        } catch (error) {
          lastError = error;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      throw lastError;
    } finally {
      dispatchQuiesce.release();
    }
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedFixture(input?: {
    agentStatus?: "active" | "paused";
    issueStatus?: "backlog" | "todo" | "in_progress" | "in_review" | "blocked";
    unassigned?: boolean;
    monitorAttemptCount?: number;
    monitor?: Record<string, unknown>;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const nextCheckAt = new Date("2026-04-11T12:30:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    const monitorAttemptCount = input?.monitorAttemptCount ?? 0;
    const monitor: Record<string, unknown> = {
      nextCheckAt: nextCheckAt.toISOString(),
      notes: "Check deploy",
      scheduledBy: "assignee",
      ...(input?.monitor ?? {}),
    };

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
      name: "Monitor Bot",
      role: "engineer",
      status: input?.agentStatus ?? "active",
      adapterType: "process",
      adapterConfig: {
        command: process.execPath,
        args: ["-e", ""],
        cwd: process.cwd(),
      },
      runtimeConfig: {
        heartbeat: {
          enabled: false,
          wakeOnDemand: true,
        },
      },
      permissions: {},
    });
    seededAgentIds.add(agentId);

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Watch external deploy",
      status: input?.issueStatus ?? "in_progress",
      priority: "medium",
      assigneeAgentId: input?.unassigned ? null : agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [],
        monitor,
      },
      executionState: {
        status: "idle",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: {
          status: "scheduled",
          nextCheckAt: nextCheckAt.toISOString(),
          lastTriggeredAt: null,
          attemptCount: monitorAttemptCount,
          notes: "Check deploy",
          scheduledBy: "assignee",
          serviceName: typeof monitor.serviceName === "string" ? monitor.serviceName : null,
          externalRef: typeof monitor.externalRef === "string" ? monitor.externalRef : null,
          timeoutAt: typeof monitor.timeoutAt === "string" ? monitor.timeoutAt : null,
          maxAttempts: typeof monitor.maxAttempts === "number" ? monitor.maxAttempts : null,
          recoveryPolicy: typeof monitor.recoveryPolicy === "string" ? monitor.recoveryPolicy : null,
          clearedAt: null,
          clearReason: null,
        },
      },
      monitorNextCheckAt: nextCheckAt,
      monitorAttemptCount,
      monitorNotes: "Check deploy",
      monitorScheduledBy: "assignee",
    });

    return { companyId, agentId, issueId, nextCheckAt };
  }

  it("bounds blocked monitor deferrals and names disabled on-demand wakes", async () => {
    const { issueId, agentId, companyId, nextCheckAt } = await seedFixture({
      issueStatus: "blocked", monitor: { maxAttempts: 2, recoveryPolicy: "escalate_to_board" },
    });
    await db.update(agents).set({ runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: false } } }).where(eq(agents.id, agentId));
    const [blocker] = await db.insert(issues).values({ companyId, title: "Pending dependency", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: issueId, type: "blocks" });
    const heartbeat = heartbeatService(db);
    const tick = new Date(nextCheckAt.getTime() + 60_000);
    expect(await heartbeat.tickIssueMonitors(tick)).toMatchObject({ triggered: 0, skipped: 1 });
    const readIssue = () => db.select().from(issues).where(eq(issues.id, issueId)).then(rows => rows[0]!);
    expect(await readIssue()).toMatchObject({ status: "blocked", monitorAttemptCount: 1, monitorNextCheckAt: nextCheckAt });
    expect(parseIssueExecutionState((await readIssue()).executionState)?.monitor?.attemptCount).toBe(1);
    const events = await activityService(db).forIssue(issueId);
    expect(events.find(row => row.action === "issue.monitor_deferred")?.details).toMatchObject({
      refusalReason: "heartbeat.wakeOnDemand.disabled", attemptCount: 1,
    });
    expect(await heartbeat.tickIssueMonitors(new Date(tick.getTime() + 29_999))).toMatchObject({ checked: 0 });
    await heartbeat.tickIssueMonitors(new Date(tick.getTime() + 30_000));
    expect(await readIssue()).toMatchObject({ monitorAttemptCount: 2, monitorNextCheckAt: nextCheckAt });
    const deferred = (await activityService(db).forIssue(issueId)).filter(row => row.action === "issue.monitor_deferred");
    expect(deferred).toHaveLength(1);
    await heartbeat.tickIssueMonitors(new Date(tick.getTime() + 90_000));
    expect(await readIssue()).toMatchObject({ status: "blocked", monitorAttemptCount: 2, monitorNextCheckAt: null });
    expect(parseIssueExecutionState((await readIssue()).executionState)?.monitor).toMatchObject({
      status: "cleared", clearReason: "max_attempts_exhausted", attemptCount: 2,
    });
    expect((await activityService(db).forIssue(issueId)).find(row => row.action === "issue.monitor_exhausted")?.details)
      .toMatchObject({ recoveryOutcome: "escalated_to_board" });
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toHaveLength(1);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
    expect(await heartbeat.tickIssueMonitors(new Date(tick.getTime() + 3_600_000))).toMatchObject({ checked: 0 });
  });

  it.each(["wake_owner", "escalate_to_board", "create_recovery_issue"] as const)(
    "runs %s recovery after configured attempts are consumed by disabled wakes", async recoveryPolicy => {
      const { issueId, agentId, nextCheckAt } = await seedFixture({
        issueStatus: "blocked", monitor: { maxAttempts: 1, recoveryPolicy },
      });
      await db.update(agents).set({ runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: false } } }).where(eq(agents.id, agentId));
      const heartbeat = heartbeatService(db);
      const tick = new Date(nextCheckAt.getTime() + 60_000);
      await heartbeat.tickIssueMonitors(tick);
      await heartbeat.tickIssueMonitors(new Date(tick.getTime() + 30_000));
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(issue).toMatchObject({ monitorNextCheckAt: null, monitorAttemptCount: 1 });
      const events = await activityService(db).forIssue(issueId);
      expect(events.find(row => row.action === "issue.monitor_exhausted")?.details).toMatchObject({
        recoveryPolicy,
        recoveryOutcome: recoveryPolicy === "wake_owner" ? "owner_wake_not_queued"
          : recoveryPolicy === "escalate_to_board" ? "escalated_to_board" : "recovery_issue_created",
      });
      if (recoveryPolicy === "wake_owner") {
        const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
        expect(comments).toEqual([expect.objectContaining({ body: expect.stringContaining("owner wake could not be queued") })]);
      }
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
      expect(await heartbeat.tickIssueMonitors(new Date(tick.getTime() + 3_600_000))).toMatchObject({ checked: 0 });
    },
  );

  it("triggers due issue monitors once and clears the one-shot schedule", async () => {
    const { issueId, agentId } = await seedFixture();
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");
    const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
    // The fork's execution-policy schema is strict, so a persisted policy cannot
    // carry unknown keys; preserve a known field the monitor does not own instead.
    const unrelatedPolicy = { commentRequired: false };
    await db.update(issues).set({ executionPolicy: { ...before.executionPolicy, ...unrelatedPolicy } }).where(eq(issues.id, issueId));

    const result = await heartbeat.tickIssueMonitors(tickAt);

    expect(result.triggered).toBe(1);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(issue.executionPolicy).toMatchObject(unrelatedPolicy);
    expect(issue.monitorAttemptCount).toBe(1);
    expect(issue.monitorLastTriggeredAt?.toISOString()).toBe(tickAt.toISOString());
    expect(normalizeIssueExecutionPolicy(issue.executionPolicy ?? null)?.monitor ?? null).toBeNull();
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "triggered",
      lastTriggeredAt: tickAt.toISOString(),
      attemptCount: 1,
    });

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.reason).toBe("issue_monitor_due");

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .then((rows) => rows.map((row) => row.action));
    expect(activity).toContain("issue.monitor_triggered");
    expect(activity).not.toContain("issue.monitor_unfireable");
  });

  it("preserves a due monitor through native execution and dispatches once after release", async () => {
    const { companyId, issueId, agentId, nextCheckAt } = await seedFixture();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const heartbeat = heartbeatService(db);
    expect((await heartbeat.tickTimers(new Date("2026-04-11T12:31:00.000Z"))).enqueued).toBe(0);
    const [waiting] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(waiting.monitorNextCheckAt).toEqual(nextCheckAt);
    expect(waiting.monitorWakeRequestedAt).toBeNull();
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    expect((await heartbeat.tickTimers(new Date("2026-04-11T12:32:00.000Z"))).enqueued).toBe(1);
    expect((await heartbeat.tickTimers(new Date("2026-04-11T12:33:00.000Z"))).enqueued).toBe(0);
    const [triggered] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(triggered.monitorNextCheckAt).toBeNull();
    expect(triggered.monitorAttemptCount).toBe(1);
    expect((await db.select().from(agentWakeupRequests)).filter(wake => wake.reason === "issue_monitor_due")).toHaveLength(1);
  });

  // Before the fresh-continuation fallback this hold deferred the monitor for
  // a person. The due monitor is an ordinary continuation: it now settles the
  // hold and starts one fresh run, without replaying the interrupted execution.
  it("continues a held task in a fresh run when its monitor is due, without replaying uncertain execution", async () => {
    const { companyId, issueId, agentId } = await seedFixture();
    const sourceRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId,
      runtimeMode: "legacy", status: "interrupted", errorCode: "process_lost",
      finishedAt: new Date(), contextSnapshot: { issueId } });
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", status: "active", ownerType: "board",
      cause: "legacy_execution_requires_reconciliation", fingerprint: sourceRunId,
      evidence: { runId: sourceRunId }, nextAction: "Inspect the interrupted execution before continuing." }).returning();
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");
    // The due monitor reaches the fallback, which records one pending fresh
    // continuation and coalesces the monitor wake into it.
    await heartbeat.tickTimers(tickAt);
    const [settled] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold!.id));
    expect(settled).toMatchObject({ status: "resolved", outcome: "restored" });
    expect(settled!.evidence).toMatchObject({ continuationDelivery: "pending",
      freshContinuation: { sourceRunId, trigger: "continuation_wake" } });
    // The continuation worker starts it once, as a fresh session.
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const successors = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, sourceRunId));
    expect(successors).toHaveLength(1);
    expect(successors[0]!.contextSnapshot).toMatchObject({ forceFreshSession: true, previousRunId: sourceRunId });
  });

  it("recovers a rejected native monitor call and delivers the corrected schedule once", async () => {
    const { companyId, issueId, agentId } = await seedFixture();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId, executionPolicy: null, executionState: null,
      monitorNextCheckAt: null, monitorNotes: null, monitorScheduledBy: null }).where(eq(issues.id, issueId));
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, issueId, agentId, runId });
    const monitor = { nextCheckAt: new Date(Date.now() + 60_000).toISOString(), notes: "Inspect pending CI." };
    const call = (arguments_: Record<string, unknown>) => authority.execute({
      tool: "set_task_monitor", callId: randomUUID(), arguments: arguments_,
    });
    try {
      await expect(call({ idempotencyKey: "check-ci", ...monitor })).rejects.toThrow();
      const [unchanged] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(unchanged.monitorNextCheckAt).toBeNull();
      expect(unchanged.executionPolicy).toBeNull();
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(run.resultJson?.semanticToolReceipts).toBeUndefined();
      expect(await db.select().from(activityLog).where(eq(activityLog.entityId, issueId))).toHaveLength(0);
      expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);

      const corrected = { idempotencyKey: "check-ci", monitor };
      await expect(call(corrected)).resolves.toMatchObject({ monitor: { ...monitor, status: "scheduled" }, replayed: false });
      await expect(call(corrected)).resolves.toMatchObject({ replayed: true });
      const [scheduled] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(scheduled.monitorNextCheckAt?.toISOString()).toBe(monitor.nextCheckAt);
      expect(scheduled.monitorScheduledBy).toBe("assignee");
      const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
      expect(activity.filter(row => row.action === "issue.monitor_scheduled")).toHaveLength(1);
    } finally {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    }

    const heartbeat = heartbeatService(db);
    const tickAt = new Date(Date.parse(monitor.nextCheckAt) + 1_000);
    expect((await heartbeat.tickTimers(tickAt)).enqueued).toBe(1);
    expect((await heartbeat.tickTimers(new Date(tickAt.getTime() + 1_000))).enqueued).toBe(0);
    const [triggered] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(triggered.monitorNextCheckAt).toBeNull();
    expect(triggered.monitorAttemptCount).toBe(1);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakes.filter(wake => wake.reason === "issue_monitor_due")).toHaveLength(1);
  });

  it("keeps low-trust limits on the run a reviewer's self-wake starts", async () => {
    const { companyId, issueId, agentId } = await seedFixture();
    const runId = randomUUID();
    const policy = { authorizationPolicy: { trustPreset: "low_trust_review",
      trustBoundary: { mode: "low_trust_review", companyId, rootIssueId: issueId } } };
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", contextSnapshot: { issueId, executionPolicy: policy } });
    await db.update(issues).set({ executionRunId: runId, executionPolicy: null, executionState: null,
      monitorNextCheckAt: null, monitorNotes: null, monitorScheduledBy: null }).where(eq(issues.id, issueId));
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, issueId, agentId, runId });
    const monitor = { nextCheckAt: new Date(Date.now() + 60_000).toISOString(), notes: "Check the review again." };
    const call = (idempotencyKey: string) => authority.execute({
      tool: "set_task_monitor", callId: randomUUID(), arguments: { idempotencyKey, monitor },
    });
    try {
      await expect(call("run-only-trust")).rejects.toThrow(/runtime:manage/);
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]!.monitorNextCheckAt).toBeNull();
      await db.update(issues).set({ executionPolicy: policy }).where(eq(issues.id, issueId));
      await expect(call("task-trust")).resolves.toMatchObject({ monitor: { status: "scheduled" } });
    } finally {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    }
    expect((await heartbeatService(db).tickTimers(new Date(Date.parse(monitor.nextCheckAt) + 1_000))).enqueued).toBe(1);
    const [woken] = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)))
      .filter(run => run.id !== runId);
    expect(woken).toBeDefined();
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, woken!.id));
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const retained = await resolveAndRetainRunTrustPreset(db, { companyId, agentId, runId: woken!.id,
      agent: { companyId, permissions: agent!.permissions }, issue: { companyId, executionPolicy: issue!.executionPolicy } });
    expect(retained.trustPreset).toMatchObject({ kind: "low_trust_review", boundary: { rootIssueId: issueId } });
  });

  it.each(["replaced", "cleared", "reassigned", "completed"] as const)("fences a monitor %s after claim but before wake admission", async (change) => {
    const { companyId, issueId, agentId } = await seedFixture();
    const replacementAt = new Date("2026-04-11T13:30:00.000Z");
    let raced = false;
    const racingDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== "transaction") return Reflect.get(target, property, receiver);
        return async (callback: Parameters<typeof db.transaction>[0]) => {
          const result = await db.transaction(callback);
          const claimed = result as { id?: string; monitorWakeRequestedAt?: Date } | undefined;
          if (!raced && claimed?.id === issueId && claimed.monitorWakeRequestedAt) {
            raced = true;
            await db.update(issues).set(change === "replaced" ? {
              monitorNextCheckAt: replacementAt, monitorWakeRequestedAt: null,
              executionPolicy: { monitor: { nextCheckAt: replacementAt.toISOString(), notes: "Replacement check", scheduledBy: "assignee" } },
            } : change === "cleared" ? { monitorNextCheckAt: null, monitorWakeRequestedAt: null, executionPolicy: null }
              : change === "reassigned" ? { assigneeAgentId: null } : { status: "done" })
              .where(eq(issues.id, issueId));
          }
          return result;
        };
      },
    });
    expect((await heartbeatService(racingDb).tickTimers(new Date("2026-04-11T12:31:00.000Z"))).enqueued).toBe(0);
    expect(raced).toBe(true);
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId)))
      .filter(wake => wake.reason === "issue_monitor_due")).toHaveLength(0);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    if (change === "replaced") expect(issue.monitorNextCheckAt).toEqual(replacementAt);
    if (change === "cleared") expect(issue.monitorNextCheckAt).toBeNull();
  });

  it.each(["manual", "scheduled"] as const)("reports an accepted %s check and preserves a replacement schedule", async (source) => {
    const { companyId, issueId } = await seedFixture();
    const nextCheckAt = new Date("2026-04-11T13:30:00.000Z");
    let replaced = false;
    const racingDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== "transaction") return Reflect.get(target, property, receiver);
        return async (callback: Parameters<typeof db.transaction>[0]) => {
          const result = await db.transaction(callback);
          if (!replaced && (result as { kind?: string } | undefined)?.kind === "queued") {
            replaced = true;
            await db.update(issues).set({ monitorNextCheckAt: nextCheckAt, monitorWakeRequestedAt: null,
              executionPolicy: { monitor: { nextCheckAt: nextCheckAt.toISOString(), notes: "New check", scheduledBy: "assignee" } },
            }).where(eq(issues.id, issueId));
          }
          return result;
        };
      },
    });
    const heartbeat = heartbeatService(racingDb);
    const now = new Date("2026-04-11T12:31:00.000Z");
    if (source === "manual") {
      expect(await heartbeat.triggerIssueMonitor(issueId, { now, actorType: "user", actorId: "local-board" }))
        .toMatchObject({ outcome: "triggered" });
    } else {
      expect(await heartbeat.tickTimers(now)).toMatchObject({ enqueued: 1, skipped: 0 });
    }
    expect(replaced).toBe(true);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue.monitorNextCheckAt).toEqual(nextCheckAt);
    expect(issue.monitorWakeRequestedAt).toBeNull();
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId)))
      .filter(wake => wake.reason === "issue_monitor_due")).toHaveLength(1);
  });

  it.each(["unknown", "exhausted"] as const)("does not replay a quota monitor with %s execution evidence", async (kind) => {
    const sourceRunId = randomUUID();
    const { companyId, issueId, agentId } = await seedFixture({
      monitor: { serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: sourceRunId },
    });
    await db.insert(heartbeatRuns).values({
      id: sourceRunId, companyId, agentId, status: "failed", errorCode: "provider_quota",
      finishedAt: new Date("2026-04-11T12:00:00.000Z"), contextSnapshot: { issueId },
      scheduledRetryAttempt: kind === "exhausted" ? 2 : 0,
      resultJson: kind === "exhausted" ? { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } : null,
    });
    await heartbeatService(db).tickTimers(new Date("2026-04-11T12:31:00.000Z"));
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
    expect(await db.select().from(heartbeatRuns)).toHaveLength(1);
    expect(await db.select().from(issueRecoveryActions)).toMatchObject([{ ownerType: "board", evidence: { runId: sourceRunId } }]);
  });

  it("wakes the assignee when a quota monitor's conversation retry budget is exhausted", async () => {
    const sourceRunId = randomUUID();
    const { companyId, issueId, agentId } = await seedFixture({
      monitor: { serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: sourceRunId },
    });
    await db.insert(heartbeatRuns).values({
      id: sourceRunId, companyId, agentId, status: "failed", errorCode: "provider_quota",
      finishedAt: new Date("2026-04-11T12:00:00.000Z"), contextSnapshot: { issueId },
      scheduledRetryAttempt: 2,
      resultJson: {
        conversationContinuation: "continue_conversation_v1",
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
    });
    await heartbeatService(db).tickTimers(new Date("2026-04-11T12:31:00.000Z"));
    const wakeups = await db.select().from(agentWakeupRequests);
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toMatchObject({ agentId, reason: "issue_monitor_due" });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, sourceRunId))).toHaveLength(0);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue.monitorNextCheckAt).toBeNull();
  });

  it("wakes a cross-agent review participant for provider quota monitors", async () => {
    const sourceRunId = randomUUID();
    const { companyId, issueId, agentId: assigneeAgentId } = await seedFixture({
      issueStatus: "in_review",
      monitor: { serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: sourceRunId },
    });
    const participantAgentId = randomUUID();
    await db.insert(agents).values({
      id: participantAgentId,
      companyId,
      name: "Quota-limited reviewer",
      role: "engineer",
      status: "active",
      adapterType: "process",
      adapterConfig: {
        command: process.execPath,
        args: ["-e", ""],
        cwd: process.cwd(),
      },
      runtimeConfig: {
        heartbeat: {
          enabled: false,
          wakeOnDemand: true,
        },
      },
      permissions: {},
    });
    seededAgentIds.add(participantAgentId);
    const monitorState = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => parseIssueExecutionState(rows[0]?.executionState ?? null)?.monitor ?? null);
    await db.update(issues).set({
      executionState: {
        status: "pending",
        currentStageId: randomUUID(),
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: participantAgentId, userId: null },
        returnAssignee: { type: "agent", agentId: assigneeAgentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: monitorState,
      },
    }).where(eq(issues.id, issueId));
    await db.insert(heartbeatRuns).values({
      id: sourceRunId, companyId, agentId: participantAgentId, status: "failed",
      errorCode: "provider_quota", finishedAt: new Date("2026-04-11T12:00:00.000Z"),
      contextSnapshot: { issueId },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");
    const result = await heartbeat.tickTimers(tickAt);

    expect(result.enqueued).toBe(1);
    const wakeups = await db.select().from(agentWakeupRequests);
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toMatchObject({
      agentId: participantAgentId,
      reason: "execution_review_participant_recovery",
    });
    const [scheduled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, sourceRunId));
    expect(scheduled).toMatchObject({ status: "scheduled_retry", scheduledRetryAttempt: 1 });
    expect(await heartbeat.promoteDueScheduledRetries(scheduled.scheduledRetryAt!)).toMatchObject({ promoted: 1 });
    await heartbeat.resumeQueuedRuns();
    await waitForHeartbeatIdle();
    const participantRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, participantAgentId));
    expect(participantRuns).toHaveLength(2);
    expect(participantRuns.find((run) => run.id === scheduled.id)?.errorCode).not.toBe("issue_assignee_changed");
  });

  it.each(["in_progress", "blocked"] as const)("lets the board check a scheduled monitor on an %s task", async (status) => {
    const { issueId, agentId, nextCheckAt } = await seedFixture();
    await db.update(issues).set({ status }).where(eq(issues.id, issueId));
    const heartbeat = heartbeatService(db);
    const triggeredAt = new Date("2026-04-11T12:00:00.000Z");

    const result = await heartbeat.triggerIssueMonitor(issueId, {
      now: triggeredAt,
      actorType: "user",
      actorId: "local-board",
    });

    expect(result.outcome).toBe("triggered");

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(issue.monitorLastTriggeredAt?.toISOString()).toBe(triggeredAt.toISOString());
    expect(issue.monitorAttemptCount).toBe(1);
    expect(normalizeIssueExecutionPolicy(issue.executionPolicy ?? null)?.monitor ?? null).toBeNull();

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.reason).toBe("issue_monitor_due");
    expect(wakeup?.payload).toMatchObject({
      issueId,
      nextCheckAt: nextCheckAt.toISOString(),
      source: "manual",
    });
    expect(wakeup?.runId).toBeTruthy();
    await waitForHeartbeatIdle();
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wakeup!.runId!));
    expect(run?.status).toBe("succeeded");
    expect(run?.startedAt).not.toBeNull();

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .orderBy(activityLog.createdAt);
    expect(activity.map((row) => row.action)).toContain("issue.monitor_triggered");
    const triggerEvent = activity.find((row) => row.action === "issue.monitor_triggered");
    expect(triggerEvent?.actorType).toBe("user");
    expect(triggerEvent?.actorId).toBe("local-board");
    expect(triggerEvent?.details).toMatchObject({
      nextCheckAt: nextCheckAt.toISOString(),
      source: "manual",
    });
  });

  it.each(["manual", "scheduled"] as const)("wakes a blocked task's owner through a verified monitor despite unfinished dependencies (%s)", async source => {
    const { issueId, agentId, companyId } = await seedFixture({ issueStatus: "blocked" });
    const [blocker] = await db.insert(issues).values({ companyId, title: "Unfinished dependency", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: issueId, type: "blocks" });
    const heartbeat = heartbeatService(db);
    if (source === "manual") {
      expect(await heartbeat.triggerIssueMonitor(issueId, { actorType: "user", actorId: "local-board" })).toMatchObject({ outcome: "triggered" });
    } else {
      expect(await heartbeat.tickIssueMonitors(new Date("2026-04-11T12:31:00.000Z"))).toMatchObject({ triggered: 1 });
    }
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ monitorNextCheckAt: null, monitorAttemptCount: 1 });
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakes).toContainEqual(expect.objectContaining({ reason: "issue_monitor_due", runId: expect.any(String) }));
    await waitForHeartbeatIdle();
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toContainEqual(expect.objectContaining({ status: "succeeded", startedAt: expect.any(Date) }));
  });

  it("clears an unbounded disabled-wake monitor with an exact card-visible terminal reason", async () => {
    const { issueId, agentId, nextCheckAt } = await seedFixture({ issueStatus: "blocked" });
    await db.update(agents).set({ runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: false } } }).where(eq(agents.id, agentId));
    const heartbeat = heartbeatService(db);
    const tick = new Date(nextCheckAt.getTime() + 60_000);
    expect(await heartbeat.tickIssueMonitors(tick)).toMatchObject({ triggered: 0, skipped: 1 });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ monitorNextCheckAt: null, monitorAttemptCount: 1 });
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "cleared", clearReason: "dispatch_skipped", attemptCount: 1,
    });
    const events = await activityService(db).forIssue(issueId);
    expect(events.find(row => row.action === "issue.monitor_skipped")?.details).toMatchObject({ reason: "heartbeat.wakeOnDemand.disabled" });
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toEqual([
      expect.objectContaining({ body: expect.stringContaining("heartbeat.wakeOnDemand.disabled") }),
    ]);
    expect(await heartbeat.tickIssueMonitors(new Date(tick.getTime() + 3_600_000))).toMatchObject({ checked: 0 });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
  });

  it.each([null, 1])("keeps a durable resume owner for an assignee-declared wait after disabled wakes are enabled (maxAttempts %s)", async maxAttempts => {
    const { issueId, agentId, companyId } = await seedFixture({
      issueStatus: "blocked",
      monitor: maxAttempts === null ? {} : { maxAttempts, recoveryPolicy: "wake_owner" },
    });
    const blockedAt = new Date(Date.now() - 300_000);
    await db.update(issues).set({
      createdAt: blockedAt, updatedAt: blockedAt, blockedTransitionAt: blockedAt,
    }).where(eq(issues.id, issueId));
    await db.insert(activityLog).values({
      companyId, actorType: "agent", actorId: agentId, agentId,
      action: "issue.updated", entityType: "issue", entityId: issueId,
      createdAt: blockedAt, details: { status: "blocked" },
    });
    await db.update(agents).set({
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
    }).where(eq(agents.id, agentId));
    const heartbeat = heartbeatService(db);
    const tick = Date.now();
    await heartbeat.tickIssueMonitors(new Date(tick));
    await heartbeat.tickIssueMonitors(new Date(tick + 30_000));
    await db.update(agents).set({
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
    }).where(eq(agents.id, agentId));

    await heartbeat.checkAssignedWorkInvariant({ companyId, issueId });
    await heartbeat.reconcileResolvedDependencyWakeBackstop({ companyId });
    await heartbeat.tickIssueMonitors(new Date(tick + 3_600_000));
    await heartbeat.drainActiveRunExecutions();

    const owner = await issueRecoveryActionService(db).getActiveForIssue(companyId, issueId);
    expect(owner).toMatchObject({
      companyId, sourceIssueId: issueId, ownerType: "board", ownerAgentId: null,
      previousOwnerAgentId: agentId, returnOwnerAgentId: agentId,
      cause: "issue_monitor_owner_wake_refused", wakePolicy: null, monitorPolicy: null,
    });
    expect(owner?.nextAction).toContain("authorized execution or waiting path");
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ status: "blocked", monitorNextCheckAt: null, monitorAttemptCount: 1 });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(owner!.id);
    expect(comments[0]?.body).toContain("heartbeat.wakeOnDemand.disabled");
    expect(await heartbeat.tickIssueMonitors(new Date(tick + 7_200_000))).toMatchObject({ checked: 0 });
    expect(await issueRecoveryActionService(db).getActiveForIssue(companyId, issueId)).toMatchObject({ id: owner!.id });
  });

  it.each([null, 1])("preserves an existing agent-owned recovery responsibility when a refused monitor clears (maxAttempts %s)", async maxAttempts => {
    const { issueId, agentId, companyId, nextCheckAt } = await seedFixture({
      issueStatus: "blocked",
      monitor: maxAttempts === null ? {} : { maxAttempts, recoveryPolicy: "wake_owner" },
    });
    await db.update(agents).set({
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
    }).where(eq(agents.id, agentId));
    const recovery = issueRecoveryActionService(db);
    const prior = await recovery.upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: "stranded_assigned_issue",
      ownerType: "agent", ownerAgentId: agentId,
      cause: "fixture_existing_owner", fingerprint: `existing:${issueId}`,
      nextAction: "Keep this pre-existing recovery responsibility",
      wakePolicy: null, monitorPolicy: null,
    });
    const heartbeat = heartbeatService(db);
    const tick = nextCheckAt.getTime() + 60_000;
    await heartbeat.tickIssueMonitors(new Date(tick));
    await heartbeat.tickIssueMonitors(new Date(tick + 30_000));

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ monitorNextCheckAt: null, monitorAttemptCount: 1 });
    const retained = await recovery.getActiveForIssue(companyId, issueId);
    expect(retained?.id).toBe(prior.id);
    expect(retained?.nextAction).toBe(prior.nextAction);
    expect(retained).toMatchObject({
      companyId, sourceIssueId: issueId, ownerType: "agent", ownerAgentId: agentId,
      ownerUserId: prior.ownerUserId, cause: prior.cause, fingerprint: prior.fingerprint,
    });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(prior.id);
  });

  it("does not consume blocked quota recovery when a dependency is unresolved", async () => {
    const { issueId, agentId, companyId, nextCheckAt } = await seedFixture({
      monitor: { serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME },
    });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
    const [blocker] = await db.insert(issues).values({ companyId, title: "Unfinished dependency", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: issueId, type: "blocks" });
    await expect(heartbeatService(db).triggerIssueMonitor(issueId, { actorType: "user", actorId: "local-board" }))
      .rejects.toThrow("Resume this task before checking provider usage.");
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ status: "blocked", monitorNextCheckAt: nextCheckAt, monitorWakeRequestedAt: null, monitorAttemptCount: 0 });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
  });

  it("clears due monitors that cannot be dispatched and records a skip", async () => {
    const { issueId } = await seedFixture({ agentStatus: "paused" });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    const result = await heartbeat.tickTimers(tickAt);

    expect(result.skipped).toBe(1);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "cleared",
      clearReason: "dispatch_skipped",
    });

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .then((rows) => rows.map((row) => row.action));
    expect(activity).toContain("issue.monitor_skipped");
  });

  it("clears exhausted monitors and queues bounded owner recovery instead of another due check", async () => {
    const { issueId, agentId } = await seedFixture({
      monitorAttemptCount: 1,
      monitor: {
        maxAttempts: 1,
        recoveryPolicy: "wake_owner",
      },
    });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    const result = await heartbeat.tickTimers(tickAt);

    expect(result.enqueued).toBe(0);
    expect(result.skipped).toBe(1);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "cleared",
      clearReason: "max_attempts_exhausted",
    });

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.reason).toBe("issue_monitor_recovery");
    expect(wakeup?.payload).toMatchObject({
      issueId,
      clearReason: "max_attempts_exhausted",
      maxAttempts: 1,
    });

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .then((rows) => rows.map((row) => row.action));
    expect(activity).toContain("issue.monitor_exhausted");
    expect(activity).toContain("issue.monitor_recovery_wake_queued");
    expect(activity).not.toContain("issue.monitor_triggered");
  });

  it("clears timed-out monitors and creates a visible recovery issue when requested", async () => {
    const { issueId, companyId } = await seedFixture({
      monitor: {
        timeoutAt: "2026-04-11T12:00:00.000Z",
        recoveryPolicy: "create_recovery_issue",
      },
    });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    const result = await heartbeat.tickTimers(tickAt);

    expect(result.enqueued).toBe(0);
    expect(result.skipped).toBe(1);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "cleared",
      clearReason: "timeout_exceeded",
    });

    const recoveryIssue = await db
      .select()
      .from(issues)
      .where(eq(issues.originId, issueId))
      .then((rows) => rows.find((row) => row.companyId === companyId && row.originKind === "stranded_issue_recovery") ?? null);
    expect(recoveryIssue).toMatchObject({
      parentId: issueId,
      priority: "high",
      assigneeAdapterOverrides: null,
    });
    // The live-run cap classifies a monitor-minted card as general work by this
    // server-generated prefix (SUP-24563), so it is part of the contract.
    expect(recoveryIssue?.originFingerprint).toMatch(/^issue_monitor:/);
    expect(["todo", "in_progress"]).toContain(recoveryIssue?.status);
  });

  it("omits external monitor refs from wake payloads and activity details", async () => {
    const { issueId, agentId } = await seedFixture({
      monitor: {
        serviceName: "Deploy provider",
        externalRef: "https://provider.example/deploy/123?token=secret",
      },
    });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    await heartbeat.tickTimers(tickAt);

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(JSON.stringify(wakeup?.payload)).not.toContain("provider.example");
    expect(wakeup?.payload).not.toHaveProperty("externalRef");

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId));
    expect(JSON.stringify(activity.map((row) => row.details))).not.toContain("provider.example");
    expect(activity.find((row) => row.action === "issue.monitor_triggered")?.details).not.toHaveProperty("externalRef");
  });

  // SUP-23786: the legal arm -> fire -> re-arm sequence through exhaustion. The
  // re-arm after the last permitted fire used to be refused, so the configured
  // recoveryPolicy could never run and the monitor went silently dormant.
  describe("exhaustion of an agent-rearmed monitor (SUP-23786)", () => {
    const firstTickAt = new Date("2026-04-11T12:31:00.000Z");
    const rearmCheckAt = "2026-04-11T13:00:00.000Z";
    const recoveryTickAt = new Date("2026-04-11T13:01:00.000Z");

    async function readIssue(issueId: string) {
      return db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    }

    async function exhaustionRows(issueId: string) {
      return db
        .select()
        .from(activityLog)
        .where(eq(activityLog.entityId, issueId))
        .then((rows) => rows.filter((row) => row.action === "issue.monitor_exhausted"));
    }

    async function allWakeups(agentId: string) {
      return db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    }

    async function recoveryWakeups(agentId: string) {
      return db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.agentId, agentId))
        // A recovery wake can coalesce into the owner's active run (reason rewritten),
        // so identify it by its idempotency key.
        .then((rows) => rows.filter((row) => row.idempotencyKey?.startsWith("issue-monitor-recovery:")));
    }

    // Applies the owner's policy PATCH the way the issues route does: stamp the
    // actor's scheduledBy, run the policy transition, persist policy + patch.
    async function rearm(
      issueId: string,
      scheduledBy: "assignee" | "board",
      monitor: Record<string, unknown>,
      executor: Pick<typeof db, "update"> = db,
    ) {
      const issue = await readIssue(issueId);
      const policy = setIssueExecutionPolicyMonitorScheduledBy(
        normalizeIssueExecutionPolicy({ stages: [], monitor: { nextCheckAt: rearmCheckAt, ...monitor } }),
        scheduledBy,
      );
      const { patch } = applyIssueExecutionPolicyTransition({
        issue,
        policy,
        previousPolicy: normalizeIssueExecutionPolicy(issue.executionPolicy ?? null),
        requestedAssigneePatch: {},
        actor: { agentId: issue.assigneeAgentId },
        monitorExplicitlyUpdated: true,
      });
      await executor
        .update(issues)
        .set({ executionPolicy: policy as unknown as Record<string, unknown>, ...patch })
        .where(eq(issues.id, issueId));
    }

    async function armFireAndSettle(monitor: Record<string, unknown>) {
      const fixture = await seedFixture({ monitor });
      const heartbeat = heartbeatService(db);
      expect((await heartbeat.tickTimers(firstTickAt)).enqueued).toBe(1);
      await heartbeat.drainActiveRunExecutions();
      const fired = await readIssue(fixture.issueId);
      expect(fired.monitorAttemptCount).toBe(1);
      expect(fired.monitorNextCheckAt).toBeNull();
      return { ...fixture, heartbeat };
    }

    it("wake_owner: the re-arm after the last permitted fire runs the owner recovery wake once", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "wake_owner" };
      const { issueId, agentId, heartbeat } = await armFireAndSettle(monitor);

      await rearm(issueId, "assignee", monitor);
      const rearmed = await readIssue(issueId);
      expect(rearmed.monitorNextCheckAt?.toISOString()).toBe(rearmCheckAt);
      expect(rearmed.monitorAttemptCount).toBe(1);

      const tick = await heartbeat.tickTimers(recoveryTickAt);
      expect(tick.skipped).toBe(1);

      const issue = await readIssue(issueId);
      expect(issue.monitorNextCheckAt).toBeNull();
      expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
        status: "cleared",
        clearReason: "max_attempts_exhausted",
        attemptCount: 1,
      });

      const rows = await exhaustionRows(issueId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorType: "system", actorId: "heartbeat_scheduler" });
      expect(rows[0]!.details).toMatchObject({
        clearReason: "max_attempts_exhausted",
        attemptCount: 1,
        attemptedAttemptCount: 2,
        maxAttempts: 1,
        recoveryPolicy: "wake_owner",
        recoveryOutcome: "owner_wake_queued",
      });

      // Recovery targets the monitor owner as the system actor, never the re-arming principal.
      const wakeups = await recoveryWakeups(agentId);
      expect(wakeups).toHaveLength(1);
      expect(wakeups[0]).toMatchObject({ requestedByActorType: "system", requestedByActorId: "heartbeat_scheduler" });
      expect(wakeups[0]!.payload).toMatchObject({ issueId, clearReason: "max_attempts_exhausted", maxAttempts: 1 });

      // A second tick (and a manual trigger) neither records a second exhaustion nor recovers again.
      expect((await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"))).skipped).toBe(0);
      await expect(heartbeat.triggerIssueMonitor(issueId)).rejects.toThrow("Issue has no scheduled monitor");
      expect(await exhaustionRows(issueId)).toHaveLength(1);
      expect(await recoveryWakeups(agentId)).toHaveLength(1);
    });

    it("create_recovery_issue: opens one recovery issue assigned to the monitor owner", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "create_recovery_issue" };
      const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);

      await rearm(issueId, "assignee", monitor);
      expect((await heartbeat.tickTimers(recoveryTickAt)).skipped).toBe(1);
      await heartbeat.drainActiveRunExecutions();
      await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"));

      const recoveryIssues = await db
        .select()
        .from(issues)
        .then((rows) => rows.filter((row) => row.companyId === companyId && row.originId === issueId));
      expect(recoveryIssues).toHaveLength(1);
      expect(recoveryIssues[0]).toMatchObject({
        parentId: issueId,
        assigneeAgentId: agentId,
        originKind: "stranded_issue_recovery",
      });

      const rows = await exhaustionRows(issueId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toMatchObject({
        clearReason: "max_attempts_exhausted",
        attemptCount: 1,
        maxAttempts: 1,
        recoveryPolicy: "create_recovery_issue",
        recoveryOutcome: "recovery_issue_created",
      });
    });

    it("escalate_to_board: records one board escalation comment", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "escalate_to_board" };
      const { issueId, heartbeat } = await armFireAndSettle(monitor);

      await rearm(issueId, "assignee", monitor);
      expect((await heartbeat.tickTimers(recoveryTickAt)).skipped).toBe(1);
      expect((await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"))).skipped).toBe(0);

      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain("maximum attempt count was reached");

      const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
      expect(activity.filter((row) => row.action === "issue.monitor_escalated_to_board")).toHaveLength(1);
      const rows = await exhaustionRows(issueId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toMatchObject({
        recoveryPolicy: "escalate_to_board",
        recoveryOutcome: "escalated_to_board",
      });
    });

    // The recovery must not be re-armable: after it ran, the same agent's next
    // exhausted re-arm is refused, so each recoveryPolicy acts once per arming
    // epoch no matter how many times the agent re-arms (SUP-23786).
    it.each([
      ["wake_owner", { maxAttempts: 1 }],
      ["create_recovery_issue", { maxAttempts: 1 }],
      ["escalate_to_board", { maxAttempts: 1 }],
      ["escalate_to_board", { timeoutAt: "2026-04-11T12:45:00.000Z" }],
    ] as const)("%s runs once across three arm -> exhaustion cycles (%j)", async (recoveryPolicy, bound) => {
      const monitor = { ...bound, recoveryPolicy };
      const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
      const recoveryIssueRows = () =>
        db
          .select()
          .from(issues)
          .then((rows) => rows.filter((row) => row.companyId === companyId && row.originId === issueId));
      const effects = async () => ({
        exhaustions: (await exhaustionRows(issueId)).length,
        wakeups: (await recoveryWakeups(agentId)).length,
        recoveryIssues: (await recoveryIssueRows()).length,
        comments: (await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).length,
      });

      await rearm(issueId, "assignee", monitor);
      await heartbeat.tickTimers(recoveryTickAt);
      await heartbeat.drainActiveRunExecutions();
      const afterFirstCycle = await effects();
      expect(afterFirstCycle.exhaustions).toBe(1);
      const before = await readIssue(issueId);
      expect(before.monitorAttemptCount).toBe(1);

      for (const cycle of [2, 3]) {
        // Closing the recovery work must not re-open the loop.
        await db.update(issues).set({ status: "done" }).where(eq(issues.originId, issueId));
        await expect(rearm(issueId, "assignee", monitor)).rejects.toMatchObject({
          status: 422,
          message: "Monitor bounds are already exhausted",
        });
        await heartbeat.tickTimers(new Date(`2026-04-11T13:0${cycle}:00.000Z`));
        await heartbeat.drainActiveRunExecutions();
        expect(await effects()).toEqual(afterFirstCycle);
      }
      const after = await readIssue(issueId);
      expect(after.monitorNextCheckAt).toBeNull();
      expect(after.monitorAttemptCount).toBe(before.monitorAttemptCount);
    });

    async function recoveryEffects(issueId: string, agentId: string, companyId: string) {
      const created = await db
        .select()
        .from(issues)
        .then((rows) => rows.filter((row) => row.companyId === companyId && row.originId === issueId));
      return {
        exhaustions: (await exhaustionRows(issueId)).length,
        wakeups: (await recoveryWakeups(agentId)).length,
        recoveryIssues: created.length,
        comments: (await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).length,
      };
    }

    async function clearMonitorAs(issueId: string, clearReason: Parameters<typeof buildIssueMonitorClearedPatch>[0]["clearReason"]) {
      const issue = await readIssue(issueId);
      const patch = buildIssueMonitorClearedPatch({
        issue,
        policy: normalizeIssueExecutionPolicy(issue.executionPolicy ?? null),
        clearReason,
      });
      await db.update(issues).set(patch).where(eq(issues.id, issueId));
    }

    // The bound is a sticky persisted fact, not a function of the last clearReason or of
    // the bounds the agent writes next: nothing an agent does gets a second recovery.
    it.each(["wake_owner", "create_recovery_issue", "escalate_to_board"] as const)(
      "%s: clears and re-arms with any bounds never run a second recovery",
      async (recoveryPolicy) => {
        const monitor = { maxAttempts: 1, recoveryPolicy };
        const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
        await rearm(issueId, "assignee", monitor);
        await heartbeat.tickTimers(recoveryTickAt);
        await heartbeat.drainActiveRunExecutions();
        const afterFirstRecovery = await recoveryEffects(issueId, agentId, companyId);
        expect(afterFirstRecovery.exhaustions).toBe(1);
        expect((await readIssue(issueId)).executionState).toMatchObject({
          monitor: { exhaustionRecoveredAt: recoveryTickAt.toISOString() },
        });

        let minute = 2;
        for (const clearReason of ["manual", "dispatch_skipped", "invalid_status"] as const) {
          await clearMonitorAs(issueId, clearReason);
          for (const bounds of [{ maxAttempts: 1 }, { maxAttempts: 5 }, { timeoutAt: "2026-12-31T00:00:00.000Z" }]) {
            await expect(rearm(issueId, "assignee", { ...bounds, recoveryPolicy })).rejects.toMatchObject({
              status: 422,
              message: "Monitor bounds are already exhausted",
            });
          }
          await heartbeat.tickTimers(new Date(`2026-04-11T13:${String(minute).padStart(2, "0")}:00.000Z`));
          await heartbeat.drainActiveRunExecutions();
          minute += 1;
          expect(await recoveryEffects(issueId, agentId, companyId)).toEqual(afterFirstRecovery);
        }
        const after = await readIssue(issueId);
        expect(after.monitorNextCheckAt).toBeNull();
        expect(after.monitorAttemptCount).toBe(1);
      },
    );

    it("only a board-armed write ends the epoch; board and no-policy exhaustion leave no sticky fact", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "wake_owner" };
      const { issueId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);
      await heartbeat.tickTimers(recoveryTickAt);
      await heartbeat.drainActiveRunExecutions();

      await rearm(issueId, "board", { maxAttempts: 5, recoveryPolicy: "wake_owner" });
      const reset = await readIssue(issueId);
      expect(reset.executionState).toMatchObject({ monitor: { status: "scheduled", attemptCount: 1 } });
      expect(reset.executionState).not.toHaveProperty("monitor.exhaustionRecoveredAt");
      await rearm(issueId, "assignee", { maxAttempts: 5, recoveryPolicy: "wake_owner" });

      // Control: a board-armed monitor that exhausts at dispatch keeps its state shape.
      const boardArmed = await seedFixture({
        monitorAttemptCount: 1,
        monitor: { scheduledBy: "board", maxAttempts: 1, recoveryPolicy: "wake_owner" },
      });
      await heartbeat.tickTimers(new Date("2026-04-11T13:10:00.000Z"));
      const boardIssue = await readIssue(boardArmed.issueId);
      expect(boardIssue.executionState).toMatchObject({ monitor: { status: "cleared", clearReason: "max_attempts_exhausted" } });
      expect(boardIssue.executionState).not.toHaveProperty("monitor.exhaustionRecoveredAt");
      expect((await exhaustionRows(boardArmed.issueId)).length).toBe(1);
    });

    it("a paused owner reaches one visible terminal recovery without bypassing the pause", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "wake_owner" };
      const { issueId, agentId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
      const wakeRowsBeforeRecovery = (await allWakeups(agentId)).length;
      await heartbeat.tickTimers(recoveryTickAt);
      await heartbeat.tickTimers(new Date("2026-04-11T13:01:30.000Z"));
      expect(await allWakeups(agentId)).toHaveLength(wakeRowsBeforeRecovery);
      const cleared = await readIssue(issueId);
      expect(cleared.monitorNextCheckAt).toBeNull();
      expect(cleared.executionState).toMatchObject({ monitor: { status: "cleared", clearReason: "max_attempts_exhausted" } });
      expect(await exhaustionRows(issueId)).toEqual([expect.objectContaining({
        details: expect.objectContaining({ recoveryOutcome: "owner_wake_not_queued" }),
      })]);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId)))
        .toEqual([expect.objectContaining({ body: expect.stringContaining("owner wake could not be queued") })]);
      await db.update(agents).set({ status: "active" }).where(eq(agents.id, agentId));
      await heartbeat.tickTimers(new Date("2026-04-11T13:02:30.000Z"));
      expect(await exhaustionRows(issueId)).toHaveLength(1);
      expect(await recoveryWakeups(agentId)).toHaveLength(0);
    });

    it.each(["company", "agent"] as const)(
      "preserves company budget pause and terminalizes an exhausted monitor whose agent budget blocks recovery (%s)",
      async (scope) => {
        const monitor = { maxAttempts: 1, recoveryPolicy: "wake_owner" };
        const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
        await rearm(issueId, "assignee", monitor);
        if (scope === "company") {
          await db.update(companies).set({ status: "paused", pauseReason: "budget" }).where(eq(companies.id, companyId));
        } else {
          await db.update(agents).set({ status: "paused", pauseReason: "budget" }).where(eq(agents.id, agentId));
        }
        const wakeRowsBeforeDeferral = (await allWakeups(agentId)).length;

        await heartbeat.tickTimers(recoveryTickAt);
        await heartbeat.tickTimers(new Date("2026-04-11T13:01:30.000Z"));
        expect(await allWakeups(agentId)).toHaveLength(wakeRowsBeforeDeferral);
        const deferred = await readIssue(issueId);
        expect(deferred.monitorNextCheckAt?.toISOString() ?? null).toBe(scope === "company" ? rearmCheckAt : null);
        expect(deferred.monitorWakeRequestedAt).toBeNull();
        expect(deferred.executionState).toMatchObject({ monitor: { status: scope === "company" ? "scheduled" : "cleared" } });
        expect(await exhaustionRows(issueId)).toHaveLength(scope === "company" ? 0 : 1);
        expect((await recoveryWakeups(agentId)).filter((row) => row.status !== "skipped")).toHaveLength(0);

        if (scope === "company") {
          await db.update(companies).set({ status: "active", pauseReason: null }).where(eq(companies.id, companyId));
        } else {
          await db.update(agents).set({ status: "active", pauseReason: null }).where(eq(agents.id, agentId));
        }
        await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"));
        await heartbeat.drainActiveRunExecutions();
        await heartbeat.tickTimers(new Date("2026-04-11T13:03:00.000Z"));
        await heartbeat.drainActiveRunExecutions();
        // Recovered once. The outcome label depends on whether the owner's wake was
        // admitted or parked behind an unrelated execution hold, so only the count is
        // asserted here; the truthful-outcome cells cover the label.
        const rows = await exhaustionRows(issueId);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.details).toMatchObject({ recoveryPolicy: "wake_owner" });
        expect((await recoveryWakeups(agentId)).filter((row) => row.status !== "skipped").length).toBeLessThanOrEqual(1);
        expect((await readIssue(issueId)).monitorNextCheckAt).toBeNull();
      },
    );

    it.each(["normal", "completion_retry"])("an owner that does not accept on-demand wakes gets a truthful outcome and exact reason (%s)", async scenario => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "wake_owner" };
      const { issueId, agentId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);
      await db
        .update(agents)
        .set({ runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } } })
        .where(eq(agents.id, agentId));
      const recoveryOwnersBefore = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
      if (scenario === "completion_retry") {
        await db.execute(sql.raw(`
          create function monitor_owner_refusal_fault() returns trigger language plpgsql as $$
          begin raise exception 'Injected completion failure'; end $$;
          create trigger monitor_owner_refusal_fault before insert on activity_log for each row
            when (new.action = 'issue.monitor_exhausted') execute function monitor_owner_refusal_fault();
        `));
      }
      try {
        await heartbeat.tickTimers(recoveryTickAt);
      } finally {
        if (scenario === "completion_retry") {
          await db.execute(sql.raw("drop trigger monitor_owner_refusal_fault on activity_log; drop function monitor_owner_refusal_fault();"));
        }
      }
      const wakeReceipts = await allWakeups(agentId);
      if (scenario === "completion_retry") {
        expect((await readIssue(issueId)).monitorNextCheckAt).not.toBeNull();
        expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId))).toEqual(recoveryOwnersBefore);
        await heartbeat.tickTimers(new Date(recoveryTickAt.getTime() + 30_000));
        expect(await allWakeups(agentId)).toEqual(wakeReceipts);
      }

      const rows = await exhaustionRows(issueId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toMatchObject({
        recoveryPolicy: "wake_owner", recoveryOutcome: "owner_wake_not_queued",
      });
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      expect(comments).toHaveLength(1);
      expect(comments[0]?.body).toContain("owner wake could not be queued");
      expect(comments[0]?.body).toContain("heartbeat.wakeOnDemand.disabled");
      expect(rows[0]!.details).toMatchObject({ refusalReason: "heartbeat.wakeOnDemand.disabled" });
      expect((await readIssue(issueId)).monitorAttemptCount).toBe(1);
      const activity = await activityService(db).forIssue(issueId);
      expect(activity).toContainEqual(expect.objectContaining({
        details: expect.objectContaining({ refusalReason: "heartbeat.wakeOnDemand.disabled" }),
      }));
      expect(activity.map((row) => row.action)).not.toContain("issue.monitor_recovery_wake_queued");
      const queued = (await recoveryWakeups(agentId)).filter((row) => row.status !== "skipped");
      expect(queued).toHaveLength(0);
    });

    it("a terminated owner permanently refuses the wake: recovery completes once with owner_wake_not_queued", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "wake_owner" };
      const { issueId, agentId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);
      await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, agentId));

      await heartbeat.tickTimers(recoveryTickAt);

      const issue = await readIssue(issueId);
      expect(issue.monitorNextCheckAt).toBeNull();
      expect(issue.monitorWakeRequestedAt).toBeNull();
      expect(issue.executionState).toMatchObject({
        monitor: { status: "cleared", clearReason: "max_attempts_exhausted" },
      });
      const rows = await exhaustionRows(issueId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toMatchObject({ recoveryPolicy: "wake_owner", recoveryOutcome: "owner_wake_not_queued" });
      const wakeRowsAfterRecovery = (await recoveryWakeups(agentId)).length;
      expect(wakeRowsAfterRecovery).toBeLessThanOrEqual(1);
      expect((await recoveryWakeups(agentId)).filter((row) => row.status !== "skipped")).toHaveLength(0);

      await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"));
      await heartbeat.tickTimers(new Date("2026-04-11T13:03:00.000Z"));
      expect(await exhaustionRows(issueId)).toHaveLength(1);
      expect(await recoveryWakeups(agentId)).toHaveLength(wakeRowsAfterRecovery);
    });

    it.each(["owner_terminated", "ancestor_terminated"] as const)(
      "create_recovery_issue with a permanently unassignable owner (%s) opens an unassigned recovery issue and clears once",
      async (scenario) => {
        const monitor = { maxAttempts: 1, recoveryPolicy: "create_recovery_issue" };
        const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
        await rearm(issueId, "assignee", monitor);
        if (scenario === "owner_terminated") {
          await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, agentId));
        } else {
          const managerId = randomUUID();
          await db.insert(agents).values({
            id: managerId,
            companyId,
            name: "Terminated Manager",
            role: "engineer",
            status: "terminated",
            adapterType: "process",
            adapterConfig: {},
            permissions: {},
          });
          seededAgentIds.add(managerId);
          await db.update(agents).set({ reportsTo: managerId }).where(eq(agents.id, agentId));
        }

        await heartbeat.tickTimers(recoveryTickAt);
        await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"));

        const recoveryIssues = await db
          .select()
          .from(issues)
          .then((rows) => rows.filter((row) => row.companyId === companyId && row.originId === issueId));
        expect(recoveryIssues).toHaveLength(1);
        expect(recoveryIssues[0]).toMatchObject({ parentId: issueId, assigneeAgentId: null, originKind: "stranded_issue_recovery" });

        const issue = await readIssue(issueId);
        expect(issue.monitorNextCheckAt).toBeNull();
        expect(issue.executionState).toMatchObject({
          monitor: { status: "cleared", clearReason: "max_attempts_exhausted" },
        });
        expect(issue.executionState).toHaveProperty("monitor.exhaustionRecoveredAt");
        const rows = await exhaustionRows(issueId);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.details).toMatchObject({
          recoveryPolicy: "create_recovery_issue",
          recoveryOutcome: "recovery_issue_created",
        });
      },
    );

    it.each([
      ["escalate_to_board", "issue_comments", ""],
      ["create_recovery_issue", "issues", "when (new.origin_kind = 'stranded_issue_recovery')"],
    ] as const)(
      "%s: a failing recovery effect leaves the monitor armed and retries instead of losing the recovery",
      async (recoveryPolicy, table, when) => {
        const monitor = { maxAttempts: 1, recoveryPolicy };
        const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
        await rearm(issueId, "assignee", monitor);

        await db.execute(sql.raw(`
          create or replace function sup23786_fault() returns trigger language plpgsql as $$
          begin raise exception 'sup23786 injected fault'; end $$;
          create trigger sup23786_fault before insert on ${table} for each row ${when} execute function sup23786_fault();
        `));
        try {
          await heartbeat.tickTimers(recoveryTickAt);
          const failed = await readIssue(issueId);
          expect(failed.monitorNextCheckAt?.toISOString()).toBe(rearmCheckAt);
          expect(failed.monitorWakeRequestedAt).toBeNull();
          expect(failed.executionState).toMatchObject({ monitor: { status: "scheduled" } });
          expect(await recoveryEffects(issueId, agentId, companyId)).toMatchObject({ exhaustions: 0, comments: 0, recoveryIssues: 0 });
        } finally {
          await db.execute(sql.raw(`drop trigger if exists sup23786_fault on ${table}; drop function if exists sup23786_fault();`));
        }

        await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"));
        await heartbeat.drainActiveRunExecutions();
        const effects = await recoveryEffects(issueId, agentId, companyId);
        expect(effects.exhaustions).toBe(1);
        expect(recoveryPolicy === "escalate_to_board" ? effects.comments : effects.recoveryIssues).toBe(1);
        expect((await readIssue(issueId)).monitorNextCheckAt).toBeNull();
      },
    );

    // A failure after the recovery effect but before the completion transaction
    // commits must not make the retry repeat a consumer-visible effect: the next
    // tick records the exhaustion once and every recovery effect stays single.
    it.each([
      ["wake_owner", "issue.monitor_recovery_wake_queued"],
      ["create_recovery_issue", "issue.monitor_recovery_issue_created"],
      ["escalate_to_board", "issue.monitor_escalated_to_board"],
    ] as const)(
      "%s: a completion failure after the effect does not repeat the effect on the next tick",
      async (recoveryPolicy, effectAction) => {
        const monitor = { maxAttempts: 1, recoveryPolicy };
        const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
        await rearm(issueId, "assignee", monitor);
        const effectActivity = async () =>
          (await db.select().from(activityLog).where(eq(activityLog.entityId, issueId))).filter(
            (row) => row.action === effectAction,
          ).length;
        const queuedRecoveryWakeups = async () =>
          (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId))).filter(
            (row) =>
              row.status !== "skipped" &&
              (row.idempotencyKey?.startsWith("issue-monitor-recovery:") ||
                row.idempotencyKey?.startsWith("issue-monitor-recovery-issue:")),
          ).length;

        await db.execute(sql.raw(`
          create or replace function sup23786_completion_fault() returns trigger language plpgsql as $$
          begin raise exception 'sup23786 injected completion fault'; end $$;
          create trigger sup23786_completion_fault before insert on activity_log for each row
            when (new.action = 'issue.monitor_exhausted') execute function sup23786_completion_fault();
        `));
        try {
          await heartbeat.tickTimers(recoveryTickAt);
          await heartbeat.drainActiveRunExecutions();
          const failed = await readIssue(issueId);
          expect(failed.monitorNextCheckAt?.toISOString()).toBe(rearmCheckAt);
          expect(failed.executionState).toMatchObject({ monitor: { status: "scheduled" } });
          expect(await exhaustionRows(issueId)).toHaveLength(0);
        } finally {
          await db.execute(
            sql.raw(
              "drop trigger if exists sup23786_completion_fault on activity_log; drop function if exists sup23786_completion_fault();",
            ),
          );
        }

        await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"));
        await heartbeat.drainActiveRunExecutions();
        await heartbeat.tickTimers(new Date("2026-04-11T13:03:00.000Z"));
        await heartbeat.drainActiveRunExecutions();

        const effects = await recoveryEffects(issueId, agentId, companyId);
        expect(effects.exhaustions).toBe(1);
        expect(await effectActivity()).toBe(1);
        expect(effects.comments).toBe(recoveryPolicy === "escalate_to_board" ? 1 : 0);
        expect(effects.recoveryIssues).toBe(recoveryPolicy === "create_recovery_issue" ? 1 : 0);
        expect(await queuedRecoveryWakeups()).toBe(recoveryPolicy === "escalate_to_board" ? 0 : 1);
        if (recoveryPolicy === "create_recovery_issue") {
          expect((await exhaustionRows(issueId))[0]!.details).toMatchObject({ recoveryOutcome: "recovery_issue_created" });
          const created = (await db.select().from(activityLog).where(eq(activityLog.entityId, issueId))).find(
            (row) => row.action === effectAction,
          );
          expect(created?.details).toMatchObject({ recoveryIssueReused: false });
        }
        expect((await readIssue(issueId)).monitorNextCheckAt).toBeNull();
      },
    );

    // The recovery issue is the per-exhaustion record for create_recovery_issue: it
    // carries the exhaustion in its origin fingerprint. While completion keeps failing,
    // resolving that issue must not let a retry open a second one for the same exhaustion.
    it.each(["done", "cancelled"] as const)(
      "create_recovery_issue: a recovery issue resolved (%s) during a persistent completion failure is not opened again",
      async (resolvedStatus) => {
        const monitor = { maxAttempts: 1, recoveryPolicy: "create_recovery_issue" };
        const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
        await rearm(issueId, "assignee", monitor);

        await db.execute(sql.raw(`
          create or replace function sup23786_completion_fault() returns trigger language plpgsql as $$
          begin raise exception 'sup23786 injected completion fault'; end $$;
          create trigger sup23786_completion_fault before insert on activity_log for each row
            when (new.action = 'issue.monitor_exhausted') execute function sup23786_completion_fault();
        `));
        try {
          await heartbeat.tickTimers(recoveryTickAt);
          await heartbeat.drainActiveRunExecutions();
          expect(await recoveryEffects(issueId, agentId, companyId)).toMatchObject({ exhaustions: 0, recoveryIssues: 1 });

          await db.update(issues).set({ status: resolvedStatus }).where(eq(issues.originId, issueId));

          await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"));
          await heartbeat.drainActiveRunExecutions();
          const failed = await readIssue(issueId);
          expect(failed.monitorNextCheckAt?.toISOString()).toBe(rearmCheckAt);
          expect(await recoveryEffects(issueId, agentId, companyId)).toMatchObject({ exhaustions: 0, recoveryIssues: 1 });
        } finally {
          await db.execute(
            sql.raw(
              "drop trigger if exists sup23786_completion_fault on activity_log; drop function if exists sup23786_completion_fault();",
            ),
          );
        }

        await heartbeat.tickTimers(new Date("2026-04-11T13:03:00.000Z"));
        await heartbeat.drainActiveRunExecutions();

        const effects = await recoveryEffects(issueId, agentId, companyId);
        expect(effects.exhaustions).toBe(1);
        expect(effects.recoveryIssues).toBe(1);
        const queuedRecoveryIssueWakeups = (
          await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId))
        ).filter((row) => row.status !== "skipped" && row.idempotencyKey?.startsWith("issue-monitor-recovery-issue:"));
        expect(queuedRecoveryIssueWakeups.length).toBeLessThanOrEqual(1);
        expect((await exhaustionRows(issueId))[0]!.details).toMatchObject({ recoveryOutcome: "recovery_issue_created" });
        expect((await readIssue(issueId)).monitorNextCheckAt).toBeNull();
      },
    );

    // The per-exhaustion claim does not live on the recovery issue: deleting that issue
    // while the completion keeps failing must not let a retry create a second one.
    it("create_recovery_issue: a recovery issue deleted during a persistent completion failure is not created again", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "create_recovery_issue" };
      const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);

      await db.execute(sql.raw(`
        create or replace function sup23786_completion_fault() returns trigger language plpgsql as $$
        begin raise exception 'sup23786 injected completion fault'; end $$;
        create trigger sup23786_completion_fault before insert on activity_log for each row
          when (new.action = 'issue.monitor_exhausted') execute function sup23786_completion_fault();
      `));
      try {
        await heartbeat.tickTimers(recoveryTickAt);
        await heartbeat.drainActiveRunExecutions();
        const [created] = await db.select().from(issues).where(eq(issues.originId, issueId));
        expect(created).toBeDefined();
        expect(await recoveryEffects(issueId, agentId, companyId)).toMatchObject({ exhaustions: 0, recoveryIssues: 1 });

        await issueService(db).remove(created!.id);

        await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"));
        await heartbeat.drainActiveRunExecutions();
        expect((await readIssue(issueId)).monitorNextCheckAt?.toISOString()).toBe(rearmCheckAt);
        expect(await recoveryEffects(issueId, agentId, companyId)).toMatchObject({ exhaustions: 0, recoveryIssues: 0 });
      } finally {
        await db.execute(
          sql.raw(
            "drop trigger if exists sup23786_completion_fault on activity_log; drop function if exists sup23786_completion_fault();",
          ),
        );
      }

      await heartbeat.tickTimers(new Date("2026-04-11T13:03:00.000Z"));
      await heartbeat.drainActiveRunExecutions();
      const effects = await recoveryEffects(issueId, agentId, companyId);
      expect(effects).toMatchObject({ exhaustions: 1, recoveryIssues: 0 });
      expect((await exhaustionRows(issueId))[0]!.details).toMatchObject({ recoveryOutcome: "recovery_issue_created" });
      expect((await readIssue(issueId)).monitorNextCheckAt).toBeNull();
    });

    // A later, separate exhaustion of the same monitor is a new episode even when it
    // reuses the same schedule time and clear reason: it gets its own recovery.
    it.each(["wake_owner", "create_recovery_issue", "escalate_to_board"] as const)(
      "%s: exhaustion, recovery, re-arm and a second exhaustion at the same schedule run a second recovery",
      async (recoveryPolicy) => {
        const monitor = { maxAttempts: 1, recoveryPolicy };
        const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
        await rearm(issueId, "assignee", monitor);
        await heartbeat.tickTimers(recoveryTickAt);
        await heartbeat.drainActiveRunExecutions();
        const first = await recoveryEffects(issueId, agentId, companyId);
        expect(first.exhaustions).toBe(1);
        await db.update(issues).set({ status: "done" }).where(eq(issues.originId, issueId));

        // The board starts a new epoch with a higher bound; attempt 2 fires normally.
        await rearm(issueId, "board", { maxAttempts: 2, recoveryPolicy });
        await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"));
        await heartbeat.drainActiveRunExecutions();
        expect((await readIssue(issueId)).monitorAttemptCount).toBe(2);
        expect((await exhaustionRows(issueId))).toHaveLength(1);

        // The owner's exhausted re-arm reuses the same nextCheckAt; it exhausts again
        // with the same clear reason.
        await rearm(issueId, "assignee", { maxAttempts: 2, recoveryPolicy });
        expect((await readIssue(issueId)).monitorNextCheckAt?.toISOString()).toBe(rearmCheckAt);
        await heartbeat.tickTimers(new Date("2026-04-11T13:03:00.000Z"));
        await heartbeat.drainActiveRunExecutions();

        const rows = await exhaustionRows(issueId);
        expect(rows).toHaveLength(2);
        expect(rows.map((row) => (row.details as Record<string, unknown>).nextCheckAt)).toEqual([rearmCheckAt, rearmCheckAt]);
        expect(rows.map((row) => (row.details as Record<string, unknown>).clearReason)).toEqual([
          "max_attempts_exhausted",
          "max_attempts_exhausted",
        ]);
        const second = await recoveryEffects(issueId, agentId, companyId);
        if (recoveryPolicy === "wake_owner") {
          expect((await recoveryWakeups(agentId)).filter((row) => row.status !== "skipped")).toHaveLength(2);
          expect(rows.map((row) => (row.details as Record<string, unknown>).recoveryOutcome)).toEqual([
            "owner_wake_queued",
            "owner_wake_queued",
          ]);
        } else if (recoveryPolicy === "create_recovery_issue") {
          expect(second.recoveryIssues).toBe(2);
          expect(rows.map((row) => (row.details as Record<string, unknown>).recoveryOutcome)).toEqual([
            "recovery_issue_created",
            "recovery_issue_created",
          ]);
        } else {
          expect(second.comments).toBe(2);
        }
      },
    );

    // The episode is keyed on the arm. A re-arm while an earlier exhaustion's completion
    // is still failing starts a new episode: the next exhaustion gets its own recovery
    // and never replays the effect recorded for the stuck one.
    it.each([
      ["board", "wake_owner"],
      ["board", "create_recovery_issue"],
      ["assignee", "wake_owner"],
      ["assignee", "create_recovery_issue"],
    ] as const)(
      "%s re-arm during a stuck %s completion gets a new recovery, not a replay",
      async (rearmedBy, recoveryPolicy) => {
        const monitor = { maxAttempts: 1, recoveryPolicy };
        const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
        await rearm(issueId, "assignee", monitor);
        const queuedWakeups = async () =>
          (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId))).filter(
            (row) =>
              row.status !== "skipped" &&
              (recoveryPolicy === "wake_owner"
                ? row.idempotencyKey?.startsWith("issue-monitor-recovery:")
                : row.idempotencyKey?.startsWith("issue-monitor-recovery-issue:")),
          ).length;

        await db.execute(sql.raw(`
          create or replace function sup23786_completion_fault() returns trigger language plpgsql as $$
          begin raise exception 'sup23786 injected completion fault'; end $$;
          create trigger sup23786_completion_fault before insert on activity_log for each row
            when (new.action = 'issue.monitor_exhausted') execute function sup23786_completion_fault();
        `));
        try {
          await heartbeat.tickTimers(recoveryTickAt);
          await heartbeat.drainActiveRunExecutions();
          expect(await exhaustionRows(issueId)).toHaveLength(0);
          expect(await queuedWakeups()).toBe(1);
          await db.update(issues).set({ status: "done" }).where(eq(issues.originId, issueId));

          if (rearmedBy === "board") {
            await rearm(issueId, "board", { maxAttempts: 2, recoveryPolicy, nextCheckAt: "2026-04-11T13:30:00.000Z" });
          } else {
            await rearm(issueId, "assignee", { ...monitor, nextCheckAt: "2026-04-11T13:30:00.000Z" });
          }
        } finally {
          await db.execute(
            sql.raw(
              "drop trigger if exists sup23786_completion_fault on activity_log; drop function if exists sup23786_completion_fault();",
            ),
          );
        }

        await heartbeat.tickTimers(new Date("2026-04-11T13:31:00.000Z"));
        await heartbeat.drainActiveRunExecutions();
        if (rearmedBy === "board") {
          // The board's higher bound lets attempt 2 fire normally; the owner's exhausted
          // re-arm then reaches the recovery.
          expect((await readIssue(issueId)).monitorAttemptCount).toBe(2);
          await rearm(issueId, "assignee", { maxAttempts: 2, recoveryPolicy, nextCheckAt: "2026-04-11T14:00:00.000Z" });
          await heartbeat.tickTimers(new Date("2026-04-11T14:01:00.000Z"));
          await heartbeat.drainActiveRunExecutions();
        }

        const rows = await exhaustionRows(issueId);
        expect(rows).toHaveLength(1);
        expect(await queuedWakeups()).toBe(2);
        if (recoveryPolicy === "wake_owner") {
          expect(rows[0]!.details).toMatchObject({ recoveryOutcome: "owner_wake_queued" });
        } else {
          expect((await recoveryEffects(issueId, agentId, companyId)).recoveryIssues).toBe(2);
          expect(rows[0]!.details).toMatchObject({ recoveryOutcome: "recovery_issue_created" });
        }
        expect((await readIssue(issueId)).monitorNextCheckAt).toBeNull();
      },
    );

    it("a plain retry of the same arm after a completion failure reuses its single claim", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "create_recovery_issue" };
      const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);

      await db.execute(sql.raw(`
        create or replace function sup23786_completion_fault() returns trigger language plpgsql as $$
        begin raise exception 'sup23786 injected completion fault'; end $$;
        create trigger sup23786_completion_fault before insert on activity_log for each row
          when (new.action = 'issue.monitor_exhausted') execute function sup23786_completion_fault();
      `));
      try {
        await heartbeat.tickTimers(recoveryTickAt);
        await heartbeat.drainActiveRunExecutions();
        await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"));
        await heartbeat.drainActiveRunExecutions();
      } finally {
        await db.execute(
          sql.raw(
            "drop trigger if exists sup23786_completion_fault on activity_log; drop function if exists sup23786_completion_fault();",
          ),
        );
      }
      await heartbeat.tickTimers(new Date("2026-04-11T13:03:00.000Z"));
      await heartbeat.drainActiveRunExecutions();

      const claims = await db
        .select()
        .from(issueMonitorRecoveryClaims)
        .where(eq(issueMonitorRecoveryClaims.issueId, issueId));
      expect(claims).toHaveLength(1);
      expect(await recoveryEffects(issueId, agentId, companyId)).toMatchObject({ exhaustions: 1, recoveryIssues: 1 });
    });

    it("a retry whose existing claim is pruned by a concurrent re-arm skips as re-armed", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "create_recovery_issue" };
      const { issueId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);

      await db.execute(sql.raw(`
        create or replace function test_completion_fault() returns trigger language plpgsql as $$
        begin raise exception 'injected completion fault'; end $$;
        create trigger test_completion_fault before insert on activity_log for each row
          when (new.action = 'issue.monitor_exhausted') execute function test_completion_fault();
      `));
      try {
        await heartbeat.tickTimers(recoveryTickAt);
        await heartbeat.drainActiveRunExecutions();
      } finally {
        await db.execute(
          sql.raw(
            "drop trigger if exists test_completion_fault on activity_log; drop function if exists test_completion_fault();",
          ),
        );
      }
      expect(
        await db.select().from(issueMonitorRecoveryClaims).where(eq(issueMonitorRecoveryClaims.issueId, issueId)),
      ).toHaveLength(1);

      await db.execute(sql.raw(`
        create or replace function test_prune_conflicting_claim() returns trigger language plpgsql as $$
        begin
          delete from issue_monitor_recovery_claims
            where issue_id = new.issue_id and arm_generation = new.arm_generation;
          return null;
        end $$;
        create trigger test_prune_conflicting_claim before insert on issue_monitor_recovery_claims
          for each row execute function test_prune_conflicting_claim();
      `));
      const error = vi.spyOn(logger, "error");
      try {
        await heartbeat.tickTimers(new Date("2026-04-11T13:02:00.000Z"));
        await heartbeat.drainActiveRunExecutions();
        expect(error.mock.calls.filter((call) => call[1] === "issue monitor tick failed")).toHaveLength(0);
      } finally {
        error.mockRestore();
        await db.execute(
          sql.raw(
            "drop trigger if exists test_prune_conflicting_claim on issue_monitor_recovery_claims; drop function if exists test_prune_conflicting_claim();",
          ),
        );
      }

      const after = await readIssue(issueId);
      expect(after.monitorWakeRequestedAt).not.toBeNull();
      expect(after.executionState).toMatchObject({ monitor: { status: "scheduled" } });
      expect(await exhaustionRows(issueId)).toHaveLength(0);
    });

    // A re-arm that commits while the recovery effect runs must survive: the completion
    // clear is guarded on the claimed arm and rolls back instead of overwriting it.
    it("a re-arm committed during the recovery effect is kept and the exhaustion is not recorded", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "create_recovery_issue" };
      const { issueId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);
      const rearmedAt = "2026-04-11T15:00:00.000Z";

      await db.execute(sql.raw(`
        create or replace function sup23786_rearm_during_effect() returns trigger language plpgsql as $$
        begin
          update issues set monitor_next_check_at = '${rearmedAt}' where id = new.origin_id::uuid;
          return new;
        end $$;
        create trigger sup23786_rearm_during_effect after insert on issues for each row
          when (new.origin_id = '${issueId}') execute function sup23786_rearm_during_effect();
      `));
      try {
        await heartbeat.tickTimers(recoveryTickAt);
        await heartbeat.drainActiveRunExecutions();
      } finally {
        await db.execute(
          sql.raw(
            "drop trigger if exists sup23786_rearm_during_effect on issues; drop function if exists sup23786_rearm_during_effect();",
          ),
        );
      }

      const after = await readIssue(issueId);
      expect(after.monitorNextCheckAt?.toISOString()).toBe(rearmedAt);
      expect(after.executionState).toMatchObject({ monitor: { status: "scheduled" } });
      expect(await exhaustionRows(issueId)).toHaveLength(0);
    });

    it("escalate_to_board: a concurrent re-arm does not wait on the claim the recovery holds locked", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "escalate_to_board" };
      const { issueId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);
      const rearmedAt = "2026-04-11T15:00:00.000Z";

      const gateKey = 731_002;
      const gateHeld = deferred<void>();
      const gateRelease = deferred<void>();
      const gate = db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${gateKey})`);
        gateHeld.resolve();
        await gateRelease.promise;
      });
      await gateHeld.promise;
      await db.execute(sql.raw(`
        create or replace function test_hold_escalation() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock_shared(${gateKey}); return new; end $$;
        create trigger test_hold_escalation after insert on issue_comments
          for each row when (new.issue_id = '${issueId}') execute function test_hold_escalation();
      `));
      let tick: Promise<unknown> | undefined;
      try {
        tick = heartbeat.tickTimers(recoveryTickAt);
        await waitForLockWaiters(1);
        await db.transaction(async (tx) => {
          await tx.execute(sql`set local lock_timeout = '5s'`);
          await rearm(issueId, "assignee", { ...monitor, nextCheckAt: rearmedAt }, tx);
        });
      } finally {
        gateRelease.resolve();
        await gate;
        await tick;
        await db.execute(
          sql.raw(
            "drop trigger if exists test_hold_escalation on issue_comments; drop function if exists test_hold_escalation();",
          ),
        );
      }
      await heartbeat.drainActiveRunExecutions();

      const after = await readIssue(issueId);
      expect(after.monitorNextCheckAt?.toISOString()).toBe(rearmedAt);
      expect(after.executionState).toMatchObject({ monitor: { status: "scheduled" } });
      expect(await exhaustionRows(issueId)).toHaveLength(0);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toHaveLength(0);
    });

    it("timeout: an agent re-arm after timeoutAt still reaches the recovery", async () => {
      const monitor = {
        timeoutAt: "2026-04-11T12:45:00.000Z",
        recoveryPolicy: "escalate_to_board",
      };
      const { issueId, heartbeat } = await armFireAndSettle(monitor);

      await rearm(issueId, "assignee", monitor);
      expect((await heartbeat.tickTimers(recoveryTickAt)).skipped).toBe(1);

      const rows = await exhaustionRows(issueId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toMatchObject({ clearReason: "timeout_exceeded", recoveryOutcome: "escalated_to_board" });
    });

    it.each([
      ["board-armed", "board", { maxAttempts: 1, recoveryPolicy: "wake_owner" }],
      ["no recoveryPolicy", "assignee", { maxAttempts: 1 }],
    ] as const)("%s monitors still refuse the exhausted re-arm and record nothing", async (_label, scheduledBy, monitor) => {
      const { issueId, agentId, heartbeat } = await armFireAndSettle(monitor);
      const before = await readIssue(issueId);

      await expect(rearm(issueId, scheduledBy, monitor)).rejects.toMatchObject({
        status: 422,
        message: "Monitor bounds are already exhausted",
        details: { clearReason: "max_attempts_exhausted" },
      });

      const after = await readIssue(issueId);
      expect(after.monitorNextCheckAt).toBeNull();
      expect(after.executionPolicy).toEqual(before.executionPolicy);
      expect(after.executionState).toEqual(before.executionState);
      expect((await heartbeat.tickTimers(recoveryTickAt)).skipped).toBe(0);
      expect(await exhaustionRows(issueId)).toHaveLength(0);
      expect(await recoveryWakeups(agentId)).toHaveLength(0);
    });

    it("records one exhaustion when overlapping ticks both claim the due monitor", async () => {
      const { issueId, agentId } = await seedFixture({
        monitorAttemptCount: 1,
        monitor: { maxAttempts: 1, recoveryPolicy: "wake_owner" },
      });
      const heartbeat = heartbeatService(db);
      // Hold the first exhaustion inside its recovery transaction. The later
      // tick is past the stale-claim window: it must not replace the marker
      // while the first tick's guarded wake is still in flight.
      const gateKey = 731_002;
      const gateHeld = deferred<void>();
      const gateRelease = deferred<void>();
      const gate = db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${gateKey})`);
        gateHeld.resolve();
        await gateRelease.promise;
      });
      await gateHeld.promise;
      await db.execute(sql.raw(`
        create or replace function test_hold_monitor_claim() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock_shared(${gateKey}); return new; end $$;
        create trigger test_hold_monitor_claim after insert on issue_monitor_recovery_claims
          for each row execute function test_hold_monitor_claim();
      `));
      const ticks: Promise<unknown>[] = [];
      try {
        ticks.push(heartbeat.tickTimers(new Date("2026-04-11T12:31:00.000Z")));
        const [first] = await waitForLockWaiters(1);
        expect(first!.query.startsWith(claimInsert)).toBe(true);
        ticks.push(heartbeat.tickTimers(new Date("2026-04-11T12:40:00.000Z")));
        await waitForLockWaiters(2);
      } finally {
        gateRelease.resolve();
        await gate;
        await Promise.allSettled(ticks);
        await db.execute(sql.raw(
          "drop trigger if exists test_hold_monitor_claim on issue_monitor_recovery_claims; drop function if exists test_hold_monitor_claim();",
        ));
      }

      expect(await exhaustionRows(issueId)).toHaveLength(1);
      expect(await recoveryWakeups(agentId)).toHaveLength(1);
    });

    // A wait inside Postgres emits no event, so poll pg_stat_activity until `count`
    // sessions wait on a lock, and return the statement each one is running.
    async function waitForLockWaiters(count: number) {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const waiters = (await db.execute(sql`
          select wait_event as "waitEvent", query from pg_stat_activity
          where wait_event_type = 'Lock' and datname = current_database()
        `)) as unknown as Array<{ waitEvent: string; query: string }>;
        if (waiters.length >= count) return waiters;
        if (Date.now() > deadline) throw new Error(`expected ${count} lock waiter(s), saw ${JSON.stringify(waiters)}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    const claimInsert = 'insert into "issue_monitor_recovery_claims"';
    // `Promise.withResolvers` is not in this suite's TypeScript lib.
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((settle) => {
        resolve = settle;
      });
      return { promise, resolve };
    }

    // The per-issue advisory lock keeps two scheduler ticks from reaching the claim
    // insert together, so the overlapping-tick test above never makes two inserts of
    // one claim collide. Here a second claimant holds an uncommitted claim for the same
    // arm while the tick inserts its own: the tick's insert waits on that row, and
    // exactly one of the two claims survives whichever way the other one ends.
    it.each(["commit", "rollback"] as const)(
      "two claim inserts for the same arm collide and exactly one claim wins (competitor %ss)",
      async (competitorEnd) => {
        const monitor = { maxAttempts: 1, recoveryPolicy: "create_recovery_issue" };
        const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
        await rearm(issueId, "assignee", monitor);
        const armed = await readIssue(issueId);

        const competitorRelease = deferred<void>();
        const competitorClaim = deferred<string>();
        const competitorRolledBack = new Error("competitor rolled back");
        const competitor = db
          .transaction(async (tx) => {
            const [row] = await tx
              .insert(issueMonitorRecoveryClaims)
              .values({
                companyId,
                issueId,
                armGeneration: armed.monitorArmGeneration,
                clearReason: "max_attempts_exhausted",
                scheduledAt: armed.monitorNextCheckAt!,
                recoveryPolicy: "create_recovery_issue",
              })
              .returning({ id: issueMonitorRecoveryClaims.id });
            competitorClaim.resolve(row!.id);
            await competitorRelease.promise;
            if (competitorEnd === "rollback") throw competitorRolledBack;
          })
          .catch((err) => {
            if (err !== competitorRolledBack) throw err;
          });
        const competitorId = await competitorClaim.promise;

        const tick = heartbeat.tickTimers(recoveryTickAt);
        // Release the competitor only once the tick's own claim insert is blocked on it.
        try {
          const [waiter] = await waitForLockWaiters(1);
          expect(waiter!.query.startsWith(claimInsert)).toBe(true);
        } finally {
          competitorRelease.resolve();
        }
        await Promise.all([competitor, tick]);
        await heartbeat.drainActiveRunExecutions();

        const claims = await db
          .select()
          .from(issueMonitorRecoveryClaims)
          .where(eq(issueMonitorRecoveryClaims.issueId, issueId));
        expect(claims).toHaveLength(1);
        const [winner] = claims;
        if (competitorEnd === "commit") expect(winner!.id).toBe(competitorId);
        else expect(winner!.id).not.toBe(competitorId);
        // The tick recorded its effect on the winning claim, whichever claimant won it.
        expect(winner).toMatchObject({
          armGeneration: armed.monitorArmGeneration,
          recoveryOutcome: "recovery_issue_created",
        });
        expect(winner!.recoveryIssueId).not.toBeNull();
        expect(await recoveryEffects(issueId, agentId, companyId)).toMatchObject({ exhaustions: 1, recoveryIssues: 1 });
      },
    );

    // Two overlapping ticks of one due arm, held at the first tick's claim insert: the
    // second waits on the per-issue lock instead of inserting a second claim, then finds
    // the monitor cleared and runs nothing.
    it("an overlapping tick waits for the arm's first claimant and never inserts a second claim", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "create_recovery_issue" };
      const { issueId, agentId, companyId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);

      const gateKey = 731_001;
      const gateHeld = deferred<void>();
      const gateRelease = deferred<void>();
      const gate = db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${gateKey})`);
        gateHeld.resolve();
        await gateRelease.promise;
      });
      await gateHeld.promise;
      await db.execute(sql.raw(`
        create or replace function test_hold_monitor_claim() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock_shared(${gateKey}); return new; end $$;
        create trigger test_hold_monitor_claim after insert on issue_monitor_recovery_claims
          for each row execute function test_hold_monitor_claim();
      `));
      const ticks: Promise<unknown>[] = [];
      try {
        ticks.push(heartbeat.tickTimers(recoveryTickAt));
        const [first] = await waitForLockWaiters(1);
        expect(first!.query.startsWith(claimInsert)).toBe(true);
        // Past the first dispatch claim's staleness window, so this tick claims the same row.
        ticks.push(heartbeat.tickTimers(new Date("2026-04-11T13:10:00.000Z")));
        const waiters = await waitForLockWaiters(2);
        expect(waiters.filter((waiter) => waiter.query.startsWith(claimInsert))).toHaveLength(1);
        expect(waiters.some((waiter) => waiter.query.includes("pg_advisory_xact_lock(hashtextextended("))).toBe(true);
      } finally {
        gateRelease.resolve();
        await gate;
        await Promise.allSettled(ticks);
        await db.execute(
          sql.raw(
            "drop trigger if exists test_hold_monitor_claim on issue_monitor_recovery_claims; drop function if exists test_hold_monitor_claim();",
          ),
        );
      }
      await heartbeat.drainActiveRunExecutions();

      expect(
        await db.select().from(issueMonitorRecoveryClaims).where(eq(issueMonitorRecoveryClaims.issueId, issueId)),
      ).toHaveLength(1);
      expect(await recoveryEffects(issueId, agentId, companyId)).toMatchObject({ exhaustions: 1, recoveryIssues: 1 });
    });

    it("a re-arm deletes the claims of superseded arm generations and keeps the current one", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "wake_owner" };
      const { issueId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);
      await heartbeat.tickTimers(recoveryTickAt);
      await heartbeat.drainActiveRunExecutions();

      const claimsFor = () =>
        db.select().from(issueMonitorRecoveryClaims).where(eq(issueMonitorRecoveryClaims.issueId, issueId));
      const recovered = await readIssue(issueId);
      expect(await claimsFor()).toEqual([expect.objectContaining({ armGeneration: recovered.monitorArmGeneration })]);

      // A write that does not arm keeps the claim of the current generation.
      await db.update(issues).set({ title: "Watch external deploy (renamed)" }).where(eq(issues.id, issueId));
      expect(await claimsFor()).toHaveLength(1);

      await rearm(issueId, "board", { maxAttempts: 5, recoveryPolicy: "wake_owner" });
      const rearmed = await readIssue(issueId);
      expect(rearmed.monitorArmGeneration).toBe(recovered.monitorArmGeneration + 1);
      expect(await claimsFor()).toHaveLength(0);
    });

    it("arms and claims past the 32-bit generation range", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "wake_owner" };
      const { issueId, heartbeat } = await armFireAndSettle(monitor);
      // Not an arm: the monitor is cleared, so the trigger leaves the generation alone.
      await db.execute(sql`update issues set monitor_arm_generation = 2147483647 where id = ${issueId}`);

      await rearm(issueId, "assignee", monitor);
      expect((await readIssue(issueId)).monitorArmGeneration).toBe(2_147_483_648);
      await heartbeat.tickTimers(recoveryTickAt);
      await heartbeat.drainActiveRunExecutions();

      const claims = await db
        .select()
        .from(issueMonitorRecoveryClaims)
        .where(eq(issueMonitorRecoveryClaims.issueId, issueId));
      expect(claims).toEqual([expect.objectContaining({ armGeneration: 2_147_483_648, recoveryOutcome: "owner_wake_queued" })]);
      expect(await exhaustionRows(issueId)).toHaveLength(1);
    });

    // `company_id` keeps ON DELETE NO ACTION: the claim goes with its issue, and company
    // deletion deletes the issues before the company row.
    it("deleting the company removes its recovery claims with its issues", async () => {
      const monitor = { maxAttempts: 1, recoveryPolicy: "wake_owner" };
      const { issueId, companyId, heartbeat } = await armFireAndSettle(monitor);
      await rearm(issueId, "assignee", monitor);
      await heartbeat.tickTimers(recoveryTickAt);
      await heartbeat.drainActiveRunExecutions();
      expect(
        await db.select().from(issueMonitorRecoveryClaims).where(eq(issueMonitorRecoveryClaims.companyId, companyId)),
      ).toHaveLength(1);

      // Upstream's agent lifecycle refuses to delete a company with unterminated agents.
      await db.update(agents).set({ status: "terminated", lifecycleState: "terminated" }).where(eq(agents.companyId, companyId));
      expect(await companyService(db).remove(companyId)).toMatchObject({ id: companyId });
      expect(
        await db.select().from(issueMonitorRecoveryClaims).where(eq(issueMonitorRecoveryClaims.companyId, companyId)),
      ).toHaveLength(0);
    });
  });

  it("triggers a due monitor on a blocked issue and wakes the assignee", async () => {
    const { issueId, agentId, nextCheckAt } = await seedFixture({ issueStatus: "blocked" });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    const result = await heartbeat.tickTimers(tickAt);

    expect(result.enqueued).toBe(1);

    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(issue.monitorAttemptCount).toBe(1);
    expect(issue.monitorLastTriggeredAt?.toISOString()).toBe(tickAt.toISOString());
    expect(normalizeIssueExecutionPolicy(issue.executionPolicy ?? null)?.monitor ?? null).toBeNull();
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "triggered",
      lastTriggeredAt: tickAt.toISOString(),
      attemptCount: 1,
    });

    const wakeup = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.reason).toBe("issue_monitor_due");
    expect(wakeup?.payload).toMatchObject({
      issueId,
      nextCheckAt: nextCheckAt.toISOString(),
      source: "scheduled",
    });

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .then((rows) => rows.map((row) => row.action));
    expect(activity).toContain("issue.monitor_triggered");
  });

  describe("due monitor on an unassigned issue", () => {
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    async function readIssue(issueId: string) {
      return db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    }

    async function activityActions(issueId: string) {
      return db
        .select()
        .from(activityLog)
        .where(eq(activityLog.entityId, issueId))
        .then((rows) => rows.map((row) => row.action));
    }

    it.each([
      ["an explicit wake_owner policy", { recoveryPolicy: "wake_owner" }],
      ["no recovery policy (the wake_owner default)", {}],
    ])("raises one board recovery action for %s and stays idempotent", async (_label, monitor) => {
      const { companyId, issueId } = await seedFixture({
        issueStatus: "blocked",
        unassigned: true,
        monitor,
      });
      const heartbeat = heartbeatService(db);

      const first = await heartbeat.tickTimers(tickAt);
      expect(first.skipped).toBe(1);
      expect(first.enqueued).toBe(0);

      const issue = await readIssue(issueId);
      expect(issue.monitorNextCheckAt).toBeNull();
      expect(issue.monitorWakeRequestedAt).toBeNull();
      // The monitor never fired: no attempt and no trigger timestamp are recorded.
      expect(issue.monitorAttemptCount).toBe(0);
      expect(issue.monitorLastTriggeredAt).toBeNull();
      expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
        status: "cleared",
        clearReason: "invalid_assignee",
        attemptCount: 0,
      });

      const actions = await db.select().from(issueRecoveryActions);
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        companyId,
        sourceIssueId: issueId,
        kind: "no_live_path_unowned",
        status: "active",
        ownerType: "board",
        ownerAgentId: null,
        fingerprint: `no_live_path_unowned:${companyId}:${issueId}`,
      });
      expect(actions[0]?.evidence).toMatchObject({
        source: "issue_monitor_unassigned_due",
        monitorNextCheckAt: "2026-04-11T12:30:00.000Z",
      });
      expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);

      const second = await heartbeat.tickTimers(new Date(tickAt.getTime() + 60_000));
      expect(second.checked).toBe(0);
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(1);

      const actionsLogged = await activityActions(issueId);
      expect(actionsLogged.filter((action) => action === "issue.monitor_skipped")).toHaveLength(1);
      expect(actionsLogged.filter((action) => action === "issue.no_live_path_unowned_escalated")).toHaveLength(1);
      expect(actionsLogged).not.toContain("issue.monitor_triggered");
    });

    it("keeps a monitor re-armed between the claim and the clear scheduled", async () => {
      const { companyId, issueId } = await seedFixture({
        issueStatus: "blocked",
        unassigned: true,
        monitor: { recoveryPolicy: "wake_owner" },
      });
      const rearmedAt = new Date("2026-04-11T13:30:00.000Z");
      const rearmedMonitor = {
        nextCheckAt: rearmedAt.toISOString(),
        notes: "Re-armed check",
        scheduledBy: "assignee",
        recoveryPolicy: "wake_owner",
      };
      // A re-arm lands while the recovery-action awaits are still running, after
      // the tick claimed the old schedule and before it clears it.
      recoveryActionHook.afterUpsert = async () => {
        await db
          .update(issues)
          .set({
            monitorNextCheckAt: rearmedAt,
            monitorNotes: "Re-armed check",
            monitorWakeRequestedAt: null,
            executionPolicy: { mode: "normal", commentRequired: true, stages: [], monitor: rearmedMonitor },
            executionState: {
              status: "idle",
              currentStageId: null,
              currentStageIndex: null,
              currentStageType: null,
              currentParticipant: null,
              returnAssignee: null,
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
              monitor: {
                status: "scheduled",
                nextCheckAt: rearmedAt.toISOString(),
                lastTriggeredAt: null,
                attemptCount: 0,
                notes: "Re-armed check",
                scheduledBy: "assignee",
                serviceName: null,
                externalRef: null,
                timeoutAt: null,
                maxAttempts: null,
                recoveryPolicy: "wake_owner",
                clearedAt: null,
                clearReason: null,
              },
            },
          })
          .where(eq(issues.id, issueId));
      };
      const heartbeat = heartbeatService(db);

      const first = await heartbeat.tickTimers(tickAt);
      expect(first.skipped).toBe(1);

      const issue = await readIssue(issueId);
      expect(issue.monitorNextCheckAt?.toISOString()).toBe(rearmedAt.toISOString());
      expect(issue.monitorNotes).toBe("Re-armed check");
      expect(normalizeIssueExecutionPolicy(issue.executionPolicy)?.monitor?.notes).toBe("Re-armed check");
      expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
        status: "scheduled",
        nextCheckAt: rearmedAt.toISOString(),
        clearReason: null,
      });
      // The lost race writes neither a skip record nor a second recovery action.
      expect(await activityActions(issueId)).not.toContain("issue.monitor_skipped");
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(1);

      // The surviving schedule still fires, and the active action is reused.
      recoveryActionHook.afterUpsert = null;
      const second = await heartbeat.tickTimers(new Date(rearmedAt.getTime() + 60_000));
      expect(second.skipped).toBe(1);
      expect((await readIssue(issueId)).monitorNextCheckAt).toBeNull();
      const actions = await db.select().from(issueRecoveryActions);
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        companyId,
        sourceIssueId: issueId,
        kind: "no_live_path_unowned",
        status: "active",
      });
    });

    it("keeps an existing active recovery action of another kind and still consumes the monitor", async () => {
      const { companyId, issueId } = await seedFixture({
        issueStatus: "blocked",
        unassigned: true,
        monitor: { recoveryPolicy: "wake_owner" },
      });
      await issueRecoveryActionService(db).upsertSourceScoped({
        companyId,
        sourceIssueId: issueId,
        kind: "blocked_without_blockers",
        ownerType: "board",
        cause: "blocked_without_blockers",
        fingerprint: `blocked_without_blockers:${companyId}:${issueId}`,
        evidence: {},
        nextAction: "Name the blocker.",
        wakePolicy: null,
        monitorPolicy: null,
        maxAttempts: null,
      });

      await heartbeatService(db).tickTimers(tickAt);

      const actions = await db.select().from(issueRecoveryActions);
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({ kind: "blocked_without_blockers", status: "active" });
      expect((await readIssue(issueId)).monitorNextCheckAt).toBeNull();
      expect(await activityActions(issueId)).not.toContain("issue.no_live_path_unowned_escalated");
    });

    it.each(["create_recovery_issue", "escalate_to_board"] as const)(
      "leaves a %s monitor untouched",
      async (recoveryPolicy) => {
        const { issueId, nextCheckAt } = await seedFixture({
          issueStatus: "blocked",
          unassigned: true,
          monitor: { recoveryPolicy },
        });
        const heartbeat = heartbeatService(db);

        const result = await heartbeat.tickTimers(tickAt);

        expect(result.checked).toBe(0);
        const issue = await readIssue(issueId);
        expect(issue.monitorNextCheckAt?.toISOString()).toBe(nextCheckAt.toISOString());
        expect(issue.monitorWakeRequestedAt).toBeNull();
        expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
        expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
        // Untouched, but not silent: the issue activity names why it cannot fire.
        const rows = await activityService(db).forIssue(issueId);
        expect(rows.map((row) => row.action)).toEqual(["issue.monitor_unfireable"]);
        expect(rows[0]?.details).toMatchObject({
          reason: "no_assignee_agent",
          recoveryPolicy,
          nextCheckAt: nextCheckAt.toISOString(),
        });
      },
    );

    it("does not raise a recovery action for an assigned wake_owner monitor", async () => {
      const { issueId, agentId } = await seedFixture({
        issueStatus: "blocked",
        monitor: { recoveryPolicy: "wake_owner" },
      });

      const result = await heartbeatService(db).tickTimers(tickAt);

      expect(result.enqueued).toBe(1);
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
      const wakeup = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.agentId, agentId))
        .then((rows) => rows[0] ?? null);
      expect(wakeup?.reason).toBe("issue_monitor_due");
      expect((await readIssue(issueId)).monitorAttemptCount).toBe(1);
      expect(await activityActions(issueId)).toContain("issue.monitor_triggered");
    });
  });

  describe("due monitor the dispatcher cannot select", () => {
    const tickAt = new Date("2026-04-11T12:31:00.000Z");

    async function readIssue(issueId: string) {
      return db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
    }

    async function unfireableRows(issueId: string) {
      // Read through the same service the issue activity API returns.
      const rows = await activityService(db).forIssue(issueId);
      return rows.filter((row) => row.action === "issue.monitor_unfireable");
    }

    it("records one unfireable row for a released, unassigned todo issue and keeps the monitor armed", async () => {
      // SUP-25284 shape: an agent release moved the issue to todo and dropped
      // the assignee, leaving the wake_owner monitor scheduled.
      const { issueId, nextCheckAt } = await seedFixture({ issueStatus: "todo", unassigned: true });
      const heartbeat = heartbeatService(db);

      const first = await heartbeat.tickTimers(tickAt);
      expect(first.enqueued).toBe(0);

      const rows = await unfireableRows(issueId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorType: "system", actorId: "heartbeat_scheduler", entityType: "issue" });
      expect(rows[0]?.details).toMatchObject({
        status: "todo",
        assigneeAgentId: null,
        nextCheckAt: nextCheckAt.toISOString(),
        attemptCount: 0,
        notes: "Check deploy",
        recoveryPolicy: "wake_owner",
        reason: "status_not_dispatchable",
        reasons: ["status_not_dispatchable"],
        source: "scheduled",
      });

      // Detection only: no wake, no recovery action, schedule unchanged.
      const issue = await readIssue(issueId);
      expect(issue.monitorNextCheckAt?.toISOString()).toBe(nextCheckAt.toISOString());
      expect(issue.monitorLastTriggeredAt).toBeNull();
      expect(issue.monitorAttemptCount).toBe(0);
      expect(issue.monitorWakeRequestedAt).toBeNull();
      expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
      expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);

      // A later tick does not repeat the report for the same schedule.
      await heartbeat.tickTimers(new Date(tickAt.getTime() + 60_000));
      expect(await unfireableRows(issueId)).toHaveLength(1);
    });

    it("reports a re-armed schedule again once it comes due", async () => {
      const { issueId } = await seedFixture({ issueStatus: "todo", unassigned: true });
      const heartbeat = heartbeatService(db);
      await heartbeat.tickTimers(tickAt);
      expect(await unfireableRows(issueId)).toHaveLength(1);

      const rearmedAt = new Date("2026-04-11T13:30:00.000Z");
      await db.update(issues).set({ monitorNextCheckAt: rearmedAt }).where(eq(issues.id, issueId));

      await heartbeat.tickTimers(new Date("2026-04-11T13:00:00.000Z"));
      expect(await unfireableRows(issueId)).toHaveLength(1);

      await heartbeat.tickTimers(new Date("2026-04-11T13:31:00.000Z"));
      const rows = await unfireableRows(issueId);
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => (row.details as { nextCheckAt?: string }).nextCheckAt)).toContain(rearmedAt.toISOString());
    });

    it("records an assigned todo issue without waking its agent", async () => {
      const { issueId, nextCheckAt } = await seedFixture({ issueStatus: "todo" });

      await heartbeatService(db).tickTimers(tickAt);

      const rows = await unfireableRows(issueId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.details).toMatchObject({ status: "todo", reason: "status_not_dispatchable" });
      expect((await readIssue(issueId)).monitorNextCheckAt?.toISOString()).toBe(nextCheckAt.toISOString());
      expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
    });

    it("does not repeat the report for a schedule stored with sub-millisecond precision", async () => {
      const { issueId } = await seedFixture({ issueStatus: "todo", unassigned: true });
      await db.execute(sql`update issues set monitor_next_check_at = '2026-04-11T12:30:00.123456Z' where id = ${issueId}`);
      const heartbeat = heartbeatService(db);

      await heartbeat.tickTimers(tickAt);
      await heartbeat.tickTimers(new Date(tickAt.getTime() + 60_000));

      const rows = await unfireableRows(issueId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.details).toMatchObject({ nextCheckAt: "2026-04-11T12:30:00.123Z" });
    });

    it("writes exactly one row per due monitor when two ticks overlap", async () => {
      const issueIds: string[] = [];
      for (let index = 0; index < 30; index += 1) {
        const { issueId } = await seedFixture({ issueStatus: "todo", unassigned: true });
        issueIds.push(issueId);
      }
      const first = heartbeatService(db);
      const second = heartbeatService(db);

      await Promise.all([first.tickTimers(tickAt), second.tickTimers(tickAt)]);
      // A later tick picks up anything the skipped overlapping tick left.
      await first.tickTimers(new Date(tickAt.getTime() + 30_000));

      const rows = await db
        .select({ entityId: activityLog.entityId })
        .from(activityLog)
        .where(eq(activityLog.action, "issue.monitor_unfireable"));
      const counts = new Map<string, number>();
      for (const row of rows) counts.set(row.entityId, (counts.get(row.entityId) ?? 0) + 1);
      expect(rows).toHaveLength(issueIds.length);
      for (const issueId of issueIds) expect(counts.get(issueId)).toBe(1);
    });

    it("does not report a fireable monitor whose wake claim is still fresh", async () => {
      // Eligible and due, but the scheduler claimed it a minute ago: an
      // in-flight wake, not an unfireable monitor.
      const { issueId, nextCheckAt } = await seedFixture({ issueStatus: "in_progress" });
      await db
        .update(issues)
        .set({ monitorWakeRequestedAt: new Date(tickAt.getTime() - 60_000) })
        .where(eq(issues.id, issueId));

      const result = await heartbeatService(db).tickTimers(tickAt);

      expect(result.enqueued).toBe(0);
      expect(await unfireableRows(issueId)).toHaveLength(0);
      const issue = await readIssue(issueId);
      expect(issue.monitorNextCheckAt?.toISOString()).toBe(nextCheckAt.toISOString());
      expect(issue.monitorLastTriggeredAt).toBeNull();
    });

    it("records nothing before the schedule comes due", async () => {
      const { issueId } = await seedFixture({ issueStatus: "todo", unassigned: true });

      await heartbeatService(db).tickTimers(new Date("2026-04-11T12:29:00.000Z"));

      expect(await unfireableRows(issueId)).toHaveLength(0);
    });
  });

  it.each(["fresh_continuation", "explicit_user_continuation"] as const)(
    "dispatches a due monitor when an older stopped native run has a leftover %s-superseded finalization",
    async (replacementDenied) => {
      const { companyId, issueId, agentId, nextCheckAt } = await seedFixture();
      const supersededRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: supersededRunId,
        companyId,
        agentId,
        nativeIssueId: issueId,
        runtimeMode: "native",
        status: "failed",
        nativePhase: "observed",
        errorCode: "adapter_failed",
        finishedAt: new Date("2026-04-11T11:00:00.000Z"),
        contextSnapshot: { issueId },
      });
      await db.insert(nativeRunFinalizations).values({
        runId: supersededRunId,
        companyId,
        issueId,
        phase: "observed",
        attempt: 1,
        recoveryState: "resuming_session",
        leaseOwner: "default:resume:stale",
        leaseExpiresAt: new Date("2026-04-11T11:15:00.000Z"),
        failureDetail: { replacementDenied },
      });

      const heartbeat = heartbeatService(db);
      expect(await heartbeat.nextIssueMonitorAt()).toBe(nextCheckAt.getTime());

      const tickAt = new Date("2026-04-11T12:31:00.000Z");
      const result = await heartbeat.tickIssueMonitors(tickAt);
      expect(result.triggered).toBe(1);

      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
      expect(wakes.filter((wake) => wake.reason === "issue_monitor_due")).toHaveLength(1);
    },
  );

  it("still holds a due monitor when an unsuperseded or accepted-result native finalization is pending", async () => {
    const unsuperseded = await seedFixture();
    const unsupersededRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: unsupersededRunId,
      companyId: unsuperseded.companyId,
      agentId: unsuperseded.agentId,
      nativeIssueId: unsuperseded.issueId,
      runtimeMode: "native",
      status: "failed",
      nativePhase: "observed",
      finishedAt: new Date("2026-04-11T11:00:00.000Z"),
      contextSnapshot: { issueId: unsuperseded.issueId },
    });
    await db.insert(nativeRunFinalizations).values({
      runId: unsupersededRunId,
      companyId: unsuperseded.companyId,
      issueId: unsuperseded.issueId,
      phase: "observed",
      attempt: 1,
      recoveryState: "resuming_session",
      failureDetail: null,
    });

    const acceptedResult = await seedFixture();
    const acceptedRunId = randomUUID();
    const contractId = randomUUID();
    const resultId = randomUUID();
    await db.insert(completionContracts).values({
      id: contractId,
      companyId: acceptedResult.companyId,
      issueId: acceptedResult.issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "test",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: {},
      canonicalSha256: contractId,
      createdByActorType: "system",
      createdByActorId: "test",
    });
    await db.insert(heartbeatRuns).values({
      id: acceptedRunId,
      companyId: acceptedResult.companyId,
      agentId: acceptedResult.agentId,
      nativeIssueId: acceptedResult.issueId,
      completionContractId: contractId,
      runtimeMode: "native",
      status: "succeeded",
      nativePhase: "workspace_finalizing",
      finishedAt: new Date("2026-04-11T11:00:00.000Z"),
      contextSnapshot: { issueId: acceptedResult.issueId },
    });
    await db.insert(nativeRunResults).values({
      id: resultId,
      companyId: acceptedResult.companyId,
      issueId: acceptedResult.issueId,
      runId: acceptedRunId,
      completionContractId: contractId,
      serverFingerprint: resultId,
      canonicalSha256: resultId,
      schemaStatus: "accepted",
      resultJson: { terminal: { runTerminalState: "succeeded" } },
    });
    await db.insert(nativeRunFinalizations).values({
      runId: acceptedRunId,
      companyId: acceptedResult.companyId,
      issueId: acceptedResult.issueId,
      phase: "workspace_finalizing",
      attempt: 1,
      resultId,
      failureDetail: { replacementDenied: "fresh_continuation" },
    });

    const heartbeat = heartbeatService(db);
    expect(await heartbeat.nextIssueMonitorAt()).toBeNull();
    expect((await heartbeat.tickIssueMonitors(new Date("2026-04-11T12:31:00.000Z"))).triggered).toBe(0);
  });
});
