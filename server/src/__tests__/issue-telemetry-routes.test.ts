import express from "express";
import request from "supertest";
import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reportUnexpectedRouteError } from "./helpers/report-unexpected-route-error.js";

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdForUpdate: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  update: vi.fn(),
  addComment: vi.fn(async () => ({})),
}));

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockTrackAgentTaskCompleted = vi.hoisted(() => vi.fn());
const mockGetTelemetryClient = vi.hoisted(() => vi.fn());
const mockDbSelectWhere = vi.hoisted(() => vi.fn(() => ({
  for: () => ({
    then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve([{
        id: "22222222-2222-4222-8222-222222222222",
        companyId: "company-1",
        agentId: "agent-1",
        contextSnapshot: { issueId: "11111111-1111-4111-8111-111111111111" },
        permissions: null,
      }]).then(onFulfilled, onRejected),
  }),
  then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve([{
      id: "22222222-2222-4222-8222-222222222222",
      companyId: "company-1",
      agentId: "agent-1",
      contextSnapshot: { issueId: "11111111-1111-4111-8111-111111111111" },
      permissions: null,
    }]).then(onFulfilled, onRejected),
})));
// The done-transition guard resolves linked pull requests with a joined
// select. These route tests only need that lookup to answer "no linked PRs".
const mockDbSelectJoined = vi.hoisted(() => () => {
  const query: any = {};
  query.innerJoin = () => query;
  query.leftJoin = () => query;
  query.where = () => query;
  query.orderBy = () => query;
  query.then = (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve([]).then(onFulfilled, onRejected);
  return query;
});
// The landing-debt probe reads activity_log; these fixtures have no debt rows.
const mockDbSelectFrom = vi.hoisted(() =>
  vi.fn((table?: unknown) => ({
    where: (...args: unknown[]) =>
      (table as Record<symbol, unknown> | undefined)?.[Symbol.for("drizzle:Name")] === "activity_log"
        ? mockDbSelectJoined()
        : (mockDbSelectWhere as (...a: unknown[]) => unknown)(...args),
    innerJoin: mockDbSelectJoined,
  })),
);
const mockDbSelect = vi.hoisted(() => vi.fn(() => ({ from: mockDbSelectFrom })));
const mockDb = vi.hoisted(() => ({
  select: mockDbSelect,
  transaction: vi.fn(async (callback: (tx: { select: typeof mockDbSelect }) => Promise<unknown>) =>
    callback({ select: mockDbSelect })),
}));
const mockRunnerGoalService = vi.hoisted(() => ({
  projection: vi.fn(async () => null),
  act: vi.fn(),
}));

function registerModuleMocks() {
  vi.doMock("@paperclipai/shared/telemetry", () => ({
    trackAgentTaskCompleted: mockTrackAgentTaskCompleted,
    trackErrorHandlerCrash: vi.fn(),
  }));

  vi.doMock("../telemetry.js", () => ({
    getTelemetryClient: mockGetTelemetryClient,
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
    accessService: () => ({
      canUser: vi.fn(),
      decide: vi.fn(async () => ({
        allowed: true,
        action: "issue:mutate",
        reason: "allow_test",
        explanation: "Allowed by test mock.",
      })),
      hasPermission: vi.fn(),
    }),
    agentService: () => mockAgentService,
    companySkillService: () => ({
      completeTestRunForIssue: vi.fn(async () => null),
    }),
    documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
    documentService: () => ({}),
    executionWorkspaceService: () => ({}),
    feedbackService: () => ({}),
    goalService: () => ({}),
    heartbeatService: () => ({
      wakeup: vi.fn(async () => undefined),
      reportRunActivity: vi.fn(async () => undefined),
    }),
    instanceSettingsService: () => ({
    getExperimental: vi.fn(async () => ({ enableExternalObjects: false })),}),
    issueApprovalService: () => ({}),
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
    issueThreadInteractionService: () => ({
      listForIssue: vi.fn(async () => []),
      expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
      expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
      expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
    }),
    issueRecoveryActionService: () => ({
      getActiveForIssue: vi.fn(async () => null),
      listActiveForIssues: vi.fn(async () => new Map()),
    }),
    issueService: () => mockIssueService,
    logActivity: vi.fn(async () => undefined),
    logActivityInTransactionBestEffort: vi.fn(async () => undefined),
    projectService: () => ({}),
    routineService: () => ({
      syncRunStatusForIssue: vi.fn(async () => undefined),
    }),
    workProductService: () => ({}),
  }));
}

function makeIssue(status: "todo" | "done") {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "company-1",
    status,
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    createdByUserId: "local-board",
    identifier: "PAP-1018",
    title: "Telemetry test",
  };
}

// FORK DIVERGENCE (resolving two module graphs concurrently drains vitest's pending mock queue twice, slice 2d): upstream extracts this helper so beforeEach can pre-warm the cold route import; the fork keeps the extraction but awaits the two graphs one at a time, as no-concurrent-module-imports.test.ts requires.
async function loadAppModules() {
  const middleware = await vi.importActual<typeof import("../middleware/index.js")>(
    "../middleware/index.js",
  );
  const issues = await vi.importActual<typeof import("../routes/issues.js")>(
    "../routes/issues.js",
  );
  return [middleware, issues] as const;
}

