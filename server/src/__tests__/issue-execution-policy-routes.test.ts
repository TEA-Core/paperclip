import express from "express";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
 import { isDeepStrictEqual } from "node:util";
import { DEFAULT_MAX_REVIEW_ROUNDS, normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.ts";
import { reportUnexpectedRouteError } from "./helpers/report-unexpected-route-error.js";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdForUpdate: vi.fn(),
  findOpenAncestorCreatedByAgent: vi.fn(async () => null),
  assertCheckoutOwner: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  createChild: vi.fn(),
  addComment: vi.fn(),
  listComments: vi.fn(async () => []),
  findMentionedAgents: vi.fn(),
  getRelationSummaries: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
  // GET /issues/:id read projections (baseRef readback route test).
  getAncestors: vi.fn(),
  findMentionedProjectIds: vi.fn(),
  listBlockerAttention: vi.fn(),
  listReviewAttention: vi.fn(),
  getCurrentScheduledRetry: vi.fn(),
  getActiveInboxArchiveFields: vi.fn(),
  getDependencyReadiness: vi.fn(async () => ({ unresolvedBlockerCount: 0, blockerIssueIds: [] })),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
  retryScheduledRetryNow: vi.fn(async (): Promise<{ outcome: string; message?: string; scheduledRetry?: null }> => ({ outcome: "promoted" })),
  triggerIssueMonitor: vi.fn(async (): Promise<{ outcome: "triggered" } | { outcome: "skipped"; reason: string }> => ({ outcome: "triggered" })),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async () => null as unknown),
  getActiveRunForAgent: vi.fn(async () => null as unknown),
  getQueuedAssignmentRunForIssue: vi.fn(async () => null),
  cancelRun: vi.fn(async () => null as unknown), releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
}));
const mockExecutionWorkspaceService = vi.hoisted(() => ({
  getStoredById: vi.fn(async () => null as unknown),
  reopenClosedIsolatedExecutionWorkspaceForIssue: vi.fn(),
}));
const mockIssueRecoveryActionService = vi.hoisted(() => ({
  getActiveForIssue: vi.fn(async () => null as unknown),
  resolveActiveForIssue: vi.fn(async () => null as unknown),
  listActiveForIssues: vi.fn(async () => new Map()),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(async () => false),
  decide: vi.fn(),
  decideReads: vi.fn(),
  hasPermission: vi.fn(async () => false),
}));
const mockDbSelectWhere = vi.hoisted(() => vi.fn((): Record<string, unknown> => ({
  leftJoinLateral: () => dbChainNode([]),
  for: () => ({
    then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve([{
        id: "55555555-5555-4555-8555-555555555555",
        companyId: "company-1",
        agentId: "33333333-3333-4333-8333-333333333333",
        contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        permissions: null,
      }]).then(onFulfilled, onRejected),
  }),
  then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve([{
      id: "55555555-5555-4555-8555-555555555555",
      companyId: "company-1",
      agentId: "33333333-3333-4333-8333-333333333333",
      contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      permissions: null,
    }]).then(onFulfilled, onRejected),
})));
// `innerJoin` is needed by the fork's merge-arming done-transition guard
// (`resolveLinkedPullRequestsWithState`), which runs on every done transition.
// Without it the guard throws and the route answers 500 instead of the
// authorization status under test.
// The landing-debt probe reads activity_log; these fixtures have no debt rows.
const mockDbSelectFrom = vi.hoisted(() => vi.fn((table?: unknown): Record<string, unknown> => ({
  leftJoinLateral: () => dbChainNode([]),
  where: (...args: unknown[]) =>
    (table as Record<symbol, unknown> | undefined)?.[Symbol.for("drizzle:Name")] === "activity_log"
      ? Promise.resolve([])
      : (mockDbSelectWhere as (...a: unknown[]) => unknown)(...args),
  innerJoin: () => ({ where: () => Promise.resolve([]) }),
})));
const mockDbSelect = vi.hoisted(() => vi.fn(() => ({ from: mockDbSelectFrom })));
// Generic chainable/thenable for tx.insert/update/delete, which the
// decision-recording transaction path needs (SUP-14805 escalation mints after
// inserting an issue_execution_decisions row inside the same transaction).
const mockTxWriteChain = vi.hoisted(() => {
  const chain = (resolves: unknown[] = []) => {
    const self: Record<string, unknown> = {
      returning: () => chain(resolves),
      where: () => chain(resolves),
      set: () => chain(resolves),
      values: () => chain(resolves),
    };
    self.then = (onF?: unknown, onR?: unknown) =>
      Promise.resolve(resolves).then(
        onF as (v: unknown) => unknown,
        onR as (r: unknown) => unknown,
      );
    self.catch = (fn: (r: unknown) => unknown) => Promise.resolve(resolves).catch(fn);
    return self;
  };
  return chain;
});
const mockDbInsertValues = vi.hoisted(() => vi.fn((_row: unknown) => mockTxWriteChain([{}])));
const mockDb = vi.hoisted(() => ({
  select: mockDbSelect,
  transaction: vi.fn(async (callback: (tx: Record<string, unknown>) => Promise<unknown>) =>
    callback({
      select: mockDbSelect,
      insert: () => ({ values: mockDbInsertValues }),
      update: () => mockTxWriteChain([]),
      delete: () => mockTxWriteChain([]),
    })),
}));

const mockLogActivity = vi.hoisted(() => vi.fn(async (_db: unknown, _input: unknown) => undefined));
// SUP-17552: the accept door pre-flights the shared done-transition guard before
// it accepts a final-stage review escalation. Default delegates to the real
// guard (set in registerModuleMocks) so every other close path is unaffected;
// the refusal test overrides one call to prove the refusal is surfaced.
const mockEvaluateDoneTransitionGuard = vi.hoisted(() => vi.fn()); const mockEvaluateDoneTierDeclaration = vi.hoisted(() => vi.fn());
// The summary-generation forced-return resolver (SUP-15768). issues.ts imports
// this directly from ../services/summary-slots.js, so it is not covered by the
// ../services/index.js module mock. Default resolves null (a non-summary issue
// keeps its stored return assignee); individual tests override it to force the
// Summarizer and assert the hand-back routes there.
const mockResolveSummaryGenerationReturnAssignee = vi.hoisted(() => vi.fn(async () => null));
const mockIssueThreadInteractionService = vi.hoisted(() => ({
  expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
  listForIssue: vi.fn(async (): Promise<unknown[]> => []),
  expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
  create: vi.fn(async () => ({ id: "77777777-7777-4777-8777-777777777777" })),
  getForIssue: vi.fn(),
  acceptInteraction: vi.fn(),
  rejectInteraction: vi.fn(),
}));
const mockIssueApprovalService = vi.hoisted(() => ({
  listApprovalsForIssue: vi.fn(async (): Promise<Array<{ id: string; status: string }>> => []),
}));
const mockHasQueuedInteractionResponse = vi.hoisted(() => vi.fn(async () => false));
const mockRunnerGoalService = vi.hoisted(() => ({
  projection: vi.fn(async () => null),
  act: vi.fn(),
}));

function registerModuleMocks() {
  // SUP-17552: wrap the real done-transition guard so the accept door's
  // pre-flight refusal can be forced in one test while every other close path
  // keeps the genuine guard (and the module's other exports) verbatim.
  vi.doMock("../services/done-transition-guard.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../services/done-transition-guard.js")>();
    mockEvaluateDoneTransitionGuard.mockImplementation(actual.evaluateDoneTransitionGuard); mockEvaluateDoneTierDeclaration.mockImplementation(actual.evaluateDoneTierDeclaration);
    return { ...actual, evaluateDoneTransitionGuard: mockEvaluateDoneTransitionGuard, evaluateDoneTierDeclaration: mockEvaluateDoneTierDeclaration };
  });

  vi.doMock("../services/queued-interaction-response.js", () => ({
    hasQueuedInteractionResponse: mockHasQueuedInteractionResponse,
  }));
  vi.doMock("../services/task-interruption-presentation.js", () => ({
    taskInterruptionPresentation: vi.fn(async () => null),
    taskInterruptionPresentations: vi.fn(async () => new Map()),
  }));
  vi.doMock("../services/runner-goals.js", () => ({
    runnerGoalService: () => mockRunnerGoalService,
    RunnerGoalActionError: class RunnerGoalActionError extends Error {},
    RunnerGoalConflictError: class RunnerGoalConflictError extends Error {},
  }));

  vi.doMock("../services/index.js", () => ({
    companyService: () => ({
      getById: vi.fn(async () => ({ id: "company-1" })),
    }),
    accessService: () => mockAccessService,
    agentService: () => ({
      getById: vi.fn(async (agentId: string) => {
        if (agentId === PHANTOM_AGENT_ID) return null;
        return {
          id: agentId,
          companyId: agentId === OTHER_COMPANY_AGENT_ID ? "company-2" : "company-1",
          status: agentId === TERMINATED_ARBITER_ID ? "terminated" : agentId === PAUSED_ARBITER_ID ? "paused" : "idle", permissions: null,
        };
      }),
      resolveByReference: vi.fn(async (_companyId: string, reference: string) => {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference);
        if (isUuid) {
          const isCoder = reference.startsWith("00000000-0000-4000-8") || reference.startsWith("00000000-0000-4000-9");
          return {
            ambiguous: false,
            agent: {
              id: reference,
              companyId: "company-1",
              name: isCoder ? `coder-${reference.slice(0, 8)}` : `agent-${reference.slice(0, 8)}`,
              status: "idle",
              orgChainHealth: { status: "healthy" },
            },
          };
        }
        const isCoder = reference.toLowerCase().startsWith("coder-");
        return {
          ambiguous: false,
          agent: {
            id: reference,
            companyId: "company-1",
            name: isCoder ? reference : `agent-${reference.slice(0, 8)}`,
            status: "idle",
            orgChainHealth: { status: "healthy" },
          },
        };
      }),
    }),
    companySkillService: () => ({
      completeTestRunForIssue: vi.fn(async () => null),
    }),
    documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
    documentService: () => ({
      getIssueDocumentPayload: vi.fn(async () => ({})),
    }),
    executionWorkspaceService: () => mockExecutionWorkspaceService,
    feedbackService: () => ({
      listIssueVotesForUser: vi.fn(async () => []),
      saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
    }),
    goalService: () => ({
      getDefaultCompanyGoal: vi.fn(async () => null),
    }),
    heartbeatService: () => mockHeartbeatService,
    environmentService: () => ({
      getById: vi.fn(async () => null),
    }),
    instanceSettingsService: () => ({
      getExperimental: vi.fn(async () => ({ enableExternalObjects: false })),
      get: vi.fn(async () => ({
        id: "instance-settings-1",
        general: {
          censorUsernameInLogs: false,
          feedbackDataSharingPreference: "prompt",
        },
      })),
      listCompanyIds: vi.fn(async () => ["company-1"]),
    }),
    issueApprovalService: () => mockIssueApprovalService,
    issueReferenceService: () => ({
      deleteDocumentSource: async () => undefined,
      diffIssueReferenceSummary: () => ({
        addedReferencedIssues: [],
        removedReferencedIssues: [],
        currentReferencedIssues: [],
      }),
      emptySummary: () => ({ outbound: [], inbound: [] }),
      listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
      syncComment: async () => undefined,
      syncDocument: async () => undefined,
      syncIssue: async () => undefined,
    }),
    issueRecoveryActionService: () => mockIssueRecoveryActionService,
    issueService: () => mockIssueService,
    issueThreadInteractionService: () => mockIssueThreadInteractionService,
    logActivity: mockLogActivity,
    logActivityInTransaction: mockLogActivity, logActivityInTransactionBestEffort: mockLogActivity,
    projectService: () => ({}),
    routineService: () => ({
      syncRunStatusForIssue: vi.fn(async () => undefined),
    }),
    workProductService: () => ({
      listForIssue: vi.fn(async () => []),
    }),
  }));
  vi.doMock("../services/external-objects.js", () => ({
    externalObjectService: () => ({
      syncCommentSafely: vi.fn(async () => undefined),
      syncDocumentSafely: vi.fn(async () => undefined),
      syncIssueSafely: vi.fn(async () => undefined),
      listForIssue: vi.fn(async () => []),
      getIssueSummary: vi.fn(async () => null),
      getIssueSummaries: vi.fn(async () => []),
      refreshIssueObjects: vi.fn(async () => []),
    }),
  }));
  // Swap only the resolver for the forced-return routing tests; keep every other
  // summary-slot export real so the app-under-test is unaffected.
  vi.doMock("../services/summary-slots.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../services/summary-slots.js")>();
    return {
      ...actual,
      resolveSummaryGenerationReturnAssignee: mockResolveSummaryGenerationReturnAssignee,
    };
  });
}

type TestActor =
  | {
      type: "board";
      userId: string;
      companyIds: string[];
      // `oauth` is the un-elevated external caller: the same board shape, but it
      // does not carry the implicit local grant, so permission gates are enforced.
      source: "local_implicit" | "oauth";
      isInstanceAdmin: boolean;
    }
  | {
      type: "agent";
      agentId: string;
      companyId: string;
      runId: string | null;
    };

function loadAppModules() {
  return (async () => {
    const middleware = await import("../middleware/index.js");
    const issues = await import("../routes/issues.js");
    return [middleware, issues] as const;
  })();
}

async function createApp(actor?: TestActor) {
  const [{ errorHandler }, { issueRoutes }] = await loadAppModules();
  const app = express();
  app.use(express.json());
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
  app.use(reportUnexpectedRouteError("issue-execution-policy-routes"));
  app.use(errorHandler);
  return app;
}

// The GET /issues/:id read path runs two db query shapes the per-test PATCH
// mocks never needed: a three-level innerJoin chain (listIssueLinkedCases) and
// a where().orderBy() activity-log read (listSuccessfulRunHandoffStates). One
// recursive thenable node satisfies any traversal: joins and orderBy/limit
// collapse to empty rows, while a bare .where()/`.for` still resolves the
// hoisted agent row the PATCH wake path depends on.
const HANDOFF_AGENT_ROWS = [{
  id: "55555555-5555-4555-8555-555555555555",
  companyId: "company-1",
  agentId: "33333333-3333-4333-8333-333333333333",
  resourceId: "33333333-3333-4333-8333-333333333333",
  contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
  permissions: null,
  // Also used for closing-run attribution by the real done-tier guard.
  startedAt: new Date("2026-11-04T09:00:00Z"),
  createdAt: new Date("2026-11-04T08:58:00Z"),
}, {
  // The live, marker-carrying canonical Wiki Maintainer the resolver requires.
  id: "33333333-3333-4333-8333-333333333333",
  status: "idle",
  metadata: { pluginManagedAgent: { pluginKey: "paperclipai.plugin-llm-wiki", agentKey: "wiki-maintainer" } },
}];

// SUP-17410: ids that exercise the agent-reference guard. PHANTOM is the live
// transcription slip from SUP-16903 (4893 vs the intended 4895); OTHER_COMPANY
// exists but belongs to a different company.
const PHANTOM_AGENT_ID = "e75502a7-952d-4893-93df-6a2b524a804b";
const OTHER_COMPANY_AGENT_ID = "0f0f0f0f-1111-4222-8333-444444444444";

function dbChainNode(rows: unknown[]): Record<string, unknown> {
  return {
    where: () => dbChainNode(rows),
    unionAll: () => dbChainNode(rows),
    for: () => dbChainNode(rows),
    orderBy: () => dbChainNode([]),
    limit: () => dbChainNode([]),
    as: () => dbChainNode([]),
    offset: () => dbChainNode([]),
    innerJoin: () => dbChainNode([]),
    leftJoin: () => dbChainNode([]),
    leftJoinLateral: () => dbChainNode([]),
    returning: () => dbChainNode([]),
    prepare: () => ({ execute: async () => rows }),
    getSelectedFields: () => ({}),
    addSetOperators: () => dbChainNode([]),
    then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve(rows).then(onFulfilled, onRejected),
    catch: (onRejected: (reason: unknown) => unknown) => Promise.resolve(rows).catch(onRejected),
  };
}

