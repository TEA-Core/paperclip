import { resolveExternalTestDatabaseUrl } from "../__tests__/helpers/external-test-database.js";
import { enableRunFailureReporting } from "../__tests__/helpers/run-failure-reporting.js";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  completionContracts,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
  issueRecoveryActions,
  issueThreadInteractions,
  issueWatchdogs,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  statusDecisions,
  summarySlots,
  workAssessments,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";

const mockCaptureRunFailure = vi.hoisted(() => vi.fn());

/** Captures recorded after `since` that belong to `runId`. */
const capturesForRun = (since: number, runId: string) =>
  mockCaptureRunFailure.mock.calls
    .slice(since)
    .filter((call) => (call[0] as { runId?: unknown } | undefined)?.runId === runId);
vi.mock("../sentry.js", async () => {
  const actual = await vi.importActual<typeof import("../sentry.js")>("../sentry.js");
  return {
    ...actual,
    captureRunFailure: mockCaptureRunFailure,
  };
});

import {
  reapStrandedSummaryGenerationIssues,
  reapStaleExecutionOwnerLeases,
  reconcileAbandonedExecutionControl,
  resetStrandedSummaryScanCursorForTests,
  SUMMARIZER_AGENT_ID,
} from "./execution-control-reconciliation.js";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Db } from "@paperclipai/db";
import { getReviewLadderStateKey } from "./done-transition-guard.js";
import { executionControlSchedule } from "./execution-control-work.js";
import { waitForPendingRunFailureReports } from "./run-failure-report.js";
import { getConversationOwnershipBlocker } from "./conversation-continuation.js";

/**
 * Settle the reports the sweep started but did not await.
 *
 * `reconcileAbandonedExecutionControl` reports with `void reportRunFailure(...)`
 * by design — the module's own contract is "do not await it, a Sentry read must
 * not delay the caller's required lifecycle work" — and that report reads the
 * database before it calls Sentry. So the sweep returning says nothing about
 * whether the capture has been recorded. Drain the module's own pending set
 * instead of guessing.
 */
