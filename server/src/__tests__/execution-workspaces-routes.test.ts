import { sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { executionWorkspaceRoutes } from "../routes/execution-workspaces.js";

vi.mock("../services/authorization.js", async (importActual) => ({
  ...await importActual<typeof import("../services/authorization.js")>(),
  executionWorkspaceReadSqlCondition: async () => sql<boolean>`true`,
  canActorReadExecutionWorkspace: async () => true,
}));

const mockExecutionWorkspaceService = vi.hoisted(() => ({
  list: vi.fn(),
  listOverview: vi.fn(),
  listSummaries: vi.fn(),
  getById: vi.fn(),
  getCloseReadiness: vi.fn(),
  archiveWorkspaceUnderLifecycleLock: vi.fn(),
  fenceClosedWorkspaceDestruction: vi.fn(),
  reconcileExecutionWorkspaceBranch: vi.fn(),
  update: vi.fn(),
}));

const mockWorkspaceOperationService = vi.hoisted(() => ({
  listForExecutionWorkspace: vi.fn(),
  createRecorder: vi.fn(),
  assertRuntimeControlAvailable: vi.fn(async () => undefined),
}));

const mockWorkspaceRuntimeLeaseService = vi.hoisted(() => ({
  claim: vi.fn(async () => ({ outcome: "created", ownerKey: "issue:issue-1", lease: null, reclaimedFrom: null })),
  release: vi.fn(async () => ({ released: false, ownerKey: null })),
  get: vi.fn(async () => null),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
}));
const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));

const mockEnvironmentRuntimeService = vi.hoisted(() => ({
  destroyReusableSandboxLeases: vi.fn(async () => undefined),
}));

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  executionWorkspaceService: () => mockExecutionWorkspaceService,
  heartbeatService: () => mockHeartbeatService,
  logActivity: mockLogActivity,
  workspaceOperationService: () => mockWorkspaceOperationService,
  workspaceRuntimeLeaseService: () => mockWorkspaceRuntimeLeaseService,
  LEASED_WORKSPACE_RUNTIME_ACTIONS: ["start", "stop", "restart", "repair"],
}));

vi.mock("../services/environment-runtime.js", () => ({
  environmentRuntimeService: () => mockEnvironmentRuntimeService,
}));

const mockWorkspaceRuntimeTeardown = vi.hoisted(() => ({
  stopRuntimeServicesForExecutionWorkspace: vi.fn(async () => undefined),
  cleanupExecutionWorkspaceArtifacts: vi.fn(async () => ({ cleaned: true, warnings: [] as string[] })),
  preserveUnpushedWorktreeCommits: vi.fn(),
}));

vi.mock("../services/workspace-runtime.js", async (importActual) => {
  const actual = await importActual<typeof import("../services/workspace-runtime.js")>();
  return {
    ...actual,
    stopRuntimeServicesForExecutionWorkspace:
      mockWorkspaceRuntimeTeardown.stopRuntimeServicesForExecutionWorkspace,
    cleanupExecutionWorkspaceArtifacts: mockWorkspaceRuntimeTeardown.cleanupExecutionWorkspaceArtifacts,
    preserveUnpushedWorktreeCommits: mockWorkspaceRuntimeTeardown.preserveUnpushedWorktreeCommits,
  };
});

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getExperimental: async () => ({ enableManagedSandboxOnly: false }),
  }),
}));

function createApp(
  actor: Record<string, unknown> = {
    type: "board",
    userId: "local-board",
    companyIds: ["company-1"],
    source: "session",
    isInstanceAdmin: false,
  },
  db: Record<string, unknown> = {} as Record<string, unknown>,
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", executionWorkspaceRoutes(db as any));
  app.use(errorHandler);
  return app;
}

/**
 * Minimal fake `db` covering the drizzle calls the archive route makes while deciding
 * whether to preserve unpushed commits: the source-issue identifier lookup, the system
 * comment insert, and the issue `updatedAt` touch. `inserts` records every comment value
 * so tests can assert what (if anything) was posted.
 */
function makeArchiveDb(opts: { identifier?: string | null } = {}) {
  const inserts: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const db: Record<string, unknown> = {
    select: () => ({
      from: () => ({
        where: () =>
          Promise.resolve(opts.identifier ? [{ identifier: opts.identifier }] : []),
      }),
    }),
    insert: (table: unknown) => ({
      values: (vals: Record<string, unknown>) => {
        inserts.push({ table, values: vals });
        return Promise.resolve();
      },
    }),
    update: () => ({
      set: () => ({
        where: () => Promise.resolve([]),
      }),
    }),
  };
  return { db, inserts };
}