describe("issue execution policy routes", () => {
  // Fixtures pin dates (monitor nextCheckAt 2026-12-01, startedAt 2026-11-04);
  // freeze Date so "future"/"past" comparisons never depend on the wall clock.
  // Only Date is faked: supertest and the route stack keep real timers.
  const FIXTURE_NOW = new Date("2026-11-04T10:00:00.000Z");

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: FIXTURE_NOW });
    vi.resetModules();
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../routes/issues.js");
    vi.doUnmock("../middleware/index.js");
    vi.doUnmock("../services/external-objects.js");
    registerModuleMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(null);
    mockIssueRecoveryActionService.resolveActiveForIssue.mockResolvedValue(null);
    mockResolveSummaryGenerationReturnAssignee.mockResolvedValue(null);
    mockIssueService.assertCheckoutOwner.mockResolvedValue({ adoptedFromRunId: null });
    mockIssueService.getByIdForUpdate.mockImplementation(async () => mockIssueService.getById());
    mockExecutionWorkspaceService.getStoredById.mockResolvedValue(null);
    mockIssueService.addComment.mockImplementation(async (_id: string, body: string) => ({
      id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      body,
    }));
    mockIssueService.findMentionedAgents.mockResolvedValue([]);
    mockIssueService.getRelationSummaries.mockResolvedValue({ blockedBy: [], blocks: [] });
    mockIssueService.getAncestors.mockResolvedValue([]);
    mockIssueService.findMentionedProjectIds.mockResolvedValue([]);
    mockIssueService.listBlockerAttention.mockResolvedValue(new Map());
    mockIssueService.listReviewAttention.mockResolvedValue(new Map());
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(null);
    mockIssueService.getActiveInboxArchiveFields.mockResolvedValue({});
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(null);
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([]);
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByComment.mockResolvedValue([]);
    mockIssueThreadInteractionService.create.mockResolvedValue({ id: "77777777-7777-4777-8777-777777777777" });
    mockIssueThreadInteractionService.getForIssue.mockResolvedValue(null);
    mockIssueThreadInteractionService.acceptInteraction.mockResolvedValue({
      interaction: null,
      createdIssues: [],
      continuationIssue: null,
    });
    mockIssueThreadInteractionService.rejectInteraction.mockResolvedValue(null);
    mockIssueApprovalService.listApprovalsForIssue.mockResolvedValue([]);
    mockHasQueuedInteractionResponse.mockResolvedValue(false);
    mockDbSelect.mockImplementation(() => ({ from: mockDbSelectFrom }));
    mockDbSelectFrom.mockImplementation((table?: unknown) => ({
      // These fixtures record no stage decisions (SUP-24233 reads them to
      // decide whether a close rests on recorded approvals).
      where: (...args: unknown[]) =>
        ["activity_log", "issue_execution_decisions"].includes(
          (table as Record<symbol, unknown> | undefined)?.[Symbol.for("drizzle:Name")] as string,
        )
          ? dbChainNode([])
          : (mockDbSelectWhere as (...a: unknown[]) => unknown)(...args),
      // See the hoisted default above: the fork's merge-arming done-transition
      // guard joins external_object_mentions to external_objects, and the GET
      // read path also chains three innerJoins (listIssueLinkedCases).
      innerJoin: () => dbChainNode([]),
    }));
    mockDbSelectFrom.mockImplementation((table) => {
      const name = getTableName(table as Parameters<typeof getTableName>[0]);
      // The landing-debt probe (activity_log) and recorded-decision reads
      // keep their empty fixtures; routing them to the generic where made
      // every close look landing-indebted.
      if (["activity_log", "issue_execution_decisions"].includes(name)) return { where: () => dbChainNode([]), innerJoin: () => dbChainNode([]), leftJoinLateral: () => dbChainNode([]) };
      if (name !== "issues" && name !== "agents") return { where: mockDbSelectWhere, innerJoin: () => dbChainNode([]), leftJoinLateral: () => dbChainNode([]) };
      return { leftJoinLateral: () => dbChainNode([]), innerJoin: () => dbChainNode([]), where: (condition: SQL) => {
        const ids = [...new Set(new PgDialect().sqlToQuery(condition).params
          .filter((value): value is string => typeof value === "string" && value !== "company-1"))];
        const rows = async () => name === "issues"
          ? (await Promise.all(ids.map(id => mockIssueService.getById(id)))).filter(row => row && ids.includes(row.id))
          : ids.map(id => id === "33333333-3333-4333-8333-333333333333"
            ? { id, companyId: "company-1", permissions: null, status: "idle", metadata: { pluginManagedAgent: { pluginKey: "paperclipai.plugin-llm-wiki", agentKey: "wiki-maintainer" } } }
            : { id, companyId: "company-1", permissions: null });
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
    });
    mockDbSelectWhere.mockImplementation(() => ({
      for: () => ({
        then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([{
            id: "55555555-5555-4555-8555-555555555555",
            companyId: "company-1",
            agentId: "33333333-3333-4333-8333-333333333333",
            contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
            permissions: null,
          }]).then(onFulfilled, onRejected),
      }),
      then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve([{
          id: "55555555-5555-4555-8555-555555555555",
          companyId: "company-1",
          agentId: "33333333-3333-4333-8333-333333333333",
          contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
          permissions: null,
        }]).then(onFulfilled, onRejected),
    }));
    mockDbSelectWhere.mockImplementation(() => dbChainNode(HANDOFF_AGENT_ROWS));
    mockIssueService.createChild.mockResolvedValue({
      issue: {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        companyId: "company-1",
        identifier: "PAP-1002",
        title: "Child issue",
      },
      parentBlockerAdded: false,
    });
    mockAccessService.canUser.mockResolvedValue(false);
    mockAccessService.decideReads.mockImplementation(async (_actor: unknown, resources: unknown[]) =>
      resources.map(() => ({ allowed: true, reason: "allow_test_read" })));
    mockAccessService.decide.mockImplementation(async (input: { actor?: { type?: string; source?: string }; action?: string }) => {
      const allowed = input.actor?.type === "board" && input.actor.source === "local_implicit"
        ? true
        : input.actor?.type === "agent" && [
            "company_scope:read",
            "issue:read",
            "issue:mutate",
            "runtime:manage",
            "tasks:assign",
          ].includes(input.action ?? "")
        ? true
        : Boolean(await mockAccessService.canUser() || await mockAccessService.hasPermission());
      return {
        allowed,
        action: input.action,
        reason: allowed ? "allow_explicit_grant" : "deny_missing_grant",
        explanation: allowed ? "Allowed by test grant." : `Missing permission: ${input.action ?? "action"}`,
      };
    });
    mockAccessService.hasPermission.mockResolvedValue(false);
  });

  it.each([
    { status: "done" },
    { status: "cancelled" },
    { assigneeAgentId: "33333333-3333-4333-8333-333333333333" },
    { assigneeUserId: "operator" },
    { interrupt: true },
    { comment: "Continue now" },
  ])("rejects mixed snapshot-guarded updates before execution side effects: %j", async (controlFields) => {
    const res = await request(await createApp({ type: "board", source: "local_implicit", userId: "local-board", companyIds: ["company-1"], isInstanceAdmin: false }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ expectedExecutionPolicy: null, executionPolicy: null, ...controlFields });
    expect(res.status).toBe(422);
    expect(res.body.error).toContain("policy-only");
    expect(mockIssueService.getById).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockRunnerGoalService.act).not.toHaveBeenCalled();
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });

  it("rejects a snapshot without a policy update", async () => {
    const res = await request(await createApp({ type: "board", source: "local_implicit", userId: "local-board", companyIds: ["company-1"], isInstanceAdmin: false }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ expectedExecutionPolicy: null });
    expect(res.status).toBe(422);
    expect(mockIssueService.getById).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("rejects a stale status version before changing or waking a task", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId: "company-1",
      status: "backlog", statusVersion: 8, title: "Prepared task", identifier: "TEST-1",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333", assigneeUserId: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockResolvedValue({ ...issue, status: "todo", statusVersion: 9 });
    const res = await request(await createApp())
      .patch(`/api/issues/${issue.id}`).send({ status: "todo", expectedStatusVersion: 7 });
    expect(res.status).toBe(409);
    expect(res.body.details).toMatchObject({ code: "issue_status_version_changed" });
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });

  it("does not adopt a checkout when a prepared task became active before promotion", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId: "company-1",
      status: "in_progress", statusVersion: 8, title: "Active task", identifier: "TEST-1",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333", assigneeUserId: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.assertCheckoutOwner.mockResolvedValueOnce({ adoptedFromRunId: "previous-run" });
    const res = await request(await createApp({
      type: "agent", agentId: issue.assigneeAgentId, companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    })).patch(`/api/issues/${issue.id}`).send({ status: "todo", expectedStatusVersion: 7 });
    expect(res.status).toBe(409);
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("forwards a matching status version to the locked update", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId: "company-1",
      status: "backlog", statusVersion: 7, title: "Prepared task", identifier: "TEST-1",
      assigneeAgentId: null, assigneeUserId: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockResolvedValue({ ...issue, status: "todo", statusVersion: 8 });
    const res = await request(await createApp())
      .patch(`/api/issues/${issue.id}`).send({ status: "todo", expectedStatusVersion: 7 });
    expect(res.status).toBe(200);
    expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({
      status: "todo", expectedStatusVersion: 7,
    });
  });

  it("does not audit or wake a promotion rejected by the locked version check", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId: "company-1",
      status: "backlog", statusVersion: 7, title: "Prepared task", identifier: "TEST-1",
      assigneeAgentId: null, assigneeUserId: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    const { conflict } = await import("../errors.js");
    mockIssueService.update.mockRejectedValueOnce(conflict("The task changed", { code: "issue_status_version_changed" }));
    const res = await request(await createApp())
      .patch(`/api/issues/${issue.id}`).send({ status: "todo", expectedStatusVersion: 7 });
    expect(res.status).toBe(409);
    expect(res.body.details).toMatchObject({ code: "issue_status_version_changed" });
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });

  it.each([
    { status: "done" }, { status: "cancelled" }, { title: "Changed" },
    { assigneeAgentId: "33333333-3333-4333-8333-333333333333" },
    { comment: "Start work" }, { interrupt: true }, { executionPolicy: null },
  ])("rejects mixed version-guarded promotions before execution effects: %j", async (fields) => {
    const res = await request(await createApp()).patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "todo", expectedStatusVersion: 0, ...fields });
    expect(res.status).toBe(422);
    expect(mockIssueService.getById).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });

  it("reauthorizes a terminal verdict against the review policy held under the update lock", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_review",
      reviewPolicy: "anyone",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1002",
      title: "Concurrent policy update",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getByIdForUpdate.mockResolvedValue({
      ...issue,
      reviewPolicy: "human_only",
    });

    const res = await request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "done" });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      details: {
        code: "review_policy_denied",
        policy: "human_only",
      },
    });
    expect(mockDb.transaction).toHaveBeenCalled();
    expect(mockIssueService.getByIdForUpdate).toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("rejects an agent-authored in_review transition without a review path", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1003",
      title: "Missing review path",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);

    const res = await request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_review" });

    expect(res.status).toBe(422);
    expect(res.body.error).toContain("invalid_issue_disposition");
    expect(res.body.error).toContain("request_confirmation");
    expect(res.body.details).toMatchObject({
      code: "invalid_issue_disposition",
      missing: "review_path",
    });
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows an agent-authored in_review transition with a pending confirmation interaction", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1004",
      title: "Pending confirmation",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([
      {
        id: "11111111-1111-4111-8111-111111111111",
        kind: "request_confirmation",
        status: "pending",
        createdByAgentId: "33333333-3333-4333-8333-333333333333",
        sourceRunId: "55555555-5555-4555-8555-555555555555",
      },
    ]);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_review" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({ status: "in_review" }),
      expect.anything(),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.not.objectContaining({ reviewInteractionId: expect.anything() }),
      }),
      expect.any(Array),
    );
    expect(mockLogActivity.mock.calls[0]?.[0]).toBe(mockIssueService.update.mock.calls[0]?.[2]);
  });

  it("binds an explicitly designated same-run confirmation to the review transition", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1004",
      title: "Pending confirmation",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([{
      id: "11111111-1111-4111-8111-111111111111",
      kind: "request_confirmation",
      status: "pending",
      createdByAgentId: "33333333-3333-4333-8333-333333333333",
      sourceRunId: "55555555-5555-4555-8555-555555555555",
      payload: { version: 1, prompt: "Approve this review?" },
    }]);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({
        status: "in_review",
        reviewInteractionId: "11111111-1111-4111-8111-111111111111",
      });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.not.objectContaining({ reviewInteractionId: expect.anything() }),
      expect.anything(),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        details: expect.objectContaining({
          reviewInteractionId: "11111111-1111-4111-8111-111111111111",
        }),
      }),
      expect.any(Array),
    );
  });

  it("binds a user-designated confirmation to the review transition activity", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: null,
      assigneeUserId: "local-board",
      createdByUserId: "local-board",
      identifier: "PAP-1004",
      title: "Pending confirmation",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([{
      id: "11111111-1111-4111-8111-111111111111",
      kind: "request_confirmation",
      status: "pending",
      createdByAgentId: null,
      createdByUserId: "local-board",
      sourceRunId: null,
      payload: { version: 1, prompt: "Approve this review?" },
    }]);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      changes: { status: { from: "todo", to: "in_review" } },
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({
        status: "in_review",
        reviewInteractionId: "11111111-1111-4111-8111-111111111111",
      });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.not.objectContaining({ reviewInteractionId: expect.anything() }),
      expect.anything(),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        actorType: "user",
        actorId: "local-board",
        details: expect.objectContaining({
          reviewInteractionId: "11111111-1111-4111-8111-111111111111",
        }),
      }),
      expect.any(Array),
    );
  });

  it("keeps a review transition and its confirmation binding in one rollback boundary", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1004",
      title: "Pending confirmation",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([{
      id: "11111111-1111-4111-8111-111111111111",
      kind: "request_confirmation",
      status: "pending",
      createdByAgentId: "33333333-3333-4333-8333-333333333333",
      sourceRunId: "55555555-5555-4555-8555-555555555555",
      payload: { version: 1, prompt: "Approve this review?" },
    }]);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      changes: { status: { from: "todo", to: "in_review" } },
      updatedAt: new Date(),
    }));
    mockLogActivity.mockRejectedValueOnce(new Error("activity insert failed"));

    const res = await request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({
        status: "in_review",
        reviewInteractionId: "11111111-1111-4111-8111-111111111111",
      });

    expect(res.status).toBe(500);
    expect(mockDb.transaction).toHaveBeenCalled();
    const updateTx = mockIssueService.update.mock.calls[0]?.[2];
    const activityTx = mockLogActivity.mock.calls[0]?.[0];
    expect(activityTx).toBe(updateTx);
  });

  it("rejects a review binding to a confirmation from another run", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1004",
      title: "Pending confirmation",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([{
      id: "11111111-1111-4111-8111-111111111111",
      kind: "request_confirmation",
      status: "pending",
      createdByAgentId: "33333333-3333-4333-8333-333333333333",
      sourceRunId: "44444444-4444-4444-8444-444444444444",
      payload: { version: 1, prompt: "Approve another run's request?" },
    }]);

    const res = await request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({
        status: "in_review",
        reviewInteractionId: "11111111-1111-4111-8111-111111111111",
      });

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: expect.stringContaining("created by this agent run"),
      details: { code: "invalid_review_interaction" },
    });
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows an agent-authored in_review transition with a typed execution participant", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1005",
      title: "Execution participant",
      executionPolicy: null,
      executionState: null,
    };
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [{ type: "agent", agentId: "44444444-4444-4444-8444-444444444444" }],
        },
      ],
    })!;
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_review", executionPolicy: policy });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({
        status: "in_review",
        executionState: expect.objectContaining({
          status: "pending",
          currentParticipant: expect.objectContaining({
            type: "agent",
            agentId: "44444444-4444-4444-8444-444444444444",
          }),
        }),
      }),
      expect.anything(),
    );
  });

  it("allows an agent-authored in_review transition with a scheduled monitor", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1006",
      title: "External review monitor",
      executionPolicy: null,
      executionState: null,
      monitorAttemptCount: 0,
      monitorNextCheckAt: null,
      monitorLastTriggeredAt: null,
      monitorNotes: null,
      monitorScheduledBy: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({
        status: "in_review",
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-12-01T12:00:00.000Z",
            scheduledBy: "assignee",
            notes: "Wait for external QA report.",
          },
        },
      });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({
        status: "in_review",
        monitorNextCheckAt: new Date("2026-12-01T12:00:00.000Z"),
      }),
      expect.anything(),
    );
  });

  describe("SUP-22840 top-level monitor alias", () => {
    const REVIEWER_AGENT_ID = "44444444-4444-4444-8444-444444444444";
    const RETURN_ASSIGNEE_AGENT_ID = "66666666-6666-4666-8666-666666666666";
    const aliasMonitor = { nextCheckAt: "2026-12-01T12:00:00.000Z" };

    function agentApp() {
      return createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "55555555-5555-4555-8555-555555555555",
      });
    }

    function seededIssue(executionPolicy: unknown, title: string) {
      return {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-2284",
        title,
        executionPolicy,
        executionState: null,
        monitorAttemptCount: 0,
        monitorNextCheckAt: null,
        monitorLastTriggeredAt: null,
        monitorNotes: null,
        monitorScheduledBy: null,
      };
    }

    const storedLadderRaw = {
      mode: "normal",
      commentRequired: true,
      returnAssigneeAgentId: RETURN_ASSIGNEE_AGENT_ID,
      maxReviewRounds: 3,
      baseRef: "main",
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [
            { id: "22222222-2222-4222-8222-222222222222", type: "agent", agentId: REVIEWER_AGENT_ID },
          ],
        },
      ],
    };

    it("translates the alias into the same monitor-only policy write as the nested spelling", async () => {
      const issue = seededIssue(storedLadderRaw, "Alias arm over live ladder");
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));

      const res = await request(await agentApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({ monitor: aliasMonitor });

      expect(res.status).toBe(200);
      const patch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(patch).not.toHaveProperty("monitor");
      expect(patch.executionPolicy).toEqual(
        normalizeIssueExecutionPolicy({ ...storedLadderRaw, monitor: aliasMonitor }),
      );
      expect(patch.executionPolicy).toMatchObject({
        baseRef: "main",
        returnAssigneeAgentId: RETURN_ASSIGNEE_AGENT_ID,
        maxReviewRounds: 3,
      });
      expect(patch).toMatchObject({
        monitorNextCheckAt: new Date("2026-12-01T12:00:00.000Z"),
      });
    });
    it("rejects a monitor alias when the stored policy changed before the locked write", async () => {
      const issue = seededIssue(storedLadderRaw, "Concurrent policy update");
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getByIdForUpdate.mockResolvedValue({
        ...issue,
        executionPolicy: { ...storedLadderRaw, maxReviewRounds: 5 },
      });

      const res = await request(await agentApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({ monitor: aliasMonitor });

      expect(res.status).toBe(409);
      expect(res.body.details).toMatchObject({ code: "issue_execution_policy_conflict" });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("arms a fresh policy when the stored executionPolicy is null", async () => {
      const issue = seededIssue(null, "Alias arm on null policy");
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));

      const res = await request(await agentApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({ monitor: aliasMonitor });

      expect(res.status).toBe(200);
      const patch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(patch).not.toHaveProperty("monitor");
      expect(patch.executionPolicy).toEqual(normalizeIssueExecutionPolicy({ monitor: aliasMonitor }));
      expect(patch).toMatchObject({
        monitorNextCheckAt: new Date("2026-12-01T12:00:00.000Z"),
      });
    });

    it("treats alias null as disarm while keeping the stored ladder", async () => {
      const issue = seededIssue(
        { ...storedLadderRaw, monitor: { nextCheckAt: "2026-11-01T00:00:00.000Z" } },
        "Alias disarm",
      );
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));

      const res = await request(await agentApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({ monitor: null });

      expect(res.status).toBe(200);
      const patch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(patch.executionPolicy).toEqual(
        normalizeIssueExecutionPolicy({ ...storedLadderRaw, monitor: null }),
      );
      expect(patch.executionPolicy).toMatchObject({
        baseRef: "main",
        returnAssigneeAgentId: RETURN_ASSIGNEE_AGENT_ID,
        maxReviewRounds: 3,
      });
      expect(patch).toMatchObject({ monitorNextCheckAt: null });
    });

    it("requires a closed workspace to reopen before an alias-only agent PATCH can commit", async () => {
      const workspaceId = "78787878-7878-4787-8787-787878787878";
      const issue = {
        ...seededIssue(null, "Alias on closed workspace"),
        executionWorkspaceId: workspaceId,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue, ...patch,
      }));
      mockExecutionWorkspaceService.getStoredById.mockResolvedValue({
        id: workspaceId,
        mode: "isolated_workspace",
        status: "archived",
        closedAt: new Date("2026-01-01T00:00:00.000Z"),
      });
      mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue.mockResolvedValue({
        ok: false,
        code: "rebuild_failed",
        message: "Failed to rebuild the execution workspace",
      });

      const res = await request(await agentApp())
        .patch(`/api/issues/${issue.id}`)
        .send({ monitor: aliasMonitor });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId, issue: expect.objectContaining({ id: issue.id }) }),
      );
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("refuses a body carrying both the alias and an executionPolicy key before any write", async () => {
      const issue = seededIssue(storedLadderRaw, "Alias conflict");
      mockIssueService.getById.mockResolvedValue(issue);

      const res = await request(await agentApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({
          monitor: aliasMonitor,
          executionPolicy: { monitor: { nextCheckAt: "2027-01-01T00:00:00.000Z" } },
        });

      expect(res.status).toBe(400);
      // The refusal rides the zod issue in `details`, pinned at ["monitor"].
      expect(res.body.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["monitor"],
            message: expect.stringContaining("monitor cannot be combined with executionPolicy"),
          }),
        ]),
      );
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("keeps unknown top-level keys a strict 400 that commits nothing", async () => {
      const issue = seededIssue(storedLadderRaw, "Strict around the alias");
      mockIssueService.getById.mockResolvedValue(issue);

      const res = await request(await agentApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({ monitorr: aliasMonitor, comment: "co-sent side effect", status: "todo" });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain("monitorr");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });
    it("checks recovery-action authority for monitor:null alias disarms", async () => {
      const issue = {
        ...seededIssue(null, "Recovery-owned card"),
        status: "in_progress",
        assigneeAgentId: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
        id: "88888888-8888-4888-8888-888888888888",
        kind: "monitor_timeout",
        ownerAgentId: RA_SEAT_AGENT_ID,
      } as never);

      const res = await request(await agentApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({ monitor: null });

      expect(res.status).toBe(403);
      expect(mockIssueRecoveryActionService.getActiveForIssue).toHaveBeenCalledWith(
        "company-1",
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      );
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    const RA_SEAT_AGENT_ID = "99999999-9999-4999-8999-999999999999";
    const storedReleaseAssuranceRaw = {
      mode: "normal",
      commentRequired: true,
      approvalAuthority: "release_assurance",
      stages: [
        {
          id: "12121212-1212-4121-8121-121212121212",
          type: "approval",
          approvalsNeeded: 1,
          participants: [
            { id: "23232323-2323-4232-8232-232323232323", type: "agent", agentId: RA_SEAT_AGENT_ID },
          ],
        },
      ],
    };

    it.each([
      { actor: "board", monitor: aliasMonitor },
      { actor: "board", monitor: null },
      { actor: "agent", monitor: aliasMonitor },
      { actor: "agent", monitor: null },
    ])("refuses $actor monitor updates on a release-assurance card", async ({ actor, monitor }) => {
      const issue = seededIssue(storedReleaseAssuranceRaw, "Release-assurance card");
      mockIssueService.getById.mockResolvedValue(issue);

      const app = actor === "agent" ? await agentApp() : await createApp();
      const res = await request(app)
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({ title: "Must not change", monitor });

      expect(res.status).toBe(422);
      expect(res.body.error).toContain("release_assurance");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("still refuses a caller-supplied executionPolicy that selects release-assurance authority", async () => {
      const issue = seededIssue(storedReleaseAssuranceRaw, "Nested selection refused");
      mockIssueService.getById.mockResolvedValue(issue);

      const res = await request(await createApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({ executionPolicy: { ...storedReleaseAssuranceRaw, monitor: aliasMonitor } });

      expect(res.status).toBe(422);
      expect(res.body.error).toContain("release_assurance");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });
    it("revalidates a stranded recovery action against a stored RA monitor without throwing", async () => {
      const issue = {
        ...seededIssue(
          { ...storedReleaseAssuranceRaw, monitor: aliasMonitor },
          "RA recovery projection",
        ),
        status: "todo",
        assigneeAgentId: null,
        monitorNextCheckAt: new Date(aliasMonitor.nextCheckAt),
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
        id: "88888888-8888-4888-8888-888888888888",
        kind: "stranded_assigned_issue",
        ownerAgentId: null,
        createdAt: new Date("2026-10-01T00:00:00.000Z"),
      } as never);
      mockIssueRecoveryActionService.resolveActiveForIssue.mockResolvedValue({
        id: "88888888-8888-4888-8888-888888888888",
        status: "cancelled",
        outcome: "cancelled",
        resolutionNote: "Recovery action became stale because the source issue now has a scheduled monitor.",
      } as never);

      const res = await request(await createApp())
        .get("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");

      expect(res.status).toBe(200);
      expect(mockIssueRecoveryActionService.resolveActiveForIssue).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceIssueId: issue.id,
          resolutionNote: expect.stringContaining("scheduled monitor"),
        }),
      );
    });
  });

  it("rejects a status change that would silently drop a monitor sent in the same body", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_review",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1006",
      title: "Monitor survives a status PATCH",
      executionPolicy: {
        stages: [],
        monitor: {
          nextCheckAt: "2027-01-01T12:00:00.000Z",
          maxAttempts: 3,
          scheduledBy: "assignee",
        },
      },
      executionState: null,
      monitorAttemptCount: 0,
      monitorNextCheckAt: new Date("2027-01-01T12:00:00.000Z"),
      monitorLastTriggeredAt: null,
      monitorNotes: null,
      monitorScheduledBy: "assignee",
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({
        status: "todo",
        monitor: {
          nextCheckAt: "2027-01-01T12:00:00.000Z",
          maxAttempts: 3,
          scheduledBy: "assignee",
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error, JSON.stringify(res.body)).toContain("Monitor can only be scheduled");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("rejects board-authored in_review transitions without a review path", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1007",
      title: "Board repair",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_review" });

    expect(res.status).toBe(422);
    expect(res.body.error).toContain("invalid_issue_disposition");
    expect(res.body.details).toMatchObject({
      code: "invalid_issue_disposition",
      missing: "review_path",
    });
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows board-authored in_review transitions with a human assignee", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1008",
      title: "Board repair with human reviewer",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_review", assigneeAgentId: null, assigneeUserId: "human-reviewer" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({ status: "in_review", assigneeAgentId: null, assigneeUserId: "human-reviewer" }),
      expect.anything(),
    );
    expect(mockDb.transaction).toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.updated",
        actorType: "user",
        actorId: "local-board",
        details: expect.objectContaining({ status: "in_review" }),
      }),
      expect.any(Array),
    );
    expect(mockLogActivity.mock.calls[0]?.[0]).toBe(mockIssueService.update.mock.calls[0]?.[2]);
    expect(mockIssueThreadInteractionService.listForIssue).not.toHaveBeenCalled();
    expect(mockIssueApprovalService.listApprovalsForIssue).not.toHaveBeenCalled();
  });

  it("allows board-authored in_review transitions with a pending confirmation interaction", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1009",
      title: "Board repair with pending interaction",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([
      { id: "interaction-1", kind: "request_confirmation", status: "pending" },
    ]);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_review" });

    expect(res.status).toBe(200);
    expect(mockIssueThreadInteractionService.listForIssue).toHaveBeenCalled();
  });

  it("allows board-authored in_review transitions with a scheduled monitor", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1010",
      title: "Board repair with scheduled monitor",
      executionPolicy: null,
      executionState: null,
      monitorAttemptCount: 0,
      monitorNextCheckAt: null,
      monitorLastTriggeredAt: null,
      monitorNotes: null,
      monitorScheduledBy: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({
        status: "in_review",
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-12-01T12:00:00.000Z",
            scheduledBy: "assignee",
            notes: "Wait for external QA report.",
          },
        },
      });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({
        status: "in_review",
        monitorNextCheckAt: new Date("2026-12-01T12:00:00.000Z"),
      }),
      expect.anything(),
    );
  });

  it("allows board-authored in_review transitions with a typed execution participant", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1011",
      title: "Board repair with execution participant",
      executionPolicy: null,
      executionState: null,
    };
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [{ type: "agent", agentId: "44444444-4444-4444-8444-444444444444" }],
        },
      ],
    })!;
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_review", executionPolicy: policy });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({
        status: "in_review",
        executionState: expect.objectContaining({
          status: "pending",
          currentParticipant: expect.objectContaining({
            type: "agent",
            agentId: "44444444-4444-4444-8444-444444444444",
          }),
        }),
      }),
      expect.anything(),
    );
  });

  it("allows board-authored in_review transitions with a linked pending approval", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1012",
      title: "Board repair with pending approval",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueApprovalService.listApprovalsForIssue.mockResolvedValue([
      { id: "approval-1", status: "pending" },
    ]);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_review" });

    expect(res.status).toBe(200);
    expect(mockIssueApprovalService.listApprovalsForIssue).toHaveBeenCalled();
  });

  it("rejects board-authored in_review repair updates without a review path (fork policy)", async () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1007",
      title: "Board repair",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_review" });

    // SUP-10525: the review-path requirement is deliberately NOT gated on
    // `actorType === "agent"`. Upstream exempts a board/user actor here; under
    // fork policy a board repair that parks an issue in in_review with no review
    // path is refused for the same reason an agent's is. Inverted rather than
    // deleted so the divergence stays guarded.
    expect(res.status).toBe(422);
    expect(res.body.details).toMatchObject({
      code: "invalid_issue_disposition",
      missing: "review_path",
    });
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows a board user to cancel an active agent review task", async () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
        },
      ],
    })!;
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_review",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1008",
      title: "Active review",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: "11111111-1111-4111-8111-111111111111",
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
        returnAssignee: { type: "agent", agentId: "44444444-4444-4444-8444-444444444444" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "cancelled" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({
        status: "cancelled",
        executionState: null,
        actorAgentId: null,
        actorUserId: "local-board",
      }),
      expect.anything(),
      undefined,
      expect.any(Array),
    );
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });

  it("allows a board user to cancel a drifted pending agent review task", async () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
        },
      ],
    })!;
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "blocked",
      assigneeAgentId: "44444444-4444-4444-8444-444444444444",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1009",
      title: "Drifted active review",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: "11111111-1111-4111-8111-111111111111",
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
        returnAssignee: { type: "agent", agentId: "44444444-4444-4444-8444-444444444444" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "cancelled" });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({
        status: "cancelled",
        executionState: null,
        actorAgentId: null,
        actorUserId: "local-board",
      }),
      expect.anything(),
      undefined,
      expect.any(Array),
    );
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updatePatch.status).toBe("cancelled");
    expect(updatePatch.assigneeAgentId).toBeUndefined();
    expect(updatePatch.assigneeUserId).toBeUndefined();
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });

  it("keeps the review stage pending when a board user reassigns to an eligible participant", async () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [
            { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
            { type: "agent", agentId: "55555555-5555-4555-8555-555555555555" },
          ],
        },
      ],
    })!;
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_review",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1010",
      title: "Reassigned review",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: "11111111-1111-4111-8111-111111111111",
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
        returnAssignee: { type: "agent", agentId: "44444444-4444-4444-8444-444444444444" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ assigneeAgentId: "55555555-5555-4555-8555-555555555555" });

    expect(res.status).toBe(200);
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updatePatch.status).toBe("in_review");
    expect(updatePatch.assigneeAgentId).toBe("55555555-5555-4555-8555-555555555555");
    expect(updatePatch.assigneeUserId).toBeNull();
    expect(updatePatch.executionState).toMatchObject({
      status: "pending",
      currentStageId: "11111111-1111-4111-8111-111111111111",
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: "55555555-5555-4555-8555-555555555555" },
      returnAssignee: { type: "agent", agentId: "44444444-4444-4444-8444-444444444444" },
    });
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });

  it("rejects a PATCH inserting a stage behind the live pointer (SUP-16525 INV-LADDER-1)", async () => {
    const stage1Id = "aaaaaaaa-0000-4000-8000-000000000001";
    const stage2Id = "aaaaaaaa-0000-4000-8000-000000000002";
    const stage3Id = "aaaaaaaa-0000-4000-8000-000000000003";
    const newStageId = "bbbbbbbb-0000-4000-8000-000000000004";
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: stage1Id,
          type: "review",
          participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
        },
        {
          id: stage2Id,
          type: "review",
          participants: [{ type: "agent", agentId: "44444444-4444-4444-8444-444444444444" }],
        },
        { id: stage3Id, type: "approval", participants: [{ type: "user", userId: "cto-user" }] },
      ],
    })!;
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_review",
      assigneeAgentId: "44444444-4444-4444-8444-444444444444",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1011",
      title: "Armed ladder",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: stage2Id,
        currentStageIndex: 1,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: "44444444-4444-4444-8444-444444444444" },
        returnAssignee: { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
        completedStageIds: [stage1Id],
        skippedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    mockIssueService.getById.mockResolvedValue(issue);

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            {
              id: stage1Id,
              type: "review",
              participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
            },
            {
              id: newStageId,
              type: "review",
              participants: [{ type: "agent", agentId: "44444444-4444-4444-8444-444444444444" }],
            },
            {
              id: stage2Id,
              type: "review",
              participants: [{ type: "agent", agentId: "44444444-4444-4444-8444-444444444444" }],
            },
            { id: stage3Id, type: "approval", participants: [{ type: "user", userId: "cto-user" }] },
          ],
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.details).toMatchObject({
      code: "execution_policy_stage_inserted_behind_pointer",
      offendingStageId: newStageId,
      currentStageId: stage2Id,
    });
    // Fail-closed: the refusal happens before any write, so the stored policy,
    // pointer and completed set are left byte-identical to their pre-PATCH values.
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  // SUP-16525 §4: the route-level probe for the ONE sanctioned recovery from
  // INV-LADDER-1. The same body that is refused above must persist a
  // self-consistent pointer when — and only when — it carries the explicit,
  // authorization-checked `rearmExecutionPolicy` opt-in.
  function armedLadderInsertIssue() {
    const stage1Id = "aaaaaaaa-0000-4000-8000-000000000001";
    const stage2Id = "aaaaaaaa-0000-4000-8000-000000000002";
    const stage3Id = "aaaaaaaa-0000-4000-8000-000000000003";
    const newStageId = "bbbbbbbb-0000-4000-8000-000000000004";
    const agentCoder = "33333333-3333-4333-8333-333333333333";
    const agentLE = "44444444-4444-4444-8444-444444444444";
    // The already-completed first gate is decided by a third agent, so no stage
    // in this ladder is gated solely by the coder return assignee (SUP-10602 /
    // assertIssueExecutionPolicyGatesAreEnforceable).
    const agentOther = "66666666-6666-4666-8666-666666666666";
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        { id: stage1Id, type: "review", participants: [{ type: "agent", agentId: agentOther }] },
        { id: stage2Id, type: "review", participants: [{ type: "agent", agentId: agentLE }] },
        { id: stage3Id, type: "approval", participants: [{ type: "user", userId: "cto-user" }] },
      ],
    })!;
    // newStage is spliced in BEFORE the live pointer (stage2) — the shape
    // INV-LADDER-1 refuses without the opt-in.
    const rearmBody = {
      mode: "normal",
      commentRequired: true,
      stages: [
        { id: stage1Id, type: "review", participants: [{ type: "agent", agentId: agentOther }] },
        { id: newStageId, type: "review", participants: [{ type: "agent", agentId: agentLE }] },
        { id: stage2Id, type: "review", participants: [{ type: "agent", agentId: agentLE }] },
        { id: stage3Id, type: "approval", participants: [{ type: "user", userId: "cto-user" }] },
      ],
    };
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_review",
      // The assignee is the coder, NOT the LE whose gate is being re-seated: a
      // stage gated solely by its own return assignee is refused by the
      // satisfiability guard (SUP-13526), and that guard must keep firing.
      assigneeAgentId: agentCoder,
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1012",
      title: "Re-arm a rewritten ladder",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: stage2Id,
        currentStageIndex: 1,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: agentLE },
        returnAssignee: { type: "agent", agentId: agentCoder },
        completedStageIds: [stage1Id],
        skippedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    return { issue, rearmBody, stageIds: [stage1Id, newStageId, stage2Id, stage3Id], stage1Id, stage2Id, newStageId, agentLE };
  }

  it("persists both pointer halves when an authorized re-arm rewrites the ladder (SUP-16525 §4)", async () => {
    const { issue, rearmBody, stageIds, stage1Id, newStageId } = armedLadderInsertIssue();
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    // Control: the identical body WITHOUT the opt-in is still refused, and no
    // write reaches the store (fail closed).
    const refused = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ executionPolicy: rearmBody });
    expect(refused.status).toBe(422);
    expect(refused.body.details).toMatchObject({
      code: "execution_policy_stage_inserted_behind_pointer",
      offendingStageId: newStageId,
    });
    expect(mockIssueService.update).not.toHaveBeenCalled();

    // Board re-arm: accepted.
    const boardRes = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ executionPolicy: rearmBody, rearmExecutionPolicy: true });
    expect(boardRes.status).toBe(200);

    // The sanctioned caller inside the ladder (the assignee/LE) can re-arm its
    // own card too — the opt-in is not a board-only escape hatch.
    const agentRes = await request(await createApp({
      type: "agent",
      agentId: issue.assigneeAgentId,
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ executionPolicy: rearmBody, rearmExecutionPolicy: true });
    expect(agentRes.status).toBe(200);

    const patch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
    // The rewritten ladder is persisted in the requested order...
    const writtenPolicy = patch.executionPolicy as { stages: Array<{ id: string }> };
    expect(writtenPolicy.stages.map((stage) => stage.id)).toEqual(stageIds);
    // ...and BOTH halves of the duplicated pointer are re-seated onto the first
    // stage that is not already completed, i.e. the newly inserted gate.
    const writtenState = patch.executionState as Record<string, unknown>;
    expect(patch.status).toBe("in_review");
    expect(writtenState.currentStageId).toBe(newStageId);
    expect(writtenState.currentStageIndex).toBe(1);
    expect(writtenPolicy.stages[writtenState.currentStageIndex as number]!.id).toBe(
      writtenState.currentStageId,
    );
    expect(writtenState.completedStageIds).toEqual([stage1Id]);
    expect(writtenState.skippedStageIds).toEqual([]);
    // A re-arm records no verdict: the re-armed gate is in NEITHER resolved set,
    // so it still blocks a close until it earns a real decision row.
    expect(writtenState.completedStageIds).not.toContain(newStageId);
    expect(writtenState.skippedStageIds).not.toContain(newStageId);
  });

  it("refuses a re-arm that carries no executionPolicy in the same body", async () => {
    const { issue } = armedLadderInsertIssue();
    mockIssueService.getById.mockResolvedValue(issue);

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ rearmExecutionPolicy: true });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("execution_policy_rearm_requires_policy_write");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("keeps a completed projection on board block and re-arms only a replacement stage", async () => {
    const issueId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const oldStageId = "aaaaaaaa-0000-4000-8000-000000000001";
    const newStageId = "bbbbbbbb-0000-4000-8000-000000000009";
    const coderId = "33333333-3333-4333-8333-333333333333";
    const reviewerId = "44444444-4444-4444-8444-444444444444";
    const policy = normalizeIssueExecutionPolicy({
      stages: [{ id: oldStageId, type: "review", participants: [{ type: "agent", agentId: reviewerId }] }],
    })!;
    const completed = {
      id: issueId,
      companyId: "company-1",
      status: "in_progress",
      assigneeAgentId: coderId,
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-25524",
      title: "Completed review parked by the board",
      executionPolicy: policy,
      executionState: {
        status: "completed",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: { type: "agent", agentId: coderId, userId: null },
        completedStageIds: [oldStageId],
        skippedStageIds: [],
        lastDecisionId: "9c085e9b-9c08-49c0-89c0-9c085e9b9c08",
        lastDecisionOutcome: "approved",
      },
    };
    mockIssueService.getById.mockResolvedValue(completed);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...completed,
      ...patch,
      updatedAt: new Date(),
    }));

    const blocked = await request(await createApp())
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "blocked",
        comment: "Parking the approved card",
        unblockDescriptor: { owner: "board", action: "Board asks for another review" },
      });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(200);
    expect(blocked.body.status).toBe("blocked");
    expect(blocked.body.executionState).toMatchObject({
      status: "completed",
      completedStageIds: [oldStageId],
      lastDecisionId: "9c085e9b-9c08-49c0-89c0-9c085e9b9c08",
    });

    const refusedReview = await request(await createApp())
      .patch(`/api/issues/${issueId}`)
      .send({ status: "in_review", comment: "Re-open the same review" });
    expect(refusedReview.status, JSON.stringify(refusedReview.body)).toBe(422);
    expect(JSON.stringify(refusedReview.body)).toContain("cannot move this issue to in_review");

    const sameStages = await request(await createApp())
      .patch(`/api/issues/${issueId}`)
      .send({
        rearmExecutionPolicy: true,
        executionPolicy: {
          stages: [{ id: oldStageId, type: "review", participants: [{ type: "agent", agentId: reviewerId }] }],
        },
      });
    expect(sameStages.status, JSON.stringify(sameStages.body)).toBe(200);
    expect(sameStages.body.executionState).toMatchObject({ status: "completed", currentStageId: null });

    const replacement = {
      stages: [{ id: newStageId, type: "review", participants: [{ type: "agent", agentId: reviewerId }] }],
    };
    const rearmed = await request(await createApp())
      .patch(`/api/issues/${issueId}`)
      .send({ rearmExecutionPolicy: true, executionPolicy: replacement });
    expect(rearmed.status, JSON.stringify(rearmed.body)).toBe(200);
    expect(rearmed.body.status).toBe("in_review");
    expect(rearmed.body.executionState).toMatchObject({
      status: "pending",
      currentStageId: newStageId,
    });
    expect(rearmed.body.executionState.completedStageIds).not.toContain(newStageId);

    mockIssueService.getById.mockResolvedValue({
      ...completed,
      status: rearmed.body.status,
      assigneeAgentId: rearmed.body.assigneeAgentId,
      executionPolicy: rearmed.body.executionPolicy,
      executionState: rearmed.body.executionState,
    });
    mockIssueService.update.mockClear();
    const closed = await request(await createApp())
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done", comment: "Closing without another review" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(409);
    expect(closed.body.code).toBe("done_transition_missing_delivery");
    expect(closed.body.error).toContain(newStageId);
    expect(closed.body.error).toContain("has no recorded decision");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("refuses a re-arm that smuggles another workflow mutation into the same body", async () => {
    const { issue, rearmBody } = armedLadderInsertIssue();
    mockIssueService.getById.mockResolvedValue(issue);

    // ...a stage verdict in the same body...
    const verdict = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ executionPolicy: rearmBody, rearmExecutionPolicy: true, status: "done" });

    expect(verdict.status).toBe(422);
    expect(verdict.body.code).toBe("execution_policy_rearm_conflicts_with_status");
    expect(mockIssueService.update).not.toHaveBeenCalled();

    // ...and a monitor change, which the re-arm's short-circuit would drop.
    const monitor = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({
        executionPolicy: {
          ...rearmBody,
          monitor: {
            nextCheckAt: "2026-12-01T12:00:00.000Z",
            scheduledBy: "assignee",
            notes: "Wait for external QA report.",
          },
        },
        rearmExecutionPolicy: true,
      });

    expect(monitor.status).toBe(422);
    expect(monitor.body.code).toBe("execution_policy_rearm_conflicts_with_monitor_change");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("refuses the re-arm to an assignee agent without runtime:manage", async () => {
    const { issue, rearmBody } = armedLadderInsertIssue();
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));
    // The assignee holds issue:mutate (it clears the write boundary above) but
    // not runtime:manage — the re-arm gate must still refuse it.
    const defaultDecide = mockAccessService.decide.getMockImplementation()!;
    mockAccessService.decide.mockImplementation(async (input: { actor?: { type?: string; source?: string }; action?: string }) => {
      if (input.action === "runtime:manage") {
        return {
          allowed: false,
          action: "runtime:manage",
          reason: "deny_missing_grant",
          explanation: "Missing permission: runtime:manage",
        };
      }
      return defaultDecide(input);
    });

    const res = await request(await createApp({
      type: "agent",
      agentId: issue.assigneeAgentId,
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ executionPolicy: rearmBody, rearmExecutionPolicy: true });

    expect(res.status).toBe(403);
    expect(res.body.details?.explanation ?? res.body.error).toContain("runtime:manage");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  async function approveReviewStage(replyQueued: boolean) {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
        },
        {
          id: "22222222-2222-4222-8222-222222222222",
          type: "approval",
          participants: [{ type: "agent", agentId: "66666666-6666-4666-8666-666666666666" }],
        },
      ],
    })!;
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_review",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      title: "Queued reply during review",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: "11111111-1111-4111-8111-111111111111",
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
        returnAssignee: { type: "agent", agentId: "44444444-4444-4444-8444-444444444444" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));
    mockIssueService.addComment.mockResolvedValue({
      id: "77777777-7777-4777-8777-777777777777",
      issueId: issue.id,
      companyId: "company-1",
      body: "Approved after review.",
      createdAt: new Date(),
    });
    mockHasQueuedInteractionResponse.mockResolvedValue(replyQueued);

    return request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "done", comment: "Approved after review." });
  }

  it("hands a stage approval to the next participant when no reply is queued", async () => {
    const res = await approveReviewStage(false);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updatePatch.status).toBe("in_review");
    expect(updatePatch.assigneeAgentId).toBe("66666666-6666-4666-8666-666666666666");
    expect(updatePatch.executionState).toMatchObject({
      status: "pending",
      currentStageId: "22222222-2222-4222-8222-222222222222",
      completedStageIds: ["11111111-1111-4111-8111-111111111111"],
      lastDecisionOutcome: "approved",
    });
    expect(mockDbInsertValues).toHaveBeenCalledWith(expect.objectContaining({
      stageId: "11111111-1111-4111-8111-111111111111",
      actorAgentId: "33333333-3333-4333-8333-333333333333",
      outcome: "approved",
    }));
  });

  it("keeps the reviewer assigned and asks it to decide again when a reply to it is queued", async () => {
    const res = await approveReviewStage(true);

    expect(res.status).toBe(409);
    expect(res.body.details.code).toBe("interaction_response_queued");
    expect(res.body.error).toContain("This stage decision was not saved");
    expect(res.body.error).toContain("submit the decision again");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockDbInsertValues).not.toHaveBeenCalled();
  });

  it("keeps the assignee when an agent submits for review while a reply to it is queued", async () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [{ type: "agent", agentId: "44444444-4444-4444-8444-444444444444" }],
        },
      ],
    })!;
    mockIssueService.getById.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_progress",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      title: "Queued reply before review",
      executionPolicy: policy,
      executionState: null,
    });
    mockHasQueuedInteractionResponse.mockResolvedValue(true);

    const res = await request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "55555555-5555-4555-8555-555555555555",
    }))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_review" });

    expect(res.status).toBe(409);
    expect(res.body.details.code).toBe("interaction_response_queued");
    expect(res.body.error).toBe("The user already responded. Keep the current assignee so the queued response can continue after this run.");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  function roundCapReviewIssue(overrides: Record<string, unknown> = {}, stateOverrides: Record<string, unknown> = {}) {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
        },
      ],
    })!;
    return {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_review",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      responsibleUserId: "board-user",
      createdByUserId: "local-board",
      identifier: "PAP-2001",
      title: "Round-cap review",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: "11111111-1111-4111-8111-111111111111",
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
        returnAssignee: { type: "agent", agentId: "44444444-4444-4444-8444-444444444444" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        ...stateOverrides,
      },
      ...overrides,
    };
  }

  it("mints exactly one review-escalation interaction at the round cap (SUP-14805)", async () => {
    const issue = roundCapReviewIssue({}, { changesRequestedCount: 2 });
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(
      await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "77777777-7777-4777-8777-777777777777",
      }),
    )
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_progress", comment: "Round three — still not converging" });

    expect(res.status).toBe(200);
    // The stage stays pending and the responsible human becomes the assignee.
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updatePatch.status).toBe("in_review");
    expect(updatePatch.assigneeAgentId).toBeNull();
    expect(updatePatch.assigneeUserId).toBe("board-user");
    expect(updatePatch.executionState).toMatchObject({
      status: "pending",
      currentParticipant: { type: "user", userId: "board-user" },
      changesRequestedCount: 3,
    });

    // Exactly one interaction is minted, as a user-actor request_confirmation.
    expect(mockIssueThreadInteractionService.create).toHaveBeenCalledTimes(1);
    const [createIssue, createOptions, createActor] =
      mockIssueThreadInteractionService.create.mock.calls[0] as unknown as [
        unknown,
        Record<string, unknown>,
        Record<string, unknown>,
      ];
    expect(createIssue).toEqual({
      id: issue.id,
      companyId: issue.companyId,
      identifier: issue.identifier ?? null,
    });
    expect(createOptions).toMatchObject({
      kind: "request_confirmation",
      addresseeAgentId: null,
      resolverPolicy: "human_only",
      continuationPolicy: "wake_assignee",
      sourceRunId: "77777777-7777-4777-8777-777777777777",
    });
    expect(createOptions.idempotencyKey).toMatch(
      /^review-escalation:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:11111111-1111-4111-8111-111111111111:3:[a-f0-9]{16}$/,
    );
    expect(createOptions.payload).toMatchObject({
      version: 1,
      prompt: "Approve this review, or request further changes (round cap reached).",
      acceptLabel: "Approve & advance",
      rejectLabel: "Request changes",
      rejectRequiresReason: true,
      allowDeclineReason: true,
    });
    const details = (createOptions.payload as { detailsMarkdown: string }).detailsMarkdown;
    expect(details).toContain("reaching the round cap of 3");
    expect(details).toContain("> Round three — still not converging");
    expect(details).toContain("Return assignee: agent 44444444-4444-4444-8444-444444444444");
    expect(details).toContain("on issue `PAP-2001`");
    expect(details).toContain("a human send-back does not burn a round");
    // Created as the escalated human, not the reviewer agent.
    expect(createActor).toEqual({ agentId: null, userId: "board-user" });
  });

  it("mints no interaction below the round cap", async () => {
    const issue = roundCapReviewIssue({}, { changesRequestedCount: 1 });
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(
      await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "77777777-7777-4777-8777-777777777777",
      }),
    )
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_progress", comment: "Round two feedback" });

    expect(res.status).toBe(200);
    // Below the cap: hand back to the executor, no escalation, no card.
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updatePatch.status).toBe("in_progress");
    expect(updatePatch.assigneeAgentId).toBe("44444444-4444-4444-8444-444444444444");
    expect(mockIssueThreadInteractionService.create).not.toHaveBeenCalled();
  });

  it("mints no second interaction when a drifted assignee re-asserts the escalated hold", async () => {
    // The stage is already escalated (participant is the responsible human, round
    // count at the cap), but the assignee drifted back to the agent reviewer.
    // Re-asserting the hold must not mint a fresh card.
    const issue = roundCapReviewIssue(
      { assigneeAgentId: "33333333-3333-4333-8333-333333333333", assigneeUserId: null },
      {
        currentParticipant: { type: "user", userId: "board-user" },
        changesRequestedCount: 3,
      },
    );
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(
      await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "77777777-7777-4777-8777-777777777777",
      }),
    )
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ description: "Still working on the fix" });

    expect(res.status).toBe(200);
    // The hold re-asserts: the responsible human is the assignee again.
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updatePatch.assigneeAgentId).toBeNull();
    expect(updatePatch.assigneeUserId).toBe("board-user");
    expect(mockIssueThreadInteractionService.create).not.toHaveBeenCalled();
  });

  it("hands a stalled review to the arbiter and records the hand-off in activity with the decision (R20)", async () => {
    const arbiterAgentId = "66666666-6666-4666-8666-666666666666";
    const head = "c0ffee".padEnd(40, "0");
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
        },
      ],
      stallEscalation: { afterRounds: 2, toAgentId: arbiterAgentId },
    })!;
    const issue = roundCapReviewIssue(
      { executionPolicy: policy },
      { changesRequestedCount: 1, deliveredHeadSha: head, bouncedHeadSha: head },
    );
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(
      await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "77777777-7777-4777-8777-777777777777",
      }),
    )
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_progress", comment: "Same finding on the same head" });

    expect(res.status).toBe(200);
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updatePatch.status).toBe("in_review");
    expect(updatePatch.assigneeAgentId).toBe(arbiterAgentId);
    expect(updatePatch.executionState).toMatchObject({
      status: "pending",
      currentParticipant: { type: "agent", agentId: arbiterAgentId },
      changesRequestedCount: 2,
      stallHandoff: { arbiterAgentId, signals: ["same_head_rebounced"] },
    });
    const stallActivity = (mockLogActivity.mock.calls as unknown as Array<[unknown, Record<string, unknown>]>)
      .map(([, input]) => input)
      .filter((input) => input.action === "issue.review_stall_escalated");
    expect(stallActivity).toHaveLength(1);
    expect(stallActivity[0]).toMatchObject({
      entityId: issue.id,
      agentId: "33333333-3333-4333-8333-333333333333",
      details: {
        identifier: "PAP-2001",
        decisionId: expect.any(String),
        arbiterAgentId,
        stageId: "11111111-1111-4111-8111-111111111111",
        changesRequestedCount: 2,
        afterRounds: 2,
        maxRounds: DEFAULT_MAX_REVIEW_ROUNDS,
        signals: ["same_head_rebounced"],
        deliveredHeadSha: head,
        returnAssignee: { type: "agent", agentId: "44444444-4444-4444-8444-444444444444" },
      },
    });
    // The arbiter is not the round-cap human: no escalation card.
    expect(mockIssueThreadInteractionService.create).not.toHaveBeenCalled();
  });

  it.each(["terminated", "paused"] as const)("skips the hand-off to a %s arbiter and bounces as usual (R20)", async (status) => {
    const arbiterAgentId = status === "terminated" ? TERMINATED_ARBITER_ID : PAUSED_ARBITER_ID;
    const head = "c0ffee".padEnd(40, "0");
    // The policy was valid when written; the arbiter became unavailable later.
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
        },
      ],
      stallEscalation: { afterRounds: 2, toAgentId: arbiterAgentId },
    })!;
    const issue = roundCapReviewIssue(
      { executionPolicy: policy },
      { changesRequestedCount: 1, deliveredHeadSha: head, bouncedHeadSha: head },
    );
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(
      await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "77777777-7777-4777-8777-777777777777",
      }),
    )
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ status: "in_progress", comment: "Same finding on the same head" });

    expect(res.status).toBe(200);
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updatePatch.status).toBe("in_progress");
    expect(updatePatch.assigneeAgentId).toBe("44444444-4444-4444-8444-444444444444");
    expect(updatePatch.executionState).toMatchObject({ status: "changes_requested", changesRequestedCount: 2 });
    expect(updatePatch.executionState).not.toHaveProperty("stallHandoff");
    const stallActivity = (mockLogActivity.mock.calls as unknown as Array<[unknown, Record<string, unknown>]>)
      .filter(([, input]) => input.action === "issue.review_stall_escalated");
    expect(stallActivity).toHaveLength(0);
  });

  it.each([
    ["the execution state", { executionState: { status: "pending", stallHandoff: null } }],
    ["a stall hand-off record", { stallHandoff: { stageId: "11111111-1111-4111-8111-111111111111" } }],
    ["a delivered head", { deliveredHeadSha: "c".repeat(40) }],
    ["a bounced head", { bouncedHeadSha: "c".repeat(40) }],
  ])("refuses a PATCH that writes %s directly (R20)", async (_label, forged) => {
    const issue = roundCapReviewIssue({}, { changesRequestedCount: 1 });
    mockIssueService.getById.mockResolvedValue(issue);
    for (const actor of [
      undefined,
      {
        type: "agent" as const,
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "77777777-7777-4777-8777-777777777777",
      },
    ]) {
      const res = await request(await createApp(actor))
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({ status: "in_progress", comment: "Forged bookkeeping", ...forged });

      expect(res.status).toBe(400);
    }
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it.each([
    ["a non-sha string", "not-a-sha"],
    ["a short sha", "abc1234"],
    ["39 hex digits", "a".repeat(39)],
    ["41 hex digits", "a".repeat(41)],
    ["non-hex characters", "z".repeat(40)],
  ])("refuses a deliveryIdentity whose headSha is %s (R20)", async (_label, headSha) => {
    const issue = roundCapReviewIssue({ status: "in_progress" });
    mockIssueService.getById.mockResolvedValue(issue);

    const res = await request(
      await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "77777777-7777-4777-8777-777777777777",
      }),
    )
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({
        status: "in_review",
        deliveryIdentity: { repo: { owner: "TEA-Core", repo: "paperclip" }, branch: "SUP-1-branch", headSha },
      });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("headSha");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("dissolves the review when a board user reassigns an in_review task to a non-participant", async () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
        },
      ],
    })!;
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_review",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1011",
      title: "Reassigned away from review",
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: "11111111-1111-4111-8111-111111111111",
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
        returnAssignee: { type: "agent", agentId: "44444444-4444-4444-8444-444444444444" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ assigneeAgentId: "55555555-5555-4555-8555-555555555555" });

    expect(res.status).toBe(200);
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updatePatch.status).toBe("in_progress");
    expect(updatePatch.executionState).toBeNull();
    expect(updatePatch.assigneeAgentId).toBe("55555555-5555-4555-8555-555555555555");
    expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
  });

  it("does not auto-start execution review when reviewers are added to an already in_review issue", async () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "review",
          participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
        },
      ],
    })!;
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: "local-board",
      createdByUserId: "local-board",
      identifier: "PAP-999",
      title: "Execution policy edit",
      executionPolicy: null,
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ executionPolicy: policy });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({
        executionPolicy: policy,
        actorAgentId: null,
        actorUserId: "local-board",
      }),
      expect.anything(),
    );
    const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updatePatch.status).toBeUndefined();
    expect(updatePatch.assigneeAgentId).toBeUndefined();
    expect(updatePatch.assigneeUserId).toBeUndefined();
    expect(updatePatch.executionState).toBeUndefined();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it.each(["in_progress", "blocked"])("triggers a scheduled monitor on an %s task from the dedicated route", async (status) => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status,
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1001",
      title: "Manual monitor trigger",
      executionPolicy: normalizeIssueExecutionPolicy({
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "board",
        },
      }),
      executionState: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);

    const res = await request(await createApp())
      .post("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/monitor/check-now")
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(mockHeartbeatService.triggerIssueMonitor).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({
        actorType: "user",
        actorId: "local-board",
        agentId: null,
      }),
    );
  });

  it("checks a waiting usage retry now when the task has no monitor", async () => {
    // A todo task whose run waits for provider usage: no issue monitor, one scheduled retry.
    mockIssueService.getById.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId: "company-1", status: "todo", monitorNextCheckAt: null,
      assigneeAgentId: "33333333-3333-4333-8333-333333333333", assigneeUserId: null, executionPolicy: null, executionState: null,
    });
    mockIssueService.getCurrentScheduledRetry.mockResolvedValueOnce({ status: "scheduled_retry" });
    mockHeartbeatService.triggerIssueMonitor.mockClear();
    const res = await request(await createApp())
      .post("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/monitor/check-now").send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, outcome: "promoted" });
    expect(mockHeartbeatService.retryScheduledRetryNow).toHaveBeenCalledWith(expect.objectContaining({
      issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
    expect(mockHeartbeatService.triggerIssueMonitor).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.scheduled_retry_retry_now", details: expect.objectContaining({ source: "monitor_check_now" }) }));

    // A check that cannot start says why, in plain words.
    mockIssueService.getCurrentScheduledRetry.mockResolvedValueOnce({ status: "scheduled_retry" });
    mockHeartbeatService.retryScheduledRetryNow.mockResolvedValueOnce({ outcome: "gate_suppressed",
      message: "Scheduled retry suppressed because the agent no longer exists", scheduledRetry: null });
    const refused = await request(await createApp())
      .post("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/monitor/check-now").send({});
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("The check could not start because the task changed. Refresh the task to see its current state.");
  });

  it.each(["execution_reconciliation_required", "monitor_dispatch_deferred", "monitor_replaced"])("does not claim success for a skipped monitor check: %s", async (reason) => {
    mockIssueService.getById.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId: "company-1", status: "blocked",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333", assigneeUserId: null,
    });
    mockHeartbeatService.triggerIssueMonitor.mockResolvedValueOnce({ outcome: "skipped", reason });
    const res = await request(await createApp())
      .post("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/monitor/check-now").send({});
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ details: { code: "issue_monitor_check_deferred", reason } });
    if (reason === "monitor_replaced") expect(res.body.error).toContain("monitor changed");
    expect(res.body.ok).toBeUndefined();
  });

  it("lets a board user create a child issue with a scheduled monitor", async () => {
    mockIssueService.getById.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_progress",
      assigneeAgentId: "11111111-1111-4111-8111-111111111111",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1001",
      title: "Parent issue",
      executionPolicy: null,
      executionState: null,
    });

    const res = await request(await createApp())
      .post("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/children")
      .send({
        title: "Child monitor",
        status: "in_review",
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-04-11T12:30:00.000Z",
            scheduledBy: "assignee",
          },
        },
      });

    expect(res.status).toBe(201);
    const createPayload = mockIssueService.createChild.mock.calls[0]?.[1] as {
      executionPolicy: { monitor: { scheduledBy: string } };
    };
    expect(createPayload.executionPolicy.monitor.scheduledBy).toBe("board");
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.monitor_scheduled",
        details: expect.objectContaining({
          scheduledBy: "board",
        }),
      }),
    );
  });

  it("rejects child monitor scheduling by a non-assignee agent even with task assignment permission", async () => {
    mockAccessService.hasPermission.mockResolvedValue(true);
    mockIssueService.getById.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_progress",
      assigneeAgentId: "11111111-1111-4111-8111-111111111111",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1001",
      title: "Parent issue",
      executionPolicy: null,
      executionState: null,
    });

    const res = await request(await createApp({
      type: "agent",
      agentId: "22222222-2222-4222-8222-222222222222",
      companyId: "company-1",
      runId: "run-1",
    }))
      .post("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/children")
      .send({
        title: "Child monitor",
        status: "in_review",
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-04-11T12:30:00.000Z",
            scheduledBy: "board",
          },
        },
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Only the assignee agent or a user can manage issue monitors");
    expect(mockIssueService.createChild).not.toHaveBeenCalled();
  });

  it("normalizes spoofed child monitor scheduledBy to the assignee actor", async () => {
    mockAccessService.hasPermission.mockResolvedValue(true);
    mockIssueService.getById.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_progress",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1001",
      title: "Parent issue",
      executionPolicy: null,
      executionState: null,
    });

    const res = await request(await createApp({
      type: "agent",
      agentId: "33333333-3333-4333-8333-333333333333",
      companyId: "company-1",
      runId: "run-1",
    }))
      .post("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/children")
      .send({
        title: "Child monitor",
        status: "in_review",
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        executionPolicy: {
          monitor: {
            nextCheckAt: "2026-04-11T12:30:00.000Z",
            scheduledBy: "board",
            externalRef: "https://example.test/deploy?token=secret",
          },
        },
      });

    expect(res.status).toBe(201);
    const createPayload = mockIssueService.createChild.mock.calls[0]?.[1] as {
      executionPolicy: { monitor: { scheduledBy: string; externalRef: string | null } };
    };
    expect(createPayload.executionPolicy.monitor.scheduledBy).toBe("assignee");
    expect(createPayload.executionPolicy.monitor.externalRef).toBe("[redacted]");
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.monitor_scheduled",
        entityId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        details: expect.not.objectContaining({ externalRef: expect.anything() }),
      }),
    );
  });

  const stagedPolicyIssue = () => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "in_progress",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1010",
      title: "Staged execution policy",
      executionPolicy: normalizeIssueExecutionPolicy({
        stages: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            type: "review",
            participants: [{ type: "agent", agentId: "44444444-4444-4444-8444-444444444444" }],
          },
          {
            id: "22222222-2222-4222-8222-222222222222",
            type: "approval",
            participants: [{ type: "agent", agentId: "66666666-6666-4666-8666-666666666666" }],
          },
        ],
      })!,
      executionState: null,
      monitorAttemptCount: 0,
      monitorNextCheckAt: null,
      monitorLastTriggeredAt: null,
      monitorNotes: null,
      monitorScheduledBy: null,
    };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
      updatedAt: new Date(),
    }));
    return issue;
  };
  const assigneeAgentActor = {
    type: "agent" as const,
    agentId: "33333333-3333-4333-8333-333333333333",
    companyId: "company-1",
    runId: "55555555-5555-4555-8555-555555555555",
  };

  it("rejects an agent patch that removes an agent-only stage", async () => {
    const issue = stagedPolicyIssue();

    const res = await request(await createApp(assigneeAgentActor))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ executionPolicy: { stages: [issue.executionPolicy.stages[1]] } });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("execution_stage_removal_locked");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("rejects an agent patch that nulls a staged policy", async () => {
    stagedPolicyIssue();

    const res = await request(await createApp(assigneeAgentActor))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ executionPolicy: null });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("execution_stage_removal_locked");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows a board user to remove a stage without stripping the close ladder", async () => {
    const issue = stagedPolicyIssue();
    const stages = [issue.executionPolicy.stages[0]];

    const res = await request(await createApp())
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ executionPolicy: { stages } });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issue.id,
      expect.objectContaining({ executionPolicy: expect.objectContaining({ stages }) }),
      expect.anything(),
    );
  });

  it("allows an agent to change only the monitor of a staged policy", async () => {
    const issue = stagedPolicyIssue();

    const res = await request(await createApp(assigneeAgentActor))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({
        executionPolicy: {
          stages: issue.executionPolicy.stages,
          monitor: {
            nextCheckAt: "2026-12-01T12:00:00.000Z",
            scheduledBy: "assignee",
            notes: "Wait for the reviewer.",
          },
        },
      });

    expect(res.status).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({
        executionPolicy: expect.objectContaining({ stages: issue.executionPolicy.stages }),
        monitorNextCheckAt: new Date("2026-12-01T12:00:00.000Z"),
      }),
      expect.anything(),
    );
  });

  it("rejects an agent patch from a stale snapshot that would drop a stage added after it", async () => {
    const issue = stagedPolicyIssue();
    const savedPolicy = normalizeIssueExecutionPolicy({
      stages: [
        ...issue.executionPolicy.stages,
        {
          id: "77777777-7777-4777-8777-777777777777",
          type: "approval",
          participants: [{ type: "user", userId: "local-board" }],
        },
      ],
    });
    const { conflict } = await import("../errors.js");
    const { isDeepStrictEqual } = await import("node:util");
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      if (!isDeepStrictEqual(patch.expectedExecutionPolicy, savedPolicy)) {
        throw conflict("The task execution settings changed", { code: "execution_policy_changed" });
      }
      return { ...issue, ...patch, updatedAt: new Date() };
    });

    const res = await request(await createApp(assigneeAgentActor))
      .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .send({ executionPolicy: { stages: issue.executionPolicy.stages } });

    expect(res.status).toBe(409);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expect.objectContaining({ expectedExecutionPolicy: issue.executionPolicy }),
      expect.anything(),
    );
  });

  describe("returnAssigneeAgentId assignment authorization", () => {
    // The default board actor carries `local_implicit`, which bypasses the
    // permission gate. These cases need a caller that does not, so they build the
    // same board shape over an `oauth` source. The 403 bodies are matched rather
    // than compared whole because this tree's deny response also carries
    // `details.reason`, which is not what these cases are about.
    function externalActor(): TestActor {
      return {
        type: "board",
        userId: "external-user",
        companyIds: ["company-1"],
        source: "oauth",
        isInstanceAdmin: false,
      };
    }

    // Upstream private-task checks gate issue:read on PATCH before the assign
    // gate. Grant every action except `tasks:assign` so these cases land on the
    // gate they are about, as the child-create case does.
    function grantEverythingButAssign() {
      mockAccessService.decide.mockImplementation(async (input: { action?: string }) => {
        const allowed = input.action !== "tasks:assign";
        return {
          allowed,
          action: input.action,
          reason: allowed ? "allow_explicit_grant" : "deny_missing_grant",
          explanation: allowed ? "Allowed by test grant." : `Missing permission: ${input.action ?? "action"}`,
        };
      });
    }

    it("requires tasks:assign to create an issue with returnAssigneeAgentId in policy", async () => {
      const assigneeAgentId = randomUUID();
      const reviewerAgentId = randomUUID();
      const policy = normalizeIssueExecutionPolicy({
        returnAssigneeAgentId: assigneeAgentId,
        stages: [{
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;

      mockIssueService.create.mockResolvedValue({
        id: randomUUID(),
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: null,
        assigneeUserId: null,
        title: "Policy issue",
      } as any);

      const res = await request(await createApp(externalActor()))
        .post("/api/companies/company-1/issues")
        .send({ title: "Policy issue", executionPolicy: policy });

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: "Missing permission: tasks:assign" });
    });

    it("requires tasks:assign to create a child issue with returnAssigneeAgentId in policy", async () => {
      const assigneeAgentId = randomUUID();
      const reviewerAgentId = randomUUID();
      const parentId = randomUUID();
      const childId = randomUUID();
      const policy = normalizeIssueExecutionPolicy({
        returnAssigneeAgentId: assigneeAgentId,
        stages: [{
          type: "approval",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;

      // The child route gates parent read access before it reaches the assign
      // gate, and the shared test grant only allows `issue:read` for a
      // `local_implicit` board actor. Grant every action except `tasks:assign`
      // so this case lands on the gate it is actually about.
      mockAccessService.decide.mockImplementation(async (input: { action?: string }) => {
        const allowed = input.action !== "tasks:assign";
        return {
          allowed,
          action: input.action,
          reason: allowed ? "allow_explicit_grant" : "deny_missing_grant",
          explanation: allowed ? "Allowed by test grant." : `Missing permission: ${input.action ?? "action"}`,
        };
      });

      mockIssueService.getById.mockResolvedValue({ id: parentId, companyId: "company-1" });
      mockIssueService.createChild.mockResolvedValue({
        issue: {
          id: childId,
          companyId: "company-1",
          status: "todo",
        } as any,
        parentBlockerAdded: false,
      });

      const res = await request(await createApp(externalActor()))
        .post(`/api/issues/${parentId}/children`)
        .send({ title: "Child policy issue", executionPolicy: policy });

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: "Missing permission: tasks:assign" });
    });

    it("requires tasks:assign to set returnAssigneeAgentId via issue update", async () => {
      const issueId = randomUUID();
      grantEverythingButAssign();
      const returnAssigneeAgentId = randomUUID();
      const reviewerAgentId = randomUUID();
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: null,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-42",
        title: "Execution policy edit",
        executionPolicy: null,
        executionState: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockResolvedValue({ ...issue, executionPolicy: { returnAssigneeAgentId, stages: [] } } as any);

      const policy = normalizeIssueExecutionPolicy({
        returnAssigneeAgentId,
        stages: [{
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;

      const res = await request(await createApp(externalActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: policy });

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: "Missing permission: tasks:assign" });
    });

    it("requires tasks:assign to change returnAssigneeAgentId via issue update", async () => {
      const issueId = randomUUID();
      grantEverythingButAssign();
      const oldReturnAssigneeAgentId = randomUUID();
      const newReturnAssigneeAgentId = randomUUID();
      const reviewerAgentId = randomUUID();
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: null,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-43",
        title: "Execution policy change",
        executionPolicy: normalizeIssueExecutionPolicy({
          returnAssigneeAgentId: oldReturnAssigneeAgentId,
          stages: [{ type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] }],
        }),
        executionState: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockResolvedValue({ ...issue, executionPolicy: { returnAssigneeAgentId: newReturnAssigneeAgentId, stages: [] } } as any);

      const policy = normalizeIssueExecutionPolicy({
        returnAssigneeAgentId: newReturnAssigneeAgentId,
        stages: [{
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;

      const res = await request(await createApp(externalActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: policy });

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: "Missing permission: tasks:assign" });
    });

    it("requires tasks:assign to clear returnAssigneeAgentId via issue update", async () => {
      const issueId = randomUUID();
      grantEverythingButAssign();
      const returnAssigneeAgentId = randomUUID();
      const reviewerAgentId = randomUUID();
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: null,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-44",
        title: "Execution policy clear",
        executionPolicy: normalizeIssueExecutionPolicy({
          returnAssigneeAgentId,
          stages: [{ type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] }],
        }),
        executionState: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockResolvedValue({ ...issue, executionPolicy: { stages: [] } } as any);

      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;

      const res = await request(await createApp(externalActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: policy });

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: "Missing permission: tasks:assign" });
    });
  });

  describe("write-boundary close-ladder protection (SUP-13634)", () => {
    function ladderIssue(issueId: string) {
      return {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: null,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-13634",
        title: "Close ladder protection",
        executionPolicy: normalizeIssueExecutionPolicy({
          stages: [
            {
              type: "review",
              participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
            },
            {
              type: "approval",
              participants: [{ type: "user", userId: "cto-user" }],
            },
          ],
        }),
        executionState: null,
      };
    }

    it("rejects a PATCH whose executionPolicy.stages is an empty array and leaves the stored policy untouched", async () => {
      const issueId = randomUUID();
      const issue = ladderIssue(issueId);
      const storedPolicy = issue.executionPolicy;
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockResolvedValue({ ...issue, executionPolicy: null } as any);

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: { stages: [] } });

      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({ error: "executionPolicy.stages must not be empty" });
      expect(mockIssueService.update).not.toHaveBeenCalled();
      for (const call of mockLogActivity.mock.calls) {
        expect(((call as unknown[])[1] as { action?: string }).action).not.toBe("issue.reviewers_updated");
        expect(((call as unknown[])[1] as { action?: string }).action).not.toBe("issue.approvers_updated");
      }
      expect(storedPolicy).not.toBeNull();
    });

    // SUP-13925: the monitor re-arm round-trip. A monitor-only watcher stores
    // `stages: []` by design, so reading its policy, editing
    // `monitor.nextCheckAt` and writing the whole object back necessarily
    // carries an explicit empty array. That used to 422, which silently stopped
    // the ci-health daily digest from re-arming.
    function monitorOnlyIssue(issueId: string) {
      return {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        // A monitor may only be scheduled on an agent-assigned in_progress /
        // in_review issue, so the watcher fixture carries an assignee.
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-13925",
        title: "Monitor-only watcher",
        executionPolicy: normalizeIssueExecutionPolicy({
          stages: [],
          monitor: { nextCheckAt: "2026-08-25T08:00:00.000Z", notes: "ci-health digest" },
        }),
        executionState: null,
      };
    }

    it("accepts the whole-object monitor re-arm on an empty-stages issue and persists the new nextCheckAt", async () => {
      const issueId = randomUUID();
      const issue = monitorOnlyIssue(issueId);
      expect((issue.executionPolicy as { stages: unknown[] }).stages).toEqual([]);
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockResolvedValue(issue as any);

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            stages: [],
            monitor: {
              nextCheckAt: "2026-08-26T08:00:00.000Z",
              notes: "ci-health digest",
              maxAttempts: 100,
            },
          },
        });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalled();
      const written = mockIssueService.update.mock.calls.at(-1)?.[1] as {
        executionPolicy?: { stages?: unknown[]; monitor?: { nextCheckAt?: string; maxAttempts?: number } };
      };
      expect(written.executionPolicy?.stages).toEqual([]);
      expect(written.executionPolicy?.monitor?.nextCheckAt).toBe("2026-08-26T08:00:00.000Z");
      expect(written.executionPolicy?.monitor?.maxAttempts).toBe(100);
    });

    // SUP-22890: the destructive shape. The SUP-13925 round-trip with the
    // `monitor` key dropped used to return 200 while nulling executionPolicy
    // and clearing the monitor — a silent wake loss on a monitor-only watcher.
    // It must now 422 naming the field it would destroy, before any write.
    it("rejects the stage-less round-trip that drops the monitor key, naming the monitor", async () => {
      const issueId = randomUUID();
      const issue = monitorOnlyIssue(issueId);
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockResolvedValue({ ...issue, executionPolicy: null } as any);

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            stages: [],
          },
        });

      expect(res.status).toBe(422);
      expect(res.body.error).toContain("executionPolicy must not clear the issue's monitor");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    // SUP-22890 AC2: both monitor-bearing re-arm shapes must persist a
    // non-null policy. The whole-object shape is covered above; this is the
    // partial shape (`stages` omitted) from the field repro.
    it("persists a non-null policy for the partial monitor re-arm with stages omitted", async () => {
      const issueId = randomUUID();
      const issue = monitorOnlyIssue(issueId);
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockResolvedValue(issue as any);

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            monitor: {
              nextCheckAt: "2026-08-27T08:00:00.000Z",
              notes: "ci-health digest",
            },
          },
        });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalled();
      const written = mockIssueService.update.mock.calls.at(-1)?.[1] as {
        executionPolicy?: { stages?: unknown[]; monitor?: { nextCheckAt?: string } } | null;
      };
      expect(written.executionPolicy).not.toBeNull();
      expect(written.executionPolicy?.stages).toEqual([]);
      expect(written.executionPolicy?.monitor?.nextCheckAt).toBe("2026-08-27T08:00:00.000Z");
    });

    it("rejects a PATCH that sets executionPolicy to null over a non-null stored policy and leaves it untouched", async () => {
      const issueId = randomUUID();
      const issue = ladderIssue(issueId);
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockResolvedValue({ ...issue, executionPolicy: null } as any);

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: null });

      expect(res.status).toBe(422);
      expect(res.body.error).toContain("executionPolicy must not be set to null");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      for (const call of mockLogActivity.mock.calls) {
        expect(((call as unknown[])[1] as { action?: string }).action).not.toBe("issue.reviewers_updated");
        expect(((call as unknown[])[1] as { action?: string }).action).not.toBe("issue.approvers_updated");
      }
    });

    it("rejects a policy PATCH when the locked row has changed since the request snapshot", async () => {
      const issueId = randomUUID();
      const issue = ladderIssue(issueId);
      const replacement = normalizeIssueExecutionPolicy({
        stages: [
          {
            type: "review",
            participants: [{ type: "agent", agentId: "55555555-5555-4555-8555-555555555555" }],
          },
          {
            type: "approval",
            participants: [{ type: "user", userId: "cto-user" }],
          },
        ],
      })!;
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getByIdForUpdate.mockResolvedValue({
        ...issue,
        executionPolicy: normalizeIssueExecutionPolicy({
          stages: [
            {
              type: "review",
              participants: [{ type: "agent", agentId: "66666666-6666-4666-8666-666666666666" }],
            },
            {
              type: "approval",
              participants: [{ type: "user", userId: "cto-user" }],
            },
          ],
        }),
      });

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: replacement });

      expect(res.status).toBe(409);
      expect(res.body.details).toMatchObject({ code: "execution_policy_stale" });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("still allows a full replacement policy so repaired ladders can be re-PATCHed", async () => {
      const issueId = randomUUID();
      const issue = ladderIssue(issueId);
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));

      const replacement = normalizeIssueExecutionPolicy({
        stages: [
          {
            type: "review",
            participants: [{ type: "agent", agentId: "55555555-5555-4555-8555-555555555555" }],
          },
          {
            type: "approval",
            participants: [{ type: "user", userId: "cto-user" }],
          },
        ],
      })!;

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: replacement });

      expect(res.status).toBe(200);
      const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(updatePatch.executionPolicy).toMatchObject({
        stages: [
          { type: "review", participants: [{ type: "agent", agentId: "55555555-5555-4555-8555-555555555555" }] },
          { type: "approval", participants: [{ type: "user", userId: "cto-user" }] },
        ],
      });
    });

    it("still allows an explicit null over a null stored policy (no-op)", async () => {
      const issueId = randomUUID();
      const issue = { ...ladderIssue(issueId), executionPolicy: null };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: null });

      expect(res.status).toBe(200);
      const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(updatePatch.executionPolicy).toBeNull();
    });
  });

  describe("non-coder agent assignee with no execution policy", () => {
    it("allows creating a company issue with assigneeAgentId and no execution policy", async () => {
      mockIssueService.create.mockResolvedValue({
        id: randomUUID(),
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        assigneeUserId: null,
        title: "No policy issue",
      } as any);

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post("/api/companies/company-1/issues")
        .send({ title: "No policy issue", assigneeAgentId: "33333333-3333-4333-8333-333333333333" });

      expect(res.status).toBe(201);
      expect(mockIssueService.create).toHaveBeenCalled();
    });

    it("allows creating a company issue with assigneeUserId and no execution policy", async () => {
      mockIssueService.create.mockResolvedValue({
        id: randomUUID(),
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: null,
        assigneeUserId: "user-1",
        title: "No policy issue",
      } as any);

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post("/api/companies/company-1/issues")
        .send({ title: "No policy issue", assigneeUserId: "user-1" });

      expect(res.status).toBe(201);
      expect(mockIssueService.create).toHaveBeenCalled();
    });

    it("allows a non-coder agent with returnAssigneeAgentId and empty stages", async () => {
      const assigneeAgentId = randomUUID();
      const emptyPolicy = normalizeIssueExecutionPolicy({
        returnAssigneeAgentId: assigneeAgentId,
        stages: [],
      });

      expect(emptyPolicy).not.toBeNull();
      expect(emptyPolicy?.stages).toEqual([]);

      mockIssueService.create.mockResolvedValue({
        id: randomUUID(),
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: assigneeAgentId,
        assigneeUserId: null,
        title: "Empty policy issue",
      } as any);

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post("/api/companies/company-1/issues")
        .send({
          title: "Empty policy issue",
          assigneeAgentId: assigneeAgentId,
          executionPolicy: { returnAssigneeAgentId: assigneeAgentId, stages: [] },
        });

      expect(res.status).toBe(201);
      expect(mockIssueService.create).toHaveBeenCalled();
    });

    it("allows creating a company issue with assigneeAgentId and a valid execution policy", async () => {
      const reviewerAgentId = randomUUID();
      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;

      mockIssueService.create.mockResolvedValue({
        id: randomUUID(),
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: "33333333-3333-4333-8333-333333333333",
        assigneeUserId: null,
        title: "Valid policy issue",
      } as any);

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post("/api/companies/company-1/issues")
        .send({
          title: "Valid policy issue",
          assigneeAgentId: "33333333-3333-4333-8333-333333333333",
          executionPolicy: policy,
        });

      expect(res.status).toBe(201);
      expect(mockIssueService.create).toHaveBeenCalled();
    });

    it("allows creating a child issue with assigneeAgentId and no execution policy", async () => {
      const parentId = randomUUID();
      mockIssueService.getById.mockResolvedValue({ id: parentId, companyId: "company-1" });
      mockIssueService.createChild.mockResolvedValue({
        issue: {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          companyId: "company-1",
          status: "todo",
        },
        parentBlockerAdded: false,
      });

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post(`/api/issues/${parentId}/children`)
        .send({ title: "Child no policy", assigneeAgentId: "33333333-3333-4333-8333-333333333333" });

      expect(res.status).toBe(201);
      expect(mockIssueService.createChild).toHaveBeenCalled();
    });

    it("allows creating a child issue with assigneeAgentId and a valid execution policy", async () => {
      const parentId = randomUUID();
      const reviewerAgentId = randomUUID();
      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;

      mockIssueService.getById.mockResolvedValue({ id: parentId, companyId: "company-1" });
      mockIssueService.createChild.mockResolvedValue({
        issue: {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          companyId: "company-1",
          status: "todo",
        },
        parentBlockerAdded: false,
      });

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post(`/api/issues/${parentId}/children`)
        .send({
          title: "Child valid policy",
          assigneeAgentId: "33333333-3333-4333-8333-333333333333",
          executionPolicy: policy,
        });

      expect(res.status).toBe(201);
      expect(mockIssueService.createChild).toHaveBeenCalled();
    });
  });

  describe("coder agent assignee requires non-empty execution policy with stages", () => {
    it("rejects creating a company issue with a coder-* agent and no execution policy (400)", async () => {
      const coderAgentId = "00000000-0000-4000-8000-000000000001";
      mockIssueService.create.mockResolvedValue({
        id: randomUUID(),
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        title: "No policy coder issue",
      } as any);

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post("/api/companies/company-1/issues")
        .send({ title: "No policy coder issue", assigneeAgentId: coderAgentId });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain("coder agent requires a non-empty execution policy");
      expect(res.body.error).toContain("deliver.sh cannot route");
      expect(res.body.details).toBeDefined();
      expect(res.body.details[0].field).toBe("executionPolicy");
      expect(mockIssueService.create).not.toHaveBeenCalled();
    });

    it("rejects creating a company issue with a coder-* agent and empty execution policy stages (400)", async () => {
      const coderAgentId = "00000000-0000-4000-8000-000000000002";
      mockIssueService.create.mockResolvedValue({
        id: randomUUID(),
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        title: "Empty stages coder issue",
      } as any);

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post("/api/companies/company-1/issues")
        .send({
          title: "Empty stages coder issue",
          assigneeAgentId: coderAgentId,
          executionPolicy: { stages: [] },
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain("coder agent requires a non-empty execution policy");
      expect(res.body.error).toContain("deliver.sh cannot route");
      expect(res.body.details).toBeDefined();
      expect(res.body.details[0].field).toBe("executionPolicy");
      expect(mockIssueService.create).not.toHaveBeenCalled();
    });

    it("rejects creating a child issue with a coder-* agent and no execution policy (400)", async () => {
      const parentId = randomUUID();
      const coderAgentId = "00000000-0000-4000-8000-000000000003";
      mockIssueService.getById.mockResolvedValue({ id: parentId, companyId: "company-1" });
      mockIssueService.createChild.mockResolvedValue({
        issue: {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          companyId: "company-1",
          status: "todo",
        },
        parentBlockerAdded: false,
      });

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post(`/api/issues/${parentId}/children`)
        .send({ title: "Child coder no policy", assigneeAgentId: coderAgentId });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain("coder agent requires a non-empty execution policy");
      expect(res.body.error).toContain("deliver.sh cannot route");
      expect(mockIssueService.createChild).not.toHaveBeenCalled();
    });

    it("allows creating a company issue with a coder-* agent and a valid execution policy with stages", async () => {
      const coderAgentId = "00000000-0000-4000-8000-000000000004";
      const reviewerAgentId = randomUUID();
      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          type: "review",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;

      mockIssueService.create.mockResolvedValue({
        id: randomUUID(),
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        title: "Valid policy coder issue",
      } as any);

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post("/api/companies/company-1/issues")
        .send({
          title: "Valid policy coder issue",
          assigneeAgentId: coderAgentId,
          executionPolicy: policy,
        });

      expect(res.status).toBe(201);
      expect(mockIssueService.create).toHaveBeenCalled();
    });

    it("rejects creating a company issue with a coder-* agent and empty stages via returnAssigneeAgentId (400)", async () => {
      const coderAgentId = "00000000-0000-4000-8000-000000000005";
      const returnAssigneeAgentId = "00000000-0000-4000-8000-000000000006";
      mockIssueService.create.mockResolvedValue({
        id: randomUUID(),
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        title: "Empty stages via returnAssignee",
      } as any);

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post("/api/companies/company-1/issues")
        .send({
          title: "Empty stages via returnAssignee",
          assigneeAgentId: coderAgentId,
          executionPolicy: { stages: [], returnAssigneeAgentId: returnAssigneeAgentId },
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain("coder agent requires a non-empty execution policy");
      expect(res.body.error).toContain("deliver.sh cannot route");
      expect(res.body.details).toBeDefined();
      expect(res.body.details[0].field).toBe("executionPolicy");
      expect(mockIssueService.create).not.toHaveBeenCalled();
    });

    it("rejects creating a company issue with a coder-* agent and a stage with no participants that is silently dropped (400)", async () => {
      const coderAgentId = "00000000-0000-4000-8000-000000000007";
      const returnAssigneeAgentId = "00000000-0000-4000-8000-000000000008";
      mockIssueService.create.mockResolvedValue({
        id: randomUUID(),
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        title: "Silent drop",
      } as any);

      const res = await request(await createApp({
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId: "company-1",
        runId: "run-1",
      }))
        .post("/api/companies/company-1/issues")
        .send({
          title: "Silent drop",
          assigneeAgentId: coderAgentId,
          executionPolicy: {
            returnAssigneeAgentId: returnAssigneeAgentId,
            stages: [{ type: "review", participants: [] }],
          },
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain("coder agent requires a non-empty execution policy");
      expect(res.body.error).toContain("deliver.sh cannot route");
      expect(res.body.details).toBeDefined();
      expect(res.body.details[0].field).toBe("executionPolicy");
      expect(mockIssueService.create).not.toHaveBeenCalled();
    });
  });

  describe("SUP-14919: review round-cap escalation resolution records a decision and wakes the return assignee", () => {
    const issueId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const interactionId = "interaction-escalation-1";
    const stageId = "11111111-1111-4111-8111-111111111111";
    const returnAssigneeAgentId = "44444444-4444-4444-8444-444444444444";

    function escalatedRoundCapIssue() {
      return {
        ...roundCapReviewIssue(
          {
            assigneeAgentId: null,
            assigneeUserId: "board-user",
          },
          {
            changesRequestedCount: 3,
            currentParticipant: { type: "user", userId: "board-user" },
          },
        ),
        // The terminal accept door re-checks the certified updatedAt under the issue lock.
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      };
    }

    function pendingEscalationInteraction() {
      return {
        id: interactionId,
        companyId: "company-1",
        issueId,
        kind: "request_confirmation",
        status: "pending",
        createdByAgentId: null,
        createdByUserId: "board-user",
        addresseeAgentId: null,
        continuationPolicy: "wake_assignee",
        requestedResolverPolicy: "human_only",
        effectiveResolverPolicy: "human_only",
        sourceRunId: null,
        idempotencyKey:
          `review-escalation:${issueId}:${stageId}:3:0123456789abcdef`,
        payload: {
          version: 1,
          prompt: "Approve this review, or request further changes (round cap reached).",
        },
      };
    }

    function captureDecisionInsert() {
      let insertedDecision: Record<string, unknown> | null = null;
      mockDb.transaction.mockImplementation(
        async (callback: (tx: Record<string, unknown>) => Promise<unknown>) => {
          const tx: Record<string, unknown> = {
            select: mockDbSelect,
            insert: () => ({
              values: async (values: Record<string, unknown>) => {
                insertedDecision = values;
                return [{ id: values.id }];
              },
            }),
            update: () => mockTxWriteChain([]),
            delete: () => mockTxWriteChain([]),
          };
          // The terminal escalation decision opens a nested transaction on the accept tx.
          tx.transaction = (nested: (inner: Record<string, unknown>) => Promise<unknown>) => nested(tx);
          return callback(tx);
        },
      );
      return () => insertedDecision;
    }

    // Terminal final-stage accepts commit the decision inside acceptInteraction's
    // transaction hooks, so the mocked service must run them like the real one does.
    function acceptRunningTransactionHooks(result: { interaction: unknown; createdIssues: unknown[]; continuationIssue: unknown }) {
      mockIssueThreadInteractionService.acceptInteraction.mockImplementationOnce(
        async (_issue: unknown, _id: unknown, _body: unknown, _actor: unknown, hooks?: {
          beforeResolveInTransaction?: (tx: unknown) => Promise<void>;
          afterResolveInTransaction?: (tx: unknown, resolved: unknown) => Promise<void>;
        }) => {
          await mockDb.transaction(async (tx) => {
            await hooks?.beforeResolveInTransaction?.(tx);
            await hooks?.afterResolveInTransaction?.(tx, result.interaction);
          });
          return result;
        },
      );
    }

    // Escalation decisions commit inside rejectInteraction's transaction hook, so the
    // mocked service must run it like the real one does.
    function rejectRunningTransactionHooks(resolved: unknown) {
      mockIssueThreadInteractionService.rejectInteraction.mockImplementationOnce(
        async (_issue: unknown, _id: unknown, _body: unknown, _actor: unknown, hooks?: {
          afterResolveInTransaction?: (tx: unknown, resolved: unknown) => Promise<void>;
        }) => {
          await mockDb.transaction(async (tx) => {
            await hooks?.afterResolveInTransaction?.(tx, resolved);
          });
          return resolved;
        },
      );
    }

    it("accepting the escalation on the final stage records an approved decision, completes the stage, and closes the card done", async () => {
      const issue = escalatedRoundCapIssue();
      const pending = pendingEscalationInteraction();
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockResolvedValue({
        ...issue,
        status: "done",
        assigneeAgentId: null,
        assigneeUserId: "board-user",
      } as any);
      mockIssueThreadInteractionService.getForIssue.mockResolvedValueOnce(pending);
      acceptRunningTransactionHooks({
        interaction: {
          ...pending,
          status: "accepted",
          result: { version: 1, outcome: "accepted" },
        },
        createdIssues: [],
        continuationIssue: null,
      });
      const readInsertedDecision = captureDecisionInsert();
      // The accept route's review-verdict binding probe queries the activity log
      // through an orderBy/limit chain the default mock where() does not model.
      mockDbSelectWhere.mockImplementation(() => {
        const resolveDefault = (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([{
            id: "55555555-5555-4555-8555-555555555555",
            companyId: "company-1",
            agentId: "33333333-3333-4333-8333-333333333333",
            contextSnapshot: { issueId },
            permissions: null,
          }]).then(onFulfilled, onRejected);
        const chain: Record<string, unknown> = {
          // The terminal accept hook locks the issue row; every other select keeps the default row.
          for: () => ({
            then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
              Promise.resolve([issue]).then(onFulfilled, onRejected),
          }),
          orderBy: () => chain,
          limit: () => chain,
          then: resolveDefault,
        };
        return chain as never;
      });

      const app = await createApp({
        type: "board",
        userId: "board-user",
        companyIds: ["company-1"],
        source: "local_implicit",
        isInstanceAdmin: false,
      });
      const res = await request(app)
        .post(`/api/issues/${issueId}/interactions/${interactionId}/accept`)
        .send({});

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(updatePatch).toMatchObject({
        status: "done",
        actorAgentId: null,
        actorUserId: "board-user",
      });
      // SUP-17552: the final-stage close must not hand the card back — no
      // return-assignee rewrite rides along with the `done` status.
      expect(updatePatch.assigneeAgentId).toBeUndefined();
      expect(updatePatch.assigneeUserId).toBeUndefined();
      const executionState = updatePatch.executionState as Record<string, unknown>;
      expect(executionState).toMatchObject({
        status: "completed",
        currentStageId: null,
        currentStageType: null,
        currentParticipant: null,
        completedStageIds: [stageId],
        lastDecisionOutcome: "approved",
        returnAssignee: { type: "agent", agentId: returnAssigneeAgentId },
      });
      const decisionId = executionState.lastDecisionId as string;
      expect(decisionId).toBeTruthy();

      const insertedDecision = readInsertedDecision();
      expect(insertedDecision).toMatchObject({
        companyId: "company-1",
        issueId,
        stageId,
        stageType: "review",
        actorAgentId: null,
        actorUserId: "board-user",
        outcome: "approved",
        body: "Review approved via the round-cap escalation.",
        createdByRunId: null,
      });
      expect(insertedDecision?.id).toBe(decisionId);

      // A closed card has no continuation wake target: the accept door must not
      // wake the return assignee back into a done card (SUP-17552).
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });

    it("SUP-17552: approving a summary-generation escalation closes the final stage done instead of handing back to the Summarizer", async () => {
      const summarizerAgentId = "66666666-6666-4666-8666-666666666666";
      const issue = escalatedRoundCapIssue();
      const pending = pendingEscalationInteraction();
      // Even when the card is a summary-generation task whose forced-return
      // resolver would yield the Summarizer, the final-stage close supersedes the
      // hand-back: the card is done, so there is no return target to resolve.
      mockResolveSummaryGenerationReturnAssignee.mockResolvedValue({
        type: "agent",
        agentId: summarizerAgentId,
        userId: null,
      } as never);
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockResolvedValue({
        ...issue,
        status: "done",
        assigneeAgentId: null,
        assigneeUserId: "board-user",
      } as any);
      mockIssueThreadInteractionService.getForIssue.mockResolvedValueOnce(pending);
      acceptRunningTransactionHooks({
        interaction: {
          ...pending,
          status: "accepted",
          result: { version: 1, outcome: "accepted" },
        },
        createdIssues: [],
        continuationIssue: null,
      });
      captureDecisionInsert();
      mockDbSelectWhere.mockImplementation(() => {
        const resolveDefault = (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([{
            id: "55555555-5555-4555-8555-555555555555",
            companyId: "company-1",
            agentId: "33333333-3333-4333-8333-333333333333",
            contextSnapshot: { issueId },
            permissions: null,
          }]).then(onFulfilled, onRejected);
        const chain: Record<string, unknown> = {
          // The terminal accept hook locks the issue row; every other select keeps the default row.
          for: () => ({
            then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
              Promise.resolve([issue]).then(onFulfilled, onRejected),
          }),
          orderBy: () => chain,
          limit: () => chain,
          then: resolveDefault,
        };
        return chain as never;
      });

      const app = await createApp({
        type: "board",
        userId: "board-user",
        companyIds: ["company-1"],
        source: "local_implicit",
        isInstanceAdmin: false,
      });
      const res = await request(app)
        .post(`/api/issues/${issueId}/interactions/${interactionId}/accept`)
        .send({});

      expect(res.status).toBe(200);
      // The final-stage close is rendered instead of the summary hand-back, so the
      // forced-return resolver is never consulted on this door.
      expect(mockResolveSummaryGenerationReturnAssignee).not.toHaveBeenCalled();
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(updatePatch).toMatchObject({ status: "done" });
      expect(updatePatch.assigneeAgentId).toBeUndefined();
      expect(updatePatch.assigneeUserId).toBeUndefined();
    });

    it("SUP-17552: accepting an escalation on a non-final stage only advances the pointer (no done close)", async () => {
      const nextStageId = "22222222-2222-4222-8222-222222222222";
      const policy = normalizeIssueExecutionPolicy({
        stages: [
          {
            id: stageId,
            type: "review",
            participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
          },
          {
            id: nextStageId,
            type: "review",
            participants: [{ type: "agent", agentId: "33333333-3333-4333-8333-333333333333" }],
          },
        ],
      })!;
      const issue = roundCapReviewIssue(
        { assigneeAgentId: null, assigneeUserId: "board-user", executionPolicy: policy },
        { changesRequestedCount: 3, currentParticipant: { type: "user", userId: "board-user" } },
      );
      const pending = pendingEscalationInteraction();
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(
        async (_id: string, patch: Record<string, unknown>) => ({ ...issue, ...patch }),
      );
      mockIssueThreadInteractionService.getForIssue.mockResolvedValueOnce(pending);
      acceptRunningTransactionHooks({
        interaction: {
          ...pending,
          status: "accepted",
          result: { version: 1, outcome: "accepted" },
        },
        createdIssues: [],
        continuationIssue: null,
      });
      captureDecisionInsert();
      mockDbSelectWhere.mockImplementation(() => {
        const resolveDefault = (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([{
            id: "55555555-5555-4555-8555-555555555555",
            companyId: "company-1",
            agentId: "33333333-3333-4333-8333-333333333333",
            contextSnapshot: { issueId },
            permissions: null,
          }]).then(onFulfilled, onRejected);
        const chain: Record<string, unknown> = {
          for: () => ({ then: resolveDefault }),
          orderBy: () => chain,
          limit: () => chain,
          then: resolveDefault,
        };
        return chain as never;
      });

      const app = await createApp({
        type: "board",
        userId: "board-user",
        companyIds: ["company-1"],
        source: "local_implicit",
        isInstanceAdmin: false,
      });
      const res = await request(app)
        .post(`/api/issues/${issueId}/interactions/${interactionId}/accept`)
        .send({});

      expect(res.status).toBe(200);
      const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      // The escalated stage is stage 1 of 2: the approval advances the pointer to
      // the next pending stage, it does not close the card.
      expect(updatePatch.status).toBe("in_review");
      expect(updatePatch.executionState).toMatchObject({
        status: "pending",
        currentStageId: nextStageId,
        currentStageIndex: 1,
        currentStageType: "review",
      });
    });

    it("SUP-17552: a final-stage escalation close surfaces the done-transition guard refusal instead of swallowing it", async () => {
      const issue = escalatedRoundCapIssue();
      const pending = pendingEscalationInteraction();
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueThreadInteractionService.getForIssue.mockResolvedValueOnce(pending);
      mockDbSelectWhere.mockImplementation(() => {
        const resolveDefault = (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([{
            id: "55555555-5555-4555-8555-555555555555",
            companyId: "company-1",
            agentId: "33333333-3333-4333-8333-333333333333",
            contextSnapshot: { issueId },
            permissions: null,
          }]).then(onFulfilled, onRejected);
        const chain: Record<string, unknown> = {
          for: () => ({ then: resolveDefault }),
          orderBy: () => chain,
          limit: () => chain,
          then: resolveDefault,
        };
        return chain as never;
      });

      const app = await createApp({
        type: "board",
        userId: "board-user",
        companyIds: ["company-1"],
        source: "local_implicit",
        isInstanceAdmin: false,
      });
      // The final-stage close runs the shared guard; force its delivery refusal.
      mockEvaluateDoneTransitionGuard.mockResolvedValueOnce({
        allowed: false,
        reason: "test refusal: no delivered head",
        aheadBy: null,
        branch: "SUP-17552-branch",
        defaultRef: null,
        owner: "acme",
        repo: "paperclip",
        skipped: false,
        skipReason: null,
        mechanism: "delivery",
        remedy: "Run deliver.sh before closing.",
      } as never);

      const res = await request(app)
        .post(`/api/issues/${issueId}/interactions/${interactionId}/accept`)
        .send({});

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("done_transition_missing_delivery");
      // The refusal is surfaced before the interaction is consumed or the card is
      // written: the pending escalation stays resolvable and no decision lands.
      expect(mockIssueThreadInteractionService.acceptInteraction).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("rejecting the escalation records a changes_requested decision, resets rounds, and returns the card to the return assignee", async () => {
      const issue = escalatedRoundCapIssue();
      const pending = pendingEscalationInteraction();
      const reason = "Human review: needs more edge-case tests before approval.";
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockResolvedValue({
        ...issue,
        status: "in_progress",
        assigneeAgentId: returnAssigneeAgentId,
        assigneeUserId: null,
      } as any);
      mockIssueThreadInteractionService.getForIssue.mockResolvedValueOnce(pending);
      rejectRunningTransactionHooks({
        ...pending,
        status: "rejected",
        result: { version: 1, outcome: "rejected", reason },
      });
      const readInsertedDecision = captureDecisionInsert();
      mockDbSelectWhere.mockImplementation(() => {
        const resolveDefault = (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([{
            id: "55555555-5555-4555-8555-555555555555",
            companyId: "company-1",
            agentId: "33333333-3333-4333-8333-333333333333",
            contextSnapshot: { issueId },
            permissions: null,
          }]).then(onFulfilled, onRejected);
        const chain: Record<string, unknown> = {
          for: () => ({ then: resolveDefault }),
          orderBy: () => chain,
          limit: () => chain,
          then: resolveDefault,
        };
        return chain as never;
      });

      const app = await createApp({
        type: "board",
        userId: "board-user",
        companyIds: ["company-1"],
        source: "local_implicit",
        isInstanceAdmin: false,
      });
      const res = await request(app)
        .post(`/api/issues/${issueId}/interactions/${interactionId}/reject`)
        .send({ reason });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      const updatePatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(updatePatch).toMatchObject({
        status: "in_progress",
        assigneeAgentId: returnAssigneeAgentId,
        assigneeUserId: null,
        actorAgentId: null,
        actorUserId: "board-user",
      });
      const executionState = updatePatch.executionState as Record<string, unknown>;
      expect(executionState).toMatchObject({
        status: "changes_requested",
        currentStageId: stageId,
        currentStageType: "review",
        returnAssignee: { type: "agent", agentId: returnAssigneeAgentId },
        currentParticipant: { type: "agent", agentId: "33333333-3333-4333-8333-333333333333" },
        lastDecisionOutcome: "changes_requested",
        changesRequestedCount: 0,
      });
      const decisionId = executionState.lastDecisionId as string;
      expect(decisionId).toBeTruthy();

      const insertedDecision = readInsertedDecision();
      expect(insertedDecision).toMatchObject({
        companyId: "company-1",
        issueId,
        stageId,
        stageType: "review",
        actorAgentId: null,
        actorUserId: "board-user",
        outcome: "changes_requested",
        body: reason,
        createdByRunId: null,
      });
      expect(insertedDecision?.id).toBe(decisionId);

      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        returnAssigneeAgentId,
        expect.objectContaining({
          payload: expect.objectContaining({
            issueId,
            interactionId,
            interactionKind: "request_confirmation",
            interactionStatus: "rejected",
          }),
        }),
      );
    });
  });

  describe("Wiki handoff review entry (SUP-23154)", () => {
    const maintainerId = "33333333-3333-4333-8333-333333333333";
    const selectedId = "44444444-4444-4444-8444-444444444444";
    const otherId = "66666666-6666-4666-8666-666666666666";
    const authorId = "77777777-7777-4777-8777-777777777777";
    const stageId = "11111111-1111-4111-8111-111111111111";
    const issueId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    function issueWithParticipants(participantIds: string[], assigneeAgentId = maintainerId) {
      return {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1550",
        title: "Weekly report — handoff to Wiki Maintainer",
        description: null,
        projectId: null,
        goalId: null,
        executionPolicy: normalizeIssueExecutionPolicy({
          stages: [{
            id: stageId,
            type: "review",
            approvalsNeeded: 1,
            participants: participantIds.map((agentId) => ({ type: "agent", agentId })),
          }],
        }),
        executionState: null,
        executionWorkspaceId: null,
        labels: [],
        labelIds: [],
      };
    }

    function armedIssue() {
      return {
        ...issueWithParticipants([maintainerId, selectedId]),
        status: "in_review",
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: maintainerId, userId: null },
          returnAssignee: { type: "agent", agentId: authorId, userId: null },
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
    }

    it("seats the selected non-Maintainer when done enters a new review stage", async () => {
      const issue = issueWithParticipants([selectedId]);
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));

      const res = await request(await createApp()).patch(`/api/issues/${issueId}`).send({ status: "done" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const patch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: selectedId,
        assigneeUserId: null,
        workflowControlledAssignment: true,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentParticipant: { type: "agent", agentId: selectedId },
        },
      });
    });

    it.each([
      ["in_review", false],
      ["done", false],
      ["in_review", true],
      ["done", true],
    ])("lets the canonical Maintainer write %s from a recovery-restored todo handoff (explicit assignee: %s) without removing human review", async (status, explicitAssignee) => {
      const issue = {
        ...issueWithParticipants([]),
        status: "todo",
        statusVersion: 2,
        checkoutRunId: null,
        executionRunId: null,
        executionLockedAt: null,
        executionAgentNameKey: null,
        executionState: null,
        executionPolicy: normalizeIssueExecutionPolicy({
          stages: [{
            id: stageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ type: "user", userId: "human-reviewer" }],
          }],
        }),
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));
      vi.doMock("../services/cross-issue-influence-limit.js", async (importOriginal) => ({
        ...await importOriginal<typeof import("../services/cross-issue-influence-limit.js")>(),
        observeCrossIssueInfluence: vi.fn(async () => null),
      }));
      const app = await createApp({
        type: "agent",
        agentId: maintainerId,
        companyId: "company-1",
        runId: "55555555-5555-4555-8555-555555555555",
      });

      const res = await request(app).patch(`/api/issues/${issueId}`).send({
        status,
        ...(explicitAssignee ? { assigneeAgentId: maintainerId } : {}),
      });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const patch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: "human-reviewer",
        workflowControlledAssignment: true,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentParticipant: { type: "user", userId: "human-reviewer" },
          returnAssignee: { type: "agent", agentId: maintainerId },
        },
      });
    });

    it("refuses canonical-only review entry as wiki_handoff_self_satisfy", async () => {
      mockIssueService.getById.mockResolvedValue(issueWithParticipants([maintainerId], authorId));

      const res = await request(await createApp()).patch(`/api/issues/${issueId}`).send({ status: "done" });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details).toMatchObject({
        guard: "assignee_review_gate",
        subGuard: "wiki_handoff",
        reason: "wiki_handoff_self_satisfy",
      });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("keeps refusing a manual reassignment to an unrelated agent", async () => {
      mockIssueService.getById.mockResolvedValue(armedIssue());

      const res = await request(await createApp()).patch(`/api/issues/${issueId}`).send({ assigneeAgentId: otherId });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details).toMatchObject({
        subGuard: "wiki_handoff",
        reason: "wiki_handoff_non_canonical_assignee",
        assigneeAgentId: otherId,
      });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("keeps refusing to clear the Wiki handoff assignee", async () => {
      mockIssueService.getById.mockResolvedValue(armedIssue());

      const res = await request(await createApp()).patch(`/api/issues/${issueId}`).send({ assigneeAgentId: null });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details).toMatchObject({
        subGuard: "wiki_handoff",
        reason: "wiki_handoff_unassigned",
      });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    // SUP-24280: the SUP-24090 shape — an unassigned, half-emitted Wiki
    // handoff stub. Only a status-only cancellation passes the route guard.
    function unassignedStub(overrides: Record<string, unknown> = {}) {
      return {
        ...issueWithParticipants([maintainerId]),
        status: "backlog",
        assigneeAgentId: null,
        executionPolicy: null,
        ...overrides,
      };
    }

    it("cancels an unassigned stub on a status-only PATCH without writing an assignee (SUP-24280)", async () => {
      const stub = unassignedStub();
      mockIssueService.getById.mockResolvedValue(stub);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...stub,
        ...patch,
        updatedAt: new Date(),
      }));

      const res = await request(await createApp()).patch(`/api/issues/${issueId}`).send({ status: "cancelled" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const patch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(patch.status).toBe("cancelled");
      expect(patch.assigneeAgentId).toBeUndefined();
      expect(patch.assigneeUserId).toBeUndefined();
    });

    it.each([
      ["a status-only todo write", {}, { status: "todo" }, "wiki_handoff_unassigned"],
      ["a status-only done write", {}, { status: "done" }, "wiki_handoff_unassigned"],
      ["a cancellation with an explicit null agent assignee", {}, { status: "cancelled", assigneeAgentId: null }, "wiki_handoff_unassigned"],
      ["a cancellation with an explicit null user assignee", {}, { status: "cancelled", assigneeUserId: null }, "wiki_handoff_unassigned"],
      ["a cancellation that assigns a non-canonical agent", {}, { status: "cancelled", assigneeAgentId: otherId }, "wiki_handoff_non_canonical_assignee"],
      ["a cancellation of a user-owned handoff", { assigneeUserId: "board-owner" }, { status: "cancelled" }, "wiki_handoff_unassigned"],
    ])("keeps refusing %s on an unassigned stub (SUP-24280)", async (_name, issueOverrides, body, reason) => {
      mockIssueService.getById.mockResolvedValue(unassignedStub(issueOverrides));

      const res = await request(await createApp()).patch(`/api/issues/${issueId}`).send(body);

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details).toMatchObject({
        guard: "assignee_review_gate",
        subGuard: "wiki_handoff",
        reason,
      });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    // SUP-23890 / SUP-23886: canonical in_progress handoff with an ACTIVE
    // issuing run entering a user-only review stage. The route must project
    // the workflow-controlled user seating into the update patch (so the
    // service guard can exempt it) and must not cancel the issuing run.
    it("lands the canonical Maintainer's issuing-run stage handoff into a user-only review without cancelling the run (SUP-23890)", async () => {
      const issuingRunId = "55555555-5555-4555-8555-555555555555";
      const issue = {
        ...issueWithParticipants([maintainerId]),
        executionRunId: issuingRunId,
        executionPolicy: normalizeIssueExecutionPolicy({
          stages: [{
            id: stageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ type: "user", userId: "human-reviewer" }],
          }],
        }),
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));
      mockHeartbeatService.getRun.mockResolvedValue({
        id: issuingRunId,
        companyId: "company-1",
        agentId: maintainerId,
        status: "running",
        contextSnapshot: { issueId },
      });
      vi.doMock("../services/cross-issue-influence-limit.js", async (importOriginal) => ({
        ...await importOriginal<typeof import("../services/cross-issue-influence-limit.js")>(),
        observeCrossIssueInfluence: vi.fn(async () => null),
      }));

      const res = await request(await createApp({
        type: "agent",
        agentId: maintainerId,
        companyId: "company-1",
        runId: issuingRunId,
      })).patch(`/api/issues/${issueId}`).send({ status: "in_review" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const patch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: "human-reviewer",
        workflowControlledAssignment: true,
        actorAgentId: maintainerId,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentParticipant: { type: "user", userId: "human-reviewer" },
          returnAssignee: { type: "agent", agentId: maintainerId },
        },
      });
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    // SUP-24762: a human reviewer holds the review stage, so the stored agent
    // assignee is null. A comment-only PATCH sets no issue field and must not
    // be judged as a write of that null assignee.
    function humanReviewHandoff() {
      return {
        ...issueWithParticipants([]),
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: "human-reviewer",
        executionPolicy: normalizeIssueExecutionPolicy({
          stages: [{
            id: stageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ type: "user", userId: "human-reviewer" }],
          }],
        }),
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "user", agentId: null, userId: "human-reviewer" },
          returnAssignee: { type: "agent", agentId: maintainerId, userId: null },
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
    }

    async function patchHumanReviewed(actor: TestActor | undefined, body: Record<string, unknown>) {
      const issue = humanReviewHandoff();
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));
      vi.doMock("../services/cross-issue-influence-limit.js", async (importOriginal) => ({
        ...await importOriginal<typeof import("../services/cross-issue-influence-limit.js")>(),
        observeCrossIssueInfluence: vi.fn(async () => null),
      }));
      return request(await createApp(actor)).patch(`/api/issues/${issueId}`).send(body);
    }

    const humanReviewActors: Array<[string, TestActor | undefined]> = [
      ["the board", undefined],
      ["the canonical Maintainer agent", {
        type: "agent",
        agentId: maintainerId,
        companyId: "company-1",
        runId: "55555555-5555-4555-8555-555555555555",
      }],
      ["the author agent", {
        type: "agent",
        agentId: authorId,
        companyId: "company-1",
        runId: "55555555-5555-4555-8555-555555555555",
      }],
    ];

    it.each(humanReviewActors)("lets a comment-only PATCH through on a human-reviewed Wiki handoff as %s (SUP-24762)", async (_name, actor) => {
      const res = await patchHumanReviewed(actor, { comment: "status note" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const patch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      const attributionKeys = new Set([
        "actorAgentId",
        "actorAgentApiKeyId",
        "actorRunId",
        "actorRunStopId",
        "actorUserId",
        "boardApiKeyId",
        "expectedUpdatedAt",
        "workspaceSelectionActor",
      ]);
      const fieldKeys = Object.entries(patch)
        .filter(([key, value]) => value !== undefined && !attributionKeys.has(key))
        .map(([key]) => key);
      expect(fieldKeys).toEqual([]);
      expect(mockIssueService.addComment).toHaveBeenCalledTimes(1);
    });

    it("keeps refusing a comment that rides with a title write on a human-reviewed Wiki handoff (SUP-24762)", async () => {
      const res = await patchHumanReviewed(undefined, {
        comment: "rename",
        title: "Weekly report — handoff to Wiki Maintainer (edited)",
      });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details).toMatchObject({
        guard: "assignee_review_gate",
        subGuard: "wiki_handoff",
        reason: "wiki_handoff_unassigned",
      });
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });

    // CodeRabbit r2 on SUP-24762: reviewRequest and deliveryIdentity are removed
    // from updateFields and add executionState only after the route guard. The
    // route must still refuse such a write on a human-held handoff before a
    // closed workspace reopens, as it did before the field-less skip.
    it.each([
      ["a deliveryIdentity", {
        deliveryIdentity: {
          repo: { owner: "TEA-Core", repo: "paperclip" },
          branch: "PAP-1550-wiki",
          headSha: "a".repeat(40),
        },
      }],
      ["a reviewRequest", { reviewRequest: { instructions: "Please check the summary." } }],
      // A null reviewRequest clears the request and still writes executionState.
      ["a null reviewRequest", { reviewRequest: null }],
    ])("refuses a board comment with %s on a human-held Wiki handoff before reopening its closed workspace (SUP-24762)", async (_name, extra) => {
      const workspaceId = "78787878-7878-4787-8787-787878787878";
      const issue = { ...humanReviewHandoff(), executionWorkspaceId: workspaceId };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));
      mockExecutionWorkspaceService.getStoredById.mockResolvedValue({
        id: workspaceId,
        mode: "isolated_workspace",
        status: "archived",
        closedAt: new Date("2026-01-01T00:00:00.000Z"),
      });
      mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue.mockResolvedValue({
        ok: false,
        code: "rebuild_failed",
        message: "Failed to rebuild the execution workspace",
      });
      vi.doMock("../services/merge-arming.js", async (importOriginal) => ({
        ...await importOriginal<typeof import("../services/merge-arming.js")>(),
        resolveIssueRepoContext: vi.fn(async () => ({ repoUrl: "https://github.com/TEA-Core/paperclip" })),
        resolveCardDeliveryBranchOwnership: vi.fn(async () => ({
          legitimate: true,
          branch: "PAP-1550-wiki",
          branchIsOwn: true,
          ownerIssueId: issueId,
          carrierOwnerTerminal: false,
          refusalReason: null,
        })),
      }));

      let res;
      try {
        res = await request(await createApp()).patch(`/api/issues/${issueId}`).send({
          comment: "refreshing the review record",
          ...extra,
        });
      } finally {
        // The module mock must not leak into later tests that use merge-arming.
        vi.doUnmock("../services/merge-arming.js");
      }

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details).toMatchObject({
        guard: "assignee_review_gate",
        subGuard: "wiki_handoff",
        reason: "wiki_handoff_unassigned",
      });
      expect(mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["title", "Weekly report — updated handoff to Wiki Maintainer"],
    ["description", "Updated handoff to Wiki Maintainer instructions."],
  ])("rejects a %s-only PATCH on a Wiki handoff with a non-canonical existing assignee", async (field, value) => {
    const issue = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      status: "todo",
      assigneeAgentId: "44444444-4444-4444-8444-444444444444",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1550",
      title: "Weekly report — handoff to Wiki Maintainer",
      description: "Canonical handoff to Wiki Maintainer instructions.",
      projectId: null,
      goalId: null,
      executionPolicy: null,
      executionState: null,
      executionWorkspaceId: null,
      labels: [],
      labelIds: [],
    };
    mockIssueService.getById.mockResolvedValue(issue);

    const res = await request(await createApp())
      .patch(`/api/issues/${issue.id}`)
      .send({ [field]: value });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({
      guard: "assignee_review_gate",
      subGuard: "wiki_handoff",
      reason: "wiki_handoff_non_canonical_assignee",
    });
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  describe("executionPolicy.baseRef HTTP round-trip (SUP-15838)", () => {
    const issueId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const baseIssue = {
      id: issueId,
      companyId: "company-1",
      status: "in_progress",
      assigneeAgentId: "33333333-3333-4333-8333-333333333333",
      assigneeUserId: null,
      createdByUserId: "local-board",
      identifier: "PAP-1551",
      title: "Stacked carrier child",
      projectId: null,
      goalId: null,
      executionPolicy: null,
      executionState: null,
      executionWorkspaceId: null,
      labels: [],
      labelIds: [],
    };

    it("PATCHes executionPolicy.baseRef (200) and reads it back verbatim from GET /issues/:id", async () => {
      const baseRef = "SUP-15486-carrier-child";
      mockIssueService.getById.mockResolvedValue(baseIssue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...baseIssue,
        ...patch,
        updatedAt: new Date(),
      }));

      const app = await createApp();
      const patchRes = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: { baseRef } });

      expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(200);
      // A policy write runs on the transactional path, so the service also
      // receives the transaction handle; only the id and patch are the contract.
      expect(mockIssueService.update.mock.calls[0]?.[0]).toBe(issueId);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({ executionPolicy: { baseRef } });

      // The exact policy handed to the service is what a later read must project
      // back verbatim — deliver.sh Phase 2c reads `.executionPolicy.baseRef` off
      // the GET body, so this asserts the real route pair, not the service shape.
      const persistedPolicy = (mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>)
        .executionPolicy;
      mockIssueService.getById.mockResolvedValue({ ...baseIssue, executionPolicy: persistedPolicy });

      const getRes = await request(app).get(`/api/issues/${issueId}`);
      expect(getRes.status, JSON.stringify(getRes.body)).toBe(200);
      expect(getRes.body.executionPolicy).toMatchObject({ baseRef });
      expect(getRes.body.executionPolicy.baseRef).toBe(baseRef);
    });

    it("rejects a path-escaping executionPolicy.baseRef with 400 naming the baseRef field", async () => {
      mockIssueService.getById.mockResolvedValue(baseIssue);

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: { baseRef: "feature/../escape" } });

      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      const details = res.body.details as Array<{ path?: Array<string | number> }>;
      expect(Array.isArray(details)).toBe(true);
      expect(
        details.some((detail) => Array.isArray(detail.path) && detail.path.join(".") === "executionPolicy.baseRef"),
      ).toBe(true);
    });

    it("keeps executionPolicy additive when baseRef is omitted or null", async () => {
      mockIssueService.getById.mockResolvedValue(baseIssue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...baseIssue,
        ...patch,
        updatedAt: new Date(),
      }));

      const app = await createApp();
      const omitted = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: { mode: "normal" } });
      expect(omitted.status, JSON.stringify(omitted.body)).toBe(200);
      const omittedPatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      // An empty/default policy still collapses to null exactly as it did before
      // baseRef existed: omitting the field introduces no new stored shape.
      expect(omittedPatch.executionPolicy ?? null).toBeNull();

      mockIssueService.update.mockClear();
      const nulled = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ executionPolicy: { mode: "normal", baseRef: null } });
      expect(nulled.status, JSON.stringify(nulled.body)).toBe(200);
      const nulledPatch = mockIssueService.update.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(nulledPatch.executionPolicy ?? null).toBeNull();
    });
  });

  // SUP-17410: a policy write must fail closed when it introduces a stage
  // participant (or return assignee) whose agentId resolves to no agent in the
  // issue's company. Such a reference arms on an undispatched principal, and a
  // stage past index 0 has no re-arm path, so the card wedges unrecoverably.
  describe("agent reference validation (SUP-17410)", () => {
    const REVIEWER_AGENT_ID = "22222222-2222-4222-8222-222222222222";
    const APPROVER_AGENT_ID = "33333333-3333-4333-8333-333333333333";
    const ASSIGNEE_AGENT_ID = "11111111-1111-4111-8111-111111111111";
    const ISSUE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    function issueFixture(overrides: Record<string, unknown> = {}) {
      return {
        id: ISSUE_ID,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: ASSIGNEE_AGENT_ID,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-17410",
        title: "Agent reference validation",
        executionPolicy: null,
        executionState: null,
        ...overrides,
      };
    }

    function programPatchTarget(issue: Record<string, unknown>) {
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(
        async (_id: string, patch: Record<string, unknown>) => ({
          ...issue,
          ...patch,
          updatedAt: new Date(),
        }),
      );
    }

    async function patchPolicy(executionPolicy: unknown) {
      return request(await createApp())
        .patch(`/api/issues/${ISSUE_ID}`)
        .send({ executionPolicy });
    }

    it("rejects a participant agentId that resolves to no agent, naming the stage and id", async () => {
      programPatchTarget(issueFixture());

      const res = await patchPolicy({
        stages: [
          { type: "review", participants: [{ type: "agent", agentId: REVIEWER_AGENT_ID }] },
          { type: "approval", participants: [{ type: "agent", agentId: PHANTOM_AGENT_ID }] },
        ],
      });

      expect(res.status).toBe(422);
      expect(res.body.error).toContain("stage 1");
      expect(res.body.error).toContain(PHANTOM_AGENT_ID);
      expect(res.body.details).toMatchObject({
        stageIndex: 1,
        stageType: "approval",
        agentId: PHANTOM_AGENT_ID,
        companyId: "company-1",
      });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("rejects a returnAssigneeAgentId that resolves to no agent", async () => {
      programPatchTarget(issueFixture());

      const res = await patchPolicy({
        returnAssigneeAgentId: PHANTOM_AGENT_ID,
        stages: [
          { type: "review", participants: [{ type: "agent", agentId: REVIEWER_AGENT_ID }] },
        ],
      });

      expect(res.status).toBe(422);
      expect(res.body.error).toContain("returnAssigneeAgentId");
      expect(res.body.error).toContain(PHANTOM_AGENT_ID);
      expect(res.body.details).toMatchObject({
        field: "returnAssigneeAgentId",
        agentId: PHANTOM_AGENT_ID,
      });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("rejects a stall arbiter that resolves to no agent or to another company's agent (R20)", async () => {
      for (const toAgentId of [PHANTOM_AGENT_ID, OTHER_COMPANY_AGENT_ID]) {
        programPatchTarget(issueFixture());
        mockIssueService.update.mockClear();

        const res = await patchPolicy({
          stages: [
            { type: "review", participants: [{ type: "agent", agentId: REVIEWER_AGENT_ID }] },
          ],
          stallEscalation: { afterRounds: 2, toAgentId },
        });

        expect(res.status).toBe(422);
        expect(res.body.error).toContain("stallEscalation.toAgentId");
        expect(res.body.details).toMatchObject({
          field: "stallEscalation.toAgentId",
          agentId: toAgentId,
          companyId: "company-1",
        });
        expect(mockIssueService.update).not.toHaveBeenCalled();
      }
    });

    it("accepts a policy where every participant and the return assignee resolve", async () => {
      programPatchTarget(issueFixture());

      const res = await patchPolicy({
        returnAssigneeAgentId: ASSIGNEE_AGENT_ID,
        stages: [
          { type: "review", participants: [{ type: "agent", agentId: REVIEWER_AGENT_ID }] },
          { type: "approval", participants: [{ type: "agent", agentId: APPROVER_AGENT_ID }] },
        ],
      });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalled();
    });

    it("rejects an agent id that exists but belongs to another company", async () => {
      programPatchTarget(issueFixture());

      const res = await patchPolicy({
        stages: [
          { type: "review", participants: [{ type: "agent", agentId: OTHER_COMPANY_AGENT_ID }] },
        ],
      });

      expect(res.status).toBe(422);
      expect(res.body.error).toContain(OTHER_COMPANY_AGENT_ID);
      expect(res.body.details).toMatchObject({
        stageIndex: 0,
        agentId: OTHER_COMPANY_AGENT_ID,
        companyId: "company-1",
      });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("does not re-validate stored stages when the PATCH omits the stages key", async () => {
      // An issue already carrying a phantom participant (SUP-16903) must stay
      // mutable: a partial write that preserves the stored ladder is not
      // blocked, and the stored phantom is carried over untouched.
      programPatchTarget(
        issueFixture({
          executionPolicy: {
            mode: "normal",
            stages: [
              {
                id: "c16093a9-9b47-40a9-8c2d-3e4bcd6c496e",
                type: "review",
                participants: [
                  { id: "4a3f7748-7618-4f44-8d13-5877be64d311", type: "agent", agentId: PHANTOM_AGENT_ID },
                ],
              },
            ],
          },
        }),
      );

      const res = await request(await createApp())
        .patch(`/api/issues/${ISSUE_ID}`)
        .send({ executionPolicy: { mode: "normal" } });

      expect(res.status).toBe(200);
      const [, patch] = mockIssueService.update.mock.calls[0] as [string, Record<string, unknown>];
      expect(patch.executionPolicy).toMatchObject({
        stages: [
          expect.objectContaining({
            participants: [expect.objectContaining({ agentId: PHANTOM_AGENT_ID })],
          }),
        ],
      });
    });

    it("does not re-validate an unchanged return assignee that is already stored", async () => {
      programPatchTarget(
        issueFixture({
          executionPolicy: {
            mode: "normal",
            returnAssigneeAgentId: PHANTOM_AGENT_ID,
            stages: [
              {
                id: "c16093a9-9b47-40a9-8c2d-3e4bcd6c496e",
                type: "review",
                participants: [
                  { id: "4a3f7748-7618-4f44-8d13-5877be64d311", type: "agent", agentId: REVIEWER_AGENT_ID },
                ],
              },
            ],
          },
        }),
      );

      const res = await patchPolicy({
        returnAssigneeAgentId: PHANTOM_AGENT_ID,
        stages: [
          { type: "review", participants: [{ type: "agent", agentId: REVIEWER_AGENT_ID }] },
        ],
      });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalled();
    });

    it("accepts a full-stages PATCH that repairs one stage while preserving a legacy phantom in another", async () => {
      // Round-1 finding legacy-phantom-stage-repair-blocked: a card already
      // wedged with a phantom participant (SUP-16903) must stay repairable. A
      // PATCH that sends the full `stages` array, fixes one stage, and carries
      // the phantom forward untouched in a stage the repair does not touch must
      // not re-validate the preserved legacy id and 422 the repair.
      programPatchTarget(
        issueFixture({
          executionPolicy: {
            mode: "normal",
            stages: [
              {
                id: "c16093a9-9b47-40a9-8c2d-3e4bcd6c496e",
                type: "review",
                participants: [
                  { id: "4a3f7748-7618-4f44-8d13-5877be64d311", type: "agent", agentId: PHANTOM_AGENT_ID },
                ],
              },
              {
                id: "d26093a9-9b47-40a9-8c2d-3e4bcd6c496e",
                type: "approval",
                participants: [
                  { id: "5b4f7748-7618-4f44-8d13-5877be64d311", type: "agent", agentId: APPROVER_AGENT_ID },
                ],
              },
            ],
          },
        }),
      );

      const res = await patchPolicy({
        stages: [
          // Unchanged: the legacy phantom is preserved in place.
          { type: "review", participants: [{ type: "agent", agentId: PHANTOM_AGENT_ID }] },
          // Repaired: a valid agent newly introduced for this stage.
          { type: "approval", participants: [{ type: "agent", agentId: REVIEWER_AGENT_ID }] },
        ],
      });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalled();
    });

    it("still rejects a newly introduced foreign-company agent id in a full-stages PATCH that preserves a legacy phantom", async () => {
      // The delta is prospective: a *newly introduced* id that exists but lives
      // in a different company is rejected even when the same write preserves a
      // legacy phantom elsewhere in the ladder.
      programPatchTarget(
        issueFixture({
          executionPolicy: {
            mode: "normal",
            stages: [
              {
                id: "c16093a9-9b47-40a9-8c2d-3e4bcd6c496e",
                type: "review",
                participants: [
                  { id: "4a3f7748-7618-4f44-8d13-5877be64d311", type: "agent", agentId: PHANTOM_AGENT_ID },
                ],
              },
              {
                id: "d26093a9-9b47-40a9-8c2d-3e4bcd6c496e",
                type: "approval",
                participants: [
                  { id: "5b4f7748-7618-4f44-8d13-5877be64d311", type: "agent", agentId: APPROVER_AGENT_ID },
                ],
              },
            ],
          },
        }),
      );

      const res = await patchPolicy({
        stages: [
          // Preserved legacy phantom: not re-validated.
          { type: "review", participants: [{ type: "agent", agentId: PHANTOM_AGENT_ID }] },
          // New foreign-company id: must be rejected.
          { type: "approval", participants: [{ type: "agent", agentId: OTHER_COMPANY_AGENT_ID }] },
        ],
      });

      expect(res.status).toBe(422);
      expect(res.body.error).toContain(OTHER_COMPANY_AGENT_ID);
      expect(res.body.details).toMatchObject({
        stageIndex: 1,
        stageType: "approval",
        agentId: OTHER_COMPANY_AGENT_ID,
        companyId: "company-1",
      });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("rejects a create whose participant agentId resolves to no agent", async () => {
      const res = await request(await createApp())
        .post("/api/companies/company-1/issues")
        .send({
          title: "Phantom participant on create",
          assigneeAgentId: ASSIGNEE_AGENT_ID,
          executionPolicy: {
            stages: [
              { type: "review", participants: [{ type: "agent", agentId: PHANTOM_AGENT_ID }] },
            ],
          },
        });

      expect(res.status).toBe(422);
      expect(res.body.error).toContain(PHANTOM_AGENT_ID);
      expect(res.body.details).toMatchObject({ stageIndex: 0, agentId: PHANTOM_AGENT_ID });
      expect(mockIssueService.create).not.toHaveBeenCalled();
    });
  });

  describe("reassignment run stop (SUP-22662)", () => {
    const issueId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const runId = "55555555-5555-4555-8555-555555555555";
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const nextAgentId = "55555555-5555-4555-8555-555555555555";
    const runningRun = {
      id: runId,
      companyId: "company-1",
      agentId: reviewerAgentId,
      status: "running",
      contextSnapshot: { issueId },
    };

    beforeEach(() => {
      mockHeartbeatService.getRun.mockResolvedValue(runningRun);
      mockHeartbeatService.cancelRun.mockResolvedValue({
        ...runningRun,
        status: "cancelled",
      });
    });

    function mockStageHandoff(overrides: Record<string, unknown> = {}) {
      const stage1Id = "11111111-1111-4111-8111-111111111111";
      const stage2Id = "aaaaaaaa-0000-4000-8000-000000000002";
      const policy = normalizeIssueExecutionPolicy({
        stages: [
          {
            id: stage1Id,
            type: "review",
            participants: [{ type: "agent", agentId: reviewerAgentId }],
          },
          {
            id: stage2Id,
            type: "review",
            participants: [{ type: "agent", agentId: nextAgentId }],
          },
        ],
      })!;
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_review",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1012",
        title: "Stage hand-off",
        deliveryRequirement: "record_only",
        executionPolicy: policy,
        executionRunId: runId,
        executionState: {
          status: "pending",
          currentStageId: stage1Id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: reviewerAgentId },
          returnAssignee: { type: "agent", agentId: "44444444-4444-4444-8444-444444444444" },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
        monitorAttemptCount: 0,
        monitorNextCheckAt: null,
        monitorLastTriggeredAt: null,
        monitorNotes: null,
        monitorScheduledBy: null,
        ...overrides,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));

      const insertedRows: Record<string, unknown>[] = [];
      mockDb.transaction.mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
        callback({
          select: mockDbSelect,
          insert: () => ({
            values: async (values: Record<string, unknown>) => {
              insertedRows.push(values);
              return [{ id: values.id }];
            },
          }),
          update: () => mockTxWriteChain([]),
          delete: () => mockTxWriteChain([]),
        }));
      return { stage1Id, stage2Id, insertedRows };
    }

    it("does not cancel the issuing run on a workflow-controlled non-final stage approval", async () => {
      const { stage1Id, stage2Id, insertedRows } = mockStageHandoff();
      const res = await request(await createApp({
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        runId,
      }))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", comment: "Stage approved; handing to the next reviewer." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({
          assigneeAgentId: nextAgentId,
          executionState: expect.objectContaining({
            status: "pending",
            currentStageId: stage2Id,
            currentParticipant: expect.objectContaining({
              type: "agent",
              agentId: nextAgentId,
            }),
          }),
        }),
        expect.anything(),
      );
      expect(insertedRows).toContainEqual(expect.objectContaining({
        issueId,
        stageId: stage1Id,
        stageType: "review",
        actorAgentId: reviewerAgentId,
        outcome: "approved",
      }));
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("reports an unconfirmed cancellation after a terminal approval commits", async () => {
      const { stage1Id } = mockStageHandoff();
      const issue = await mockIssueService.getById();
      mockIssueService.getById.mockResolvedValue({
        ...issue,
        executionPolicy: normalizeIssueExecutionPolicy({
          stages: [{
            id: stage1Id,
            type: "approval",
            participants: [{ type: "agent", agentId: reviewerAgentId }],
          }],
        }),
        executionState: {
          ...issue.executionState,
          currentStageType: "approval",
          returnAssignee: { type: "agent", agentId: nextAgentId },
        },
      });
      mockHeartbeatService.cancelRun.mockResolvedValue(runningRun);
      // Import after resetModules so the spy observes the route's fresh logger instance.
      const { logger } = await import("../middleware/logger.js");
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      try {
        const res = await request(await createApp({
          type: "agent",
          agentId: reviewerAgentId,
          companyId: "company-1",
          runId,
        }))
          .patch(`/api/issues/${issueId}`)
          .send({
            status: "done",
            assigneeAgentId: nextAgentId,
            comment: "Final approval passed.",
            doneTier: {
              tier: "tier2",
              probeEvidence: "record-only probe `curl -fsS https://ops.example.com/api/sweep/healthz` target https://ops.example.com observed 2026-11-04T09:15:00Z result: pass exit 0 the sweep consumption point served 42 fresh records",
            },
          });

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(mockIssueService.update).toHaveBeenCalledWith(
          issueId,
          expect.objectContaining({
            status: "done",
            assigneeAgentId: nextAgentId,
          }),
          expect.anything(),
          undefined,
          expect.anything(),
        );
        expect(mockHeartbeatService.cancelRun).toHaveBeenCalledTimes(1);
        expect(mockIssueService.update.mock.invocationCallOrder[0])
          .toBeLessThan(mockHeartbeatService.cancelRun.mock.invocationCallOrder[0]);
        const warnings = warn.mock.calls.filter(([fields]) =>
          fields !== null && typeof fields === "object"
          && "issueId" in fields && fields.issueId === issueId
          && "runId" in fields && fields.runId === runId);
        expect(warnings).toHaveLength(1);
        expect(mockLogActivity).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            action: "heartbeat.cancel_failed",
            entityType: "heartbeat_run",
            entityId: runId,
            issueId,
            details: { source: "issue_reassigned", issueId },
          }),
        );
      } finally {
        warn.mockRestore();
      }
    });

    it("cancels the outgoing run when a workflow hand-off comes from a different run", async () => {
      mockStageHandoff();
      const res = await request(await createApp({
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        runId: "66666666-6666-4666-8666-666666666666",
      }))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", comment: "Hand-off requested by another run." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ assigneeAgentId: nextAgentId }),
        expect.anything(),
      );
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledTimes(1);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
        runId,
        "Cancelled before issue reassignment",
        expect.objectContaining({ errorCode: "issue_reassigned" }),
      );
      expect(mockIssueService.update.mock.invocationCallOrder[0])
        .toBeLessThan(mockHeartbeatService.cancelRun.mock.invocationCallOrder[0]);
    });

    it("saves a hand-off without cancelling when the issue lookup finds no run", async () => {
      mockStageHandoff();
      const issue = await mockIssueService.getById();
      mockIssueService.getById.mockResolvedValue({ ...issue, executionRunId: null });
      const unscopedRunId = "66666666-6666-4666-8666-666666666666";
      mockHeartbeatService.getRun.mockResolvedValue({
        ...runningRun,
        id: unscopedRunId,
        contextSnapshot: { wakeReason: "timer" },
      });

      const res = await request(await createApp({
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        runId: unscopedRunId,
      }))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", comment: "Hand-off from a run the issue never recorded." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ assigneeAgentId: nextAgentId }),
        expect.anything(),
      );
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("still cancels the outgoing run after a plain reassignment commits", async () => {
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1013",
        title: "Plain reassignment",
        executionPolicy: null,
        executionRunId: runId,
        executionState: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: nextAgentId });

      expect(res.status).toBe(200);
      // SUP-23801: an assignee change forces the transactional update path, so
      // the persisted patch now carries the transaction handle as its third
      // argument.
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ assigneeAgentId: nextAgentId }),
        expect.anything(),
      );
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledTimes(1);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
        runId,
        "Cancelled before issue reassignment",
        expect.objectContaining({ errorCode: "issue_reassigned" }),
      );
      expect(mockIssueService.update.mock.invocationCallOrder[0])
        .toBeLessThan(mockHeartbeatService.cancelRun.mock.invocationCallOrder[0]);
    });

    // SUP-24250 (Shape B): a deliberate reassignment must not be treated as a
    // reviewer failure. The flag below is the whole mechanism: cancelRunInternal
    // honors suppressImmediateRecovery and skips releaseIssueExecutionAndPromote
    // recovery, so no recovery run or action is created for the cancelled run.
    it("suppresses immediate recovery when a deliberate reassignment cancels the pending-stage participant run", async () => {
      mockStageHandoff();
      // Not a stage participant: assigning the next-stage participant would
      // trip the assignee_review_gate self-satisfiability refusal instead.
      const unrelatedAgentId = "99999999-9999-4999-8999-999999999999";
      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: unrelatedAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledTimes(1);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
        runId,
        "Cancelled before issue reassignment",
        expect.objectContaining({
          errorCode: "issue_reassigned",
          suppressImmediateRecovery: true,
        }),
      );
    });

    it("suppresses immediate recovery on the deferred terminal-approval reassignment cancel", async () => {
      const { stage1Id } = mockStageHandoff();
      const issue = await mockIssueService.getById();
      mockIssueService.getById.mockResolvedValue({
        ...issue,
        executionPolicy: normalizeIssueExecutionPolicy({
          stages: [{
            id: stage1Id,
            type: "approval",
            participants: [{ type: "agent", agentId: reviewerAgentId }],
          }],
        }),
        executionState: {
          ...issue.executionState,
          currentStageType: "approval",
          returnAssignee: { type: "agent", agentId: nextAgentId },
        },
      });

      const res = await request(await createApp({
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        runId,
      }))
        .patch(`/api/issues/${issueId}`)
        .send({
          status: "done",
          assigneeAgentId: nextAgentId,
          comment: "Final approval passed.",
          doneTier: {
            tier: "tier2",
            probeEvidence: "record-only probe `curl -fsS https://ops.example.com/api/sweep/healthz` target https://ops.example.com observed 2026-11-04T09:15:00Z result: pass exit 0 the sweep consumption point served 42 fresh records",
          },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
        runId,
        "Cancelled before issue reassignment",
        expect.objectContaining({
          errorCode: "issue_reassigned",
          suppressImmediateRecovery: true,
        }),
      );
      expect(mockIssueService.update.mock.invocationCallOrder[0])
        .toBeLessThan(mockHeartbeatService.cancelRun.mock.invocationCallOrder[0]);
    });

    // SUP-23801 reconciliation: the pre-commit terminal-approval cancel and its
    // re-wake compensation were replaced by the deferred linked-run stop, so the
    // "re-wakes the participant ..." scenarios no longer exist — the outgoing
    // run is never cancelled before the update commits, and a preflight change
    // refuses with 409 without cancelling (see the SUP-23801 block below).

    it("still recovers after a terminalizing PATCH that changes neither assignee nor stage", async () => {
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1016",
        title: "Terminalized without reassignment",
        executionPolicy: null,
        executionRunId: runId,
        executionState: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ status: "cancelled" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      // Cancelled-status cleanup records its reason without suppressing
      // immediate recovery for a non-reassignment cancel.
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
        runId,
        "Cancelled because the issue was set to cancelled",
        expect.objectContaining({ errorCode: "issue_cancelled" }),
      );
      const calls = mockHeartbeatService.cancelRun.mock.calls as unknown as Array<
        [string, string?, { suppressImmediateRecovery?: boolean }?]
      >;
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call[2]?.suppressImmediateRecovery).not.toBe(true);
      }
    });

    it("does not strand the pending stage on the old participant when a reassignment commits", async () => {
      mockStageHandoff();
      const unrelatedAgentId = "99999999-9999-4999-8999-999999999999";
      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: unrelatedAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const persisted = await mockIssueService.update.mock.results[0]?.value as Record<string, unknown>;
      // The board-override membership rule still governs: a non-participant
      // assignee dissolves the review instead of stranding the pending stage
      // armed on the old participant, so the sweep's armed-stage detectors see
      // a clean in_progress card rather than a stale wedge. Suppressing
      // immediate recovery on the cancel therefore cannot hide a stranded
      // stage from them.
      expect(persisted.assigneeAgentId).toBe(unrelatedAgentId);
      expect(persisted.status).toBe("in_progress");
      expect(persisted.executionState).toBeNull();
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
        runId,
        "Cancelled before issue reassignment",
        expect.objectContaining({
          errorCode: "issue_reassigned",
          suppressImmediateRecovery: true,
        }),
      );
    });

    it.each(["throws", "returns a running run"] as const)(
      "reports an unconfirmed post-commit reassignment cancellation when it %s",
      async (outcome) => {
        mockStageHandoff();
        if (outcome === "throws") {
          mockHeartbeatService.cancelRun.mockRejectedValue(new Error("cancellation ownership is unverified"));
        } else {
          mockHeartbeatService.cancelRun.mockResolvedValue(runningRun);
        }
        // Import after resetModules so the spy observes the route's fresh logger instance.
        const { logger } = await import("../middleware/logger.js");
        const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
        try {
          const res = await request(await createApp({
            type: "agent",
            agentId: reviewerAgentId,
            companyId: "company-1",
            runId: "66666666-6666-4666-8666-666666666666",
          }))
            .patch(`/api/issues/${issueId}`)
            .send({ status: "done", comment: "Review passed; hand off before trying to stop the outgoing run." });

          expect(res.status, JSON.stringify(res.body)).toBe(200);
          expect(res.body).toMatchObject({ status: "in_review", assigneeAgentId: nextAgentId });
          expect(mockHeartbeatService.cancelRun).toHaveBeenCalledTimes(1);
          expect(mockIssueService.update.mock.invocationCallOrder[0])
            .toBeLessThan(mockHeartbeatService.cancelRun.mock.invocationCallOrder[0]);
          const warnings = warn.mock.calls.filter(([fields]) =>
            fields !== null && typeof fields === "object"
            && "issueId" in fields && fields.issueId === issueId
            && "runId" in fields && fields.runId === runId);
          expect(warnings).toHaveLength(1);
          expect(mockLogActivity).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              action: "heartbeat.cancel_failed",
              entityType: "heartbeat_run",
              entityId: runId,
              issueId,
              details: { source: "issue_reassigned", issueId },
            }),
          );
          // The activity mock records variadic service calls at runtime.
          const activityCalls = mockLogActivity.mock.calls as unknown as Array<[unknown, { action: string }]>;
          expect(activityCalls.filter(([, entry]) => entry.action === "heartbeat.cancel_failed")).toHaveLength(1);
        } finally {
          warn.mockRestore();
        }
      },
    );

    it("retries cancelled-status cleanup when deferred reassignment cancellation fails", async () => {
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1015",
        title: "Cancelled reassignment",
        executionPolicy: null,
        executionRunId: runId,
        executionState: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));
      mockHeartbeatService.cancelRun
        .mockRejectedValueOnce(new Error("simulated cancellation failure"))
        .mockResolvedValue({ ...runningRun, status: "cancelled" });

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: nextAgentId, status: "cancelled" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledTimes(2);
      expect(mockHeartbeatService.cancelRun).toHaveBeenNthCalledWith(
        2,
        runId,
        "Cancelled because the issue was set to cancelled",
        expect.objectContaining({ errorCode: "issue_cancelled" }),
      );
    });

    it("does not cancel the outgoing run when the reassignment update fails", async () => {
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1014",
        title: "Failed reassignment",
        executionPolicy: null,
        executionRunId: runId,
        executionState: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockRejectedValue(new Error("simulated update failure"));

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: nextAgentId });

      expect(res.status).toBe(500);
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });
  });
  describe("reassignment run stop ownership and commit boundary (SUP-23801)", () => {
    const issueId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const runId = "55555555-5555-4555-8555-555555555555";
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const nextAgentId = "55555555-5555-4555-8555-555555555555";
    const runningRun = {
      id: runId,
      companyId: "company-1",
      agentId: reviewerAgentId,
      status: "running",
      contextSnapshot: { issueId },
    };

    beforeEach(() => {
      mockEvaluateDoneTransitionGuard.mockResolvedValue({
        allowed: true,
        reason: "Record-only issue; transition allowed",
        branch: null,
        defaultRef: null,
        owner: null,
        repo: null,
        aheadBy: null,
        skipped: true,
        skipReason: "record_only_delivery_skipped",
      });
      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<unknown>) =>
        callback({
          select: mockDbSelect,
          insert: () => mockTxWriteChain([{}]),
          update: () => mockTxWriteChain([]),
          delete: () => mockTxWriteChain([]),
        }));
      mockHeartbeatService.getRun.mockResolvedValue(runningRun);
      mockHeartbeatService.cancelRun.mockResolvedValue({
        ...runningRun,
        status: "cancelled",
      });
    });

    it("does not cancel a replacement run that takes ownership during terminal approval preflight", async () => {
      const stageId = "11111111-1111-4111-8111-111111111111";
      const replacementRunId = "44444444-4444-4444-8444-444444444444";
      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          id: stageId,
          type: "approval",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_review",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1012",
        title: "Concurrent terminal approval",
        deliveryRequirement: "record_only",
        executionPolicy: policy,
        checkoutRunId: runId,
        executionRunId: runId,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "approval",
          currentParticipant: { type: "agent", agentId: reviewerAgentId },
          returnAssignee: { type: "agent", agentId: nextAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
      const replacementIssue = {
        ...issue,
        checkoutRunId: replacementRunId,
        executionRunId: replacementRunId,
        updatedAt: new Date(),
      };
      const app = await createApp();
      mockIssueService.getById.mockResolvedValueOnce(issue).mockResolvedValue(replacementIssue);
      mockIssueService.getByIdForUpdate.mockResolvedValue(replacementIssue);
      mockEvaluateDoneTransitionGuard.mockResolvedValue({
        allowed: true,
        reason: "Record-only issue; transition allowed",
        branch: null,
        defaultRef: null,
        owner: null,
        repo: null,
        aheadBy: null,
        skipped: true,
        skipReason: "record_only_delivery_skipped",
      });
      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({
          status: "done",
          assigneeAgentId: nextAgentId,
          comment: "Final approval.",
          doneTier: {
            tier: "tier2",
            probeEvidence: "probe `route-ordering-check` head aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa post-merge: terminal approval persisted before run cancellation",
          },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("issue_reassignment_run_stale");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("does not cancel a replacement run when repository-delivery terminal approval preflight detects reassignment", async () => {
      const stageId = "11111111-1111-4111-8111-111111111111";
      const replacementRunId = "44444444-4444-4444-8444-444444444444";
      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          id: stageId,
          type: "approval",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_review",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1012",
        title: "Concurrent repository-delivery terminal approval",
        deliveryRequirement: "repository_delivery",
        executionPolicy: policy,
        checkoutRunId: runId,
        executionRunId: runId,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "approval",
          currentParticipant: { type: "agent", agentId: reviewerAgentId },
          returnAssignee: { type: "agent", agentId: nextAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
      const replacementIssue = {
        ...issue,
        checkoutRunId: replacementRunId,
        executionRunId: replacementRunId,
        updatedAt: new Date(),
      };
      const app = await createApp({
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        runId,
      });
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getByIdForUpdate
        .mockResolvedValueOnce(issue)
        .mockResolvedValueOnce(issue)
        .mockResolvedValueOnce(replacementIssue);
      mockEvaluateDoneTransitionGuard.mockResolvedValue({
        allowed: true,
        reason: "Repository delivery certified",
        branch: "issue-branch",
        defaultRef: "main",
        owner: "paperclip",
        repo: "paperclip",
        aheadBy: 1,
        skipped: false,
        skipReason: null,
      });
      mockEvaluateDoneTierDeclaration.mockResolvedValue({
        allowed: true,
        reason: "Tier 1 declaration certified for preflight test",
        tier: "tier1",
        skipped: false,
        skipReason: null,
      });
      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({
          status: "done",
          assigneeAgentId: nextAgentId,
          comment: "Final approval.",
          doneTier: {
            tier: "tier1",
            reason: "Concurrent preflight rejection does not require a liveness probe",
            landing: { mode: "landedAtTip", mergeCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
          },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("approval_final_delivery_preflight_stale");
      // SUP-23801 reconciliation: the fold transactional path takes two extra
      // locked reads (stage-decision lock and snapshot revalidation) before the
      // final delivery preflight detects the replacement run. The assignee
      // write adds one more: the execution-policy seat rules are re-judged
      // against the locked row. The close write also re-checks already-done
      // under the row lock before any other locked re-check. Two more come
      // from the fold's guard ordering: the review-policy reauthorization
      // against the locked row runs before the done-transition guard, and an
      // agent comment update locks the row before the interaction policy.
      expect(mockIssueService.getByIdForUpdate).toHaveBeenCalledTimes(9);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("cancels the issuing run only after a terminal workflow approval commits", async () => {
      const stageId = "11111111-1111-4111-8111-111111111111";
      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          id: stageId,
          type: "approval",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_review",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1013",
        title: "Terminal approval",
        deliveryRequirement: "record_only",
        executionPolicy: policy,
        executionRunId: runId,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "approval",
          currentParticipant: { type: "agent", agentId: reviewerAgentId },
          returnAssignee: { type: "agent", agentId: nextAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));

      const app = await createApp({
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        runId,
      });
      mockEvaluateDoneTierDeclaration.mockResolvedValue({
        allowed: true,
        reason: "Tier 2 declaration certified for commit-ordering test",
        tier: "tier2",
        skipped: false,
        skipReason: null,
      });
      let finishCallback!: () => void;
      const callbackFinished = new Promise<void>((resolve) => {
        finishCallback = resolve;
      });
      let releaseCommit!: () => void;
      const commitAllowed = new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
      mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<unknown>) => {
        const result = await callback({
          select: mockDbSelect,
          insert: () => mockTxWriteChain([{}]),
          update: () => mockTxWriteChain([]),
          delete: () => mockTxWriteChain([]),
        });
        finishCallback();
        await commitAllowed;
        return result;
      });
      mockEvaluateDoneTransitionGuard.mockResolvedValue({
        allowed: true,
        reason: "Record-only issue; transition allowed",
        branch: null,
        defaultRef: null,
        owner: null,
        repo: null,
        aheadBy: null,
        skipped: true,
        skipReason: "record_only_delivery_skipped",
      });
      const responsePromise = Promise.resolve(request(app)
        .patch(`/api/issues/${issueId}`)
        .send({
          status: "done",
          assigneeAgentId: nextAgentId,
          comment: "Final approval.",
          doneTier: {
            tier: "tier2",
            probeEvidence: "probe `route-ordering-check` head aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa post-merge: terminal approval persisted before run cancellation",
          },
        }));
      await callbackFinished;
      try {
        expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
      } finally {
        releaseCommit();
      }
      const res = await responsePromise;

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({
          status: "done",
          assigneeAgentId: nextAgentId,
        }),
        expect.anything(),
        undefined,
        expect.anything(),
      );
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
        runId,
        "Cancelled before issue reassignment",
        expect.objectContaining({ errorCode: "issue_reassigned" }),
      );
      expect(mockIssueService.update.mock.invocationCallOrder[0])
        .toBeLessThan(mockHeartbeatService.cancelRun.mock.invocationCallOrder[0]);
    });

    it.each(["update", "transaction commit"] as const)("does not cancel the issuing run when a terminal workflow approval %s fails", async (failureStage) => {
      const stageId = "11111111-1111-4111-8111-111111111111";
      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          id: stageId,
          type: "approval",
          participants: [{ type: "agent", agentId: reviewerAgentId }],
        }],
      })!;
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_review",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1014",
        title: "Failed terminal approval",
        deliveryRequirement: "record_only",
        executionPolicy: policy,
        executionRunId: runId,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "approval",
          currentParticipant: { type: "agent", agentId: reviewerAgentId },
          returnAssignee: { type: "agent", agentId: nextAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
        if (failureStage === "update") throw new Error("simulated terminal update failure");
        return {
          ...issue,
          ...patch,
          updatedAt: new Date(),
        };
      });
      if (failureStage === "transaction commit") {
        mockDb.transaction.mockImplementation(async (callback: (tx: Record<string, unknown>) => Promise<unknown>) => {
          await callback({
            select: mockDbSelect,
            insert: () => mockTxWriteChain([{}]),
            update: () => mockTxWriteChain([]),
            delete: () => mockTxWriteChain([]),
          });
          throw new Error("simulated terminal commit failure");
        });
      }

      const app = await createApp({
        type: "agent",
        agentId: reviewerAgentId,
        companyId: "company-1",
        runId,
      });
      mockEvaluateDoneTierDeclaration.mockResolvedValue({
        allowed: true,
        reason: "Tier 2 declaration certified for commit-failure test",
        tier: "tier2",
        skipped: false,
        skipReason: null,
      });
      mockEvaluateDoneTransitionGuard.mockResolvedValue({
        allowed: true,
        reason: "Record-only issue; transition allowed",
        branch: null,
        defaultRef: null,
        owner: null,
        repo: null,
        aheadBy: null,
        skipped: true,
        skipReason: "record_only_delivery_skipped",
      });
      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({
          status: "done",
          assigneeAgentId: nextAgentId,
          comment: "Final approval.",
          doneTier: {
            tier: "tier2",
            probeEvidence: "probe `route-ordering-check` head aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa post-merge: terminal approval persisted before run cancellation",
          },
        });

      expect(res.status).toBe(500);
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("ignores an unlinked active run when reassigning an issue without linked run ownership", async () => {
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1015",
        title: "Unlinked active run",
        executionPolicy: null,
        checkoutRunId: null,
        executionRunId: null,
        executionState: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));
      mockHeartbeatService.getActiveRunForAgent.mockResolvedValue({
        ...runningRun,
        id: "44444444-4444-4444-8444-444444444444",
      });

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: nextAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
      expect(mockHeartbeatService.getActiveRunForAgent).not.toHaveBeenCalled();
    });

    it("rejects a plain reassignment when a replacement run takes ownership before persistence", async () => {
      const replacementRunId = "44444444-4444-4444-8444-444444444444";
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1015",
        title: "Concurrent plain reassignment",
        executionPolicy: null,
        checkoutRunId: runId,
        executionRunId: runId,
        executionState: null,
      };
      const app = await createApp();
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getByIdForUpdate.mockResolvedValue({
        ...issue,
        checkoutRunId: replacementRunId,
        executionRunId: replacementRunId,
      });

      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: nextAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("issue_reassignment_run_stale");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("rejects reassignment when linked run roles change before persistence", async () => {
      const checkoutRunId = "66666666-6666-4666-8666-666666666666";
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1016",
        title: "Changed linked run roles",
        executionPolicy: null,
        checkoutRunId,
        executionRunId: runId,
        executionState: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.getByIdForUpdate.mockResolvedValue({
        ...issue,
        checkoutRunId: runId,
        executionRunId: checkoutRunId,
      });

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: nextAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("issue_reassignment_run_stale");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("does not cancel a linked run whose ownership metadata does not match the issue", async () => {
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1016",
        title: "Mismatched linked run",
        executionPolicy: null,
        checkoutRunId: null,
        executionRunId: runId,
        executionState: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));
      mockHeartbeatService.getRun.mockResolvedValue({
        ...runningRun,
        agentId: nextAgentId,
      });

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: nextAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("falls back from a terminal checkout run to the running linked execution run", async () => {
      const checkoutRunId = "66666666-6666-4666-8666-666666666666";
      const issue = {
        id: issueId,
        companyId: "company-1",
        status: "in_progress",
        assigneeAgentId: reviewerAgentId,
        assigneeUserId: null,
        createdByUserId: "local-board",
        identifier: "PAP-1016",
        title: "Stale checkout run",
        executionPolicy: null,
        checkoutRunId,
        executionRunId: runId,
        executionState: null,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));
      mockHeartbeatService.getRun.mockImplementation(async (linkedRunId?: string) =>
        linkedRunId === checkoutRunId
          ? { ...runningRun, id: checkoutRunId, status: "completed" }
          : runningRun,
      );

      const res = await request(await createApp())
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: nextAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
        runId,
        "Cancelled before issue reassignment",
        expect.objectContaining({ errorCode: "issue_reassigned" }),
      );
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalledWith(
        checkoutRunId,
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("expectedExecutionStageId stage fencing on PATCH /issues/:id", () => {
    const stage1Id = "11111111-1111-4111-8111-111111111111";
    const stage2Id = "22222222-2222-4222-8222-222222222222";
    const attempt1Id = "44444444-4444-4444-8444-444444444444";
    const attempt2Id = "55555555-5555-4555-8555-555555555555";
    const returnAgentId = "33333333-3333-4333-8333-333333333333";

    beforeEach(() => {
      // The reassignment fixtures replace the transaction and its insert spy.
      mockDb.transaction.mockReset();
    });

    const pendingHumanApprovalIssue = (overrides: Record<string, unknown> = {}) => {
      const issue = {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        companyId: "company-1",
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: "local-board",
        createdByUserId: "local-board",
        identifier: "TASK-1",
        title: "Review task updates",
        executionPolicy: normalizeIssueExecutionPolicy({
          stages: [
            {
              id: stage1Id,
              type: "approval",
              participants: [{ type: "user", userId: "local-board" }],
            },
            {
              id: stage2Id,
              type: "approval",
              participants: [{ type: "user", userId: "other-approver" }],
            },
          ],
        })!,
        executionState: {
          status: "pending",
          currentStageId: stage1Id,
          currentStageAttemptId: attempt1Id,
          currentStageIndex: 0,
          currentStageType: "approval",
          currentParticipant: { type: "user", agentId: null, userId: "local-board" },
          returnAssignee: { type: "agent", agentId: returnAgentId, userId: null },
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
        monitorAttemptCount: 0,
        monitorNextCheckAt: null,
        monitorLastTriggeredAt: null,
        monitorNotes: null,
        monitorScheduledBy: null,
        ...overrides,
      };
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...issue,
        ...patch,
        updatedAt: new Date(),
      }));
      mockIssueService.addComment.mockResolvedValue({
        id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        companyId: "company-1",
        issueId: issue.id,
        authorAgentId: null,
        authorUserId: "local-board",
        body: "Approved after review",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      return issue;
    };

    it("records a fenced approval decision and passes expectedExecutionStageId to svc.update", async () => {
      pendingHumanApprovalIssue();

      const res = await request(await createApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({
          status: "done",
          comment: "Approved after review",
          expectedExecutionStageId: stage1Id,
          expectedExecutionStageAttemptId: attempt1Id,
        });

      expect(res.status).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        expect.objectContaining({
          expectedExecutionStageId: stage1Id,
          expectedExecutionStageAttemptId: attempt1Id,
          status: "in_review",
          assigneeUserId: "other-approver",
        }),
        expect.anything(),
      );
      expect(mockDbInsertValues).toHaveBeenCalledWith(
        expect.objectContaining({
          stageId: stage1Id,
          stageType: "approval",
          actorUserId: "local-board",
          outcome: "approved",
          body: "Approved after review",
        }),
      );
      expect(mockIssueService.addComment).toHaveBeenCalled();
    });

    it("returns 409 before writing when expectedExecutionStageId no longer matches the pending stage", async () => {
      pendingHumanApprovalIssue({
        executionState: {
          status: "pending",
          currentStageId: stage2Id,
          currentStageIndex: 1,
          currentStageType: "approval",
          currentParticipant: { type: "user", agentId: null, userId: "other-approver" },
          returnAssignee: { type: "agent", agentId: returnAgentId, userId: null },
          reviewRequest: null,
          completedStageIds: [stage1Id],
          lastDecisionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          lastDecisionOutcome: "approved",
        },
      });

      const res = await request(await createApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({
          status: "done",
          comment: "Duplicate approval click",
          expectedExecutionStageId: stage1Id,
        });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("execution_stage_changed");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockDbInsertValues).not.toHaveBeenCalled();
    });

    it("returns 409 with participant mismatch when another board member submits with the current stage id", async () => {
      pendingHumanApprovalIssue();

      const res = await request(await createApp({
        type: "board",
        userId: "other-board-member",
        companyIds: ["company-1"],
        source: "local_implicit",
        isInstanceAdmin: true,
      }))
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({
          status: "done",
          comment: "Not the active approver",
          expectedExecutionStageId: stage1Id,
        });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("execution_stage_participant_mismatch");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockDbInsertValues).not.toHaveBeenCalled();
    });

    it("propagates 409 and skips comment creation when the stage changes before the row lock", async () => {
      pendingHumanApprovalIssue();
      const { conflict } = await vi.importActual<typeof import("../errors.js")>("../errors.js");
      mockIssueService.update.mockRejectedValue(
        conflict("This review or approval stage has changed. Refresh the task to see its current state.", {
          code: "execution_stage_changed",
        }),
      );

      const res = await request(await createApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({
          status: "done",
          comment: "Concurrent approval",
          expectedExecutionStageId: stage1Id,
        });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("execution_stage_changed");
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });

    it("returns 409 before writing when a stale tab submits a prior review round's attempt id for the same stage", async () => {
      pendingHumanApprovalIssue({
        executionState: {
          status: "pending",
          currentStageId: stage1Id,
          currentStageAttemptId: attempt2Id,
          currentStageIndex: 0,
          currentStageType: "approval",
          currentParticipant: { type: "user", agentId: null, userId: "local-board" },
          returnAssignee: { type: "agent", agentId: returnAgentId, userId: null },
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          lastDecisionOutcome: "changes_requested",
        },
      });

      const res = await request(await createApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({
          status: "done",
          comment: "Stale approval from round 1",
          expectedExecutionStageId: stage1Id,
          expectedExecutionStageAttemptId: attempt1Id,
        });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("execution_stage_changed");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
      expect(mockDbInsertValues).not.toHaveBeenCalled();
    });

    it("returns 422 when expectedExecutionStageAttemptId is supplied without expectedExecutionStageId", async () => {
      pendingHumanApprovalIssue();

      const res = await request(await createApp())
        .patch("/api/issues/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        .send({
          status: "done",
          comment: "Missing stage id",
          expectedExecutionStageAttemptId: attempt1Id,
        });

      expect(res.status).toBe(422);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueService.addComment).not.toHaveBeenCalled();
    });
  });
});

// R20: agents that exist in the company but cannot take work as a stall arbiter
// (the agentService mock above reports these statuses). Declared last so the
// pre-existing lines keep their positions in the server-test typecheck baseline.
const TERMINATED_ARBITER_ID = "77777777-1111-4222-8333-444444444444";
const PAUSED_ARBITER_ID = "88888888-1111-4222-8333-444444444444";