const settleRunFailureReports = () => waitForPendingRunFailureReports();
import { EXECUTION_FINALIZATION_DEADLINE_MESSAGE } from "./execution-control-deadline.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_EXECUTION_CONTROL_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("reconcileAbandonedExecutionControl reports a genuine failed transition", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("execution-control-reconciliation-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedAbandonedRunFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const pastDeadline = new Date(Date.now() - 60_000);

    await db.insert(companies).values({
      id: companyId,
      name: "Execution Control Reconciliation",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Stuck worker",
      adapterType: "codex_local",
      status: "running",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      executionControlDeadlineAt: pastDeadline,
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Abandoned execution control fixture",
      status: "in_progress",
      assigneeAgentId: agentId,
      executionRunId: runId,
      checkoutRunId: runId,
    });

    return { companyId, agentId, issueId, runId };
  }

  it("recognizes pending cleanup selected only by the run deadline batch", async () => {
    const f = await seedAbandonedRunFixture(), now = new Date();
    const cleanupIds = Array.from({ length: 51 }, () => randomUUID());
    const hidden = cleanupIds[50]!;
    await db.insert(heartbeatRuns).values(cleanupIds.map(id => ({ id, companyId: f.companyId, agentId: f.agentId,
      nativeIssueId: f.issueId, runtimeMode: "native", status: "running",
      executionControlDeadlineAt: id === hidden ? new Date(now.getTime() - 120_000) : null })));
    await db.insert(nativeRunFinalizations).values(cleanupIds.map(runId => ({ runId, companyId: f.companyId,
      issueId: f.issueId, phase: "terminal_failure", failureCode: "native_startup_cleanup_pending",
      controlDeadlineAt: new Date(now.getTime() - (runId === hidden ? 60_000 : 120_000)) })));
    const attempted: string[] = [];
    try {
      await reconcileAbandonedExecutionControl(db, now, { startupCleanup: async ({ runId }) => { attempted.push(runId); throw new Error("Provider unavailable"); } });
      expect(attempted).toContain(hidden);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, hidden)))[0].status).toBe("running");
      expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, hidden)))[0].controlDeadlineAt! > now).toBe(true);
    } finally {
      await db.update(nativeRunFinalizations).set({ controlDeadlineAt: null }).where(inArray(nativeRunFinalizations.runId, cleanupIds));
      await db.update(heartbeatRuns).set({ executionControlDeadlineAt: null }).where(inArray(heartbeatRuns.id, cleanupIds));
    }
  });

  it("moves failed startup cleanup retries behind later expired runs", async () => {
    const f = await seedAbandonedRunFixture();
    const now = new Date();
    const cleanupIds = Array.from({ length: 50 }, () => randomUUID());
    const firstDeadline = new Date(now.getTime() - 120_000);
    await db.insert(heartbeatRuns).values(cleanupIds.map(id => ({ id, companyId: f.companyId, agentId: f.agentId,
      nativeIssueId: f.issueId, runtimeMode: "native", status: "running", executionControlDeadlineAt: firstDeadline,
      contextSnapshot: { issueId: f.issueId } })));
    await db.insert(nativeRunFinalizations).values(cleanupIds.map(runId => ({ runId, companyId: f.companyId,
      issueId: f.issueId, phase: "terminal_failure", failureCode: "native_startup_cleanup_pending", controlDeadlineAt: firstDeadline })));
    const attempted: string[] = [];
    const startupCleanup = async ({ runId }: { runId: string }) => { attempted.push(runId); throw new Error("Provider unavailable"); };
    try {
      await reconcileAbandonedExecutionControl(db, now, { startupCleanup });
      await reconcileAbandonedExecutionControl(db, now, { startupCleanup });
      expect(new Set(attempted)).toEqual(new Set(cleanupIds));
      expect(attempted).toHaveLength(50);
      const [later] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      expect(later?.status).toBe("failed");
      const retries = await db.select().from(nativeRunFinalizations).where(inArray(nativeRunFinalizations.runId, cleanupIds));
      expect(retries.every(row => row.controlDeadlineAt && row.controlDeadlineAt > now)).toBe(true);
    } finally {
      await db.update(nativeRunFinalizations).set({ controlDeadlineAt: null }).where(inArray(nativeRunFinalizations.runId, cleanupIds));
      await db.update(heartbeatRuns).set({ executionControlDeadlineAt: null }).where(inArray(heartbeatRuns.id, cleanupIds));
    }
  });

  it("reports exactly one Sentry event for a genuine finalization-deadline failure", async () => {
    const { runId } = await seedAbandonedRunFixture();
    const captureCallsBefore = mockCaptureRunFailure.mock.calls.length;

    const result = await reconcileAbandonedExecutionControl(db);

    expect(result.surfaced).toBe(1);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run?.status).toBe("failed");
    expect(run?.errorCode).toBe("execution_finalization_deadline_exceeded");

    // Scope to this test's run. `mockCaptureRunFailure` is shared across the
    // file, so a positional slice alone also picks up a capture emitted by a
    // sibling test whose async work settled after captureCallsBefore was read.
    await settleRunFailureReports();
    const newCaptures = capturesForRun(captureCallsBefore, runId);
    expect(newCaptures).toHaveLength(1);
    expect(newCaptures[0]?.[0]).toMatchObject({
      runId,
      runStatus: "failed",
      errorCode: "execution_finalization_deadline_exceeded",
    });
  });

  it("keeps the run's prior failure code as the reported root cause", async () => {
    const { runId } = await seedAbandonedRunFixture();
    await db.update(heartbeatRuns).set({
      errorCode: "native_execution_ownership_unverified",
      resultJson: { workspaceRestoreFailure: "restore_failed" },
    }).where(eq(heartbeatRuns.id, runId));
    const captureCallsBefore = mockCaptureRunFailure.mock.calls.length;

    await reconcileAbandonedExecutionControl(db);

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run).toMatchObject({
      status: "failed",
      errorCode: "execution_finalization_deadline_exceeded",
      resultJson: { workspaceRestoreFailure: "restore_failed", originalFailureCode: "native_execution_ownership_unverified" },
    });
    await vi.waitFor(() => {
      expect(mockCaptureRunFailure.mock.calls.slice(captureCallsBefore)).toHaveLength(1);
    }, { timeout: 5_000 });
    expect(mockCaptureRunFailure.mock.calls.slice(captureCallsBefore)[0]?.[0]).toMatchObject({
      runId,
      errorCode: "execution_finalization_deadline_exceeded",
      diagnostics: { execution: { originalFailureCode: "native_execution_ownership_unverified" } },
    });
  });

  it("does not replace an earlier recorded root cause or record the deadline as its own cause", async () => {
    const earlier = await seedAbandonedRunFixture();
    await db.update(heartbeatRuns).set({
      errorCode: "native_execution_ownership_unverified",
      resultJson: { originalFailureCode: "native_provider_session_failed" },
    }).where(eq(heartbeatRuns.id, earlier.runId));
    const repeated = await seedAbandonedRunFixture();
    await db.update(heartbeatRuns).set({ errorCode: "execution_finalization_deadline_exceeded" })
      .where(eq(heartbeatRuns.id, repeated.runId));

    await reconcileAbandonedExecutionControl(db);

    const runs = await db.select().from(heartbeatRuns).where(inArray(heartbeatRuns.id, [earlier.runId, repeated.runId]));
    expect(runs.find(run => run.id === earlier.runId)?.resultJson).toEqual({ originalFailureCode: "native_provider_session_failed" });
    expect(runs.find(run => run.id === repeated.runId)?.resultJson ?? {}).not.toHaveProperty("originalFailureCode");
  });

  it("leaves a run owned by a live legacy controller to that controller", async () => {
    const { runId } = await seedAbandonedRunFixture();
    const leaseExpiresAt = new Date(Date.now() + 45_000);
    await db
      .update(heartbeatRuns)
      .set({ runtimeMode: "legacy", controllerBootId: randomUUID(), controllerLeaseExpiresAt: leaseExpiresAt })
      .where(eq(heartbeatRuns.id, runId));
    const captureCallsBefore = mockCaptureRunFailure.mock.calls.length;

    const result = await reconcileAbandonedExecutionControl(db);

    expect(result.surfaced).toBe(0);
    const [owned] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(owned?.status).toBe("running");
    expect(owned?.errorCode).toBeNull();
    expect(owned?.executionControlDeadlineAt?.getTime()).toBe(leaseExpiresAt.getTime());

    await db
      .update(heartbeatRuns)
      .set({ controllerLeaseExpiresAt: new Date(Date.now() - 1_000), executionControlDeadlineAt: new Date(Date.now() - 1_000) })
      .where(eq(heartbeatRuns.id, runId));
    const lapsed = await reconcileAbandonedExecutionControl(db);

    expect(lapsed.surfaced).toBe(1);
    const [failed] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(failed?.status).toBe("failed");
    expect(failed?.errorCode).toBe("execution_finalization_deadline_exceeded");
    await vi.waitFor(() => {
      expect(mockCaptureRunFailure.mock.calls.slice(captureCallsBefore)).toHaveLength(1);
    }, { timeout: 5_000 });
  });

  async function seedResumedNativeRun(coordinator: Partial<typeof nativeRunFinalizations.$inferInsert>) {
    const f = await seedAbandonedRunFixture();
    await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: f.issueId })
      .where(eq(heartbeatRuns.id, f.runId));
    await db.insert(nativeRunFinalizations).values({ runId: f.runId, companyId: f.companyId, issueId: f.issueId,
      phase: "observed", controlDeadlineAt: null, ...coordinator });
    return f;
  }

  it.each([
    ["reclaimed after a server restart", { phase: "observed", leaseOwner: "restart-claim", controllerGeneration: 2,
      recoveryState: "awaiting_runner_reattach", leaseExpiresAt: new Date(Date.now() + 60_000) }],
    ["waiting for its scheduled same-run resume", { phase: "retryable_failure", leaseOwner: null, leaseExpiresAt: null,
      recoveryState: "resuming_session", nextAttemptAt: new Date(Date.now() + 120_000) }],
  ] as const)("keeps a native run %s running past the previous attempt's run deadline", async (_shape, coordinator) => {
    const f = await seedResumedNativeRun(coordinator);
    const captureCallsBefore = mockCaptureRunFailure.mock.calls.length;

    const result = await reconcileAbandonedExecutionControl(db);

    expect(result.surfaced).toBe(0);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(run).toMatchObject({ status: "running", errorCode: null, error: null, executionControlDeadlineAt: null });
    const [owner] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(owner).toMatchObject({ phase: coordinator.phase, leaseOwner: coordinator.leaseOwner, failureCode: null });
    const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(task).toMatchObject({ status: "in_progress", executionRunId: f.runId, checkoutRunId: f.runId });
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId))).toHaveLength(0);
    expect(mockCaptureRunFailure.mock.calls.slice(captureCallsBefore)).toHaveLength(0);
  });

  it("waits for a live native owner to finish its own failure settlement before surfacing the deadline", async () => {
    const leaseExpiresAt = new Date(Date.now() + 30_000);
    const f = await seedResumedNativeRun({ phase: "observed", leaseOwner: "settling-controller", leaseExpiresAt,
      controlDeadlineAt: new Date(Date.now() - 1_000) });

    expect((await reconcileAbandonedExecutionControl(db)).surfaced).toBe(0);
    const [waiting] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const [owner] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    expect(waiting).toMatchObject({ status: "running", errorCode: null });
    expect(owner.controlDeadlineAt?.getTime()).toBe(leaseExpiresAt.getTime());

    const lapsed = new Date(Date.now() - 1_000);
    await db.update(nativeRunFinalizations).set({ leaseExpiresAt: lapsed, controlDeadlineAt: lapsed })
      .where(eq(nativeRunFinalizations.runId, f.runId));
    expect((await reconcileAbandonedExecutionControl(db)).surfaced).toBe(1);
    const [failed] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(failed).toMatchObject({ status: "failed", errorCode: "execution_finalization_deadline_exceeded" });
  });

  it("explains a genuine finalization deadline in plain words without asking a person to repair the run", async () => {
    const f = await seedAbandonedRunFixture();

    await reconcileAbandonedExecutionControl(db);

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(run.status).toBe("failed");
    for (const text of [run.error, run.nextAction, action?.nextAction]) {
      expect(text).toBe(EXECUTION_FINALIZATION_DEADLINE_MESSAGE);
      expect(text).not.toMatch(/inspect|verify|reconcile|provider/i);
    }
  });

  it("reports zero events for a repeated sweep over the same already-failed run", async () => {
    const { runId } = await seedAbandonedRunFixture();
    await reconcileAbandonedExecutionControl(db);
    // Settle the FIRST sweep's report before taking the baseline below. This is
    // what made the assertion flaky, and scoping by runId could not fix it: the
    // late capture is this run's OWN first-sweep report, so it matches the runId
    // filter. On a loaded shard its database read finished after
    // `captureCallsBefore` was read, and it was then counted as a second capture
    // that never happened.
    await settleRunFailureReports();
    // Assert the drain actually completed. `waitForPendingRunFailureReports`
    // returns the same `void` whether every report settled or its 5s timeout
    // expired, so the wait alone is not proof. If the first sweep's report has
    // not landed by now, the baseline below would be taken too early and the
    // original race would be back — fail here, where the cause is legible,
    // rather than three lines later as a phantom second capture.
    expect(capturesForRun(0, runId)).toHaveLength(1);
    // The first sweep already cleared executionControlDeadlineAt and moved the
    // run to "failed". Restore the deadline to simulate a second sweep still
    // observing the same run as a candidate.
    await db
      .update(heartbeatRuns)
      .set({ executionControlDeadlineAt: new Date(Date.now() - 1_000) })
      .where(eq(heartbeatRuns.id, runId));

    const captureCallsBefore = mockCaptureRunFailure.mock.calls.length;
    const result = await reconcileAbandonedExecutionControl(db);

    // The run is already terminal ("failed"), so the early terminal-status
    // guard applies and no second "failed" write happens.
    expect(result.surfaced).toBe(1);
    // Give a report the second sweep might have fired the same chance to land
    // that the first one got. Asserting absence without this would pass merely
    // because nothing had settled yet.
    await settleRunFailureReports();
    // Scoped by runId so a sibling test's capture cannot satisfy or break this.
    expect(capturesForRun(captureCallsBefore, runId)).toHaveLength(0);
  });

  it.each(["prepared", "finalized", "mismatched", "reassigned", "accepted"] as const)("preserves only an exact unfinished native workspace after its deadline (%s)", async state => {
    const f = await seedAbandonedRunFixture();
    const [environment] = await db.insert(environments).values({ name: `Deadline ${f.runId}`, driver: "sandbox" }).returning();
    const [lease] = await db.insert(environmentLeases).values({ companyId: f.companyId, issueId: f.issueId,
      heartbeatRunId: f.runId, environmentId: environment.id, provider: "daytona", providerLeaseId: randomUUID(),
      status: "active", leasePolicy: "reuse_by_environment", metadata: { remoteCwd: "/work" },
    }).returning();
    await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: f.issueId, runnerProfileJson: {
      nativeWorkspaceSync: { schema: "paperclip.native-workspace-sync/v3", state: state === "finalized" ? state : "prepared",
        descriptorSha256: "a".repeat(64), baselineSha256: "b".repeat(64), finalHostSha256: null,
        workspaceId: f.runId, leaseId: lease.id, providerLeaseId: state === "mismatched" ? randomUUID() : lease.providerLeaseId,
        remoteCwd: "/work", resourceDisposition: "keep_running" },
    } }).where(eq(heartbeatRuns.id, f.runId));
    await db.insert(nativeRunFinalizations).values({ runId: f.runId, companyId: f.companyId, issueId: f.issueId,
      phase: "observed", leaseOwner: "abandoned-controller", controlDeadlineAt: new Date(Date.now() - 60_000) });
    if (state === "reassigned") {
      const nextAgentId = randomUUID();
      await db.insert(agents).values({ id: nextAgentId, companyId: f.companyId, name: "New owner", adapterType: "codex_local" });
      await db.update(issues).set({ assigneeAgentId: nextAgentId, executionRunId: null, checkoutRunId: null })
        .where(eq(issues.id, f.issueId));
    }
    if (state === "accepted") {
      const contractId = randomUUID(), resultId = randomUUID();
      await db.insert(completionContracts).values({ id: contractId, companyId: f.companyId, issueId: f.issueId,
        revision: 1, schemaVersion: "1", policyVersion: "test", risk: "low", completionAuthority: "agent_claim_policy",
        incompleteCriteriaPolicy: "block", contractJson: {}, canonicalSha256: randomUUID(), createdByActorType: "agent", createdByActorId: f.agentId });
      await db.update(heartbeatRuns).set({ completionContractId: contractId }).where(eq(heartbeatRuns.id, f.runId));
      await db.insert(nativeRunResults).values({ id: resultId, companyId: f.companyId, issueId: f.issueId, runId: f.runId,
        completionContractId: contractId, serverFingerprint: randomUUID(), schemaStatus: "valid", resultJson: {}, canonicalSha256: randomUUID() });
      await db.update(nativeRunFinalizations).set({ resultId }).where(eq(nativeRunFinalizations.runId, f.runId));
    }

    await reconcileAbandonedExecutionControl(db);
    await reconcileAbandonedExecutionControl(db);

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const [retained] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease.id));
    expect(run).toMatchObject(state === "accepted" ? { status: "running", errorCode: null }
      : { status: "failed", errorCode: "execution_finalization_deadline_exceeded" });
    if (state === "prepared" || state === "reassigned") {
      expect(run.resultJson).toMatchObject({ workspaceRestoreRecovery: { leaseIds: [lease.id] } });
      expect(retained).toMatchObject({ status: "pending_cleanup", leasePolicy: "retain_on_failure",
        metadata: { sandboxStopAndRetain: { runId: f.runId, providerLeaseId: lease.providerLeaseId } } });
      const recovery = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
      expect(recovery.filter(action => action.evidence?.workspaceRestoreRecovery)).toMatchObject([
        { evidence: { runId: f.runId, workspaceRestoreRecovery: { leaseIds: [lease.id] } } },
      ]);
    } else {
      expect(run.resultJson ?? {}).not.toHaveProperty("workspaceRestoreRecovery");
      expect(retained).toMatchObject({ status: "active", leasePolicy: "reuse_by_environment" });
    }
    const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    if (state === "reassigned") {
      expect(task.assigneeAgentId).not.toBe(f.agentId);
      expect(task).toMatchObject({ status: "in_progress", executionRunId: null, checkoutRunId: null });
    }
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toHaveLength(1);
  });
});