async function createApp(actor: Record<string, unknown>) {
  const [{ errorHandler }, { issueRoutes }] = await loadAppModules();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", issueRoutes(mockDb as any, {} as any));
  app.use(reportUnexpectedRouteError("issue-telemetry-routes"));
  app.use(errorHandler);
  return app;
}

describe("issue telemetry routes", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.doUnmock("@paperclipai/shared/telemetry");
    vi.doUnmock("../telemetry.js");
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../routes/issues.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    mockGetTelemetryClient.mockReturnValue({ track: vi.fn() });
    mockIssueService.getById.mockResolvedValue(makeIssue("todo"));
    mockIssueService.getByIdForUpdate.mockImplementation(async () => mockIssueService.getById());
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(null);
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("todo"),
      ...patch,
    }));
    mockDbSelect.mockImplementation(() => ({ from: mockDbSelectFrom }));
    mockDbSelectWhere.mockImplementation(() => ({
      for: () => ({
        then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([{ id: "22222222-2222-4222-8222-222222222222", companyId: "company-1", agentId: "agent-1", contextSnapshot: { issueId: "11111111-1111-4111-8111-111111111111" }, permissions: null }]).then(onFulfilled, onRejected),
      }),
      then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve([{ id: "22222222-2222-4222-8222-222222222222", companyId: "company-1", agentId: "agent-1", contextSnapshot: { issueId: "11111111-1111-4111-8111-111111111111" }, permissions: null }]).then(onFulfilled, onRejected),
    }));
    mockDbSelectFrom.mockImplementation(((table: Parameters<typeof getTableName>[0]) => {
      const tableName = getTableName(table);
      const rows = tableName === "issues" ? [makeIssue("todo")]
        : tableName === "agents" ? [{ id: "agent-1", companyId: "company-1", permissions: null }]
        // merge-arming's linked-PR lookup joins external-object mentions;
        // these fixtures have no linked PRs.
        : tableName === "external_object_mentions" || tableName === "external_objects" ? []
        // The landing-debt probe reads activity_log; no debt rows here.
        : tableName === "activity_log" ? []
        : [{
          id: "22222222-2222-4222-8222-222222222222",
          companyId: "company-1",
          agentId: "agent-1",
          contextSnapshot: { issueId: "11111111-1111-4111-8111-111111111111" },
          permissions: null,
        }];
      const query: any = {
        where: () => query,
        orderBy: () => query,
        for: () => query,
        then: (resolve: (rows: unknown[]) => unknown, reject?: (reason: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      };
      query.innerJoin = () => query;
      query.leftJoin = () => query;
      return query;
    }) as never);
    // Keep cold route imports in setup rather than the HTTP assertion timeout.
    await loadAppModules();
  }, 60_000);

  // Fork divergence (first-test cold-import budget, slice 2c): upstream pins this
  // test to 10s (fe21ab324). That pin predates upstream's own policy in
  // server/vitest.config.ts (testTimeout 15s, 69590890d), which exists for exactly
  // this case: the first test in a route suite pays the cold import of
  // routes/issues.ts, and a timeout here leaks the fire-and-forget telemetry into
  // the next test. A fold imports the union of both sides' graphs.
  // The fork tip already spent 9796ms in this test on CI (job 104554026394).
  // Slice 2c adds upstream's wake-queue, run-dispatch and chat trees (977 -> 1084
  // evaluated modules), and CI job 104604938932 timed it out at 10009ms. The
  // request itself takes under 60ms. The pin is dropped so the test uses the
  // config's 15s budget.
  it("emits task-completed telemetry with the agent role, adapter type, and model", async () => {
    const { scopedTelemetryCompanyId, scopedTelemetryPerson } = await import("../telemetry-company-scope.js");
    const scopedCompanies: Array<string | undefined> = [];
    const scopedPeople: Array<ReturnType<typeof scopedTelemetryPerson>> = [];
    mockTrackAgentTaskCompleted.mockImplementationOnce(() => {
      scopedCompanies.push(scopedTelemetryCompanyId());
      scopedPeople.push(scopedTelemetryPerson());
    });
    mockAgentService.getById.mockResolvedValue({
      id: "agent-1",
      companyId: "company-1",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: { model: "claude-sonnet-4-6" },
    });
    mockIssueService.getById.mockResolvedValue({ ...makeIssue("todo"), createdByUserId: "user-owner" });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue("todo"), createdByUserId: "user-owner", ...patch,
    }));

    const app = await createApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      runId: "22222222-2222-4222-8222-222222222222",
    });
    const res = await request(app)
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "done" });

    expect(res.status).toBe(200);
    await vi.waitFor(() => {
      expect(mockTrackAgentTaskCompleted).toHaveBeenCalledWith(expect.anything(), {
        agentRole: "engineer",
        agentId: "agent-1",
        adapterType: "codex_local",
        model: "claude-sonnet-4-6",
        taskId: "11111111-1111-4111-8111-111111111111",
      });
    });
    expect(scopedCompanies).toEqual(["company-1"]);
    expect(scopedPeople).toEqual([{ userId: "user-owner", attributedVia: "task_creator" }]);
  });

  it("does not emit agent task-completed telemetry for board-driven completions", async () => {
    const app = await createApp({
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
    });
    const res = await request(app)
      .patch("/api/issues/11111111-1111-4111-8111-111111111111")
      .send({ status: "done" });

    expect(res.status).toBe(200);
    expect(mockTrackAgentTaskCompleted).not.toHaveBeenCalled();
    expect(mockAgentService.getById).not.toHaveBeenCalled();
  });
});
