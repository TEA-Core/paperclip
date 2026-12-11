import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { conflict } from "../errors.js";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";
import { reportUnexpectedRouteError } from "./helpers/report-unexpected-route-error.js";

const issueId = "11111111-1111-4111-8111-111111111111";
const closedWorkspaceId = "33333333-3333-4333-8333-333333333333";
const nextWorkspaceId = "44444444-4444-4444-8444-444444444444";
const agentId = "22222222-2222-4222-8222-222222222222";

// vi.waitFor's own default budget is 1000ms. A run under CPU contention
// measured a 1471ms wait for a background retry, so every waitFor call in
// this file uses this larger, named budget instead of the default.
const REOPEN_PENDING_WAIT_TIMEOUT_MS = 5_000;

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
  checkout: vi.fn(),
  addComment: vi.fn(),
}));

const mockExecutionWorkspaceService = vi.hoisted(() => ({
  getById: vi.fn(() => { throw new Error("Task routes must not inspect a workspace"); }),
  getStoredById: vi.fn(),
  reopenClosedIsolatedExecutionWorkspaceForIssue: vi.fn(),
  clearReopenPendingConsumptionForUnconsumedReopen: vi.fn(async () => ({ cleared: true })),
  refreshReopenPendingConsumption: vi.fn(async () => ({ refreshed: true })),
  closePinnedWorkspaceForReprovision: vi.fn(async () => ({ outcome: "archived", workspace: null })),
  assessReprovisionClose: vi.fn(async () => ({
    proceed: true,
    reason: "already_closed",
    status: "archived",
  })),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
    decide: vi.fn(async (input: { action: string }) => ({
      allowed: input.action === "issue:read" || input.action === "project:read",
      action: input.action,
      reason: "allow_test_read",
      explanation: "The fixture actor can read the task.",
    })),
  hasPermission: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async () => null),
  getActiveRunForAgent: vi.fn(async () => null),
  getQueuedAssignmentRunForIssue: vi.fn(async () => null),
  cancelRun: vi.fn(async () => null),
}));

const mockProjectService = vi.hoisted(() => ({
  getById: vi.fn(async () => null),
}));
const mockRunnerGoalService = vi.hoisted(() => ({
  projection: vi.fn(async () => null),
  act: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));

function registerServiceMocks() {
  vi.doMock("../services/fast-responses.js", () => ({
    enqueueFastResponse: vi.fn(async () => undefined),
  }));
  vi.doMock("../routes/authz.js", async () => vi.importActual("../routes/authz.js"));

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

  vi.doMock("../services/activity-log.js", () => ({
    logActivity: mockLogActivity,
  }));

  vi.doMock("../services/execution-workspaces.js", () => ({
    executionWorkspaceService: () => mockExecutionWorkspaceService,
    STALE_REOPEN_PENDING_CONSUMPTION_GRACE_MS: 5 * 60 * 1000,
  }));

  vi.doMock("../services/heartbeat.js", () => ({
    heartbeatService: () => mockHeartbeatService,
  }));

  vi.doMock("../services/issues.js", () => ({
    issueService: () => mockIssueService,
  }));

  vi.doMock("../services/projects.js", () => ({
    projectService: () => mockProjectService,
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
      getById: vi.fn(async () => null),
    }),
    companySkillService: () => ({
      completeTestRunForIssue: vi.fn(async () => null),
    }),
    documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
    documentService: () => ({}),
    executionWorkspaceService: () => mockExecutionWorkspaceService,
    feedbackService: () => ({
      listIssueVotesForUser: vi.fn(async () => []),
      saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
    }),
    goalService: () => ({
      getDefaultCompanyGoal: vi.fn(async () => null),
      getById: vi.fn(async () => null),
    }),
    heartbeatService: () => mockHeartbeatService,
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
      expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
      expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
    }),
    issueRecoveryActionService: () => ({
      getActiveForIssue: vi.fn(async () => null),
      listActiveForIssues: vi.fn(async () => new Map()),
    }),
    issueService: () => mockIssueService,
    logActivity: mockLogActivity,
    projectService: () => mockProjectService,
    routineService: () => ({
      syncRunStatusForIssue: vi.fn(async () => undefined),
    }),
    workProductService: () => ({}),
  }));
}

