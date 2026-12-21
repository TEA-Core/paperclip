import { CONVERSATION_CONTINUATION_POLICY } from "../services/conversation-continuation.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderPaperclipWakePrompt } from "@paperclipai/adapter-utils/server-utils";
import type { AgentEnvConfig } from "@paperclipai/shared";
import {
  costEvents,
  agents,
  agentRuntimeState,
  authUsers,
  boardApiKeys,
  agentWakeupRequests,
  activityLog,
  companies,
  createDb,
  documentRevisions,
  documents,
  environmentLeases,
  environments,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueInboxArchives,
  issueRecoveryActions,
  issueRelations,
  executionWorkspaces,
  issueWorkProducts,
  issueThreadInteractions,
  projects,
  projectWorkspaces,
  routines,
  workspaceOperations,
  issues,
  unWakeableArchives,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { logger } from "../middleware/logger.js";
import { issueRoutes } from "../routes/issues.js";
import { buildPaperclipWakePayload, heartbeatService, isNeverLaunchedDispatchRun, isSpentReviewParticipantRecoveryAttempt, shouldBlockReviewParticipantRecovery } from "../services/heartbeat.js";
import { deliverReconciledExecutions, markExecutionReconciliation } from "../services/execution-recovery-resolution.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { workspaceOperationService, isNativeWorkspaceFinalizationOperationActive } from "../services/workspace-operations.js";
import { issueRecoveryActionService, type UpsertIssueRecoveryActionInput } from "../services/issue-recovery-actions.js";
import { recoveryService } from "../services/recovery/service.js";
import { attentionService } from "../services/attention.js";
import { buildIssueBlockersResolvedWakeStateKey } from "../services/issue-dependency-wakeups.js";
import { buildConfigurationIncompleteRecoveryNoticeSeed } from "../services/recovery/stranded-notice.js";
import { issueService } from "../services/issues.js";
import { environmentService } from "../services/environments.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { withNativeWorkspaceFinalizationOwnership } from "../services/native-runtime/native-workspace-finalization-ownership.js";
import { noticeMetadataReferencesRecoveryAction } from "../services/recovery/successful-run-handoff.js";
import { taskInterruptionPresentation } from "../services/task-interruption-presentation.js";
import * as claudeCliCapabilities from "../../../packages/adapters/claude-local/src/server/cli-capabilities.js";
import type { GitHubTokenResolution } from "../services/github-credential.js";

// SUP-21902: the done-transition guard resolves a company GitHub token and
// the declared Tier 2 probe head through the commits API. These mocks are
// gated on `tier2GuardMock.enabled`, which only the Tier 2 recovery-close
// test turns on, so every other test in this file keeps the real GitHub
// behavior; when enabled the fixture remote serves the recorded merge
// commit for any commit ref.
const tier2GuardMock = vi.hoisted(() => ({ enabled: false }));
vi.mock("../services/github-fetch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/github-fetch.js")>();
  return {
    ...actual,
    ghFetch: (url: string, init?: RequestInit) =>
      tier2GuardMock.enabled && typeof url === "string" && /\/commits\//.test(url)
        ? Promise.resolve({ ok: true, status: 200, json: async () => ({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }) } as unknown as Response)
        : tier2GuardMock.enabled && typeof url === "string" && /\/git\/ref\/heads\//.test(url)
          ? Promise.resolve(new Response(JSON.stringify({ object: { sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" } }), { status: 200 }))
          : actual.ghFetch(url, init),
  };
});
// Gate on the same flag via the secrets service (the credential module stays
// real): only the Tier 2 recovery-close test resolves a GitHub token.
vi.mock("../services/secrets.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/secrets.js")>();
  return {
    ...actual,
    secretService: (...args: Parameters<typeof actual.secretService>) =>
      tier2GuardMock.enabled
        ? {
            getByName: async () => ({ id: "secret-1", name: "GITHUB_TOKEN" }),
            resolveSecretValue: async () => "test-token",
          }
        : actual.secretService(...args),
  };
});
// secrets.ts now reaches github-credential.ts through its own static imports
// (instance-settings -> external-agents -> ... -> approval-status-reconciler),
// so github-credential binds the unmocked secret service while the factory
// above loads the original module. Gate the token resolvers on the same flag at
// the credential seam so the Tier 2 and delivery-head reads still get a token.
vi.mock("../services/github-credential.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/github-credential.js")>();
  const testToken: GitHubTokenResolution = { token: "test-token", scope: "company", secretName: "GITHUB_TOKEN" };
  return {
    ...actual,
    resolveGitHubToken: (...args: Parameters<typeof actual.resolveGitHubToken>) =>
      tier2GuardMock.enabled ? Promise.resolve(testToken) : actual.resolveGitHubToken(...args),
    resolveGitHubTokenForRepo: (...args: Parameters<typeof actual.resolveGitHubTokenForRepo>) =>
      tier2GuardMock.enabled ? Promise.resolve(testToken) : actual.resolveGitHubTokenForRepo(...args),
    resolveGitHubTokenCandidatesForRepo: (...args: Parameters<typeof actual.resolveGitHubTokenCandidatesForRepo>) =>
      tier2GuardMock.enabled ? Promise.resolve([testToken]) : actual.resolveGitHubTokenCandidatesForRepo(...args),
  };
});

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function makeRecoveryActionRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-05-09T19:30:00.000Z");
  return {
    id: randomUUID(),
    companyId: "company-1",
    sourceIssueId: "source-1",
    recoveryIssueId: null,
    kind: "missing_disposition",
    status: "active",
    ownerType: "agent",
    ownerAgentId: "agent-1",
    ownerUserId: null,
    previousOwnerAgentId: null,
    returnOwnerAgentId: null,
    cause: "successful_run_missing_issue_disposition",
    fingerprint: "missing-disposition:fingerprint",
    evidence: {},
    nextAction: "Choose a valid issue disposition.",
    wakePolicy: null,
    monitorPolicy: null,
    attemptCount: 1,
    maxAttempts: null,
    timeoutAt: null,
    lastAttemptAt: now,
    outcome: null,
    resolutionNote: null,
    resolvedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// Stranded-run fixtures began before anything the test later records.
const LATEST_RUN_TIMES = { startedAt: new Date(), createdAt: new Date() };

describe("issueRecoveryActionService", () => {
  it.each(["unrelated unique constraint", "other SQLSTATE", "cyclic cause"])("does not retry %s errors", async kind => {
    const constraint = "issue_recovery_actions_active_source_uq";
    const error: Error & { cause?: unknown } = new Error("Wrapped database failure");
    error.cause = kind === "unrelated unique constraint" ? { code: "23505", constraint_name: "other_unique_constraint" }
      : kind === "other SQLSTATE" ? { code: "23503", constraint_name: constraint } : error;
    // The fork locks the source issue row first (`.for("update")`) to serialize
    // action creation with restore-participant, reads the active action, then
    // reads the fingerprint's cumulative history (SUP-15847) before inserting.
    // Upstream's terminal-source guard adds one more select in between.
    const query = { from() { return this; }, where() { return this; }, orderBy() { return this; },
      for() { return Promise.resolve([{ id: "issue" }]); }, limit() { return Promise.resolve([]); },
      then(onFulfilled?: (rows: unknown[]) => unknown) { return Promise.resolve([]).then(onFulfilled); } };
    const fakeDb = {
      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> { return fn(fakeDb); },
      execute: vi.fn(async () => [{ pendingPreparationContinuation: false }]),
      select: vi.fn(() => query),
      insert: vi.fn(() => ({ values: () => ({ returning: async () => { throw error; } }) })),
    };
    await expect(issueRecoveryActionService(fakeDb as never).upsertSourceScoped({ companyId: "company", sourceIssueId: "issue",
      kind: "missing_disposition", cause: "saved-debt", fingerprint: "same-source", nextAction: "Restore existing work." }))
      .rejects.toBe(error);
    expect(fakeDb.select).toHaveBeenCalledTimes(4);
    expect(fakeDb.insert).toHaveBeenCalledOnce();
  });
  it("does not reactivate an action resolved between the active read and update", async () => {
    const existingRow = makeRecoveryActionRow({ id: "existing-action", attemptCount: 1 });
    const createdRow = makeRecoveryActionRow({ id: "new-action", attemptCount: 1 });
    const selectResults = [[{ id: "source-1" }], [existingRow], []];

    const makeSelectQuery = (rows: unknown[]) => ({
      from() {
        return this;
      },
      for() {
        return Promise.resolve(rows);
      },
      where() {
        return this;
      },
      orderBy() {
        return this;
      },
      limit() {
        return Promise.resolve(rows);
      },
      // Superset of the two shapes the service reads: a `.limit()` chain, and a
      // bare `.orderBy()` chain (awaiting the builder resolves to the rows).
      then(onFulfilled?: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    });

    const fakeTx = {
      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> { return fn(fakeDb); },
      execute: vi.fn(async () => [{ pendingPreparationContinuation: false }]),
      select: vi.fn(() => makeSelectQuery(selectResults.shift() ?? [])),
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => []),
          })),
        })),
      })),
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          returning: vi.fn(async () => [createdRow]),
        })),
      })),
    };
    const fakeDb = {
      ...fakeTx,
      // The service nests a savepoint transaction inside its outer one.
      transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>): Promise<unknown> => callback(fakeDb)),
    };

    const result = await issueRecoveryActionService(fakeDb as never).upsertSourceScoped({
      companyId: "company-1",
      sourceIssueId: "source-1",
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: "agent-1",
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      nextAction: "Choose a valid issue disposition.",
    });

    expect(result).toMatchObject({ id: "new-action", status: "active" });
    expect(fakeTx.update).toHaveBeenCalledTimes(1);
    expect(fakeTx.insert).toHaveBeenCalledTimes(1);
  });
});

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue recovery action tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue recovery actions", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let operationLogRoot: string;
  const priorOperationLogRoot = process.env.WORKSPACE_OPERATION_LOG_BASE_PATH;

  beforeAll(async () => {
    operationLogRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-recovery-operation-logs-"));
    process.env.WORKSPACE_OPERATION_LOG_BASE_PATH = operationLogRoot;
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-recovery-actions-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 30_000);

  // Escalation refuses a stale snapshot, so re-escalations pass the current row.
  async function currentIssueRow(issueId: string) {
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    return row!;
  }

  afterEach(async () => {
    await heartbeatService(db).drainActiveRunExecutions();
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(workspaceOperations);
    await db.delete(issueThreadInteractions);
    await db.delete(issueRecoveryActions);
    await db.delete(issueComments);
    await db.delete(environmentLeases);
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(environments);
    await db.delete(issueInboxArchives);
    await db.delete(unWakeableArchives);
    await db.delete(issueWorkProducts);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(routines);
    await db.delete(projects);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(boardApiKeys);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
    if (priorOperationLogRoot === undefined) delete process.env.WORKSPACE_OPERATION_LOG_BASE_PATH;
    else process.env.WORKSPACE_OPERATION_LOG_BASE_PATH = priorOperationLogRoot;
    await fs.rm(operationLogRoot, { recursive: true, force: true });
  });

  async function seedCompany() {
    const companyId = randomUUID();
    const managerId = randomUUID();
    const coderId = randomUUID();
    const sourceIssueId = randomUUID();
    const prefix = `RA${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Recovery Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: managerId,
        companyId,
        name: "CTO",
        role: "cto",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: coderId,
        companyId,
        name: "Coder",
        role: "engineer", capabilities: "Implement and verify repository changes.",
        status: "idle",
        reportsTo: managerId,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      title: "Implement backend recovery",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: coderId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
    });
    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    return { companyId, managerId, coderId, sourceIssueId, prefix, sourceIssue: sourceIssue! };
  }

  async function seedHeartbeatRun(input: {
    companyId: string;
    agentId: string;
    runId: string;
    issueId?: string;
    status?: string;
  }) {
    await db.insert(heartbeatRuns).values({
      id: input.runId,
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: "manual",
      status: input.status ?? "running",
      startedAt: new Date("2026-05-13T18:00:00.000Z"),
      contextSnapshot: input.issueId ? { issueId: input.issueId } : undefined,
    });
  }

  // Backlog + unassigned so it never enters reconcileStrandedAssignedIssues' own candidate scan.
  async function seedUnresolvedBlocker(input: { companyId: string; prefix: string; relatedIssueId: string }) {
    const blockerIssueId = randomUUID();
    const issueNumber = 1000 + Math.floor(Math.random() * 900000);
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId: input.companyId,
      title: "Real dependency blocking the source issue",
      status: "backlog",
      priority: "medium",
      issueNumber,
      identifier: `${input.prefix}-${issueNumber}`,
    });
    await db.insert(issueRelations).values({
      companyId: input.companyId,
      issueId: blockerIssueId,
      relatedIssueId: input.relatedIssueId,
      type: "blocks",
    });
    return blockerIssueId;
  }

  function createApp(
    actor: any = { type: "board", source: "local_implicit" },
    opts: Parameters<typeof issueRoutes>[2] = {},
  ) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, opts));
    app.use(errorHandler);
    return app;
  }

  async function seedNativeFinalizationRecovery(status: string) {
    const fixture = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.coderId,
      status,
      runtimeMode: "native",
      nativeIssueId: fixture.sourceIssueId,
      nativePhase: "finalizing",
      // Native coordinator retries resume this original run, without creating
      // the legacy scheduled_retry_reason projection.
      scheduledRetryReason: null,
      contextSnapshot: { issueId: fixture.sourceIssueId },
    });
    const svc = issueRecoveryActionService(db);
    await svc.upsertSourceScoped({
      companyId: fixture.companyId,
      sourceIssueId: fixture.sourceIssueId,
      kind: "active_run_watchdog",
      ownerType: "agent",
      ownerAgentId: fixture.coderId,
      cause: "native_finalization_invalid",
      fingerprint: `native:${runId}`,
      nextAction: "Finish the existing run.",
      wakePolicy: { kind: "resume_native_run", runId, notBefore: "2020-01-01T00:00:00Z" },
      maxAttempts: 3,
    });
    return { ...fixture, runId, svc };
  }

  it.each(["queued", "running"])("projects the exact %s native run without a legacy scheduled retry", async (status) => {
    const { companyId, sourceIssueId, runId, svc } = await seedNativeFinalizationRecovery(status);
    const expected = { runId, status, workspaceOperationId: null };
    expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toEqual(expected);
    expect((await svc.listActiveForIssues(companyId, [sourceIssueId])).get(sourceIssueId)?.nativeRunActivity).toEqual(expected);
    const response = await request(createApp()).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(response.body.scheduledRetry).toBeNull();
    expect(response.body.activeRecoveryAction.nativeRunActivity).toEqual(expected);
  });

  it("projects an actual long-running export while its original heartbeat remains failed, then clears it", async () => {
    const { companyId, sourceIssueId, runId, svc } = await seedNativeFinalizationRecovery("failed");
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const work = workspaceOperationService(db).createRecorder({ companyId, issueId: sourceIssueId, heartbeatRunId: runId }).recordOperation({
      phase: "workspace_finalize", metadata: { owningService: "native_workspace_finalizer" },
      run: async () => { started(); await held; return { status: "succeeded" }; },
    });
    await entered;
    let operationId: string;
    try {
      const [operation] = await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, runId));
      operationId = operation!.id;
      // A slow callback remains live independently of elapsed wall-clock time.
      await db.update(workspaceOperations).set({ startedAt: new Date("2000-01-01T00:00:00Z") }).where(eq(workspaceOperations.id, operationId));
      const scope = { companyId, issueId: sourceIssueId, runId, operationId };
      expect(isNativeWorkspaceFinalizationOperationActive(scope)).toBe(true);
      expect(isNativeWorkspaceFinalizationOperationActive({ ...scope, companyId: randomUUID() })).toBe(false);
      expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toEqual({
        runId, status: "running", workspaceOperationId: operationId,
      });
    } finally { release(); await work; }
    expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toBeNull();
    // Even a stranded DB row cannot turn a joined callback back into activity.
    await db.update(workspaceOperations).set({ status: "running", finishedAt: null }).where(eq(workspaceOperations.id, operationId!));
    expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toBeNull();
  });

  it("keeps the activity claim until a timed-out export callback actually joins", async () => {
    const { companyId, sourceIssueId, runId } = await seedNativeFinalizationRecovery("failed");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const work = workspaceOperationService(db).createRecorder({ companyId, issueId: sourceIssueId, heartbeatRunId: runId }).recordOperation({
      phase: "workspace_finalize", metadata: { owningService: "native_workspace_finalizer" }, timeoutMs: 10,
      run: async () => { await held; return { status: "succeeded" }; },
    });
    try {
      await expect(work).rejects.toThrow("exceeded");
      const [operation] = await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, runId));
      const scope = { companyId, issueId: sourceIssueId, runId, operationId: operation!.id };
      expect(isNativeWorkspaceFinalizationOperationActive(scope)).toBe(true);
      release();
      await held;
      await new Promise((resolve) => setImmediate(resolve));
      expect(isNativeWorkspaceFinalizationOperationActive(scope)).toBe(false);
    } finally { release(); }
  });

  it("does not treat an orphaned running export record as live after controller loss", async () => {
    const { companyId, sourceIssueId, runId, svc } = await seedNativeFinalizationRecovery("failed");
    await db.insert(workspaceOperations).values({
      companyId, issueId: sourceIssueId, heartbeatRunId: runId,
      phase: "workspace_finalize", status: "running",
      metadata: { owningService: "native_workspace_finalizer" },
    });
    expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toBeNull();
  });

  it.each(["company", "issue", "legacy", "finished"])("rejects an apparently live run with the wrong %s authority", async (mismatch) => {
    const { companyId, sourceIssueId, runId, svc } = await seedNativeFinalizationRecovery("running");
    const other = await seedCompany();
    // Exercise service rejection of historical corruption behind the immutable binding trigger.
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.update(heartbeatRuns).set({
      ...(mismatch === "company" ? { companyId: other.companyId, agentId: other.coderId } : {}),
      ...(mismatch === "issue" ? { nativeIssueId: other.sourceIssueId } : {}),
      ...(mismatch === "legacy" ? { runtimeMode: "legacy" } : {}),
      ...(mismatch === "finished" ? { finishedAt: new Date() } : {}),
    }).where(eq(heartbeatRuns.id, runId));
    });
    expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toBeNull();
  });

  it.each(["company", "issue", "run", "phase", "owner", "finished"])(
    "does not borrow native finalization activity with a different %s binding", async (mismatch) => {
      const { companyId, sourceIssueId, runId, svc } = await seedNativeFinalizationRecovery("failed");
      const other = await seedNativeFinalizationRecovery("running");
      await db.insert(workspaceOperations).values({
        companyId: mismatch === "company" ? other.companyId : companyId,
        issueId: mismatch === "issue" ? other.sourceIssueId : sourceIssueId,
        heartbeatRunId: mismatch === "run" ? other.runId : runId,
        phase: mismatch === "phase" ? "workspace_prepare" : "workspace_finalize",
        status: "running", finishedAt: mismatch === "finished" ? new Date() : null,
        metadata: { owningService: mismatch === "owner" ? "different_service" : "native_workspace_finalizer" },
      });
      expect((await svc.getActiveForIssue(companyId, sourceIssueId))?.nativeRunActivity).toBeNull();
      expect((await svc.listActiveForIssues(companyId, [sourceIssueId, other.sourceIssueId])).get(sourceIssueId)?.nativeRunActivity).toBeNull();
    },
  );

  // Fork contract: upsertSourceScoped locks the source issue row before it reads
  // or inserts, so the two instances serialize on that row instead of both
  // racing their inserts (upstream's shape). The second must still converge.
  it("converges two service instances serialized on the source issue row lock", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const input = { companyId, sourceIssueId, kind: "stranded_assigned_issue" as const, ownerType: "agent" as const,
      ownerAgentId: managerId, cause: "stranded_assigned_issue", fingerprint: "concurrent-source",
      evidence: { sourceRunId: "concurrent-source-run" }, lastAttemptAt: new Date("2026-11-03T12:00:00Z"),
      nextAction: "Restore the existing execution path." };
    let release!: () => void, acquired!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    const lock = db.transaction(async tx => {
      await tx.execute(sql`lock table issue_recovery_actions in share mode`);
      acquired(); await gate;
    });
    await locked;
    const outcomes = Promise.allSettled([issueRecoveryActionService(db).upsertSourceScoped(input),
      issueRecoveryActionService(db).upsertSourceScoped(input)]);
    try {
      await vi.waitFor(async () => {
        const [waiting] = await db.execute<{ inserts: number; total: number }>(sql`select
            count(*) filter (where query like 'insert into "issue_recovery_actions"%')::int as inserts,
            count(*)::int as total
          from pg_stat_activity
          where datname = current_database() and state = 'active' and wait_event_type = 'Lock'`);
        // One insert waits on the table lock; the other upsert waits on the row lock.
        expect(waiting).toMatchObject({ inserts: 1, total: 2 });
      }, { timeout: 5000, interval: 20 });
    } finally { release(); await lock; await outcomes; }
    const results = await outcomes;
    const active = await db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.companyId, companyId),
      eq(issueRecoveryActions.sourceIssueId, sourceIssueId), sql`${issueRecoveryActions.status} in ('active', 'escalated')`));
    expect(active).toHaveLength(1);
    expect(results.flatMap(result => result.status === "rejected" ? [{
      name: result.reason?.constructor?.name, code: result.reason?.code,
      causeName: result.reason?.cause?.constructor?.name, causeCode: result.reason?.cause?.code,
      causeConstraint: result.reason?.cause?.constraint_name,
    }] : [])).toEqual([]);
    expect(results.map(result => result.status === "fulfilled" ? result.value.id : null)).toEqual([active[0]!.id, active[0]!.id]);
    // The lost insert uses the existing upsert merge, just like a second sequential call.
    expect(active[0]).toMatchObject({
      status: "active", attemptCount: 2, maxAttempts: null, timeoutAt: null,
      ownerType: "agent", ownerAgentId: managerId, ownerUserId: null,
      evidence: input.evidence, lastAttemptAt: input.lastAttemptAt,
      nextAction: input.nextAction, wakePolicy: null, monitorPolicy: null,
    });
  });

  it("upserts one active source-scoped action per issue and keeps company scoping explicit", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);

    const first = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "recovery:fingerprint",
      evidence: { latestRunId: "run-1" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });
    const second = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "recovery:fingerprint",
      evidence: { latestRunId: "run-2" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });

    expect(second.id).toBe(first.id);
    expect(second.attemptCount).toBe(2);
    expect(second.evidence).toMatchObject({ latestRunId: "run-2" });
    expect(await svc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({ id: first.id });
    expect(await svc.getActiveForIssue(randomUUID(), sourceIssueId)).toBeNull();
  });

  it("does not resurrect an exhausted action via upsertSourceScoped", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const actionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId,
      sourceIssueId,
      recoveryIssueId: null,
      kind: "stranded_assigned_issue",
      status: "escalated",
      ownerType: "board",
      ownerAgentId: null,
      ownerUserId: null,
      previousOwnerAgentId: managerId,
      returnOwnerAgentId: null,
      cause: "stranded_assigned_issue",
      fingerprint: "recovery:fingerprint",
      evidence: { latestRunId: "run-1" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
      monitorPolicy: null,
      attemptCount: 5,
      maxAttempts: null,
      timeoutAt: null,
      lastAttemptAt: new Date("2026-05-09T19:30:00.000Z"),
      outcome: "exhausted",
      resolutionNote: null,
      resolvedAt: null,
    });

    const result = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "recovery:fingerprint",
      evidence: { latestRunId: "run-2" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });

    expect(result.id).toBe(actionId);
    expect(result.status).toBe("escalated");
    expect(result.outcome).toBe("exhausted");
    expect(result.attemptCount).toBe(5);

    const row = await db
      .select({
        status: issueRecoveryActions.status,
        outcome: issueRecoveryActions.outcome,
        attemptCount: issueRecoveryActions.attemptCount,
      })
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, actionId))
      .then((rows) => rows[0]);
    expect(row).toMatchObject({
      status: "escalated",
      outcome: "exhausted",
      attemptCount: 5,
    });
  });

  it("emits the exhaustion comment at most once across sweep + producer upsert cycles", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const staleAt = new Date(Date.now() - 30 * 60 * 1000);
    const actionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId,
      sourceIssueId,
      recoveryIssueId: null,
      kind: "stranded_assigned_issue",
      status: "active",
      ownerType: "agent",
      ownerAgentId: managerId,
      ownerUserId: null,
      previousOwnerAgentId: null,
      returnOwnerAgentId: null,
      cause: "stranded_assigned_issue",
      fingerprint: "recovery:fingerprint",
      evidence: { latestRunId: "run-1" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner", reason: "test" },
      monitorPolicy: null,
      attemptCount: 5,
      maxAttempts: null,
      timeoutAt: null,
      lastAttemptAt: staleAt,
    });

    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const svc = issueRecoveryActionService(db);

    const first = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
    expect(first.maxAttemptsReached).toBe(1);

    const upserted = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint: "recovery:fingerprint",
      evidence: { latestRunId: "run-2" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });
    expect(upserted.status).toBe("escalated");
    expect(upserted.outcome).toBe("exhausted");

    const second = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
    expect(second.maxAttemptsReached).toBe(0);

    const comments = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, sourceIssueId));
    const exhaustionComments = comments.filter((c) => (c.body ?? "").includes("exhausted its attempt ceiling"));
    expect(exhaustionComments).toHaveLength(1);
  });

  async function seedExhaustedSweepCandidate(input: { companyId: string; managerId: string; sourceIssueId: string; fingerprint: string }) {
    const staleAt = new Date(Date.now() - 30 * 60 * 1000);
    const actionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId: input.companyId,
      sourceIssueId: input.sourceIssueId,
      recoveryIssueId: null,
      kind: "stranded_assigned_issue",
      status: "active",
      ownerType: "agent",
      ownerAgentId: input.managerId,
      ownerUserId: null,
      previousOwnerAgentId: null,
      returnOwnerAgentId: null,
      cause: "stranded_assigned_issue",
      fingerprint: input.fingerprint,
      evidence: { latestRunId: "run-1" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner", reason: "test" },
      monitorPolicy: null,
      attemptCount: 5,
      maxAttempts: null,
      timeoutAt: null,
      lastAttemptAt: staleAt,
    });
    return { actionId, staleAt };
  }

  it("keeps a swept-exhausted action sticky against ordinary resolution and refuses to re-mint a post-ceiling action", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const fingerprint = "recovery:stuck:fingerprint";
    const { actionId } = await seedExhaustedSweepCandidate({ companyId, managerId, sourceIssueId, fingerprint });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const svc = issueRecoveryActionService(db);

    const sweep = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
    expect(sweep.maxAttemptsReached).toBe(1);

    // Ordinary (non-board) resolution, e.g. source revalidation, must not clear the exhaustion.
    const cleared = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      fingerprint,
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Source revalidation claims the issue recovered.",
    });
    expect(cleared).toBeNull();

    const [row] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, actionId));
    expect(row).toMatchObject({ status: "escalated", outcome: "exhausted", attemptCount: 5 });

    // A producer upsert for the same fingerprint must return the terminal row, not mint a new one.
    const upserted = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint,
      evidence: { latestRunId: "run-2" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });
    expect(upserted.id).toBe(actionId);
    expect(upserted.status).toBe("escalated");
    expect(upserted.outcome).toBe("exhausted");
    expect(upserted.attemptCount).toBe(5);

    // Repeated sweeps must not post further exhaustion comments.
    const repeat = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
    expect(repeat.maxAttemptsReached).toBe(0);
    const again = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
    expect(again.maxAttemptsReached).toBe(0);

    const comments = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, sourceIssueId));
    expect(comments.filter((c) => (c.body ?? "").includes("exhausted its attempt ceiling"))).toHaveLength(1);
  });

  it("lets an explicit board resolution clear a swept-exhausted action and re-mint a fresh attempt budget", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const fingerprint = "recovery:board:fingerprint";
    const { actionId } = await seedExhaustedSweepCandidate({ companyId, managerId, sourceIssueId, fingerprint });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const svc = issueRecoveryActionService(db);

    const sweep = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
    expect(sweep.maxAttemptsReached).toBe(1);

    const cleared = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      fingerprint,
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Board reviewed; recovery no longer needed.",
      boardResolution: true,
    });
    expect(cleared?.id).toBe(actionId);
    expect(cleared?.status).toBe("cancelled");
    expect(await svc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();

    const upserted = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint,
      evidence: { latestRunId: "run-2" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });
    expect(upserted.id).not.toBe(actionId);
    expect(upserted.status).toBe("active");
    expect(upserted.attemptCount).toBe(1);
    expect(upserted.outcome).toBeNull();
  });

  it("SUP-15847 (round 2): a re-park of a board-reset successor keeps the fresh budget, not the closed predecessor's depth", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const fingerprint = "recovery:board-reset-boundary:fingerprint";
    const run2 = randomUUID();
    const { actionId } = await seedExhaustedSweepCandidate({ companyId, managerId, sourceIssueId, fingerprint });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const svc = issueRecoveryActionService(db);

    // 1. Sweep escalates the exhausted candidate to the ceiling.
    const sweep = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
    expect(sweep.maxAttemptsReached).toBe(1);

    // 2. An explicit board resolution closes the spent lineage.
    const cleared = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      fingerprint,
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Board reviewed; fresh budget granted.",
      boardResolution: true,
    });
    expect(cleared?.id).toBe(actionId);
    expect(await svc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();

    // 3. The reconciler re-parks on a fresh run: the board reset mints a fresh
    //    attempt-1 successor and stamps the lineage boundary on it.
    const successor = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint,
      evidence: { latestRunId: run2 },
      nextAction: "Restore a live execution path.",
    });
    expect(successor).toMatchObject({ status: "active", attemptCount: 1 });
    expect(successor.evidence.lineageReset).toBeTruthy();

    // 4. The successor is resolved on run2, then the reconciler re-parks on
    //    the SAME run (stale evidence) with zero intervening dispatch.
    await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      actionId: successor.id,
      status: "resolved",
      outcome: "restored",
      resolutionNote: "durable_path_restored:healthy_child",
    });
    // Seed the issue's latest run so the escalation branch's run-match gate
    // would fire if the closed predecessor's depth were ever re-counted.
    await seedHeartbeatRun({ companyId, agentId: managerId, runId: run2, issueId: sourceIssueId, status: "failed" });

    const reParked = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint,
      evidence: { latestRunId: run2 },
      nextAction: "Restore a live execution path.",
    });

    // The fresh board-reset budget is still alive: this is the successor's
    // SECOND attempt, not a re-escalation of the closed predecessor's depth.
    expect(reParked).toMatchObject({ status: "active", attemptCount: 2 });
    expect(reParked.outcome).toBeNull();
    // The read projection reports the fresh lineage depth (2), not the
    // pre-reset spent history (which would read as 7 without the boundary).
    const totals = await svc.getFingerprintAttemptTotals(companyId, sourceIssueId);
    expect(totals[fingerprint]).toBe(2);
  });

  it("lets the resolve endpoint clear a swept-exhausted action so a fresh action can be minted", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const fingerprint = "recovery:endpoint:fingerprint";
    const { actionId } = await seedExhaustedSweepCandidate({ companyId, managerId, sourceIssueId, fingerprint });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const sweep = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
    expect(sweep.maxAttemptsReached).toBe(1);

    const app = createApp();
    const res = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        outcome: "cancelled",
        sourceIssueStatus: "done",
        resolutionNote: "Board cleared the escalation.",
      })
      .expect(200);
    expect(res.body.recoveryAction).toMatchObject({
      id: actionId,
      status: "cancelled",
      outcome: "cancelled",
    });
    expect(res.body.issue).toMatchObject({ id: sourceIssueId, status: "done", activeRecoveryAction: null });

    const upserted = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint,
      evidence: { latestRunId: "run-2" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" },
    });
    expect(upserted.id).not.toBe(actionId);
    expect(upserted.status).toBe("active");
    expect(upserted.attemptCount).toBe(1);
  });

  it("records a future monitor check lost when the resolve endpoint closes the source issue", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await seedExhaustedSweepCandidate({ companyId, managerId, sourceIssueId, fingerprint: "recovery:monitor-close:fingerprint" });
    const nextCheckAt = "2099-12-01T12:00:00.000Z";
    await db.update(issues).set({
      executionPolicy: { monitor: { nextCheckAt, recoveryPolicy: "wake_owner", notes: "Verify deployment tomorrow" } },
      monitorNextCheckAt: new Date(nextCheckAt),
    }).where(eq(issues.id, sourceIssueId));
    const userId = "resolve-board-user";
    await db.insert(authUsers).values({
      id: userId, name: "Resolve Board", email: "resolve-board@example.com", createdAt: new Date(), updatedAt: new Date(),
    });
    const [boardKey] = await db.insert(boardApiKeys).values({
      userId, name: "resolve-key", keyHash: randomUUID(), scope: "all_access",
    }).returning();

    await request(createApp({
      type: "board", source: "board_key", userId, keyId: boardKey!.id,
      companyIds: [companyId], isInstanceAdmin: true,
    }))
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({ outcome: "cancelled", sourceIssueStatus: "done", resolutionNote: "Board closed the source." })
      .expect(200);

    const [closed] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(closed).toMatchObject({ status: "done", monitorNextCheckAt: null });
    const clears = (await db.select().from(activityLog).where(eq(activityLog.entityId, sourceIssueId)))
      .filter((row) => row.action === "issue.monitor_cleared");
    expect(clears).toHaveLength(1);
    expect(clears[0]).toMatchObject({
      actorType: "user",
      actorId: userId,
      boardApiKeyId: boardKey!.id,
      details: {
        previousNextCheckAt: nextCheckAt,
        recoveryPolicy: "wake_owner",
        reason: "cleared_by_close_future_check",
        notes: "Verify deployment tomorrow",
      },
    });
  });

  it("lets the board dispose of a terminal-orphan recovery action on a cancelled source issue without corrupting the card", async () => {
    // SUP-13874 / SUP-14035: a swept-exhausted (escalated + outcome:exhausted, attemptCount at
    // the ceiling) recovery action sitting on a source issue that is already `cancelled` had no
    // legal resolve body — `done` would falsely mark abandoned work complete, `in_review` would
    // resurrect a terminal card, `todo`/`blocked` were rejected by the refine. Admitting
    // `cancelled` makes the board's disposition a truthful no-op on the issue.
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const fingerprint = "recovery:terminal-orphan:fingerprint";
    // The source issue was deliberately cancelled — the terminal state the matrix must now represent.
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, sourceIssueId));
    const { actionId } = await seedExhaustedSweepCandidate({ companyId, managerId, sourceIssueId, fingerprint });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const svc = issueRecoveryActionService(db);

    const sweep = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
    expect(sweep.maxAttemptsReached).toBe(1);
    const [stuck] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
    expect(stuck).toMatchObject({ status: "escalated", outcome: "exhausted", attemptCount: 5 });

    // The terminal-orphan shape is still sticky against an ordinary (non-board) resolution ...
    const ordinaryClear = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      fingerprint,
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Source revalidation claims the issue recovered.",
    });
    expect(ordinaryClear).toBeNull();

    // ... but the board can dispose of it with a body that leaves the card exactly where it is.
    const app = createApp();
    const res = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        outcome: "cancelled",
        sourceIssueStatus: "cancelled",
        resolutionNote: "Board dismissed the alert; the source issue was already cancelled.",
      })
      .expect(200);

    expect(res.body.recoveryAction).toMatchObject({
      id: actionId,
      status: "cancelled",
      outcome: "cancelled",
    });

    // The source issue stayed cancelled: the disposition did not flip it to done (falsely marking
    // abandoned work complete) or resurrect it into in_review. No status change as a side effect.
    expect(res.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "cancelled",
      activeRecoveryAction: null,
    });
    const [after] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(after.status).toBe("cancelled");
    expect(await svc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
  });

  it("enforces maxAttempts once and removes every automatic recovery path", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const base = {
      companyId,
      sourceIssueId,
      kind: "active_run_watchdog" as const,
      ownerType: "agent" as const,
      ownerAgentId: managerId,
      returnOwnerAgentId: managerId,
      cause: "process_lost",
      fingerprint: "run-process-lost",
      nextAction: "Resume the same run.",
      wakePolicy: { kind: "resume_native_run", runId: "run-1" },
      monitorPolicy: { kind: "watch_run", runId: "run-1" },
      maxAttempts: 3,
    };

    const first = await svc.upsertSourceScoped(base);
    const second = await svc.upsertSourceScoped(base);
    const exhausted = await svc.upsertSourceScoped(base);
    const replay = await svc.upsertSourceScoped(base);

    expect(first.attemptCount).toBe(1);
    expect(second.attemptCount).toBe(2);
    expect(exhausted).toMatchObject({
      id: first.id,
      status: "escalated",
      ownerType: "board",
      ownerAgentId: null,
      returnOwnerAgentId: managerId,
      attemptCount: 3,
      maxAttempts: 3,
      wakePolicy: null,
      monitorPolicy: null,
      outcome: "escalated",
      evidence: {
        recoveryBudget: {
          state: "exhausted",
          attemptsUsed: 3,
          maxAttempts: 3,
        },
      },
    });
    expect(replay).toEqual(exhausted);
  });

  it("preserves legacy recovery ownership when new evidence is folded into an active action", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const legacy = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "process_lost",
      fingerprint: "legacy-recovery",
      evidence: { latestRunId: "run-1" },
      nextAction: "Repair the execution path.",
      wakePolicy: { type: "bounded_recovery_owner", ownerAgentId: managerId, attempt: 1, maxAttempts: 5 },
      attemptCount: 1,
      maxAttempts: 5,
    });

    const updated = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      ownerType: "board",
      ownerAgentId: null,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "process_lost",
      fingerprint: "legacy-recovery",
      evidence: { latestRunId: "run-2" },
      evidenceOnCreate: { routingPolicy: "board_escalation_no_takeover_v1" },
      nextAction: "Board decision required.",
      wakePolicy: { type: "board_escalation" },
      preserveExistingOwner: true,
    });

    expect(updated).toMatchObject({
      id: legacy.id,
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      attemptCount: 2,
      maxAttempts: 5,
      nextAction: "Repair the execution path.",
      evidence: expect.objectContaining({ latestRunId: "run-2" }),
      wakePolicy: expect.objectContaining({ type: "bounded_recovery_owner" }),
    });
    expect(updated.evidence).not.toHaveProperty("routingPolicy");
  });

  it("escalates stranded assigned work into a source action instead of a recovery issue", async () => {
    const { companyId, coderId, sourceIssue, prefix } = await seedCompany();
    const blockerIssueId = await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
    const enqueueWakeup = vi.fn(async (_agentId: string, _options?: Record<string, unknown>) => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "adapter failed",
      errorCode: "adapter_failed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      ...LATEST_RUN_TIMES,
    } as const;

    const results = await Promise.all([
      recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun,
        comment: "Automatic continuation recovery failed.",
      }),
      recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun,
        comment: "Automatic continuation recovery failed.",
      }),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter((result) => result === null)).toHaveLength(1);

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "stranded_assigned_issue",
      status: "active",
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "stranded_assigned_issue",
      attemptCount: 1,
    });

    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(updatedIssue).toMatchObject({
      status: "blocked",
    });
    const relations = await db
      .select()
      .from(issueRelations)
      .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.relatedIssueId, sourceIssue.id)));
    expect(relations.map((row) => row.issueId)).toEqual([blockerIssueId]);
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(0);
    // The fork routes a stranded action to an owner agent and wakes it; upstream's
    // `board_escalation_no_takeover_v1` neither reassigns nor wakes.
    // The concurrent loser is refused by the escalation precondition, so one
    // escalation commits and wakes its owner once.
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(enqueueWakeup.mock.calls[0]?.[1]?.payload).toMatchObject({
      issueId: sourceIssue.id,
      sourceIssueId: sourceIssue.id,
      recoveryCause: "stranded_assigned_issue",
    });
  });

  it("SUP-15847: carries a fingerprint's cumulative attempts across a resolve -> stale re-park and escalates at the ceiling", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const fingerprint =
      `source_scoped_recovery:${companyId}:${sourceIssue.id}:execution_review_participant_recovery`;

    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, sourceIssue.id));

    const makeRun = (runId: string) =>
      ({
        id: runId,
        agentId: coderId,
        status: "failed",
        error: "adapter failed",
        errorCode: "adapter_failed",
        contextSnapshot: { issueId: sourceIssue.id },
        livenessState: "needs_followup",
      }) as const;

    // Drive five distinct attempts on one fingerprint, each on a new run.
    const runIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const runId of runIds) {
      await seedHeartbeatRun({ companyId, agentId: coderId, runId, issueId: sourceIssue.id, status: "failed" });
      await recovery.escalateStrandedAssignedIssue({
        issue: await currentIssueRow(sourceIssue.id),
        previousStatus: "in_review",
        latestRun: makeRun(runId),
        recoveryCause: "execution_review_participant_recovery",
      });
    }

    const active = await svc.getActiveForIssue(companyId, sourceIssue.id);
    expect(active).toMatchObject({ fingerprint, attemptCount: 5, status: "active" });

    // The SUP-15825 durable path resolves the exhausted action as restored.
    await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId: sourceIssue.id,
      actionId: active!.id,
      status: "resolved",
      outcome: "restored",
      resolutionNote: "durable_path_restored:healthy_child",
    });
    expect(await svc.getActiveForIssue(companyId, sourceIssue.id)).toBeNull();

    // ... then the reconciler re-parks on the SAME run id with zero intervening
    // dispatch. This must not restart the counter or re-park again.
    await recovery.escalateStrandedAssignedIssue({
      issue: await currentIssueRow(sourceIssue.id),
      previousStatus: "in_review",
      latestRun: makeRun(runIds[4]!),
      recoveryCause: "execution_review_participant_recovery",
    });

    const rows = await svc.listAllForIssue(companyId, sourceIssue.id);
    const activeAfter = await svc.getActiveForIssue(companyId, sourceIssue.id);
    expect(activeAfter).not.toBeNull();
    expect(activeAfter).toMatchObject({
      fingerprint,
      attemptCount: 5,
      maxAttempts: 5,
      status: "escalated",
      ownerType: "board",
      ownerAgentId: null,
      outcome: "exhausted",
    });
    expect(activeAfter!.evidence.recoveryBudget).toMatchObject({
      state: "exhausted",
      attemptsUsed: 5,
      maxAttempts: 5,
    });
    // Exactly one new board-facing row; the resolved record is retained.
    expect(rows.filter((row) => row.id === active!.id)[0]?.status).toBe("resolved");
    expect(rows.filter((row) => row.status === "escalated")).toHaveLength(1);

    // A persisted re-upsert is idempotent and does not mint past the ceiling.
    await svc.upsertSourceScoped({
      companyId,
      sourceIssueId: sourceIssue.id,
      kind: "stranded_assigned_issue",
      cause: "execution_review_participant_recovery",
      fingerprint,
      evidence: { latestRunId: "run-5" },
      nextAction: "Repair the failed review participant path.",
    });
    const replay = await svc.getActiveForIssue(companyId, sourceIssue.id);
    expect(replay).toMatchObject({ id: activeAfter!.id, status: "escalated", attemptCount: 5 });

    // The stale-escalated action is terminal to ordinary callers...
    const ordinaryClear = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId: sourceIssue.id,
      actionId: activeAfter!.id,
      status: "cancelled",
      outcome: "cancelled",
    });
    expect(ordinaryClear).toBeNull();
    // ...but an explicit board resolution still clears it, so a human can reset
    // the ladder (the SUP-13698 board-reset contract is preserved).
    const boardClear = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId: sourceIssue.id,
      actionId: activeAfter!.id,
      status: "resolved",
      outcome: "restored",
      boardResolution: true,
    });
    expect(boardClear).toMatchObject({ id: activeAfter!.id, status: "resolved" });
    // A re-park after the board reset starts a fresh budget at 1.
    await recovery.escalateStrandedAssignedIssue({
      issue: await currentIssueRow(sourceIssue.id),
      previousStatus: "in_review",
      latestRun: makeRun(runIds[4]!),
      recoveryCause: "execution_review_participant_recovery",
    });
    const afterBoardReset = await svc.getActiveForIssue(companyId, sourceIssue.id);
    expect(afterBoardReset).toMatchObject({ status: "active", attemptCount: 1 });
  });

  it("SUP-15847: types a below-ceiling stale re-park distinctly without restarting the count", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const fingerprint =
      `source_scoped_recovery:${companyId}:${sourceIssue.id}:execution_review_participant_recovery`;

    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, sourceIssue.id));

    const runId = randomUUID();
    await seedHeartbeatRun({ companyId, agentId: coderId, runId, issueId: sourceIssue.id, status: "failed" });
    const makeRun = () =>
      ({
        id: runId,
        agentId: coderId,
        status: "failed",
        error: "adapter failed",
        errorCode: "adapter_failed",
        contextSnapshot: { issueId: sourceIssue.id },
        livenessState: "needs_followup",
      }) as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: await currentIssueRow(sourceIssue.id),
      previousStatus: "in_review",
      latestRun: makeRun(),
      recoveryCause: "execution_review_participant_recovery",
    });
    const first = await svc.getActiveForIssue(companyId, sourceIssue.id);
    expect(first).toMatchObject({ fingerprint, attemptCount: 1, status: "active" });

    await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId: sourceIssue.id,
      actionId: first!.id,
      status: "resolved",
      outcome: "restored",
    });

    // Same run id, no intervening dispatch: below the ceiling the successor is
    // still active, but is typed as a stale re-park and carries the count (1 -> 2)
    // rather than restarting at 1.
    await recovery.escalateStrandedAssignedIssue({
      issue: await currentIssueRow(sourceIssue.id),
      previousStatus: "in_review",
      latestRun: makeRun(),
      recoveryCause: "execution_review_participant_recovery",
    });
    const second = await svc.getActiveForIssue(companyId, sourceIssue.id);
    expect(second).toMatchObject({ fingerprint, attemptCount: 2, status: "active" });
    expect(second!.evidence.staleRepark).toMatchObject({ detected: true, latestRunId: runId });
  });

  it("SUP-15847: exposes per-fingerprint cumulative attempt totals on the read route", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const fingerprint =
      `source_scoped_recovery:${companyId}:${sourceIssue.id}:execution_review_participant_recovery`;

    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, sourceIssue.id));
    const [reviewIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      errorCode: "adapter_failed",
      error: null,
      livenessState: null,
      contextSnapshot: { issueId: sourceIssue.id },
    } as const;
    await recovery.escalateStrandedAssignedIssue({
      issue: reviewIssue,
      previousStatus: "in_review",
      latestRun,
      recoveryCause: "execution_review_participant_recovery",
    });

    const totals = await svc.getFingerprintAttemptTotals(companyId, sourceIssue.id);
    expect(totals[fingerprint]).toBe(1);

    // The route exposes the same cumulative per-fingerprint depth.
    const app = createApp();
    const list = await request(app).get(`/api/issues/${sourceIssue.id}/recovery-actions`).expect(200);
    expect(list.body.fingerprintAttempts[fingerprint]).toBe(1);
  });

  it("SUP-15847: reports the durable cumulative depth across separate reset rows, not the high-water mark", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const fingerprint =
      `source_scoped_recovery:${companyId}:${sourceIssue.id}:execution_review_participant_recovery`;
    const t0 = new Date("2026-01-01T00:00:00.000Z");
    const t1 = new Date("2026-01-02T00:00:00.000Z");
    const t2 = new Date("2026-01-03T00:00:00.000Z");

    // Three SEPARATE rows for one fingerprint, each carrying a reset count.
    // The high-water mark is only 5 (the resolved predecessor), but the
    // fingerprint has actually burned 5 + 1 + 1 = 7 attempts, because the fold
    // `depth = max(depth + 1, attemptCount)` adds one attempt for each reset
    // successor instead of restarting at the low per-row count.
    await db.insert(issueRecoveryActions).values([
      {
        companyId,
        sourceIssueId: sourceIssue.id,
        kind: "stranded_assigned_issue",
        cause: "execution_review_participant_recovery",
        fingerprint,
        status: "resolved",
        ownerType: "agent",
        ownerAgentId: coderId,
        evidence: { latestRunId: "run-r1" },
        nextAction: "Prior resolution.",
        attemptCount: 5,
        maxAttempts: 5,
        outcome: "restored",
        createdAt: t0,
        updatedAt: t0,
        resolvedAt: t0,
      },
      {
        companyId,
        sourceIssueId: sourceIssue.id,
        kind: "stranded_assigned_issue",
        cause: "execution_review_participant_recovery",
        fingerprint,
        status: "cancelled",
        ownerType: "agent",
        ownerAgentId: coderId,
        evidence: { latestRunId: "run-r2" },
        nextAction: "Interrupted mid-lifecycle.",
        attemptCount: 1,
        maxAttempts: 5,
        outcome: "cancelled",
        createdAt: t1,
        updatedAt: t1,
        resolvedAt: t1,
      },
      {
        companyId,
        sourceIssueId: sourceIssue.id,
        kind: "stranded_assigned_issue",
        cause: "execution_review_participant_recovery",
        fingerprint,
        status: "active",
        ownerType: "agent",
        ownerAgentId: coderId,
        evidence: { latestRunId: "run-r3" },
        nextAction: "Repair the failed review participant path.",
        attemptCount: 2,
        maxAttempts: 5,
        createdAt: t2,
        updatedAt: t2,
      },
    ]);

    const totals = await svc.getFingerprintAttemptTotals(companyId, sourceIssue.id);
    expect(totals[fingerprint]).toBe(7);

    // The high-water `max(attemptCount)` reading is what used to be exposed
    // (and carried): it reports 5 and understates the true cost.
    const raw = await db
      .select({ attemptCount: issueRecoveryActions.attemptCount })
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, sourceIssue.id),
        ),
      );
    expect(Math.max(...raw.map((row) => row.attemptCount))).toBe(5);
  });

  it("SUP-15847 (round 3): folds interleaved fingerprints independently, honoring only the marked fingerprint's reset boundary", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const fingerprintA = "recovery:interleaved:boundary:A";
    const fingerprintB = "recovery:interleaved:boundary:B";
    const t0 = new Date("2026-01-01T00:00:00.000Z");
    const t1 = new Date("2026-01-02T00:00:00.000Z");
    const t2 = new Date("2026-01-03T00:00:00.000Z");
    const t3 = new Date("2026-01-04T00:00:00.000Z");

    // Two fingerprints interleaved on one issue. Only A carries a board-reset
    // lineage boundary (the attempt-1 successor after a resolved attempt-4
    // predecessor). A's closed predecessor must not count, but B's row that was
    // created *between* A's two rows must still count for B: a boundary that is
    // tracked as a single global row index would skip it.
    await db.insert(issueRecoveryActions).values([
      {
        companyId,
        sourceIssueId: sourceIssue.id,
        kind: "stranded_assigned_issue",
        cause: "execution_review_participant_recovery",
        fingerprint: fingerprintA,
        status: "resolved",
        ownerType: "agent",
        ownerAgentId: coderId,
        evidence: {},
        nextAction: "Prior resolution.",
        attemptCount: 4,
        maxAttempts: 5,
        outcome: "restored",
        createdAt: t0,
        updatedAt: t0,
        resolvedAt: t0,
      },
      {
        companyId,
        sourceIssueId: sourceIssue.id,
        kind: "stranded_assigned_issue",
        cause: "execution_review_participant_recovery",
        fingerprint: fingerprintB,
        status: "cancelled",
        ownerType: "agent",
        ownerAgentId: coderId,
        evidence: {},
        nextAction: "Repair B.",
        attemptCount: 1,
        maxAttempts: 5,
        outcome: "cancelled",
        createdAt: t1,
        updatedAt: t1,
        resolvedAt: t1,
      },
      {
        companyId,
        sourceIssueId: sourceIssue.id,
        kind: "stranded_assigned_issue",
        cause: "execution_review_participant_recovery",
        fingerprint: fingerprintA,
        status: "active",
        ownerType: "agent",
        ownerAgentId: coderId,
        evidence: { lineageReset: { inheritedDepthBefore: 4 } },
        nextAction: "Repair A after board reset.",
        attemptCount: 1,
        maxAttempts: 5,
        createdAt: t2,
        updatedAt: t2,
      },
      {
        companyId,
        sourceIssueId: sourceIssue.id,
        kind: "stranded_assigned_issue",
        cause: "execution_review_participant_recovery",
        fingerprint: fingerprintB,
        status: "cancelled",
        ownerType: "agent",
        ownerAgentId: coderId,
        evidence: {},
        nextAction: "Repair B again.",
        attemptCount: 1,
        maxAttempts: 5,
        outcome: "cancelled",
        createdAt: t3,
        updatedAt: t3,
        resolvedAt: t3,
      },
    ]);

    const totals = await svc.getFingerprintAttemptTotals(companyId, sourceIssue.id);
    // A: only the attempt-1 successor counts (the attempt-4 predecessor was
    // closed by the board reset) -> depth 1.
    expect(totals[fingerprintA]).toBe(1);
    // B: both of its rows count (no reset) -> fold 1 then max(1 + 1, 1) = 2.
    // If the boundary were applied as a single global index, B's earlier row
    // (created between A's rows) would be skipped and B would report 1.
    expect(totals[fingerprintB]).toBe(2);
  });

  it("SUP-15847: carries the durable cumulative depth into the ceiling so a reset cannot understate the escalation", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const fingerprint =
      `source_scoped_recovery:${companyId}:${sourceIssue.id}:execution_review_participant_recovery`;
    const runR3 = randomUUID();
    const t0 = new Date("2026-01-01T00:00:00.000Z");
    const t1 = new Date("2026-01-02T00:00:00.000Z");
    const t2 = new Date("2026-01-03T00:00:00.000Z");

    await db.insert(issueRecoveryActions).values([
      {
        companyId,
        sourceIssueId: sourceIssue.id,
        kind: "stranded_assigned_issue",
        cause: "execution_review_participant_recovery",
        fingerprint,
        status: "resolved",
        ownerType: "agent",
        ownerAgentId: coderId,
        evidence: { latestRunId: "run-r1" },
        nextAction: "Prior resolution.",
        attemptCount: 4,
        maxAttempts: 5,
        outcome: "restored",
        createdAt: t0,
        updatedAt: t0,
        resolvedAt: t0,
      },
      {
        companyId,
        sourceIssueId: sourceIssue.id,
        kind: "stranded_assigned_issue",
        cause: "execution_review_participant_recovery",
        fingerprint,
        status: "cancelled",
        ownerType: "agent",
        ownerAgentId: coderId,
        evidence: { latestRunId: "run-r2" },
        nextAction: "Interrupted mid-lifecycle.",
        attemptCount: 1,
        maxAttempts: 5,
        outcome: "cancelled",
        createdAt: t1,
        updatedAt: t1,
        resolvedAt: t1,
      },
      {
        companyId,
        sourceIssueId: sourceIssue.id,
        kind: "stranded_assigned_issue",
        cause: "execution_review_participant_recovery",
        fingerprint,
        status: "active",
        ownerType: "agent",
        ownerAgentId: coderId,
        evidence: { latestRunId: runR3 },
        nextAction: "Repair the failed review participant path.",
        attemptCount: 1,
        maxAttempts: 5,
        createdAt: t2,
        updatedAt: t2,
      },
    ]);

    // High-water is 4; the durable cumulative depth is 4 + 1 + 1 = 6.
    expect((await svc.getFingerprintAttemptTotals(companyId, sourceIssue.id))[fingerprint]).toBe(6);

    // Resolve the live row so the re-park takes the carry-forward (insert) path,
    // then re-park on the exact run that row was resolved on.
    await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId: sourceIssue.id,
      status: "resolved",
      outcome: "restored",
    });
    await seedHeartbeatRun({
      companyId,
      agentId: coderId,
      runId: runR3,
      issueId: sourceIssue.id,
      status: "failed",
    });
    const rePark = await svc.upsertSourceScoped({
      companyId,
      sourceIssueId: sourceIssue.id,
      kind: "stranded_assigned_issue",
      cause: "execution_review_participant_recovery",
      fingerprint,
      evidence: { latestRunId: runR3 },
      nextAction: "Repair the failed review participant path.",
    });

    // The durable depth (6) already exceeds the ceiling, so the successor is the
    // board-facing exhausted action. A high-water carry (4 + 1 = 5) would have
    // minted an active row the sweep would only re-escalate on a later pass.
    expect(rePark).toMatchObject({
      fingerprint,
      status: "escalated",
      ownerType: "board",
      outcome: "exhausted",
      attemptCount: 5,
      maxAttempts: 5,
    });
  });

  it.each(["done", "cancelled", "reassigned", "returned_to_todo"] as const)(
    "preserves a concurrent %s decision when stale stranded recovery waits for the issue lock",
    async (decision) => {
      const { companyId, managerId, coderId, sourceIssue } = await seedCompany();
      const issuesSvc = issueService(db);
      const observed = (await issuesSvc.update(sourceIssue.id, { status: "todo" }))!;
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, coderId));
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const operatorDb = createDb(external ?? tempDb!.connectionString, { maxConnections: 1 });
      const probeDb = createDb(external ?? tempDb!.connectionString, { maxConnections: 1 });
      let release!: () => void;
      let ready!: () => void;
      let holderPid = 0;
      const locked = new Promise<void>((resolve) => { ready = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const operator = operatorDb.transaction(async (tx) => {
        await tx.select({ id: issues.id }).from(issues)
          .where(eq(issues.id, observed.id)).for("update");
        holderPid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid;
        ready();
        await gate;
        if (decision === "returned_to_todo") {
          await issuesSvc.update(observed.id, { status: "in_progress" }, tx);
          return issuesSvc.update(observed.id, { status: "todo" }, tx);
        }
        return issuesSvc.update(observed.id, decision === "reassigned"
          ? { assigneeAgentId: managerId }
          : { status: decision }, tx);
      });
      await locked;
      const escalation = recovery.escalateStrandedAssignedIssue({
        issue: observed,
        previousStatus: "todo",
        latestRun: null,
        comment: "The original assignee is not invokable.",
      });
      let waiting = false;
      let winner: Awaited<typeof operator>;
      try {
        const deadline = Date.now() + 5_000;
        while (!waiting && Date.now() < deadline) {
          const [state] = await probeDb.execute<{ waiting: boolean }>(sql`
            select exists (select 1 from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'
                and ${holderPid} = any(pg_blocking_pids(pid))) as waiting
          `);
          waiting = state!.waiting;
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        release();
        winner = await operator;
      }
      const result = await escalation;
      expect(waiting, "recovery must contend with the actual operator row lock").toBe(true);
      expect(result).toBeNull();
      const [saved] = await db.select().from(issues).where(eq(issues.id, observed.id));
      const { claimTokenHash: _claimTokenHash, ...savedIssue } = saved!;
      expect(winner).not.toHaveProperty("claimTokenHash");
      expect(winner).toMatchObject(savedIssue);
      expect(saved).toMatchObject({
        status: decision === "done" || decision === "cancelled" ? decision : "todo",
        assigneeAgentId: decision === "reassigned" ? managerId : coderId,
      });
      expect(await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, observed.id))).toEqual([]);
      expect(await db.select().from(issueComments)
        .where(eq(issueComments.issueId, observed.id))).toEqual([]);
      expect(await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, companyId))).toEqual([]);
      expect(await db.select().from(activityLog)
        .where(eq(activityLog.entityId, observed.id))).toEqual([]);
      expect(enqueueWakeup).not.toHaveBeenCalled();
    },
  );

  it("escalates an unchanged paused-assignee snapshot and publishes its committed notice", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const observed = (await issueService(db).update(sourceIssue.id, { status: "todo" }))!;
    // The fork keeps a no-hold pause in its grace window. Exercise the immediate
    // escalation and committed-notice path through an explicit non-manual hold.
    await db.update(agents).set({ status: "paused", pauseReason: "budget", lifecycleHolds: ["budget"] }).where(eq(agents.id, coderId));
    const enqueueWakeup = vi.fn(async () => null);
    const result = await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues();
    expect(result).toMatchObject({ escalated: 1, issueIds: [observed.id] });
    expect(await db.select().from(issues).where(eq(issues.id, observed.id)))
      .toMatchObject([{ status: "blocked", assigneeAgentId: coderId }]);
    expect(await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, observed.id)))
      .toMatchObject([{ status: "active", previousOwnerAgentId: coderId }]);
    expect(await db.select().from(issueComments)
      .where(eq(issueComments.issueId, observed.id))).toHaveLength(1);
    expect(await db.select().from(activityLog)
      .where(eq(activityLog.entityId, observed.id)))
      .toMatchObject([{ details: expect.objectContaining({ status: "blocked" }) }]);
    expect(await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.companyId, companyId))).toEqual([]);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it.each([false, true])("settles escalation on a one-connection pool (legacy recovery issue: %s)", async (legacyRecoveryIssue) => {
    const { sourceIssue } = await seedCompany();
    if (legacyRecoveryIssue) {
      await db.update(issues).set({ originKind: "stranded_issue_recovery", originId: sourceIssue.id })
        .where(eq(issues.id, sourceIssue.id));
    }
    const [observed] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    const singleConnectionDb = createDb(external ?? tempDb!.connectionString, { maxConnections: 1 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = recoveryService(singleConnectionDb, { enqueueWakeup: async () => null })
        .escalateStrandedAssignedIssue({ issue: observed!, previousStatus: "in_progress", latestRun: null });
      const result = await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("escalation borrowed its own exhausted connection pool")), 2_000);
        }),
      ]);
      expect(result).toMatchObject({ id: observed!.id, status: "blocked" });
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, observed!.id))).toHaveLength(1);
      expect(await db.select().from(activityLog).where(eq(activityLog.entityId, observed!.id))).toHaveLength(1);
    } finally {
      clearTimeout(timer);
      await singleConnectionDb.$client.end({ timeout: 0 });
    }
  });

  // Model the production payload: `requestedRef` keeps the operator spelling,
  // and the fingerprint carries the canonical remote ref. Two equivalent
  // spellings of one remote branch share `identityRef`, so they share one
  // fingerprint. A different branch gets a different `identityRef`.
  const makeUnresolvedBaseRefRun = (agentId: string, issueId: string) =>
    (requestedRef: string, identityRef: string) =>
      ({
        id: randomUUID(),
        agentId,
        status: "failed",
        error: `Configured workspace base ref "${requestedRef}" did not resolve to a commit on origin after an authenticated fetch.`,
        errorCode: "configuration_incomplete",
        contextSnapshot: { issueId },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
        resultJson: {
          configurationIncomplete: {
            reason: "workspace_base_ref_unresolved",
            requestedRef,
            attemptedRefs: [identityRef],
            fingerprint: `workspace_base_ref:${identityRef}`,
          },
        },
      }) as const;

  it.each([
    { reason: "skill_unavailable", skillKey: "github/example/revision/prepare-project-pr" },
    { reason: "future_configuration_reason" },
    { reason: "secret_binding_missing", missingBindings: [{ bindingType: "user_secret_ref", consumerType: "agent", envKey: "REPORTING_API_KEY", configPath: "env.REPORTING_API_KEY", errorCode: "user_secret_missing" }] },
  ])("keeps configuration recovery guidance aligned with the notice: $reason", async configurationIncomplete => {
    const { coderId, sourceIssue } = await seedCompany();
    const latestRun = { ...makeUnresolvedBaseRefRun(coderId, sourceIssue.id)("unused", "unused"),
      resultJson: { configurationIncomplete } };
    await recoveryService(db, { enqueueWakeup: async () => null }).escalateStrandedAssignedIssue({
      issue: sourceIssue, previousStatus: "in_progress", latestRun, recoveryCause: "configuration_incomplete",
    });
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(action.nextAction).toBe(buildConfigurationIncompleteRecoveryNoticeSeed(configurationIncomplete).nextAction);
    if (configurationIncomplete.reason !== "secret_binding_missing") expect(action.nextAction).not.toMatch(/secret/i);
    else expect(action.nextAction).toMatch(/My secrets/);
    const [notice] = await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssue.id));
    expect(notice.body).toBe(buildConfigurationIncompleteRecoveryNoticeSeed(configurationIncomplete).body);
  });

  it("keeps one skill notice per failed run and leaves preparation diagnostics with the run", async () => {
    const { coderId, sourceIssue } = await seedCompany();
    const recovery = recoveryService(db, { enqueueWakeup: async () => null });
    const run = { ...makeUnresolvedBaseRefRun(coderId, sourceIssue.id)("unused", "unused"),
      error: "Cannot copy /private/skill-cache: fixture-private-diagnostic",
      resultJson: { configurationIncomplete: { reason: "skill_unavailable", skillKey: "github/example/revision/prepare-project-pr" } } };
    const second = { ...run, id: randomUUID() };
    for (const latestRun of [run, second, second]) {
      await recovery.escalateStrandedAssignedIssue({ issue: (await issueService(db).getById(sourceIssue.id))!,
        previousStatus: "in_progress", latestRun, recoveryCause: "configuration_incomplete" });
    }
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssue.id));
    expect(comments).toHaveLength(2);
    expect(comments.map(comment => comment.metadata?.sourceRunId).sort()).toEqual([run.id, second.id].sort());
    expect(JSON.stringify(comments)).not.toMatch(/fixture-private-diagnostic|\/private\/skill-cache/);
  });

  it("bounds configuration-incomplete recovery by the unresolved base ref fingerprint", async () => {
    const { coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const makeRun = makeUnresolvedBaseRefRun(coderId, sourceIssue.id);

    // Two reconciliations with the same unresolved ref reuse one active action.
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: makeRun("fix/foo", "origin/fix/foo"),
      recoveryCause: "configuration_incomplete",
    });
    await recovery.escalateStrandedAssignedIssue({
      issue: await currentIssueRow(sourceIssue.id),
      previousStatus: "in_progress",
      latestRun: makeRun("fix/foo", "origin/fix/foo"),
      recoveryCause: "configuration_incomplete",
    });

    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      cause: "configuration_incomplete",
      status: "active",
      attemptCount: 2,
    });
    // The fingerprint carries the canonical remote ref, so the same branch stays
    // one action and a different branch would make a distinct fingerprint.
    expect(actions[0]?.fingerprint).toBe(
      `source_scoped_recovery:${sourceIssue.companyId}:${sourceIssue.id}:configuration_incomplete:workspace_base_ref:origin/fix/foo`,
    );
  });

  it("keeps equivalent spellings of one unresolved base ref under one recovery identity", async () => {
    const { coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const makeRun = makeUnresolvedBaseRefRun(coderId, sourceIssue.id);

    // The operator retries the same remote branch under two spellings. Both map
    // to the canonical `origin/fix/foo` identity, so recovery must not reset the
    // attempt count. Each failed run still needs its own actionable notice.
    const firstRun = makeRun("fix/foo", "origin/fix/foo");
    const secondRun = makeRun("origin/fix/foo", "origin/fix/foo");
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: firstRun,
      recoveryCause: "configuration_incomplete",
    });
    await recovery.escalateStrandedAssignedIssue({
      issue: await currentIssueRow(sourceIssue.id),
      previousStatus: "in_progress",
      latestRun: secondRun,
      recoveryCause: "configuration_incomplete",
    });

    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    // One identity, one active action, the attempt count advances.
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      cause: "configuration_incomplete",
      status: "active",
      attemptCount: 2,
    });
    expect(actions[0]?.fingerprint).toBe(
      `source_scoped_recovery:${sourceIssue.companyId}:${sourceIssue.id}:configuration_incomplete:workspace_base_ref:origin/fix/foo`,
    );

    // Each run gets one notice bound to the same action; reconciling the
    // latest run again must not duplicate its notice.
    await recovery.escalateStrandedAssignedIssue({
      issue: await currentIssueRow(sourceIssue.id), previousStatus: "in_progress", latestRun: secondRun,
      recoveryCause: "configuration_incomplete",
    });
    const notices = await db
      .select({ metadata: issueComments.metadata })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.issueId, sourceIssue.id),
          eq(issueComments.authorType, "system"),
        ),
      );
    expect(
      notices.filter((row) =>
        noticeMetadataReferencesRecoveryAction(row.metadata, actions[0]!.id),
      ),
    ).toHaveLength(2);
    expect(notices.map((row) => row.metadata?.sourceRunId).sort()).toEqual([firstRun.id, secondRun.id].sort());
  });

  it("gives a distinct recovery identity and a new operator notice when the unresolved base ref changes", async () => {
    const { coderId, sourceIssue } = await seedCompany();
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const makeRun = makeUnresolvedBaseRefRun(coderId, sourceIssue.id);

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: makeRun("fix/foo", "origin/fix/foo"),
      recoveryCause: "configuration_incomplete",
    });
    await recovery.escalateStrandedAssignedIssue({
      issue: await currentIssueRow(sourceIssue.id),
      previousStatus: "in_progress",
      latestRun: makeRun("fix/bar", "origin/fix/bar"),
      recoveryCause: "configuration_incomplete",
    });

    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    // The prior ref keeps its own record and the new ref gets a fresh identity.
    expect(actions).toHaveLength(2);
    const priorAction = actions.find((row) =>
      row.fingerprint.endsWith("workspace_base_ref:origin/fix/foo"),
    );
    const newAction = actions.find((row) =>
      row.fingerprint.endsWith("workspace_base_ref:origin/fix/bar"),
    );
    expect(priorAction?.status).toBe("cancelled");
    expect(priorAction?.outcome).toBe("cancelled");
    expect(newAction?.status).toBe("active");
    expect(newAction?.attemptCount).toBe(1);
    expect(newAction?.id).not.toBe(priorAction?.id);

    // The operator gets one notice per distinct ref, each bound to its action.
    const systemComments = await db
      .select({ metadata: issueComments.metadata })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.issueId, sourceIssue.id),
          eq(issueComments.authorType, "system"),
        ),
      );
    expect(
      systemComments.some((row) =>
        noticeMetadataReferencesRecoveryAction(row.metadata, priorAction!.id),
      ),
    ).toBe(true);
    expect(
      systemComments.some((row) =>
        noticeMetadataReferencesRecoveryAction(row.metadata, newAction!.id),
      ),
    ).toBe(true);
  });

  it("posts one recovery notice per failed run ID while reusing the source-scoped action", async () => {
    const { coderId, sourceIssue } = await seedCompany();
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const makeRun = () => ({
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "Work session expired: no keepalive within 15 minutes",
      errorCode: "self_declared_run_expired",
      contextSnapshot: { issueId: sourceIssue.id },
      livenessState: "needs_followup",
      startedAt: new Date(),
      createdAt: new Date(),
    } as const);
    const firstRun = makeRun();
    const secondRun = makeRun();

    for (const latestRun of [firstRun, firstRun, secondRun]) {
      await recovery.escalateStrandedAssignedIssue({
        issue: await currentIssueRow(sourceIssue.id),
        previousStatus: "in_progress",
        latestRun,
        recoveryCause: "stranded_assigned_issue",
      });
    }

    const actions = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actions).toHaveLength(1);

    const notices = await db
      .select({ metadata: issueComments.metadata })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.issueId, sourceIssue.id),
          eq(issueComments.authorType, "system"),
        ),
      );
    expect(notices.map((notice) => notice.metadata?.sourceRunId).sort()).toEqual(
      [firstRun.id, secondRun.id].sort(),
    );
  });

  it("blocks with an empty blocker set when escalating stranded assigned work, because the recovery action owns the wake", async () => {
    const { companyId, coderId, sourceIssue } = await seedCompany();
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined as never);
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "adapter failed",
      errorCode: "adapter_failed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
    } as const;

    const updated = await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    // The escalation records an owned recovery action before it writes. That action —
    // and the #46 sweep behind it — is the wake path, so the empty issue-level blocker
    // set is not grounds to skip the write. Skipping here would leave the issue
    // in_progress and re-dispatchable, which is what containment must prevent.
    expect(updated).not.toBeNull();
    const [afterEscalate] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(afterEscalate?.status).toBe("blocked");
    const relations = await db
      .select()
      .from(issueRelations)
      .where(eq(issueRelations.relatedIssueId, sourceIssue.id));
    expect(relations).toHaveLength(0);
    const ownedActions = await db
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, sourceIssue.id),
          inArray(issueRecoveryActions.status, ["active", "escalated"]),
        ),
      );
    expect(ownedActions.length).toBeGreaterThan(0);
    expect(infoSpy).toHaveBeenCalledWith(
      {
        issueId: sourceIssue.id,
        identifier: sourceIssue.identifier,
        source: "recovery.reconcile_stranded_assigned_issue",
        previousStatus: "in_progress",
      },
      expect.any(String),
    );
    infoSpy.mockRestore();
  });

  it("blocks a recovery issue in place with an empty blocker set and logs it for the zero-blocker heal", async () => {
    const { companyId, managerId, sourceIssueId, prefix } = await seedCompany();
    const recoveryIssueId = randomUUID();
    await db.insert(issues).values({
      id: recoveryIssueId,
      companyId,
      title: "Recover stalled issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: managerId,
      parentId: sourceIssueId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
      originKind: "stranded_issue_recovery",
      originId: sourceIssueId,
      originFingerprint: `stranded_issue_recovery:${sourceIssueId}`,
    });
    const [recoveryIssue] = await db.select().from(issues).where(eq(issues.id, recoveryIssueId));
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined as never);
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const updated = await recovery.escalateStrandedAssignedIssue({
      issue: recoveryIssue!,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: managerId,
        status: "failed",
        error: "adapter failed",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
      },
    });

    // No issue-level blocker and no recovery action owns the recovery issue itself, so the
    // dependency-wake backstop's zero-blocker heal (#41) is what wakes it. The write must
    // still happen — skipping it would leave the recovery issue dispatchable.
    expect(updated).not.toBeNull();
    const [afterEscalate] = await db.select().from(issues).where(eq(issues.id, recoveryIssueId));
    expect(afterEscalate?.status).toBe("blocked");
    const relations = await db
      .select()
      .from(issueRelations)
      .where(eq(issueRelations.relatedIssueId, recoveryIssueId));
    expect(relations).toHaveLength(0);
    expect(infoSpy).toHaveBeenCalledWith(
      {
        issueId: recoveryIssueId,
        identifier: `${prefix}-2`,
        source: "recovery.reconcile_stranded_recovery_issue",
        previousStatus: "in_progress",
      },
      expect.any(String),
    );
    infoSpy.mockRestore();
  });

  it("re-blocks with an empty blocker set when a recovery owner re-takes an issue it already owns", async () => {
    const { companyId, coderId, sourceIssue, prefix } = await seedCompany();
    const blockerIssueId = await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined as never);
    const enqueueWakeup = vi.fn(async () => {
      // Simulate a race: the blocker resolves and the issue leaves "blocked" between the
      // site-2 write and the reblock check, so the reblock attempt sees an empty blocker set.
      await db.delete(issueRelations).where(eq(issueRelations.issueId, blockerIssueId));
      await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, sourceIssue.id));
      return null;
    });
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "process lost",
      errorCode: "process_lost",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
    } as const;

    const updated = await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
    });

    // The blocker resolved mid-flight, so the reblock sees an empty blocker set — but the
    // recovery owner still holds the issue, so the reblock proceeds rather than leaving the
    // issue in_progress for the dispatcher to pick up again.
    expect(updated).not.toBeNull();
    const [afterEscalate] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(afterEscalate?.status).toBe("blocked");
    expect(infoSpy).toHaveBeenCalledWith(
      {
        issueId: sourceIssue.id,
        identifier: sourceIssue.identifier,
        source: "recovery.reconcile_stranded_assigned_issue",
        previousStatus: "in_progress",
      },
      expect.any(String),
    );
    infoSpy.mockRestore();
  });

  it.each([
    ["process_lost", undefined, "coder"],
    ["dispatch_unlaunched", undefined, "coder"],
    ["adapter_failed", "successful_run_missing_state", "coder"],
    ["codex_output_inactivity_monitor", undefined, "coder"],
    ["workspace_validation_failed", "workspace_validation_failed", "manager"],
    ["adapter_failed", undefined, "manager"],
  ] as const)(
    "routes %s recovery through the cause-keyed playbook",
    async (errorCode, explicitCause, expectedOwner) => {
      const { companyId, managerId, coderId, sourceIssue, prefix } = await seedCompany();
      await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      const latestRun = {
        id: randomUUID(),
        agentId: coderId,
        status: errorCode === "adapter_failed" && explicitCause === "successful_run_missing_state"
          ? "succeeded"
          : "failed",
        error: `${errorCode} failure`,
        errorCode,
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
        // A transient workspace validation reason keeps the owner wake; a
        // structural one waits for a repair (see the non-retryable tests).
        resultJson: errorCode === "workspace_validation_failed"
          ? { workspaceValidation: { reason: "git_worktree_registry_unreadable", fingerprint: "workspace:test" } }
          : null,
      } as const;

      await recovery.escalateStrandedAssignedIssue({
        issue: await currentIssueRow(sourceIssue.id),
        previousStatus: "in_progress",
        latestRun,
        ...(explicitCause ? { recoveryCause: explicitCause } : {}),
      });

      const expectedOwnerId = expectedOwner === "coder" ? coderId : managerId;
      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
      expect(action?.ownerAgentId).toBe(expectedOwnerId);
      expect(enqueueWakeup).toHaveBeenCalledWith(
        expectedOwnerId,
        expect.objectContaining({
          reason: "source_scoped_recovery_action",
          payload: expect.objectContaining({
            recoveryCause: explicitCause ?? (errorCode === "adapter_failed" ? "stranded_assigned_issue" : errorCode),
          }),
        }),
      );
    },
  );

  it("routes dispatch_unlaunched recovery to the original agent for owner and return owner, not the manager ladder (SUP-15842)", async () => {
    const { companyId, coderId, sourceIssue, prefix } = await seedCompany();
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "dispatch never launched",
      errorCode: "dispatch_unlaunched",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      resultJson: {
        stopReason: "dispatch_unlaunched",
        dispatchUnlaunched: {
          dispatchStep: "admitted_running",
          leaseOutcome: "no_active_lease_observed",
          childHandleRegistered: false,
          telemetryObserved: false,
        },
      },
    } as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
    });

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    // The original agent keeps both the ownership and the return-owner contract — identical to
    // `process_lost` — instead of falling through the manager ladder.
    expect(action?.cause).toBe("dispatch_unlaunched");
    expect(action?.ownerAgentId).toBe(coderId);
    expect(action?.returnOwnerAgentId).toBe(coderId);
    expect(enqueueWakeup).toHaveBeenCalledWith(
      coderId,
      expect.objectContaining({
        reason: "source_scoped_recovery_action",
        payload: expect.objectContaining({ recoveryCause: "dispatch_unlaunched" }),
      }),
    );
  });

  it("skips stale archived in_review children", async () => {
    const { companyId, coderId, sourceIssueId, prefix } = await seedCompany();
    const controlIssueId = randomUUID();
    await db.insert(issues).values({
      id: controlIssueId,
      companyId,
      title: "Eligible in-review control",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: coderId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    const staleUpdatedAt = new Date("2020-01-01T00:00:00.000Z");
    const pendingReviewState = {
      status: "pending" as const,
      currentStageType: "review" as const,
      currentParticipant: { type: "agent" as const, agentId: coderId },
    };
    await db.update(issues).set({
      status: "in_review",
      executionState: pendingReviewState,
      updatedAt: staleUpdatedAt,
    }).where(inArray(issues.id, [sourceIssueId, controlIssueId]));
    await db.insert(unWakeableArchives).values({
      companyId,
      issueId: sourceIssueId,
      policy: "stale_in_review_child",
    });
    await seedHeartbeatRun({
      companyId,
      agentId: coderId,
      runId: randomUUID(),
      issueId: controlIssueId,
      status: "failed",
    });

    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.issueIds).toContain(controlIssueId);
    expect(result.issueIds).not.toContain(sourceIssueId);
    expect(result.escalated).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("holds a task with an incompatible bundled Claude Code until its configuration is repaired", async () => {
    const bundle = vi.spyOn(claudeCliCapabilities, "readBundledClaudeCodeVersion").mockResolvedValue("2.1.257");
    try {
      const { companyId, coderId, sourceIssueId } = await seedCompany();
      const runId = randomUUID();
      await db.update(agents).set({ adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } })
        .where(eq(agents.id, coderId));
      const startedAt = new Date(Date.now() - 120_000);
      await db.update(issues).set({ updatedAt: startedAt }).where(eq(issues.id, sourceIssueId));
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId: coderId, issueId: sourceIssueId, invocationSource: "manual",
        status: "failed", error: null, errorCode: "claude_cli_version_incompatible",
        resultJson: { requiredClaudeCodeVersion: "2.1.284", detectedClaudeCodeVersion: "2.1.257" },
        createdAt: startedAt, startedAt, finishedAt: new Date(Date.now() - 90_000),
        contextSnapshot: { issueId: sourceIssueId },
      });
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });
      expect(await recovery.reconcileStrandedAssignedIssues({ issueId: sourceIssueId }))
        .toMatchObject({ escalated: 1, issueIds: [sourceIssueId] });
      expect(enqueueWakeup).not.toHaveBeenCalled();
      const getTask = async () => (await issueService(db).getById(sourceIssueId))!;
      const task = await getTask();
      expect(task).toMatchObject({ status: "blocked", monitorNextCheckAt: null });
      const [notice] = await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssueId));
      expect(notice?.presentation?.title).toBe("Claude Code version is incompatible");
      for (const detail of ["2.1.257", "2.1.284", "CLAUDE_CODE_EXECUTABLE", "engine: cli"]) {
        expect(notice?.body).toContain(detail);
      }
      expect(notice?.body).not.toContain("Press Retry");
      expect(await taskInterruptionPresentation(db, task)).toMatchObject({ canRetry: false });

      const app = createApp();
      const refused = await request(app).post(`/api/issues/${sourceIssueId}/retry`)
        .send({ observedRunId: runId, idempotencyKey: randomUUID() }).expect(409);
      expect(refused.body.error).toContain("This model requires Claude Code 2.1.284");
      await request(app).post(`/api/issues/${sourceIssueId}/comments`)
        .send({ body: "continue", resume: true }).expect(201);
      await request(app).patch(`/api/issues/${sourceIssueId}`)
        .send({ comment: "continue", resume: true }).expect(200);
      expect((await getTask()).status).toBe("blocked");
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, coderId))).toHaveLength(0);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssueId))).toHaveLength(3);

      await db.update(agents).set({ adapterConfig: { engine: "cli", model: "claude-sonnet-5-5" } })
        .where(eq(agents.id, coderId));
      expect(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });
      await db.update(agents).set({
        adapterConfig: { model: "claude-sonnet-5-5", env: { CLAUDE_CODE_EXECUTABLE: "/usr/local/bin/claude" } },
      }).where(eq(agents.id, coderId));
      expect(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });
      bundle.mockResolvedValue("2.1.284");
      await db.update(agents).set({ adapterConfig: { model: "claude-sonnet-5-5" } }).where(eq(agents.id, coderId));
      expect(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });

      bundle.mockResolvedValue("2.1.257");
      const env = {
        CLAUDE_CODE_EXECUTABLE: { type: "plain", value: "/usr/local/bin/claude" },
      } satisfies AgentEnvConfig;
      const [project] = await db.insert(projects).values({ companyId, name: "Claude repair", env }).returning();
      await db.update(issues).set({ projectId: project!.id }).where(eq(issues.id, sourceIssueId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });

      await db.update(projects).set({ env: {} }).where(eq(projects.id, project!.id));
      const { id: environmentId } = await environmentService(db).ensureLocalEnvironment(companyId);
      await db.update(environments).set({ envVars: env }).where(eq(environments.id, environmentId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });

      await db.update(environments).set({ envVars: {} }).where(eq(environments.id, environmentId));
      const [routine] = await db.insert(routines).values({ companyId, title: "Claude repair", assigneeAgentId: coderId, env }).returning();
      await db.update(issues).set({ originKind: "routine_execution", originId: routine!.id }).where(eq(issues.id, sourceIssueId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });
      await db.update(routines).set({ env: {} }).where(eq(routines.id, routine!.id));

      const [remote] = await db.insert(environments).values({ name: "Claude repair host", driver: "ssh", envVars: env }).returning();
      await db.update(issues).set({ executionWorkspaceSettings: { environmentId: remote!.id } })
        .where(eq(issues.id, sourceIssueId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: false });
      const executionPolicy = { authorizationPolicy: {
        trustPreset: "low_trust_review",
        trustBoundary: { mode: "low_trust_review", companyId, issueIds: [sourceIssueId] },
      } };
      const [sourceProject] = await db.insert(projects).values({
        companyId, name: "Review source", executionWorkspacePolicy: executionPolicy,
      }).returning();
      const [sourceWorkspace] = await db.insert(projectWorkspaces).values({
        companyId, projectId: sourceProject!.id, name: "Review workspace", cwd: "/review",
      }).returning();
      await db.update(issues).set({ projectWorkspaceId: sourceWorkspace!.id }).where(eq(issues.id, sourceIssueId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });
      // The failed run retains that policy even if the source is cleared.
      await db.update(heartbeatRuns).set({ contextSnapshot: {
        issueId: sourceIssueId, executionPolicy,
      } }).where(eq(heartbeatRuns.id, runId));
      await db.update(issues).set({ projectWorkspaceId: null }).where(eq(issues.id, sourceIssueId));
      expect.soft(await taskInterruptionPresentation(db, await getTask())).toMatchObject({ canRetry: true });
      await db.update(issues).set({ executionWorkspaceSettings: null }).where(eq(issues.id, sourceIssueId));

      // Exercise the real wake queue while keeping the only execution slot occupied.
      await db.update(issues).set({ responsibleUserId: "local-board" }).where(eq(issues.id, sourceIssueId));
      await db.update(agents).set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } }).where(eq(agents.id, coderId));
      await seedHeartbeatRun({ companyId, agentId: coderId, runId: randomUUID() });
      const repaired = await request(app).patch(`/api/issues/${sourceIssueId}`)
        .send({ comment: "Use the CLI installation", resume: true, assigneeAdapterOverrides: { adapterConfig: { engine: "cli" } } })
        .expect(200);
      expect(repaired.body.status).toBe("todo");
      await vi.waitFor(async () => {
        const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, coderId));
        expect(wakes).toContainEqual(expect.objectContaining({
          payload: expect.objectContaining({ issueId: sourceIssueId }),
        }));
      });
    } finally {
      bundle.mockRestore();
    }
  });

  it("stands down while the latest run was cancelled by a board operator", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "cancelled",
      error: "Cancelled by a user",
      errorCode: "cancelled",
      resultJson: { cancelledByActorType: "user", cancelledByUserId: "board-user" },
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.operatorCancelExempted).toBe(1);
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("stands down after an operator interrupt cancellation", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "cancelled",
      error: "Interrupted by a user comment",
      errorCode: "operator_interrupted",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.operatorCancelExempted).toBe(1);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("still recovers system-cancelled runs with no operator attribution", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "cancelled",
      error: "Cancelled because the workspace lease expired",
      errorCode: "cancelled",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.operatorCancelExempted).toBe(0);
    expect(result.escalated).toBe(1);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await db.select().from(issueRecoveryActions)).toEqual([expect.objectContaining({
      cause: "legacy_execution_requires_reconciliation", ownerType: "board", returnOwnerAgentId: coderId,
    })]);
  });

  it("schedules a provider-quota monitor for the original assignee without creating recovery work", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "You've hit your usage limit for GPT-5. Try again at 12:00 AM (UTC).",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.providerQuotaMonitored).toBe(1);
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_progress",
      assigneeAgentId: coderId,
      monitorScheduledBy: "assignee",
      monitorNotes: "Provider usage quota reached; retry the original assignee at the provider reset time.",
    });
    expect(updatedIssue?.monitorNextCheckAt).toBeInstanceOf(Date);
    expect(updatedIssue?.executionPolicy).toMatchObject({
      monitor: {
        serviceName: "AI provider quota",
        externalRef: runId,
        maxAttempts: null,
        recoveryPolicy: "wake_owner",
      },
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun).toMatchObject({ errorCode: "provider_quota" });
    expect(updatedRun?.resultJson).toMatchObject({ errorFamily: "provider_quota" });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();

    const secondResult = await recovery.reconcileStrandedAssignedIssues();
    expect(secondResult).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
  });

  it("schedules another provider-quota monitor after a prior quota monitor fired", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ monitorAttemptCount: 1 }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T21:00:00.000Z"),
      finishedAt: new Date("2026-07-15T21:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.providerQuotaMonitored).toBe(1);
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue?.executionPolicy).toMatchObject({
      monitor: {
        maxAttempts: null,
        externalRef: runId,
      },
    });
  });

  it("skips provider-quota monitor scheduling for todo issues without aborting reconciliation", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "todo",
      assigneeAgentId: coderId,
      monitorNextCheckAt: null,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("adapter_failed");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("does not create takeover recovery when a quota monitor cannot be scheduled", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_review",
      assigneeAgentId: coderId,
      monitorNextCheckAt: null,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("adapter_failed");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("schedules a quota monitor for a cross-agent active review participant", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      assigneeAgentId: coderId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const [reviewIssueBeforeRecovery] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(reviewIssueBeforeRecovery).toMatchObject({
      assigneeAgentId: coderId,
      executionState: {
        currentParticipant: { type: "agent", agentId: managerId },
        returnAssignee: { type: "agent", agentId: coderId },
      },
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 1, reviewParticipantRequeued: 0 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_review",
      assigneeAgentId: coderId,
      monitorNextCheckAt: expect.any(Date),
      monitorNotes: "Provider usage quota reached; retry the active review participant after the default recovery backoff.",
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("provider_quota");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("does not restamp an in_review quota monitor when the assignee has a newer terminal run", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      assigneeAgentId: coderId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const participantRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: participantRunId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const firstResult = await recovery.reconcileStrandedAssignedIssues();

    expect(firstResult).toMatchObject({ providerQuotaMonitored: 1 });
    const [monitoredIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    const firstNextCheckAt = monitoredIssue?.monitorNextCheckAt;
    expect(firstNextCheckAt).toBeInstanceOf(Date);
    expect(monitoredIssue?.executionPolicy).toMatchObject({
      monitor: {
        serviceName: "AI provider quota",
        externalRef: participantRunId,
      },
    });

    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "automation",
      status: "failed",
      error: "Stale assignee wake fired after the issue entered review.",
      errorCode: "issue_assignee_changed",
      startedAt: new Date("2026-07-15T20:02:00.000Z"),
      finishedAt: new Date("2026-07-15T20:03:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });

    const secondResult = await recovery.reconcileStrandedAssignedIssues();

    expect(secondResult).toMatchObject({ providerQuotaMonitored: 0, skipped: 1 });
    const [unchangedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(unchangedIssue?.monitorNextCheckAt?.getTime()).toBe(firstNextCheckAt?.getTime());
    expect(unchangedIssue?.executionPolicy).toMatchObject({
      monitor: {
        serviceName: "AI provider quota",
        externalRef: participantRunId,
      },
    });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("classifies review recovery from the active participant run instead of a newer assignee run", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      assigneeAgentId: coderId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const participantRunId = randomUUID();
    const assigneeRunId = randomUUID();
    await db.insert(heartbeatRuns).values([{
      id: participantRunId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      error: "review process exited unexpectedly",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    }, {
      id: assigneeRunId,
      companyId,
      agentId: coderId,
      invocationSource: "automation",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "You've hit your usage limit. Try again at 11:00 PM (UTC)",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:02:00.000Z"),
      finishedAt: new Date("2026-07-15T20:03:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    }]);
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() } as never));
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ providerQuotaMonitored: 0, reviewParticipantRequeued: 0, escalated: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_review",
      assigneeAgentId: coderId,
      monitorNextCheckAt: null,
    });
    const [assigneeRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, assigneeRunId));
    expect(assigneeRun?.errorCode).toBe("adapter_failed");
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await db.select().from(issueRecoveryActions)).toEqual([expect.objectContaining({
      cause: "legacy_execution_requires_reconciliation", ownerType: "board", returnOwnerAgentId: coderId,
      evidence: expect.objectContaining({ runId: participantRunId }),
    })]);
  });

  it("blocks a cross-agent review participant with incomplete configuration", async () => {
    const { companyId, managerId, coderId, sourceIssueId, prefix } = await seedCompany();
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssueId });
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: managerId, userId: null },
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, sourceIssueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: managerId,
      invocationSource: "automation",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "model_not_found: requested review model does not exist",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() } as never));
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ escalated: 1, reviewParticipantRequeued: 0 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    // SUP-13526: the recovery reassignment to managerId is refused because the
    // manager is the sole participant of their own incomplete review stage;
    // the issue still blocks but keeps its original assignee.
    expect(updatedIssue).toMatchObject({
      status: "blocked",
      assigneeAgentId: coderId,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("configuration_incomplete");
    const [action] = await db.select().from(issueRecoveryActions);
    expect(action).toMatchObject({
      sourceIssueId,
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      cause: "configuration_incomplete",
      recoveryIssueId: null,
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("refuses to assign an unassigned blocker whose review stage only its creator can clear", async () => {
    const { companyId, coderId, sourceIssueId, prefix } = await seedCompany();
    const blockerId = randomUUID();
    const stageId = randomUUID();
    const issueNumber = 1000 + Math.floor(Math.random() * 900000);
    // SUP-13526: the creator (coder) is the sole participant of the blocker's
    // own incomplete review stage. Assigning the creator to the blocker would
    // make the stage self-satisfiable, so the recovery path must refuse.
    await db.insert(issues).values({
      id: blockerId,
      companyId,
      title: "Orphan blocker with a self-satisfiable review stage",
      status: "todo",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: null,
      createdByAgentId: coderId,
      issueNumber,
      identifier: `${prefix}-${issueNumber}`,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: coderId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        completedStageIds: [],
        skippedStageIds: [],
      },
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: sourceIssueId,
      type: "blocks",
    });
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() } as never));
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ orphanBlockersAssigned: 0 });
    const [blocker] = await db.select().from(issues).where(eq(issues.id, blockerId));
    expect(blocker?.assigneeAgentId).toBeNull();
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("still assigns an unassigned blocker whose review stage does not require the creator", async () => {
    const { companyId, managerId, coderId, sourceIssueId, prefix } = await seedCompany();
    const blockerId = randomUUID();
    const stageId = randomUUID();
    const issueNumber = 1000 + Math.floor(Math.random() * 900000);
    await db.insert(issues).values({
      id: blockerId,
      companyId,
      title: "Orphan blocker with an independent review stage",
      status: "todo",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: null,
      createdByAgentId: coderId,
      issueNumber,
      identifier: `${prefix}-${issueNumber}`,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: managerId, userId: null }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        completedStageIds: [],
        skippedStageIds: [],
      },
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: sourceIssueId,
      type: "blocks",
    });
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() } as never));
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ orphanBlockersAssigned: 1 });
    const [blocker] = await db.select().from(issues).where(eq(issues.id, blockerId));
    expect(blocker?.assigneeAgentId).toBe(coderId);
    expect(enqueueWakeup).toHaveBeenCalledWith(
      coderId,
      expect.objectContaining({
        reason: "issue_assigned",
        payload: expect.objectContaining({ mutation: "unassigned_blocker_recovery" }),
      }),
    );
  });

  it("uses the default quota backoff when the provider does not state a reset time", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.providerQuotaMonitored).toBe(1);
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_progress",
      assigneeAgentId: coderId,
      monitorNotes: "Provider usage quota reached; retry the original assignee after the default recovery backoff.",
    });
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
  });

  it("classifies model lookup failures as configuration incomplete without waking a recovery owner", async () => {
    const { companyId, coderId, sourceIssueId, prefix } = await seedCompany();
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssueId });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "model_not_found: requested model does not exist",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ escalated: 1, skipped: 0 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue?.status).toBe("blocked");
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("configuration_incomplete");
    const [action] = await db.select().from(issueRecoveryActions);
    expect(action).toMatchObject({
      sourceIssueId,
      cause: "configuration_incomplete",
      recoveryIssueId: null,
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("does not classify stale configuration failures from a non-assignee run", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: managerId,
      invocationSource: "manual",
      status: "failed",
      error: "model_not_found: previous assignee model does not exist",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-07-15T20:00:00.000Z"),
      finishedAt: new Date("2026-07-15T20:01:00.000Z"),
      contextSnapshot: { issueId: sourceIssueId },
    });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result).toMatchObject({ escalated: 0, skipped: 1 });
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(updatedIssue).toMatchObject({
      status: "in_progress",
      assigneeAgentId: coderId,
    });
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(updatedRun?.errorCode).toBe("adapter_failed");
    expect(await db.select().from(issueRecoveryActions)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("reuses the same source-scoped action when latest run IDs change while the cause stays the same", async () => {
    const { companyId, managerId, coderId, sourceIssue, prefix } = await seedCompany();
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
    const enqueueWakeup = vi.fn(async (_agentId: string, _options?: Record<string, unknown>) => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const firstLatestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "adapter failed",
      errorCode: "adapter_failed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      ...LATEST_RUN_TIMES,
    } as const;
    const secondLatestRun = {
      ...firstLatestRun,
      id: randomUUID(),
    };

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: firstLatestRun,
      comment: "Automatic continuation recovery failed.",
    });
    // The coder is restored to the card before the same cause strands it again: upstream's escalation
    // precondition refuses a stale snapshot, and a current row must show the coder as the stranded owner.
    await db.update(issues).set({ status: "in_progress", assigneeAgentId: coderId }).where(eq(issues.id, sourceIssue.id));
    await recovery.escalateStrandedAssignedIssue({
      issue: await currentIssueRow(sourceIssue.id),
      previousStatus: "in_progress",
      latestRun: secondLatestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "stranded_assigned_issue",
      status: "active",
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "stranded_assigned_issue",
      attemptCount: 2,
    });
    expect(actionRows[0]?.evidence).toMatchObject({ latestRunId: secondLatestRun.id });
    expect(enqueueWakeup).toHaveBeenCalledTimes(2);
    expect(enqueueWakeup.mock.calls[1]?.[1]?.payload).toMatchObject({
      issueId: sourceIssue.id,
      sourceIssueId: sourceIssue.id,
      strandedRunId: secondLatestRun.id,
      recoveryCause: "stranded_assigned_issue",
    });
  });

  it("deduplicates workspace-incoherence recovery actions by the typed workspace fingerprint", async () => {
    const { companyId, coderId, sourceIssue, prefix } = await seedCompany();
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, { enqueueWakeup });
    const workspaceFingerprint = `workspace_incoherence:v1:sha256:${"a".repeat(64)}`;
    const workspaceValidation = {
      reason: "git_worktree_branch_incoherence",
      fingerprint: workspaceFingerprint,
      sourceIssueId: sourceIssue.id,
      sourceIdentifier: sourceIssue.identifier,
      executionWorkspaceId: "execution-workspace-1",
      expectedBranch: "PAP-1-expected",
      actualBranch: "PAP-1-publish",
      cleanliness: "dirty",
      provenance: {
        expectedBranchExists: true,
        actualBranchExists: true,
        expectedHeadSha: "1111111111111111111111111111111111111111",
        actualHeadSha: "2222222222222222222222222222222222222222",
        sameHead: false,
      },
      safeRepair: {
        eligible: false,
        attempted: false,
        succeeded: false,
        reason: "worktree is not clean",
      },
    };
    const firstLatestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "workspace branch mismatch",
      errorCode: "workspace_validation_failed",
      contextSnapshot: {},
      livenessState: "failed",
      ...LATEST_RUN_TIMES,
      resultJson: { workspaceValidation },
    } as const;
    const secondLatestRun = {
      ...firstLatestRun,
      id: randomUUID(),
    };

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: firstLatestRun,
      comment: "Workspace failed validation.",
      recoveryCause: "workspace_validation_failed",
    });
    // Prove dedupe uses the structured recovery-action reference rather than
    // depending only on the legacy body marker.
    await db
      .update(issueComments)
      .set({ body: "Workspace recovery was already escalated." })
      .where(eq(issueComments.issueId, sourceIssue.id));
    await recovery.escalateStrandedAssignedIssue({
      issue: await currentIssueRow(sourceIssue.id),
      previousStatus: "in_progress",
      latestRun: secondLatestRun,
      comment: "Workspace failed validation.",
      recoveryCause: "workspace_validation_failed",
    });

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "workspace_validation",
      cause: "workspace_validation_failed",
      status: "active",
      attemptCount: 2,
      fingerprint: expect.stringContaining(workspaceFingerprint),
      evidence: expect.objectContaining({
        latestRunId: secondLatestRun.id,
        latestRunErrorCode: "workspace_validation_failed",
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_branch_incoherence",
          fingerprint: workspaceFingerprint,
          sourceIssueId: sourceIssue.id,
          executionWorkspaceId: "execution-workspace-1",
          expectedBranch: "PAP-1-expected",
          actualBranch: "PAP-1-publish",
          cleanliness: "dirty",
        }),
      }),
      nextAction: expect.stringContaining("git worktree branch incoherence"),
      // Branch incoherence is a property of the stored workspace: a recovery
      // run recomputes the same refusal, so the action waits for a repair.
      wakePolicy: expect.objectContaining({
        type: "manual_repair_required",
        reason: "workspace_validation_failed",
        ownerAgentId: expect.any(String),
      }),
    });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssue.id));
    const escalationComments = comments.filter((comment) =>
      noticeMetadataReferencesRecoveryAction(comment.metadata, actionRows[0]!.id),
    );
    expect(escalationComments).toHaveLength(1);
    expect(escalationComments[0]?.presentation).toMatchObject({
      kind: "system_notice",
      tone: "danger",
      title: "Workspace validation failed",
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(escalationComments).toHaveLength(1);
    expect(escalationComments[0]?.presentation).toMatchObject({
      kind: "system_notice",
      tone: "danger",
      title: "Workspace validation failed",
    });
  });

  // SUP-25828: the stale-action sweep re-fired a workspace_validation_failed
  // action onto the same refused workspace until it exhausted its five attempts.
  // A structural refusal is skipped without spending an attempt; a refusal a
  // plain retry can cure is still re-fired. A missing reason is structural.
  it.each([
    ["git_worktree_not_reusable (branch_mismatch)", { reason: "git_worktree_not_reusable", reasonCode: "branch_mismatch" }, false],
    ["git_worktree_branch_incoherence", { reason: "git_worktree_branch_incoherence" }, false],
    ["git_worktree_recorded_branch_repointed", { reason: "git_worktree_recorded_branch_repointed" }, false],
    [
      "git_worktree_branch_mismatch (branch_mismatch)",
      { reason: "git_worktree_branch_mismatch", managedGitWorktreeBranch: { reasonCode: "branch_mismatch" } },
      false,
    ],
    ["an absent reason", {}, false],
    ["git_worktree_registry_unreadable", { reason: "git_worktree_registry_unreadable" }, true],
    ["git_worktree_base_materialization_failed", { reason: "git_worktree_base_materialization_failed" }, true],
    ["git_worktree_live_contention", { reason: "git_worktree_live_contention" }, true],
    ["git_worktree_recorded_branch_fetch_failed", { reason: "git_worktree_recorded_branch_fetch_failed" }, true],
    ["git_worktree_recorded_branch_switch_failed", { reason: "git_worktree_recorded_branch_switch_failed" }, true],
    ["git_worktree_repair_busy", { reason: "git_worktree_repair_busy" }, true],
    ["existing_branch_attach_failed", { reason: "existing_branch_attach_failed" }, true],
    [
      "git_worktree_not_reusable (git_inspection_failed)",
      { reason: "git_worktree_not_reusable", reasonCode: "git_inspection_failed" },
      true,
    ],
    [
      "existing_branch_worktree_not_reusable (git_inspection_failed)",
      { reason: "existing_branch_worktree_not_reusable", reasonCode: "git_inspection_failed" },
      true,
    ],
    [
      "git_worktree_branch_mismatch (git_inspection_failed)",
      { reason: "git_worktree_branch_mismatch", managedGitWorktreeBranch: { reasonCode: "git_inspection_failed" } },
      true,
    ],
  ] as const)(
    "the stale-action sweep re-fires a workspace validation action with %s only when a retry can cure it",
    async (label, workspaceValidation, reFires) => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const actionId = randomUUID();
      await db.insert(issueRecoveryActions).values({
        id: actionId,
        companyId,
        sourceIssueId,
        kind: "workspace_validation",
        status: "active",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "workspace_validation_failed",
        fingerprint: `workspace:${label}`,
        evidence: { workspaceValidation },
        nextAction: "Repair the source issue workspace.",
        wakePolicy: { type: "wake_owner", reason: "source_scoped_recovery_action", ownerAgentId: managerId },
        attemptCount: 1,
        maxAttempts: null,
        lastAttemptAt: new Date(Date.now() - 30 * 60 * 1000),
      });
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });

      const sweep = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });

      const [row] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
      if (reFires) {
        expect(sweep.reFired).toBe(1);
        expect(row?.attemptCount).toBe(2);
        expect(enqueueWakeup).toHaveBeenCalledWith(
          managerId,
          expect.objectContaining({ reason: "source_scoped_recovery_action" }),
        );
      } else {
        expect(sweep.reFired).toBe(0);
        expect(sweep.nonWakeableSkipped).toBe(1);
        expect(row).toMatchObject({ status: "active", attemptCount: 1 });
        expect(enqueueWakeup).not.toHaveBeenCalled();
      }
    },
  );

  // A refusal caused by another workspace's live run on the same worktree or
  // branch clears when that run ends, so its owner is woken; a recorded branch
  // re-pointed away from the worktree's branch waits for a manual repair.
  it.each([
    ["git_worktree_live_contention", true],
    ["git_worktree_recorded_branch_fetch_failed", true],
    ["git_worktree_recorded_branch_repointed", false],
  ] as const)(
    "wakes the owner of a workspace validation action with reason %s only when it is transient",
    async (reason, wakesOwner) => {
      const { companyId, managerId, coderId, sourceIssue, prefix } = await seedCompany();
      await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
      const enqueueWakeup = vi.fn(async () => null);
      const recovery = recoveryService(db, { enqueueWakeup });

      await recovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun: {
          id: randomUUID(),
          agentId: coderId,
          status: "failed",
          error: "workspace not reusable",
          errorCode: "workspace_validation_failed",
          contextSnapshot: {},
          livenessState: "failed",
          resultJson: { workspaceValidation: { reason, fingerprint: `workspace:${reason}` } },
        },
        recoveryCause: "workspace_validation_failed",
      });

      const [action] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
      if (reason === "git_worktree_recorded_branch_fetch_failed") {
        expect(action?.nextAction).toContain("Recovery retries fetching the recorded branch from origin");
      }
      if (wakesOwner) {
        expect(action?.wakePolicy).toMatchObject({ type: "wake_owner", ownerAgentId: managerId });
        expect(enqueueWakeup).toHaveBeenCalledWith(
          managerId,
          expect.objectContaining({ reason: "source_scoped_recovery_action" }),
        );
      } else {
        expect(action?.wakePolicy).toMatchObject({
          type: "manual_repair_required",
          reason: "workspace_validation_failed",
        });
        expect(action?.nextAction).toContain("Check out or merge the recorded branch");
        expect(enqueueWakeup).not.toHaveBeenCalled();
      }
    },
  );

  // A parked workspace validation action wakes nobody and the sweep skips it,
  // so the board attention feed is where an operator finds it. After the
  // repair, resolving the action returns the card to `todo` and wakes its
  // assignee, so the card resumes without a second manual step.
  it("lists a parked workspace validation action in the board attention feed and resumes the card when it is resolved", async () => {
    const { companyId, coderId, sourceIssue, prefix } = await seedCompany();
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "workspace not reusable",
        errorCode: "workspace_validation_failed",
        contextSnapshot: {},
        livenessState: "failed",
        resultJson: { workspaceValidation: { reason: "git_worktree_recorded_branch_repointed", fingerprint: "workspace:parked" } },
      },
      recoveryCause: "workspace_validation_failed",
    });
    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(action).toMatchObject({ ownerType: "agent", wakePolicy: expect.objectContaining({ type: "manual_repair_required" }) });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const parkedItem = feed.items.find((item) => item.sourceKind === "recovery_action" && item.subject.id === action!.id);
    expect(parkedItem?.whyNow).toContain("repair the workspace, then resolve this recovery action");

    const recoveryActionEnqueueWakeup = vi.fn(async () => ({ id: randomUUID() } as never));
    const app = createApp(undefined, { recoveryActionEnqueueWakeup });
    const resolved = await request(app)
      .post(`/api/issues/${sourceIssue.id}/recovery-actions/resolve`)
      .send({ actionId: action!.id, outcome: "restored", sourceIssueStatus: "todo", resolutionNote: "Checked out the recorded branch." })
      .expect(200);
    expect(resolved.body.issue.status).toBe("todo");
    expect(recoveryActionEnqueueWakeup).toHaveBeenCalledWith(
      resolved.body.issue.assigneeAgentId,
      expect.objectContaining({ reason: "issue_recovery_action_restored" }),
    );
    const feedAfter = await attentionService(db).list(companyId, { userId: "board-user" });
    expect(feedAfter.items.some((item) => item.subject.id === action!.id)).toBe(false);
  });

  // A retryable workspace validation action keeps its owner wake, so it is not
  // listed for the board until it escalates.
  it("does not list a retryable workspace validation action in the board attention feed", async () => {
    const { companyId, coderId, sourceIssue, prefix } = await seedCompany();
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "workspace repair busy",
        errorCode: "workspace_validation_failed",
        contextSnapshot: {},
        livenessState: "failed",
        resultJson: { workspaceValidation: { reason: "git_worktree_repair_busy", fingerprint: "workspace:busy" } },
      },
      recoveryCause: "workspace_validation_failed",
    });
    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(action?.wakePolicy).toMatchObject({ type: "wake_owner" });
    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    expect(feed.items.some((item) => item.subject.id === action!.id)).toBe(false);
  });

  // SUP-13090: SUP-12986/SUP-12996 minted a fresh workspace_validation action every ~8s for
  // hours while `evidence.failureSummary` read only the "withheld" placeholder, so the real
  // cause (ERR_PNPM_LOCKFILE_CONFIG_MISMATCH) was unreadable from the API.
  it("surfaces the workspace validation reason and cause in evidence.failureSummary", async () => {
    const { sourceIssue, coderId, prefix, companyId } = await seedCompany();
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const cause =
      'Execution workspace provision command "corepack enable && pnpm install --frozen-lockfile --prefer-offline" failed with exit code 1:  ERR_PNPM_LOCKFILE_CONFIG_MISMATCH  Cannot proceed with the frozen installation.';

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "workspace reuse failed",
        errorCode: "workspace_validation_failed",
        contextSnapshot: {},
        livenessState: "failed",
        resultJson: {
          workspaceValidation: {
            reason: "inherited_workspace_reuse_failed",
            executionWorkspaceId: "execution-workspace-1",
            cause,
          },
        },
      },
      comment: "Workspace failed validation.",
      recoveryCause: "workspace_validation_failed",
    });

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    const failureSummary = (action?.evidence as Record<string, unknown> | null)?.failureSummary;
    expect(failureSummary).toBe(`inherited_workspace_reuse_failed: ${cause}`);
    expect(failureSummary).not.toMatch(/withheld/);
  });

  // Control: with no structured payload the placeholder must survive — it is what keeps
  // agent transcript content out of the issue thread.
  it("preserves the provision exit code in workspace recovery evidence", async () => {
    const { sourceIssue, coderId, prefix, companyId } = await seedCompany();
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const cause = "Execution workspace provision command failed with exit code 1: (node) [DEP0169] DeprecationWarning";

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: cause,
        errorCode: "workspace_validation_failed",
        contextSnapshot: {},
        livenessState: "failed",
        resultJson: {
          workspaceValidation: {
            reason: "inherited_workspace_reuse_failed",
            cause,
          },
        },
      },
      comment: "Workspace failed validation.",
      recoveryCause: "workspace_validation_failed",
    });

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    const evidence = action?.evidence as Record<string, unknown> | null;
    expect(evidence?.failureSummary).toContain("exit code 1");
    expect((evidence?.workspaceValidation as Record<string, unknown>)?.cause).toContain("exit code 1");
  });

  it("keeps the withheld placeholder when the run recorded no workspace validation payload", async () => {
    const { sourceIssue, coderId, prefix, companyId } = await seedCompany();
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: coderId,
        status: "failed",
        error: "adapter died",
        errorCode: "adapter_failed",
        contextSnapshot: {},
        livenessState: "failed",
        resultJson: {},
      },
      comment: "Run failed.",
    });

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect((action?.evidence as Record<string, unknown> | null)?.failureSummary).toMatch(/withheld/);
  });

  it("keeps the source issue blocked when source-scoped wakeup is claimed synchronously", async () => {
    const { companyId, managerId, coderId, sourceIssue, prefix } = await seedCompany();
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: sourceIssue.id });
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, managerId));
    const enqueueWakeup = vi.fn(async () => {
      await db
        .update(issues)
        .set({ status: "in_progress" })
        .where(eq(issues.id, sourceIssue.id));
      return null;
    });
    const recovery = recoveryService(db, { enqueueWakeup });
    const firstLatestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "adapter failed",
      errorCode: "adapter_failed",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
      ...LATEST_RUN_TIMES,
    } as const;

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun: firstLatestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const [afterFirst] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(afterFirst?.status).toBe("blocked");
    expect(afterFirst?.assigneeAgentId).toBe(coderId);

    const secondLatestRun = {
      ...firstLatestRun,
      id: randomUUID(),
    };
    await recovery.escalateStrandedAssignedIssue({
      issue: await currentIssueRow(sourceIssue.id),
      previousStatus: "in_progress",
      latestRun: secondLatestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const actionRows = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssue.id));
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0]).toMatchObject({
      companyId,
      kind: "stranded_assigned_issue",
      status: "active",
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "stranded_assigned_issue",
      attemptCount: 2,
    });
    const [afterSecond] = await db.select().from(issues).where(eq(issues.id, sourceIssue.id));
    expect(afterSecond?.status).toBe("blocked");

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, sourceIssue.id));
    const notices = comments.filter((comment) =>
      noticeMetadataReferencesRecoveryAction(comment.metadata, actionRows[0]!.id),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]?.body).not.toContain("Recovery action:");
    expect(notices[0]?.presentation).toMatchObject({ kind: "system_notice", tone: "danger" });
  });

  it("deduplicates recovery notices across concurrent sweeps for one source run", async () => {
    const { sourceIssue, coderId } = await seedCompany();
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "Work session expired: no keepalive within 15 minutes",
      errorCode: "self_declared_run_expired",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
    } as const;
    const firstRecovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const secondRecovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    await firstRecovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    await Promise.all([
      firstRecovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun,
        comment: "Automatic continuation recovery failed.",
      }),
      secondRecovery.escalateStrandedAssignedIssue({
        issue: sourceIssue,
        previousStatus: "in_progress",
        latestRun,
        comment: "Automatic continuation recovery failed.",
      }),
    ]);

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, sourceIssue.id));
    expect(comments.filter((comment) => comment.metadata?.sourceRunId === latestRun.id)).toHaveLength(1);
  });

  it("deduplicates a recovery notice after more than 50 newer system comments", async () => {
    const { companyId, sourceIssue, coderId } = await seedCompany();
    const latestRun = {
      id: randomUUID(),
      agentId: coderId,
      status: "failed",
      error: "Work session expired: no keepalive within 15 minutes",
      errorCode: "self_declared_run_expired",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "needs_followup",
    } as const;
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });
    await db.insert(issueComments).values(
      Array.from({ length: 51 }, (_, index) => ({
        companyId,
        issueId: sourceIssue.id,
        authorType: "system" as const,
        body: `Newer system comment ${index + 1}`,
        createdAt: new Date(Date.now() + index + 1),
      })),
    );

    await recovery.escalateStrandedAssignedIssue({
      issue: sourceIssue,
      previousStatus: "in_progress",
      latestRun,
      comment: "Automatic continuation recovery failed.",
    });

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, sourceIssue.id));
    expect(comments.filter((comment) => comment.metadata?.sourceRunId === latestRun.id)).toHaveLength(1);
  });

  it("does not create nested recovery artifacts when issue-backed fallback work itself fails", async () => {
    const { companyId, managerId, sourceIssueId, prefix } = await seedCompany();
    const recoveryIssueId = randomUUID();
    await db.insert(issues).values({
      id: recoveryIssueId,
      companyId,
      title: "Recover stalled issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: managerId,
      parentId: sourceIssueId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
      originKind: "stranded_issue_recovery",
      originId: sourceIssueId,
      originFingerprint: `stranded_issue_recovery:${sourceIssueId}`,
    });
    await seedUnresolvedBlocker({ companyId, prefix, relatedIssueId: recoveryIssueId });
    const [recoveryIssue] = await db.select().from(issues).where(eq(issues.id, recoveryIssueId));
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    await recovery.escalateStrandedAssignedIssue({
      issue: recoveryIssue!,
      previousStatus: "in_progress",
      latestRun: {
        id: randomUUID(),
        agentId: managerId,
        status: "failed",
        error: "adapter failed",
        errorCode: "adapter_failed",
        contextSnapshot: { retryReason: "issue_continuation_needed" },
        livenessState: "needs_followup",
        ...LATEST_RUN_TIMES,
      },
    });

    const actionRows = await db.select().from(issueRecoveryActions);
    expect(actionRows).toHaveLength(0);
    const recoveryIssues = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssues).toHaveLength(1);
    expect(recoveryIssues[0]?.status).toBe("blocked");
  });

  it("exposes active recovery actions on the issue read API", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp();

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toMatchObject({
      id: action.id,
      sourceIssueId,
      kind: "missing_disposition",
      ownerAgentId: managerId,
    });

    const list = await request(app).get(`/api/issues/${sourceIssueId}/recovery-actions`).expect(200);
    expect(list.body.active).toMatchObject({ id: action.id });
    expect(list.body.actions).toHaveLength(1);
    expect(list.body.actions[0].id).toBe(action.id);
  });

  it("lists retired recovery actions on the issue read API so exhaustion is visible", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    await recoveryActionSvc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      actionId: action.id,
      status: "resolved",
      outcome: "restored",
      resolutionNote: "Resolved.",
    });
    const app = createApp();

    const list = await request(app).get(`/api/issues/${sourceIssueId}/recovery-actions`).expect(200);
    expect(list.body.active).toBeNull();
    expect(list.body.actions).toHaveLength(1);
    expect(list.body.actions[0]).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "restored",
    });
  });

  it("lists a settled reconciliation hold that still blocks replay", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId,
      kind: "active_run_watchdog",
      status: "resolved",
      outcome: "blocked",
      ownerType: "board",
      returnOwnerAgentId: coderId,
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: runId,
      nextAction: "Preserve recorded work without replay.",
      evidence: { runId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
    }).returning();

    const list = await request(createApp()).get(`/api/issues/${sourceIssueId}/recovery-actions`).expect(200);

    expect(list.body.active).toBeNull();
    expect(list.body.actions).toEqual([
      expect.objectContaining({
        id: action!.id,
        status: "resolved",
        cause: "legacy_execution_requires_reconciliation",
        evidence: { runId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
      }),
    ]);
  });

  it("projects recovery action metadata into the structured wake payload", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "workspace_validation",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "workspace_validation_failed",
      fingerprint: "workspace:wake-payload",
      evidence: {
        failureSummary: "Worktree branch does not match the pinned branch.",
        routingFallbackReason: null,
      },
      nextAction: "Repair the worktree, then return the issue to the coder.",
      wakePolicy: { type: "wake_owner" },
      maxAttempts: 3,
    });

    const payload = await buildPaperclipWakePayload({
      db,
      companyId,
      contextSnapshot: {
        issueId: sourceIssueId,
        wakeReason: "source_scoped_recovery_action",
        recoveryActionId: action.id,
        recoveryCause: action.cause,
      },
    });

    expect(payload?.recovery).toEqual({
      cause: "workspace_validation_failed",
      failureSummary: "Worktree branch does not match the pinned branch.",
      originalAssignee: { id: coderId, name: "Coder" },
      attemptCount: 1,
      maxAttempts: 3,
      nextAction: "Repair the worktree, then return the issue to the coder.",
      routingFallbackReason: null,
    });
  });

  it.each(["resolved", "cancelled"])("omits %s recovery instructions when the original worker resumes", async (status) => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId, kind: "stranded_assigned_issue", ownerType: "board",
      returnOwnerAgentId: coderId, cause: "stranded_assigned_issue", fingerprint: "finished-recovery",
      evidence: { failureSummary: "Retry budget exhausted during cleanup." },
      nextAction: "Repair the runtime, then retry the original owner.", wakePolicy: null,
    });
    await db.update(issueRecoveryActions).set({ status, outcome: "handed_back", resolvedAt: new Date() })
      .where(eq(issueRecoveryActions.id, action.id));
    const payload = await buildPaperclipWakePayload({ db, companyId, contextSnapshot: {
      issueId: sourceIssueId, wakeReason: "issue_recovery_action_restored",
      recoveryActionId: action.id, recoveryCause: action.cause,
    } });
    expect(payload?.issue?.id).toBe(sourceIssueId);
    expect(payload?.recovery).toBeNull();
    const prompt = renderPaperclipWakePrompt(payload);
    expect(prompt).toContain("Implement backend recovery");
    expect(prompt).not.toContain("Recovery contract:");
    expect(prompt).not.toContain(action.nextAction);
    expect(prompt).not.toContain("Do not produce the deliverable");
  });

  it("accepts new verified evidence after an automatic no-replay disposition without reopening on duplicate requests", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    await seedHeartbeatRun({ companyId, agentId: coderId, runId, issueId: sourceIssueId, status: "failed" });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, sourceIssueId));
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId, kind: "active_run_watchdog", status: "resolved", outcome: "blocked",
      ownerType: "board", returnOwnerAgentId: coderId, cause: "uncertain_external_action", fingerprint: runId,
      nextAction: "Preserve recorded work without replay.",
      evidence: { runId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
    }).returning();
    const app = createApp();
    const body = { actionId: action!.id, outcome: "restored", sourceIssueStatus: "todo",
      executionReconciliation: { runId, providerStopped: true, actionOutcome: "not_performed",
        outcomeEvidence: "Provider receipts confirm the action was never submitted; the stopped process has no remaining effects." } };
    // A retry without new evidence cannot clear the hold or reopen the task.
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send({ ...body, executionReconciliation: undefined }).expect(200);
    expect((await db.select().from(issues).where(eq(issues.id, sourceIssueId)))[0]!.status).toBe("blocked");
    const resolved = await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    expect(resolved.body.issue.status).toBe("todo");
    const [recorded] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action!.id));
    expect(recorded!.evidence).not.toHaveProperty("automaticRecovery");
    expect(recorded!.evidence).toMatchObject({ executionReconciliation: { runId }, continuationDelivery: "pending" });
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, action!.id)))[0]).toEqual(recorded);
  });

  async function seedHeldBlockedTask() {
    const fixture = await seedCompany();
    const failedRunId = randomUUID(), agentRunId = randomUUID();
    await seedHeartbeatRun({ companyId: fixture.companyId, agentId: fixture.coderId, runId: failedRunId,
      issueId: fixture.sourceIssueId, status: "failed" });
    await seedHeartbeatRun({ companyId: fixture.companyId, agentId: fixture.coderId, runId: agentRunId });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, fixture.sourceIssueId));
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId: fixture.companyId, sourceIssueId: fixture.sourceIssueId, kind: "active_run_watchdog",
      status: "resolved", outcome: "blocked", ownerType: "board", returnOwnerAgentId: fixture.coderId,
      cause: "provider_failure_meaning_unverified", fingerprint: failedRunId,
      nextAction: "Preserve recorded work without replay.",
      evidence: { runId: failedRunId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
    }).returning();
    const agent = createApp({ type: "agent", source: "agent_jwt", companyId: fixture.companyId,
      agentId: fixture.coderId, runId: agentRunId });
    return { ...fixture, hold: hold!, agent };
  }

  async function seedLiveOwnerRun(f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) {
    await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId: f.companyId, agentId: f.coderId,
      invocationSource: "manual", status: "failed", processPid: process.pid, contextSnapshot: { issueId: f.sourceIssueId },
      resultJson: { conversationContinuation: CONVERSATION_CONTINUATION_POLICY } });
    expect(await getExecutionBlocker(db, f.companyId, f.sourceIssueId))
      .toMatchObject({ cause: "execution_owner_active", recoveryActionId: null });
  }

  it.each([
    ["status change", (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) =>
      request(f.agent).patch(`/api/issues/${f.sourceIssueId}`).send({ status: "in_progress" })],
    ["reopen", (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) =>
      request(f.agent).patch(`/api/issues/${f.sourceIssueId}`).send({ reopen: true, comment: "Reopening the case." })],
    ["resume comment", (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) =>
      request(f.agent).post(`/api/issues/${f.sourceIssueId}/comments`).send({ body: "Continuing the case.", resume: true })],
    ["checkout", (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) =>
      request(f.agent).post(`/api/issues/${f.sourceIssueId}/checkout`).send({ agentId: f.coderId, expectedStatuses: ["blocked"] })],
    ["completion that its review stage hands to a reviewer", async (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) => {
      await db.update(issues).set({ executionPolicy: { mode: "normal", commentRequired: false,
        stages: [{ id: randomUUID(), type: "review", participants: [{ type: "agent", agentId: f.managerId }] }] } })
        .where(eq(issues.id, f.sourceIssueId));
      return request(f.agent).patch(`/api/issues/${f.sourceIssueId}`).send({ status: "done" });
    }],
    ["status change while a live previous run also owns the task", async (f: Awaited<ReturnType<typeof seedHeldBlockedTask>>) => {
      await seedLiveOwnerRun(f);
      return request(f.agent).patch(`/api/issues/${f.sourceIssueId}`).send({ status: "todo" });
    }],
  ])("keeps a task blocked behind a no-replay hold when its agent tries a %s", async (_entry, send) => {
    const f = await seedHeldBlockedTask();
    const response = await send(f);
    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({ recoveryActionId: f.hold.id, nextAction: expect.stringContaining(f.hold.nextAction) });
    expect((await db.select().from(issues).where(eq(issues.id, f.sourceIssueId)))[0]!.status).toBe("blocked");
  });

  it("lets the agent close a held task, or move it on once the hold no longer blocks replay", async () => {
    const closed = await seedHeldBlockedTask();
    await request(closed.agent).patch(`/api/issues/${closed.sourceIssueId}`).send({ status: "cancelled" }).expect(200);
    const released = await seedHeldBlockedTask();
    await db.update(issueRecoveryActions).set({ evidence: { runId: released.hold.evidence.runId } })
      .where(eq(issueRecoveryActions.id, released.hold.id));
    await request(released.agent).patch(`/api/issues/${released.sourceIssueId}`).send({ status: "todo" }).expect(200);
    expect((await db.select().from(issues).where(eq(issues.id, released.sourceIssueId)))[0]!.status).toBe("todo");
  });

  it("does not hold a blocked task while only a live previous run still owns it", async () => {
    const f = await seedHeldBlockedTask();
    await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.hold.id));
    await seedLiveOwnerRun(f);
    await request(f.agent).patch(`/api/issues/${f.sourceIssueId}`).send({ status: "todo" }).expect(200);
    await vi.waitFor(async () => {
      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
      expect(wakes).toEqual(expect.arrayContaining([expect.objectContaining({
        agentId: f.coderId, payload: expect.objectContaining({ issueId: f.sourceIssueId }),
      })]));
    }, { timeout: 5_000 });
  });

  async function seedReconciledDelivery() {
    const fixture = await seedCompany();
    const { companyId, coderId, sourceIssueId } = fixture;
    const responsibleUserId = randomUUID();
    await db.insert(authUsers).values({
      id: responsibleUserId,
      name: "Recovery operator",
      email: `${responsibleUserId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db
      .update(companies)
      .set({ defaultResponsibleUserId: responsibleUserId })
      .where(eq(companies.id, companyId));
    await db
      .update(agents)
      .set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } })
      .where(eq(agents.id, coderId));
    const previousRunId = randomUUID();
    await seedHeartbeatRun({
      companyId,
      agentId: coderId,
      runId: previousRunId,
      issueId: sourceIssueId,
      status: "failed",
    });
    // Occupy the agent's only dispatch slot, independently of this issue. These
    // tests exercise real wake admission, but cannot launch a provider process.
    await seedHeartbeatRun({
      companyId,
      agentId: coderId,
      runId: randomUUID(),
      status: "running",
    });
    const [action] = await db
      .insert(issueRecoveryActions)
      .values({
        companyId,
        sourceIssueId,
        kind: "active_run_watchdog",
        status: "resolved",
        outcome: "restored",
        ownerType: "board",
        returnOwnerAgentId: coderId,
        cause: "uncertain_external_action",
        fingerprint: previousRunId,
        nextAction: "Continue from the verified reconciliation.",
        evidence: {
          runId: previousRunId,
          continuationDelivery: "pending",
          executionReconciliation: {
            runId: previousRunId,
            providerStopped: true,
            actionOutcome: "not_performed",
            outcomeEvidence: "Verified absent provider effect.",
          },
        },
      })
      .returning();
    return {
      ...fixture,
      previousRunId,
      action: action!,
      heartbeat: heartbeatService(db, { runtimeEnv: {} }),
    };
  }

  async function seedDuplicateReconciliationHolds() {
    const fixture = await seedReconciledDelivery();
    const { action, companyId, sourceIssueId, previousRunId, coderId } = fixture;
    const evidence = {
      runId: previousRunId,
      automaticRecovery: { replay: "blocked", actionOutcome: "unknown" },
    };
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, sourceIssueId));
    const [canonical] = await db.update(issueRecoveryActions).set({
      outcome: "blocked", evidence, cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${previousRunId}`,
    }).where(eq(issueRecoveryActions.id, action.id)).returning();
    const siblings = await db.insert(issueRecoveryActions).values([0, 1].map(() => ({
      companyId, sourceIssueId, kind: "active_run_watchdog", status: "resolved", outcome: "blocked",
      ownerType: "board", returnOwnerAgentId: coderId, cause: canonical!.cause,
      fingerprint: canonical!.fingerprint, nextAction: "Preserve recorded work without replay.", evidence,
    }))).returning();
    const body = {
      actionId: action.id,
      outcome: "restored",
      sourceIssueStatus: "todo",
      executionReconciliation: {
        runId: previousRunId,
        providerStopped: true,
        actionOutcome: "not_performed",
        outcomeEvidence: "Provider receipts confirm no external action was submitted and the provider is stopped.",
      },
    } as const;
    return { ...fixture, action: canonical!, siblings, body };
  }

  it("reconciles duplicate source holds in one request and delivers exactly one continuation", async () => {
    const { companyId, sourceIssueId, previousRunId, action, siblings, body, heartbeat } =
      await seedDuplicateReconciliationHolds();
    const app = createApp();
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    const actions = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(actions).toHaveLength(3);
    const canonical = actions.find((row) => row.id === action.id)!;
    expect(canonical).toMatchObject({ status: "resolved", evidence: {
      executionReconciliation: { runId: previousRunId }, continuationDelivery: "pending",
    } });
    expect(canonical.evidence).not.toHaveProperty("automaticRecovery");
    for (const sibling of siblings) {
      const recorded = actions.find((row) => row.id === sibling.id)!;
      expect(recorded).toMatchObject({ status: "resolved", evidence: {
        executionReconciliation: { runId: previousRunId },
        continuationDelivery: "invalidated",
        coalescedIntoRecoveryActionId: action.id,
      } });
      expect(recorded.evidence).not.toHaveProperty("automaticRecovery");
    }
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({ ...body, actionId: siblings[0]!.id }).expect(200);
    expect(await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId))).toEqual(actions);

    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const wakes = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.companyId, companyId));
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      status: "queued", idempotencyKey: `execution-reconciliation:${action.id}`,
    });
    const successors = await db.select().from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, previousRunId));
    expect(successors).toHaveLength(1);
    expect(successors[0]!.id).toBe(wakes[0]!.runId);
    const receipts = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    expect(receipts.filter((row) => row.evidence.continuationDelivery === "delivered")).toHaveLength(1);
    expect(receipts.filter((row) => row.evidence.continuationDelivery === "invalidated")).toHaveLength(2);
    expect(receipts.some((row) => row.evidence.continuationDelivery === "pending")).toBe(false);
  });

  it("keeps one continuation owner when duplicate resolutions contend for the issue lock", async () => {
    const { companyId, sourceIssueId, previousRunId, action, siblings, body, heartbeat } =
      await seedDuplicateReconciliationHolds();
    const app = createApp();
    let release!: () => void;
    let ready!: () => void;
    const locked = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.select({ id: issues.id }).from(issues)
        .where(eq(issues.id, sourceIssueId)).for("update");
      ready();
      await gate;
    });
    await locked;
    const resolutions = Promise.all([action.id, siblings[0]!.id].map((actionId) =>
      request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send({ ...body, actionId }).then((response) => response),
    ));
    let waiting = 0;
    try {
      const deadline = Date.now() + 5_000;
      while (waiting < 2 && Date.now() < deadline) {
        const [state] = await db.execute<{ waiting: number }>(sql`
          select count(*)::integer as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `);
        waiting = state!.waiting;
        if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      release();
      await holder;
    }
    const responses = await resolutions;
    expect(waiting, "both resolution requests must wait on actual database locks").toBe(2);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const records = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
    const owners = records.filter((row) => row.evidence.continuationDelivery === "pending");
    expect(owners).toHaveLength(1);
    const owner = owners[0]!;
    expect([action.id, siblings[0]!.id]).toContain(owner.id);
    const coalesced = records.filter((row) => row.id !== owner.id);
    expect(coalesced).toHaveLength(2);
    for (const row of coalesced) {
      expect(row.evidence).toMatchObject({
        continuationDelivery: "invalidated", coalescedIntoRecoveryActionId: owner.id,
      });
    }
    expect(records.every((row) => !("automaticRecovery" in row.evidence))).toBe(true);
    const audits = await db.select().from(activityLog).where(and(
      eq(activityLog.entityId, sourceIssueId),
      sql`${activityLog.details}->>'reason' = 'same_source_execution_reconciled'`,
    ));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toMatchObject({ recoveryActionId: owner.id });

    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const wakes = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.companyId, companyId));
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      status: "queued", idempotencyKey: `execution-reconciliation:${owner.id}`,
    });
    const successors = await db.select().from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, previousRunId));
    expect(successors).toHaveLength(1);
    expect(successors[0]!.id).toBe(wakes[0]!.runId);
  });

  it.each(["live provider", "active checkout"] as const)(
    "preserves all duplicate holds when a %s rejects reconciliation",
    async (guard) => {
      const { companyId, sourceIssueId, previousRunId, coderId, body, heartbeat } =
        await seedDuplicateReconciliationHolds();
      if (guard === "live provider") {
        await db.update(heartbeatRuns).set({ processPid: process.pid })
          .where(eq(heartbeatRuns.id, previousRunId));
      } else {
        const [running] = await db.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.agentId, coderId), eq(heartbeatRuns.status, "running"),
        ));
        await db.update(issues).set({ executionRunId: running!.id })
          .where(eq(issues.id, sourceIssueId));
      }
      const before = await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId)).orderBy(issueRecoveryActions.id);
      const [issueBefore] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      const response = await request(createApp())
        .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(409);
      expect(response.body.error).toContain(guard === "live provider"
        ? "previous provider is still running" : "locked by another active checkout or run");
      expect(await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId)).orderBy(issueRecoveryActions.id)).toEqual(before);
      expect((await db.select().from(issues).where(eq(issues.id, sourceIssueId)))[0]).toEqual(issueBefore);
      expect(await db.select().from(activityLog).where(eq(activityLog.entityId, sourceIssueId))).toEqual([]);
      await deliverReconciledExecutions(db, heartbeat.wakeup);
      expect(await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, companyId))).toEqual([]);
      expect(await db.select().from(heartbeatRuns)
        .where(eq(heartbeatRuns.retryOfRunId, previousRunId))).toEqual([]);
    },
  );

  it.each(["run", "issue", "company", "cause", "fingerprint", "kind", "replay"] as const)(
    "keeps an unrelated %s recovery hold when reconciling duplicate source holds",
    async (scope) => {
      const { action, sourceIssueId, previousRunId, companyId, coderId, body } =
        await seedDuplicateReconciliationHolds();
      let unrelatedCompanyId = companyId;
      let unrelatedIssueId: string = sourceIssueId;
      let unrelatedAgentId = coderId;
      let unrelatedRunId = previousRunId;
      if (scope === "run") {
        unrelatedRunId = randomUUID();
        await seedHeartbeatRun({ companyId, agentId: coderId, runId: unrelatedRunId,
          issueId: sourceIssueId, status: "failed" });
      } else if (scope === "issue") {
        const [otherIssue] = await db.insert(issues).values({
          companyId, title: "Unrelated blocked task", status: "blocked", assigneeAgentId: coderId,
        }).returning();
        unrelatedIssueId = otherIssue!.id;
      } else if (scope === "company") {
        const other = await seedCompany();
        unrelatedCompanyId = other.companyId;
        unrelatedAgentId = other.coderId;
      }
      const [unrelated] = await db.insert(issueRecoveryActions).values({
        companyId: unrelatedCompanyId, sourceIssueId: unrelatedIssueId,
        kind: scope === "kind" ? "missing_disposition" : "active_run_watchdog",
        status: "resolved", outcome: "blocked",
        ownerType: "board", returnOwnerAgentId: unrelatedAgentId,
        cause: scope === "cause" ? "uncertain_external_action" : action.cause,
        fingerprint: scope === "fingerprint" ? randomUUID() : action.fingerprint,
        nextAction: "Preserve this independent hold.",
        evidence: {
          runId: unrelatedRunId,
          automaticRecovery: {
            replay: scope === "replay" ? "conversation_continuation" : "blocked",
            actionOutcome: "unknown",
          },
        },
      }).returning();
      await request(createApp()).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send(body).expect(200);
      const [after] = await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, unrelated!.id));
      expect(after).toEqual(unrelated);
    },
  );

  const protectedRecoveryEvidence = [
    { key: "workspaceRestoreFailure", value: "restore_failed" },
    { key: "workspaceRestoreRecovery", value: { schema: "paperclip.workspace-restore-recovery.v1" } },
    { key: "systemRecovery", value: { state: "pending" } },
  ] as const;

  it.each(protectedRecoveryEvidence)(
    "does not coalesce duplicate holds from a source with $key evidence",
    async ({ key, value }) => {
      const { action, siblings, body } = await seedDuplicateReconciliationHolds();
      const [source] = await db.update(issueRecoveryActions).set({
        evidence: { ...action.evidence, [key]: value },
      }).where(eq(issueRecoveryActions.id, action.id)).returning();
      await db.transaction(async (tx) => {
        await tx.select().from(issues).where(eq(issues.id, action.sourceIssueId)).for("update");
        await markExecutionReconciliation(tx as unknown as typeof db, source!, body.executionReconciliation, "operator");
      });
      for (const sibling of siblings) {
        const [after] = await db.select().from(issueRecoveryActions)
          .where(eq(issueRecoveryActions.id, sibling.id));
        expect(after).toEqual(sibling);
      }
    },
  );

  it.each(protectedRecoveryEvidence)(
    "preserves sibling $key evidence when reconciling ordinary duplicate holds",
    async ({ key, value }) => {
      const { sourceIssueId, siblings, body, action } = await seedDuplicateReconciliationHolds();
      const [protectedSibling] = await db.update(issueRecoveryActions).set({
        evidence: { ...siblings[0]!.evidence, [key]: value },
      }).where(eq(issueRecoveryActions.id, siblings[0]!.id)).returning();
      await request(createApp()).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send(body).expect(200);
      const [after] = await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, protectedSibling!.id));
      expect(after).toEqual(protectedSibling);
      const [ordinarySibling] = await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, siblings[1]!.id));
      expect(ordinarySibling!.evidence).toMatchObject({
        continuationDelivery: "invalidated", coalescedIntoRecoveryActionId: action.id,
      });
    },
  );

  it("preserves an already reconciled sibling when reconciling ordinary duplicate holds", async () => {
    const { sourceIssueId, siblings, body, action } = await seedDuplicateReconciliationHolds();
    const [reconciledSibling] = await db.update(issueRecoveryActions).set({
      evidence: {
        ...siblings[0]!.evidence,
        executionReconciliation: { ...body.executionReconciliation, actorId: "previous-operator" },
        continuationDelivery: "pending",
      },
    }).where(eq(issueRecoveryActions.id, siblings[0]!.id)).returning();
    await request(createApp()).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send(body).expect(200);
    const [after] = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, reconciledSibling!.id));
    expect(after).toEqual(reconciledSibling);
    const [ordinarySibling] = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, siblings[1]!.id));
    expect(ordinarySibling!.evidence).toMatchObject({
      continuationDelivery: "invalidated", coalescedIntoRecoveryActionId: action.id,
    });
  });

  it("records retained workspace repair without coalescing holds or requesting a continuation", async () => {
    const { action, siblings, body } = await seedDuplicateReconciliationHolds();
    const [source] = await db.update(issueRecoveryActions).set({
      evidence: {
        ...action.evidence,
        workspaceRestoreFailure: "restore_failed",
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [] },
      },
    }).where(eq(issueRecoveryActions.id, action.id)).returning();
    await db.transaction(async (tx) => {
      await tx.select().from(issues).where(eq(issues.id, action.sourceIssueId)).for("update");
      await markExecutionReconciliation(tx as unknown as typeof db, source!, {
        ...body.executionReconciliation,
        workspaceRepairEvidence: "Recovered the retained workspace files and verified the saved manifest.",
      }, "operator", undefined, { workspaceRepairOnly: true });
    });
    const [repaired] = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, source!.id));
    expect(repaired!.evidence).toMatchObject({
      executionReconciliation: { runId: body.executionReconciliation.runId },
      continuationDelivery: "not_requested",
    });
    for (const sibling of siblings) {
      const [after] = await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, sibling.id));
      expect(after).toEqual(sibling);
    }
    const wake = vi.fn(async () => null);
    await deliverReconciledExecutions(db, wake);
    expect(wake).not.toHaveBeenCalled();
  });

  it("delivers a reconciled execution once across concurrent sweeps without a deferred duplicate", async () => {
    const { action, heartbeat } = await seedReconciledDelivery();
    let entered = 0;
    let release!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      release = resolve;
    });
    const wake: typeof heartbeat.wakeup = async (...args) => {
      entered += 1;
      if (entered === 2) release();
      await bothEntered;
      return heartbeat.wakeup(...args);
    };
    await Promise.all([
      deliverReconciledExecutions(db, wake),
      deliverReconciledExecutions(db, wake),
    ]);
    const wakes = await db
      .select()
      .from(agentWakeupRequests)
      .where(
        eq(
          agentWakeupRequests.idempotencyKey,
          `execution-reconciliation:${action.id}`,
        ),
      );
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ status: "queued" });
    const [receipt] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(receipt!.evidence).toMatchObject({
      continuationDelivery: "delivered",
      continuationRunId: wakes[0]!.runId,
    });
  });

  it("pairs the reconciled continuation run's issueId with the recovery action's source issue", async () => {
    const { action, heartbeat, companyId, sourceIssueId } =
      await seedReconciledDelivery();
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const [wake] = await db
      .select()
      .from(agentWakeupRequests)
      .where(
        eq(
          agentWakeupRequests.idempotencyKey,
          `execution-reconciliation:${action.id}`,
        ),
      );
    expect(wake?.runId).toBeTruthy();
    const [run] = await db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.id, wake!.runId!),
        ),
      );
    // latestRecoveryActionRun filters on issueId = action.sourceIssueId.
    expect(run?.contextSnapshot).toMatchObject({
      issueId: sourceIssueId,
      recoveryActionId: action.id,
    });
  });

  it("reconciles a lost wake acknowledgement after the exact successor has already finished", async () => {
    const { action, heartbeat, companyId, previousRunId } =
      await seedReconciledDelivery();
    let successorId: string | undefined;
    await deliverReconciledExecutions(db, async (...args) => {
      const run = await heartbeat.wakeup(...args);
      expect(run).not.toBeNull();
      successorId = run!.id;
      expect(run!.retryOfRunId).toBe(previousRunId);
      throw new Error("fixture lost post-commit wake acknowledgement");
    });
    expect(successorId).toBeDefined();
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, successorId!));
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const wakes = await db
      .select()
      .from(agentWakeupRequests)
      .where(
        eq(
          agentWakeupRequests.idempotencyKey,
          `execution-reconciliation:${action.id}`,
        ),
      );
    expect(wakes).toHaveLength(1);
    const [successor] = await db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.id, successorId!),
        ),
      );
    expect(successor).toMatchObject({
      status: "succeeded",
      retryOfRunId: previousRunId,
    });
    const [receipt] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(receipt!.evidence).toMatchObject({
      continuationDelivery: "delivered",
      continuationRunId: successorId,
    });
  });

  it.each(["owner", "status", "decision"] as const)(
    "rechecks the current reconciliation %s after the sweep read",
    async (changed) => {
      const { action, heartbeat, sourceIssueId, managerId } =
        await seedReconciledDelivery();
      await deliverReconciledExecutions(db, async (...args) => {
        if (changed === "owner")
          await db
            .update(issues)
            .set({ assigneeAgentId: managerId })
            .where(eq(issues.id, sourceIssueId));
        if (changed === "status")
          await db
            .update(issues)
            .set({ status: "done" })
            .where(eq(issues.id, sourceIssueId));
        if (changed === "decision")
          await db
            .update(issueRecoveryActions)
            .set({
              evidence: {
                ...action.evidence,
                executionReconciliation: {
                  ...(action.evidence.executionReconciliation as object),
                  runId: randomUUID(),
                },
              },
            })
            .where(eq(issueRecoveryActions.id, action.id));
        return heartbeat.wakeup(...args);
      });
      expect(
        await db
          .select()
          .from(agentWakeupRequests)
          .where(
            eq(
              agentWakeupRequests.idempotencyKey,
              `execution-reconciliation:${action.id}`,
            ),
          ),
      ).toHaveLength(0);
      const [receipt] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, action.id));
      expect(receipt!.evidence.continuationDelivery).toBe("pending");
    },
  );

  it("reports a reconciled continuation with an unrunnable workspace once instead of retrying every sweep", async () => {
    const { action, companyId, coderId, heartbeat, sourceIssueId } = await seedReconciledDelivery();
    const [coalesced] = await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId,
      kind: "active_run_watchdog",
      status: "resolved",
      outcome: "restored",
      ownerType: "board",
      returnOwnerAgentId: coderId,
      cause: "uncertain_external_action",
      fingerprint: `coalesced:${action.id}`,
      nextAction: "Follow primary continuation.",
      evidence: {
        continuationDelivery: "coalesced",
        coalescedIntoRecoveryActionId: action.id,
      },
    }).returning();
    await db.update(issues).set({
      projectId: null,
      executionWorkspaceId: null,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } },
    }).where(eq(issues.id, sourceIssueId));
    const settings = instanceSettingsService(db);
    const prior = (await settings.getExperimental()).enableIsolatedWorkspaces;
    await settings.updateExperimental({ enableIsolatedWorkspaces: true });
    try {
      for (let sweep = 0; sweep < 3; sweep += 1)
        await deliverReconciledExecutions(db, heartbeat.wakeup);
    } finally {
      await settings.updateExperimental({ enableIsolatedWorkspaces: prior });
    }
    const comments = await db.select({ body: issueComments.body }).from(issueComments)
      .where(eq(issueComments.issueId, sourceIssueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("before dispatch because its workspace settings are not runnable");
    expect(await db.select().from(activityLog).where(and(
      eq(activityLog.entityId, sourceIssueId),
      eq(activityLog.action, "issue.workspace_preflight_blocked"),
    ))).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests).where(
      eq(agentWakeupRequests.idempotencyKey, `execution-reconciliation:${action.id}`),
    )).toHaveLength(1);
    const [task] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, sourceIssueId));
    expect(task!.status).toBe("blocked");
    const [receipt] = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(receipt!.evidence).toMatchObject({
      continuationDelivery: "invalidated",
      continuationInvalidatedReason: "workspace_worktree_requires_project",
    });
    const [settledCoalesced] = await db.select().from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, coalesced!.id));
    expect(settledCoalesced!.evidence.continuationDelivery).toBe("invalidated");
  });

  it("keeps reconciliation pending behind unrelated issue work without creating a second deferred outbox", async () => {
    const { action, heartbeat, sourceIssueId, companyId, coderId } =
      await seedReconciledDelivery();
    const occupiedRunId = randomUUID();
    await seedHeartbeatRun({
      companyId,
      agentId: coderId,
      runId: occupiedRunId,
      issueId: sourceIssueId,
      status: "queued",
    });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    expect(
      await db
        .select()
        .from(agentWakeupRequests)
        .where(
          eq(
            agentWakeupRequests.idempotencyKey,
            `execution-reconciliation:${action.id}`,
          ),
        ),
    ).toHaveLength(0);
    const [occupied] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, occupiedRunId));
    expect(occupied!.contextSnapshot).toEqual({ issueId: sourceIssueId });
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, occupiedRunId));
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const wakes = await db
      .select()
      .from(agentWakeupRequests)
      .where(
        eq(
          agentWakeupRequests.idempotencyKey,
          `execution-reconciliation:${action.id}`,
        ),
      );
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.runId).not.toBe(occupiedRunId);
  });

  it("does not overwrite a newer reconciliation decision after a prior wake commits", async () => {
    const { action, heartbeat } = await seedReconciledDelivery();
    const newerEvidence = {
      ...action.evidence,
      continuationDelivery: "invalidated",
      operatorNote: "Do not continue after new evidence.",
    };
    await deliverReconciledExecutions(db, async (...args) => {
      const run = await heartbeat.wakeup(...args);
      expect(run).not.toBeNull();
      await db
        .update(issueRecoveryActions)
        .set({ evidence: newerEvidence })
        .where(eq(issueRecoveryActions.id, action.id));
      return run;
    });
    const [receipt] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(receipt!.evidence).toEqual(newerEvidence);
  });

  it("resolves an active recovery action and removes it from active projections", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Operator confirmed the source issue is complete.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "done",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "owner_completed",
      resolutionNote: "Operator confirmed the source issue is complete.",
    });
    expect(resolved.body.recoveryAction.resolvedAt).toBeTruthy();
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
    expect(
      await db
        .select()
        .from(issueInboxArchives)
        .where(eq(issueInboxArchives.issueId, sourceIssueId)),
    ).toHaveLength(1);

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toBeNull();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.map((row) => row.action)).toEqual(
      expect.arrayContaining(["issue.updated", "issue.recovery_action_resolved"]),
    );
  });

  // T27 (SUP-14905): the recovery-resolve guard ran on the wrong side of the
  // execution-policy transition, so a bounced `changes_requested` card (no
  // pending participant yet) was refused at in_review even though the
  // transition re-pends the review and installs a participant microseconds
  // later. These pin the ordering so the lane is reachable without a prior
  // PATCH.
  it("resolves a changes_requested card to in_review without a prior PATCH (T27 / SUP-14905)", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    // A distinct reviewer so the review stage re-pends to a real participant.
    const qaId = randomUUID();
    await db.insert(agents).values({
      id: qaId,
      companyId,
      name: "QA",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const reviewStageId = randomUUID();
    // A bounced review: status is in_progress, execution state is
    // changes_requested, and no other review path is present (no human
    // assignee, no scheduled monitor, no pending interactions, no approvals).
    await db.update(issues).set({
      status: "in_progress",
      assigneeAgentId: coderId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [
          {
            id: reviewStageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ type: "agent", agentId: qaId }],
          },
        ],
      },
      executionState: {
        status: "changes_requested",
        currentStageId: reviewStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaId },
        returnAssignee: { type: "agent", agentId: coderId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: "changes_requested",
      },
    }).where(eq(issues.id, sourceIssueId));

    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:t27",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp();

    // Before the fix this 422'd with missing: "review_path". The transition now
    // runs first and installs the pending participant the guard checks.
    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "in_review",
        resolutionNote: "Restore the review lane.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({ id: sourceIssueId, status: "in_review" });
    expect(resolved.body.issue.executionState).toMatchObject({
      status: "pending",
      currentStageId: reviewStageId,
      currentParticipant: { type: "agent", agentId: qaId },
    });
    expect(resolved.body.recoveryAction).toMatchObject({ status: "resolved" });
  });

  // SUP-16684: a `restored` resolution that lands a non-terminal card on an
  // already-armed execution stage used to mint no wake at all, and the durable
  // no-replay hold left behind by execution-recovery-resolution.ts:472 kept
  // re-killing any later dispatch with "Automatic recovery stopped". Reproduce
  // the SUP-16430 shape and pin the participant wake plus the cleared hold.
  async function seedEscalatedArmedReview(input: {
    companyId: string;
    sourceIssueId: string;
    coderId: string;
    managerId: string;
    status?: string;
  }) {
    const qaId = randomUUID();
    await db.insert(agents).values({
      id: qaId,
      companyId: input.companyId,
      name: "QA",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const reviewStageId = randomUUID();
    await db.update(issues).set({
      status: input.status ?? "blocked",
      assigneeAgentId: input.coderId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: reviewStageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ type: "agent", agentId: qaId }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: reviewStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaId },
        returnAssignee: { type: "agent", agentId: input.coderId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, input.sourceIssueId));

    const runId = randomUUID();
    await seedHeartbeatRun({
      companyId: input.companyId,
      agentId: input.coderId,
      runId,
      issueId: input.sourceIssueId,
      status: "failed",
    });
    const actionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId: input.companyId,
      sourceIssueId: input.sourceIssueId,
      recoveryIssueId: null,
      kind: "stranded_assigned_issue",
      status: "escalated",
      ownerType: "board",
      ownerAgentId: null,
      ownerUserId: null,
      previousOwnerAgentId: input.managerId,
      returnOwnerAgentId: input.coderId,
      cause: "uncertain_provider_action",
      fingerprint: "recovery:sup-16684",
      evidence: {
        runId,
        automaticRecovery: {
          policy: "preserve_without_replay_v1",
          runId,
          replay: "blocked",
          actionOutcome: "unknown",
        },
      },
      nextAction:
        "Automatic recovery stopped. Recorded work is preserved; actions with unverified outcomes will not be repeated.",
      wakePolicy: null,
      monitorPolicy: null,
      attemptCount: 5,
      maxAttempts: 5,
      timeoutAt: null,
      lastAttemptAt: new Date("2026-09-17T17:50:15.000Z"),
      outcome: null,
      resolutionNote: null,
      resolvedAt: null,
    });
    return { qaId, reviewStageId, runId, actionId };
  }

  it("wakes the restored review participant and clears the no-replay hold (SUP-16684)", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const { qaId, reviewStageId, actionId } = await seedEscalatedArmedReview({
      companyId,
      sourceIssueId,
      coderId,
      managerId,
    });
    // The fixture really armed the durable hold the stop leaves behind.
    expect(await getExecutionBlocker(db, companyId, sourceIssueId)).toMatchObject({
      recoveryActionId: actionId,
      cause: "uncertain_provider_action",
    });

    const executionStageWakeupEnqueue = vi.fn(async () => ({ id: randomUUID() } as never));
    const app = createApp(
      { type: "board", source: "local_implicit", userId: "board-user" },
      { executionStageWakeupEnqueue },
    );

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId,
        outcome: "restored",
        sourceIssueStatus: "in_review",
        resolutionNote: "Restoring to in_review to re-pend that stage.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "in_review",
      executionState: {
        status: "pending",
        currentStageId: reviewStageId,
        currentParticipant: { type: "agent", agentId: qaId },
      },
    });
    // Exactly one wake, for the armed stage's current participant.
    expect(executionStageWakeupEnqueue).toHaveBeenCalledTimes(1);
    expect(executionStageWakeupEnqueue).toHaveBeenCalledWith(
      qaId,
      expect.objectContaining({
        reason: "execution_review_requested",
        requestedByActorType: "user",
        idempotencyKey: `recovery-restored-stage-wake:${actionId}`,
        payload: expect.objectContaining({ issueId: sourceIssueId }),
      }),
    );
    // The hold is cleared, so a later dispatch admits the wake instead of
    // deferring it as "Automatic recovery stopped".
    expect(await getExecutionBlocker(db, companyId, sourceIssueId)).toBeNull();
    const [persisted] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, actionId));
    expect(persisted?.status).toBe("resolved");
    expect(persisted?.evidence).toMatchObject({
      automaticRecovery: { replay: "restored" },
    });
  });

  it("mints no stage wake when a restored resolution lands the issue terminal (SUP-16684)", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const { actionId } = await seedEscalatedArmedReview({
      companyId,
      sourceIssueId,
      coderId,
      managerId,
    });
    // SUP-21910: the recovery done door now runs the shared done-transition
    // guard. Backfill a durable approved decision for the seeded review stage
    // (the SUP-14912 recovered-approval shape) so the ladder is satisfied, and
    // let the resolve body below waive the no-deliverable head check.
    const [seededIssue] = await db
      .select({ executionPolicy: issues.executionPolicy })
      .from(issues)
      .where(eq(issues.id, sourceIssueId));
    const seededStageId = (
      (seededIssue?.executionPolicy as { stages?: Array<{ id: string }> } | null)
        ?.stages ?? []
    )[0]?.id;
    const { issueExecutionDecisions } = await import("@paperclipai/db");
    await db.insert(issueExecutionDecisions).values({
      companyId,
      issueId: sourceIssueId,
      stageId: seededStageId!,
      stageType: "review",
      actorAgentId: managerId,
      outcome: "approved",
      body: "Approved earlier; the run failed after approval.",
      createdAt: new Date(),
      deliveredHeadSha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19",
    });
    // SUP-24233: the card has review history, so it records the delivery
    // branch whose live head the approval was made on.
    const deliveryProjectId = randomUUID();
    const deliveryWorkspaceId = randomUUID();
    const deliveryNow = new Date();
    await db.insert(projects).values({
      id: deliveryProjectId,
      companyId,
      name: "Delivery Fixture Project",
      status: "active",
      createdAt: deliveryNow,
      updatedAt: deliveryNow,
    });
    await db.insert(executionWorkspaces).values({
      id: deliveryWorkspaceId,
      companyId,
      projectId: deliveryProjectId,
      projectWorkspaceId: null,
      sourceIssueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "delivery-fixture-ws",
      status: "active",
      cwd: "/tmp/test",
      repoUrl: "https://github.com/TEA-Core/paperclip",
      baseRef: "fold/tea-patches-v2026.722.0",
      branchName: "delivery-fixture-ws",
      providerType: "git_worktree",
      providerRef: "/tmp/test",
      lastUsedAt: deliveryNow,
      openedAt: deliveryNow,
      createdAt: deliveryNow,
      updatedAt: deliveryNow,
    });
    await db
      .update(issues)
      .set({ projectId: deliveryProjectId, executionWorkspaceId: deliveryWorkspaceId })
      .where(eq(issues.id, sourceIssueId));
    const executionStageWakeupEnqueue = vi.fn(async () => ({ id: randomUUID() } as never));
    const app = createApp(
      { type: "board", source: "local_implicit", userId: "board-user" },
      { executionStageWakeupEnqueue },
    );

    tier2GuardMock.enabled = true;
    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Operator confirmed the source issue is complete.",
        // SUP-21910: the recovery done door now runs the shared done-transition
        // guard. This seeded card has no deliverable head, so a board restore
        // uses the same sanctioned override the PATCH close door accepts.
        doneTransitionOverride: {
          disposition: "upstream-equivalent-fix-no-deliverable-head",
          reason: "Operator-confirmed completion with no deliverable head.",
        },
      });
    tier2GuardMock.enabled = false;

    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.issue).toMatchObject({ id: sourceIssueId, status: "done" });
    expect(executionStageWakeupEnqueue).not.toHaveBeenCalled();
  });

  it("mints no stage wake when a restored resolution lands no armed stage (SUP-16684)", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    // Already todo with the same assignee: the generic todo handback wake is a
    // no-op, and there is no execution stage to arm.
    await db
      .update(issues)
      .set({ status: "todo", executionState: null })
      .where(eq(issues.id, sourceIssueId));
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:sup-16684-no-stage",
      evidence: { sourceRunId: randomUUID() },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const executionStageWakeupEnqueue = vi.fn(async () => ({ id: randomUUID() } as never));
    const recoveryActionEnqueueWakeup = vi.fn(async () => ({ id: randomUUID() } as never));
    const app = createApp(
      { type: "board", source: "local_implicit", userId: "board-user" },
      { executionStageWakeupEnqueue, recoveryActionEnqueueWakeup },
    );

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Restore the card to todo.",
      })
      .expect(200);

    expect(executionStageWakeupEnqueue).not.toHaveBeenCalled();
    expect(recoveryActionEnqueueWakeup).not.toHaveBeenCalled();
  });

  it("does not mint a second stage wake when the same restore is resolved twice (SUP-16684)", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    const { actionId } = await seedEscalatedArmedReview({
      companyId,
      sourceIssueId,
      coderId,
      managerId,
    });
    const executionStageWakeupEnqueue = vi.fn(async () => ({ id: randomUUID() } as never));
    const app = createApp(
      { type: "board", source: "local_implicit", userId: "board-user" },
      { executionStageWakeupEnqueue },
    );
    const body = {
      actionId,
      outcome: "restored" as const,
      sourceIssueStatus: "in_review" as const,
      resolutionNote: "Restoring to in_review to re-pend that stage.",
    };

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send(body)
      .expect(200);
    // A replay of the same resolution returns the settled action and mints nothing.
    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send(body)
      .expect(200);

    expect(executionStageWakeupEnqueue).toHaveBeenCalledTimes(1);
  });

  it("still refuses an in_review resolve with no review policy and no review path (T27 / SUP-14905)", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:t27-no-policy",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp();

    const rejected = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "in_review",
        resolutionNote: "No review path available.",
      })
      .expect(422);

    expect(rejected.body.error).toContain("invalid_issue_disposition");
    expect(rejected.body.details).toMatchObject({
      code: "invalid_issue_disposition",
      missing: "review_path",
    });
    const [issue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(issue.status).toBe("in_progress");
  });

  it("lets a board declare a live (todo) card a false positive without force-closing it", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    // A live card: the alert fired while the work is legitimately still open.
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:false-positive-live",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp(); // default board actor

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "false_positive",
        sourceIssueStatus: "todo",
        resolutionNote: "Board declared the alert a false positive.",
      })
      .expect(200);

    // The verdict is recorded as a resolved false positive...
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "false_positive",
    });
    // ...and the live card is left at todo (not force-closed), assignee intact.
    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "todo",
      assigneeAgentId: coderId,
      activeRecoveryAction: null,
    });
    const [live] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(live).toMatchObject({ status: "todo", assigneeAgentId: coderId });
  });

  it.each(["in_progress", "backlog"] as const)(
    "lets a board declare a %s card a false positive without changing its status",
    async (sourceIssueStatus) => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      await db.update(issues).set({ status: sourceIssueStatus }).where(eq(issues.id, sourceIssueId));
      const action = await issueRecoveryActionService(db).upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "missing_disposition",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "successful_run_missing_issue_disposition",
        fingerprint: `missing-disposition:false-positive-${sourceIssueStatus}`,
        evidence: { sourceRunId: "run-1" },
        nextAction: "Choose a valid issue disposition.",
        wakePolicy: { type: "wake_owner" },
      });
      const app = createApp();

      const resolved = await request(app)
        .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send({
          actionId: action.id,
          outcome: "false_positive",
          sourceIssueStatus,
          resolutionNote: "Board declared the alert a false positive.",
        })
        .expect(200);

      expect(resolved.body.recoveryAction).toMatchObject({
        id: action.id,
        status: "resolved",
        outcome: "false_positive",
      });
      expect(resolved.body.issue).toMatchObject({
        id: sourceIssueId,
        status: sourceIssueStatus,
        activeRecoveryAction: null,
      });
      const [persistedIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(persistedIssue?.status).toBe(sourceIssueStatus);
    },
  );

  it("still refuses an agent actor resolving a recovery action as false_positive or cancelled (board-only gate unchanged)", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:board-gate",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    // Hand the source issue to the board so the assignee clause of
    // assertRecoveryActionAuthority cannot fire; the agent gets through only as the
    // recovery action's owner and must still be refused by assertBoard for these
    // board-only outcomes.
    await db
      .update(issues)
      .set({ assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));

    for (const outcome of ["false_positive", "cancelled"] as const) {
      const runId = randomUUID();
      const app = createApp({ type: "agent", agentId: managerId, companyId, runId, source: "agent_jwt" });
      await seedHeartbeatRun({ companyId, agentId: managerId, runId, issueId: sourceIssueId });

      const rejected = await request(app)
        .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
        .send({
          actionId: action.id,
          outcome,
          sourceIssueStatus: "todo",
          resolutionNote: "Board declared the alert a false positive.",
        })
        .expect(403);
      // Distinct from a generic mutation denial: this is the board-only gate itself.
      expect(rejected.body.error).toBe("User access required");
    }

    // Both attempts were refused, so the active action and its live status are untouched.
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({
      id: action.id,
      status: "active",
    });
    const [live] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(live?.status).toBe("todo");
  });

  it("refuses an agent resolving a board-owned close_arm_failed action as owner_completed", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "close_arm_failed",
      ownerType: "board",
      ownerAgentId: null,
      ownerUserId: null,
      supersedeOnIdentityChange: true,
      cause: "failed: GitHub returned 502",
      fingerprint: "close_arm_failed:board-only",
      evidence: { outcomeKind: "failed", outcomeMessage: "failed: GitHub returned 502" },
      nextAction: "Inspect the merge-arming failure.",
      wakePolicy: null,
      maxAttempts: 5,
    });
    // Give the agent the strongest generic authority available: assignee and
    // recovery owner. Board-owned close_arm_failed resolution must still refuse.
    await db.update(issues).set({ assigneeAgentId: managerId }).where(eq(issues.id, sourceIssueId));
    await db.update(issueRecoveryActions).set({ ownerType: "agent", ownerAgentId: managerId }).where(eq(issueRecoveryActions.id, action.id));
    const reloaded = await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId);
    expect(reloaded).toMatchObject({ ownerType: "agent", ownerAgentId: managerId, kind: "close_arm_failed" });

    const runId = randomUUID();
    const app = createApp(
      { type: "agent", agentId: managerId, companyId, runId, source: "agent_jwt" },
      {
        recoveryActionEnqueueWakeup: vi.fn(async () => null) as any,
      },
    );
    await seedHeartbeatRun({ companyId, agentId: managerId, runId, issueId: sourceIssueId });

    const rejected = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Agent claims the merge landed.",
      })
      .expect(403);

    expect(rejected.body.error).toContain("Board access required");
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({
      id: action.id,
      status: "active",
    });
  });

  it("wakes dependents blocked on the source issue when recovery resolution closes it", async () => {
    const { companyId, managerId, coderId, sourceIssueId, prefix } = await seedCompany();
    const dependentIssueId = randomUUID();
    // The dependent re-blocked (generation 2) after a completed canonical wake
    // that was requested in its earlier generation; that wake must not
    // suppress the cascade for the current generation.
    const generationTwoAt = new Date(Date.now() - 60 * 60 * 1000);
    await db.insert(issues).values({
      id: dependentIssueId,
      companyId,
      title: "Dependent work",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: coderId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
      blockedTransitionAt: generationTwoAt,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: sourceIssueId,
      relatedIssueId: dependentIssueId,
      type: "blocks",
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId: coderId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      status: "completed",
      idempotencyKey: buildIssueBlockersResolvedWakeStateKey({
        dependentIssueId,
        blockerIssueIds: [sourceIssueId],
      }),
      requestedAt: new Date(generationTwoAt.getTime() - 60 * 60 * 1000),
      updatedAt: new Date(generationTwoAt.getTime() + 30 * 60 * 1000),
    });
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:dependent-cascade",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    // Hand the source issue to the board so the assignee clause of
    // assertRecoveryActionAuthority cannot fire: managerId gets through only as the
    // recovery action's owner. A board caller proves nothing about owner authority.
    await db
      .update(issues)
      .set({ assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const wakeCalls: Array<{ agentId: string; wakeup: any }> = [];
    const runId = randomUUID();
    const app = createApp(
      { type: "agent", agentId: managerId, companyId, runId, source: "agent_jwt" },
      {
        recoveryActionEnqueueWakeup: (async (agentId: string, wakeup: any) => {
          wakeCalls.push({ agentId, wakeup });
          return null;
        }) as any,
      },
    );
    await seedHeartbeatRun({ companyId, agentId: managerId, runId, issueId: sourceIssueId });
    // SUP-21902: synthetic repo binding + recorded delivery merge commit so
    // the recovery door's Tier 2 close can verify its probe head against this
    // delivery's recorded merge commit (no live branch-tip fallback).
    const tier2ProjectId = randomUUID();
    const tier2WorkspaceId = randomUUID();
    const tier2Now = new Date();
    await db.insert(projects).values({
      id: tier2ProjectId,
      companyId,
      name: "Tier 2 Fixture Project",
      status: "active",
      createdAt: tier2Now,
      updatedAt: tier2Now,
    });
    await db.insert(executionWorkspaces).values({
      id: tier2WorkspaceId,
      companyId,
      projectId: tier2ProjectId,
      projectWorkspaceId: null,
      sourceIssueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "tier2-fixture-ws",
      status: "active",
      cwd: "/tmp/test",
      repoUrl: "https://github.com/TEA-Core/paperclip",
      baseRef: "fold/tea-patches-v2026.722.0",
      branchName: "tier2-fixture-ws",
      providerType: "git_worktree",
      providerRef: "/tmp/test",
      lastUsedAt: tier2Now,
      openedAt: tier2Now,
      createdAt: tier2Now,
      updatedAt: tier2Now,
    });
    await db.insert(issueWorkProducts).values({
      companyId,
      issueId: sourceIssueId,
      type: "pull_request",
      provider: "github",
      externalId: "TEA-Core/paperclip#404",
      title: "PR #404 TEA-Core/paperclip",
      url: "https://github.com/TEA-Core/paperclip/pull/404",
      status: "merged",
      reviewState: "none",
      isPrimary: true,
      healthStatus: "unknown",
      metadata: {
        prNumber: 404,
        repository: "TEA-Core/paperclip",
        mergedAt: "2026-08-29T00:11:06Z",
        mergeCommitSha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19",
      },
    });
    await db
      .update(issues)
      .set({ projectId: tier2ProjectId, executionWorkspaceId: tier2WorkspaceId })
      .where(eq(issues.id, sourceIssueId));

    tier2GuardMock.enabled = true;
    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        // SUP-21910: an agent landing a card on `done` through the recovery
        // door must carry a done-tier declaration, exactly like PATCH.
        resolutionNote:
          "Owner confirmed the source issue is complete.\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probed the delivered branch head; tests and lint pass on it.",
      })
      .expect(200);
    tier2GuardMock.enabled = false;

    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "owner_completed",
      resolutionNote:
        "Owner confirmed the source issue is complete.\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probed the delivered branch head; tests and lint pass on it.",
    });

    const dependencyWakes = wakeCalls.filter(
      (call) => call.wakeup?.reason === "issue_blockers_resolved",
    );
    expect(dependencyWakes).toHaveLength(1);
    expect(dependencyWakes[0]!.agentId).toBe(coderId);
    expect(dependencyWakes[0]!.wakeup).toMatchObject({
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      // Upstream re-keyed this wake as
      // `issue_blockers_resolved:state:<dependent>:<generation>:<hash>`; the
      // dependent id is the stable part, and this test is about the cascade
      // firing once, not about the key's exact shape.
      idempotencyKey: expect.stringContaining(`issue_blockers_resolved:state:${dependentIssueId}:`),
      requestedByActorType: "agent",
      requestedByActorId: managerId,
      payload: {
        issueId: dependentIssueId,
        resolvedBlockerIssueId: sourceIssueId,
        mutation: "recovery_action_resolution",
      },
      contextSnapshot: {
        issueId: dependentIssueId,
        taskId: dependentIssueId,
        wakeReason: "issue_blockers_resolved",
        source: "issue.blockers_resolved",
        resolvedBlockerIssueId: sourceIssueId,
      },
    });

    // The audit trail is part of the cascade contract, not a nice-to-have: without
    // it the recovery path is indistinguishable from a wake that never fired.
    const wakeAudits = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.action, "issue.blockers_resolved_wake_emitted"),
        ),
      );
    expect(wakeAudits).toHaveLength(1);
    expect(wakeAudits[0]).toMatchObject({
      entityType: "issue",
      entityId: dependentIssueId,
      agentId: coderId,
      details: {
        source: "issue.blockers_resolved",
        // Upstream re-keyed this wake as
      // `issue_blockers_resolved:state:<dependent>:<generation>:<hash>`; the
      // dependent id is the stable part, and this test is about the cascade
      // firing once, not about the key's exact shape.
      idempotencyKey: expect.stringContaining(`issue_blockers_resolved:state:${dependentIssueId}:`),
        resolvedBlockerIssueId: sourceIssueId,
      },
    });
  });

  it("audits a blocker-resolution wake deferred behind an active dependent execution", async () => {
    const { companyId, managerId, coderId, sourceIssueId, prefix } = await seedCompany();
    const dependentIssueId = randomUUID();
    const activeRunId = randomUUID();
    const now = new Date();
    await db.insert(heartbeatRuns).values({
      id: activeRunId,
      companyId,
      agentId: managerId,
      invocationSource: "manual",
      status: "running",
      startedAt: now,
      contextSnapshot: { issueId: dependentIssueId },
    });
    await db.insert(issues).values({
      id: dependentIssueId,
      companyId,
      title: "Blocked dependent changing hands",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: coderId,
      executionRunId: activeRunId,
      executionAgentNameKey: "cto",
      executionLockedAt: now,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: sourceIssueId,
      relatedIssueId: dependentIssueId,
      type: "blocks",
    });
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:deferred-dependent-cascade",
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });

    const response = await request(createApp())
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Board verified the source issue is complete.",
      })
      .expect(200);
    expect(response.body.issue.status).toBe("done");

    const deferred = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.agentId, coderId),
      sql`${agentWakeupRequests.payload}->>'issueId' = ${dependentIssueId}`,
    ));
    expect(deferred).toMatchObject([{
      status: "deferred_issue_execution",
      runId: null,
      idempotencyKey: expect.stringContaining(`issue_blockers_resolved:state:${dependentIssueId}:`),
    }]);

    const wakeAudits = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityId, dependentIssueId),
      eq(activityLog.action, "issue.blockers_resolved_wake_emitted"),
    ));
    expect(wakeAudits).toMatchObject([{
      agentId: coderId,
      actorId: "issue_recovery_action_resolution",
      details: { wakeupRunId: null, idempotencyKey: deferred[0]!.idempotencyKey },
    }]);
  });

  it("refuses the dependent cascade to an agent that owns neither the issue nor the recovery action", async () => {
    const { companyId, managerId, coderId, sourceIssueId, prefix } = await seedCompany();
    const dependentIssueId = randomUUID();
    await db.insert(issues).values({
      id: dependentIssueId,
      companyId,
      title: "Dependent work",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: coderId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: sourceIssueId,
      relatedIssueId: dependentIssueId,
      type: "blocks",
    });
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:dependent-cascade-unauthorized",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    await db
      .update(issues)
      .set({ assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const wakeCalls: Array<{ agentId: string; wakeup: any }> = [];
    const app = createApp(
      { type: "agent", agentId: coderId, companyId, runId: randomUUID(), source: "agent_jwt" },
      {
        recoveryActionEnqueueWakeup: (async (agentId: string, wakeup: any) => {
          wakeCalls.push({ agentId, wakeup });
          return null;
        }) as any,
      },
    );

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Not my action to resolve.",
      })
      .expect(403);

    expect(wakeCalls).toHaveLength(0);
    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("in_progress");
  });

  it.each(["ask_user_questions", "request_confirmation"] as const)("does not retry past a new pending %s", async (kind) => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked", assigneeAgentId: coderId }).where(eq(issues.id, sourceIssueId));
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId, kind: "deliberate_wait_without_target", ownerType: "board",
      returnOwnerAgentId: coderId, cause: "deliberate_wait_without_target", fingerprint: "disposition:pending-interaction",
      nextAction: "Review the outcome.", wakePolicy: { type: "board_escalation" },
    });
    const [interaction] = await db.insert(issueThreadInteractions).values({
      companyId, issueId: sourceIssueId, kind, status: "pending", createdByAgentId: coderId,
      payload: kind === "request_confirmation"
        ? { version: 1, prompt: "Confirm the next step." }
        : { version: 1, questions: [{ id: "next", prompt: "Which step?", selectionMode: "single", options: [{ id: "a", label: "A" }] }] },
    }).returning();
    const wake = vi.fn(async () => null);
    const app = createApp(undefined, { recoveryActionEnqueueWakeup: wake });
    const body = { actionId: action.id, outcome: "restored", sourceIssueStatus: "todo" };
    const denied = await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(409);
    expect(denied.body.details?.code).toBe("disposition_recovery_interaction_pending");
    expect(wake).not.toHaveBeenCalled();
    expect(await db.select().from(issues).where(eq(issues.id, sourceIssueId))).toEqual([
      expect.objectContaining({ status: "blocked", assigneeAgentId: coderId }),
    ]);
    expect(await issueRecoveryActionService(db).getActiveForIssue(companyId, sourceIssueId)).toMatchObject({ id: action.id });
    expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interaction!.id))).toEqual([
      expect.objectContaining({ status: "pending" }),
    ]);
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, sourceIssueId))).toHaveLength(0);
    // A settled interaction must not leave a permanent retry veto.
    await db.update(issueThreadInteractions).set({ status: "resolved", resolvedAt: new Date() }).where(eq(issueThreadInteractions.id, interaction!.id));
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("retries an exhausted disposition action once, preserving the owner and audit trail", async () => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked", assigneeAgentId: coderId }).where(eq(issues.id, sourceIssueId));
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId, kind: "deliberate_wait_without_target", ownerType: "board",
      previousOwnerAgentId: coderId, returnOwnerAgentId: coderId, cause: "deliberate_wait_without_target",
      fingerprint: "disposition:exhausted", evidence: { terminalReason: "unchanged_source_state_exhausted", sourceAttemptCount: 2, sourceMaxAttempts: 2 },
      nextAction: "Review the outcome.", wakePolicy: { type: "board_escalation" },
    });
    const wake = vi.fn(async () => null);
    const app = createApp(undefined, { recoveryActionEnqueueWakeup: wake });
    const body = { actionId: action.id, outcome: "restored", sourceIssueStatus: "todo" };
    const first = await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    expect(first.body.issue).toMatchObject({ status: "todo", assigneeAgentId: coderId, activeRecoveryAction: null });
    expect(first.body.recoveryAction).toMatchObject({ id: action.id, status: "resolved", outcome: "handed_back" });
    await request(app).post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`).send(body).expect(200);
    expect(wake).toHaveBeenCalledTimes(1);
    const logs = await db.select().from(activityLog).where(eq(activityLog.entityId, sourceIssueId));
    expect(logs.filter(entry => entry.action === "issue.recovery_action_resolved")).toHaveLength(1);
    expect((await db.select().from(issues).where(eq(issues.id, sourceIssueId)))[0]).toMatchObject({ status: "todo", assigneeAgentId: coderId });
  });

  it("hands restored work back to the recorded return owner and records the outcome", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: coderId })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "workspace_validation",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "workspace_validation_failed",
      fingerprint: "workspace:fingerprint",
      evidence: { latestRunId: "run-1" },
      nextAction: "Repair the workspace and hand the issue back.",
      wakePolicy: { type: "wake_owner" },
    });

    const enqueueRecoveryActionWakeup = vi.fn(async () => null);
    const resolved = await request(createApp(undefined, {
      recoveryActionEnqueueWakeup: enqueueRecoveryActionWakeup,
    }))
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Workspace repaired.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "todo",
      assigneeAgentId: coderId,
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "handed_back",
    });
    expect(enqueueRecoveryActionWakeup).toHaveBeenCalledWith(
      coderId,
      expect.objectContaining({
        reason: "issue_recovery_action_restored",
        payload: expect.objectContaining({ issueId: sourceIssueId, recoveryActionId: action.id }),
      }),
    );
  });

  it("does not enqueue a restored wake when todo status and assignee are unchanged", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "todo", assigneeAgentId: coderId })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "workspace_validation",
      ownerType: "agent",
      ownerAgentId: managerId,
      previousOwnerAgentId: coderId,
      returnOwnerAgentId: coderId,
      cause: "workspace_validation_failed",
      fingerprint: "workspace:already-restored",
      evidence: { latestRunId: "run-1" },
      nextAction: "Confirm the workspace remains healthy.",
      wakePolicy: { type: "wake_owner" },
    });

    const enqueueRecoveryActionWakeup = vi.fn(async () => null);
    await request(createApp(undefined, {
      recoveryActionEnqueueWakeup: enqueueRecoveryActionWakeup,
    }))
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Workspace was already restored.",
      })
      .expect(200);

    expect(enqueueRecoveryActionWakeup).not.toHaveBeenCalled();
  });

  it("resolves an active recovery action by returning the source issue to todo", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:try-again",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Try the source issue again.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "todo",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "restored",
      resolutionNote: "Try the source issue again.",
    });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
  });

  it("marks a recovery action stale when a blocked source issue is manually moved to todo", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:manual-restore",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const patched = await request(app)
      .patch(`/api/issues/${sourceIssueId}`)
      .send({ status: "todo" })
      .expect(200);

    expect(patched.body).toMatchObject({
      id: sourceIssueId,
      status: "todo",
      activeRecoveryAction: null,
    });

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Recovery action became stale because the source issue was manually moved from blocked to todo.",
    });
    expect(actionRow?.resolvedAt).toBeTruthy();
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toBeNull();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.map((row) => row.action)).toEqual(
      expect.arrayContaining(["issue.updated", "issue.recovery_action_resolved"]),
    );
    expect(activityRows.find((row) => row.action === "issue.recovery_action_resolved")?.details).toMatchObject({
      source: "source_revalidation",
      trigger: "issue_update",
    });
  });

  it("folds stale recovery during read projection after the source issue reaches done", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:done-projection",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, sourceIssueId));
    const app = createApp();

    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);

    expect(detail.body).toMatchObject({
      id: sourceIssueId,
      status: "done",
      activeRecoveryAction: null,
    });
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Recovery action became stale because the source issue reached done.",
    });
    expect(actionRow?.resolvedAt).toBeTruthy();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.find((row) => row.action === "issue.recovery_action_resolved")?.details).toMatchObject({
      source: "source_revalidation",
      trigger: "read_projection",
      recoveryActionId: action.id,
    });
    expect(activityRows.find((row) => row.action === "issue.recovery_action_resolved")).toMatchObject({
      actorType: "system", actorId: "recovery", agentId: null,
    });
  });

  it.each(["done", "cancelled"])("keeps one workspace owner hold across reads and sweeps of a %s task", async (status) => {
    const { companyId, coderId, sourceIssueId } = await seedCompany();
    const runId = randomUUID();
    const owner = { token: randomUUID(), hostname: "old-controller.invalid", pid: 42, processStartedAt: new Date(0).toISOString() };
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId: coderId, nativeIssueId: sourceIssueId,
      runtimeMode: "native", status: "failed", finishedAt: new Date(),
      runnerProfileJson: { nativeWorkspaceFinalizationOwner: owner },
    });
    await db.update(issues).set({ status }).where(eq(issues.id, sourceIssueId));
    const userId = "board-reader";
    const app = createApp({ type: "board", source: "local_implicit", userId });
    const copyback = vi.fn();
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    let firstAction: typeof issueRecoveryActions.$inferSelect | undefined;
    for (let tick = 0; tick < 3; tick += 1) {
      expect(await withNativeWorkspaceFinalizationOwnership({ db, companyId, runId }, copyback)).toEqual({ acquired: false, reason: "owner_unverified" });
      const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
      expect(detail.body.activeRecoveryAction).toMatchObject({
        cause: "native_workspace_finalization_owner_unverified", status: "active", attemptCount: 1,
      });
      await request(app).get(`/api/companies/${companyId}/issues?view=compact`).expect(200);
      await request(app).get(`/api/issues/${sourceIssueId}/recovery-actions`).expect(200);
      await recovery.reconcileStrandedAssignedIssues();
      const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, sourceIssueId));
      expect(actions).toHaveLength(1);
      firstAction ??= actions[0]!;
      expect(actions[0]).toEqual(firstAction);
    }
    expect(copyback).not.toHaveBeenCalled();
    expect(await issueService(db).list(companyId, { touchedByUserId: userId })).toEqual([]);
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, sourceIssueId))).toHaveLength(0);

    // Only clearing the exact physical owner receipt makes this hold stale.
    await db.update(heartbeatRuns).set({ runnerProfileJson: {} }).where(eq(heartbeatRuns.id, runId));
    const cleared = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(cleared.body.activeRecoveryAction).toBeNull();
    const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, sourceIssueId));
    expect(rows).toEqual([expect.objectContaining({ actorType: "system", actorId: "recovery", action: "issue.recovery_action_resolved" })]);
    expect(await issueService(db).list(companyId, { touchedByUserId: userId })).toEqual([]);
  });

  it("keeps active recovery visible when a plain comment does not create a live path", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:plain-comment",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    await request(app)
      .post(`/api/issues/${sourceIssueId}/comments`)
      .send({ body: "I am looking at this, but not changing the disposition." })
      .expect(201);

    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({
      id: action.id,
      status: "active",
    });
    const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
    expect(detail.body.activeRecoveryAction).toMatchObject({ id: action.id });
  });

  it("folds stale recovery when a structured resume comment restores todo dispatch", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:resume-comment",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    await request(app)
      .post(`/api/issues/${sourceIssueId}/comments`)
      .send({ body: "Resume this now.", resume: true })
      .expect(201);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("todo");
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "cancelled",
      outcome: "cancelled",
      resolutionNote: "Recovery action became stale because the source issue was manually moved from blocked to todo.",
    });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, sourceIssueId));
    expect(activityRows.find((row) => row.action === "issue.recovery_action_resolved")?.details).toMatchObject({
      source: "source_revalidation",
      trigger: "comment",
      recoveryActionId: action.id,
    });
  });

  it("rejects peer-agent source issue updates that would hide another owner's recovery action", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:peer-status-update",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp({
      type: "agent",
      agentId: coderId,
      companyId,
      runId: randomUUID(),
      source: "agent_jwt",
    });

    await request(app)
      .patch(`/api/issues/${sourceIssueId}`)
      .send({ status: "todo" })
      .expect(403);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("blocked");
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolvedAt: null,
    });
  });

  it("lets the exact active recovery owner resolve without a source issue grant", async () => {
    const { companyId, managerId, coderId, sourceIssueId, prefix } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: coderId, assigneeUserId: null })
      .where(eq(issues.id, sourceIssueId));
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:owner-without-source-grant",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const recoveryIssueId = randomUUID();
    await db.insert(issues).values({
      id: recoveryIssueId,
      companyId,
      title: "Recovery owner task",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: managerId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    const runId = randomUUID();
    await seedHeartbeatRun({ companyId, agentId: managerId, runId, issueId: recoveryIssueId });
    const app = createApp({
      type: "agent",
      agentId: managerId,
      companyId,
      runId,
      source: "agent_jwt",
    });

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Recovery owner restored a live execution path.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "todo",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "restored",
    });
  });

  it("admits the declared unblock owner without waiving source mutation authority", async () => {
    const { companyId, managerId, coderId, sourceIssueId, prefix } = await seedCompany();
    await db
      .update(issues)
      .set({
        status: "blocked",
        assigneeAgentId: managerId,
        assigneeUserId: null,
        unblockDescriptor: {
          owner: { agentId: coderId },
          action: "Unblock to resume work",
        },
      })
      .where(eq(issues.id, sourceIssueId));
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:unblock-owner-without-source-grant",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const recoveryIssueId = randomUUID();
    await db.insert(issues).values({
      id: recoveryIssueId,
      companyId,
      title: "Declared unblock owner recovery task",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: coderId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    const runId = randomUUID();
    await seedHeartbeatRun({ companyId, agentId: coderId, runId, issueId: recoveryIssueId });
    const app = createApp({
      type: "agent",
      agentId: coderId,
      companyId,
      runId,
      source: "agent_jwt",
    });

    const rejected = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Declared unblock owner attempted a source mutation.",
      })
      .expect(403);

    expect(rejected.body.details.code).toBe("recovery_source_authority_required");
    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("blocked");
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow?.status).toBe("active");
  });

  it("rejects a non-owner without a source issue grant", async () => {
    const { companyId, managerId, coderId, sourceIssueId, prefix } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: managerId, assigneeUserId: null })
      .where(eq(issues.id, sourceIssueId));
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:non-owner-without-source-grant",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const recoveryIssueId = randomUUID();
    await db.insert(issues).values({
      id: recoveryIssueId,
      companyId,
      title: "Non-owner recovery task",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: coderId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    const runId = randomUUID();
    await seedHeartbeatRun({ companyId, agentId: coderId, runId, issueId: recoveryIssueId });
    const app = createApp({
      type: "agent",
      agentId: coderId,
      companyId,
      runId,
      source: "agent_jwt",
    });

    const rejected = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "todo",
        resolutionNote: "Non-owner should not clear this recovery.",
      })
      .expect(403);

    expect(rejected.body.details.code).toBe("issue_write_no_grant");
    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("blocked");
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow?.status).toBe("active");
  });

  it("rejects peer-agent recovery action resolution on a board-owned source issue", async () => {
    const { companyId, managerId, coderId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:peer-resolution",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp({
      type: "agent",
      agentId: coderId,
      companyId,
      runId: randomUUID(),
      source: "agent_jwt",
    });

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Peer agent should not be able to clear this recovery.",
      })
      .expect(403);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("blocked");
    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolvedAt: null,
    });
  });

  // Upstream test removed: it asserts `board_escalation_no_takeover_v1`, where a
  // stranded recovery action is owned by the BOARD and its named owner may not
  // complete the source issue. This fork routes stranded recovery to an owner
  // AGENT through the manager ladder (`resolveStrandedRecoveryRouting`), and
  // "wakes dependents blocked on the source issue when recovery resolution
  // closes it" above covers the fork behaviour: a proven action owner may close
  // the source. Keeping both would hand an agent an action it cannot act on.

  it("rejects blocked recovery resolution when the source issue has no first-class blockers", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:blocked-without-blocker",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Choose a disposition with a live continuation path.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const rejected = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "blocked",
        sourceIssueStatus: "blocked",
      })
      .expect(422);

    expect(rejected.body.error).toContain("requires an unresolved first-class blocker");

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("in_progress");

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolvedAt: null,
    });
  });

  it("allows blocked recovery resolution when the source issue has an unresolved first-class blocker", async () => {
    const { companyId, managerId, sourceIssueId, prefix } = await seedCompany();
    const blockerIssueId = randomUUID();
    await db.insert(issues).values({
      id: blockerIssueId,
      companyId,
      title: "Unblock recovery disposition",
      status: "todo",
      priority: "medium",
      assigneeAgentId: managerId,
      issueNumber: 2,
      identifier: `${prefix}-2`,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: sourceIssueId,
      type: "blocks",
    });
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:blocked-with-blocker",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Wait for the blocker before continuing.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "blocked",
        sourceIssueStatus: "blocked",
        resolutionNote: "The source issue is explicitly blocked by a follow-up.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "blocked",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "blocked",
      resolutionNote: "The source issue is explicitly blocked by a follow-up.",
    });
    expect(await recoveryActionSvc.getActiveForIssue(companyId, sourceIssueId)).toBeNull();
  });

  it("rejects false-positive recovery resolution without an explicit source issue status", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:fingerprint",
      evidence: { latestIssueStatus: "in_progress" },
      nextAction: "Confirm whether the issue is actually stranded.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "false_positive",
        resolutionNote: "The source issue still has a live execution path.",
      })
      .expect(400);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(sourceIssue?.status).toBe("in_progress");

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow).toMatchObject({
      status: "active",
      outcome: null,
      resolutionNote: null,
    });
  });

  it("allows false-positive recovery resolution to restore a blocked source issue in the same request", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "issue_graph_liveness",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:false-positive-unblock",
      evidence: { latestIssueStatus: "blocked" },
      nextAction: "Confirm whether the issue is actually stranded.",
      wakePolicy: { type: "manual" },
    });
    const app = createApp();

    const resolved = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "false_positive",
        sourceIssueStatus: "done",
        resolutionNote: "Recovery signal was stale; issue is actually complete.",
      })
      .expect(200);

    expect(resolved.body.issue).toMatchObject({
      id: sourceIssueId,
      status: "done",
      activeRecoveryAction: null,
    });
    expect(resolved.body.recoveryAction).toMatchObject({
      id: action.id,
      status: "resolved",
      outcome: "false_positive",
      resolutionNote: "Recovery signal was stale; issue is actually complete.",
    });
  });

  it("enforces company scope when resolving recovery actions", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp({
      type: "agent",
      agentId: randomUUID(),
      companyId: randomUUID(),
      runId: randomUUID(),
      source: "agent_jwt",
    });

    await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "done",
      })
      .expect(404);

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow?.status).toBe("active");
  });

  it("rejects a board-authored recovery restore to in_review without a review path", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    await db
      .update(issues)
      .set({ status: "todo", assigneeAgentId: managerId, executionState: null })
      .where(eq(issues.id, sourceIssueId));
    const recoveryActionSvc = issueRecoveryActionService(db);
    const action = await recoveryActionSvc.upsertSourceScoped({
      companyId,
      sourceIssueId,
      kind: "missing_disposition",
      ownerType: "agent",
      ownerAgentId: managerId,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: "missing-disposition:fingerprint",
      evidence: { sourceRunId: "run-1" },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: { type: "wake_owner" },
    });
    const app = createApp({ type: "board", source: "local_implicit" });

    const res = await request(app)
      .post(`/api/issues/${sourceIssueId}/recovery-actions/resolve`)
      .send({
        actionId: action.id,
        outcome: "restored",
        sourceIssueStatus: "in_review",
        resolutionNote: "Board bulk-resolved as restored.",
      });

    expect(res.status).toBe(422);
    expect(res.body.error).toContain("invalid_issue_disposition");
    expect(res.body.details).toMatchObject({
      code: "invalid_issue_disposition",
      missing: "review_path",
    });

    const [actionRow] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, action.id));
    expect(actionRow?.status).toBe("active");

    const [issueRow] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
    expect(issueRow?.status).toBe("todo");
  });

  it("preserves attemptCount across resolve-then-re-mint cycles so the run-agnostic ceiling arms at upsert", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const fingerprint = "stranded:fingerprint";
    const baseInput = {
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue" as const,
      ownerType: "agent" as const,
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint,
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" as const },
    };

    for (let cycle = 1; cycle <= 5; cycle++) {
      const action = await svc.upsertSourceScoped(baseInput);
      expect(action.status).toBe("active");
      expect(action.attemptCount).toBe(cycle);

      await svc.resolveActiveForIssue({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        fingerprint,
        status: "resolved",
        outcome: "false_positive",
        resolutionNote: `Cycle ${cycle} resolved.`,
      });

      const resolved = await svc.getActiveForIssue(companyId, sourceIssueId);
      expect(resolved).toBeNull();
    }

    // SUP-17408: the 6th re-mint mints terminal at the ceiling instead of
    // landing clamped-and-active for the stale-wake sweep to catch later — for
    // a run-agnostic cause the cumulative depth alone arms the ceiling at
    // upsert time.
    const terminal = await svc.upsertSourceScoped(baseInput);
    expect(terminal.status).toBe("escalated");
    expect(terminal.outcome).toBe("exhausted");
    expect(terminal.attemptCount).toBe(5);
    expect(terminal.maxAttempts).toBe(5);

    const all = await svc.listAllForIssue(companyId, sourceIssueId);
    expect(all).toHaveLength(6);
    expect(all[0].id).toBe(terminal.id);
    expect(all[0].status).toBe("escalated");
    expect(all[0].attemptCount).toBe(5);
    expect(all[5].attemptCount).toBe(1);
    expect(all[5].status).toBe("resolved");

    // The terminal sentinel is stable under the sweep: backdating the row must
    // not re-fire it, and the sweep has nothing left to escalate.
    const staleAt = new Date(Date.now() - 10 * 60_000);
    await db
      .update(issueRecoveryActions)
      .set({ lastAttemptAt: staleAt })
      .where(eq(issueRecoveryActions.id, terminal.id));
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    const sweepResult = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 0 });
    expect(sweepResult.maxAttemptsReached).toBe(0);

    const [afterSweep] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, terminal.id));
    expect(afterSweep?.status).toBe("escalated");
    expect(afterSweep?.outcome).toBe("exhausted");
    expect(afterSweep?.attemptCount).toBe(5);
    expect(afterSweep?.maxAttempts).toBe(5);
  });

  // -- SUP-24251 (redo of SUP-22273): re-mint depth cap while the owner is live --

  async function seedOwnerRun(companyId: string, agentId: string, startedAt: Date) {
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "manual",
      status: "succeeded",
      startedAt,
      finishedAt: startedAt,
    });
  }

  // Fakes Date three hours back; the returned `at(n)` is n minutes after that anchor.
  function startRemintClock() {
    vi.useFakeTimers({ toFake: ["Date"] });
    const anchor = new Date(Date.now() - 3 * 60 * 60_000);
    vi.setSystemTime(anchor);
    return (minutes: number) => new Date(anchor.getTime() + minutes * 60_000);
  }

  // The SUP-21709 lineage: the first action walked to the ceiling and the
  // recovery owner (an agent, not the board) resolved it `restored`.
  async function seedAgentRestoredAtCeiling(input: UpsertIssueRecoveryActionInput) {
    const svc = issueRecoveryActionService(db);
    const first = await svc.upsertSourceScoped(input);
    await db
      .update(issueRecoveryActions)
      .set({ attemptCount: 5 })
      .where(eq(issueRecoveryActions.id, first.id));
    const restored = await svc.resolveActiveForIssue({
      companyId: input.companyId,
      sourceIssueId: input.sourceIssueId,
      fingerprint: input.fingerprint,
      status: "resolved",
      outcome: "restored",
      resolutionNote: "Recovery owner restored the execution path.",
    });
    expect(restored?.id).toBe(first.id);
  }

  function reviewParticipantRemintInput(input: { companyId: string; sourceIssueId: string; ownerAgentId: string }) {
    return {
      companyId: input.companyId,
      sourceIssueId: input.sourceIssueId,
      kind: "stranded_assigned_issue" as const,
      ownerType: "agent" as const,
      ownerAgentId: input.ownerAgentId,
      cause: "execution_review_participant_recovery",
      fingerprint: `source_scoped_recovery:${input.companyId}:${input.sourceIssueId}:execution_review_participant_recovery`,
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" as const },
    };
  }

  it("SUP-24251 T4: pins re-mint depth one below the ceiling across agent restored resolves while the owner is live", async () => {
    const at = startRemintClock();
    try {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const svc = issueRecoveryActionService(db);
      const input = reviewParticipantRemintInput({ companyId, sourceIssueId, ownerAgentId: managerId });
      await seedAgentRestoredAtCeiling(input);

      await seedOwnerRun(companyId, managerId, at(10));
      vi.setSystemTime(at(20));
      const firstRemint = await svc.upsertSourceScoped(input);
      vi.setSystemTime(at(30));
      await svc.resolveActiveForIssue({
        companyId,
        sourceIssueId,
        fingerprint: input.fingerprint,
        status: "resolved",
        outcome: "restored",
        resolutionNote: "Recovery owner restored the execution path again.",
      });
      await seedOwnerRun(companyId, managerId, at(40));
      vi.setSystemTime(at(50));
      const secondRemint = await svc.upsertSourceScoped(input);

      // Without the cap both re-mints are born terminal at 5/5 (the run-agnostic
      // ceiling) because an agent `restored` resolve opens no fresh budget.
      expect(
        [firstRemint, secondRemint].map(({ status, outcome, attemptCount }) => ({ status, outcome, attemptCount })),
      ).toEqual([
        { status: "active", outcome: null, attemptCount: 4 },
        { status: "active", outcome: null, attemptCount: 4 },
      ]);

      // The reserved attempt survives the stale-wake sweep: the owner ran after
      // the predecessor's restore, so the sweep holds instead of burning 4 -> 5.
      vi.setSystemTime(at(60));
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
      const sweep = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 60_000 });
      expect(sweep).toMatchObject({ skippedOwnerLive: 1, reFired: 0, maxAttemptsReached: 0 });
      const [afterSweep] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, secondRemint.id));
      expect(afterSweep).toMatchObject({ status: "active", outcome: null, attemptCount: 4 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("SUP-24251 T4: a board reset still opens a fresh attempt budget while the owner is live", async () => {
    const at = startRemintClock();
    try {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const svc = issueRecoveryActionService(db);
      const input = reviewParticipantRemintInput({ companyId, sourceIssueId, ownerAgentId: managerId });
      const first = await svc.upsertSourceScoped(input);
      // The sweep's exhaustion stamp: escalated, exhausted, maxAttempts persisted.
      await db
        .update(issueRecoveryActions)
        .set({ status: "escalated", outcome: "exhausted", attemptCount: 5, maxAttempts: 5, ownerType: "board", ownerAgentId: null })
        .where(eq(issueRecoveryActions.id, first.id));
      vi.setSystemTime(at(10));
      const cleared = await svc.resolveActiveForIssue({
        companyId,
        sourceIssueId,
        fingerprint: input.fingerprint,
        status: "resolved",
        outcome: "restored",
        resolutionNote: "Board granted a fresh budget.",
        boardResolution: true,
      });
      expect(cleared?.id).toBe(first.id);
      await seedOwnerRun(companyId, managerId, at(20));

      vi.setSystemTime(at(30));
      const successor = await svc.upsertSourceScoped(input);

      expect(successor).toMatchObject({ status: "active", outcome: null, attemptCount: 1 });
      expect(successor.evidence.lineageReset).toBeTruthy();
      expect(successor.lastAttemptAt ? new Date(successor.lastAttemptAt).toISOString() : null).toBe(at(30).toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { label: "the owner has not run since the predecessor's last update", kind: "stranded_assigned_issue" as const, ownerRunMinute: -10 },
    { label: "the kind is not a stranded-participant kind", kind: "missing_disposition" as const, ownerRunMinute: 10 },
  ])("SUP-24251: a re-mint at the ceiling still mints terminal when $label", async ({ kind, ownerRunMinute }) => {
    const at = startRemintClock();
    try {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const svc = issueRecoveryActionService(db);
      const input = { ...reviewParticipantRemintInput({ companyId, sourceIssueId, ownerAgentId: managerId }), kind };
      await seedAgentRestoredAtCeiling(input);
      await seedOwnerRun(companyId, managerId, at(ownerRunMinute));

      vi.setSystemTime(at(20));
      const successor = await svc.upsertSourceScoped(input);

      expect(successor).toMatchObject({ status: "escalated", outcome: "exhausted", attemptCount: 5, maxAttempts: 5 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("SUP-24251: caps a board-owned review_stage_unarmed re-mint while its pending participant is live", async () => {
    const at = startRemintClock();
    try {
      const { companyId, coderId, sourceIssueId } = await seedCompany();
      const svc = issueRecoveryActionService(db);
      const input = {
        companyId,
        sourceIssueId,
        kind: "review_stage_unarmed" as const,
        ownerType: "board" as const,
        ownerAgentId: null,
        previousOwnerAgentId: coderId,
        cause: "review_stage_unarmed",
        fingerprint: `review_stage_unarmed:${companyId}:${sourceIssueId}`,
        nextAction: "Re-arm the pending review stage.",
        wakePolicy: null,
      };
      await seedAgentRestoredAtCeiling(input);
      await seedOwnerRun(companyId, coderId, at(10));

      vi.setSystemTime(at(20));
      const successor = await svc.upsertSourceScoped(input);

      expect(successor).toMatchObject({ status: "active", outcome: null, attemptCount: 4 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("SUP-24251: an explicit attemptCount re-mint keeps its own count and wake clock while the owner is live", async () => {
    const at = startRemintClock();
    try {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const svc = issueRecoveryActionService(db);
      const input = reviewParticipantRemintInput({ companyId, sourceIssueId, ownerAgentId: managerId });
      await seedAgentRestoredAtCeiling(input);
      await seedOwnerRun(companyId, managerId, at(10));

      vi.setSystemTime(at(20));
      const successor = await svc.upsertSourceScoped({ ...input, attemptCount: 2 });

      expect(successor).toMatchObject({ status: "active", attemptCount: 2 });
      expect(successor.lastAttemptAt ? new Date(successor.lastAttemptAt).toISOString() : null).toBe(at(20).toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  // The production escalation path: the first execution_review_participant_recovery
  // action, routed to the coder's manager, walked to the ceiling and resolved
  // `restored` by the recovery owner at minute 0. The coder's failed review run
  // stays the issue's latest run, so every re-park below cites it again.
  async function seedRestoredReviewParticipantEscalation() {
    const fixture = await seedCompany();
    const { companyId, managerId, coderId, sourceIssue } = fixture;
    const svc = issueRecoveryActionService(db);
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, sourceIssue.id));
    const runId = randomUUID();
    await seedHeartbeatRun({ companyId, agentId: coderId, runId, issueId: sourceIssue.id, status: "failed" });
    // Upstream's escalation precondition refuses a stale issue snapshot: each
    // re-park passes the current row.
    const escalate = async (opts: { boardEscalation?: boolean } = {}) =>
      recovery.escalateStrandedAssignedIssue({
        issue: await currentIssueRow(sourceIssue.id),
        previousStatus: "in_review",
        latestRun: {
          id: runId,
          agentId: coderId,
          status: "failed",
          error: "adapter failed",
          errorCode: "adapter_failed",
          contextSnapshot: { issueId: sourceIssue.id },
          livenessState: "needs_followup",
        },
        recoveryCause: "execution_review_participant_recovery",
        ...opts,
      });

    await escalate();
    const first = await svc.getActiveForIssue(companyId, sourceIssue.id);
    expect(first).toMatchObject({ status: "active", ownerAgentId: managerId, attemptCount: 1 });
    await db.update(issueRecoveryActions).set({ attemptCount: 5 }).where(eq(issueRecoveryActions.id, first!.id));
    const restored = await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId: sourceIssue.id,
      actionId: first!.id,
      status: "resolved",
      outcome: "restored",
      resolutionNote: "Recovery owner restored the review participant.",
    });
    expect(restored?.id).toBe(first!.id);
    // Restoring the participant returns the card to its review stage and the participant's seat.
    await db.update(issues).set({ status: "in_review", assigneeAgentId: coderId }).where(eq(issues.id, sourceIssue.id));
    const [predecessor] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, first!.id));
    return { ...fixture, svc, recovery, escalate, predecessorUpdatedAt: predecessor!.updatedAt };
  }

  it("SUP-24251: a capped escalation re-mint starts its wake clock at the predecessor, so a lost wake does not burn the reserved attempt", async () => {
    const at = startRemintClock();
    try {
      const { companyId, managerId, sourceIssueId, svc, recovery, escalate, predecessorUpdatedAt } =
        await seedRestoredReviewParticipantEscalation();
      await seedOwnerRun(companyId, managerId, at(10));

      // The escalation path passes `lastAttemptAt: now`; its wake is lost (no run).
      vi.setSystemTime(at(20));
      await escalate();
      const successor = await svc.getActiveForIssue(companyId, sourceIssueId);
      expect(successor).toMatchObject({ status: "active", ownerAgentId: managerId, attemptCount: 4 });
      expect(successor!.lastAttemptAt ? new Date(successor!.lastAttemptAt).toISOString() : null)
        .toBe(predecessorUpdatedAt.toISOString());

      // Past the 4 x 5 min backoff each time: only the live-owner hold stops a burn.
      const sweeps = [];
      for (const minute of [51, 82]) {
        vi.setSystemTime(at(minute));
        sweeps.push(await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60_000 }));
      }
      expect(sweeps.map(({ skippedOwnerLive, reFired, maxAttemptsReached }) => ({ skippedOwnerLive, reFired, maxAttemptsReached })))
        .toEqual([
          { skippedOwnerLive: 1, reFired: 0, maxAttemptsReached: 0 },
          { skippedOwnerLive: 1, reFired: 0, maxAttemptsReached: 0 },
        ]);
      const [afterSweeps] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, successor!.id));
      expect(afterSweeps).toMatchObject({ status: "active", outcome: null, attemptCount: 4 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("SUP-24251: a board-owned escalation re-mint caps on its live pending participant, not the predecessor's idle owner", async () => {
    const at = startRemintClock();
    try {
      const { companyId, coderId, sourceIssueId, svc, escalate, predecessorUpdatedAt } =
        await seedRestoredReviewParticipantEscalation();
      // The pending participant runs (on another card); the predecessor's owner does not.
      await seedOwnerRun(companyId, coderId, at(10));

      vi.setSystemTime(at(20));
      await escalate({ boardEscalation: true });
      const successor = await svc.getActiveForIssue(companyId, sourceIssueId);

      // Without the participant-first check this mints escalated, exhausted, 5/5.
      expect(successor).toMatchObject({
        status: "active",
        outcome: null,
        ownerType: "board",
        ownerAgentId: null,
        previousOwnerAgentId: coderId,
        attemptCount: 4,
      });
      expect(successor!.lastAttemptAt ? new Date(successor!.lastAttemptAt).toISOString() : null)
        .toBe(predecessorUpdatedAt.toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reset an exhausted escalated action to active on re-mint", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const fingerprint = "stranded:exhausted:fingerprint";
    const baseInput = {
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue" as const,
      ownerType: "agent" as const,
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint,
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" as const },
    };

    const action = await svc.upsertSourceScoped(baseInput);
    expect(action.status).toBe("active");
    expect(action.attemptCount).toBe(1);

    await db
      .update(issueRecoveryActions)
      .set({
        attemptCount: 5,
        status: "escalated",
        outcome: "exhausted",
        ownerType: "board",
        ownerAgentId: null,
        updatedAt: new Date(),
      })
      .where(eq(issueRecoveryActions.id, action.id));

    const reminted = await svc.upsertSourceScoped(baseInput);
    expect(reminted.id).toBe(action.id);
    expect(reminted.status).toBe("escalated");
    expect(reminted.outcome).toBe("exhausted");
    expect(reminted.attemptCount).toBe(5);

    const active = await svc.getActiveForIssue(companyId, sourceIssueId);
    expect(active).toMatchObject({ id: action.id, status: "escalated", outcome: "exhausted" });
  });

  it("mints a re-minted successor terminal at the default ceiling when the predecessor's maxAttempts is null", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const fingerprint = "stranded:null-ceiling:fingerprint";
    const baseInput = {
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue" as const,
      ownerType: "agent" as const,
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint,
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" as const },
    };

    // Consume the full default sweep budget on a predecessor that never had a
    // maxAttempts ceiling stamped (the common case: no caller stamps one).
    const first = await svc.upsertSourceScoped(baseInput);
    expect(first.attemptCount).toBe(1);
    await db
      .update(issueRecoveryActions)
      .set({ attemptCount: 5 })
      .where(eq(issueRecoveryActions.id, first.id));
    await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      fingerprint,
      status: "resolved",
      outcome: "false_positive",
      resolutionNote: "Cycle resolved.",
    });

    // SUP-17408: with the predecessor pegged at the default ceiling on a
    // run-agnostic cause, the successor mints terminal at that ceiling instead
    // of landing clamped-and-active for the sweep to catch.
    const successor = await svc.upsertSourceScoped(baseInput);
    expect(successor.status).toBe("escalated");
    expect(successor.outcome).toBe("exhausted");
    expect(successor.attemptCount).toBe(5);
    expect(successor.maxAttempts).toBe(5);
  });

  it("mints a re-minted successor terminal at an explicit successor ceiling", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const fingerprint = "stranded:explicit-ceiling:fingerprint";
    const baseInput = {
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue" as const,
      ownerType: "agent" as const,
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      fingerprint,
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" as const },
    };

    const first = await svc.upsertSourceScoped(baseInput);
    await db
      .update(issueRecoveryActions)
      .set({ attemptCount: 5 })
      .where(eq(issueRecoveryActions.id, first.id));
    await svc.resolveActiveForIssue({
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue",
      fingerprint,
      status: "resolved",
      outcome: "false_positive",
      resolutionNote: "Cycle resolved.",
    });

    // SUP-17408: the run-agnostic successor past the explicit ceiling mints
    // terminal at that ceiling instead of landing clamped-and-active.
    const successor = await svc.upsertSourceScoped({ ...baseInput, maxAttempts: 3 });
    expect(successor.status).toBe("escalated");
    expect(successor.outcome).toBe("exhausted");
    expect(successor.attemptCount).toBe(3);
    expect(successor.maxAttempts).toBe(3);
  });

  it("never bumps an active action past its ceiling on a same-issue re-upsert", async () => {
    const { companyId, managerId, sourceIssueId } = await seedCompany();
    const svc = issueRecoveryActionService(db);
    const baseInput = {
      companyId,
      sourceIssueId,
      kind: "stranded_assigned_issue" as const,
      ownerType: "agent" as const,
      ownerAgentId: managerId,
      cause: "stranded_assigned_issue",
      nextAction: "Restore a live execution path.",
      wakePolicy: { type: "wake_owner" as const },
    };

    const first = await svc.upsertSourceScoped({ ...baseInput, fingerprint: "stranded:ceiling:a" });
    await db
      .update(issueRecoveryActions)
      .set({ attemptCount: 5, maxAttempts: 5 })
      .where(eq(issueRecoveryActions.id, first.id));

    const bumped = await svc.upsertSourceScoped({ ...baseInput, fingerprint: "stranded:ceiling:b" });
    expect(bumped.id).toBe(first.id);
    expect(bumped.status).toBe("active");
    expect(bumped.attemptCount).toBe(5);
    expect(bumped.attemptCount).toBeLessThanOrEqual(bumped.maxAttempts ?? 5);
  });

  // ADR-093 D2 (SUP-14879): an escalated recovery action (ladder dead, parked on
  // the board) is NOT a live continuation path. `getLiveContinuationForIssue` is
  // the reader the continuation-path disjunct must consume; `getActiveForIssue`
  // keeps counting escalated rows for the write-path guard and board sweep.
  describe("ADR-093 D2: live continuation reader vs active reader", () => {
    // Backdate the source issue so the 5-minute settle window is not itself a
    // live disjunct — otherwise every continuation-path test passes on the
    // settle-window disjunct and never exercises the recovery-action disjunct.
    async function backdateIssue(sourceIssueId: string, status: string) {
      await db
        .update(issues)
        .set({ status, updatedAt: new Date("2026-05-09T18:00:00.000Z") })
        .where(eq(issues.id, sourceIssueId));
    }

    async function seedEscaltedAction(input: { companyId: string; managerId: string; sourceIssueId: string }) {
      const actionId = randomUUID();
      await db.insert(issueRecoveryActions).values({
        id: actionId,
        companyId: input.companyId,
        sourceIssueId: input.sourceIssueId,
        recoveryIssueId: null,
        kind: "missing_disposition",
        status: "escalated",
        ownerType: "board",
        ownerAgentId: null,
        ownerUserId: null,
        previousOwnerAgentId: input.managerId,
        returnOwnerAgentId: null,
        cause: "successful_run_missing_state",
        fingerprint: "missing-state:escalated",
        evidence: {},
        nextAction: "Board decision required.",
        wakePolicy: null,
        monitorPolicy: null,
        attemptCount: 1,
        maxAttempts: 1,
        timeoutAt: null,
        lastAttemptAt: new Date("2026-05-09T19:30:00.000Z"),
        outcome: "exhausted",
        resolutionNote: null,
        resolvedAt: null,
      });
      return actionId;
    }

    it("returns null for an escalated action while getActiveForIssue still returns it", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const actionId = await seedEscaltedAction({ companyId, managerId, sourceIssueId });
      const svc = issueRecoveryActionService(db);

      // The shared reader still sees the escalated row — narrowing it would mint
      // duplicate recovery actions on top of an escalated one (the regression
      // ADR-093 D2 forbids).
      expect(await svc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({
        id: actionId,
        status: "escalated",
      });
      // The live-continuation reader does not: the ladder is dead and parked on a human.
      expect(await svc.getLiveContinuationForIssue(companyId, sourceIssueId)).toBeNull();
    });

    it("returns the live row for a genuinely active action", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const svc = issueRecoveryActionService(db);
      const action = await svc.upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "stranded_assigned_issue",
        fingerprint: "live:active",
        nextAction: "Restore a live execution path.",
        wakePolicy: { type: "wake_owner" },
      });

      expect(await svc.getLiveContinuationForIssue(companyId, sourceIssueId)).toMatchObject({
        id: action.id,
        status: "active",
      });
      expect(await svc.getActiveForIssue(companyId, sourceIssueId)).toMatchObject({ id: action.id });
    });

    it("refuses in_progress when the only continuation evidence is an escalated recovery action", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      await backdateIssue(sourceIssueId, "todo");
      await seedEscaltedAction({ companyId, managerId, sourceIssueId });
      const app = createApp();

      const res = await request(app)
        .patch(`/api/issues/${sourceIssueId}`)
        .send({ status: "in_progress" });

      // On the old getActiveForIssue wiring this would be 200 (escalated counted
      // as live). Now the escalation is excluded, so the gate rejects it and
      // reports the activeRecoveryAction disjunct as absent.
      expect(res.status).toBe(422);
      expect(res.body.code).toBe("in_progress_requires_continuation_path");
      expect(res.body.details.disjuncts.activeRecoveryAction).toBe(false);
      expect(res.body.details.absentDisjuncts).toContain("activeRecoveryAction");
      const [after] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(after.status).toBe("todo");
    });

    it("allows in_progress when a genuinely active recovery action is live (no false-positive suppression)", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      await backdateIssue(sourceIssueId, "todo");
      await issueRecoveryActionService(db).upsertSourceScoped({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: managerId,
        cause: "stranded_assigned_issue",
        fingerprint: "live:route",
        nextAction: "Restore a live execution path.",
        wakePolicy: { type: "wake_owner" },
      });
      const app = createApp();

      const res = await request(app)
        .patch(`/api/issues/${sourceIssueId}`)
        .send({ status: "in_progress" });

      // The live recovery action is a §2a disjunct, so the gate must NOT fire.
      expect(res.status).toBe(200);
      expect(res.body.code).not.toBe("in_progress_requires_continuation_path");
      const [after] = await db.select().from(issues).where(eq(issues.id, sourceIssueId));
      expect(after.status).toBe("in_progress");
    });
  });

  describe("SUP-14906: terminal source clears ceiling-exhausted action on read", () => {
    it("clears an escalated+exhausted recovery action when the source issue is cancelled (acceptance 1+2)", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const fingerprint = "recovery:terminal-source:fingerprint";
      const { actionId } = await seedExhaustedSweepCandidate({ companyId, managerId, sourceIssueId, fingerprint });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

      const sweep = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
      expect(sweep.maxAttemptsReached).toBe(1);

      await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, sourceIssueId));

      const app = createApp();
      const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);

      // Acceptance 1: the action is cleared.
      expect(detail.body.activeRecoveryAction).toBeNull();

      // Acceptance 2: the issue's own status is not written by the clear.
      expect(detail.body.status).toBe("cancelled");

      const [row] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
      expect(row).toMatchObject({ status: "cancelled", outcome: "cancelled", resolvedAt: expect.any(Date) });
      expect(row.resolutionNote).toContain("source issue reached cancelled");
    });

    it("clears an escalated+exhausted recovery action when the source issue is done (acceptance 1)", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const fingerprint = "recovery:terminal-source:done";
      const { actionId } = await seedExhaustedSweepCandidate({ companyId, managerId, sourceIssueId, fingerprint });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

      const sweep = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
      expect(sweep.maxAttemptsReached).toBe(1);

      await db.update(issues).set({ status: "done" }).where(eq(issues.id, sourceIssueId));

      const app = createApp();
      const detail = await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);
      expect(detail.body.activeRecoveryAction).toBeNull();

      const [row] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
      expect(row).toMatchObject({ status: "cancelled", outcome: "cancelled" });
    });

    it("still protects an escalated+exhausted action when the source is NON-terminal (acceptance 3)", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const fingerprint = "recovery:non-terminal:fingerprint";
      const { actionId } = await seedExhaustedSweepCandidate({ companyId, managerId, sourceIssueId, fingerprint });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
      const svc = issueRecoveryActionService(db);

      const sweep = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
      expect(sweep.maxAttemptsReached).toBe(1);

      // Source issue stays in_progress (non-terminal). Ordinary resolution must not clear it.
      const cleared = await svc.resolveActiveForIssue({
        companyId,
        sourceIssueId,
        actionId,
        status: "cancelled",
        outcome: "cancelled",
        resolutionNote: "Non-terminal source revalidation.",
      });
      expect(cleared).toBeNull();

      const [row] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
      expect(row).toMatchObject({ status: "escalated", outcome: "exhausted" });
    });

    it("logs a warning when the zero-row miss still occurs (acceptance 4)", async () => {
      const { companyId, managerId, sourceIssueId } = await seedCompany();
      const fingerprint = "recovery:zero-row:fingerprint";
      const { actionId } = await seedExhaustedSweepCandidate({ companyId, managerId, sourceIssueId, fingerprint });
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

      const sweep = await recovery.reconcileStaleRecoveryActionWakes({ intervalMs: 5 * 60 * 1000 });
      expect(sweep.maxAttemptsReached).toBe(1);

      // Cancel the source issue (terminal).
      await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, sourceIssueId));

      // Deterministically exercise the zero-row path: the action is still
      // escalated+exhausted in the DB (so getActiveForIssue finds it), but we
      // make resolveActiveForIssue return null — simulating the concurrent
      // resolution race where another writer resolves the row between the
      // read and the update inside revalidateActiveSourceRecovery.
      const recoveryModule = await import("../services/issue-recovery-actions.js");
      const originalFactory = recoveryModule.issueRecoveryActionService;
      const resolveSpy = vi.fn(async () => null);
      vi.spyOn(recoveryModule, "issueRecoveryActionService").mockImplementation((dbArg: any) => {
        const realSvc = originalFactory(dbArg);
        return { ...realSvc, resolveActiveForIssue: resolveSpy };
      });

      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const app = createApp();
      await request(app).get(`/api/issues/${sourceIssueId}`).expect(200);

      // AC4: the zero-row miss emitted a log line with the action's identity.
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ issueId: sourceIssueId, actionId, trigger: "read_projection" }),
        "source revalidation recovery resolve matched zero rows (action may have been concurrently resolved)",
      );

      // The action was NOT cleared — the zero-row path returns the stale action.
      const [row] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
      expect(row.status).toBe("escalated");
      expect(row.resolvedAt).toBeNull();

      vi.restoreAllMocks();
    });
  });

  // SUP-16646: a participant-recovery retry reaped `dispatch_unlaunched` never acquired a
  // lease, so nothing was attempted and the participant's retry is still available. It must
  // not pin the block, or every restore to `in_review` is re-blocked before the reviewer can
  // be dispatched. The regression is SUP-16638's third restore (17:13:41Z -> re-blocked 18s
  // later with 0 dispatches) after the reviewer runtime was demonstrably healthy.
  describe("SUP-16646 never-launched review-participant retry does not pin the block", () => {
    const recoveryRetryRun = (errorCode: string | null) => ({
      contextSnapshot: {
        retryReason: "execution_review_participant_recovery",
      },
      errorCode,
    });
    // The production block decision at heartbeat.ts, with a present + invokable participant.
    const decidedBlock = (overrides: {
      reviewRecoveryAlreadyAttempted: boolean;
      reviewParticipantDeferred?: boolean;
      reviewDeferralRetriesExhausted?: boolean;
      reviewPreLaunchRetriesExhausted?: boolean;
      recoveryAgentPresent?: boolean;
      recoveryAgentInvokable?: boolean;
    }) =>
      shouldBlockReviewParticipantRecovery({
        recoveryAgentPresent: overrides.recoveryAgentPresent ?? true,
        recoveryAgentInvokable: overrides.recoveryAgentInvokable ?? true,
        reviewRecoveryAlreadyAttempted: overrides.reviewRecoveryAlreadyAttempted,
        reviewParticipantDeferred: overrides.reviewParticipantDeferred ?? false,
        reviewDeferralRetriesExhausted:
          overrides.reviewDeferralRetriesExhausted ?? false,
        reviewPreLaunchRetriesExhausted:
          overrides.reviewPreLaunchRetriesExhausted ?? false,
      });

    // SUP-16813: the never-launched exclusion now covers the whole pre-launch allocation
    // set, not `dispatch_unlaunched` alone. `setup_failed` stays out of the set: a retry
    // that launched and crashed really did consume an attempt.
    it("classifies the pre-launch allocation codes as never launched", () => {
      for (const errorCode of [
        "dispatch_unlaunched",
        "workspace_validation_failed",
        "configuration_incomplete",
      ]) {
        expect(isNeverLaunchedDispatchRun({ errorCode })).toBe(true);
      }
      for (const errorCode of [
        "setup_failed",
        "opencode_exit_1",
        "adapter_failed",
        null,
        undefined,
      ]) {
        expect(isNeverLaunchedDispatchRun({ errorCode })).toBe(false);
      }
      expect(isNeverLaunchedDispatchRun(null)).toBe(false);
      expect(isNeverLaunchedDispatchRun(undefined)).toBe(false);
    });

    // Acceptance #1: the latest terminal run is a recovery retry reaped dispatch_unlaunched.
    it("does not treat a dispatch_unlaunched recovery retry as a spent attempt", () => {
      const run = recoveryRetryRun("dispatch_unlaunched");
      expect(isSpentReviewParticipantRecoveryAttempt(run)).toBe(false);
      // ...so the restore is not re-blocked, and the reviewer can be dispatched.
      expect(
        decidedBlock({
          reviewRecoveryAlreadyAttempted: isSpentReviewParticipantRecoveryAttempt(run),
        }),
      ).toBe(false);
    });

    // SUP-16813 acceptance #1: the widened codes are also not spent attempts, so the
    // restore re-dispatches the reviewer instead of pinning the block. This is the
    // SUP-16775 case: the workspace provision command exited 1 before any lease.
    it.each(["workspace_validation_failed", "configuration_incomplete"] as const)(
      "does not treat a pre-launch allocation recovery retry as a spent attempt (%s)",
      (errorCode) => {
        const run = recoveryRetryRun(errorCode);
        expect(isSpentReviewParticipantRecoveryAttempt(run)).toBe(false);
        expect(
          decidedBlock({
            reviewRecoveryAlreadyAttempted: isSpentReviewParticipantRecoveryAttempt(run),
          }),
        ).toBe(false);
      },
    );

    // SUP-16813 acceptance #3: the widening is bounded. Once the excluded-code retry cap
    // is spent, block even though the latest retry is not itself a spent attempt, so a
    // persistently-failing workspace cannot livelock the card the other way.
    it("blocks once the pre-launch allocation retry cap is spent", () => {
      const run = recoveryRetryRun("workspace_validation_failed");
      expect(
        decidedBlock({
          reviewRecoveryAlreadyAttempted: isSpentReviewParticipantRecoveryAttempt(run),
          reviewPreLaunchRetriesExhausted: false,
        }),
      ).toBe(false);
      expect(
        decidedBlock({
          reviewRecoveryAlreadyAttempted: isSpentReviewParticipantRecoveryAttempt(run),
          reviewPreLaunchRetriesExhausted: true,
        }),
      ).toBe(true);
    });

    // Acceptance #2: the retry launched and crashed - it really did consume the attempt.
    it.each(["setup_failed", "opencode_exit_1", "adapter_failed"] as const)(
      "still blocks when the retry launched and failed (%s)",
      (errorCode) => {
        const run = recoveryRetryRun(errorCode);
        expect(isSpentReviewParticipantRecoveryAttempt(run)).toBe(true);
        expect(
          decidedBlock({
            reviewRecoveryAlreadyAttempted: isSpentReviewParticipantRecoveryAttempt(run),
          }),
        ).toBe(true);
      },
    );

    // Acceptance #3: a non-invokable or missing participant always blocks, regardless of
    // whether the retry was ever launched.
    it.each([
      { recoveryAgentPresent: false, recoveryAgentInvokable: true },
      { recoveryAgentPresent: true, recoveryAgentInvokable: false },
      { recoveryAgentPresent: false, recoveryAgentInvokable: false },
    ] as const)(
      "still blocks a non-invokable or missing participant (%o)",
      (agent) => {
        expect(
          decidedBlock({ reviewRecoveryAlreadyAttempted: false, ...agent }),
        ).toBe(true);
        expect(
          decidedBlock({ reviewRecoveryAlreadyAttempted: true, ...agent }),
        ).toBe(true);
      },
    );

    // Acceptance #4: the proof-of-life deferral path and its retry limit are unchanged.
    it("keeps the reviewParticipantDeferred proof-of-life path and its retry limit", () => {
      // A succeeded recovery retry (no dispatch_unlaunched) is still a spent attempt, so a
      // deferred proof-of-life reviewer still re-arms rather than blocks...
      expect(
        isSpentReviewParticipantRecoveryAttempt(recoveryRetryRun(null)),
      ).toBe(true);
      expect(
        decidedBlock({
          reviewRecoveryAlreadyAttempted: true,
          reviewParticipantDeferred: true,
          reviewDeferralRetriesExhausted: false,
        }),
      ).toBe(false);
      // ...until the deferral retry limit is exhausted, which still blocks.
      expect(
        decidedBlock({
          reviewRecoveryAlreadyAttempted: true,
          reviewParticipantDeferred: true,
          reviewDeferralRetriesExhausted: true,
        }),
      ).toBe(true);
      // A non-deferred spent attempt still blocks (no proof of life).
      expect(
        decidedBlock({
          reviewRecoveryAlreadyAttempted: true,
          reviewParticipantDeferred: false,
        }),
      ).toBe(true);
    });
  });

  describe("SUP-16658 typed review participant revalidation staleness", () => {
    const reviewStageId = randomUUID();
    const typedParticipantCloseNote =
      "Recovery action became stale because the source issue now has a typed review participant.";

    function reviewExecutionState(input: {
      agentId?: string | null;
      userId?: string | null;
      stageId?: string;
      returnAgentId?: string | null;
    }) {
      const currentParticipant =
        input.userId && !input.agentId
          ? { type: "user" as const, userId: input.userId, agentId: null }
          : { type: "agent" as const, agentId: input.agentId ?? null, userId: null };
      return {
        status: "pending" as const,
        currentStageId: input.stageId ?? reviewStageId,
        currentStageIndex: 0,
        currentStageType: "review" as const,
        currentParticipant,
        returnAssignee: {
          type: "agent" as const,
          agentId: input.returnAgentId ?? null,
          userId: null,
        },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      };
    }

    // An in_review source parked at a pending review stage held by a typed agent
    // participant — exactly the shape the SUP-16655 mint condition keys on.
    async function seedTypedReviewParticipant() {
      const seeded = await seedCompany();
      await db
        .update(issues)
        .set({
          status: "in_review",
          assigneeAgentId: seeded.coderId,
          executionState: reviewExecutionState({
            agentId: seeded.managerId,
            returnAgentId: seeded.coderId,
          }),
        })
        .where(eq(issues.id, seeded.sourceIssueId));
      const [issue] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, seeded.sourceIssueId));
      return { ...seeded, issue: issue! };
    }

    function mintReviewParticipantAction(input: {
      companyId: string;
      sourceIssueId: string;
      ownerAgentId: string;
      evidence: Record<string, unknown>;
    }) {
      return issueRecoveryActionService(db).upsertSourceScoped({
        companyId: input.companyId,
        sourceIssueId: input.sourceIssueId,
        kind: "stranded_assigned_issue",
        ownerType: "agent",
        ownerAgentId: input.ownerAgentId,
        cause: "execution_review_participant_recovery",
        fingerprint: `source_scoped_recovery:${input.companyId}:${input.sourceIssueId}:execution_review_participant_recovery`,
        evidence: input.evidence,
        nextAction: "Repair the failed review participant path.",
      });
    }

    function reviewStateAtMintEvidence(participantAgentId: string, stageId = reviewStageId) {
      return {
        stageId,
        participantType: "agent",
        participantAgentId,
        participantUserId: null,
      };
    }

    // The read projection is the path where the durable-source-change gate is
    // bypassed, so a bare GET is the faithful reproduction of the live stale
    // close (a human or scheduler merely reads the issue).
    async function readActiveRecovery(sourceIssueId: string) {
      const app = createApp();
      const res = await request(app)
        .get(`/api/issues/${sourceIssueId}/recovery-actions`)
        .expect(200);
      return res.body.active as { id: string } | null;
    }

    async function readActionRow(actionId: string) {
      const [row] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.id, actionId));
      return row!;
    }

    it("keeps a typed-participant action open on a bare read with no motion", async () => {
      const seeded = await seedTypedReviewParticipant();
      const svc = issueRecoveryActionService(db);
      const action = await mintReviewParticipantAction({
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        ownerAgentId: seeded.coderId,
        evidence: {
          latestRunId: "run-mint",
          reviewStateAtMint: reviewStateAtMintEvidence(seeded.managerId),
        },
      });
      expect(action).toMatchObject({ status: "active" });

      expect(await readActiveRecovery(seeded.sourceIssueId)).toMatchObject({
        id: action.id,
      });
      const row = await readActionRow(action.id);
      expect(row).toMatchObject({ status: "active", resolvedAt: null });
      expect(
        await svc.getActiveForIssue(seeded.companyId, seeded.sourceIssueId),
      ).toMatchObject({ id: action.id });
    });

    it("closes the action when a decision was recorded after mint (signal D)", async () => {
      const seeded = await seedTypedReviewParticipant();
      const action = await mintReviewParticipantAction({
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        ownerAgentId: seeded.coderId,
        evidence: { reviewStateAtMint: reviewStateAtMintEvidence(seeded.managerId) },
      });
      const mintedAt = (await readActionRow(action.id)).createdAt;
      const { issueExecutionDecisions } = await import("@paperclipai/db");
      await db.insert(issueExecutionDecisions).values({
        companyId: seeded.companyId,
        issueId: seeded.sourceIssueId,
        stageId: reviewStageId,
        stageType: "review",
        actorAgentId: seeded.managerId,
        outcome: "changes_requested",
        body: "Changes requested after the action was minted.",
        createdAt: new Date(mintedAt.getTime() + 60_000),
      });

      expect(await readActiveRecovery(seeded.sourceIssueId)).toBeNull();
      const row = await readActionRow(action.id);
      expect(row).toMatchObject({ status: "cancelled", outcome: "cancelled" });
      expect(row.resolutionNote).toBe(typedParticipantCloseNote);
    });

    it("closes the action when the review participant changed since mint (signal P)", async () => {
      const seeded = await seedTypedReviewParticipant();
      const action = await mintReviewParticipantAction({
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        ownerAgentId: seeded.coderId,
        evidence: { reviewStateAtMint: reviewStateAtMintEvidence(seeded.managerId) },
      });
      // A different agent now holds the stage.
      await db
        .update(issues)
        .set({
          executionState: reviewExecutionState({
            agentId: seeded.coderId,
            returnAgentId: seeded.coderId,
          }),
        })
        .where(eq(issues.id, seeded.sourceIssueId));

      expect(await readActiveRecovery(seeded.sourceIssueId)).toBeNull();
      expect((await readActionRow(action.id)).status).toBe("cancelled");
    });

    it("closes the action when the review stage changed since mint (signal P)", async () => {
      const seeded = await seedTypedReviewParticipant();
      const action = await mintReviewParticipantAction({
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        ownerAgentId: seeded.coderId,
        evidence: { reviewStateAtMint: reviewStateAtMintEvidence(seeded.managerId) },
      });
      await db
        .update(issues)
        .set({
          executionState: reviewExecutionState({
            agentId: seeded.managerId,
            returnAgentId: seeded.coderId,
            stageId: randomUUID(),
          }),
        })
        .where(eq(issues.id, seeded.sourceIssueId));

      expect(await readActiveRecovery(seeded.sourceIssueId)).toBeNull();
      expect((await readActionRow(action.id)).status).toBe("cancelled");
    });

    it("does not treat a completed reviewer run or a new comment as motion", async () => {
      const seeded = await seedTypedReviewParticipant();
      const action = await mintReviewParticipantAction({
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        ownerAgentId: seeded.coderId,
        evidence: { reviewStateAtMint: reviewStateAtMintEvidence(seeded.managerId) },
      });
      await seedHeartbeatRun({
        companyId: seeded.companyId,
        agentId: seeded.managerId,
        runId: randomUUID(),
        issueId: seeded.sourceIssueId,
        status: "succeeded",
      });
      await db.insert(issueComments).values({
        companyId: seeded.companyId,
        issueId: seeded.sourceIssueId,
        authorType: "agent",
        authorAgentId: seeded.managerId,
        body: "Still parked at the same review stage.",
      });

      expect(await readActiveRecovery(seeded.sourceIssueId)).toMatchObject({
        id: action.id,
      });
      expect((await readActionRow(action.id)).status).toBe("active");
    });

    it("falls through to the pending-interaction escape with no motion", async () => {
      const seeded = await seedTypedReviewParticipant();
      const action = await mintReviewParticipantAction({
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        ownerAgentId: seeded.coderId,
        evidence: { reviewStateAtMint: reviewStateAtMintEvidence(seeded.managerId) },
      });
      const { issueThreadInteractions } = await import("@paperclipai/db");
      await db.insert(issueThreadInteractions).values({
        companyId: seeded.companyId,
        issueId: seeded.sourceIssueId,
        kind: "request_confirmation",
        status: "pending",
        payload: { version: 1, prompt: "Confirm the recovery premise." },
      });

      expect(await readActiveRecovery(seeded.sourceIssueId)).toBeNull();
      const row = await readActionRow(action.id);
      expect(row.status).toBe("cancelled");
      expect(row.resolutionNote).toBe(
        "Recovery action became stale because the source issue now has a pending issue interaction.",
      );
    });

    it("falls through to the scheduled-monitor escape with no motion", async () => {
      const seeded = await seedTypedReviewParticipant();
      const action = await mintReviewParticipantAction({
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        ownerAgentId: seeded.coderId,
        evidence: { reviewStateAtMint: reviewStateAtMintEvidence(seeded.managerId) },
      });
      await db
        .update(issues)
        .set({ monitorNextCheckAt: new Date(Date.now() + 60 * 60 * 1000) })
        .where(eq(issues.id, seeded.sourceIssueId));

      expect(await readActiveRecovery(seeded.sourceIssueId)).toBeNull();
      const row = await readActionRow(action.id);
      expect(row.status).toBe("cancelled");
      expect(row.resolutionNote).toBe(
        "Recovery action became stale because the source issue now has a scheduled monitor.",
      );
    });

    it("keeps the legacy close for an action minted without reviewStateAtMint", async () => {
      const seeded = await seedTypedReviewParticipant();
      const action = await mintReviewParticipantAction({
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        ownerAgentId: seeded.coderId,
        evidence: { latestRunId: "run-legacy" },
      });

      expect(await readActiveRecovery(seeded.sourceIssueId)).toBeNull();
      const row = await readActionRow(action.id);
      expect(row.status).toBe("cancelled");
      expect(row.resolutionNote).toBe(typedParticipantCloseNote);
    });

    it("treats a recorded null reviewStateAtMint as motion when a participant appears", async () => {
      const seeded = await seedTypedReviewParticipant();
      const action = await mintReviewParticipantAction({
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        ownerAgentId: seeded.coderId,
        evidence: { latestRunId: "run-null", reviewStateAtMint: null },
      });

      expect(await readActiveRecovery(seeded.sourceIssueId)).toBeNull();
      const row = await readActionRow(action.id);
      expect(row.status).toBe("cancelled");
      expect(row.resolutionNote).toBe(typedParticipantCloseNote);
    });

    it("records reviewStateAtMint when escalating a typed review participant", async () => {
      const seeded = await seedTypedReviewParticipant();
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
      const runId = randomUUID();
      await seedHeartbeatRun({
        companyId: seeded.companyId,
        agentId: seeded.managerId,
        runId,
        issueId: seeded.sourceIssueId,
        status: "failed",
      });
      const [latestRun] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId));
      await recovery.escalateStrandedAssignedIssue({
        issue: seeded.issue,
        previousStatus: "in_review",
        latestRun: latestRun!,
        recoveryCause: "execution_review_participant_recovery",
      });

      const active = await issueRecoveryActionService(db).getActiveForIssue(
        seeded.companyId,
        seeded.sourceIssueId,
      );
      expect(active?.evidence.reviewStateAtMint).toEqual(
        reviewStateAtMintEvidence(seeded.managerId),
      );
    });

    it("records a null reviewStateAtMint when the source is not at a pending stage", async () => {
      const { companyId, coderId, sourceIssueId } = await seedCompany();
      const [issue] = await db
        .update(issues)
        .set({ status: "in_review", executionState: null })
        .where(eq(issues.id, sourceIssueId))
        .returning();
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });
      const runId = randomUUID();
      await seedHeartbeatRun({ companyId, agentId: coderId, runId, issueId: sourceIssueId, status: "failed" });
      const [latestRun] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId));
      await recovery.escalateStrandedAssignedIssue({
        issue: issue!,
        previousStatus: "in_review",
        latestRun: latestRun!,
        recoveryCause: "execution_review_participant_recovery",
      });

      const active = await issueRecoveryActionService(db).getActiveForIssue(companyId, sourceIssueId);
      expect(active?.evidence).toHaveProperty("reviewStateAtMint", null);
    });
  });
});
