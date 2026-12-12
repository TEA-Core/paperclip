import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { setImmediate as immediate } from "node:timers/promises";
import * as runState from "../services/heartbeat/run-state.js";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  agentWakeupRequests,
  agentRuntimeState,
  companies,
  companyMemberships,
  completionContracts,
  costEvents,
  createDb,
  applyPendingMigrations,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  documentRevisions,
  documents,
  environmentLeases,
  nativeRunFinalizations,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issueThreadInteractions,
  issues,
  nativeRunResults,
  statusDecisionEffects,
  statusDecisions,
  workAssessments,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { truncateWithLockRetry } from "./helpers/truncate-with-lock-retry.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import {
  MAX_TURN_CONTINUATION_RETRY_REASON,
  MAX_TURN_CONTINUATION_WAKE_REASON,
  heartbeatService,
} from "../services/heartbeat.ts";
import { bindNativeReviewCommitterWakeToRun } from "../services/native-runtime/native-review-participant.ts";
import { runningProcesses, type AdapterExecutionContext, type AdapterExecutionResult } from "../adapters/index.ts";
import { recoveryService } from "../services/recovery/service.ts";
import { withQueuedCommentIdsInWakePayload } from "../services/issue-queued-comment-queue.ts";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_context: AdapterExecutionContext): Promise<AdapterExecutionResult> => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Stale-queue invalidation test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_STALE_QUEUE_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat stale-queue invalidation tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function ensureIssueRelationsTable(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "issue_relations" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "company_id" uuid NOT NULL,
      "issue_id" uuid NOT NULL,
      "related_issue_id" uuid NOT NULL,
      "type" text NOT NULL,
      "created_by_agent_id" uuid,
      "created_by_user_id" text,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `));
}

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fn();
}

const HEARTBEAT_INVALIDATION_TRUNCATE_SQL = `
  TRUNCATE TABLE
    "issue_thread_interactions",
    "status_decision_effects",
    "status_decisions",
    "work_assessments",
    "native_run_results",
    "completion_contracts",
    "company_skills",
    "issue_comments",
    "issue_documents",
    "document_revisions",
    "documents",
    "issue_relations",
    "issue_tree_holds",
    "issues",
    "heartbeat_run_events",
    "cost_events",
    "activity_log",
    "heartbeat_runs",
    "agent_wakeup_requests",
    "agent_runtime_state",
    "agents",
    "companies"
  RESTART IDENTITY CASCADE
`;

async function cleanupHeartbeatInvalidationFixture(
  db: ReturnType<typeof createDb>,
  heartbeat: ReturnType<typeof heartbeatService>,
) {
  // A run reaches its terminal status before executeRun finishes writing its
  // trailing lifecycle rows, so waiting for heartbeat_runs to leave
  // queued/running is not enough on its own: heartbeat_run_events, issues and
  // issue_comments writes can still be in flight. The TRUNCATE below takes
  // AccessExclusiveLock on every listed table and deadlocks against those late
  // writes (Postgres 40P01). drainActiveRunExecutions awaits the in-flight
  // execution promises (module-level, shared across heartbeatService instances)
  // so the database is quiescent before the lock is taken.
  await heartbeat.drainActiveRunExecutions();
  // Retry anyway: a heartbeat run is not the only possible writer, and the
  // predicate covers both the deadlock/lock-timeout family and the late
  // issue_comments foreign key this fixture used to retry on exclusively.
  await truncateWithLockRetry(db, HEARTBEAT_INVALIDATION_TRUNCATE_SQL, { attempts: 10 });
}

type SeedOptions = {
  agentName?: string;
  agentRole?: string;
  maxConcurrentRuns?: number;
  heartbeatConfig?: Record<string, unknown>;
};

type SeedResult = {
  companyId: string;
  agentId: string;
};

describeEmbeddedPostgres("heartbeat stale queued-run invalidation", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let beforeContinuationDispatchCheck:
    | ((input: { runId: string; issueId: string }) => Promise<void>)
    | null = null;
  let afterContinuationDispatchCheck:
    | ((input: { runId: string; issueId: string }) => Promise<void>)
    | null = null;

  const countExecuteCallsForRun = (runId: string) =>
    mockAdapterExecute.mock.calls.filter(([context]) => context?.runId === runId).length;

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-stale-queue-");
    db = createDb(external ?? tempDb!.connectionString);
    heartbeat = heartbeatService(db, {
      runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" },
      beforeResolvedInteractionContinuationDispatchCheck: async (input) => {
        await beforeContinuationDispatchCheck?.(input);
      },
      afterResolvedInteractionContinuationDispatchCheck: async (input) => {
        await afterContinuationDispatchCheck?.(input);
      },
    });
    await ensureIssueRelationsTable(db);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    beforeContinuationDispatchCheck = null;
    afterContinuationDispatchCheck = null;
    mockAdapterExecute.mockReset();
    mockAdapterExecute.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Stale-queue invalidation test run.",
      provider: "test",
      model: "test-model",
    }));
    runningProcesses.clear();
    // A table poll for "queued" or "running" rows cannot see a wakeup promise
    // that has not yet written its run row. The shared drain helper awaits
    // both in-flight wakeup promises and in-flight run executions first, then
    // re-checks the run table, so a late writer cannot still be in flight when
    // the TRUNCATE below runs.
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await cleanupHeartbeatInvalidationFixture(db, heartbeat);
    await db.delete(authUsers).where(eq(authUsers.id, "responsible-user"));
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyAndAgent(opts: SeedOptions = {}): Promise<SeedResult> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    // Admission intersects agent authority with an existing responsible user
    // and that user's active company membership.
    await db.insert(authUsers).values({
      id: "responsible-user",
      name: "Fixture user",
      email: "responsible-user@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "responsible-user",
      status: "active",
      membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: opts.agentName ?? "ClaudeCoder",
      role: opts.agentRole ?? "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: opts.maxConcurrentRuns ?? 1,
          ...(opts.heartbeatConfig ?? {}),
        },
      },
      permissions: {},
    });
    return { companyId, agentId };
  }

  it.each(["legacy", "native"])("delivers an accepted non-assignee queue after its %s owner finished", async runtimeMode => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const [recipient] = await db.insert(agents).values({ companyId, name: "Saved feedback recipient", role: "engineer",
      status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true } }, permissions: {},
    }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Existing accepted feedback", status: "in_progress", assigneeAgentId: agentId }).returning();
    const [owner] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "assignment", status: "succeeded",
      runtimeMode, nativeIssueId: runtimeMode === "native" ? issue.id : null, startedAt: new Date(), finishedAt: new Date(), contextSnapshot: { issueId: issue.id },
    }).returning();
    if (runtimeMode === "native") await db.insert(nativeRunFinalizations).values({ runId: owner.id, companyId, issueId: issue.id, phase: "committed" });
    const [comment] = await db.insert(issueComments).values({ companyId, issueId: issue.id, body: "Saved feedback for the recipient",
      authorAgentId: agentId, createdByRunId: owner.id,
    }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId, agentId: recipient.id, source: "automation",
      reason: "issue_execution_deferred", status: "deferred_issue_execution", requestedByActorType: "agent", requestedByActorId: agentId,
      payload: withQueuedCommentIdsInWakePayload({ issueId: issue.id, _paperclipWakeContext: {
        issueId: issue.id, wakeReason: "issue_comment_mentioned", wakeSource: "automation",
      } }, [comment.id]),
    }).returning();
    await heartbeat.resumeQueuedRuns();
    const [delivered] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
    expect(delivered.runId).toBeTruthy();
    // The receipt can commit before execution enters liveRunExecutions.
    // Observe actual adapter admission before awaiting its drain.
    await vi.waitFor(async () => {
      const current = await heartbeat.getRun(delivered.runId!);
      expect(countExecuteCallsForRun(delivered.runId!), JSON.stringify({
        status: current?.status, errorCode: current?.errorCode,
      })).toBe(1);
    }, { timeout: 5_000 });
    await heartbeat.waitForRunExecutionDrain(delivered.runId!);
    expect((await heartbeat.getRun(delivered.runId!))?.contextSnapshot).toMatchObject({ wakeCommentIds: [comment.id] });
    await heartbeat.resumeQueuedRuns();
    expect(countExecuteCallsForRun(delivered.runId!)).toBe(1);
    expect((await db.select().from(issueComments).where(eq(issueComments.id, comment.id)))[0]?.body).toBe(comment.body);
    expect((await db.select().from(issues).where(eq(issues.id, issue.id)))[0]?.assigneeAgentId).toBe(agentId);
  });

  it.each(["preparing", "verifying", "resuming"] as const)("keeps assigned work queued through %s, including recovery with timers disabled", async lifecycleState => {
    const { companyId, agentId } = await seedCompanyAndAgent({ heartbeatConfig: { enabled: false } });
    await db.update(agents).set({ status: "paused", lifecycleState }).where(eq(agents.id, agentId));
    const [issue] = await db.insert(issues).values({ companyId, title: "Work accepted during setup", status: "todo", assigneeAgentId: agentId }).returning();
    const run = await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      requestedByActorType: "system", payload: { issueId: issue.id } });
    expect(run?.status).toBe("queued");
    await heartbeat.resumeQueuedRuns();
    expect((await heartbeat.getRun(run!.id))?.status).toBe("queued");
    expect(countExecuteCallsForRun(run!.id)).toBe(0);
    expect((await heartbeat.reconcileStrandedAssignedIssues()).escalated).toBe(0);
    expect((await db.select().from(issues).where(eq(issues.id, issue.id)))[0]).toMatchObject({ status: "todo", assigneeAgentId: agentId });
    await db.update(agents).set({ status: "idle", lifecycleState: "ready" }).where(eq(agents.id, agentId));
    const recovered = heartbeatService(db, { runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" } });
    await recovered.resumeQueuedRuns();
    await recovered.drainActiveRunExecutions();
    expect(countExecuteCallsForRun(run!.id)).toBe(1);
  });

  async function seedQueuedRun(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    wakeReason: string;
    contextExtras?: Record<string, unknown>;
    invocationSource?: "assignment" | "automation";
    scheduledRetryReason?: string | null;
  }) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: input.companyId,
      agentId: input.agentId,
      source: input.invocationSource ?? "assignment",
      triggerDetail: "system",
      reason: input.wakeReason,
      payload: { issueId: input.issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: input.invocationSource ?? "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId,
      scheduledRetryReason: input.scheduledRetryReason ?? null,
      contextSnapshot: {
        issueId: input.issueId,
        wakeReason: input.wakeReason,
        ...(input.contextExtras ?? {}),
      },
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    return { runId, wakeupRequestId };
  }

  async function seedContinuationSummary(input: {
    companyId: string;
    issueId: string;
    agentId: string;
    body: string;
  }) {
    const documentId = randomUUID();
    const revisionId = randomUUID();
    await db.insert(documents).values({
      id: documentId,
      companyId: input.companyId,
      title: "Continuation Summary",
      format: "markdown",
      latestBody: input.body,
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
      createdByAgentId: input.agentId,
      updatedByAgentId: input.agentId,
    });
    await db.insert(documentRevisions).values({
      id: revisionId,
      companyId: input.companyId,
      documentId,
      revisionNumber: 1,
      title: "Continuation Summary",
      format: "markdown",
      body: input.body,
      createdByAgentId: input.agentId,
    });
    await db.insert(issueDocuments).values({
      companyId: input.companyId,
      issueId: input.issueId,
      documentId,
      key: ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
    });
  }

  it("joins a claimed execution whose initial run read has not reached live registration", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const [issue] = await db.insert(issues).values({ companyId, title: "Held preparation", status: "todo", assigneeAgentId: agentId }).returning();
    const queued = await seedQueuedRun({ companyId, agentId, issueId: issue.id, wakeReason: "issue_assigned" });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const factory = runState.createHeartbeatRunState;
    let held = false;
    const spy = vi.spyOn(runState, "createHeartbeatRunState").mockImplementation((...args) => {
      const owner = factory(...args);
      const read = owner.getRun;
      return { ...owner, getRun: async (...readArgs: Parameters<typeof read>) => {
        const row = await read(...readArgs);
        if (!held && row?.id === queued.runId && row.status === "running") {
          held = true; entered.resolve(); await release.promise;
        }
        return row;
      } };
    });
    const recovered = heartbeatService(db, { runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" } });
    try {
      await recovered.resumeQueuedRuns();
      await entered.promise;
      // Receipt admission is earlier than live-run registration. The legacy
      // run-specific drain can return here; the tracked execution must not.
      await recovered.waitForRunExecutionDrain(queued.runId);
      expect(countExecuteCallsForRun(queued.runId)).toBe(0);
      let settled = false;
      const draining = recovered.drainActiveRunExecutions().then(() => { settled = true; });
      await immediate();
      expect(settled).toBe(false);
      release.resolve();
      await draining;
      expect(countExecuteCallsForRun(queued.runId)).toBe(1);
      expect(await recovered.getRun(queued.runId)).toMatchObject({ status: "succeeded", runtimeMode: "legacy" });
    } finally {
      release.resolve();
      await recovered.drainActiveRunExecutions();
      spy.mockRestore();
    }
  });

  it.each([
    { name: "assignments", sameIssue: true, first: "assignment", second: "assignment" },
    { name: "unrelated tasks", sameIssue: false, first: "assignment", second: "assignment" },
    { name: "assignment then direct comment", sameIssue: true, first: "assignment", second: "direct" },
    { name: "direct comment then assignment", sameIssue: true, first: "direct", second: "assignment" },
    { name: "assignment then queued comment", sameIssue: true, first: "assignment", second: "queued" },
    { name: "queued comment then assignment", sameIssue: true, first: "queued", second: "assignment" },
    { name: "queued comments", sameIssue: true, first: "queued", second: "queued" },
  ])("serializes issue claims without serializing unrelated work: $name", async ({ sameIssue, first, second }) => {
    const { companyId, agentId } = await seedCompanyAndAgent({ maxConcurrentRuns: 2 });
    const firstIssueId = randomUUID();
    const secondIssueId = sameIssue ? firstIssueId : randomUUID();
    for (const id of new Set([firstIssueId, secondIssueId])) {
      await db.insert(issues).values({ id, companyId, title: "Concurrent assignment", status: "todo", assigneeAgentId: agentId });
    }
    async function queue(issueId: string, kind: string) {
      const commentId = kind === "assignment" ? null : randomUUID();
      if (commentId) await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorUserId: "local-board", body: "Continue this task." });
      const queued = await seedQueuedRun({ companyId, agentId, issueId,
        wakeReason: commentId ? "issue_commented" : "issue_assigned",
        invocationSource: commentId ? "automation" : "assignment",
        contextExtras: commentId ? { wakeCommentIds: [commentId], wakeCommentId: commentId } : {},
      });
      if (kind === "queued") await db.update(agentWakeupRequests).set({
        payload: withQueuedCommentIdsInWakePayload({ issueId }, [commentId!]),
      }).where(eq(agentWakeupRequests.id, queued.wakeupRequestId));
    }
    await queue(firstIssueId, first);
    await queue(secondIssueId, second);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = Promise.withResolvers<void>();
    const expectedExecutions = sameIssue ? 1 : 2;
    let executions = 0;
    mockAdapterExecute.mockImplementation(async () => {
      if (++executions === expectedExecutions) entered.resolve();
      await gate;
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Assignment finished.", provider: "test", model: "test-model" };
    });
    try {
      await heartbeat.resumeQueuedRuns();
      await entered.promise;
      expect(mockAdapterExecute).toHaveBeenCalledTimes(expectedExecutions);
      const runs = await db.select().from(heartbeatRuns);
      const running = runs.filter((run) => run.status === "running");
      expect(running).toHaveLength(sameIssue ? 1 : 2);
      expect(runs.filter((run) => run.status === "queued")).toHaveLength(sameIssue ? 1 : 0);
      for (const run of running) {
        const [issue] = await db.select().from(issues).where(eq(issues.id, (run.contextSnapshot as { issueId: string }).issueId));
        expect(issue.executionRunId).toBe(run.id);
      }
    } finally {
      release();
      await heartbeat.drainActiveRunExecutions();
    }
  });

  it.each(["active_lease", "pending_cleanup", "failed_cleanup", "finalizer_lease", "workspace_finalization",
    "retained_ready", "retained_missing_receipt", "retained_failed", "retained_wrong_policy"])(
    "waits for durable cleanup from another controller: %s", async (pending) => {
      const { companyId, agentId } = await seedCompanyAndAgent();
      const issueId = randomUUID(), previousId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: "Remote cleanup", status: "todo", assigneeAgentId: agentId });
      await db.insert(heartbeatRuns).values({ id: previousId, companyId, agentId,
        status: "succeeded", runtimeMode: "native", nativeIssueId: issueId,
        invocationSource: "assignment", contextSnapshot: { issueId }, finishedAt: new Date() });
      await db.update(issues).set({ executionRunId: previousId }).where(eq(issues.id, issueId));
      const leaseId = randomUUID();
      const retained = pending.startsWith("retained_");
      const hasLease = retained || ["active_lease", "pending_cleanup", "failed_cleanup"].includes(pending);
      if (hasLease) await db.insert(environmentLeases).values({ id: leaseId, companyId, issueId,
        heartbeatRunId: previousId, provider: "daytona",
        status: retained ? "retained" : pending === "pending_cleanup" ? "pending_cleanup" : "released",
        leasePolicy: pending === "retained_wrong_policy" ? "retain_on_failure" : retained ? "reuse_by_environment" : "ephemeral",
        releasedAt: retained || pending === "active_lease" ? null : new Date(),
        cleanupStatus: ["retained_ready", "retained_wrong_policy"].includes(pending) ? "success"
          : ["failed_cleanup", "retained_failed"].includes(pending) ? "failed" : null });
      await db.insert(nativeRunFinalizations).values({ runId: previousId, companyId, issueId,
        phase: pending === "workspace_finalization" ? "workspace_finalizing" : "committed",
        leaseOwner: pending === "finalizer_lease" ? "another-controller" : null });
      const next = await seedQueuedRun({ companyId, agentId, issueId, wakeReason: "issue_assigned", invocationSource: "assignment" });
      mockAdapterExecute.mockImplementation(async () => {
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
          summary: "Task completed", provider: "test", model: "test-model" };
      });
      // No in-memory executor exists in this service. Durable ownership alone
      // must fence a second controller until cleanup settles. A verified warm
      // retention receipt is already a settled boundary and allows continuation.
      await heartbeat.resumeQueuedRuns();
      if (pending !== "retained_ready") {
        expect((await heartbeat.getRun(next.runId))?.status).toBe("queued");
        expect(mockAdapterExecute).not.toHaveBeenCalled();
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0].executionRunId).toBe(previousId);
        if (hasLease) await db.update(environmentLeases).set({ status: "released", releasedAt: new Date(), cleanupStatus: "success" }).where(eq(environmentLeases.id, leaseId));
        await db.update(nativeRunFinalizations).set({ phase: "committed", leaseOwner: null }).where(eq(nativeRunFinalizations.runId, previousId));
        await heartbeat.resumeQueuedRuns();
      }
      await heartbeat.drainActiveRunExecutions();
      expect((await heartbeat.getRun(next.runId))?.status).toBe("succeeded");
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
    },
  );

  it("skips generic timer wakes with no actionable assigned work before adapter execution", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
        skipTimerWhenNoActionableWork: true,
      },
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "timer",
      triggerDetail: "system",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    const runRows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns);

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.timer.no_actionable_work",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        reason: expect.stringContaining("No assigned todo or in_progress issue"),
      },
    });
    expect(runRows).toHaveLength(0);
  });

  it.each([
    ["empty payload", undefined],
    ["bare commentId without task", { commentId: randomUUID() }],
  ])("skips manual taskless on_demand wakes for Paperclip Runner agents (%s) with a task_required receipt instead of failing a run", async (_label, payload) => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    await db
      .update(agents)
      .set({ adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } })
      .where(eq(agents.id, agentId));

    let observedSkipReason: string | null = null;
    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      manualUserWake: true,
      payload,
      onSkip: (skipReason) => {
        observedSkipReason = skipReason;
      },
      requestedByActorType: "user",
      requestedByActorId: "local-board",
    });

    expect(run).toBeNull();
    expect(observedSkipReason).toBe("heartbeat.task_required");
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    const runRows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns);

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.task_required",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        reason: expect.stringContaining("Paperclip Runner requires a task"),
      },
    });
    expect(runRows).toHaveLength(0);
  });

  it("checks guarded issue status and assignee under the enqueue lock", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const parkedIssueId = randomUUID();
    const reassignedIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: parkedIssueId,
        companyId,
        title: "Parked connection intent",
        status: "backlog" as const,
        priority: "medium" as const,
        assigneeAgentId: agentId,
      },
      {
        id: reassignedIssueId,
        companyId,
        title: "Reassigned connection intent",
        status: "in_progress" as const,
        priority: "medium" as const,
        assigneeAgentId: null,
      },
    ]);

    for (const issueId of [parkedIssueId, reassignedIssueId]) {
      const run = await heartbeat.wakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: { issueId, interactionId: randomUUID() },
        contextSnapshot: { issueId, wakeReason: "issue_commented" },
        requestedByActorType: "user",
        requestedByActorId: "responsible-user",
        issueStateGuard: {
          statuses: ["in_progress"],
          assigneeAgentId: agentId,
        },
      });
      expect(run).toBeNull();
    }

    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await db.select().from(heartbeatRuns)).toHaveLength(0);
    expect(await db.select({ status: agentWakeupRequests.status, reason: agentWakeupRequests.reason })
      .from(agentWakeupRequests)).toEqual([
      { status: "skipped", reason: "issue_state_guard_mismatch" },
      { status: "skipped", reason: "issue_state_guard_mismatch" },
    ]);
  });

  it.each([
    { runtimeMode: "native", status: "done", reassigned: false },
    { runtimeMode: "legacy", status: "done", reassigned: false },
    { runtimeMode: "native", status: "cancelled", reassigned: false },
    { runtimeMode: "native", status: "backlog", reassigned: false },
    { runtimeMode: "native", status: "in_review", reassigned: false },
    { runtimeMode: "native", status: "blocked", reassigned: false },
    { runtimeMode: "native", status: "in_progress", reassigned: true },
  ] as const)("skips stale $runtimeMode productive recovery after status=$status reassigned=$reassigned commits under the enqueue lock", async ({ runtimeMode, status, reassigned }) => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Completion racing with productive recovery",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      runtimeMode,
      status: "succeeded",
      livenessState: "completed",
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      startedAt: new Date(),
      finishedAt: new Date(),
    });

    // Let the real sweep select its in-progress snapshot, then hold the issue
    // lock until the real enqueue transaction is waiting on the newer state.
    const enqueueWakeup = vi.fn(async (...[targetAgentId, options]: Parameters<typeof heartbeat.wakeup>) => {
      let pendingWake!: ReturnType<typeof heartbeat.wakeup>;
      await db.transaction(async (tx) => {
        await tx.update(issues).set({
          status,
          ...(reassigned ? { assigneeAgentId: null, assigneeUserId: "responsible-user" } : {}),
        }).where(eq(issues.id, issueId));
        const [{ pid }] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        pendingWake = heartbeat.wakeup(targetAgentId, options);
        try {
          expect(await waitForCondition(async () => {
            const [{ waiting }] = await db.execute<{ waiting: boolean }>(sql`
              select exists (
                select 1 from pg_stat_activity
                where ${pid} = any(pg_blocking_pids(pid))
              ) as waiting
            `);
            return waiting;
          })).toBe(true);
        } catch (error) {
          // Observe a pending rejection even if the lock assertion fails.
          void pendingWake.catch(() => {});
          throw error;
        }
      });
      return pendingWake;
    });
    const recovery = recoveryService(db, { enqueueWakeup });
    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(enqueueWakeup).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ continuationRequeued: 0, escalated: 0, skipped: 1, issueIds: [] });
    expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)).toEqual([{ id: runId }]);
    expect(await db.select().from(issueComments)).toHaveLength(0);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    const [wakeup] = await db.select().from(agentWakeupRequests);
    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "issue_state_guard_mismatch",
      runId: null,
      payload: {
        heartbeatSkip: {
          expectedStatuses: ["in_progress"],
          actualStatus: status,
          expectedAssigneeAgentId: agentId,
          actualAssigneeAgentId: reassigned ? null : agentId,
        },
      },
    });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ status, assigneeAgentId: reassigned ? null : agentId });
  });

  it("cancels a resolved connection-intent wake parked before queued-run claim", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Connection intent parked after enqueue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    const { runId, wakeupRequestId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_commented",
      invocationSource: "automation",
      contextExtras: {
        interactionId: randomUUID(),
        interactionKind: "connection_intent",
        interactionStatus: "accepted",
        interactionResolvedAt: "2026-08-28T13:30:00.000Z",
        mutation: "interaction",
        source: "connection_intent.resolved",
      },
    });

    await db.update(issues).set({ status: "backlog" }).where(eq(issues.id, issueId));
    await heartbeat.resumeQueuedRuns();

    const [run, wakeup, issue] = await Promise.all([
      db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null),
    ]);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    expect(wakeup).toMatchObject({ status: "skipped", error: expect.stringContaining("no longer in_progress") });
    expect(issue?.status).toBe("backlog");
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  type NativeReviewFixtureOptions = {
    interactionStatus?: "pending" | "rejected";
    wakeReason?: string;
    runAgentId?: string;
    authenticateWake?: boolean;
    queuedRunCount?: number;
  };

  async function seedNativeReviewFixture(opts: NativeReviewFixtureOptions = {}) {
    const interactionStatus = opts.interactionStatus ?? "pending";
    const { companyId, agentId: workerId } = await seedCompanyAndAgent();
    const reviewerId = randomUUID();
    await db.insert(agents).values({
      id: reviewerId,
      companyId,
      name: "ReviewLead",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    if (opts.runAgentId && opts.runAgentId !== reviewerId) {
      await db.insert(agents).values({
        id: opts.runAgentId,
        companyId,
        name: "OtherAgent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
        permissions: {},
      });
    }
    const issueId = randomUUID();
    const sourceRunId = randomUUID();
    const contractId = randomUUID();
    const resultId = randomUUID();
    const assessmentId = randomUUID();
    const decisionId = randomUUID();
    const interactionId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Native review of completed work",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: workerId,
      statusVersion: 1,
      lastStatusDecisionId: decisionId,
    });
    await db.insert(completionContracts).values({
      id: contractId, companyId, issueId, revision: 1, schemaVersion: "1",
      policyVersion: "test", risk: "low", completionAuthority: "agent_claim_policy",
      incompleteCriteriaPolicy: "block", contractJson: {}, canonicalSha256: randomUUID(),
      createdByActorType: "agent", createdByActorId: workerId,
    });
    await db.insert(heartbeatRuns).values({
      id: sourceRunId, companyId, agentId: workerId, status: "succeeded",
      runtimeMode: "native", nativeIssueId: issueId, completionContractId: contractId,
      contextSnapshot: { issueId }, startedAt: new Date(), finishedAt: new Date(),
    });
    await db.insert(nativeRunResults).values({
      id: resultId, companyId, issueId, runId: sourceRunId, completionContractId: contractId,
      serverFingerprint: randomUUID(), schemaStatus: "valid", resultJson: {},
      canonicalSha256: randomUUID(),
    });
    await db.insert(workAssessments).values({
      id: assessmentId, companyId, issueId, runId: sourceRunId, contractId, resultId,
      triggerKind: "test", triggerActorCompanyId: companyId, priorIssueStatus: "in_progress",
      priorStatusVersion: 0, policyVersion: "test", assessmentJson: {}, inputDigest: randomUUID(),
    });
    await db.insert(statusDecisions).values({
      id: decisionId, companyId, issueId, runId: sourceRunId, assessmentId,
      decisionVersion: 1, policyVersion: "test", fromStatus: "in_progress",
      toStatus: "in_review", reasonCode: "completion_review",
      decisionJson: { projectedStatusVersion: 1 }, decisionDigest: randomUUID(),
      applicationState: "applied",
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId, companyId, issueId, kind: "request_confirmation", status: interactionStatus,
      continuationPolicy: "wake_assignee", requestedResolverPolicy: "anyone",
      effectiveResolverPolicy: "anyone", resolverPolicyProvenance: "inherited",
      sourceRunId, addresseeAgentId: reviewerId,
      payload: {
        version: 1, prompt: "Review",
        target: { type: "custom", key: "native_completion_review", revisionId: decisionId },
      },
    });
    const runAgentId = opts.runAgentId ?? reviewerId;
    const wakeReason = opts.wakeReason ?? "native_completion_review";
    const runIds: string[] = [];
    const wakeupRequestIds: string[] = [];
    for (let index = 0; index < (opts.queuedRunCount ?? 1); index += 1) {
      const queued = await seedQueuedRun({
        companyId,
        agentId: runAgentId,
        issueId,
        wakeReason,
        contextExtras: {
          nativeReviewInteractionId: interactionId,
          nativeReviewDecisionId: decisionId,
        },
      });
      runIds.push(queued.runId);
      wakeupRequestIds.push(queued.wakeupRequestId);
      if (opts.authenticateWake ?? true) {
        await db.update(agentWakeupRequests).set({
          idempotencyKey: `native-review:${interactionId}`,
          requestedByActorType: "system",
          requestedByActorId: "native-status-committer",
          payload: {
            issueId,
            nativeReviewInteractionId: interactionId,
            nativeReviewDecisionId: decisionId,
          },
        }).where(eq(agentWakeupRequests.id, queued.wakeupRequestId));
      }
    }
    if (wakeupRequestIds.length > 0) {
      await db.insert(statusDecisionEffects).values({
        companyId, issueId, decisionId, ordinal: 1, effectKind: "bind_reviewer",
        targetType: "issue_thread_interaction", targetId: interactionId,
        idempotencyKey: `native-status:${decisionId}:1`,
        payload: {
          interactionId, ownerAgentId: reviewerId,
          reviewerWakeId: wakeupRequestIds[0],
        },
        deliveryState: "delivered", deliveredAt: new Date(),
      });
    }
    return {
      companyId, workerId, reviewerId, issueId, interactionId, decisionId,
      runId: runIds[0]!, runIds, wakeupRequestId: wakeupRequestIds[0]!, wakeupRequestIds,
    };
  }

  async function readRunState(runId: string) {
    return db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
  }

  async function resumeAndReadRun(runId: string, service: ReturnType<typeof heartbeatService> = heartbeat) {
    await service.resumeQueuedRuns();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const settled = await waitForCondition(async () => {
        const run = await readRunState(runId);
        return run?.status !== "queued" && run?.status !== "running";
      });
      if (settled) break;
    }
    return readRunState(runId);
  }

  // Faults only queries matching the predicate (by table and bound params),
  // optionally only the first matching query. All other queries pass through.
  function createFaultedHeartbeat(
    shouldFail: (input: { table: unknown; params: unknown[] }) => boolean,
    opts: { once?: boolean } = {},
  ) {
    const injectedError = new Error("injected native-review lookup failure");
    let faulted = 0;
    const wrapBuilder = (builder: any, table: unknown): any => new Proxy(builder, {
      get(bt, bp) {
        const value = Reflect.get(bt, bp, bt);
        if (bp === "then") {
          return (onFulfilled: unknown, onRejected: unknown) => {
            let targeted = false;
            try {
              // Upstream's chat-delivery read (joined through agent_wakeup_requests) is outside the
              // native-review lookups under test and has no fail-closed contract; leave it alone.
              targeted = table !== undefined && !bt.toSQL().sql.includes('"chat_deliveries"') &&
                shouldFail({ table, params: bt.toSQL().params as unknown[] });
            } catch {
              targeted = false;
            }
            if (targeted && (!opts.once || faulted === 0)) {
              faulted += 1;
              return Promise.reject(injectedError).then(onFulfilled as any, onRejected as any);
            }
            return (value as any).call(bt, onFulfilled, onRejected);
          };
        }
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const result = (value as any).apply(bt, args);
          if (bp === "from") return wrapBuilder(result, args[0]);
          return result && typeof result === "object" &&
            (typeof result.from === "function" || typeof result.where === "function" || typeof result.then === "function")
            ? wrapBuilder(result, table)
            : result;
        };
      },
    });
    const wrapSelect = (target: object): any => new Proxy(target, {
      get(t, prop, receiver) {
        if (prop === "transaction") {
          const value = Reflect.get(t, prop, receiver) as any;
          return (fn: (tx: unknown) => Promise<unknown>) =>
            value.call(t, (tx: object) => fn(wrapSelect(tx)));
        }
        if (prop !== "select") return Reflect.get(t, prop, receiver);
        return (...args: unknown[]) => wrapBuilder((t as any).select(...args), undefined);
      },
    });
    const faultedDb = new Proxy(db, {
      get(t, prop, receiver) {
        if (prop === "select" || prop === "transaction") return wrapSelect(t)[prop];
        return Reflect.get(t, prop, receiver);
      },
    }) as typeof db;
    return heartbeatService(faultedDb, {
      runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" },
    });
  }

  it("claims a bare native-review queued run for the reviewer instead of cancelling it as assignee-changed", async () => {
    const fixture = await seedNativeReviewFixture();
    const run = await resumeAndReadRun(fixture.runId);
    const [wakeup] = await db.select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, fixture.wakeupRequestId));
    expect(run?.errorCode).not.toBe("issue_assignee_changed");
    expect(run?.status).toBe("succeeded");
    expect(wakeup?.status).not.toBe("skipped");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(1);
  });

  it("still cancels a native-review queued run whose interaction is no longer pending", async () => {
    const fixture = await seedNativeReviewFixture({ interactionStatus: "rejected" });
    const run = await resumeAndReadRun(fixture.runId);
    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("issue_assignee_changed");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(0);
  });

  it("cancels an ordinary issue_assigned wake carrying copied native-review markers", async () => {
    const fixture = await seedNativeReviewFixture({
      wakeReason: "issue_assigned",
      authenticateWake: false,
    });
    const run = await resumeAndReadRun(fixture.runId);
    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("issue_assignee_changed");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(0);
  });

  it("cancels a native-review queued run queued for an agent who is not the review addressee", async () => {
    const otherAgentId = randomUUID();
    const fixture = await seedNativeReviewFixture({ runAgentId: otherAgentId });
    const run = await resumeAndReadRun(fixture.runId);
    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("issue_assignee_changed");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(0);
  });

  it("cancels a native-review queued run whose assignment belongs to another company", async () => {
    const fixture = await seedNativeReviewFixture();
    const { companyId: foreignCompanyId, agentId: foreignWorkerId } = await seedCompanyAndAgent();
    const foreignReviewerId = randomUUID();
    await db.insert(agents).values({
      id: foreignReviewerId,
      companyId: foreignCompanyId,
      name: "ForeignReviewLead",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    const foreignIssueId = randomUUID();
    await db.insert(issues).values({
      id: foreignIssueId,
      companyId: foreignCompanyId,
      title: "Foreign issue with copied review markers",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: foreignWorkerId,
      statusVersion: 1,
      lastStatusDecisionId: fixture.decisionId,
    });
    const { runId } = await seedQueuedRun({
      companyId: foreignCompanyId,
      agentId: foreignReviewerId,
      issueId: foreignIssueId,
      wakeReason: "native_completion_review",
      contextExtras: {
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
      },
    });
    await db.update(agentWakeupRequests).set({
      idempotencyKey: `native-review:${fixture.interactionId}`,
      payload: {
        issueId: foreignIssueId,
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
      },
    }).where(eq(agentWakeupRequests.agentId, foreignReviewerId));

    const run = await resumeAndReadRun(runId);
    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("issue_assignee_changed");
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  it("executes only one of two queued runs for the same native-review assignment", async () => {
    const fixture = await seedNativeReviewFixture({ queuedRunCount: 2 });
    await heartbeat.resumeQueuedRuns();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const settled = await waitForCondition(async () => {
        const states = await Promise.all(fixture.runIds.map((runId) => readRunState(runId)));
        return states.every((run) => run?.status !== "queued" && run?.status !== "running");
      });
      if (settled) break;
    }
    const states = await Promise.all(fixture.runIds.map((runId) => readRunState(runId)));
    expect(states.filter((run) => run?.status === "succeeded")).toHaveLength(1);
    expect(states.filter((run) => run?.status === "cancelled")).toHaveLength(1);
    expect(fixture.runIds.reduce((total, runId) => total + countExecuteCallsForRun(runId), 0)).toBe(1);
  });

  it("keeps the sweep going when the native-review assignment lookup fails", async () => {
    const fixture = await seedNativeReviewFixture();
    const { companyId: ordinaryCompanyId, agentId: ordinaryAgentId } = await seedCompanyAndAgent();
    const ordinaryIssueId = randomUUID();
    await db.insert(issues).values({
      id: ordinaryIssueId,
      companyId: ordinaryCompanyId,
      title: "Ordinary assigned work in another company",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: ordinaryAgentId,
    });
    const ordinary = await seedQueuedRun({
      companyId: ordinaryCompanyId,
      agentId: ordinaryAgentId,
      issueId: ordinaryIssueId,
      wakeReason: "issue_assigned",
    });

    // Fault only the assignment lookup for this interaction: a query whose
    // bound parameters carry the interaction id. Every other query, including
    // the ordinary run's own interaction reads, passes through untouched.
    const faultedHeartbeat = createFaultedHeartbeat(({ params }) =>
      params.includes(fixture.interactionId));

    await expect(faultedHeartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await faultedHeartbeat.drainActiveRunExecutions();
    await waitForCondition(async () => {
      const run = await readRunState(ordinary.runId);
      return run?.status !== "queued" && run?.status !== "running";
    });
    // The faulted heartbeat runs on a Proxy of the db, which upstream's dedicated-connection setup
    // (withDedicatedDbConnection, keyed by the createDb object) rejects, so the ordinary run is admitted
    // but cannot execute here. The sweep reaching and claiming it is what this case guards.
    expect((await readRunState(ordinary.runId))?.status).not.toBe("queued");
    expect((await readRunState(fixture.runId))?.status).toBe("queued");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(0);
  });

  it("cancels a cloned server-actor native-review wake that the committer never bound to its run", async () => {
    const fixture = await seedNativeReviewFixture({ queuedRunCount: 0 });
    // The genuine committer wake exists but was never dispatched to a run.
    const genuineWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: genuineWakeId,
      companyId: fixture.companyId,
      agentId: fixture.reviewerId,
      source: "automation",
      triggerDetail: "system",
      reason: "native_completion_review",
      payload: {
        issueId: fixture.issueId,
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
      },
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: "native-status-committer",
      idempotencyKey: `native-review:${fixture.interactionId}`,
    });
    await db.insert(statusDecisionEffects).values({
      companyId: fixture.companyId, issueId: fixture.issueId, decisionId: fixture.decisionId,
      ordinal: 1, effectKind: "bind_reviewer",
      targetType: "issue_thread_interaction", targetId: fixture.interactionId,
      idempotencyKey: `native-status:${fixture.decisionId}:1`,
      payload: {
        interactionId: fixture.interactionId, ownerAgentId: fixture.reviewerId,
        reviewerWakeId: genuineWakeId,
      },
      deliveryState: "delivered", deliveredAt: new Date(),
    });
    // A clone copies every wake-provenance field, including the server actor.
    const clone = await seedQueuedRun({
      companyId: fixture.companyId,
      agentId: fixture.reviewerId,
      issueId: fixture.issueId,
      wakeReason: "native_completion_review",
      contextExtras: {
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
      },
    });
    await db.update(agentWakeupRequests).set({
      idempotencyKey: `native-review:${fixture.interactionId}`,
      requestedByActorType: "system",
      requestedByActorId: "native-status-committer",
      payload: {
        issueId: fixture.issueId,
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
      },
    }).where(eq(agentWakeupRequests.id, clone.wakeupRequestId));

    // While the committer intent is unbound the clone is deferred, never
    // executed; once the intent is bound to the genuine run it is cancelled.
    await heartbeat.resumeQueuedRuns();
    expect((await readRunState(clone.runId))?.status).toBe("queued");
    expect(countExecuteCallsForRun(clone.runId)).toBe(0);

    const genuine = await seedQueuedRun({
      companyId: fixture.companyId,
      agentId: fixture.reviewerId,
      issueId: fixture.issueId,
      wakeReason: "native_completion_review",
      contextExtras: {
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
      },
    });
    await db.update(agentWakeupRequests).set({ runId: genuine.runId })
      .where(eq(agentWakeupRequests.id, genuineWakeId));
    const run = await resumeAndReadRun(clone.runId);
    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("issue_assignee_changed");
    expect(countExecuteCallsForRun(clone.runId)).toBe(0);
  });

  it.each(["review", "approval"] as const)("starts the current %s participant without waiting for the issue-less author", async (stageType) => {
    const fixture = await seedNativeReviewFixture({ queuedRunCount: 0 });
    const authorRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: authorRunId,
      companyId: fixture.companyId,
      agentId: fixture.workerId,
      invocationSource: "timer",
      status: "running",
      contextSnapshot: { wakeReason: "heartbeat_timer" },
      startedAt: new Date(),
    });
    runningProcesses.set(authorRunId, { child: {} as never, graceSec: 0, processGroupId: null });
    await db.update(issues).set({
      originRunId: authorRunId,
      executionRunId: authorRunId,
      executionState: {
        status: "pending", currentStageId: randomUUID(), currentStageIndex: 0,
        currentStageType: stageType,
        currentParticipant: { type: "agent", agentId: fixture.reviewerId, userId: null },
        returnAssignee: { type: "agent", agentId: fixture.workerId, userId: null },
        reviewRequest: null, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, fixture.issueId));
    const woken = await heartbeat.wakeup(fixture.reviewerId, {
      source: "automation",
      triggerDetail: "system",
      reason: "execution_review_requested",
      payload: { issueId: fixture.issueId },
      contextSnapshot: { issueId: fixture.issueId, wakeReason: "execution_review_requested" },
      requestedByActorType: "system",
      requestedByActorId: "issue.execution_stage",
    });
    expect(woken).not.toBeNull();
    const run = await resumeAndReadRun(woken!.id);
    expect(run?.status).toBe("succeeded");
    expect(countExecuteCallsForRun(woken!.id)).toBe(1);
    expect((await readRunState(authorRunId))?.status).toBe("running");
  });

  it("starts a native reviewer while the issue-less author runs and fences the old author", async () => {
    const fixture = await seedNativeReviewFixture();
    const authorRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: authorRunId,
      companyId: fixture.companyId,
      agentId: fixture.workerId,
      invocationSource: "timer",
      status: "running",
      contextSnapshot: { wakeReason: "heartbeat_timer" },
      startedAt: new Date(),
    });
    runningProcesses.set(authorRunId, { child: {} as never, graceSec: 0, processGroupId: null });
    await db.update(issues).set({
      originRunId: authorRunId,
      executionRunId: authorRunId,
    }).where(eq(issues.id, fixture.issueId));

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "agent", companyId: fixture.companyId, agentId: fixture.workerId, runId: authorRunId, source: "agent_jwt" };
      next();
    });
    app.use("/api", issueRoutes(db, {} as Parameters<typeof issueRoutes>[1], {}));
    app.use(errorHandler);
    let rejectedStatus: number | null = null;
    let rejectedCheckoutStatus: number | null = null;
    let executionRunId: string | null = null;
    let cardTitle: string | null = null;
    mockAdapterExecute.mockImplementationOnce(async () => {
      const rejected = await request(app).patch(`/api/issues/${fixture.issueId}`).send({ title: "Old author write" });
      rejectedStatus = rejected.status;
      const checkout = await request(app).post(`/api/issues/${fixture.issueId}/checkout`)
        .send({ agentId: fixture.workerId, expectedStatuses: ["in_review", "in_progress"] });
      rejectedCheckoutStatus = checkout.status;
      const [card] = await db.select().from(issues).where(eq(issues.id, fixture.issueId));
      executionRunId = card?.executionRunId ?? null;
      cardTitle = card?.title ?? null;
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Review", provider: "test", model: "test-model" };
    });
    await heartbeat.resumeQueuedRuns();
    // The admission pass claims the reviewer under the agent start lock and registers its
    // execution before it returns, so draining awaits the adapter call itself. A fixed 3 s
    // poll raced slow CI runners, where workspace preparation before adapter.execute is slower.
    expect((await readRunState(fixture.runId))?.status).not.toBe("queued");
    await heartbeat.drainActiveRunExecutions();
    expect(countExecuteCallsForRun(fixture.runId)).toBe(1);
    expect((await readRunState(fixture.runId))?.status).toBe("succeeded");
    expect((await readRunState(authorRunId))?.status).toBe("running");
    expect(rejectedStatus).toBe(409);
    expect(rejectedCheckoutStatus).toBe(409);
    expect(executionRunId).toBe(fixture.runId);
    expect(cardTitle).toBe("Native review of completed work");
  });

  it("claims a promoted native-review run whose wake receipt reason was rewritten", async () => {
    const fixture = await seedNativeReviewFixture();
    // Promotion keeps the wake row and payload but rewrites its reason to
    // issue_execution_promoted and rebinds it to the promoted run.
    await db.update(agentWakeupRequests).set({
      reason: "issue_execution_promoted",
      requestedByActorId: `native-status-wake-dispatch:${fixture.wakeupRequestId}`,
      payload: {
        issueId: fixture.issueId,
        _paperclipWakeContext: {
          issueId: fixture.issueId,
          nativeReviewInteractionId: fixture.interactionId,
          nativeReviewDecisionId: fixture.decisionId,
          wakeReason: "native_completion_review",
        },
      },
    }).where(eq(agentWakeupRequests.id, fixture.wakeupRequestId));
    const run = await resumeAndReadRun(fixture.runId);
    expect(run?.errorCode).not.toBe("issue_assignee_changed");
    expect(run?.status).toBe("succeeded");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(1);
  });

  it("claims a valid native-review run when the current participant is the worker", async () => {
    const fixture = await seedNativeReviewFixture();
    await db.update(issues).set({
      executionState: {
        status: "pending",
        currentStageId: randomUUID(),
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: fixture.workerId, userId: null },
        returnAssignee: { type: "agent", agentId: fixture.workerId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, fixture.issueId));
    const run = await resumeAndReadRun(fixture.runId);
    expect(run?.errorCode).not.toBe("issue_review_participant_changed");
    expect(run?.status).toBe("succeeded");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(1);
  });

  it("does not let an ordinary run carrying only the interaction id block a valid native review", async () => {
    const fixture = await seedNativeReviewFixture();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: fixture.companyId,
      agentId: fixture.workerId,
      status: "succeeded",
      contextSnapshot: {
        issueId: fixture.issueId,
        nativeReviewInteractionId: fixture.interactionId,
      },
      startedAt: new Date(),
      finishedAt: new Date(),
    });
    const run = await resumeAndReadRun(fixture.runId);
    expect(run?.errorCode).not.toBe("native_review_assignment_already_claimed");
    expect(run?.status).toBe("succeeded");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(1);
  });

  it("cancels a real wakeup clone that copies every native-review field including the server actor", async () => {
    const fixture = await seedNativeReviewFixture({ queuedRunCount: 0 });
    const genuineWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: genuineWakeId,
      companyId: fixture.companyId,
      agentId: fixture.reviewerId,
      source: "automation",
      triggerDetail: "system",
      reason: "native_completion_review",
      payload: {
        issueId: fixture.issueId,
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
        _paperclipWakeContext: {
          issueId: fixture.issueId,
          nativeReviewInteractionId: fixture.interactionId,
          nativeReviewDecisionId: fixture.decisionId,
        },
      },
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: "native-status-committer",
      idempotencyKey: `native-review:${fixture.interactionId}`,
    });
    await db.insert(statusDecisionEffects).values({
      companyId: fixture.companyId, issueId: fixture.issueId, decisionId: fixture.decisionId,
      ordinal: 1, effectKind: "bind_reviewer",
      targetType: "issue_thread_interaction", targetId: fixture.interactionId,
      idempotencyKey: `native-status:${fixture.decisionId}:1`,
      payload: {
        interactionId: fixture.interactionId, ownerAgentId: fixture.reviewerId,
        reviewerWakeId: genuineWakeId,
      },
      deliveryState: "delivered", deliveredAt: new Date(),
    });

    const cloneRun = await heartbeat.wakeup(fixture.reviewerId, {
      source: "automation",
      triggerDetail: "system",
      reason: "native_completion_review",
      payload: {
        issueId: fixture.issueId,
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
        _paperclipWakeContext: {
          issueId: fixture.issueId,
          nativeReviewInteractionId: fixture.interactionId,
          nativeReviewDecisionId: fixture.decisionId,
        },
      },
      contextSnapshot: {
        issueId: fixture.issueId,
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
        _paperclipWakeContext: {
          issueId: fixture.issueId,
          nativeReviewInteractionId: fixture.interactionId,
          nativeReviewDecisionId: fixture.decisionId,
        },
      },
      requestedByActorType: "system",
      requestedByActorId: "native-status-committer",
      idempotencyKey: `native-review:${fixture.interactionId}`,
    });

    const cloneRunId = cloneRun?.id ?? null;
    expect(cloneRunId).not.toBeNull();
    // While the committer intent is unbound the clone is deferred, never
    // executed; once the intent is bound to the genuine run it is cancelled.
    await heartbeat.resumeQueuedRuns();
    expect(cloneRunId ? (await readRunState(cloneRunId))?.status : null).toBe("queued");
    if (cloneRunId) expect(countExecuteCallsForRun(cloneRunId)).toBe(0);

    const genuine = await seedQueuedRun({
      companyId: fixture.companyId,
      agentId: fixture.reviewerId,
      issueId: fixture.issueId,
      wakeReason: "native_completion_review",
      contextExtras: {
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
      },
    });
    await db.update(agentWakeupRequests).set({ runId: genuine.runId })
      .where(eq(agentWakeupRequests.id, genuineWakeId));
    await heartbeat.resumeQueuedRuns();
    const state = cloneRunId ? await readRunState(cloneRunId) : null;
    expect(state?.status).toBe("cancelled");
    if (cloneRunId) expect(countExecuteCallsForRun(cloneRunId)).toBe(0);
  });

  it("cancels an invalid native-review run even when the agent is the current review participant", async () => {
    const fixture = await seedNativeReviewFixture({ interactionStatus: "rejected" });
    await db.update(issues).set({
      executionState: {
        status: "pending",
        currentStageId: randomUUID(),
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: fixture.reviewerId, userId: null },
        returnAssignee: { type: "agent", agentId: fixture.workerId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, fixture.issueId));
    const run = await resumeAndReadRun(fixture.runId);
    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("issue_assignee_changed");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(0);
  });

  it("defers a native-review run until the committer intent is bound to it", async () => {
    const fixture = await seedNativeReviewFixture();
    // Unbound intent, kept out of the dispatcher's candidate set (completed)
    // so only the gate sees it: admission must defer, not cancel or execute.
    await db.update(agentWakeupRequests).set({ runId: null, status: "completed" })
      .where(eq(agentWakeupRequests.id, fixture.wakeupRequestId));

    await heartbeat.resumeQueuedRuns();
    expect((await readRunState(fixture.runId))?.status).toBe("queued");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(0);

    await db.update(agentWakeupRequests).set({ runId: fixture.runId, status: "queued" })
      .where(eq(agentWakeupRequests.id, fixture.wakeupRequestId));
    const run = await resumeAndReadRun(fixture.runId);
    expect(run?.status).toBe("succeeded");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(1);
  });

  it("transfers the committer binding on promotion only for the committer wake or its dispatch", async () => {
    const fixture = await seedNativeReviewFixture();
    const promoted = await seedQueuedRun({
      companyId: fixture.companyId,
      agentId: fixture.reviewerId,
      issueId: fixture.issueId,
      wakeReason: "issue_execution_promoted",
    });
    const committerRunId = async () => db.select({ runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, fixture.wakeupRequestId))
      .then((rows) => rows[0]?.runId ?? null);
    const context = {
      issueId: fixture.issueId,
      nativeReviewInteractionId: fixture.interactionId,
      nativeReviewDecisionId: fixture.decisionId,
    };

    await bindNativeReviewCommitterWakeToRun(db, {
      companyId: fixture.companyId, issueId: fixture.issueId, runId: promoted.runId,
      contextSnapshot: context,
      wake: {
        id: randomUUID(), idempotencyKey: null,
        requestedByActorType: "user", requestedByActorId: "someone",
      },
    });
    expect(await committerRunId()).toBe(fixture.runId);

    await bindNativeReviewCommitterWakeToRun(db, {
      companyId: fixture.companyId, issueId: fixture.issueId, runId: promoted.runId,
      contextSnapshot: context,
      wake: {
        id: fixture.wakeupRequestId, idempotencyKey: `native-review:${fixture.interactionId}`,
        requestedByActorType: "system", requestedByActorId: "native-status-committer",
      },
    });
    expect(await committerRunId()).toBe(promoted.runId);
  });

  it("cancels a native-review wake whose provenance actor is not the server committer", async () => {
    const fixture = await seedNativeReviewFixture();
    await db.update(agentWakeupRequests).set({
      requestedByActorType: "agent",
      requestedByActorId: fixture.reviewerId,
    }).where(eq(agentWakeupRequests.id, fixture.wakeupRequestId));
    const run = await resumeAndReadRun(fixture.runId);
    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("issue_assignee_changed");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(0);
  });

  it("does not execute a native-review run when the wake lookup fails once", async () => {
    const fixture = await seedNativeReviewFixture();
    const faultedHeartbeat = createFaultedHeartbeat(
      ({ table, params }) => table === agentWakeupRequests && params.includes(fixture.wakeupRequestId),
      { once: true },
    );
    await expect(faultedHeartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    expect((await readRunState(fixture.runId))?.status).toBe("queued");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(0);

    const run = await resumeAndReadRun(fixture.runId);
    expect(run?.status).toBe("succeeded");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(1);
  });

  it("does not execute a duplicate native-review run when the sibling lookup fails once", async () => {
    const fixture = await seedNativeReviewFixture();
    const first = await resumeAndReadRun(fixture.runId);
    expect(first?.status).toBe("succeeded");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(1);

    const duplicate = await seedQueuedRun({
      companyId: fixture.companyId,
      agentId: fixture.reviewerId,
      issueId: fixture.issueId,
      wakeReason: "native_completion_review",
      contextExtras: {
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
      },
    });
    await db.update(agentWakeupRequests).set({
      idempotencyKey: `native-review:${fixture.interactionId}`,
      requestedByActorType: "system",
      requestedByActorId: "native-status-committer",
      payload: {
        issueId: fixture.issueId,
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
      },
    }).where(eq(agentWakeupRequests.id, duplicate.wakeupRequestId));

    const faultedHeartbeat = createFaultedHeartbeat(
      ({ table, params }) => table === heartbeatRuns && params.includes(fixture.interactionId),
      { once: true },
    );
    await expect(faultedHeartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    expect((await readRunState(duplicate.runId))?.status).toBe("queued");
    expect(countExecuteCallsForRun(duplicate.runId)).toBe(0);

    const run = await resumeAndReadRun(duplicate.runId);
    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("native_review_assignment_already_claimed");
    expect(countExecuteCallsForRun(duplicate.runId)).toBe(0);
  });

  it("cancels a duplicate native-review run even when more than five ordinary siblings share the interaction", async () => {
    const fixture = await seedNativeReviewFixture();
    const first = await resumeAndReadRun(fixture.runId);
    expect(first?.status).toBe("succeeded");
    expect(countExecuteCallsForRun(fixture.runId)).toBe(1);
    // Ordinary succeeded runs carrying copied markers but no provenance
    // wake, inserted after the genuine review so an unordered bounded
    // sibling window can be filled by them alone.
    for (let index = 0; index < 6; index += 1) {
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId: fixture.companyId,
        agentId: fixture.workerId,
        status: "succeeded",
        contextSnapshot: {
          issueId: fixture.issueId,
          nativeReviewInteractionId: fixture.interactionId,
          nativeReviewDecisionId: fixture.decisionId,
        },
        startedAt: new Date(),
        finishedAt: new Date(),
      });
    }

    const duplicate = await seedQueuedRun({
      companyId: fixture.companyId,
      agentId: fixture.reviewerId,
      issueId: fixture.issueId,
      wakeReason: "native_completion_review",
      contextExtras: {
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
      },
    });
    await db.update(agentWakeupRequests).set({
      idempotencyKey: `native-review:${fixture.interactionId}`,
      requestedByActorType: "system",
      requestedByActorId: "native-status-committer",
      payload: {
        issueId: fixture.issueId,
        nativeReviewInteractionId: fixture.interactionId,
        nativeReviewDecisionId: fixture.decisionId,
      },
    }).where(eq(agentWakeupRequests.id, duplicate.wakeupRequestId));

    const run = await resumeAndReadRun(duplicate.runId);
    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("native_review_assignment_already_claimed");
    expect(countExecuteCallsForRun(duplicate.runId)).toBe(0);
  });

  it("does not re-open a resolved connection-intent issue parked after claim", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Connection intent parked between claim and checkout",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    const { runId, wakeupRequestId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_commented",
      invocationSource: "automation",
      contextExtras: {
        interactionId: randomUUID(),
        interactionKind: "connection_intent",
        interactionStatus: "accepted",
        interactionResolvedAt: "2026-08-28T13:30:00.000Z",
        mutation: "interaction",
        source: "connection_intent.resolved",
      },
    });

    await db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION park_connection_intent_after_claim()
      RETURNS trigger AS $trigger$
      BEGIN
        IF NEW.id = '${runId}'::uuid AND NEW.status = 'running' THEN
          UPDATE issues SET status = 'backlog' WHERE id = '${issueId}'::uuid;
        END IF;
        RETURN NEW;
      END;
      $trigger$ LANGUAGE plpgsql;

      CREATE TRIGGER park_connection_intent_after_claim
      AFTER UPDATE OF status ON heartbeat_runs
      FOR EACH ROW EXECUTE FUNCTION park_connection_intent_after_claim();
    `));

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [run, wakeup, issue] = await Promise.all([
      db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null),
    ]);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    expect(wakeup).toMatchObject({ status: "skipped", error: expect.stringContaining("no longer in_progress") });
    expect(issue?.status).toBe("backlog");
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  it.each([
    {
      mutation: "parked",
      expectedErrorCode: "issue_not_in_progress",
      expectedError: "no longer in_progress",
    },
    {
      mutation: "reassigned",
      expectedErrorCode: "issue_assignee_changed",
      expectedError: "changed assignee",
    },
  ])(
    "cancels a resolved connection-intent wake $mutation after checkout but before adapter dispatch",
    async ({ mutation, expectedErrorCode, expectedError }) => {
      const { companyId, agentId } = await seedCompanyAndAgent();
      const replacementAgentId = randomUUID();
      if (mutation === "reassigned") {
        await db.insert(agents).values({
          id: replacementAgentId,
          companyId,
          name: "ReplacementCoder",
          role: "engineer",
          status: "active",
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
          permissions: {},
        });
      }
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: `Connection intent ${mutation} at final dispatch`,
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
      });
      const { runId, wakeupRequestId } = await seedQueuedRun({
        companyId,
        agentId,
        issueId,
        wakeReason: "issue_commented",
        invocationSource: "automation",
        contextExtras: {
          interactionId: randomUUID(),
          interactionKind: "connection_intent",
          interactionStatus: "accepted",
          interactionResolvedAt: "2026-08-28T13:30:00.000Z",
          mutation: "interaction",
          source: "connection_intent.resolved",
        },
      });
      beforeContinuationDispatchCheck = async ({ runId: guardedRunId, issueId: guardedIssueId }) => {
        expect(guardedRunId).toBe(runId);
        expect(guardedIssueId).toBe(issueId);
        await db
          .update(issues)
          .set(mutation === "parked"
            ? { status: "backlog", updatedAt: new Date() }
            : { assigneeAgentId: replacementAgentId, updatedAt: new Date() })
          .where(eq(issues.id, issueId));
      };

      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      await waitForCondition(async () => {
        const [run, wakeup] = await Promise.all([
          db.select({ status: heartbeatRuns.status })
            .from(heartbeatRuns)
            .where(eq(heartbeatRuns.id, runId))
            .then((rows) => rows[0] ?? null),
          db.select({ status: agentWakeupRequests.status })
            .from(agentWakeupRequests)
            .where(eq(agentWakeupRequests.id, wakeupRequestId))
            .then((rows) => rows[0] ?? null),
        ]);
        return run?.status === "cancelled" && wakeup?.status === "skipped";
      });

      const [run, wakeup, issue] = await Promise.all([
        db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, runId))
          .then((rows) => rows[0] ?? null),
        db.select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
          .from(agentWakeupRequests)
          .where(eq(agentWakeupRequests.id, wakeupRequestId))
          .then((rows) => rows[0] ?? null),
        db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
          .from(issues)
          .where(eq(issues.id, issueId))
          .then((rows) => rows[0] ?? null),
      ]);
      expect(run).toMatchObject({ status: "cancelled", errorCode: expectedErrorCode });
      expect(wakeup).toMatchObject({ status: "skipped", error: expect.stringContaining(expectedError) });
      expect(issue).toMatchObject(mutation === "parked"
        ? { status: "backlog", assigneeAgentId: agentId }
        : { status: "in_progress", assigneeAgentId: replacementAgentId });
      expect(countExecuteCallsForRun(runId)).toBe(0);
    },
  );

  it("cancels an environment-blocker fresh-session retry whose task is reassigned before adapter dispatch", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const replacementAgentId = randomUUID();
    await db.insert(agents).values({ id: replacementAgentId, companyId, name: "ReplacementCoder", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Environment blocker retry reassigned at final dispatch",
      status: "in_progress", priority: "medium", assigneeAgentId: agentId });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, wakeReason: "native_environment_blocker",
      invocationSource: "automation", scheduledRetryReason: "native_environment_blocker",
      contextExtras: { retryReason: "native_environment_blocker", forceFreshSession: true } });
    let guarded = false;
    beforeContinuationDispatchCheck = async ({ runId: guardedRunId }) => {
      if (guardedRunId !== runId) return;
      guarded = true;
      await db.update(issues).set({ assigneeAgentId: replacementAgentId, updatedAt: new Date() }).where(eq(issues.id, issueId));
    };

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [run] = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(guarded).toBe(true);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  it("rejects ownership changes immediately before the final continuation handoff", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Connection intent parked at the atomic dispatch gate",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    const { runId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_commented",
      invocationSource: "automation",
      contextExtras: {
        interactionId: randomUUID(),
        interactionKind: "connection_intent",
        interactionStatus: "accepted",
        interactionResolvedAt: "2026-08-28T13:30:00.000Z",
        mutation: "interaction",
        source: "connection_intent.resolved",
      },
    });

    const ordering: string[] = [];
    let parkPromise: Promise<unknown> | null = null;
    afterContinuationDispatchCheck = async ({ runId: guardedRunId, issueId: guardedIssueId }) => {
      expect(guardedRunId).toBe(runId);
      expect(guardedIssueId).toBe(issueId);
      ordering.push("validated");
      parkPromise = Promise.resolve(
        db
          .update(issues)
          .set({
            status: "backlog",
            checkoutRunId: null,
            executionRunId: null,
            executionAgentNameKey: null,
            executionLockedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(issues.id, issueId))
          .returning({ id: issues.id }),
      ).then((rows) => {
        expect(rows).toHaveLength(1);
        ordering.push("parked");
      });
      // Admission is committed before adapter-owned setup. This concurrent
      // update must not wait on a lock held by the adapter callback.
      await new Promise((resolve) => setTimeout(resolve, 25));
      await parkPromise;
      expect(ordering).toEqual(["validated", "parked"]);
    };
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    await parkPromise;

    expect((await heartbeat.getRun(runId))?.status).toBe("cancelled");
    const issue = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("backlog");
    expect(ordering).toEqual(["validated", "parked"]);
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  it("leaves ineligible timers disarmed without writing skipped wakes or moving their baseline", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
        intervalSec: 60,
        skipTimerWhenNoActionableWork: true,
      },
    });
    const now = new Date();
    await db
      .update(agents)
      .set({ lastHeartbeatAt: new Date(now.getTime() - 120_000) })
      .where(eq(agents.id, agentId));

    const firstTick = await heartbeat.tickTimers(now);
    const secondTick = await heartbeat.tickTimers(now);

    expect(firstTick.skipped).toBe(0);
    expect(await heartbeat.nextAgentTimerAt()).toBeNull();
    expect(secondTick.skipped).toBe(0);
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const wakeups = await db
      .select({ reason: agentWakeupRequests.reason })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    const [agent] = await db
      .select({ lastHeartbeatAt: agents.lastHeartbeatAt })
      .from(agents)
      .where(eq(agents.id, agentId));

    expect(wakeups).toEqual([]);
    expect(agent?.lastHeartbeatAt).toBeInstanceOf(Date);
    expect(agent?.lastHeartbeatAt?.getTime()).toBe(now.getTime() - 120_000);
  });

  it("atomically claims a due timer interval across overlapping scheduler ticks", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
        intervalSec: 60,
      },
    });
    const now = new Date();
    await db
      .update(agents)
      .set({
        createdAt: new Date(now.getTime() - 120_000),
        lastHeartbeatAt: null,
      })
      .where(eq(agents.id, agentId));

    const results = await Promise.all([
      heartbeat.tickTimers(now),
      heartbeat.tickTimers(now),
    ]);

    expect(results.reduce((total, result) => total + result.enqueued, 0)).toBe(1);

    const runs = await db
      .select({
        id: heartbeatRuns.id,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    const [agent] = await db
      .select({ lastHeartbeatAt: agents.lastHeartbeatAt })
      .from(agents)
      .where(eq(agents.id, agentId));

    expect(runs).toHaveLength(1);
    expect(runs[0]?.contextSnapshot).toMatchObject({
      timerClaimWasFirstHeartbeat: true,
    });
    expect(agent?.lastHeartbeatAt?.getTime()).toBeGreaterThanOrEqual(now.getTime());
  });

  it("allows generic timer wakes when the agent has assigned todo work", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
        skipTimerWhenNoActionableWork: true,
      },
    });
    await db.insert(issues).values({
      id: randomUUID(),
      companyId,
      title: "Assigned work",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "timer",
      triggerDetail: "system",
    });

    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();

    expect(countExecuteCallsForRun(run!.id)).toBe(1);
  });

  it("allows legacy generic timer wakes by default when no skip policy is set", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
      },
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "timer",
      triggerDetail: "system",
    });

    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    expect(countExecuteCallsForRun(run!.id)).toBe(1);
  });

  it("allows explicit proactive generic timer wakes without assigned issue work", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
        skipTimerWhenNoActionableWork: false,
      },
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "timer",
      triggerDetail: "system",
    });

    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    expect(countExecuteCallsForRun(run!.id)).toBe(1);
  });

  it("skips wakes before queueing when per-agent daily run cap is reached", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 1,
      },
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "succeeded",
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: new Date(),
      contextSnapshot: {},
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.daily_run_limit",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        observed: 1,
        limit: 1,
      },
    });
  });

  it("treats zero daily run cap as a hard stop", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 0,
      },
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.daily_run_limit",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        observed: 0,
        limit: 0,
      },
    });
  });

  it("counts started cancelled runs toward the per-agent daily run cap", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 1,
      },
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "cancelled",
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: new Date(),
      contextSnapshot: {},
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.daily_run_limit",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        observed: 1,
        limit: 1,
      },
    });
  });

  it("coalesces same-issue wakes before enforcing the daily run cap", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 1,
      },
    });
    const issueId = randomUUID();
    const wakeupRequestId = randomUUID();
    const queuedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "succeeded",
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: new Date(),
      contextSnapshot: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: { issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Queued issue work",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      executionRunId: queuedRunId,
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId: queuedRunId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      payload: { issueId },
    });

    expect(run?.id).toBe(queuedRunId);
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const wakeups = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        runId: agentWakeupRequests.runId,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "coalesced",
          reason: "issue_execution_same_name",
          runId: queuedRunId,
        }),
      ]),
    );
  });

  it.each(["codex_local", "gemini_local"].flatMap(adapterType => [
    { adapterType, inputTokens: 50_000, cachedInputTokens: 550_000, rotate: true, rawInputIncludesCached: false },
    { adapterType, inputTokens: 50_000, cachedInputTokens: 449_999, rotate: false, rawInputIncludesCached: false },
    { adapterType, inputTokens: 0, cachedInputTokens: 500_000, rotate: true, rawInputIncludesCached: false },
    { adapterType, inputTokens: 400_000, cachedInputTokens: 350_000, rotate: false, rawInputIncludesCached: undefined },
    { adapterType, inputTokens: 500_000, cachedInputTokens: 350_000, rotate: true, rawInputIncludesCached: undefined },
  ]))("counts cached prompt input for $adapterType session rotation ($inputTokens + $cachedInputTokens; raw includes cache: $rawInputIncludesCached)", async ({ adapterType, inputTokens, cachedInputTokens, rotate, rawInputIncludesCached }) => {
    const { companyId, agentId } = await seedCompanyAndAgent({ heartbeatConfig: {
      sessionCompaction: { enabled: true, maxSessionRuns: 0, maxRawInputTokens: 500_000, maxSessionAgeHours: 0 },
    } });
    const sessionId = randomUUID();
    await db.update(agents).set({ adapterType }).where(eq(agents.id, agentId));
    await db.insert(agentRuntimeState).values({ companyId, agentId, adapterType, sessionId });
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", sessionIdAfter: sessionId,
      usageJson: { ...(rawInputIncludesCached === false ? { rawInputIncludesCached } : {}), inputTokens, cachedInputTokens, outputTokens: 10, rawInputTokens: inputTokens, rawCachedInputTokens: cachedInputTokens },
      resultJson: { summary: "Continue from this completed turn" }, startedAt: new Date(), finishedAt: new Date(),
    });
    mockAdapterExecute.mockResolvedValueOnce({ exitCode: 0, signal: null, timedOut: false, errorMessage: null,
      provider: "test", model: "test-model", costUsd: 0, usageComplete: true, usageBasis: "per_run",
      usage: { inputTokens: 1, cachedInputTokens: 2, outputTokens: 3 },
    });
    const run = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual" });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    expect(countExecuteCallsForRun(run!.id)).toBe(1);
    const [context] = mockAdapterExecute.mock.calls.find(([context]) => context?.runId === run!.id)!;
    expect(context.runtime.sessionId).toBe(rotate ? null : sessionId);
    if (rotate) {
      expect(context.context.paperclipSessionRotationReason).toContain((inputTokens + (rawInputIncludesCached === false ? cachedInputTokens : 0)).toLocaleString("en-US"));
      expect(context.context.paperclipSessionHandoffMarkdown).toContain("Continue from this completed turn");
    } else expect(context.context.paperclipSessionRotationReason).toBeUndefined();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(finished.usageJson).toMatchObject({ rawInputTokens: 1, rawCachedInputTokens: 2, rawInputIncludesCached: false });
  });

  it("skips wakes before queueing when per-agent daily cost cap is reached", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyCostCents: 75,
      },
    });
    await db.insert(costEvents).values({
      companyId,
      agentId,
      provider: "test",
      biller: "test",
      billingType: "metered_api",
      model: "test-model",
      inputTokens: 100,
      outputTokens: 50,
      costCents: 75,
      occurredAt: new Date(),
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.daily_cost_limit",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        observed: 75,
        limit: 75,
      },
    });
  });

  it("treats zero daily cost cap as a hard stop", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyCostCents: 0,
      },
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.daily_cost_limit",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        observed: 0,
        limit: 0,
      },
    });
  });

  it("skips already queued runs before adapter execution when the daily cost cap is reached", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyCostCents: 75,
      },
    });
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: {},
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: {},
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    await db.insert(costEvents).values({
      companyId,
      agentId,
      provider: "test",
      biller: "test",
      billingType: "metered_api",
      model: "test-model",
      inputTokens: 100,
      outputTokens: 50,
      costCents: 75,
      occurredAt: new Date(),
    });

    await heartbeat.resumeQueuedRuns();

    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [run] = await db
      .select({
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
        resultJson: heartbeatRuns.resultJson,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        error: agentWakeupRequests.error,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId));

    expect(run).toMatchObject({
      status: "cancelled",
      errorCode: "heartbeat.daily_cost_limit",
    });
    expect(run?.resultJson).toMatchObject({
      stopReason: "heartbeat.daily_cost_limit",
      observed: 75,
      limit: 75,
    });
    expect(wakeup).toMatchObject({
      status: "skipped",
      error: expect.stringContaining("per-day heartbeat budget cap"),
    });
  });

  it("skips already queued issue runs at the daily run cap and releases the execution lock", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 1,
      },
    });
    const issueId = randomUUID();
    const wakeupRequestId = randomUUID();
    const queuedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "succeeded",
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: new Date(),
      contextSnapshot: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: { issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Queued issue work",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      executionRunId: queuedRunId,
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId: queuedRunId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));

    await heartbeat.resumeQueuedRuns();

    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [run] = await db
      .select({
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, queuedRunId));
    const [wakeup] = await db
      .select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    const [issue] = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId));

    expect(run).toMatchObject({
      status: "cancelled",
      errorCode: "heartbeat.daily_run_limit",
    });
    expect(wakeup).toMatchObject({ status: "skipped" });
    expect(issue?.executionRunId).toBeNull();
  });

  it("promotes deferred issue wakes when a queued holder is cancelled by the daily run cap", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 1,
      },
    });
    const peerAgentId = randomUUID();
    const issueId = randomUUID();
    const wakeupRequestId = randomUUID();
    const queuedRunId = randomUUID();
    const deferredWakeupId = randomUUID();
    await db.insert(agents).values({
      id: peerAgentId,
      companyId,
      name: "PeerAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "succeeded",
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: new Date(),
      contextSnapshot: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: { issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Queued issue work",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      executionRunId: queuedRunId,
    });
    await db.insert(agentWakeupRequests).values({
      id: deferredWakeupId,
      companyId,
      agentId: peerAgentId,
      source: "comment",
      triggerDetail: "mention",
      reason: "issue_execution_deferred",
      payload: {
        issueId,
        _paperclipWakeContext: {
          issueId,
          wakeReason: "issue_mention",
        },
      },
      status: "deferred_issue_execution",
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId: queuedRunId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [deferred] = await db
      .select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, deferredWakeupId));
    const [promotedRun] = deferred?.runId
      ? await db
        .select({ agentId: heartbeatRuns.agentId })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, deferred.runId))
      : [];

    expect(deferred?.status).not.toBe("deferred_issue_execution");
    expect(promotedRun?.agentId).toBe(peerAgentId);
  });

  it("delivers a person's message saved behind a system continuation cancelled at claim because its task closed", async () => {
    // The claim-time closed-task cancel must leave the same never-started proof as every other
    // queued-run cancel; without it task release treats the run as unfinished provider work and
    // never promotes the person's message waiting behind it.
    const { companyId, agentId } = await seedCompanyAndAgent();
    const [issue] = await db.insert(issues).values({ companyId, title: "Closed while its continuation waited",
      status: "in_progress", assigneeAgentId: agentId }).returning();
    const { runId, wakeupRequestId } = await seedQueuedRun({ companyId, agentId, issueId: issue.id,
      wakeReason: "issue_continuation_needed", invocationSource: "automation" });
    await db.update(issues).set({ status: "done", executionRunId: runId, executionLockedAt: new Date() })
      .where(eq(issues.id, issue.id));
    const [comment] = await db.insert(issueComments).values({ companyId, issueId: issue.id, authorType: "user",
      authorUserId: "responsible-user", body: "Please also update the changelog" }).returning();
    const [saved] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "comment",
      triggerDetail: "manual", reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: "responsible-user",
      payload: withQueuedCommentIdsInWakePayload({ issueId: issue.id, _paperclipWakeContext: {
        issueId: issue.id, wakeReason: "issue_commented", wakeSource: "comment",
      } }, [comment.id]),
    }).returning();

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [cancelled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(cancelled).toMatchObject({ status: "cancelled", errorCode: "issue_closed_before_start",
      resultJson: expect.objectContaining({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false } }) });
    expect(countExecuteCallsForRun(runId)).toBe(0);
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId)))[0]?.status)
      .toBe("skipped");
    await vi.waitFor(async () => {
      const [promoted] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, saved.id));
      expect(promoted.status).not.toBe("deferred_issue_execution");
      expect(promoted.runId).toBeTruthy();
      expect(countExecuteCallsForRun(promoted.runId!)).toBe(1);
    }, { timeout: 10_000 });
  });

  describe("a queued system recovery run re-checks that its task still needs it when its turn comes", () => {
    async function queueRecovery(task: Partial<typeof issues.$inferInsert>) {
      const { companyId, agentId } = await seedCompanyAndAgent();
      const [issue] = await db.insert(issues).values({ companyId, title: "Waited behind people's work",
        status: "in_progress", assigneeAgentId: agentId, ...task }).returning();
      const queued = await seedQueuedRun({ companyId, agentId, issueId: issue.id,
        wakeReason: "issue_recovery_action_restored", invocationSource: "automation" });
      return { companyId, agentId, issueId: issue.id, ...queued };
    }
    async function expectDroppedQuietly(runId: string, wakeupRequestId: string) {
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(run).toMatchObject({ status: "cancelled", errorCode: "recovery_no_longer_needed",
        resultJson: expect.objectContaining({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false } }) });
      expect(countExecuteCallsForRun(runId)).toBe(0);
      expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId)))[0]?.status)
        .toBe("skipped");
    }

    it("drops it when the task was reassigned while it waited", async () => {
      const { issueId, runId, wakeupRequestId } = await queueRecovery({});
      await db.update(issues).set({ assigneeAgentId: null, assigneeUserId: "responsible-user" }).where(eq(issues.id, issueId));
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      await expectDroppedQuietly(runId, wakeupRequestId);
    });

    it("drops it when a newer run already continued the task", async () => {
      const { companyId, agentId, issueId, runId, wakeupRequestId } = await queueRecovery({});
      await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
        status: "succeeded", createdAt: new Date(Date.now() + 1_000), startedAt: new Date(Date.now() + 1_000),
        finishedAt: new Date(Date.now() + 2_000), contextSnapshot: { issueId, wakeReason: "issue_commented" } });
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      await expectDroppedQuietly(runId, wakeupRequestId);
    });

    it("starts it when the task still needs it", async () => {
      const { runId } = await queueRecovery({ status: "todo" });
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      expect(countExecuteCallsForRun(runId)).toBe(1);
    }, 60_000);
  });

  it("cancels queued max-turn continuations when another continuation owns the issue lock", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const lockOwnerRunId = randomUUID();

    await db.insert(heartbeatRuns).values({
      id: lockOwnerRunId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "scheduled_retry",
      scheduledRetryReason: MAX_TURN_CONTINUATION_RETRY_REASON,
      scheduledRetryAttempt: 1,
      scheduledRetryAt: new Date("2026-04-20T12:00:00.000Z"),
      contextSnapshot: {
        issueId,
        wakeReason: MAX_TURN_CONTINUATION_WAKE_REASON,
        retryReason: MAX_TURN_CONTINUATION_RETRY_REASON,
      },
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Duplicate max-turn continuation",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      executionRunId: lockOwnerRunId,
      executionAgentNameKey: "claudecoder",
      executionLockedAt: new Date("2026-04-20T11:59:00.000Z"),
    });

    const { runId, wakeupRequestId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: MAX_TURN_CONTINUATION_WAKE_REASON,
      invocationSource: "automation",
      scheduledRetryReason: MAX_TURN_CONTINUATION_RETRY_REASON,
      contextExtras: {
        retryReason: MAX_TURN_CONTINUATION_RETRY_REASON,
      },
    });

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [run, wakeup, issue] = await Promise.all([
      db
        .select({
          status: heartbeatRuns.status,
          errorCode: heartbeatRuns.errorCode,
          resultJson: heartbeatRuns.resultJson,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null),
      db
        .select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0] ?? null),
      db
        .select({ executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null),
    ]);

    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("issue_execution_lock_changed");
    expect(run?.resultJson).toMatchObject({ stopReason: "issue_execution_lock_changed" });
    expect(wakeup?.status).toBe("skipped");
    expect(wakeup?.error).toContain("execution lock");
    expect(issue?.executionRunId).toBe(lockOwnerRunId);
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  it("enqueues a run for the new owner after cancelling a stale review handoff", async () => {
    // SUP-10605: a review handoff moves the issue to in_review and reassigns it to
    // the reviewer while the outgoing assignee still has a queued run. Cancelling
    // that run used to leave the issue with no queued run and no executionRunId,
    // and nothing else re-dispatches it, so the issue parked forever — even though
    // the cancellation reason promised "the new owner will be woken instead".
    const { companyId, agentId } = await seedCompanyAndAgent({ agentName: "OutgoingCoder" });
    const reviewerAgentId = randomUUID();
    await db.insert(agents).values({
      id: reviewerAgentId,
      companyId,
      name: "ReviewerAgent",
      role: "qa",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Handed off to review",
      status: "in_review",
      priority: "high",
      // The execution policy mirrors the current participant onto the assignee,
      // so the reviewer owns the issue on both axes.
      assigneeAgentId: reviewerAgentId,
      executionState: {
        status: "pending",
        currentStageId: randomUUID(),
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
        returnAssignee: { type: "agent", agentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });

    const { runId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_assigned",
    });

    await heartbeat.resumeQueuedRuns();

    const handedOff = await waitForCondition(async () => {
      const rows = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, reviewerAgentId));
      return rows.length > 0;
    }, 10_000);
    expect(handedOff).toBe(true);

    const staleRun = await db
      .select({
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
        startedAt: heartbeatRuns.startedAt,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(staleRun?.status).toBe("cancelled");
    expect(staleRun?.errorCode).toBe("issue_assignee_changed");
    expect(staleRun?.startedAt).toBeNull();
    expect(countExecuteCallsForRun(runId)).toBe(0);

    const handoffRuns = await db
      .select({ id: heartbeatRuns.id, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, reviewerAgentId));
    expect(handoffRuns).toHaveLength(1);
    expect(handoffRuns[0]?.contextSnapshot).toMatchObject({
      issueId,
      staleRunHandoffFromRunId: runId,
      staleRunHandoffFromAgentId: agentId,
      staleRunHandoffErrorCode: "issue_assignee_changed",
      staleRunHandoffHops: 1,
    });

    // The new owner's run is a real dispatch, not another cancellation.
    const reached = await waitForCondition(async () => {
      const row = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, handoffRuns[0]!.id))
        .then((rows) => rows[0] ?? null);
      return row?.status === "succeeded";
    }, 10_000);
    expect(reached).toBe(true);
    expect(countExecuteCallsForRun(handoffRuns[0]!.id)).toBe(1);
  });

  it("enqueues a run for the current review participant after cancelling a stale participant run", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({ agentName: "StaleParticipant" });
    const participantAgentId = randomUUID();
    await db.insert(agents).values({
      id: participantAgentId,
      companyId,
      name: "CurrentParticipant",
      role: "qa",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "In-review stage advanced to another participant",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: agentId,
      executionState: {
        status: "pending",
        currentStageId: randomUUID(),
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: participantAgentId, userId: null },
        returnAssignee: { type: "agent", agentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });

    const { runId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_assigned",
    });

    // Observe the initial handoff before its completed run can trigger an
    // independent review-path recovery. Then await that execution, not a clock.
    // The project's ES2023 compiler library does not expose Promise.withResolvers.
    let finishReviewer!: () => void;
    const reviewerMayFinish = new Promise<void>((resolve) => { finishReviewer = resolve; });
    const execute = mockAdapterExecute.getMockImplementation()!;
    mockAdapterExecute.mockImplementationOnce(async (...args: Parameters<typeof execute>) => {
      await reviewerMayFinish;
      return execute(...args);
    });
    try {
      await heartbeat.resumeQueuedRuns();

      const handedOff = await waitForCondition(async () => {
        const rows = await db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.agentId, participantAgentId));
        return rows.length > 0;
      }, 10_000);
      expect(handedOff).toBe(true);

      const staleRun = await db
        .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      expect(staleRun?.status).toBe("cancelled");
      expect(staleRun?.errorCode).toBe("issue_review_participant_changed");

      const handoffRuns = await db
        .select({ id: heartbeatRuns.id, contextSnapshot: heartbeatRuns.contextSnapshot })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, participantAgentId));
      expect(handoffRuns).toHaveLength(1);
      expect(handoffRuns[0]?.contextSnapshot).toMatchObject({
        issueId,
        staleRunHandoffFromRunId: runId,
        staleRunHandoffErrorCode: "issue_review_participant_changed",
        staleRunHandoffHops: 1,
      });
      finishReviewer();
      await heartbeat.drainActiveRunExecutions();

      // evaluateQueuedRunStaleness already exempts the current review participant
      // from the assignee check, so the handoff run is dispatchable, not re-cancelled.
      const reached = await waitForCondition(async () => {
        const row = await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, handoffRuns[0]!.id))
          .then((rows) => rows[0] ?? null);
        return row?.status === "succeeded";
      }, 10_000);
      expect(reached).toBe(true);
    } finally {
      finishReviewer();
    }
  });

  it("does not enqueue a handoff when a stale cancellation promises no wake", async () => {
    // issue_terminal_status is a deliberate no-enqueue case: its reason string
    // makes no wake promise, and no replacement run may be created.
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Already-completed task",
      status: "done",
      priority: "medium",
      assigneeAgentId: agentId,
    });

    const { runId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_assigned",
    });

    await heartbeat.resumeQueuedRuns();

    await waitForCondition(async () => {
      const run = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      return run?.status === "cancelled";
    });
    await new Promise((resolve) => setTimeout(resolve, 500));

    const allRuns = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns);
    expect(allRuns).toHaveLength(1);
    expect(allRuns[0]?.id).toBe(runId);
  });

  it("stops handing off after one hop instead of ping-ponging runs between two agents", async () => {
    // A handoff run that is itself found stale means ownership is contradictory.
    // The chain must terminate rather than bounce runs between the two agents.
    const { companyId, agentId } = await seedCompanyAndAgent({ agentName: "AssigneeAgent" });
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "OtherAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Contradictory ownership",
      status: "todo",
      priority: "medium",
      assigneeAgentId: otherAgentId,
    });

    // Seed a run for a third party so the first hop targets otherAgentId, whose
    // own handoff attempt is then hop 2 and must be refused.
    const { runId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_assigned",
      contextExtras: { staleRunHandoffHops: 1 },
    });

    await heartbeat.resumeQueuedRuns();

    await waitForCondition(async () => {
      const run = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      return run?.status === "cancelled";
    }, 10_000);

    // Give any runaway ping-pong a chance to produce more runs.
    await new Promise((resolve) => setTimeout(resolve, 500));

    const allRuns = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns);
    expect(allRuns).toHaveLength(1);
    expect(allRuns[0]?.id).toBe(runId);
  });

  it("bounds the alternating pre-adapter setup_failed / issue_assignee_changed cycle and records retry exhaustion", async () => {
    // SUP-15589: an assignment dispatch fails `setup_failed` before the adapter
    // starts, the re-dispatch flips the assignee, that flip cancels the in-flight
    // run as `issue_assignee_changed`, and the cycle repeats. Neither the stale-run
    // hop counter (it never advances when the handoff run dies at setup) nor
    // didAutomaticRecoveryFail (keyed on a retryReason a stale-run handoff lacks)
    // counted it, so 869 runs burned in 82 minutes with retryExhaustedReason null.
    // Once the issue accumulates enough consecutive pre-adapter setup failures, the
    // stale-run handoff must refuse to re-dispatch and record the exhaustion.
    const { companyId, agentId: currentOwnerId } = await seedCompanyAndAgent({
      agentName: "CurrentOwner",
    });
    const outgoingAgentId = randomUUID();
    await db.insert(agents).values({
      id: outgoingAgentId,
      companyId,
      name: "OutgoingOwner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stuck in a pre-adapter setup failure loop",
      status: "todo",
      priority: "high",
      assigneeAgentId: currentOwnerId,
    });

    // Three consecutive pre-adapter setup failures on this issue — the bound.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: currentOwnerId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "failed",
        errorCode: "setup_failed",
        startedAt: new Date(),
        finishedAt: new Date(),
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      });
    }

    // A queued run for the stale owner: the assignee has since flipped to
    // currentOwnerId, so claiming it fails staleness and would normally hand off.
    const { runId: staleRunId } = await seedQueuedRun({
      companyId,
      agentId: outgoingAgentId,
      issueId,
      wakeReason: "issue_assigned",
    });

    await heartbeat.resumeQueuedRuns();

    await waitForCondition(async () => {
      const run = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, staleRunId))
        .then((rows) => rows[0] ?? null);
      return run?.status === "cancelled";
    }, 10_000);

    // Give a runaway handoff a chance to produce more runs, then require the bound
    // to have held: three seeded failures plus the single cancelled run, no
    // replacement, and a non-null retryExhaustedReason on the cancelled run.
    await waitForCondition(async () => (await heartbeat.getRetryExhaustedReason(staleRunId)) != null, 3_000);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const staleRun = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, staleRunId))
      .then((rows) => rows[0] ?? null);
    expect(staleRun?.status).toBe("cancelled");
    expect(staleRun?.errorCode).toBe("issue_assignee_changed");

    const allRuns = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns);
    expect(allRuns).toHaveLength(4);

    const exhaustionReason = await heartbeat.getRetryExhaustedReason(staleRunId);
    expect(exhaustionReason).toContain("Bounded retry exhausted");
  });

  it("still hands off a stale run while the pre-adapter setup failure streak is below the bound", async () => {
    // The bound must not break the ordinary handoff path: below the threshold, a
    // stale run still hands off to the issue's current owner.
    const { companyId, agentId: currentOwnerId } = await seedCompanyAndAgent({
      agentName: "CurrentOwner",
    });
    const outgoingAgentId = randomUUID();
    await db.insert(agents).values({
      id: outgoingAgentId,
      companyId,
      name: "OutgoingOwner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Recovering from a transient setup failure",
      status: "todo",
      priority: "high",
      assigneeAgentId: currentOwnerId,
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId: currentOwnerId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "failed",
        errorCode: "setup_failed",
        startedAt: new Date(),
        finishedAt: new Date(),
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      });
    }

    const { runId: staleRunId } = await seedQueuedRun({
      companyId,
      agentId: outgoingAgentId,
      issueId,
      wakeReason: "issue_assigned",
    });

    await heartbeat.resumeQueuedRuns();

    const handedOff = await waitForCondition(async () => {
      const rows = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, currentOwnerId));
      return rows.length > 2;
    }, 10_000);
    expect(handedOff).toBe(true);

    const exhaustionReason = await heartbeat.getRetryExhaustedReason(staleRunId);
    expect(exhaustionReason).toBeNull();
  });

  it.each([
    ["accepted", "connection_intent"],
    ["rejected", "connection_intent"],
    ["rejected", "request_confirmation"],
  ])("resumes a %s %s outcome and promotes the claimed review task", async (interactionStatus, interactionKind) => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const interactionId = randomUUID();
    const wakeCommentId = randomUUID();
    let claimedIssue: { status: string; executionRunId: string | null } | null = null;
    let resumedRunId: string | undefined;
    let signalAdapterStarted!: () => void;
    const adapterStarted = new Promise<void>(resolve => { signalAdapterStarted = resolve; });
    const execute = mockAdapterExecute.getMockImplementation()!;
    mockAdapterExecute.mockImplementation(async (...args: Parameters<typeof execute>) => {
      if ((args[0] as { runId: string }).runId === resumedRunId) {
        signalAdapterStarted();
        // A claimed continuation can finish after the old terminal poll.
        if (interactionStatus === "rejected" && interactionKind === "connection_intent") {
          await new Promise(resolve => setTimeout(resolve, 3100));
        }
      }
      return execute(...args);
    });
    afterContinuationDispatchCheck = async ({ runId: checkedRunId, issueId: checkedIssueId }) => {
      if (checkedIssueId !== issueId || checkedRunId !== resumedRunId) return;
      claimedIssue = await db
        .select({ status: issues.status, executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      expect(claimedIssue).toEqual({ status: "in_progress", executionRunId: checkedRunId });
    };
    await db.insert(issues).values({ id: issueId, companyId, title: "Waiting for connection", status: "in_review", priority: "medium", assigneeAgentId: agentId });
    await db.insert(issueComments).values({
      id: wakeCommentId,
      companyId,
      issueId,
      authorUserId: "local-board",
      body: "Continue after the interaction result.",
    });
    if (interactionKind === "request_confirmation") {
      await db.insert(issueThreadInteractions).values({
        id: interactionId,
        companyId,
        issueId,
        kind: "request_confirmation",
        status: "rejected",
        continuationPolicy: "wake_assignee",
        payload: { version: 1, prompt: "Approve the plan?" },
        result: { version: 1, outcome: "rejected", reason: "Needs more work" },
        createdByAgentId: agentId,
        resolvedAt: new Date(),
      });
    }
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, wakeReason: "issue_commented",
      contextExtras: { interactionId, interactionKind, interactionStatus, wakeCommentId,
        originCommentIds: [wakeCommentId],
        interactionResolvedAt: new Date().toISOString(), mutation: "interaction", source: `${interactionKind}.resolved`, forceFreshSession: true } });
    resumedRunId = runId;
    await heartbeat.resumeQueuedRuns();
    // Adapter entry guarantees this exact execution is registered. Await its
    // owning completion barrier before terminal assertions and fixture cleanup.
    await adapterStarted;
    await heartbeat.waitForRunExecutionDrain(runId);
    expect((await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]?.status).toBe("succeeded");
    expect(countExecuteCallsForRun(runId)).toBe(1);
    expect(claimedIssue).toEqual({ status: "in_progress", executionRunId: runId });
  });

  it("keeps a changes_requested continuation wake alive when the summary wrongly parks the executor (SUP-15899 regression)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Implementation awaiting executor rework after a bounced review",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      executionState: {
        status: "changes_requested",
        currentStageId: randomUUID(),
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId, userId: null },
        returnAssignee: { type: "agent", agentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    await seedContinuationSummary({
      companyId,
      issueId,
      agentId,
      body: [
        "# Continuation Summary",
        "",
        "## Next Action",
        "",
        "- Wait for reviewer feedback or approval before continuing executor work.",
      ].join("\n"),
    });

    const { runId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_continuation_needed",
      invocationSource: "automation",
      contextExtras: {
        retryReason: "issue_continuation_needed",
      },
    });

    await heartbeat.resumeQueuedRuns();

    await heartbeat.drainActiveRunExecutions();

    const run = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(run?.status).toBe("succeeded");
    expect(run?.errorCode).toBeNull();
    expect(countExecuteCallsForRun(runId)).toBe(1);
  });

  it("cancels a continuation wake when the card is genuinely in review with a non-assignee participant (SUP-16050 negative control)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const reviewerAgentId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Implementation parked for review",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: agentId,
      executionState: {
        status: "pending",
        currentStageId: randomUUID(),
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
        returnAssignee: { type: "agent", agentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    await seedContinuationSummary({
      companyId,
      issueId,
      agentId,
      body: [
        "# Continuation Summary",
        "",
        "## Next Action",
        "",
        "- Wait for reviewer feedback or approval before continuing executor work.",
      ].join("\n"),
    });

    const { runId, wakeupRequestId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_continuation_needed",
      invocationSource: "automation",
      contextExtras: {
        retryReason: "issue_continuation_needed",
      },
    });

    await heartbeat.resumeQueuedRuns();

    await waitForCondition(async () => {
      const run = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      return run?.status === "cancelled";
    });

    const [run, wakeup, activity] = await Promise.all([
      db
        .select({
          status: heartbeatRuns.status,
          errorCode: heartbeatRuns.errorCode,
          resultJson: heartbeatRuns.resultJson,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null),
      db
        .select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0] ?? null),
      db
        .select({
          action: activityLog.action,
          entityType: activityLog.entityType,
          entityId: activityLog.entityId,
        })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, issueId),
            eq(activityLog.action, "issue.continuation_cancelled_waiting_on_review"),
          ),
        )
        .then((rows) => rows[0] ?? null),
    ]);

    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("issue_continuation_waiting_on_review");
    expect(run?.resultJson).toMatchObject({ stopReason: "issue_continuation_waiting_on_review" });
    expect(wakeup?.status).toBe("skipped");
    expect(activity).not.toBeNull();
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  it("no longer cancels a plain continuation wake from a parking summary when the card state says proceed (SUP-16050)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Implementation continues",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await seedContinuationSummary({
      companyId,
      issueId,
      agentId,
      body: [
        "# Continuation Summary",
        "",
        "## Next Action",
        "",
        "- Wait for reviewer feedback or approval before continuing executor work.",
      ].join("\n"),
    });

    const { runId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_continuation_needed",
      invocationSource: "automation",
      contextExtras: {
        retryReason: "issue_continuation_needed",
      },
    });

    await heartbeat.resumeQueuedRuns();

    await waitForCondition(async () => {
      const run = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      return run?.status === "succeeded";
    });

    const run = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(run?.status).toBe("succeeded");
    expect(run?.errorCode).toBeNull();
    expect(countExecuteCallsForRun(runId)).toBe(1);
  });
  async function seedAnsweredQuestion(input: {
    companyId: string;
    issueId: string;
    agentId: string;
    sourceRunId: string | null;
    rejectedConfirmation?: boolean;
  }) {
    const interactionId = randomUUID();
    const resolved = {
      id: interactionId,
      companyId: input.companyId,
      issueId: input.issueId,
      continuationPolicy: "wake_assignee",
      createdByAgentId: input.agentId,
      sourceRunId: input.sourceRunId,
      resolvedByUserId: "responsible-user",
      resolvedAt: new Date(),
    };
    await db.insert(issueThreadInteractions).values(input.rejectedConfirmation
      ? {
        ...resolved,
        kind: "request_confirmation",
        status: "rejected",
        payload: { version: 1, prompt: "Approve the plan?" },
        result: { version: 1, outcome: "rejected", reason: "Needs more work" },
      }
      : {
        ...resolved,
        kind: "ask_user_questions",
        status: "answered",
        payload: { version: 1, questions: [{ id: "first-task-opening", prompt: "What would you like to do?", selectionMode: "single",
          required: true, options: [{ id: "interview", label: "Interview me" }] }] },
        result: { version: 1, answers: [{ questionId: "first-task-opening", optionIds: ["interview"] }] },
      });
    // Mirrors the context question-response delivery queues for an answer.
    return {
      interactionId,
      interactionKind: input.rejectedConfirmation ? "request_confirmation" : "ask_user_questions",
      interactionStatus: input.rejectedConfirmation ? "rejected" : "answered",
      mutation: "interaction",
      sourceRunId: input.sourceRunId,
      externalChatContinuation: false,
      source: "issue.interaction.respond",
    };
  }

  it("starts the assignee when a question no run asked is answered on a todo task that has never started", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    let answeredRunId: string | undefined;
    let claimedIssue: { status: string; executionRunId: string | null } | null = null;
    afterContinuationDispatchCheck = async ({ runId: checkedRunId, issueId: checkedIssueId }) => {
      if (checkedIssueId !== issueId || checkedRunId !== answeredRunId) return;
      claimedIssue = await db
        .select({ status: issues.status, executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
    };
    await db.insert(issues).values({ id: issueId, companyId, title: "Onboarding first task", status: "todo", priority: "medium", assigneeAgentId: agentId });
    const contextExtras = await seedAnsweredQuestion({ companyId, issueId, agentId, sourceRunId: null });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, wakeReason: "issue_commented",
      invocationSource: "automation", contextExtras });
    answeredRunId = runId;

    await heartbeat.resumeQueuedRuns();
    await vi.waitFor(async () => {
      const current = await heartbeat.getRun(runId);
      expect(countExecuteCallsForRun(runId), JSON.stringify({
        status: current?.status, errorCode: current?.errorCode,
      })).toBe(1);
    }, { timeout: 5_000 });
    await heartbeat.waitForRunExecutionDrain(runId);

    expect((await heartbeat.getRun(runId))?.status).toBe("succeeded");
    expect(claimedIssue).toEqual({ status: "in_progress", executionRunId: runId });
    expect((await db.select({ startedAt: issues.startedAt }).from(issues).where(eq(issues.id, issueId)))[0]?.startedAt)
      .toBeInstanceOf(Date);
  });

  it.each([
    { name: "a started task parked back in todo", startedAt: new Date("2026-01-01T00:00:00.000Z"), askedByRun: false, rejectedConfirmation: false },
    { name: "a question an agent run asked", startedAt: null, askedByRun: true, rejectedConfirmation: false },
    { name: "a rejected confirmation no run asked", startedAt: null, askedByRun: false, rejectedConfirmation: true },
  ])("keeps cancelling an answer continuation for $name", async ({ startedAt, askedByRun, rejectedConfirmation }) => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Parked or agent-asked", status: "todo", priority: "medium",
      assigneeAgentId: agentId, startedAt });
    const [sourceRun] = askedByRun
      ? await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "assignment", status: "succeeded",
        startedAt: new Date(), finishedAt: new Date(), contextSnapshot: { issueId } }).returning()
      : [null];
    const contextExtras = await seedAnsweredQuestion({ companyId, issueId, agentId, sourceRunId: sourceRun?.id ?? null,
      rejectedConfirmation });
    const { runId, wakeupRequestId } = await seedQueuedRun({ companyId, agentId, issueId, wakeReason: "issue_commented",
      invocationSource: "automation", contextExtras });

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [run, wakeup, issue] = await Promise.all([
      db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null),
    ]);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    expect(wakeup).toMatchObject({ status: "skipped", error: expect.stringContaining("no longer in_progress") });
    expect(issue?.status).toBe("todo");
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });
});