function makeIssue() {
  return {
    id: issueId,
    companyId: "company-1",
    status: "todo",
    priority: "medium",
    assigneeAgentId: agentId,
    assigneeUserId: null,
    createdByUserId: "local-board",
    identifier: "PAP-1085",
    title: "Closed worktree issue",
    projectId: null,
    executionRunId: null,
    checkoutRunId: null,
    executionWorkspaceId: closedWorkspaceId,
  };
}

function makeClosedWorkspace() {
  return {
    id: closedWorkspaceId,
    name: "PAP-1085-fix-worktree-guard",
    mode: "isolated_workspace",
    status: "archived",
    closedAt: new Date("2026-04-04T17:00:00.000Z"),
  };
}

// A fake-timer advance flushes the microtask queue and every pending timer up
// to the given simulated duration in one deterministic step. A real-clock wait
// (a single setImmediate, or a fixed setTimeout) races the response's
// "finish" listener under CPU load and can resolve before a background retry
// chain schedules its next attempt. Advancing simulated time removes that
// race: it proves nothing fires within the window, independent of how fast
// the machine actually runs.
async function assertNoBackgroundClearWithinRetryWindow() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await vi.advanceTimersByTimeAsync(REOPEN_PENDING_WAIT_TIMEOUT_MS);
  } finally {
    vi.useRealTimers();
  }
  expect(mockExecutionWorkspaceService.clearReopenPendingConsumptionForUnconsumedReopen).not.toHaveBeenCalled();
}

