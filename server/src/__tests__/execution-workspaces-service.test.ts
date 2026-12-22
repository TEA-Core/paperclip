import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import * as localServiceSupervisor from "../services/local-service-supervisor.js";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  agentApiKeys,
  applyPendingMigrations,
  agents,
  authUsers,
  boardApiKeys,
  companies,
  createDb,
  databaseWorkPending,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueReferenceMentions,
  issueRecoveryActions,
  issueWorkProducts,
  issues,
  projectWorkspaces,
  projects,
  subscribeDatabaseWork,
  withDedicatedDbConnection,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { publishActivity } from "../services/activity-log.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import type { ActivityPublication } from "../types/activity-publication.js";
import { environmentService } from "../services/environments.js";

// Fail loudly when the close under test never reaches its fenced archive
// write: the forced-race test gates the concurrent winner write on proof that
// the loser is blocked on the row lock, so a lock that never arrives is a
// broken test, never a pass through the ordinary branch.
async function waitForBlockedTuple(
  runner: { execute: (query: SQL) => Promise<unknown> },
  relation: string,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // A row-locked waiter surfaces as an ungranted tuple lock, while an
    // updater blocked behind a SELECT FOR UPDATE holder waits on the
    // holder's transaction id (observed via pg_stat_activity). Either
    // proves the close is parked inside its fenced write.
    const result = await runner.execute(sql`SELECT EXISTS (
      SELECT 1 FROM pg_locks WHERE NOT granted AND pid <> pg_backend_pid()
        AND (locktype = 'transactionid'
          OR (locktype = 'tuple' AND relation = ${relation}::regclass))
    ) AS blocked`);
    const rows = (Array.isArray(result) ? result : (result as { rows: unknown }).rows) as Array<{
      blocked: boolean;
    }>;
    if (rows[0]?.blocked) return;
    if (Date.now() > deadline) {
      throw new Error(`test hook: no backend blocked on the ${relation} row lock within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
import { selectHeartbeatEnvironment } from "../services/heartbeat/environment-selection.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { cleanupExecutionWorkspaceArtifacts, realizeExecutionWorkspace } from "../services/workspace-runtime.js";
import { logger } from "../middleware/logger.js";
import {
  detachIssuesFromClosedExecutionWorkspace,
  decideReprovisionProceed,
  EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY,
  EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY,
  EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY,
  executionWorkspaceService,
  deriveExecutionWorkspaceDeliveryState,
  formatTerminalWorkspaceReaperSkipLogLine,
  mergeExecutionWorkspaceConfig,
  metadataHasReopenPendingConsumption,
  readExecutionWorkspaceConfig,
  readMetadataReopenPendingConsumptionSince,
  TERMINAL_CLEANUP_ESCALATION_BATCH_LIMIT,
  TERMINAL_CLEANUP_MAX_ATTEMPTS,
  TERMINAL_CLEANUP_RETRY_BACKOFF_BASE_MS,
} from "../services/execution-workspaces.ts";
import { setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.js";
import { issueService } from "../services/issues.ts";
import { workProductService } from "../services/work-products.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import {
  startRuntimeServicesForWorkspaceControl,
  stopRuntimeServicesForExecutionWorkspace,
} from "../services/workspace-runtime.ts";
import { workspaceGitOperationScheduler } from "../services/workspace-git-operation-scheduler.ts";

const execFileAsync = promisify(execFile);

// SUP-15543 (round-1 fix): fail-closed precondition for an authorized in-place
// execution-workspace re-provision. The re-provision close only lands on a row in
// a live-closeable state; a transient/non-live status (a row still provisioning
// or closing) must be refused so the correction is never committed on top of a
// vehicle that could not be invalidated. Terminal rows and dangling pointers
// still proceed, because clearing/rebinding the pointer is the safe, meaningful
// action the operator asked for.
describe("decideReprovisionProceed (SUP-15543 re-provision precondition)", () => {
  it("refuses a vehicle that is still provisioning or closing (fail-closed)", () => {
    expect(decideReprovisionProceed("provisioning", false)).toEqual({
      proceed: false,
      reason: "not_live",
    });
    expect(decideReprovisionProceed("closing", false)).toEqual({
      proceed: false,
      reason: "not_live",
    });
  });

  it("refuses a live vehicle with a reopen in flight", () => {
    expect(decideReprovisionProceed("active", true)).toEqual({ proceed: false, reason: "reopening" });
    expect(decideReprovisionProceed("idle", true)).toEqual({ proceed: false, reason: "reopening" });
    expect(decideReprovisionProceed("in_review", true)).toEqual({ proceed: false, reason: "reopening" });
  });

  it("proceeds for a live-closeable vehicle with no reopen in flight", () => {
    expect(decideReprovisionProceed("active", false)).toEqual({ proceed: true, reason: "ok" });
    expect(decideReprovisionProceed("idle", false)).toEqual({ proceed: true, reason: "ok" });
    expect(decideReprovisionProceed("in_review", false)).toEqual({ proceed: true, reason: "ok" });
  });

  it("proceeds for an already-terminal vehicle and for a dangling pointer", () => {
    expect(decideReprovisionProceed("archived", false)).toEqual({
      proceed: true,
      reason: "already_closed",
    });
    expect(decideReprovisionProceed("cleanup_failed", false)).toEqual({
      proceed: true,
      reason: "already_closed",
    });
    expect(decideReprovisionProceed(null, false)).toEqual({ proceed: true, reason: "missing" });
  });
});

describe("execution workspace delivery state", () => {
  it.each([
    // AC2: a recorded merged marker is the only path to merged_via_pr, and it
    // wins even when an unmerged record is also present.
    [{ hasMergedPullRequestProduct: true, hasUnmergedPullRequestProduct: false, aheadOfBase: false }, "merged_via_pr"],
    [{ hasMergedPullRequestProduct: true, hasUnmergedPullRequestProduct: true, aheadOfBase: true }, "merged_via_pr"],
    // AC3: unmerged requires BOTH a branch ahead of base AND a recorded
    // non-merged PR.
    [{ hasMergedPullRequestProduct: false, hasUnmergedPullRequestProduct: true, aheadOfBase: true }, "unmerged"],
    // Ahead but no unmerged record, or a record but the branch is not ahead:
    // neither is enough for unmerged.
    [{ hasMergedPullRequestProduct: false, hasUnmergedPullRequestProduct: true, aheadOfBase: false }, "unknown"],
    [{ hasMergedPullRequestProduct: false, hasUnmergedPullRequestProduct: false, aheadOfBase: true }, "unknown"],
    // AC4: absent PR record fails safe to unknown.
    [{ hasMergedPullRequestProduct: false, hasUnmergedPullRequestProduct: false, aheadOfBase: false }, "unknown"],
  ] as const)("derives %s as %s", (input, expected) => {
    expect(deriveExecutionWorkspaceDeliveryState(input)).toBe(expected);
  });
});

describe("execution workspace config helpers", () => {
  it("reads typed config from persisted metadata", () => {
    expect(readExecutionWorkspaceConfig({
      source: "project_primary",
      config: {
        environmentId: "32e0464c-2a0b-4ce9-886d-2cc99e6f3e7b",
        provisionCommand: "bash ./scripts/provision-worktree.sh",
        runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
        teardownCommand: "bash ./scripts/teardown-worktree.sh",
        cleanupCommand: "pkill -f vite || true",
        workspaceRuntime: {
          services: [{ name: "web", command: "pnpm dev", port: 3100 }],
        },
      },
    })).toEqual({
      environmentId: "32e0464c-2a0b-4ce9-886d-2cc99e6f3e7b",
      provisionCommand: "bash ./scripts/provision-worktree.sh",
      runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
      teardownCommand: "bash ./scripts/teardown-worktree.sh",
      cleanupCommand: "pkill -f vite || true",
      desiredState: null,
      serviceStates: null,
      workspaceRuntime: {
        services: [{ name: "web", command: "pnpm dev", port: 3100 }],
      },
    });
  });

  it("merges config patches without dropping unrelated metadata", () => {
    expect(mergeExecutionWorkspaceConfig(
      {
        source: "project_primary",
        createdByRuntime: false,
        config: {
          environmentId: "32e0464c-2a0b-4ce9-886d-2cc99e6f3e7b",
          provisionCommand: "bash ./scripts/provision-worktree.sh",
          runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
          cleanupCommand: "pkill -f vite || true",
        },
      },
      {
        environmentId: "6286d5a9-9ea7-42b9-98b3-18ee904c26d7",
        teardownCommand: "bash ./scripts/teardown-worktree.sh",
        workspaceRuntime: {
          services: [{ name: "web", command: "pnpm dev" }],
        },
      },
    )).toEqual({
      source: "project_primary",
      createdByRuntime: false,
      config: {
        environmentId: "6286d5a9-9ea7-42b9-98b3-18ee904c26d7",
        provisionCommand: "bash ./scripts/provision-worktree.sh",
        runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
        teardownCommand: "bash ./scripts/teardown-worktree.sh",
        cleanupCommand: "pkill -f vite || true",
        desiredState: null,
        serviceStates: null,
        workspaceRuntime: {
          services: [{ name: "web", command: "pnpm dev" }],
        },
      },
    });
  });

  it("clears a persisted environment selection when patching it to null", () => {
    expect(mergeExecutionWorkspaceConfig(
      {
        source: "project_primary",
        config: {
          environmentId: "32e0464c-2a0b-4ce9-886d-2cc99e6f3e7b",
        },
      },
      {
        environmentId: null,
      },
    )).toEqual({
      source: "project_primary",
    });
  });

  it("clears the nested config block when requested", () => {
    expect(mergeExecutionWorkspaceConfig(
      {
        source: "project_primary",
        config: {
          provisionCommand: "bash ./scripts/provision-worktree.sh",
        },
      },
      null,
    )).toEqual({
      source: "project_primary",
    });
  });
});

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_EXECUTION_WORKSPACES_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres execution workspace service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function runGit(cwd: string, args: string[]) {
  await execFileAsync("git", ["-C", cwd, ...args], { cwd });
}

async function readGit(cwd: string, args: string[]) {
  const output = await execFileAsync("git", ["-C", cwd, ...args], { cwd });
  return output.stdout.trim() || null;
}

async function createTempRepo() {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-execution-workspace-"));
  await runGit(repoRoot, ["init"]);
  await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
  await runGit(repoRoot, ["config", "user.email", "test@paperclip.local"]);
  await fs.writeFile(path.join(repoRoot, "README.md"), "# Test repo\n", "utf8");
  await runGit(repoRoot, ["add", "README.md"]);
  await runGit(repoRoot, ["commit", "-m", "Initial commit"]);
  await runGit(repoRoot, ["branch", "-M", "main"]);
  return repoRoot;
}

async function waitForPath(filePath: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function stableStringifyForTest(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringifyForTest(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((key) => `${JSON.stringify(key)}:${stableStringifyForTest(rec[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function fingerprintWorkspaceBranchIncoherenceForTest(input: {
  repoRoot: string;
  worktreePath: string;
  sourceIssueId: string;
  executionWorkspaceId: string;
  expectedBranch: string;
  actualBranch: string | null;
}) {
  const status = await execFileAsync("git", ["-C", input.worktreePath, "status", "--porcelain", "--untracked-files=all"], {
    cwd: input.worktreePath,
  }).then((output) => output.stdout).catch(() => null);
  const expectedHeadSha = await readGit(input.repoRoot, ["rev-parse", "--verify", `refs/heads/${input.expectedBranch}^{commit}`])
    .catch(() => null);
  const actualHeadSha = await readGit(input.worktreePath, ["rev-parse", "HEAD"]).catch(() => null);
  const cleanliness = status === null ? "unknown" : status.trim().length > 0 ? "dirty" : "clean";
  const digest = createHash("sha256")
    .update(stableStringifyForTest({
      version: 1,
      reason: "git_worktree_branch_incoherence",
      sourceIssueId: input.sourceIssueId,
      executionWorkspaceId: input.executionWorkspaceId,
      worktreePath: path.resolve(input.worktreePath),
      expectedBranch: input.expectedBranch,
      actualBranch: input.actualBranch,
      cleanliness,
      expectedHeadSha,
      actualHeadSha,
    }))
    .digest("hex");
  return `workspace_incoherence:v1:sha256:${digest}`;
}

describeEmbeddedPostgres("executionWorkspaceService.getCloseReadiness", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof executionWorkspaceService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs = new Set<string>();

  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else tempDb = await startEmbeddedPostgresTestDatabase("paperclip-execution-workspaces-service-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
    await resetDatabase();
    svc = executionWorkspaceService(db, {
      // Disable the reaper cooldown for the delivery, terminal, race, and
      // cleanup tests. They assert immediate reaping. The cooldown gets its own
      // tests further down.
      workspaceReaperCooldownDays: 0,
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  async function resetDatabase() {
    await db.delete(workspaceRuntimeServices);
    await db.delete(activityLog);
    await db.delete(issueRecoveryActions);
    await db.delete(issueWorkProducts);
    await db.delete(issueReferenceMentions);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  }

  afterEach(async () => {
    await resetDatabase();

    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    tempDirs.clear();
  });

  it("loads issue workspace details without scanning git, while close readiness still inspects it", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const scan = vi.spyOn(workspaceGitOperationScheduler, "run");
    try {
      const workspace = await svc.getById(seeded.executionWorkspaceId);
      expect(workspace).toMatchObject({
        id: seeded.executionWorkspaceId,
        deliveryState: "unknown",
        cwd: seeded.worktreePath,
        runtimeServices: [],
      });
      expect(scan).not.toHaveBeenCalled();

      const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
      expect(readiness?.deliveryState).toBe("merged_via_pr");
      expect(scan).toHaveBeenCalled();
    } finally {
      scan.mockRestore();
    }
  });

  it("does not treat a descendant PR on the shared workspace as parent delivery evidence", async () => {
    const seeded = await seedTerminalWorkspace();
    const descendantIssueId = randomUUID();
    await db.insert(issues).values({
      id: descendantIssueId,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      parentId: seeded.sourceIssueId,
      title: "Delivered descendant",
      status: "done",
      priority: "medium",
      executionWorkspaceId: seeded.executionWorkspaceId,
    });
    await db.insert(issueWorkProducts).values({
      companyId: seeded.companyId,
      issueId: descendantIssueId,
      executionWorkspaceId: seeded.executionWorkspaceId,
      type: "pull_request",
      provider: "github",
      title: "Descendant delivery",
      url: "https://github.com/paperclipai/paperclip/pull/10625",
      status: "merged",
    });

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    const sweep = await svc.sweepTerminalWorkspaces();
    const [parentWorkspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The parent's source issue has no recorded PR, so its delivery state is
    // unknown; the descendant's merged PR is not evidence for the parent.
    expect(readiness?.deliveryState).toBe("unknown");
    expect(sweep).toMatchObject({ archived: 0, skippedUndelivered: 1 });
    expect(parentWorkspace?.status).toBe("active");
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  // Gives the repo a real remote holding main and the delivery branch, so the
  // sweep's unpushed-commit check counts zero. Callers that want to simulate
  // unpushed or remote-check-failure states publish first, then mutate.
  async function publishWorktree(worktreePath: string) {
    const commonDir = await readGit(worktreePath, ["rev-parse", "--git-common-dir"]);
    if (!commonDir) throw new Error("worktree has no git common dir");
    const repoRoot = path.dirname(path.resolve(worktreePath, commonDir));
    const branchName = await readGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!branchName) throw new Error("worktree has no branch");
    const remotePath = path.join(path.dirname(repoRoot), `paperclip-remote-${randomUUID()}`);
    tempDirs.add(remotePath);
    await fs.mkdir(remotePath, { recursive: true });
    await runGit(remotePath, ["init", "--bare"]);
    await runGit(repoRoot, ["remote", "add", "origin", remotePath]);
    await runGit(repoRoot, ["push", "origin", "main"]);
    await runGit(worktreePath, ["push", "-u", "origin", branchName]);
    return { repoRoot, branchName, remotePath };
  }

  function insertBlockedSourceTask(issueId: string, companyId: string, projectId: string) {
    return db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      status: "blocked",
      priority: "medium",
    });
  }

  function insertBoardWorkspaceRecovery(companyId: string, issueId: string, fingerprint: string) {
    return db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issueId,
      kind: "workspace_validation",
      status: "active",
      ownerType: "board",
      cause: "workspace_validation_failed",
      fingerprint,
      evidence: {
        workspaceValidation: {
          fingerprint,
        },
      },
      nextAction: "Repair the source issue workspace link.",
    });
  }

  function insertMissingRecordedBranchWorkspace(executionWorkspaceId: string, companyId: string, projectId: string, issueId: string, worktreePath: string) {
    return db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "feature/never-created",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/never-created",
      baseRef: "main",
    });
  }

  function insertRecordedBranchWorkspace(executionWorkspaceId: string, companyId: string, projectId: string, projectWorkspaceId: string, issueId: string, worktreePath: string) {
    return db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "feature/recorded",
      status: "active",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });
  }

  function insertRunningWorkspaceService(runtimeServiceId: string, companyId: string, projectId: string, executionWorkspaceId: string, issueId: string, worktreePath: string) {
    return db.insert(workspaceRuntimeServices).values({
      id: runtimeServiceId,
      companyId,
      projectId,
      executionWorkspaceId,
      issueId,
      scopeType: "execution_workspace",
      serviceName: "web",
      status: "running",
      lifecycle: "shared",
      command: "pnpm dev",
      cwd: worktreePath,
      provider: "local_process",
      healthStatus: "healthy",
    });
  }

  function insertActiveCodexCoder(agentId: string, companyId: string) {
    return db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codex Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
  }

  async function seedTerminalWorkspace(options: {
    mergedPr?: boolean;
    activeRun?: boolean;
    childStatus?: "done" | "todo";
    publish?: boolean;
  } = {}) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const sourceIssueId = randomUUID();
    const issuePrefix = `P${companyId.slice(0, 8).toUpperCase()}`;
    const identifier = `${issuePrefix}-1`;
    const repoRoot = await createTempRepo();
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-terminal-${randomUUID()}`);
    tempDirs.add(repoRoot);
    tempDirs.add(worktreePath);
    await runGit(repoRoot, ["branch", "PAP-16015-delivery"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "PAP-16015-delivery"]);
    await fs.writeFile(path.join(worktreePath, "delivered.txt"), "delivered\n", "utf8");
    await runGit(worktreePath, ["add", "delivered.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Delivered change"]);
    const headSha = await readGit(worktreePath, ["rev-parse", "HEAD"]);
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Terminal workspaces",
      status: "in_progress",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: identifier,
      status: "active",
      cwd: worktreePath,
      providerRef: worktreePath,
      providerType: "git_worktree",
      repoUrl: "https://github.com/paperclipai/paperclip.git",
      baseRef: "main",
      branchName: "PAP-16015-delivery",
    });
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId,
      identifier,
      title: "Delivered source issue",
      status: "done",
      priority: "medium",
      executionWorkspaceId,
    });
    await db
      .update(executionWorkspaces)
      // Keep delivery eligibility independent of the sweep's JavaScript clock
      // boundary; database defaultNow() can be a few microseconds newer.
      .set({ sourceIssueId, updatedAt: new Date("2020-01-01T00:00:00Z") })
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    if (options.childStatus) {
      await db.insert(issues).values({
        id: randomUUID(),
        companyId,
        projectId,
        parentId: sourceIssueId,
        title: "Descendant",
        status: options.childStatus,
        priority: "medium",
      });
    }
    if (options.mergedPr) {
      await db.insert(issueWorkProducts).values({
        companyId,
        issueId: sourceIssueId,
        executionWorkspaceId,
        type: "pull_request",
        provider: "github",
        title: "Delivered PR",
        url: "https://github.com/paperclipai/paperclip/pull/10623",
        status: "merged",
        metadata: { mergedAt: "2026-01-01T00:00:00Z" },
      });
    }
    if (options.activeRun) {
      const agentId = randomUUID();
      const runId = randomUUID();
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Coder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        status: "running",
      });
      await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, sourceIssueId));
    }
    if (options.publish) {
      await publishWorktree(worktreePath);
    }
    return { companyId, projectId, executionWorkspaceId, sourceIssueId, identifier, repoRoot, worktreePath, headSha };
  }

  it("reports a squash cross-branch delivery as merged_via_pr and suppresses the ancestry warning", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-delivery-${randomUUID()}`);
    tempDirs.add(worktreePath);
    await runGit(repoRoot, ["branch", "PAP-16015-delivery"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "PAP-16015-delivery"]);
    await fs.writeFile(path.join(worktreePath, "delivered.txt"), "delivered\n", "utf8");
    await runGit(worktreePath, ["add", "delivered.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Delivered change"]);
    await publishWorktree(worktreePath);

    const seeded = await seedTerminalWorkspace();
    await db.update(executionWorkspaces).set({
      cwd: worktreePath,
      providerRef: worktreePath,
      providerType: "git_worktree",
      baseRef: "main",
      repoUrl: "https://github.com/paperclipai/paperclip.git",
      branchName: "PAP-16015-delivery",
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    await db.insert(issueWorkProducts).values({
      companyId: seeded.companyId,
      issueId: seeded.sourceIssueId,
      type: "pull_request",
      provider: "github",
      title: "Cross-branch delivery",
      url: "https://github.com/paperclipai/paperclip/pull/10623",
      status: "merged",
      metadata: { mergedAt: "2026-01-01T00:00:00Z" },
    });

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);

    expect(readiness?.deliveryState).toBe("merged_via_pr");
    expect(readiness?.git?.isMergedIntoBase).toBe(false);
    expect(readiness?.warnings).not.toContain(
      "This workspace is 1 commit ahead of main and is not merged.",
    );

    const sweep = await svc.sweepTerminalWorkspaces();
    const archived = await db
      .select({
        status: executionWorkspaces.status,
        cleanupEligibleAt: executionWorkspaces.cleanupEligibleAt,
        cleanupReason: executionWorkspaces.cleanupReason,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId))
      .then((rows) => rows[0]);

    expect(sweep.archived).toBe(1);
    expect(archived).toMatchObject({ status: "archived", cleanupReason: "issue_terminal" });
    expect(archived?.cleanupEligibleAt).toBeInstanceOf(Date);
  }, 20_000);

  it("skips nonterminal trees, cooldowns, and active runs without a Git scan", async () => {
    await seedTerminalWorkspace({ childStatus: "todo" });
    const recent = await seedTerminalWorkspace({ mergedPr: true });
    const running = await seedTerminalWorkspace({ activeRun: true });
    await db.update(issues).set({ completedAt: new Date("2020-01-01") }).where(eq(issues.id, running.sourceIssueId));
    await db.update(issues).set({ completedAt: new Date() }).where(eq(issues.id, recent.sourceIssueId));
    const service = executionWorkspaceService(db, { workspaceReaperCooldownDays: 7 });
    const scan = vi.spyOn(workspaceGitOperationScheduler, "run");
    try {
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({
        archived: 0, skippedNonTerminalTree: 1, skippedCooldown: 1, skippedActiveRun: 1,
      });
      expect(scan).not.toHaveBeenCalled();
    } finally { scan.mockRestore(); }
  });

  it("derives cooldown deadlines from the full company-scoped terminal tree", async () => {
    const seed = await seedTerminalWorkspace({ childStatus: "done" });
    const [child] = await db.select().from(issues).where(eq(issues.parentId, seed.sourceIssueId));
    const sourceDone = new Date("2026-01-01T00:00:00Z"), childCancelled = new Date("2026-01-02T00:00:00Z");
    await db.update(issues).set({ completedAt: sourceDone }).where(eq(issues.id, seed.sourceIssueId));
    await db.update(issues).set({ status: "cancelled", cancelledAt: childCancelled }).where(eq(issues.id, child!.id));
    const unrelated = await seedTerminalWorkspace();
    await db.update(issues).set({ parentId: seed.sourceIssueId, status: "todo" }).where(eq(issues.id, unrelated.sourceIssueId));
    const service = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 7, now: () => new Date("2026-01-03T00:00:00Z"),
    });
    await service.sweepTerminalWorkspaces();
    const select = vi.spyOn(db, "select");
    try {
      expect(await service.nextTerminalWorkspaceSweepAt()).toBe(childCancelled.getTime() + 7 * 86_400_000);
      expect(await service.nextTerminalWorkspaceSweepAt()).toBe(childCancelled.getTime() + 7 * 86_400_000);
      expect(select).not.toHaveBeenCalled();
    } finally { select.mockRestore(); }
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, child!.id));
    await service.sweepTerminalWorkspaces();
    expect(await service.nextTerminalWorkspaceSweepAt()).toBeNull();
    await db.update(issues).set({ status: "done", completedAt: null, updatedAt: sourceDone }).where(eq(issues.id, child!.id));
    await service.sweepTerminalWorkspaces();
    expect(await service.nextTerminalWorkspaceSweepAt()).toBe(sourceDone.getTime() + 7 * 86_400_000);
  });

  it("checks current Git state before removal after a metadata read", async () => {
    const seed = await seedTerminalWorkspace({ mergedPr: true });
    await svc.getById(seed.executionWorkspaceId);
    await fs.writeFile(path.join(seed.worktreePath, "unsaved.txt"), "keep this work\n");
    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedUndelivered: 1 });
    expect(await fs.readFile(path.join(seed.worktreePath, "unsaved.txt"), "utf8")).toBe("keep this work\n");
  });

  it("shares compatible Git inspections within a batch while keeping branch and company decisions separate", async () => {
    const first = await seedTerminalWorkspace();
    const otherCompany = await seedTerminalWorkspace();
    const [original] = await db.select().from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, first.executionWorkspaceId));
    await db.insert(executionWorkspaces).values([
      { ...original!, id: randomUUID(), name: "Same directory", updatedAt: new Date("2020-01-01") },
      { ...original!, id: randomUUID(), name: "Different base", baseRef: "other-base", updatedAt: new Date("2020-01-01") },
    ]);
    await db.update(executionWorkspaces).set({
      cwd: first.worktreePath,
      providerRef: first.worktreePath,
      branchName: original!.branchName,
      baseRef: original!.baseRef,
    }).where(eq(executionWorkspaces.id, otherCompany.executionWorkspaceId));
    const service = executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 });
    const scan = vi.spyOn(workspaceGitOperationScheduler, "run");
    const select = vi.spyOn(db, "select");
    try {
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({ checked: 4, archived: 0 });
      expect(scan.mock.calls.filter(([input]) => input.operation === "execution_workspaces.close_readiness_status"))
        .toHaveLength(3);
      expect(select.mock.calls.filter(([fields]) => fields && "completedAt" in fields && "cancelledAt" in fields))
        .toHaveLength(1);
    } finally {
      scan.mockRestore();
      select.mockRestore();
    }
  });

  it("backs off unchanged terminal candidates while unrelated commits wake the worker", async () => {
    await seedTerminalWorkspace();
    let clock = Date.now();
    const service = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 0, terminalWorkspaceInspectionBackoffMs: 300_000,
      now: () => new Date(clock),
    });
    const scan = vi.spyOn(workspaceGitOperationScheduler, "run");
    try {
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedUndelivered: 1 });
      const initial = scan.mock.calls.length;
      expect(initial).toBeGreaterThan(0);
      service.terminalWorkspaceWorkSettled(new Set(["issue:unrelated"]));
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({ skippedBackoff: 1 });
      expect(scan).toHaveBeenCalledTimes(initial);
      clock += 240_000;
      expect(await service.nextTerminalWorkspaceSweepAt()).toBe(clock + 60_000);
      clock += 60_000;
      await service.sweepTerminalWorkspaces();
      expect(scan).toHaveBeenCalledTimes(initial * 2);
    } finally { scan.mockRestore(); }
  });

  it("invalidates a candidate backoff after its real PR producer commits", async () => {
    const seed = await seedTerminalWorkspace();
    const service = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 0, terminalWorkspaceInspectionBackoffMs: 300_000,
    });
    expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedUndelivered: 1 });
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.terminalWorkspaces, (event, hints) => {
      if (event === "settled") service.terminalWorkspaceWorkSettled(hints);
    });
    try {
      // Fork contract: merged delivery is a recorded marker (status + mergedAt),
      // and the commits must be on a remote before the inherited cleanup runs.
      await publishWorktree(seed.worktreePath);
      await workProductService(db).createForIssue(seed.sourceIssueId, seed.companyId, {
        type: "pull_request", provider: "github", title: "PR", status: "merged",
        url: "https://github.com/paperclipai/paperclip/pull/10623", executionWorkspaceId: seed.executionWorkspaceId,
        metadata: { mergedAt: "2026-01-01T00:00:00Z" },
      });
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 1 });
      await expect(fs.access(seed.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { unsubscribe(); }
  });

  it("rescans committed changes that arrive behind a bounded recovery cursor", async () => {
    const seed = await seedTerminalWorkspace();
    const service = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 0,
    });
    expect(await service.sweepTerminalWorkspaces(1)).toMatchObject({ checked: 1, skippedUndelivered: 1 });
    await publishWorktree(seed.worktreePath);
    await workProductService(db).createForIssue(seed.sourceIssueId, seed.companyId, {
      type: "pull_request", provider: "github", title: "PR", status: "merged",
      url: "https://github.com/paperclipai/paperclip/pull/10623",
      metadata: { mergedAt: "2026-01-01T00:00:00Z" },
    });
    service.terminalWorkspaceWorkSettled(new Set([`issue:${seed.sourceIssueId}`]));
    expect(await service.sweepTerminalWorkspaces(1)).toMatchObject({ checked: 0 });
    expect(service.hasTerminalWorkspaceSweepContinuation()).toBe(true);
    expect(await service.sweepTerminalWorkspaces(2)).toMatchObject({ checked: 1, archived: 1 });
    expect(service.hasTerminalWorkspaceSweepContinuation()).toBe(false);
    expect(await service.nextTerminalWorkspaceSweepAt()).toBeNull();
  });

  it("inspects only the workspaces a hint reaches, however many trees stay open", async () => {
    const open = [await seedTerminalWorkspace({ childStatus: "todo" }), await seedTerminalWorkspace({ childStatus: "todo" }),
      await seedTerminalWorkspace({ childStatus: "todo" })];
    const seed = await seedTerminalWorkspace({ mergedPr: true, childStatus: "done" });
    const [child] = await db.select().from(issues).where(eq(issues.parentId, seed.sourceIssueId));
    const service = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 0,
      resolvePullRequestDetails: async () => ({ state: "merged", headRef: "PAP-16015-delivery", headSha: seed.headSha }),
    });
    const original = db.select.bind(db);
    let treeReads = 0;
    const select = vi.spyOn(db, "select").mockImplementation(((fields: any) => {
      if (fields?.completedAt && fields?.cancelledAt) treeReads += 1;
      return original(fields);
    }) as typeof db.select);
    try {
      expect(await service.sweepTerminalWorkspaces(50, undefined, { targets: { workspaceIds: [], issueIds: [child!.id] } }))
        .toMatchObject({ checked: 1, archived: 1 });
      expect(treeReads).toBe(1);
      expect(await service.sweepTerminalWorkspaces(50, undefined, {
        targets: { workspaceIds: [open[0]!.executionWorkspaceId], issueIds: [] } })).toMatchObject({ checked: 1, skippedNonTerminalTree: 1 });
      expect(treeReads).toBe(2);
    } finally { select.mockRestore(); }
  });

  it("hints the former parent and workspace when a task moves or is removed", async () => {
    const seed = await seedTerminalWorkspace({ childStatus: "todo" });
    const [child] = await db.select().from(issues).where(eq(issues.parentId, seed.sourceIssueId));
    await db.update(issues).set({ executionWorkspaceId: seed.executionWorkspaceId }).where(eq(issues.id, child!.id));
    const hints: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.terminalWorkspaces, (event, values) => {
      if (event === "settled") hints.push(...values ?? []);
    });
    try {
      await issueService(db).update(child!.id, { parentId: null });
      expect(hints).toEqual(expect.arrayContaining([`issue:${child!.id}`, `issue:${seed.sourceIssueId}`]));
      await db.update(issues).set({ parentId: seed.sourceIssueId }).where(eq(issues.id, child!.id));
      hints.length = 0;
      await issueService(db).remove(child!.id);
      expect(hints).toEqual(expect.arrayContaining([`issue:${child!.id}`, `issue:${seed.sourceIssueId}`,
        `workspace:${seed.executionWorkspaceId}`]));
    } finally { unsubscribe(); }
  });

  it("retries unread rows from a failed full page before it can park recovery", async () => {
    const seed = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    await seedTerminalWorkspace({ childStatus: "todo" });
    await db.update(executionWorkspaces).set({ updatedAt: new Date("2019-01-01") })
      .where(eq(executionWorkspaces.id, seed.executionWorkspaceId));
    const service = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 0,
    });
    const original = db.select.bind(db);
    let fail = true;
    const select = vi.spyOn(db, "select").mockImplementation(((fields: any) => {
      if (fail && fields?.completedAt && fields?.cancelledAt) {
        fail = false;
        throw new Error("task tree read failed");
      }
      return original(fields);
    }) as typeof db.select);
    try {
      await expect(service.sweepTerminalWorkspaces(1)).rejects.toThrow("task tree read failed");
      expect(service.hasTerminalWorkspaceSweepContinuation()).toBe(true);
      expect(await service.sweepTerminalWorkspaces(1)).toMatchObject({ checked: 1, archived: 1 });
      expect(await service.sweepTerminalWorkspaces(1)).toMatchObject({ checked: 1, skippedNonTerminalTree: 1 });
      expect(await service.sweepTerminalWorkspaces(1)).toMatchObject({ checked: 0 });
      expect(service.hasTerminalWorkspaceSweepContinuation()).toBe(false);
      expect(await service.nextTerminalWorkspaceSweepAt()).toBeNull();
      await expect(fs.access(seed.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { select.mockRestore(); }
  });

  it("signals real issue producers before writes and waits for the outer transaction", async () => {
    const seed = await seedTerminalWorkspace();
    const events: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.terminalWorkspaces, event => events.push(event));
    try {
      await db.transaction(async tx => {
        await issueService(db).update(seed.sourceIssueId, { status: "cancelled" }, tx);
        expect(events).toEqual(["intent"]);
        expect(databaseWorkPending(db, DELIVERY_QUEUES.terminalWorkspaces)).toBe(true);
        const [outside] = await db.select().from(issues).where(eq(issues.id, seed.sourceIssueId));
        expect(outside?.status).toBe("done");
      });
      expect(events).toEqual(["intent", "settled"]);
      expect(databaseWorkPending(db, DELIVERY_QUEUES.terminalWorkspaces)).toBe(false);
      await workProductService(db).createForIssue(seed.sourceIssueId, seed.companyId, {
        type: "pull_request", provider: "github", title: "PR", status: "merged", url: "https://github.com/paperclipai/paperclip/pull/10623",
      });
      expect(events.slice(-2)).toEqual(["intent", "settled"]);
      await svc.update(seed.executionWorkspaceId, { status: "idle" });
      expect(events).toHaveLength(6);
    } finally { unsubscribe(); }
  });

  it("reports a squash cross-branch delivery as merged_via_pr and suppresses the ancestry warning", async () => {
    const seeded = await seedTerminalWorkspace({ publish: true });
    await db.update(executionWorkspaces).set({
      cwd: seeded.worktreePath,
      providerRef: seeded.worktreePath,
      providerType: "git_worktree",
      baseRef: "main",
      repoUrl: "https://github.com/paperclipai/paperclip.git",
      branchName: "PAP-16015-delivery",
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    await db.insert(issueWorkProducts).values({
      companyId: seeded.companyId,
      issueId: seeded.sourceIssueId,
      type: "pull_request",
      provider: "github",
      title: "Cross-branch delivery",
      url: "https://github.com/paperclipai/paperclip/pull/10623",
      status: "merged",
      metadata: { mergedAt: "2026-01-01T00:00:00Z" },
    });

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);

    expect(readiness?.deliveryState).toBe("merged_via_pr");
    expect(readiness?.git?.isMergedIntoBase).toBe(false);
    expect(readiness?.warnings).not.toContain(
      "This workspace is 1 commit ahead of main and is not merged.",
    );

    const sweep = await svc.sweepTerminalWorkspaces();
    const archived = await db
      .select({
        status: executionWorkspaces.status,
        cleanupEligibleAt: executionWorkspaces.cleanupEligibleAt,
        cleanupReason: executionWorkspaces.cleanupReason,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId))
      .then((rows) => rows[0]);

    expect(sweep.archived).toBe(1);
    expect(archived).toMatchObject({ status: "archived", cleanupReason: "issue_terminal" });
    expect(archived?.cleanupEligibleAt).toBeInstanceOf(Date);
  }, 20_000);

  describe("delivery reads after a pooled disconnect", () => {
    const issueTreeFields = "id,status,completedAt,cancelledAt,updatedAt";
    const pullRequestProductFields = "id,url,externalId,title,summary,status,metadata";

    function disconnected() {
      return new Error("Failed query", {
        cause: Object.assign(new Error("write CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" }),
      });
    }

    // Fails the first `failuresPerRead` awaits of each delivery read, like a
    // stale pooled socket, and counts every attempt by projection. Each
    // attempt builds a fresh query, so recovery must rebuild the read.
    function flakyDeliveryDb(failuresPerRead: number) {
      const attempts = new Map<string, number>();
      const errors: Error[] = [];
      function failingQuery<T extends object>(query: T, key: string): T {
        return new Proxy(query, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== "function") return value;
            if (prop === "then") {
              return (resolve: (rows: unknown) => unknown, reject: (error: unknown) => unknown) => {
                const attempt = attempts.get(key) ?? 0;
                attempts.set(key, attempt + 1);
                if (attempt >= failuresPerRead) return value.call(target, resolve, reject);
                const error = disconnected();
                errors.push(error);
                return Promise.reject(error).then(resolve, reject);
              };
            }
            return (...args: unknown[]) => {
              const result = value.apply(target, args);
              return result === target ? receiver : result;
            };
          },
        });
      }
      const flaky = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== "select") return Reflect.get(target, prop, receiver);
          return (fields?: Record<string, unknown>) => {
            const builder = target.select(fields as never);
            const key = fields ? Object.keys(fields).join(",") : "";
            if (key !== issueTreeFields && key !== pullRequestProductFields) return builder;
            return new Proxy(builder, {
              get(inner, builderProp) {
                const value = Reflect.get(inner, builderProp, inner);
                if (builderProp !== "from" || typeof value !== "function") return value;
                return (...args: unknown[]) => failingQuery(value.apply(inner, args) as object, key);
              },
            });
          };
        },
      });
      return { db: flaky, attempts, errors };
    }

    function serviceFor(flakyDb: typeof db) {
      return executionWorkspaceService(flakyDb, {
        workspaceReaperCooldownDays: 0,
      });
    }

    it("rebuilds the issue tree and pull request reads in close readiness", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true });
      const expected = await svc.getCloseReadiness(seeded.executionWorkspaceId);
      const flaky = flakyDeliveryDb(1);

      const readiness = await serviceFor(flaky.db).getCloseReadiness(seeded.executionWorkspaceId);

      expect(readiness).toEqual(expected);
      expect(readiness?.deliveryState).toBe("merged_via_pr");
      expect(flaky.errors).toHaveLength(2);
      expect(flaky.attempts.get(issueTreeFields)).toBe(2);
      expect(flaky.attempts.get(pullRequestProductFields)).toBe(2);
    }, 20_000);

    it("propagates a persistent disconnect after three issue tree attempts", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true });
      const flaky = flakyDeliveryDb(3);

      const failure = await serviceFor(flaky.db).getCloseReadiness(seeded.executionWorkspaceId)
        .then(() => null, (error: unknown) => error);
      expect(flaky.errors).toHaveLength(3);
      expect(failure).toBe(flaky.errors[2]);
      expect(flaky.attempts.get(issueTreeFields)).toBe(3);
      expect(flaky.attempts.get(pullRequestProductFields)).toBeUndefined();
    }, 20_000);
  });

  async function seedAncestryTerminalWorkspace(overrides: {
    updatedAt?: Date;
    mergedPr?: boolean;
    prMergedAt?: string;
    publish?: boolean;
  } = {}) {
    // Build a worktree whose HEAD equals the base ref (zero commits ahead).
    // With no recorded PR the delivery verdict is unknown — ancestry is no
    // longer a verdict input (SUP-14644). Pass mergedPr to attach a recorded
    // merged marker so the workspace is reapeable via merged_via_pr.
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-ancestry-${randomUUID()}`);
    tempDirs.add(worktreePath);
    const branchName = `ancestry-${randomUUID().slice(0, 8)}`;
    await runGit(repoRoot, ["branch", branchName]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, branchName]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const sourceIssueId = randomUUID();
    const issuePrefix = `P${companyId.slice(0, 8).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Ancestry delivery",
      status: "in_progress",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: `${issuePrefix}-1`,
      status: "active",
      cwd: worktreePath,
      providerRef: worktreePath,
      providerType: "git_worktree",
      repoUrl: "https://github.com/paperclipai/paperclip.git",
      baseRef: "main",
      branchName,
    });
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId,
      identifier: `${issuePrefix}-1`,
      title: "Delivered by ancestry",
      status: "done",
      priority: "medium",
      executionWorkspaceId,
    });
    await db
      .update(executionWorkspaces)
      .set({ sourceIssueId, ...(overrides.updatedAt ? { updatedAt: overrides.updatedAt } : {}) })
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    if (overrides.mergedPr) {
      await db.insert(issueWorkProducts).values({
        companyId,
        issueId: sourceIssueId,
        type: "pull_request",
        provider: "github",
        title: "Ancestry delivery PR",
        url: "https://github.com/paperclipai/paperclip/pull/10626",
        status: "merged",
        metadata: { mergedAt: "2026-01-01T00:00:00Z" },
      });
    }
    if (overrides.prMergedAt !== undefined) {
      await db.insert(issueWorkProducts).values({
        companyId,
        issueId: sourceIssueId,
        type: "pull_request",
        provider: "github",
        title: "Merged PR with recorded mergedAt",
        url: "https://github.com/paperclipai/paperclip/pull/10627",
        status: "merged",
        metadata: { mergedAt: overrides.prMergedAt },
      });
    }
    if (overrides.publish) {
      await publishWorktree(worktreePath);
    }
    return { companyId, projectId, executionWorkspaceId, sourceIssueId, worktreePath };
  }

  it("leaves a terminal workspace with no recorded PR verdict as unknown and does not archive it", async () => {
    const seeded = await seedAncestryTerminalWorkspace({ updatedAt: new Date("2026-01-01T00:00:00Z") });

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    expect(readiness?.deliveryState).toBe("unknown");
    expect(readiness?.blockingReasons).toEqual([]);

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // Ancestry is no longer a verdict input, so a no-PR terminal workspace is
    // unknown and the reaper must not archive it.
    expect(sweep).toMatchObject({ archived: 0, skippedUndelivered: 1 });
    expect(workspace?.status).toBe("active");
  }, 20_000);

  it.each([
    ["   ", "unknown"],
    ["2026-01-01T00:00:00Z", "merged_via_pr"],
  ] as const)(
    "resolves a zero-commit workspace whose PR mergedAt=%s as %s",
    async (mergedAt, expected) => {
      // A PR record only reaches merged_via_pr with a genuine non-blank string
      // mergedAt. On a zero-commit branch (not ahead of base) a whitespace-only
      // mergedAt fails safe to unknown; a real timestamp yields merged_via_pr.
      const seeded = await seedAncestryTerminalWorkspace({ prMergedAt: mergedAt });
      const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
      expect(readiness?.deliveryState).toBe(expected);
    },
    20_000,
  );

  it("reads workspace details and company-scoped execution configuration without live Git inspection", async () => {
    const seed = await seedAncestryTerminalWorkspace();
    const service = executionWorkspaceService(db, {
      inspectGitCloseReadiness: async () => { throw new Error("Git inspection unavailable"); },
    });
    const config = { provisionCommand: "echo prepare", environmentId: randomUUID() };
    await db.update(executionWorkspaces).set({ metadata: { config } })
      .where(eq(executionWorkspaces.id, seed.executionWorkspaceId));

    expect(await service.getStoredById(seed.companyId, seed.executionWorkspaceId)).toMatchObject({
      id: seed.executionWorkspaceId, companyId: seed.companyId,
      cwd: seed.worktreePath, baseRef: "main", config,
      deliveryState: "unknown", runtimeServices: [],
    });
    const runtimeServiceId = randomUUID();
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, seed.executionWorkspaceId));
    await insertRunningWorkspaceService(runtimeServiceId, seed.companyId, workspace!.projectId!, seed.executionWorkspaceId, workspace!.sourceIssueId!, seed.worktreePath);
    expect(await service.getStoredById(seed.companyId, seed.executionWorkspaceId, { includeRuntimeServices: true })).toMatchObject({
      deliveryState: "unknown", runtimeServices: [{ id: runtimeServiceId, status: "running", healthStatus: "healthy" }],
    });
    await expect(service.getStoredById(randomUUID(), seed.executionWorkspaceId, { includeRuntimeServices: true }))
      .rejects.toThrow("Task workspace access is no longer available");
    await expect(service.getStoredById(randomUUID(), seed.executionWorkspaceId))
      .rejects.toThrow("Task workspace access is no longer available");
    expect(await service.getStoredById(seed.companyId, randomUUID())).toBeNull();
    await expect(service.getById(seed.executionWorkspaceId)).resolves.toMatchObject({
      id: seed.executionWorkspaceId, deliveryState: "unknown", config,
      runtimeServices: [{ id: runtimeServiceId, status: "running" }],
    });
    await expect(service.getCloseReadiness(seed.executionWorkspaceId)).rejects.toThrow("Git inspection unavailable");
  });

  it("derives ancestry from the existing comparison and stays unknown for an invalid base", async () => {
    const seed = await seedAncestryTerminalWorkspace();
    const traceDir = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-git-trace-"));
    tempDirs.add(traceDir);
    const tracePath = path.join(traceDir, "git.trace");
    const previousTrace = process.env.GIT_TRACE;
    process.env.GIT_TRACE = tracePath;
    try {
      const merged = await svc.getCloseReadiness(seed.executionWorkspaceId);
      expect(merged?.git).toMatchObject({ aheadCount: 0, behindCount: 0, isMergedIntoBase: true });
      expect(await fs.readFile(tracePath, "utf8")).not.toContain("merge-base");

      await fs.writeFile(path.join(seed.worktreePath, "new.txt"), "Undelivered work\n");
      await runGit(seed.worktreePath, ["add", "new.txt"]);
      await runGit(seed.worktreePath, ["commit", "-m", "Undelivered work"]);
      const ahead = await svc.getCloseReadiness(seed.executionWorkspaceId);
      expect(ahead?.git).toMatchObject({ aheadCount: 1, behindCount: 0, isMergedIntoBase: false });
      // SUP-14644: without a recorded non-merged PR, an ahead branch is unknown, not unmerged.
      expect(ahead?.deliveryState).toBe("unknown");

      await db.update(executionWorkspaces).set({ baseRef: "missing-base" })
        .where(eq(executionWorkspaces.id, seed.executionWorkspaceId));
      const unknown = await svc.getCloseReadiness(seed.executionWorkspaceId);
      expect(unknown?.git).toMatchObject({ aheadCount: null, behindCount: null, isMergedIntoBase: null });
      expect(unknown?.deliveryState).toBe("unknown");
      expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedUndelivered: 1 });
      await expect(fs.access(seed.worktreePath)).resolves.toBeUndefined();
    } finally {
      if (previousTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = previousTrace;
    }
  });

  it("fails closed before archive when git status inspection is unavailable", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const statusSpy = vi.spyOn(workspaceGitOperationScheduler, "run")
      .mockRejectedValue(new Error("scan queue unavailable"));

    try {
      const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
      expect(readiness).toMatchObject({
        state: "blocked",
        isDestructiveCloseAllowed: false,
        blockingReasons: [
          "Paperclip could not verify the workspace git status. Retry before destructive cleanup.",
        ],
      });

      const sweep = await svc.sweepTerminalWorkspaces();
      expect(sweep).toMatchObject({ archived: 0, skippedUndelivered: 1 });
      const [workspace] = await db
        .select({ status: executionWorkspaces.status })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      expect(workspace?.status).toBe("active");
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    } finally {
      statusSpy.mockRestore();
    }
  }, 20_000);

  it("fails the final cleanup fence when a later git status scan is unavailable", async () => {
    const seeded = await seedAncestryTerminalWorkspace({ mergedPr: true, publish: true });
    const originalRun = workspaceGitOperationScheduler.run.bind(workspaceGitOperationScheduler);
    let statusScanCount = 0;
    const statusSpy = vi.spyOn(workspaceGitOperationScheduler, "run")
      .mockImplementation(async (input) => {
        statusScanCount += 1;
        if (statusScanCount > 1) throw new Error("scan timed out");
        return originalRun(input);
      });

    try {
      const sweep = await svc.sweepTerminalWorkspaces();
      expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 1 });
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    } finally {
      statusSpy.mockRestore();
    }
  }, 20_000);

  it("skips a sweep that starts while another sweep runs", async () => {
    // The scheduler can start a second sweep before the first one finishes. The
    // sweeps share the cursor and the boundary. A concurrent sweep must skip
    // instead of running, so it cannot corrupt the shared rotation state.
    const seeded = await seedAncestryTerminalWorkspace({ mergedPr: true, publish: true });

    // Start the first sweep and do not wait. An async function runs its body up
    // to the first await, so the in-progress flag is set before the second call
    // starts. The second call sees the flag and returns without a scan.
    const firstSweepPromise = svc.sweepTerminalWorkspaces();
    const concurrentSweep = await svc.sweepTerminalWorkspaces();
    const firstSweep = await firstSweepPromise;

    // The concurrent sweep inspected no candidate and changed no state.
    expect(concurrentSweep).toMatchObject({ checked: 0, archived: 0, eligible: 0 });
    // The first sweep archived the eligible workspace.
    expect(firstSweep.archived).toBe(1);

    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    expect(workspace?.status).toBe("archived");

    // The flag resets after the first sweep, so a later sweep runs its scan.
    const laterSweep = await svc.sweepTerminalWorkspaces();
    expect(laterSweep).toMatchObject({ archived: 0 });
  }, 20_000);

  it("processes more than fifty candidates with the default sweep budget", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const issuePrefix = `P${companyId.slice(0, 8).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Sweep throughput",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Sweep throughput",
      status: "in_progress",
    });
    const candidates = Array.from({ length: 51 }, (_, index) => ({
      executionWorkspaceId: randomUUID(),
      sourceIssueId: randomUUID(),
      updatedAt: new Date(Date.UTC(2020, 0, index + 1)),
    }));
    await db.insert(executionWorkspaces).values(candidates.map((candidate, index) => ({
      id: candidate.executionWorkspaceId,
      companyId,
      projectId,
      mode: "shared_workspace" as const,
      strategyType: "local_fs" as const,
      name: `${issuePrefix}-${index + 1}`,
      status: "active" as const,
      providerType: "local_fs" as const,
      updatedAt: candidate.updatedAt,
    })));
    await db.insert(issues).values(candidates.map((candidate, index) => ({
      id: candidate.sourceIssueId,
      companyId,
      projectId,
      identifier: `${issuePrefix}-${index + 1}`,
      title: `Terminal candidate ${index + 1}`,
      status: "done" as const,
      priority: "medium" as const,
      executionWorkspaceId: candidate.executionWorkspaceId,
      updatedAt: candidate.updatedAt,
    })));
    for (const candidate of candidates) {
      await db
        .update(executionWorkspaces)
        .set({ sourceIssueId: candidate.sourceIssueId })
        .where(eq(executionWorkspaces.id, candidate.executionWorkspaceId));
    }

    const sweep = await executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 })
      .sweepTerminalWorkspaces();

    expect(sweep.checked).toBe(51);
    expect(sweep.archived).toBe(51);
    const rows = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(inArray(executionWorkspaces.id, candidates.map((candidate) => candidate.executionWorkspaceId)));
    expect(rows).toHaveLength(51);
    expect(rows.every((row) => row.status === "archived")).toBe(true);
  }, 20_000);

  it("archives an eligible workspace behind a full page of non-terminal subtrees", async () => {
    // Terminal source issues with open descendants still occupy a page, so the
    // cursor must rotate past them to reach eligible workspaces.
    const companyId = randomUUID();
    const projectId = randomUUID();
    const issuePrefix = `P${companyId.slice(0, 8).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Starved reaper",
      status: "in_progress",
    });
    // Two terminal source issues with open children precede the eligible row.
    const skippedWorkspaceIds: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const workspaceId = randomUUID();
      const openIssueId = randomUUID();
      skippedWorkspaceIds.push(workspaceId);
      await db.insert(executionWorkspaces).values({
        id: workspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "local_fs",
        name: `${issuePrefix}-skip-${index}`,
        status: "active",
        providerType: "local_fs",
        updatedAt: new Date(Date.UTC(2020, 0, index + 1)),
      });
      await db.insert(issues).values({
        id: openIssueId,
        companyId,
        projectId,
        title: `Open ${index}`,
        status: "done",
        priority: "medium",
        executionWorkspaceId: workspaceId,
      });
      await db.insert(issues).values({
        id: randomUUID(),
        companyId,
        projectId,
        parentId: openIssueId,
        title: `Open child ${index}`,
        status: "todo",
        priority: "medium",
      });
      await db
        .update(executionWorkspaces)
        .set({ sourceIssueId: openIssueId, updatedAt: new Date(Date.UTC(2020, 0, index + 1)) })
        .where(eq(executionWorkspaces.id, workspaceId));
    }
    await db.execute(sql`update execution_workspaces set updated_at = updated_at + interval '456 microseconds'
      where id in (${sql.join(skippedWorkspaceIds.map(id => sql`${id}::uuid`), sql`, `)})`);
    // The eligible workspace is newest, so it sorts after the whole skipped page.
    const eligible = await seedAncestryTerminalWorkspace({ mergedPr: true, updatedAt: new Date(Date.UTC(2020, 0, 9)), publish: true });

    // A fresh service starts with an empty scan cursor. A single-row page
    // first hits a non-terminal subtree.
    const service = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 0,
    });

    const firstSweep = await service.sweepTerminalWorkspaces(1);
    expect(firstSweep).toMatchObject({ checked: 1, archived: 0, skippedNonTerminalTree: 1 });
    const [afterFirst] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, eligible.executionWorkspaceId));
    expect(afterFirst?.status).toBe("active");

    let archivedSweep: Awaited<ReturnType<typeof service.sweepTerminalWorkspaces>> | null = null;
    for (let attempt = 0; attempt < 4 && !archivedSweep; attempt += 1) {
      const sweep = await service.sweepTerminalWorkspaces(1);
      if (sweep.archived > 0) archivedSweep = sweep;
    }

    expect(archivedSweep).toMatchObject({ archived: 1 });
    const workspaces = await db
      .select({ id: executionWorkspaces.id, status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(inArray(executionWorkspaces.id, [eligible.executionWorkspaceId, ...skippedWorkspaceIds]));
    const byId = new Map(workspaces.map((row) => [row.id, row.status]));
    expect(byId.get(eligible.executionWorkspaceId)).toBe("archived");
    for (const skippedId of skippedWorkspaceIds) {
      expect(byId.get(skippedId)).toBe("active");
    }
  }, 20_000);

  it("revisits an eligible workspace behind the cursor despite continuous newer churn", async () => {
    // Reproduce the rotation-starvation case. The scan cursor advances past a
    // workspace while it is not eligible. The workspace then becomes eligible
    // but keeps its old updatedAt, so it stays behind the cursor. Meanwhile a
    // steady stream of newer candidates keeps every page full. Without a frozen
    // per-rotation upper bound, the cursor never reaches the end, never resets,
    // and never revisits the eligible workspace. The bound makes each rotation
    // cover a finite set, so the cursor resets and the workspace is archived.
    let clockMs = Date.UTC(2021, 6, 1);
    const service = executionWorkspaceService(db, {
      now: () => new Date(clockMs),
      workspaceReaperCooldownDays: 0,
    });

    // A terminal source with an open child is skipped by the subtree gate.
    // Once its child completes, the cursor must eventually revisit it.
    const eligible = await seedAncestryTerminalWorkspace({ mergedPr: true, updatedAt: new Date(Date.UTC(2021, 0, 2)), publish: true });
    const eligibleChildId = randomUUID();
    await db.insert(issues).values({
      id: eligibleChildId,
      companyId: eligible.companyId,
      projectId: eligible.projectId,
      parentId: eligible.sourceIssueId,
      title: "Pending child",
      status: "todo",
      priority: "medium",
    });

    // One older skipped candidate. With a single-row page it sorts before the
    // eligible workspace, so the first sweep advances the cursor onto it.
    const olderSkippedId = randomUUID();
    const olderOpenIssueId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: olderSkippedId,
      companyId: eligible.companyId,
      projectId: eligible.projectId,
      mode: "isolated_workspace",
      strategyType: "local_fs",
      name: "skip-older",
      status: "active",
      providerType: "local_fs",
      updatedAt: new Date(Date.UTC(2021, 0, 1)),
    });
    await db.insert(issues).values({
      id: olderOpenIssueId,
      companyId: eligible.companyId,
      projectId: eligible.projectId,
      title: "Older open",
      status: "done",
      priority: "medium",
      executionWorkspaceId: olderSkippedId,
    });
    await db.insert(issues).values({
      id: randomUUID(),
      companyId: eligible.companyId,
      projectId: eligible.projectId,
      parentId: olderOpenIssueId,
      title: "Older open child",
      status: "todo",
      priority: "medium",
    });
    await db
      .update(executionWorkspaces)
      .set({ sourceIssueId: olderOpenIssueId, updatedAt: new Date(Date.UTC(2021, 0, 1)) })
      .where(eq(executionWorkspaces.id, olderSkippedId));

    // Advance past both terminal sources while their subtrees remain open.
    await service.sweepTerminalWorkspaces(1);
    await service.sweepTerminalWorkspaces(1);

    const [afterSkip] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, eligible.executionWorkspaceId));
    expect(afterSkip?.status).toBe("active");

    // The workspace becomes eligible now. Its updatedAt stays old, so it is
    // behind the cursor.
    await db
      .update(issues)
      .set({ status: "done" })
      .where(eq(issues.id, eligibleChildId));

    // Drive continuous churn. Each sweep, advance the clock and add a newer
    // skipped candidate ahead of the cursor. Without the frozen bound the cursor
    // would chase this churn forever and never revisit the eligible workspace.
    let archived = false;
    for (let attempt = 0; attempt < 8 && !archived; attempt += 1) {
      clockMs += 24 * 60 * 60 * 1000;
      const churnId = randomUUID();
      const churnIssueId = randomUUID();
      await db.insert(executionWorkspaces).values({
        id: churnId,
        companyId: eligible.companyId,
        projectId: eligible.projectId,
        mode: "isolated_workspace",
        strategyType: "local_fs",
        name: `churn-${attempt}`,
        status: "active",
        providerType: "local_fs",
        updatedAt: new Date(clockMs),
      });
      await db.insert(issues).values({
        id: churnIssueId,
        companyId: eligible.companyId,
        projectId: eligible.projectId,
        title: `Churn ${attempt}`,
        status: "done",
        priority: "medium",
        executionWorkspaceId: churnId,
      });
      await db.insert(issues).values({
        id: randomUUID(),
        companyId: eligible.companyId,
        projectId: eligible.projectId,
        parentId: churnIssueId,
        title: `Churn child ${attempt}`,
        status: "todo",
        priority: "medium",
      });
      await db
        .update(executionWorkspaces)
        .set({ sourceIssueId: churnIssueId, updatedAt: new Date(clockMs) })
        .where(eq(executionWorkspaces.id, churnId));

      const sweep = await service.sweepTerminalWorkspaces(1);
      if (sweep.archived > 0) archived = true;
    }

    expect(archived).toBe(true);
    const [finalState] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, eligible.executionWorkspaceId));
    expect(finalState?.status).toBe("archived");
  }, 30_000);

  describe("reaper cooldown", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const nowMs = Date.UTC(2026, 5, 1);

    function cooldownService(cooldownDays: number) {
      return executionWorkspaceService(db, {
        now: () => new Date(nowMs),
        workspaceReaperCooldownDays: cooldownDays,
      });
    }

    async function statusOf(executionWorkspaceId: string) {
      const [row] = await db
        .select({ status: executionWorkspaces.status })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, executionWorkspaceId));
      return row?.status ?? null;
    }

    it("skips a terminal tree that is younger than the cooldown", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true });
      // Keep the workspace inside the sweep boundary that the fixed clock sets.
      await db
        .update(executionWorkspaces)
        .set({ updatedAt: new Date(nowMs - DAY_MS) })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      // The issue became terminal one day ago. A cooldown of seven days is not
      // over yet.
      await db
        .update(issues)
        .set({ completedAt: new Date(nowMs - DAY_MS) })
        .where(eq(issues.id, seeded.sourceIssueId));

      const sweep = await cooldownService(7).sweepTerminalWorkspaces();

      expect(sweep).toMatchObject({ archived: 0, skippedCooldown: 1 });
      expect(await statusOf(seeded.executionWorkspaceId)).toBe("active");
    }, 20_000);

    it("archives a terminal tree that is older than the cooldown", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
      await db
        .update(executionWorkspaces)
        .set({ updatedAt: new Date(nowMs - DAY_MS) })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      // The issue became terminal ten days ago. The seven-day cooldown is over.
      await db
        .update(issues)
        .set({ completedAt: new Date(nowMs - 10 * DAY_MS) })
        .where(eq(issues.id, seeded.sourceIssueId));

      const sweep = await cooldownService(7).sweepTerminalWorkspaces();

      expect(sweep).toMatchObject({ archived: 1, skippedCooldown: 0 });
      expect(await statusOf(seeded.executionWorkspaceId)).toBe("archived");
    }, 20_000);

    it("archives immediately when the cooldown is zero", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
      await db
        .update(executionWorkspaces)
        .set({ updatedAt: new Date(nowMs - DAY_MS) })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      // The issue became terminal now. A cooldown of zero disables the wait.
      await db
        .update(issues)
        .set({ completedAt: new Date(nowMs) })
        .where(eq(issues.id, seeded.sourceIssueId));

      const sweep = await cooldownService(0).sweepTerminalWorkspaces();

      expect(sweep).toMatchObject({ archived: 1, skippedCooldown: 0 });
      expect(await statusOf(seeded.executionWorkspaceId)).toBe("archived");
    }, 20_000);

    it("falls back to updatedAt when completedAt is null and gates the archive", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true });
      // The done issue has no completedAt. The anchor falls back to updatedAt.
      // Set updatedAt two days ago, inside the seven-day cooldown, so the sweep
      // must skip.
      await db
        .update(executionWorkspaces)
        .set({ updatedAt: new Date(nowMs - 2 * DAY_MS) })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      await db
        .update(issues)
        .set({ completedAt: null, updatedAt: new Date(nowMs - 2 * DAY_MS) })
        .where(eq(issues.id, seeded.sourceIssueId));

      const sweep = await cooldownService(7).sweepTerminalWorkspaces();

      expect(sweep).toMatchObject({ archived: 0, skippedCooldown: 1 });
      expect(await statusOf(seeded.executionWorkspaceId)).toBe("active");
    }, 20_000);
  });


  it("does not treat an unrelated inbound issue mention as delivery evidence", async () => {
    const seeded = await seedTerminalWorkspace();
    const unrelatedIssueId = randomUUID();
    await db.insert(issues).values({
      id: unrelatedIssueId,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      title: `Investigate ${seeded.identifier} follow-up`,
      status: "done",
      priority: "medium",
    });
    await db.insert(issueReferenceMentions).values({
      companyId: seeded.companyId,
      sourceIssueId: unrelatedIssueId,
      targetIssueId: seeded.sourceIssueId,
      sourceKind: "title",
      sourceRecordId: null,
      documentKey: null,
      matchedText: seeded.identifier,
    });
    await db.insert(issueWorkProducts).values({
      companyId: seeded.companyId,
      issueId: unrelatedIssueId,
      type: "pull_request",
      provider: "github",
      title: "Unrelated merged PR",
      url: "https://github.com/paperclipai/paperclip/pull/10624",
      status: "merged",
    });

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({
        status: executionWorkspaces.status,
        cleanupEligibleAt: executionWorkspaces.cleanupEligibleAt,
        cleanupReason: executionWorkspaces.cleanupReason,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The source issue has no recorded PR of its own, so its delivery state is
    // unknown; the unrelated issue's PR is not delivery evidence for it.
    expect(readiness?.deliveryState).toBe("unknown");
    expect(sweep).toMatchObject({ archived: 0, skippedUndelivered: 1 });
    expect(workspace).toMatchObject({
      status: "active",
      cleanupEligibleAt: null,
      cleanupReason: null,
    });
  });

  it("does not trust directly linked merged products for a different repository or branch", async () => {
    const seeded = await seedTerminalWorkspace();
    await db.insert(issueWorkProducts).values([
      {
        companyId: seeded.companyId,
        issueId: seeded.sourceIssueId,
        executionWorkspaceId: seeded.executionWorkspaceId,
        type: "pull_request",
        provider: "github",
        title: "Wrong branch merged PR",
        url: "https://github.com/paperclipai/paperclip/pull/10624",
        status: "merged",
      },
      {
        companyId: seeded.companyId,
        issueId: seeded.sourceIssueId,
        executionWorkspaceId: seeded.executionWorkspaceId,
        type: "pull_request",
        provider: "github",
        title: "Wrong repository merged PR",
        url: "https://github.com/unrelated/paperclip/pull/10623",
        status: "merged",
      },
    ]);

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(readiness?.deliveryState).toBe("unmerged");
    expect(sweep).toMatchObject({ archived: 0, skippedUndelivered: 1 });
    expect(workspace?.status).toBe("active");
  });

  it("does not reap undelivered committed work without a recorded merge marker", async () => {
    const seeded = await seedTerminalWorkspace();
    await fs.writeFile(path.join(seeded.worktreePath, "new-work.txt"), "not delivered\n", "utf8");
    await runGit(seeded.worktreePath, ["add", "new-work.txt"]);
    await runGit(seeded.worktreePath, ["commit", "-m", "New undelivered work"]);

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(readiness?.deliveryState).toBe("unknown");
    expect(readiness?.warnings).toContain(
      "This workspace is 2 commits ahead of main and is not merged.",
    );
    expect(sweep).toMatchObject({ archived: 0, skippedUndelivered: 1 });
    expect(workspace?.status).toBe("active");
  });

  it("does not reap uncommitted work after the workspace HEAD was delivered", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await fs.writeFile(path.join(seeded.worktreePath, "uncommitted.txt"), "not delivered\n", "utf8");

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(readiness?.deliveryState).toBe("merged_via_pr");
    expect(readiness?.warnings).toContain("The workspace has 1 untracked file.");
    expect(sweep).toMatchObject({ archived: 0, skippedUndelivered: 1 });
    expect(workspace?.status).toBe("active");
  });

  it("counts large untracked worktrees without allowing destructive cleanup", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const directory = path.join(seeded.worktreePath, ".worktrees", "task-retry");
    await fs.mkdir(directory, { recursive: true });
    for (let offset = 0; offset < 5_000; offset += 100) {
      await Promise.all(Array.from({ length: 100 }, (_, index) =>
        fs.writeFile(path.join(directory, `${offset + index}-${"source".repeat(32)}.ts`), "uncommitted\n"),
      ));
    }

    const status = await execFileAsync(
      "git",
      ["-C", seeded.worktreePath, "status", "--porcelain", "--untracked-files=all"],
      { maxBuffer: 2 * 1024 * 1024 },
    );
    expect(Buffer.byteLength(status.stdout, "utf8")).toBeGreaterThan(1024 * 1024);

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    expect(readiness?.git).toMatchObject({ hasUntrackedFiles: true, untrackedEntryCount: 5_000 });
    expect(readiness?.warnings).toContain("The workspace has 5000 untracked files.");
    expect(readiness?.blockingReasons).not.toContain(
      "Paperclip could not verify the workspace git status. Retry before destructive cleanup.",
    );
    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedUndelivered: 1 });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  }, 20_000);

  it("refuses cleanup when the worktree changes after delivery assessment", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    await db.update(executionWorkspaces).set({
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      metadata: {
        createdByRuntime: true,
        config: { cleanupCommand: "rm -f late-work.txt" },
      },
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    const racingService = executionWorkspaceService(db, {
      beforeTerminalWorkspaceCleanup: async () => {
        await fs.writeFile(path.join(seeded.worktreePath, "late-work.txt"), "not delivered\n", "utf8");
      },
      workspaceReaperCooldownDays: 0,
    });

    const sweep = await racingService.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(workspace?.status).toBe("cleanup_failed");
    expect(workspace?.cleanupReason).toContain("git worktree changed after delivery was verified");
    await expect(fs.readFile(path.join(seeded.worktreePath, "late-work.txt"), "utf8"))
      .resolves.toBe("not delivered\n");
  });

  async function terminalCleanupFailedActivity(executionWorkspaceId: string) {
    const rows = await db
      .select({ action: activityLog.action, details: activityLog.details })
      .from(activityLog)
      .where(eq(activityLog.entityId, executionWorkspaceId))
      .orderBy(activityLog.createdAt);
    return rows.filter((row) => row.action === "execution_workspace.issue_terminal_cleanup_failed");
  }

  async function terminalCleanupEscalations(executionWorkspaceId: string) {
    const rows = await db
      .select({ action: activityLog.action, details: activityLog.details })
      .from(activityLog)
      .where(eq(activityLog.entityId, executionWorkspaceId));
    return rows.filter((row) => row.action === "execution_workspace.issue_terminal_cleanup_escalated");
  }

  async function sourceIssueComments(issueId: string) {
    return db
      .select({ id: issueComments.id, body: issueComments.body, authorType: issueComments.authorType })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
  }

  // A service clock the test moves forward, so retry backoff windows elapse
  // without waiting.
  function testClock() {
    let current = Date.now();
    return {
      now: () => new Date(current),
      advance: (ms: number) => {
        current += ms;
      },
    };
  }

  it("records and escalates a determinate cleanup refusal once and does not retry it on later sweeps", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    const lateWorkPath = path.join(seeded.worktreePath, "late-work.txt");
    let cleanupAttempts = 0;
    const racingService = executionWorkspaceService(db, {
      beforeTerminalWorkspaceCleanup: async () => {
        cleanupAttempts += 1;
        await fs.writeFile(lateWorkPath, "not delivered\n", "utf8");
      },
      workspaceReaperCooldownDays: 0,
    });

    const sweeps = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // Remove the late file so a retry passes the pre-checks and reaches the
      // same refusal again, as a stuck production row does.
      await fs.rm(lateWorkPath, { force: true });
      sweeps.push(await racingService.sweepTerminalWorkspaces());
    }
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(sweeps[0]).toMatchObject({ cleanupFailed: 1, escalated: 1 });
    expect(sweeps[1]).toMatchObject({ checked: 0, cleanupFailed: 0, escalated: 0 });
    expect(sweeps[2]).toMatchObject({ checked: 0, cleanupFailed: 0, escalated: 0 });
    expect(cleanupAttempts).toBe(1);
    expect(await terminalCleanupFailedActivity(seeded.executionWorkspaceId)).toEqual([
      {
        action: "execution_workspace.issue_terminal_cleanup_failed",
        details: {
          sourceIssueId: seeded.sourceIssueId,
          failure: "Refusing terminal workspace cleanup because the git worktree changed after delivery was verified",
          lifecycleGeneration: 1,
          retrySuspended: true,
        },
      },
    ]);
    const comments = await sourceIssueComments(seeded.sourceIssueId);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.authorType).toBe("system");
    expect(comments[0]?.body).toContain("[Terminal workspace cleanup escalation]");
    expect(comments[0]?.body).toContain(seeded.executionWorkspaceId);
    expect(comments[0]?.body).toContain("the git worktree changed after delivery was verified");
    // The comment states only what is true today and names no hand remedy.
    expect(comments[0]?.body).toContain(
      "What this means: the workspace stays in cleanup_failed. Its worktree, branch and files stay as they are.",
    );
    expect(comments[0]?.body).toContain("Who looks at it: the board and the assignee of this issue.");
    expect(comments[0]?.body).toContain(
      "How it is removed: only the terminal workspace sweep removes a stranded worktree, and only when its cleanup gate proves that the work landed and the worktree is clean.",
    );
    expect(comments[0]?.body).toContain("This comment does not ask anyone to delete, archive or return the workspace.");
    expect(comments[0]?.body).not.toMatch(/discard|delivered again|must decide/i);
    expect(await terminalCleanupEscalations(seeded.executionWorkspaceId)).toEqual([
      {
        action: "execution_workspace.issue_terminal_cleanup_escalated",
        details: {
          sourceIssueId: seeded.sourceIssueId,
          failure: "Refusing terminal workspace cleanup because the git worktree changed after delivery was verified",
          cause: "determinate_refusal",
          lifecycleGeneration: 1,
          commentId: comments[0]?.id,
        },
      },
    ]);
    expect(workspace).toEqual({
      status: "cleanup_failed",
      cleanupReason: "issue_terminal | Refusing terminal workspace cleanup because the git worktree changed after delivery was verified",
    });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("retries a transient terminal cleanup failure after its backoff", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    const failure = "Refusing terminal workspace cleanup because the git status could not be verified";
    let cleanupAttempts = 0;
    const clock = testClock();
    const failingService = executionWorkspaceService(db, {
      beforeTerminalWorkspaceCleanup: async () => {
        cleanupAttempts += 1;
        throw new Error(failure);
      },
      workspaceReaperCooldownDays: 0,
      now: clock.now,
    });

    const first = await failingService.sweepTerminalWorkspaces();
    clock.advance(TERMINAL_CLEANUP_RETRY_BACKOFF_BASE_MS);
    const second = await failingService.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(first).toMatchObject({ cleanupFailed: 1, escalated: 0 });
    expect(second).toMatchObject({ checked: 1, cleanupFailed: 1, escalated: 0 });
    expect(cleanupAttempts).toBe(2);
    expect((await terminalCleanupFailedActivity(seeded.executionWorkspaceId)).map((row) => row.details)).toEqual([
      { sourceIssueId: seeded.sourceIssueId, failure, lifecycleGeneration: 1 },
      { sourceIssueId: seeded.sourceIssueId, failure, lifecycleGeneration: 1 },
    ]);
    expect(workspace).toEqual({ status: "cleanup_failed", cleanupReason: `issue_terminal | ${failure}` });
    expect(await terminalCleanupEscalations(seeded.executionWorkspaceId)).toEqual([]);
    expect(await sourceIssueComments(seeded.sourceIssueId)).toEqual([]);
  });

  it("stops retrying another cleanup refusal at the attempt ceiling after backoff and escalates it once", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    const failure = "git worktree cleanup lock is already held";
    let cleanupAttempts = 0;
    const clock = testClock();
    const failingService = executionWorkspaceService(db, {
      beforeTerminalWorkspaceCleanup: async () => {
        cleanupAttempts += 1;
        throw new Error(failure);
      },
      workspaceReaperCooldownDays: 0,
      now: clock.now,
    });

    expect(await failingService.sweepTerminalWorkspaces()).toMatchObject({ cleanupFailed: 1, escalated: 0 });
    for (let attempt = 2; attempt <= TERMINAL_CLEANUP_MAX_ATTEMPTS; attempt += 1) {
      // The wait before attempt N doubles with each failed attempt.
      const backoff = TERMINAL_CLEANUP_RETRY_BACKOFF_BASE_MS * 2 ** (attempt - 2);
      clock.advance(backoff - 1_000);
      expect(await failingService.sweepTerminalWorkspaces()).toMatchObject({ checked: 0, cleanupFailed: 0 });
      clock.advance(1_000);
      expect(await failingService.sweepTerminalWorkspaces()).toMatchObject({
        checked: 1,
        cleanupFailed: 1,
        escalated: attempt === TERMINAL_CLEANUP_MAX_ATTEMPTS ? 1 : 0,
      });
      // Only the attempt that reaches the ceiling is marked retrySuspended.
      const suspended = (await terminalCleanupFailedActivity(seeded.executionWorkspaceId))
        .filter((row) => row.details?.retrySuspended === true);
      expect(suspended).toHaveLength(attempt === TERMINAL_CLEANUP_MAX_ATTEMPTS ? 1 : 0);
    }
    // At the ceiling the row is not selected again, however long it waits.
    clock.advance(365 * 24 * 60 * 60 * 1000);
    expect(await failingService.sweepTerminalWorkspaces()).toMatchObject({ checked: 0, cleanupFailed: 0, escalated: 0 });

    const [workspace] = await db
      .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    const failures = await terminalCleanupFailedActivity(seeded.executionWorkspaceId);
    const comments = await sourceIssueComments(seeded.sourceIssueId);
    expect(cleanupAttempts).toBe(TERMINAL_CLEANUP_MAX_ATTEMPTS);
    expect(failures).toHaveLength(TERMINAL_CLEANUP_MAX_ATTEMPTS);
    expect(failures.filter((row) => row.details?.retrySuspended === true)).toHaveLength(1);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(failure);
    expect((await terminalCleanupEscalations(seeded.executionWorkspaceId)).map((row) => row.details)).toEqual([
      {
        sourceIssueId: seeded.sourceIssueId,
        failure,
        cause: "attempt_ceiling",
        lifecycleGeneration: 1,
        commentId: comments[0]?.id,
      },
    ]);
    expect(workspace).toEqual({ status: "cleanup_failed", cleanupReason: `issue_terminal | ${failure}` });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("backfills the escalation of an already-stranded workspace once without touching the row or the worktree", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    const failure = "Refusing terminal workspace cleanup because the git worktree changed after delivery was verified";
    // A row stranded before this change: the determinate reason is recorded and
    // its old activity row carries no lifecycle generation.
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        closedAt: new Date("2026-01-02T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason: `issue_terminal | ${failure}`,
        metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 1 },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    await db.insert(activityLog).values({
      companyId: seeded.companyId,
      actorType: "system",
      actorId: "workspace_terminality_reaper",
      action: "execution_workspace.issue_terminal_cleanup_failed",
      entityType: "execution_workspace",
      entityId: seeded.executionWorkspaceId,
      details: { sourceIssueId: seeded.sourceIssueId, failure },
    });
    const readWorkspaceRow = async () =>
      (await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId)))[0];
    const readWorktree = async () => ({
      head: await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]),
      branch: await readGit(seeded.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]),
      status: await readGit(seeded.worktreePath, ["status", "--porcelain", "--untracked-files=all"]),
      files: (await fs.readdir(seeded.worktreePath)).sort(),
    });
    const rowBefore = await readWorkspaceRow();
    const worktreeBefore = await readWorktree();
    let cleanupAttempts = 0;
    const backfillService = executionWorkspaceService(db, {
      beforeTerminalWorkspaceCleanup: async () => {
        cleanupAttempts += 1;
      },
      workspaceReaperCooldownDays: 0,
    });
    const dryRunService = executionWorkspaceService(db, { workspaceReaperCooldownDays: 0, dryRun: true });

    // A dry run writes nothing, and a reopened source issue is not escalated.
    const dryRun = await dryRunService.sweepTerminalWorkspaces();
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, seeded.sourceIssueId));
    const whileReopened = await backfillService.escalateStrandedTerminalCleanups();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, seeded.sourceIssueId));
    // Two concurrent backfills serialize on the lifecycle lock: one escalates.
    const concurrent = await Promise.all([
      backfillService.escalateStrandedTerminalCleanups(),
      backfillService.escalateStrandedTerminalCleanups(),
    ]);
    const second = await backfillService.escalateStrandedTerminalCleanups();
    const sweep = await backfillService.sweepTerminalWorkspaces();

    expect(dryRun).toMatchObject({ escalated: 0 });
    expect(whileReopened).toEqual({ escalated: 0, failed: 0 });
    expect(concurrent.map((run) => run.escalated).sort()).toEqual([0, 1]);
    expect(second).toEqual({ escalated: 0, failed: 0 });
    expect(sweep).toMatchObject({ checked: 0, escalated: 0 });
    expect(cleanupAttempts).toBe(0);
    expect(await readWorkspaceRow()).toEqual(rowBefore);
    expect(await readWorktree()).toEqual(worktreeBefore);
    const comments = await sourceIssueComments(seeded.sourceIssueId);
    expect(comments).toHaveLength(1);
    expect((await terminalCleanupEscalations(seeded.executionWorkspaceId)).map((row) => row.details)).toEqual([
      {
        sourceIssueId: seeded.sourceIssueId,
        failure,
        cause: "determinate_refusal",
        lifecycleGeneration: 1,
        commentId: comments[0]?.id,
      },
    ]);
    expect(await terminalCleanupFailedActivity(seeded.executionWorkspaceId)).toHaveLength(1);
    const [sourceIssue] = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, seeded.sourceIssueId));
    expect(sourceIssue?.status).toBe("done");
  });

  it("counts a cleanup that refuses without throwing as one attempt", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    // A runtime-created local_fs path that is a git worktree: cleanup refuses
    // with a warning and keeps the directory instead of throwing.
    await db
      .update(executionWorkspaces)
      .set({ providerType: "local_fs", metadata: { createdByRuntime: true } })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    const clock = testClock();
    const refusingService = executionWorkspaceService(db, { workspaceReaperCooldownDays: 0, now: clock.now });

    const first = await refusingService.sweepTerminalWorkspaces();
    clock.advance(TERMINAL_CLEANUP_RETRY_BACKOFF_BASE_MS);
    const second = await refusingService.sweepTerminalWorkspaces();
    const failures = await terminalCleanupFailedActivity(seeded.executionWorkspaceId);

    expect(first).toMatchObject({ cleanupFailed: 1 });
    expect(second).toMatchObject({ checked: 1, cleanupFailed: 1 });
    expect(failures.map((row) => row.details)).toEqual([
      expect.objectContaining({ failure: expect.stringContaining("because it is a git repository"), lifecycleGeneration: 1 }),
      expect.objectContaining({ failure: expect.stringContaining("because it is a git repository"), lifecycleGeneration: 1 }),
    ]);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  // A row stranded with the determinate refusal before this sweep ran: no
  // escalation marker and no generation-tagged failure row yet.
  async function strandWithDeterminateRefusal(executionWorkspaceId: string, branchName: string | null) {
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        closedAt: new Date("2026-01-02T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason:
          "issue_terminal | Refusing terminal workspace cleanup because the git worktree changed after delivery was verified",
        metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 1 },
        branchName,
      })
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
  }

  it("passes a stranded recorded-branch mismatch of a merged delivery to the cleanup path once, then escalates it", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    // The row records a delivery branch that is not checked out. The branch also
    // exists as a local ref, so every cleanup gate refuses the attempt.
    const recordedBranch = "fm/recorded-delivery-branch";
    await runGit(seeded.repoRoot, ["branch", recordedBranch, "main"]);
    await strandWithDeterminateRefusal(seeded.executionWorkspaceId, recordedBranch);

    const first = await svc.sweepTerminalWorkspaces();
    const second = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // One attempt reached the cleanup path and was refused, then escalated.
    expect(first).toMatchObject({ checked: 1, eligible: 1, cleanupFailed: 1, archived: 0, escalated: 1 });
    expect(second).toMatchObject({ checked: 0, cleanupFailed: 0, escalated: 0 });
    expect((await terminalCleanupFailedActivity(seeded.executionWorkspaceId)).map((row) => row.details)).toEqual([
      {
        sourceIssueId: seeded.sourceIssueId,
        failure: "Refusing terminal workspace cleanup because the git worktree changed after delivery was verified",
        lifecycleGeneration: 1,
        retrySuspended: true,
      },
    ]);
    expect((await terminalCleanupEscalations(seeded.executionWorkspaceId)).map((row) => row.details?.cause))
      .toEqual(["determinate_refusal"]);
    expect(workspace).toEqual({
      status: "cleanup_failed",
      cleanupReason: "issue_terminal | Refusing terminal workspace cleanup because the git worktree changed after delivery was verified",
    });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    expect(await readGit(seeded.repoRoot, ["rev-parse", "--verify", `refs/heads/${recordedBranch}`])).toBeTruthy();
  }, 20_000);

  it.each([
    { name: "no recorded branch", mergedAt: "2026-01-01T00:00:00Z" as string | number | null, prStatus: "merged", recordedBranch: null as string | null, inSqlClass: false },
    { name: "no merged PR", mergedAt: null, prStatus: "merged", recordedBranch: "fm/recorded-delivery-branch", inSqlClass: false },
    { name: "an unmerged PR that carries a mergedAt", mergedAt: "2026-01-01T00:00:00Z", prStatus: "ready_for_review", recordedBranch: "fm/recorded-delivery-branch", inSqlClass: false },
    { name: "a merged PR with a blank mergedAt", mergedAt: "   ", prStatus: "merged", recordedBranch: "fm/recorded-delivery-branch", inSqlClass: false },
    { name: "a merged PR with a non-string mergedAt", mergedAt: 1767225600, prStatus: "merged", recordedBranch: "fm/recorded-delivery-branch", inSqlClass: false },
    { name: "the recorded branch checked out", mergedAt: "2026-01-01T00:00:00Z", prStatus: "merged", recordedBranch: "PAP-16015-delivery", inSqlClass: true },
  ])("keeps a determinate refusal with $name out of the cleanup path and escalates it once", async (row) => {
    const seeded = await seedTerminalWorkspace({ publish: true });
    if (row.mergedAt !== null) {
      await db.insert(issueWorkProducts).values({
        companyId: seeded.companyId,
        issueId: seeded.sourceIssueId,
        executionWorkspaceId: seeded.executionWorkspaceId,
        type: "pull_request",
        provider: "github",
        title: "Delivered PR",
        url: "https://github.com/paperclipai/paperclip/pull/10623",
        status: row.prStatus,
        metadata: { mergedAt: row.mergedAt },
      });
    }
    await strandWithDeterminateRefusal(seeded.executionWorkspaceId, row.recordedBranch);
    let cleanupAttempts = 0;
    const service = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 0,
      beforeTerminalWorkspaceCleanup: async () => {
        cleanupAttempts += 1;
      },
    });

    const first = await service.sweepTerminalWorkspaces();
    const second = await service.sweepTerminalWorkspaces();

    // Only the recorded-branch class is selected; the loop still refuses to
    // attempt it when the recorded branch is the checked-out branch.
    expect(first).toMatchObject({ checked: row.inSqlClass ? 1 : 0, eligible: 0, cleanupFailed: 0, archived: 0, escalated: 1 });
    expect(second).toMatchObject({ checked: 0, eligible: 0, escalated: 0 });
    expect(cleanupAttempts).toBe(0);
    expect(await terminalCleanupFailedActivity(seeded.executionWorkspaceId)).toEqual([]);
    expect(await terminalCleanupEscalations(seeded.executionWorkspaceId)).toHaveLength(1);
    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    expect(workspace?.status).toBe("cleanup_failed");
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  }, 20_000);

  describe("a stranded recorded-branch row that is not proven landed and clean", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const fixedNowMs = Date.UTC(2026, 5, 1);
    const determinateReason =
      "issue_terminal | Refusing terminal workspace cleanup because the git worktree changed after delivery was verified";

    // Each row is in the recorded-branch SQL class (determinate refusal, a
    // recorded branch that differs from the checked-out branch, a recorded
    // merged PR, no escalation) with exactly one disqualifying condition. The
    // recorded branch is absent as a local ref, HEAD equals the recorded merged
    // PR head and is pushed, and the tree is clean, so a gate that accepts a
    // landed recorded-branch mismatch would remove the base row and only the
    // disqualifier keeps the worktree. For the unlanded commit, the new commit
    // also moves HEAD away from the merged PR head, so both the landed clause
    // and the remote clause refuse it.
    const cases: Array<{
      name: string;
      prepare: (seeded: Awaited<ReturnType<typeof seedTerminalWorkspace>>) => Promise<void>;
      options?: { activeRun?: boolean };
      cooldownDays?: number;
      gitStatusUnavailable?: boolean;
      gitReadable?: boolean;
      pathExists?: boolean;
    }> = [
      {
        name: "an unlanded commit on no remote",
        prepare: async (seeded) => {
          await fs.writeFile(path.join(seeded.worktreePath, "unlanded.txt"), "unlanded\n", "utf8");
          await runGit(seeded.worktreePath, ["add", "unlanded.txt"]);
          await runGit(seeded.worktreePath, ["commit", "-m", "Unlanded change"]);
        },
      },
      {
        name: "a dirty tracked file",
        prepare: async (seeded) => {
          await fs.writeFile(path.join(seeded.worktreePath, "delivered.txt"), "edited\n", "utf8");
        },
      },
      {
        name: "an untracked file",
        prepare: async (seeded) => {
          await fs.writeFile(path.join(seeded.worktreePath, "untracked.txt"), "untracked\n", "utf8");
        },
      },
      {
        name: "a missing worktree path",
        pathExists: false,
        gitReadable: false,
        prepare: async (seeded) => {
          await fs.rm(seeded.worktreePath, { recursive: true, force: true });
        },
      },
      {
        name: "a path that is not a git repository",
        gitReadable: false,
        prepare: async (seeded) => {
          await fs.rm(path.join(seeded.worktreePath, ".git"), { force: true });
        },
      },
      {
        name: "an active run on the source issue",
        options: { activeRun: true },
        prepare: async () => {},
      },
      {
        name: "a linked open issue",
        prepare: async (seeded) => {
          await db.insert(issues).values({
            id: randomUUID(),
            companyId: seeded.companyId,
            projectId: seeded.projectId,
            title: "Open linked issue",
            status: "todo",
            priority: "medium",
            executionWorkspaceId: seeded.executionWorkspaceId,
          });
        },
      },
      {
        name: "the reaper cooldown",
        cooldownDays: 7,
        prepare: async (seeded) => {
          await db
            .update(issues)
            .set({ completedAt: new Date(fixedNowMs - DAY_MS) })
            .where(eq(issues.id, seeded.sourceIssueId));
        },
      },
      {
        name: "a reopen-pending fence",
        prepare: async (seeded) => {
          await db
            .update(executionWorkspaces)
            .set({
              metadata: {
                [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 1,
                [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
                [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: new Date(fixedNowMs).toISOString(),
              },
            })
            .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
        },
      },
      {
        name: "a git status that cannot be verified",
        gitStatusUnavailable: true,
        prepare: async () => {},
      },
    ];

    it.each(cases)("keeps the worktree and escalates once for $name", async (row) => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true, ...row.options });
      await strandWithDeterminateRefusal(seeded.executionWorkspaceId, "fm/recorded-delivery-branch");
      await db
        .update(issueWorkProducts)
        .set({ metadata: { mergedAt: "2026-01-01T00:00:00Z", headSha: seeded.headSha } })
        .where(eq(issueWorkProducts.issueId, seeded.sourceIssueId));
      await row.prepare(seeded);
      const filesBefore = row.pathExists === false ? null : (await fs.readdir(seeded.worktreePath)).sort();
      const headBefore = row.gitReadable === false ? null : await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]);
      const service = executionWorkspaceService(db, {
        workspaceReaperCooldownDays: row.cooldownDays ?? 0,
        now: () => new Date(fixedNowMs),
      });
      const statusSpy = row.gitStatusUnavailable
        ? vi.spyOn(workspaceGitOperationScheduler, "run").mockRejectedValue(new Error("scan queue unavailable"))
        : null;

      let sweep;
      try {
        sweep = await service.sweepTerminalWorkspaces();
      } finally {
        statusSpy?.mockRestore();
      }
      const [workspace] = await db
        .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

      expect(sweep.archived).toBe(0);
      expect(workspace).toEqual({ status: "cleanup_failed", cleanupReason: determinateReason });
      const escalations = await terminalCleanupEscalations(seeded.executionWorkspaceId);
      expect(escalations).toHaveLength(1);
      expect(escalations[0]?.details?.cause).toBe("determinate_refusal");
      const archivedRows = await db
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(and(
          eq(activityLog.entityId, seeded.executionWorkspaceId),
          eq(activityLog.action, "execution_workspace.issue_terminal_archived"),
        ));
      expect(archivedRows).toHaveLength(0);
      if (row.pathExists === false) {
        await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
      } else {
        await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
        expect((await fs.readdir(seeded.worktreePath)).sort()).toEqual(filesBefore);
      }
      if (headBefore !== null) {
        expect(await readGit(seeded.worktreePath, ["rev-parse", "HEAD"])).toBe(headBefore);
      }
    }, 30_000);
  });

  it.each([
    { name: "already-escalated stranded rows", olderSourceStatus: "done", olderEscalated: true },
    { name: "stranded rows whose source issue reopened", olderSourceStatus: "in_progress", olderEscalated: false },
  ])("does not let $name fill the escalation batch", async ({ olderSourceStatus, olderEscalated }) => {
    const seeded = await seedTerminalWorkspace();
    const determinateReason =
      "issue_terminal | Refusing terminal workspace cleanup because the git worktree changed after delivery was verified";
    const generationOne = { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 1 };
    // A full batch of older stranded rows that the escalation must skip.
    const older = Array.from({ length: TERMINAL_CLEANUP_ESCALATION_BATCH_LIMIT }, (_, index) => ({
      workspaceId: randomUUID(),
      issueId: randomUUID(),
      index,
    }));
    const [company] = await db
      .select({ issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.id, seeded.companyId));
    await db.insert(issues).values(older.map((row) => ({
      id: row.issueId,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      identifier: `${company!.issuePrefix}-${row.index + 100}`,
      title: `Escalated source ${row.index}`,
      status: olderSourceStatus,
      priority: "medium",
    })));
    await db.insert(executionWorkspaces).values(older.map((row) => ({
      id: row.workspaceId,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      sourceIssueId: row.issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: `escalated-${row.index}`,
      status: "cleanup_failed",
      providerType: "git_worktree",
      cleanupReason: determinateReason,
      metadata: generationOne,
      updatedAt: new Date("2019-01-01T00:00:00Z"),
    })));
    if (olderEscalated) {
      await db.insert(activityLog).values(older.map((row) => ({
        companyId: seeded.companyId,
        actorType: "system",
        actorId: "workspace_terminality_reaper",
        action: "execution_workspace.issue_terminal_cleanup_escalated",
        entityType: "execution_workspace",
        entityId: row.workspaceId,
        details: { sourceIssueId: row.issueId, lifecycleGeneration: 1 },
      })));
    }
    // The newest stranded row sorts after the whole older batch.
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        cleanupReason: determinateReason,
        metadata: generationOne,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(await svc.escalateStrandedTerminalCleanups()).toEqual({ escalated: 1, failed: 0 });
    expect(await sourceIssueComments(seeded.sourceIssueId)).toHaveLength(1);
    expect(await terminalCleanupEscalations(seeded.executionWorkspaceId)).toHaveLength(1);
  });

  // Postgres exposes no event for "a session is waiting on this lock", so poll
  // pg_locks until another session's advisory lock request is queued.
  async function waitForAdvisoryLockWaiter(): Promise<boolean> {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const rows = Array.from(await db.execute(
        sql`select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted`,
      )) as Array<{ waiting: number }>;
      if ((rows[0]?.waiting ?? 0) > 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  it("does not escalate a row that leaves the stranded state while the escalation waits for its lock", async () => {
    const seeded = await seedTerminalWorkspace();
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        cleanupReason:
          "issue_terminal | Refusing terminal workspace cleanup because the git worktree changed after delivery was verified",
        metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 1 },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    // The server test tsconfig lib predates Promise.withResolvers.
    let signalLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    let releaseLock!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    // Stand in for an operator archive: it holds the workspace lifecycle lock
    // and moves the row out of cleanup_failed in an uncommitted transaction.
    const holder = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`execution_workspace_lifecycle:${seeded.executionWorkspaceId}`}, 0))`,
      );
      await tx
        .update(executionWorkspaces)
        .set({ status: "archived" })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      signalLocked();
      await released;
    });
    await locked;

    // The escalation still selects the row (the archive is uncommitted), then
    // waits for the lock.
    const escalation = svc.escalateStrandedTerminalCleanups();
    const sawWaiter = await waitForAdvisoryLockWaiter();
    releaseLock();
    await holder;

    expect(sawWaiter).toBe(true);
    expect(await escalation).toEqual({ escalated: 0, failed: 0 });
    expect(await sourceIssueComments(seeded.sourceIssueId)).toEqual([]);
    expect(await terminalCleanupEscalations(seeded.executionWorkspaceId)).toEqual([]);
  });

  it("does not escalate a row whose source issue reopens while the escalation waits for its lock", async () => {
    const seeded = await seedTerminalWorkspace();
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        cleanupReason:
          "issue_terminal | Refusing terminal workspace cleanup because the git worktree changed after delivery was verified",
        metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 1 },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    let signalLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    let releaseLock!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    // Hold the workspace lifecycle lock without changing the workspace row.
    const holder = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`execution_workspace_lifecycle:${seeded.executionWorkspaceId}`}, 0))`,
      );
      signalLocked();
      await released;
    });
    await locked;

    // The escalation selects the row while the source issue is done, then waits.
    const escalation = svc.escalateStrandedTerminalCleanups();
    const sawWaiter = await waitForAdvisoryLockWaiter();
    // The source issue reopens before the escalation gets the lock.
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, seeded.sourceIssueId));
    releaseLock();
    await holder;

    expect(sawWaiter).toBe(true);
    expect(await escalation).toEqual({ escalated: 0, failed: 0 });
    expect(await sourceIssueComments(seeded.sourceIssueId)).toEqual([]);
    // No marker, so the generation can still be escalated if the issue closes again.
    expect(await terminalCleanupEscalations(seeded.executionWorkspaceId)).toEqual([]);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, seeded.sourceIssueId));
    expect(await svc.escalateStrandedTerminalCleanups()).toEqual({ escalated: 1, failed: 0 });
  });

  // A cleanup that returns cleaned: false with no warning records the bare
  // reason "issue_terminal" (no " | " suffix).
  async function strandWithBareReason(executionWorkspaceId: string) {
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        closedAt: new Date("2026-01-02T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason: "issue_terminal",
        metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 1 },
      })
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
  }

  async function insertTaggedCleanupFailures(seeded: { companyId: string; executionWorkspaceId: string; sourceIssueId: string }) {
    await db.insert(activityLog).values(Array.from({ length: TERMINAL_CLEANUP_MAX_ATTEMPTS }, () => ({
      companyId: seeded.companyId,
      actorType: "system",
      actorId: "workspace_terminality_reaper",
      action: "execution_workspace.issue_terminal_cleanup_failed",
      entityType: "execution_workspace",
      entityId: seeded.executionWorkspaceId,
      details: { sourceIssueId: seeded.sourceIssueId, failure: "cleanup did not complete", lifecycleGeneration: 1 },
    })));
  }

  it("retries a cleanup_failed row whose reason is the bare issue_terminal", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    await strandWithBareReason(seeded.executionWorkspaceId);
    let cleanupAttempts = 0;
    const refusingService = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 0,
      beforeTerminalWorkspaceCleanup: async () => {
        cleanupAttempts += 1;
        throw new Error("git worktree cleanup lock is already held");
      },
    });

    const sweep = await refusingService.sweepTerminalWorkspaces();

    expect(sweep).toMatchObject({ checked: 1, cleanupFailed: 1, archived: 0 });
    expect(cleanupAttempts).toBe(1);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("escalates a cleanup_failed row whose reason is the bare issue_terminal at the attempt ceiling", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    await strandWithBareReason(seeded.executionWorkspaceId);
    await insertTaggedCleanupFailures(seeded);

    expect(await svc.escalateStrandedTerminalCleanups()).toEqual({ escalated: 1, failed: 0 });
    const comments = await sourceIssueComments(seeded.sourceIssueId);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("Refusal: cleanup did not complete");
    expect((await terminalCleanupEscalations(seeded.executionWorkspaceId)).map((row) => row.details)).toEqual([
      {
        sourceIssueId: seeded.sourceIssueId,
        failure: "cleanup did not complete",
        cause: "attempt_ceiling",
        lifecycleGeneration: 1,
        commentId: comments[0]?.id,
      },
    ]);
  });

  it.each([
    { name: "an archived row with the bare issue_terminal reason", status: "archived", cleanupReason: "issue_terminal" as string | null },
    { name: "a cleanup_failed row with another reason prefix", status: "cleanup_failed", cleanupReason: "issue_terminal_other" },
    { name: "a cleanup_failed row with no reason", status: "cleanup_failed", cleanupReason: null },
  ])("does not newly retry or escalate $name", async (row) => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: row.status,
        closedAt: new Date("2026-01-02T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason: row.cleanupReason,
        metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 1 },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    await insertTaggedCleanupFailures(seeded);

    const sweep = await svc.sweepTerminalWorkspaces();

    expect(sweep).toMatchObject({ checked: 0, escalated: 0 });
    expect(await svc.escalateStrandedTerminalCleanups()).toEqual({ escalated: 0, failed: 0 });
    expect(await sourceIssueComments(seeded.sourceIssueId)).toEqual([]);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("retries a determinate refusal again after the recorded cleanup state changes", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    const lateWorkPath = path.join(seeded.worktreePath, "late-work.txt");
    let refuse = true;
    const clock = testClock();
    const racingService = executionWorkspaceService(db, {
      beforeTerminalWorkspaceCleanup: async () => {
        if (refuse) await fs.writeFile(lateWorkPath, "not delivered\n", "utf8");
      },
      workspaceReaperCooldownDays: 0,
      now: clock.now,
    });

    expect(await racingService.sweepTerminalWorkspaces()).toMatchObject({ cleanupFailed: 1 });
    await fs.rm(lateWorkPath, { force: true });
    expect(await racingService.sweepTerminalWorkspaces()).toMatchObject({ checked: 0 });

    // A later cleanup attempt outside the sweep recorded a different failure.
    refuse = false;
    await db
      .update(executionWorkspaces)
      .set({ cleanupReason: "issue_terminal | git worktree cleanup lock is already held" })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    // The changed row is still one attempt into its backoff.
    clock.advance(TERMINAL_CLEANUP_RETRY_BACKOFF_BASE_MS);
    const retried = await racingService.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(retried).toMatchObject({ checked: 1, archived: 1, cleanupFailed: 0 });
    expect(workspace?.status).toBe("archived");
    await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
  });

  it("does not write stale cleanup-failure state onto a newer archive lifecycle", async () => {
    // Reproduce the cleanup-failure race. The reaper archives the workspace at one
    // generation and captures it. The cleanup then throws. Before the catch handler
    // writes the cleanup-failed status, a reopen and a fresh archive raise the
    // generation. The catch handler must skip its write, so the stale failure never
    // overwrites the newer archive lifecycle.
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    const newerReason = "newer_archive_lifecycle_marker";
    const racingService = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 0,
      beforeTerminalWorkspaceCleanup: async (workspace) => {
        // Stand in for a reopen and a fresh archive that ran after this sweep
        // captured the generation. Raise the generation past the captured value,
        // keep the row closed, then force the cleanup to throw.
        await db
          .update(executionWorkspaces)
          .set({
            status: "archived",
            cleanupReason: newerReason,
            metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 2 },
            updatedAt: new Date(),
          })
          .where(eq(executionWorkspaces.id, workspace.id));
        throw new Error("forced cleanup failure");
      },
    });

    const sweep = await racingService.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({
        status: executionWorkspaces.status,
        cleanupReason: executionWorkspaces.cleanupReason,
        metadata: executionWorkspaces.metadata,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(sweep).toMatchObject({ cleanupFailed: 1 });
    // The fenced write saw the raised generation and skipped, so the newer
    // lifecycle state survives untouched.
    expect(workspace?.status).toBe("archived");
    expect(workspace?.cleanupReason).toBe(newerReason);
    expect(
      (workspace?.metadata as Record<string, unknown> | null)?.[EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY],
    ).toBe(2);
  });

  it("archives terminal workspaces without running configured cleanup hooks", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    const cleanupMarker = path.join(path.dirname(seeded.worktreePath), `cleanup-marker-${randomUUID()}`);
    tempDirs.add(cleanupMarker);
    await db.update(executionWorkspaces).set({
      metadata: {
        createdByRuntime: true,
        config: { cleanupCommand: `touch ${cleanupMarker}` },
      },
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
    expect(workspace?.status).toBe("archived");
    await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
    await expect(fs.access(cleanupMarker)).rejects.toThrow();
  });

  it("does not reap a reopened workspace while the source issue is still terminal", async () => {
    // Reproduce the reverse-ordering race. A resume reopens the archived
    // workspace and publishes it active, but the route has not yet changed the
    // source issue out of the terminal state. The sweep must not archive and
    // destroy the rebuilt worktree in this window.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          // A fresh timestamp marks the reopen as in flight, so the sweep skips it.
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: new Date().toISOString(),
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(sweep).toMatchObject({ archived: 0, skippedReopened: 1 });
    expect(workspace?.status).toBe("active");
    // The reopen flag stays until the source issue leaves the terminal state.
    expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(true);
    // The rebuilt worktree is intact.
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("clears a stranded reopen flag whose consumer never ran, then reaps on a later sweep", async () => {
    // A reopen published the workspace active and set the flag, but the consuming
    // request never moved the source issue out of the terminal state, and the
    // response-end clear never landed. The flag is older than the grace period.
    // The first sweep clears the stranded flag; a later sweep archives the row.
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    const strandedSince = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: strandedSince,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const firstSweep = await svc.sweepTerminalWorkspaces();
    const [afterClear] = await db
      .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The first sweep clears the stranded flag but keeps the row active, so a
    // retried resume can still reuse the rebuilt worktree.
    expect(firstSweep).toMatchObject({ archived: 0, clearedStaleReopenPending: 1 });
    expect(afterClear?.status).toBe("active");
    expect(metadataHasReopenPendingConsumption(afterClear?.metadata as Record<string, unknown> | null)).toBe(false);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();

    // A later sweep archives the reclaimed workspace through the normal path.
    const secondSweep = await svc.sweepTerminalWorkspaces();
    const [afterArchive] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(secondSweep).toMatchObject({ archived: 1 });
    expect(afterArchive?.status).toBe("archived");
  });

  it("keeps the reopen fence for a request that outruns the grace period", async () => {
    // A reopen published the workspace active and set the flag. The consuming
    // request still runs, but it outran the grace period, so the flag looks
    // stale by age. A live run owns the fence, so the sweep must not clear it.
    // If the sweep cleared it, a later sweep could archive and destroy the
    // rebuilt worktree under the running request.
    const seeded = await seedTerminalWorkspace({ mergedPr: true, activeRun: true });
    const staleSince = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: staleSince,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The live run holds the fence, so the sweep skips the workspace and keeps
    // the flag. It clears nothing.
    expect(sweep).toMatchObject({ archived: 0, skippedReopened: 1, clearedStaleReopenPending: 0 });
    expect(workspace?.status).toBe("active");
    expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(true);
    // The rebuilt worktree is intact.
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("refreshes the reopen fence for an in-flight request, so a later sweep keeps it", async () => {
    // The consuming request is an HTTP request, not a heartbeat run, so the sweep
    // cannot see it through the active-run check. The request re-stamps the flag on
    // an interval below the grace period. This test drives one re-stamp on a flag
    // that already looks stale by age. After the re-stamp the flag looks fresh, so
    // the sweep skips the workspace and clears nothing, even with no active run.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const staleSince = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: staleSince,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const result = await svc.refreshReopenPendingConsumption({
      workspaceId: seeded.executionWorkspaceId,
      expectedGeneration: 4,
    });
    expect(result).toEqual({ refreshed: true });

    const [afterRefresh] = await db
      .select({ metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    const refreshedSince = readMetadataReopenPendingConsumptionSince(
      afterRefresh?.metadata as Record<string, unknown> | null,
    );
    // The re-stamp moved the timestamp forward, so the flag no longer looks stale.
    expect(refreshedSince).not.toBeNull();
    expect(refreshedSince!.getTime()).toBeGreaterThan(new Date(staleSince).getTime());

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The fresh flag keeps the fence, so the sweep skips the workspace and clears
    // nothing, even though no heartbeat run owns it.
    expect(sweep).toMatchObject({ archived: 0, skippedReopened: 1, clearedStaleReopenPending: 0 });
    expect(workspace?.status).toBe("active");
    expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(true);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("does not refresh the reopen fence when a newer generation owns it", async () => {
    // A newer reopen or an archive raised the generation, so the flag belongs to a
    // new owner. A stale caller must not re-stamp another owner's fence. The
    // refresh reports refreshed=false and leaves the timestamp unchanged.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const since = new Date(Date.now() - 60 * 1000).toISOString();
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 7,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: since,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const result = await svc.refreshReopenPendingConsumption({
      workspaceId: seeded.executionWorkspaceId,
      expectedGeneration: 4,
    });
    expect(result).toEqual({ refreshed: false });

    const [afterRefresh] = await db
      .select({ metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    const unchangedSince = readMetadataReopenPendingConsumptionSince(
      afterRefresh?.metadata as Record<string, unknown> | null,
    );
    expect(unchangedSince?.toISOString()).toBe(since);
  });

  it("does not refresh the reopen fence when the flag is already clear", async () => {
    // The response-end clear already removed the flag. A late keepalive tick must
    // not revive it. The refresh reports refreshed=false and adds no flag.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const result = await svc.refreshReopenPendingConsumption({
      workspaceId: seeded.executionWorkspaceId,
      expectedGeneration: 4,
    });
    expect(result).toEqual({ refreshed: false });

    const [afterRefresh] = await db
      .select({ metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    expect(metadataHasReopenPendingConsumption(afterRefresh?.metadata as Record<string, unknown> | null)).toBe(false);
  });

  it("clears the reopen flag once the source issue leaves the terminal state", async () => {
    // The resume transition committed, so the source issue is non-terminal. The
    // sweep clears the stale reopen flag so a later terminal cycle can reap the
    // workspace normally.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    await db
      .update(issues)
      .set({ status: "in_progress" })
      .where(eq(issues.id, seeded.sourceIssueId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(sweep).toMatchObject({ archived: 0, skippedNonTerminalTree: 1 });
    expect(workspace?.status).toBe("active");
    expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(false);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("refuses to archive a reopen-pending workspace and leaves the row unchanged", async () => {
    // Close the second destructive path. The archive route calls
    // archiveWorkspaceUnderLifecycleLock. A reopen published this row active with
    // the reopen-pending flag while the source issue is still terminal. The
    // archive must not close or clear the flag, so the destruction fence never
    // removes the rebuilt worktree during the reopen consumption window.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const result = await svc.archiveWorkspaceUnderLifecycleLock({
      id: seeded.executionWorkspaceId,
      patch: {},
      closedAt: new Date(),
    });

    expect(result).toEqual({ outcome: "reopen_pending" });

    const [workspace] = await db
      .select({
        status: executionWorkspaces.status,
        closedAt: executionWorkspaces.closedAt,
        metadata: executionWorkspaces.metadata,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The row stays active, keeps the flag, and keeps its generation.
    expect(workspace?.status).toBe("active");
    expect(workspace?.closedAt).toBeNull();
    expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(true);
    expect(
      (workspace?.metadata as Record<string, unknown> | null)?.[EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY],
    ).toBe(4);
    // The rebuilt worktree is intact.
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("archives while a bound live-run card remains attached", async () => {
    const seeded = await seedTerminalWorkspace({ activeRun: true });

    const result = await svc.archiveWorkspaceUnderLifecycleLock({
      id: seeded.executionWorkspaceId,
      patch: {},
      closedAt: new Date(),
    });

    expect(result?.outcome).toBe("archived");
    expect((await svc.getById(seeded.executionWorkspaceId))?.status).toBe("archived");
    const [sourceIssue] = await db
      .select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, seeded.sourceIssueId));
    expect(sourceIssue?.executionWorkspaceId).toBe(seeded.executionWorkspaceId);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("archives while a bound card has an unstamped queued run", async () => {
    const seeded = await seedTerminalWorkspace();
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId: seeded.companyId,
      name: "Queued runner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      companyId: seeded.companyId,
      agentId,
      status: "queued",
      issueId: seeded.sourceIssueId,
      contextSnapshot: { issueId: seeded.sourceIssueId },
    });

    const result = await svc.archiveWorkspaceUnderLifecycleLock({
      id: seeded.executionWorkspaceId,
      patch: {},
      closedAt: new Date(),
    });

    expect(result?.outcome).toBe("archived");
    expect((await svc.getById(seeded.executionWorkspaceId))?.status).toBe("archived");
  });

  it("removes the working directory while live bindings stay, then the next run recovers", async () => {
    const seeded = await seedTerminalWorkspace();
    const siblingId = randomUUID();
    const agentId = randomUUID();
    const sourceRunId = randomUUID();
    const siblingRunId = randomUUID();
    await db.insert(issues).values({
      id: siblingId,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      title: "Sibling still running",
      status: "in_progress",
      priority: "medium",
      issueNumber: 2,
      identifier: `${seeded.identifier}-2`,
      executionWorkspaceId: seeded.executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    await db.update(issues).set({
      status: "in_progress",
      executionWorkspacePreference: "reuse_existing",
    }).where(eq(issues.id, seeded.sourceIssueId));
    await db.insert(agents).values({
      id: agentId,
      companyId: seeded.companyId,
      name: "Live runner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: sourceRunId,
        companyId: seeded.companyId,
        agentId,
        status: "running",
        issueId: seeded.sourceIssueId,
      },
      {
        id: siblingRunId,
        companyId: seeded.companyId,
        agentId,
        status: "running",
        issueId: siblingId,
      },
    ]);
    await db.update(issues).set({ checkoutRunId: sourceRunId }).where(eq(issues.id, seeded.sourceIssueId));
    await db.update(issues).set({ executionRunId: siblingRunId }).where(eq(issues.id, siblingId));

    const archived = await svc.archiveWorkspaceUnderLifecycleLock({
      id: seeded.executionWorkspaceId,
      patch: {},
      closedAt: new Date(),
    });
    expect(archived?.outcome).toBe("archived");
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    const cleanup = await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        id: workspace.id,
        companyId: workspace.companyId,
        cwd: workspace.cwd,
        providerType: workspace.providerType,
        providerRef: workspace.providerRef,
        branchName: workspace.branchName,
        repoUrl: workspace.repoUrl,
        baseRef: workspace.baseRef,
        projectId: workspace.projectId,
        projectWorkspaceId: workspace.projectWorkspaceId,
        sourceIssueId: workspace.sourceIssueId,
        metadata: workspace.metadata as Record<string, unknown> | null,
      },
    });
    expect(cleanup.cleaned).toBe(true);
    await expect(fs.stat(seeded.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    const bound = await db.select({
      id: issues.id,
      executionWorkspaceId: issues.executionWorkspaceId,
    }).from(issues).where(eq(issues.executionWorkspaceId, seeded.executionWorkspaceId));
    expect(bound.map((row) => row.id).sort()).toEqual([seeded.sourceIssueId, siblingId].sort());

    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.sourceIssueId));
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: seeded.companyId,
      agentId,
      issueId: seeded.sourceIssueId,
      status: "queued",
      contextSnapshot: { issueId: seeded.sourceIssueId },
    }).returning();
    const selected = await selectHeartbeatEnvironment(db, {
      run,
      agent,
      task: {
        issueRef: issue,
        issueContext: issue,
        issueId: issue.id,
        executionProjectId: issue.projectId,
        workspaceProjectContext: { hasWorkspace: false },
        boundSourceWorkspace: null,
        hasSelectedWorkspaceSource: false,
        taskWorkspaceIntent: null,
        responsibleUserId: null,
        context: {},
        freshWorkspace: null,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        requestedExecutionWorkspaceMode: "isolated_workspace",
        isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy: null,
        issueExecutionWorkspaceSettings: { mode: "isolated_workspace" },
      },
      config: { config: {}, sourceWorkspaceConfig: {}, issueAssigneeOverrides: null },
      services: {
        environmentsSvc: environmentService(db),
        executionWorkspacesSvc: svc,
        instanceSettings: instanceSettingsService(db),
        findSharedWorkspaceHolder: async () => null,
        findExecutionWorkspaceHolder: async () => null,
      },
    });
    expect(selected.deferred).toBe(false);
    if (selected.deferred) throw new Error("environment selection deferred");
    expect(selected.workspaceReuseRequest.bindingUnrestorable).toBe(true);
    expect(selected.requestedShouldReuseExisting).toBe(false);

    const recovered = await realizeExecutionWorkspace({
      base: {
        baseCwd: seeded.repoRoot,
        source: "project_primary",
        projectId: seeded.projectId,
        workspaceId: seeded.executionWorkspaceId,
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          existingBranch: workspace.branchName,
        },
      },
      issue: {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
      },
      agent: {
        id: agent.id,
        name: agent.name,
        companyId: agent.companyId,
      },
    });
    await expect(fs.stat(recovered.cwd)).resolves.toBeTruthy();
    expect(recovered.cwd).not.toBe(seeded.worktreePath);
    const [sibling] = await db.select({
      executionWorkspaceId: issues.executionWorkspaceId,
    }).from(issues).where(eq(issues.id, siblingId));
    expect(sibling?.executionWorkspaceId).toBe(seeded.executionWorkspaceId);
  }, 30_000);

  it("continues destructive cleanup when a bound run starts after archive", async () => {
    const seeded = await seedTerminalWorkspace();
    const archived = await svc.archiveWorkspaceUnderLifecycleLock({
      id: seeded.executionWorkspaceId,
      patch: {},
      closedAt: new Date(),
    });
    expect(archived?.outcome).toBe("archived");
    if (!archived || archived.outcome !== "archived") throw new Error("workspace was not archived");

    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId: seeded.companyId,
      name: "Late runner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: seeded.companyId,
      agentId,
      status: "queued",
    });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, seeded.sourceIssueId));
    const destroy = vi.fn(async () => ({ cleaned: true }));

    const result = await svc.fenceClosedWorkspaceDestruction({
      workspaceId: seeded.executionWorkspaceId,
      capturedGeneration: archived.capturedGeneration,
      destroy,
    });

    expect(result).toEqual({ skippedReopened: false, result: { cleaned: true } });
    expect(destroy).toHaveBeenCalledTimes(1);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("does not overwrite a newer archive when a stale cleanup failure lands late", async () => {
    // The archive route records a cleanup failure through the generation-fenced
    // write after the destructive cleanup throws. Simulate a reopen and a fresh
    // archive that raised the generation before the stale failure lands. The
    // generation guard skips the stale write, so the newer archive keeps its own
    // closedAt, cleanupReason, and status.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const staleClosedAt = new Date(Date.now() - 60_000);
    // The first archive closed the row at generation 2.
    await db
      .update(executionWorkspaces)
      .set({
        status: "archived",
        closedAt: staleClosedAt,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 2,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // A resume reopened the row and a fresh archive raised the generation to 3.
    const newerClosedAt = new Date();
    await db
      .update(executionWorkspaces)
      .set({
        status: "archived",
        closedAt: newerClosedAt,
        cleanupReason: "newer archive",
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 3,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The first archive's cleanup failure lands late at the captured generation 2.
    const skipped = await svc.applyClosedWorkspaceCleanupOutcome({
      id: seeded.executionWorkspaceId,
      closedAt: staleClosedAt,
      capturedGeneration: 2,
      cleanupReason: "stale teardown boom",
      markCleanupFailed: true,
    });
    expect(skipped).toBeNull();

    const [row] = await db
      .select({
        status: executionWorkspaces.status,
        closedAt: executionWorkspaces.closedAt,
        cleanupReason: executionWorkspaces.cleanupReason,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    // The newer archive survives; the stale failure did not overwrite it.
    expect(row?.status).toBe("archived");
    expect(row?.cleanupReason).toBe("newer archive");
    expect(row?.closedAt?.getTime()).toBe(newerClosedAt.getTime());
  });

  it("applies the cleanup outcome only while the row is still closed at the captured generation", async () => {
    // The archive route records the cleanup outcome after the destruction fence
    // returns. While the row is still closed at the captured generation, the
    // guarded write records the warnings and the cleanup_failed status. After a
    // resume reopened the row and raised the generation, the guard skips the write
    // so a stale patch does not overwrite the rebuilt worktree's active state.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "archived",
        closedAt: new Date(),
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 2,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const closedAt = new Date();
    const applied = await svc.applyClosedWorkspaceCleanupOutcome({
      id: seeded.executionWorkspaceId,
      closedAt,
      capturedGeneration: 2,
      cleanupReason: "teardown warning",
      markCleanupFailed: true,
    });
    expect(applied?.status).toBe("cleanup_failed");
    expect(applied?.cleanupReason).toBe("teardown warning");

    // Simulate a resume that reopened the row and raised the generation after the
    // destruction fence returned.
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 3,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const skipped = await svc.applyClosedWorkspaceCleanupOutcome({
      id: seeded.executionWorkspaceId,
      closedAt: new Date(),
      capturedGeneration: 2,
      cleanupReason: "stale teardown warning",
      markCleanupFailed: true,
    });
    expect(skipped).toBeNull();

    const [row] = await db
      .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    // The reopened active row survives; the stale cleanup patch did not land.
    expect(row?.status).toBe("active");
    expect(row?.cleanupReason).toBeNull();
  });

  it("routes every terminal-workspace write through one generation-fenced gateway that skips a stale generation", async () => {
    // One gateway gates every destructive terminal-workspace write. This test
    // raises the lifecycle generation past the value each writer captured, then
    // drives all four refactored writers. Each writer must skip, because the one
    // gateway sees the newer generation. This proves the single choke-point.

    // Writer 1 (clearReopenPendingConsumptionUnderLock), reached through
    // clearReopenPendingConsumptionForUnconsumedReopen. A reopen published the row
    // active at generation 5 and set the flag. A newer reopen then raised the
    // generation to 6. A clear that presents the stale generation 5 must skip.
    const clearSeed = await seedTerminalWorkspace({ mergedPr: true });
    const clearSince = new Date(Date.now() - 60_000).toISOString();
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 6,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: clearSince,
        },
      })
      .where(eq(executionWorkspaces.id, clearSeed.executionWorkspaceId));
    const clearResult = await svc.clearReopenPendingConsumptionForUnconsumedReopen({
      workspaceId: clearSeed.executionWorkspaceId,
      issue: { id: clearSeed.sourceIssueId, companyId: clearSeed.companyId },
      actor: { agentId: null, actorType: "user" },
      expectedGeneration: 5,
    });
    expect(clearResult).toEqual({ cleared: false });
    const [afterClear] = await db
      .select({ metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, clearSeed.executionWorkspaceId));
    // The newer owner keeps its flag, so the stale clear did not touch the fence.
    expect(metadataHasReopenPendingConsumption(afterClear?.metadata as Record<string, unknown> | null)).toBe(true);

    // Writer 2 (refreshReopenPendingConsumptionUnderLock), reached through
    // refreshReopenPendingConsumption. A refresh that presents the stale
    // generation 5 must skip and leave the timestamp unchanged.
    const refreshResult = await svc.refreshReopenPendingConsumption({
      workspaceId: clearSeed.executionWorkspaceId,
      expectedGeneration: 5,
    });
    expect(refreshResult).toEqual({ refreshed: false });
    const [afterRefresh] = await db
      .select({ metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, clearSeed.executionWorkspaceId));
    expect(
      readMetadataReopenPendingConsumptionSince(afterRefresh?.metadata as Record<string, unknown> | null)?.toISOString(),
    ).toBe(clearSince);

    // Writer 3 (cleanupTerminalWorkspace) runs its destructive cleanup through the
    // same gateway call as fenceClosedWorkspaceDestruction, with the same
    // closed-status guard. The row is closed at generation 3, but the caller
    // captured generation 2, so the gateway skips and never runs the destroy body.
    const destroySeed = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "archived",
        closedAt: new Date(),
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 3,
        },
      })
      .where(eq(executionWorkspaces.id, destroySeed.executionWorkspaceId));
    const destroy = vi.fn(async () => "destroyed");
    const destroyResult = await svc.fenceClosedWorkspaceDestruction({
      workspaceId: destroySeed.executionWorkspaceId,
      capturedGeneration: 2,
      destroy,
    });
    expect(destroyResult).toEqual({ skippedReopened: true });
    expect(destroy).not.toHaveBeenCalled();

    // Writer 4 (markTerminalCleanupFailedFenced). The reaper archives the row at
    // one generation and captures it. The cleanup then throws. Before the catch
    // handler writes cleanup_failed, a reopen and a fresh archive raise the
    // generation. The fenced write must skip, so the newer archive survives.
    const failSeed = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    const newerReason = "newer_archive_lifecycle_marker";
    const racingService = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 0,
      beforeTerminalWorkspaceCleanup: async (workspace) => {
        await db
          .update(executionWorkspaces)
          .set({
            status: "archived",
            cleanupReason: newerReason,
            metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 2 },
            updatedAt: new Date(),
          })
          .where(eq(executionWorkspaces.id, workspace.id));
        throw new Error("forced cleanup failure");
      },
    });
    const sweep = await racingService.sweepTerminalWorkspaces();
    expect(sweep).toMatchObject({ cleanupFailed: 1 });
    const [afterFail] = await db
      .select({
        status: executionWorkspaces.status,
        cleanupReason: executionWorkspaces.cleanupReason,
        metadata: executionWorkspaces.metadata,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, failSeed.executionWorkspaceId));
    // The fenced write saw the raised generation and skipped, so the newer
    // lifecycle state survives untouched.
    expect(afterFail?.status).toBe("archived");
    expect(afterFail?.cleanupReason).toBe(newerReason);
    expect(
      (afterFail?.metadata as Record<string, unknown> | null)?.[EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY],
    ).toBe(2);
  });

  it("holds Git index and ref locks across terminal cleanup", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    await db.update(executionWorkspaces).set({
      metadata: {
        createdByRuntime: true,
        gitBranchOwnershipVersion: 1,
      },
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    let commitFailure = "";
    let refUpdateFailure = "";
    const lockingService = executionWorkspaceService(db, {
      beforeTerminalWorkspaceCleanup: async () => {
        try {
          await runGit(seeded.worktreePath, ["commit", "--allow-empty", "-m", "Late commit"]);
        } catch (error) {
          commitFailure = error instanceof Error ? error.message : String(error);
        }
        try {
          await runGit(seeded.worktreePath, ["update-ref", "HEAD", seeded.headSha!]);
        } catch (error) {
          refUpdateFailure = error instanceof Error ? error.message : String(error);
        }
      },
      workspaceReaperCooldownDays: 0,
    });

    const sweep = await lockingService.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(commitFailure).toContain("index.lock");
    expect(refUpdateFailure).toMatch(/HEAD\.lock|refs\/heads\/PAP-16015-delivery\.lock/);
    expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
    expect(workspace).toMatchObject({ status: "archived", cleanupReason: "issue_terminal" });
    await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
    expect(await readGit(seeded.repoRoot, ["branch", "--list", "PAP-16015-delivery"])).toBeNull();
  });

  it("reaps only fully-terminal delivered workspaces without active checkout runs", async () => {
    const eligible = await seedTerminalWorkspace({ mergedPr: true, childStatus: "done", publish: true });
    const activeRun = await seedTerminalWorkspace({ mergedPr: true, activeRun: true });
    const openDescendant = await seedTerminalWorkspace({ mergedPr: true, childStatus: "todo" });
    const undelivered = await seedTerminalWorkspace();

    const result = await svc.sweepTerminalWorkspaces();
    const rows = await db
      .select({ id: executionWorkspaces.id, status: executionWorkspaces.status, cleanupEligibleAt: executionWorkspaces.cleanupEligibleAt, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(inArray(executionWorkspaces.id, [
        eligible.executionWorkspaceId,
        activeRun.executionWorkspaceId,
        openDescendant.executionWorkspaceId,
        undelivered.executionWorkspaceId,
      ]));
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(result).toMatchObject({ archived: 1, skippedActiveRun: 1, skippedNonTerminalTree: 1, skippedUndelivered: 1 });
    expect(byId.get(eligible.executionWorkspaceId)).toMatchObject({ status: "archived", cleanupReason: "issue_terminal" });
    expect(byId.get(eligible.executionWorkspaceId)?.cleanupEligibleAt).toBeInstanceOf(Date);
    expect(byId.get(activeRun.executionWorkspaceId)?.status).toBe("active");
    expect(byId.get(openDescendant.executionWorkspaceId)?.status).toBe("active");
    expect(byId.get(undelivered.executionWorkspaceId)?.status).toBe("active");

    const second = await svc.sweepTerminalWorkspaces();
    expect(second.archived).toBe(0);
    expect((await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, eligible.executionWorkspaceId)))[0]?.status).toBe("archived");

    await issueService(db).update(eligible.sourceIssueId, {
      status: "todo",
      actorUserId: "local-board",
    });
    const reopenedWorkspace = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, eligible.executionWorkspaceId))
      .then((rows) => rows[0]);
    const reopenActivities = await db
      .select({ action: activityLog.action })
      .from(activityLog)
      .where(eq(activityLog.entityId, eligible.executionWorkspaceId));
    expect(reopenedWorkspace?.status).toBe("archived");
    expect(reopenActivities).toContainEqual({ action: "execution_workspace.source_issue_reopened" });
  }, 20_000);

  it("allows archiving shared workspace sessions with warnings even when issues are still open", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspaces",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
      },
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      isPrimary: true,
      cwd: "/tmp/paperclip-primary",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Shared workspace",
      status: "active",
      providerType: "local_fs",
      cwd: "/tmp/paperclip-primary",
      metadata: {
        config: {
          teardownCommand: "bash ./scripts/teardown.sh",
        },
      },
    });
    await db.insert(issues).values({
      id: randomUUID(),
      companyId,
      projectId,
      title: "Still working",
      status: "todo",
      priority: "medium",
      executionWorkspaceId,
    });

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({
      workspaceId: executionWorkspaceId,
      deliveryState: "unknown",
      state: "ready_with_warnings",
      isSharedWorkspace: true,
      isProjectPrimaryWorkspace: true,
      isDestructiveCloseAllowed: true,
    });
    expect(readiness?.blockingReasons).toEqual([]);
    expect(readiness?.warnings).toEqual(expect.arrayContaining([
      "This workspace is still linked to an open issue. Archiving it will detach this shared workspace session from those issues, but keep the underlying project workspace available.",
      "This shared workspace session points at project workspace infrastructure. Archiving it only removes the session record.",
    ]));
  });

  async function seedSharedLocalWorkspace(cwd: string, options: { metadata?: Record<string, unknown> } = {}) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspaces",
      status: "in_progress",
      executionWorkspacePolicy: { enabled: true },
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      isPrimary: true,
      cwd,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Shared workspace",
      status: "active",
      providerType: "local_fs",
      cwd,
      metadata: options.metadata ?? null,
    });
    return { executionWorkspaceId };
  }

  it("treats an existing workspace directory that is not a git repository as ready", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-non-git-workspace-"));
    tempDirs.add(workspaceDir);
    await fs.writeFile(path.join(workspaceDir, "notes.txt"), "plain files\n", "utf8");
    const { executionWorkspaceId } = await seedSharedLocalWorkspace(workspaceDir);

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({
      state: "ready_with_warnings",
      isDestructiveCloseAllowed: true,
      git: { repoRoot: null, hasDirtyTrackedFiles: false, hasUntrackedFiles: false },
    });
    expect(readiness?.blockingReasons).toEqual([]);
    expect(readiness?.warnings.some((warning) => warning.startsWith("Could not inspect git status"))).toBe(false);
  });

  it("plans removal of a runtime-created plain workspace directory", async () => {
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-non-git-runtime-"));
    tempDirs.add(parentDir);
    const workspaceDir = path.join(parentDir, "task");
    await fs.mkdir(workspaceDir);
    const { executionWorkspaceId } = await seedSharedLocalWorkspace(workspaceDir, {
      metadata: { createdByRuntime: true },
    });
    await db.update(projectWorkspaces).set({ cwd: path.join(parentDir, "primary") })
      .where(eq(projectWorkspaces.cwd, workspaceDir));

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness?.blockingReasons).toEqual([]);
    expect(readiness?.git).toMatchObject({ repoRoot: null, createdByRuntime: true });
    expect(readiness?.plannedActions.map((action) => action.kind)).toContain("remove_local_directory");
  });

  it("still blocks close when an ancestor directory holds an unreadable .git marker", async () => {
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ancestor-git-workspace-"));
    tempDirs.add(parentDir);
    await fs.writeFile(path.join(parentDir, ".git"), `gitdir: ${path.join(parentDir, "missing-git-dir")}\n`, "utf8");
    const workspaceDir = path.join(parentDir, "nested", "task");
    await fs.mkdir(workspaceDir, { recursive: true });
    const { executionWorkspaceId } = await seedSharedLocalWorkspace(workspaceDir);

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({ state: "blocked", isDestructiveCloseAllowed: false });
    expect(readiness?.blockingReasons).toContain(
      "Paperclip could not verify the workspace git status. Retry before destructive cleanup.",
    );
  });

  it("still blocks close when the workspace .git marker is a dangling symlink", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-dangling-git-workspace-"));
    tempDirs.add(workspaceDir);
    await fs.symlink(path.join(workspaceDir, "unmounted-repo", ".git"), path.join(workspaceDir, ".git"));
    const { executionWorkspaceId } = await seedSharedLocalWorkspace(workspaceDir);

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({ state: "blocked", isDestructiveCloseAllowed: false });
    expect(readiness?.blockingReasons).toContain(
      "Paperclip could not verify the workspace git status. Retry before destructive cleanup.",
    );
  });

  it("still blocks close when a workspace git repository cannot be inspected", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-broken-git-workspace-"));
    tempDirs.add(workspaceDir);
    // A worktree-style .git pointer whose git dir is missing: git refuses to read it.
    await fs.writeFile(path.join(workspaceDir, ".git"), `gitdir: ${path.join(workspaceDir, "missing-git-dir")}\n`, "utf8");
    const { executionWorkspaceId } = await seedSharedLocalWorkspace(workspaceDir);

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({ state: "blocked", isDestructiveCloseAllowed: false });
    expect(readiness?.blockingReasons).toContain(
      "Paperclip could not verify the workspace git status. Retry before destructive cleanup.",
    );
  });

  it("clears matching environment selections transactionally without touching other workspaces", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const matchingWorkspaceId = randomUUID();
    const otherWorkspaceId = randomUUID();
    const untouchedWorkspaceId = randomUUID();
    const environmentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace cleanup",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
      },
    });
    await db.insert(executionWorkspaces).values([
      {
        id: matchingWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "directory",
        name: "Matching workspace",
        status: "active",
        providerType: "local_fs",
        cwd: "/tmp/workspace-a",
        metadata: {
          source: "manual",
          config: {
            environmentId,
            cleanupCommand: "echo clean",
          },
        },
      },
      {
        id: otherWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "directory",
        name: "Different environment",
        status: "active",
        providerType: "local_fs",
        cwd: "/tmp/workspace-b",
        metadata: {
          source: "manual",
          config: {
            environmentId: randomUUID(),
          },
        },
      },
      {
        id: untouchedWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "directory",
        name: "No environment",
        status: "active",
        providerType: "local_fs",
        cwd: "/tmp/workspace-c",
        metadata: {
          source: "manual",
        },
      },
    ]);

    const cleared = await svc.clearEnvironmentSelection(companyId, environmentId);

    expect(cleared).toBe(1);

    const rows = await db
      .select({
        id: executionWorkspaces.id,
        metadata: executionWorkspaces.metadata,
      })
      .from(executionWorkspaces)
      .where(inArray(executionWorkspaces.id, [matchingWorkspaceId, otherWorkspaceId, untouchedWorkspaceId]));

    const byId = new Map(rows.map((row) => [row.id, row.metadata as Record<string, unknown> | null]));
    expect(readExecutionWorkspaceConfig(byId.get(matchingWorkspaceId) ?? null)).toMatchObject({
      environmentId: null,
      cleanupCommand: "echo clean",
    });
    expect(readExecutionWorkspaceConfig(byId.get(otherWorkspaceId) ?? null)).toMatchObject({
      environmentId: expect.any(String),
    });
    expect(readExecutionWorkspaceConfig(byId.get(untouchedWorkspaceId) ?? null)).toBeNull();
  });

  it("limits reusable summaries to open non-shared execution workspaces", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const openWorkspaceId = randomUUID();
    const sharedWorkspaceId = randomUUID();
    const closedWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Reusable workspaces",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
      },
    });
    await db.insert(executionWorkspaces).values([
      {
        id: openWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Open isolated workspace",
        status: "idle",
        providerType: "git_worktree",
        cwd: "/tmp/open-workspace",
        branchName: "paperclip/open",
      },
      {
        id: sharedWorkspaceId,
        companyId,
        projectId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "Shared session",
        status: "active",
        providerType: "local_fs",
        cwd: "/tmp/project-primary",
      },
      {
        id: closedWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Closed isolated workspace",
        status: "active",
        providerType: "git_worktree",
        cwd: "/tmp/closed-workspace",
        closedAt: new Date("2026-05-23T20:00:00.000Z"),
      },
    ]);

    const summaries = await svc.listSummaries(companyId, {
      projectId,
      reuseEligible: true,
    });

    expect(summaries).toEqual([
      expect.objectContaining({
        id: openWorkspaceId,
        name: "Open isolated workspace",
        mode: "isolated_workspace",
        status: "idle",
        cwd: "/tmp/open-workspace",
        branchName: "paperclip/open",
      }),
    ]);
  });

  it("limits summaries to the requested ids while keeping company scope and the read condition", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const projectId = randomUUID();
    const otherProjectId = randomUUID();
    const requestedId = randomUUID();
    const hiddenId = randomUUID();
    const unrequestedId = randomUUID();
    const otherCompanyWorkspaceId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Paperclip", issuePrefix: `I${companyId.slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false },
      { id: otherCompanyId, name: "Other", issuePrefix: `O${otherCompanyId.slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false },
    ]);
    await db.insert(projects).values([
      { id: projectId, companyId, name: "Ids", status: "in_progress" },
      { id: otherProjectId, companyId: otherCompanyId, name: "Other ids", status: "in_progress" },
    ]);
    const workspace = (id: string, owner: string, project: string, name: string) => ({
      id,
      companyId: owner,
      projectId: project,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name,
      status: "active",
      providerType: "git_worktree",
      cwd: `/tmp/${id}`,
    });
    await db.insert(executionWorkspaces).values([
      workspace(requestedId, companyId, projectId, "Requested"),
      workspace(hiddenId, companyId, projectId, "Hidden by read condition"),
      workspace(unrequestedId, companyId, projectId, "Not requested"),
      workspace(otherCompanyWorkspaceId, otherCompanyId, otherProjectId, "Other company"),
    ]);

    const summaries = await svc.listSummaries(companyId, {
      ids: [requestedId, hiddenId, otherCompanyWorkspaceId],
      readCondition: sql<boolean>`${executionWorkspaces.id} <> ${hiddenId}`,
    });

    expect(summaries.map((summary) => summary.id)).toEqual([requestedId]);
  });

  it("reconciles a forward branch record, comments on the source issue, and resolves matching workspace recovery", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const actualBranch = await readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const fingerprint = await fingerprintWorkspaceBranchIncoherenceForTest({
      repoRoot,
      worktreePath,
      sourceIssueId: issueId,
      executionWorkspaceId,
      expectedBranch: "feature/recorded",
      actualBranch,
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-123",
      status: "blocked",
      priority: "medium",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "feature/recorded",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });
    await insertBoardWorkspaceRecovery(companyId, issueId, fingerprint);

    const result = await svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });

    expect(result.workspace.branchName).toBe("feature/current");
    expect(result.workspace.name).toBe("feature/current");
    expect(result.inspection).toMatchObject({
      fromBranch: "feature/recorded",
      toBranch: "feature/current",
      ancestryVerdict: "ancestor",
      fingerprint,
    });
    expect(result.recoveryAction).toMatchObject({
      kind: "workspace_validation",
      status: "resolved",
      outcome: "restored",
      fingerprint,
    });

    const [comment] = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comment).toMatchObject({
      companyId,
      issueId,
      authorType: "user",
      authorUserId: "local-board",
    });
    expect(comment?.body).toContain("Execution workspace branch reconciled.");
    expect(comment?.body).toContain("- Mode: `forward`");
    expect(comment?.body).toContain("- From branch: `feature/recorded`");
    expect(comment?.body).toContain("- To branch: `feature/current`");
    expect(comment?.body).toContain(`- Fingerprint: \`${fingerprint}\``);
    expect(comment?.body).toContain(`- Recovery action: \`${result.recoveryAction?.id}\``);

    const [recoveryAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(recoveryAction).toMatchObject({
      status: "resolved",
      outcome: "restored",
      resolutionNote: "Execution workspace branch record reconciled from \"feature/recorded\" to \"feature/current\".",
    });
  }, 20_000);

  it("refuses branch reconcile on an unmanaged worktree before any git runs when the managed sandbox is required", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const unmanagedPath = path.join(os.tmpdir(), `paperclip-unmanaged-${randomUUID()}`);
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "PAP", requireBoardApprovalForNewAgents: false });
    await db.insert(projects).values({ id: projectId, companyId, name: "Reconcile floor", status: "in_progress" });
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Source task", identifier: "PAP-900", status: "blocked", priority: "medium" });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId, companyId, projectId, sourceIssueId: issueId,
      mode: "isolated_workspace", strategyType: "git_worktree", name: "feature/recorded", status: "idle",
      providerType: "git_worktree", cwd: unmanagedPath, providerRef: unmanagedPath, branchName: "feature/recorded", baseRef: "main",
    });
    const restoreFloor = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) });
    try {
      await expect(
        svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
          mode: "forward", reason: null,
          actor: { actorType: "user", actorId: "local-board", agentId: null, runId: null },
        }),
      ).rejects.toMatchObject({ status: 422, details: { code: "managed_sandbox_host_command_unavailable" } });
    } finally { restoreFloor(); }
  });

  it("reconciles forward when the recorded branch has no resolvable commit and the worktree is clean", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-missing-recorded-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["worktree", "add", "-b", "feature/current", worktreePath, "HEAD"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Missing recorded branch",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-124",
      status: "blocked",
      priority: "medium",
    });
    await insertMissingRecordedBranchWorkspace(executionWorkspaceId, companyId, projectId, issueId, worktreePath);

    const result = await svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });

    expect(result.workspace.branchName).toBe("feature/current");
    expect(result.workspace.name).toBe("feature/current");
    expect(result.inspection).toMatchObject({
      fromBranch: "feature/never-created",
      toBranch: "feature/current",
      fromSha: null,
      ancestryVerdict: "unknown",
      cleanliness: "clean",
    });

    const [comment] = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comment?.body).toContain("Execution workspace branch reconciled.");
    expect(comment?.body).toContain("- From branch: `feature/never-created`");
    expect(comment?.body).toContain("- To branch: `feature/current`");
  }, 20_000);

  it("keeps forward reconciliation fail-closed when the recorded branch is missing but the worktree is dirty", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-missing-recorded-dirty-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["worktree", "add", "-b", "feature/current", worktreePath, "HEAD"]);
    await fs.writeFile(path.join(worktreePath, "uncommitted.txt"), "dirty work\n", "utf8");

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Missing recorded branch dirty",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-125",
      status: "blocked",
      priority: "medium",
    });
    await insertMissingRecordedBranchWorkspace(executionWorkspaceId, companyId, projectId, issueId, worktreePath);

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("requires the recorded branch to be an ancestor"),
    });
  }, 20_000);

  it("keeps forward reconciliation fail-closed when the checked-out branch ref does not resolve either", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-missing-both-refs-${randomUUID()}`);
    tempDirs.add(worktreePath);

    // An empty tree keeps the worktree clean even after its branch ref is
    // deleted, so this exercises the adoption gate rather than cleanliness.
    const emptyTreeSha = (await readGit(repoRoot, ["hash-object", "-t", "tree", "/dev/null"]))!;
    const emptyCommitSha = (await readGit(repoRoot, ["commit-tree", emptyTreeSha, "-m", "empty base"]))!;
    await runGit(repoRoot, ["branch", "empty-base", emptyCommitSha]);
    await runGit(repoRoot, ["worktree", "add", "-b", "feature/current", worktreePath, "empty-base"]);
    // Deleting the local ref while it is checked out leaves symbolic-ref still
    // reporting the branch name even though nothing resolves to a commit.
    await runGit(repoRoot, ["update-ref", "-d", "refs/heads/feature/current"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Missing both branch refs",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-126",
      status: "blocked",
      priority: "medium",
    });
    await insertMissingRecordedBranchWorkspace(executionWorkspaceId, companyId, projectId, issueId, worktreePath);

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("requires the recorded branch to be an ancestor"),
    });
  }, 20_000);

  it("quarantine_restore rescues dirty live-branch work, resolves recovery, and returns the source issue to todo", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-quarantine-restore-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", "-b", "feature/live", worktreePath, "feature/recorded"]);
    await fs.appendFile(path.join(worktreePath, "README.md"), "dirty tracked work\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "untracked.txt"), "dirty untracked work\n", "utf8");

    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const actualBranch = await readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const fingerprint = await fingerprintWorkspaceBranchIncoherenceForTest({
      repoRoot,
      worktreePath,
      sourceIssueId: issueId,
      executionWorkspaceId,
      expectedBranch: "feature/recorded",
      actualBranch,
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await insertActiveCodexCoder(agentId, companyId);
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Source task",
      identifier: "PAP-124",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await insertRecordedBranchWorkspace(executionWorkspaceId, companyId, projectId, projectWorkspaceId, issueId, worktreePath);
    await insertBoardWorkspaceRecovery(companyId, issueId, fingerprint);

    const result = await svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "quarantine_restore",
      reason: "rescue dirty work and restore recorded branch",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });

    expect(result.workspace.branchName).toBe("feature/recorded");
    expect(result.inspection).toMatchObject({
      fromBranch: "feature/recorded",
      toBranch: "feature/live",
      cleanliness: "dirty",
      fingerprint,
    });
    expect(result.rescueRef).toMatchObject({
      branchName: expect.stringMatching(/^paperclip\/rescue\/PAP-124\/\d{8}T\d{6}Z$/),
      fileCount: 2,
    });
    expect(result.restoredSourceIssue).toMatchObject({
      id: issueId,
      status: "todo",
      assigneeAgentId: agentId,
    });
    expect(result.sourceIssueStatusChanged).toBe(true);
    expect(result.recoveryAction).toMatchObject({
      kind: "workspace_validation",
      status: "resolved",
      outcome: "restored",
      fingerprint,
    });

    const rescueRef = result.rescueRef!.branchName;
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe("feature/recorded");
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBeNull();
    await expect(readGit(repoRoot, ["show", `${rescueRef}:untracked.txt`])).resolves.toBe("dirty untracked work");

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(sourceIssue).toMatchObject({
      status: "todo",
      checkoutRunId: null,
      executionRunId: null,
    });

    const [recoveryAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(recoveryAction).toMatchObject({
      status: "resolved",
      outcome: "restored",
      resolutionNote: `Execution workspace dirty worktree quarantined on "${rescueRef}" and restored recorded branch "feature/recorded".`,
    });

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId))
      .orderBy(issueComments.createdAt);
    expect(comments).toHaveLength(2);
    expect(comments[0]?.body).toContain("Execution workspace dirty worktree quarantined before restore.");
    expect(comments[0]?.body).toContain(`Rescue branch: \`${rescueRef}\``);
    expect(comments[1]?.body).toContain("Execution workspace branch reconciled.");
    expect(comments[1]?.body).toContain("- Mode: `quarantine_restore`");
    expect(comments[1]?.body).toContain(`- Rescue ref: \`${rescueRef}\``);
  }, 20_000);

  it("quarantine_restore rejects active runtime services before creating a rescue branch", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-quarantine-running-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", "-b", "feature/live", worktreePath, "feature/recorded"]);
    await fs.appendFile(path.join(worktreePath, "README.md"), "dirty tracked work\n", "utf8");

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const runtimeServiceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-125",
      status: "blocked",
      priority: "medium",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "feature/recorded",
      status: "active",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });
    await insertRunningWorkspaceService(runtimeServiceId, companyId, projectId, executionWorkspaceId, issueId, worktreePath);

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "quarantine_restore",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: "Execution workspace branch reconciliation requires all runtime services to be stopped",
      details: {
        inspection: expect.objectContaining({
          cleanliness: "dirty",
          fromBranch: "feature/recorded",
          toBranch: "feature/live",
        }),
        runtimeServices: [
          {
            id: runtimeServiceId,
            serviceName: "web",
            status: "running",
          },
        ],
      },
    });

    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe("feature/live");
    await expect(readGit(
      repoRoot,
      ["for-each-ref", "--format=%(refname:short)", "refs/paperclip/rescue"],
    )).resolves.toBeNull();
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it.each(["review", "approval"] as const)(
    "quarantine_restore preserves pending execution-%s semantics on the source issue",
    async (stageType) => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-quarantine-${stageType}-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", "-b", "feature/live", worktreePath, "feature/recorded"]);
    await fs.appendFile(path.join(worktreePath, "README.md"), "dirty tracked review work\n", "utf8");

    const companyId = randomUUID();
    const coderAgentId = randomUUID();
    const reviewerAgentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const reviewStageId = randomUUID();
    const actualBranch = await readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const fingerprint = await fingerprintWorkspaceBranchIncoherenceForTest({
      repoRoot,
      worktreePath,
      sourceIssueId: issueId,
      executionWorkspaceId,
      expectedBranch: "feature/recorded",
      actualBranch,
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: coderAgentId,
        companyId,
        name: "Codex Coder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: reviewerAgentId,
        companyId,
        name: "QA Reviewer",
        role: "qa",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Source task awaiting review",
      identifier: "PAP-125",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: coderAgentId,
      executionPolicy: {
        stages: [
          {
            id: reviewStageId,
            type: stageType,
            participants: [{ type: "agent", agentId: reviewerAgentId }],
          },
        ],
      },
      executionState: {
        status: "pending",
        currentStageId: reviewStageId,
        currentStageIndex: 0,
        currentStageType: stageType,
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    await insertRecordedBranchWorkspace(executionWorkspaceId, companyId, projectId, projectWorkspaceId, issueId, worktreePath);
    await insertBoardWorkspaceRecovery(companyId, issueId, fingerprint);

    const result = await svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "quarantine_restore",
      reason: "rescue dirty work and restore recorded branch",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });

    expect(result.restoredSourceIssue).toMatchObject({
      id: issueId,
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
    });
    expect(result.sourceIssueStatusChanged).toBe(true);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(sourceIssue).toMatchObject({
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      assigneeUserId: null,
      checkoutRunId: null,
      executionRunId: null,
    });
    expect(sourceIssue?.executionState).toMatchObject({
      status: "pending",
      currentStageId: reviewStageId,
      currentStageType: stageType,
      currentParticipant: { type: "agent", agentId: reviewerAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
    });
  }, 20_000);

  it.each([
    {
      claimantLabel: "active",
      claimantIssueIdentifier: "PAP-126",
      claimantHasActiveRun: true,
      expectedReason: "active run",
    },
    {
      claimantLabel: "idle",
      claimantIssueIdentifier: "PAP-127",
      claimantHasActiveRun: false,
      expectedReason: "no active run",
    },
  ])(
    "quarantine_restore refuses dirty repair when the live branch has a $claimantLabel claimant",
    async ({ claimantIssueIdentifier, claimantHasActiveRun, expectedReason }) => {
      const repoRoot = await createTempRepo();
      tempDirs.add(repoRoot);
      const worktreePath = path.join(path.dirname(repoRoot), `paperclip-quarantine-claimant-${randomUUID()}`);
      tempDirs.add(worktreePath);

      await runGit(repoRoot, ["branch", "feature/recorded"]);
      await runGit(repoRoot, ["worktree", "add", "-b", "feature/live", worktreePath, "feature/recorded"]);
      await fs.appendFile(path.join(worktreePath, "README.md"), "dirty tracked work\n", "utf8");
      await fs.writeFile(path.join(worktreePath, "untracked.txt"), "dirty untracked work\n", "utf8");

      const companyId = randomUUID();
      const agentId = randomUUID();
      const projectId = randomUUID();
      const projectWorkspaceId = randomUUID();
      const issueId = randomUUID();
      const claimantIssueId = randomUUID();
      const executionWorkspaceId = randomUUID();
      const claimantWorkspaceId = randomUUID();
      const claimantRunId = claimantHasActiveRun ? randomUUID() : null;
      const claimantWorkspacePath = path.join(path.dirname(repoRoot), `paperclip-claimant-${randomUUID()}`);
      const now = new Date();

      await db.insert(companies).values({
        id: companyId,
        name: "Paperclip",
        issuePrefix: "PAP",
        requireBoardApprovalForNewAgents: false,
      });
      await insertActiveCodexCoder(agentId, companyId);
      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Branch reconcile",
        status: "in_progress",
      });
      await db.insert(projectWorkspaces).values({
        id: projectWorkspaceId,
        companyId,
        projectId,
        name: "Primary",
        cwd: repoRoot,
        isPrimary: true,
      });
      if (claimantRunId) {
        await db.insert(heartbeatRuns).values({
          id: claimantRunId,
          companyId,
          agentId,
          invocationSource: "manual",
          status: "running",
          startedAt: now,
          updatedAt: now,
        });
      }
      await db.insert(issues).values([
        {
          id: issueId,
          companyId,
          projectId,
          projectWorkspaceId,
          title: "Source task",
          identifier: "PAP-125",
          status: "blocked",
          priority: "medium",
          assigneeAgentId: agentId,
        },
        {
          id: claimantIssueId,
          companyId,
          projectId,
          projectWorkspaceId,
          title: claimantHasActiveRun ? "Active claimant" : "Idle claimant",
          identifier: claimantIssueIdentifier,
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: agentId,
          executionRunId: claimantRunId,
        },
      ]);
      await db.insert(executionWorkspaces).values([
        {
          id: executionWorkspaceId,
          companyId,
          projectId,
          projectWorkspaceId,
          sourceIssueId: issueId,
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          name: "feature/recorded",
          status: "active",
          providerType: "git_worktree",
          cwd: worktreePath,
          providerRef: worktreePath,
          branchName: "feature/recorded",
          baseRef: "main",
        },
        {
          id: claimantWorkspaceId,
          companyId,
          projectId,
          projectWorkspaceId,
          sourceIssueId: claimantIssueId,
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          name: "feature/live",
          status: "active",
          providerType: "git_worktree",
          cwd: claimantWorkspacePath,
          providerRef: claimantWorkspacePath,
          branchName: "feature/live",
          baseRef: "main",
          lastUsedAt: new Date(now.getTime() + 1_000),
          updatedAt: new Date(now.getTime() + 1_000),
        },
      ]);
      await db
        .update(issues)
        .set({ executionWorkspaceId: claimantWorkspaceId })
        .where(eq(issues.id, claimantIssueId));

      await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
        mode: "quarantine_restore",
        reason: "should refuse branch claimant",
        actor: {
          actorType: "user",
          actorId: "local-board",
          agentId: null,
          runId: null,
        },
      })).rejects.toMatchObject({
        status: 422,
        details: {
          code: "workspace_validation_failed",
          workspaceValidation: expect.objectContaining({
            cleanliness: "dirty",
            contention: expect.objectContaining({
              claimedByWorkspaceId: claimantWorkspaceId,
              claimedByIssueIdentifier: claimantIssueIdentifier,
              activeRun: claimantRunId
                ? expect.objectContaining({
                    id: claimantRunId,
                    status: "running",
                  })
                : null,
            }),
            safeRepair: expect.objectContaining({
              eligible: false,
              succeeded: false,
              reason: expect.stringContaining(expectedReason),
            }),
          }),
        },
      });

      await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe("feature/live");
      await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBeNull();
    },
    20_000,
  );

  it("rejects branch reconciliation when the worktree is dirty", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-dirty-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);
    await fs.writeFile(path.join(worktreePath, "dirty.txt"), "not safe to mutate\n", "utf8");

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Dirty workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "override",
      reason: "operator override still requires idle clean workspace",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: "Execution workspace branch reconciliation requires a clean worktree",
      details: {
        inspection: expect.objectContaining({
          cleanliness: "dirty",
          statusEntryCount: 1,
          fromBranch: "feature/recorded",
          toBranch: "feature/current",
        }),
      },
    });

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects branch reconciliation while the workspace lifecycle is active", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-active-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Active workspace",
      status: "active",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "override",
      reason: "operator override still requires idle workspace",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: "Execution workspace branch reconciliation requires the workspace to be idle",
      details: {
        workspaceStatus: "active",
        inspection: expect.objectContaining({
          cleanliness: "clean",
          fromBranch: "feature/recorded",
          toBranch: "feature/current",
        }),
      },
    });

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects branch reconciliation if the workspace becomes active before the branch record update", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-race-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Race workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    const originalTransaction = db.transaction.bind(db);
    const transactionSpy = vi.spyOn(db, "transaction").mockImplementation(
      (async (...args: Parameters<typeof db.transaction>) => {
        await db
          .update(executionWorkspaces)
          .set({ status: "active", updatedAt: new Date() })
          .where(eq(executionWorkspaces.id, executionWorkspaceId));
        return originalTransaction(...args);
      }) as typeof db.transaction,
    );

    try {
      await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
        mode: "override",
        reason: "operator override still requires idle workspace at write time",
        actor: {
          actorType: "user",
          actorId: "local-board",
          agentId: null,
          runId: null,
        },
      })).rejects.toMatchObject({
        status: 422,
        message: "Execution workspace branch reconciliation requires the workspace to be idle",
        details: {
          workspaceStatus: "active",
          inspection: expect.objectContaining({
            cleanliness: "clean",
            fromBranch: "feature/recorded",
            toBranch: "feature/current",
          }),
        },
      });
    } finally {
      transactionSpy.mockRestore();
    }

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace).toMatchObject({
      status: "active",
      branchName: "feature/recorded",
    });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects branch reconciliation while runtime services are active", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-running-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const runtimeServiceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Runtime workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });
    await insertRunningWorkspaceService(runtimeServiceId, companyId, projectId, executionWorkspaceId, issueId, worktreePath);

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "override",
      reason: "operator override still requires stopped services",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: "Execution workspace branch reconciliation requires all runtime services to be stopped",
      details: {
        inspection: expect.objectContaining({
          cleanliness: "clean",
          fromBranch: "feature/recorded",
          toBranch: "feature/current",
        }),
        runtimeServices: [
          {
            id: runtimeServiceId,
            serviceName: "web",
            status: "running",
          },
        ],
      },
    });

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects branch reconciliation when a runtime service starts before the locked update", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-raced-service-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const runtimeServiceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Runtime race workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    let releaseBlockingTransaction = null as (() => void) | null;
    const releaseBlockingTransactionPromise = new Promise<void>((resolve) => {
      releaseBlockingTransaction = resolve;
    });
    let blockingTransactionReadyResolve: (() => void) | null = null;
    const blockingTransactionReady = new Promise<void>((resolve) => {
      blockingTransactionReadyResolve = resolve;
    });

    const blockingTransaction = db.transaction(async (tx) => {
      await tx.execute(sql`select id from ${executionWorkspaces} where ${executionWorkspaces.id} = ${executionWorkspaceId} for update`);
      await tx.insert(workspaceRuntimeServices).values({
        id: runtimeServiceId,
        companyId,
        projectId,
        executionWorkspaceId,
        issueId,
        scopeType: "execution_workspace",
        serviceName: "web",
        status: "running",
        lifecycle: "shared",
        command: "pnpm dev",
        cwd: worktreePath,
        provider: "local_process",
        healthStatus: "healthy",
      });
      blockingTransactionReadyResolve?.();
      await releaseBlockingTransactionPromise;
    });

    await blockingTransactionReady;

    const reconcileExpectation = expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "override",
      reason: "operator override still requires stopped services",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: "Execution workspace branch reconciliation requires all runtime services to be stopped",
      details: {
        inspection: expect.objectContaining({
          cleanliness: "clean",
          fromBranch: "feature/recorded",
          toBranch: "feature/current",
        }),
        runtimeServices: [
          {
            id: runtimeServiceId,
            serviceName: "web",
            status: "running",
          },
        ],
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 250));
    releaseBlockingTransaction?.();
    await reconcileExpectation;
    await blockingTransaction;

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects branch reconciliation when runtime service activation is already spawning", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-spawning-service-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const runtimeStartedMarker = path.join(os.tmpdir(), `paperclip-runtime-started-${randomUUID()}.marker`);

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Runtime activation race workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    const serverScript = [
      `require("node:fs").writeFileSync(${JSON.stringify(runtimeStartedMarker)}, "started");`,
      "setTimeout(() => {",
      "  require(\"node:http\")",
      "    .createServer((_req, res) => { res.end(\"ok\"); })",
      "    .listen(Number(process.env.PORT), \"127.0.0.1\");",
      "}, 600);",
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(serverScript)}`;

    const portOwner = vi.spyOn(localServiceSupervisor, "readLocalServicePortOwner").mockResolvedValue(null);
    const adoption = vi.spyOn(localServiceSupervisor, "findAdoptableLocalService").mockResolvedValue(null);
    const runtimeOutput: string[] = [];
    let startedServices: Awaited<ReturnType<typeof startRuntimeServicesForWorkspaceControl>> = [];
    try {
      const startPromise = startRuntimeServicesForWorkspaceControl({
        db,
        invocationId: randomUUID(),
        actor: {
          id: null,
          name: "Board",
          companyId,
        },
        issue: {
          id: issueId,
          identifier: null,
          title: "Source task",
        },
        workspace: {
          baseCwd: worktreePath,
          source: "task_session",
          projectId,
          workspaceId: null,
          repoUrl: null,
          repoRef: "main",
          strategy: "git_worktree",
          cwd: worktreePath,
          branchName: "feature/current",
          worktreePath,
          branchCreatedByRuntime: false,
          warnings: [],
          created: false,
        },
        executionWorkspaceId,
        config: {
          workspaceRuntime: {
            services: [
              {
                name: "web",
                command,
                lifecycle: "shared",
                reuseScope: "execution_workspace",
                port: { type: "auto", envKey: "PORT" },
                expose: { urlTemplate: "http://127.0.0.1:{{port}}" },
                readiness: { type: "http", intervalMs: 50, timeoutSec: 10 },
              },
            ],
          },
        },
        adapterEnv: {},
        onLog: async (stream, chunk) => { runtimeOutput.push(`${stream}: ${chunk}`); },
      });

      try {
        await Promise.race([
        waitForPath(runtimeStartedMarker),
        startPromise.then(
          () => {
            throw new Error("Runtime service activation finished before the process-start marker was observed");
          },
          (error) => {
            throw error;
          },
        ),
        ]);
      } catch (error) {
        const activity = await db.execute(sql`select state, wait_event_type, wait_event,
          left(query, 240) as query from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid()`);
        throw new Error(`Runtime activation did not reach its process marker. Output: ${runtimeOutput.join("") || "<none>"}. Database activity: ${JSON.stringify(activity)}`, { cause: error });
      }

      const reconcileErrorPromise = svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
        mode: "override",
        reason: "operator override still requires stopped services",
        actor: {
          actorType: "user",
          actorId: "local-board",
          agentId: null,
          runId: null,
        },
      }).then(
        () => {
          throw new Error("Branch reconciliation unexpectedly succeeded while a runtime service was starting");
        },
        (error) => error,
      );

      startedServices = await startPromise;
      await expect(reconcileErrorPromise).resolves.toMatchObject({
        status: 422,
        message: "Execution workspace branch reconciliation requires all runtime services to be stopped",
        details: {
          inspection: expect.objectContaining({
            cleanliness: "clean",
            fromBranch: "feature/recorded",
            toBranch: "feature/current",
          }),
          runtimeServices: [
            expect.objectContaining({
              id: startedServices[0]?.id,
              serviceName: "web",
              status: "starting",
            }),
          ],
        },
      });
    } finally {
      try {
        await stopRuntimeServicesForExecutionWorkspace({
          db,
          executionWorkspaceId,
          workspaceCwd: worktreePath,
        });
        await fs.rm(runtimeStartedMarker, { force: true });
      } finally {
        portOwner.mockRestore();
        adoption.mockRestore();
      }
    }

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects forward branch reconciliation for diverged branches", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-diverged-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["checkout", "-b", "feature/recorded"]);
    await fs.writeFile(path.join(repoRoot, "recorded.txt"), "recorded branch\n", "utf8");
    await runGit(repoRoot, ["add", "recorded.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Recorded branch work"]);
    await runGit(repoRoot, ["checkout", "main"]);
    await runGit(repoRoot, ["checkout", "-b", "feature/current"]);
    await fs.writeFile(path.join(repoRoot, "current.txt"), "current branch\n", "utf8");
    await runGit(repoRoot, ["add", "current.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Current branch work"]);
    await runGit(repoRoot, ["checkout", "main"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Diverged workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      details: {
        inspection: expect.objectContaining({
          ancestryVerdict: "diverged",
          fromBranch: "feature/recorded",
          toBranch: "feature/current",
        }),
      },
    });

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("keeps a large collection DB-only while a concurrent health-style query remains responsive", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const workspaceCount = 6_176;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace scale regression",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      isPrimary: true,
      cwd: "/tmp/workspace-scale-regression",
    });

    const workspaceRows = Array.from({ length: workspaceCount }, (_, index) => ({
      id: randomUUID(),
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace" as const,
      strategyType: "project_primary" as const,
      name: `Shared workspace ${index + 1}`,
      status: "idle" as const,
      providerType: "local_fs" as const,
      cwd: "/tmp/workspace-scale-regression",
    }));
    for (let offset = 0; offset < workspaceRows.length; offset += 400) {
      await db.insert(executionWorkspaces).values(workspaceRows.slice(offset, offset + 400));
    }
    await db.insert(workspaceRuntimeServices).values(
      Array.from({ length: 163 }, (_, index) => ({
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId,
        scopeType: "project_workspace",
        scopeId: projectWorkspaceId,
        serviceName: `historical-service-${index + 1}`,
        status: "stopped",
        lifecycle: "shared",
        reuseKey: `historical-service-${index + 1}`,
        command: `pnpm historical:${index + 1}`,
        cwd: "/tmp/workspace-scale-regression",
        provider: "local_process",
        healthStatus: "unknown",
      })),
    );

    const inventoryService = executionWorkspaceService(db);
    const inventoryPromise = inventoryService.list(companyId);
    const healthResponsive = await Promise.race([
      db.execute(sql`select 1 as ok`).then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000)),
    ]);
    const workspaces = await inventoryPromise;

    expect(healthResponsive).toBe(true);
    expect(workspaces).toHaveLength(workspaceCount);
    expect(workspaces.every((workspace) => workspace.deliveryState === "unknown")).toBe(true);
    expect(workspaces.reduce((count, workspace) => count + (workspace.runtimeServices?.length ?? 0), 0)).toBe(0);
    expect(JSON.stringify(workspaces).length).toBeLessThan(12_000_000);

    const overview = await svc.listOverview(companyId, { limit: 1, offset: 0 });
    expect(overview.total).toBe(workspaceCount);
    expect(overview.items[0]).toMatchObject({
      serviceCount: 0,
      runningServiceCount: 0,
      primaryService: null,
      hasRuntimeConfig: false,
    });
  }, 30_000);

  it("inherits only runtime-service rows matching the current project workspace configuration and reuse scopes", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const currentWebServiceId = randomUUID();
    const currentWorkerServiceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Configured runtime selection",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      isPrimary: true,
      cwd: "/tmp/configured-runtime-selection",
      metadata: {
        runtimeConfig: {
          workspaceRuntime: {
            services: [
              { name: "web", command: "pnpm dev" },
              {
                name: "worker",
                command: "pnpm worker",
                reuseScope: "execution_workspace",
              },
            ],
          },
          desiredState: "stopped",
        },
      },
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Shared configured workspace",
      status: "idle",
      providerType: "local_fs",
      cwd: "/tmp/configured-runtime-selection",
    });
    await db.insert(workspaceRuntimeServices).values([
      {
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId,
        scopeType: "project_workspace",
        scopeId: projectWorkspaceId,
        serviceName: "web",
        status: "stopped",
        lifecycle: "shared",
        reuseKey: "old-web",
        command: "pnpm dev",
        cwd: "/tmp/configured-runtime-selection",
        provider: "local_process",
        healthStatus: "unknown",
        updatedAt: new Date("2026-07-29T10:00:00.000Z"),
      },
      {
        id: currentWebServiceId,
        companyId,
        projectId,
        projectWorkspaceId,
        scopeType: "project_workspace",
        scopeId: projectWorkspaceId,
        serviceName: "web",
        status: "stopped",
        lifecycle: "shared",
        reuseKey: "current-web",
        command: "pnpm dev",
        cwd: "/tmp/configured-runtime-selection",
        provider: "local_process",
        healthStatus: "unknown",
        updatedAt: new Date("2026-07-30T10:00:00.000Z"),
      },
      {
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId,
        scopeType: "project_workspace",
        scopeId: projectWorkspaceId,
        serviceName: "removed-worker",
        status: "stopped",
        lifecycle: "shared",
        reuseKey: "removed-worker",
        command: "pnpm worker",
        cwd: "/tmp/configured-runtime-selection",
        provider: "local_process",
        healthStatus: "unknown",
        updatedAt: new Date("2026-07-31T10:00:00.000Z"),
      },
      {
        id: currentWorkerServiceId,
        companyId,
        projectId,
        projectWorkspaceId,
        executionWorkspaceId,
        scopeType: "execution_workspace",
        scopeId: executionWorkspaceId,
        serviceName: "worker",
        status: "running",
        lifecycle: "shared",
        reuseKey: "current-worker",
        command: "pnpm worker",
        cwd: "/tmp/configured-runtime-selection",
        provider: "local_process",
        healthStatus: "healthy",
        updatedAt: new Date("2026-07-31T11:00:00.000Z"),
      },
    ]);

    const [workspace] = await svc.list(companyId);
    expect(workspace?.runtimeServices).toEqual([
      expect.objectContaining({
        id: currentWebServiceId,
        serviceName: "web",
        configIndex: 0,
      }),
      expect.objectContaining({
        id: currentWorkerServiceId,
        serviceName: "worker",
        configIndex: 1,
      }),
    ]);

    const overview = await svc.listOverview(companyId, { limit: 10, offset: 0 });
    expect(overview.items[0]).toMatchObject({
      serviceCount: 2,
      runningServiceCount: 1,
      hasRuntimeConfig: true,
      primaryService: {
        id: currentWorkerServiceId,
        serviceName: "worker",
        status: "running",
      },
    });
  });

  it("persists a default_branch_rebind, resolves the original recovery fingerprint, and rejects non-rebindable states", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-rebind-${randomUUID()}`);
    tempDirs.add(worktreePath);

    const recordedBranch = "PAP-460-deleted-recorded";
    await runGit(repoRoot, ["branch", recordedBranch]);
    await runGit(repoRoot, ["worktree", "add", "--detach", worktreePath]);
    await runGit(worktreePath, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await runGit(worktreePath, ["reset", "--hard", "HEAD"]);
    await runGit(repoRoot, ["branch", "-D", recordedBranch]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-460",
      status: "blocked",
      priority: "medium",
    });

    const actualBranch = await readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const originalFingerprint = await fingerprintWorkspaceBranchIncoherenceForTest({
      repoRoot,
      worktreePath,
      sourceIssueId: issueId,
      executionWorkspaceId,
      expectedBranch: recordedBranch,
      actualBranch,
    });
    const alternateFingerprint = `workspace_incoherence:v1:sha256:alternate-${randomUUID()}`;

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: recordedBranch,
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: recordedBranch,
      baseRef: "main",
    });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issueId,
      kind: "workspace_validation",
      status: "active",
      ownerType: "board",
      cause: "workspace_validation_failed",
      fingerprint: originalFingerprint,
      evidence: { workspaceValidation: { fingerprint: originalFingerprint } },
      nextAction: "Repair the source issue workspace link.",
    });

    const result = await svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "default_branch_rebind",
      reason: "Automatic default-branch rebind: recorded branch was deleted; clean worktree is on the default branch.",
      alternateRecoveryFingerprints: [alternateFingerprint],
      actor: {
        actorType: "system",
        actorId: "workspace_runtime",
        agentId: null,
        runId: null,
      },
    });

    expect(result.workspace.branchName).toBe("main");
    expect(result.workspace.name).toBe("main");
    expect(result.inspection.fromBranch).toBe(recordedBranch);
    expect(result.inspection.toBranch).toBe("main");
    expect(result.inspection.fromSha).toBeNull();
    expect(result.inspection.actualBranchIsDefaultBranch).toBe(true);
    expect(result.recoveryAction).toMatchObject({
      kind: "workspace_validation",
      status: "resolved",
      outcome: "restored",
      fingerprint: originalFingerprint,
    });

    const [persistedRow] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(persistedRow?.branchName).toBe("main");

    const [persistedRecoveryAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(persistedRecoveryAction).toMatchObject({
      status: "resolved",
      outcome: "restored",
      fingerprint: originalFingerprint,
    });

    const [comment] = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comment?.body).toContain("Execution workspace branch reconciled.");
    expect(comment?.body).toContain("- Mode: `default_branch_rebind`");

    const dirtyWorktreePath = path.join(path.dirname(repoRoot), `paperclip-rebind-dirty-${randomUUID()}`);
    tempDirs.add(dirtyWorktreePath);
    await runGit(repoRoot, ["worktree", "add", "--detach", dirtyWorktreePath]);
    await runGit(dirtyWorktreePath, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await runGit(dirtyWorktreePath, ["reset", "--hard", "HEAD"]);
    await fs.writeFile(path.join(dirtyWorktreePath, "dirty.txt"), "dirty work\n", "utf8");

    const dirtyWorkspaceId = randomUUID();
    const dirtyIssueId = randomUUID();
    await db.insert(issues).values({
      id: dirtyIssueId,
      companyId,
      projectId,
      title: "Dirty task",
      identifier: "PAP-461",
      status: "blocked",
      priority: "medium",
    });
    await db.insert(executionWorkspaces).values({
      id: dirtyWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: dirtyIssueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: recordedBranch,
      status: "idle",
      providerType: "git_worktree",
      cwd: dirtyWorktreePath,
      providerRef: dirtyWorktreePath,
      branchName: recordedBranch,
      baseRef: "main",
    });

    await expect(svc.reconcileExecutionWorkspaceBranch(dirtyWorkspaceId, {
      mode: "default_branch_rebind",
      reason: null,
      actor: {
        actorType: "system",
        actorId: "workspace_runtime",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({ status: 422 });

    const [dirtyPersisted] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, dirtyWorkspaceId));
    expect(dirtyPersisted?.branchName).toBe(recordedBranch);

    const unrelatedWorktreePath = path.join(path.dirname(repoRoot), `paperclip-rebind-unrelated-${randomUUID()}`);
    tempDirs.add(unrelatedWorktreePath);
    await runGit(repoRoot, ["branch", "feature/unrelated"]);
    await runGit(repoRoot, ["worktree", "add", unrelatedWorktreePath, "feature/unrelated"]);
    await fs.writeFile(path.join(unrelatedWorktreePath, "unrelated.txt"), "unrelated\n", "utf8");
    await runGit(unrelatedWorktreePath, ["add", "unrelated.txt"]);
    await runGit(unrelatedWorktreePath, ["commit", "-m", "Unrelated task work"]);

    const unrelatedWorkspaceId = randomUUID();
    const unrelatedIssueId = randomUUID();
    await db.insert(issues).values({
      id: unrelatedIssueId,
      companyId,
      projectId,
      title: "Unrelated task",
      identifier: "PAP-462",
      status: "blocked",
      priority: "medium",
    });
    await db.insert(executionWorkspaces).values({
      id: unrelatedWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: unrelatedIssueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: recordedBranch,
      status: "idle",
      providerType: "git_worktree",
      cwd: unrelatedWorktreePath,
      providerRef: unrelatedWorktreePath,
      branchName: recordedBranch,
      baseRef: "main",
    });

    await expect(svc.reconcileExecutionWorkspaceBranch(unrelatedWorkspaceId, {
      mode: "default_branch_rebind",
      reason: null,
      actor: {
        actorType: "system",
        actorId: "workspace_runtime",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({ status: 422 });

    const [unrelatedPersisted] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, unrelatedWorkspaceId));
    expect(unrelatedPersisted?.branchName).toBe(recordedBranch);
  }, 30_000);

  it("persists a default_branch_rebind, resolves the alternate recovery fingerprint when the original is absent", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-rebind-alt-${randomUUID()}`);
    tempDirs.add(worktreePath);

    const recordedBranch = "PAP-463-deleted-recorded";
    await runGit(repoRoot, ["branch", recordedBranch]);
    await runGit(repoRoot, ["worktree", "add", "--detach", worktreePath]);
    await runGit(worktreePath, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await runGit(worktreePath, ["reset", "--hard", "HEAD"]);
    await runGit(repoRoot, ["branch", "-D", recordedBranch]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-463",
      status: "blocked",
      priority: "medium",
    });

    const actualBranch = await readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const inspectionFingerprint = await fingerprintWorkspaceBranchIncoherenceForTest({
      repoRoot,
      worktreePath,
      sourceIssueId: issueId,
      executionWorkspaceId,
      expectedBranch: recordedBranch,
      actualBranch,
    });
    const alternateFingerprint = `workspace_incoherence:v1:sha256:alternate-${randomUUID()}`;

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: recordedBranch,
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: recordedBranch,
      baseRef: "main",
    });

    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issueId,
      kind: "workspace_validation",
      status: "active",
      ownerType: "board",
      cause: "workspace_validation_failed",
      fingerprint: alternateFingerprint,
      evidence: { workspaceValidation: { fingerprint: alternateFingerprint } },
      nextAction: "Repair the source issue workspace link.",
    });

    const result = await svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "default_branch_rebind",
      reason: "Automatic default-branch rebind: recorded branch was deleted; clean worktree is on the default branch.",
      alternateRecoveryFingerprints: [alternateFingerprint],
      actor: {
        actorType: "system",
        actorId: "workspace_runtime",
        agentId: null,
        runId: null,
      },
    });

    expect(result.workspace.branchName).toBe("main");
    expect(result.recoveryAction).toMatchObject({
      kind: "workspace_validation",
      status: "resolved",
      outcome: "restored",
      fingerprint: alternateFingerprint,
    });

    const [persistedRow] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(persistedRow?.branchName).toBe("main");

    const [persistedRecoveryAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(persistedRecoveryAction).toMatchObject({
      status: "resolved",
      outcome: "restored",
      fingerprint: alternateFingerprint,
    });
  }, 30_000);

  it("serializes the verified HTTPS URL as canonical and never falls back to the HTTP backend", async () => {
    // PAP-17158: the UI's workspace/project/issue launch links read `url` off the
    // serialized runtime service. Two things have to hold for a managed HTTPS
    // runtime: once exposure is `ready` the canonical `url` is the HTTPS public
    // URL, and while exposure is *not* ready the canonical `url` stays null even
    // though the row still knows its loopback `backendUrl`. Serializing that
    // backend URL would put `http://…` back into a launch link, which is exactly
    // the fail-closed contract this feature exists to enforce.
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const readyWorkspaceId = randomUUID();
    const provisioningWorkspaceId = randomUUID();
    const readyServiceId = randomUUID();
    const provisioningServiceId = randomUUID();
    const hostname = "paperclip-dev.tail29c1aa.ts.net";
    const httpsUrl = `https://${hostname}:42010`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "HTTPS URL serialization",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      isPrimary: true,
      cwd: "/tmp/https-url-serialization",
      metadata: {
        runtimeConfig: {
          workspaceRuntime: { services: [{ name: "paperclip-dev", command: "pnpm dev" }] },
          desiredState: "running",
        },
      },
    });
    await db.insert(executionWorkspaces).values([
      {
        id: readyWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        mode: "dedicated_worktree",
        strategyType: "git_worktree",
        name: "Exposed workspace",
        status: "idle",
        providerType: "local_fs",
        cwd: "/tmp/https-url-serialization/ready",
      },
      {
        id: provisioningWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        mode: "dedicated_worktree",
        strategyType: "git_worktree",
        name: "Provisioning workspace",
        status: "idle",
        providerType: "local_fs",
        cwd: "/tmp/https-url-serialization/provisioning",
      },
    ]);
    await db.insert(workspaceRuntimeServices).values([
      {
        id: readyServiceId,
        companyId,
        projectId,
        projectWorkspaceId,
        executionWorkspaceId: readyWorkspaceId,
        scopeType: "execution_workspace",
        scopeId: readyWorkspaceId,
        serviceName: "paperclip-dev",
        status: "running",
        lifecycle: "shared",
        reuseKey: "ready-dev",
        command: "pnpm dev",
        cwd: "/tmp/https-url-serialization/ready",
        port: 42_010,
        url: httpsUrl,
        // The loopback backend is still recorded; it must never be serialized.
        backendUrl: "http://127.0.0.1:42010",
        provider: "local_process",
        healthStatus: "healthy",
        exposure: {
          provider: "tailscale_https",
          state: "ready",
          publicUrl: httpsUrl,
          hostname,
          listeners: [
            { purpose: "app", publicPort: 42_010, targetPort: 42_010 },
            { purpose: "vite_hmr", publicPort: 52_010, targetPort: 52_010 },
          ],
          brokerRef: "broker-ref-1",
          lastError: null,
          updatedAt: "2026-08-12T10:00:00.000Z",
        },
        updatedAt: new Date("2026-08-12T10:00:00.000Z"),
      },
      {
        id: provisioningServiceId,
        companyId,
        projectId,
        projectWorkspaceId,
        executionWorkspaceId: provisioningWorkspaceId,
        scopeType: "execution_workspace",
        scopeId: provisioningWorkspaceId,
        serviceName: "paperclip-dev",
        status: "running",
        lifecycle: "shared",
        reuseKey: "provisioning-dev",
        command: "pnpm dev",
        cwd: "/tmp/https-url-serialization/provisioning",
        port: 42_020,
        url: null,
        backendUrl: "http://127.0.0.1:42020",
        provider: "local_process",
        healthStatus: "healthy",
        exposure: {
          provider: "tailscale_https",
          state: "pending",
          publicUrl: null,
          hostname,
          listeners: [],
          brokerRef: null,
          lastError: null,
          updatedAt: "2026-08-12T10:00:00.000Z",
        },
        updatedAt: new Date("2026-08-12T10:00:00.000Z"),
      },
    ]);

    const workspaces = await svc.list(companyId);
    const readyService = workspaces
      .find((workspace) => workspace.id === readyWorkspaceId)
      ?.runtimeServices?.find((service) => service.id === readyServiceId);
    expect(readyService).toMatchObject({
      url: httpsUrl,
      port: 42_010,
      exposure: { provider: "tailscale_https", state: "ready", publicUrl: httpsUrl, hostname },
    });
    // Lease handles are server-private and must never reach a serialized DTO.
    expect(readyService).not.toHaveProperty("exposureHandle");

    const provisioningService = workspaces
      .find((workspace) => workspace.id === provisioningWorkspaceId)
      ?.runtimeServices?.find((service) => service.id === provisioningServiceId);
    expect(provisioningService?.url).toBeNull();
    expect(provisioningService?.exposure).toMatchObject({ state: "pending", publicUrl: null });
    expect(JSON.stringify(provisioningService)).not.toContain("http://127.0.0.1:42020");

    // The overview feeds the workspace list launch links.
    const overview = await svc.listOverview(companyId, { limit: 10, offset: 0 });
    const readyItem = overview.items.find((item) => item.workspaceId === readyWorkspaceId);
    expect(readyItem?.primaryService).toMatchObject({
      id: readyServiceId,
      status: "running",
      url: httpsUrl,
      exposure: { state: "ready", publicUrl: httpsUrl },
    });
    expect(new URL(readyItem!.primaryService!.url!).protocol).toBe("https:");

    const provisioningItem = overview.items.find((item) => item.workspaceId === provisioningWorkspaceId);
    expect(provisioningItem?.primaryService).toMatchObject({
      id: provisioningServiceId,
      status: "running",
      url: null,
      exposure: { state: "pending" },
    });
    expect(JSON.stringify(provisioningItem)).not.toContain("http://127.0.0.1:42020");
  }, 30_000);

  it("returns a bounded company-scoped workspace overview with service and linked issue summaries", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const projectId = randomUUID();
    const workspaceAId = "11111111-1111-4111-8111-111111111111";
    const workspaceBId = "22222222-2222-4222-8222-222222222222";
    const archivedWorkspaceId = "33333333-3333-4333-8333-333333333333";
    const otherWorkspaceId = "44444444-4444-4444-8444-444444444444";
    const crossCompanyProjectWorkspaceId = "55555555-5555-4555-8555-555555555555";

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Paperclip",
        issuePrefix: "PAP",
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "OtherCo",
        issuePrefix: "OTH",
        requireBoardApprovalForNewAgents: false,
      },
    ]);
    await db.insert(projects).values([
      {
        id: projectId,
        companyId,
        name: "Workspaces",
        status: "in_progress",
        executionWorkspacePolicy: {
          enabled: true,
        },
      },
      {
        id: randomUUID(),
        companyId: otherCompanyId,
        name: "Other project",
        status: "in_progress",
      },
    ]);
    const otherProject = await db
      .select({ id: projects.id })
      .from(projects)
      .where(inArray(projects.companyId, [otherCompanyId]))
      .then((rows) => rows[0]!.id);

    await db.insert(executionWorkspaces).values([
      {
        id: workspaceAId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Active A",
        status: "active",
        providerType: "git_worktree",
        cwd: "/tmp/workspace-a",
        branchName: "paperclip/a",
        lastUsedAt: new Date("2026-06-03T10:00:00.000Z"),
        updatedAt: new Date("2026-06-03T10:05:00.000Z"),
        metadata: {
          config: {
            workspaceRuntime: {
              services: [{ name: "web", command: "pnpm dev" }],
            },
          },
        },
      },
      {
        id: workspaceBId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Active B",
        status: "idle",
        providerType: "git_worktree",
        cwd: "/tmp/workspace-b",
        branchName: "paperclip/b",
        lastUsedAt: new Date("2026-06-02T10:00:00.000Z"),
        updatedAt: new Date("2026-06-02T10:05:00.000Z"),
      },
      {
        id: archivedWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Archived",
        status: "archived",
        providerType: "git_worktree",
        cwd: "/tmp/workspace-archived",
        lastUsedAt: new Date("2026-06-04T10:00:00.000Z"),
      },
      {
        id: otherWorkspaceId,
        companyId: otherCompanyId,
        projectId: otherProject,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Other company",
        status: "active",
        providerType: "git_worktree",
        cwd: "/tmp/workspace-other",
        lastUsedAt: new Date("2026-06-05T10:00:00.000Z"),
      },
      {
        id: crossCompanyProjectWorkspaceId,
        companyId,
        projectId: otherProject,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Cross-company project mismatch",
        status: "active",
        providerType: "git_worktree",
        cwd: "/tmp/workspace-cross-company-project",
        lastUsedAt: new Date("2026-06-06T10:00:00.000Z"),
      },
    ]);
    await db.insert(workspaceRuntimeServices).values([
      {
        id: randomUUID(),
        companyId,
        projectId,
        executionWorkspaceId: workspaceAId,
        issueId: null,
        scopeType: "execution_workspace",
        serviceName: "web",
        status: "running",
        lifecycle: "shared",
        command: "pnpm dev",
        cwd: "/tmp/workspace-a",
        port: 3100,
        url: "http://localhost:3100",
        provider: "local_process",
        healthStatus: "healthy",
        updatedAt: new Date("2026-06-03T10:06:00.000Z"),
      },
      {
        id: randomUUID(),
        companyId,
        projectId,
        executionWorkspaceId: workspaceAId,
        issueId: null,
        scopeType: "execution_workspace",
        serviceName: "worker",
        status: "stopped",
        lifecycle: "shared",
        command: "pnpm worker",
        cwd: "/tmp/workspace-a",
        provider: "local_process",
        healthStatus: "unknown",
      },
    ]);
    await db.insert(issues).values(
      Array.from({ length: 5 }, (_, index) => ({
        id: randomUUID(),
        companyId,
        projectId,
        title: `Linked issue ${index + 1}`,
        status: "todo",
        priority: "medium",
        identifier: `PAP-${index + 1}`,
        executionWorkspaceId: workspaceAId,
        updatedAt: new Date(`2026-06-03T09:0${index}:00.000Z`),
      })),
    );
    await db.insert(issues).values({
      id: randomUUID(),
      companyId,
      projectId,
      title: "Hidden linked issue",
      status: "todo",
      priority: "medium",
      executionWorkspaceId: workspaceAId,
      hiddenAt: new Date("2026-06-03T11:00:00.000Z"),
    });

    const overview = await svc.listOverview(companyId, {
      limit: 10,
      offset: 0,
    });

    expect(overview.total).toBe(2);
    expect(overview.items.map((item) => item.workspaceId)).toEqual([workspaceAId, workspaceBId]);
    expect(overview.items.map((item) => item.workspaceId)).not.toContain(archivedWorkspaceId);
    expect(overview.items.map((item) => item.workspaceId)).not.toContain(otherWorkspaceId);
    expect(overview.items.map((item) => item.workspaceId)).not.toContain(crossCompanyProjectWorkspaceId);
    expect(overview.hasMore).toBe(false);

    const activeA = overview.items[0]!;
    expect(activeA).toMatchObject({
      key: `execution:${workspaceAId}`,
      kind: "execution_workspace",
      workspaceName: "Active A",
      projectId,
      projectUrlKey: "workspaces",
      projectName: "Workspaces",
      branchName: "paperclip/a",
      serviceCount: 1,
      runningServiceCount: 1,
      primaryServiceUrl: "http://localhost:3100",
      primaryServiceUrlRunning: true,
      hasRuntimeConfig: true,
      linkedIssueCount: 5,
    });
    expect(activeA.primaryService).toMatchObject({
      serviceName: "web",
      status: "running",
      url: "http://localhost:3100",
      port: 3100,
      healthStatus: "healthy",
    });
    expect(activeA.linkedIssues).toHaveLength(4);
    expect(activeA.linkedIssues.map((issue) => issue.title)).toEqual([
      "Linked issue 5",
      "Linked issue 4",
      "Linked issue 3",
      "Linked issue 2",
    ]);
  });

  it("supports status and project filters with stable limit/offset pagination", async () => {
    const companyId = randomUUID();
    const projectAId = randomUUID();
    const projectBId = randomUUID();
    const activeWorkspaceId = "55555555-5555-4555-8555-555555555555";
    const idleWorkspaceId = "66666666-6666-4666-8666-666666666666";
    const archivedWorkspaceId = "77777777-7777-4777-8777-777777777777";

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values([
      {
        id: projectAId,
        companyId,
        name: "Project A",
        status: "in_progress",
      },
      {
        id: projectBId,
        companyId,
        name: "Project B",
        status: "in_progress",
      },
    ]);
    await db.insert(executionWorkspaces).values([
      {
        id: activeWorkspaceId,
        companyId,
        projectId: projectAId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Newest active",
        status: "active",
        providerType: "git_worktree",
        lastUsedAt: new Date("2026-06-03T10:00:00.000Z"),
      },
      {
        id: idleWorkspaceId,
        companyId,
        projectId: projectAId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Older idle",
        status: "idle",
        providerType: "git_worktree",
        lastUsedAt: new Date("2026-06-02T10:00:00.000Z"),
      },
      {
        id: archivedWorkspaceId,
        companyId,
        projectId: projectBId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Archived",
        status: "archived",
        providerType: "git_worktree",
        lastUsedAt: new Date("2026-06-04T10:00:00.000Z"),
      },
    ]);

    const secondPage = await svc.listOverview(companyId, {
      projectId: projectAId,
      limit: 1,
      offset: 1,
    });

    expect(secondPage.total).toBe(2);
    expect(secondPage.items.map((item) => item.workspaceId)).toEqual([idleWorkspaceId]);
    expect(secondPage.hasMore).toBe(false);
    expect(secondPage.nextOffset).toBeNull();

    const archivedOnly = await svc.listOverview(companyId, {
      status: ["archived"],
      limit: 10,
      offset: 0,
    });

    expect(archivedOnly.total).toBe(1);
    expect(archivedOnly.items.map((item) => item.workspaceId)).toEqual([archivedWorkspaceId]);
  });

  it("warns about dirty and unmerged git worktrees and reports cleanup actions", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-worktree-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "paperclip-close-check"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "paperclip-close-check"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "hello\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Feature commit"]);
    await fs.writeFile(path.join(worktreePath, "untracked.txt"), "left behind\n", "utf8");

    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspaces",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
        workspaceStrategy: {
          type: "git_worktree",
          teardownCommand: "bash ./scripts/project-teardown.sh",
        },
      },
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "git_repo",
      isPrimary: true,
      cwd: repoRoot,
      cleanupCommand: "printf 'project cleanup\\n'",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Feature workspace",
      status: "active",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "paperclip-close-check",
      baseRef: "main",
      metadata: {
        createdByRuntime: true,
        gitBranchOwnershipVersion: 1,
        config: {
          cleanupCommand: "printf 'workspace cleanup\\n'",
        },
      },
    });

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({
      workspaceId: executionWorkspaceId,
      deliveryState: "unknown",
      state: "ready_with_warnings",
      isSharedWorkspace: false,
      isProjectPrimaryWorkspace: false,
      isDestructiveCloseAllowed: true,
      git: {
        workspacePath: worktreePath,
        branchName: "paperclip-close-check",
        baseRef: "main",
        createdByRuntime: true,
        hasDirtyTrackedFiles: false,
        hasUntrackedFiles: true,
        aheadCount: 1,
        behindCount: 0,
        isMergedIntoBase: false,
      },
    });
    expect(readiness?.warnings).toEqual(expect.arrayContaining([
      "The workspace has 1 untracked file.",
      "This workspace is 1 commit ahead of main and is not merged.",
    ]));
    expect(readiness?.plannedActions.map((action) => action.kind)).toEqual(expect.arrayContaining([
      "archive_record",
      "cleanup_command",
      "teardown_command",
      "git_worktree_remove",
      "git_branch_delete",
    ]));
  }, 20_000);

  it("reports deleted recorded branch with detached HEAD as unsafe to rebind", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-deleted-branch-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/squashed"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/squashed"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "work\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Feature commit"]);
    await runGit(repoRoot, ["checkout", "main"]);
    await runGit(repoRoot, ["worktree", "remove", worktreePath]);
    await runGit(repoRoot, ["branch", "-D", "feature/squashed"]);
    await runGit(repoRoot, ["worktree", "add", "--detach", worktreePath]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspaces",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
        workspaceStrategy: {
          type: "git_worktree",
        },
      },
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "git_repo",
      isPrimary: true,
      cwd: repoRoot,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "feature/squashed",
      status: "active",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/squashed",
      baseRef: "main",
      metadata: {
        createdByRuntime: true,
      },
    });

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({
      workspaceId: executionWorkspaceId,
      git: {
        recordedBranchExists: false,
        recordedBranchDeleted: true,
        safeRebindToDefaultBranch: false,
      },
    });
    expect(readiness?.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("The recorded branch \"feature/squashed\" no longer exists"),
      expect.stringContaining("HEAD is not on the default branch"),
    ]));
  }, 20_000);

  it("reports deleted recorded branch on default branch as safe to rebind", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-deleted-branch-default-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/squashed"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/squashed"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "work\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Feature commit"]);
    await runGit(repoRoot, ["checkout", "main"]);
    await runGit(repoRoot, ["worktree", "remove", worktreePath]);
    await runGit(repoRoot, ["branch", "-D", "feature/squashed"]);
    await runGit(repoRoot, ["worktree", "add", "--detach", worktreePath]);
    await runGit(worktreePath, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await runGit(worktreePath, ["reset", "--hard", "HEAD"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspaces",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
        workspaceStrategy: {
          type: "git_worktree",
        },
      },
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "git_repo",
      isPrimary: true,
      cwd: repoRoot,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "feature/squashed",
      status: "active",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/squashed",
      baseRef: "main",
      metadata: {
        createdByRuntime: true,
      },
    });

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({
      workspaceId: executionWorkspaceId,
      state: "ready_with_warnings",
      isSharedWorkspace: false,
      isProjectPrimaryWorkspace: false,
      isDestructiveCloseAllowed: true,
      git: {
        workspacePath: worktreePath,
        baseRef: "main",
        recordedBranchExists: false,
        recordedBranchDeleted: true,
        safeRebindToDefaultBranch: true,
      },
    });
    expect(readiness?.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("The recorded branch \"feature/squashed\" no longer exists"),
      expect.stringContaining("Paperclip can safely rebind"),
    ]));
    expect(readiness?.plannedActions.map((action) => action.kind)).toEqual(expect.arrayContaining([
      "archive_record",
      "git_worktree_remove",
    ]));
  }, 20_000);

  it("reports deleted recorded branch with dirty worktree as unsafe to rebind", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-deleted-dirty-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/squashed"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/squashed"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "work\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Feature commit"]);
    await runGit(repoRoot, ["checkout", "main"]);
    await runGit(repoRoot, ["worktree", "remove", worktreePath]);
    await runGit(repoRoot, ["branch", "-D", "feature/squashed"]);
    await runGit(repoRoot, ["worktree", "add", "--detach", worktreePath]);
    await fs.writeFile(path.join(worktreePath, "dirty.txt"), "not safe\n", "utf8");

    const companyId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspaces",
      status: "in_progress",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "feature/squashed",
      status: "active",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/squashed",
      baseRef: "main",
      metadata: {
        createdByRuntime: true,
      },
    });

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({
      workspaceId: executionWorkspaceId,
      git: {
        recordedBranchExists: false,
        recordedBranchDeleted: true,
        safeRebindToDefaultBranch: false,
      },
    });
    expect(readiness?.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("The recorded branch \"feature/squashed\" no longer exists"),
      expect.stringContaining("the worktree is dirty"),
    ]));
  }, 20_000);

  const STUCK_GIT_SPAWN_ENOENT_CLEANUP_REASON = "issue_terminal | spawn /usr/bin/git ENOENT";

  async function linkProjectRepo(seeded: { companyId: string; projectId: string; executionWorkspaceId: string; repoRoot: string }) {
    const projectWorkspaceId = randomUUID();
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      name: "Primary",
      sourceType: "local_path",
      isPrimary: true,
      cwd: seeded.repoRoot,
    });
    await db
      .update(executionWorkspaces)
      .set({ projectWorkspaceId })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
  }

  async function workspaceRow(id: string) {
    const [workspace] = await db
      .select({
        status: executionWorkspaces.status,
        cleanupReason: executionWorkspaces.cleanupReason,
        metadata: executionWorkspaces.metadata,
        closedAt: executionWorkspaces.closedAt,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, id));
    return workspace;
  }

  it("archives a missing worktree as record only without pruning its admin entry", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await linkProjectRepo(seeded);
    await fs.rm(seeded.worktreePath, { recursive: true, force: true });
    expect(await readGit(seeded.repoRoot, ["worktree", "list", "--porcelain"])).toContain(seeded.worktreePath);

    const sweep = await svc.sweepTerminalWorkspaces();
    const workspace = await workspaceRow(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
    expect(workspace?.status).toBe("archived");
    expect(workspace?.cleanupReason).toBe("issue_terminal | cwd does not exist");
    expect(await readGit(seeded.repoRoot, ["worktree", "list", "--porcelain"])).toContain(seeded.worktreePath);
  }, 20_000);

  it("retries a cleanup_failed spawn ENOENT row and archives it without raising the generation", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await linkProjectRepo(seeded);
    await fs.rm(seeded.worktreePath, { recursive: true, force: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        closedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupEligibleAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason: STUCK_GIT_SPAWN_ENOENT_CLEANUP_REASON,
        metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 3 },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const workspace = await workspaceRow(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
    expect(workspace?.status).toBe("archived");
    expect(workspace?.cleanupReason).toBe("issue_terminal");
    expect(workspace?.metadata).toMatchObject({
      [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 3,
    });
    expect(await readGit(seeded.repoRoot, ["worktree", "list", "--porcelain"])).not.toContain(seeded.worktreePath);
  }, 20_000);

  it("retries a stuck ENOENT row when the git path contains spaces", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await linkProjectRepo(seeded);
    await fs.rm(seeded.worktreePath, { recursive: true, force: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        closedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason: "issue_terminal | spawn /opt/My Git/bin/git ENOENT",
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const workspace = await workspaceRow(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
    expect(workspace?.status).toBe("archived");
    expect(await readGit(seeded.repoRoot, ["worktree", "list", "--porcelain"])).not.toContain(seeded.worktreePath);
  }, 20_000);

  it("does not treat an unreadable worktree path as already removed", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const jail = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-unreadable-"));
    tempDirs.add(jail);
    const hidden = path.join(jail, "worktree");
    await fs.mkdir(hidden);
    await fs.chmod(jail, 0o000);
    try {
      await db
        .update(executionWorkspaces)
        .set({ cwd: hidden, providerRef: hidden, updatedAt: new Date("2026-01-01T00:00:00Z") })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

      const sweep = await svc.sweepTerminalWorkspaces();
      const workspace = await workspaceRow(seeded.executionWorkspaceId);

      expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, skippedUndelivered: 1 });
      expect(workspace?.status).toBe("active");
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    } finally {
      await fs.chmod(jail, 0o755);
    }
  }, 20_000);

  it("treats ENOTDIR as an absent worktree instead of sticking cleanup_failed", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await linkProjectRepo(seeded);
    const notADirectory = path.join(os.tmpdir(), `paperclip-not-a-dir-${randomUUID()}`);
    tempDirs.add(notADirectory);
    await fs.writeFile(notADirectory, "not a directory\n", "utf8");
    const absent = path.join(notADirectory, "worktree");
    await db
      .update(executionWorkspaces)
      .set({ cwd: absent, providerRef: absent })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const workspace = await workspaceRow(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
    expect(workspace?.status).toBe("archived");
    expect(workspace?.cleanupReason).not.toContain("ENOENT");
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  }, 20_000);

  it("retries a cleanup_failed transient refusal after delivery and clean-state checks pass", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
    await linkProjectRepo(seeded);
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        closedAt: new Date("2026-01-02T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason: "issue_terminal | git worktree cleanup lock is already held",
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const workspace = await workspaceRow(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ checked: 1, archived: 1, cleanupFailed: 0 });
    expect(workspace?.status).toBe("archived");
    await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
  }, 20_000);

  it("keeps the reopen fence when the source turns terminal after candidate selection", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, seeded.sourceIssueId));
    await db.update(executionWorkspaces).set({
      metadata: {
        [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
        [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
        [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: new Date().toISOString(),
      },
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const originalSelect = db.select.bind(db);
    const select = vi.spyOn(db, "select").mockImplementationOnce(((fields: Record<string, unknown>) => {
      const query = originalSelect(fields as never);
      const originalFrom = query.from.bind(query);
      Object.defineProperty(query, "from", {
        value: (table: typeof executionWorkspaces) => {
          const fromQuery = originalFrom(table);
          const originalLimit = fromQuery.limit.bind(fromQuery);
          // Commit the terminal transition after SQL returns the non-terminal
          // candidate snapshot, but before the sweep decides whether to clear.
          Object.defineProperty(fromQuery, "limit", {
            value: (count: number) => Promise.resolve(originalLimit(count)).then(async (rows) => {
              await db.update(issues).set({ status: "done" }).where(eq(issues.id, seeded.sourceIssueId));
              return rows;
            }),
          });
          return fromQuery;
        },
      });
      return query;
    }) as unknown as typeof db.select);
    const scan = vi.spyOn(workspaceGitOperationScheduler, "run");
    try {
      const sweep = await svc.sweepTerminalWorkspaces();
      const [workspace] = await db.select({
        status: executionWorkspaces.status,
        metadata: executionWorkspaces.metadata,
      }).from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      expect(sweep).toMatchObject({ checked: 1, archived: 0, skippedNonTerminalTree: 1 });
      expect(scan).not.toHaveBeenCalled();
      expect(workspace?.status).toBe("active");
      expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(true);
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    } finally {
      select.mockRestore();
      scan.mockRestore();
    }
  });

  it("keeps the reopen fence when the source turns terminal at the locked clear", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, seeded.sourceIssueId));
    await db.update(executionWorkspaces).set({
      metadata: {
        [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
        [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
        [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: new Date().toISOString(),
      },
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The fenced write runs on its own lifecycle-lock connection, so the close
    // commits right after the last unlocked read (the issue-tree read) instead.
    const originalSelect = db.select.bind(db);
    let closed = false;
    const select = vi.spyOn(db, "select").mockImplementation(((fields: Record<string, unknown> | undefined) => {
      const query = originalSelect(fields as never);
      if (closed || !fields?.completedAt || !fields?.cancelledAt) return query;
      const originalFrom = query.from.bind(query);
      Object.defineProperty(query, "from", {
        value: (table: typeof issues) => {
          const fromQuery = originalFrom(table);
          const originalWhere = fromQuery.where.bind(fromQuery);
          Object.defineProperty(fromQuery, "where", {
            value: (condition: Parameters<typeof originalWhere>[0]) => Promise.resolve(originalWhere(condition)).then(async (rows) => {
              // The candidate SELECT and any unlocked re-read saw an open source;
              // the terminal close commits before the fenced write takes its locks.
              closed = true;
              await db.update(issues).set({ status: "done" }).where(eq(issues.id, seeded.sourceIssueId));
              return rows;
            }),
          });
          return fromQuery;
        },
      });
      return query;
    }) as unknown as typeof db.select);
    const scan = vi.spyOn(workspaceGitOperationScheduler, "run");
    try {
      const sweep = await svc.sweepTerminalWorkspaces();
      const [workspace] = await db.select({
        status: executionWorkspaces.status,
        metadata: executionWorkspaces.metadata,
      }).from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      expect(sweep).toMatchObject({ checked: 1, archived: 0, skippedNonTerminalTree: 1 });
      expect(scan).not.toHaveBeenCalled();
      expect(workspace?.status).toBe("active");
      expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(true);
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    } finally {
      select.mockRestore();
      scan.mockRestore();
    }
  });

  it("does not wait on an issue writer while clearing a reopen fence", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, seeded.sourceIssueId));
    await db.update(executionWorkspaces).set({
      metadata: {
        [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
        [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
      },
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    let releaseWriter!: () => void;
    const writerReleased = new Promise<void>((resolve) => { releaseWriter = resolve; });
    let writerReady!: () => void;
    const writerLocked = new Promise<void>((resolve) => { writerReady = resolve; });
    const writer = db.transaction(async (tx) => {
      await tx.update(issues).set({ status: "done" }).where(eq(issues.id, seeded.sourceIssueId));
      writerReady();
      await writerReleased;
    });
    await writerLocked;
    // Bounds a real PostgreSQL row-lock wait, which fake timers cannot advance;
    // on success the sweep resolves immediately rather than waiting for this.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const sweep = await Promise.race([
        svc.sweepTerminalWorkspaces(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("reaper blocked on issue writer")), 5_000);
        }),
      ]);
      expect(sweep).toMatchObject({ checked: 1, archived: 0, skippedNonTerminalTree: 1 });
      const [workspace] = await db.select({ metadata: executionWorkspaces.metadata })
        .from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(true);
    } finally {
      clearTimeout(timeout);
      releaseWriter();
      await writer;
    }
  }, 20_000);

  it("does not remove an idle workspace whose source issue is still in progress", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({ status: "idle" })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    await db
      .update(issues)
      .set({ status: "in_progress" })
      .where(eq(issues.id, seeded.sourceIssueId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const workspace = await workspaceRow(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ checked: 0, archived: 0, cleanupFailed: 0 });
    expect(workspace?.status).toBe("idle");
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  }, 20_000);

  it.each(["blocked", "in_progress"] as const)(
    "does not remove a worktree whose source issue is %s",
    async (issueStatus) => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true });
      await db
        .update(issues)
        .set({ status: issueStatus })
        .where(eq(issues.id, seeded.sourceIssueId));

      const scan = vi.spyOn(workspaceGitOperationScheduler, "run");
      const sweep = await svc.sweepTerminalWorkspaces();
      const workspace = await workspaceRow(seeded.executionWorkspaceId);

      expect(sweep).toMatchObject({ checked: 0, archived: 0, cleanupFailed: 0 });
      expect(scan).not.toHaveBeenCalled();
      scan.mockRestore();
      expect(workspace?.status).toBe("active");
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    },
    20_000,
  );

  it("keeps a dirty worktree, including a stuck ENOENT row", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await fs.writeFile(path.join(seeded.worktreePath, "uncommitted.txt"), "not delivered\n", "utf8");
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        closedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason: STUCK_GIT_SPAWN_ENOENT_CLEANUP_REASON,
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const workspace = await workspaceRow(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, skippedUndelivered: 1 });
    expect(workspace?.status).toBe("cleanup_failed");
    await expect(fs.readFile(path.join(seeded.worktreePath, "uncommitted.txt"), "utf8"))
      .resolves.toBe("not delivered\n");
  }, 20_000);

  it("keeps an unmerged worktree, including a stuck ENOENT row", async () => {
    const seeded = await seedTerminalWorkspace();
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        closedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason: STUCK_GIT_SPAWN_ENOENT_CLEANUP_REASON,
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    await db.insert(issueWorkProducts).values({
      companyId: seeded.companyId,
      issueId: seeded.sourceIssueId,
      executionWorkspaceId: seeded.executionWorkspaceId,
      type: "pull_request",
      provider: "github",
      title: "Open PR",
      url: "https://github.com/paperclipai/paperclip/pull/20436",
      status: "open",
    });

    const sweep = await svc.sweepTerminalWorkspaces();
    const workspace = await workspaceRow(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, skippedUndelivered: 1 });
    expect(workspace?.status).toBe("cleanup_failed");
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  }, 20_000);

  it("does not retry a stuck ENOENT row during the cooldown or while a run is active", async () => {
    const cooling = await seedTerminalWorkspace({ mergedPr: true });
    await fs.rm(cooling.worktreePath, { recursive: true, force: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        closedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason: STUCK_GIT_SPAWN_ENOENT_CLEANUP_REASON,
      })
      .where(eq(executionWorkspaces.id, cooling.executionWorkspaceId));
    const cooldownSweep = await executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 7,
    }).sweepTerminalWorkspaces();
    expect(cooldownSweep).toMatchObject({ archived: 0, skippedCooldown: 1 });
    expect((await workspaceRow(cooling.executionWorkspaceId))?.status).toBe("cleanup_failed");
    expect(await readGit(cooling.repoRoot, ["worktree", "list", "--porcelain"])).toContain(cooling.worktreePath);

    const running = await seedTerminalWorkspace({ mergedPr: true, activeRun: true });
    await linkProjectRepo(running);
    await fs.rm(running.worktreePath, { recursive: true, force: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "cleanup_failed",
        closedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason: STUCK_GIT_SPAWN_ENOENT_CLEANUP_REASON,
      })
      .where(eq(executionWorkspaces.id, running.executionWorkspaceId));
    const activeRunSweep = await svc.sweepTerminalWorkspaces();
    expect(activeRunSweep.skippedActiveRun).toBe(1);
    expect(activeRunSweep.cleanupFailed).toBe(0);
    expect((await workspaceRow(running.executionWorkspaceId))?.status).toBe("cleanup_failed");
    expect(await readGit(running.repoRoot, ["worktree", "list", "--porcelain"])).toContain(running.worktreePath);
  }, 20_000);

  describe("SUP-20688 terminal workspace archive sweep", () => {
    function freshSweep(cooldownDays = 0, reclaimCleanWorktrees = false) {
      return executionWorkspaceService(db, {
        workspaceReaperCooldownDays: cooldownDays,
        reclaimCleanWorktrees,
        now: () => new Date(Date.now() + 60_000),
      });
    }

    async function workspaceStatus(id: string) {
      const [row] = await db
        .select({
          status: executionWorkspaces.status,
          cleanupReason: executionWorkspaces.cleanupReason,
        })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, id));
      return row;
    }

    async function markShared(id: string) {
      await db
        .update(executionWorkspaces)
        .set({ mode: "shared_workspace" })
        .where(eq(executionWorkspaces.id, id));
    }

    // Logs each git argv. By default every call fails; passThrough runs the real git.
    async function gitCallsDuring(run: () => Promise<unknown>, options: { passThrough?: boolean } = {}) {
      const realGit = options.passThrough
        ? (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim()
        : null;
      const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-git-recorder-"));
      tempDirs.add(binDir);
      const logPath = path.join(binDir, "calls.log");
      const gitPath = path.join(binDir, "git");
      await fs.writeFile(
        gitPath,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logPath}'\n${realGit ? `exec '${realGit}' "$@"` : "exit 99"}\n`,
        "utf8",
      );
      await fs.chmod(gitPath, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ""}`;
      try {
        await run();
      } finally {
        process.env.PATH = previousPath;
      }
      return fs.readFile(logPath, "utf8").catch(() => "");
    }

    // Every file's bytes and mode, every symlink target, every directory. The
    // git admin data under each repo root (index, refs, worktrees) is included.
    async function snapshotTree(root: string) {
      const entries: string[] = [];
      async function walk(dir: string) {
        for (const name of (await fs.readdir(dir)).sort()) {
          const full = path.join(dir, name);
          const relative = path.relative(root, full);
          const stat = await fs.lstat(full);
          if (stat.isSymbolicLink()) {
            entries.push(`${relative} -> ${await fs.readlink(full)}`);
          } else if (stat.isDirectory()) {
            entries.push(`${relative}/`);
            await walk(full);
          } else {
            entries.push(`${relative} ${stat.mode} ${createHash("sha256").update(await fs.readFile(full)).digest("hex")}`);
          }
        }
      }
      await walk(root);
      return entries;
    }

    async function snapshotDatabase() {
      const tables = await db.execute<{ table_name: string }>(sql`
        select table_name from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE'
        order by table_name
      `);
      const digests: Record<string, string | null> = {};
      for (const { table_name: table } of tables) {
        const [row] = await db.execute<{ digest: string | null }>(sql.raw(
          `select md5(string_agg(t::text, '|' order by t::text)) as digest from "${table}" t`,
        ));
        digests[table] = row?.digest ?? null;
      }
      return digests;
    }

    // A changed mtime with unchanged bytes makes git status refresh the index
    // unless optional locks are off.
    async function touchTrackedFile(worktreePath: string) {
      await fs.utimes(path.join(worktreePath, "README.md"), new Date(), new Date(Date.now() - 3_600_000));
    }

    // The production layout: a pushed, clean linked worktree under
    // <repo>/.paperclip/worktrees, with the project workspace on the repo.
    async function seedManagedCleanWorktree() {
      const seeded = await seedAncestryTerminalWorkspace();
      const published = await publishWorktree(seeded.worktreePath);
      const worktreePath = path.join(published.repoRoot, ".paperclip", "worktrees", published.branchName);
      await fs.mkdir(path.dirname(worktreePath), { recursive: true });
      await runGit(published.repoRoot, ["worktree", "move", seeded.worktreePath, worktreePath]);
      await db.update(executionWorkspaces).set({ cwd: worktreePath, providerRef: worktreePath })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      await linkProjectRepo({ ...seeded, repoRoot: published.repoRoot });
      await touchTrackedFile(worktreePath);
      return { ...seeded, ...published, worktreePath };
    }

    async function addPathHolder(
      seeded: { companyId: string; projectId: string; worktreePath: string; branchName: string },
      values: { cwd?: string | null; providerRef?: string | null; status?: string; companyId?: string; projectId?: string } = {},
    ) {
      const id = randomUUID();
      await db.insert(executionWorkspaces).values({
        id,
        companyId: values.companyId ?? seeded.companyId,
        projectId: values.projectId ?? seeded.projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        providerType: "git_worktree",
        name: "path-holder",
        status: values.status ?? "active",
        cwd: values.cwd === undefined ? seeded.worktreePath : values.cwd,
        providerRef: values.providerRef === undefined ? seeded.worktreePath : values.providerRef,
        branchName: seeded.branchName,
      });
      return id;
    }

    it.each(["trailing slash", "symlink", "relative", "providerRef only", "in_review", "cross-company", "nested"] as const)(
      "SUP-20833 protects canonical live references: %s",
      async (variant) => {
        const seeded = await seedManagedCleanWorktree();
        let heldPath = seeded.worktreePath;
        if (variant === "trailing slash") heldPath += "/";
        if (variant === "relative") heldPath = path.relative(process.cwd(), heldPath);
        if (variant === "symlink") {
          heldPath = path.join(seeded.repoRoot, "alias");
          await fs.symlink(seeded.worktreePath, heldPath);
        }
        if (variant === "nested") {
          heldPath = path.join(seeded.worktreePath, "subdirectory");
          await fs.mkdir(heldPath);
        }
        const other = variant === "cross-company" ? await seedAncestryTerminalWorkspace() : null;
        const holderId = await addPathHolder(seeded, {
          cwd: variant === "providerRef only" ? null : heldPath,
          providerRef: heldPath,
          status: variant === "in_review" ? "in_review" : "active",
          ...(other ? { companyId: other.companyId, projectId: other.projectId } : {}),
        });
        const sweep = await freshSweep(0, true).sweepTerminalWorkspaces();
        expect(sweep.archived).toBe(0);
        expect((await workspaceStatus(seeded.executionWorkspaceId))?.status).toBe("active");
        expect((await workspaceStatus(holderId))?.status).toBe(variant === "in_review" ? "in_review" : "active");
        await expect(fs.readFile(path.join(seeded.worktreePath, "README.md"), "utf8")).resolves.toBeTruthy();
      },
      30_000,
    );

    it("SUP-20833 removes only the child worktree while a shared primary checkout remains live", async () => {
      const seeded = await seedManagedCleanWorktree();
      const holder = await addPathHolder(seeded, { cwd: seeded.repoRoot, providerRef: seeded.repoRoot });
      await db.update(executionWorkspaces).set({
        mode: "shared_workspace", providerType: "local_fs", strategyType: "project_primary",
      }).where(eq(executionWorkspaces.id, holder));
      const primaryReadme = await fs.readFile(path.join(seeded.repoRoot, "README.md"), "utf8");
      expect(await freshSweep(0, true).sweepTerminalWorkspaces()).toMatchObject({ archived: 1, cleanupFailed: 0 });
      await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
      expect((await workspaceStatus(holder))?.status).toBe("active");
      expect(await fs.readFile(path.join(seeded.repoRoot, "README.md"), "utf8")).toBe(primaryReadme);
    }, 20_000);

    it.each(["local_fs", "cloud_sandbox"] as const)(
      "SUP-20833 fails closed on unreadable local holders but ignores remote resources: %s",
      async (providerType) => {
        const seeded = await seedManagedCleanWorktree();
        const loop = path.join(seeded.repoRoot, "loop");
        await fs.symlink(loop, loop);
        const holder = await addPathHolder(seeded, { cwd: loop, providerRef: loop });
        await db.update(executionWorkspaces).set({ providerType }).where(eq(executionWorkspaces.id, holder));
        const result = await freshSweep(0, true).sweepTerminalWorkspaces();
        expect(result).toMatchObject({ archived: providerType === "local_fs" ? 0 : 1, cleanupFailed: 0 });
        expect((await workspaceStatus(holder))?.status).toBe("active");
        if (providerType === "local_fs") {
          expect((await workspaceStatus(seeded.executionWorkspaceId))?.status).toBe("active");
          await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
        } else {
          await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
        }
      },
      20_000,
    );

    it("SUP-20833 permits independent publications while another publisher owns the shared lock", async () => {
      const seeded = await seedManagedCleanWorktree();
      let operation: Promise<unknown> | undefined;
      await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended('execution-workspace:host-path-publication', 0))`);
        operation = svc.create({
          companyId: seeded.companyId, projectId: seeded.projectId, name: "remote resource",
          mode: "isolated_workspace", strategyType: "cloud_sandbox",
          providerType: "cloud_sandbox", providerRef: "sandbox:not-a-local-path", status: "active",
        });
        let settled = false;
        void operation.then(() => { settled = true; }, () => { settled = true; });
        await vi.waitFor(() => expect(settled).toBe(true), { timeout: 2_000 });
        expect(await operation).toMatchObject({ providerRef: "sandbox:not-a-local-path", status: "active" });
      }).finally(async () => { await operation?.catch(() => undefined); });
    }, 20_000);

    it("SUP-20833 permits metadata updates without waiting on cleanup publication exclusion", async () => {
      const seeded = await seedManagedCleanWorktree();
      let operation: Promise<unknown> | undefined;
      await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('execution-workspace:host-path-publication', 0))`);
        operation = svc.update(seeded.executionWorkspaceId, { name: "renamed without a path change" });
        let settled = false;
        void operation.then(() => { settled = true; }, () => { settled = true; });
        await vi.waitFor(() => expect(settled).toBe(true), { timeout: 2_000 });
        expect(await operation).toMatchObject({ name: "renamed without a path change", status: "active" });
      }).finally(async () => { await operation?.catch(() => undefined); });
    }, 20_000);

    it.each(["record-only", "merged"] as const)(
      "SUP-20833 preserves default reaper progress during unrelated issue writes: %s",
      async (delivery) => {
        const seeded = delivery === "merged"
          ? await seedTerminalWorkspace({ mergedPr: true, publish: true })
          : await seedManagedCleanWorktree();
        await linkProjectRepo(seeded);
        await db.transaction(async (tx) => {
          await tx.insert(issues).values({
            companyId: seeded.companyId, projectId: seeded.projectId,
            title: "Unrelated writer", status: "in_progress",
          });
          expect(await freshSweep().sweepTerminalWorkspaces()).toMatchObject({
            archived: 1, cleanupFailed: 0, skippedRace: 0,
          });
        });
        if (delivery === "merged") await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
        else await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
      },
      20_000,
    );

    it("SUP-20833 skips fresh reachability fetch while the terminal cooldown is active", async () => {
      const seeded = await seedManagedCleanWorktree();
      await db.update(issues).set({ completedAt: new Date() }).where(eq(issues.id, seeded.sourceIssueId));
      const calls = await gitCallsDuring(async () => {
        expect(await freshSweep(7, true).sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedCooldown: 1 });
      }, { passThrough: true });
      expect(calls).not.toContain("fetch --no-tags --prune");
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    }, 20_000);

    it("SUP-20833 bounds a stalled origin fetch without prompting or deleting local files", async () => {
      const seeded = await seedManagedCleanWorktree();
      const bin = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-fetch-timeout-"));
      tempDirs.add(bin);
      const prompt = path.join(bin, "prompt");
      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      await fs.writeFile(path.join(bin, "git"), [
        "#!/bin/sh",
        "case \"$*\" in",
        `  *"fetch --no-tags --prune"*) printf '%s' "$GIT_TERMINAL_PROMPT" > '${prompt}'; exec sleep 120 ;;`,
        "esac",
        `exec '${realGit}' "$@"`,
        "",
      ].join("\n"));
      await fs.chmod(path.join(bin, "git"), 0o755);
      const originalPath = process.env.PATH;
      const originalPrompt = process.env.GIT_TERMINAL_PROMPT;
      process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
      process.env.GIT_TERMINAL_PROMPT = "1";
      const reaper = freshSweep(0, true);
      try {
        expect(await reaper.sweepTerminalWorkspaces()).toMatchObject({ archived: 1, cleanupFailed: 0 });
        expect(await fs.readFile(prompt, "utf8")).toBe("0");
        await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
      } finally {
        process.env.PATH = originalPath;
        if (originalPrompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
        else process.env.GIT_TERMINAL_PROMPT = originalPrompt;
      }
      const next = await seedManagedCleanWorktree();
      expect(await reaper.sweepTerminalWorkspaces()).toMatchObject({ archived: 1, cleanupFailed: 0 });
      await expect(fs.access(next.worktreePath)).rejects.toThrow();
    }, 90_000);

    it("SUP-20833 preserves ignored data and an ignored nested worktree byte-for-byte", async () => {
      const seeded = await seedManagedCleanWorktree();
      await fs.appendFile(path.join(seeded.repoRoot, ".git", "info", "exclude"), "\n.env\nlocal.db\n.nested/\n");
      await fs.writeFile(path.join(seeded.worktreePath, ".env"), "LOCAL_SECRET=fixture-only\n");
      await fs.writeFile(path.join(seeded.worktreePath, "local.db"), "local database bytes\n");
      const nested = path.join(seeded.worktreePath, ".nested", "wt");
      await fs.mkdir(path.dirname(nested), { recursive: true });
      await runGit(seeded.repoRoot, ["worktree", "add", "-b", "nested-work", nested, "main"]);
      await fs.writeFile(path.join(nested, "uncommitted.txt"), "valuable nested work\n");
      await addPathHolder(seeded, { cwd: nested, providerRef: nested });
      const before = await snapshotTree(seeded.repoRoot);
      const sweep = await freshSweep(0, true).sweepTerminalWorkspaces();
      expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
      expect(await snapshotTree(seeded.repoRoot)).toEqual(before);
      const audit = await db.select({ details: activityLog.details }).from(activityLog)
        .where(eq(activityLog.companyId, seeded.companyId));
      expect(JSON.stringify(audit)).not.toContain("LOCAL_SECRET=fixture-only");
    }, 30_000);

    it("SUP-20833 keeps an open linked issue outside the terminal source tree attached", async () => {
      const seeded = await seedManagedCleanWorktree();
      const linkedId = randomUUID();
      await db.insert(issues).values({
        id: linkedId, companyId: seeded.companyId, projectId: seeded.projectId,
        identifier: `LINK-${linkedId.slice(0, 8)}`, title: "Still using checkout",
        status: "in_progress", executionWorkspaceId: seeded.executionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      });
      const sweep = await freshSweep(0, true).sweepTerminalWorkspaces();
      expect(sweep).toMatchObject({ archived: 0, skippedNonTerminalTree: 1 });
      const [linked] = await db.select().from(issues).where(eq(issues.id, linkedId));
      expect(linked).toMatchObject({
        executionWorkspaceId: seeded.executionWorkspaceId, executionWorkspacePreference: "reuse_existing",
      });
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    }, 20_000);

    it("SUP-20833 preserves runtime-owned history when the remote branch has been deleted", async () => {
      const seeded = await seedManagedCleanWorktree();
      await fs.writeFile(path.join(seeded.worktreePath, "only-on-branch.txt"), "unique commit\n");
      await runGit(seeded.worktreePath, ["add", "only-on-branch.txt"]);
      await runGit(seeded.worktreePath, ["commit", "-m", "Unique local history"]);
      await runGit(seeded.worktreePath, ["push", "origin", seeded.branchName]);
      const head = await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]);
      await runGit(seeded.remotePath, ["update-ref", "-d", `refs/heads/${seeded.branchName}`]);
      await db.update(executionWorkspaces).set({
        metadata: { createdByRuntime: true, gitBranchOwnershipVersion: 1 },
      }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      await freshSweep(0, true).sweepTerminalWorkspaces();
      await expect(fs.readFile(path.join(seeded.worktreePath, "only-on-branch.txt"), "utf8")).resolves.toBe("unique commit\n");
      expect(await readGit(seeded.repoRoot, ["rev-parse", `refs/heads/${seeded.branchName}`])).toBe(head);
      expect(await readGit(seeded.repoRoot, ["for-each-ref", "--contains", head!, "--format=%(refname)", "refs/heads"]))
        .toContain(`refs/heads/${seeded.branchName}`);
    }, 30_000);

    it("SUP-20833 retries a late-reference refusal after the holder is archived and stops its service", async () => {
      const seeded = await seedManagedCleanWorktree();
      let holderId = "";
      const serviceId = randomUUID();
      await db.insert(workspaceRuntimeServices).values({
        id: serviceId, companyId: seeded.companyId, projectId: seeded.projectId,
        executionWorkspaceId: seeded.executionWorkspaceId, scopeType: "execution_workspace",
        serviceName: "fixture", status: "running", lifecycle: "shared", command: "fixture",
        cwd: seeded.worktreePath, provider: "local_process", healthStatus: "healthy",
      });
      const first = await executionWorkspaceService(db, {
        workspaceReaperCooldownDays: 0, reclaimCleanWorktrees: true,
        now: () => new Date(Date.now() + 60_000),
        beforeTerminalWorkspaceCleanup: async () => { holderId = await addPathHolder(seeded); },
      }).sweepTerminalWorkspaces();
      expect(first).toMatchObject({ cleanupFailed: 1, archived: 0 });
      expect((await workspaceStatus(seeded.executionWorkspaceId))?.status).toBe("cleanup_failed");
      await db.update(executionWorkspaces).set({ status: "archived" }).where(eq(executionWorkspaces.id, holderId));
      // The retry runs after the first attempt's backoff.
      const retry = await executionWorkspaceService(db, {
        workspaceReaperCooldownDays: 0, reclaimCleanWorktrees: true,
        now: () => new Date(Date.now() + 60_000 + TERMINAL_CLEANUP_RETRY_BACKOFF_BASE_MS),
      }).sweepTerminalWorkspaces();
      expect(retry).toMatchObject({ checked: 1, archived: 1, cleanupFailed: 0 });
      const [service] = await db.select().from(workspaceRuntimeServices).where(eq(workspaceRuntimeServices.id, serviceId));
      expect(service?.status).toBe("stopped");
      await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
    }, 30_000);

    it("SUP-20833 leaves a non-git git_worktree record and its files untouched with reclamation enabled", async () => {
      const seeded = await seedManagedCleanWorktree();
      const plain = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-plain-"));
      tempDirs.add(plain);
      await fs.writeFile(path.join(plain, "notes.txt"), "keep non-git data\n");
      await db.update(executionWorkspaces).set({ cwd: plain, providerRef: plain })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      const sweep = await freshSweep(0, true).sweepTerminalWorkspaces();
      expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
      await expect(fs.readFile(path.join(plain, "notes.txt"), "utf8")).resolves.toBe("keep non-git data\n");
      expect(await readGit(seeded.repoRoot, ["worktree", "list", "--porcelain"])).toContain(seeded.worktreePath);
    }, 20_000);

    it("SUP-20833 dry run excludes opt-in cleanup from record-only previews without fetching", async () => {
      const seeded = await seedManagedCleanWorktree();
      const before = await snapshotTree(seeded.repoRoot);
      const databaseBefore = await snapshotDatabase();
      const logs = vi.spyOn(logger, "info");
      try {
        const calls = await gitCallsDuring(async () => {
          const result = await executionWorkspaceService(db, {
            workspaceReaperCooldownDays: 0, reclaimCleanWorktrees: true, dryRun: true,
            now: () => new Date(Date.now() + 60_000),
          }).sweepTerminalWorkspaces();
          expect(result).toMatchObject({ wouldArchive: 0, archived: 0, cleanupFailed: 0 });
        }, { passThrough: true });
        expect(calls).not.toContain(" fetch ");
        expect(logs.mock.calls).toContainEqual([
          expect.objectContaining({ executionWorkspaceId: seeded.executionWorkspaceId, action: "not_previewed" }),
          "terminal issue workspace reaper dry run",
        ]);
        expect(await snapshotTree(seeded.repoRoot)).toEqual(before);
        expect(await snapshotDatabase()).toEqual(databaseBefore);
      } finally {
        logs.mockRestore();
      }
    }, 30_000);

    it.each(["dot-dot", "space", "newline", "symlink escape", "empty providerRef", "detached", "branchless"] as const)(
      "SUP-20833 refuses widened deletion for %s",
      async (variant) => {
        const seeded = await seedManagedCleanWorktree();
        let actualPath = seeded.worktreePath;
        let providerRef = actualPath;
        let branchName: string | null = seeded.branchName;
        if (variant === "dot-dot") {
          const hop = path.join(path.dirname(actualPath), "hop");
          await fs.mkdir(hop);
          providerRef = `${hop}/../${path.basename(actualPath)}`;
        } else if (variant === "space" || variant === "newline") {
          actualPath += variant === "space" ? " odd path" : "\nodd";
          await runGit(seeded.repoRoot, ["worktree", "move", seeded.worktreePath, actualPath]);
          providerRef = actualPath;
        } else if (variant === "symlink escape") {
          actualPath = path.join(path.dirname(seeded.repoRoot), `outside-${randomUUID()}`);
          tempDirs.add(actualPath);
          await runGit(seeded.repoRoot, ["worktree", "move", seeded.worktreePath, actualPath]);
          await fs.symlink(actualPath, seeded.worktreePath);
        } else if (variant === "empty providerRef") {
          providerRef = "";
        } else {
          await runGit(actualPath, ["switch", "--detach"]);
          if (variant === "branchless") branchName = null;
        }
        await db.update(executionWorkspaces).set({ cwd: actualPath, providerRef, branchName })
          .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
        const before = await snapshotTree(actualPath);
        const sweep = await freshSweep(0, true).sweepTerminalWorkspaces();
        expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
        expect(await snapshotTree(actualPath)).toEqual(before);
        expect(await readGit(seeded.repoRoot, ["rev-parse", `refs/heads/${seeded.branchName}`]))
          .toBe(await readGit(actualPath, ["rev-parse", "HEAD"]));
      },
      30_000,
    );

    it("SUP-20833 excludes concurrent publication through removal and rejects a stale allocation after waiting", async () => {
      const seeded = await seedManagedCleanWorktree();
      const bin = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-remove-barrier-"));
      tempDirs.add(bin);
      const entered = path.join(bin, "entered");
      const release = path.join(bin, "release");
      const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
      await fs.writeFile(path.join(bin, "git"), [
        "#!/bin/sh",
        "case \"$*\" in",
        `  *"worktree remove"*) touch '${entered}'; while [ ! -e '${release}' ]; do sleep 0.01; done ;;`,
        "esac",
        `exec '${realGit}' "$@"`,
        "",
      ].join("\n"));
      await fs.chmod(path.join(bin, "git"), 0o755);
      const originalPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
      const sweepPromise = freshSweep(0, true).sweepTerminalWorkspaces();
      try {
        await vi.waitFor(async () => { await fs.access(entered); }, { timeout: 15_000 });
        // Probe J: even raw SQL cannot commit a live reference at the remove boundary.
        await expect(db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout = '100ms'`);
          await tx.insert(executionWorkspaces).values({
            companyId: seeded.companyId, projectId: seeded.projectId, name: "raw concurrent holder",
            mode: "isolated_workspace", strategyType: "git_worktree", providerType: "git_worktree",
            cwd: seeded.worktreePath, providerRef: seeded.worktreePath, status: "active",
          });
        })).rejects.toThrow();
        const allocatedId = randomUUID();
        const allocation = executionWorkspaceService(db).create({
          id: allocatedId, companyId: seeded.companyId, projectId: seeded.projectId,
          name: "concurrent allocation", mode: "isolated_workspace", strategyType: "git_worktree",
          providerType: "git_worktree", cwd: seeded.worktreePath, providerRef: seeded.worktreePath, status: "active",
        }).then(() => null, (error: unknown) => error);
        await vi.waitFor(async () => {
          const [waiting] = await db.execute<{ waiting: boolean }>(sql`
            SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted) AS waiting
          `);
          expect(waiting?.waiting).toBe(true);
        }, { timeout: 5_000 });
        await fs.writeFile(release, "");
        expect(await sweepPromise).toMatchObject({ archived: 1, cleanupFailed: 0 });
        expect(await allocation).toMatchObject({ message: expect.stringContaining("provision it again") });
        expect(await workspaceStatus(allocatedId)).toBeUndefined();
        await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
      } finally {
        await fs.writeFile(release, "");
        await sweepPromise;
        process.env.PATH = originalPath;
      }
    }, 30_000);

    it("SUP-20833 enables clean reclamation only through the explicit host flag", async () => {
      const seeded = await seedManagedCleanWorktree();
      const key = "PAPERCLIP_WORKSPACE_REAPER_RECLAIM_CLEAN_WORKTREES";
      const previous = process.env[key];
      process.env[key] = "true";
      try {
        const result = await executionWorkspaceService(db, {
          workspaceReaperCooldownDays: 0, now: () => new Date(Date.now() + 60_000),
        }).sweepTerminalWorkspaces();
        expect(result).toMatchObject({ archived: 1, cleanupFailed: 0 });
        await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
      } finally {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
    }, 20_000);

    it("SUP-20833 reclaims a clean final unreferenced record-only worktree", async () => {
      const seeded = await seedManagedCleanWorktree();

      const sweep = await freshSweep(0, true).sweepTerminalWorkspaces();

      expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
      expect(await workspaceStatus(seeded.executionWorkspaceId)).toEqual({
        status: "archived",
        cleanupReason: "issue_terminal | terminal, clean, nothing unique",
      });
      await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
      expect(await readGit(seeded.repoRoot, ["worktree", "list", "--porcelain"])).not.toContain(seeded.worktreePath);
      const [source] = await db.select({ workspace: issues.executionWorkspaceId }).from(issues)
        .where(eq(issues.id, seeded.sourceIssueId));
      expect(source?.workspace).toBeNull();
    }, 20_000);

    it("SUP-20833 preserves untracked record-only data even when reclamation is enabled", async () => {
      const seeded = await seedAncestryTerminalWorkspace();
      await publishWorktree(seeded.worktreePath);
      await fs.writeFile(path.join(seeded.worktreePath, "scratch.txt"), "untracked\n", "utf8");

      const sweep = await freshSweep(0, true).sweepTerminalWorkspaces();
      const row = await workspaceStatus(seeded.executionWorkspaceId);

      expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
      expect(row).toEqual({ status: "archived", cleanupReason: "issue_terminal | untracked files" });
      await expect(fs.readFile(path.join(seeded.worktreePath, "scratch.txt"), "utf8")).resolves.toBe("untracked\n");
    }, 20_000);

    it("SUP-20833 retains a record-only worktree while a second active workspace references its path", async () => {
      const seeded = await seedManagedCleanWorktree();
      const activeIssueId = randomUUID();
      const activeWorkspaceId = randomUUID();
      await db.insert(issues).values({
        id: activeIssueId,
        companyId: seeded.companyId,
        projectId: seeded.projectId,
        identifier: `P${seeded.companyId.slice(0, 8).toUpperCase()}-2`,
        title: "Active path holder",
        status: "todo",
        priority: "medium",
      });
      await db.insert(executionWorkspaces).values({
        id: activeWorkspaceId,
        companyId: seeded.companyId,
        projectId: seeded.projectId,
        sourceIssueId: activeIssueId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "active-path-holder",
        status: "active",
        cwd: seeded.worktreePath,
        providerRef: seeded.worktreePath,
        providerType: "git_worktree",
        repoUrl: "https://github.com/paperclipai/paperclip.git",
        baseRef: "main",
        branchName: seeded.branchName,
      });
      await db.update(issues).set({ executionWorkspaceId: activeWorkspaceId }).where(eq(issues.id, activeIssueId));

      const sweep = await freshSweep(0, true).sweepTerminalWorkspaces();
      const row = await workspaceStatus(seeded.executionWorkspaceId);

      expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, skippedRace: 1 });
      expect(row?.status).toBe("active");
      expect((await workspaceStatus(activeWorkspaceId))?.status).toBe("active");
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    }, 20_000);

    it("SUP-23829 preserves a record-only local_fs workspace whose cwd is a Git directory", async () => {
      const seeded = await seedManagedCleanWorktree();
      await db.update(executionWorkspaces).set({
        providerType: "local_fs",
        strategyType: "local_fs",
      }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      const serviceId = randomUUID();
      await db.insert(workspaceRuntimeServices).values({
        id: serviceId,
        companyId: seeded.companyId,
        projectId: seeded.projectId,
        executionWorkspaceId: seeded.executionWorkspaceId,
        issueId: seeded.sourceIssueId,
        scopeType: "execution_workspace",
        serviceName: "web",
        status: "running",
        lifecycle: "shared",
        command: "pnpm dev",
        cwd: seeded.worktreePath,
        provider: "local_process",
        healthStatus: "healthy",
      });

      const sweep = await freshSweep(0, true).sweepTerminalWorkspaces();
      const [service] = await db
        .select({ status: workspaceRuntimeServices.status })
        .from(workspaceRuntimeServices)
        .where(eq(workspaceRuntimeServices.id, serviceId));

      expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
      expect(await workspaceStatus(seeded.executionWorkspaceId)).toEqual({
        status: "archived",
        cleanupReason: "issue_terminal | terminal, clean, nothing unique",
      });
      expect(service?.status).toBe("running");
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
      expect(await readGit(seeded.repoRoot, ["worktree", "list", "--porcelain"])).toContain(seeded.worktreePath);
    }, 20_000);

    it("archives a clean no-PR worktree as a record only by default with byte-identical files and branch", async () => {
      const seeded = await seedManagedCleanWorktree();
      const branchBefore = await readGit(seeded.repoRoot, ["rev-parse", `refs/heads/${seeded.branchName}`]);
      const repoBefore = await snapshotTree(seeded.repoRoot);

      const sweep = await freshSweep().sweepTerminalWorkspaces();
      const row = await workspaceStatus(seeded.executionWorkspaceId);

      expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
      expect(row?.status).toBe("archived");
      expect(row?.cleanupReason).toBe("issue_terminal | terminal, clean, nothing unique");
      expect(await snapshotTree(seeded.repoRoot)).toEqual(repoBefore);
      expect(await readGit(seeded.repoRoot, ["rev-parse", `refs/heads/${seeded.branchName}`])).toBe(branchBefore);
    }, 20_000);

    it("archives a shared session as a record only without running git or stopping its runtime services", async () => {
      const seeded = await seedTerminalWorkspace();
      await markShared(seeded.executionWorkspaceId);
      await fs.writeFile(path.join(seeded.worktreePath, "scratch.txt"), "untracked\n", "utf8");
      const [workspace] = await db
        .select({ projectId: executionWorkspaces.projectId, sourceIssueId: executionWorkspaces.sourceIssueId })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      const serviceId = randomUUID();
      await db.insert(workspaceRuntimeServices).values({
        id: serviceId,
        companyId: seeded.companyId,
        projectId: workspace!.projectId,
        executionWorkspaceId: seeded.executionWorkspaceId,
        issueId: workspace!.sourceIssueId,
        scopeType: "execution_workspace",
        serviceName: "web",
        status: "running",
        lifecycle: "shared",
        command: "pnpm dev",
        cwd: seeded.worktreePath,
        provider: "local_process",
        healthStatus: "healthy",
      });

      let sweep!: Awaited<ReturnType<ReturnType<typeof freshSweep>["sweepTerminalWorkspaces"]>>;
      const gitCalls = await gitCallsDuring(async () => {
        sweep = await freshSweep().sweepTerminalWorkspaces();
      });
      const [service] = await db
        .select({ status: workspaceRuntimeServices.status })
        .from(workspaceRuntimeServices)
        .where(eq(workspaceRuntimeServices.id, serviceId));
      const [issue] = await db
        .select({ executionWorkspaceId: issues.executionWorkspaceId })
        .from(issues)
        .where(eq(issues.id, seeded.sourceIssueId));

      expect(gitCalls).toBe("");
      expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
      expect(await workspaceStatus(seeded.executionWorkspaceId)).toEqual({
        status: "archived",
        cleanupReason: "issue_terminal | shared session record",
      });
      expect(service?.status).toBe("running");
      expect(issue?.executionWorkspaceId).toBeNull();
      expect(await readGit(seeded.worktreePath, ["rev-parse", "HEAD"])).toBe(seeded.headSha);
      await expect(fs.readFile(path.join(seeded.worktreePath, "scratch.txt"), "utf8")).resolves.toBe("untracked\n");
    }, 20_000);

    it("does not archive a shared session while another open card still reuses it", async () => {
      const seeded = await seedTerminalWorkspace();
      await markShared(seeded.executionWorkspaceId);
      const reusedIssueId = randomUUID();
      await db.insert(issues).values({
        id: reusedIssueId,
        companyId: seeded.companyId,
        projectId: seeded.projectId,
        title: "Still using the shared session",
        status: "in_progress",
        priority: "medium",
        issueNumber: 2,
        identifier: `${seeded.identifier}-reuse`,
        executionWorkspaceId: seeded.executionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      });

      const sweep = await freshSweep().sweepTerminalWorkspaces();

      expect(sweep.archived).toBe(0);
      expect((await workspaceStatus(seeded.executionWorkspaceId))?.status).toBe("active");
      const [reused] = await db.select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      }).from(issues).where(eq(issues.id, reusedIssueId));
      expect(reused).toEqual({
        executionWorkspaceId: seeded.executionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      });
    }, 20_000);

    it("does not archive a shared session during cooldown or while a run is active", async () => {
      const cooling = await seedTerminalWorkspace();
      await markShared(cooling.executionWorkspaceId);
      const cooled = await freshSweep(7).sweepTerminalWorkspaces();
      expect(cooled).toMatchObject({ archived: 0, skippedCooldown: 1 });
      expect((await workspaceStatus(cooling.executionWorkspaceId))?.status).toBe("active");

      const running = await seedTerminalWorkspace({ activeRun: true });
      await markShared(running.executionWorkspaceId);
      const active = await freshSweep().sweepTerminalWorkspaces();
      expect(active.skippedActiveRun).toBeGreaterThanOrEqual(1);
      expect((await workspaceStatus(running.executionWorkspaceId))?.status).toBe("active");
    }, 20_000);

    it("keeps an isolated workspace with an unpushed commit or a tracked change", async () => {
      const unpushed = await seedTerminalWorkspace();
      const unpushedSweep = await freshSweep().sweepTerminalWorkspaces();
      expect(unpushedSweep.archived).toBe(0);
      expect(unpushedSweep.skippedUnpushed).toBe(1);
      expect((await workspaceStatus(unpushed.executionWorkspaceId))?.status).toBe("active");

      const dirty = await seedAncestryTerminalWorkspace();
      await publishWorktree(dirty.worktreePath);
      await fs.writeFile(path.join(dirty.worktreePath, "README.md"), "tracked edit\n", "utf8");
      const dirtySweep = await freshSweep().sweepTerminalWorkspaces();
      expect(dirtySweep.archived).toBe(0);
      expect(dirtySweep.skippedTrackedDirty).toBe(1);
      expect((await workspaceStatus(dirty.executionWorkspaceId))?.status).toBe("active");
      await expect(fs.readFile(path.join(dirty.worktreePath, "README.md"), "utf8")).resolves.toBe("tracked edit\n");
    }, 20_000);

    it("keeps a merged-delivery worktree whose commits are missing from the remote", async () => {
      // SUP-20746: the recorded merged marker must not bypass the unpushed
      // check. A follow-up commit that never reached a remote keeps the
      // worktree, the branch ref, and the active row.
      const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
      await runGit(seeded.worktreePath, ["commit", "--allow-empty", "-m", "Never pushed follow-up"]);
      const branchBefore = await readGit(seeded.repoRoot, ["rev-parse", "refs/heads/PAP-16015-delivery"]);

      const sweep = await freshSweep().sweepTerminalWorkspaces();
      const row = await workspaceStatus(seeded.executionWorkspaceId);

      expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, skippedUnpushed: 1 });
      expect(row?.status).toBe("active");
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
      expect(await readGit(seeded.repoRoot, ["rev-parse", "refs/heads/PAP-16015-delivery"])).toBe(branchBefore);
    }, 20_000);

    it("keeps a merged-delivery worktree when the remote check fails", async () => {
      // SUP-20746: an unborn HEAD makes the rev-list remote check fail. The
      // sweep must fail closed and keep the merged-delivery worktree instead of
      // destroying it on an unverifiable remote state.
      const seeded = await seedTerminalWorkspace({ mergedPr: true, publish: true });
      await runGit(seeded.worktreePath, ["switch", "--orphan", "unborn"]);

      const sweep = await freshSweep().sweepTerminalWorkspaces();
      const row = await workspaceStatus(seeded.executionWorkspaceId);

      expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, skippedRemoteCheckFailed: 1 });
      expect(row?.status).toBe("active");
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    }, 20_000);

    it("archives an isolated no-PR workspace with only untracked files as a record only", async () => {
      const seeded = await seedAncestryTerminalWorkspace();
      await publishWorktree(seeded.worktreePath);
      await fs.writeFile(path.join(seeded.worktreePath, "scratch.txt"), "untracked\n", "utf8");

      const sweep = await freshSweep().sweepTerminalWorkspaces();
      const row = await workspaceStatus(seeded.executionWorkspaceId);

      expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
      expect(row).toEqual({ status: "archived", cleanupReason: "issue_terminal | untracked files" });
      await expect(fs.readFile(path.join(seeded.worktreePath, "scratch.txt"), "utf8")).resolves.toBe("untracked\n");
    }, 20_000);

    it("archives a git_worktree row whose directory is not a repository instead of skipping it forever", async () => {
      const seeded = await seedTerminalWorkspace();
      // The worktree directory survives but is no longer a git repository.
      await fs.rm(path.join(seeded.worktreePath, ".git"), { recursive: true, force: true });
      const sweep = await freshSweep().sweepTerminalWorkspaces();
      expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
      expect(await workspaceStatus(seeded.executionWorkspaceId)).toEqual({
        status: "archived",
        cleanupReason: "issue_terminal | cwd is not a git repository",
      });
    }, 20_000);

    it("archives a non-git cwd and a missing cwd without calling git", async () => {
      const nonGit = await seedTerminalWorkspace();
      const plainDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-default-"));
      tempDirs.add(plainDir);
      await fs.writeFile(path.join(plainDir, "note.txt"), "keep\n", "utf8");
      await db.update(executionWorkspaces).set({
        cwd: plainDir,
        providerRef: plainDir,
        providerType: "local_fs",
      }).where(eq(executionWorkspaces.id, nonGit.executionWorkspaceId));
      const nonGitCalls = await gitCallsDuring(() => freshSweep().sweepTerminalWorkspaces());
      expect(nonGitCalls).toBe("");
      expect(await workspaceStatus(nonGit.executionWorkspaceId)).toEqual({
        status: "archived",
        cleanupReason: "issue_terminal | cwd is not a git repository",
      });
      await expect(fs.readFile(path.join(plainDir, "note.txt"), "utf8")).resolves.toBe("keep\n");

      const missing = await seedTerminalWorkspace({ mergedPr: true });
      const missingPath = path.join(os.tmpdir(), `paperclip-missing-${randomUUID()}`);
      await db.update(executionWorkspaces).set({
        cwd: missingPath,
        providerRef: missingPath,
      }).where(eq(executionWorkspaces.id, missing.executionWorkspaceId));
      const missingCalls = await gitCallsDuring(() => freshSweep().sweepTerminalWorkspaces());
      expect(missingCalls).toBe("");
      expect(await workspaceStatus(missing.executionWorkspaceId)).toEqual({
        status: "archived",
        cleanupReason: "issue_terminal | cwd does not exist",
      });
    }, 20_000);

    // The git subcommand of each logged argv, past any leading -C <dir> or -c <key=value>.
    function gitSubcommands(calls: string) {
      return calls.split("\n").filter(Boolean).map((line) => {
        const args = line.split(" ");
        let index = 0;
        while (args[index] === "-C" || args[index] === "-c") index += 2;
        return args[index];
      });
    }

    // The read-only inspection a dry run may spawn. A fetch or any write verb is not here.
    const READ_ONLY_GIT_SUBCOMMANDS = ["rev-parse", "status", "rev-list", "merge-base", "show-ref"];

    async function dryRunListing(options: { blockGit: boolean }) {
      const info = vi.spyOn(logger, "info");
      let sweep!: Awaited<ReturnType<ReturnType<typeof freshSweep>["sweepTerminalWorkspaces"]>>;
      const runDry = async () => {
        sweep = await executionWorkspaceService(db, { workspaceReaperCooldownDays: 0, dryRun: true })
          .sweepTerminalWorkspaces();
      };
      try {
        // Blocked, the shim fails every git call, so a non-empty log is a git call.
        // Otherwise it records each call and runs the real git.
        const gitCalls = await gitCallsDuring(runDry, { passThrough: !options.blockGit });
        const listed = info.mock.calls
          .filter(([, message]) => message === "terminal issue workspace reaper dry run")
          .map(([fields]) => fields as unknown as { executionWorkspaceId: string; action: string; reason: string });
        return { sweep, listed, gitCalls };
      } finally {
        info.mockRestore();
      }
    }

    it("dry run issues no git for shared, non-git, missing-cwd and inherited-cleanup rows and changes nothing", async () => {
      const shared = await seedTerminalWorkspace();
      await markShared(shared.executionWorkspaceId);
      const nonGit = await seedTerminalWorkspace();
      const plainDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-default-"));
      tempDirs.add(plainDir);
      await fs.writeFile(path.join(plainDir, "note.txt"), "keep\n", "utf8");
      await db.update(executionWorkspaces).set({ cwd: plainDir, providerRef: plainDir, providerType: "local_fs" })
        .where(eq(executionWorkspaces.id, nonGit.executionWorkspaceId));
      const missing = await seedTerminalWorkspace();
      const missingPath = path.join(os.tmpdir(), `paperclip-missing-${randomUUID()}`);
      await db.update(executionWorkspaces).set({ cwd: missingPath, providerRef: missingPath, providerType: "local_fs" })
        .where(eq(executionWorkspaces.id, missing.executionWorkspaceId));
      const merged = await seedTerminalWorkspace({ mergedPr: true });
      const stuck = await seedTerminalWorkspace({ mergedPr: true });
      await linkProjectRepo(stuck);
      await fs.rm(stuck.worktreePath, { recursive: true, force: true });
      await db.update(executionWorkspaces).set({
        status: "cleanup_failed",
        closedAt: new Date("2026-01-02T00:00:00Z"),
        cleanupReason: STUCK_GIT_SPAWN_ENOENT_CLEANUP_REASON,
      }).where(eq(executionWorkspaces.id, stuck.executionWorkspaceId));
      await db.update(executionWorkspaces).set({ updatedAt: new Date(Date.now() - 60_000) });

      const roots = [shared.repoRoot, shared.worktreePath, plainDir, merged.repoRoot, merged.worktreePath, stuck.repoRoot];
      const treesBefore = await Promise.all(roots.map((root) => snapshotTree(root)));
      const databaseBefore = await snapshotDatabase();

      const { sweep, listed, gitCalls } = await dryRunListing({ blockGit: true });

      expect(gitCalls).toBe("");
      expect(await snapshotDatabase()).toEqual(databaseBefore);
      expect(await Promise.all(roots.map((root) => snapshotTree(root)))).toEqual(treesBefore);
      expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, wouldArchive: 3 });
      const entryOf = (id: string) => listed.find((entry) => entry.executionWorkspaceId === id);
      expect(entryOf(shared.executionWorkspaceId)).toMatchObject({ action: "archive_record_only", reason: "issue_terminal | shared session record" });
      expect(entryOf(nonGit.executionWorkspaceId)).toMatchObject({ action: "archive_record_only", reason: "issue_terminal | cwd is not a git repository" });
      expect(entryOf(missing.executionWorkspaceId)).toMatchObject({ action: "archive_record_only", reason: "issue_terminal | cwd does not exist" });
      expect(entryOf(merged.executionWorkspaceId)).toMatchObject({ action: "not_previewed", reason: "inherited cleanup path" });
      expect(entryOf(stuck.executionWorkspaceId)).toMatchObject({ action: "not_previewed", reason: "inherited cleanup path" });
    }, 30_000);

    it("dry run lists record-only archives and kept rows, and live archives exactly those rows without file changes", async () => {
      const clean = await seedManagedCleanWorktree();
      const untracked = await seedAncestryTerminalWorkspace();
      const untrackedRepo = await publishWorktree(untracked.worktreePath);
      await fs.writeFile(path.join(untracked.worktreePath, "scratch.txt"), "untracked\n", "utf8");
      const dirty = await seedAncestryTerminalWorkspace();
      const dirtyRepo = await publishWorktree(dirty.worktreePath);
      await fs.writeFile(path.join(dirty.worktreePath, "README.md"), "tracked edit\n", "utf8");
      const shared = await seedTerminalWorkspace();
      await markShared(shared.executionWorkspaceId);
      const unpushed = await seedTerminalWorkspace();
      await db.update(executionWorkspaces).set({ updatedAt: new Date(Date.now() - 60_000) });

      const roots = [
        clean.repoRoot, clean.remotePath,
        untrackedRepo.repoRoot, untracked.worktreePath, untrackedRepo.remotePath,
        dirtyRepo.repoRoot, dirty.worktreePath, dirtyRepo.remotePath,
        shared.repoRoot, shared.worktreePath,
        unpushed.repoRoot, unpushed.worktreePath,
      ];
      const treesBefore = await Promise.all(roots.map((root) => snapshotTree(root)));
      const databaseBefore = await snapshotDatabase();

      const { sweep: dry, listed, gitCalls } = await dryRunListing({ blockGit: false });

      // Classifying no-PR rows spawns read-only git inspection, and nothing else.
      expect(gitSubcommands(gitCalls).length).toBeGreaterThan(0);
      expect(gitSubcommands(gitCalls).filter((subcommand) => !READ_ONLY_GIT_SUBCOMMANDS.includes(subcommand))).toEqual([]);
      expect(await snapshotDatabase()).toEqual(databaseBefore);
      expect(await Promise.all(roots.map((root) => snapshotTree(root)))).toEqual(treesBefore);
      expect(dry).toMatchObject({ archived: 0, cleanupFailed: 0, wouldArchive: 3 });
      expect(listed).toHaveLength(dry.checked);
      const entryOf = (id: string) => listed.find((entry) => entry.executionWorkspaceId === id);
      expect(entryOf(clean.executionWorkspaceId)).toMatchObject({ action: "archive_record_only", reason: "issue_terminal | terminal, clean, nothing unique" });
      expect(entryOf(untracked.executionWorkspaceId)).toMatchObject({ action: "archive_record_only", reason: "issue_terminal | untracked files" });
      expect(entryOf(shared.executionWorkspaceId)).toMatchObject({ action: "archive_record_only", reason: "issue_terminal | shared session record" });
      expect(entryOf(dirty.executionWorkspaceId)).toMatchObject({ action: "keep", reason: "tracked modifications" });
      expect(entryOf(unpushed.executionWorkspaceId)).toMatchObject({ action: "keep", reason: "commits missing from the remote" });

      const live = await freshSweep().sweepTerminalWorkspaces();
      expect(live).toMatchObject({ archived: dry.wouldArchive, cleanupFailed: 0 });
      const rows = await db
        .select({ id: executionWorkspaces.id, status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
        .from(executionWorkspaces)
        .where(inArray(executionWorkspaces.id, listed.map((entry) => entry.executionWorkspaceId)));
      for (const entry of listed) {
        const row = rows.find((candidate) => candidate.id === entry.executionWorkspaceId);
        const expectedStatus = entry.action === "archive_record_only" ? "archived" : "active";
        expect({ id: entry.executionWorkspaceId, status: row?.status }).toEqual({
          id: entry.executionWorkspaceId,
          status: expectedStatus,
        });
        if (entry.action === "archive_record_only") {
          expect(row?.cleanupReason).toBe(entry.reason);
        }
      }
      expect(await Promise.all(roots.map((root) => snapshotTree(root)))).toEqual(treesBefore);
    }, 60_000);

    it("dry run never fetches for a missing recorded branch and keeps that row as not previewed", async () => {
      // A clean pushed worktree whose recorded branch was deleted, with the
      // remote's main ahead of the stale local tracking ref. The live
      // inspection would fetch the default branch here.
      const seeded = await seedAncestryTerminalWorkspace();
      const published = await publishWorktree(seeded.worktreePath);
      await runGit(seeded.worktreePath, ["switch", "-c", "replacement"]);
      await runGit(published.repoRoot, ["branch", "-D", published.branchName]);
      const staleMain = await readGit(published.repoRoot, ["rev-parse", "refs/remotes/origin/main"]);
      await runGit(published.repoRoot, ["commit", "--allow-empty", "-m", "Advance main"]);
      await runGit(published.repoRoot, ["push", "origin", "main"]);
      await runGit(published.repoRoot, ["update-ref", "refs/remotes/origin/main", staleMain!]);
      await db.update(executionWorkspaces).set({ updatedAt: new Date(Date.now() - 60_000) });
      const roots = [published.repoRoot, seeded.worktreePath, published.remotePath];
      const treesBefore = await Promise.all(roots.map((root) => snapshotTree(root)));
      const databaseBefore = await snapshotDatabase();

      const { sweep: dry, listed, gitCalls } = await dryRunListing({ blockGit: false });

      expect(gitSubcommands(gitCalls).length).toBeGreaterThan(0);
      expect(gitSubcommands(gitCalls).filter((subcommand) => !READ_ONLY_GIT_SUBCOMMANDS.includes(subcommand))).toEqual([]);
      expect(await Promise.all(roots.map((root) => snapshotTree(root)))).toEqual(treesBefore);
      expect(await snapshotDatabase()).toEqual(databaseBefore);
      expect(dry).toMatchObject({ wouldArchive: 0 });
      expect(listed).toEqual([expect.objectContaining({
        executionWorkspaceId: seeded.executionWorkspaceId,
        action: "keep",
        reason: "not previewed: the recorded branch is missing. The live sweep first fetches the default branch, which updates remote-tracking refs, their reflog and FETCH_HEAD but no work-tree file, and then archives the row as a record only when no commit is missing from the remote",
      })]);

      // A missing recorded branch remains record-only; files are preserved.
      const worktreeBefore = await snapshotTree(seeded.worktreePath);
      const live = await freshSweep().sweepTerminalWorkspaces();
      const row = await workspaceStatus(seeded.executionWorkspaceId);
      expect(live).toMatchObject({ archived: 1, cleanupFailed: 0 });
      expect(row).toEqual({ status: "archived", cleanupReason: "issue_terminal | terminal, clean, nothing unique" });
      expect(await readGit(published.repoRoot, ["rev-parse", "refs/remotes/origin/main"]))
        .toBe(await readGit(published.repoRoot, ["rev-parse", "refs/heads/main"]));
      expect(await readGit(published.repoRoot, ["rev-parse", "refs/remotes/origin/main"])).not.toBe(staleMain);
      expect(await snapshotTree(seeded.worktreePath)).toEqual(worktreeBefore);
    }, 30_000);

    it("dry run leaves a stuck ENOENT row and a stale reopen-pending row untouched", async () => {
      const stuck = await seedTerminalWorkspace({ mergedPr: true });
      await linkProjectRepo(stuck);
      await fs.rm(stuck.worktreePath, { recursive: true, force: true });
      await db
        .update(executionWorkspaces)
        .set({
          status: "cleanup_failed",
          closedAt: new Date("2026-01-02T00:00:00Z"),
          cleanupEligibleAt: new Date("2026-01-02T00:00:00Z"),
          cleanupReason: STUCK_GIT_SPAWN_ENOENT_CLEANUP_REASON,
          metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 3 },
        })
        .where(eq(executionWorkspaces.id, stuck.executionWorkspaceId));
      const stale = await seedTerminalWorkspace({ mergedPr: true });
      await db
        .update(executionWorkspaces)
        .set({
          status: "active",
          closedAt: null,
          cleanupReason: null,
          cleanupEligibleAt: null,
          metadata: {
            createdByRuntime: true,
            [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
            [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
            [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          },
        })
        .where(eq(executionWorkspaces.id, stale.executionWorkspaceId));
      // Age every row so a host clock step cannot put one past the sweep's frozen scan boundary.
      await db.update(executionWorkspaces).set({ updatedAt: new Date(Date.now() - 60_000) });
      const databaseBefore = await snapshotDatabase();

      const info = vi.spyOn(logger, "info");
      let sweep!: Awaited<ReturnType<ReturnType<typeof freshSweep>["sweepTerminalWorkspaces"]>>;
      let listed: Record<string, unknown>[] = [];
      try {
        sweep = await executionWorkspaceService(db, {
          workspaceReaperCooldownDays: 0,
          dryRun: true,
        }).sweepTerminalWorkspaces();
        listed = info.mock.calls
          .filter(([, message]) => message === "terminal issue workspace reaper dry run")
          .map(([fields]) => fields as unknown as Record<string, unknown>);
      } finally {
        info.mockRestore();
      }

      expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, clearedStaleReopenPending: 0, wouldArchive: 0 });
      // The reason is the one the live retry stores.
      expect(listed.find((entry) => entry.executionWorkspaceId === stuck.executionWorkspaceId)).toMatchObject({
        action: "not_previewed",
        reason: "inherited cleanup path",
      });
      expect(listed.find((entry) => entry.executionWorkspaceId === stale.executionWorkspaceId)).toMatchObject({
        action: "clear_reopen_pending",
        reason: "reopen-pending flag outlived its grace period",
      });
      expect(await snapshotDatabase()).toEqual(databaseBefore);
      expect(await readGit(stuck.repoRoot, ["worktree", "list", "--porcelain"])).toContain(stuck.worktreePath);
      await expect(fs.access(stale.worktreePath)).resolves.toBeUndefined();
    }, 20_000);

    it("warns when a run that names a record-only archived workspace lands in a different checkout", async () => {
      // A pushed custom branch (PAP-16015-delivery) whose delivered.txt is not on main.
      const seeded = await seedTerminalWorkspace();
      const published = await publishWorktree(seeded.worktreePath);
      await linkProjectRepo({ ...seeded, repoRoot: published.repoRoot });
      const projectPolicy = {
        enabled: true,
        defaultMode: "isolated_workspace",
        allowIssueOverride: true,
        workspaceStrategy: { type: "git_worktree", baseRef: "main", branchTemplate: "{{issue.identifier}}" },
      } as const;
      await db.update(projects).set({ executionWorkspacePolicy: projectPolicy })
        .where(eq(projects.id, seeded.projectId));
      await db.update(issues).set({ executionWorkspacePreference: "reuse_existing" })
        .where(eq(issues.id, seeded.sourceIssueId));
      await db.update(executionWorkspaces).set({ updatedAt: new Date(Date.now() - 60_000) });

      await freshSweep().sweepTerminalWorkspaces();
      expect(await workspaceStatus(seeded.executionWorkspaceId)).toEqual({
        status: "archived",
        cleanupReason: "issue_terminal | terminal, clean, nothing unique",
      });

      const [projectWorkspace] = await db.select({ id: projectWorkspaces.id }).from(projectWorkspaces)
        .where(eq(projectWorkspaces.projectId, seeded.projectId));
      const agentId = randomUUID();
      const runId = randomUUID();
      await db.insert(agents).values({
        id: agentId,
        companyId: seeded.companyId,
        name: "Coder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      await db.insert(heartbeatRuns).values({ id: runId, companyId: seeded.companyId, agentId, status: "queued" });
      await db.update(issues).set({ status: "in_progress", projectWorkspaceId: projectWorkspace!.id })
        .where(eq(issues.id, seeded.sourceIssueId));
      const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.sourceIssueId));
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
      const savedSession = { cwd: seeded.worktreePath };

      const { provisionIssueExecutionWorkspace } = await import("../services/execution-workspace-provisioning.ts");
      const provisioned = await provisionIssueExecutionWorkspace({
        db,
        run: run!,
        agent: agent!,
        issueId: issue!.id,
        issueRef: {
          id: issue!.id,
          identifier: issue!.identifier,
          title: issue!.title,
          status: issue!.status,
          priority: issue!.priority,
          workMode: issue!.workMode,
          description: null,
          projectId: issue!.projectId,
          projectWorkspaceId: issue!.projectWorkspaceId,
          executionWorkspaceId: issue!.executionWorkspaceId,
          executionWorkspacePreference: issue!.executionWorkspacePreference,
        },
        requestedExecutionWorkspaceIdOverride: seeded.executionWorkspaceId,
        runId,
        previousSessionParams: savedSession,
        effectiveExecutionWorkspaceMode: "isolated_workspace",
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} } as never,
        isolatedWorkspacesEnabled: true,
        selectedEnvironmentId: null,
        selectedEnvironmentForConfig: null,
        localEnvironment: {
          id: "local-env",
          name: "Local",
          description: null,
          driver: "local",
          status: "active",
          config: {},
          envVars: {},
          metadata: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        } as never,
        environmentSelectionSource: "local",
        configSnapshot: null,
        secretManifest: [],
        projectExecutionWorkspacePolicy: projectPolicy,
        issueExecutionWorkspaceSettings: { mode: "isolated_workspace" },
        executionProjectId: seeded.projectId,
        resolvedInstanceSettings: {
          experimental: { enableWorkspaceBranchReconcileForward: false, enableWorkspaceDirtyQuarantineRepair: false },
        },
        mergedConfig: {},
        executionPolicy: { executionMode: "standard" },
        context: { issueId: issue!.id, taskId: issue!.id, wakeReason: "issue_assigned" },
        resolveWorkspace: async () => ({
          cwd: published.repoRoot,
          source: "project_primary",
          projectId: seeded.projectId,
          workspaceId: projectWorkspace!.id,
          repoUrl: null,
          repoRef: null,
          workspaceHints: [],
          warnings: [],
          baseCwdFallback: false,
          materializationFailures: [],
          additionalWorkspaces: [],
          referencedProjectFailures: [],
        }),
        resolveSessionConfig: async () => ({
          previousSessionParams: savedSession,
          resetTaskSession: false,
          sessionResetReason: null,
          sessionConfigFreshness: { reset: false, reasons: [], changedCategories: [] } as never,
          sessionConfigMetadata: {} as never,
        }),
        runLifecycle: { onExecutionWorkspaceOccupied: async () => undefined },
      });

      if (provisioned.kind !== "provisioned") throw new Error("expected a provisioned workspace");
      const realizedCwd = provisioned.executionWorkspace.cwd;
      expect(path.resolve(realizedCwd)).not.toBe(path.resolve(seeded.worktreePath));
      await expect(fs.access(path.join(realizedCwd, "delivered.txt"))).rejects.toThrow();
      expect(provisioned.executionWorkspace.warnings).toEqual(expect.arrayContaining([
        `Execution workspace ${seeded.executionWorkspaceId} is archived, but its checkout is still on disk at "${seeded.worktreePath}" (recorded branch PAP-16015-delivery). This run uses a different checkout at "${realizedCwd}", so work in the archived checkout is not here. Reopen the archived workspace to continue in it.`,
      ]));
      await expect(fs.readFile(path.join(seeded.worktreePath, "delivered.txt"), "utf8")).resolves.toBe("delivered\n");
    }, 60_000);

    it("puts a counter per skip reason on the terminal reaper skip log line", async () => {
      await seedTerminalWorkspace();
      const sweep = await freshSweep().sweepTerminalWorkspaces();
      expect(sweep).toMatchObject({
        skippedUnpushed: 1,
        skippedRemoteCheckFailed: 0,
        skippedNoRepoRoot: 0,
      });
      const line = formatTerminalWorkspaceReaperSkipLogLine(sweep);
      for (const counter of [
        "skippedActiveRun=0",
        "skippedNonTerminalTree=0",
        "skippedUndelivered=1",
        "skippedUnpushed=1",
        "skippedRemoteCheckFailed=0",
        "skippedNoRepoRoot=0",
        "skippedTrackedDirty=0",
        "skippedGitUnverified=0",
        "skippedRace=0",
        "skippedReopened=0",
        "skippedCooldown=0",
      ]) {
        expect(line).toEqual(expect.stringContaining(counter));
      }
    }, 20_000);
  });

  describe("terminal cleanup when the recorded branch differs from the checked-out branch", () => {
    // The row records the delivery (PR) branch while the worktree is on the
    // branch the runtime created at `git worktree add -b`, or on a detached HEAD
    // after a squash merge. The recorded branch does not exist as a local ref.
    const RECORDED_BRANCH = "fm/recorded-delivery-branch";
    const CHANGED_REASON = "Refusing terminal workspace cleanup because the git worktree changed after delivery was verified";

    async function seedBranchIdentityWorkspace(options: {
      landing: "ancestor" | "squash";
      prHeadSha?: "head" | "other";
    }) {
      const seeded = await seedTerminalWorkspace({ publish: true });
      if (options.landing === "ancestor") {
        await runGit(seeded.repoRoot, ["merge", "--ff-only", "PAP-16015-delivery"]);
      } else {
        await runGit(seeded.repoRoot, ["merge", "--squash", "PAP-16015-delivery"]);
        await runGit(seeded.repoRoot, ["commit", "-m", "Squash-merged delivery"]);
        await runGit(seeded.worktreePath, ["checkout", "--detach"]);
        await runGit(seeded.repoRoot, ["branch", "-D", "PAP-16015-delivery"]);
      }
      const prHeadSha = options.prHeadSha === "head"
        ? seeded.headSha
        : options.prHeadSha === "other"
          ? "1111111111111111111111111111111111111111"
          : undefined;
      await db.insert(issueWorkProducts).values({
        companyId: seeded.companyId,
        issueId: seeded.sourceIssueId,
        executionWorkspaceId: seeded.executionWorkspaceId,
        type: "pull_request",
        provider: "github",
        title: "Delivered PR",
        url: "https://github.com/paperclipai/paperclip/pull/10623",
        status: "merged",
        metadata: { mergedAt: "2026-01-01T00:00:00Z", ...(prHeadSha ? { headSha: prHeadSha } : {}) },
      });
      await db.update(executionWorkspaces)
        .set({ branchName: RECORDED_BRANCH })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      return seeded;
    }

    function serviceWithHook(hook: () => Promise<void>) {
      return executionWorkspaceService(db, { workspaceReaperCooldownDays: 0, beforeTerminalWorkspaceCleanup: hook });
    }

    async function readRow(executionWorkspaceId: string) {
      const [workspace] = await db
        .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, executionWorkspaceId));
      return workspace;
    }

    async function expectCleanedUp(seeded: { executionWorkspaceId: string; worktreePath: string }, sweep: unknown) {
      expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
      expect(await readRow(seeded.executionWorkspaceId)).toMatchObject({ status: "archived" });
      await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
    }

    async function expectRefused(
      seeded: { executionWorkspaceId: string; worktreePath: string },
      sweep: unknown,
      reason = CHANGED_REASON,
    ) {
      expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 1 });
      expect(await readRow(seeded.executionWorkspaceId)).toMatchObject({
        status: "cleanup_failed",
        cleanupReason: `issue_terminal | ${reason}`,
      });
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    }

    it("cleans up when the recorded branch is gone and HEAD is an ancestor of the base ref", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "ancestor" });
      await expectCleanedUp(seeded, await svc.sweepTerminalWorkspaces());
    }, 20_000);

    it("cleans up a detached squash-merged HEAD that equals the merged PR head", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "squash", prHeadSha: "head" });
      expect(await readGit(seeded.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => null)).toBeNull();
      await expect(runGit(seeded.worktreePath, ["merge-base", "--is-ancestor", "HEAD", "main"])).rejects.toThrow();
      await expectCleanedUp(seeded, await svc.sweepTerminalWorkspaces());
    }, 20_000);

    it("retries a stranded cleanup_failed row once the squash-merged HEAD is proven landed", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "squash", prHeadSha: "head" });
      await db.update(executionWorkspaces)
        .set({
          status: "cleanup_failed",
          closedAt: new Date("2026-01-02T00:00:00Z"),
          updatedAt: new Date("2026-01-02T00:00:00Z"),
          cleanupReason: `issue_terminal | ${CHANGED_REASON}`,
        })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      await expectCleanedUp(seeded, await svc.sweepTerminalWorkspaces());
    }, 20_000);

    it("refuses when the recorded branch still exists as a local ref", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "ancestor" });
      await runGit(seeded.repoRoot, ["branch", RECORDED_BRANCH, "main"]);
      await expectRefused(seeded, await svc.sweepTerminalWorkspaces());
    }, 20_000);

    it("refuses when HEAD is neither an ancestor of the base ref nor a merged PR head", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "squash" });
      await expectRefused(seeded, await svc.sweepTerminalWorkspaces());
    }, 20_000);

    it("refuses when the merged PR head differs from HEAD", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "squash", prHeadSha: "other" });
      await expectRefused(seeded, await svc.sweepTerminalWorkspaces());
    }, 20_000);

    it("refuses when only an unmerged PR records HEAD as its head", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "squash" });
      await db.insert(issueWorkProducts).values({
        companyId: seeded.companyId,
        issueId: seeded.sourceIssueId,
        executionWorkspaceId: seeded.executionWorkspaceId,
        type: "pull_request",
        provider: "github",
        title: "Unmerged PR",
        url: "https://github.com/paperclipai/paperclip/pull/10624",
        status: "ready_for_review",
        metadata: { headSha: seeded.headSha },
      });
      await expectRefused(seeded, await svc.sweepTerminalWorkspaces());
    }, 20_000);

    it("refuses when whether HEAD is landed cannot be determined", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "ancestor" });
      await db.update(executionWorkspaces)
        .set({ baseRef: "refs/heads/missing-base" })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      await expectRefused(seeded, await svc.sweepTerminalWorkspaces());
    }, 20_000);

    it("refuses when a tracked file changes after delivery was assessed", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "ancestor" });
      const sweep = await serviceWithHook(async () => {
        await fs.writeFile(path.join(seeded.worktreePath, "delivered.txt"), "changed\n", "utf8");
      }).sweepTerminalWorkspaces();
      await expectRefused(seeded, sweep);
      await expect(fs.readFile(path.join(seeded.worktreePath, "delivered.txt"), "utf8")).resolves.toBe("changed\n");
    }, 20_000);

    it("refuses when an untracked file appears after delivery was assessed", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "ancestor" });
      const sweep = await serviceWithHook(async () => {
        await fs.writeFile(path.join(seeded.worktreePath, "late-work.txt"), "not delivered\n", "utf8");
      }).sweepTerminalWorkspaces();
      await expectRefused(seeded, sweep);
      await expect(fs.readFile(path.join(seeded.worktreePath, "late-work.txt"), "utf8")).resolves.toBe("not delivered\n");
    }, 20_000);

    it("refuses when HEAD is on no remote", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "ancestor" });
      const sweep = await serviceWithHook(async () => {
        // HEAD stays an ancestor of the local base ref, but no remote-tracking
        // ref holds it any more.
        const remoteRefs = await readGit(seeded.repoRoot, ["for-each-ref", "--format=%(refname)", "refs/remotes"]);
        for (const ref of (remoteRefs ?? "").split("\n").filter(Boolean)) {
          await runGit(seeded.repoRoot, ["update-ref", "-d", ref]);
        }
      }).sweepTerminalWorkspaces();
      await expectRefused(seeded, sweep);
    }, 20_000);

    it("refuses when HEAD moves after delivery was assessed", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "ancestor" });
      // A twin commit with the same tree is landed and on the remote, so moving
      // HEAD to it leaves only the HEAD check to differ. The cleanup holds the
      // index and HEAD locks, so the racing writer edits HEAD directly.
      const twin = await readGit(seeded.repoRoot, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Twin"]);
      if (!twin) throw new Error("twin commit was not created");
      await runGit(seeded.repoRoot, ["merge", "--ff-only", twin]);
      await runGit(seeded.repoRoot, ["push", "origin", "main"]);
      const gitDir = await readGit(seeded.worktreePath, ["rev-parse", "--absolute-git-dir"]);
      if (!gitDir) throw new Error("worktree has no git dir");
      const sweep = await serviceWithHook(async () => {
        await fs.writeFile(path.join(gitDir, "HEAD"), `${twin}\n`, "utf8");
      }).sweepTerminalWorkspaces();
      await expectRefused(seeded, sweep);
      await expect(readGit(seeded.worktreePath, ["rev-parse", "HEAD"])).resolves.toBe(twin);
    }, 20_000);

    it("refuses when git status cannot be verified", async () => {
      const seeded = await seedBranchIdentityWorkspace({ landing: "ancestor" });
      const originalRun = workspaceGitOperationScheduler.run.bind(workspaceGitOperationScheduler);
      let statusScanCount = 0;
      const statusSpy = vi.spyOn(workspaceGitOperationScheduler, "run")
        .mockImplementation(async (input) => {
          statusScanCount += 1;
          if (statusScanCount > 1) throw new Error("scan timed out");
          return originalRun(input);
        });
      try {
        await expectRefused(
          seeded,
          await svc.sweepTerminalWorkspaces(),
          "Refusing terminal workspace cleanup because the git status could not be verified",
        );
      } finally {
        statusSpy.mockRestore();
      }
    }, 20_000);
  });
});

