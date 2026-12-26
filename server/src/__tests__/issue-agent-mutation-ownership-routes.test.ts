import { Readable } from "node:stream";
import express from "express";
import request from "supertest";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as NativeHumanSelfHandoff from "../services/native-runtime/native-human-self-handoff.js";
import { HttpError } from "../errors.js";
import type { LogActivityInput } from "../services/activity-log.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import type { ActivityPublication } from "../types/activity-publication.js";
import { reportUnexpectedRouteError } from "./helpers/report-unexpected-route-error.js";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";
import { inboxBlockedActivity } from "../../../tests/runner-e2e/product-journeys/inbox-triage-fixture.js";

const issueId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";
const ownerAgentId = "33333333-3333-4333-8333-333333333333";
const peerAgentId = "44444444-4444-4444-8444-444444444444";
const ownerRunId = "55555555-5555-4555-8555-555555555555";
const thirdAgentId = "66666666-6666-4666-8666-666666666666";
const recoveryActionId = "77777777-7777-4777-8777-777777777777";

const mockIssueService = vi.hoisted(() => ({
  addComment: vi.fn(),
  assertCheckoutOwner: vi.fn(),
  checkout: vi.fn(),
  create: vi.fn(),
  createChild: vi.fn(),
  decomposeAcceptedPlan: vi.fn(),
  getAttachmentById: vi.fn(),
  getByIdentifier: vi.fn(),
  getById: vi.fn(),
  getByIdForUpdate: vi.fn(),
  getComment: vi.fn(),
  getDependencyReadiness: vi.fn(),
  getRelationSummaries: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
  list: vi.fn(),
  listAttachments: vi.fn(),
  listComments: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  remove: vi.fn(),
  removeAttachment: vi.fn(),
  update: vi.fn(),
  findMentionedAgents: vi.fn(),
  findOpenAncestorCreatedByAgent: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
  isManagerOf: vi.fn(),
}));

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  list: vi.fn(),
  resolveByReference: vi.fn(),
}));

const mockCompanyService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockBudgetService = vi.hoisted(() => ({
  getInvocationBlock: vi.fn<() => Promise<{ scope: string; reason: string } | null>>(async () => null),
}));

const mockProjectService = vi.hoisted(() => ({
  getById: vi.fn(async (): Promise<unknown> => null),
}));
const mockEnsurePersonalPrivateProject = vi.hoisted(() => vi.fn());

const mockDocumentService = vi.hoisted(() => ({
  restoreIssueDocumentRevision: vi.fn(),
  upsertIssueDocument: vi.fn(),
}));

const mockWorkProductService = vi.hoisted(() => ({
  createForIssue: vi.fn(),
  getById: vi.fn(),
  latestRunDiffSummary: vi.fn(),
  resolveCommitDiffSummary: vi.fn(),
  remove: vi.fn(),
  update: vi.fn(),
}));

const mockStorageService = vi.hoisted(() => ({
  provider: "local_disk",
  putFile: vi.fn(),
  getObject: vi.fn(),
  headObject: vi.fn(),
  deleteObject: vi.fn(),
}));
const mockExecutionWorkspaceService = vi.hoisted(() => ({
  getStoredById: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
  // Rest args keep the mock assignable to implementations that inspect the
  // received scope (the route-queue identity pin pushes a marker into it).
  closePinnedWorkspaceForReprovision: vi.fn(async (..._args: any[]) => ({ outcome: "archived", workspace: null })),
  assessReprovisionClose: vi.fn(async () => ({
    proceed: true,
    reason: "ok",
    status: "active",
  })),
}));
const mockIssueThreadInteractionService = vi.hoisted(() => ({
  expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
  expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
  expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
  expireRequestConfirmationsSupersededByHistoricalComments: vi.fn(async () => []),
  listForIssue: vi.fn(async () => []),
}));
const mockIssueApprovalService = vi.hoisted(() => ({
  link: vi.fn(),
  unlink: vi.fn(),
  listApprovalsForIssue: vi.fn(async (): Promise<unknown[]> => []),
}));
const mockIssueRecoveryActionService = vi.hoisted(() => ({
  getActiveForIssue: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
  listActiveForIssues: vi.fn(async () => new Map()),
  resolveActiveForIssue: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
}));
const mockTaskWatchdogService = vi.hoisted(() => ({
  getActiveForIssue: vi.fn(async () => null),
  revalidateMutationScope: vi.fn(async (): Promise<{
    allowed: boolean;
    reason?: string;
    classification: { state: string; stopFingerprint?: string; liveIssueIds?: string[] };
  }> => ({
    allowed: true,
    classification: { state: "stopped", stopFingerprint: "task_watchdog_stop:test" },
  })),
  reconcileForIssueAndAncestors: vi.fn(async () => ({
    checked: 0,
    triggered: 0,
    skipped: 0,
    watchdogIssueIds: [],
  })),
  upsertForIssue: vi.fn(),
  disableForIssue: vi.fn(async () => null),
  advanceWatchdogRunStopFingerprint: vi.fn(async () => null),
}));
const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async (): Promise<unknown> => null),
  getActiveRunForAgent: vi.fn(async (): Promise<unknown> => null),
  getQueuedAssignmentRunForIssue: vi.fn(async (): Promise<unknown> => null),
  cancelRun: vi.fn(async (): Promise<unknown> => null),
  resumeTaskRetry: vi.fn(async () => undefined),
}));
const mockRunnerGoalService = vi.hoisted(() => ({
  projection: vi.fn(async () => null),
  act: vi.fn(),
}));
const mockChatRunRetries = vi.hoisted(() => ({
  prepareFailedChatRunRetry: vi.fn(),
  processFailedChatRunRetry: vi.fn(),
}));
const mockExternalObjectService = vi.hoisted(() => ({
  getIssueSummaries: vi.fn(async () => new Map()),
  getIssueSummary: vi.fn(async () => ({
    authRequiredCount: 0,
    byLiveness: {},
    byStatusCategory: {},
    highestSeverity: "muted",
    objects: [],
    staleCount: 0,
    total: 0,
    unreachableCount: 0,
  })),
  getProjectSummary: vi.fn(async () => ({
    authRequiredCount: 0,
    byLiveness: {},
    byStatusCategory: {},
    highestSeverity: "muted",
    objects: [],
    staleCount: 0,
    total: 0,
    unreachableCount: 0,
  })),
  listForIssue: vi.fn(async () => []),
  refreshIssueObjects: vi.fn(async () => []),
  syncCommentSafely: vi.fn(async () => undefined),
  syncDocumentSafely: vi.fn(async () => undefined),
  syncIssueSafely: vi.fn(async () => undefined),
}));
const mockIssueTreeControlService = vi.hoisted(() => ({ getActivePauseHoldGate: vi.fn(async (): Promise<unknown> => null) }));
const mockLogActivity = vi.hoisted(() => vi.fn(async (_db: unknown, _input: LogActivityInput) => undefined));
const mockObserveCrossIssueInfluence = vi.hoisted(() => vi.fn(async () => null));

const mockRetryWorkspaceExport = vi.hoisted(() => vi.fn());
const mockRequestWorkspaceRecovery = vi.hoisted(() => vi.fn());
const mockRequestTaskRetry = vi.hoisted(() => vi.fn());
const mockAgentTaskRetryActor = vi.hoisted(() => vi.fn());
const mockOnboardingFirstTaskDependenciesAllowed = vi.hoisted(() => vi.fn(async () => undefined));
const mockGetExperimental = vi.hoisted(() => vi.fn());
const mockResumeWorkspaceFinalization = vi.hoisted(() => vi.fn());
const mockRecordNativeHumanSelfHandoff = vi.hoisted(() => vi.fn(async () => true));

function registerRouteMocks() {
  vi.doMock("../services/instance-settings.js", async () => {
    const actual = await vi.importActual<typeof import("../services/instance-settings.js")>("../services/instance-settings.js");
    return { ...actual, instanceSettingsService: (...args: Parameters<typeof actual.instanceSettingsService>) => ({
      ...actual.instanceSettingsService(...args), getExperimental: mockGetExperimental,
    }) };
  });
  vi.doMock("../services/task-retry.js", () => ({ requestTaskRetry: mockRequestTaskRetry }));
  vi.doMock("../services/agent-task-retry.js", () => ({ agentOwnsRun: async () => true,
    agentTaskRetryActor: mockAgentTaskRetryActor, recordAgentTaskRetry: async () => undefined }));
  vi.doMock("../services/onboarding-first-task-admission.js", async () => ({
    ...await vi.importActual<typeof import("../services/onboarding-first-task-admission.js")>("../services/onboarding-first-task-admission.js"),
    assertOnboardingFirstTaskDependenciesAllowed: mockOnboardingFirstTaskDependenciesAllowed,
  }));
  vi.doMock("../services/task-interruption-presentation.js", () => ({
    taskInterruptionPresentation: vi.fn(async () => null),
    taskInterruptionPresentations: vi.fn(async () => new Map()),
    taskRetryRefusal: vi.fn(async () => null),
  }));
  vi.doMock("../services/native-runtime/native-workspace-owner-recovery.js", () => ({ resumeNativeWorkspaceAfterOwnerStop: mockResumeWorkspaceFinalization }));
  vi.doMock("../services/native-runtime/native-workspace-export-retry.js", () => ({ retryNativeWorkspaceExport: mockRetryWorkspaceExport }));
  vi.doMock("../services/workspace-recovery.js", () => ({ requestWorkspaceRecovery: mockRequestWorkspaceRecovery }));
  vi.doMock("../services/native-runtime/native-human-self-handoff.js", async (importOriginal) => ({
    ...await importOriginal<typeof NativeHumanSelfHandoff>(),
    recordNativeHumanSelfHandoff: mockRecordNativeHumanSelfHandoff,
  }));
  vi.doMock("@paperclipai/shared/telemetry", () => ({
    trackAgentTaskCompleted: vi.fn(),
    trackErrorHandlerCrash: vi.fn(),
  }));

  vi.doMock("../telemetry.js", () => ({
    getTelemetryClient: vi.fn(() => ({ track: vi.fn() })),
  }));

  vi.doMock("../services/access.js", () => ({
    accessService: () => mockAccessService,
  }));

  vi.doMock("../services/agents.js", () => ({
    agentService: () => mockAgentService,
  }));

  vi.doMock("../services/documents.js", () => ({
    documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
    documentService: () => mockDocumentService,
  }));

  vi.doMock("../services/issues.js", () => ({
    issueService: () => mockIssueService,
    // The fork's duplicate-run write guard asks whether the issue's execution
    // holder is terminal or missing. These fixtures keep no heartbeat_runs rows,
    // so a holder other than the actor's own run is absent from the database.
    isTerminalOrMissingHeartbeatRun: vi.fn(async () => true),
  }));

  vi.doMock("../services/work-products.js", () => ({
    workProductService: () => mockWorkProductService,
  }));

  vi.doMock("../services/external-objects.js", () => ({
    externalObjectService: () => mockExternalObjectService,
  }));

  vi.doMock("../services/activity-log.js", () => ({
    logActivity: mockLogActivity,
    logActivityInTransactionBestEffort: vi.fn(async () => undefined),
    logActivityInTransaction: mockLogActivity,
  }));

  vi.doMock("../services/cross-issue-influence-limit.js", () => ({
    observeCrossIssueInfluence: mockObserveCrossIssueInfluence,
    crossIssueInfluenceLimitError: vi.fn(),
    crossIssueInfluenceRunContextError: () => new HttpError(
      403,
      "Agent issue comments and updates require a valid heartbeat run so cross-issue influence can be contained",
      { code: "cross_issue_influence_run_context_required" },
    ),
  }));

  vi.doMock("../services/execution-workspaces.js", () => ({
    executionWorkspaceService: () => mockExecutionWorkspaceService,
    STALE_REOPEN_PENDING_CONSUMPTION_GRACE_MS: 5 * 60 * 1000,
  }));

  // SUP-21902: this suite exercises mutation ownership against a fully mocked
  // db, so the real Tier 2 origin predicate (which resolves heads through the
  // commits API over a live database) cannot run here. The boundary mock keeps
  // the contract enforceable for these fixtures: a close declaration must
  // still carry the machine-checkable probe/head/post-merge shape, or the
  // close fails. The real predicate (including the recorded-merge-commit
  // comparison) is covered by done-transition-guard.test.ts and the
  // done-transition-guard-*-routes suites.
  vi.doMock("../services/done-transition-guard.js", async () => {
    const actual = await vi.importActual<typeof import("../services/done-transition-guard.js")>(
      "../services/done-transition-guard.js",
    );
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
          .map((l: string) => l.trim())
          .find((l: string) => l.startsWith(TIER2_PREFIX));
        const malformed = {
          allowed: false,
          reason:
            "(ownership-suite tier boundary) Tier 2 declaration probe evidence is not in the machine-checkable shape.",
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

  vi.doMock("../services/runner-goals.js", () => ({
    runnerGoalService: () => mockRunnerGoalService,
    RunnerGoalActionError: class RunnerGoalActionError extends Error {},
    RunnerGoalConflictError: class RunnerGoalConflictError extends Error {},
  }));

  vi.doMock("../services/projects.js", async () => {
    const actual = await vi.importActual<typeof import("../services/projects.js")>("../services/projects.js");
    return {
      ...actual,
      ensurePersonalPrivateProject: mockEnsurePersonalPrivateProject,
    };
  });

  vi.doMock("../services/index.js", async () => {
    // The route drains its post-commit publication queue through the real
    // publishActivity; without it any queued publication throws a vitest
    // missing-export error. Nothing else in this suite fills a queue (all
    // logActivity variants are mocked), so no existing test publishes.
    // Import publishActivity straight from activity-log: resolving it through
    // the index re-export would hand back this very mock (which replaces the
    // log functions), leaving publishActivity undefined again.
    const actualActivityLog = await vi.importActual<typeof import("../services/activity-log.js")>(
      "../services/activity-log.js",
    );
    return {
      issueTreeControlService: () => mockIssueTreeControlService,
      ISSUE_LIST_DEFAULT_LIMIT: 100,
      ISSUE_LIST_MAX_LIMIT: 500,
      accessService: () => mockAccessService,
      agentService: () => mockAgentService,
      budgetService: () => mockBudgetService,
      clampIssueListLimit: (value: number) => Math.min(Math.max(value, 1), 500),
      companySkillService: () => ({
        completeTestRunForIssue: vi.fn(async () => null),
      }),
      companyService: () => mockCompanyService,
      documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
      documentService: () => mockDocumentService,
      enrichWorkProductMetadataWithDiff: (
        metadata: Record<string, unknown> | null | undefined,
        summary: { additions: number | null; deletions: number | null; changedFiles: number } | null,
      ) => summary ? {
        ...(metadata ?? {}),
        ...(summary.additions === null ? {} : { additions: summary.additions }),
        ...(summary.deletions === null ? {} : { deletions: summary.deletions }),
        changedFiles: summary.changedFiles,
      } : metadata ?? null,
      executionWorkspaceService: () => mockExecutionWorkspaceService,
      feedbackService: () => ({
        listIssueVotesForUser: vi.fn(async () => []),
        saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
      }),
      goalService: () => ({}),
      heartbeatService: () => mockHeartbeatService,
      instanceSettingsService: () => ({
        getExperimental: mockGetExperimental,
        get: vi.fn(async () => ({
          id: "instance-settings-1",
          general: {
            censorUsernameInLogs: false,
            feedbackDataSharingPreference: "prompt",
          },
        })),
        listCompanyIds: vi.fn(async () => [companyId]),
      }),
      issueApprovalService: () => mockIssueApprovalService,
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
        syncComment: async () => undefined,
        syncDocument: async () => undefined,
        syncIssue: async () => undefined,
      }),
      issueService: () => mockIssueService,
      issueThreadInteractionService: () => mockIssueThreadInteractionService,
      taskWatchdogService: () => mockTaskWatchdogService,
      logActivity: mockLogActivity,
      logActivityInTransactionBestEffort: vi.fn(async () => undefined),
      logActivityInTransaction: mockLogActivity,
      publishActivity: actualActivityLog.publishActivity,
      projectService: () => mockProjectService,
      routineService: () => ({
        syncRunStatusForIssue: vi.fn(async () => undefined),
      }),
      workProductService: () => mockWorkProductService,
    };
  });
}

function makeIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: issueId,
    companyId,
    status: "in_progress",
    priority: "high",
    projectId: null,
    goalId: null,
    parentId: null,
    assigneeAgentId: ownerAgentId,
    assigneeUserId: null,
    createdByUserId: "board-user",
    identifier: "PAP-1649",
    title: "Owned active issue",
    checkoutRunId: null,
    executionPolicy: null,
    executionState: null,
    executionRunId: null,
    hiddenAt: null,
    ...overrides,
  };
}

function makeAgent(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    companyId,
    role: "engineer",
    reportsTo: null,
    permissions: { canCreateAgents: false },
    ...overrides,
  };
}

function createRunContextDb(
  contextSnapshot: Record<string, unknown> = {},
  runAgentOrRows: string | Record<string, unknown>[] = ownerAgentId,
  runId: string = ownerRunId,
  chatBindings: Array<{ id: string; companyId: string; issueId: string; state: string }> = [],
  /**
   * Which issue owns the run's execution workspace. Run-derived inheritance only
   * fires when the running issue owns the worktree it is sitting in (SUP-11260),
   * so a test that expects inheritance has to say who the owner is. Defaults to
   * the running issue, which is the ordinary case.
   */
  workspaceOwnerIssueId: string | null = typeof contextSnapshot.issueId === "string"
    ? contextSnapshot.issueId
    : null,
  emptyWakeQueue = false,
  humanInboxFixture?: { userId: string },
) {
  const chatBindingQueries: ReturnType<PgDialect["sqlToQuery"]>[] = [];
  const heartbeatRunQueries: ReturnType<PgDialect["sqlToQuery"]>[] = [];
  const runRows = Array.isArray(runAgentOrRows)
    ? runAgentOrRows
    : [{
        id: runId,
        companyId,
        agentId: runAgentOrRows,
        agentCompanyId: companyId,
        status: "running",
        contextSnapshot,
      }];
  const firstRun = runRows[0] ?? {};
  const runAgentId = typeof firstRun.agentId === "string" ? firstRun.agentId : ownerAgentId;
  const runAgentCompanyId = typeof firstRun.agentCompanyId === "string" ? firstRun.agentCompanyId : companyId;
  const rowsForSelection = async (selection: Record<string, unknown>, chatBindingQuery = false, settledRecoveryQuery = false, heartbeatRunQuery = false, tableName?: string) => {
    if (chatBindingQuery) return chatBindings;
    // An unknown selector has no settled recovery receipt. Returning the
    // generic issue fixture here would invent an unrelated replay row.
    if (settledRecoveryQuery) return [];
    // SUP-21863: the changes_requested verdict path asks summary_slots
    // whether this issue is a summary-generation card; the generic fallback
    // row would fabricate one and hijack the return assignee.
    if (tableName === "summary_slots") return [];
    // Landing-debt probe: no reclassification rows exist in these fixtures.
    if (tableName === "activity_log") return [];
    if (heartbeatRunQuery) {
      const predicate = heartbeatRunQueries.at(-1);
      const [selectedRunId, selectedCompanyId, selectedAgentId, selectedStatus] = predicate?.params ?? [];
      return runRows.filter((row) =>
        row.id === selectedRunId &&
        row.companyId === selectedCompanyId &&
        row.agentId === selectedAgentId &&
        row.status === selectedStatus,
      );
    }
    const keys = Object.keys(selection);
    if (keys.includes("entityId")) return [];
    if (keys.includes("sourceIssueId")) {
      return workspaceOwnerIssueId ? [{ sourceIssueId: workspaceOwnerIssueId }] : [];
    }
    if (keys.includes("contextSnapshot")) return runRows;
    if (keys.includes("agentCompanyId")) return runRows;
    // The interaction policy reads every involved agent in one query; the
    // scenario has both the owner and the peer/watchdog agent.
    if (keys.length === 3 && keys.includes("id") && keys.includes("companyId") && keys.includes("permissions")) {
      return [ownerAgentId, peerAgentId].map(id => ({ id, companyId, permissions: {} }));
    }
    if (keys.length === 0) {
      const issue = await mockIssueService.getById(issueId);
      return issue ? [issue] : [];
    }
    return [{ id: runAgentId, companyId: runAgentCompanyId, permissions: {}, role: "engineer", reportsTo: null }];
  };
  const buildQuery = (selection: Record<string, unknown>, chatBindingQuery = false, settledRecoveryQuery = false, heartbeatRunQuery = false, tableName?: string) => {
    const whereResult = {
      orderBy: vi.fn((): unknown => whereResult),
      prepare: vi.fn(() => ({
        execute: async () => await rowsForSelection(selection, chatBindingQuery, settledRecoveryQuery, heartbeatRunQuery, tableName),
      })),
      limit: vi.fn(() => ({
        then: async (resolve: (limitedRows: unknown[]) => unknown) => resolve(await rowsForSelection(selection, chatBindingQuery, settledRecoveryQuery, heartbeatRunQuery, tableName)),
        for: vi.fn(() => ({
          then: async (resolve: (lockedRows: unknown[]) => unknown) => resolve(await rowsForSelection(selection, chatBindingQuery, settledRecoveryQuery, heartbeatRunQuery, tableName)),
        })),
      })),
      for: vi.fn(() => ({
        then: async (resolve: (selectedRows: unknown[]) => unknown) => resolve(await rowsForSelection(selection, chatBindingQuery, settledRecoveryQuery, heartbeatRunQuery, tableName)),
      })),
      then: async (resolve: (selectedRows: unknown[]) => unknown) => resolve(await rowsForSelection(selection, chatBindingQuery, settledRecoveryQuery, heartbeatRunQuery, tableName)),
    };
    const query = {
      innerJoin: vi.fn(() => query),
      leftJoin: vi.fn(() => query),
      where: vi.fn((condition: SQL) => {
        const predicate = new PgDialect().sqlToQuery(condition);
        if (chatBindingQuery) chatBindingQueries.push(predicate);
        if (heartbeatRunQuery) heartbeatRunQueries.push(predicate);
        return whereResult;
      }),
    };
    return query;
  };
  const dbStub: Record<string, any> = {
    chatBindingQueries,
    heartbeatRunQueries,
    transaction: async (callback: (tx: Record<string, any>) => Promise<unknown>) => callback(dbStub),
    select: vi.fn((selection: Record<string, unknown> = {}) => ({
      from: vi.fn((table: Parameters<typeof getTableName>[0]) => {
        const tableName = getTableName(table);
        if (humanInboxFixture && tableName === "issue_approvals") {
          // This disposable human task has no pending approval. A generic
          // selected-ID row would invent one and bypass the real route guard.
          return { innerJoin: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => []) })) })) };
        }
        if (humanInboxFixture && tableName === "company_memberships") {
          return { where: vi.fn((condition: SQL) => ({ limit: vi.fn(async () =>
            new PgDialect().sqlToQuery(condition).params.includes(humanInboxFixture.userId)
              ? [{ id: "inbox-member" }] : []),
          })) };
        }
        if (emptyWakeQueue && getTableName(table) === "agent_wakeup_requests") {
          return buildQuery({}, false, true);
        }
        if (tableName === "issue_thread_interactions") {
          return { where: vi.fn(() => ({ limit: vi.fn(async () => []) })) };
        }
        const heartbeatRunQuery =
          tableName === "heartbeat_runs" &&
          Object.keys(selection).includes("status") &&
          Object.keys(selection).includes("agentId");
        return buildQuery(
          selection,
          tableName === "chat_conversations",
          tableName === "issue_recovery_actions",
          heartbeatRunQuery,
          tableName,
        );
      }),
    })),
    insert: vi.fn(() => ({ values: vi.fn(async () => undefined) })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({ where: vi.fn(async () => undefined) })),
    })),
  };
  return dbStub;
}

async function createApp(
  actor: Record<string, unknown>,
  db?: unknown,
  options: { chatRunRetries?: typeof mockChatRunRetries } = {},
) {
  const routeDb = db ?? createRunContextDb(
    {},
    typeof actor.agentId === "string" ? actor.agentId : ownerAgentId,
    typeof actor.runId === "string" ? actor.runId : ownerRunId,
  );
  mockIssueService.findOpenAncestorCreatedByAgent.mockResolvedValue(null);
  const { errorHandler } = await vi.importActual<typeof import("../middleware/index.js")>(
    "../middleware/index.js",
  );
  const { issueRoutes } = await vi.importActual<typeof import("../routes/issues.js")>(
    "../routes/issues.js",
  );
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", issueRoutes(routeDb as any, mockStorageService as any, options));
  app.use(reportUnexpectedRouteError("issue-agent-mutation-ownership-routes"));
  app.use(errorHandler);
  return app;
}
function peerActor(overrides: Record<string, unknown> = {}) {
  return {
    type: "agent",
    agentId: peerAgentId,
    companyId,
    source: "agent_key",
    runId: "66666666-6666-4666-8666-666666666666",
    ...overrides,
  };
}

function ownerActor() {
  return {
    type: "agent",
    agentId: ownerAgentId,
    companyId,
    source: "agent_key",
    runId: ownerRunId,
  };
}

function boardActor() {
  return {
    type: "board",
    userId: "board-user",
    companyIds: [companyId],
    source: "local_implicit",
    isInstanceAdmin: false,
  };
}