describe("execution workspace routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      action: "company_scope:read",
      reason: "allow_test",
      explanation: "Allowed by test mock.",
    });
    mockExecutionWorkspaceService.list.mockResolvedValue([]);
    mockExecutionWorkspaceService.listOverview.mockResolvedValue({
      items: [],
      total: 0,
      limit: 50,
      offset: 0,
      hasMore: false,
      nextOffset: null,
    });
    mockExecutionWorkspaceService.listSummaries.mockResolvedValue([
      {
        id: "workspace-1",
        name: "Alpha",
        mode: "isolated_workspace",
        projectWorkspaceId: null,
      },
    ]);
    mockExecutionWorkspaceService.getById.mockResolvedValue(null);
    mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch.mockResolvedValue(null);
    mockHeartbeatService.wakeup.mockResolvedValue(null);
  });

  it("uses summary mode for lightweight workspace lookups", async () => {
    const res = await request(createApp())
      .get("/api/companies/company-1/execution-workspaces?summary=true&reuseEligible=true");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        id: "workspace-1",
        name: "Alpha",
        mode: "isolated_workspace",
        projectWorkspaceId: null,
      },
    ]);
    expect(mockExecutionWorkspaceService.listSummaries).toHaveBeenCalledWith("company-1", {
      ids: undefined,
      readCondition: expect.anything(),
      projectId: undefined,
      projectWorkspaceId: undefined,
      issueId: undefined,
      status: undefined,
      reuseEligible: true,
      selectableForTask: false,
    });
    expect(mockExecutionWorkspaceService.list).not.toHaveBeenCalled();
  });

  it("delegates bounded workspace overview queries", async () => {
    const res = await request(createApp())
      .get("/api/companies/company-1/workspace-overview?status=active,idle&limit=25&offset=10");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      items: [],
      total: 0,
      limit: 50,
      offset: 0,
      hasMore: false,
      nextOffset: null,
    });
    expect(mockExecutionWorkspaceService.listOverview).toHaveBeenCalledWith("company-1", {
      status: ["active", "idle"],
      limit: 25,
      offset: 10,
    }, expect.anything());
  });

  it("bounds summary discovery after company and visibility checks", async () => {
    const cursor = "00000000-0000-4000-8000-000000000001";
    const res = await request(createApp())
      .get(`/api/companies/company-1/execution-workspaces?summary=true&selectableForTask=true&limit=51&cursor=${cursor}`);
    expect(res.status).toBe(200);
    expect(mockExecutionWorkspaceService.listSummaries).toHaveBeenCalledWith("company-1", expect.objectContaining({
      readCondition: expect.anything(), selectableForTask: true,
    }), { limit: 51, cursor });
    expect(mockExecutionWorkspaceService.list).not.toHaveBeenCalled();
  });

  it.each(["limit=1000", "limit=0", "limit=1.5", "cursor=invalid"])("rejects invalid summary pagination (%s)", async query => {
    const res = await request(createApp()).get(`/api/companies/company-1/execution-workspaces?summary=true&${query}`);
    expect(res.status).toBe(422);
    expect(mockExecutionWorkspaceService.listSummaries).not.toHaveBeenCalled();
  });

  it("passes distinct requested ids to summary reads with the read condition", async () => {
    const first = "00000000-0000-4000-8000-000000000001";
    const second = "00000000-0000-4000-8000-000000000002";
    const res = await request(createApp())
      .get(`/api/companies/company-1/execution-workspaces?summary=true&ids=${second},${first},${second}`);
    expect(res.status).toBe(200);
    expect(mockExecutionWorkspaceService.listSummaries).toHaveBeenCalledWith("company-1", expect.objectContaining({
      ids: [second, first],
      readCondition: expect.anything(),
    }));
    expect(mockExecutionWorkspaceService.list).not.toHaveBeenCalled();
  });

  it.each([
    ["a non-uuid id", "ids=not-a-uuid"],
    ["an empty list", "ids="],
    ["only separators", "ids=,,"],
    ["more than 100 ids", `ids=${Array.from({ length: 101 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`).join(",")}`],
  ])("rejects summary ids with %s", async (_label, query) => {
    const res = await request(createApp()).get(`/api/companies/company-1/execution-workspaces?summary=true&${query}`);
    expect(res.status).toBe(422);
    expect(mockExecutionWorkspaceService.listSummaries).not.toHaveBeenCalled();
  });

  it("rejects invalid workspace overview pagination", async () => {
    const res = await request(createApp())
      .get("/api/companies/company-1/workspace-overview?limit=1000");

    expect(res.status).toBe(422);
    expect(mockExecutionWorkspaceService.listOverview).not.toHaveBeenCalled();
  });

  it.each([
    ["forward", { mode: "forward" }],
    ["override", { mode: "override", reason: "operator break-glass" }],
    ["quarantine_restore", { mode: "quarantine_restore", reason: "rescue dirty branch" }],
  ])("rejects agent actors for %s branch reconciliation", async (_mode, body) => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
    });

    const res = await request(createApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_jwt",
      runId: "run-1",
    }))
      .post("/api/execution-workspaces/workspace-1/reconcile-branch")
      .send(body);

    expect(res.status).toBe(403);
    expect(mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("logs branch reconciliation activity after the service operation succeeds", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
    });
    mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch.mockResolvedValue({
      workspace: {
        id: "workspace-1",
        companyId: "company-1",
        sourceIssueId: "issue-1",
        branchName: "feature/current",
      },
      inspection: {
        fingerprint: "workspace_incoherence:v1:sha256:test",
        worktreePath: "/tmp/worktree",
        repoRoot: "/tmp/repo",
        fromBranch: "feature/recorded",
        toBranch: "feature/current",
        fromSha: "1111111",
        toSha: "2222222",
        ancestryVerdict: "ancestor",
        cleanliness: "clean",
        statusEntryCount: 0,
        plainLanguageReason: "forward",
      },
      recoveryAction: {
        id: "recovery-1",
      },
      auditCommentId: "comment-1",
    });

    const res = await request(createApp())
      .post("/api/execution-workspaces/workspace-1/reconcile-branch")
      .send({ mode: "forward" });

    expect(res.status).toBe(200);
    expect(mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch).toHaveBeenCalledWith("workspace-1", {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "execution_workspace.branch_reconciled",
      entityType: "execution_workspace",
      entityId: "workspace-1",
      details: expect.objectContaining({
        mode: "forward",
        fromBranch: "feature/recorded",
        toBranch: "feature/current",
        fromSha: "1111111",
        toSha: "2222222",
        ancestryVerdict: "ancestor",
        fingerprint: "workspace_incoherence:v1:sha256:test",
        sourceIssueId: "issue-1",
        auditCommentId: "comment-1",
        recoveryActionId: "recovery-1",
      }),
    }));
  });

  it("accepts quarantine_restore, logs the rescue ref, and wakes the restored source issue", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
    });
    mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch.mockResolvedValue({
      workspace: {
        id: "workspace-1",
        companyId: "company-1",
        sourceIssueId: "issue-1",
        branchName: "feature/recorded",
      },
      inspection: {
        fingerprint: "workspace_incoherence:v1:sha256:dirty",
        worktreePath: "/tmp/worktree",
        repoRoot: "/tmp/repo",
        fromBranch: "feature/recorded",
        toBranch: "feature/live",
        fromSha: "1111111",
        toSha: "2222222",
        ancestryVerdict: "diverged",
        cleanliness: "dirty",
        statusEntryCount: 2,
        plainLanguageReason: "dirty live branch",
      },
      recoveryAction: {
        id: "recovery-1",
      },
      auditCommentId: "comment-1",
      rescueRef: {
        branchName: "paperclip/rescue/PAP-123/20260709T120000Z",
        commitSha: "3333333",
        fileCount: 2,
        sourceAuditCommentId: "comment-0",
        claimantAuditCommentId: null,
      },
      restoredSourceIssue: {
        id: "issue-1",
        companyId: "company-1",
        status: "todo",
        assigneeAgentId: "agent-1",
      },
      sourceIssueStatusChanged: true,
    });

    const res = await request(createApp())
      .post("/api/execution-workspaces/workspace-1/reconcile-branch")
      .send({ mode: "quarantine_restore" });

    expect(res.status).toBe(200);
    expect(mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch).toHaveBeenCalledWith("workspace-1", {
      mode: "quarantine_restore",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "execution_workspace.branch_reconciled",
      entityType: "execution_workspace",
      entityId: "workspace-1",
      details: expect.objectContaining({
        mode: "quarantine_restore",
        fingerprint: "workspace_incoherence:v1:sha256:dirty",
        recoveryActionId: "recovery-1",
        rescueRef: expect.objectContaining({
          branchName: "paperclip/rescue/PAP-123/20260709T120000Z",
          commitSha: "3333333",
        }),
        sourceIssueStatus: "todo",
      }),
    }));
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith("agent-1", expect.objectContaining({
      source: "automation",
      reason: "issue_recovery_action_restored",
      payload: expect.objectContaining({
        issueId: "issue-1",
        recoveryActionId: "recovery-1",
        executionWorkspaceId: "workspace-1",
        rescueRef: "paperclip/rescue/PAP-123/20260709T120000Z",
        mutation: "execution_workspace_quarantine_restore",
      }),
      contextSnapshot: expect.objectContaining({
        issueId: "issue-1",
        taskId: "issue-1",
        wakeReason: "issue_recovery_action_restored",
        source: "execution_workspace.quarantine_restore",
        recoveryActionId: "recovery-1",
        executionWorkspaceId: "workspace-1",
        rescueRef: "paperclip/rescue/PAP-123/20260709T120000Z",
      }),
    }));
  });

  it("wakes a restored in_review agent participant after quarantine_restore", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
    });
    mockExecutionWorkspaceService.reconcileExecutionWorkspaceBranch.mockResolvedValue({
      workspace: {
        id: "workspace-1",
        companyId: "company-1",
        sourceIssueId: "issue-1",
        branchName: "feature/recorded",
      },
      inspection: {
        fingerprint: "workspace_incoherence:v1:sha256:dirty",
        worktreePath: "/tmp/worktree",
        repoRoot: "/tmp/repo",
        fromBranch: "feature/recorded",
        toBranch: "feature/live",
        fromSha: "1111111",
        toSha: "2222222",
        ancestryVerdict: "diverged",
        cleanliness: "dirty",
        statusEntryCount: 2,
        plainLanguageReason: "dirty live branch",
      },
      recoveryAction: {
        id: "recovery-1",
      },
      auditCommentId: "comment-1",
      rescueRef: null,
      restoredSourceIssue: {
        id: "issue-1",
        companyId: "company-1",
        status: "in_review",
        assigneeAgentId: "reviewer-agent-1",
      },
      sourceIssueStatusChanged: true,
    });

    const res = await request(createApp())
      .post("/api/execution-workspaces/workspace-1/reconcile-branch")
      .send({ mode: "quarantine_restore" });

    expect(res.status).toBe(200);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({
        sourceIssueStatus: "in_review",
      }),
    }));
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith("reviewer-agent-1", expect.objectContaining({
      reason: "issue_recovery_action_restored",
      payload: expect.objectContaining({
        issueId: "issue-1",
        mutation: "execution_workspace_quarantine_restore",
      }),
      contextSnapshot: expect.objectContaining({
        issueId: "issue-1",
        wakeReason: "issue_recovery_action_restored",
        source: "execution_workspace.quarantine_restore",
      }),
    }));
  });

  it("returns 409 and skips destructive cleanup when the archive hits a reopen-pending workspace", async () => {
    // A reopen published the workspace active while its source issue is still
    // terminal. The archive control must return 409 before any lease teardown,
    // runtime-service stop, or artifact cleanup, so it never removes the rebuilt
    // worktree.
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "active",
      mode: "isolated_workspace",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "reopen_pending",
    });

    const res = await request(createApp())
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "archived" });

    expect(res.status).toBe(409);
    expect(mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock).toHaveBeenCalledTimes(1);
    // The destruction fence never runs, so no worktree is removed.
    expect(mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction).not.toHaveBeenCalled();
  });

  it("archives when aheadCount > 0 but there are no unpushed commits to preserve (nothing to preserve)", async () => {
    // `aheadCount` is measured vs baseRef, so a squash-merged branch reads ahead-forever even
    // though `rev-list HEAD --not --remotes` is empty. The archive must proceed, and no
    // system comment may be posted.
    const archivedWorkspace = {
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "archived",
      mode: "isolated_workspace",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    };
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      ...archivedWorkspace,
      status: "active",
      providerType: "git_worktree",
      branchName: "feature-branch",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
      git: { aheadCount: 3, repoRoot: "/repo", workspacePath: "/ws" },
    });
    // rev-list HEAD --not --remotes is empty: nothing to preserve, warning is null.
    mockWorkspaceRuntimeTeardown.preserveUnpushedWorktreeCommits.mockResolvedValue({
      preserved: false,
      preservedRef: null,
      commitSha: null,
      warning: null,
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: archivedWorkspace,
      capturedGeneration: 3,
    });
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockResolvedValue({
      skippedReopened: false,
      result: { cleaned: true, warnings: [] },
    });

    const { db, inserts } = makeArchiveDb({ identifier: "SUP-14979" });
    const res = await request(createApp(undefined, db))
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "archived" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("archived");
    expect(mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock).toHaveBeenCalledTimes(1);
    // No system comment is posted on the nothing-to-preserve path.
    expect(inserts).toHaveLength(0);
  });

  it("passes the board actor, reason, and archive instant into the archive detach", async () => {
    // A shared-workspace archive must detach inside the archive transaction,
    // carrying the board actor, the requested cleanup reason, and the
    // archive instant the row timestamp must equal.
    const archivedWorkspace = {
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "archived",
      mode: "shared_workspace",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    };
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      ...archivedWorkspace,
      status: "active",
      providerType: "git_worktree",
      branchName: "feature-branch",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: archivedWorkspace,
      capturedGeneration: 3,
    });
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockResolvedValue({
      skippedReopened: false,
      result: { cleaned: true, warnings: [] },
    });

    const res = await request(createApp())
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "archived", cleanupReason: "board_close" });

    expect(res.status).toBe(200);
    expect(mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock).toHaveBeenCalledTimes(1);
    const [call] = mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mock.calls;
    expect(call[0]).toMatchObject({
      id: "workspace-1",
      closedAt: expect.any(Date),
    });
    expect(call[0].detach).toMatchObject({
      companyId: "company-1",
      detachOpenIssues: true,
      cleanupReason: "board_close",
      cause: "direct_archive",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
        agentApiKeyId: null,
        boardApiKeyId: null,
      },
    });
    expect(call[0].detach.archivedAt).toBe(call[0].closedAt);
  });

  it("forwards a non-null agent id from an agent-key actor into the archive detach", async () => {
    // P21 guard: the archive detach must carry the requesting agent's
    // identifier. Nulling it at the route hands the audit a row whose agent
    // column cannot name the actor that caused the archive.
    const archivedWorkspace = {
      id: "workspace-agent-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "archived",
      mode: "shared_workspace",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    };
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      ...archivedWorkspace,
      status: "active",
      providerType: "git_worktree",
      branchName: "feature-branch",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: archivedWorkspace,
      capturedGeneration: 3,
    });
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockResolvedValue({
      skippedReopened: false,
      result: { cleaned: true, warnings: [] },
    });

    const res = await request(createApp({
      type: "agent",
      agentId: "agent-2222",
      runId: "run-3333",
      companyId: "company-1",
      source: "agent_key",
    }))
      .patch("/api/execution-workspaces/workspace-agent-1")
      .send({ status: "archived", cleanupReason: "agent_close" });

    expect(res.status).toBe(200);
    const [call] = mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mock.calls;
    expect(call[0].detach).toMatchObject({
      companyId: "company-1",
      detachOpenIssues: true,
      cleanupReason: "agent_close",
      cause: "direct_archive",
      actor: {
        actorType: "agent",
        actorId: "agent-2222",
        agentId: "agent-2222",
        runId: "run-3333",
        agentApiKeyId: null,
        boardApiKeyId: null,
      },
    });
    expect(call[0].detach.archivedAt).toBe(call[0].closedAt);
  });

  it("forwards a non-null run id from an agent-key actor into the archive detach", async () => {
    // P22 guard: the archive detach must carry the requesting run's
    // identifier. Nulling it at the route drops the run correlation (and the
    // responsible-user fallback input) before activity persistence.
    const archivedWorkspace = {
      id: "workspace-agent-2",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "archived",
      mode: "shared_workspace",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    };
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      ...archivedWorkspace,
      status: "active",
      providerType: "git_worktree",
      branchName: "feature-branch",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: archivedWorkspace,
      capturedGeneration: 3,
    });
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockResolvedValue({
      skippedReopened: false,
      result: { cleaned: true, warnings: [] },
    });

    const res = await request(createApp({
      type: "agent",
      agentId: "agent-2222",
      runId: "run-3333",
      companyId: "company-1",
      source: "agent_key",
    }))
      .patch("/api/execution-workspaces/workspace-agent-2")
      .send({ status: "archived", cleanupReason: "agent_close" });

    expect(res.status).toBe(200);
    const [call] = mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mock.calls;
    expect(call[0].detach).toMatchObject({
      companyId: "company-1",
      detachOpenIssues: true,
      cleanupReason: "agent_close",
      cause: "direct_archive",
      actor: {
        actorType: "agent",
        actorId: "agent-2222",
        agentId: "agent-2222",
        runId: "run-3333",
        agentApiKeyId: null,
        boardApiKeyId: null,
      },
    });
    expect(call[0].detach.archivedAt).toBe(call[0].closedAt);
  });

  it("forwards a board key id from a board-key actor into the archive detach", async () => {
    // A board-key archive must carry the request key id into the detach so
    // the card-side row attributes the close to the key that caused it.
    const boardKeyId = "11111111-1111-4111-8111-111111111111";
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "active",
      mode: "shared_workspace",
      providerType: "git_worktree",
      branchName: "feature-branch",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: { id: "workspace-1", companyId: "company-1", status: "archived" },
      capturedGeneration: 3,
    });
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockResolvedValue({
      skippedReopened: false,
      result: { cleaned: true, warnings: [] },
    });

    const res = await request(createApp({
      type: "board",
      userId: "board-user",
      source: "board_key",
      keyId: boardKeyId,
      companyIds: ["company-1"],
      isInstanceAdmin: false,
    }))
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "archived", cleanupReason: "board_close" });

    expect(res.status).toBe(200);
    const [call] = mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mock.calls;
    expect(call[0].detach.actor).toEqual({
      actorType: "user",
      actorId: "board-user",
      agentId: null,
      runId: null,
      agentApiKeyId: null,
      boardApiKeyId: boardKeyId,
    });
  });

  it("forwards agent and key ids from an agent-key actor into the archive detach", async () => {
    // An agent-key archive must carry the agent and key ids into the detach
    // so the service can resolve the responsible user to the key owner.
    // The key id itself is not stored on the row; only the board key id is.
    const agentId = "22222222-2222-4222-8222-222222222222";
    const agentKeyId = "33333333-3333-4333-8333-333333333333";
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "active",
      mode: "shared_workspace",
      providerType: "git_worktree",
      branchName: "feature-branch",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: { id: "workspace-1", companyId: "company-1", status: "archived" },
      capturedGeneration: 3,
    });
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockResolvedValue({
      skippedReopened: false,
      result: { cleaned: true, warnings: [] },
    });

    const res = await request(createApp({
      type: "agent",
      agentId,
      source: "agent_key",
      keyId: agentKeyId,
      companyId: "company-1",
      companyIds: ["company-1"],
      isInstanceAdmin: false,
    }))
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "archived", cleanupReason: "board_close" });

    expect(res.status).toBe(200);
    const [call] = mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mock.calls;
    expect(call[0].detach.actor).toEqual({
      actorType: "agent",
      actorId: agentId,
      agentId,
      runId: null,
      agentApiKeyId: agentKeyId,
      boardApiKeyId: null,
    });
  });

  it("forwards an agent key id alongside a run id into the archive detach", async () => {
    // A13 guard: when the request carries both a run id and an agent key,
    // the archive detach must still carry the key. Dropping it whenever a
    // run id is present loses key attribution and misroutes responsibility.
    const agentId = "44444444-4444-4222-8222-222222222222";
    const runId = "55555555-5555-4333-8333-333333333333";
    const agentKeyId = "66666666-6666-4444-8444-444444444444";
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-agent-run-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "active",
      mode: "shared_workspace",
      providerType: "git_worktree",
      branchName: "feature-branch",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: { id: "workspace-agent-run-1", companyId: "company-1", status: "archived" },
      capturedGeneration: 3,
    });
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockResolvedValue({
      skippedReopened: false,
      result: { cleaned: true, warnings: [] },
    });

    const res = await request(createApp({
      type: "agent",
      agentId,
      runId,
      source: "agent_key",
      keyId: agentKeyId,
      companyId: "company-1",
      companyIds: ["company-1"],
      isInstanceAdmin: false,
    }))
      .patch("/api/execution-workspaces/workspace-agent-run-1")
      .send({ status: "archived", cleanupReason: "agent_run_close" });

    expect(res.status).toBe(200);
    const archiveCalls = mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mock.calls;
    expect(archiveCalls).toHaveLength(1);
    const [call] = archiveCalls;
    expect(call[0].detach).toMatchObject({
      companyId: "company-1",
      detachOpenIssues: true,
      cleanupReason: "agent_run_close",
      cause: "direct_archive",
      actor: {
        actorType: "agent",
        actorId: agentId,
        agentId,
        runId,
        agentApiKeyId: agentKeyId,
        boardApiKeyId: null,
      },
    });
    expect(call[0].detach.archivedAt).toBe(call[0].closedAt);
  });

  it("forwards a board key id alongside a run id into the archive detach", async () => {
    // B13 guard: when the request carries both a run id and a board key,
    // the archive detach must still carry the key so the card-side row
    // names it. Dropping it whenever a run id is present loses the row's
    // key correlation.
    const boardKeyId = "77777777-7777-4111-8111-111111111111";
    const runId = "88888888-8888-4333-8333-333333333333";
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-board-run-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "active",
      mode: "shared_workspace",
      providerType: "git_worktree",
      branchName: "feature-branch",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: { id: "workspace-board-run-1", companyId: "company-1", status: "archived" },
      capturedGeneration: 3,
    });
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockResolvedValue({
      skippedReopened: false,
      result: { cleaned: true, warnings: [] },
    });

    const res = await request(createApp({
      type: "board",
      userId: "board-user",
      runId,
      source: "board_key",
      keyId: boardKeyId,
      companyIds: ["company-1"],
      isInstanceAdmin: false,
    }))
      .patch("/api/execution-workspaces/workspace-board-run-1")
      .send({ status: "archived", cleanupReason: "board_run_close" });

    expect(res.status).toBe(200);
    const archiveCalls = mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mock.calls;
    expect(archiveCalls).toHaveLength(1);
    const [call] = archiveCalls;
    expect(call[0].detach).toMatchObject({
      companyId: "company-1",
      detachOpenIssues: true,
      cleanupReason: "board_run_close",
      cause: "direct_archive",
      actor: {
        actorType: "user",
        actorId: "board-user",
        agentId: null,
        runId,
        agentApiKeyId: null,
        boardApiKeyId: boardKeyId,
      },
    });
    expect(call[0].detach.archivedAt).toBe(call[0].closedAt);
  });

  it("archives without a detach spec for non-shared modes", async () => {
    // Only shared workspaces detach cards on direct archive. Other modes
    // must not gain a detach spec.
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "active",
      mode: "isolated_workspace",
      providerType: "git_worktree",
      branchName: "feature-branch",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: { id: "workspace-1", companyId: "company-1", status: "archived" },
      capturedGeneration: 3,
    });
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockResolvedValue({
      skippedReopened: false,
      result: { cleaned: true, warnings: [] },
    });

    const res = await request(createApp())
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "archived" });

    expect(res.status).toBe(200);
    expect(mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock).toHaveBeenCalledTimes(1);
    const [call] = mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mock.calls;
    expect(call[0]).not.toHaveProperty("detach");
  });

  it("archives and posts a preserved-commits comment when unpushed commits are preserved", async () => {
    const archivedWorkspace = {
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "archived",
      mode: "isolated_workspace",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    };
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      ...archivedWorkspace,
      status: "active",
      providerType: "git_worktree",
      branchName: "feature-branch",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
      git: { aheadCount: 3, repoRoot: "/repo", workspacePath: "/ws" },
    });
    mockWorkspaceRuntimeTeardown.preserveUnpushedWorktreeCommits.mockResolvedValue({
      preserved: true,
      preservedRef: "refs/preserved/SUP-14979/feature-branch",
      commitSha: "abc123",
      warning: null,
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: archivedWorkspace,
      capturedGeneration: 3,
    });
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockResolvedValue({
      skippedReopened: false,
      result: { cleaned: true, warnings: [] },
    });

    const { db, inserts } = makeArchiveDb({ identifier: "SUP-14979" });
    const res = await request(createApp(undefined, db))
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "archived" });

    expect(res.status).toBe(200);
    expect(inserts).toHaveLength(1);
    expect(String(inserts[0].values.body)).toContain("Preserved unpushed commits");
  });

  it("refuses with 409 and posts the real push error when preservation genuinely fails", async () => {
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "active",
      mode: "isolated_workspace",
      providerType: "git_worktree",
      branchName: "feature-branch",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
      git: { aheadCount: 3, repoRoot: "/repo", workspacePath: "/ws" },
    });
    const realPushError =
      "Could not push unpushed commits to preservation ref refs/preserved/SUP-14979/feature-branch: remote rejected";
    mockWorkspaceRuntimeTeardown.preserveUnpushedWorktreeCommits.mockResolvedValue({
      preserved: false,
      preservedRef: null,
      commitSha: "abc123",
      warning: realPushError,
    });

    const { db, inserts } = makeArchiveDb({ identifier: "SUP-14979" });
    const res = await request(createApp(undefined, db))
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "archived" });

    expect(res.status).toBe(409);
    // A genuine failure must never reach the archive.
    expect(mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock).not.toHaveBeenCalled();
    // The system comment carries the REAL push error, not "Unknown preservation failure".
    expect(inserts).toHaveLength(1);
    expect(String(inserts[0].values.body)).toContain(realPushError);
    expect(String(inserts[0].values.body)).not.toContain("Unknown preservation failure");
    // 409 body keeps closeReadiness and preservation unchanged in shape.
    expect(res.body).toHaveProperty("closeReadiness");
    expect(res.body).toHaveProperty("preservation");
    expect(res.body.preservation).toEqual({
      preserved: false,
      preservedRef: null,
      commitSha: "abc123",
      warning: realPushError,
    });
  });

  it("destroys the reusable sandbox leases inside the destruction fence when the archive wins", async () => {
    // The archive wins the lifecycle race. The fence runs the destroy callback,
    // so the reusable sandbox lease teardown runs with the worktree teardown.
    const archivedWorkspace = {
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "archived",
      mode: "isolated_workspace",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    };
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      ...archivedWorkspace,
      status: "active",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: archivedWorkspace,
      capturedGeneration: 3,
    });
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockImplementation(
      async ({ destroy }: { destroy: () => Promise<unknown> }) => ({
        skippedReopened: false,
        result: await destroy(),
      }),
    );

    const res = await request(createApp())
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "archived" });

    expect(res.status).toBe(200);
    // The lease teardown runs inside the fence, so it uses the closed-workspace
    // failure reason and targets the archived row.
    expect(mockEnvironmentRuntimeService.destroyReusableSandboxLeases).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: "company-1",
        executionWorkspaceId: "workspace-1",
        failureReason: "execution_workspace_closed",
      }),
    );
  });

  it("keeps the reusable sandbox leases when a reopen makes the fence skip the archive teardown", async () => {
    // A reopen raised the lifecycle generation after the archive captured its
    // own generation. The fence skips the destroy callback and keeps the
    // reopened row, so the lease teardown must not run. Before the fix the lease
    // teardown ran before the fence, so an overlapping reopen lost its leases.
    const archivedWorkspace = {
      id: "workspace-1",
      companyId: "company-1",
      sourceIssueId: "issue-1",
      status: "archived",
      mode: "isolated_workspace",
      projectWorkspaceId: null,
      projectId: null,
      cwd: "/tmp/worktree",
    };
    mockExecutionWorkspaceService.getById.mockResolvedValue({
      ...archivedWorkspace,
      status: "active",
    });
    mockExecutionWorkspaceService.getCloseReadiness.mockResolvedValue({
      state: "ready",
      blockingReasons: [],
    });
    mockExecutionWorkspaceService.archiveWorkspaceUnderLifecycleLock.mockResolvedValue({
      outcome: "archived",
      workspace: archivedWorkspace,
      capturedGeneration: 3,
    });
    // The fence detects the reopen and never runs the destroy callback.
    mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction.mockResolvedValue({
      skippedReopened: true,
    });

    const res = await request(createApp())
      .patch("/api/execution-workspaces/workspace-1")
      .send({ status: "archived" });

    expect(res.status).toBe(200);
    expect(mockExecutionWorkspaceService.fenceClosedWorkspaceDestruction).toHaveBeenCalledTimes(1);
    // The reopen keeps its reusable leases because the fence skipped the destroy.
    expect(mockEnvironmentRuntimeService.destroyReusableSandboxLeases).not.toHaveBeenCalled();
  });

  describe("SUP-24409: a workspace row cannot be pointed at a protected base branch", () => {
    /** A fake db whose only read is the project-workspace ref lookup. */
    function refsDb(refs: Array<{ defaultRef: string | null; repoRef: string | null }>) {
      return { select: () => ({ from: () => ({ where: () => Promise.resolve(refs) }) }) };
    }

    function givenWorkspace(overrides: Record<string, unknown> = {}) {
      mockExecutionWorkspaceService.getById.mockResolvedValue({
        id: "workspace-1",
        companyId: "company-1",
        projectId: "project-1",
        sourceIssueId: "issue-1",
        status: "active",
        mode: "isolated_workspace",
        baseRef: "origin/develop",
        branchName: "PAP-1-own-work",
        ...overrides,
      });
      mockExecutionWorkspaceService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
        id: "workspace-1",
        companyId: "company-1",
        ...patch,
      }));
    }

    async function patchBranch(body: Record<string, unknown>, refs: Array<{ defaultRef: string | null; repoRef: string | null }> = []) {
      return request(createApp(undefined, refsDb(refs))).patch("/api/execution-workspaces/workspace-1").send(body);
    }

    it.each([
      ["the fold branch", { branchName: "fold/tea-patches-v2026.722.0" }, []],
      ["the row's base ref", { branchName: "develop" }, []],
      ["a base ref sent in the same patch", { branchName: "release", baseRef: "origin/release" }, []],
      ["the project's default ref", { branchName: "main" }, [{ defaultRef: "main", repoRef: null }]],
      ["the project's repo ref", { branchName: "trunk" }, [{ defaultRef: null, repoRef: "trunk" }]],
    ] as const)("refuses %s with 422 and writes nothing", async (_label, body, refs) => {
      givenWorkspace();

      const res = await patchBranch(body, [...refs]);

      expect(res.status).toBe(422);
      expect(mockExecutionWorkspaceService.update).not.toHaveBeenCalled();
    });

    it("accepts the card's own branch", async () => {
      givenWorkspace();

      const res = await patchBranch({ branchName: "PAP-1-rebased-work" }, [{ defaultRef: "main", repoRef: "main" }]);

      expect(res.status).toBe(200);
      expect(mockExecutionWorkspaceService.update).toHaveBeenCalledWith("workspace-1", { branchName: "PAP-1-rebased-work" });
    });

    it("leaves an unchanged branch alone, so a project_primary row on the default branch stays editable", async () => {
      givenWorkspace({ mode: "project_primary", baseRef: "origin/main", branchName: "main" });

      const res = await patchBranch({ name: "Primary checkout", branchName: "main" }, [{ defaultRef: "main", repoRef: "main" }]);

      expect(res.status).toBe(200);
      expect(mockExecutionWorkspaceService.update).toHaveBeenCalledWith("workspace-1", { name: "Primary checkout", branchName: "main" });
    });

    it("accepts clearing the branch", async () => {
      givenWorkspace();

      const res = await patchBranch({ branchName: null });

      expect(res.status).toBe(200);
      expect(mockExecutionWorkspaceService.update).toHaveBeenCalledWith("workspace-1", { branchName: null });
    });

    // The standard protected classes hold with no configuration naming them.
    it.each([
      "main", "master", "release/1.2", "releases/v1", "hotfix/urgent", "fold/anything", "fold-sync/2026.11",
    ])("refuses %s with 422 even when no ref configuration names it", async (branchName) => {
      givenWorkspace({ baseRef: null });

      const res = await patchBranch({ branchName });

      expect(res.status).toBe(422);
      expect(mockExecutionWorkspaceService.update).not.toHaveBeenCalled();
    });

    it("refuses a branch change on a project_primary row, which is never a delivery row", async () => {
      givenWorkspace({ mode: "project_primary", baseRef: null, branchName: null });

      const res = await patchBranch({ branchName: "PAP-1-own-work" });

      expect(res.status).toBe(422);
      expect(mockExecutionWorkspaceService.update).not.toHaveBeenCalled();
    });

    it("refuses the project default branch stored as refs/heads/<branch>", async () => {
      givenWorkspace({ baseRef: null });

      const res = await patchBranch({ branchName: "trunk" }, [{ defaultRef: "refs/heads/trunk", repoRef: null }]);

      expect(res.status).toBe(422);
      expect(mockExecutionWorkspaceService.update).not.toHaveBeenCalled();
    });

    it("does not protect a bare name that is only the last segment of a namespaced local ref", async () => {
      givenWorkspace({ baseRef: null });

      const res = await patchBranch({ branchName: "trunk" }, [{ defaultRef: "refs/heads/team/trunk", repoRef: null }]);

      expect(res.status).toBe(200);
    });
  });
});