describe("closed isolated workspace issue routes", () => {
  const routeModules = hoistModuleGraph(registerServiceMocks, async () => {
    const { issueRoutes } = await vi.importActual<typeof import("../routes/issues.js")>(
      "../routes/issues.js",
    );
    const { errorHandler } = await vi.importActual<typeof import("../middleware/index.js")>(
      "../middleware/index.js",
    );
    return { issueRoutes, errorHandler };
  });

  function createApp(actor?: Record<string, unknown>) {
    const { issueRoutes, errorHandler } = routeModules.value;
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
    app.use("/api", issueRoutes({
      // The authorized in-place re-provision (SUP-15543) commits the pointer
      // clear/rebind and the pinned-workspace close in one transaction, so the
      // route needs a working `db.transaction`. The other routes in this file only
      // touch the mocked issue/execution-workspace services, so a pass-through
      // transaction stub is enough for the rebind test.
      transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({}),
    } as any, {} as any));
    app.use(reportUnexpectedRouteError("issue-closed-workspace-routes"));
    app.use(errorHandler);
    return app;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockIssueService.getById.mockResolvedValue(makeIssue());
    mockExecutionWorkspaceService.getStoredById.mockResolvedValue(makeClosedWorkspace());
    mockExecutionWorkspaceService.refreshReopenPendingConsumption.mockResolvedValue({ refreshed: true });
    // The guard reopens a closed isolated workspace and lets the request
    // continue. The default is a successful reopen.
    mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue.mockResolvedValue({
      ok: true,
      reopened: true,
      workspace: { ...makeClosedWorkspace(), status: "active", closedAt: null },
      generation: 4,
    });
  });

  it("reopens the closed isolated workspace and accepts a new comment", async () => {
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      body: "hello",
    });

    const res = await request(createApp())
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "hello" });

    expect(mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue).toHaveBeenCalledWith({
      workspaceId: closedWorkspaceId,
      issue: { id: issueId, companyId: "company-1", projectId: null },
      actor: expect.objectContaining({ actorType: "user" }),
      authorizationActor: expect.objectContaining({ type: "board", source: "local_implicit" }),
    });
    // The closed-workspace dead end is gone: the comment is accepted.
    expect(res.status).toBe(201);
  });

  it("reopens the closed isolated workspace and accepts a comment update", async () => {
    mockIssueService.update.mockResolvedValue({ ...makeIssue(), status: "todo" });

    const res = await request(createApp())
      .patch(`/api/issues/${issueId}`)
      .send({ comment: "hello" });

    expect(mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue).toHaveBeenCalledTimes(1);
    // The closed-workspace dead end is gone: the update is accepted.
    expect(res.status).toBe(200);
  });

  it("reopens the closed isolated workspace and accepts a checkout", async () => {
    mockIssueService.checkout.mockResolvedValue({ ...makeIssue(), status: "in_progress" });

    const res = await request(createApp())
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["todo", "backlog", "blocked"],
      });

    expect(mockIssueService.checkout).toHaveBeenCalledTimes(1);
    // SUP-15888: the service's conditional write is the race-safe
    // status/reopen boundary. The route must only rebuild the closed
    // worktree AFTER the checkout write has persisted, so a checkout the
    // service refuses cannot publish a rebuilt worktree that nothing
    // consumes.
    expect(mockIssueService.checkout.mock.invocationCallOrder[0]).toBeLessThan(
      mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue.mock.invocationCallOrder[0],
    );
    expect(mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue).toHaveBeenCalledTimes(1);
    // The closed-workspace dead end is gone: the checkout is accepted.
    expect(res.status).toBe(200);
  });

  it("refuses a terminal card before reopening the workspace or running the checkout (SUP-15888)", async () => {
    // A live body (["in_progress"]) passes schema validation even though the card
    // is already closed. The route must refuse it with the distinct 409 BEFORE any
    // workspace work, so a checkout the service will reject cannot rebuild and
    // republish a closed execution worktree.
    mockIssueService.getById.mockResolvedValue({ ...makeIssue(), status: "done" });

    const res = await request(createApp())
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["in_progress"],
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({
      code: "checkout_refused_terminal_status",
      details: { code: "checkout_refused_terminal_status", status: "done" },
    });
    expect(mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue).not.toHaveBeenCalled();
    expect(mockIssueService.checkout).not.toHaveBeenCalled();
  });

  it("fails closed at validation when expectedStatuses names a terminal status (no rebuild, no checkout)", async () => {
    // SUP-15832: a body that names a terminal status must be refused at the
    // checkoutIssueSchema validation, before the route can rebuild a closed
    // execution worktree or run the checkout write.
    const res = await request(createApp())
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["done"],
      });

    expect(res.status).toBe(400);
    expect(mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue).not.toHaveBeenCalled();
    expect(mockIssueService.checkout).not.toHaveBeenCalled();
  });

  it("returns 409 and blocks the comment when the workspace cannot be reopened", async () => {
    mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue.mockResolvedValue({
      ok: false,
      code: "not_reopenable",
      message: "Execution workspace is not reopenable",
    });

    const res = await request(createApp())
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "hello" });

    expect(res.status).toBe(409);
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("returns 409 when the rebuild fails after the checkout write persisted", async () => {
    // SUP-15888 round-1: the service's conditional write now lands before the
    // route rebuilds the closed worktree, so a failed rebuild can no longer
    // keep the card in its pre-checkout status. The card is already
    // in_progress; the 409 tells the caller to retry, and the retry adopts
    // the in_progress card and re-runs the rebuild. The failed rebuild never
    // set the reopen-pending flag, so nothing needs clearing.
    mockIssueService.checkout.mockResolvedValue({ ...makeIssue(), status: "in_progress" });
    mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue.mockResolvedValue({
      ok: false,
      code: "rebuild_failed",
      message: "Failed to rebuild the execution workspace",
    });

    const res = await request(createApp())
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["todo", "backlog", "blocked"],
      });

    expect(res.status).toBe(409);
    expect(mockIssueService.checkout).toHaveBeenCalledTimes(1);
    await assertNoBackgroundClearWithinRetryWindow();
  });

  it.each(["comment", "update"])("returns a definite %s rejection when the saved commit cannot be restored", async (operation) => {
    const message = "The saved workspace commit could not be restored. Check repository access and retry.";
    mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue.mockResolvedValue({
      ok: false,
      code: "rebuild_failed",
      message,
      diagnostic: { step: "saved_commit", kind: "commit_unavailable" },
    });

    const app = request(createApp());
    const res = operation === "comment"
      ? await app.post(`/api/issues/${issueId}/comments`).send({ body: "continue" })
      : await app.patch(`/api/issues/${issueId}`).send({ comment: "continue" });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: message, diagnostic: { step: "saved_commit", kind: "commit_unavailable" } });
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("does not reopen the workspace when a checkout fails the run-id gate", async () => {
    // An agent checkout without a run id is rejected before the reopen runs. The
    // reopen must not rebuild and republish the workspace, or the still-terminal
    // issue keeps a leaked active workspace that the reaper skips.
    const agentActorWithoutRunId = {
      type: "agent",
      agentId,
      companyId: "company-1",
      runId: null,
      source: "agent_key",
    };

    const res = await request(createApp(agentActorWithoutRunId))
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["todo", "backlog", "blocked"],
      });

    expect(res.status).toBe(401);
    expect(
      mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue,
    ).not.toHaveBeenCalled();
    expect(mockIssueService.checkout).not.toHaveBeenCalled();
  });

  it("clears the reopen-pending flag when the comment update returns null after a reopen", async () => {
    // The workspace reopens, but the issue update then returns null. The issue
    // stays terminal, so the guard must clear the reopen-pending flag. Otherwise
    // the terminal reaper and the archive route skip the rebuilt worktree forever.
    mockIssueService.getById.mockResolvedValue({ ...makeIssue(), status: "done" });
    mockIssueService.update.mockResolvedValue(null);

    const res = await request(createApp())
      .patch(`/api/issues/${issueId}`)
      .send({ comment: "hello" });

    expect(res.status).toBe(404);
    await vi.waitFor(() => {
      expect(
        mockExecutionWorkspaceService.clearReopenPendingConsumptionForUnconsumedReopen,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: closedWorkspaceId,
          issue: expect.objectContaining({ id: issueId }),
          expectedGeneration: 4,
        }),
      );
    }, { timeout: REOPEN_PENDING_WAIT_TIMEOUT_MS });
  });

  it("performs no workspace work when the service refuses after a concurrent close commits (SUP-15888)", async () => {
    // Forces the race interleaving at the route boundary: the route's terminal
    // read saw a live card (todo), then a concurrent close committed before the
    // service's conditional write. The service's write misses, its post-write
    // recheck sees the committed terminal status, and it returns the distinct
    // terminal refusal. Because the route only rebuilds the closed worktree
    // AFTER the write persists, the refusal performs no workspace work at all:
    // the reopen is never attempted, so no rebuilt worktree is published and no
    // reopen-pending flag is set that would need clearing. The workspace row
    // is left byte-identical to how the close left it.
    mockIssueService.getById.mockResolvedValue(makeIssue());
    mockIssueService.checkout.mockRejectedValue(
      conflict("Issue cannot be checked out because it is already closed", {
        code: "checkout_refused_terminal_status",
        issueId: issueId,
        status: "done",
      }),
    );

    const res = await request(createApp())
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["todo", "backlog", "blocked"],
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({
      code: "checkout_refused_terminal_status",
      details: { code: "checkout_refused_terminal_status", status: "done" },
    });
    expect(mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue).not.toHaveBeenCalled();
    expect(mockExecutionWorkspaceService.clearReopenPendingConsumptionForUnconsumedReopen).not.toHaveBeenCalled();
    await assertNoBackgroundClearWithinRetryWindow();
  });

  it("does not clear the reopen-pending flag when the checkout leaves the issue live", async () => {
    // The checkout moves the live issue forward and so consumes the reopened
    // worktree, letting the reaper clear the flag on its next cycle. The route
    // must not clear it here. SUP-15888: a terminal card never reaches this path —
    // it is refused at the route before any reopen.
    mockIssueService.getById.mockResolvedValue(makeIssue());
    mockIssueService.checkout.mockResolvedValue({ ...makeIssue(), status: "in_progress" });

    const res = await request(createApp())
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["todo", "backlog", "blocked"],
      });

    expect(res.status).toBe(200);
    await assertNoBackgroundClearWithinRetryWindow();
  });

  it("delegates the boundary check to the service and leaves no worktree when the card closed at the boundary (SUP-16162 redo)", async () => {
    // The route no longer re-reads the issue status on its own before rebuilding:
    // that read was a separate transaction and could not reserve the issue's live
    // state. Instead it marks the reopen requireLiveIssue so the service re-reads
    // the persisted status inside the same advisory-locked transaction that
    // publishes the active row. Here the checkout write persisted (live) but a
    // terminal close committed at the boundary, so the service refuses with
    // issue_not_live before publishing `active` or the reopen-pending fence. The
    // route must treat that as a no-op: it still answers the persisted checkout,
    // but publishes no worktree and has no fence to clear.
    mockIssueService.getById.mockResolvedValue(makeIssue());
    mockIssueService.checkout.mockResolvedValue({ ...makeIssue(), status: "in_progress" });
    mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue.mockResolvedValue({
      ok: false,
      code: "issue_not_live",
      message: "The issue is no longer live",
    });

    const res = await request(createApp())
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["todo", "backlog", "blocked"],
      });

    // The route hands the boundary to the service atomically, not via its own read.
    expect(mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        issue: expect.objectContaining({ id: issueId }),
        requireLiveIssue: true,
      }),
    );
    // The checkout write happened (200), but the terminal card got no worktree and
    // no reopen-pending fence to clear.
    expect(res.status).toBe(200);
    expect(mockIssueService.checkout).toHaveBeenCalledTimes(1);
    expect(
      mockExecutionWorkspaceService.clearReopenPendingConsumptionForUnconsumedReopen,
    ).not.toHaveBeenCalled();
    await assertNoBackgroundClearWithinRetryWindow();
  });

  it("clears the reopen-pending fence when a close commits after the reopen but before the response ends (SUP-15888 round 1)", async () => {
    // A narrower window the boundary check cannot see: the service's reopen
    // succeeded because the card was live at the reopen boundary, so the route
    // rebuilt the worktree and set the reopen-pending flag, but a concurrent
    // close commits after the reopen and before the response finishes. The cached
    // checkout status is still in_progress, so only a fresh status read at
    // response end lets the guard clear the fence; otherwise the rebuilt worktree
    // is left active/pending on a now-terminal card and the terminal reaper skips
    // it forever.
    mockIssueService.getById
      .mockResolvedValueOnce(makeIssue()) // initial read: live
      .mockResolvedValueOnce({ ...makeIssue(), status: "cancelled" }); // settle read: closed
    mockIssueService.checkout.mockResolvedValue({ ...makeIssue(), status: "in_progress" });

    const res = await request(createApp())
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["todo", "backlog", "blocked"],
      });

    expect(res.status).toBe(200);
    expect(
      mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue,
    ).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(
        mockExecutionWorkspaceService.clearReopenPendingConsumptionForUnconsumedReopen,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: closedWorkspaceId,
          issue: expect.objectContaining({ id: issueId }),
          expectedGeneration: 4,
        }),
      );
    }, { timeout: REOPEN_PENDING_WAIT_TIMEOUT_MS });
  });

  it("does not clear the reopen-pending flag when a concurrent request already reopened the workspace", async () => {
    // A concurrent request reopened the workspace first, so this request receives
    // reopened: false and never set the flag. It must not clear the flag that the
    // other request owns. Otherwise the reaper or the archive route can destroy
    // the rebuilt worktree while the other request still uses it.
    mockIssueService.getById.mockResolvedValue(makeIssue());
    mockExecutionWorkspaceService.reopenClosedIsolatedExecutionWorkspaceForIssue.mockResolvedValue({
      ok: true,
      reopened: false,
      workspace: { ...makeClosedWorkspace(), status: "active", closedAt: null },
      generation: 4,
    });
    mockIssueService.checkout.mockResolvedValue(null);

    const res = await request(createApp())
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["todo", "backlog", "blocked"],
      });

    expect(res.status).toBe(200);
    await assertNoBackgroundClearWithinRetryWindow();
  });

  it("retries the reopen-pending clear when the first attempt fails transiently", async () => {
    // The workspace reopens, but the comment update returns null, so the issue
    // stays terminal and the guard must clear the flag. A transient failure of the
    // first clear must not strand the flag; the guard retries until it succeeds.
    mockIssueService.getById.mockResolvedValue({ ...makeIssue(), status: "done" });
    mockIssueService.update.mockResolvedValue(null);
    mockExecutionWorkspaceService.clearReopenPendingConsumptionForUnconsumedReopen
      .mockRejectedValueOnce(new Error("transient database error"))
      .mockResolvedValue({ cleared: true });

    const res = await request(createApp())
      .patch(`/api/issues/${issueId}`)
      .send({ comment: "hello" });

    expect(res.status).toBe(404);
    await vi.waitFor(() => {
      expect(
        mockExecutionWorkspaceService.clearReopenPendingConsumptionForUnconsumedReopen.mock.calls.length,
      ).toBeGreaterThanOrEqual(2);
    }, { timeout: REOPEN_PENDING_WAIT_TIMEOUT_MS });
  });

  it("still allows non-comment board updates so the issue can be moved to a new workspace", async () => {
    mockIssueService.update.mockResolvedValue({
      ...makeIssue(),
      executionWorkspaceId: nextWorkspaceId,
    });

    const res = await request(createApp())
      .patch(`/api/issues/${issueId}`)
      .send({ executionWorkspaceId: nextWorkspaceId });

    expect(res.status).toBe(200);
    expect(res.body.executionWorkspaceId).toBe(nextWorkspaceId);
  });
});