describeEmbeddedPostgres("reapStaleExecutionOwnerLeases clears dead-holder leases and keeps live ones", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("stale-execution-lease-reaper-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  // A legacy conversation run (the only shape that can raise an
  // execution_owner_active gate) plus the active, never-released lease it held.
  async function seedConversationLeaseRun(status: "failed" | "running" | "queued") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const leaseId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Stale Lease Reap",
      issuePrefix: `L${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Lease holder",
      adapterType: "claude_local",
      status: "running",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status,
      runtimeMode: "legacy",
      contextSnapshot: { issueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Lease gate",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(environmentLeases).values({
      id: leaseId,
      companyId,
      heartbeatRunId: runId,
      issueId,
      status: "active",
      leasePolicy: "ephemeral",
    });

    return { companyId, issueId, leaseId };
  }

  const getLease = (leaseId: string) =>
    db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.id, leaseId))
      .limit(1)
      .then((rows) => rows[0]);

  it("releases the lease and clears the gate for a dead holder run", async () => {
    const dead = await seedConversationLeaseRun("failed");

    // Before reaping, the dead conversation run's held lease is the gate.
    expect((await getConversationOwnershipBlocker(db, dead.companyId, dead.issueId))?.cause).toBe("execution_owner_active");

    const result = await reapStaleExecutionOwnerLeases(db);
    expect(result.reaped).toBe(1);

    const lease = await getLease(dead.leaseId);
    expect(lease?.releasedAt).not.toBeNull();
    expect(lease?.status).toBe("released");
    expect(lease?.cleanupStatus).toBe("success");

    // With the lease gone and no live process, the gate no longer reports.
    expect(await getConversationOwnershipBlocker(db, dead.companyId, dead.issueId)).toBeNull();
  });

  it("never releases the lease of a holder run that is still live", async () => {
    const live = await seedConversationLeaseRun("running");
    const queued = await seedConversationLeaseRun("queued");

    const result = await reapStaleExecutionOwnerLeases(db);

    // Neither the running nor the queued holder is terminal, so nothing is
    // reaped for them even though both hold an unreleased lease.
    expect(result.reaped).toBe(0);

    const liveLease = await getLease(live.leaseId);
    expect(liveLease?.releasedAt).toBeNull();
    expect(liveLease?.status).toBe("active");
    const queuedLease = await getLease(queued.leaseId);
    expect(queuedLease?.releasedAt).toBeNull();
  });

  it("never releases the lease of a legacy non-conversation (provider-backed) terminal run", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const leaseId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Provider-Backed Lease",
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Provider sandbox",
      adapterType: "paperclip_runner",
      status: "running",
    });
    // A legacy terminal run whose adapter is provider-backed, NOT a
    // conversation adapter. Its lease is owned by the provider teardown
    // path, not the in-plane bookkeeping the reaper targets.
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "failed",
      runtimeMode: "legacy",
      contextSnapshot: { issueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" } },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Provider sandbox gate",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(environmentLeases).values({
      id: leaseId,
      companyId,
      heartbeatRunId: runId,
      issueId,
      status: "active",
      leasePolicy: "ephemeral",
    });

    const result = await reapStaleExecutionOwnerLeases(db);

    // The reaper must NOT release this lease: the holder run is terminal but
    // NOT a conversation run, so the blocker reader would never gate on it
    // and its cleanup belongs to the pending-cleanup sweep.
    expect(result.reaped).toBe(0);
    const lease = await getLease(leaseId);
    expect(lease?.releasedAt).toBeNull();
    expect(lease?.status).toBe("active");
  });
});

describeEmbeddedPostgres(
  "reapStrandedSummaryGenerationIssues terminalizes Summarizer cards with no live continuation path (SUP-17698 amended contract)",
  () => {
    let db!: ReturnType<typeof createDb>;
    let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
    let companyId!: string;
    let reviewerAgentId!: string;

    beforeAll(async () => {
      tempDb = await startEmbeddedPostgresTestDatabase("stranded-summary-generation-reaper-");
      db = createDb(tempDb.connectionString);
      // The Summarizer row carries the fixed UUID the amended contract pins,
      // and agents.id is a global primary key — so it can exist only once per
      // database. Seed the company and both agents once for the whole block;
      // every test isolates itself with fresh issue rows instead.
      companyId = randomUUID();
      reviewerAgentId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name: "Stranded Summary Generation",
        issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      });
      await db.insert(agents).values([
        {
          id: SUMMARIZER_AGENT_ID,
          companyId,
          name: "Summarizer",
          adapterType: "claude_local",
          status: "idle",
        },
        { id: reviewerAgentId, companyId, name: "Reviewer", adapterType: "claude_local", status: "idle" },
      ]);
    }, 30_000);

    afterAll(async () => {
      await tempDb?.cleanup();
    });

    /**
     * The mint-only token block `generationIssueDescription()` writes into every
     * generation task's description. Kept in the fixture for fidelity to the
     * production strands — the amended selector does NOT read the description.
     */
    function generationDescription(generationIssueId: string) {
      return [
        "Generate the project summary for `86aa3f31-ce0d-42f8-98e9-02154f9be6a9`.",
        "",
        "```json",
        JSON.stringify(
          {
            scopeKind: "project",
            scopeId: "86aa3f31-ce0d-42f8-98e9-02154f9be6a9",
            slotKey: "header",
            generationIssueId,
          },
          null,
          2,
        ),
        "```",
      ].join("\n");
    }

    /**
     * A card in the stranded population: assigned to the Summarizer,
     * non-terminal, and (by default) free of every continuation path.
     * `executionState` is deliberately variable — the amended selector does
     * not read it. `updatedAt` is backdated by default so the card sits
     * outside the §2a settle window, like the production strands that have
     * been abandoned for days.
     */
    async function seedStrandedGenerationTask(opts: {
      companyId: string;
      reviewerAgentId: string;
      status?: "todo" | "in_progress" | "blocked";
      executionState?: Record<string, unknown> | null;
      description?: string;
      recentActivity?: boolean;
      issueId?: string;
    }) {
      const issueId = opts.issueId ?? randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId: opts.companyId,
        title: "Summarize project",
        status: opts.status ?? "in_progress",
        assigneeAgentId: SUMMARIZER_AGENT_ID,
        executionState:
          opts.executionState === undefined
            ? {
                status: "changes_requested",
                currentStageId: randomUUID(),
                currentStageIndex: 0,
                currentStageType: "review",
                currentParticipant: { type: "agent", agentId: opts.reviewerAgentId, userId: null },
                returnAssignee: { type: "agent", agentId: SUMMARIZER_AGENT_ID, userId: null },
                lastDecisionId: randomUUID(),
                lastDecisionOutcome: "changes_requested",
                changesRequestedCount: 1,
                pendingSince: new Date(Date.now() - 60_000).toISOString(),
              }
            : opts.executionState,
        description: opts.description ?? generationDescription(issueId),
        updatedAt: opts.recentActivity ? new Date() : new Date(Date.now() - 10 * 60_000),
      });
      return issueId;
    }

    const getIssue = (issueId: string) =>
      db
        .select()
        .from(issues)
        .where(eq(issues.id, issueId))
        .limit(1)
        .then((rows) => rows[0]);

    /**
     * A ladder card the deferral filter drops without consulting the guard:
     * the SUP-21910 ladder shape plus a latest refusal row whose key matches
     * the card's current ladder state. The refusal row is seeded directly
     * with the same columns the guard writes so large deferred backlogs can
     * be arranged without first evaluating every card through the live path.
     */
    async function seedDeferredLadderCard(opts?: {
      issueId?: string;
      details?: (key: string) => Record<string, unknown>;
    }) {
      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId, issueId: opts?.issueId });
      const stage1Id = randomUUID();
      const stage2Id = randomUUID();
      await db
        .update(issues)
        .set({
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            stages: [
              { id: stage1Id, type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] },
              { id: stage2Id, type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] },
            ],
          },
          executionState: {
            status: "pending",
            currentStageId: stage2Id,
            currentStageIndex: 1,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
            returnAssignee: { type: "agent", agentId: SUMMARIZER_AGENT_ID, userId: null },
            completedStageIds: [stage1Id],
            skippedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            pendingSince: new Date(Date.now() - 60_000).toISOString(),
          },
        })
        .where(eq(issues.id, issueId));
      const issue = await getIssue(issueId);
      const key = await getReviewLadderStateKey(db, issue!);
      expect(key).not.toBeNull();
      await db.insert(activityLog).values({
        companyId,
        actorType: "system",
        actorId: "done-transition-guard",
        runId: null,
        createdAt: new Date(),
        action: "issue.done_transition_ladder_refused",
        entityType: "issue",
        entityId: issueId,
        details: opts?.details
          ? opts.details(key!)
          : {
              callingActor: "system:execution-control-reconciliation",
              ladderStateKey: key,
              lastEvaluatedLadderStateKey: key,
            },
      });
      return issueId;
    }

    /** Deterministic ids so a seeded prefix always sorts before the tails. */
    const prefixId = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
    const tailId = (n: number) => `ffffffff-ffff-4fff-8fff-${n.toString(16).padStart(12, "0")}`;

    /** A card the guard refuses every tick for landing debt, with no ladder key. */
    async function seedPermanentRefusalCard(issueId: string) {
      const id = await seedStrandedGenerationTask({ companyId, reviewerAgentId, issueId });
      const past = new Date(Date.now() - 20 * 60_000);
      await db.update(issues).set({ deliveryRequirement: "record_only", updatedAt: past }).where(eq(issues.id, id));
      await db.insert(activityLog).values({
        companyId, actorType: "system", actorId: "test", createdAt: past,
        action: "issue.delivery_requirement_reclassified", entityType: "issue", entityId: id,
        details: { landingCheckOwed: true, landingDebtDisposition: "outstanding" },
      });
      return id;
    }

    async function cleanupCards(ids: string[]) {
      if (ids.length === 0) return;
      await db.delete(activityLog).where(inArray(activityLog.entityId, ids));
      // Delete, not just cancel: deterministic-id tests reuse the same ids.
      await db.delete(issues).where(inArray(issues.id, ids));
      resetStrandedSummaryScanCursorForTests();
    }

    /** Run ticks until both tails close; returns the tick count used. */
    async function ticksUntilTailsClose(tailIds: string[], maxTicks: number) {
      for (let tick = 1; tick <= maxTicks; tick++) {
        await reapStrandedSummaryGenerationIssues(db);
        const tails = await Promise.all(tailIds.map((id) => getIssue(id)));
        if (tails.every((tail) => tail?.status === "done")) return tick;
      }
      return Number.POSITIVE_INFINITY;
    }

    /**
     * Wrap the real db so a hook runs just before the Nth select from a
     * table executes. This simulates the scan-to-read race (a row deleted
     * or a read failing between the page scan and the batched deferral
     * read) against the real service, without replacing it.
     */
    function withSelectHook(hook: (table: unknown, ordinal: number) => Promise<void>): Db {
      const counts = new Map<unknown, number>();
      const wrapBuilder = (builder: any, state: { table?: unknown; ordinal: number }): any => new Proxy(builder, {
        get(target: any, prop: string | symbol) {
          if (prop === "from") {
            return (table: unknown) => {
              const ordinal = (counts.get(table) ?? 0) + 1;
              counts.set(table, ordinal);
              state.table = table;
              state.ordinal = ordinal;
              return wrapBuilder(target.from(table), state);
            };
          }
          if (prop === "then") {
            return (onFulfilled: any, onRejected: any) => (async () => {
              if (state.table !== undefined) await hook(state.table, state.ordinal);
              return target.then(onFulfilled, onRejected);
            })();
          }
          const value = target[prop];
          if (typeof value !== "function") return value;
          return (...args: any[]) => {
            const result = value.apply(target, args);
            return result && typeof result === "object" ? wrapBuilder(result, state) : result;
          };
        },
      });
      return new Proxy(db, {
        get(target: any, prop: string | symbol) {
          if (prop === "select") return (...args: any[]) => wrapBuilder(target.select(...args), { ordinal: 0 });
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as unknown as Db;
    }

    it.each([false, true])("enforces durable landing debt on a stranded record-only task (owed=%s)", async (owed) => {
      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId });
      const past = new Date(Date.now() - 20 * 60_000);
      await db.update(issues).set({ deliveryRequirement: "record_only", updatedAt: past }).where(eq(issues.id, issueId));
      if (owed) await db.insert(activityLog).values({
        companyId, actorType: "system", actorId: "test", createdAt: past,
        action: "issue.delivery_requirement_reclassified", entityType: "issue", entityId: issueId,
        details: { landingCheckOwed: true, landingDebtDisposition: "outstanding" },
      });
      try {
        await reapStrandedSummaryGenerationIssues(db);
        expect((await getIssue(issueId))?.status).toBe(owed ? "in_progress" : "done");
        if (owed) {
          const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
          expect(rows.find((row) => row.action === "issue.delivery_requirement_reclassified")?.details?.landingDebtDisposition).toBe("outstanding");
        }
      } finally {
        await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, issueId));
      }
    });

    it("terminalizes a summary task stranded in changes_requested with no live run", async () => {

      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId });

      const result = await reapStrandedSummaryGenerationIssues(db);

      expect(result).toEqual({ scanned: 1, terminalized: 1 });
      const issue = await getIssue(issueId);
      expect(issue?.status).toBe("done");
      expect(issue?.executionRunId).toBeNull();
      expect(issue?.checkoutRunId).toBeNull();
    });

    it("SUP-21910: the backstop close runs the shared done-transition guard and records the audited system tier bypass", async () => {
      // A declaration-incapable system janitor cannot write a truthful Tier-1
      // or Tier-2 declaration, so the close takes the SUP-13939 board-bypass
      // shape: the skip itself is audited and countable in the ghost-PASS
      // census instead of a silent gap.
      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId });

      const result = await reapStrandedSummaryGenerationIssues(db);

      expect(result).toEqual({ scanned: 1, terminalized: 1 });
      expect((await getIssue(issueId))?.status).toBe("done");

      const skipAudits = await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.entityId, issueId));
      expect(skipAudits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: "issue.done_tier_declaration_skipped",
            actorId: "done-transition-guard",
            details: expect.objectContaining({
              skipReason: "system_backstop_bypass:system:execution-control-reconciliation",
            }),
          }),
        ]),
      );
    });

    it("SUP-21910: an unchanged guard refusal is deferred without another attempt or audit row", async () => {
      // Mechanism C: the card carries a review ladder with no recorded
      // decision for its current stage. The reaper must NOT terminalize it —
      // the silent bypass was the defect — and the refusal surfaces as the
      // guard's own durable audit row.
      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId });
      const stage1Id = randomUUID();
      const stage2Id = randomUUID();
      await db
        .update(issues)
        .set({
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            stages: [
              { id: stage1Id, type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] },
              { id: stage2Id, type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] },
            ],
          },
          executionState: {
            status: "pending",
            currentStageId: stage2Id,
            currentStageIndex: 1,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
            returnAssignee: { type: "agent", agentId: SUMMARIZER_AGENT_ID, userId: null },
            completedStageIds: [stage1Id],
            skippedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            pendingSince: new Date(Date.now() - 60_000).toISOString(),
          },
        })
        .where(eq(issues.id, issueId));

      const result = await reapStrandedSummaryGenerationIssues(db);

      expect(result).toEqual({ scanned: 1, terminalized: 0 });
      const issue = await getIssue(issueId);
      expect(issue?.status).toBe("in_progress");

      const refusalAudits = await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.entityId, issueId));
      const ladderRefusals = refusalAudits.filter((row) => row.action === "issue.done_transition_ladder_refused");
      expect(ladderRefusals).toEqual([
        expect.objectContaining({
          actorId: "done-transition-guard",
          runId: null,
          details: expect.objectContaining({
            callingActor: "system:execution-control-reconciliation",
            ladderStateKey: expect.any(String),
          }),
        }),
      ]);

      expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 0, terminalized: 0 });
      const auditsAfterRerun = await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.entityId, issueId));
      expect(auditsAfterRerun.filter((row) => row.action === "issue.done_transition_ladder_refused")).toHaveLength(1);

      // This describe shares one database and isolates with fresh rows, so a
      // card this test deliberately leaves non-terminal would inflate every
      // later test's candidate count. Remove it now that its refusal is
      // asserted.
      await db.delete(activityLog).where(eq(activityLog.entityId, issueId));
      await db.delete(issues).where(eq(issues.id, issueId));
    });

    it("refills the scan window past deferred cards so a newer reapable card is not starved", { timeout: 180_000 }, async () => {
      // 50 deferred cards: each carries a review ladder whose current stage
      // has no recorded decision, so one reaper pass refuses all of them and
      // records a durable refusal row per card. A second pass then defers
      // every one of them — and with a fixed limit-50 scan those 50 deferred
      // rows fill the whole scan window, starving any newer reapable card
      // that sorts after them.
      const deferredIds: string[] = [];
      let reapableId: string | null = null;
      try {
        for (let i = 0; i < 50; i++) {
          const issueId = await seedStrandedGenerationTask({
            companyId,
            reviewerAgentId,
            issueId: prefixId(1_000 + i),
          });
          const stage1Id = randomUUID();
          const stage2Id = randomUUID();
          await db
            .update(issues)
            .set({
              executionPolicy: {
                mode: "normal",
                commentRequired: true,
                stages: [
                  { id: stage1Id, type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] },
                  { id: stage2Id, type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] },
                ],
              },
              executionState: {
                status: "pending",
                currentStageId: stage2Id,
                currentStageIndex: 1,
                currentStageType: "review",
                currentParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
                returnAssignee: { type: "agent", agentId: SUMMARIZER_AGENT_ID, userId: null },
                completedStageIds: [stage1Id],
                skippedStageIds: [],
                lastDecisionId: null,
                lastDecisionOutcome: null,
                pendingSince: new Date(Date.now() - 60_000).toISOString(),
              },
            })
            .where(eq(issues.id, issueId));
          deferredIds.push(issueId);
        }

        expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 50, terminalized: 0 });
        // The refusal audits are written fire-and-forget; wait until every
        // card's refusal has landed so the deferral filter sees all 50.
        await vi.waitFor(async () => {
          const rows = await db.select().from(activityLog).where(inArray(activityLog.entityId, deferredIds));
          expect(rows.filter((row) => row.action === "issue.done_transition_ladder_refused")).toHaveLength(50);
        }, 30_000);

        // A newer reapable card arrives after the 50 deferred rows.
        reapableId = await seedStrandedGenerationTask({
          companyId,
          reviewerAgentId,
          issueId: tailId(1_000),
        });

        const result = await reapStrandedSummaryGenerationIssues(db);
        expect(result).toEqual({ scanned: 1, terminalized: 1 });
        expect((await getIssue(reapableId))?.status).toBe("done");
      } finally {
        // This describe shares one database and isolates with fresh rows, so
        // cards this test deliberately leaves non-terminal would inflate every
        // later test's candidate count. Cancel everything seeded here.
        const allIds = reapableId ? [...deferredIds, reapableId] : deferredIds;
        if (allIds.length > 0) {
          await db.delete(activityLog).where(inArray(activityLog.entityId, allIds));
          await db.update(issues).set({ status: "cancelled" }).where(inArray(issues.id, allIds));
        }
      }
    });

    it("refills past an oversized deferred backlog to reach a reapable tail", { timeout: 240_000 }, async () => {
      // More than five pages of deferred cards precede one reapable card.
      // One tick reads at most five pages, so the first tick cannot reach
      // the tail; the cross-tick cursor lets the next tick continue past
      // the examined prefix and reap it.
      resetStrandedSummaryScanCursorForTests();
      const deferredIds: string[] = [];
      let reapableId: string | null = null;
      try {
        for (let i = 0; i < 260; i++) {
          deferredIds.push(await seedDeferredLadderCard({ issueId: prefixId(i + 1) }));
        }
        reapableId = await seedStrandedGenerationTask({
          companyId,
          reviewerAgentId,
          issueId: tailId(1),
        });

        expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 0, terminalized: 0 });
        expect((await getIssue(reapableId))?.status).toBe("in_progress");
        expect(await executionControlSchedule(db).finalization()).not.toBeNull();
        const drained = await reapStrandedSummaryGenerationIssues(db);
        expect(drained).toEqual({ scanned: 1, terminalized: 1 });
        expect((await getIssue(reapableId))?.status).toBe("done");
        expect(await executionControlSchedule(db).finalization()).toBeNull();
      } finally {
        const allIds = reapableId ? [...deferredIds, reapableId] : deferredIds;
        await cleanupCards(allIds);
      }
    });

    it("pins the exact statement count of a bounded deferred-only tick", { timeout: 240_000 }, async () => {
      // 260 deferred cards: tick 1 reads exactly five pages. Each page is
      // one scan query, one batched refusal query and one batched issue
      // query, plus one decision read per deferred card, plus the single
      // unbound-lane scan. Any change to the page size, page cap, cursor
      // comparison or batching changes this count and fails here.
      resetStrandedSummaryScanCursorForTests();
      const deferredIds: string[] = [];
      try {
        for (let i = 0; i < 260; i++) {
          deferredIds.push(await seedDeferredLadderCard({ issueId: prefixId(i + 1) }));
        }
        const queries: string[] = [];
        const recorded = drizzle(db.$client, { schema: db._.fullSchema, logger: { logQuery: (query: string) => { queries.push(query); } } }) as unknown as Db;
        const result = await reapStrandedSummaryGenerationIssues(recorded);
        expect(result).toEqual({ scanned: 0, terminalized: 0 });
        expect(queries).toHaveLength(266);
        expect(queries.filter((query) => query.includes('from "activity_log"'))).toHaveLength(5);
        // Tick 2 starts past the 250th deferred card and reads the 10
        // remaining deferred cards before completing the scan.
        queries.length = 0;
        expect(await reapStrandedSummaryGenerationIssues(recorded)).toEqual({ scanned: 0, terminalized: 0 });
        expect(queries).toHaveLength(14);
      } finally {
        await cleanupCards(deferredIds);
      }
    });

    it.each([50, 51, 150, 300])("converges past %i cached deferred cards to reap both tails in bounded ticks", { timeout: 300_000 }, async (k) => {
      resetStrandedSummaryScanCursorForTests();
      const deferredIds: string[] = [];
      const tailIds = [tailId(1), tailId(2)];
      try {
        for (let i = 0; i < k; i++) {
          deferredIds.push(await seedDeferredLadderCard({ issueId: prefixId(i + 1) }));
        }
        for (const id of tailIds) {
          await seedStrandedGenerationTask({ companyId, reviewerAgentId, issueId: id });
        }
        const maxTicks = Math.max(1, Math.ceil(Math.ceil((k + 2) / 50) / 5));
        const ticks = await ticksUntilTailsClose(tailIds, maxTicks);
        expect(ticks).toBeLessThanOrEqual(maxTicks);
      } finally {
        await cleanupCards([...deferredIds, ...tailIds]);
      }
    });

    it.each([50, 51, 150, 300])("converges past %i permanent landing-debt refusals to reap both tails in bounded ticks", { timeout: 300_000 }, async (k) => {
      resetStrandedSummaryScanCursorForTests();
      const prefixIds: string[] = [];
      const tailIds = [tailId(1), tailId(2)];
      try {
        for (let i = 0; i < k; i++) {
          prefixIds.push(await seedPermanentRefusalCard(prefixId(i + 1)));
        }
        for (const id of tailIds) {
          await seedStrandedGenerationTask({ companyId, reviewerAgentId, issueId: id });
        }
        const maxTicks = Math.ceil((k + 2) / 50);
        const ticks = await ticksUntilTailsClose(tailIds, maxTicks);
        expect(ticks).toBeLessThanOrEqual(maxTicks);
      } finally {
        await cleanupCards([...prefixIds, ...tailIds]);
      }
    });

    it("collects exactly 50 candidates per tick from 51 eligible cards", { timeout: 180_000 }, async () => {
      resetStrandedSummaryScanCursorForTests();
      const ids: string[] = [];
      try {
        for (let i = 0; i < 51; i++) {
          ids.push(await seedStrandedGenerationTask({ companyId, reviewerAgentId, issueId: prefixId(i + 1) }));
        }
        expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 50, terminalized: 50 });
        expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 1, terminalized: 1 });
      } finally {
        await cleanupCards(ids);
      }
    });

    it("does not defer an own-company card for a foreign-company refusal row", { timeout: 120_000 }, async () => {
      resetStrandedSummaryScanCursorForTests();
      const foreignCompanyId = randomUUID();
      let issueId: string | null = null;
      try {
        await db.insert(companies).values({
          id: foreignCompanyId,
          name: "Foreign Refusal Company",
          issuePrefix: `F${foreignCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        });
        issueId = await seedDeferredLadderCard();
        const issue = await getIssue(issueId);
        const key = await getReviewLadderStateKey(db, issue!);
        // Remove the own-company refusal and leave only a foreign-company
        // refusal row for the same issue id, carrying the matching key.
        await db.delete(activityLog).where(eq(activityLog.entityId, issueId));
        await db.insert(activityLog).values({
          companyId: foreignCompanyId,
          actorType: "system",
          actorId: "done-transition-guard",
          runId: null,
          createdAt: new Date(),
          action: "issue.done_transition_ladder_refused",
          entityType: "issue",
          entityId: issueId,
          details: { ladderStateKey: key, lastEvaluatedLadderStateKey: key },
        });
        // Not deferred: the card is collected and the guard refuses it.
        expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 1, terminalized: 0 });
        expect((await getIssue(issueId))?.status).toBe("in_progress");
      } finally {
        if (issueId) await cleanupCards([issueId]);
        await db.delete(companies).where(eq(companies.id, foreignCompanyId));
      }
    });

    it("prefers the last-evaluated ladder key over the original refusal key", { timeout: 120_000 }, async () => {
      // Two single-card scenarios, so the two precedence directions cannot
      // mask each other in one scanned count.
      resetStrandedSummaryScanCursorForTests();
      const deferredId = await seedDeferredLadderCard({
        details: (key) => ({ ladderStateKey: "stale-original-key", lastEvaluatedLadderStateKey: key }),
      });
      try {
        // The evaluated key matches the current state: the card defers.
        expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 0, terminalized: 0 });
        expect((await getIssue(deferredId))?.status).toBe("in_progress");
      } finally {
        await cleanupCards([deferredId]);
      }
      resetStrandedSummaryScanCursorForTests();
      const rearmedId = await seedDeferredLadderCard({
        details: (key) => ({ ladderStateKey: key, lastEvaluatedLadderStateKey: "changed-evaluated-key" }),
      });
      try {
        // The evaluated key no longer matches: the card is collected and
        // the guard refuses it, even though the original key still matches.
        expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 1, terminalized: 0 });
        expect((await getIssue(rearmedId))?.status).toBe("in_progress");
      } finally {
        await cleanupCards([rearmedId]);
      }
    });

    it("skips a card deleted between the page scan and the batched issue read", { timeout: 120_000 }, async () => {
      resetStrandedSummaryScanCursorForTests();
      const issueId = await seedDeferredLadderCard();
      try {
        // Selects from issues: 1 = unbound scan, 2 = page scan, 3 = the
        // batched deferral issue read. Delete the card just before the
        // third one executes.
        const hooked = withSelectHook(async (table, ordinal) => {
          if (table === issues && ordinal === 3) {
            await db.delete(issues).where(eq(issues.id, issueId));
          }
        });
        expect(await reapStrandedSummaryGenerationIssues(hooked)).toEqual({ scanned: 0, terminalized: 0 });
        expect(await getIssue(issueId)).toBeUndefined();
      } finally {
        await cleanupCards([issueId]);
      }
    });

    it("fails the whole tick when the batched refusal read fails", { timeout: 120_000 }, async () => {
      // Decision: a database error in the batched refusal read fails the
      // whole tick. No card is closed on a deferral state that could not
      // be read. The error is real: the activity table is renamed away in
      // this disposable database and restored right after the call.
      resetStrandedSummaryScanCursorForTests();
      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId });
      let renamed = false;
      try {
        await db.execute(sql`alter table activity_log rename to activity_log_saved_for_error_test`);
        renamed = true;
        await expect(reapStrandedSummaryGenerationIssues(db)).rejects.toThrow();
        await db.execute(sql`alter table activity_log_saved_for_error_test rename to activity_log`);
        renamed = false;
        expect((await getIssue(issueId))?.status).toBe("in_progress");
      } finally {
        if (renamed) {
          await db.execute(sql`alter table activity_log_saved_for_error_test rename to activity_log`);
        }
        await cleanupCards([issueId]);
      }
    });

    it("re-arms after a later ladder approval even when the refusal audit row is timestamped after the card update", async () => {
      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId });
      const stage1Id = randomUUID();
      const stage2Id = randomUUID();
      const ladderState = (completedStageIds: string[]) => ({
        status: "pending",
        currentStageId: stage2Id,
        currentStageIndex: 1,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
        returnAssignee: { type: "agent", agentId: SUMMARIZER_AGENT_ID, userId: null },
        completedStageIds,
        skippedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        pendingSince: new Date(Date.now() - 60_000).toISOString(),
      });
      await db
        .update(issues)
        .set({
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            stages: [
              { id: stage1Id, type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] },
              { id: stage2Id, type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] },
            ],
          },
          executionState: ladderState([stage1Id]),
        })
        .where(eq(issues.id, issueId));

      expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 1, terminalized: 0 });
      expect((await getIssue(issueId))?.status).toBe("in_progress");
      // The refusal audit is written fire-and-forget; wait until it has
      // landed so the backdating below repositions that actual row.
      await vi.waitFor(async () => {
        const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
        expect(rows.some((row) => row.action === "issue.done_transition_ladder_refused")).toBe(true);
      });

      // Later approval satisfies the ladder. Then place both clocks in the
      // two-clock race position: the refusal audit row (DB clock, written
      // fire-and-forget) is timestamped AFTER the card update (app clock),
      // while both sit outside the settle window. A timestamp comparison
      // strands the card; a ladder-state comparison re-arms it.
      await db
        .update(issues)
        .set({
          executionState: ladderState([stage1Id, stage2Id]),
          updatedAt: new Date(Date.now() - 7 * 60_000),
        })
        .where(eq(issues.id, issueId));
      await db
        .update(activityLog)
        .set({ createdAt: new Date(Date.now() - 6 * 60_000) })
        .where(eq(activityLog.entityId, issueId));

      expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 1, terminalized: 1 });
      expect((await getIssue(issueId))?.status).toBe("done");
    });

    it("terminalizes a summary task with a null execution state and no live run", async () => {

      const issueId = await seedStrandedGenerationTask({
        companyId,
        reviewerAgentId,
        executionState: null,
      });

      const result = await reapStrandedSummaryGenerationIssues(db);

      expect(result).toEqual({ scanned: 1, terminalized: 1 });
      expect((await getIssue(issueId))?.status).toBe("done");
    });

    it("terminalizes a blocked summary task and releases a still-armed slot binding", async () => {

      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId, status: "blocked" });
      const slotId = randomUUID();
      await db.insert(summarySlots).values({
        id: slotId,
        companyId,
        scopeKind: "project",
        scopeId: "86aa3f31-ce0d-42f8-98e9-02154f9be6a9",
        slotKey: "header",
        status: "generating",
        generatingIssueId: issueId,
      });

      const result = await reapStrandedSummaryGenerationIssues(db);

      expect(result).toEqual({ scanned: 1, terminalized: 1 });
      expect((await getIssue(issueId))?.status).toBe("done");
      const [slot] = await db
        .select()
        .from(summarySlots)
        .where(eq(summarySlots.id, slotId))
        .limit(1);
      expect(slot?.generatingIssueId).toBeNull();
      expect(slot?.status).toBe("failed");
    });

    it("preserves a summary task blocked after selection and its slot binding", async () => {
      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId });
      const slotId = randomUUID();
      await db.insert(summarySlots).values({
        id: slotId,
        companyId,
        scopeKind: "project",
        scopeId: randomUUID(),
        slotKey: "header",
        status: "generating",
        generatingIssueId: issueId,
      });

      let signalLocked!: () => void;
      const locked = new Promise<void>((resolve) => {
        signalLocked = resolve;
      });
      let releaseLock!: () => void;
      const lockReleased = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const competingBlock = db.transaction(async (tx) => {
        await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).for("update");
        signalLocked();
        await lockReleased;
        await tx.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
      });
      await locked;

      const transaction = db.transaction.bind(db);
      let closeTransactionStarted = false;
      const transactionSpy = vi.spyOn(db, "transaction").mockImplementation(async (callback, config) =>
        transaction(async (tx) => {
          closeTransactionStarted = true;
          return callback(tx);
        }, config),
      );
      const reaping = reapStrandedSummaryGenerationIssues(db);
      try {
        await vi.waitFor(() => {
          expect(closeTransactionStarted).toBe(true);
        }, { timeout: 5_000, interval: 10 });
        releaseLock();
        await competingBlock;
        transactionSpy.mockRestore();
        const result = await reaping;

        expect(result).toEqual({ scanned: 1, terminalized: 0 });
        expect((await getIssue(issueId))?.status).toBe("blocked");
        const [slot] = await db.select().from(summarySlots).where(eq(summarySlots.id, slotId)).limit(1);
        expect(slot).toMatchObject({ status: "generating", generatingIssueId: issueId });
      } finally {
        releaseLock();
        transactionSpy.mockRestore();
        await competingBlock.catch(() => undefined);
        await reaping.catch(() => undefined);
        await db.delete(activityLog).where(eq(activityLog.entityId, issueId));
        await db.delete(summarySlots).where(eq(summarySlots.id, slotId));
        await db.delete(issues).where(eq(issues.id, issueId));
      }
    });

    it("terminalizes a todo summary task with a null execution state", async () => {

      const issueId = await seedStrandedGenerationTask({
        companyId,
        reviewerAgentId,
        status: "todo",
        executionState: null,
      });

      const result = await reapStrandedSummaryGenerationIssues(db);

      expect(result).toEqual({ scanned: 1, terminalized: 1 });
      expect((await getIssue(issueId))?.status).toBe("done");
    });

    it("terminalizes a card whose stamped run is dead but whose status never settled", async () => {

      const issueId = await seedStrandedGenerationTask({
        companyId,
        reviewerAgentId,
        executionState: null,
      });
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId: SUMMARIZER_AGENT_ID,
        status: "failed",
        contextSnapshot: { issueId },
      });
      await db
        .update(issues)
        .set({ executionRunId: runId, checkoutRunId: runId })
        .where(eq(issues.id, issueId));

      const result = await reapStrandedSummaryGenerationIssues(db);

      // A terminal stamped run is not a live run: the amended contract
      // selects on the absence of a LIVE run, and the funnel clears the
      // dead binding as part of the terminal transition.
      expect(result).toEqual({ scanned: 1, terminalized: 1 });
      const issue = await getIssue(issueId);
      expect(issue?.status).toBe("done");
      expect(issue?.executionRunId).toBeNull();
    });

    it("is idempotent: a second pass over already-terminal rows is a no-op", async () => {

      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId });

      expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 1, terminalized: 1 });

      const rerun = await reapStrandedSummaryGenerationIssues(db);
      expect(rerun).toEqual({ scanned: 0, terminalized: 0 });
      expect((await getIssue(issueId))?.status).toBe("done");
    });

    it("leaves a stranded summary task that still has a live run untouched", async () => {

      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId });
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId: SUMMARIZER_AGENT_ID,
        status: "running",
        contextSnapshot: { issueId },
      });
      await db
        .update(issues)
        .set({ executionRunId: runId, checkoutRunId: runId })
        .where(eq(issues.id, issueId));

      const result = await reapStrandedSummaryGenerationIssues(db);

      expect(result).toEqual({ scanned: 1, terminalized: 0 });
      expect((await getIssue(issueId))?.status).toBe("in_progress");

      // Leave the database as found: this card stays coarse-scan-visible to
      // sibling tests, so delete the fixture.
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      await db.delete(issues).where(eq(issues.id, issueId));
    });

    it("leaves a stranded summary task with a pending thread interaction untouched", async () => {

      const issueId = await seedStrandedGenerationTask({
        companyId,
        reviewerAgentId,
        executionState: null,
      });
      await db.insert(issueThreadInteractions).values({
        companyId,
        issueId,
        kind: "request_confirmation",
        status: "pending",
        payload: { version: 1, prompt: "Review native evidence" },
      });

      const result = await reapStrandedSummaryGenerationIssues(db);

      // A question awaiting a human answer is a continuation path: the card
      // is not a scan candidate at all.
      expect(result).toEqual({ scanned: 0, terminalized: 0 });
      expect((await getIssue(issueId))?.status).toBe("in_progress");
    });

    it("leaves a stranded summary task with an armed monitor untouched", async () => {

      const issueId = await seedStrandedGenerationTask({
        companyId,
        reviewerAgentId,
        executionState: null,
      });
      await db
        .update(issues)
        .set({ monitorNextCheckAt: new Date(Date.now() + 3_600_000) })
        .where(eq(issues.id, issueId));

      const result = await reapStrandedSummaryGenerationIssues(db);

      expect(result).toEqual({ scanned: 0, terminalized: 0 });
      expect((await getIssue(issueId))?.status).toBe("in_progress");
    });

    it("leaves a stranded summary task with an active task watchdog untouched", async () => {

      const issueId = await seedStrandedGenerationTask({
        companyId,
        reviewerAgentId,
        executionState: null,
      });
      await db.insert(issueWatchdogs).values({
        companyId,
        issueId,
        watchdogAgentId: reviewerAgentId,
        status: "active",
      });

      const result = await reapStrandedSummaryGenerationIssues(db);

      // The watchdog is a §2a live-continuation disjunct the coarse scan does
      // not filter on, so the card is scanned and then left to its watchdog.
      expect(result).toEqual({ scanned: 1, terminalized: 0 });
      expect((await getIssue(issueId))?.status).toBe("in_progress");

      // Leave the database as found: this card stays coarse-scan-visible to
      // sibling tests, so delete the fixture.
      await db.delete(issueWatchdogs).where(eq(issueWatchdogs.issueId, issueId));
      await db.delete(issues).where(eq(issues.id, issueId));
    });

    it("leaves a stranded summary task with an in-flight recovery action untouched", async () => {

      const issueId = await seedStrandedGenerationTask({ companyId, reviewerAgentId });
      await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId: issueId,
        kind: "active_run_watchdog",
        status: "active",
        ownerType: "board",
        cause: "execution_finalization_deadline_exceeded",
        fingerprint: `test:${issueId}`,
        nextAction: "Inspect the failed run.",
      });

      const result = await reapStrandedSummaryGenerationIssues(db);

      expect(result).toEqual({ scanned: 0, terminalized: 0 });
      expect((await getIssue(issueId))?.status).toBe("in_progress");
    });

    it("leaves a card whose last activity is inside the settle window untouched", async () => {

      const issueId = await seedStrandedGenerationTask({
        companyId,
        reviewerAgentId,
        executionState: null,
        recentActivity: true,
      });

      const result = await reapStrandedSummaryGenerationIssues(db);

      // §2a settle window: run stamping and status commit are not
      // simultaneous, so a card touched within the last five minutes is not
      // a ghost yet.
      expect(result).toEqual({ scanned: 1, terminalized: 0 });
      expect((await getIssue(issueId))?.status).toBe("in_progress");

      // Leave the database as found: this card stays coarse-scan-visible to
      // sibling tests, so delete the fixture.
      await db.delete(issues).where(eq(issues.id, issueId));
    });

    it("leaves a non-terminal card assigned to a different agent untouched", async () => {

      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Summarize project",
        status: "in_progress",
        assigneeAgentId: reviewerAgentId,
        executionState: null,
        description: generationDescription(issueId),
        updatedAt: new Date(Date.now() - 10 * 60_000),
      });

      const result = await reapStrandedSummaryGenerationIssues(db);

      // The amended population is pinned by assignee: an identically-shaped
      // card owned by another agent is not this reaper's.
      expect(result).toEqual({ scanned: 0, terminalized: 0 });
      expect((await getIssue(issueId))?.status).toBe("in_progress");
    });
  },
);

describeEmbeddedPostgres(
  "reapStrandedSummaryGenerationIssues cancels unbound summary generation tasks (SUP-20900)",
  () => {
    let db!: ReturnType<typeof createDb>;
    let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
    let companyId!: string;
    let reviewerAgentId!: string;

    beforeAll(async () => {
      tempDb = await startEmbeddedPostgresTestDatabase("unbound-summary-generation-reaper-");
      db = createDb(tempDb.connectionString);
      companyId = randomUUID();
      reviewerAgentId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name: "Unbound Summary Generation",
        issuePrefix: `U${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      });
      await db.insert(agents).values([
        { id: SUMMARIZER_AGENT_ID, companyId, name: "Summarizer", adapterType: "claude_local", status: "idle" },
        { id: reviewerAgentId, companyId, name: "Reviewer", adapterType: "claude_local", status: "idle" },
      ]);
    }, 30_000);

    afterAll(async () => {
      await tempDb?.cleanup();
    });

    function tokenDescription(generationIssueId: string) {
      return [
        "Generate the workspaces overview summary.",
        "",
        "```json",
        JSON.stringify(
          { scopeKind: "workspaces_overview", scopeId: null, slotKey: "header", generationIssueId },
          null,
          2,
        ),
        "```",
      ].join("\n");
    }

    async function seedTask(opts: {
      assigneeAgentId: string;
      ageMs?: number;
      description?: (issueId: string) => string;
      bound?: boolean;
      monitor?: boolean;
    }) {
      const issueId = randomUUID();
      const age = opts.ageMs ?? 60 * 60_000;
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Refresh stale summary slot",
        status: "in_progress",
        assigneeAgentId: opts.assigneeAgentId,
        description: (opts.description ?? tokenDescription)(issueId),
        createdAt: new Date(Date.now() - age),
        updatedAt: new Date(Date.now() - age),
        monitorNextCheckAt: opts.monitor ? new Date(Date.now() + 60 * 60_000) : null,
      });
      if (opts.bound) {
        await db.insert(summarySlots).values({
          companyId,
          scopeKind: "project",
          scopeId: randomUUID(),
          slotKey: "header",
          status: "generating",
          generatingIssueId: issueId,
        });
      }
      return issueId;
    }

    const statusOf = (issueId: string) =>
      db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]?.status);

    it("cancels an unbound token-bearing task", async () => {
      const issueId = await seedTask({ assigneeAgentId: SUMMARIZER_AGENT_ID });

      const result = await reapStrandedSummaryGenerationIssues(db);

      expect(result.terminalized).toBeGreaterThanOrEqual(1);
      expect(await statusOf(issueId)).toBe("cancelled");
      expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 0, terminalized: 0 });
    });

    it("cancels a task whose token carries the self-armed placeholder id", async () => {
      const issueId = await seedTask({
        assigneeAgentId: reviewerAgentId,
        description: () => tokenDescription("<this-issue-id>"),
      });

      await reapStrandedSummaryGenerationIssues(db);

      expect(await statusOf(issueId)).toBe("cancelled");
    });

    it("leaves a task bound to a slot alone", async () => {
      const issueId = await seedTask({ assigneeAgentId: SUMMARIZER_AGENT_ID, bound: true, monitor: true });

      await reapStrandedSummaryGenerationIssues(db);

      expect(await statusOf(issueId)).toBe("in_progress");
    });

    it("leaves a bound task that review reassigned to another agent alone", async () => {
      const issueId = await seedTask({ assigneeAgentId: reviewerAgentId, bound: true });

      await reapStrandedSummaryGenerationIssues(db);

      expect(await statusOf(issueId)).toBe("in_progress");
    });

    it("leaves a freshly minted unbound task alone while it may still be mid-mint", async () => {
      const issueId = await seedTask({ assigneeAgentId: reviewerAgentId, ageMs: 60_000 });

      await reapStrandedSummaryGenerationIssues(db);

      expect(await statusOf(issueId)).toBe("in_progress");
    });

    it("leaves an issue without a generation token block alone", async () => {
      const plain = await seedTask({ assigneeAgentId: reviewerAgentId, description: () => "Fix the thing." });
      const otherJson = await seedTask({
        assigneeAgentId: reviewerAgentId,
        description: () => "```json\n{\"generationIssueId\": \"x\"}\n```",
      });

      await reapStrandedSummaryGenerationIssues(db);

      expect(await statusOf(plain)).toBe("in_progress");
      expect(await statusOf(otherJson)).toBe("in_progress");
    });
  },
);
describeEmbeddedPostgres("native review execution reconciliation admission", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("execution-control-review-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 30_000);
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await tempDb?.cleanup(); });

  it.each([true, false])("only releases the exact admitted review (admitted=%s)", async (admitted) => {
    const companyId = randomUUID();
    const workerId = randomUUID();
    const reviewerId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const sourceRunId = randomUUID();
    const decisionId = randomUUID();
    const interactionId = randomUUID();
    const now = new Date();
    await db.insert(companies).values({ id: companyId, name: "Reviewer recovery", issuePrefix: admitted ? "RRA" : "RRN" });
    await db.insert(agents).values([
      { id: workerId, companyId, name: "Worker", adapterType: "codex_local", status: "idle" },
      { id: reviewerId, companyId, name: "Reviewer", adapterType: "codex_local", status: "running" },
    ]);
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId: reviewerId, status: "running", runtimeMode: "native",
      nativeIssueId: issueId, executionControlDeadlineAt: new Date(now.getTime() - 60_000),
      contextSnapshot: { issueId, ...(admitted ? { nativeReviewInteractionId: interactionId, nativeReviewDecisionId: decisionId } : {}) },
    });
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId: workerId, status: "succeeded", runtimeMode: "native", nativeIssueId: issueId });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Review task", status: "in_review", statusVersion: 1,
      lastStatusDecisionId: decisionId, assigneeAgentId: workerId, executionRunId: runId, checkoutRunId: runId,
    });
    const contractId = randomUUID();
    const resultId = randomUUID();
    const assessmentId = randomUUID();
    await db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1, schemaVersion: "1", policyVersion: "test", risk: "low", completionAuthority: "agent_claim_policy", incompleteCriteriaPolicy: "block", contractJson: {}, canonicalSha256: randomUUID(), createdByActorType: "agent", createdByActorId: workerId });
    await db.update(heartbeatRuns).set({ completionContractId: contractId }).where(eq(heartbeatRuns.id, sourceRunId));
    await db.insert(nativeRunResults).values({ id: resultId, companyId, issueId, runId: sourceRunId, completionContractId: contractId, serverFingerprint: randomUUID(), schemaStatus: "valid", resultJson: {}, canonicalSha256: randomUUID() });
    await db.insert(workAssessments).values({ id: assessmentId, companyId, issueId, runId: sourceRunId, contractId, resultId, triggerKind: "test", triggerActorCompanyId: companyId, priorIssueStatus: "in_progress", priorStatusVersion: 0, policyVersion: "test", assessmentJson: {}, inputDigest: randomUUID() });
    await db.insert(statusDecisions).values({
      id: decisionId, companyId, issueId, runId: sourceRunId, assessmentId: assessmentId, decisionVersion: 1,
      policyVersion: "test", fromStatus: "in_progress", toStatus: "in_review", reasonCode: "completion_review",
      decisionJson: { projectedStatusVersion: 1 }, decisionDigest: randomUUID(), applicationState: "applied",
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId, companyId, issueId, kind: "request_confirmation", status: "pending",
      continuationPolicy: "wake_assignee", requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone",
      resolverPolicyProvenance: "inherited", sourceRunId: sourceRunId, addresseeAgentId: reviewerId,
      payload: { version: 1, prompt: "Review", target: { type: "custom", key: "native_completion_review", revisionId: decisionId } },
    });
    await reconcileAbandonedExecutionControl(db, now);
    await reconcileAbandonedExecutionControl(db, now);
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const [review] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interactionId));
    expect(updatedIssue).toMatchObject({ assigneeAgentId: workerId, executionRunId: admitted ? null : runId, checkoutRunId: admitted ? null : runId });
    const recovery = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
    expect(recovery).toHaveLength(admitted ? 1 : 0);
    if (admitted) expect(recovery[0]).toMatchObject({ maxAttempts: 3, wakePolicy: null, returnOwnerAgentId: workerId });
    expect(updatedRun?.status).toBe("failed");
    expect(review?.status).toBe("pending");
  });
});


enableRunFailureReporting();
