import express from "express";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { HttpError, unprocessable } from "../errors.js";
import { normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { evaluateIssueContinuationPath, issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";
import { buildIssueBlockersResolvedWakeStateKey } from "../services/issue-dependency-wakeups.js";
import { reportUnexpectedRouteError } from "./helpers/report-unexpected-route-error.js";

vi.mock("../services/claude-code-version-failure.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/claude-code-version-failure.js")>(),
  readTaskClaudeCodeRetryBlock: vi.fn(async () => undefined),
}));

vi.mock("../services/claude-code-version-failure.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/claude-code-version-failure.js")>(),
  readTaskClaudeCodeRetryBlock: vi.fn(async () => undefined),
}));

vi.mock("../services/fast-responses.js", () => ({
  enqueueFastResponse: vi.fn(async () => undefined),
}));
vi.mock("../services/execution-blocker.js", () => ({
  getExecutionBlocker: vi.fn(async () => null),
}));

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdForUpdate: vi.fn(),
  assertCheckoutOwner: vi.fn(),
  update: vi.fn(),
  addComment: vi.fn(),
  getDependencyReadiness: vi.fn(),
  // Default: every wired blocker counts as unresolved, matching this suite's
  // pre-SUP-23854 semantics. Tests that exercise the all-done refusal
  // override this per-test.
  listUnresolvedBlockerIssueIds: vi.fn(
    async (_companyId: string, blockerIssueIds: string[]) => blockerIssueIds,
  ),
  getCurrentScheduledRetry: vi.fn(),
  findMentionedAgents: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
  getRelationSummaries: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
  isManagerOf: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async (_agentId: string, _wakeup: { reason?: string }): Promise<unknown> => undefined),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async (): Promise<unknown> => null),
  getActiveRunForAgent: vi.fn(async (): Promise<unknown> => null),
  getQueuedAssignmentRunForIssue: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
  cancelRun: vi.fn(async (): Promise<unknown> => null),
}));

const mockExecutionWorkspaceService = vi.hoisted(() => ({
  getStoredById: vi.fn(async (): Promise<unknown> => null),
  reopenClosedIsolatedExecutionWorkspaceForIssue: vi.fn(),
}));

vi.mock("../services/execution-workspaces.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/execution-workspaces.js")>(),
  executionWorkspaceService: () => mockExecutionWorkspaceService,
}));

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  list: vi.fn(),
  resolveByReference: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() =>
  vi.fn(async (_db: unknown, _input: { action?: string; details?: unknown }, ..._rest: unknown[]) => undefined),
);
const mockSyncCommentReferences = vi.hoisted(() => vi.fn(async () => undefined));
const mockTxInsertValues = vi.hoisted(() => vi.fn(async () => undefined));
const mockTxInsert = vi.hoisted(() =>
  vi.fn(() => ({ values: mockTxInsertValues })),
);
const mockTx = vi.hoisted(() => ({
  insert: mockTxInsert,
  select: () => mockDbSelect(),
}));
// SUP-17098: readAttributedLandingDischarge() in blocker-closure.ts runs
// `.where(...).orderBy(...).limit(1).then(...)` (clause 1) and
// `.where(...).limit(1).then(...)` (clause 2). This self-referential node
// supports both chains and still resolves `[]` when awaited, so the terminal
// `await ...where()` shape these routes tests already rely on is unchanged.
const makeDbSelectWhereNode = vi.hoisted(() => () => {
  const node: {
    orderBy: (...args: unknown[]) => unknown;
    limit: (...args: unknown[]) => unknown;
    for: () => Promise<Array<{ id: string }>>;
    then: (
      onFulfilled: (rows: unknown[]) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => unknown;
    catch: (onRejected?: (reason: unknown) => unknown) => unknown;
  } = {
    orderBy: () => node,
    limit: () => node,
    for: async () => [{ id: "comment-1" }],
    then: (
      onFulfilled: (rows: unknown[]) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve([]).then(onFulfilled, onRejected),
    catch: (onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve([]).catch(onRejected),
  };
  return node;
});
// Widened to any thenable row source so per-test overrides may return a bare
// `{ then }` node; the default node still supports every chained shape.
type DbSelectWhereNode = {
  then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) => unknown;
  [key: string]: unknown;
};
const mockDbSelectWhere = vi.hoisted(() => vi.fn((): DbSelectWhereNode => makeDbSelectWhereNode()));
// The done-transition guard resolves linked pull requests with a joined
// select. These route tests only need that lookup to answer "no linked PRs".
const mockDbSelectJoined = vi.hoisted(() => () => {
  const query: any = {};
  query.innerJoin = () => query;
  query.leftJoin = () => query;
  query.where = () => query;
  query.orderBy = () => query;
  query.then = (
    onFulfilled: (rows: unknown[]) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => Promise.resolve([]).then(onFulfilled, onRejected);
  return query;
});
const mockDbSelectFrom = vi.hoisted(() =>
  vi.fn((_table: unknown): { where: (...args: unknown[]) => unknown; innerJoin: () => unknown } => ({
    where: mockDbSelectWhere,
    innerJoin: mockDbSelectJoined,
  })),
);
const mockDbSelect = vi.hoisted(() =>
  vi.fn(() => ({ from: mockDbSelectFrom })),
);
const mockDb = vi.hoisted(() => ({
  select: mockDbSelect,
  transaction: vi.fn(async (fn: (tx: typeof mockTx) => Promise<unknown>) =>
    fn(mockTx),
  ),
}));
const mockFeedbackService = vi.hoisted(() => ({
  listIssueVotesForUser: vi.fn(async () => []),
  saveIssueVote: vi.fn(async () => ({
    vote: null,
    consentEnabledNow: false,
    sharingEnabled: false,
  })),
}));
const mockInstanceSettingsService = vi.hoisted(() => ({
  getGeneral: vi.fn(async () => ({ censorUsernameInLogs: false })),
  getExperimental: vi.fn(async () => ({ enableExternalObjects: false })),
  get: vi.fn(async () => ({
    id: "instance-settings-1",
    general: {
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "prompt",
    },
  })),
  listCompanyIds: vi.fn(async () => ["company-1"]),
}));
const mockRoutineService = vi.hoisted(() => ({
  syncRunStatusForIssue: vi.fn(async () => undefined),
}));
const mockIssueThreadInteractionService = vi.hoisted(() => ({
  expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
  expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
  expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
  listForIssue: vi.fn(async () => []),
}));
const mockIssueRecoveryActionService = vi.hoisted(() => ({
  getActiveForIssue: vi.fn(async (): Promise<unknown> => null),
  getLiveContinuationForIssue: vi.fn(async (): Promise<unknown> => null),
  // Present so that a test which returns a non-null active action exercises the
  // post-write revalidation instead of logging a "not a function" warning from
  // its catch. Returns a truthy row: `revalidateActiveSourceRecovery` warns on a
  // falsy resolve result.
  resolveActiveForIssue: vi.fn(async () => ({ id: "recovery-action-1", status: "cancelled" })),
}));
const mockIssueTreeControlService = vi.hoisted(() => ({
  getActivePauseHoldGate: vi.fn(async (): Promise<unknown> => null),
}));
const mockExternalObjectService = vi.hoisted(() => ({
  syncCommentSafely: vi.fn(async () => undefined),
  syncIssueSafely: vi.fn(async () => undefined),
}));
const mockObserveCrossIssueInfluence = vi.hoisted(() => vi.fn());
const mockCrossIssueInfluenceLimitError = vi.hoisted(() => vi.fn());
const mockCrossIssueInfluenceRunContextError = vi.hoisted(() => vi.fn());
const mockRunnerGoalService = vi.hoisted(() => ({
  projection: vi.fn(async () => null),
  act: vi.fn(),
}));

vi.mock("@paperclipai/shared/telemetry", () => ({
  trackAgentTaskCompleted: vi.fn(),
  trackErrorHandlerCrash: vi.fn(),
}));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: vi.fn(() => ({ track: vi.fn() })),
}));

vi.mock("../services/queued-interaction-response.js", () => ({
  hasQueuedInteractionResponse: vi.fn(async () => false),
}));

vi.mock("../services/access.js", () => ({
  accessService: () => mockAccessService,
}));

const mockSwarm = vi.hoisted(() => ({
  refusal: vi.fn(async (): Promise<string | null> => null),
  record: vi.fn(async () => undefined),
  // Stands in for the stored request record: marks every comment it is given.
  markers: vi.fn(async (_db: unknown, _companyId: string, _issueId: string, comments: Array<Record<string, unknown>>) =>
    comments.map(comment => ({ ...comment, nativeCommand: "swarm" }))),
}));
vi.mock("../services/antigravity-swarm.js", async () => ({
  ...await vi.importActual<object>("../services/antigravity-swarm.js"),
  ANTIGRAVITY_SWARM_COMMAND: "swarm",
  ANTIGRAVITY_SWARM_UNAVAILABLE: "antigravity_swarm_unavailable",
  antigravitySwarmCommentRefusal: mockSwarm.refusal,
  recordAntigravitySwarmRequest: mockSwarm.record,
  withAntigravitySwarmMarkers: mockSwarm.markers,
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
  logActivityInTransaction: mockLogActivity,
}));

vi.mock("../services/agents.js", () => ({
  agentService: () => mockAgentService,
}));

vi.mock("../services/feedback.js", () => ({
  feedbackService: () => mockFeedbackService,
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => mockHeartbeatService,
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => mockInstanceSettingsService,
}));

vi.mock("../services/issues.js", () => ({
  redactIssueCommentBody: (body: string) => body,
  recordedLostFutureMonitorCheck: () => false,
  issueService: () => mockIssueService,
}));

vi.mock("../services/routines.js", () => ({
  routineService: () => mockRoutineService,
}));

vi.mock("../services/runner-goals.js", () => ({
  runnerGoalService: () => mockRunnerGoalService,
  RunnerGoalActionError: class RunnerGoalActionError extends Error {},
  RunnerGoalConflictError: class RunnerGoalConflictError extends Error {},
}));

vi.mock("../services/index.js", () => ({
  companyService: () => ({
    getById: vi.fn(async () => ({ id: "company-1" })),
  }),
  accessService: () => mockAccessService,
  agentService: () => mockAgentService,
  companySkillService: () => ({
    completeTestRunForIssue: vi.fn(async () => null),
  }),
  documentAnnotationService: () => ({
    remapOpenThreadsForDocument: async () => [],
  }),
  documentService: () => ({}),
  executionWorkspaceService: () => mockExecutionWorkspaceService,
  feedbackService: () => mockFeedbackService,
  goalService: () => ({}),
  heartbeatService: () => mockHeartbeatService,
  instanceSettingsService: () => mockInstanceSettingsService,
  issueApprovalService: () => ({}),
  issueRecoveryActionService: () => mockIssueRecoveryActionService,
  issueReferenceService: () => ({
    deleteDocumentSource: async () => undefined,
    diffIssueReferenceSummary: () => ({
      addedReferencedIssues: [],
      removedReferencedIssues: [],
      currentReferencedIssues: [],
    }),
    emptySummary: () => ({ outbound: [], inbound: [] }),
    listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
    syncComment: mockSyncCommentReferences,
    syncDocument: async () => undefined,
    syncIssue: async () => undefined,
  }),
  issueService: () => mockIssueService,
  issueThreadInteractionService: () => mockIssueThreadInteractionService,
  issueTreeControlService: () => mockIssueTreeControlService,
  logActivity: mockLogActivity,
  logActivityInTransaction: mockLogActivity,
  projectService: () => ({}),
  routineService: () => mockRoutineService,
  workProductService: () => ({}),
}));

vi.mock("../services/external-objects.js", () => ({
  externalObjectService: () => mockExternalObjectService,
}));

const mockAgentTaskWorkspaceHoldRefusesStart = vi.hoisted(() => vi.fn(async (_db: unknown, _input: Record<string, string>) => false));
vi.mock("../services/remote-workspace-writer-hold.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/remote-workspace-writer-hold.js")>(),
  agentTaskWorkspaceHoldRefusesStart: mockAgentTaskWorkspaceHoldRefusesStart,
}));

vi.mock("../services/cross-issue-influence-limit.js", () => ({
  observeCrossIssueInfluence: mockObserveCrossIssueInfluence,
  crossIssueInfluenceLimitError: mockCrossIssueInfluenceLimitError,
  crossIssueInfluenceRunContextError: mockCrossIssueInfluenceRunContextError,
}));