describeEmbeddedPostgres("detachIssuesFromClosedExecutionWorkspace", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-shared-workspace-detach-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const sharedWorkspaceId = randomUUID();
    const otherWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
    });
    for (const [id, name] of [[sharedWorkspaceId, "Shared workspace"], [otherWorkspaceId, "Other workspace"]] as const) {
      await db.insert(executionWorkspaces).values({
        id,
        companyId,
        projectId,
        projectWorkspaceId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name,
        status: "active",
        providerType: "project_primary",
      });
    }

    return { companyId, projectId, projectWorkspaceId, sharedWorkspaceId, otherWorkspaceId };
  }

  async function seedIssue(
    seeded: {
      companyId: string;
      projectId: string;
      projectWorkspaceId: string;
    },
    input: {
      issueNumber: number;
      executionWorkspaceId: string;
      executionWorkspacePreference: string | null;
      status?: "todo" | "done" | "in_progress";
      checkoutRunId?: string;
    },
  ) {
    const id = randomUUID();
    await db.insert(issues).values({
      id,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      projectWorkspaceId: seeded.projectWorkspaceId,
      title: `Issue ${input.issueNumber}`,
      status: input.status ?? "todo",
      priority: "medium",
      issueNumber: input.issueNumber,
      identifier: `T-${input.issueNumber}`,
      executionWorkspaceId: input.executionWorkspaceId,
      executionWorkspacePreference: input.executionWorkspacePreference,
      checkoutRunId: input.checkoutRunId,
    });
    return id;
  }

  async function archiveWorkspace(id: string) {
    await db.update(executionWorkspaces).set({
      status: "archived",
      closedAt: new Date(),
    }).where(eq(executionWorkspaces.id, id));
  }

  async function seedLiveRun(companyId: string, input?: { issueId?: string; status?: "queued" | "running" }) {
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: input?.status ?? "running",
      issueId: input?.issueId,
    });
    return runId;
  }

  async function readIssue(id: string) {
    const [row] = await db
      .select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      })
      .from(issues)
      .where(eq(issues.id, id));
    return row;
  }

  it("clears the reuse preference alongside the id so no unrealizable pair is left behind", async () => {
    const seeded = await seed();
    const issueId = await seedIssue(seeded, {
      issueNumber: 1,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    await archiveWorkspace(seeded.sharedWorkspaceId);

    await detachIssuesFromClosedExecutionWorkspace(db, {
      companyId: seeded.companyId,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      detachOpenIssues: true,
    });

    expect(await readIssue(issueId)).toEqual({
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
    });
  });

  it("preserves mode preferences that stay meaningful without a workspace id", async () => {
    const seeded = await seed();
    const issueId = await seedIssue(seeded, {
      issueNumber: 2,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "isolated_workspace",
    });
    await archiveWorkspace(seeded.sharedWorkspaceId);

    await detachIssuesFromClosedExecutionWorkspace(db, {
      companyId: seeded.companyId,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      detachOpenIssues: true,
    });

    expect(await readIssue(issueId)).toEqual({
      executionWorkspaceId: null,
      executionWorkspacePreference: "isolated_workspace",
    });
  });

  it("leaves issues bound to other execution workspaces untouched", async () => {
    const seeded = await seed();
    const issueId = await seedIssue(seeded, {
      issueNumber: 3,
      executionWorkspaceId: seeded.otherWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });

    await detachIssuesFromClosedExecutionWorkspace(db, {
      companyId: seeded.companyId,
      executionWorkspaceId: seeded.sharedWorkspaceId,
    });

    expect(await readIssue(issueId)).toEqual({
      executionWorkspaceId: seeded.otherWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
  });

  it("does not detach a card when the workspace is still active", async () => {
    const seeded = await seed();
    const issueId = await seedIssue(seeded, {
      issueNumber: 4,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      status: "done",
    });

    await detachIssuesFromClosedExecutionWorkspace(db, {
      companyId: seeded.companyId,
      executionWorkspaceId: seeded.sharedWorkspaceId,
    });

    expect(await readIssue(issueId)).toEqual({
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
  });

  it("does not detach a non-terminal card that still needs a closed workspace", async () => {
    const seeded = await seed();
    await archiveWorkspace(seeded.sharedWorkspaceId);
    const issueId = await seedIssue(seeded, {
      issueNumber: 5,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      status: "in_progress",
    });

    await detachIssuesFromClosedExecutionWorkspace(db, {
      companyId: seeded.companyId,
      executionWorkspaceId: seeded.sharedWorkspaceId,
    });

    expect(await readIssue(issueId)).toEqual({
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
  });

  it("does not detach a card whose run is live", async () => {
    const seeded = await seed();
    await archiveWorkspace(seeded.sharedWorkspaceId);
    const runId = await seedLiveRun(seeded.companyId);
    const issueId = await seedIssue(seeded, {
      issueNumber: 6,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      status: "done",
      checkoutRunId: runId,
    });

    await detachIssuesFromClosedExecutionWorkspace(db, {
      companyId: seeded.companyId,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      detachOpenIssues: true,
    });

    expect(await readIssue(issueId)).toEqual({
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
  });

  it("preserves a sibling whose queued run is not stamped on the issue during recovery", async () => {
    const seeded = await seed();
    await archiveWorkspace(seeded.sharedWorkspaceId);
    const recoveringIssueId = await seedIssue(seeded, {
      issueNumber: 10,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      status: "in_progress",
    });
    const siblingIssueId = await seedIssue(seeded, {
      issueNumber: 11,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      status: "in_progress",
    });
    await seedLiveRun(seeded.companyId, { issueId: siblingIssueId, status: "queued" });

    await detachIssuesFromClosedExecutionWorkspace(db, {
      companyId: seeded.companyId,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      detachOpenIssues: true,
      recoveringIssueId,
    });

    expect(await readIssue(recoveringIssueId)).toEqual({
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
    });
    expect(await readIssue(siblingIssueId)).toEqual({
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
  });

  it("detaches a finished card from a closed workspace and records the detachment", async () => {
    const seeded = await seed();
    await archiveWorkspace(seeded.sharedWorkspaceId);
    const issueId = await seedIssue(seeded, {
      issueNumber: 7,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      status: "done",
    });

    await detachIssuesFromClosedExecutionWorkspace(db, {
      companyId: seeded.companyId,
      executionWorkspaceId: seeded.sharedWorkspaceId,
    });

    expect(await readIssue(issueId)).toEqual({
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
    });
    const [activity] = await db.select({
      action: activityLog.action,
      entityId: activityLog.entityId,
      details: activityLog.details,
    }).from(activityLog).where(eq(activityLog.entityId, issueId));
    expect(activity).toMatchObject({
      action: "issue.execution_workspace_detached",
      entityId: issueId,
      details: expect.objectContaining({
        executionWorkspaceId: seeded.sharedWorkspaceId,
      }),
    });
  });

  it("clears only the recovering issue when a sibling run is still live", async () => {
    const seeded = await seed();
    await archiveWorkspace(seeded.sharedWorkspaceId);
    const recoveringRunId = await seedLiveRun(seeded.companyId);
    const siblingRunId = await seedLiveRun(seeded.companyId);
    const recoveringIssueId = await seedIssue(seeded, {
      issueNumber: 8,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      status: "in_progress",
      checkoutRunId: recoveringRunId,
    });
    const siblingIssueId = await seedIssue(seeded, {
      issueNumber: 9,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      status: "in_progress",
      checkoutRunId: siblingRunId,
    });

    await detachIssuesFromClosedExecutionWorkspace(db, {
      companyId: seeded.companyId,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      detachOpenIssues: true,
      recoveringIssueId: recoveringIssueId,
    });

    expect(await readIssue(recoveringIssueId)).toEqual({
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
    });
    expect(await readIssue(siblingIssueId)).toEqual({
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
  });

  it.each([
    ["execution run id", "execution"],
    ["native issue id", "native"],
    ["JSON issue id", "issueJson"],
    ["JSON task id", "taskJson"],
  ] as const)("keeps a card bound through the %s association only", async (_label, link) => {
    const seeded = await seed();
    await archiveWorkspace(seeded.sharedWorkspaceId);
    const issueId = await seedIssue(seeded, {
      issueNumber: 11,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      status: "in_progress",
    });
    const finishedId = await seedIssue(seeded, {
      issueNumber: 12,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      status: "done",
    });
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId: seeded.companyId,
      name: "Exclusive runner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: seeded.companyId,
      agentId,
      status: "running",
      nativeIssueId: link === "native" ? issueId : null,
      contextSnapshot: link === "issueJson"
        ? { issueId }
        : link === "taskJson"
          ? { taskId: issueId }
          : {},
    });
    if (link === "execution") {
      await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    } else {
      // The insert trigger copies native or JSON task identity into issue_id.
      // Clear that direct link so only the arm under test remains.
      await db.update(heartbeatRuns).set({ issueId: null }).where(eq(heartbeatRuns.id, runId));
    }
    const [run] = await db.select({
      issueId: heartbeatRuns.issueId,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const [boundIssue] = await db.select({
      checkoutRunId: issues.checkoutRunId,
      executionRunId: issues.executionRunId,
    }).from(issues).where(eq(issues.id, issueId));
    const snapshot = (run?.contextSnapshot ?? {}) as { issueId?: string; taskId?: string };
    expect(run?.issueId ?? null).toBeNull();
    expect(boundIssue?.checkoutRunId ?? null).toBeNull();
    expect(boundIssue?.executionRunId ?? null).toBe(link === "execution" ? runId : null);
    expect(run?.nativeIssueId ?? null).toBe(link === "native" ? issueId : null);
    expect(snapshot.issueId ?? null).toBe(link === "issueJson" ? issueId : null);
    expect(snapshot.taskId ?? null).toBe(link === "taskJson" ? issueId : null);

    await detachIssuesFromClosedExecutionWorkspace(db, {
      companyId: seeded.companyId,
      executionWorkspaceId: seeded.sharedWorkspaceId,
      detachOpenIssues: true,
    });

    expect(await readIssue(issueId)).toEqual({
      executionWorkspaceId: seeded.sharedWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    expect(await readIssue(finishedId)).toEqual({
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
    });
  });
});

// SUP-17621: a PATCH-driven re-provision closes the card's pinned vehicle, but
// the card is not necessarily its only user — a child can inherit the parent's
// workspace under `reuse_existing`, so one row can be pointed at by a whole
// subtree. Closing must detach every card bound to the vehicle, not only the one
// whose PATCH triggered the close, or the siblings keep a pointer at an archived
// row paired with an unrealizable `reuse_existing` — the half-state dispatch
// refuses with `inherited_workspace_reuse_unavailable`.
describeEmbeddedPostgres("closePinnedWorkspaceForReprovision detaches bound issues (SUP-17621)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-reprovision-detach-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agentApiKeys);
    await db.delete(boardApiKeys);
    await db.delete(agents);
    await db.delete(authUsers);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(input: { workspaceStatus?: string } = {}) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const workspaceId = randomUUID();
    const otherWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Reprovision project",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
    });
    for (const [id, name, status] of [
      [workspaceId, "Card vehicle", input.workspaceStatus ?? "active"],
      [otherWorkspaceId, "Unrelated vehicle", "active"],
    ] as const) {
      await db.insert(executionWorkspaces).values({
        id,
        companyId,
        projectId,
        projectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name,
        status,
        providerType: "git_worktree",
      });
    }

    return { companyId, projectId, projectWorkspaceId, workspaceId, otherWorkspaceId };
  }

  async function seedIssue(
    seeded: Awaited<ReturnType<typeof seed>>,
    input: {
      issueNumber: number;
      executionWorkspaceId: string;
      executionWorkspacePreference: string | null;
    },
  ) {
    const id = randomUUID();
    await db.insert(issues).values({
      id,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      projectWorkspaceId: seeded.projectWorkspaceId,
      title: `Issue ${input.issueNumber}`,
      status: "todo",
      priority: "medium",
      issueNumber: input.issueNumber,
      identifier: `T-${input.issueNumber}`,
      executionWorkspaceId: input.executionWorkspaceId,
      executionWorkspacePreference: input.executionWorkspacePreference,
    });
    return id;
  }

  async function readIssue(id: string) {
    const [row] = await db
      .select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      })
      .from(issues)
      .where(eq(issues.id, id));
    return row;
  }

  async function readWorkspace(id: string) {
    const [row] = await db
      .select({
        status: executionWorkspaces.status,
        cleanupReason: executionWorkspaces.cleanupReason,
        closedAt: executionWorkspaces.closedAt,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, id));
    return row;
  }

  it("archives the vehicle and detaches every issue bound to it, not only the triggering card", async () => {
    const seeded = await seed();
    const triggeringIssueId = await seedIssue(seeded, {
      issueNumber: 1,
      executionWorkspaceId: seeded.workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    const inheritedSiblingId = await seedIssue(seeded, {
      issueNumber: 2,
      executionWorkspaceId: seeded.workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    const unrelatedIssueId = await seedIssue(seeded, {
      issueNumber: 3,
      executionWorkspaceId: seeded.otherWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });

    const svc = executionWorkspaceService(db);
    const result = await svc.closePinnedWorkspaceForReprovision(seeded.workspaceId, {
      companyId: seeded.companyId,
    });

    expect(result.outcome).toBe("archived");
    expect(await readWorkspace(seeded.workspaceId)).toMatchObject({
      status: "archived",
      cleanupReason: "re-provisioned_by_patch",
    });
    // Before the fix only `triggeringIssueId` was detached by the route; the
    // inherited sibling kept `{ id: <archived>, preference: "reuse_existing" }`.
    expect(await readIssue(triggeringIssueId)).toEqual({
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
    });
    expect(await readIssue(inheritedSiblingId)).toEqual({
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
    });
    expect(await readIssue(unrelatedIssueId)).toEqual({
      executionWorkspaceId: seeded.otherWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
  });

  it("records one issue-side activity row per detached sibling", async () => {
    const seeded = await seed();
    const triggeringIssueId = await seedIssue(seeded, {
      issueNumber: 1,
      executionWorkspaceId: seeded.workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    const inheritedSiblingId = await seedIssue(seeded, {
      issueNumber: 2,
      executionWorkspaceId: seeded.workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });

    const svc = executionWorkspaceService(db);
    const result = await svc.closePinnedWorkspaceForReprovision(seeded.workspaceId, {
      companyId: seeded.companyId,
      actor: {
        actorType: "user",
        actorId: "reviewer-user",
      },
    });

    expect(result.outcome).toBe("archived");
    const rows = await db.select({
      entityId: activityLog.entityId,
      details: activityLog.details,
      actorType: activityLog.actorType,
      actorId: activityLog.actorId,
      createdAt: activityLog.createdAt,
    }).from(activityLog).where(and(
      eq(activityLog.companyId, seeded.companyId),
      eq(activityLog.action, "issue.execution_workspace_detached"),
    ));
    expect(rows.map((row) => row.entityId).sort()).toEqual(
      [triggeringIssueId, inheritedSiblingId].sort(),
    );
    const workspace = await readWorkspace(seeded.workspaceId);
    for (const row of rows) {
      expect(row).toMatchObject({
        actorType: "user",
        actorId: "reviewer-user",
      });
      expect(row.createdAt.getTime()).toBe(workspace.closedAt?.getTime());
      expect(row.details).toEqual({
        executionWorkspaceId: seeded.workspaceId,
        cleanupReason: "re-provisioned_by_patch",
        cause: "reprovision_close",
        reason: "closed_execution_workspace",
      });
    }
  });

  it("drains exactly the queued detach publications, unmodified", async () => {
    const seeded = await seed();
    const cardIds = [];
    for (const issueNumber of [1, 2]) {
      cardIds.push(await seedIssue(seeded, {
        issueNumber,
        executionWorkspaceId: seeded.workspaceId,
        executionWorkspacePreference: "reuse_existing",
      }));
    }
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
    });
    try {
      const svc = executionWorkspaceService(db);
      const queue: ActivityPublication[] = [];
      const result = await db.transaction(async (tx) => svc.closePinnedWorkspaceForReprovision(
        seeded.workspaceId,
        {
          companyId: seeded.companyId,
          actor: { actorType: "user", actorId: "marker-user" },
          postCommitPublications: queue,
        },
        tx,
      ));
      expect(result.outcome).toBe("archived");
      expect(queue).toHaveLength(2);
      expect(queue.map((publication) => publication.companyId)).toEqual(
        [seeded.companyId, seeded.companyId],
      );
      for (const publication of queue) {
        expect(publication.payload).toMatchObject({
          action: "issue.execution_workspace_detached",
          entityType: "issue",
          actorType: "user",
          actorId: "marker-user",
          details: {
            executionWorkspaceId: seeded.workspaceId,
            cleanupReason: "re-provisioned_by_patch",
            cause: "reprovision_close",
            reason: "closed_execution_workspace",
          },
        });
      }
      expect(
        queue.map((publication) => (publication.payload as Record<string, unknown>).entityId).sort(),
      ).toEqual([...cardIds].sort());

      for (const publication of queue) publishActivity(publication);
      expect(received).toEqual(queue.map((publication) => publication.payload));
    } finally {
      unsubscribe();
    }
  });

  it("archives the vehicle while a live-run card stays bound", async () => {
    const seeded = await seed();
    const issueId = await seedIssue(seeded, {
      issueNumber: 1,
      executionWorkspaceId: seeded.workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId: seeded.companyId,
      name: "Live runner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: seeded.companyId,
      agentId,
      issueId,
      status: "running",
    });

    const svc = executionWorkspaceService(db);
    const result = await svc.closePinnedWorkspaceForReprovision(seeded.workspaceId, {
      companyId: seeded.companyId,
    });

    expect(result.outcome).toBe("archived");
    expect(await readWorkspace(seeded.workspaceId)).toMatchObject({ status: "archived" });
    expect(await readIssue(issueId)).toEqual({
      executionWorkspaceId: seeded.workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
  });

  it("detaches bound issues when the vehicle was already terminal", async () => {
    const seeded = await seed({ workspaceStatus: "archived" });
    const archivedAt = new Date("2026-12-03T22:55:40.660Z");
    await db.update(executionWorkspaces).set({
      cleanupReason: "existing_archive_reason",
      closedAt: archivedAt,
    }).where(eq(executionWorkspaces.id, seeded.workspaceId));
    const issueId = await seedIssue(seeded, {
      issueNumber: 1,
      executionWorkspaceId: seeded.workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });

    const svc = executionWorkspaceService(db);
    const result = await svc.closePinnedWorkspaceForReprovision(seeded.workspaceId, {
      companyId: seeded.companyId,
    });

    expect(result.outcome).toBe("already_closed");
    expect(await readIssue(issueId)).toEqual({
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
    });
    const [activity] = await db.select({
      createdAt: activityLog.createdAt,
      details: activityLog.details,
    }).from(activityLog).where(and(
      eq(activityLog.entityId, issueId),
      eq(activityLog.action, "issue.execution_workspace_detached"),
    ));
    expect(activity?.createdAt).toEqual(archivedAt);
    expect(activity?.details).toEqual({
      executionWorkspaceId: seeded.workspaceId,
      cleanupReason: "existing_archive_reason",
      cause: "reprovision_close",
      reason: "closed_execution_workspace",
    });
  });

  it("persists the actor and run credential on the already_closed detach row and emits exactly one event", async () => {
    const seeded = await seed();
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId: seeded.companyId,
      name: "Attribution Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const issueId = await seedIssue(seeded, {
      issueNumber: 1,
      executionWorkspaceId: seeded.workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    const runCarrierId = randomUUID();
    await db.insert(issues).values({
      id: runCarrierId,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      projectWorkspaceId: seeded.projectWorkspaceId,
      title: "Run carrier",
      status: "todo",
      priority: "medium",
      issueNumber: 2,
      identifier: "T-2",
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: seeded.companyId,
      agentId,
      status: "running",
      issueId: runCarrierId,
    });
    const archivedAt = new Date("2026-12-04T05:00:00.000Z");
    await db.update(executionWorkspaces).set({
      status: "archived",
      closedAt: archivedAt,
      cleanupReason: "existing_archive_reason",
      updatedAt: archivedAt,
    }).where(eq(executionWorkspaces.id, seeded.workspaceId));

    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
    });
    try {
      const svc = executionWorkspaceService(db);
      const result = await svc.closePinnedWorkspaceForReprovision(seeded.workspaceId, {
        companyId: seeded.companyId,
        actor: { actorType: "agent", actorId: agentId, agentId, runId },
      });
      expect(result.outcome).toBe("already_closed");

      const rows = await db.select({
        entityId: activityLog.entityId,
        actorType: activityLog.actorType,
        actorId: activityLog.actorId,
        agentId: activityLog.agentId,
        runId: activityLog.runId,
        details: activityLog.details,
        createdAt: activityLog.createdAt,
      }).from(activityLog).where(and(
        eq(activityLog.entityId, issueId),
        eq(activityLog.action, "issue.execution_workspace_detached"),
      ));
      expect(rows.map((row) => ({ ...row, createdAt: row.createdAt.getTime() }))).toEqual([{
        entityId: issueId,
        actorType: "agent",
        actorId: agentId,
        agentId,
        runId,
        details: {
          executionWorkspaceId: seeded.workspaceId,
          cleanupReason: "existing_archive_reason",
          cause: "reprovision_close",
          reason: "closed_execution_workspace",
        },
        createdAt: archivedAt.getTime(),
      }]);

      const events = received.filter(
        (payload) => payload.action === "issue.execution_workspace_detached",
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        issueId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.execution_workspace_detached",
        entityType: "issue",
        entityId: issueId,
        agentId,
        runId,
        boardApiKeyId: null,
        responsibleUserId: null,
        details: rows[0]!.details,
      });
    } finally {
      unsubscribe();
    }
  });

  it("persists every attribution input on its own column across the detach and close paths", async () => {
    // Every actor and key field carries a distinct non-null value, so a
    // dropped, swapped, or misrouted field lands on the wrong column and
    // fails. The agent API key resolves the responsible user through its key
    // row; the board key stamps its own id; the run must exist for its id to
    // stamp without tripping the run foreign key.
    const seeded = await seed();
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId: seeded.companyId,
      name: "Attribution Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const keyResponsibleUserId = "credential-responsible";
    const agentKeyId = randomUUID();
    await db.insert(agentApiKeys).values({
      id: agentKeyId,
      agentId,
      companyId: seeded.companyId,
      name: "Attribution key",
      keyHash: `synthetic-hash-${agentKeyId}`,
      responsibleUserId: keyResponsibleUserId,
    });
    const boardUserId = `synthetic-user-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: boardUserId,
      name: "Synthetic User",
      email: `${boardUserId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const boardKeyId = randomUUID();
    await db.insert(boardApiKeys).values({
      id: boardKeyId,
      userId: boardUserId,
      companyId: seeded.companyId,
      name: "Synthetic board key",
      keyHash: `synthetic-hash-${boardKeyId}`,
    });
    const runCarrierId = randomUUID();
    await db.insert(issues).values({
      id: runCarrierId,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      projectWorkspaceId: seeded.projectWorkspaceId,
      title: "Run carrier",
      status: "todo",
      priority: "medium",
      issueNumber: 900,
      identifier: "T-900",
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: seeded.companyId,
      agentId,
      status: "running",
      issueId: runCarrierId,
    });
    const actorId = randomUUID();
    const fullActor = {
      actorType: "agent" as const,
      actorId,
      agentId,
      runId,
      agentApiKeyId: agentKeyId,
      boardApiKeyId: boardKeyId,
    };
    const keyOnlyActor = {
      actorType: "system" as const,
      actorId: "terminal-cleanup",
      agentId,
      runId,
      agentApiKeyId: agentKeyId,
      boardApiKeyId: boardKeyId,
    };

    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
    });
    try {
      const svc = executionWorkspaceService(db);
      const outcomes: Array<Record<string, unknown>> = [];
      const variants = [
        {
          name: "detach",
          archived: true,
          actor: fullActor,
          expectedDetails: {
            cleanupReason: "existing_archive_reason",
            cause: "reprovision_close",
          },
        },
        {
          name: "close",
          archived: false,
          actor: fullActor,
          expectedDetails: {
            cleanupReason: "re-provisioned_by_patch",
            cause: "reprovision_close",
          },
        },
        {
          name: "unattributed-detach",
          archived: true,
          actor: keyOnlyActor,
          expectedDetails: {
            cleanupReason: "existing_archive_reason",
            cause: "reprovision_close",
          },
        },
      ];
      let issueNumber = 100;
      for (const variant of variants) {
        issueNumber += 1;
        const workspaceId = randomUUID();
        await db.insert(executionWorkspaces).values({
          id: workspaceId,
          companyId: seeded.companyId,
          projectId: seeded.projectId,
          projectWorkspaceId: seeded.projectWorkspaceId,
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          name: `Attribution vehicle ${variant.name}`,
          status: variant.archived ? "archived" : "active",
          providerType: "git_worktree",
        });
        const issueId = await seedIssue(seeded, {
          issueNumber,
          executionWorkspaceId: workspaceId,
          executionWorkspacePreference: "reuse_existing",
        });
        const archivedAt = new Date("2026-12-04T05:00:00.000Z");
        if (variant.archived) {
          await db.update(executionWorkspaces).set({
            closedAt: archivedAt,
            cleanupReason: "existing_archive_reason",
            updatedAt: archivedAt,
          }).where(eq(executionWorkspaces.id, workspaceId));
          await detachIssuesFromClosedExecutionWorkspace(db, {
            companyId: seeded.companyId,
            executionWorkspaceId: workspaceId,
            detachOpenIssues: true,
            cleanupReason: "existing_archive_reason",
            cause: "reprovision_close",
            archivedAt,
            actor: variant.actor,
          });
        } else {
          const queue: ActivityPublication[] = [];
          const result = await svc.closePinnedWorkspaceForReprovision(workspaceId, {
            companyId: seeded.companyId,
            actor: variant.actor,
            postCommitPublications: queue,
          });
          expect(result.outcome).toBe("archived");
          for (const publication of queue) publishActivity(publication);
        }
        const [workspace] = await db.select({
          closedAt: executionWorkspaces.closedAt,
        }).from(executionWorkspaces).where(eq(executionWorkspaces.id, workspaceId));
        const [row] = await db.select({
          entityId: activityLog.entityId,
          actorType: activityLog.actorType,
          actorId: activityLog.actorId,
          agentId: activityLog.agentId,
          runId: activityLog.runId,
          boardApiKeyId: activityLog.boardApiKeyId,
          responsibleUserId: activityLog.responsibleUserId,
          details: activityLog.details,
          createdAt: activityLog.createdAt,
        }).from(activityLog).where(and(
          eq(activityLog.entityId, issueId),
          eq(activityLog.action, "issue.execution_workspace_detached"),
        ));
        outcomes.push({
          name: variant.name,
          workspaceId,
          issueId,
          actor: variant.actor,
          expectedDetails: variant.expectedDetails,
          expectedCreatedAt: (variant.archived ? archivedAt : workspace?.closedAt)?.getTime(),
          row: { ...row, createdAt: row?.createdAt.getTime() },
          events: received.filter(
            (payload) => payload.entityId === issueId
              && payload.action === "issue.execution_workspace_detached",
          ),
        });
      }
      // One assertion pins the whole table: each persisted column and each
      // published field equals the input that owns it, on every path.
      expect(outcomes.map((outcome) => {
        const typed = outcome as {
          name: string;
          workspaceId: string;
          issueId: string;
          actor: {
            actorType: string;
            actorId: string;
            agentId: string;
            runId: string;
            agentApiKeyId: string;
            boardApiKeyId: string;
          };
          expectedDetails: Record<string, unknown>;
          expectedCreatedAt: number | undefined;
          row: Record<string, unknown>;
          events: Array<Record<string, unknown>>;
        };
        const details = {
          executionWorkspaceId: typed.workspaceId,
          ...typed.expectedDetails,
          reason: "closed_execution_workspace",
        };
        return {
          name: typed.name,
          row: typed.row,
          events: typed.events,
          expectedRow: {
            entityId: typed.issueId,
            actorType: typed.actor.actorType,
            actorId: typed.actor.actorId,
            agentId,
            runId,
            boardApiKeyId: boardKeyId,
            responsibleUserId: keyResponsibleUserId,
            details,
            createdAt: typed.expectedCreatedAt,
          },
          expectedEvents: [{
            issueId: typed.issueId,
            actorType: typed.actor.actorType,
            actorId: typed.actor.actorId,
            action: "issue.execution_workspace_detached",
            entityType: "issue",
            entityId: typed.issueId,
            agentId,
            runId,
            boardApiKeyId: boardKeyId,
            responsibleUserId: keyResponsibleUserId,
            details,
          }],
        };
      }).map(({ name, row, events, expectedRow, expectedEvents }) => {
        expect(row, name).toEqual(expectedRow);
        expect(events, name).toEqual(expectedEvents);
        return name;
      })).toEqual(["detach", "close", "unattributed-detach"]);
    } finally {
      unsubscribe();
    }
  });

  it("attributes the detach to the concurrent winner when the archive loses the race", async () => {
    const seeded = await seed();
    const issueId = await seedIssue(seeded, {
      issueNumber: 1,
      executionWorkspaceId: seeded.workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId: seeded.companyId,
      name: "Race Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const runCarrierId = randomUUID();
    await db.insert(issues).values({
      id: runCarrierId,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      projectWorkspaceId: seeded.projectWorkspaceId,
      title: "Run carrier",
      status: "todo",
      priority: "medium",
      issueNumber: 2,
      identifier: "T-2",
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: seeded.companyId,
      agentId,
      status: "running",
      issueId: runCarrierId,
    });
    const winnerClosedAt = new Date("2026-12-04T05:00:00.000Z");
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
    });
    try {
      let pending: Promise<{ outcome: string }> | null = null;
      await withDedicatedDbConnection(db, async (dedicated) => {
        await dedicated.transaction(async (winnerTx) => {
          const [locked] = await winnerTx.select({ id: executionWorkspaces.id })
            .from(executionWorkspaces)
            .where(eq(executionWorkspaces.id, seeded.workspaceId))
            .for("update");
          expect(locked?.id).toBe(seeded.workspaceId);
          pending = executionWorkspaceService(db).closePinnedWorkspaceForReprovision(
            seeded.workspaceId,
            {
              companyId: seeded.companyId,
              actor: { actorType: "agent", actorId: agentId, agentId, runId },
            },
          );
          await waitForBlockedTuple(winnerTx, "execution_workspaces");
          await winnerTx.update(executionWorkspaces).set({
            status: "archived",
            closedAt: winnerClosedAt,
            cleanupReason: "race_winner_reason",
            updatedAt: winnerClosedAt,
          }).where(eq(executionWorkspaces.id, seeded.workspaceId));
        });
        const result = await pending!;
        expect(result.outcome).toBe("already_closed");
      });

      expect(await readIssue(issueId)).toEqual({
        executionWorkspaceId: null,
        executionWorkspacePreference: null,
      });
      const rows = await db.select({
        entityId: activityLog.entityId,
        actorType: activityLog.actorType,
        actorId: activityLog.actorId,
        agentId: activityLog.agentId,
        runId: activityLog.runId,
        details: activityLog.details,
        createdAt: activityLog.createdAt,
      }).from(activityLog).where(and(
        eq(activityLog.entityId, issueId),
        eq(activityLog.action, "issue.execution_workspace_detached"),
      ));
      expect(rows.map((row) => ({ ...row, createdAt: row.createdAt.getTime() }))).toEqual([{
        entityId: issueId,
        actorType: "agent",
        actorId: agentId,
        agentId,
        runId,
        details: {
          executionWorkspaceId: seeded.workspaceId,
          cleanupReason: "race_winner_reason",
          cause: "reprovision_close",
          reason: "closed_execution_workspace",
        },
        createdAt: winnerClosedAt.getTime(),
      }]);
      const events = received.filter(
        (payload) => payload.action === "issue.execution_workspace_detached",
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        issueId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.execution_workspace_detached",
        entityType: "issue",
        entityId: issueId,
        agentId,
        runId,
        boardApiKeyId: null,
        responsibleUserId: null,
        details: rows[0]!.details,
      });
    } finally {
      unsubscribe();
    }
  });

  it("folds the detach into the caller's transaction so it rolls back with the archive", async () => {
    const seeded = await seed();
    const issueId = await seedIssue(seeded, {
      issueNumber: 1,
      executionWorkspaceId: seeded.workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });

    const svc = executionWorkspaceService(db);
    await expect(
      db.transaction(async (tx) => {
        await svc.closePinnedWorkspaceForReprovision(seeded.workspaceId, { companyId: seeded.companyId }, tx);
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");

    // Neither the archive nor the detach may survive the rolled-back transaction.
    expect(await readWorkspace(seeded.workspaceId)).toMatchObject({ status: "active", closedAt: null });
    expect(await readIssue(issueId)).toEqual({
      executionWorkspaceId: seeded.workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
  });
});

// SUP-20761: the batch getByIds projection must carry the persisted
// ahead-of-base evidence from the already-batched work-product rows instead of
// hard-coding aheadOfBase=false, without scanning git per child.
describeEmbeddedPostgres("executionWorkspaceService.getByIds recorded delivery projection (SUP-20761)", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof executionWorkspaceService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-execution-workspaces-batch-");
    db = createDb(tempDb.connectionString);
    svc = executionWorkspaceService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueWorkProducts);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("projects unmerged only with persisted ahead-of-base evidence, without scanning git", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const issuePrefix = `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Batch delivery projection",
      status: "in_progress",
    });

    async function seedChildWorkspace(input: {
      name: string;
      prStatus: string;
      prMetadata: Record<string, unknown>;
    }) {
      const executionWorkspaceId = randomUUID();
      const sourceIssueId = randomUUID();
      await db.insert(executionWorkspaces).values({
        id: executionWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: input.name,
        status: "active",
        providerType: "git_worktree",
      });
      await db.insert(issues).values({
        id: sourceIssueId,
        companyId,
        projectId,
        identifier: `${issuePrefix}-${input.name}`,
        title: input.name,
        status: "done",
        priority: "medium",
        executionWorkspaceId,
      });
      await db
        .update(executionWorkspaces)
        .set({ sourceIssueId })
        .where(eq(executionWorkspaces.id, executionWorkspaceId));
      await db.insert(issueWorkProducts).values({
        companyId,
        projectId,
        issueId: sourceIssueId,
        executionWorkspaceId,
        type: "pull_request",
        provider: "github",
        title: `${input.name} PR`,
        url: `https://github.com/paperclipai/paperclip/pull/${input.name}`,
        status: input.prStatus,
        metadata: input.prMetadata,
      });
      return executionWorkspaceId;
    }

    const aheadWorkspaceId = await seedChildWorkspace({
      name: "ahead-child",
      // recordAtOpen persists exactly this shape on the shared carrier branch;
      // the recorded head SHA is the persisted evidence the branch was ahead
      // of base at PR-open time.
      prStatus: "ready_for_review",
      prMetadata: {
        prNumber: 101,
        repository: "paperclipai/paperclip",
        headRef: "feature/ahead-child",
        baseRef: "main",
        headSha: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
      },
    });
    const unknownWorkspaceId = await seedChildWorkspace({
      name: "no-evidence-child",
      // Distinguishing aheadOfBase=false case: a recorded non-merged PR with
      // no head SHA carries no ahead-of-base evidence, so the projection must
      // fail safe to unknown.
      prStatus: "open",
      prMetadata: {},
    });
    const mergedWorkspaceId = await seedChildWorkspace({
      name: "merged-child",
      prStatus: "merged",
      prMetadata: {
        mergedAt: "2026-01-01T00:00:00Z",
        mergeCommitSha: "0000000000000000000000000000000000000000",
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
    });

    const scan = vi.spyOn(workspaceGitOperationScheduler, "run");
    try {
      const batch = await svc.getByIds(companyId, [aheadWorkspaceId, unknownWorkspaceId, mergedWorkspaceId]);
      expect(scan).not.toHaveBeenCalled();
      expect(batch.size).toBe(3);
      expect(batch.get(aheadWorkspaceId)?.deliveryState).toBe("unmerged");
      expect(batch.get(unknownWorkspaceId)?.deliveryState).toBe("unknown");
      expect(batch.get(mergedWorkspaceId)?.deliveryState).toBe("merged_via_pr");
    } finally {
      scan.mockRestore();
    }
  });
});