describe("agent issue mutation checkout ownership", () => {
  const routeModules = hoistModuleGraph(registerRouteMocks, async () => {
    const { errorHandler } = await vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js");
    const { issueRoutes, __clearIssueListResponseCacheForTests } = await vi.importActual<typeof import("../routes/issues.js")>("../routes/issues.js");
    return { errorHandler, issueRoutes, __clearIssueListResponseCacheForTests };
  });

  function createApp(
    actor: Record<string, unknown>,
    db?: unknown,
    options: { chatRunRetries?: typeof mockChatRunRetries } = {},
  ) {
    const routeDb = db ?? createRunContextDb(
      {},
      typeof actor.agentId === "string" ? actor.agentId : ownerAgentId,
      typeof actor.runId === "string" ? actor.runId : ownerRunId,
    );
    const { errorHandler, issueRoutes } = routeModules.value;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", issueRoutes(routeDb as any, mockStorageService as any, options));
    app.use(errorHandler);
    return app;
  }

  beforeEach(() => {
    // This block loads the route module graph one time (see
    // hoistModuleGraph above). As a result, the issue-list route keeps its
    // response cache in memory between tests. Clear the cache before each
    // test. This stops one test from reusing a cached response left behind
    // by an earlier test.
    routeModules.value.__clearIssueListResponseCacheForTests();
    vi.clearAllMocks();
    mockIssueTreeControlService.getActivePauseHoldGate.mockReset().mockResolvedValue(null);
    mockChatRunRetries.prepareFailedChatRunRetry.mockReset();
    mockChatRunRetries.processFailedChatRunRetry.mockReset();
    mockRequestTaskRetry.mockReset().mockResolvedValue({ requestId: recoveryActionId, accepted: true, stale: false });
    mockAgentTaskRetryActor.mockReset().mockResolvedValue(null);
    mockGetExperimental.mockReset().mockResolvedValue({ enableAgentChat: true });
    mockAccessService.canUser.mockReset();
    mockAccessService.decide.mockReset();
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed:
        input.action === "tasks:assign" ||
        input.action === "issue:comment" ||
        input.action === "issue:read" ||
        input.action === "issue:mutate" ||
        input.action === "company_scope:read" ||
        input.action === "project:read",
      action: input.action,
      reason:
        input.action === "tasks:assign" ||
          input.action === "issue:comment" ||
          input.action === "issue:read" ||
          input.action === "issue:mutate" ||
          input.action === "company_scope:read" ||
          input.action === "project:read"
          ? "allow_explicit_grant"
          : "deny_missing_grant",
      explanation:
        input.action === "tasks:assign" ||
          input.action === "issue:comment" ||
          input.action === "issue:read" ||
          input.action === "issue:mutate" ||
          input.action === "company_scope:read" ||
          input.action === "project:read"
          ? "Allowed by test default."
          : "Missing permission.",
    }));
    mockAccessService.hasPermission.mockReset();
    mockAgentService.getById.mockReset();
    mockAgentService.list.mockReset();
    mockAgentService.resolveByReference.mockReset();
    mockCompanyService.getById.mockReset();
    mockBudgetService.getInvocationBlock.mockReset();
    mockBudgetService.getInvocationBlock.mockResolvedValue(null);
    mockProjectService.getById.mockReset();
    mockProjectService.getById.mockResolvedValue(null);
    mockEnsurePersonalPrivateProject.mockReset();
    mockIssueService.addComment.mockReset();
    mockIssueService.assertCheckoutOwner.mockReset();
    mockIssueService.checkout.mockReset();
    mockIssueService.create.mockReset();
    mockIssueService.createChild.mockReset();
    mockIssueService.decomposeAcceptedPlan.mockReset();
    mockIssueService.getAttachmentById.mockReset();
    mockIssueService.getByIdentifier.mockReset();
    mockIssueService.getById.mockReset();
    mockIssueService.getByIdForUpdate.mockReset();
    mockIssueService.getComment.mockReset();
    mockIssueService.getDependencyReadiness.mockReset();
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      blockerIssueIds: [],
      isDependencyReady: false,
      unresolvedBlockerCount: 0,
    });
    mockIssueService.getRelationSummaries.mockReset();
    mockIssueService.getWakeableParentAfterChildCompletion.mockReset();
    mockIssueService.list.mockReset();
    mockIssueService.listAttachments.mockReset();
    mockIssueService.listComments.mockReset();
    mockIssueService.listWakeableBlockedDependents.mockReset();
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByComment.mockReset();
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByComment.mockResolvedValue([]);
    mockIssueThreadInteractionService.expireStaleRequestConfirmationsForIssueDocument.mockReset();
    mockIssueThreadInteractionService.expireStaleRequestConfirmationsForIssueDocument.mockResolvedValue([]);
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByHistoricalComments.mockReset();
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByHistoricalComments.mockResolvedValue([]);
    mockIssueThreadInteractionService.listForIssue.mockReset();
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([]);
    mockIssueRecoveryActionService.getActiveForIssue.mockReset();
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(null);
    mockIssueRecoveryActionService.listActiveForIssues.mockReset();
    mockIssueRecoveryActionService.listActiveForIssues.mockResolvedValue(new Map());
    mockIssueRecoveryActionService.resolveActiveForIssue.mockReset();
    mockIssueRecoveryActionService.resolveActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      companyId,
      sourceIssueId: issueId,
      recoveryIssueId: null,
      kind: "issue_graph_liveness",
      status: "resolved",
      ownerType: "agent",
      ownerAgentId,
      ownerUserId: null,
      previousOwnerAgentId: null,
      returnOwnerAgentId: null,
      cause: "issue_graph_liveness",
      fingerprint: "graph-liveness:test",
      evidence: {},
      nextAction: "Restore a live execution path.",
      wakePolicy: null,
      monitorPolicy: null,
      attemptCount: 1,
      maxAttempts: null,
      timeoutAt: null,
      lastAttemptAt: new Date("2026-05-13T18:00:00.000Z"),
      outcome: "restored",
      resolutionNote: "Resolved by recovery owner",
      resolvedAt: new Date("2026-05-13T18:05:00.000Z"),
      createdAt: new Date("2026-05-13T17:55:00.000Z"),
      updatedAt: new Date("2026-05-13T18:05:00.000Z"),
    });
    mockTaskWatchdogService.getActiveForIssue.mockReset();
    mockTaskWatchdogService.getActiveForIssue.mockResolvedValue(null);
    mockTaskWatchdogService.revalidateMutationScope.mockReset();
    mockTaskWatchdogService.revalidateMutationScope.mockResolvedValue({
      allowed: true,
      classification: { state: "stopped", stopFingerprint: "task_watchdog_stop:test" },
    });
    mockTaskWatchdogService.reconcileForIssueAndAncestors.mockReset();
    mockTaskWatchdogService.reconcileForIssueAndAncestors.mockResolvedValue({
      checked: 0,
      triggered: 0,
      skipped: 0,
      watchdogIssueIds: [],
    });
    mockTaskWatchdogService.upsertForIssue.mockReset();
    mockTaskWatchdogService.disableForIssue.mockReset();
    mockTaskWatchdogService.disableForIssue.mockResolvedValue(null);
    mockHeartbeatService.wakeup.mockReset();
    mockHeartbeatService.wakeup.mockResolvedValue(undefined);
    mockHeartbeatService.reportRunActivity.mockReset();
    mockHeartbeatService.reportRunActivity.mockResolvedValue(undefined);
    mockHeartbeatService.getRun.mockReset();
    mockHeartbeatService.getRun.mockResolvedValue(null);
    mockHeartbeatService.getActiveRunForAgent.mockReset();
    mockHeartbeatService.getActiveRunForAgent.mockResolvedValue(null);
    mockHeartbeatService.getRun.mockReset();
    mockHeartbeatService.getRun.mockResolvedValue(null);
    mockHeartbeatService.cancelRun.mockReset();
    mockHeartbeatService.cancelRun.mockResolvedValue(null);
    mockIssueApprovalService.link.mockReset();
    mockIssueApprovalService.unlink.mockReset();
    mockIssueApprovalService.listApprovalsForIssue.mockReset();
    mockIssueApprovalService.listApprovalsForIssue.mockResolvedValue([]);
    mockIssueThreadInteractionService.listForIssue.mockReset();
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([]);
    mockIssueService.remove.mockReset();
    mockIssueService.removeAttachment.mockReset();
    mockIssueService.update.mockReset();
    mockIssueService.findMentionedAgents.mockReset();
    mockLogActivity.mockClear();
    mockObserveCrossIssueInfluence.mockReset();
    mockObserveCrossIssueInfluence.mockResolvedValue(null);
    mockDocumentService.restoreIssueDocumentRevision.mockReset();
    mockDocumentService.upsertIssueDocument.mockReset();
    mockWorkProductService.createForIssue.mockReset();
    mockWorkProductService.latestRunDiffSummary.mockReset();
    mockWorkProductService.latestRunDiffSummary.mockResolvedValue(null);
    mockWorkProductService.resolveCommitDiffSummary.mockReset();
    mockWorkProductService.resolveCommitDiffSummary.mockResolvedValue(null);
    mockExternalObjectService.getIssueSummaries.mockClear();
    mockExternalObjectService.getIssueSummary.mockClear();
    mockExternalObjectService.getProjectSummary.mockClear();
    mockExternalObjectService.listForIssue.mockClear();
    mockExternalObjectService.refreshIssueObjects.mockClear();
    mockExternalObjectService.syncCommentSafely.mockClear();
    mockExternalObjectService.syncDocumentSafely.mockClear();
    mockExternalObjectService.syncIssueSafely.mockClear();
    mockWorkProductService.getById.mockReset();
    mockWorkProductService.remove.mockReset();
    mockWorkProductService.update.mockReset();
    mockStorageService.putFile.mockReset();
    mockStorageService.getObject.mockReset();
    mockStorageService.headObject.mockReset();
    mockStorageService.deleteObject.mockReset();
    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.hasPermission.mockResolvedValue(false);
    mockAgentService.getById.mockImplementation(async (id: string) => {
      if (id === ownerAgentId) return makeAgent(ownerAgentId);
      if (id === peerAgentId) return makeAgent(peerAgentId);
      return null;
    });
    mockAgentService.list.mockResolvedValue([
      makeAgent(ownerAgentId),
      makeAgent(peerAgentId),
    ]);
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: null });
    mockCompanyService.getById.mockResolvedValue({ id: companyId, issuePrefix: "PAP" });
    mockIssueService.getById.mockResolvedValue(makeIssue());
    mockIssueService.getByIdForUpdate.mockImplementation(async () => mockIssueService.getById());
    mockIssueService.getByIdentifier.mockResolvedValue(null);
    mockIssueService.getComment.mockResolvedValue({
      id: "comment-1",
      issueId,
      companyId,
      body: "Mentioned reply context.",
    });
    mockIssueService.list.mockResolvedValue([makeIssue()]);
    mockIssueService.assertCheckoutOwner.mockResolvedValue({ adoptedFromRunId: null });
    mockIssueService.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      ...makeIssue({
        id: "88888888-8888-4888-8888-888888888888",
        status: "todo",
        assigneeAgentId: null,
      }),
      ...input,
      companyId,
    }));
    mockIssueService.createChild.mockImplementation(async (_parentId: string, input: Record<string, unknown>) => ({
      issue: {
        ...makeIssue({
          id: "99999999-9999-4999-8999-999999999999",
          status: "todo",
          parentId: issueId,
          assigneeAgentId: null,
        }),
        ...input,
        companyId,
      },
      parentBlockerAdded: false,
    }));
    mockIssueService.decomposeAcceptedPlan.mockImplementation(async (_sourceIssueId: string, input: Record<string, unknown>) => {
      const children = input.children as Record<string, unknown>[];
      return {
        decomposition: {
          id: "decomposition-1",
          status: "completed",
          childIssueIds: children.map((child) => child.id),
        },
        childIssueIds: children.map((child) => child.id),
        newlyCreatedIssues: children.map((child) => ({
          ...makeIssue({
            id: child.id,
            parentId: issueId,
            status: child.status,
            assigneeAgentId: child.assigneeAgentId ?? null,
          }),
          ...child,
          companyId,
        })),
      };
    });
    mockIssueService.getRelationSummaries.mockResolvedValue({ blockedBy: [], blocks: [] });
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(null);
    mockIssueService.findMentionedAgents.mockResolvedValue([]);
    // The written row carries the stored issue (e.g. its deliveryRequirement),
    // as the real UPDATE ... RETURNING does.
    mockIssueService.update.mockImplementation(async (id: string, patch: Record<string, unknown>) => ({
      ...((await mockIssueService.getById(id)) ?? makeIssue()),
      ...patch,
    }));
    mockIssueService.addComment.mockResolvedValue({
      id: "77777777-7777-4777-8777-777777777777",
      issueId,
      companyId,
      body: "comment",
    });
    mockIssueService.listAttachments.mockResolvedValue([]);
    mockIssueService.listComments.mockResolvedValue([
      {
        id: "comment-1",
        issueId,
        companyId,
        body: "Mentioned reply context.",
      },
    ]);
    mockIssueService.remove.mockResolvedValue(makeIssue({ status: "cancelled" }));
    mockIssueService.getAttachmentById.mockResolvedValue({
      id: "attachment-1",
      issueId,
      companyId,
      objectKey: "issues/attachment-1/report.txt",
      contentType: "text/plain",
      byteSize: 6,
      originalFilename: "report.txt",
    });
    mockIssueService.removeAttachment.mockResolvedValue({
      id: "attachment-1",
      issueId,
      companyId,
      objectKey: "issues/attachment-1/report.txt",
    });
    mockDocumentService.restoreIssueDocumentRevision.mockResolvedValue({
      document: {
        id: "document-1",
        key: "plan",
        title: "Plan",
        format: "markdown",
        latestRevisionId: "revision-2",
        latestRevisionNumber: 2,
        body: "# restored",
      },
    });
    mockDocumentService.upsertIssueDocument.mockResolvedValue({
      created: false,
      document: {
        id: "document-1",
        key: "plan",
        title: "Plan",
        format: "markdown",
        latestRevisionNumber: 2,
      },
    });
    mockWorkProductService.createForIssue.mockResolvedValue({
      id: "product-2",
      issueId,
      companyId,
      type: "artifact",
      provider: "test",
      title: "Artifact",
    });
    mockWorkProductService.getById.mockResolvedValue({
      id: "product-1",
      issueId,
      companyId,
      type: "artifact",
    });
    mockWorkProductService.update.mockResolvedValue({
      id: "product-1",
      issueId,
      companyId,
      type: "artifact",
      title: "Updated",
    });
    mockWorkProductService.remove.mockResolvedValue({
      id: "product-1",
      issueId,
      companyId,
      type: "artifact",
    });
    mockStorageService.putFile.mockResolvedValue({
      provider: "local_disk",
      objectKey: "issues/upload.txt",
      contentType: "text/plain",
      byteSize: 6,
      sha256: "sha256",
      originalFilename: "upload.txt",
    });
    mockStorageService.getObject.mockResolvedValue({
      stream: Readable.from(Buffer.from("report")),
      contentLength: 6,
    });
    mockStorageService.deleteObject.mockResolvedValue(undefined);
  });

  it("denies company-wide issue list routes for task bridge keys", async () => {
    const app = await createApp(peerActor({
      keyId: "99999999-9999-4999-8999-999999999999",
      keyScope: {
        kind: "task_bridge",
        parentIssueId: issueId,
      },
    }));

    const res = await request(app).get(`/api/companies/${companyId}/issues`);

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("Task bridge keys cannot use company-wide issue list APIs");
    expect(mockIssueService.list).not.toHaveBeenCalled();
  });

  it("uses the company-scope fast path on the issue list route", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => {
      if (input.action === "company_scope:read") {
        return {
          allowed: true,
          action: input.action,
          reason: "allow_explicit_grant",
          explanation: "Allowed by test company scope.",
        };
      }
      if (input.action === "issue:read") {
        throw new Error("issue:read should not be evaluated for company-scope readers");
      }
      return {
        allowed: true,
        action: input.action,
        reason: "allow_test_default",
        explanation: "Allowed by test default.",
      };
    });

    const app = await createApp(boardActor());
    const res = await request(app).get(`/api/companies/${companyId}/issues`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([expect.objectContaining({ id: issueId })]);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "company_scope:read",
      resource: { type: "company", companyId },
    }));
    expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({
      action: "issue:read",
    }));
  });

  it("admits ordinary Retry only for a board actor with task mutation permission", async () => {
    const body = { idempotencyKey: recoveryActionId, observedRunId: ownerRunId };
    const deniedAgent = await request(createApp(peerActor())).post(`/api/issues/${issueId}/retry`).send(body);
    expect(deniedAgent.status, JSON.stringify(deniedAgent.body)).toBe(403);
    expect(mockRequestTaskRetry).not.toHaveBeenCalled();
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action !== "issue:mutate", action: input.action, reason: "test_gate", explanation: "Task is read-only.",
    }));
    const deniedReader = await request(createApp(boardActor())).post(`/api/issues/${issueId}/retry`).send(body);
    expect(deniedReader.status).toBe(403);
    expect(mockRequestTaskRetry).not.toHaveBeenCalled();
    mockAccessService.decide.mockResolvedValue({ allowed: true, reason: "allow_test", explanation: "Allowed." });
    const accepted = await request(createApp(boardActor())).post(`/api/issues/${issueId}/retry`).send(body);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    expect(mockRequestTaskRetry).toHaveBeenCalledWith(expect.objectContaining({
      companyId, issueId, actorId: "board-user", actorSource: "local_implicit", ...body,
    }));
  });

  it("keeps a granted agent's own write boundary on Retry", async () => {
    mockAgentTaskRetryActor.mockResolvedValue({ ...boardActor(), source: "board_key",
      memberships: [{ companyId, membershipRole: "owner", status: "active" }] });
    mockAccessService.decide.mockImplementation(async (input: { action: string; actor: { type: string } }) =>
      input.actor.type === "agent" && input.action === "issue:mutate"
        ? { allowed: false, action: input.action, reason: "deny_low_trust_boundary", explanation: "Issue is outside this low-trust boundary." }
        : { allowed: true, action: input.action, reason: "allow_test", explanation: "Allowed." });
    const body = { idempotencyKey: recoveryActionId, observedRunId: ownerRunId };

    const denied = await request(createApp(peerActor())).post(`/api/issues/${issueId}/retry`).send(body);

    expect(denied.status, JSON.stringify(denied.body)).toBe(403);
    expect(mockRequestTaskRetry).not.toHaveBeenCalled();
  });

  it("rejects client-selected workspace strategy and certifications on ordinary Retry", async () => {
    const response = await request(createApp(boardActor())).post(`/api/issues/${issueId}/retry`).send({
      idempotencyKey: recoveryActionId, observedRunId: ownerRunId,
      forceFreshSession: true, workspaceRepairEvidence: { verified: true },
    });
    expect(response.status).toBe(400);
    expect(mockRequestTaskRetry).not.toHaveBeenCalled();
  });

  it.each([
    { owner: "another-user", status: 403 },
    { owner: "board-user", status: 202 },
  ])("gates Agent Chat task Retry by owner ($owner)", async ({ owner, status }) => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      conversationAgentId: ownerAgentId, conversationUserId: owner,
    }));
    const response = await request(createApp(boardActor())).post(`/api/issues/${issueId}/retry`).send({
      idempotencyKey: recoveryActionId, observedRunId: ownerRunId,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    expect(mockRequestTaskRetry).toHaveBeenCalledTimes(status === 202 ? 1 : 0);
  });

  it.each([
    ["patch", (app: express.Express) => request(app).patch(`/api/issues/${issueId}`).send({ title: "Blocked" })],
    ["delete", (app: express.Express) => request(app).delete(`/api/issues/${issueId}`)],
    [
      "document upsert",
      (app: express.Express) =>
        request(app).put(`/api/issues/${issueId}/documents/plan`).send({ format: "markdown", body: "# blocked" }),
    ],
    ["work product update", (app: express.Express) => request(app).patch("/api/work-products/product-1").send({ title: "Blocked" })],
    [
      "low-trust promotion",
      (app: express.Express) =>
        request(app).post(`/api/issues/${issueId}/low-trust/promotions`).send({
          sourceArtifactKind: "comment",
          sourceArtifactId: recoveryActionId,
          title: "Promoted artifact",
          summary: "Sanitized output",
        }),
    ],
    [
      "attachment upload",
      (app: express.Express) =>
        request(app)
          .post(`/api/companies/${companyId}/issues/${issueId}/attachments`)
          .attach("file", Buffer.from("report"), { filename: "report.txt", contentType: "text/plain" }),
    ],
    ["attachment delete", (app: express.Express) => request(app).delete("/api/attachments/attachment-1")],
  ])("rejects peer agent %s on another agent's active checkout", async (_name, sendRequest) => {
    const res = await sendRequest(await createApp(peerActor()));

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    // Plan §6: the run lock names the boundary and routes to the open channel.
    expect(res.body.details.code).toBe("issue_write_assignee_run_lock");
    expect(res.body.details.boundary).toBe("Run checkout lock");
    expect(res.body.error).toContain("Who can act:");
    expect(res.body.error).toContain("Comment instead");
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled();
    expect(mockWorkProductService.createForIssue).not.toHaveBeenCalled();
    expect(mockWorkProductService.update).not.toHaveBeenCalled();
    expect(mockStorageService.putFile).not.toHaveBeenCalled();
    expect(mockStorageService.deleteObject).not.toHaveBeenCalled();
  });

  it("allows mentioned peer agents to post comments without ownership of an active checkout", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:comment" || input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:comment" ? "allow_issue_mention_grant" : "deny_missing_grant",
      explanation:
        input.action === "issue:comment"
          ? "Allowed by a mention-scoped issue comment grant."
          : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "I can respond here." });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      issueId,
      "I can respond here.",
      expect.any(Object),
      expect.any(Object),
      expect.any(Object),
    );
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("keeps visible peer comments agent-class even when authorType tries to smuggle user wake privilege", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read" || input.action === "issue:comment",
      action: input.action,
      reason: input.action === "issue:comment" ? "allow_visible_issue_write" : "allow_explicit_grant",
      explanation: "Allowed by the shared visible-issue write rule.",
    }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "I was not mentioned.", authorType: "user" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      issueId,
      "I was not mentioned.",
      expect.any(Object),
      expect.any(Object),
      expect.any(Object),
    );
    await vi.waitFor(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      ownerAgentId,
      expect.objectContaining({
        reason: "issue_commented",
        requestedByActorType: "agent",
        requestedByActorId: peerAgentId,
      }),
    ));
  });

  it("keeps default-open peer comments on closed issues inert", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "done", assigneeAgentId: ownerAgentId }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:comment" || input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:comment" ? "allow_visible_issue_write" : "allow_company_agent",
      explanation: "Allowed by the shared visible-issue write rule.",
    }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "Closed issue context only." });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("rejects peer agents from listing comments when issue read is outside their boundary", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Issue is outside this low-trust boundary.",
    }));

    const res = await request(await createApp(peerActor()))
      .get(`/api/issues/${issueId}/comments`);

    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe("Issue not found");
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:read" }));
  });

  it("rejects peer agents from listing interactions when issue read is outside their boundary", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Issue is outside this low-trust boundary.",
    }));

    const res = await request(await createApp(peerActor()))
      .get(`/api/issues/${issueId}/interactions`);

    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe("Issue not found");
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:read" }));
    expect(mockIssueThreadInteractionService.listForIssue).not.toHaveBeenCalled();
  });

  it("allows mentioned peer agents to list comments through an issue read grant", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:read" ? "allow_issue_mention_grant" : "deny_missing_grant",
      explanation:
        input.action === "issue:read"
          ? "Allowed by a mention-scoped issue comment grant."
          : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .get(`/api/issues/${issueId}/comments`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([
      expect.objectContaining({
        id: "comment-1",
        body: "Mentioned reply context.",
      }),
    ]);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:read" }));
    expect(mockIssueService.listComments).toHaveBeenCalledWith(issueId, {
      companyId,
      afterCommentId: null,
      order: "desc",
      limit: null,
    });
  });

  it("rejects peer agents from reading a specific comment when issue read is outside their boundary", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_low_trust_boundary",
      explanation: "Issue is outside this low-trust boundary.",
    }));

    const res = await request(await createApp(peerActor()))
      .get(`/api/issues/${issueId}/comments/comment-1`);

    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe("Issue not found");
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:read" }));
    expect(mockIssueService.getComment).not.toHaveBeenCalled();
  });

  it("denies visible issue field updates for peer agents (fork policy)", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "todo", assigneeAgentId: ownerAgentId }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:comment" || input.action === "issue:mutate" || input.action === "issue:read",
      action: input.action,
      reason:
        input.action === "issue:comment"
          ? "allow_issue_mention_grant"
          : input.action === "issue:mutate"
            ? "allow_explicit_grant"
            : "deny_missing_grant",
      explanation:
        input.action === "issue:comment"
          ? "Allowed by a mention-scoped issue comment grant."
          : input.action === "issue:mutate"
            ? "Allowed by test boundary default."
            : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "done",
        comment: "Closed at Tier 2 (live): peer visible-write path exercised.",
      });

    // Fork policy: ALLOW_DEFAULT_OPEN_VISIBLE_ISSUE_WRITE = false. Upstream's
    // default-open rule (#10804) lets a peer agent write an idle issue's visible
    // fields; this fork keeps the issue its assignee's, so the same request is
    // refused. Inverted rather than deleted so the divergence stays guarded.
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("keeps true issue mutations denied for mentioned peer agents", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "todo", assigneeAgentId: ownerAgentId }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      // Upstream private tasks check issue:read before any mutation; a mentioned
      // peer can read the issue, so the fork's ownership refusal is what answers.
      allowed: input.action === "issue:comment" || input.action === "issue:mutate" || input.action === "issue:read",
      action: input.action,
      reason:
        input.action === "issue:comment"
          ? "allow_issue_mention_grant"
          : input.action === "issue:mutate"
            ? "allow_explicit_grant"
            : "deny_missing_grant",
      explanation:
        input.action === "issue:comment"
          ? "Allowed by a mention-scoped issue comment grant."
          : input.action === "issue:mutate"
            ? "Allowed by test boundary default."
            : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "done",
        comment: "Closed at Tier 2 (live): peer visible-write path exercised.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  describe("active execution-stage participant verdict (SUP-21863)", () => {
    const verdictStageId = "3f2d1c0b-9a8b-4c7d-8e6f-1a2b3c4d5e6f";
    const secondApprovalStageId = "6a7b8c9d-0e1f-4022-8222-3c4d5e6f7a8b";
    const thirdAgentId = "0f0e0d0c-0b0a-4004-8004-0f0e0d0c0b0a";
    const verdictParticipant = { id: "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b", type: "agent", agentId: peerAgentId };

    function makeArmedReviewIssue(
      overrides: Record<string, unknown> = {},
      stateOverrides: Record<string, unknown> = {},
    ) {
      return makeIssue({
        status: "in_review",
        assigneeAgentId: ownerAgentId,
        executionPolicy: {
          mode: "normal",
          stages: [
            {
              id: verdictStageId,
              type: "review",
              approvalsNeeded: 1,
              participants: [verdictParticipant],
            },
          ],
          returnAssigneeAgentId: ownerAgentId,
        },
        executionState: {
          status: "pending",
          currentStageId: verdictStageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: verdictParticipant,
          returnAssignee: { type: "agent", agentId: ownerAgentId },
          deliveryAuthor: { type: "agent", agentId: ownerAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
          ...stateOverrides,
        },
        ...overrides,
      });
    }

    function makeArmedApprovalIssue(
      overrides: Record<string, unknown> = {},
      stateOverrides: Record<string, unknown> = {},
    ) {
      return makeIssue({
        status: "in_review",
        assigneeAgentId: ownerAgentId,
        executionPolicy: {
          mode: "normal",
          stages: [
            {
              id: verdictStageId,
              type: "approval",
              approvalsNeeded: 1,
              participants: [verdictParticipant],
            },
            {
              id: secondApprovalStageId,
              type: "approval",
              approvalsNeeded: 1,
              participants: [
                { id: "7b8c9d0e-1f2a-4033-8333-4d5e6f7a8b9c", type: "agent", agentId: thirdAgentId },
              ],
            },
          ],
          returnAssigneeAgentId: ownerAgentId,
        },
        executionState: {
          status: "pending",
          currentStageId: verdictStageId,
          currentStageIndex: 0,
          currentStageType: "approval",
          currentParticipant: verdictParticipant,
          returnAssignee: { type: "agent", agentId: ownerAgentId },
          deliveryAuthor: { type: "agent", agentId: ownerAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
          ...stateOverrides,
        },
        ...overrides,
      });
    }

    it("lets the armed stage's active participant submit its verdict while the assignee stays the delivery owner", async () => {
      mockIssueService.getById.mockResolvedValue(makeArmedReviewIssue());

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Changes requested: the guard is too narrow here." });

      // Without SUP-21863 the boundary grant path reaches
      // assertAgentIssueMutationAllowed, which rejects the reviewer as a
      // non-assignee before the execution-policy engine can validate the
      // verdict.
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({
          status: "in_progress",
          assigneeAgentId: ownerAgentId,
        }),
        expect.anything(),
      );
    });

    it("lets the active participant submit its verdict even when issue mutation is outside its boundary", async () => {
      mockIssueService.getById.mockResolvedValue(makeArmedReviewIssue());
      // Live SUP-21246 shape: the reviewer only holds a read grant, so
      // decideIssueAccess(issue:mutate) would deny with issue_write_no_grant.
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action === "issue:read",
        action: input.action,
        reason: input.action === "issue:read" ? "allow_issue_mention_grant" : "deny_missing_grant",
        explanation:
          input.action === "issue:read"
            ? "Allowed by a mention-scoped issue comment grant."
            : "Missing permission.",
      }));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Changes requested: boundary-denied reviewer verdict." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({
          status: "in_progress",
          assigneeAgentId: ownerAgentId,
        }),
        expect.anything(),
      );
    });

    it("keeps third-party agents denied even for a verdict-shaped body", async () => {
      mockIssueService.getById.mockResolvedValue(makeArmedReviewIssue());
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action === "issue:read",
        action: input.action,
        reason: input.action === "issue:read" ? "allow_issue_mention_grant" : "deny_missing_grant",
        explanation: "Read grant only.",
      }));

      const res = await request(await createApp(peerActor({ agentId: thirdAgentId })))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Third-party verdict attempt." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details.code).toBe("issue_write_no_grant");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("keeps a policy-restricted actor denied even for an exact active verdict", async () => {
      // SUP-21915: the deferral exists only for the missing-grant shape. A
      // policy-restricted actor class must keep its full denial even when it
      // is the armed stage's current participant.
      mockIssueService.getById.mockResolvedValue(makeArmedReviewIssue());
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action !== "issue:mutate",
        action: input.action,
        reason:
          input.action === "issue:mutate" ? "deny_policy_restricted" : "allow_explicit_grant",
        explanation:
          input.action === "issue:mutate"
            ? "Actor class is policy-restricted."
            : "Allowed by test default.",
      }));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Verdict from a policy-restricted participant." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details.code).toBe("issue_write_actor_class_excluded");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("keeps a low-trust boundary actor denied even for an exact active verdict", async () => {
      // SUP-21915: same as policy-restricted — the low-trust boundary is an
      // actor-class wall the verdict deferral must not tunnel through.
      mockIssueService.getById.mockResolvedValue(makeArmedReviewIssue());
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action !== "issue:mutate",
        action: input.action,
        reason:
          input.action === "issue:mutate" ? "deny_low_trust_boundary" : "allow_explicit_grant",
        explanation:
          input.action === "issue:mutate"
            ? "Actor is inside a low-trust boundary."
            : "Allowed by test default.",
      }));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Verdict from a low-trust participant." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details.code).toBe("issue_write_actor_class_excluded");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("keeps a responsible-user coded denial enforced even for an exact active verdict", async () => {
      // SUP-21915: `deny_missing_grant` alone is not enough — a decision that
      // carries a responsible-user denial code names a harder ceiling, so the
      // deferral must not fire and the coded denial copy must answer.
      mockIssueService.getById.mockResolvedValue(makeArmedReviewIssue());
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action !== "issue:mutate",
        action: input.action,
        reason: input.action === "issue:mutate" ? "deny_missing_grant" : "allow_explicit_grant",
        ...(input.action === "issue:mutate"
          ? { code: "RESPONSIBLE_USER_UNAUTHORIZED" as const }
          : {}),
        explanation:
          input.action === "issue:mutate"
            ? "Responsible-user ceiling denial."
            : "Allowed by test default.",
      }));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Verdict from a ceiling-denied participant." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details.code).toBe("issue_write_responsible_user_ceiling");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("keeps ordinary field mutations denied for the active participant", async () => {
      mockIssueService.getById.mockResolvedValue(makeArmedReviewIssue());

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ title: "Participant field hijack" });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("keeps comment-only writes denied for the active participant", async () => {
      mockIssueService.getById.mockResolvedValue(makeArmedReviewIssue());

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ comment: "Comment-only write through the verdict deferral." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("refuses a comment-only PATCH from an agent holding comment access without mutate access", async () => {
      // Fork closed default (deliberate non-adoption of upstream's
      // comment-only gate): a comment-only PATCH takes the same issue:mutate
      // boundary as every other write, so comment access alone is refused.
      mockIssueService.getById.mockResolvedValue(makeIssue());
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action !== "issue:mutate",
        action: input.action,
        reason: input.action === "issue:mutate" ? "deny_missing_grant" : "allow_explicit_grant",
        explanation: input.action === "issue:mutate" ? "No mutate grant." : "Allowed by test grant.",
      }));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ comment: "Comment-only write from a comment-only agent." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({
        action: "issue:comment",
      }));
    });

    it("rejects verdict bodies that smuggle a reassignment alongside the verdict", async () => {
      mockIssueService.getById.mockResolvedValue(makeArmedReviewIssue());

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Verdict plus assignee change.", assigneeAgentId: thirdAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("denies the participant when the pending state points at a stage missing from the policy", async () => {
      mockIssueService.getById.mockResolvedValue(
        makeArmedReviewIssue({}, { currentStageId: "4d3c2b1a-0f1e-4d2c-9b8a-7f6e5d4c3b2a" }),
      );

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Verdict against a stale stage reference." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("denies the participant when the execution state is no longer pending", async () => {
      mockIssueService.getById.mockResolvedValue(
        makeArmedReviewIssue({}, { status: "changes_requested" }),
      );

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Verdict after the stage already recorded changes_requested." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("keeps the verdict deferral working when workspace-pair healing rewrites the body (stored agent_default pair)", async () => {
      // Round-2 review finding 1: healAgentDefaultProjectWorkspacePair writes
      // `body.projectWorkspaceId = null` onto a verdict-only body when the
      // stored issue carries the agent_default + projectWorkspaceId pair. The
      // predicate must inspect the ORIGINAL body, or the injected key makes
      // the verdict-only shape check fail and locks the lawful participant out.
      mockIssueService.getById.mockResolvedValue(
        makeArmedReviewIssue({
          projectWorkspaceId: "8a9b0c1d-2e3f-4044-8444-5a6b7c8d9e0f",
          executionWorkspacePreference: "agent_default",
        }),
      );

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Changes requested on an agent_default-provisioned card." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_progress" }),
        expect.anything(),
      );
    });

    it("denies a stale currentParticipant that the current policy stage no longer lists as a participant", async () => {
      // Round-2 review finding 2: the participant slot alone must not bypass
      // ownership — the actor must still be an agent participant of the stage
      // in the CURRENT policy revision.
      mockIssueService.getById.mockResolvedValue(
        makeArmedReviewIssue({
          executionPolicy: {
            mode: "normal",
            stages: [
              {
                id: verdictStageId,
                type: "review",
                approvalsNeeded: 1,
                participants: [
                  { id: "9c0d1e2f-3a4b-4055-8555-6b7c8d9e0f1a", type: "agent", agentId: thirdAgentId },
                ],
              },
            ],
            returnAssigneeAgentId: ownerAgentId,
          },
        }),
      );

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Verdict from a participant the policy no longer lists." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Agent cannot mutate another agent's issue");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("records the deferred verdict authorization path on the issue update and comment activity", async () => {
      // Round-2 review finding 3: both the issue-update and the comment
      // authorization metadata must name the deferred verdict path.
      mockIssueService.getById.mockResolvedValue(makeArmedReviewIssue());

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "todo", comment: "Changes requested with an audit trail." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.updated",
          details: expect.objectContaining({
            authorizationReason: "allow_active_stage_participant_verdict",
            authorizationPath: "active_stage_participant_verdict",
          }),
        }),
      );
      // The comment's durable authorization metadata is passed to addComment:
      // the verdict comment must be authored under the deferred allow reason,
      // not the boundary's deny reason (the participant holds no generic
      // write grant).
      expect(mockIssueService.addComment).toHaveBeenCalledWith(
        issueId,
        expect.stringContaining("Changes requested with an audit trail."),
        expect.objectContaining({ agentId: peerAgentId }),
        expect.objectContaining({ authorizationReason: "allow_active_stage_participant_verdict" }),
        expect.anything(),
      );
    });

    it("lets the active participant approve a non-final approval stage, re-pending the next stage", async () => {
      mockIssueService.getById.mockResolvedValue(makeArmedApprovalIssue());

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", comment: "Approved: safe to advance to the second approval." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({
          status: "in_review",
          executionState: expect.objectContaining({
            currentStageId: secondApprovalStageId,
            lastDecisionOutcome: "approved",
          }),
        }),
        expect.anything(),
      );
    });

    it("lets the active participant close the card with the final approval verdict, including comment and doneTier", async () => {
      mockIssueService.getById.mockResolvedValue(
        makeArmedApprovalIssue({
          // record_only: the final-approval close skips the repository
          // delivery preflight (this harness has no repo context).
          deliveryRequirement: "record_only",
          executionPolicy: {
            mode: "normal",
            stages: [
              {
                id: verdictStageId,
                type: "approval",
                approvalsNeeded: 1,
                participants: [verdictParticipant],
              },
            ],
            returnAssigneeAgentId: ownerAgentId,
          },
        }),
      );

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({
          status: "done",
          comment: "Approved: closing the delivery.",
          doneTier: {
            tier: "tier2",
            probeEvidence:
              "probe `curl -sf http://127.0.0.1:8787/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: locally built carrier head returned ok",
          },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const updateCall = mockIssueService.update.mock.calls.at(-1);
      expect(updateCall?.[0]).toBe(issueId);
      expect(updateCall?.[1]).toMatchObject({
        status: "done",
        executionState: {
          status: "completed",
          lastDecisionOutcome: "approved",
          currentStageId: null,
          completedStageIds: [verdictStageId],
        },
      });
      const addCommentCall = mockIssueService.addComment.mock.calls.at(-1);
      expect(addCommentCall?.[0]).toBe(issueId);
      // The structured doneTier is rendered into the verdict comment.
      expect(addCommentCall?.[1]).toEqual(
        expect.stringMatching(
          /Approved: closing the delivery\.[\s\S]*Closed at Tier 2 \(live\): .+healthz/,
        ),
      );
      expect(addCommentCall?.[2]).toMatchObject({ agentId: peerAgentId });
    });
  });

  it("keeps summary-only PATCH under issue:mutate rather than the upstream comment grant", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:comment" || input.action === "issue:read",
      action: input.action,
      reason:
        input.action === "issue:comment"
          ? "allow_issue_mention_grant"
          : "deny_missing_grant",
      explanation:
        input.action === "issue:comment"
          ? "Allowed by a mention-scoped issue comment grant."
          : "Missing issue:mutate permission.",
    }));

    const app = await createApp(peerActor());
    const commentRes = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ summary: "Status note via summary alias." });

    expect(commentRes.status, JSON.stringify(commentRes.body)).toBe(403);
    expect(mockIssueService.addComment).not.toHaveBeenCalled();

    const mutateRes = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ summary: "Also changing status", status: "done" });
    expect(mutateRes.status, JSON.stringify(mutateRes.body)).toBe(403);
  });

  it("denies cross-company agents before comment authorization is evaluated", async () => {
    const res = await request(await createApp(peerActor({ companyId: "99999999-9999-4999-8999-999999999999" })))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "Wrong company." });

    // Cross-tenant requests return 404 (not 403) so the response is
    // indistinguishable from a nonexistent issue — no existence oracle.
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe("Issue not found");
    expect(mockAccessService.decide).not.toHaveBeenCalledWith(expect.objectContaining({ action: "issue:comment" }));
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("rejects the checked-out owner without a run id on attachment upload (401)", async () => {
    // Regression: an agent-authenticated client (e.g. the CLI's attachment:upload)
    // that fails to send X-Paperclip-Run-Id must be rejected — mutating your own
    // in-progress checkout requires proving run ownership.
    const app = await createApp({
      type: "agent",
      agentId: ownerAgentId,
      companyId,
      source: "agent_key",
      // intentionally no runId
    });

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues/${issueId}/attachments`)
      .attach("file", Buffer.from("report"), { filename: "report.html", contentType: "text/html" });

    expect(res.status, JSON.stringify(res.body)).toBe(401);
    expect(res.body.error).toBe("Agent run id required");
    expect(mockStorageService.putFile).not.toHaveBeenCalled();
  });

  it("falls back to the issue's own checkoutRunId when the agent carries no run id", async () => {
    // SUP-12232: an external pull agent that opened its own work session holds a
    // running self_declared run but does not replay the run id on every request.
    // The fallback now resolves via the issue's own checkoutRunId rather than an
    // agent-scoped query, so it is immune to concurrent sessions on other issues.
    mockIssueService.getById.mockResolvedValue(makeIssue({ checkoutRunId: ownerRunId }));
    mockHeartbeatService.getRun.mockResolvedValue({
      id: ownerRunId,
      companyId,
      agentId: ownerAgentId,
      status: "running",
      invocationSource: "self_declared",
      contextSnapshot: { issueId, wakeReason: "self_declared" },
    });

    const app = await createApp({
      type: "agent",
      agentId: ownerAgentId,
      companyId,
      source: "agent_key",
      // intentionally no runId — the self-declared run supplies it
    });

    const res = await request(app).patch(`/api/issues/${issueId}`).send({ title: "Updated" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.assertCheckoutOwner).toHaveBeenCalledWith(issueId, ownerAgentId, ownerRunId);
    expect(mockIssueService.update).toHaveBeenCalled();
  });

  it("still requires a run id when the checkoutRunId points to a run owned by a different agent", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ checkoutRunId: ownerRunId }));
    mockHeartbeatService.getRun.mockResolvedValue({
      id: ownerRunId,
      companyId,
      agentId: "different-agent-id",
      status: "running",
      invocationSource: "self_declared",
      contextSnapshot: { issueId, wakeReason: "self_declared" },
    });

    const app = await createApp({
      type: "agent",
      agentId: ownerAgentId,
      companyId,
      source: "agent_key",
    });

    const res = await request(app).patch(`/api/issues/${issueId}`).send({ title: "Updated" });

    expect(res.status, JSON.stringify(res.body)).toBe(401);
    expect(res.body.error).toBe("Agent run id required");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("still requires a run id when the agent's running run was dispatched rather than self-declared", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ checkoutRunId: ownerRunId }));
    mockHeartbeatService.getRun.mockResolvedValue({
      id: ownerRunId,
      companyId,
      agentId: ownerAgentId,
      status: "running",
      invocationSource: "scheduled",
      contextSnapshot: { issueId },
    });

    const app = await createApp({
      type: "agent",
      agentId: ownerAgentId,
      companyId,
      source: "agent_key",
    });

    const res = await request(app).patch(`/api/issues/${issueId}`).send({ title: "Updated" });

    expect(res.status, JSON.stringify(res.body)).toBe(401);
    expect(res.body.error).toBe("Agent run id required");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows the issue creator to update a document without general issue mutation access", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      assigneeAgentId: ownerAgentId,
      createdByAgentId: peerAgentId,
      status: "todo",
    }));
    mockAccessService.decide.mockImplementation(async (input: { action: string; scope?: Record<string, unknown> | null }) => ({
      allowed: input.action === "issue:read" || input.action === "company_scope:read" ||
        (input.action === "issue:mutate" && input.scope?.issueDocumentWrite === true),
      action: input.action,
      reason: input.action === "issue:mutate" && input.scope?.issueDocumentWrite === true
        ? "allow_creator"
        : "deny_missing_grant",
      explanation: "Document creator test boundary.",
    }));

    const app = await createApp(peerActor());
    const res = await request(app)
      .put(`/api/issues/${issueId}/documents/plan`)
      .send({ format: "markdown", body: "# created" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockDocumentService.upsertIssueDocument).toHaveBeenCalled();
  });

  it("allows the issue creator to restore a document revision", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      assigneeAgentId: ownerAgentId,
      createdByAgentId: peerAgentId,
      status: "todo",
    }));
    mockAccessService.decide.mockImplementation(async (input: { action: string; scope?: Record<string, unknown> | null }) => ({
      allowed: input.action === "issue:read" || input.action === "company_scope:read" ||
        (input.action === "issue:mutate" && input.scope?.issueDocumentWrite === true),
      action: input.action,
      reason: input.action === "issue:mutate" && input.scope?.issueDocumentWrite === true
        ? "allow_creator"
        : "deny_missing_grant",
      explanation: "Document creator test boundary.",
    }));

    const app = await createApp(peerActor());
    const res = await request(app)
      .post(`/api/issues/${issueId}/documents/plan/revisions/revision-1/restore`)
      .send({});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockDocumentService.restoreIssueDocumentRevision).toHaveBeenCalled();
  });

  it("keeps document writes denied for an agent that did not create the issue", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      assigneeAgentId: ownerAgentId,
      createdByAgentId: "another-agent-id",
      status: "todo",
    }));
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read" || input.action === "company_scope:read",
      action: input.action,
      reason: "deny_missing_grant",
      explanation: "Document creator test boundary.",
    }));

    const app = await createApp(peerActor());
    const upsertRes = await request(app)
      .put(`/api/issues/${issueId}/documents/plan`)
      .send({ format: "markdown", body: "# denied" });
    const restoreRes = await request(app)
      .post(`/api/issues/${issueId}/documents/plan/revisions/revision-1/restore`)
      .send({});

    expect(upsertRes.status).toBe(403);
    expect(upsertRes.body.details.code).toBe("issue_write_no_grant");
    expect(restoreRes.status).toBe(403);
    expect(restoreRes.body.details.code).toBe("issue_write_no_grant");
    expect(mockDocumentService.upsertIssueDocument).not.toHaveBeenCalled();
    expect(mockDocumentService.restoreIssueDocumentRevision).not.toHaveBeenCalled();
  });

  it("keeps general issue mutation denied for the issue creator", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      assigneeAgentId: ownerAgentId,
      createdByAgentId: peerAgentId,
      status: "todo",
    }));
    mockAccessService.decide.mockImplementation(async (input: { action: string; scope?: Record<string, unknown> | null }) => ({
      allowed: input.action === "issue:read" || input.action === "company_scope:read" ||
        (input.action === "issue:mutate" && input.scope?.issueDocumentWrite === true),
      action: input.action,
      reason: "deny_missing_grant",
      explanation: "General issue mutation denied.",
    }));

    const app = await createApp(peerActor());
    const res = await request(app).patch(`/api/issues/${issueId}`).send({ title: "Nope" });

    expect(res.status).toBe(403);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows the checked-out owner with the matching run id to patch and update documents", async () => {
    const app = await createApp(ownerActor());

    await request(app).patch(`/api/issues/${issueId}`).send({ title: "Updated" }).expect(200);
    await request(app)
      .put(`/api/issues/${issueId}/documents/plan`)
      .send({ format: "markdown", body: "# updated" })
      .expect(200);

    expect(mockIssueService.assertCheckoutOwner).toHaveBeenCalledWith(issueId, ownerAgentId, ownerRunId);
    expect(mockIssueService.update).toHaveBeenCalled();
    expect(mockDocumentService.upsertIssueDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        issueId,
        key: "plan",
        createdByAgentId: ownerAgentId,
        createdByRunId: ownerRunId,
        lockedDocumentStrategy: "create_new_document",
      }),
    );
  });

  it("adds the authenticated run diff summary to PR work products", async () => {
    mockWorkProductService.latestRunDiffSummary.mockResolvedValue({
      additions: 17,
      deletions: 5,
      changedFiles: 3,
    });
    const app = await createApp(ownerActor());

    await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "pull_request",
      provider: "github",
      title: "PR 42",
      url: "https://github.com/paperclipai/paperclip/pull/42",
      metadata: { repo: "paperclipai/paperclip", number: 42 },
    }).expect(201);

    expect(mockWorkProductService.latestRunDiffSummary).toHaveBeenCalledWith(ownerRunId);
    expect(mockWorkProductService.createForIssue).toHaveBeenCalledWith(
      issueId,
      companyId,
      expect.objectContaining({
        createdByRunId: ownerRunId,
        metadata: expect.objectContaining({
          additions: 17,
          deletions: 5,
          changedFiles: 3,
        }),
      }),
      ownerAgentId,
    );
  });

  it("stamps the creating board user as the work product link author (SUP-25804)", async () => {
    const app = await createApp(boardActor());

    await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "pull_request",
      provider: "github",
      title: "PR 42",
      url: "https://github.com/paperclipai/paperclip/pull/42",
      metadata: { repo: "paperclipai/paperclip", number: 42 },
    }).expect(201);

    expect(mockWorkProductService.createForIssue).toHaveBeenCalledWith(
      issueId,
      companyId,
      expect.objectContaining({
        authorType: "user",
        authorUserId: "board-user",
        authorAgentId: null,
      }),
      null,
    );
  });

  it("stamps the creating agent as the work product link author (SUP-25804)", async () => {
    const app = await createApp(ownerActor());

    await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "pull_request",
      provider: "github",
      title: "PR 42",
      url: "https://github.com/paperclipai/paperclip/pull/42",
      metadata: { repo: "paperclipai/paperclip", number: 42 },
    }).expect(201);

    expect(mockWorkProductService.createForIssue).toHaveBeenCalledWith(
      issueId,
      companyId,
      expect.objectContaining({
        authorType: "agent",
        authorUserId: null,
        authorAgentId: ownerAgentId,
      }),
      ownerAgentId,
    );
  });

  it.each(["post", "patch"] as const)("attributes a run's work product %s through a board credential to the run's agent (SUP-25804)", async (method) => {
    const app = await createApp({ ...boardActor(), runId: ownerRunId });
    const link = { url: "https://github.com/paperclipai/paperclip/pull/42" };
    const runAuthor = { authorType: "agent", authorUserId: null, authorAgentId: ownerAgentId };

    if (method === "post") {
      await request(app).post(`/api/issues/${issueId}/work-products`)
        .send({ type: "pull_request", provider: "github", title: "PR 42", ...link }).expect(201);
      expect(mockWorkProductService.createForIssue).toHaveBeenCalledWith(issueId, companyId, expect.objectContaining(runAuthor), null);
    } else {
      await request(app).patch("/api/work-products/product-1").send(link).expect(200);
      expect(mockWorkProductService.update).toHaveBeenCalledWith("product-1", link, runAuthor);
    }
  });

  it("passes the patching agent as the writer of a repointed work product link (SUP-25804)", async () => {
    const app = await createApp(ownerActor());

    await request(app)
      .patch("/api/work-products/product-1")
      .send({ url: "https://github.com/paperclipai/paperclip/pull/99", authorType: "user" })
      .expect(200);

    expect(mockWorkProductService.update).toHaveBeenCalledWith(
      "product-1",
      { url: "https://github.com/paperclipai/paperclip/pull/99" },
      { authorType: "agent", authorUserId: null, authorAgentId: ownerAgentId },
    );
  });

  it("falls back to GitHub commit stats when the authenticated run has no diff event", async () => {
    mockWorkProductService.resolveCommitDiffSummary.mockResolvedValue({
      additions: 11,
      deletions: 3,
      changedFiles: 2,
    });
    const app = await createApp(ownerActor());

    await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "commit",
      provider: "github",
      title: "Commit 9c12ae7",
      url: "https://github.com/paperclipai/paperclip/commit/9c12ae7b41e5",
      metadata: { repo: "paperclipai/paperclip", sha: "9c12ae7b41e5" },
    }).expect(201);

    expect(mockWorkProductService.resolveCommitDiffSummary).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({ type: "commit", provider: "github" }),
    );
    expect(mockWorkProductService.createForIssue).toHaveBeenCalledWith(
      issueId,
      companyId,
      expect.objectContaining({
        metadata: expect.objectContaining({ additions: 11, deletions: 3, changedFiles: 2 }),
      }),
      ownerAgentId,
    );
  });

  it("rejects agent-created work products with a forged run id", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "artifact",
      provider: "test",
      title: "Artifact",
      createdByRunId: "66666666-6666-4666-8666-666666666666",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("createdByRunId must match the authenticated agent run");
    expect(mockWorkProductService.createForIssue).not.toHaveBeenCalled();
  });

  it("rejects work product updates with a forged agent run id", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app).patch("/api/work-products/product-1").send({
      createdByRunId: "66666666-6666-4666-8666-666666666666",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("createdByRunId must match the authenticated agent run");
    expect(mockWorkProductService.update).not.toHaveBeenCalled();
  });

  it("rejects board-created work products with a foreign-company run id", async () => {
    const app = await createApp(
      boardActor(),
      createRunContextDb({}, [{
        id: "66666666-6666-4666-8666-666666666666",
        companyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        agentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        agentCompanyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        contextSnapshot: {},
      }]),
    );

    const res = await request(app).post(`/api/issues/${issueId}/work-products`).send({
      type: "artifact",
      provider: "test",
      title: "Artifact",
      createdByRunId: "66666666-6666-4666-8666-666666666666",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("createdByRunId is not valid for this company");
    expect(mockWorkProductService.createForIssue).not.toHaveBeenCalled();
  });

  it.each([
    [
      "work product create",
      (app: express.Express) =>
        request(app).post(`/api/issues/${issueId}/work-products`).send({
          type: "artifact",
          provider: "test",
          title: "Artifact",
        }),
      "Status-only recovery runs cannot update issue documents",
    ],
    [
      "work product update",
      (app: express.Express) => request(app).patch("/api/work-products/product-1").send({ title: "Blocked" }),
      "Status-only recovery runs cannot update issue documents",
    ],
    [
      "work product delete",
      (app: express.Express) => request(app).delete("/api/work-products/product-1"),
      "Status-only recovery runs cannot update issue documents",
    ],
    [
      "low-trust promotion",
      (app: express.Express) =>
        request(app).post(`/api/issues/${issueId}/low-trust/promotions`).send({
          sourceArtifactKind: "comment",
          sourceArtifactId: recoveryActionId,
          title: "Promoted artifact",
          summary: "Sanitized output",
        }),
      "Status-only recovery runs cannot update issue documents",
    ],
    [
      "attachment upload",
      (app: express.Express) =>
        request(app)
          .post(`/api/companies/${companyId}/issues/${issueId}/attachments`)
          .attach("file", Buffer.from("report"), { filename: "report.txt", contentType: "text/plain" }),
      "Status-only recovery runs cannot update issue documents",
    ],
    [
      "attachment delete",
      (app: express.Express) => request(app).delete("/api/attachments/attachment-1"),
      "Status-only recovery runs cannot update issue documents",
    ],
    [
      "issue approval link",
      (app: express.Express) =>
        request(app).post(`/api/issues/${issueId}/approvals`).send({
          approvalId: "88888888-8888-4888-8888-888888888888",
        }),
      "Status-only recovery runs cannot create or modify approvals",
    ],
    [
      "issue approval unlink",
      (app: express.Express) =>
        request(app).delete(`/api/issues/${issueId}/approvals/88888888-8888-4888-8888-888888888888`),
      "Status-only recovery runs cannot create or modify approvals",
    ],
  ])("blocks status-only recovery runs from %s", async (_name, sendRequest, expectedError) => {
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        recoveryIntent: "status_only",
        allowDeliverableWork: false,
        allowDocumentUpdates: false,
        resumeRequiresNormalModel: true,
      }),
    );

    const res = await sendRequest(app);

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain(expectedError);
    expect(mockIssueService.assertCheckoutOwner).toHaveBeenCalledWith(issueId, ownerAgentId, ownerRunId);
    expect(mockWorkProductService.createForIssue).not.toHaveBeenCalled();
    expect(mockWorkProductService.update).not.toHaveBeenCalled();
    expect(mockWorkProductService.remove).not.toHaveBeenCalled();
    expect(mockStorageService.putFile).not.toHaveBeenCalled();
    expect(mockStorageService.deleteObject).not.toHaveBeenCalled();
    expect(mockIssueService.removeAttachment).not.toHaveBeenCalled();
    expect(mockIssueApprovalService.link).not.toHaveBeenCalled();
    expect(mockIssueApprovalService.unlink).not.toHaveBeenCalled();
  });

  it("defaults agent-created root follow-up issues to inherit the current run workspace", async () => {
    mockProjectService.getById.mockResolvedValue({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", companyId, visibility: "open",
    } as never);
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        issueId,
        executionWorkspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    );

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Follow-up in same worktree",
        projectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        title: "Follow-up in same worktree",
        inheritExecutionWorkspaceFromIssueId: issueId,
      }),
    );
  });

  it("still inherits the run workspace when reuse_existing names no workspace id", async () => {
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        issueId,
        executionWorkspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    );

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Reuse the current worktree",
        executionWorkspacePreference: "reuse_existing",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        title: "Reuse the current worktree",
        executionWorkspacePreference: "reuse_existing",
        inheritExecutionWorkspaceFromIssueId: issueId,
      }),
    );
  });

  it("does not hand on a workspace the running issue only borrowed", async () => {
    // SUP-11260: the run is a guest in another issue's worktree. Passing that
    // worktree to every issue it creates is how one workspace accumulated 31
    // unrelated issues over eight days, and how two agents ended up editing one
    // working tree — where an observed `git reset` destroyed a sibling's commit.
    const app = await createApp(
      ownerActor(),
      createRunContextDb(
        { issueId, executionWorkspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        ownerAgentId,
        ownerRunId,
        [],
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      ),
    );

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Follow-up from a borrowed worktree" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.not.objectContaining({
        inheritExecutionWorkspaceFromIssueId: expect.anything(),
      }),
    );
  });

  it("drops a bare reuse_existing when the borrowed workspace is withheld", async () => {
    // Declining the inheritance must not turn into a 422. `reuse_existing` with no
    // id is a request to continue somewhere; once that is refused there is nothing
    // for the preference to name, and a fresh workspace is the honest answer.
    const app = await createApp(
      ownerActor(),
      createRunContextDb(
        { issueId, executionWorkspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        ownerAgentId,
        ownerRunId,
        [],
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      ),
    );

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Reuse a worktree the run does not own",
        executionWorkspacePreference: "reuse_existing",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [, createArgs] = mockIssueService.create.mock.calls.at(-1) ?? [];
    expect(createArgs).toMatchObject({ title: "Reuse a worktree the run does not own" });
    expect((createArgs as Record<string, unknown>).executionWorkspacePreference).toBeUndefined();
    expect((createArgs as Record<string, unknown>).inheritExecutionWorkspaceFromIssueId).toBeUndefined();
  });

  it("does not hand on a run workspace whose owning workspace row is gone", async () => {
    const app = await createApp(
      ownerActor(),
      createRunContextDb(
        { issueId, executionWorkspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        ownerAgentId,
        ownerRunId,
        [],
        null,
      ),
    );

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Follow-up with no resolvable workspace owner" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.not.objectContaining({
        inheritExecutionWorkspaceFromIssueId: expect.anything(),
      }),
    );
  });

  it("suppresses the assignment wake when a live creator self-assigns a root issue", async () => {
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: makeAgent(ownerAgentId) });
    const app = await createApp(ownerActor());

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Self-assigned root", assigneeAgentId: ownerAgentId });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", []],
    ["non-running", [{ id: ownerRunId, companyId, agentId: ownerAgentId, status: "succeeded" }]],
    ["different agent", [{ id: ownerRunId, companyId, agentId: peerAgentId, status: "running" }]],
  ])("does not suppress the assignment wake when the creator run is %s", async (_caseName, runRows) => {
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: makeAgent(ownerAgentId) });
    const app = await createApp(
      ownerActor(),
      createRunContextDb({}, runRows),
    );

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Self-assigned root without a live matching run", assigneeAgentId: ownerAgentId });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1);
  });

  it("suppresses the assignment wake when a live creator self-assigns a child issue", async () => {
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: makeAgent(ownerAgentId) });
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "todo", assigneeAgentId: ownerAgentId }));
    const app = await createApp(ownerActor());

    const res = await request(app)
      .post(`/api/issues/${issueId}/children`)
      .send({ title: "Self-assigned child", assigneeAgentId: ownerAgentId });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("suppresses assignment wakes for live creator self-assigned accepted-plan children", async () => {
    mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: makeAgent(ownerAgentId) });
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "todo", assigneeAgentId: ownerAgentId }));
    const app = await createApp(ownerActor());

    const res = await request(app)
      .post(`/api/issues/${issueId}/accepted-plan-decompositions`)
      .send({
        acceptedPlanRevisionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        children: [{ title: "Self-assigned plan child", assigneeAgentId: ownerAgentId }],
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("authorizes child creation through the parent read path", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "todo", assigneeAgentId: ownerAgentId }));

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/children`)
      .send({ title: "Peer-created child" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "issue:read",
      resource: expect.objectContaining({ issueId }),
    }));
    expect(mockIssueService.createChild).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({ title: "Peer-created child" }),
    );
  });

  it("preserves explicit workspace choices on agent-created root issues", async () => {
    const app = await createApp(
      ownerActor(),
      createRunContextDb({
        issueId,
        executionWorkspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    );

    const explicitExecutionWorkspaceId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Explicit different workspace",
        executionWorkspaceId: explicitExecutionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        title: "Explicit different workspace",
        executionWorkspaceId: explicitExecutionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      }),
    );
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.not.objectContaining({
        inheritExecutionWorkspaceFromIssueId: issueId,
      }),
    );
  });

  it("rejects agent-created issues that supply responsibleUserId", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Spoof responsible user",
        responsibleUserId: "spoofed-user",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toContain("responsibleUserId");
    expect(mockIssueService.create).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        actorType: "agent",
        actorId: ownerAgentId,
        action: "issue.attribution_spoof_rejected",
        entityType: "company",
        details: expect.objectContaining({
          surface: "issues.create",
          field: "responsibleUserId",
          requestedValue: "spoofed-user",
        }),
      }),
    );
  });

  it("strips agent-supplied createdByUserId and derives attribution from the authenticated actor", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Spoof creator",
        createdByUserId: "spoofed-user",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        title: "Spoof creator",
        createdByAgentId: ownerAgentId,
        createdByUserId: null,
        actorRunId: ownerRunId,
      }),
    );
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.not.objectContaining({
        createdByUserId: "spoofed-user",
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        actorType: "agent",
        actorId: ownerAgentId,
        action: "issue.attribution_spoof_stripped",
        details: expect.objectContaining({
          surface: "issues.create",
          field: "createdByUserId",
          requestedValue: "spoofed-user",
        }),
      }),
    );
  });

  it("allows board-created issues to pass explicit responsibleUserId as trusted attribution", async () => {
    const app = await createApp(boardActor());

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Board-owned work",
        responsibleUserId: "responsible-board-user",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.create).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({
        title: "Board-owned work",
        responsibleUserId: "responsible-board-user",
        createdByUserId: "board-user",
        trustExplicitResponsibleUserId: true,
      }),
    );
  });

  it("rejects agent-created child issues that supply responsibleUserId", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app)
      .post(`/api/issues/${issueId}/children`)
      .send({
        title: "Spoof child responsible user",
        responsibleUserId: "spoofed-user",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(mockIssueService.createChild).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        action: "issue.attribution_spoof_rejected",
        entityType: "issue",
        entityId: issueId,
        details: expect.objectContaining({
          surface: "issues.children.create",
          field: "responsibleUserId",
        }),
      }),
    );
  });

  it("rejects accepted-plan child creation when an agent child body supplies responsibleUserId", async () => {
    const app = await createApp(ownerActor());

    const res = await request(app)
      .post(`/api/issues/${issueId}/accepted-plan-decompositions`)
      .send({
        acceptedPlanRevisionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        children: [
          {
            title: "Spoof plan child responsible user",
            responsibleUserId: "spoofed-user",
          },
        ],
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(mockIssueService.decomposeAcceptedPlan).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId,
        action: "issue.attribution_spoof_rejected",
        entityType: "issue",
        entityId: issueId,
        details: expect.objectContaining({
          surface: "issues.accepted_plan_decomposition",
          field: "responsibleUserId",
        }),
      }),
    );
  });

  it("passes board actorUserId on issue assignment and checkout, but omits it for agent checkout", async () => {
    const unassignedIssue = makeIssue({
      assigneeAgentId: null,
      assigneeUserId: null,
      status: "todo",
      responsibleUserId: "original-creator",
    });
    mockAgentService.resolveByReference.mockResolvedValue({
      ambiguous: false,
      agent: makeAgent(ownerAgentId),
    });
    mockIssueService.getById.mockResolvedValue(unassignedIssue);
    mockIssueService.update.mockResolvedValue({
      ...unassignedIssue,
      assigneeAgentId: ownerAgentId,
      responsibleUserId: "board-user",
      changes: {
        assigneeAgentId: { from: null, to: ownerAgentId },
        responsibleUserId: { from: "original-creator", to: "board-user" },
      },
    });
    mockIssueService.checkout.mockResolvedValue({
      ...unassignedIssue,
      assigneeAgentId: ownerAgentId,
      status: "in_progress",
      responsibleUserId: "board-user",
      checkoutChanges: {
        responsibleUserId: { from: "original-creator", to: "board-user" },
      },
    });

    const boardApp = await createApp(boardActor());
    await request(boardApp)
      .patch(`/api/issues/${issueId}`)
      .send({ assigneeAgentId: ownerAgentId })
      .expect(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        assigneeAgentId: ownerAgentId,
        actorUserId: "board-user",
        actorAgentId: null,
      }),
      expect.anything(),
    );
    expect(mockIssueService.update.mock.calls.at(-1)?.[1]?.workflowControlledAssignment).toBeUndefined();

    const boardCheckoutRes = await request(boardApp)
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: ownerAgentId, expectedStatuses: ["todo"] })
      .expect(200);
    expect(boardCheckoutRes.body).not.toHaveProperty("checkoutChanges");
    expect(mockIssueService.checkout).toHaveBeenCalledWith(
      issueId,
      ownerAgentId,
      ["todo"],
      null,
      { actorUserId: "board-user", enforceExecutionPolicySeatRules: true },
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.checked_out",
        entityId: issueId,
        details: expect.objectContaining({
          agentId: ownerAgentId,
          status: "in_progress",
          responsibleUserId: "board-user",
          changes: {
            responsibleUserId: { from: "original-creator", to: "board-user" },
          },
          _previous: {
            status: "todo",
            responsibleUserId: "original-creator",
          },
        }),
      }),
    );

    mockLogActivity.mockClear();
    mockIssueService.checkout.mockResolvedValueOnce({
      ...unassignedIssue,
      assigneeAgentId: ownerAgentId,
      status: "in_progress",
      responsibleUserId: "other-board-user",
    });
    await request(boardApp)
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: ownerAgentId, expectedStatuses: ["todo", "in_progress"] })
      .expect(200);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.checked_out",
        entityId: issueId,
        details: {
          agentId: ownerAgentId,
          status: "in_progress",
          _previous: { status: "todo" },
        },
      }),
    );

    mockLogActivity.mockClear();
    mockIssueService.checkout.mockResolvedValueOnce({
      ...unassignedIssue,
      assigneeAgentId: ownerAgentId,
      status: "in_progress",
      responsibleUserId: "original-creator",
    });
    const agentApp = await createApp(ownerActor());
    await request(agentApp)
      .post(`/api/issues/${issueId}/checkout`)
      .send({ agentId: ownerAgentId, expectedStatuses: ["todo"] })
      .expect(200);
    expect(mockIssueService.checkout).toHaveBeenLastCalledWith(
      issueId,
      ownerAgentId,
      ["todo"],
      ownerRunId,
      { enforceExecutionPolicySeatRules: true },
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.checked_out",
        entityId: issueId,
        details: {
          agentId: ownerAgentId,
          status: "in_progress",
          _previous: { status: "todo" },
        },
      }),
    );
  });

  it("keeps the original responsible user's personal project when a private patch triggers a workflow-controlled assignment", async () => {
    const stageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const personalProjectId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const workflowIssue = makeIssue({
      projectId: null,
      assigneeAgentId: null,
      assigneeUserId: null,
      status: "in_review",
      responsibleUserId: "original-creator",
      executionState: { status: "completed", currentStageId: null, currentParticipant: null, completedStageIds: [stageId] },
      executionPolicy: {
        mode: "normal",
        commentRequired: false,
        stages: [
          {
            id: stageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [
              { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaf", type: "agent", agentId: peerAgentId, userId: null },
              { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", type: "agent", agentId: thirdAgentId, userId: null },
            ],
          },
        ],
      },
    });
    mockAgentService.resolveByReference.mockResolvedValue({
      ambiguous: false,
      agent: makeAgent(ownerAgentId),
    });
    mockIssueService.getById.mockResolvedValue(workflowIssue);
    mockEnsurePersonalPrivateProject.mockResolvedValue({
      id: personalProjectId,
      companyId,
    });
    mockProjectService.getById.mockResolvedValue({
      id: personalProjectId,
      companyId,
      visibility: "private",
    });
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...workflowIssue,
      ...patch,
    }));

    const boardApp = await createApp(boardActor());
    const res = await request(boardApp)
      .patch(`/api/issues/${issueId}`)
      .send({ visibility: "private", status: "done" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockEnsurePersonalPrivateProject).toHaveBeenCalledWith(
      expect.anything(),
      companyId,
      "original-creator",
    );
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        projectId: personalProjectId,
        workflowControlledAssignment: true,
        expectedPersonalProjectResponsibleUserId: "original-creator",
      }),
      expect.anything(),
    );
  });

  it("forwards workflowControlledAssignment when recovery resolution enters an agent review stage", async () => {
    const stageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const blockedIssue = makeIssue({
      status: "blocked",
      assigneeAgentId: null,
      assigneeUserId: null,
      responsibleUserId: "original-creator",
      executionState: { status: "pending", currentStageId: stageId, currentParticipant: { type: "agent", agentId: peerAgentId } },
      executionPolicy: {
        mode: "normal",
        commentRequired: false,
        stages: [
          {
            id: stageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [
              { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaf", type: "agent", agentId: peerAgentId, userId: null },
              { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", type: "agent", agentId: ownerAgentId, userId: null },
            ],
          },
        ],
      },
    });
    mockIssueService.getById.mockResolvedValue(blockedIssue);
    mockIssueService.getByIdForUpdate.mockResolvedValue(blockedIssue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...blockedIssue,
      ...patch,
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      status: "active",
      ownerType: "board",
      ownerAgentId: null,
      returnOwnerAgentId: null,
      evidence: {},
    });

    const res = await request(await createApp(boardActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "in_review" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        status: "in_review",
        assigneeAgentId: peerAgentId,
        workflowControlledAssignment: true,
      }),
      expect.anything(),
      expect.anything(),
    );
  });

  it("rejects retired issue assignee profile overrides", async () => {
    const app = await createApp(boardActor());

    await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ assigneeAdapterOverrides: { modelProfile: "cheap" } })
      .expect(400);

    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("preserves committed issue updates, comments, documents, and work product writes when recovery revalidation fails", async () => {
    const app = await createApp(ownerActor());

    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValueOnce(new Error("revalidation read failed"));
    await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Updated after commit" })
      .expect(200);

    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValueOnce(new Error("revalidation read failed"));
    await request(app)
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "progress update" })
      .expect(201);

    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValueOnce(new Error("revalidation read failed"));
    await request(app)
      .put(`/api/issues/${issueId}/documents/plan`)
      .send({ format: "markdown", body: "# updated" })
      .expect(200);

    mockIssueRecoveryActionService.getActiveForIssue.mockRejectedValueOnce(new Error("revalidation read failed"));
    await request(app)
      .patch("/api/work-products/product-1")
      .send({ title: "Updated product" })
      .expect(200);

    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({ title: "Updated after commit" }),
    );
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      issueId,
      "progress update",
      expect.any(Object),
      expect.any(Object),
      expect.any(Object),
    );
    expect(mockDocumentService.upsertIssueDocument).toHaveBeenCalled();
    expect(mockWorkProductService.update).toHaveBeenCalledWith("product-1", { title: "Updated product" }, expect.any(Object));
  });

  it("preserves board mutations on active checkouts", async () => {
    const app = await createApp(boardActor());

    await request(app).patch(`/api/issues/${issueId}`).send({ title: "Task update" }).expect(200);
    await request(app)
      .put(`/api/issues/${issueId}/documents/plan`)
      .send({ format: "markdown", body: "# board" })
      .expect(200);

    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).toHaveBeenCalled();
    expect(mockDocumentService.upsertIssueDocument).toHaveBeenCalled();
  });

  it("allows agents with the active-checkout management grant to mutate active checkouts", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:mutate" || input.action === "tasks:manage_active_checkouts" || input.action === "issue:read",
      action: input.action,
      reason:
        input.action === "issue:mutate" || input.action === "tasks:manage_active_checkouts"
          ? "allow_explicit_grant"
          : "deny_missing_grant",
      explanation:
        input.action === "tasks:manage_active_checkouts"
          ? "Allowed by checkout management grant."
          : input.action === "issue:mutate"
            ? "Allowed by test boundary default."
            : "Missing permission.",
    }));

    const res = await request(await createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ title: "Managed update" });

    expect(res.status).toBe(200);
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).toHaveBeenCalled();
  });

  it.each([
    ["todo", "patch", (app: express.Express) => request(app).patch(`/api/issues/${issueId}`).send({ title: "Todo update" })],
    ["blocked", "patch", (app: express.Express) => request(app).patch(`/api/issues/${issueId}`).send({ title: "Blocked update" })],
  ])("denies peer agent %s issue %s updates outside active checkout ownership (fork policy)", async (status, _kind, sendRequest) => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: status as "todo" | "blocked", assigneeAgentId: ownerAgentId }));

    const res = await sendRequest(await createApp(peerActor()));

    // Fork policy: ALLOW_DEFAULT_OPEN_VISIBLE_ISSUE_WRITE = false. Clearing the
    // active-checkout lock is not enough here -- an idle issue still belongs to
    // its assignee, so a peer agent's patch is refused rather than applied.
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  describe("ancestor escape hatch field restrictions", () => {
    function ancestorActor() {
      return {
        type: "agent",
        agentId: peerAgentId,
        companyId,
        source: "agent_key",
        runId: "66666666-6666-4666-8666-666666666666",
      };
    }

    beforeEach(() => {
      // The base authorization boundary denies issue:mutate for the ancestor
      // (they are not the assignee), but isManagerOf returns true, so the
      // inline ancestor escape hatch in the PATCH handler applies.
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed:
          input.action === "tasks:assign" ||
          input.action === "issue:comment" ||
          input.action === "issue:read" ||
          input.action === "company_scope:read",
        action: input.action,
        reason:
          input.action === "tasks:assign" ||
            input.action === "issue:comment" ||
            input.action === "issue:read" ||
            input.action === "company_scope:read"
            ? "allow_explicit_grant"
            : "deny_missing_grant",
        explanation: "Ancestor test boundary default.",
      }));
      mockAccessService.isManagerOf.mockResolvedValue(true);
      mockAgentService.getById.mockImplementation(async (id: string) => ({
        id,
        companyId,
        name: `Agent ${id}`,
      }));
      mockAgentService.resolveByReference.mockImplementation(async (_companyId: string, raw: string) => ({
        agent: { id: raw, companyId, name: `Agent ${raw}`, status: "active" },
        ambiguous: false,
      }));
      mockIssueService.getById.mockResolvedValue(
        makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId }),
      );
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId }),
        ...patch,
      }));
    });

    it.each([
      ["assigneeAgentId", { assigneeAgentId: peerAgentId }],
      ["status", { status: "blocked" }],
      ["blockedByIssueIds", { blockedByIssueIds: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"] }],
    ])("allows ancestor escape hatch to set %s", async (_field, patch) => {
      const res = await request(await createApp(ancestorActor()))
        .patch(`/api/issues/${issueId}`)
        .send(patch);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      // SUP-23801: an assignee change persists on the transactional path and
      // passes the tx handle as a third argument; other escape-hatch fields
      // keep the two-argument non-transactional call.
      const updateCall = mockIssueService.update.mock.calls.at(-1);
      expect(updateCall?.[0]).toBe(issueId);
      expect(updateCall?.[1]).toEqual(expect.objectContaining(patch));
    });

    it("records escape_hatch_manager_chain in the issue.updated activity when the ancestor escape hatch applies", async () => {
      const res = await request(await createApp(ancestorActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "blocked" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.updated",
          entityType: "issue",
          details: expect.objectContaining({
            authorizationPath: "escape_hatch_manager_chain",
          }),
        }),
      );
    });

    it.each([
      ["title", { title: "Spoofed title" }],
      ["description", { description: "Spoofed description" }],
      ["reviewRequest", { reviewRequest: { instructions: "Approve this" } }],
      ["reopen", { reopen: true }],
      ["resume", { resume: true }],
      ["comment", { comment: "Ancestor comment" }],
      // Upstream #12683 removed model profiles, so `modelProfile` now fails the strict
      // overrides schema (400) before the escape-hatch check; use a key the schema accepts.
      ["assigneeAdapterOverrides", { assigneeAdapterOverrides: { useProjectWorkspace: true } }],
    ])("rejects ancestor escape hatch from setting %s", async (_field, patch) => {
      const res = await request(await createApp(ancestorActor()))
        .patch(`/api/issues/${issueId}`)
        .send(patch);

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      // Board ruling 2026-10-02 (F1 server half): the prefix is byte-identical
      // (agent doctrine quotes it); the seat label and a pointer to the owning
      // doctrine section follow it.
      expect(
        res.body.error.startsWith(
          "Ancestor escape hatch only permits assigneeAgentId, status, blockedByIssueIds, and execution-workspace provisioning corrections. ",
        ),
      ).toBe(true);
      expect(res.body.details.forbiddenFields).toContain(_field);
      expect(res.body.details.callerSeat).toBe("ancestor-hatch");
      expect(res.body.details.nextAction).toBe(
        "Your seat: ancestor-hatch. This is a seat-authority refusal: see control-plane-403.md §7 for the next step.",
      );
      expect(res.body.error.endsWith(` ${res.body.details.nextAction}`)).toBe(true);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("on a card with a live stage, gives the hatch caller the same seat label and pointer (control-plane-403.md §7 owns the live-stage case)", async () => {
      const stageId = "77777777-7777-4777-8777-777777777777";
      mockIssueService.getById.mockResolvedValue(
        makeIssue({
          status: "in_review",
          assigneeAgentId: ownerAgentId,
          executionState: {
            status: "pending",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "approval",
            currentParticipant: { type: "agent", agentId: ownerAgentId, userId: null },
            returnAssignee: null,
            completedStageIds: [],
            skippedStageIds: [],
          },
        }),
      );
      const res = await request(await createApp(ancestorActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", comment: "Approved." });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details.forbiddenFields).toEqual(["comment"]);
      expect(res.body.details.callerSeat).toBe("ancestor-hatch");
      expect(res.body.details.nextAction).toBe(
        "Your seat: ancestor-hatch. This is a seat-authority refusal: see control-plane-403.md §7 for the next step.",
      );
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("rejects ancestor escape hatch from approving a stage via reviewRequest", async () => {
      const res = await request(await createApp(ancestorActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ reviewRequest: { instructions: "Please approve" } });

      expect(res.status).toBe(403);
      expect(
        res.body.error.startsWith(
          "Ancestor escape hatch only permits assigneeAgentId, status, blockedByIssueIds, and execution-workspace provisioning corrections",
        ),
      ).toBe(true);
      expect(res.body.details.forbiddenFields).toContain("reviewRequest");
      expect(res.body.details.callerSeat).toBe("ancestor-hatch");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });
  });

  describe("authorized in-place execution-workspace re-provision (SUP-15543)", () => {
    const parentIssueId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const pinnedWorkspaceId = "99999999-9999-4999-8999-999999999999";
    const reprovisionCloseScope = {
      companyId,
      actor: {
        actorType: "agent",
        actorId: peerAgentId,
        agentId: peerAgentId,
        runId: "66666666-6666-4666-8666-666666666666",
        actorSource: "agent_key",
        agentApiKeyId: null,
        boardApiKeyId: null,
      },
    };

    // The marker proves the route drains the SAME array it hands the close
    // service: the mock pushes it into the received queue, and the route's
    // post-commit drain is the only path that can publish it. A route that
    // hands the service a throwaway array strands the marker, so no event
    // arrives.
    const routeQueueMarker: ActivityPublication = {
      companyId,
      payload: {
        issueId,
        actorType: "agent",
        actorId: peerAgentId,
        action: "issue.execution_workspace_detached",
        entityType: "issue",
        entityId: pinnedWorkspaceId,
        agentId: peerAgentId,
        runId: "66666666-6666-4666-8666-666666666666",
        boardApiKeyId: null,
        responsibleUserId: null,
        details: { marker: "reprovision-route-queue" },
      },
      pluginEvent: null,
    };

    function armCloseWithMarkerPublication(outcome: string) {
      let captured: Array<unknown> | null = null;
      mockExecutionWorkspaceService.closePinnedWorkspaceForReprovision.mockImplementation(
        async (_id: string, scope: { postCommitPublications?: Array<unknown> }) => {
          captured = scope.postCommitPublications ?? null;
          scope.postCommitPublications?.push(routeQueueMarker);
          return { outcome, workspace: null };
        },
      );
      return () => captured;
    }

    function markerDetachEvents(received: Array<Record<string, unknown>>) {
      return received.filter(
        (payload) => payload.action === "issue.execution_workspace_detached"
          && payload.entityId === pinnedWorkspaceId,
      );
    }

    function ancestorActor() {
      return {
        type: "agent",
        agentId: peerAgentId,
        companyId,
        source: "agent_key",
        runId: "66666666-6666-4666-8666-666666666666",
      };
    }

    // SUP-15526 shape: a child card parented to P, reusing P's shared carrier
    // (pinned to pinnedWorkspaceId, sourceIssueId = P). The card is not mid-run.
    function pinnedCard(overrides: Record<string, unknown> = {}) {
      return makeIssue({
        status: "in_progress",
        assigneeAgentId: ownerAgentId,
        executionRunId: null,
        parentId: parentIssueId,
        executionWorkspaceId: pinnedWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
        executionWorkspaceSettings: { mode: "isolated_workspace" },
        ...overrides,
      });
    }

    beforeEach(() => {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed:
          input.action === "tasks:assign" ||
          input.action === "issue:comment" ||
          input.action === "issue:read" ||
          input.action === "company_scope:read",
        action: input.action,
        reason:
          input.action === "tasks:assign" ||
          input.action === "issue:comment" ||
          input.action === "issue:read" ||
          input.action === "company_scope:read"
            ? "allow_explicit_grant"
            : "deny_missing_grant",
        explanation: "Re-provision test boundary default.",
      }));
      mockAccessService.isManagerOf.mockResolvedValue(true);
      mockAgentService.getById.mockImplementation(async (id: string) => ({
        id,
        companyId,
        name: `Agent ${id}`,
      }));
      mockAgentService.resolveByReference.mockImplementation(async (_companyId: string, raw: string) => ({
        agent: { id: raw, companyId, name: `Agent ${raw}`, status: "active" },
        ambiguous: false,
      }));
      mockIssueService.getById.mockResolvedValue(pinnedCard());
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...pinnedCard(),
        ...patch,
      }));
      // The pinned carrier is a live shared carrier, not a closed/isolated row, so
      // the reopen path is not triggered — only the re-provision close fires.
      mockExecutionWorkspaceService.getStoredById.mockResolvedValue({
        id: pinnedWorkspaceId,
        companyId,
        mode: "shared_workspace",
        status: "active",
        sourceIssueId: parentIssueId,
      });
      mockExecutionWorkspaceService.closePinnedWorkspaceForReprovision.mockResolvedValue({
        outcome: "archived",
        workspace: null,
      });
    });

    it("lets an ancestor correct the card's provisioning inputs, clear the pointer, and close the pinned row", async () => {
      const getQueue = armCloseWithMarkerPublication("archived");
      const received: Array<Record<string, unknown>> = [];
      const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
        if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
      });
      try {
        const res = await request(await createApp(ancestorActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ parentId: null, executionWorkspacePreference: "isolated_workspace" });

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(mockIssueService.update).toHaveBeenCalledWith(
          issueId,
          expect.objectContaining({
            parentId: null,
            executionWorkspacePreference: "isolated_workspace",
            executionWorkspaceId: null,
          }),
          expect.anything(),
        );
        expect(mockExecutionWorkspaceService.closePinnedWorkspaceForReprovision).toHaveBeenCalledWith(
          pinnedWorkspaceId,
          { ...reprovisionCloseScope, postCommitPublications: getQueue() },
          expect.anything(),
        );
        // The route drained the same queue the service filled: the marker the
        // mock pushed into the received array arrives as a live event.
        expect(markerDetachEvents(received)).toEqual([routeQueueMarker.payload]);
      } finally {
        unsubscribe();
      }
    });

    it("rejects a re-provision while the card holds a running execution run (409)", async () => {
      mockIssueService.getById.mockResolvedValue(
        pinnedCard({ executionRunId: "88888888-8888-4888-8888-888888888888" }),
      );
      // A started run actually holds the issue (it leased an environment and a
      // process is live), so it must still block the re-provision.
      mockHeartbeatService.getRun.mockResolvedValue({
        id: "88888888-8888-4888-8888-888888888888",
        status: "running",
        startedAt: new Date(),
      });
      const res = await request(await createApp(ancestorActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ parentId: null, executionWorkspacePreference: "isolated_workspace" });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("issue_workspace_reprovision_run_active");
      expect(res.body.details.executionRunStatus).toBe("running");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockExecutionWorkspaceService.closePinnedWorkspaceForReprovision).not.toHaveBeenCalled();
    });

    it("lets an ancestor re-provision a card pinned to a workspace whose executionRunId is an unstarted scheduled_retry run (SUP-16051)", async () => {
      // SUP-16046 observed failure: a card deferred by workspace contention sits in
      // `scheduled_retry` — it never leased an environment and no process started —
      // yet still carries an executionRunId. That run must NOT block the correction;
      // the card leaves its pinned carrier and is re-provisioned.
      mockIssueService.getById.mockResolvedValue(
        pinnedCard({ executionRunId: "88888888-8888-4888-8888-888888888888" }),
      );
      mockHeartbeatService.getRun.mockResolvedValue({
        id: "88888888-8888-4888-8888-888888888888",
        status: "scheduled_retry",
        startedAt: null,
      });
      const getQueue = armCloseWithMarkerPublication("archived");
      const received: Array<Record<string, unknown>> = [];
      const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
        if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
      });
      try {
        const res = await request(await createApp(ancestorActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ parentId: null, executionWorkspacePreference: "isolated_workspace" });

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(mockIssueService.update).toHaveBeenCalledWith(
          issueId,
          expect.objectContaining({
            parentId: null,
            executionWorkspacePreference: "isolated_workspace",
            executionWorkspaceId: null,
          }),
          expect.anything(),
        );
        expect(mockExecutionWorkspaceService.closePinnedWorkspaceForReprovision).toHaveBeenCalledWith(
          pinnedWorkspaceId,
          { ...reprovisionCloseScope, postCommitPublications: getQueue() },
          expect.anything(),
        );
        expect(markerDetachEvents(received)).toEqual([routeQueueMarker.payload]);
      } finally {
        unsubscribe();
      }
    });

    it("still 403s when a correction field is mixed with a forbidden substance field", async () => {
      const res = await request(await createApp(ancestorActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ parentId: null, executionWorkspacePreference: "isolated_workspace", title: "Spoofed" });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details.forbiddenFields).toContain("title");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockExecutionWorkspaceService.closePinnedWorkspaceForReprovision).not.toHaveBeenCalled();
    });

    it("refuses a re-provision when the pinned vehicle is still provisioning (409, no update)", async () => {
      mockExecutionWorkspaceService.assessReprovisionClose.mockResolvedValue({
        proceed: false,
        reason: "not_live",
        status: "provisioning",
      });
      const res = await request(await createApp(ancestorActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ parentId: null, executionWorkspacePreference: "isolated_workspace" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("issue_workspace_reprovision_vehicle_not_live");
      expect(res.body.details.workspaceStatus).toBe("provisioning");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockExecutionWorkspaceService.closePinnedWorkspaceForReprovision).not.toHaveBeenCalled();
    });

    it("refuses a re-provision when the pinned vehicle is closing (409, no update)", async () => {
      mockExecutionWorkspaceService.assessReprovisionClose.mockResolvedValue({
        proceed: false,
        reason: "not_live",
        status: "closing",
      });
      const res = await request(await createApp(ancestorActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ parentId: null, executionWorkspacePreference: "isolated_workspace" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("issue_workspace_reprovision_vehicle_not_live");
      expect(res.body.details.workspaceStatus).toBe("closing");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockExecutionWorkspaceService.closePinnedWorkspaceForReprovision).not.toHaveBeenCalled();
    });

    it("refuses a re-provision when the pinned vehicle leaves the closeable live set before the close lands (409, no update)", async () => {
      // The pre-flight assessment saw the vehicle live (proceed: true), but by
      // the time the in-transaction close runs the row has left the closeable
      // live set (active/idle/in_review) — the close service reports `not_live`
      // and does not archive it. The route must abort and roll back, persisting
      // no issue update (the pointer clear would otherwise strand the still-live
      // vehicle unclaimed).
      mockExecutionWorkspaceService.assessReprovisionClose.mockResolvedValue({
        proceed: true,
        reason: "ok",
        status: "active",
      });
      const getQueue = armCloseWithMarkerPublication("not_live");
      const received: Array<Record<string, unknown>> = [];
      const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
        if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
      });
      try {
        const res = await request(await createApp(ancestorActor()))
          .patch(`/api/issues/${issueId}`)
          .send({ parentId: null, executionWorkspacePreference: "isolated_workspace" });

        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.code).toBe("issue_workspace_reprovision_close_lost_race");
        expect(res.body.details.closeOutcome).toBe("not_live");
        expect(res.body.details.pinnedExecutionWorkspaceId).toBe(pinnedWorkspaceId);
        expect(mockExecutionWorkspaceService.closePinnedWorkspaceForReprovision).toHaveBeenCalledWith(
          pinnedWorkspaceId,
          { ...reprovisionCloseScope, postCommitPublications: getQueue() },
          expect.anything(),
        );
        expect(mockIssueService.update).not.toHaveBeenCalled();
        // The lost race aborts before the post-commit drain, so the queued
        // marker never publishes.
        expect(markerDetachEvents(received)).toEqual([]);
      } finally {
        unsubscribe();
      }
    });

    it("refuses a re-provision when an in-flight reopen owns the vehicle's live fence (409, no update)", async () => {
      mockExecutionWorkspaceService.assessReprovisionClose.mockResolvedValue({
        proceed: true,
        reason: "ok",
        status: "active",
      });
      mockExecutionWorkspaceService.closePinnedWorkspaceForReprovision.mockResolvedValue({
        outcome: "reopening",
        workspace: null,
      });
      const res = await request(await createApp(ancestorActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ parentId: null, executionWorkspacePreference: "isolated_workspace" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("issue_workspace_reprovision_close_lost_race");
      expect(res.body.details.closeOutcome).toBe("reopening");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("commits a re-provision when the pinned vehicle is already terminal (already_closed)", async () => {
      // A terminal (already-closed) vehicle is a safe close outcome: the row is
      // already detached, so clearing the card's pointer is the meaningful
      // action and the correction lands.
      mockExecutionWorkspaceService.assessReprovisionClose.mockResolvedValue({
        proceed: true,
        reason: "already_closed",
        status: "archived",
      });
      mockExecutionWorkspaceService.closePinnedWorkspaceForReprovision.mockResolvedValue({
        outcome: "already_closed",
        workspace: null,
      });
      const res = await request(await createApp(ancestorActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ parentId: null, executionWorkspacePreference: "isolated_workspace" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({
          parentId: null,
          executionWorkspacePreference: "isolated_workspace",
          executionWorkspaceId: null,
        }),
        expect.anything(),
      );
    });
  });

  describe("assignee write self-satisfiable review stage guard (SUP-13526)", () => {
    const gateStageId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const gateReviewerAgentId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const gateSecondParticipantAgentId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const gateThirdParticipantAgentId = "ffffffff-ffff-4fff-8fff-ffffffffffff";

    function gateIssue(overrides: Record<string, unknown> = {}) {
      return makeIssue({
        status: "in_progress",
        assigneeAgentId: ownerAgentId,
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            {
              id: gateStageId,
              type: "review",
              approvalsNeeded: 1,
              participants: [{ id: "44444444-4444-4444-8444-444444444444", type: "agent", agentId: gateReviewerAgentId }],
            },
          ],
        },
        ...overrides,
      });
    }

    beforeEach(() => {
      mockAgentService.getById.mockImplementation(async (id: string) => ({
        id,
        companyId,
        name: `Agent ${id}`,
      }));
      mockAgentService.resolveByReference.mockImplementation(async (_companyId: string, raw: string) => ({
        agent: { id: raw, companyId, name: `Agent ${raw}`, status: "active" },
        ambiguous: false,
      }));
      mockIssueService.getById.mockResolvedValue(gateIssue());
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...gateIssue(),
        ...patch,
      }));
    });

    // Board ruling 2026-11-27: an assignee never holds a reviewer or approver
    // seat. Outside an active stage the seat rule refuses the write before the
    // SUP-13526 gate runs, whatever the stage's other participants or state.
    function expectSeatConflict(res: request.Response) {
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("execution_policy_seat_conflict");
      expect(res.body.details).toMatchObject({
        seat: "reviewer",
        stageId: gateStageId,
        participantId: gateReviewerAgentId,
        conflictingRole: "assignee",
      });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    }

    it("refuses an assigneeAgentId write into a review seat", async () => {
      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: gateReviewerAgentId });
      expectSeatConflict(res);
    });

    it("refuses the same write when it arrives through the ancestor escape hatch", async () => {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed:
          input.action === "tasks:assign" ||
          input.action === "issue:comment" ||
          input.action === "issue:read" ||
          input.action === "company_scope:read",
        action: input.action,
        reason:
          input.action === "tasks:assign" ||
          input.action === "issue:comment" ||
          input.action === "issue:read" ||
          input.action === "company_scope:read"
          ? "allow_explicit_grant"
          : "deny_missing_grant",
        explanation: "Ancestor boundary without issue:mutate.",
      }));
      mockAccessService.isManagerOf.mockResolvedValue(true);
      const ancestorActor = {
        type: "agent",
        agentId: peerAgentId,
        companyId,
        source: "agent_key",
        runId: "66666666-6666-4666-8666-666666666666",
      };

      const res = await request(await createApp(ancestorActor))
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: gateReviewerAgentId });
      expectSeatConflict(res);
    });

    it("refuses a board caller too", async () => {
      const res = await request(await createApp(boardActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: gateReviewerAgentId });
      expectSeatConflict(res);
    });

    it("refuses the write even when other participants could clear the stage", async () => {
      mockIssueService.getById.mockResolvedValue(
        gateIssue({
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            stages: [
              {
                id: gateStageId,
                type: "review",
                approvalsNeeded: 1,
                participants: [
                  { id: "44444444-4444-4444-8444-444444444444", type: "agent", agentId: gateReviewerAgentId },
                  { id: "55555555-5555-4555-8555-555555555555", type: "agent", agentId: gateSecondParticipantAgentId },
                  { id: "66666666-6666-4666-8666-666666666666", type: "agent", agentId: gateThirdParticipantAgentId },
                ],
              },
            ],
          },
        }),
      );

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: gateReviewerAgentId });
      expectSeatConflict(res);
    });

    it.each([
      ["completed", { completedStageIds: [gateStageId] }],
      ["skipped", { skippedStageIds: [gateStageId] }],
    ])("refuses the same write when the stage is %s: the seat is still the card's", async (_label, stateOverride) => {
      mockIssueService.getById.mockResolvedValue(
        gateIssue({
          executionState: {
            status: "idle",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: null,
            reviewRequest: null,
            lastDecisionId: null,
            lastDecisionOutcome: null,
            ...stateOverride,
          },
        }),
      );

      const res = await request(await createApp(ownerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: gateReviewerAgentId });
      expectSeatConflict(res);
    });

    it("still applies the SUP-13526 gate to a reassign within the active stage", async () => {
      // The seat rule lets a participant of the ACTIVE stage hold the card; the
      // self-satisfiable gate still refuses when no one else could clear it.
      mockIssueService.getById.mockResolvedValue(
        gateIssue({
          status: "blocked",
          executionState: {
            status: "pending",
            currentStageId: gateStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: gateSecondParticipantAgentId },
            returnAssignee: { type: "agent", agentId: ownerAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        }),
      );

      const res = await request(await createApp(boardActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ assigneeAgentId: gateReviewerAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).not.toBe("execution_policy_seat_conflict");
      expect(res.body.details?.guard).toBe("assignee_review_gate");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });
  });

  it("records escape_hatch_creator in the issue.comment_added activity when the creating agent comments via the escape hatch", async () => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:comment" || input.action === "issue:read",
      action: input.action,
      reason: input.action === "issue:comment" ? "allow_creator" : "allow_explicit_grant",
      explanation: "Creator escape hatch boundary.",
    }));
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ assigneeAgentId: ownerAgentId, createdByAgentId: peerAgentId }),
    );

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "Creator follow-up comment." });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      issueId,
      "Creator follow-up comment.",
      expect.any(Object),
      expect.any(Object),
      // Upstream widened issueService.addComment with a trailing db handle; this
      // fork-only escape-hatch test kept the pre-fold 4-arg shape, and
      // toHaveBeenCalledWith is arity-exact, so it must widen with it.
      expect.any(Object),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.comment_added",
        entityType: "issue",
        details: expect.objectContaining({
          authorizationPath: "escape_hatch_creator",
        }),
      }),
    );
  });

  it.each([
    ["done", "todo", 403, "Agent cannot mutate another agent's issue"],
    ["cancelled", "todo", 403, "Agent cannot mutate another agent's issue"],
    ["blocked", "done", 403, "Agent cannot mutate another agent's issue"],
  ])(
    "rejects peer agent direct status transitions from %s to %s",
    async (status, nextStatus, expectedStatus, expectedError) => {
      mockIssueService.getById.mockResolvedValue(makeIssue({ status, assigneeAgentId: ownerAgentId }));

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status: nextStatus });

      expect(res.status, JSON.stringify(res.body)).toBe(expectedStatus);
      expect(res.body.error).toBe(expectedError);
      expect(mockIssueService.update).not.toHaveBeenCalled();
    },
  );

  it("allows same-company agent mutations on unassigned in-progress issues", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: null }));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({ assigneeAgentId: null }),
      ...patch,
    }));

    const res = await request(await createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ title: "Claimable update" });

    expect(res.status).toBe(200);
    expect(mockIssueService.assertCheckoutOwner).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({
      id: issueId,
      assigneeAgentId: null,
      title: "Claimable update",
    });
  });

  it.each([
    ["board", "board"],
    ["a company user", { userId: "board-user" }],
  ])("rejects an agent naming %s as unblock owner", async (_label, unblockOwner) => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress" }));

    const res = await request(await createApp(ownerActor())).patch(`/api/issues/${issueId}`).send({
      status: "blocked",
      unblockDescriptor: { owner: unblockOwner, action: "Review the blocker" },
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agents may only name themselves as an unblock owner");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it.each([
    ["board", "board"],
    ["a company user", { userId: "board-user" }],
  ])("rejects an agent changing an already-blocked issue owner to %s", async (_label, unblockOwner) => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked" }));

    const res = await request(await createApp(ownerActor())).patch(`/api/issues/${issueId}`).send({
      unblockDescriptor: { owner: unblockOwner, action: "Review the blocker" },
    });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agents may only name themselves as an unblock owner");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows a board actor to name the board as unblock owner", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress" }));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({ status: "in_progress" }),
      ...patch,
    }));

    const res = await request(await createApp(boardActor())).patch(`/api/issues/${issueId}`).send({
      status: "blocked",
      unblockDescriptor: { owner: "board", action: "Review the blocker" },
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        status: "blocked",
        unblockDescriptor: { owner: "board", action: "Review the blocker" },
      }),
    );
  });

  it("keeps a committed blocked PATCH successful when the owner wake fails", async () => {
    const existing = makeIssue({
      status: "in_progress",
      assigneeAgentId: ownerAgentId,
      blockedOwnerNotifiedAt: null,
    });
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...existing,
      ...patch,
      blockedTransitionAt: new Date(),
    }));
    mockHeartbeatService.wakeup.mockRejectedValueOnce(new Error("wake dispatch failed"));
    const db = createRunContextDb();

    const res = await request(await createApp(ownerActor(), db)).patch(`/api/issues/${issueId}`).send({
      status: "blocked",
      unblockDescriptor: { owner: { agentId: ownerAgentId }, action: "Review the blocker" },
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      status: "blocked",
      blockedOwnerNotifiedAt: null,
      unblockDescriptor: { owner: { agentId: ownerAgentId }, action: "Review the blocker" },
    });
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledOnce();
    expect(db.update).not.toHaveBeenCalled();
  });

  it("keeps a committed blocked PATCH successful when the notification marker write fails", async () => {
    const existing = makeIssue({
      status: "in_progress",
      assigneeAgentId: ownerAgentId,
      blockedOwnerNotifiedAt: null,
    });
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...existing,
      ...patch,
      blockedTransitionAt: new Date(),
    }));
    const db = createRunContextDb();
    db.update.mockImplementationOnce(() => ({
      set: vi.fn(() => ({
        where: vi.fn(async () => {
          throw new Error("delivery marker write failed");
        }),
      })),
    }));

    const res = await request(await createApp(ownerActor(), db)).patch(`/api/issues/${issueId}`).send({
      status: "blocked",
      unblockDescriptor: { owner: { agentId: ownerAgentId }, action: "Review the blocker" },
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      status: "blocked",
      blockedOwnerNotifiedAt: null,
      unblockDescriptor: { owner: { agentId: ownerAgentId }, action: "Review the blocker" },
    });
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledOnce();
    expect(db.update).toHaveBeenCalledOnce();
  });

  it.each(["bare blocked update", "human-owned inbox fixture"] as const)(
    "applies the production blocked contract to the %s", async kind => {
      const actor = boardActor();
      const existing = makeIssue({ status: "in_progress", assigneeAgentId: null, assigneeUserId: actor.userId });
      mockIssueService.getById.mockResolvedValue(existing);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({ ...existing, ...patch }));
      const db = createRunContextDb({}, ownerAgentId, ownerRunId, [], undefined, false, { userId: actor.userId });
      const payload = kind === "bare blocked update" ? { status: "blocked" } : inboxBlockedActivity(actor.userId);

      const res = await request(await createApp(actor, db)).patch(`/api/issues/${issueId}`).send(payload);

      if (kind === "bare blocked update") {
        expect(res.status, JSON.stringify(res.body)).toBe(422);
        expect(res.body.error).toBe("Entering blocked requires unresolved blockers, a pending interaction/approval, or unblockDescriptor");
        expect(mockIssueService.update).not.toHaveBeenCalled();
      } else {
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body).toMatchObject({ status: "blocked", unblockDescriptor: {
          owner: { userId: actor.userId }, action: "Review the QA inbox task before continuing.",
        } });
        expect(mockIssueService.update).toHaveBeenCalledWith(issueId, expect.objectContaining(payload));
      }
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    },
  );

  it("rejects peer-agent status updates that would clear a recovery action they do not own", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" }),
    );
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    });

    const res = await request(await createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ status: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agent cannot resolve another owner's recovery action");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("rejects peer-agent recovery resolution on a board-owned source issue", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" }),
    );
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    });

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        actionId: recoveryActionId,
        outcome: "restored",
        sourceIssueStatus: "done",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agent cannot resolve another owner's recovery action");
    expect(mockIssueRecoveryActionService.resolveActiveForIssue).not.toHaveBeenCalled();
  });

  it("lets the issue's declared unblock owner move its own blocked issue past another agent's recovery action", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({
        status: "blocked",
        assigneeAgentId: null,
        assigneeUserId: "board-user",
        unblockDescriptor: { owner: { agentId: peerAgentId }, action: "Unblock to resume work" },
      }),
    );
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" }),
      ...patch,
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    });

    const res = await request(await createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ status: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe("todo");
    expect(mockIssueService.update).toHaveBeenCalled();
  });

  it("still rejects a peer that is neither the unblock owner nor the recovery owner when a descriptor names someone else", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({
        status: "blocked",
        assigneeAgentId: null,
        assigneeUserId: "board-user",
        unblockDescriptor: { owner: { agentId: ownerAgentId }, action: "Unblock to resume work" },
      }),
    );
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    });

    const res = await request(await createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ status: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agent cannot resolve another owner's recovery action");
    expect(res.body.details).toEqual(
      expect.objectContaining({
        issueId,
        recoveryActionId,
        actorAgentId: peerAgentId,
        assigneeAgentId: null,
        recoveryOwnerAgentId: ownerAgentId,
      }),
    );
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not grant a peer authority from a board-owned unblock descriptor", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({
        status: "blocked",
        assigneeAgentId: null,
        assigneeUserId: "board-user",
        unblockDescriptor: { owner: "board", action: "Decide the next step" },
      }),
    );
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    });

    const res = await request(await createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ status: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Agent cannot resolve another owner's recovery action");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows any same-company agent to mutate an unassigned issue when the active recovery action has no owner", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: null }),
    );
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({ status: "blocked", assigneeAgentId: null }),
      ...patch,
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId: null,
    });
    mockAgentService.resolveByReference.mockResolvedValue({
      ambiguous: false,
      agent: makeAgent(peerAgentId),
    });

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ assigneeAgentId: peerAgentId, status: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalled();
  });

  it("allows any same-company agent to resolve a recovery action when the action has no owner and the issue is unassigned", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: null }),
    );
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({ status: "blocked", assigneeAgentId: null }),
      ...patch,
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId: null,
    });

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        actionId: recoveryActionId,
        outcome: "restored",
        sourceIssueStatus: "done",
        // SUP-21910: agent done-resolves through this door now carry a
        // done-tier declaration, exactly like the PATCH close door.
        resolutionNote:
          "Owner completed.\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probed the delivered branch head after merge.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueRecoveryActionService.resolveActiveForIssue).toHaveBeenCalled();
  });

  it("lets the named recovery owner complete a board-owned source issue (fork routing)", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user" }),
    );
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    });

    const res = await request(await createApp(ownerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        actionId: recoveryActionId,
        outcome: "restored",
        sourceIssueStatus: "done",
        // SUP-21910: done-tier declaration for the gated recovery done door.
        resolutionNote:
          "Owner completed.\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probed the delivered branch head after merge.",
      });

    // Fork divergence: upstream's `board_escalation_no_takeover_v1` owns stranded
    // recovery at the BOARD and forbids the named owner from completing the source.
    // This fork routes recovery to an owner AGENT via the manager ladder
    // (`resolveStrandedRecoveryRouting`), so a proven action owner may complete it --
    // otherwise the routing hands an agent an action it cannot act on. The run lock
    // and the governed-review-participant rule still apply (covered by the tests
    // below). Inverted rather than deleted so the divergence stays guarded.
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueRecoveryActionService.resolveActiveForIssue).toHaveBeenCalled();
  });

  it("lets a recovery owner complete an independently agent-owned source issue (fork routing)", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }),
    );
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId: peerAgentId,
    });

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        actionId: recoveryActionId,
        outcome: "restored",
        sourceIssueStatus: "done",
        // SUP-21910: done-tier declaration for the gated recovery done door.
        resolutionNote:
          "Owner completed.\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probed the delivered branch head after merge.",
      });

    // Fork divergence: upstream's `board_escalation_no_takeover_v1` owns stranded
    // recovery at the BOARD and forbids the named owner from completing the source.
    // This fork routes recovery to an owner AGENT via the manager ladder
    // (`resolveStrandedRecoveryRouting`), so a proven action owner may complete it --
    // otherwise the routing hands an agent an action it cannot act on. The run lock
    // and the governed-review-participant rule still apply (covered by the tests
    // below). Inverted rather than deleted so the divergence stays guarded.
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueRecoveryActionService.resolveActiveForIssue).toHaveBeenCalled();
  });

  it.each(["done", "cancelled"])(
    "rejects recovery-owner PATCH of an agent-owned source to %s",
    async (status) => {
      mockIssueService.getById.mockResolvedValue(
        makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }),
      );
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
        id: recoveryActionId,
        ownerAgentId: peerAgentId,
      });

      const res = await request(await createApp(peerActor()))
        .patch(`/api/issues/${issueId}`)
        .send({ status });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      // The fork denies this one gate earlier, at the assignee-ownership boundary
      // in `assertAgentIssueMutationAllowed` (fork policy
      // ALLOW_DEFAULT_OPEN_VISIBLE_ISSUE_WRITE = false), so the refusal never reaches
      // upstream's `recovery_source_authority_required` code. The outcome asserted
      // above -- 403, no write -- is the contract; the denial code is not.
      expect(res.body.error).toEqual(expect.any(String));
      expect(mockIssueService.update).not.toHaveBeenCalled();
    },
  );

  it("rejects recovery-owner reassignment of an independently agent-owned source", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }),
    );
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId: peerAgentId,
    });
    mockAgentService.resolveByReference.mockResolvedValue({
      ambiguous: false,
      agent: makeAgent(peerAgentId),
    });

    const res = await request(await createApp(peerActor()))
      .patch(`/api/issues/${issueId}`)
      .send({ assigneeAgentId: peerAgentId });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    // The fork denies this one gate earlier, at the assignee-ownership boundary
    // in `assertAgentIssueMutationAllowed` (fork policy
    // ALLOW_DEFAULT_OPEN_VISIBLE_ISSUE_WRITE = false), so the refusal never reaches
    // upstream's `recovery_source_authority_required` code. The outcome asserted
    // above -- 403, no write -- is the contract; the denial code is not.
    expect(res.body.error).toEqual(expect.any(String));
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("rejects a recovery owner who is not the current governed review participant", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_review",
      assigneeAgentId: ownerAgentId,
      executionState: {
        status: "pending",
        currentStageId: "88888888-8888-4888-8888-888888888888",
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: ownerAgentId },
        returnAssignee: { type: "agent", agentId: ownerAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId: peerAgentId,
    });

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        actionId: recoveryActionId,
        outcome: "restored",
        sourceIssueStatus: "done",
        // SUP-21910: carry a done-tier declaration so the shared guard lets the
        // request through to the participant-authority refusal under test.
        resolutionNote:
          "Owner completed.\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probed the delivered branch head after merge.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    // The fork denies this one gate earlier, at the assignee-ownership boundary
    // in `assertAgentIssueMutationAllowed` (fork policy
    // ALLOW_DEFAULT_OPEN_VISIBLE_ISSUE_WRITE = false), so the refusal never reaches
    // upstream's `recovery_source_authority_required` code. The outcome asserted
    // above -- 403, no write -- is the contract; the denial code is not.
    expect(res.body.error).toEqual(expect.any(String));
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("keeps configured review policy authoritative during recovery resolution", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_review",
      assigneeAgentId: ownerAgentId,
      reviewPolicy: "human_only",
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    });

    const res = await request(await createApp(ownerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        actionId: recoveryActionId,
        outcome: "restored",
        sourceIssueStatus: "done",
        // SUP-21910: carry a done-tier declaration so the shared guard lets the
        // request through to the review-policy refusal under test.
        resolutionNote:
          "Owner completed.\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probed the delivered branch head after merge.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details?.code).toBe("review_policy_denied");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("allows a recovery owner to record a receipt without mutating a board-owned source", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: "board-user",
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId,
    });

    const res = await request(await createApp(ownerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "in_review" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueRecoveryActionService.resolveActiveForIssue).toHaveBeenCalled();
  });

  it("wakes the assigned agent when recovery resolution restores a source issue to todo", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }),
    );
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }),
      ...patch,
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId: peerAgentId,
      returnOwnerAgentId: ownerAgentId,
    } as never);

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        actionId: recoveryActionId,
        outcome: "restored",
        sourceIssueStatus: "todo",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalledWith(
      issueId,
      expect.not.objectContaining({ assigneeAgentId: expect.anything() }),
      expect.anything(),
      expect.any(Array),
    );
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      ownerAgentId,
      expect.objectContaining({
        reason: "issue_recovery_action_restored",
        payload: expect.objectContaining({
          issueId,
          recoveryActionId,
          mutation: "recovery_action_resolution",
        }),
      }),
    );
  });

  it("resumes a verified stopped workspace owner without waking the provider", async () => {
    mockAccessService.decide.mockResolvedValue({ allowed: true });
    mockResumeWorkspaceFinalization.mockResolvedValue({ runId: ownerRunId, status: "queued" });
    const res = await request(await createApp(boardActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resume-workspace-finalization`)
      .send({ actionId: recoveryActionId, runId: ownerRunId, ownerToken: ownerRunId,
        controllerAndCopybackStopped: true, stopEvidence: "Deployment platform confirms the exact old container and all its processes exited." });
    expect(res.status).toBe(202);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "runtime:confirm_owner_stop" }));
    expect(mockResumeWorkspaceFinalization).toHaveBeenCalledWith(expect.objectContaining({ companyId, issueId, runId: ownerRunId, ownerToken: ownerRunId, actorId: "board-user" }));
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it.each([{ controllerAndCopybackStopped: false }, { stopEvidence: "" }])("requires explicit stop evidence: %j", async invalid => {
    const res = await request(await createApp(boardActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resume-workspace-finalization`)
      .send({ actionId: recoveryActionId, runId: ownerRunId, ownerToken: ownerRunId,
        controllerAndCopybackStopped: true, stopEvidence: "Deployment platform confirms the exact old container and all its processes exited.", ...invalid });
    expect(res.status).toBe(400);
    expect(mockResumeWorkspaceFinalization).not.toHaveBeenCalled();
  });

  it.each(["agent", "viewer"])("rejects %s workspace-owner release before admission", async kind => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({ allowed: input.action === "issue:read", explanation: "No runtime access" }));
    const res = await request(await createApp(kind === "agent" ? ownerActor() : boardActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resume-workspace-finalization`)
      .send({ actionId: recoveryActionId, runId: ownerRunId, ownerToken: ownerRunId,
        controllerAndCopybackStopped: true, stopEvidence: "Deployment platform confirms the exact old container and all its processes exited." });
    expect(res.status).toBe(403);
    expect(mockResumeWorkspaceFinalization).not.toHaveBeenCalled();
  });

  it("rejects an ordinary runtime manager's claimed foreign-owner stop", async () => {
    mockAccessService.decide.mockImplementation(async ({ action }: { action: string }) => ({
      allowed: action === "issue:read" || action === "runtime:manage",
      explanation: "A deployment administrator must verify the controller stopped",
    }));
    const res = await request(await createApp(boardActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resume-workspace-finalization`)
      .send({ actionId: recoveryActionId, runId: ownerRunId, ownerToken: ownerRunId,
        controllerAndCopybackStopped: true, stopEvidence: "I claim that the foreign controller and all its processes have stopped." });
    expect(res.status).toBe(403);
    expect(mockResumeWorkspaceFinalization).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("queues board export-only recovery without calling provider wake", async () => {
    mockAccessService.decide.mockResolvedValue({ allowed: true });
    mockRetryWorkspaceExport.mockResolvedValue({ runId: ownerRunId, status: "queued" });
    const res = await request(await createApp(boardActor()))
      .post(`/api/issues/${issueId}/recovery-actions/retry-workspace-export`)
      .send({ actionId: recoveryActionId, runId: ownerRunId, repairNote: "Restored provider connectivity and preserved all saved files." });
    expect(res.status).toBe(202);
    expect(mockRetryWorkspaceExport).toHaveBeenCalledWith(expect.objectContaining({ companyId, issueId, runId: ownerRunId, actionId: recoveryActionId, actorId: "board-user" }));
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("lets a task editor request safe recovery without runtime certification", async () => {
    mockAccessService.decide.mockImplementation(async ({ action }: { action: string }) => ({ allowed: ["issue:read", "issue:mutate"].includes(action) }));
    mockRequestWorkspaceRecovery.mockResolvedValue({ actionId: recoveryActionId, status: "queued" });
    const res = await request(await createApp(boardActor()))
      .post(`/api/issues/${issueId}/recovery-actions/recover-workspace`)
      .send({ actionId: recoveryActionId, runId: ownerRunId, idempotencyKey: ownerRunId });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(mockRequestWorkspaceRecovery).toHaveBeenCalledWith(expect.objectContaining({ companyId, issueId,
      actionId: recoveryActionId, runId: ownerRunId, idempotencyKey: ownerRunId, actorId: "board-user" }));
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it.each(["agent", "viewer", "certification"])("rejects an unauthorized or fabricated recovery request: %s", async kind => {
    mockAccessService.decide.mockImplementation(async ({ action }: { action: string }) => ({
      allowed: action === "issue:read" || (kind === "certification" && action === "issue:mutate"), explanation: "Read-only task access",
    }));
    const res = await request(await createApp(kind === "agent" ? ownerActor() : boardActor()))
      .post(`/api/issues/${issueId}/recovery-actions/recover-workspace`)
      .send({ actionId: recoveryActionId, runId: ownerRunId, idempotencyKey: ownerRunId,
        ...(kind === "certification" ? { providerStopped: true, workspaceRepairEvidence: "I claim the missing files were repaired." } : {}) });
    expect(res.status).toBe(kind === "certification" ? 400 : 403);
    expect(mockRequestWorkspaceRecovery).not.toHaveBeenCalled();
  });

  it.each(["agent", "viewer"])("rejects %s export-only retries before admission", async kind => {
    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read", explanation: "The viewer can read but has no runtime access",
    }));
    const res = await request(await createApp(kind === "agent" ? ownerActor() : boardActor()))
      .post(`/api/issues/${issueId}/recovery-actions/retry-workspace-export`)
      .send({ actionId: recoveryActionId, runId: ownerRunId, repairNote: "Restored provider connectivity and preserved all saved files." });
    expect(res.status).toBe(403); expect(mockRetryWorkspaceExport).not.toHaveBeenCalled();
  });

  it.each(["done", "in_review"])("does not bypass unverified copyback via false_positive to %s", async sourceIssueStatus => {
    const sourceIssue = makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId });
    mockIssueService.getById.mockResolvedValue(sourceIssue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({ ...sourceIssue, ...patch }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId, status: "active", kind: "active_run_watchdog", ownerType: "board",
      ownerAgentId: null, returnOwnerAgentId: ownerAgentId,
      cause: "native_workspace_finalization_owner_unverified", evidence: { runId: ownerRunId },
    });
    const res = await request(await createApp(boardActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({ actionId: recoveryActionId, outcome: "false_positive", sourceIssueStatus });
    expect(res.status).toBe(409);
    expect(res.body.details?.code).toBe("workspace_owner_stop_required");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it.each(["todo", "done", "in_review"].flatMap(sourceIssueStatus => ["native_workspace_sync_out_unsafe_archive", "native_workspace_sync_out_retry_exhausted", "native_workspace_finalization_owner_unverified"].map(cause => ({ sourceIssueStatus, cause }))))("does not resolve accepted export recovery through an ordinary $sourceIssueStatus transition: $cause", async ({ sourceIssueStatus, cause }) => {
    const sourceIssue = makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId });
    mockIssueService.getById.mockResolvedValue(sourceIssue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({ ...sourceIssue, ...patch }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId, status: "active", kind: "active_run_watchdog", ownerType: "board",
      ownerAgentId: null, returnOwnerAgentId: ownerAgentId,
      cause, evidence: { runId: ownerRunId },
    });
    const res = await request(await createApp(boardActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus });
    expect.soft(res.status).toBe(409);
    expect.soft(res.body.details?.code).toBe(cause === "native_workspace_sync_out_unsafe_archive" ? "workspace_export_automatic_recovery" : cause === "native_workspace_finalization_owner_unverified" ? "workspace_owner_stop_required" : "workspace_export_retry_required");
    expect.soft(mockIssueService.update).not.toHaveBeenCalled();
    expect.soft(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it.each(["active", "waiting", "completed", "unavailable", "endpoint_removed"])(
    "rejects restoring a %s chat task before changing its issue or recovery action",
    async (state) => {
      const sourceIssue = makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId });
      mockIssueService.getById.mockResolvedValue(sourceIssue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...sourceIssue,
        ...patch,
      }));
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
        id: recoveryActionId,
        status: "active",
        ownerType: "board",
        ownerAgentId: null,
        returnOwnerAgentId: ownerAgentId,
        evidence: { runId: ownerRunId },
      });
      const db = createRunContextDb({}, ownerAgentId, ownerRunId, [{
        id: "88888888-8888-4888-8888-888888888888",
        companyId,
        issueId,
        state,
      }]);

      const res = await request(await createApp(boardActor(), db))
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "todo" });

      expect.soft(res.status).toBe(409);
      expect.soft(res.body.details?.code).toBe("chat_recovery_requires_authorized_context");
      expect.soft(mockIssueService.update).not.toHaveBeenCalled();
      expect.soft(mockIssueRecoveryActionService.resolveActiveForIssue).not.toHaveBeenCalled();
      expect.soft(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      expect.soft(mockLogActivity).not.toHaveBeenCalled();
      // This is a route-boundary test, not a fake SQL engine: inspect the
      // actual compiled predicate so a global or active-only query cannot pass.
      // Only restricted chat bindings use this recovery gate; email uses normal agent work.
      expect(db.chatBindingQueries).toHaveLength(1);
      expect(db.chatBindingQueries[0].sql).toBe(
        '("chat_endpoints"."external_execution_policy" = $1 and "chat_conversations"."company_id" = $2 and "chat_conversations"."issue_id" = $3)',
      );
      expect(db.chatBindingQueries[0].params).toEqual(["restricted", companyId, issueId]);
    },
  );

  describe("exact chat recovery retry", () => {
    const chatRetryActionId = "99999999-9999-4999-8999-999999999999";
    const retryRequest = {
      actionId: recoveryActionId,
      outcome: "restored",
      sourceIssueStatus: "todo",
    };

    function setupChatRecovery(overrides: Record<string, unknown> = {}) {
      const sourceIssue = makeIssue({
        status: "blocked",
        assigneeAgentId: ownerAgentId,
      });
      mockIssueService.getById.mockResolvedValue(sourceIssue);
      mockIssueService.update.mockImplementation(
        async (_id: string, patch: Record<string, unknown>) => ({
          ...sourceIssue,
          ...patch,
        }),
      );
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
        id: recoveryActionId,
        status: "active",
        ownerType: "board",
        ownerAgentId: null,
        returnOwnerAgentId: ownerAgentId,
        evidence: { runId: ownerRunId },
        ...overrides,
      });
      const db = createRunContextDb({}, ownerAgentId, ownerRunId, [
        {
          id: "88888888-8888-4888-8888-888888888888",
          companyId,
          issueId,
          state: "active",
        },
      ]);
      const order: string[] = [];
      const transaction = db.transaction;
      db.transaction = async (callback: (tx: Record<string, any>) => Promise<unknown>) => {
        order.push("begin");
        try {
          const result = await transaction(callback);
          order.push("commit");
          return result;
        } catch (error) {
          order.push("rollback");
          throw error;
        }
      };
      mockChatRunRetries.prepareFailedChatRunRetry.mockImplementation(
        async () => {
          order.push("stage");
          expect(mockIssueService.update).not.toHaveBeenCalled();
          expect(
            mockIssueRecoveryActionService.resolveActiveForIssue,
          ).not.toHaveBeenCalled();
          return { actionId: chatRetryActionId, issueId };
        },
      );
      mockChatRunRetries.processFailedChatRunRetry.mockImplementation(
        async () => {
          order.push("dispatch");
          expect(
            mockIssueRecoveryActionService.resolveActiveForIssue,
          ).toHaveBeenCalledTimes(1);
          return {
            actionId: chatRetryActionId,
            issueId,
            runId: null,
            status: "deferred",
          };
        },
      );
      return { db, order, sourceIssue };
    }

    it("stages immutable recovery evidence before resolution and accepts deferred dispatch", async () => {
      const { db, order } = setupChatRecovery();
      const res = await request(
        await createApp(boardActor(), db, {
          chatRunRetries: mockChatRunRetries,
        }),
      )
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send(retryRequest);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.issue).toMatchObject({
        id: issueId,
        status: "todo",
        activeRecoveryAction: null,
      });
      expect(
        mockChatRunRetries.prepareFailedChatRunRetry,
      ).toHaveBeenCalledExactlyOnceWith(db, {
        companyId,
        issueId,
        agentId: ownerAgentId,
        failedRunId: ownerRunId,
        initiatedByUserId: "board-user",
        boardApiKeyId: null,
      });
      expect(mockIssueService.update).toHaveBeenCalledExactlyOnceWith(
        issueId,
        expect.objectContaining({ status: "todo" }),
        db,
        expect.any(Array),
      );
      expect(
        mockIssueRecoveryActionService.resolveActiveForIssue,
      ).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          companyId,
          sourceIssueId: issueId,
          actionId: recoveryActionId,
        }),
        db,
      );
      expect(
        mockChatRunRetries.processFailedChatRunRetry,
      ).toHaveBeenCalledExactlyOnceWith(chatRetryActionId);
      expect(order).toEqual(["begin", "stage", "commit", "dispatch"]);
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      expect(db.chatBindingQueries[0].params).toEqual(["restricted", companyId, issueId]);
    });

    it("keeps committed recovery resolution successful when immediate dispatch rejects", async () => {
      const { db, order } = setupChatRecovery();
      mockChatRunRetries.processFailedChatRunRetry.mockImplementation(
        async () => {
          order.push("dispatch");
          throw new Error("PRIVATE immediate dispatch failure");
        },
      );
      const res = await request(
        await createApp(boardActor(), db, {
          chatRunRetries: mockChatRunRetries,
        }),
      )
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send(retryRequest);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.issue).toMatchObject({
        id: issueId,
        status: "todo",
        activeRecoveryAction: null,
      });
      expect(res.body.recoveryAction).toMatchObject({
        id: recoveryActionId,
        status: "resolved",
      });
      expect(order).toEqual(["begin", "stage", "commit", "dispatch"]);
      expect(
        mockChatRunRetries.prepareFailedChatRunRetry,
      ).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      expect(
        mockIssueRecoveryActionService.resolveActiveForIssue,
      ).toHaveBeenCalledTimes(1);
      expect(
        mockChatRunRetries.processFailedChatRunRetry,
      ).toHaveBeenCalledExactlyOnceWith(chatRetryActionId);
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      expect(res.text).not.toContain("PRIVATE");
    });

    it("does not mutate issue, recovery action, or wake after exact source authorization refuses", async () => {
      const { db, order } = setupChatRecovery();
      const { HttpError: CurrentHttpError } =
        await vi.importActual<typeof import("../errors.js")>("../errors.js");
      mockChatRunRetries.prepareFailedChatRunRetry.mockRejectedValue(
        new CurrentHttpError(
          409,
          "The original conversation generation is retired",
          { code: "chat_retry_source_denied" },
        ),
      );
      const res = await request(
        await createApp(boardActor(), db, {
          chatRunRetries: mockChatRunRetries,
        }),
      )
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send(retryRequest);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details?.code).toBe("chat_retry_source_denied");
      expect(order).toEqual(["begin", "rollback"]);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(
        mockIssueRecoveryActionService.resolveActiveForIssue,
      ).not.toHaveBeenCalled();
      expect(
        mockChatRunRetries.processFailedChatRunRetry,
      ).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalled();
    });

    it("does not dispatch staged retry if the recovery-resolution transaction aborts", async () => {
      const { db, order } = setupChatRecovery();
      mockIssueRecoveryActionService.resolveActiveForIssue.mockResolvedValue(
        null,
      );
      const res = await request(
        await createApp(boardActor(), db, {
          chatRunRetries: mockChatRunRetries,
        }),
      )
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send(retryRequest);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(
        mockChatRunRetries.prepareFailedChatRunRetry,
      ).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["begin", "stage", "rollback"]);
      // The real DB owns rollback of prepared intent and issue changes. This
      // route stub proves both writes share its transaction and no worker ran.
      expect(mockIssueService.update.mock.calls[0]?.[2]).toBe(db);
      expect(
        mockIssueRecoveryActionService.resolveActiveForIssue,
      ).toHaveBeenCalledExactlyOnceWith(expect.any(Object), db);
      expect(
        mockChatRunRetries.processFailedChatRunRetry,
      ).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalled();
    });

    it.each([undefined, {}, { runId: null }, { runId: "not-a-run-id" }])(
      "rejects missing or invalid server recovery evidence: %j",
      async (evidence) => {
        const { db } = setupChatRecovery({ evidence });
        const res = await request(
          await createApp(boardActor(), db, {
            chatRunRetries: mockChatRunRetries,
          }),
        )
          .post(`/api/issues/${issueId}/recovery-actions/resolve`)
          .send(retryRequest);
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.details?.code).toBe(
          "chat_recovery_requires_authorized_context",
        );
        expect(
          mockChatRunRetries.prepareFailedChatRunRetry,
        ).not.toHaveBeenCalled();
        expect(mockIssueService.update).not.toHaveBeenCalled();
        expect(
          mockIssueRecoveryActionService.resolveActiveForIssue,
        ).not.toHaveBeenCalled();
        expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      },
    );

    it.each([
      { failedRunId: peerAgentId },
      {
        payload: {
          issueId: peerAgentId,
          wakeCommentId: "forged",
          taskKey: "forged",
        },
      },
      { initiatedByUserId: "forged-user" },
    ])(
      "rejects caller-supplied retry context before resolution: %j",
      async (override) => {
        const { db } = setupChatRecovery();
        const res = await request(
          await createApp(boardActor(), db, {
            chatRunRetries: mockChatRunRetries,
          }),
        )
          .post(`/api/issues/${issueId}/recovery-actions/resolve`)
          .send({ ...retryRequest, ...override });
        expect(res.status, JSON.stringify(res.body)).toBe(400);
        expect(
          mockChatRunRetries.prepareFailedChatRunRetry,
        ).not.toHaveBeenCalled();
        expect(mockIssueService.update).not.toHaveBeenCalled();
        expect(
          mockIssueRecoveryActionService.resolveActiveForIssue,
        ).not.toHaveBeenCalled();
        expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      },
    );

    it("rejects a stale recovery action selector before retry staging", async () => {
      const { db } = setupChatRecovery();
      const res = await request(
        await createApp(boardActor(), db, {
          chatRunRetries: mockChatRunRetries,
        }),
      )
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({ ...retryRequest, actionId: peerAgentId });
      expect(res.status).toBe(404);
      expect(
        mockChatRunRetries.prepareFailedChatRunRetry,
      ).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(
        mockIssueRecoveryActionService.resolveActiveForIssue,
      ).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });

    it.each(["agent", "company", "issue-read"])(
      "denies %s authority before exact retry staging",
      async (denial) => {
        const { db } = setupChatRecovery();
        const actor =
          denial === "agent"
            ? ownerActor()
            : {
                ...boardActor(),
                source: "session",
                companyIds: denial === "company" ? [] : [companyId],
              };
        if (denial === "issue-read")
          mockAccessService.decide.mockResolvedValue({
            allowed: false,
            reason: "deny_policy_restricted",
            explanation: "Issue read denied",
          });
        const res = await request(
          await createApp(actor, db, { chatRunRetries: mockChatRunRetries }),
        )
          .post(`/api/issues/${issueId}/recovery-actions/resolve`)
          .send(retryRequest);
        if (denial === "agent") {
          expect(res.status, JSON.stringify(res.body)).toBe(409);
          expect(res.body.details?.code).toBe(
            "chat_recovery_requires_authorized_context",
          );
        } else {
          expect([403, 404]).toContain(res.status);
        }
        expect(
          mockChatRunRetries.prepareFailedChatRunRetry,
        ).not.toHaveBeenCalled();
        expect(mockIssueService.update).not.toHaveBeenCalled();
        expect(
          mockIssueRecoveryActionService.resolveActiveForIssue,
        ).not.toHaveBeenCalled();
        expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      },
    );
  });

  describe("repairing an unavailable starting branch", () => {
    const repair = { actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "todo",
      workspaceBaseRef: { requestedRef: "main", branch: "master" } };
    function seedBranchRepair() {
      mockAccessService.decide.mockResolvedValue({ allowed: true, reason: "allow_explicit_grant", explanation: "Allowed" });
      const issue = makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId,
        executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", baseRef: "main", branchTemplate: "task/{issueId}" } } });
      mockIssueService.getById.mockResolvedValue(issue);
      mockIssueService.update.mockImplementation(async (_id, patch) => ({ ...issue, ...patch }));
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({ id: recoveryActionId,
        status: "active", cause: "configuration_incomplete", ownerType: "board", returnOwnerAgentId: ownerAgentId,
        evidence: { latestRunId: ownerRunId } });
      return createRunContextDb({}, [{ id: ownerRunId, companyId, agentId: ownerAgentId,
        contextSnapshot: { issueId }, errorCode: "configuration_incomplete",
        resultJson: { configurationIncomplete: { reason: "workspace_base_ref_unresolved", requestedRef: "main" } } }]);
    }
    it("saves the task-only branch in the recovery transaction and requests a retry", async () => {
      const db = seedBranchRepair();
      const res = await request(await createApp(boardActor(), db)).post(`/api/issues/${issueId}/recovery-actions/resolve`).send(repair);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(issueId, expect.objectContaining({ status: "todo",
        executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree", baseRef: "master", branchTemplate: "task/{issueId}" } },
      }), expect.anything(), expect.anything());
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1);
    });
    it("creates a valid task override when the failing branch was inherited", async () => {
      const db = seedBranchRepair();
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId, executionWorkspaceSettings: null }));
      const res = await request(await createApp(boardActor(), db)).post(`/api/issues/${issueId}/recovery-actions/resolve`).send(repair);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(issueId, expect.objectContaining({
        executionWorkspaceSettings: { workspaceStrategy: { type: "git_worktree", baseRef: "master" } },
      }), expect.anything(), expect.anything());
    });
    it("preserves inherited agent setup when repairing only the base branch", async () => {
      const db = seedBranchRepair();
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId, executionWorkspaceSettings: null }));
      const strategy = { type: "git_worktree", baseRef: "main", provisionCommand: "npm run setup", branchTemplate: "task/{{issue.identifier}}", worktreeParentDir: ".worktrees" };
      mockAgentService.getById.mockResolvedValue({ ...makeAgent(ownerAgentId), adapterConfig: { workspaceStrategy: strategy } });
      const res = await request(await createApp(boardActor(), db)).post(`/api/issues/${issueId}/recovery-actions/resolve`).send(repair);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(issueId, expect.objectContaining({
        executionWorkspaceSettings: { workspaceStrategy: { ...strategy, baseRef: "master" } },
      }), expect.anything(), expect.anything());
      expect(strategy.baseRef).toBe("main");
    });
    it.each(["stale", "project", "strategy", "agent", "permission", "paused", "run", "approval", "budget", "blocker"])("rejects %s repairs without saving or waking", async gate => {
      const db = seedBranchRepair();
      if (gate === "project") mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId, projectId: "new-project" }));
      if (gate === "strategy") mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId, executionWorkspaceSettings: { workspaceStrategy: { type: "adapter_managed" } } }));
      if (gate === "permission") mockAccessService.decide.mockImplementation(async ({ action }) => ({ allowed: action !== "runtime:manage", reason: "deny_missing_grant", explanation: "No runtime permission" }));
      if (gate === "stale") mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId,
        executionWorkspaceSettings: { workspaceStrategy: { baseRef: "release" } } }));
      if (gate === "paused") mockAgentService.getById.mockResolvedValue({ ...makeAgent(ownerAgentId), status: "paused" });
      if (gate === "run") mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId, executionRunId: ownerRunId }));
      if (gate === "approval") mockIssueApprovalService.listApprovalsForIssue.mockResolvedValue([{ status: "pending" }]);
      if (gate === "budget") mockBudgetService.getInvocationBlock.mockResolvedValue({ scope: "agent", reason: "hard_limit_reached" });
      if (gate === "blocker") mockIssueService.getDependencyReadiness.mockResolvedValue({ unresolvedBlockerCount: 1 });
      const res = await request(await createApp(gate === "agent" ? ownerActor() : boardActor(), db)).post(`/api/issues/${issueId}/recovery-actions/resolve`).send(repair);
      expect([403, 409], JSON.stringify(res.body)).toContain(res.status);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });
  });

  describe("retrying an escalated disposition repair", () => {
    function seedRetry() {
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }));
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
        id: recoveryActionId, status: "active", kind: "deliberate_wait_without_target",
        ownerType: "board", ownerAgentId: null, returnOwnerAgentId: ownerAgentId,
        wakePolicy: { type: "board_escalation" },
      });
    }
    it.each(["done", "cancelled", "backlog", "todo", "in_progress"])("rejects a stale retry of a %s task", async status => {
      seedRetry(); mockIssueService.getById.mockResolvedValue(makeIssue({ status, assigneeAgentId: ownerAgentId }));
      const res = await request(await createApp(boardActor())).post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "todo" });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details?.code).toBe("disposition_recovery_retry_stale");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueRecoveryActionService.resolveActiveForIssue).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });
    it.each(["owner", "budget", "approval", "pause", "run", "blocker", "pausedAgent", "terminatedAgent"])("keeps the %s gate authoritative for a board retry", async gate => {
      seedRetry();
      if (gate === "owner") mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: peerAgentId }));
      if (gate === "budget") mockBudgetService.getInvocationBlock.mockResolvedValue({ scope: "agent", reason: "hard_limit_reached" });
      if (gate === "approval") mockIssueApprovalService.listApprovalsForIssue.mockResolvedValue([{ status: "pending" }]);
      if (gate === "pause") mockIssueTreeControlService.getActivePauseHoldGate.mockResolvedValue({ holdId: "hold", mode: "pause" });
      if (gate === "run") mockIssueService.getById.mockResolvedValue(makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId, executionRunId: ownerRunId }));
      if (gate === "blocker") mockIssueService.getDependencyReadiness.mockResolvedValue({ unresolvedBlockerCount: 1 });
      if (gate === "pausedAgent" || gate === "terminatedAgent") mockAgentService.getById.mockResolvedValue({ ...makeAgent(ownerAgentId), status: gate === "pausedAgent" ? "paused" : "terminated" });
      const res = await request(await createApp(boardActor())).post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "todo" });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueRecoveryActionService.resolveActiveForIssue).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });
  });

  // SUP-10525 / fold 2c: upstream #13038 parameterised this over ["done", "in_review"].
  // The `in_review` arm asserts a board actor may park an issue in in_review with no
  // review path; fork policy refuses that for a board actor exactly as it does for an
  // agent (see issue-execution-policy-routes.test.ts and issue-recovery-actions.test.ts,
  // which pin the 422). What upstream is actually pinning here is that the chat-binding
  // gate does not fire for NON-retry outcomes (`expect(db.chatBindingQueries).toEqual([])`),
  // and the "done" arm proves that in full. Narrowed rather than deleted so the
  // divergence stays guarded.
  it.each(["done"])(
    "keeps non-retry %s recovery resolution available for chat tasks",
    async (sourceIssueStatus) => {
      const sourceIssue = makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId });
      mockIssueService.getById.mockResolvedValue(sourceIssue);
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...sourceIssue,
        ...patch,
      }));
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
        id: recoveryActionId,
        status: "active",
        ownerType: "board",
        ownerAgentId: null,
        returnOwnerAgentId: ownerAgentId,
      } as never);
      const db = createRunContextDb({}, ownerAgentId, ownerRunId, [{
        id: "88888888-8888-4888-8888-888888888888",
        companyId,
        issueId,
        state: "completed",
      }]);

      const res = await request(await createApp(boardActor(), db))
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      expect(mockIssueRecoveryActionService.resolveActiveForIssue).toHaveBeenCalledTimes(1);
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      expect(db.chatBindingQueries).toEqual([]);
    },
  );

  it.each([
    ["checkoutRunId", ownerRunId],
    ["executionRunId", ownerRunId],
  ])("blocks safe hand-back while the source has an active %s", async (lockField, lockRunId) => {
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "blocked",
      assigneeAgentId: ownerAgentId,
      [lockField]: lockRunId,
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId: peerAgentId,
      returnOwnerAgentId: ownerAgentId,
    } as never);

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details?.code).toBe("recovery_source_run_lock");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("resolves the safe hand-back run lock from the issue's checkout run when the header is absent", async () => {
    // SUP-23490: the recovery door validates the run id header, then the
    // issue's own checkout/execution self-declared run. The safe hand-back
    // gate must compare its run lock against that resolved identity, not
    // against null — a header-less agent resolving its own card's recovery
    // used to be refused as a conflicting run even though it owned the
    // checkout run.
    mockIssueService.getById.mockResolvedValue(makeIssue({
      status: "blocked",
      assigneeAgentId: ownerAgentId,
      checkoutRunId: ownerRunId,
    }));
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId, checkoutRunId: ownerRunId }),
      ...patch,
    }));
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId: ownerAgentId,
      returnOwnerAgentId: ownerAgentId,
    } as never);
    mockHeartbeatService.getRun.mockResolvedValue({
      id: ownerRunId,
      companyId,
      agentId: ownerAgentId,
      status: "running",
      invocationSource: "self_declared",
      contextSnapshot: { issueId, wakeReason: "self_declared" },
    });

    const app = await createApp({
      type: "agent",
      agentId: ownerAgentId,
      companyId,
      source: "agent_key",
      // intentionally no runId — the issue's checkout run supplies it
    });

    const res = await request(app)
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalled();
  });

  it("blocks safe hand-back while the original owner's budget is paused", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }),
    );
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId: peerAgentId,
      returnOwnerAgentId: ownerAgentId,
    } as never);
    mockBudgetService.getInvocationBlock.mockResolvedValue({
      scope: "agent",
      reason: "hard_limit_reached",
    });

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details?.code).toBe("recovery_safe_hand_back_budget_blocked");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("blocks safe hand-back while a governed approval remains pending", async () => {
    mockIssueService.getById.mockResolvedValue(
      makeIssue({ status: "blocked", assigneeAgentId: ownerAgentId }),
    );
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
      id: recoveryActionId,
      ownerAgentId: peerAgentId,
      returnOwnerAgentId: ownerAgentId,
    } as never);
    mockIssueApprovalService.listApprovalsForIssue.mockResolvedValue([{ status: "pending" }] as never);

    const res = await request(await createApp(peerActor()))
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "todo" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details?.code).toBe("recovery_governed_approval_pending");
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("uses the authorization decision path for assignment changes", async () => {
    const decide = vi.fn(async (input: { action: string }) => ({
      allowed: input.action === "issue:mutate",
      action: input.action,
      reason: input.action === "issue:mutate" ? "allow_self" : "deny_policy_restricted",
      explanation:
        input.action === "issue:mutate"
          ? "Allowed because the actor owns the assigned issue."
          : "Target agent requires approval before task assignment.",
    }));
    decide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "issue:read" || input.action === "issue:mutate",
      action: input.action,
      reason:
        input.action === "issue:read" || input.action === "issue:mutate"
          ? "allow_self"
          : "deny_policy_restricted",
      explanation:
        input.action === "issue:read" || input.action === "issue:mutate"
          ? "Allowed because the actor owns the assigned issue."
          : "Target agent requires approval before task assignment.",
    }));
    (mockAccessService as any).decide = decide;
    mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));
    mockAgentService.resolveByReference.mockResolvedValue({
      ambiguous: false,
      agent: makeAgent(peerAgentId),
    });

    const app = await createApp(ownerActor());
    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ assigneeAgentId: peerAgentId });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("requires approval");
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "tasks:assign",
      resource: expect.objectContaining({
        type: "issue",
        companyId,
        issueId,
        assigneeAgentId: peerAgentId,
      }),
    }));
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  describe("human self-handoff", () => {
    const runningRun = {
      id: ownerRunId,
      companyId,
      agentId: ownerAgentId,
      runtimeMode: "legacy",
      status: "running",
      contextSnapshot: { issueId },
    };
    const handoff = {
      assigneeAgentId: null,
      assigneeUserId: "board-user",
      status: "in_review",
    };
    const handoffApp = (actor: Record<string, unknown>) => createApp(actor,
      createRunContextDb({}, ownerAgentId, ownerRunId, [], undefined, true));

    beforeEach(() => {
      mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "in_review",
        executionRunId: ownerRunId,
      }));
      mockHeartbeatService.getRun.mockResolvedValue(runningRun);
      mockHeartbeatService.cancelRun.mockResolvedValue({ ...runningRun, status: "cancelled" });
      mockAgentService.resolveByReference.mockImplementation(async (_companyId: string, id: string) => ({
        ambiguous: false,
        agent: await mockAgentService.getById(id),
      }));
    });

    it.each([
      ["legacy", "in_progress"], ["legacy", "in_review"], ["native", "in_progress"], ["native", "in_review"],
    ])("persists a %s run's human handoff from %s without cancelling the run", async (runtimeMode, status) => {
      mockIssueService.getById.mockResolvedValue(makeIssue({ status, executionRunId: ownerRunId }));
      mockHeartbeatService.getRun.mockResolvedValue({ ...runningRun, runtimeMode });
      mockHeartbeatService.cancelRun.mockRejectedValue(new Error("Execution is still stopping; termination has not been verified."));

      const res = await request(handoffApp({ ...ownerActor(), source: "agent_jwt" }))
        .patch(`/api/issues/${issueId}`).send(handoff);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject(handoff);
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
      if (runtimeMode === "native") {
        expect(mockRecordNativeHumanSelfHandoff).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          runId: ownerRunId, agentId: ownerAgentId, issueId, assigneeUserId: "board-user" }));
        expect(mockRecordNativeHumanSelfHandoff.mock.invocationCallOrder[0])
          .toBeLessThan(mockIssueService.update.mock.invocationCallOrder[0]!);
      } else {
        expect(mockRecordNativeHumanSelfHandoff).not.toHaveBeenCalled();
      }
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({
        ...handoff,
        actorRunId: ownerRunId,
        actorRunStopId: null,
      });
      expect(mockLogActivity.mock.calls.find(call => call[1].action === "issue.updated")?.[1]).toMatchObject({
        action: "issue.updated",
        runId: ownerRunId,
        details: handoff,
      });
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });

    it("refuses a native hand-off when the run can no longer record it, without saving the assignment", async () => {
      mockHeartbeatService.getRun.mockResolvedValue({ ...runningRun, runtimeMode: "native" });
      mockRecordNativeHumanSelfHandoff.mockResolvedValueOnce(false);
      const res = await request(handoffApp({ ...ownerActor(), source: "agent_jwt" }))
        .patch(`/api/issues/${issueId}`).send(handoff);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code ?? res.body.details?.code).toBe("native_self_handoff_run_changed");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("recognizes the caller when the active run is resolved without an issue execution lock", async () => {
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_review" }));
      mockHeartbeatService.getActiveRunForAgent.mockResolvedValue(runningRun);
      const res = await request(handoffApp({ ...ownerActor(), source: "agent_jwt" }))
        .patch(`/api/issues/${issueId}`).send(handoff);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject(handoff);
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it.each(["edit", "complete", "reclaim"])("rejects the outgoing run's later %s after handing the task to a human", async action => {
      const app = handoffApp({ ...ownerActor(), source: "agent_jwt" });
      const handedOff = await request(app).patch(`/api/issues/${issueId}`).send(handoff);
      expect(handedOff.status, JSON.stringify(handedOff.body)).toBe(200);
      mockIssueService.getById.mockResolvedValue(makeIssue(handoff));
      mockIssueService.update.mockClear();

      const res = await request(app).patch(`/api/issues/${issueId}`).send(
        action === "edit" ? { title: "Late outgoing edit" } :
          action === "complete" ? { status: "done" } :
            { assigneeAgentId: ownerAgentId, assigneeUserId: null },
      );

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details).toMatchObject({ code: "issue_handed_off" });
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("keeps a queued human response with its current agent", async () => {
      const res = await request(createApp({ ...ownerActor(), source: "agent_jwt" }))
        .patch(`/api/issues/${issueId}`).send(handoff);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("interaction_response_queued");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    it("retains assignment permission checks for a different human recipient", async () => {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action !== "tasks:assign",
        action: input.action,
        reason: "deny_policy_restricted",
        explanation: "Assignment requires approval.",
      }));
      const res = await request(handoffApp({ ...ownerActor(), source: "agent_jwt" }))
        .patch(`/api/issues/${issueId}`).send({ ...handoff, assigneeUserId: "another-user" });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    // SUP-23801: this fork defers every retained reassignment stop until the
    // issue update commits (upstream stops before the write), so a failed stop
    // is recorded as heartbeat.cancel_failed instead of refusing the handoff,
    // and only the outgoing assignee's linked run carries cancellation authority.
    it.each(["board", "agent_key", "other_run", "native", "other_issue", "other_agent", "other_company"])(
      "still requires a stop after a %s reassignment commits", async scenario => {
        let actor: Record<string, unknown> = { ...ownerActor(), source: "agent_jwt" };
        if (scenario === "board") actor = boardActor();
        if (scenario === "agent_key") actor = ownerActor();
        const run = {
          ...runningRun,
          ...(scenario === "other_run" ? { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } : {}),
          ...(scenario === "native" ? { runtimeMode: "native" } : {}),
          ...(scenario === "other_issue" ? { contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } } : {}),
          ...(scenario === "other_agent" ? { agentId: peerAgentId } : {}),
          ...(scenario === "other_company" ? { companyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } : {}),
        };
        mockHeartbeatService.getRun.mockResolvedValue(run);
        mockHeartbeatService.cancelRun.mockRejectedValue(new Error("Execution is still stopping; termination has not been verified."));

        const res = await request(handoffApp(actor)).patch(`/api/issues/${issueId}`).send(handoff);

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(mockIssueService.update).toHaveBeenCalled();
        // other_agent: the linked run is not the outgoing assignee's. other_issue:
        // this fixture's db reports the run as the card's author, and the SUP-20121
        // adopted-author exemption spares an author bound to another issue.
        // native: upstream's recorded self-handoff fence supersedes the deferred
        // stop for a native run handing its own task to a person (the fence is
        // asserted by the persists-handoff tests above).
        if (scenario === "other_agent" || scenario === "other_issue" || scenario === "native") {
          expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
          return;
        }
        expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(run.id, "Cancelled before issue reassignment",
          expect.objectContaining({ errorCode: "issue_reassigned" }));
        expect(mockHeartbeatService.cancelRun.mock.invocationCallOrder[0])
          .toBeGreaterThan(mockIssueService.update.mock.invocationCallOrder[0]!);
      },
    );

    it.each(["agent", "unassigned"])("still stops the outgoing run after an %s handoff commits", async target => {
      const res = await request(handoffApp({ ...ownerActor(), source: "agent_jwt" }))
        .patch(`/api/issues/${issueId}`).send({
          assigneeAgentId: target === "agent" ? peerAgentId : null,
          assigneeUserId: null,
        });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledTimes(1);
      expect(mockHeartbeatService.cancelRun.mock.invocationCallOrder[0])
        .toBeGreaterThan(mockIssueService.update.mock.invocationCallOrder[0]!);
    });
  });

  describe("board reassignment whose run stop settles after the request", () => {
    const nativeRun = {
      id: ownerRunId,
      companyId,
      agentId: ownerAgentId,
      runtimeMode: "native",
      status: "running",
      contextSnapshot: { issueId },
      resultJson: {},
    };
    const reassign = { assigneeAgentId: peerAgentId };

    beforeEach(() => {
      mockIssueService.getById.mockResolvedValue(makeIssue({ executionRunId: ownerRunId, checkoutRunId: ownerRunId }));
      mockAgentService.resolveByReference.mockImplementation(async (_companyId: string, id: string) => ({
        ambiguous: false,
        agent: await mockAgentService.getById(id),
      }));
    });

    // Fork contract (#1148, SUP-23801): the reassignment commits first and the
    // outgoing run is stopped afterwards, so the route never re-reads the run's
    // Stop fence through the execution-evidence projection the way upstream's
    // pre-write stop does.
    it("applies the reassignment when the native stop is durably recorded but its owner has not settled yet", async () => {
      const fenced = { ...nativeRun, resultJson: { reassignmentStopRequested: true } };
      mockHeartbeatService.getRun.mockResolvedValueOnce(nativeRun).mockResolvedValue(fenced);
      mockHeartbeatService.cancelRun.mockResolvedValue(fenced);

      const res = await request(createApp(boardActor())).patch(`/api/issues/${issueId}`).send(reassign);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(ownerRunId, "Cancelled before issue reassignment",
        expect.objectContaining({ errorCode: "issue_reassigned" }));
      expect(mockHeartbeatService.getRun).not.toHaveBeenCalledWith(ownerRunId, { includeExecutionEvidence: true });
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject(reassign);
      expect(mockHeartbeatService.cancelRun.mock.invocationCallOrder[0])
        .toBeGreaterThan(mockIssueService.update.mock.invocationCallOrder[0]!);
    });

    it("applies the reassignment when the native owner's acknowledgement is still pending", async () => {
      const { HttpError: CurrentHttpError } = await vi.importActual<typeof import("../errors.js")>("../errors.js");
      mockHeartbeatService.getRun.mockResolvedValueOnce(nativeRun)
        .mockResolvedValue({ ...nativeRun, resultJson: { reassignmentStopRequested: true } });
      mockHeartbeatService.cancelRun.mockRejectedValue(new CurrentHttpError(409,
        "Stop is recorded; the native session is still starting and will stop when it opens.",
        { code: "native_stop_pending", runId: ownerRunId }));

      const res = await request(createApp(boardActor())).patch(`/api/issues/${issueId}`).send(reassign);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject(reassign);
    });

    it("applies the reassignment when the run finished on its own before the stop landed", async () => {
      mockHeartbeatService.getRun.mockResolvedValueOnce(nativeRun).mockResolvedValue({ ...nativeRun, status: "succeeded" });
      mockHeartbeatService.cancelRun.mockResolvedValue({ ...nativeRun, status: "succeeded" });

      const res = await request(createApp(boardActor())).patch(`/api/issues/${issueId}`).send(reassign);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject(reassign);
    });

    // Upstream refuses with runner_goal_reassignment_stop_unconfirmed before the
    // write. The fork commits the reassignment and records the unconfirmed stop
    // as heartbeat.cancel_failed (SUP-23801), so the operator still sees it.
    it("records an unconfirmed stop as cancel_failed after the reassignment commits", async () => {
      mockHeartbeatService.getRun.mockResolvedValue(nativeRun);
      mockHeartbeatService.cancelRun.mockResolvedValue(nativeRun);

      const res = await request(createApp(boardActor())).patch(`/api/issues/${issueId}`).send(reassign);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject(reassign);
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "heartbeat.cancel_failed",
        entityId: ownerRunId,
        details: expect.objectContaining({ source: "issue_reassigned", issueId }),
      }));
    });

    it("rejects a two-assignee update before it stops the outgoing run", async () => {
      mockHeartbeatService.getRun.mockResolvedValue(nativeRun);
      mockHeartbeatService.cancelRun.mockResolvedValue({ ...nativeRun, status: "cancelled" });

      const res = await request(createApp(boardActor())).patch(`/api/issues/${issueId}`).send({ assigneeUserId: "board-user" });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });
  });

  describe("native run changing its own task status", () => {
    const nativeRun = {
      id: ownerRunId,
      companyId,
      agentId: ownerAgentId,
      runtimeMode: "native",
      status: "running",
      contextSnapshot: { issueId },
    };
    const runActor = () => ({ ...ownerActor(), source: "agent_jwt" });

    beforeEach(() => {
      mockIssueService.getById.mockResolvedValue(makeIssue({ executionRunId: ownerRunId, checkoutRunId: ownerRunId }));
      mockHeartbeatService.getRun.mockResolvedValue(nativeRun);
    });

    it.each([
      ["in_review", {}],
      ["in_review", { assigneeAgentId: ownerAgentId }],
      ["done", {}],
      ["blocked", {}],
      ["todo", { blockedByIssueIds: [] }],
      ["blocked", { blockedByIssueIds: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"] }],
    ])("rejects %s before it releases the run's own execution lock (%j)", async (status, extra) => {
      const res = await request(createApp(runActor())).patch(`/api/issues/${issueId}`).send({ status, ...extra });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toMatchObject({ code: "native_run_status_reported_by_finish", requestedStatus: status });
      expect(res.body.error).toContain("paperclip_finish");
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
    });

    describe("as the active review participant", () => {
      const reviewStage = (id: string) => ({ id, type: "review", approvalsNeeded: 1,
        participants: [{ id: `${id.slice(0, -1)}f`, type: "agent", agentId: ownerAgentId, userId: null }] });
      const reviewIssue = (stageIds: string[]) => makeIssue({
        status: "in_review", executionRunId: ownerRunId, checkoutRunId: ownerRunId,
        executionPolicy: { mode: "normal", commentRequired: true, stages: stageIds.map(reviewStage) },
        executionState: {
          status: "pending", currentStageId: stageIds[0], currentStageIndex: 0, currentStageType: "review",
          currentParticipant: { type: "agent", agentId: ownerAgentId },
          returnAssignee: { type: "agent", agentId: peerAgentId },
          completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
        },
      });
      const finalStage = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", laterStage = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

      it("refuses a native final-stage approval PATCH with the finish-report code", async () => {
        // Stated fold residual: upstream #20373's deferred native stage
        // approval is deliberately not adopted (it would move the done
        // transition to the run finish, past the fork's done-transition
        // guards). A native run that owns the task is refused like any
        // other status change, even as the active final-stage participant.
        mockIssueService.getById.mockResolvedValue(reviewIssue([finalStage]));

        const res = await request(createApp(runActor())).patch(`/api/issues/${issueId}`)
          .send({ status: "done", comment: "Approved: verified the heading and signup action." });

        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.details).toMatchObject({ code: "native_run_status_reported_by_finish", requestedStatus: "done" });
        expect(mockIssueService.update).not.toHaveBeenCalled();
      });

      it("still requires the decision comment", async () => {
        mockIssueService.getById.mockResolvedValue(reviewIssue([finalStage]));

        const res = await request(createApp(runActor())).patch(`/api/issues/${issueId}`).send({ status: "done" });

        // Without the deferral port the lock guard refuses the status change
        // before any decision-comment validation runs.
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.details).toMatchObject({ code: "native_run_status_reported_by_finish", requestedStatus: "done" });
        expect(mockIssueService.update).not.toHaveBeenCalled();
      });

      it("keeps refusing an intermediate approval that would hand the task to the next participant", async () => {
        mockIssueService.getById.mockResolvedValue(reviewIssue([finalStage, laterStage]));

        const res = await request(createApp(runActor())).patch(`/api/issues/${issueId}`)
          .send({ status: "done", comment: "Approved." });

        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.details).toMatchObject({ code: "native_run_status_reported_by_finish", requestedStatus: "done" });
        expect(mockIssueService.update).not.toHaveBeenCalled();
      });

      it("keeps refusing the approval when this run is not the active participant", async () => {
        const issue = reviewIssue([finalStage]);
        mockIssueService.getById.mockResolvedValue({ ...issue,
          executionState: { ...(issue.executionState as unknown as Record<string, unknown>), currentParticipant: { type: "agent", agentId: peerAgentId } } });

        const res = await request(createApp(runActor())).patch(`/api/issues/${issueId}`)
          .send({ status: "done", comment: "Approved." });

        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(mockIssueService.update).not.toHaveBeenCalled();
      });
    });

    it("still lets the run edit other fields of its task", async () => {
      const res = await request(createApp(runActor())).patch(`/api/issues/${issueId}`).send({ title: "Renamed by its run" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
    });

    it.each(["in_review", "done"])("rejects recovery resolution changing its own task to %s", async status => {
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({
        id: recoveryActionId,
        ownerAgentId,
        evidence: { runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      });

      const app = createApp(runActor());
      // The fork runs the shared done-transition guard before the transaction
      // (SUP-21910), so a done restore carries a valid Tier 2 declaration here
      // to reach the native-run lock check this case is about.
      const resolutionNote = status === "done"
        ? "Closed at Tier 2 (live): probe `curl -sf https://native-lock.example/ready` head 3b8e1f0c9d2a post-merge: probed the merged head."
        : undefined;
      const res = await request(app).post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: status, resolutionNote });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toMatchObject({ code: "native_run_status_reported_by_finish", requestedStatus: status });
      expect(mockIssueService.update).not.toHaveBeenCalled();
      expect(mockIssueRecoveryActionService.resolveActiveForIssue).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();

      const edit = await request(app).patch(`/api/issues/${issueId}`).send({ title: "Continue authorized work" });
      expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    });

    it.each(["native", "legacy", "board"])("preserves permitted %s recovery resolution", async kind => {
      mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue({ id: recoveryActionId, ownerAgentId });
      if (kind === "legacy") mockHeartbeatService.getRun.mockResolvedValue({ ...nativeRun, runtimeMode: "legacy" });
      if (kind === "native") mockIssueService.getById.mockResolvedValue(makeIssue({
        status: "in_review", executionRunId: ownerRunId, checkoutRunId: ownerRunId,
      }));

      const res = await request(createApp(kind === "board" ? boardActor() : runActor()))
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({ actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "in_review" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueRecoveryActionService.resolveActiveForIssue).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update).toHaveBeenCalledTimes(kind === "native" ? 0 : 1);
    });

    it.each([
      ["a legacy run", { runtimeMode: "legacy" }, {}],
      ["a native run that no longer owns execution", {}, { executionRunId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", checkoutRunId: null }],
      ["a native run that is no longer running", { status: "failed" }, {}],
    ])("leaves the status change to the existing rules for %s", async (_label, runOverrides, issueOverrides) => {
      mockHeartbeatService.getRun.mockResolvedValue({ ...nativeRun, ...runOverrides });
      mockIssueService.getById.mockResolvedValue(makeIssue({ executionRunId: ownerRunId, checkoutRunId: ownerRunId, ...issueOverrides }));

      const res = await request(createApp(runActor())).patch(`/api/issues/${issueId}`).send({ status: "in_review" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ status: "in_review" });
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({ status: "in_review" });
    });

    it("does not intercept a native run handing its task to a human", async () => {
      // Upstream's recorded self-handoff fence supersedes the fork's deferred
      // stop for a native run handing its own task to a person: the fence is
      // recorded and the run finishes its turn (no cancel).
      mockHeartbeatService.cancelRun.mockResolvedValue({ ...nativeRun, status: "cancelled" });
      const handoff = { assigneeAgentId: null, assigneeUserId: "board-user", status: "in_review" };

      const res = await request(createApp(runActor(), createRunContextDb({}, ownerAgentId, ownerRunId, [], undefined, true)))
        .patch(`/api/issues/${issueId}`).send(handoff);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject(handoff);
      expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject(handoff);
    });

    it("does not intercept a native conversation reply moving to review", async () => {
      mockIssueService.getById.mockResolvedValue(makeIssue({ executionRunId: ownerRunId, checkoutRunId: ownerRunId,
        conversationAgentId: ownerAgentId, conversationUserId: "board-user" }));

      const res = await request(createApp(runActor())).patch(`/api/issues/${issueId}`).send({ status: "in_review" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ status: "in_review" });
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({ status: "in_review" });
    });

    it("keeps the dependency rule's error for a blocker it rejects", async () => {
      const { HttpError: CurrentHttpError } = await vi.importActual<typeof import("../errors.js")>("../errors.js");
      mockOnboardingFirstTaskDependenciesAllowed.mockRejectedValueOnce(
        new CurrentHttpError(400, "Remove the onboarding task from blockedByIssueIds.", { code: "onboarding_first_task_parent_blocker" }));

      const res = await request(createApp(runActor())).patch(`/api/issues/${issueId}`)
        .send({ status: "blocked", blockedByIssueIds: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"] });

      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body.details).toMatchObject({ code: "onboarding_first_task_parent_blocker" });
      expect(mockOnboardingFirstTaskDependenciesAllowed).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        companyId, actorAgentId: ownerAgentId, actorRunId: ownerRunId, blockedByIssueIds: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"],
      }));
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("does not intercept a board user changing the status", async () => {
      const res = await request(createApp(boardActor())).patch(`/api/issues/${issueId}`).send({ status: "in_review" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ status: "in_review" });
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({ status: "in_review" });
    });
  });

  describe("agent status change on a task another run is executing", () => {
    const liveRun = {
      id: ownerRunId,
      companyId,
      agentId: ownerAgentId,
      runtimeMode: "legacy",
      status: "running",
      contextSnapshot: { issueId },
    };
    // A manager (or CEO) holds tasks:manage_active_checkouts over its report's
    // checked-out task. That grant lets it edit fields, not stop the report's run.
    const grantActiveCheckoutManagement = () => {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: ["issue:mutate", "issue:read", "tasks:manage_active_checkouts", "tasks:assign"].includes(input.action),
        action: input.action,
        reason: "allow_manager_chain",
        explanation: "Allowed by test manager chain.",
      }));
    };

    beforeEach(() => {
      grantActiveCheckoutManagement();
      mockIssueService.getById.mockResolvedValue(makeIssue({ executionRunId: ownerRunId, checkoutRunId: ownerRunId }));
      mockHeartbeatService.getRun.mockResolvedValue(liveRun);
    });

    it.each(["backlog", "todo", "blocked", "in_review", "done"])(
      "refuses a lead moving a running report's task to %s, which would detach the live run",
      async (status) => {
        const res = await request(createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ status });

        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.details).toMatchObject({
          code: "issue_status_change_live_run",
          issueId,
          runId: ownerRunId,
          requestedStatus: status,
          issuePath: "/PAP/issues/PAP-1649",
        });
        // The denial is final and names the person's controls and the task link.
        expect(res.body.error).toContain("final");
        expect(res.body.error).toContain("More task actions, then Pause subtree");
        expect(res.body.error).toContain("Stop");
        expect(res.body.error).toContain("[PAP-1649](/PAP/issues/PAP-1649)");
        expect(mockIssueService.update).not.toHaveBeenCalled();
        expect(mockHeartbeatService.cancelRun).not.toHaveBeenCalled();
      },
    );

    it("refuses moving a todo task whose queued run holds the execution lock", async () => {
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "todo", executionRunId: ownerRunId }));
      mockHeartbeatService.getRun.mockResolvedValue({ ...liveRun, status: "queued" });

      const res = await request(createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ status: "backlog" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toMatchObject({ code: "issue_status_change_live_run", runId: ownerRunId });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("refuses repeating the current status, which also releases the lock", async () => {
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "todo", executionRunId: ownerRunId }));
      mockHeartbeatService.getRun.mockResolvedValue({ ...liveRun, status: "queued" });

      const res = await request(createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toMatchObject({ code: "issue_status_change_live_run", requestedStatus: "todo" });
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("makes an allowed agent status change conditional on the lock it checked", async () => {
      mockHeartbeatService.getRun.mockResolvedValue({ ...liveRun, status: "succeeded" });

      const res = await request(createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ status: "backlog" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({
        status: "backlog",
        expectedExecutionLock: { executionRunId: ownerRunId, checkoutRunId: ownerRunId },
      });
    });

    it("still lets the lead edit other fields of the running task", async () => {
      const res = await request(createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ title: "Renamed by lead" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledTimes(1);
    });

    it("lets the run that holds the lock change its own task status", async () => {
      const res = await request(createApp(ownerActor())).patch(`/api/issues/${issueId}`).send({ status: "in_review" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({ status: "in_review" });
    });

    it("lets a board user change the status", async () => {
      const res = await request(createApp(boardActor())).patch(`/api/issues/${issueId}`).send({ status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({ status: "todo" });
    });

    it("leaves cancellation to the path that cancels the run", async () => {
      const res = await request(createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ status: "cancelled" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({ status: "cancelled" });
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
        ownerRunId,
        "Cancelled because the issue was set to cancelled",
        {
          errorCode: "issue_cancelled",
          eventMessage: "run cancelled because the issue was set to cancelled",
          eventPayload: { issueId },
        },
      );
    });

    it.each(["succeeded", "failed", "cancelled"])("allows the change when the lock holder already %s", async (runStatus) => {
      mockHeartbeatService.getRun.mockResolvedValue({ ...liveRun, status: runStatus });

      const res = await request(createApp(peerActor())).patch(`/api/issues/${issueId}`).send({ status: "backlog" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({ status: "backlog" });
    });
  });

  describe("task watchdog scope grants", () => {
    const watchdogRunId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab";
    const watchdogReportIssueId = "cccccccc-cccc-4ccc-8ccc-cccccccccccd";

    // The watchdog agent (peerAgentId) is NOT the assignee of the watched issue
    // (ownerAgentId), so the base authorization boundary (issue:mutate) denies.
    // The watchdog scope must grant the mutation regardless.
    function watchdogActor(runId: string = watchdogRunId) {
      return {
        type: "agent",
        agentId: peerAgentId,
        companyId,
        source: "agent_key",
        runId,
      };
    }

    function createWatchdogDb(options: {
      watchedIssueId?: string;
      watchdogIssueId?: string | null;
      ancestryParentId?: string | null;
      watchdogRows?: Record<string, unknown>[];
    } = {}) {
      const policyDb = createRunContextDb();
      const watchedIssueId = options.watchedIssueId ?? issueId;
      const runRows = [{
        id: watchdogRunId,
        companyId,
        agentId: peerAgentId,
        contextSnapshot: { taskWatchdog: { watchedIssueId, stopFingerprint: "task_watchdog_stop:test" } },
      }];
      const watchdogRows = options.watchdogRows ?? [{
        id: "dddddddd-dddd-4ddd-8ddd-ddddddddddde",
        companyId,
        issueId: watchedIssueId,
        watchdogAgentId: peerAgentId,
        watchdogIssueId: options.watchdogIssueId ?? watchdogReportIssueId,
        status: "active",
      }];
      const ancestryRows = [{
        id: "ancestry",
        companyId,
        parentId: options.ancestryParentId ?? null,
      }];
      const rowsForSelection = (selection: Record<string, unknown>) => {
        const keys = Object.keys(selection);
        if (keys.includes("entityId")) return [];
        if (keys.includes("contextSnapshot")) return runRows;
        if (keys.includes("watchdogAgentId")) return watchdogRows;
        if (keys.includes("parentId")) return ancestryRows;
        if (keys.includes("status")) return [];
        if (keys.includes("agentCompanyId")) return runRows;
        return [{ id: peerAgentId, companyId, permissions: {}, role: "engineer", reportsTo: null }];
      };
      const buildQuery = (selection: Record<string, unknown>) => {
        const rows = rowsForSelection(selection);
        const whereResult = {
          orderBy: vi.fn(async () => []),
          limit: vi.fn(() => ({
            then: async (resolve: (limitedRows: unknown[]) => unknown) => resolve(rows),
          })),
          then: async (resolve: (selectedRows: unknown[]) => unknown) => resolve(rows),
        };
        const query = {
          innerJoin: vi.fn(() => query),
          where: vi.fn(() => whereResult),
        };
        return query;
      };
      return {
        transaction: async (callback: (tx: Record<string, never>) => Promise<unknown>) => callback({}),
        select: vi.fn((selection: Record<string, unknown> = {}) => ({
          from: vi.fn((table: Parameters<typeof getTableName>[0]) => {
            if ((getTableName(table) === "issues" && "conversationAgentId" in selection)
              || (getTableName(table) === "agents" && Object.keys(selection).sort().join(",") === "companyId,id,permissions")) {
              return policyDb.select(selection).from(table);
            }
            return buildQuery(selection);
          }),
        })),
      };
    }

    // The base boundary always denies a cross-agent issue:mutate; only the
    // watchdog scope can widen access. Denying it here proves the grant works.
    function denyBaseBoundary() {
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action === "company_scope:read" || input.action === "issue:read" || input.action === "tasks:assign",
        action: input.action,
        reason:
          input.action === "company_scope:read" || input.action === "issue:read" || input.action === "tasks:assign"
            ? "allow_explicit_grant"
            : "deny_missing_grant",
        explanation: "Watchdog test boundary default.",
      }));
    }

    it("lets a watchdog run comment on a watched issue assigned to a different agent", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app).post(`/api/issues/${issueId}/comments`).send({ body: "Watchdog finding" });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(mockIssueService.addComment).toHaveBeenCalledWith(
        issueId,
        "Watchdog finding",
        expect.any(Object),
        expect.any(Object),
        expect.any(Object),
      );
    });

    it.each([
      ["in_progress"],
      ["blocked"],
      ["todo"],
    ])("lets a watchdog run transition a watched issue to %s", async (status) => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId }));
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue({ assigneeAgentId: ownerAgentId }),
        ...patch,
      }));

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ status });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(issueId, expect.objectContaining({ status }));
    });

    it("lets a watchdog run transition a watched issue to in_review with a live review path", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId }));
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue({ assigneeAgentId: ownerAgentId }),
        ...patch,
      }));
      // A pending interaction is a valid review path, so the agent in_review guard
      // is satisfied — this isolates the test to the watchdog boundary grant.
      mockIssueThreadInteractionService.listForIssue.mockResolvedValue([{ status: "pending" }] as never);

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ status: "in_review" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ status: "in_review" }),
        expect.anything(),
      );
    });

    it("rejects stale watchdog source mutations when revalidation finds a live path", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId }));
      mockTaskWatchdogService.revalidateMutationScope.mockResolvedValueOnce({
        allowed: false,
        reason:
          "Task-watchdog review is stale: the watched subtree now has a live, waiting, already-reviewed, or not-applicable path, so this run's stopped-subtree review no longer applies. The run should stop mutating this subtree rather than retrying.",
        classification: { state: "live", liveIssueIds: [issueId] },
      } as never);

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ status: "blocked" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toContain("Task-watchdog review is stale");
      expect(res.body.error).toContain("stop mutating this subtree rather than retrying");
      expect(res.body.error).not.toContain("refresh the source state");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("suppresses watchdog follow-up creation when current source revalidation is live", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));
      mockTaskWatchdogService.revalidateMutationScope.mockResolvedValueOnce({
        allowed: false,
        reason:
          "Task-watchdog review is stale: the watched subtree now has a live, waiting, already-reviewed, or not-applicable path, so this run's stopped-subtree review no longer applies. The run should stop mutating this subtree rather than retrying.",
        classification: { state: "live", liveIssueIds: [issueId] },
      } as never);

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app)
        .post(`/api/issues/${issueId}/children`)
        .send({ title: "Stale follow-up", status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toContain("Task-watchdog review is stale");
      expect(res.body.error).toContain("stop mutating this subtree rather than retrying");
      expect(res.body.error).not.toContain("refresh the source state");
      expect(mockIssueService.createChild).not.toHaveBeenCalled();
    });

    it("serializes watchdog accepted-plan follow-ups behind one active child lane", async () => {
      denyBaseBoundary();
      mockIssueService.list.mockResolvedValue([]);
      mockAgentService.resolveByReference.mockImplementation(async (_companyId: string, reference: string) => ({
        ambiguous: false,
        agent: reference === ownerAgentId ? makeAgent(ownerAgentId) : null,
      }));
      mockIssueService.getById.mockImplementation(async (id: string) => {
        if (id === watchdogReportIssueId) {
          return makeIssue({
            id: watchdogReportIssueId,
            originKind: "task_watchdog",
            status: "in_progress",
            assigneeAgentId: peerAgentId,
          });
        }
        return makeIssue({ assigneeAgentId: ownerAgentId });
      });

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app)
        .post(`/api/issues/${issueId}/accepted-plan-decompositions`)
        .send({
          acceptedPlanRevisionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          children: [
            { title: "Fix watchdog authorization", assigneeAgentId: ownerAgentId },
            { title: "Fix watchdog startup race", assigneeAgentId: ownerAgentId },
          ],
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const decompositionInput = mockIssueService.decomposeAcceptedPlan.mock.calls[0]?.[1];
      const children = decompositionInput.children as Array<Record<string, unknown>>;
      expect(children).toHaveLength(2);
      expect(children[0]).toEqual(expect.objectContaining({
        title: "Fix watchdog authorization",
        status: "todo",
        assigneeAgentId: ownerAgentId,
      }));
      expect(children[1]).toEqual(expect.objectContaining({
        title: "Fix watchdog startup race",
        status: "blocked",
        assigneeAgentId: ownerAgentId,
        blockedByIssueIds: [children[0]?.id],
      }));
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1);
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        ownerAgentId,
        expect.objectContaining({
          payload: expect.objectContaining({ issueId: children[0]?.id }),
        }),
      );
      expect(mockIssueService.update).toHaveBeenCalledWith(
        watchdogReportIssueId,
        expect.objectContaining({
          status: "blocked",
          blockedByIssueIds: [children[0]?.id],
          actorAgentId: peerAgentId,
        }),
      );
    });

    it("preserves normal accepted-plan decomposition parallel wakeups outside watchdog context", async () => {
      mockAgentService.resolveByReference.mockImplementation(async (_companyId: string, reference: string) => ({
        ambiguous: false,
        agent: reference === peerAgentId ? makeAgent(peerAgentId) : null,
      }));
      const app = await createApp(ownerActor());
      const res = await request(app)
        .post(`/api/issues/${issueId}/accepted-plan-decompositions`)
        .send({
          acceptedPlanRevisionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          children: [
            { title: "Implement backend", assigneeAgentId: peerAgentId },
            { title: "Implement frontend", assigneeAgentId: peerAgentId },
          ],
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const decompositionInput = mockIssueService.decomposeAcceptedPlan.mock.calls[0]?.[1];
      const children = decompositionInput.children as Array<Record<string, unknown>>;
      expect(children).toHaveLength(2);
      expect(children[0]).toEqual(expect.objectContaining({ status: "todo" }));
      expect(children[1]).toEqual(expect.objectContaining({ status: "todo" }));
      expect(children[1]?.blockedByIssueIds).toBeUndefined();
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(2);
      expect(mockHeartbeatService.wakeup).toHaveBeenNthCalledWith(
        1,
        peerAgentId,
        expect.objectContaining({
          payload: expect.objectContaining({ issueId: children[0]?.id }),
        }),
      );
      expect(mockHeartbeatService.wakeup).toHaveBeenNthCalledWith(
        2,
        peerAgentId,
        expect.objectContaining({
          payload: expect.objectContaining({ issueId: children[1]?.id }),
        }),
      );
      expect(mockIssueService.update).not.toHaveBeenCalledWith(
        watchdogReportIssueId,
        expect.anything(),
      );
    });

    it("lets a watchdog run reassign a watched issue to an active same-company agent", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));
      mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        ...makeIssue({ assigneeAgentId: ownerAgentId }),
        ...patch,
      }));
      mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: makeAgent(peerAgentId) });

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ assigneeAgentId: peerAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockIssueService.update).toHaveBeenCalledWith(
        issueId,
        expect.objectContaining({ assigneeAgentId: peerAgentId }),
        expect.anything(),
      );
    });

    it("still denies a watchdog run mutating an issue outside the watched subtree", async () => {
      denyBaseBoundary();
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));

      // The watched issue is a different issue, and the target's ancestry chain
      // (parentId === null) never reaches it, so it is outside the subtree.
      const outsideWatched = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeef";
      const app = await createApp(
        watchdogActor(),
        createWatchdogDb({ watchedIssueId: outsideWatched, ancestryParentId: null }),
      );
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ status: "blocked" });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Task-watchdog runs can only mutate the watched issue subtree.");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("still enforces normal assignment guards for watchdog reassignment", async () => {
      // Base boundary denied AND tasks:assign denied: the watchdog grant lets the
      // mutation past the ownership boundary, but the assignment guard must still bite.
      mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
        allowed: input.action === "company_scope:read" || input.action === "issue:read",
        action: input.action,
        reason:
          input.action === "company_scope:read" || input.action === "issue:read"
            ? "allow_explicit_grant"
            : "deny_policy_restricted",
        explanation:
          input.action === "tasks:assign"
            ? "Target agent requires approval before task assignment."
            : "Watchdog test boundary default.",
      }));
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: ownerAgentId }));
      mockAgentService.resolveByReference.mockResolvedValue({ ambiguous: false, agent: makeAgent(peerAgentId) });

      const app = await createApp(watchdogActor(), createWatchdogDb());
      const res = await request(app).patch(`/api/issues/${issueId}`).send({ assigneeAgentId: peerAgentId });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("requires approval");
      expect(mockAccessService.decide).toHaveBeenCalledWith(
        expect.objectContaining({ action: "tasks:assign" }),
      );
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });

    it("denies an invalid watchdog run context even when the base boundary would allow it", async () => {
      // Run context claims a watched issue, but no active persisted watchdog backs it.
      const app = await createApp(
        watchdogActor(),
        createWatchdogDb({ watchdogRows: [] }),
      );
      mockIssueService.getById.mockResolvedValue(makeIssue({ assigneeAgentId: peerAgentId }));

      const res = await request(app).patch(`/api/issues/${issueId}`).send({ status: "blocked" });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe("Task-watchdog run context is not backed by an active persisted watchdog.");
      expect(mockIssueService.update).not.toHaveBeenCalled();
    });
  });

  it("records the deleted issue's title and read-decision columns on issue.deleted", async () => {
    mockIssueService.remove.mockResolvedValue(makeIssue({ status: "cancelled", createdByAgentId: ownerAgentId }));

    const res = await request(await createApp(boardActor())).delete(`/api/issues/${issueId}`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.deleted",
        entityType: "issue",
        entityId: issueId,
        details: {
          identifier: "PAP-1649",
          title: "Owned active issue",
          projectId: null,
          parentId: null,
          assigneeAgentId: ownerAgentId,
          assigneeUserId: null,
          status: "cancelled",
          createdByAgentId: ownerAgentId,
        },
      }),
    );
  });

  it.each(["owner-agent", "board-without-runtime-access"] as const)("denies original-host containment for %s before settlement", async actorKind => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "in_progress", assigneeAgentId: ownerAgentId }));
    const actor = actorKind === "owner-agent" ? ownerActor()
      : { type: "board", userId: "board-user", source: "session", companyIds: [companyId] };
    const response = await request(await createApp(actor)).post(`/api/issues/${issueId}/recovery-actions/resolve`).send({
      actionId: recoveryActionId, outcome: "restored", sourceIssueStatus: "in_progress",
      executionReconciliation: { runId: ownerRunId, controllerStopped: true, providerStopped: true,
        controllerAuthorityDigest: "a".repeat(64), actionOutcome: "mixed",
        outcomeEvidence: "Original-host containment and external action outcomes were reviewed." },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(403);
    if (actorKind === "owner-agent") expect(response.body.error).toBe("User access required");
    expect(mockIssueRecoveryActionService.resolveActiveForIssue).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });
});