// SUP-21902: this suite exercises reopen semantics against a fully mocked db, so
// the real Tier 2 origin predicate (which resolves heads through the commits API
// over a live database) cannot run here. The boundary mock keeps the contract
// enforceable for these fixtures: a close declaration must still carry the
// machine-checkable probe/head/post-merge shape, or the close fails. The real
// predicate is covered end-to-end by done-transition-guard.test.ts and the
// done-transition-guard-*-routes suites.
vi.mock("../services/done-transition-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/done-transition-guard.js")>();
  const TIER2_PREFIX = "Closed at Tier 2 (live):";
  const TIER2_PROBE_SHAPE = /^probe `[^`]+` head [0-9a-f]{7,40} post-merge: .+$/i;
  return {
    ...actual,
    evaluateDoneTierDeclaration: async (
      _db: unknown,
      _issue: unknown,
      accompanyingComment: string | null,
    ) => {
      const line = (accompanyingComment ?? "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.startsWith(TIER2_PREFIX));
      const malformed = {
        allowed: false,
        reason:
          "(reopen-suite tier boundary) Tier 2 declaration probe evidence is not in the machine-checkable shape.",
        tier: null,
        skipped: false,
        skipReason: null,
      };
      if (!line) return malformed;
      const evidence = line.slice(TIER2_PREFIX.length).trim();
      if (!TIER2_PROBE_SHAPE.test(evidence)) return malformed;
      return {
        allowed: true,
        reason: `Tier 2 declaration found: ${evidence}`,
        tier: "tier2",
        skipped: false,
        skipReason: null,
      };
    },
  };
});

function createApp() {
  const app = express();
  app.use(express.json());
  return app;
}

async function installActor(
  app: express.Express,
  actor?: Record<string, unknown>,
) {
  app.use((req, _res, next) => {
    (req as any).actor = actor ?? {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", issueRoutes(mockDb as any, {} as any));
  app.use(reportUnexpectedRouteError("issue-comment-reopen-routes"));
  app.use(errorHandler);
  return app;
}

async function normalizePolicy(input: {
  stages: Array<{
    id: string;
    type: "review" | "approval";
    participants: Array<
      { type: "agent"; agentId: string } | { type: "user"; userId: string }
    >;
  }>;
}) {
  const policy = normalizeIssueExecutionPolicy(input);
  if (!policy) throw new Error("Expected the fixture to normalize to an execution policy");
  return policy;
}

function makeIssue(
  status:
    | "backlog"
    | "todo"
    | "done"
    | "blocked"
    | "cancelled"
    | "in_progress"
    | "in_review",
) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "company-1",
    status,
    assigneeAgentId: "22222222-2222-4222-8222-222222222222",
    assigneeUserId: null,
    createdByUserId: "local-board",
    identifier: "PAP-580",
    title: "Comment reopen default",
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

function makeIssueUpdateReceipt(
  existing: ReturnType<typeof makeIssue>,
  patch: Record<string, unknown>,
) {
  const fields = Object.fromEntries(
    Object.entries(patch).filter(
      ([key]) => key !== "actorAgentId" && key !== "actorUserId",
    ),
  );
  const changes = Object.fromEntries(
    Object.entries(fields)
      .filter(
        ([key, value]) =>
          !Object.is(existing[key as keyof typeof existing], value),
      )
      .map(([key, value]) => [
        key,
        { from: existing[key as keyof typeof existing], to: value },
      ]),
  );
  return { ...existing, ...fields, changes };
}

function agentActor(agentId = "22222222-2222-4222-8222-222222222222") {
  return {
    type: "agent",
    agentId,
    companyId: "company-1",
    source: "agent_key",
    runId: "run-1",
  };
}

async function waitForWakeup(assertion: () => void) {
  await vi.waitFor(assertion);
}

function createAgentReviewPolicy(reviewerAgentId: string) {
  return normalizePolicy({
    stages: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        type: "review",
        participants: [{ type: "agent", agentId: reviewerAgentId }],
      },
    ],
  });
}

function createReviewIssue(policy: NonNullable<Awaited<ReturnType<typeof normalizePolicy>>>, reviewerAgentId: string) {
  return {
    ...makeIssue("todo"),
    status: "in_review",
    assigneeAgentId: reviewerAgentId,
    executionPolicy: policy,
    executionState: {
      status: "pending",
      currentStageId: policy.stages[0].id,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: reviewerAgentId },
      returnAssignee: {
        type: "agent",
        agentId: "22222222-2222-4222-8222-222222222222",
      },
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    },
  };
}

function createScheduledRetry() {
  return {
    runId: "retry-run-1",
    status: "scheduled_retry",
    agentId: "22222222-2222-4222-8222-222222222222",
    agentName: "CodexCoder",
    retryOfRunId: "source-run-1",
    scheduledRetryAt: new Date("2026-05-18T14:00:00.000Z"),
    scheduledRetryAttempt: 1,
    scheduledRetryReason: "transient_failure",
    error: null,
    errorCode: null,
  };
}

describe("issue comment reopen routes", () => {
  // `installActor` imports the route module lazily, so without this warm-up the
  // first test pays the one-time transform cost of `routes/issues.js` and its
  // import graph inside vitest's 5s testTimeout. On the loaded serial shard that
  // single cold import alone can reach ~5s and time the first test out. The
  // hooks get 30s (see server/vitest.config.ts), so warm the module cache here
  // and keep every test measuring only its own work.
  beforeAll(async () => {
    await import("../routes/issues.js");
    await import("../middleware/index.js");
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockIssueService.getById.mockReset();
    mockIssueService.getByIdForUpdate.mockReset();
    mockIssueService.assertCheckoutOwner.mockReset();
    mockIssueService.update.mockReset();
    mockIssueService.addComment.mockReset();
    mockIssueService.getDependencyReadiness.mockReset();
    mockIssueService.getCurrentScheduledRetry.mockReset();
    mockIssueService.findMentionedAgents.mockReset();
    mockIssueService.listWakeableBlockedDependents.mockReset();
    mockIssueService.getWakeableParentAfterChildCompletion.mockReset();
    mockAccessService.canUser.mockReset();
    mockAccessService.decide.mockReset();
    mockAccessService.hasPermission.mockReset();
    mockHeartbeatService.wakeup.mockReset();
    mockHeartbeatService.reportRunActivity.mockReset();
    mockHeartbeatService.getRun.mockReset();
    mockHeartbeatService.getActiveRunForAgent.mockReset();
    mockHeartbeatService.cancelRun.mockReset();
    mockExecutionWorkspaceService.getStoredById.mockReset().mockResolvedValue(null);
    mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue.mockReset();
    mockAgentService.getById.mockReset();
    mockAgentService.list.mockReset();
    mockAgentService.resolveByReference.mockReset();
    mockLogActivity.mockReset();
    mockSyncCommentReferences.mockReset().mockResolvedValue(undefined);
    mockFeedbackService.listIssueVotesForUser.mockReset();
    mockFeedbackService.saveIssueVote.mockReset();
    mockInstanceSettingsService.get.mockReset();
    mockInstanceSettingsService.listCompanyIds.mockReset();
    mockRoutineService.syncRunStatusForIssue.mockReset();
    mockIssueThreadInteractionService.listForIssue.mockReset();
    mockIssueRecoveryActionService.getActiveForIssue.mockReset();
    mockIssueRecoveryActionService.getLiveContinuationForIssue.mockReset();
    mockIssueTreeControlService.getActivePauseHoldGate.mockReset();
    mockExternalObjectService.syncCommentSafely.mockReset();
    mockExternalObjectService.syncIssueSafely.mockReset();
    mockObserveCrossIssueInfluence.mockReset();
    mockCrossIssueInfluenceLimitError.mockReset();
    mockCrossIssueInfluenceRunContextError.mockReset();
    mockTxInsertValues.mockReset();
    mockTxInsert.mockReset();
    mockDbSelect.mockReset();
    mockDbSelectFrom.mockReset();
    mockDbSelectWhere.mockReset();
    mockDb.transaction.mockReset();
    mockTxInsertValues.mockResolvedValue(undefined);
    mockTxInsert.mockImplementation(() => ({ values: mockTxInsertValues }));
    mockDbSelectWhere.mockImplementation(() => makeDbSelectWhereNode());
    mockDbSelectFrom.mockImplementation(((table: unknown) => {
      const name = getTableName(table as Parameters<typeof getTableName>[0]);
      if (name === "issues" || name === "agents") return { where: (condition: SQL) => {
        // The SUP-20121 author proof (origin_run_id / assignee-change
        // activity) matches nothing in these fixtures: no run authored them.
        if (name === "issues") {
          const conditionSql = new PgDialect().sqlToQuery(condition).sql;
          if (conditionSql.includes("origin_run_id") && conditionSql.includes("activity_log")) {
            const emptyQuery = {
              orderBy: () => emptyQuery,
              for: () => emptyQuery,
              then: (resolve: (rows: unknown[]) => unknown, reject?: (reason: unknown) => unknown) =>
                Promise.resolve([]).then(resolve, reject),
            };
            return emptyQuery;
          }
        }
        const ids = [...new Set(new PgDialect().sqlToQuery(condition).params
          .filter((value): value is string => typeof value === "string" && value !== "company-1"))];
        const rows = async () => name === "issues"
          ? (await Promise.all(ids.map(id => mockIssueService.getById(id)))).filter(row => row && ids.includes(row.id))
          : ids.map(id => ({ id, companyId: "company-1", permissions: null }));
        const query = {
          orderBy: () => query,
          for: () => query,
          limit: (count: number) => ({ then: (resolve: (rows: unknown[]) => unknown, reject?: (reason: unknown) => unknown) => rows().then(r => r.slice(0, count)).then(resolve, reject) }),
          offset: () => query,
          then: (resolve: (rows: unknown[]) => unknown, reject?: (reason: unknown) => unknown) =>
            rows().then(resolve, reject),
        };
        return query;
      } };
      if (name === "heartbeat_runs") return { where: vi.fn(() => {
        const query = mockDbSelectWhere();
        return { ...query, limit: vi.fn((count: number) => Promise.resolve(query).then(rows => rows.slice(0, count))) };
      }), innerJoin: mockDbSelectJoined };
      return { where: mockDbSelectWhere, innerJoin: mockDbSelectJoined };
    }) as never);
    mockDbSelect.mockImplementation(() => ({ from: mockDbSelectFrom }));
    mockDb.transaction.mockImplementation(
      async (fn: (tx: typeof mockTx) => Promise<unknown>) => fn(mockTx),
    );
    mockIssueService.getByIdForUpdate.mockImplementation(async () =>
      mockIssueService.getById(),
    );
    mockHeartbeatService.wakeup.mockResolvedValue(undefined);
    mockHeartbeatService.reportRunActivity.mockResolvedValue(undefined);
    mockHeartbeatService.getRun.mockResolvedValue(null);
    mockHeartbeatService.getActiveRunForAgent.mockResolvedValue(null);
    mockHeartbeatService.cancelRun.mockResolvedValue(null);
    mockExternalObjectService.syncCommentSafely.mockResolvedValue(undefined);
    mockExternalObjectService.syncIssueSafely.mockResolvedValue(undefined);
    mockObserveCrossIssueInfluence.mockResolvedValue({
      allowed: true,
      mode: "log_only",
      count: 1,
      cap: 20,
      enforceAt: "2026-08-11T00:00:00.000Z",
    });
    mockCrossIssueInfluenceLimitError.mockImplementation(
      (decision: { count: number; cap: number }) => ({
        error: `Cross-issue influence cap exceeded: this run is limited to ${decision.cap} cross-issue comments or updates`,
        details: {
          code: "cross_issue_influence_cap_exceeded",
          count: decision.count,
          cap: decision.cap,
        },
      }),
    );
    mockCrossIssueInfluenceRunContextError.mockImplementation(
      () =>
        new HttpError(
          403,
          "Agent issue comments and updates require a valid heartbeat run so cross-issue influence can be contained",
          { code: "cross_issue_influence_run_context_required" },
        ),
    );
    mockLogActivity.mockResolvedValue(undefined);
    mockFeedbackService.listIssueVotesForUser.mockResolvedValue([]);
    mockFeedbackService.saveIssueVote.mockResolvedValue({
      vote: null,
      consentEnabledNow: false,
      sharingEnabled: false,
    });
    mockInstanceSettingsService.get.mockResolvedValue({
      id: "instance-settings-1",
      general: {
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "prompt",
      },
    });
    mockInstanceSettingsService.listCompanyIds.mockResolvedValue(["company-1"]);
    mockRoutineService.syncRunStatusForIssue.mockResolvedValue(undefined);
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([]);
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(null);
    mockIssueRecoveryActionService.getLiveContinuationForIssue.mockResolvedValue(null);
    mockIssueTreeControlService.getActivePauseHoldGate.mockResolvedValue(null);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "hello",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: null,
      authorUserId: "local-board",
    });
    mockIssueService.findMentionedAgents.mockResolvedValue([]);
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      issueId: "11111111-1111-4111-8111-111111111111",
      blockerIssueIds: [],
      unresolvedBlockerIssueIds: [],
      unresolvedBlockerCount: 0,
      allBlockersDone: true,
      isDependencyReady: true,
    });
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(null);
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(
      null,
    );
    mockIssueService.assertCheckoutOwner.mockResolvedValue({
      adoptedFromRunId: null,
    });
    mockAccessService.canUser.mockResolvedValue(false);
    mockAccessService.decide.mockImplementation(
      async (input: { action?: string }) => {
        const allowed = input.action !== "tasks:manage_active_checkouts";
        return {
          allowed,
          action: input.action,
          reason: allowed ? "allow_explicit_grant" : "deny_missing_grant",
          explanation: allowed
            ? "Allowed by test grant."
            : "Missing active checkout override.",
        };
      },
    );
    mockAccessService.hasPermission.mockResolvedValue(false);
    mockAgentService.getById.mockResolvedValue(null);
    mockAgentService.list.mockResolvedValue([
      {
        id: "22222222-2222-4222-8222-222222222222",
        reportsTo: null,
        permissions: { canCreateAgents: false },
      },
      {
        id: "44444444-4444-4444-8444-444444444444",
        reportsTo: null,
        permissions: { canCreateAgents: false },
      },
    ]);
    mockAgentService.resolveByReference.mockImplementation(
      async (_companyId: string, reference: string) => {
        if (reference === "ambiguous-codex") {
          return { ambiguous: true, agent: null };
        }
        if (reference === "missing-codex") {
          return { ambiguous: false, agent: null };
        }
        if (reference === "codexcoder") {
          return {
            ambiguous: false,
            agent: { id: "33333333-3333-4333-8333-333333333333" },
          };
        }
        return {
          ambiguous: false,
          agent: { id: reference },
        };
      },
    );
  });

  it.each([
    ["post", true, true, 0], ["patch", true, true, 0], ["post", false, true, 1], ["patch", false, true, 1], ["post", true, false, 1],
  ] as const)("%s comment (agent author: %s) behind a refusing workspace hold (%s) wakes the assignee %i time(s)",
    async (method, agentAuthor, refuses, wakes) => {
      const issue = makeIssue("in_progress");
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch));
      mockAgentTaskWorkspaceHoldRefusesStart.mockReset().mockResolvedValue(refuses);
      if (method === "patch" && agentAuthor) {
        // Cross-agent PATCH needs an explicit active-checkout override; the
        // hold assertion below tests wake scheduling after authorization.
        mockAccessService.decide.mockResolvedValue({ allowed: true, action: "tasks:manage_active_checkouts",
          reason: "allow_explicit_grant", explanation: "Test checkout override." });
        mockAccessService.hasPermission.mockResolvedValue(true);
      }
      const app = request(await installActor(createApp(), agentAuthor
        ? { ...agentActor("33333333-3333-4333-8333-333333333333"), runId: "77777777-7777-4777-8777-777777777777" } : undefined));

      const res = method === "post" ? await app.post(`/api/issues/${issue.id}/comments`).send({ body: "note" })
        : await app.patch(`/api/issues/${issue.id}`).send({ comment: "note" });

      expect(res.status, JSON.stringify(res.body)).toBe(method === "post" ? 201 : 200);
      if (agentAuthor) await vi.waitFor(() => expect(mockAgentTaskWorkspaceHoldRefusesStart).toHaveBeenCalledWith(mockDb,
        { companyId: issue.companyId, issueId: issue.id, agentId: issue.assigneeAgentId }));
      else expect(mockAgentTaskWorkspaceHoldRefusesStart).not.toHaveBeenCalled();
      await new Promise(resolve => setImmediate(resolve));
      await vi.waitFor(() => expect(mockHeartbeatService.wakeup.mock.calls.filter(([agentId, wake]) =>
        agentId === issue.assigneeAgentId && wake.reason === "issue_commented")).toHaveLength(wakes));
    });

  it.each([[true, 0], [false, 1]] as const)(
    "an agent PATCH moving a blocked task to todo with a comment behind a refusing workspace hold (%s) wakes the assignee %i time(s)",
    async (refuses, wakes) => {
      const issue = makeIssue("blocked");
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch));
      mockAgentTaskWorkspaceHoldRefusesStart.mockReset().mockResolvedValue(refuses);
      mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
        allowed: true, action: input.action,
        reason: "allow_visible_issue_write", explanation: "Allowed by the shared visible-issue write rule." }));
      mockAccessService.hasPermission.mockResolvedValue(true);
      const app = request(await installActor(createApp(),
        { ...agentActor("33333333-3333-4333-8333-333333333333"), runId: "77777777-7777-4777-8777-777777777777" }));

      const res = await app.patch(`/api/issues/${issue.id}`).send({ comment: "note", status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAgentTaskWorkspaceHoldRefusesStart).toHaveBeenCalledTimes(1);
      await new Promise(resolve => setImmediate(resolve));
      expect(mockHeartbeatService.wakeup.mock.calls.filter(([agentId]) => agentId === issue.assigneeAgentId)).toHaveLength(wakes);
    });

  it.each(["comment", "update"])("accepts an authorized cross-task %s without restoring the target's files", async operation => {
    const issue = { ...makeIssue("done"), executionWorkspaceId: "33333333-3333-4333-8333-333333333333" };
    const actor = { ...agentActor(), source: "agent_jwt", runId: "66666666-6666-4666-8666-666666666666" };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockResolvedValue({ ...issue, status: "todo" });
    mockHeartbeatService.getRun.mockResolvedValue({ id: actor.runId, agentId: actor.agentId,
      companyId: issue.companyId, status: "running", runtimeMode: "native",
      nativeIssueId: "55555555-5555-4555-8555-555555555555", contextSnapshot: {} });
    mockExecutionWorkspaceService.getStoredById.mockResolvedValue({ id: issue.executionWorkspaceId,
      companyId: issue.companyId, sourceIssueId: issue.id, mode: "isolated_workspace", status: "archived",
      closedAt: new Date("2020-01-01T00:00:00Z"), cleanupReason: "issue_terminal" });
    // A scanner's run may change this task, but cannot execute in its workspace.
    mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue.mockRejectedValue(
      new HttpError(403, "Task workspace run identity is unavailable"));
    const app = request(await installActor(createApp(), actor));
    const response = operation === "comment"
      ? await app.post(`/api/issues/${issue.id}/comments`).send({ body: "New regression evidence", resume: true })
      : await app.patch(`/api/issues/${issue.id}`).send({ comment: "New regression evidence", resume: true });

    expect(response.status, JSON.stringify(response.body)).toBe(operation === "comment" ? 201 : 200);
    expect(mockIssueService.update.mock.calls[0]?.slice(0, 2))
      .toEqual([issue.id, expect.objectContaining({ status: "todo" })]);
    expect(mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue).not.toHaveBeenCalled();
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(issue.assigneeAgentId,
      expect.objectContaining({ payload: expect.objectContaining({ issueId: issue.id }) })));
  });

  it("finishes missing reference and activity writes for an accepted comment", async () => {
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    const selectFrom = mockDbSelectFrom.getMockImplementation()!;
    mockDbSelectFrom.mockImplementation((table) => getTableName(table as Parameters<typeof getTableName>[0]) === "issue_comments"
      ? { where: vi.fn(() => Object.assign(Promise.resolve([{ id: "comment-1" }]), { for: async () => [{ id: "comment-1" }] })) } as any : selectFrom(table));
    const response = await request(await installActor(createApp())).post(`/api/issues/${issue.id}/comments`)
      .send({ body: "hello", clientRequestId: "77777777-7777-4777-8777-777777777777" });
    expect(response.status).toBe(201);
    expect(mockSyncCommentReferences).toHaveBeenCalledWith("comment-1", expect.anything());
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.comment_added", details: expect.objectContaining({ commentId: "comment-1" }),
    }), expect.anything());
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it.each([false, true])("returns a retained comment before reopening completed work (changed body=%s)", async (changed) => {
    const issue = makeIssue("done");
    const requestId = "77777777-7777-4777-8777-777777777777";
    mockIssueService.getById.mockResolvedValue(issue);
    const selectFrom = mockDbSelectFrom.getMockImplementation()!;
    mockDbSelectFrom.mockImplementation((table) => getTableName(table as Parameters<typeof getTableName>[0]) === "issue_comments"
      ? { where: vi.fn(() => Object.assign(Promise.resolve([{ id: "comment-1" }]), { for: async () => [{ id: "comment-1" }] })) } as any : getTableName(table as Parameters<typeof getTableName>[0]) === "activity_log"
        ? { where: async () => [{ id: "activity-1" }] } as any : selectFrom(table));
    if (changed) mockIssueService.addComment.mockRejectedValue(new HttpError(409, "Message request ID was already used for different content"));
    const response = await request(await installActor(createApp())).post(`/api/issues/${issue.id}/comments`)
      .send({ body: changed ? "Changed body" : "hello", clientRequestId: requestId });
    expect(response.status).toBe(changed ? 409 : 201);
    if (!changed) expect(response.body.id).toBe("comment-1");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("treats reopen=true as a no-op when the issue is already open", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("todo"),
        ...patch,
      }),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        comment: "hello",
        reopen: true,
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      });

    expect(res.status).toBe(200);
    expect(res.body.assigneeAgentId).toBe(
      "33333333-3333-4333-8333-333333333333",
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.not.objectContaining({ reopened: true }),
      }),
    );
  });

  it("binds explicit attachments in the same transaction as a PATCH comment reassignment", async () => {
    const issue = makeIssue("todo");
    const id = "9af8228f-0be7-45ae-a104-6fbe0af6f1d3";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch),
    );
    const res = await request(await installActor(createApp()))
      .patch(`/api/issues/${issue.id}`)
      .send({
        comment: "Inspect the file",
        commentClientRequestId: "77777777-7777-4777-8777-777777777777",
        attachmentIds: [id],
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      });
    expect(res.status).toBe(200);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issue.id,
      expect.not.objectContaining({ attachmentIds: expect.anything() }),
      mockTx,
    );
    expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      issue.id,
      "Inspect the file",
      expect.anything(),
      expect.objectContaining({ attachmentIds: [id], clientRequestId: "77777777-7777-4777-8777-777777777777" }),
      mockTx,
    );
  });

  it("rejects attachment IDs without a PATCH comment before updating or waking", async () => {
    const issue = makeIssue("todo");
    mockIssueService.getById.mockResolvedValue(issue);
    const res = await request(await installActor(createApp()))
      .patch(`/api/issues/${issue.id}`)
      .send({
        attachmentIds: [],
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      });
    expect(res.status).toBe(400);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("does not dispatch a wake or fallback comment when transactional attachment binding fails", async () => {
    const issue = makeIssue("todo");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch),
    );
    mockIssueService.addComment.mockRejectedValueOnce(
      new HttpError(409, "Attachment is already bound"),
    );
    const res = await request(await installActor(createApp()))
      .patch(`/api/issues/${issue.id}`)
      .send({
        comment: "Inspect",
        attachmentIds: ["9af8228f-0be7-45ae-a104-6fbe0af6f1d3"],
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      });
    expect(res.status).toBe(409);
    expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("implicitly reopens closed issues via the PATCH comment path when reassigning to an agent", async () => {
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        comment: "hello",
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        status: "todo",
        actorAgentId: null,
        actorUserId: "local-board",
      }),
      expect.anything(),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({
          reopened: true,
          reopenedFrom: "done",
          status: "todo",
        }),
      }),
    );
  });

  it("resolves assignee shortnames before updating an issue", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("todo"),
        ...patch,
      }),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "hello", assigneeAgentId: "codexcoder" });

    expect(res.status).toBe(200);
    expect(mockAgentService.resolveByReference).toHaveBeenCalledWith(
      "company-1",
      "codexcoder",
    );
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      }),
      expect.anything(),
    );
  });

  // SUP-16694: the combined status+seat PATCH is the sanctioned one-write
  // backlog-promotion shape. It must classify its wake `issue_assigned`, exactly
  // like a seat-only write — the route never emits `reason: "other"`. (The
  // `other` projection in diagnostics is a SKIP reason overwriting the stored
  // reason, not an emission shape.)
  it("emits issue_assigned for a seat-only PATCH (control shape)", async () => {
    const issue = makeIssue("todo");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ assigneeAgentId: "33333333-3333-4333-8333-333333333333" });

    expect(res.status).toBe(200);
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "33333333-3333-4333-8333-333333333333",
        expect.objectContaining({
          source: "assignment",
          reason: "issue_assigned",
        }),
      ),
    );
  });

  it("emits issue_assigned for a combined status+seat PATCH (promotion shape)", async () => {
    const issue = makeIssue("backlog");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        status: "todo",
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      });

    expect(res.status).toBe(200);
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "33333333-3333-4333-8333-333333333333",
        expect.objectContaining({
          source: "assignment",
          reason: "issue_assigned",
        }),
      ),
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      "33333333-3333-4333-8333-333333333333",
      expect.objectContaining({ reason: "issue_status_changed" }),
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      "33333333-3333-4333-8333-333333333333",
      expect.objectContaining({ reason: "other" }),
    );
  });

  it("rejects ambiguous assignee shortnames", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ assigneeAgentId: "ambiguous-codex" });

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("ambiguous");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("rejects missing assignee shortnames", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ assigneeAgentId: "missing-codex" });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Agent not found");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });
  it("reopens closed issues via the PATCH comment path", async () => {
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        comment: "hello",
        reopen: true,
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        status: "todo",
        actorAgentId: null,
        actorUserId: "local-board",
      }),
      expect.anything(),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({
          reopened: true,
          reopenedFrom: "done",
          status: "todo",
        }),
      }),
    );
  });

  it("implicitly reopens closed issues via POST comments when an agent is assigned", async () => {
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch),
    );

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "hello" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({
          reason: "issue_reopened_via_comment",
          payload: expect.objectContaining({
            reopenedFrom: "done",
          }),
        }),
      ),
    );
  });

  // SUP-15065: a comment-triggered reopen that reaches the assignee but is not
  // dispatched (skipped/deferred, or the enqueue throws) must not leave the card in
  // `todo` with no run AND no trace. The route records the non-dispatch so the
  // operator can see why the reopen did not start a run.
  function findUndispatchedWakeActivity() {
    return mockLogActivity.mock.calls.find(
      (call) => (call[1] as { action?: string }).action === "issue.wake_not_dispatched",
    );
  }

  it("records an activity row when a reopen wake is not dispatched", async () => {
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) =>
      makeIssueUpdateReceipt(issue, patch));
    mockHeartbeatService.wakeup.mockResolvedValue(null);

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "please continue" });

    expect(res.status).toBe(201);
    await waitForWakeup(() => {
      const call = findUndispatchedWakeActivity();
      expect(call).toBeDefined();
    });
    expect(findUndispatchedWakeActivity()?.[1]?.details).toEqual(
      expect.objectContaining({
        agentId: "22222222-2222-4222-8222-222222222222",
        wakeupReason: "issue_reopened_via_comment",
        outcome: "not_dispatched",
      }),
    );
  });

  it("records an activity row when a reopen wake throws", async () => {
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) =>
      makeIssueUpdateReceipt(issue, patch));
    mockHeartbeatService.wakeup.mockRejectedValue(new Error("responsible_user_unresolved"));

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "please continue" });

    expect(res.status).toBe(201);
    await waitForWakeup(() => {
      const call = findUndispatchedWakeActivity();
      expect(call).toBeDefined();
    });
    expect(findUndispatchedWakeActivity()?.[1]?.details).toEqual(
      expect.objectContaining({
        agentId: "22222222-2222-4222-8222-222222222222",
        wakeupReason: "issue_reopened_via_comment",
        outcome: "error",
        error: "responsible_user_unresolved",
      }),
    );
  });

  it("does not record an undispatched-wake row when the reopen wake dispatches a run", async () => {
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) =>
      makeIssueUpdateReceipt(issue, patch));
    mockHeartbeatService.wakeup.mockResolvedValue({ id: "run-xyz", status: "queued" });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "please continue" });

    expect(res.status).toBe(201);
    await waitForWakeup(() => {
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({ reason: "issue_reopened_via_comment" }),
      );
    });
    expect(findUndispatchedWakeActivity()).toBeUndefined();
  });

  describe("SUP-14756: comment-reopen routes the status write through the execution-policy transition", () => {
    // The exact recorded SUP-14590 shape: a `done`/`cancelled` card that still
    // carries a `completed` executionState plus an executionPolicy whose live
    // stage differs from the retired revision the state points at. Before the
    // fix, the comment-reopen wrote only `status: "todo"` and left the state
    // `completed`, so no later PATCH could fire the done->non-terminal reset.
    // A `blocked` card instead carries no executionState (a card parked mid-
    // dependency has no active stage).
    function sup14590Issue(status: "done" | "cancelled" | "blocked") {
      return {
        ...makeIssue(status),
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            {
              id: "33333333-4444-4555-8666-777777777777",
              type: "review",
              participants: [{ type: "agent", agentId: "44444444-4444-4444-8444-444444444444" }],
              approvalsNeeded: 1,
            },
          ],
        },
        executionState:
          status === "blocked"
            ? null
            : {
                status: "completed",
                currentStageId: null,
                currentStageIndex: null,
                currentStageType: null,
                currentParticipant: null,
                returnAssignee: null,
                completedStageIds: ["00000000-0000-4000-8000-000000000001"],
                skippedStageIds: [],
                lastDecisionId: null,
                lastDecisionOutcome: null,
              },
      };
    }

    async function reopenViaComment(issue: ReturnType<typeof makeIssue>) {
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch));
      return request(await installActor(createApp()))
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body: "please continue" });
    }

    it("reopens a done card via comment and nulls the completed executionState in the same write", async () => {
      const issue = sup14590Issue("done");
      const res = await reopenViaComment(issue);

      expect(res.status).toBe(201);
      // One write carries both the status reset and the executionState reset.
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        "11111111-1111-4111-8111-111111111111",
        expect.objectContaining({ status: "todo", executionState: null }),
      );
      // The activity row now records the executionState change — the missing
      // key was the only tell that the transition had been skipped.
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.updated",
          details: expect.objectContaining({
            status: "todo",
            reopened: true,
            reopenedFrom: "done",
            executionState: null,
          }),
        }),
      );
      // The done/cancelled reset prunes the retired-revision completedStageIds;
      // that prune is audited exactly like the PATCH and auto-approve paths do
      // (issue.execution_stage_ids_pruned).
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.execution_stage_ids_pruned",
          details: expect.objectContaining({
            issueId: "11111111-1111-4111-8111-111111111111",
            droppedStageIds: ["00000000-0000-4000-8000-000000000001"],
          }),
        }),
      );

      // AC4 follow-through: with executionState nulled, a re-delivery to
      // in_review arms the first live stage fresh — a participant is selected
      // and the retired-revision completedStageIds do not carry over.
      const { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy } =
        await import("../services/issue-execution-policy.js");
      const policy = normalizeIssueExecutionPolicy(issue.executionPolicy);
      const redelivery = applyIssueExecutionPolicyTransition({
        issue: { ...issue, status: "todo", executionState: null },
        policy,
        previousPolicy: policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: null, userId: "local-board" },
        commentBody: null,
      });
      const armed = redelivery.patch.executionState as {
        status: string;
        currentStageId: string | null;
        currentParticipant: unknown;
        completedStageIds: string[] | null;
      };
      expect(armed.status).toBe("pending");
      expect(armed.currentStageId).toBe("33333333-4444-4555-8666-777777777777");
      expect(armed.currentParticipant).not.toBeNull();
      expect(armed.completedStageIds ?? []).not.toContain("00000000-0000-4000-8000-000000000001");
    });

    it("reopens a cancelled card via comment identically (nulls the completed executionState)", async () => {
      const issue = sup14590Issue("cancelled");
      const res = await reopenViaComment(issue);

      expect(res.status).toBe(201);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        "11111111-1111-4111-8111-111111111111",
        expect.objectContaining({ status: "todo", executionState: null }),
      );
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          details: expect.objectContaining({
            reopened: true,
            reopenedFrom: "cancelled",
            executionState: null,
          }),
        }),
      );
      // Same prune-audit parity as the done reopen: the retired completedStageIds
      // are dropped and recorded via issue.execution_stage_ids_pruned.
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.execution_stage_ids_pruned",
          details: expect.objectContaining({
            issueId: "11111111-1111-4111-8111-111111111111",
            droppedStageIds: ["00000000-0000-4000-8000-000000000001"],
          }),
        }),
      );
    });

    it("reopens a blocked card via comment without writing executionState (transition returns an empty patch)", async () => {
      const issue = sup14590Issue("blocked");
      const res = await reopenViaComment(issue);

      expect(res.status).toBe(201);
      // No executionState is written for a non-terminal (blocked) reopen: the
      // transition returns an empty patch and the write is status-only.
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        "11111111-1111-4111-8111-111111111111",
        { status: "todo" },
      );
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          details: expect.objectContaining({
            reopened: true,
            reopenedFrom: "blocked",
            status: "todo",
          }),
        }),
      );
      // Nothing is pruned for a blocked reopen (empty transition patch), so no
      // execution_stage_ids_pruned audit row is written.
      expect(mockLogActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.execution_stage_ids_pruned" }),
      );
    });
  });

  describe("comment-reopen of a blocked card that carries an armed monitor", () => {
    function blockedMonitoredIssue() {
      return {
        ...makeIssue("blocked"),
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [],
          monitor: {
            nextCheckAt: "2099-01-01T00:00:00.000Z",
            notes: "Waiting on the external deploy",
            scheduledBy: "assignee",
          },
        },
        executionState: null,
        monitorNextCheckAt: new Date("2099-01-01T00:00:00.000Z"),
      };
    }

    it("stores a plain board comment, reopens to todo, and clears the monitor instead of refusing with 422", async () => {
      const issue = blockedMonitoredIssue();
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch));

      const res = await request(await installActor(createApp()))
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body: "unblocking note" });

      expect(res.status).toBe(201);
      expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      const [, patch] = mockIssueService.update.mock.calls[0] as unknown as [string, Record<string, unknown>];
      expect(patch.status).toBe("todo");
      expect(patch.monitorNextCheckAt).toBeNull();
      expect(patch.executionPolicy).not.toHaveProperty("monitor");
    });

    it("stores a comment-only board PATCH, reopens to todo, and clears the monitor instead of refusing with 422", async () => {
      const issue = blockedMonitoredIssue();
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getByIdForUpdate.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch));

      const res = await request(await installActor(createApp()))
        .patch("/api/issues/11111111-1111-4111-8111-111111111111")
        .send({ comment: "unblocking note" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      const [, patch] = mockIssueService.update.mock.calls[0] as unknown as [string, Record<string, unknown>];
      expect(patch.status).toBe("todo");
      expect(patch.monitorNextCheckAt).toBeNull();
      expect(patch.executionPolicy).not.toHaveProperty("monitor");
    });

    it("still refuses an explicit PATCH status=todo that keeps the monitor", async () => {
      const issue = blockedMonitoredIssue();
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getByIdForUpdate.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch));

      const res = await request(await installActor(createApp()))
        .patch("/api/issues/11111111-1111-4111-8111-111111111111")
        .send({ status: "todo", comment: "moving to todo" });

      expect(res.status).toBe(422);
      expect(res.body.error).toContain("Monitor can only be scheduled");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });
  });

  it("allows default-open non-assignee POST comments on closed issues without reopening", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "hello",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: "33333333-3333-4333-8333-333333333333",
      authorUserId: null,
    });
    mockAccessService.decide.mockImplementation(
      async (input: { action?: string }) => ({
        allowed: input.action !== "tasks:manage_active_checkouts",
        action: input.action,
        reason:
          input.action === "issue:comment"
            ? "allow_visible_issue_write"
            : "allow_explicit_grant",
        explanation: "Allowed by the shared visible-issue write rule.",
      }),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        source: "agent_key",
        runId: "77777777-7777-4777-8777-777777777777",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "hello" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("allows mention-granted non-assignee agent POST comments on closed issues without reopening", async () => {
    const mentionedAgentId = "33333333-3333-4333-8333-333333333333";
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "I can answer the mention without reopening.",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: mentionedAgentId,
      authorUserId: null,
    });
    mockAccessService.decide.mockImplementation(
      async (input: { action?: string }) => {
        const allowed = input.action === "issue:read" || input.action === "issue:comment";
        return {
          allowed,
          action: input.action,
          reason: allowed ? "allow_issue_mention_grant" : "deny_missing_grant",
          explanation: allowed
            ? "Allowed by a mention-scoped issue comment grant."
            : "Missing permission.",
        };
      },
    );

    const res = await request(
      await installActor(createApp(), agentActor(mentionedAgentId)),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "I can answer the mention without reopening." });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    expect(mockAccessService.decide).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "issue:mutate" }),
    );
  });

  it.each([
    ["resume", { resume: true }],
    ["reopen", { reopen: true }],
  ])(
    // Mention grants are append-only; explicit lifecycle intent still requires mutation authority.
    "denies mention-granted non-assignee agent POST comments on closed issues with %s intent",
    async (_name, intent) => {
      const mentionedAgentId = "33333333-3333-4333-8333-333333333333";
      mockIssueService.getById.mockResolvedValue(makeIssue("done"));
      mockIssueService.addComment.mockResolvedValue({
        id: "comment-1",
        issueId: "11111111-1111-4111-8111-111111111111",
        companyId: "company-1",
        body: "Please continue this closed issue.",
        createdAt: new Date(),
        updatedAt: new Date(),
        authorAgentId: mentionedAgentId,
        authorUserId: null,
      });
      mockAccessService.decide.mockImplementation(
        async (input: { action?: string }) => {
          const allowed = input.action === "issue:read" || input.action === "issue:comment";
          return {
            allowed,
            action: input.action,
            reason: allowed
              ? "allow_issue_mention_grant"
              : "deny_missing_grant",
            explanation: allowed
              ? "Allowed by a mention-scoped issue comment grant."
              : "Missing permission.",
          };
        },
      );

      const res = await request(
        await installActor(createApp(), agentActor(mentionedAgentId)),
      )
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body: "Please continue this closed issue.", ...intent });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      // The actor holds a mention grant, so it can read the issue -- naming
      // visibility here would send it to ask for access it already has.
      expect(res.body.details.code).toBe("issue_write_no_grant");
      // Plan §6: name the boundary, who can act, and the sanctioned path.
      expect(res.body.error).toContain("Issue write grant");
      expect(res.body.error).toContain("Who can act:");
      expect(res.body.details.sanctionedPath).toContain("Ask a user to widen visibility");
      expect(mockAccessService.decide).toHaveBeenCalledWith(
        expect.objectContaining({ action: "issue:comment" }),
      );
      expect(mockAccessService.decide).toHaveBeenCalledWith(
        expect.objectContaining({ action: "issue:mutate" }),
      );
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    },
  );

  // POST self-comment from the assignee agent on a done issue with explicit
  // reopen=true is the same log-class signal — the guard must suppress reopen.
  it("does not reopen via POST comment+reopen when the assignee agent is the actor on a done issue", async () => {
    const assigneeAgentId = "22222222-2222-4222-8222-222222222222";
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch),
    );
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "log line",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: assigneeAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: assigneeAgentId,
        companyId: "company-1",
        runId: "run-self",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "log line", reopen: true });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "issue_reopened_via_comment" }),
    );
  });

  // Same guard on cancelled status — explicit resume must use `resume: true`,
  // a log-class self-comment with `reopen: true` is not a reopen signal.
  it("rejects bare agent reopen requests on cancelled issues before writing a comment", async () => {
    const assigneeAgentId = "22222222-2222-4222-8222-222222222222";
    mockIssueService.getById.mockResolvedValue(makeIssue("cancelled"));
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("cancelled"),
        ...patch,
      }),
    );
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "log line",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: assigneeAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: assigneeAgentId,
        companyId: "company-1",
        runId: "run-self",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "log line", reopen: true });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      "Cancelled issues must be restored through the dedicated restore flow",
    );
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "issue_reopened_via_comment" }),
    );
  });

  // The guard must block explicit reopen=true + comment by the assignee agent
  // on their own done issue (assignee self-comments are log lines, not reopen
  // signals; explicit resume intent is delivered via `resume: true` instead).
  it("does not reopen via PATCH comment+reopen when the assignee agent is the actor on a done issue", async () => {
    const assigneeAgentId = "22222222-2222-4222-8222-222222222222";
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("done"),
        ...patch,
      }),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: assigneeAgentId,
        companyId: "company-1",
        runId: "run-self",
      }),
    )
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "log line", reopen: true });

    expect(res.status).toBe(200);
    expect(mockLogActivity).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({ reopened: true }),
      }),
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "issue_reopened_via_comment" }),
    );
  });

  // The guard compares against the issue's current assignee, not the requested
  // one — so an admin agent reassigning a different agent's terminal issue to
  // themselves with comment + reopen=true still reopens as today (AC-3).
  it("still reopens a done issue via PATCH when a different agent reassigns to self with reopen=true", async () => {
    const otherAgentId = "33333333-3333-4333-8333-333333333333";
    mockAccessService.decide.mockImplementation(
      async (input: { action?: string }) => ({
        allowed: true,
        action: input.action,
        reason: "allow_explicit_grant",
        explanation: "Allowed by test grant.",
      }),
    );
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: otherAgentId,
        companyId: "company-1",
        runId: "run-other",
      }),
    )
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        comment: "taking over",
        reopen: true,
        assigneeAgentId: otherAgentId,
      });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        assigneeAgentId: otherAgentId,
        status: "todo",
      }),
      mockTx,
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({
          reopened: true,
          reopenedFrom: "done",
          status: "todo",
        }),
      }),
    );
  });

  it("moves assigned blocked issues back to todo via POST comments", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("blocked"));
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("blocked"),
        ...patch,
      }),
    );

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "please continue" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({
          reason: "issue_reopened_via_comment",
          payload: expect.objectContaining({
            commentId: "comment-1",
            reopenedFrom: "blocked",
            mutation: "comment",
          }),
          contextSnapshot: expect.objectContaining({
            issueId: "11111111-1111-4111-8111-111111111111",
            wakeCommentId: "comment-1",
            wakeReason: "issue_reopened_via_comment",
            reopenedFrom: "blocked",
          }),
        }),
      ),
    );
  });

  it("records a signed-in user's /swarm request and marks the assignee's wake with it", async () => {
    mockSwarm.refusal.mockResolvedValue(null);
    mockIssueService.getById.mockResolvedValue(makeIssue("blocked"));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({ ...makeIssue("blocked"), ...patch }));
    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "two helpers write a.txt and b.txt", nativeCommand: "swarm" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: "comment-1", nativeCommand: "swarm" });
    // Written in the same transaction as the comment, so neither can exist without the other.
    expect(mockSwarm.record).toHaveBeenCalledWith(mockTx, expect.objectContaining({ commentId: "comment-1", userId: "local-board" }));
    expect(mockIssueService.addComment).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.anything(), mockTx);
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ contextSnapshot: expect.objectContaining({ antigravitySwarmCommentId: "comment-1" }) }),
    ));
  });

  it("refuses an unavailable /swarm in plain language and posts nothing", async () => {
    mockSwarm.refusal.mockResolvedValue("Swarm is not turned on for this Paperclip.");
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "do it", nativeCommand: "swarm" });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: "Swarm is not turned on for this Paperclip.", code: "antigravity_swarm_unavailable" });
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty request", "", /no request/],
    ["no request", "  ", /no request/],
    ["a request that is too long", "x".repeat(16_001), /too long/],
  ])("refuses a /swarm with %s at submit and posts nothing", async (_name, body, message) => {
    mockSwarm.refusal.mockResolvedValue(null);
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body, nativeCommand: "swarm" });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: expect.stringMatching(message), code: "antigravity_swarm_unavailable" });
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockSwarm.record).not.toHaveBeenCalled();
  });

  it("still rejects an empty ordinary comment with the validation error it always had", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "" });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "Validation error",
      details: [expect.objectContaining({ code: "too_small", minimum: 1, path: ["body"] })] });
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("returns the original receipt for an accepted /swarm resent after the setting was turned off, starting nothing twice", async () => {
    // The first send committed but its response was lost; then the swarm setting was turned off.
    mockSwarm.refusal.mockResolvedValue("Swarm is not turned on for this Paperclip.");
    const issue = makeIssue("todo");
    mockIssueService.getById.mockResolvedValue(issue);
    const selectFrom = mockDbSelectFrom.getMockImplementation()!;
    mockDbSelectFrom.mockImplementation((table) => getTableName(table as Parameters<typeof getTableName>[0]) === "issue_comments"
      ? { where: vi.fn(() => Object.assign(Promise.resolve([{ id: "comment-1" }]), { for: async () => [{ id: "comment-1" }] })) } as any
      : getTableName(table as Parameters<typeof getTableName>[0]) === "activity_log" ? { where: async () => [{ id: "activity-1" }] } as any : selectFrom(table));
    const response = await request(await installActor(createApp())).post(`/api/issues/${issue.id}/comments`)
      .send({ body: "two helpers", nativeCommand: "swarm", clientRequestId: "77777777-7777-4777-8777-777777777777" });
    expect(response.status).toBe(201);
    expect(response.body.id).toBe("comment-1");
    // The resent receipt carries the same marker as the first send, from the stored record.
    expect(response.body.nativeCommand).toBe("swarm");
    expect(mockSwarm.markers).toHaveBeenCalledWith(expect.anything(), issue.companyId, issue.id, [expect.objectContaining({ id: "comment-1" })]);
    expect(mockSwarm.record).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("accepts a swarm request only from a signed-in user", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    const res = await request(await installActor(createApp(), { type: "agent", agentId: "33333333-3333-4333-8333-333333333333", companyId: "company-1" }))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "do it", nativeCommand: "swarm" });
    expect(res.status).toBe(403);
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("moves in-progress issues with a scheduled retry back to todo via POST human comments", async () => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "retry-run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(createScheduledRetry());
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }),
    );
    mockHeartbeatService.cancelRun.mockResolvedValue({
      id: "retry-run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "cancelled",
    });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "I added the missing detail; please continue." });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
      "retry-run-1",
      "Cancelled because a comment superseded the scheduled retry",
      expect.objectContaining({
        expectedStatus: "scheduled_retry",
        errorCode: "scheduled_retry_superseded",
        eventMessage: "run cancelled because a comment superseded the scheduled retry",
        eventPayload: { issueId: expect.any(String) },
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({
          status: "todo",
          scheduledRetrySupersededByComment: true,
          scheduledRetryRunId: "retry-run-1",
          cancelledScheduledRetryRunId: "retry-run-1",
        }),
      }),
    );
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({
          reason: "issue_commented",
          payload: expect.objectContaining({
            commentId: "comment-1",
            mutation: "comment",
          }),
          contextSnapshot: expect.objectContaining({
            wakeReason: "issue_commented",
            source: "issue.comment",
          }),
        }),
      ),
    );
  });

  it.each([
    ["post", "queued"],
    ["post", "running"],
    ["patch", "queued"],
    ["patch", "running"],
  ] as const)("preserves a %s comment's %s retry execution", async (method, status) => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "retry-run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue({
      ...createScheduledRetry(),
      status,
    });
    mockIssueService.update.mockImplementation(async (_id, patch) => ({ ...issue, ...patch }));

    const app = await installActor(createApp());
    const res = method === "post"
      ? await request(app).post(`/api/issues/${issue.id}/comments`).send({ body: "Recovery evidence is attached." })
      : await request(app).patch(`/api/issues/${issue.id}`).send({ comment: "Recovery evidence is attached." });

    expect(res.status).toBe(method === "post" ? 201 : 200);
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalledWith(issue.id, expect.objectContaining({ status: "todo" }));
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      issue.assigneeAgentId,
      expect.objectContaining({ reason: "issue_commented" }),
    ));
  });

  it.each(["post", "patch"] as const)("keeps the task active when a retry is promoted during a %s comment", async method => {
    const issue = { ...makeIssue("in_progress"), executionRunId: "retry-run-1" };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(createScheduledRetry());
    mockHeartbeatService.cancelRun.mockResolvedValue({ id: "retry-run-1", status: "running" });
    mockIssueService.update.mockImplementation(async (_id, patch) => ({ ...issue, ...patch }));
    const app = await installActor(createApp());

    const res = method === "post"
      ? await request(app).post(`/api/issues/${issue.id}/comments`).send({ body: "Additional context for the active run." })
      : await request(app).patch(`/api/issues/${issue.id}`).send({ comment: "Additional context for the active run." });

    expect(res.status).toBe(method === "post" ? 201 : 200);
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
      "retry-run-1",
      "Cancelled because a comment superseded the scheduled retry",
      expect.objectContaining({
        expectedStatus: "scheduled_retry",
        errorCode: "scheduled_retry_superseded",
        eventMessage: "run cancelled because a comment superseded the scheduled retry",
        eventPayload: { issueId: expect.any(String) },
      }),
    );
    expect(mockIssueService.update).not.toHaveBeenCalledWith(issue.id, expect.objectContaining({ status: "todo" }));
    expect(mockLogActivity).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "heartbeat.cancelled" }));
    await waitForWakeup(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      issue.assigneeAgentId, expect.objectContaining({ reason: "issue_commented" }),
    ));
  });

  it("does not move scheduled-retry issues to todo when POST comment retry cancellation fails", async () => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "retry-run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(createScheduledRetry());
    mockHeartbeatService.cancelRun.mockRejectedValue(
      new Error("cancel failed"),
    );

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "I added the missing detail; please continue." });

    expect(res.status).toBe(500);
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
      "retry-run-1",
      "Cancelled because a comment superseded the scheduled retry",
      expect.objectContaining({
        expectedStatus: "scheduled_retry",
        errorCode: "scheduled_retry_superseded",
        eventMessage: "run cancelled because a comment superseded the scheduled retry",
        eventPayload: { issueId: expect.any(String) },
      }),
    );
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "issue.updated" }),
    );
  });

  it("keeps ordinary in-progress POST human comments in progress when no scheduled retry exists", async () => {
    const issue = makeIssue("in_progress");
    mockIssueService.getById.mockResolvedValue(issue);

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Checking in without retry state." });

    expect(res.status).toBe(201);
    expect(mockIssueService.getCurrentScheduledRetry).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({
          reason: "issue_commented",
        }),
      ),
    );
  });

  it("skips the assignee wakeup when the issue is concurrently cancelled while the comment is being written", async () => {
    const app = await installActor(createApp());
    // First call is the route's pre-insert fetch; second is the wake-decision
    // re-fetch. A stale wake decision would use the first (open, assigned)
    // snapshot instead of the second (cancelled) one.
    mockIssueService.getById
      .mockResolvedValueOnce(makeIssue("in_progress"))
      .mockResolvedValueOnce(makeIssue("cancelled"));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-race-cancel",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "Still working on this?",
    });

    const res = await request(app)
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Still working on this?" });

    expect(res.status).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalled();
    // Give any (incorrect) fire-and-forget wakeup a moment to fire before asserting its absence.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("wakes the freshly reassigned agent, not the pre-insert snapshot's assignee, when the issue is concurrently reassigned", async () => {
    const app = await installActor(createApp());
    const reassignedAgentId = "44444444-4444-4444-8444-444444444444";
    mockIssueService.getById
      .mockResolvedValueOnce(makeIssue("in_progress"))
      .mockResolvedValueOnce({
        ...makeIssue("in_progress"),
        assigneeAgentId: reassignedAgentId,
      });
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-race-reassign",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "Status update",
    });

    const res = await request(app)
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Status update" });

    expect(res.status).toBe(201);
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        reassignedAgentId,
        expect.objectContaining({ reason: "issue_commented" }),
      ),
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.anything(),
    );
  });

  it("keeps the comment write successful and falls back to the in-hand snapshot when the wake re-fetch fails", async () => {
    const app = await installActor(createApp());
    // The comment is already committed before the wake-decision re-fetch runs.
    // If that best-effort re-fetch throws, the route must still return 201 for
    // the persisted comment (a 5xx would invite a retry that duplicates it) and
    // fall back to the in-hand snapshot so a legitimate wake isn't dropped.
    mockIssueService.getById
      .mockResolvedValueOnce(makeIssue("in_progress"))
      .mockRejectedValueOnce(new Error("transient read failure"));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-refetch-fail",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "Still here?",
    });

    const res = await request(app)
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Still here?" });

    expect(res.status).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalled();
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({ reason: "issue_commented" }),
      ),
    );
  });

  it("passes validated comment presentation fields to trusted board comment writes", async () => {
    const app = await installActor(createApp());
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      authorType: "user",
      authorAgentId: null,
      authorUserId: "local-board",
      body: "Paperclip needs a disposition before this issue can continue.",
      presentation: {
        kind: "system_notice",
        tone: "warning",
        detailsDefaultOpen: false,
      },
      metadata: {
        version: 1,
        sections: [
          {
            rows: [
              {
                type: "key_value",
                label: "Cause",
                value: "successful_run_missing_state",
              },
            ],
          },
        ],
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockIssueService.findMentionedAgents.mockResolvedValue([]);

    const metadata = {
      version: 1,
      sections: [
        {
          rows: [
            {
              type: "key_value",
              label: "Cause",
              value: "successful_run_missing_state",
            },
          ],
        },
      ],
    };
    const presentation = { kind: "system_notice", tone: "warning" };
    const res = await request(app)
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({
        body: "Paperclip needs a disposition before this issue can continue.",
        presentation,
        metadata,
      });

    expect(res.status).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "Paperclip needs a disposition before this issue can continue.",
      {
        agentId: undefined,
        userId: "local-board",
        runId: null,
        onBehalfOfUserId: undefined,
      },
      {
        attachmentIds: undefined,
        authorType: "user",
        authorizationReason: "allow_board_actor",
        clientRequestId: undefined,
        mirrorToSlack: true, boardApiKeyId: null,
        presentation: {
          kind: "system_notice",
          tone: "warning",
          detailsDefaultOpen: false,
        },
        metadata,
        sourceTrust: null,
      },
      mockTx,
    );
  });

  it("rejects structured comment presentation fields from agent-authenticated writes", async () => {
    const app = await installActor(createApp(), agentActor());
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));

    const res = await request(app)
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({
        body: "Hidden details",
        presentation: { kind: "system_notice", tone: "warning" },
        metadata: {
          version: 1,
          sections: [
            {
              rows: [
                {
                  type: "key_value",
                  label: "Cause",
                  value: "covert_channel_attempt",
                },
              ],
            },
          ],
        },
      });

    expect(res.status).toBe(403);
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("derives compact presentation for comments from source-scoped recovery runs", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("in_progress"));
    mockDbSelectWhere.mockImplementation(() => ({
      then: (
        onFulfilled: (rows: unknown[]) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) =>
        Promise.resolve([
          {
            id: "run-1",
            companyId: "company-1",
            agentId: "22222222-2222-4222-8222-222222222222",
            contextSnapshot: {
              wakeReason: "source_scoped_recovery_action",
              recoveryCause: "process_lost",
            },
          },
        ]).then(onFulfilled, onRejected),
    }));

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({
        body: "Recovered the execution path.\nHanded back to the original owner.",
      });

    expect(res.status).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "Recovered the execution path.\nHanded back to the original owner.",
      {
        agentId: "22222222-2222-4222-8222-222222222222",
        userId: undefined,
        runId: "run-1",
        onBehalfOfUserId: null,
      },
      expect.objectContaining({
        attachmentIds: undefined,
        authorType: "agent",
        presentation: {
          kind: "system_notice",
          tone: "info",
          title: "Recovered the execution path.",
          detailsDefaultOpen: false,
          density: "compact",
        },
      }),
      mockDb,
    );
  });

  it("leaves normal agent comments without derived presentation", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("in_progress"));

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Normal work update." });

    expect(res.status).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "Normal work update.",
      {
        agentId: "22222222-2222-4222-8222-222222222222",
        userId: undefined,
        runId: "run-1",
        onBehalfOfUserId: null,
      },
      expect.objectContaining({ attachmentIds: undefined, presentation: null }),
      mockDb,
    );
  });

  it("keeps successful-run missing-state recovery comments fully visible", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("in_progress"));
    mockDbSelectWhere.mockImplementation(() => ({
      then: (
        onFulfilled: (rows: unknown[]) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) =>
        Promise.resolve([
          {
            id: "run-1",
            companyId: "company-1",
            agentId: "22222222-2222-4222-8222-222222222222",
            contextSnapshot: {
              wakeReason: "source_scoped_recovery_action",
              recoveryCause: "successful_run_missing_state",
            },
          },
        ]).then(onFulfilled, onRejected),
    }));

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "The run completed; here is the required summary." });

    expect(res.status).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "The run completed; here is the required summary.",
      {
        agentId: "22222222-2222-4222-8222-222222222222",
        userId: undefined,
        runId: "run-1",
        onBehalfOfUserId: null,
      },
      expect.objectContaining({ attachmentIds: undefined, presentation: null }),
      mockDb,
    );
  });

  it("rejects invalid comment metadata before writing a comment", async () => {
    const app = await installActor(createApp());
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));

    const res = await request(app)
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({
        body: "Invalid metadata",
        metadata: { version: 1, arbitrary: true },
      });

    expect(res.status).toBe(400);
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("does not move dependency-blocked issues to todo via POST comments", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("blocked"));
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      issueId: "11111111-1111-4111-8111-111111111111",
      blockerIssueIds: ["33333333-3333-4333-8333-333333333333"],
      unresolvedBlockerIssueIds: ["33333333-3333-4333-8333-333333333333"],
      unresolvedBlockerCount: 1,
      allBlockersDone: false,
      isDependencyReady: false,
    });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "what is happening?" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({
          reason: "issue_commented",
          payload: expect.objectContaining({
            commentId: "comment-1",
            mutation: "comment",
          }),
          contextSnapshot: expect.objectContaining({
            issueId: "11111111-1111-4111-8111-111111111111",
            wakeCommentId: "comment-1",
            wakeReason: "issue_commented",
          }),
        }),
      ),
    );
  });

  it("does not implicitly reopen a blocked issue via PATCH when the same request wires blockers", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("blocked"));
    mockIssueService.getRelationSummaries.mockResolvedValue({
      blockedBy: [],
      blocks: [],
    });
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      issueId: "11111111-1111-4111-8111-111111111111",
      blockerIssueIds: [],
      unresolvedBlockerIssueIds: [],
      unresolvedBlockerCount: 0,
      allBlockersDone: true,
      isDependencyReady: true,
    });
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("blocked"),
        ...patch,
      }),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        blockedByIssueIds: ["33333333-3333-4333-8333-333333333333"],
        comment: "wired the dependency this issue is waiting on",
      });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalled();
    const patch = mockIssueService.update.mock.calls[0][1] as Record<
      string,
      unknown
    >;
    expect(patch.status).toBeUndefined();
    expect(patch.blockedByIssueIds).toEqual([
      "33333333-3333-4333-8333-333333333333",
    ]);
  });

  it("still implicitly reopens a blocked issue via PATCH when the same request clears blockers", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("blocked"));
    mockIssueService.getRelationSummaries.mockResolvedValue({
      blockedBy: [],
      blocks: [],
    });
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      issueId: "11111111-1111-4111-8111-111111111111",
      blockerIssueIds: [],
      unresolvedBlockerIssueIds: [],
      unresolvedBlockerCount: 0,
      allBlockersDone: true,
      isDependencyReady: true,
    });
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("blocked"),
        ...patch,
      }),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        blockedByIssueIds: [],
        comment: "nothing left to wait on, please continue",
      });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalled();
    const patch = mockIssueService.update.mock.calls[0][1] as Record<
      string,
      unknown
    >;
    expect(patch.status).toBe("todo");
  });

  it("does not implicitly reopen closed issues via POST comments when no agent is assigned", async () => {
    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("done"),
      assigneeAgentId: null,
      assigneeUserId: "local-board",
    });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "hello" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not implicitly reopen done issues via POST comments when the comment runId matches the issue's checkout run", async () => {
    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("done"),
      checkoutRunId: "run-same-as-actor",
      executionRunId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "board",
        userId: "local-board",
        companyIds: ["company-1"],
        source: "local_implicit",
        isInstanceAdmin: false,
        runId: "run-same-as-actor",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Done — final note from the run that owns the issue" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
    );
  });

  it("does not implicitly reopen done issues via POST comments when the comment runId matches the issue's execution run", async () => {
    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("done"),
      checkoutRunId: null,
      executionRunId: "run-same-as-actor",
    });

    const res = await request(
      await installActor(createApp(), {
        type: "board",
        userId: "local-board",
        companyIds: ["company-1"],
        source: "local_implicit",
        isInstanceAdmin: false,
        runId: "run-same-as-actor",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Done — note from the still-active execution run" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
    );
  });

  it("still implicitly reopens done issues via POST comments when the comment runId differs from the issue's owning run", async () => {
    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("done"),
      checkoutRunId: "run-owning",
      executionRunId: "run-owning",
    });
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("done"),
        ...patch,
      }),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "board",
        userId: "local-board",
        companyIds: ["company-1"],
        source: "local_implicit",
        isInstanceAdmin: false,
        runId: "run-different",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "Real human follow-up — please reopen" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
  });

  it("does not implicitly reopen done issues via the PATCH comment path when actor runId matches the issue's checkout run", async () => {
    const issue = {
      ...makeIssue("done"),
      checkoutRunId: "run-same-as-actor",
      executionRunId: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
      }),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "board",
        userId: "local-board",
        companyIds: ["company-1"],
        source: "local_implicit",
        isInstanceAdmin: false,
        runId: "run-same-as-actor",
      }),
    )
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "Done — final note from the run that owns the issue" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
    );
  });

  it("moves assigned blocked issues back to todo via the PATCH comment path", async () => {
    const issue = makeIssue("blocked");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "please continue" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "todo",
        actorAgentId: null,
        actorUserId: "local-board",
      }),
      expect.anything(),
    );
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({
          reason: "issue_reopened_via_comment",
          payload: expect.objectContaining({
            commentId: "comment-1",
            reopenedFrom: "blocked",
            mutation: "comment",
          }),
        }),
      ),
    );
  });

  it("moves in-progress issues with a scheduled retry back to todo via the PATCH comment path", async () => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "retry-run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(createScheduledRetry());
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }),
    );
    mockHeartbeatService.cancelRun.mockResolvedValue({
      id: "retry-run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "cancelled",
    });

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "Retry window is over; please continue." });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "todo",
        actorAgentId: null,
        actorUserId: "local-board",
      }),
      expect.anything(),
    );
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
      "retry-run-1",
      "Cancelled because a comment superseded the scheduled retry",
      expect.objectContaining({
        expectedStatus: "scheduled_retry",
        errorCode: "scheduled_retry_superseded",
        eventMessage: "run cancelled because a comment superseded the scheduled retry",
        eventPayload: { issueId: expect.any(String) },
      }),
    );
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({
          reason: "issue_commented",
          payload: expect.objectContaining({
            commentId: "comment-1",
            mutation: "comment",
          }),
        }),
      ),
    );
  });

  it("does not move scheduled-retry issues to todo when PATCH comment retry cancellation fails", async () => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "retry-run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(createScheduledRetry());
    mockHeartbeatService.cancelRun.mockRejectedValue(
      new Error("cancel failed"),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "Retry window is over; please continue." });

    expect(res.status).toBe(500);
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
      "retry-run-1",
      "Cancelled because a comment superseded the scheduled retry",
      expect.objectContaining({
        expectedStatus: "scheduled_retry",
        errorCode: "scheduled_retry_superseded",
        eventMessage: "run cancelled because a comment superseded the scheduled retry",
        eventPayload: { issueId: expect.any(String) },
      }),
    );
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "issue.updated" }),
    );
  });

  it("rejects non-assignee agent PATCH comments on closed issues", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "hello",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: "33333333-3333-4333-8333-333333333333",
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("done"),
        ...patch,
      }),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        source: "agent_key",
        runId: "88888888-8888-4888-8888-888888888888",
      }),
    )
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "hello" });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("does not move dependency-blocked issues to todo via the PATCH comment path", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("blocked"));
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      issueId: "11111111-1111-4111-8111-111111111111",
      blockerIssueIds: ["33333333-3333-4333-8333-333333333333"],
      unresolvedBlockerIssueIds: ["33333333-3333-4333-8333-333333333333"],
      unresolvedBlockerCount: 1,
      allBlockersDone: false,
      isDependencyReady: false,
    });
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("blocked"),
        ...patch,
      }),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "what is happening?" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        actorAgentId: null,
        actorUserId: "local-board",
      }),
      expect.anything(),
    );
    expect(mockIssueService.update).not.toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({ status: "todo" }),
      expect.anything(),
    );
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({
          reason: "issue_commented",
          payload: expect.objectContaining({
            commentId: "comment-1",
            mutation: "comment",
          }),
        }),
      ),
    );
  });

  it("wakes the assignee when an assigned blocked issue moves back to todo", async () => {
    const issue = makeIssue("blocked");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({
          source: "automation",
          triggerDetail: "system",
          reason: "issue_status_changed",
          payload: expect.objectContaining({
            issueId: "11111111-1111-4111-8111-111111111111",
            mutation: "update",
          }),
        }),
      ),
    );
  });

  it("wakes the assignee when a board user moves an assigned review back to todo", async () => {
    const issue = makeIssue("in_review");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1),
    );
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        source: "automation",
        triggerDetail: "system",
        reason: "issue_status_changed",
        payload: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          mutation: "update",
        }),
        requestedByActorType: "user",
        requestedByActorId: "local-board",
        contextSnapshot: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          source: "issue.status_change",
        }),
      }),
    );
  });

  it("does not wake the assignee when the assignee agent moves its own review back to todo", async () => {
    const issue = makeIssue("in_review");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }),
    );

    const res = await request(await installActor(createApp(), agentActor()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("does not enqueue a resume wake when an unassigned review moves back to todo", async () => {
    const issue = { ...makeIssue("in_review"), assigneeAgentId: null };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("keeps the existing backlog to todo assignee wake", async () => {
    const issue = makeIssue("backlog");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1),
    );
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({ reason: "issue_status_changed" }),
    );
  });

  it("wakes the assignee when an assigned done issue moves back to todo", async () => {
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "todo" });

    expect(res.status).toBe(200);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        source: "automation",
        triggerDetail: "system",
        reason: "issue_status_changed",
        payload: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          mutation: "update",
        }),
        contextSnapshot: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          source: "issue.status_change",
        }),
      }),
    );
  });

  it("explicit same-agent resume works through the PATCH comment path", async () => {
    const issue = makeIssue("done");
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) =>
        makeIssueUpdateReceipt(issue, patch),
    );

    const res = await request(await installActor(createApp(), agentActor()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "please validate the follow-up", resume: true });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "todo",
        actorAgentId: "22222222-2222-4222-8222-222222222222",
        actorUserId: null,
      }),
      mockTx,
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.comment_added",
        details: expect.objectContaining({
          commentId: "comment-1",
          resumeIntent: true,
          followUpRequested: true,
        }),
      }),
    );
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_reopened_via_comment",
        requestedByActorType: "agent",
        requestedByActorId: "22222222-2222-4222-8222-222222222222",
        payload: expect.objectContaining({
          commentId: "comment-1",
          reopenedFrom: "done",
          resumeIntent: true,
          followUpRequested: true,
        }),
      }),
    );
  });

  it("keeps generic same-agent comments on closed issues inert", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "follow-up note without intent" });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("explicit same-agent resume comments reopen closed issues and mark the wake payload", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("done"),
        ...patch,
      }),
    );

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "please validate the follow-up", resume: true });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.comment_added",
        details: expect.objectContaining({
          commentId: "comment-1",
          resumeIntent: true,
          followUpRequested: true,
        }),
      }),
    );
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        reason: "issue_reopened_via_comment",
        payload: expect.objectContaining({
          commentId: "comment-1",
          reopenedFrom: "done",
          resumeIntent: true,
          followUpRequested: true,
        }),
        contextSnapshot: expect.objectContaining({
          wakeReason: "issue_reopened_via_comment",
          resumeIntent: true,
          followUpRequested: true,
        }),
      }),
    );
  });

  it("refuses explicit agent resume intent from a peer with only a visible-write decision", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("done"),
        ...patch,
      }),
    );
    mockAccessService.decide.mockImplementation(
      async (input: { action?: string }) => ({
        allowed: input.action !== "tasks:manage_active_checkouts",
        action: input.action,
        reason:
          input.action === "issue:comment" || input.action === "issue:mutate"
            ? "allow_visible_issue_write"
            : "deny_missing_grant",
        explanation: "Allowed by the shared visible-issue write rule.",
      }),
    );

    const res = await request(
      await installActor(
        createApp(),
        agentActor("44444444-4444-4444-8444-444444444444"),
      ),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "restart someone else's work", resume: true });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("bounds a cross-agent reply loop: peer comments wake and assignee self-replies do not", async () => {
    const agentA = "44444444-4444-4444-8444-444444444444";
    const agentB = "22222222-2222-4222-8222-222222222222";

    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("todo"),
      assigneeAgentId: agentB,
    });
    let res = await request(await installActor(createApp(), agentActor(agentA)))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "A asks B for input" });
    expect(res.status).toBe(201);
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        agentB,
        expect.objectContaining({
          reason: "issue_commented",
          requestedByActorType: "agent",
          requestedByActorId: agentA,
        }),
      ),
    );

    mockHeartbeatService.wakeup.mockClear();
    res = await request(await installActor(createApp(), agentActor(agentB)))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "B replies on B's own issue" });
    expect(res.status).toBe(201);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();

    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("todo"),
      assigneeAgentId: agentA,
    });
    res = await request(await installActor(createApp(), agentActor(agentB)))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "B explicitly comments back on A's issue" });
    expect(res.status).toBe(201);
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        agentA,
        expect.objectContaining({
          reason: "issue_commented",
          requestedByActorType: "agent",
          requestedByActorId: agentB,
        }),
      ),
    );
  });

  it.each([
    [
      "comment",
      (app: express.Express) =>
        request(app)
          .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
          .send({ body: "cross-issue attempt 21" }),
    ],
    [
      "update",
      (app: express.Express) =>
        request(app)
          .patch("/api/issues/11111111-1111-4111-8111-111111111111")
          .send({ title: "cross-issue attempt 21" }),
    ],
  ] as const)(
    "fails closed when a run exceeds the cross-issue %s cap",
    async (kind, sendRequest) => {
      const agentA = "44444444-4444-4444-8444-444444444444";
      // Assigned to the actor: the cross-issue cap is the gate under test, not
      // the assignee-ownership boundary one gate earlier.
      mockIssueService.getById.mockResolvedValue({
        ...makeIssue("todo"),
        assigneeAgentId: "44444444-4444-4444-8444-444444444444",
      });
      mockHeartbeatService.getRun.mockResolvedValue({
        id: "run-1",
        companyId: "company-1",
        agentId: agentA,
        responsibleUserId: null,
        contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      });
      mockObserveCrossIssueInfluence.mockResolvedValue({
        allowed: false,
        mode: "enforce",
        count: 21,
        cap: 20,
        enforceAt: "2026-08-11T00:00:00.000Z",
      });

      const res = await sendRequest(
        await installActor(createApp(), agentActor(agentA)),
      );

      expect(res.status).toBe(429);
      expect(res.body.error).toContain(
        "limited to 20 cross-issue comments or updates",
      );
      expect(mockObserveCrossIssueInfluence).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          runId: "run-1",
          agentId: agentA,
          targetIssueId: "11111111-1111-4111-8111-111111111111",
          kind,
        }),
      );
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["hide", "2026-08-04T18:00:00.000Z"],
    ["unhide", null],
  ] as const)(
    "counts a cross-issue %s PATCH before mutation",
    async (_label, hiddenAt) => {
      const agentA = "44444444-4444-4444-8444-444444444444";
      // Assigned to the actor: the cross-issue counter is the gate under test.
      mockIssueService.getById.mockResolvedValue({
        ...makeIssue("todo"),
        assigneeAgentId: "44444444-4444-4444-8444-444444444444",
        hiddenAt:
          hiddenAt === null ? new Date("2026-08-04T17:00:00.000Z") : null,
      });
      mockObserveCrossIssueInfluence.mockResolvedValue({
        allowed: false,
        mode: "enforce",
        count: 21,
        cap: 20,
        enforceAt: "2026-08-11T00:00:00.000Z",
      });

      const res = await request(
        await installActor(createApp(), agentActor(agentA)),
      )
        .patch("/api/issues/11111111-1111-4111-8111-111111111111")
        .send({ hiddenAt });

      expect(res.status).toBe(429);
      expect(res.body.error).toContain(
        "limited to 20 cross-issue comments or updates",
      );
      expect(mockObserveCrossIssueInfluence).toHaveBeenCalledTimes(1);
      expect(mockObserveCrossIssueInfluence).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ kind: "update" }),
      );
      expect(mockIssueService.update).not.toHaveBeenCalled();
    },
  );

  it("counts bundled cross-issue PATCH updates and comments separately before mutation", async () => {
    const agentA = "44444444-4444-4444-8444-444444444444";
    // Assigned to the actor: the cross-issue counter is the gate under test, not
    // the assignee-ownership boundary one gate earlier.
    mockIssueService.getById.mockResolvedValue({
      ...makeIssue("todo"),
      assigneeAgentId: "44444444-4444-4444-8444-444444444444",
    });
    const app = await installActor(createApp(), agentActor(agentA));
    mockObserveCrossIssueInfluence
      .mockResolvedValueOnce({
        allowed: true,
        mode: "enforce",
        count: 20,
        cap: 20,
        enforceAt: "2026-08-11T00:00:00.000Z",
      })
      .mockResolvedValueOnce({
        allowed: false,
        mode: "enforce",
        count: 21,
        cap: 20,
        enforceAt: "2026-08-11T00:00:00.000Z",
      });

    const res = await request(app)
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ title: "Bundled update", comment: "Bundled comment" });

    expect(res.status).toBe(429);
    expect(
      mockObserveCrossIssueInfluence.mock.calls.map(([, input]) => input.kind),
    ).toEqual(["update", "comment"]);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("counts a comment-only cross-issue PATCH once", async () => {
    const agentA = "44444444-4444-4444-8444-444444444444";
    // Assigned to the actor: the cross-issue counter is the gate under test, not
    // the assignee-ownership boundary one gate earlier.
    const existing = {
      ...makeIssue("todo"),
      assigneeAgentId: "44444444-4444-4444-8444-444444444444",
    };
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...existing,
        ...patch,
      }),
    );

    const res = await request(
      await installActor(createApp(), agentActor(agentA)),
    )
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ comment: "Comment without an issue update" });

    expect(res.status).toBe(200);
    expect(mockObserveCrossIssueInfluence).toHaveBeenCalledTimes(1);
    expect(mockObserveCrossIssueInfluence).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "comment" }),
    );
  });

  it.each([
    [
      "comment",
      (app: express.Express) =>
        request(app)
          .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
          .send({ body: "cross-issue write" }),
    ],
    [
      "update",
      (app: express.Express) =>
        request(app)
          .patch("/api/issues/11111111-1111-4111-8111-111111111111")
          .send({ title: "cross-issue write" }),
    ],
  ] as const)(
    "rejects cross-issue %s writes without a run header",
    async (_kind, sendRequest) => {
      // Assigned to the actor: the run-context requirement is what must reject
      // this, not the assignee-ownership boundary one gate earlier.
      mockIssueService.getById.mockResolvedValue({
        ...makeIssue("todo"),
        assigneeAgentId: "44444444-4444-4444-8444-444444444444",
      });
      const actor = {
        ...agentActor("44444444-4444-4444-8444-444444444444"),
        runId: undefined,
      };
      const res = await sendRequest(await installActor(createApp(), actor));

      expect(res.status).toBe(403);
      expect(res.body.details).toEqual({
        code: "cross_issue_influence_run_context_required",
      });
      expect(mockHeartbeatService.getRun).not.toHaveBeenCalled();
      expect(mockObserveCrossIssueInfluence).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    },
  );

  it(
    "rejects comment and PATCH writes when influence validation rejects the run",
    async () => {
      // Assigned to the actor, as above: the invalid run is the gate under test.
      mockIssueService.getById.mockResolvedValue({
        ...makeIssue("todo"),
        assigneeAgentId: "44444444-4444-4444-8444-444444444444",
      });
      mockObserveCrossIssueInfluence.mockRejectedValue(
        new HttpError(
          403,
          "Agent issue comments and updates require a valid heartbeat run so cross-issue influence can be contained",
          { code: "cross_issue_influence_run_context_required" },
        ),
      );
      const actor = agentActor("44444444-4444-4444-8444-444444444444");

      const commentRes = await request(await installActor(createApp(), actor))
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body: "cross-issue write" });
      const updateRes = await request(await installActor(createApp(), actor))
        .patch("/api/issues/11111111-1111-4111-8111-111111111111")
        .send({ title: "cross-issue write" });

      for (const res of [commentRes, updateRes]) {
        expect(res.status).toBe(403);
        expect(res.body.details).toEqual({
          code: "cross_issue_influence_run_context_required",
        });
      }
      expect(mockObserveCrossIssueInfluence).toHaveBeenCalledTimes(2);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    },
  );

  it("rejects explicit resume intent under an active pause hold", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    mockIssueTreeControlService.getActivePauseHoldGate.mockResolvedValue({
      holdId: "hold-1",
      rootIssueId: "root-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      isRoot: false,
      mode: "pause",
      reason: "reviewing",
      releasePolicy: null,
    });

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "please resume", resume: true });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      "Issue follow-up blocked by active subtree pause hold",
    );
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("honors explicit resume intent on cancelled issues", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("cancelled"));
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue("cancelled"),
        ...patch,
      }),
    );

    const res = await request(await installActor(createApp(), agentActor()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: "please resume", resume: true });

    expect(res.status).toBe(201);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      { status: "todo" },
    );
    expect(mockIssueService.addComment).toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        requestedByActorType: "agent",
        reason: "issue_reopened_via_comment",
        payload: expect.objectContaining({
          reopenedFrom: "cancelled",
          resumeIntent: true,
        }),
      }),
    );
  });

  it("interrupts an active run before a combined comment update", async () => {
    const issue = {
      ...makeIssue("todo"),
      executionRunId: "run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
      }),
    );
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "running",
    });
    mockHeartbeatService.cancelRun.mockResolvedValue({
      id: "run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "cancelled",
    });

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        comment: "hello",
        interrupt: true,
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      });

    expect(res.status).toBe(200);
    expect(mockHeartbeatService.getRun).toHaveBeenCalledWith("run-1");
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
      "run-1",
      "Interrupted by board comment",
      expect.objectContaining({
        errorCode: "operator_interrupted",
        resultJson: expect.objectContaining({
          operatorInterrupted: true,
          interruptionSource: "issue_comment_interrupt",
          interruptedIssueId: "11111111-1111-4111-8111-111111111111",
        }),
        eventMessage: "run interrupted by a user comment",
        eventPayload: expect.objectContaining({
          issueId: "11111111-1111-4111-8111-111111111111",
          source: "issue_comment_interrupt",
        }),
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "heartbeat.cancelled",
        details: expect.objectContaining({
          source: "issue_comment_interrupt",
          issueId: "11111111-1111-4111-8111-111111111111",
          cancellationKind: "operator_interrupted",
          operatorInterrupted: true,
        }),
      }),
    );
  });

  it("cancels an active run when an issue is marked cancelled", async () => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
      }),
    );
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "running",
    });
    mockHeartbeatService.cancelRun.mockResolvedValue({
      id: "run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "cancelled",
    });

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "cancelled" });

    expect(res.status).toBe(200);
    expect(mockHeartbeatService.getRun).toHaveBeenCalledWith("run-1");
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
      "run-1",
      "Cancelled because the issue was set to cancelled",
      expect.objectContaining({
        errorCode: "issue_cancelled",
        eventMessage: "run cancelled because the issue was set to cancelled",
        eventPayload: { issueId: expect.any(String) },
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "heartbeat.cancelled",
        details: expect.objectContaining({
          source: "issue_status_cancelled",
          issueId: "11111111-1111-4111-8111-111111111111",
        }),
      }),
    );
  });

  it("does not cancel active runs when an issue is marked done", async () => {
    const issue = {
      ...makeIssue("in_progress"),
      executionRunId: "run-1",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
      }),
    );
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "run-1",
      companyId: "company-1",
      agentId: "22222222-2222-4222-8222-222222222222",
      status: "running",
    });

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "done" });

    expect(res.status).toBe(200);
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });

  it("writes decision ids into executionState and inserts the decision inside the transaction", async () => {
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "approval",
          participants: [{ type: "user", userId: "local-board" }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: "local-board",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "approval",
        currentParticipant: { type: "user", userId: "local-board" },
        returnAssignee: {
          type: "agent",
          agentId: "22222222-2222-4222-8222-222222222222",
        },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
        ...issue,
        ...patch,
        executionState: patch.executionState,
        status: "done",
        completedAt: new Date(),
        updatedAt: new Date(),
        _tx: tx,
      }),
    );

    const res = await request(await installActor(createApp()))
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "done", comment: "Approved for ship" });

    expect(res.status).toBe(200);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        executionState: expect.objectContaining({
          status: "completed",
          lastDecisionId: expect.any(String),
          lastDecisionOutcome: "approved",
        }),
      }),
      mockTx,
      expect.any(Array),
      expect.any(Array),
    );
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<
      string,
      any
    >;
    const decisionId = updatePatch.executionState.lastDecisionId;
    expect(mockTxInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        id: decisionId,
        issueId: "11111111-1111-4111-8111-111111111111",
        outcome: "approved",
        body: "Approved for ship",
      }),
    );
  });

  it("auto-approves a reviewer comment with the APPROVED review marker", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await createAgentReviewPolicy(reviewerAgentId)!;
    const issue = createReviewIssue(policy, reviewerAgentId);
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-1",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
        ...issue,
        ...patch,
        executionState: patch.executionState,
        status: "done",
        completedAt: new Date(),
        updatedAt: new Date(),
        _tx: tx,
      }),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-1",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "comment-review-1",
      issueId: issue.id,
      body: reviewBody,
    });
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "done",
        actorAgentId: reviewerAgentId,
        actorUserId: null,
        executionState: expect.objectContaining({
          status: "completed",
          lastDecisionId: expect.any(String),
          lastDecisionOutcome: "approved",
        }),
      }),
      mockTx,
      undefined,
      expect.any(Array),
    );
  });

  it("rejects auto-approval when delivery classification changes before the locked transition", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = (await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        },
      ],
    }))!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      deliveryRequirement: "record_only" as const,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: {
          type: "agent",
          agentId: "22222222-2222-4222-8222-222222222222",
        },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getByIdForUpdate.mockResolvedValue({
      ...issue,
      deliveryRequirement: "repository_delivery",
    });
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-classification-race",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
        ...issue,
        ...patch,
        executionState: patch.executionState,
        status: "done",
        completedAt: new Date(),
        updatedAt: new Date(),
        _tx: tx,
      }),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-classification-race",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(409);
    expect(res.body.details).toMatchObject({
      code: "approval_final_delivery_preflight_stale",
    });
    expect(mockIssueService.getByIdForUpdate).toHaveBeenCalledWith(
      issue.id,
      mockTx,
    );
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("auto-approves a reviewer comment with structured review metadata", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await createAgentReviewPolicy(reviewerAgentId)!;
    const issue = createReviewIssue(policy, reviewerAgentId);
    const reviewBody = "kind: review\ndecision: approved\nsummary: ship it\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-2",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
        ...issue,
        ...patch,
        executionState: patch.executionState,
        status: "done",
        completedAt: new Date(),
        updatedAt: new Date(),
        _tx: tx,
      }),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-2",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "comment-review-2",
      issueId: issue.id,
      body: reviewBody,
    });
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        status: "done",
        actorAgentId: reviewerAgentId,
        actorUserId: null,
        executionState: expect.objectContaining({
          status: "completed",
          lastDecisionId: expect.any(String),
          lastDecisionOutcome: "approved",
        }),
      }),
      mockTx,
      undefined,
      expect.any(Array),
    );
  });

  it("auto-approves a reviewer comment and wakes dependents when the final blocker resolves", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const dependentAgentId = "44444444-4444-4444-8444-444444444444";
    const policy = await createAgentReviewPolicy(reviewerAgentId)!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: {
          type: "agent",
          agentId: "22222222-2222-4222-8222-222222222222",
        },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
      parentId: null,
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-3",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
        ...issue,
        ...patch,
        executionState: patch.executionState,
        status: "done",
        completedAt: new Date(),
        updatedAt: new Date(),
        _tx: tx,
      }),
    );
    // The dependent re-blocked (generation 2) after a completed canonical wake
    // that was requested in its earlier generation; that wake must not
    // suppress the comment-path cascade for the current generation.
    const generationTwoAt = new Date("2026-08-01T15:00:00.000Z");
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([
      {
        id: "dependent-1",
        assigneeAgentId: dependentAgentId,
        blockerIssueIds: [issue.id],
        blockedTransitionAt: generationTwoAt,
      },
    ]);
    const earlierGenerationWake = {
      id: "wake-earlier-generation",
      runId: null,
      status: "completed",
      idempotencyKey: buildIssueBlockersResolvedWakeStateKey({
        dependentIssueId: "dependent-1",
        blockerIssueIds: [issue.id],
      }),
      requestedAt: new Date("2026-08-01T14:00:00.000Z"),
      updatedAt: new Date("2026-08-01T15:30:00.000Z"),
    };
    const defaultSelectFrom = mockDbSelectFrom.getMockImplementation()!;
    mockDbSelectFrom.mockImplementation(((table: object) =>
      (table as Record<symbol, unknown>)[Symbol.for("drizzle:Name")] === "agent_wakeup_requests"
        ? { where: () => Promise.resolve([earlierGenerationWake]), innerJoin: mockDbSelectJoined }
        : defaultSelectFrom(table)) as never);
    mockHeartbeatService.wakeup.mockResolvedValueOnce({ id: "run-dependent-1" } as never);

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-3",
        keyId: "key-review-3",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(mockIssueService.listWakeableBlockedDependents).toHaveBeenCalledWith(
      issue.id,
    );
    await waitForWakeup(() => {
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        dependentAgentId,
        expect.objectContaining({
          reason: "issue_blockers_resolved",
          payload: expect.objectContaining({
            issueId: "dependent-1",
            resolvedBlockerIssueId: issue.id,
            blockerIssueIds: [issue.id],
          }),
        }),
      );
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.blockers_resolved_wake_emitted",
          entityId: "dependent-1",
          agentId: dependentAgentId,
          runId: "run-dependent-1",
          details: expect.objectContaining({
            wakeupRunId: "run-dependent-1",
            triggerRunId: "run-review-3",
            resolvedBlockerIssueId: issue.id,
          }),
        }),
      );
    });
    const wakeLogCall = mockLogActivity.mock.calls
      .map((call) => (call as unknown[])[1] as Record<string, unknown> | undefined)
      .find((entry) => entry?.action === "issue.blockers_resolved_wake_emitted");
    expect(wakeLogCall?.agentApiKeyId).toBeUndefined();
  });

  it("does not log issue.blockers_resolved_wake_emitted on comment completion when wakeup returns null", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const dependentAgentId = "55555555-5555-4555-8555-555555555555";
    const policy = await createAgentReviewPolicy(reviewerAgentId)!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: "22222222-2222-4222-8222-222222222222" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.\n\nClosed at Tier 2 (live): probe `true` head 0000000000000000000000000000000000000000 post-merge: dependent wake suppression observed.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-null-wake",
      issueId: issue.id,
      companyId: issue.companyId,
      authorAgentId: reviewerAgentId,
      authorUserId: null,
      body: reviewBody,
      createdAt: new Date("2026-03-29T18:10:00.000Z"),
    });
    mockIssueService.update.mockImplementationOnce(
      async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
        ...issue,
        ...patch,
        executionState: patch.executionState,
        status: "done",
        completedAt: new Date(),
        updatedAt: new Date(),
        _tx: tx,
      }),
    );
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([
      {
        id: "dependent-null-1",
        assigneeAgentId: dependentAgentId,
        blockerIssueIds: [issue.id],
      },
    ]);
    mockHeartbeatService.wakeup.mockResolvedValueOnce(null as never);

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-4",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await waitForWakeup(() => {
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const wakeLogCalls = mockLogActivity.mock.calls
      .map((call) => (call as unknown[])[1] as Record<string, unknown> | undefined)
      .filter((entry) => entry?.action === "issue.blockers_resolved_wake_emitted");
    expect(wakeLogCalls).toHaveLength(0);
  });

  it("does not wake the returnAssignee with issue_commented when auto-approval reassigns the issue", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const returnAssigneeAgentId = "22222222-2222-4222-8222-222222222222";
    const policy = await createAgentReviewPolicy(reviewerAgentId)!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: returnAssigneeAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: APPROVED\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-5",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    // Simulate the policy transition reassigning the now-done issue back to the
    // returnAssignee so the post-mutation assignee differs from the reviewer.
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
        ...issue,
        ...patch,
        executionState: patch.executionState,
        assigneeAgentId: returnAssigneeAgentId,
        status: "done",
        completedAt: new Date(),
        updatedAt: new Date(),
        _tx: tx,
      }),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-stale-isclosed",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    // Allow any deferred wakeup task to flush before asserting it never fired.
    await new Promise((resolve) => setImmediate(resolve));
    const issueCommentedWakeCalls =
      mockHeartbeatService.wakeup.mock.calls.filter(
        ([, wakeup]: [string, { reason?: string }]) =>
          wakeup?.reason === "issue_commented",
      );
    expect(issueCommentedWakeCalls).toEqual([]);
  });

  it("does not auto-approve APPROVED comments from a non-review participant", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await createAgentReviewPolicy(reviewerAgentId)!;
    const issue = createReviewIssue(policy, reviewerAgentId);
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-4",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: null,
      authorUserId: "local-board",
    });

    const res = await request(await installActor(createApp()))
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    // The human comment and optional receipt commit together; no approval update occurs.
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: "issue_blockers_resolved" }),
    );
  });

  it("does not auto-approve when actor kind disagrees with the participant kind", async () => {
    // The reviewer participant is a USER, but the request actor is an AGENT whose id collides
    // with that user's id. The auto-approval gate must dispatch on actor kind, not just id, so
    // this comment must follow the normal non-approval insert path.
    const sharedId = "33333333-3333-4333-8333-333333333333";
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [{ type: "user", userId: sharedId }],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: null,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "user", userId: sharedId },
        returnAssignee: {
          type: "agent",
          agentId: "22222222-2222-4222-8222-222222222222",
        },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nShipping.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-mismatched-kind",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: sharedId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: sharedId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-kind-mismatch",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(mockDb.transaction).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not auto-approve structured metadata separated by a blank line", async () => {
    // Even though both `kind: review` and `decision: approved` appear, a blank line between
    // them means they are not on truly consecutive lines, so the strict regex must reject it.
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await createAgentReviewPolicy(reviewerAgentId)!;
    const issue = createReviewIssue(policy, reviewerAgentId);
    const reviewBody = "kind: review\n\ndecision: approved";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-blank-line-metadata",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-blank-line-metadata",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(mockDb.transaction).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not auto-approve reviewer comments without an approval marker", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await createAgentReviewPolicy(reviewerAgentId)!;
    const issue = createReviewIssue(policy, reviewerAgentId);
    const reviewBody = "Looks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-5",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-5",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(mockDb.transaction).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("does not auto-approve approval comments outside the in_review status", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await createAgentReviewPolicy(reviewerAgentId)!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_progress",
      assigneeAgentId: reviewerAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: {
          type: "agent",
          agentId: "22222222-2222-4222-8222-222222222222",
        },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-6",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-6",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    expect(res.status).toBe(201);
    expect(mockDb.transaction).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  describe.each([
    { name: "uppercase negation", body: "## Review: NOT APPROVED" },
    {
      name: "uppercase negation with trailing period",
      body: "## Review: NOT APPROVED.",
    },
    { name: "mixed-case negation", body: "## Review: Not approved." },
    { name: "do-not phrasing", body: "## Review: Do not approve" },
    { name: "present-progressive negation", body: "## Review: Not approving" },
    {
      name: "structured rejection",
      body: "kind: review\ndecision: rejected\nsummary: ship it",
    },
    {
      name: "structured changes_requested",
      body: "kind: review\ndecision: changes_requested\nsummary: ship it",
    },
    {
      name: "disjoint structured metadata across prose",
      body: "kind: review\n\nThe previous sprint decision: approved by stakeholders, but this round still needs work.",
    },
    {
      name: "disjoint structured metadata with summary line between",
      body: "kind: review\nsummary: needs more work\ndecision: approved",
    },
  ])("does not auto-approve negated approval phrasings ($name)", ({ body }) => {
    it("rejects the auto-approval transition and keeps the comment as a regular comment", async () => {
      const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
      const policy = await createAgentReviewPolicy(reviewerAgentId)!;
      const issue = createReviewIssue(policy, reviewerAgentId);
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.addComment.mockResolvedValue({
        id: "comment-review-negated",
        issueId: issue.id,
        companyId: issue.companyId,
        body,
        createdAt: new Date(),
        updatedAt: new Date(),
        authorAgentId: reviewerAgentId,
        authorUserId: null,
      });

      const res = await request(
        await installActor(createApp(), {
          type: "agent",
          agentId: reviewerAgentId,
          companyId: "company-1",
          source: "agent_key",
          runId: "run-review-negated",
        }),
      )
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body });

      expect(res.status).toBe(201);
      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });
  });

  describe.each([
    {
      name: "uppercase approval",
      body:
        "## Review: APPROVED\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.",
    },
    {
      name: "trailing punctuation",
      body:
        "## Review: APPROVED!\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.",
    },
    {
      name: "ticketed approval",
      body:
        "## Review: PAP-580 - APPROVED\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.",
    },
    {
      name: "lowercase approval",
      body:
        "## Review: LGTM, approved\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.",
    },
    {
      name: "approval with body context",
      body:
        "## Review: APPROVED\n\nReady to ship.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.",
    },
  ])("auto-approves positive approval phrasings ($name)", ({ body }) => {
    it("triggers the auto-approval transition", async () => {
      const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
      const policy = await createAgentReviewPolicy(reviewerAgentId)!;
      const issue = createReviewIssue(policy, reviewerAgentId);
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.addComment.mockResolvedValue({
        id: "comment-review-positive",
        issueId: issue.id,
        companyId: issue.companyId,
        body,
        createdAt: new Date(),
        updatedAt: new Date(),
        authorAgentId: reviewerAgentId,
        authorUserId: null,
      });
      mockIssueService.update.mockImplementation(
        async (_id: string, patch: Record<string, unknown>, tx?: unknown) => ({
          ...issue,
          ...patch,
          executionState: patch.executionState,
          status: "done",
          completedAt: new Date(),
          updatedAt: new Date(),
          _tx: tx,
        }),
      );

      const res = await request(
        await installActor(createApp(), {
          type: "agent",
          agentId: reviewerAgentId,
          companyId: "company-1",
          source: "agent_key",
          runId: "run-review-positive",
        }),
      )
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body });

      expect(res.status).toBe(201);
      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        "11111111-1111-4111-8111-111111111111",
        expect.objectContaining({ status: "done" }),
        mockTx,
        undefined,
        expect.any(Array),
      );
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.updated",
          details: expect.objectContaining({
            status: "done",
            source: "auto_approval_comment",
            _previous: { status: "in_review" },
          }),
        }),
      );
    });
  });

  it("rolls back the comment when the auto-approval status transition fails", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await createAgentReviewPolicy(reviewerAgentId)!;
    const issue = createReviewIssue(policy, reviewerAgentId);
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-atomic",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    mockIssueService.update.mockRejectedValue(
      unprocessable("Issue can only have one assignee"),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-atomic",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    // The route must propagate the 422 (no successful 201) and must insert the
    // comment inside the same transaction as the status update so the comment
    // rolls back when the status update fails.
    expect(res.status).toBe(422);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      reviewBody,
      expect.objectContaining({ agentId: reviewerAgentId }),
      expect.any(Object),
      mockTx,
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("rolls back the auto-approval comment when the issue is concurrently deleted", async () => {
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const policy = await createAgentReviewPolicy(reviewerAgentId)!;
    const issue = createReviewIssue(policy, reviewerAgentId);
    const reviewBody = "## Review: PAP-580 - APPROVED\n\nLooks good.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the changed surface.";
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-review-missing",
      issueId: issue.id,
      companyId: issue.companyId,
      body: reviewBody,
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: reviewerAgentId,
      authorUserId: null,
    });
    // Simulate the concurrent-delete race: svc.update resolves to null instead of throwing.
    mockIssueService.update.mockResolvedValue(null);

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        source: "agent_key",
        runId: "run-review-missing",
      }),
    )
      .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
      .send({ body: reviewBody });

    // The route must surface a 404 AND keep the transaction rollback path intact:
    // the addComment INSERT must run inside the same transaction that the throw aborts,
    // so the comment cannot survive when the status update finds no issue.
    expect(res.status).toBe(404);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      reviewBody,
      expect.objectContaining({ agentId: reviewerAgentId }),
      expect.any(Object),
      mockTx,
    );
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("coerces executor handoff patches into workflow-controlled review wakes", async () => {
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [
            { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
          ],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_progress",
      assigneeAgentId: "22222222-2222-4222-8222-222222222222",
      executionPolicy: policy,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: "22222222-2222-4222-8222-222222222222",
        companyId: "company-1",
        runId: "run-1",
      }),
    )
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: "local-board",
        reviewRequest: {
          instructions:
            "Please verify the fix against the reproduction steps and note any residual risk.",
        },
      });

    expect(res.status).toBe(200);
    expect(res.body.assigneeAgentId).toBe(
      "33333333-3333-4333-8333-333333333333",
    );
    expect(res.body.assigneeUserId).toBeNull();
    expect(res.body.executionState).toMatchObject({
      status: "pending",
      currentStageType: "review",
      currentParticipant: {
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
      },
      returnAssignee: {
        type: "agent",
        agentId: "22222222-2222-4222-8222-222222222222",
      },
      reviewRequest: {
        instructions:
          "Please verify the fix against the reproduction steps and note any residual risk.",
      },
    });
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "33333333-3333-4333-8333-333333333333",
        expect.objectContaining({
          reason: "execution_review_requested",
          payload: expect.objectContaining({
            issueId: "11111111-1111-4111-8111-111111111111",
            executionStage: expect.objectContaining({
              wakeRole: "reviewer",
              stageType: "review",
              reviewRequest: {
                instructions:
                  "Please verify the fix against the reproduction steps and note any residual risk.",
              },
              allowedActions: ["approve", "request_changes"],
            }),
          }),
        }),
      ),
    );
  });

  it("wakes the return assignee with execution_changes_requested", async () => {
    const policy = await normalizePolicy({
      stages: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          type: "review",
          participants: [
            { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
          ],
        },
      ],
    })!;
    const issue = {
      ...makeIssue("todo"),
      status: "in_review",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: {
          type: "agent",
          agentId: "33333333-3333-4333-8333-333333333333",
        },
        returnAssignee: {
          type: "agent",
          agentId: "22222222-2222-4222-8222-222222222222",
        },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(
      async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }),
    );

    const res = await request(
      await installActor(createApp(), {
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-2",
      }),
    )
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({
        status: "in_progress",
        comment: "Needs another pass",
      });

    expect(res.status).toBe(200);
    await waitForWakeup(() =>
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "22222222-2222-4222-8222-222222222222",
        expect.objectContaining({
          reason: "execution_changes_requested",
          payload: expect.objectContaining({
            issueId: "11111111-1111-4111-8111-111111111111",
            executionStage: expect.objectContaining({
              wakeRole: "executor",
              stageType: "review",
              lastDecisionOutcome: "changes_requested",
              allowedActions: ["address_changes", "resubmit"],
            }),
          }),
        }),
      ),
    );
  });

  describe("in_progress continuation-path evidence guard (SUP-14030, ghost-pass-reporting §2a)", () => {
    const issueId = "11111111-1111-4111-8111-111111111111";
    const assigneeId = "22222222-2222-4222-8222-222222222222";

    function mockRunningReceipt(issue: ReturnType<typeof makeIssue>) {
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));
    }

    it("rejects a board PATCH todo -> in_progress without a live continuation path", async () => {
      mockIssueService.getById.mockResolvedValue(makeIssue("todo"));

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(422);
      expect(res.body.code).toBe("in_progress_requires_continuation_path");
      // The 422 payload is diagnosable without reading the source: it names the
      // §2a disjuncts checked, which are absent, and the settle-window state.
      expect(res.body.details).toEqual(
        expect.objectContaining({
          issueId,
          currentStatus: "todo",
          executionRunId: null,
          monitorNextCheckAt: null,
          lastActivityAt: "2026-01-01T00:00:00.000Z",
          settleWindowMs: 300000,
          settledWithinWindow: false,
          checkedDisjuncts: [
            "activeRun",
            "monitorNextCheckAtInFuture",
            "watchdog",
            "scheduledRetry",
            "activeRecoveryAction",
            "successfulRunHandoffLive",
          ],
          absentDisjuncts: [
            "activeRun",
            "monitorNextCheckAtInFuture",
            "watchdog",
            "scheduledRetry",
            "activeRecoveryAction",
            "successfulRunHandoffLive",
          ],
          disjuncts: {
            activeRun: false,
            monitorNextCheckAtInFuture: false,
            watchdog: false,
            scheduledRetry: false,
            activeRecoveryAction: false,
            successfulRunHandoffLive: false,
          },
        }),
      );
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("rejects a resume PATCH with explicit in_progress when no run is active", async () => {
      mockIssueService.getById.mockResolvedValue(makeIssue("done"));

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress", resume: true, comment: "start it now" });

      expect(res.status).toBe(422);
      expect(res.body.code).toBe("in_progress_requires_continuation_path");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("allows a board PATCH todo -> in_progress when the stamped execution run is running", async () => {
      const issue = { ...makeIssue("todo"), executionRunId: "run-live" };
      mockIssueService.getById.mockResolvedValue(issue);
      mockRunningReceipt(issue);
      mockHeartbeatService.getRun.mockResolvedValue({ id: "run-live", status: "running" });

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_progress" }),
      );
    });

    it("allows a board PATCH todo -> in_progress when the stamped execution run is queued", async () => {
      const issue = { ...makeIssue("todo"), executionRunId: "run-queued" };
      mockIssueService.getById.mockResolvedValue(issue);
      mockRunningReceipt(issue);
      mockHeartbeatService.getRun.mockResolvedValue({ id: "run-queued", status: "queued" });

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_progress" }),
      );
    });

    it("rejects when the stamped execution run is terminal and no assignee run is active", async () => {
      const issue = { ...makeIssue("todo"), executionRunId: "run-dead" };
      mockIssueService.getById.mockResolvedValue(issue);
      mockHeartbeatService.getRun.mockResolvedValue({ id: "run-dead", status: "completed" });
      mockHeartbeatService.getActiveRunForAgent.mockResolvedValue(null);

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(422);
      expect(res.body.code).toBe("in_progress_requires_continuation_path");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("allows when the assignee's live run targets this issue via contextSnapshot", async () => {
      const issue = makeIssue("todo");
      mockIssueService.getById.mockResolvedValue(issue);
      mockRunningReceipt(issue);
      mockHeartbeatService.getActiveRunForAgent.mockResolvedValue({
        id: "run-live",
        status: "running",
        agentId: assigneeId,
        contextSnapshot: { issueId },
      });

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_progress" }),
      );
    });

    it("rejects when the assignee's live run targets a different issue", async () => {
      const issue = makeIssue("todo");
      mockIssueService.getById.mockResolvedValue(issue);
      mockHeartbeatService.getActiveRunForAgent.mockResolvedValue({
        id: "run-live",
        status: "running",
        agentId: assigneeId,
        contextSnapshot: { issueId: "99999999-9999-4999-8999-999999999999" },
      });

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(422);
      expect(res.body.code).toBe("in_progress_requires_continuation_path");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("allows the assignee agent whose own run holds the issue lock", async () => {
      const issue = { ...makeIssue("todo"), executionRunId: "run-1" };
      mockIssueService.getById.mockResolvedValue(issue);
      mockRunningReceipt(issue);
      mockHeartbeatService.getRun.mockResolvedValue({ id: "run-1", status: "running" });

      const res = await request(await installActor(createApp(), agentActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_progress" }),
      );
    });

    it("allows a board PATCH todo -> in_progress when a future monitorNextCheckAt is armed (no run)", async () => {
      const issue = {
        ...makeIssue("todo"),
        monitorNextCheckAt: new Date(Date.now() + 60_000),
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockRunningReceipt(issue);

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_progress" }),
      );
    });

    it("rejects when monitorNextCheckAt is in the past and no run is active", async () => {
      const issue = {
        ...makeIssue("todo"),
        monitorNextCheckAt: new Date(Date.now() - 60_000),
      };
      mockIssueService.getById.mockResolvedValue(issue);

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(422);
      expect(res.body.code).toBe("in_progress_requires_continuation_path");
      expect(res.body.details.absentDisjuncts).toContain("monitorNextCheckAtInFuture");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("allows a board PATCH that arms a monitor and claims in_progress in the same body", async () => {
      const issue = makeIssue("todo");
      mockIssueService.getById.mockResolvedValue(issue);
      mockRunningReceipt(issue);

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({
          status: "in_progress",
          executionPolicy: {
            monitor: { nextCheckAt: new Date(Date.now() + 60_000).toISOString() },
          },
        });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_progress" }), expect.anything(),
      );
    });

    it("does not reject an issue stamped moments ago (5-minute settle window)", async () => {
      const issue = {
        ...makeIssue("todo"),
        updatedAt: new Date(Date.now() - 60_000),
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockRunningReceipt(issue);

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_progress" }),
      );
    });

    it("rejects when lastActivityAt is older than the settle window and no disjunct holds", async () => {
      const issue = {
        ...makeIssue("todo"),
        updatedAt: new Date(Date.now() - 10 * 60_000),
      };
      mockIssueService.getById.mockResolvedValue(issue);

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(422);
      expect(res.body.code).toBe("in_progress_requires_continuation_path");
      expect(res.body.details.settledWithinWindow).toBe(false);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("allows when a scheduled retry is live", async () => {
      const issue = makeIssue("todo");
      mockIssueService.getById.mockResolvedValue(issue);
      mockRunningReceipt(issue);
      mockIssueService.getCurrentScheduledRetry.mockResolvedValue({
        runId: "run-scheduled",
        scheduledAt: new Date(Date.now() + 120_000),
      });

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_progress" }),
      );
    });

    it("allows when an active recovery action is live", async () => {
      const issue = makeIssue("todo");
      mockIssueService.getById.mockResolvedValue(issue);
      mockRunningReceipt(issue);
      mockIssueRecoveryActionService.getLiveContinuationForIssue.mockResolvedValue({
        id: "recovery-1",
        state: "active",
      });

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_progress" }),
      );
    });

    it("does not guard a no-op in_progress -> in_progress PATCH without run evidence", async () => {
      const issue = makeIssue("in_progress");
      mockIssueService.getById.mockResolvedValue(issue);
      mockRunningReceipt(issue);

      const res = await request(await installActor(createApp()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_progress" }),
      );
    });

    it("still allows a stage changes_requested bounce to in_progress without run evidence", async () => {
      const policy = await normalizePolicy({
        stages: [
          {
            id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            type: "review",
            participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
          },
        ],
      })!;
      const issue = {
        ...makeIssue("in_review"),
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0].id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
          returnAssignee: { type: "agent", agentId: assigneeId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockRunningReceipt(issue);

      const res = await request(
        await installActor(createApp(), {
          type: "agent",
          agentId: "33333333-3333-4333-8333-333333333333",
          companyId: "company-1",
          runId: "run-2",
        }),
      )
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress", comment: "Needs another pass" });

      expect(res.status).toBe(200);
      const updateArgs = mockIssueService.update.mock.calls[0];
      expect(updateArgs?.[0]).toBe(issueId);
      expect(updateArgs?.[1]).toMatchObject({
        status: "in_progress",
        assigneeAgentId: assigneeId,
      });
    });
  });

  describe("evaluateIssueContinuationPath (ghost-pass-reporting §2a predicate, SUP-14030)", () => {
    const now = new Date("2026-08-25T12:00:00.000Z");
    const emptyEvidence = {
      activeRun: false,
      monitorNextCheckAt: null,
      watchdog: null,
      scheduledRetry: null,
      activeRecoveryAction: null,
      successfulRunHandoff: null,
      lastActivityAt: null,
    };

    it("rejects when no disjunct holds and lastActivityAt is absent", () => {
      const result = evaluateIssueContinuationPath(emptyEvidence, { now });
      expect(result.ok).toBe(false);
      expect(result.disjuncts).toEqual({
        activeRun: false,
        monitorNextCheckAtInFuture: false,
        watchdog: false,
        scheduledRetry: false,
        activeRecoveryAction: false,
        successfulRunHandoffLive: false,
      });
      expect(result.settledWithinWindow).toBe(false);
      expect(result.lastActivityAt).toBeNull();
    });

    it("accepts on the activeRun disjunct alone", () => {
      const result = evaluateIssueContinuationPath(
        { ...emptyEvidence, activeRun: true },
        { now },
      );
      expect(result.ok).toBe(true);
      expect(result.disjuncts.activeRun).toBe(true);
    });

    it("accepts on a future monitorNextCheckAt (Date or ISO string)", () => {
      for (const monitorNextCheckAt of [
        new Date("2026-08-25T12:01:00.000Z"),
        "2026-08-25T12:01:00.000Z",
      ]) {
        const result = evaluateIssueContinuationPath(
          { ...emptyEvidence, monitorNextCheckAt },
          { now },
        );
        expect(result.ok).toBe(true);
        expect(result.disjuncts.monitorNextCheckAtInFuture).toBe(true);
      }
    });

    it("rejects a monitorNextCheckAt at or before now", () => {
      for (const monitorNextCheckAt of [
        new Date("2026-08-25T11:59:59.999Z"),
        "2026-08-25T12:00:00.000Z",
      ]) {
        const result = evaluateIssueContinuationPath(
          { ...emptyEvidence, monitorNextCheckAt },
          { now },
        );
        expect(result.ok).toBe(false);
        expect(result.disjuncts.monitorNextCheckAtInFuture).toBe(false);
      }
    });

    it("accepts on a live watchdog, scheduled retry, or recovery action", () => {
      const result = evaluateIssueContinuationPath(
        { ...emptyEvidence, watchdog: { id: "wd-1" } },
        { now },
      );
      expect(result.ok).toBe(true);
      expect(result.disjuncts.watchdog).toBe(true);

      const retry = evaluateIssueContinuationPath(
        { ...emptyEvidence, scheduledRetry: { runId: "run-sched" } },
        { now },
      );
      expect(retry.ok).toBe(true);
      expect(retry.disjuncts.scheduledRetry).toBe(true);

      const recovery = evaluateIssueContinuationPath(
        { ...emptyEvidence, activeRecoveryAction: { id: "rec-1" } },
        { now },
      );
      expect(recovery.ok).toBe(true);
      expect(recovery.disjuncts.activeRecoveryAction).toBe(true);
    });

    it("accepts a successfulRunHandoff only when hasLiveContinuation is true", () => {
      const live = evaluateIssueContinuationPath(
        { ...emptyEvidence, successfulRunHandoff: { hasLiveContinuation: true } },
        { now },
      );
      expect(live.ok).toBe(true);
      expect(live.disjuncts.successfulRunHandoffLive).toBe(true);

      const stale = evaluateIssueContinuationPath(
        { ...emptyEvidence, successfulRunHandoff: { hasLiveContinuation: false } },
        { now },
      );
      expect(stale.ok).toBe(false);
      expect(stale.disjuncts.successfulRunHandoffLive).toBe(false);
    });

    it("applies the 5-minute settle window against lastActivityAt", () => {
      // 4m59s ago -> inside the window, accepted even with no disjuncts.
      const fresh = evaluateIssueContinuationPath(
        { ...emptyEvidence, lastActivityAt: new Date("2026-08-25T11:55:01.000Z") },
        { now },
      );
      expect(fresh.ok).toBe(true);
      expect(fresh.settledWithinWindow).toBe(true);

      // Exactly 5 minutes ago -> outside the window (strict <).
      const boundary = evaluateIssueContinuationPath(
        { ...emptyEvidence, lastActivityAt: new Date("2026-08-25T11:55:00.000Z") },
        { now },
      );
      expect(boundary.ok).toBe(false);
      expect(boundary.settledWithinWindow).toBe(false);

      // ISO strings and unparseable values are handled.
      const freshString = evaluateIssueContinuationPath(
        { ...emptyEvidence, lastActivityAt: "2026-08-25T11:59:00.000Z" },
        { now },
      );
      expect(freshString.ok).toBe(true);

      const garbage = evaluateIssueContinuationPath(
        { ...emptyEvidence, lastActivityAt: "not-a-date" },
        { now },
      );
      expect(garbage.ok).toBe(false);
      expect(garbage.lastActivityAt).toBeNull();
    });
  });

  // SUP-15298: a human-assigned issue pushed to `blocked` with an empty
  // blockedBy is a one-way door -- the follow-up guard demanded an agent
  // assignee to leave blocked, while the single-assignee invariant forbade an
  // agent from claiming the slot the human held. These tests pin the fix and
  // the scoping that keeps the single-assignee invariant intact.
  describe("SUP-15298: agent pulls a human-assigned blocked issue back to a live state", () => {
    const emptyReadiness = {
      issueId: "11111111-1111-4111-8111-111111111111",
      blockerIssueIds: [],
      unresolvedBlockerIssueIds: [],
      unresolvedBlockerCount: 0,
      pendingFinalizeBlockerIssueIds: [],
      allBlockersDone: true,
      isDependencyReady: true,
    };

    it("lets a non-assignee agent move a human-assigned blocked issue back to todo without claiming the slot", async () => {
      const issue = {
        ...makeIssue("blocked"),
        assigneeAgentId: null,
        assigneeUserId: "human-1",
        blockedByIssueIds: [],
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getDependencyReadiness.mockResolvedValue(emptyReadiness);
      // The service preserves the human assignee; the route must not add an
      // agent assignee as a side effect of the status transition.
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        assigneeAgentId: null,
        assigneeUserId: "human-1",
      }));

      const res = await request(
        await installActor(createApp(), agentActor("33333333-3333-4333-8333-333333333333")),
      )
        .patch("/api/issues/11111111-1111-4111-8111-111111111111")
        .send({ status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.status).toBe("todo");
      // The card stays human-owned; the agent did not take the slot.
      expect(res.body.assigneeUserId).toBe("human-1");
      expect(res.body.assigneeAgentId).toBeNull();
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issue.id,
        expect.objectContaining({ status: "todo" }),
      );
      // No agent assignee means no agent run is queued.
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });

    it("keeps the follow-up guard closed for an unassigned blocked issue (still requires an agent assignee)", async () => {
      const issue = {
        ...makeIssue("blocked"),
        assigneeAgentId: null,
        assigneeUserId: null,
        blockedByIssueIds: [],
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getDependencyReadiness.mockResolvedValue(emptyReadiness);

      const res = await request(
        await installActor(createApp(), agentActor("33333333-3333-4333-8333-333333333333")),
      )
        .patch("/api/issues/11111111-1111-4111-8111-111111111111")
        .send({ status: "todo" });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe("Issue follow-up requires an assigned agent");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("still refuses an agent to take a human-held assignee slot (single-assignee invariant held)", async () => {
      const issue = {
        ...makeIssue("blocked"),
        assigneeAgentId: null,
        assigneeUserId: "human-1",
        blockedByIssueIds: [],
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getDependencyReadiness.mockResolvedValue(emptyReadiness);
      // Mirrors the service-level invariant the route defers to: a card that
      // already has a human assignee cannot gain an agent assignee.
      const { unprocessable } = await import("../errors.js");
      mockIssueService.update.mockRejectedValue(
        unprocessable("Issue can only have one assignee"),
      );

      const res = await request(
        await installActor(createApp(), agentActor("33333333-3333-4333-8333-333333333333")),
      )
        .patch("/api/issues/11111111-1111-4111-8111-111111111111")
        .send({ status: "todo", assigneeAgentId: "33333333-3333-4333-8333-333333333333" });

      expect(res.status).toBe(422);
      expect(res.body.error).toBe("Issue can only have one assignee");
    });
  });

  // SUP-15387: `assertExplicitResumeIntentAllowed`'s `!issue.assigneeAgentId`
  // branch has two independent `return true` doors -- (1) an active recovery
  // action with no agent owner, (2) the SUP-15298 human-assigned+blocked case.
  // The decision recorded on SUP-15387 is ACCEPT AS DESIGNED, so these tests
  // pin the shape deliberately rather than leaving it readable as an accident.
  // The load-bearing fact is that (1) fires FIRST and subsumes (2) on any card
  // the `blocked_without_blockers` sweep has already reached, which is why the
  // (2) tests above are only meaningful with no active recovery action present.
  describe("SUP-15387: the ownerless-recovery-action resume door", () => {
    const emptyReadiness = {
      issueId: "11111111-1111-4111-8111-111111111111",
      blockerIssueIds: [],
      unresolvedBlockerIssueIds: [],
      unresolvedBlockerCount: 0,
      pendingFinalizeBlockerIssueIds: [],
      allBlockersDone: true,
      isDependencyReady: true,
    };
    const actorAgentId = "33333333-3333-4333-8333-333333333333";
    // Shaped like the row `blocked_without_blockers` mints after the 15-minute
    // grace: escalated to the board, therefore `ownerAgentId: null`.
    const boardOwnedAction = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      kind: "blocked_without_blockers",
      status: "escalated",
      ownerType: "board",
      ownerAgentId: null,
      ownerUserId: null,
    };

    it("path (1): an ownerless recovery action lets ANY same-company agent resume a fully unassigned blocked card", async () => {
      const issue = {
        ...makeIssue("blocked"),
        assigneeAgentId: null,
        // No human assignee either -- path (2) cannot carry this case.
        assigneeUserId: null,
        blockedByIssueIds: [],
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getDependencyReadiness.mockResolvedValue(emptyReadiness);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(boardOwnedAction);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
      }));

      const res = await request(await installActor(createApp(), agentActor(actorAgentId)))
        .patch("/api/issues/11111111-1111-4111-8111-111111111111")
        .send({ status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.status).toBe("todo");
      // Adoption authority is not assignment: the transition claims no slot and
      // queues no run, so every board remedy survives it.
      expect(res.body.assigneeAgentId).toBeNull();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });

    it("an agent-owned recovery action closes the door upstream, before the resume guard speaks", async () => {
      const issue = {
        ...makeIssue("blocked"),
        assigneeAgentId: null,
        assigneeUserId: null,
        blockedByIssueIds: [],
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getDependencyReadiness.mockResolvedValue(emptyReadiness);
      // An agent-owned action is the case the door must NOT open for: another
      // agent holds the card's next action.
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
        ...boardOwnedAction,
        status: "active",
        ownerType: "agent",
        ownerAgentId: "44444444-4444-4444-8444-444444444444",
      });

      const res = await request(await installActor(createApp(), agentActor(actorAgentId)))
        .patch("/api/issues/11111111-1111-4111-8111-111111111111")
        .send({ status: "todo" });

      // 403, not the resume guard's 409: on the PATCH path
      // `requireRecoveryActionAuthority` runs first and rejects an agent that
      // owns neither the issue nor the action. So the ownerAgentId test inside
      // `assertExplicitResumeIntentAllowed` is load-bearing in the ALLOW
      // direction only -- it exists to keep the resume guard from refusing the
      // adoption the recovery guards already permit, not to add a denial.
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Agent cannot resolve another owner's recovery action");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("negative control: with NO recovery action a fully unassigned blocked card stays shut", async () => {
      const issue = {
        ...makeIssue("blocked"),
        assigneeAgentId: null,
        assigneeUserId: null,
        blockedByIssueIds: [],
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getDependencyReadiness.mockResolvedValue(emptyReadiness);
      // Stated explicitly rather than inherited from beforeEach: this null is
      // the entire reason the 409 below is reachable. A live fixture aged past
      // BLOCKED_WITHOUT_BLOCKERS_GRACE_THRESHOLD_MS has an action here and
      // returns 200 -- the non-discriminating pair that cost SUP-15311 several
      // runs to diagnose.
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(null);

      const res = await request(await installActor(createApp(), agentActor(actorAgentId)))
        .patch("/api/issues/11111111-1111-4111-8111-111111111111")
        .send({ status: "todo" });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe("Issue follow-up requires an assigned agent");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("path (2) carries the human-assigned blocked card on its own, with no recovery action present", async () => {
      const issue = {
        ...makeIssue("blocked"),
        assigneeAgentId: null,
        assigneeUserId: "human-1",
        blockedByIssueIds: [],
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getDependencyReadiness.mockResolvedValue(emptyReadiness);
      // The sweep has not reached this card (inside the grace window, or it has
      // a live path / queued wake / pending interaction). Path (1) is shut.
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(null);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        assigneeAgentId: null,
        assigneeUserId: "human-1",
      }));

      const res = await request(await installActor(createApp(), agentActor(actorAgentId)))
        .patch("/api/issues/11111111-1111-4111-8111-111111111111")
        .send({ status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.status).toBe("todo");
      expect(res.body.assigneeUserId).toBe("human-1");
    });

    it("path (1) is not scoped to `blocked`: an ownerless action reopens an unassigned done card", async () => {
      // Recorded, not incidental. `isExplicitResumeCapableStatus` admits
      // done/cancelled, and path (1) -- unlike path (2) -- does not re-narrow to
      // `blocked`. The reach is bounded on the mint side (the sweeps skip
      // terminal sources) and by `classifySourceRecoveryRevalidation`, which
      // stales the action on the first touch or read projection. If this test
      // ever fails, someone changed the guard's status scope: re-derive the
      // decision on SUP-15387 before re-pinning it.
      const issue = {
        ...makeIssue("done"),
        assigneeAgentId: null,
        assigneeUserId: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(boardOwnedAction);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
      }));

      const res = await request(await installActor(createApp(), agentActor(actorAgentId)))
        .post("/api/issues/11111111-1111-4111-8111-111111111111/comments")
        .send({ body: "adopting this stranded card", resume: true });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        "11111111-1111-4111-8111-111111111111",
        { status: "todo" },
      );
    });
  });
});
