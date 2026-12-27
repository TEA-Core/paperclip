import { execFile, spawn, spawnSync } from "node:child_process";
import { setupCommandFailureResultJson } from "../services/workspace-setup-command-failure.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http, { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse as parseEnvContents } from "dotenv";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  closeRegisteredClients,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  projectWorkspaces,
  projects,
  workspaceOperations,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import {
  buildExecutionWorkspaceAdapterConfig,
  parseIssueExecutionWorkspaceSettings,
  parseProjectExecutionWorkspacePolicy,
} from "../services/execution-workspace-policy.ts";
import {
  assertGitHeadResolvable,
  assertGitIndexIntegrity,
  assertWorktreeWritableByProcessUser,
  buildWorkspaceRuntimeDesiredStatePatch,
  cleanupExecutionWorkspaceArtifacts,
  ensureGitWorktreeBranchCoherent,
  ensurePersistedExecutionWorkspaceAvailable,
  ensureServerWorkspaceLinksCurrent,
  ensureRuntimeServicesForRun,
  listConfiguredRuntimeServiceEntries,
  normalizeAdapterManagedRuntimeServices,
  preserveUnpushedWorktreeCommits,
  pruneExpiredRescueRefs,
  acquireGitWorktreeCleanupLock,
  removeGitWorktreeArtifact,
  resolveGitExecutable,
  prepareBaseRepoForWorkspace,
  reconcilePersistedRuntimeServicesOnStartup,
  restartDesiredRuntimeServicesOnStartup,
  realizeExecutionWorkspace,
  refreshRemoteTrackingBaseRef,
  releaseRuntimeServicesForRun,
  resolveBaseRepoHygieneDecision,
  resolvePnpmLockfileMismatchRetryCommand,
  UnresolvedWorkspaceBaseRefError,
  readUnresolvedWorkspaceBaseRefDiagnostic,
  resetRuntimeServicesForTests,
  resetRuntimeServicePortReservationsForTests,
  MANAGED_RUNTIME_PUBLIC_URL_ENV,
  resolveManagedPaperclipRuntimePublicOrigin,
  resolveRuntimeProvisionCommand,
  readWorkspaceSeedOperationEvidence,
  resolveWorkspaceRuntimeReadinessTimeoutSec,
  resolveShell,
  runWorkspaceJobForControl,
  sanitizeRuntimeServiceBaseEnv,
  setWorkspaceRuntimeExposureDepsForTests,
  startRuntimeServicesForWorkspaceControl,
  stopRuntimeServicesForExecutionWorkspace,
  stopRuntimeServicesForProjectWorkspace,
  waitForRuntimeServiceReadiness,
  WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS,
  type RealizedExecutionWorkspace,
} from "../services/workspace-runtime.ts";
import {
  findAdoptableLocalService,
  isLocalServiceRegistryCwdCompatible,
  isLocalServiceProcessOwnedBy,
  isLocalServiceProcessInWorkspace,
  readLocalServiceProcessCwd,
  readLocalServicePortOwner,
  writeLocalServiceRegistryRecord,
} from "../services/local-service-supervisor.ts";
import { logger } from "../middleware/logger.js";
import type { EnsureSharedGroupOwnershipOptions } from "../services/shared-group-ownership.js";
import { readLegacySeedManifestObject } from "../worktree-seed-manifest.js";
import {
  buildWorkspaceRealizationRecord,
  buildWorkspaceRealizationRequest,
  readWorkspaceRealizationRequest,
} from "../services/workspace-realization.ts";
import {
  deriveViteHmrPort,
  type Environment,
  type EnvironmentLease,
} from "@paperclipai/shared";
import {
  resolveDefaultAgentWorkspaceDir,
  resolveManagedProjectWorkspaceDir,
} from "../home-paths.js";
import type { WorkspaceOperation } from "@paperclipai/shared";
import type { WorkspaceOperationRecorder } from "../services/workspace-operations.ts";
import { HttpError } from "../errors.ts";
import { setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.ts";
import { deriveWorktreeInstanceId } from "../services/workspace-instance-cleanup.ts";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

// SUP-14642: route the validator's shared-group self-repair through a hook so
// the repair-path tests can drive ensureSharedGroupOwnership without re-importing
// the (large) workspace-runtime module. When no hook is armed, the real helper
// runs, so every other test in this file is unaffected.
const sharedGroupRepairHook = vi.hoisted(() => ({
  current:
    null as
      | null
      | ((target: string, opts?: unknown) => Promise<void>),
}));
vi.mock("../services/shared-group-ownership.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/shared-group-ownership.js")>();
  return {
    ...actual,
    ensureSharedGroupOwnership: async (
      target: string,
      opts?: EnsureSharedGroupOwnershipOptions,
    ) => {
      if (sharedGroupRepairHook.current) {
        await sharedGroupRepairHook.current(target, opts);
      } else {
        await actual.ensureSharedGroupOwnership(target, opts);
      }
    },
  };
});

const RUNTIME_OWNED_GIT_BRANCH_METADATA = {
  createdByRuntime: true,
  gitBranchOwnershipVersion: 1,
} as const;

const execFileAsync = promisify(execFile);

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

function workspaceBranchIncoherenceFingerprintForTest(input: {
  sourceIssueId: string | null;
  executionWorkspaceId: string | null;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string | null;
  cleanliness: "clean" | "dirty" | "unknown";
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}) {
  const digest = createHash("sha256")
    .update(stableStringifyForTest({
      version: 1,
      reason: "git_worktree_branch_incoherence",
      sourceIssueId: input.sourceIssueId,
      executionWorkspaceId: input.executionWorkspaceId,
      worktreePath: path.resolve(input.worktreePath),
      expectedBranch: input.expectedBranch,
      actualBranch: input.actualBranch,
      cleanliness: input.cleanliness,
      expectedHeadSha: input.expectedHeadSha,
      actualHeadSha: input.actualHeadSha,
    }))
    .digest("hex");
  return `workspace_incoherence:v1:sha256:${digest}`;
}

const leasedRunIds = new Set<string>();
const externalRuntimeControlDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_WORKSPACE_RUNTIME_CONTROL_TEST_DATABASE_URL");
const embeddedPostgresSupport: Awaited<ReturnType<typeof getEmbeddedPostgresTestSupport>> = externalRuntimeControlDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
// The explicit fixture belongs only to the service-control suite. Other DB
// suites must not allocate an embedded or admin-owned database in this mode.
const describeEmbeddedPostgres = !externalRuntimeControlDatabaseUrl && embeddedPostgresSupport.supported ? describe : describe.skip;
const describeRuntimeControl = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres workspace-runtime tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}
const provisionWorktreeScriptPath = new URL("../../../scripts/setup-paperclip-worktree.sh", import.meta.url);

async function runGit(cwd: string, args: string[]) {
  await execFileAsync("git", args, { cwd });
}

async function readGit(cwd: string, args: string[]) {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}

async function runPnpm(cwd: string, args: string[]) {
  await execFileAsync("pnpm", args, { cwd });
}

async function writeRegisteredSourceConfig(baseCwd: string, instanceId = "source-instance") {
  const configDir = path.join(baseCwd, ".paperclip");
  await fs.mkdir(configDir, { recursive: true });
  // A minimal *valid* config: the fork's CLI validates --from-config sources,
  // so an empty object is rejected instead of cloned.
  await fs.writeFile(path.join(configDir, "config.json"), JSON.stringify({
    $meta: { version: 1, updatedAt: "2026-01-01T00:00:00.000Z", source: "configure" },
    database: { mode: "embedded-postgres" },
    logging: { mode: "file" },
    server: { deploymentMode: "authenticated", exposure: "private" },
  }) + "\n", "utf8");
  await fs.writeFile(
    path.join(configDir, ".env"),
    `PAPERCLIP_INSTANCE_ID=${instanceId}\n`,
    "utf8",
  );
}

async function createTempRepo(defaultBranch = "main") {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-repo-"));
  await runGit(repoRoot, ["init", "--initial-branch", defaultBranch]);
  await runGit(repoRoot, ["config", "user.email", "paperclip@example.com"]);
  await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
  await fs.writeFile(path.join(repoRoot, "README.md"), "hello\n", "utf8");
  await runGit(repoRoot, ["add", "README.md"]);
  await runGit(repoRoot, ["commit", "-m", "Initial commit"]);
  await runGit(repoRoot, ["checkout", "-B", defaultBranch]);
  return repoRoot;
}

async function createTempRepoWithRemote(defaultBranch = "main") {
  const remoteRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-remote-"));
  await runGit(remoteRoot, ["init", "--bare", "--initial-branch", defaultBranch]);
  const repoRoot = await createTempRepo(defaultBranch);
  await runGit(repoRoot, ["remote", "add", "origin", remoteRoot]);
  await runGit(repoRoot, ["push", "-u", "origin", defaultBranch]);
  return { repoRoot, remoteRoot };
}

async function hashDirectoryTree(root: string): Promise<string> {
  const entries: string[] = [];
  const pending: string[] = [root];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      const relative = path.relative(root, entryPath);
      if (entry.isSymbolicLink()) {
        entries.push(`${relative}:symlink:${await fs.readlink(entryPath)}`);
      } else if (entry.isDirectory()) {
        pending.push(entryPath);
      } else {
        entries.push(`${relative}:file:${createHash("sha256").update(await fs.readFile(entryPath)).digest("hex")}`);
      }
    }
  }
  entries.sort();
  return createHash("sha256").update(entries.join("\n")).digest("hex");
}

async function expectPersistedBranchMismatchRepaired(input: {
  repoRoot: string;
  worktreePath: string;
  expectedBranch: string;
  issueId: string;
  executionWorkspaceId: string;
}) {
  const restored = await ensurePersistedExecutionWorkspaceAvailable({
    base: {
      baseCwd: input.repoRoot,
      source: "project_primary",
      projectId: "project-1",
      workspaceId: "workspace-1",
      repoUrl: null,
      repoRef: "HEAD",
    },
    workspace: {
      id: input.executionWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      cwd: input.worktreePath,
      providerRef: input.worktreePath,
      projectId: "project-1",
      projectWorkspaceId: "workspace-1",
      repoUrl: null,
      baseRef: "HEAD",
      branchName: input.expectedBranch,
      metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
    },
    issue: {
      id: input.issueId,
      identifier: "PAP-459",
      title: "Restore the recorded branch over a live named branch",
    },
    agent: {
      id: "agent-1",
      name: "Codex Coder",
      companyId: "company-1",
    },
    enableWorkspaceBranchReconcileForward: true,
  });

  expect(restored).not.toBeNull();
  expect(restored!.branchName).toBe(input.expectedBranch);
  await expect(readGit(input.worktreePath, ["branch", "--show-current"])).resolves.toBe(input.expectedBranch);
  return restored!;
}

async function expectPersistedBranchMismatchRejected(input: {
  repoRoot: string;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string | null;
  issueId: string;
  executionWorkspaceId: string;
  expectedAncestryVerdict: "diverged" | "unknown";
  expectedReason?: string;
}) {
  let error: unknown = null;
  try {
    await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: input.repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: input.executionWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: input.worktreePath,
        providerRef: input.worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: input.expectedBranch,
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
      },
      issue: {
        id: input.issueId,
        identifier: "PAP-459",
        title: "Reject unsafe forward branch reconciliation",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      enableWorkspaceBranchReconcileForward: true,
    });
  } catch (err) {
    error = err;
  }

  expect(error).toMatchObject({
    code: "workspace_validation_failed",
    resultJson: {
      workspaceValidation: expect.objectContaining({
        reason: "git_worktree_branch_incoherence",
        sourceIssueId: input.issueId,
        executionWorkspaceId: input.executionWorkspaceId,
        expectedBranch: input.expectedBranch,
        actualBranch: input.actualBranch,
        provenance: expect.objectContaining({
          ancestryVerdict: input.expectedAncestryVerdict,
        }),
        safeRepair: expect.objectContaining({
          eligible: false,
          attempted: false,
          succeeded: false,
          ...(input.expectedReason ? { reason: input.expectedReason } : {}),
        }),
      }),
    },
  });
}

async function createClonedRepoWithRemote() {
  const sourceRepo = await createTempRepo("master");
  const remoteDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-remote-"));
  const remotePath = path.join(remoteDir, "paperclip.git");
  await execFileAsync("git", ["clone", "--bare", sourceRepo, remotePath]);

  const cloneRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-clone-"));
  const repoRoot = path.join(cloneRoot, "paperclip");
  await execFileAsync("git", ["clone", remotePath, repoRoot]);
  await runGit(repoRoot, ["config", "user.email", "paperclip@example.com"]);
  await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
  return { sourceRepo, remotePath, repoRoot };
}

async function advanceRemoteMaster(sourceRepo: string, remotePath: string, fileName: string) {
  await fs.writeFile(path.join(sourceRepo, fileName), `${fileName}\n`, "utf8");
  await runGit(sourceRepo, ["add", fileName]);
  await runGit(sourceRepo, ["commit", "-m", `Add ${fileName}`]);
  await runGit(sourceRepo, ["push", remotePath, "master"]);
  return readGit(sourceRepo, ["rev-parse", "master"]);
}

// Advance an existing (or new) branch by one commit and push it. The checkout
// keeps whatever the branch already points at — `checkout -B` would reset it to
// HEAD and silently drop the commits these callers are advancing past.
async function advanceRemoteBranch(
  sourceRepo: string,
  remotePath: string,
  branch: string,
  fileName: string,
) {
  const branchExists = await runGit(sourceRepo, ["rev-parse", `--verify`, branch])
    .then(() => true)
    .catch(() => false);
  await runGit(sourceRepo, ["checkout", ...(branchExists ? [] : ["-b"]), branch]);
  await fs.writeFile(path.join(sourceRepo, fileName), `${fileName}\n`, "utf8");
  await runGit(sourceRepo, ["add", fileName]);
  await runGit(sourceRepo, ["commit", "-m", `Add ${fileName}`]);
  await runGit(sourceRepo, ["push", remotePath, branch]);
  return readGit(sourceRepo, ["rev-parse", branch]);
}

// Push a branch to the bare remote without leaving a local ref or a
// remote-tracking ref in `repoRoot`. This reproduces a remote-only feature
// branch: the clone was made before the push, so `repoRoot` learns the branch
// only after an authenticated fetch of `origin/<branch>`.
async function pushRemoteOnlyBranch(
  sourceRepo: string,
  remotePath: string,
  branch: string,
  fileName: string,
) {
  await runGit(sourceRepo, ["checkout", "-B", branch]);
  await fs.writeFile(path.join(sourceRepo, fileName), `${fileName}\n`, "utf8");
  await runGit(sourceRepo, ["add", fileName]);
  await runGit(sourceRepo, ["commit", "-m", `Add ${fileName}`]);
  await runGit(sourceRepo, ["push", remotePath, branch]);
  const sha = await readGit(sourceRepo, ["rev-parse", branch]);
  await runGit(sourceRepo, ["checkout", "master"]);
  return sha;
}

function realizeWorktreeForTest(repoRoot: string, repoRef: string | null, resolveGitAuth?: Parameters<typeof realizeExecutionWorkspace>[0]["resolveGitAuth"]) {
  return realizeExecutionWorkspace({
    resolveGitAuth,
    base: {
      baseCwd: repoRoot,
      source: "project_primary",
      projectId: "project-1",
      workspaceId: "workspace-1",
      repoUrl: null,
      repoRef,
    },
    config: {
      workspaceStrategy: {
        type: "git_worktree",
        branchTemplate: "{{issue.identifier}}-{{slug}}",
      },
    },
    issue: {
      id: "issue-1",
      identifier: "PAP-447",
      title: "Add Worktree Support",
    },
    agent: {
      id: "agent-1",
      name: "Codex Coder",
      companyId: "company-1",
    },
  });
}

function buildWorkspace(cwd: string): RealizedExecutionWorkspace {
  return {
    baseCwd: cwd,
    source: "project_primary",
    projectId: "project-1",
    workspaceId: "workspace-1",
    repoUrl: null,
    repoRef: "HEAD",
    strategy: "project_primary",
    cwd,
    branchName: null,
    branchCreatedByRuntime: false,
    worktreePath: null,
    warnings: [],
    created: false,
  };
}

async function closeNetServer(server: net.Server) {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function listenOnPort(port: number) {
  // These listeners only hold a port. Drop inbound connections (for example a
  // local port watcher probing new listeners) so close() never waits on them.
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

async function findFreePort() {
  const { basePort, servers } = await reserveContiguousPorts(1);
  await closeNetServer(servers[0]!);
  return basePort;
}

async function reserveContiguousPorts(count: number) {
  // Draw the base from 20000-31999, below the Linux and macOS ephemeral port
  // ranges. Outbound connections hold ephemeral ports, so on a busy host a run
  // of free ports there is often broken and every attempt failed.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const basePort = 20_000 + Math.floor(Math.random() * (12_000 - count));
    const servers: net.Server[] = [];
    try {
      for (let offset = 0; offset < count; offset += 1) {
        servers.push(await listenOnPort(basePort + offset));
      }
      return { basePort, servers };
    } catch {
      await Promise.all(servers.map((server) => closeNetServer(server).catch(() => undefined)));
    }
  }
  throw new Error(`Failed to reserve ${count} contiguous test ports`);
}

function createWorkspaceOperationRecorderDouble() {
  const operations: Array<{
    phase: string;
    command: string | null;
    cwd: string | null;
    metadata: Record<string, unknown> | null;
    result: {
      status?: string;
      exitCode?: number | null;
      stdout?: string | null;
      stderr?: string | null;
      system?: string | null;
      metadata?: Record<string, unknown> | null;
    };
  }> = [];
  let executionWorkspaceId: string | null = null;

  const recorder: WorkspaceOperationRecorder = {
    attachExecutionWorkspaceId: async (nextExecutionWorkspaceId) => {
      executionWorkspaceId = nextExecutionWorkspaceId;
    },
    recordOperation: async (input) => {
      const result = await input.run(async () => {});
      operations.push({
        phase: input.phase,
        command: input.command ?? null,
        cwd: input.cwd ?? null,
        metadata: {
          ...(input.metadata ?? {}),
          ...(executionWorkspaceId ? { executionWorkspaceId } : {}),
        },
        result,
      });
      return {
        id: `op-${operations.length}`,
        companyId: "company-1",
        executionWorkspaceId,
        heartbeatRunId: "run-1",
        issueId: null,
        phase: input.phase,
        command: input.command ?? null,
        cwd: input.cwd ?? null,
        status: (result.status ?? "succeeded") as WorkspaceOperation["status"],
        exitCode: result.exitCode ?? null,
        logStore: "local_file",
        logRef: `op-${operations.length}.ndjson`,
        logBytes: 0,
        logSha256: null,
        logCompressed: false,
        stdoutExcerpt: result.stdout ?? null,
        stderrExcerpt: result.stderr ?? null,
        metadata: input.metadata ?? null,
        startedAt: new Date(),
        finishedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    },
  };

  return { recorder, operations };
}

afterEach(async () => {
  await Promise.all(
    Array.from(leasedRunIds).map(async (runId) => {
      await releaseRuntimeServicesForRun(runId);
      leasedRunIds.delete(runId);
    }),
  );
  delete process.env.PAPERCLIP_CONFIG;
  delete process.env.PAPERCLIP_HOME;
  delete process.env.PAPERCLIP_INSTANCE_ID;
  delete process.env.PAPERCLIP_WORKTREES_DIR;
  delete process.env.DATABASE_URL;
  await resetRuntimeServicesForTests();
  // Registry reset does not clear the process-local allocation claims. A
  // failed-start fixture must not reserve another test's ephemeral port.
  resetRuntimeServicePortReservationsForTests();
});

describe("assertWorktreeWritableByProcessUser", () => {
  it("resolves when the worktree and all tracked files are writable", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-10633-writable-guard";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    await expect(assertWorktreeWritableByProcessUser(worktreePath)).resolves.toBeUndefined();
  });

  // SUP-14642: the validator now attempts a shared-group self-repair before
  // throwing. These tests assert the throw path, so they inject a repair that
  // cannot run (unknown group, silenced warnings) — otherwise the outcome
  // would depend on whether the test host happens to have the shared group.
  const noOpSharedGroupRepair = {
    resolveGid: async () => null,
    warn: () => {},
  };

  it("throws when the worktree directory itself is not writable", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-10633-dir-not-writable";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });
    await fs.chmod(worktreePath, 0o555);

    try {
      await expect(
        assertWorktreeWritableByProcessUser(worktreePath, noOpSharedGroupRepair),
      ).rejects.toThrow(/not writable/);
    } finally {
      await fs.chmod(worktreePath, 0o755);
    }
  });

  it("throws when a tracked file is not writable", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-10633-file-not-writable";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });
    await fs.writeFile(path.join(worktreePath, "README.md"), "hello\n", "utf8");
    await fs.chmod(path.join(worktreePath, "README.md"), 0o444);

    try {
      await expect(
        assertWorktreeWritableByProcessUser(worktreePath, noOpSharedGroupRepair),
      ).rejects.toThrow(/not writable/);
    } finally {
      await fs.chmod(path.join(worktreePath, "README.md"), 0o644);
    }
  });

  // An agent deleting a tracked file is ordinary uncommitted work. `fs.access`
  // reports ENOENT for it, which is not a permission problem — counting it as one
  // blocked provisioning for any issue mid-change and told the operator to run a
  // `chown` that could not possibly help. Observed on the live instance: two
  // worktrees reported "3 files not writable" and "110 files not writable" whose
  // failing counts exactly matched `git ls-files --deleted`, with every remaining
  // file owned correctly.
  it("resolves when a tracked file has been deleted from the worktree", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-10633-tracked-file-deleted";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    const tracked = path.join(worktreePath, "delete-me.md");
    await fs.writeFile(tracked, "hello\n", "utf8");
    await execFileAsync("git", ["add", "delete-me.md"], { cwd: worktreePath });
    await execFileAsync("git", ["commit", "-m", "add tracked file"], { cwd: worktreePath });
    await fs.rm(tracked);

    // Still tracked in the index, absent on disk — the exact live condition.
    const { stdout } = await execFileAsync("git", ["ls-files", "--deleted"], { cwd: worktreePath });
    expect(stdout).toContain("delete-me.md");

    await expect(assertWorktreeWritableByProcessUser(worktreePath)).resolves.toBeUndefined();
  });

  it("still throws for a genuinely unreadable file alongside a deleted one", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-10633-deleted-plus-unwritable";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    await fs.writeFile(path.join(worktreePath, "gone.md"), "gone\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "locked.md"), "locked\n", "utf8");
    await execFileAsync("git", ["add", "gone.md", "locked.md"], { cwd: worktreePath });
    await execFileAsync("git", ["commit", "-m", "add two tracked files"], { cwd: worktreePath });
    await fs.rm(path.join(worktreePath, "gone.md"));
    await fs.chmod(path.join(worktreePath, "locked.md"), 0o444);

    try {
      // The deletion is ignored; the real permission failure is still reported.
      await expect(
        assertWorktreeWritableByProcessUser(worktreePath, noOpSharedGroupRepair),
      ).rejects.toThrow(
        /1 files not writable/,
      );
    } finally {
      await fs.chmod(path.join(worktreePath, "locked.md"), 0o644);
    }
  });

  // SUP-14642: the common unwritable-tracked-file case is a setgid escape —
  // the file carries a foreign group and the server user is not in it, even
  // though the mode is already group-writable. The validator must repair it
  // via the shared-group helper and pass without throwing.
  //
  // A non-root test cannot manufacture a foreign owner or a group the process
  // is not in (chown/chgrp need root), so the helper is armed through
  // sharedGroupRepairHook to "make the path writable" — the validator's
  // orchestration (probe, repair, re-probe, pass) is what is under test here.
  // The helper's own chgrp/chmod behavior is covered in
  // shared-group-ownership.test.ts.
  const makeWritableRepair = async (target: string) => {
    const stat = await fs.stat(target);
    await fs.chmod(target, stat.isDirectory() ? 0o755 : 0o644);
  };

  it("repairs a tracked file the process user cannot write when the shared-group repair applies", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "SUP-14642-group-mismatch-repair";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    const tracked = path.join(worktreePath, "README.md");
    await fs.chmod(tracked, 0o444); // no owner write: unwritable for the process user

    const repairCalls: string[] = [];
    sharedGroupRepairHook.current = async (target) => {
      repairCalls.push(target);
      await makeWritableRepair(target);
    };
    try {
      await expect(
        assertWorktreeWritableByProcessUser(worktreePath, {
          resolveGid: async () => (typeof process.getgid === "function" ? process.getgid() : null),
        }),
      ).resolves.toBeUndefined();
    } finally {
      sharedGroupRepairHook.current = null;
    }

    expect(repairCalls).toContain(worktreePath);
    expect(repairCalls).toContain(tracked);
  });

  it("repairs a non-writable worktree root directory via the shared-group repair", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "SUP-14642-root-repair";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });
    await fs.chmod(worktreePath, 0o555);

    const repairCalls: string[] = [];
    sharedGroupRepairHook.current = async (target) => {
      repairCalls.push(target);
      await fs.chmod(target, 0o755);
    };
    try {
      await expect(
        assertWorktreeWritableByProcessUser(worktreePath, {
          resolveGid: async () => (typeof process.getgid === "function" ? process.getgid() : null),
        }),
      ).resolves.toBeUndefined();
    } finally {
      sharedGroupRepairHook.current = null;
    }

    expect(repairCalls).toContain(worktreePath);
  });

  it("logs the repaired paths when the shared-group self-repair succeeds", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "SUP-14642-repair-log";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    const tracked = path.join(worktreePath, "README.md");
    await fs.chmod(tracked, 0o444);

    sharedGroupRepairHook.current = makeWritableRepair;
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await assertWorktreeWritableByProcessUser(worktreePath, {
        resolveGid: async () => (typeof process.getgid === "function" ? process.getgid() : null),
      });
      // Assert before the spy is restored — mockRestore() clears mock.calls.
      const call = warnSpy.mock.calls.find(
        (args) => typeof args[1] === "string" && args[1].includes("self-repair"),
      );
      expect(call?.[0]).toMatchObject({ worktreePath });
      expect((call?.[0] as Record<string, unknown>).repairedPaths).toContain(tracked);
    } finally {
      sharedGroupRepairHook.current = null;
      warnSpy.mockRestore();
      await fs.chmod(tracked, 0o644);
    }
  });

  // SUP-14642 (security, redo SUP-14667): the self-repair must never mutate
  // anything the worktree does not own. A tracked symlink (git mode 120000)
  // whose target sits outside the worktree used to be passed to
  // ensureSharedGroupOwnership, which stats/chowns/chmods symlink-following
  // while its denied-dir guard compares only the lexical path — chgrp'ing the
  // external target to the shared group and handing every agent uid group
  // rwx on it. The validator must detect the symlink as unwritable but NEVER
  // pass it to the repair helper, and still fail closed when the target is
  // genuinely unwritable.
  it("never passes a tracked symlink to the shared-group repair even when its external target is unwritable", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "SUP-14642-symlink-escape";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    // External target OUTSIDE the worktree (sibling of .paperclip/ in the
    // repo root), so repairing it would grant the shared group rwx on a
    // path the worktree does not own.
    const externalTarget = path.join(repoRoot, "external-secret.txt");
    await fs.writeFile(externalTarget, "secret\n", "utf8");
    const linkPath = path.join(worktreePath, "link-to-secret");
    await fs.symlink(externalTarget, linkPath);
    await execFileAsync("git", ["add", "link-to-secret"], { cwd: worktreePath });
    await execFileAsync("git", ["commit", "-m", "add tracked symlink"], { cwd: worktreePath });

    // The target is genuinely unwritable, so the symlink surfaces as
    // unwritable in the probe.
    await fs.chmod(externalTarget, 0o000);

    const repairCalls: string[] = [];
    sharedGroupRepairHook.current = async (target) => {
      repairCalls.push(target);
    };
    try {
      // The symlink's target is unwritable and the symlink itself is skipped
      // by the repair, so it survives the re-probe and the validator throws.
      await expect(
        assertWorktreeWritableByProcessUser(worktreePath, {
          resolveGid: async () => (typeof process.getgid === "function" ? process.getgid() : null),
        }),
      ).rejects.toThrow(/not writable/);
    } finally {
      sharedGroupRepairHook.current = null;
      await fs.chmod(externalTarget, 0o600);
    }

    // The distinguishing assertion: the symlink's path is NEVER handed to the
    // repair helper, so its external target is never chowned/chmod'd.
    expect(repairCalls).not.toContain(linkPath);
    // ...while the worktree root still goes through the repair as before.
    expect(repairCalls).toContain(worktreePath);
  });

  // SUP-14642 (security, redo 2): containment is a property of the WHOLE
  // resolved path, not just the leaf. A tracked file whose PARENT directory is
  // a symlink to an external directory still resolves through that ancestor to
  // a regular file outside the worktree, so a leaf-only lstat guard cannot see
  // it. The validator must never hand such a path to the shared-group repair
  // (its external target would be chowned/chmod'd), and must still fail closed
  // when the external target is genuinely unwritable.
  it("never passes a tracked file beneath a symlinked worktree directory to the shared-group repair even when its external target is unwritable", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "SUP-14642-ancestor-symlink-escape";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    // A tracked file under a REAL subdir.
    await fs.mkdir(path.join(worktreePath, "subdir"));
    await fs.writeFile(path.join(worktreePath, "subdir", "file.txt"), "payload\n", "utf8");
    await execFileAsync("git", ["add", "subdir/file.txt"], { cwd: worktreePath });
    await execFileAsync("git", ["commit", "-m", "add tracked file under subdir"], { cwd: worktreePath });

    // An external directory OUTSIDE the worktree containing the same relative
    // file — repairing it would grant the shared group rwx on a path the
    // worktree does not own.
    const externalDir = path.join(repoRoot, "external-dir");
    await fs.mkdir(externalDir, { recursive: true });
    await fs.writeFile(path.join(externalDir, "file.txt"), "secret\n", "utf8");

    // Swap the real subdir for a symlink to the external dir. git ls-files
    // still returns subdir/file.txt (the index path is lexical), but the
    // on-disk path now resolves to externalDir/file.txt.
    await fs.rm(path.join(worktreePath, "subdir"), { recursive: true });
    await fs.symlink(externalDir, path.join(worktreePath, "subdir"));

    // The external target is genuinely unwritable, so the path through the
    // symlinked ancestor surfaces as unwritable in the probe.
    await fs.chmod(path.join(externalDir, "file.txt"), 0o000);

    const repairCalls: string[] = [];
    sharedGroupRepairHook.current = async (target) => {
      repairCalls.push(target);
    };
    try {
      // The external target is unwritable and the escaping path is skipped by
      // the repair, so it survives the re-probe and the validator throws.
      await expect(
        assertWorktreeWritableByProcessUser(worktreePath, {
          resolveGid: async () => (typeof process.getgid === "function" ? process.getgid() : null),
        }),
      ).rejects.toThrow(/not writable/);
    } finally {
      sharedGroupRepairHook.current = null;
      await fs.chmod(path.join(externalDir, "file.txt"), 0o600);
    }

    // The distinguishing assertion: the lexical path through the symlinked
    // ancestor is NEVER handed to the repair helper, so its external target is
    // never chowned/chmod'd...
    expect(repairCalls).not.toContain(path.join(worktreePath, "subdir", "file.txt"));
    // ...while the worktree root still goes through the repair as before.
    expect(repairCalls).toContain(worktreePath);
  });

  it("throws with the chgrp/chmod g+w remediation ahead of any chown suggestion when the repair cannot fix the file", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "SUP-14642-repair-failure-message";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });
    await fs.chmod(path.join(worktreePath, "README.md"), 0o444);

    let message = "";
    try {
      await assertWorktreeWritableByProcessUser(worktreePath, noOpSharedGroupRepair);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    } finally {
      await fs.chmod(path.join(worktreePath, "README.md"), 0o644);
    }

    expect(message).toMatch(/not writable/);
    expect(message).toMatch(/chgrp -R/);
    expect(message).toMatch(/chmod -R g\+w/);
    expect(message.indexOf("chgrp")).toBeLessThan(message.indexOf("chown"));
  });

  // SUP-14687: an unopenable tracked file (chmod 0o000) cannot be repaired via
  // handle-based mutation. The repair attempts fs.open, receives EACCES, warns,
  // and returns without any path-based fallback. The file still surfaces in the
  // surviving-unwritable list, and its mode is unchanged (no path-based mutation).
  it("surfaces an unopenable (EACCES) tracked file in the surviving-unwritable list without path-based fallback", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "SUP-14687-eacces-surviving";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    const lockedFile = path.join(worktreePath, "locked-000.txt");
    await fs.writeFile(lockedFile, "locked\n", "utf8");
    await execFileAsync("git", ["add", "locked-000.txt"], { cwd: worktreePath });
    await execFileAsync("git", ["commit", "-m", "add locked file"], { cwd: worktreePath });

    await fs.chmod(lockedFile, 0o000);

    try {
      let message = "";
      try {
        await assertWorktreeWritableByProcessUser(worktreePath, noOpSharedGroupRepair);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toMatch(/not writable/);
      expect(message).toContain("locked-000.txt");
      // The file's mode is unchanged: no path-based fallback mutated it.
      const afterStat = await fs.stat(lockedFile);
      expect(afterStat.mode & 0o7777).toBe(0o000);
    } finally {
      await fs.chmod(lockedFile, 0o644);
    }
  });

  it("throws when the path is not a valid git repository", async () => {
    const nonRepoPath = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-non-repo-"));

    await expect(assertWorktreeWritableByProcessUser(nonRepoPath)).rejects.toThrow(
      /not a valid git repository or is missing/,
    );
  });

  it("throws a workspace validation failure when the worktree git index is truncated to zero bytes", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-10995-truncated-index";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    const indexFile = path.join(repoRoot, ".git", "worktrees", branchName, "index");
    await fs.writeFile(indexFile, Buffer.alloc(0));

    await expect(assertWorktreeWritableByProcessUser(worktreePath)).rejects.toThrow(
      /git index.*0 bytes \(truncated\)|truncated.*git index/i,
    );
  });
});

describe("assertGitIndexIntegrity", () => {
  it("resolves when the git index is healthy (non-zero)", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-11017-healthy-index";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    await expect(assertGitIndexIntegrity(worktreePath)).resolves.toBeUndefined();
  });

  it("throws a workspace validation failure when the worktree git index is truncated to zero bytes", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-11017-truncated-index";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    const indexFile = path.join(repoRoot, ".git", "worktrees", branchName, "index");
    await fs.writeFile(indexFile, Buffer.alloc(0));

    await expect(assertGitIndexIntegrity(worktreePath)).rejects.toThrow(
      /git index.*0 bytes \(truncated\)|truncated.*git index/i,
    );
  });
});

describe("assertGitHeadResolvable", () => {
  // SUP-10008 / SUP-10933: a reused worktree whose HEAD is a symref to a branch that no longer
  // exists. git reports it as "000000000" in `git worktree list` and every rev-parse fails, so an
  // agent dispatched there cannot commit, branch, or diff — its work strands. The reuse preflight
  // never noticed, because `git symbolic-ref --short HEAD` still returns the expected branch name
  // whether or not the ref it points at exists, so the branch-coherence check matched and returned.
  it("throws a workspace validation failure when HEAD is a symref to a branch that no longer exists", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-11121-dangling-head";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    // Delete the branch ref out from under the worktree, leaving HEAD dangling.
    await fs.rm(path.join(repoRoot, ".git", "refs", "heads", branchName), { force: true });
    await fs.rm(path.join(repoRoot, ".git", "packed-refs"), { force: true });

    await expect(assertGitHeadResolvable(worktreePath)).rejects.toThrow(/HEAD.*does not resolve/i);
  });

  // False-positive guards. A refuse-to-proceed check earns its place only by staying silent on the
  // ordinary states it must not reject — the SUP-10633 lesson, where a writability guard counted
  // ENOENT from deleted tracked files as a permission failure and blocked every agent that had
  // removed a file.
  it("resolves for a healthy worktree", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-11121-healthy-head";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    await expect(assertGitHeadResolvable(worktreePath)).resolves.toBeUndefined();
  });

  it("resolves for a worktree with uncommitted work, including deleted tracked files", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-11121-dirty-head";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });

    await fs.writeFile(path.join(worktreePath, "untracked.txt"), "new work\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "README.md"), "modified\n", "utf8");
    await fs.rm(path.join(worktreePath, "package.json"), { force: true });

    await expect(assertGitHeadResolvable(worktreePath)).resolves.toBeUndefined();
  });

  it("resolves for a detached HEAD", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-11121-detached-head";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });
    await runGit(worktreePath, ["checkout", "--detach"]);

    await expect(assertGitHeadResolvable(worktreePath)).resolves.toBeUndefined();
  });

  it("resolves for a worktree with an interrupted rebase, which is a separate condition", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-11121-rebase-head";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });
    await fs.mkdir(path.join(repoRoot, ".git", "worktrees", branchName, "rebase-merge"), { recursive: true });

    await expect(assertGitHeadResolvable(worktreePath)).resolves.toBeUndefined();
  });
});

describe("sanitizeRuntimeServiceBaseEnv", () => {
  it("removes inherited Paperclip and pnpm auth flags before spawning runtime services", () => {
    const sanitized = sanitizeRuntimeServiceBaseEnv({
      PATH: process.env.PATH,
      DATABASE_URL: "postgres://example.test/paperclip",
      PAPERCLIP_HOME: "/tmp/paperclip-home",
      PAPERCLIP_INSTANCE_ID: "runtime-instance",
      BETTER_AUTH_URL: "https://parent.example.test",
      BETTER_AUTH_BASE_URL: "https://legacy-parent.example.test",
      npm_config_tailscale_auth: "true",
      npm_config_authenticated_private: "true",
      HOST: "0.0.0.0",
    });

    expect(sanitized.PAPERCLIP_HOME).toBeUndefined();
    expect(sanitized.PAPERCLIP_INSTANCE_ID).toBeUndefined();
    expect(sanitized.BETTER_AUTH_URL).toBeUndefined();
    expect(sanitized.BETTER_AUTH_BASE_URL).toBeUndefined();
    expect(sanitized.DATABASE_URL).toBeUndefined();
    expect(sanitized.npm_config_tailscale_auth).toBeUndefined();
    expect(sanitized.npm_config_authenticated_private).toBeUndefined();
    expect(sanitized.HOST).toBe("0.0.0.0");
  });
});

describe("resolveManagedPaperclipRuntimePublicOrigin", () => {
  const baseInput = {
    serviceName: "paperclip-dev",
    command: "pnpm dev --bind lan",
  };

  it("leaves explicit operator origin configuration unchanged", () => {
    expect(resolveManagedPaperclipRuntimePublicOrigin({
      ...baseInput,
      environment: { PAPERCLIP_PUBLIC_URL: "https://operator.example.com" },
      exposedUrl: "https://managed-worktree.example.com",
    })).toBeNull();

    expect(resolveManagedPaperclipRuntimePublicOrigin({
      ...baseInput,
      environment: { BETTER_AUTH_URL: "https://auth.example.com" },
      exposedUrl: "https://managed-worktree.example.com",
    })).toBeNull();
  });

  it("infers browser-reachable HTTPS and loopback origins", () => {
    expect(resolveManagedPaperclipRuntimePublicOrigin({
      ...baseInput,
      environment: {},
      exposedUrl: "https://paperclip-dev.tail29c1aa.ts.net/path?ignored=true",
      exposedUrlTemplate: "https://{{workspace.branchName}}.tail29c1aa.ts.net",
    })).toBe("https://paperclip-dev.tail29c1aa.ts.net");
    expect(resolveManagedPaperclipRuntimePublicOrigin({
      ...baseInput,
      environment: {},
      exposedUrl: "http://127.0.0.1:45439",
    })).toBe("http://127.0.0.1:45439");
  });

  it("rejects internal-only and unsafe inferred origins with actionable guidance", () => {
    expect(() => resolveManagedPaperclipRuntimePublicOrigin({
      ...baseInput,
      environment: {},
      exposedUrl: "http://paperclip-dev:45439",
    })).toThrow(/internal-only.*Configure PAPERCLIP_PUBLIC_URL or BETTER_AUTH_URL/);
    expect(() => resolveManagedPaperclipRuntimePublicOrigin({
      ...baseInput,
      environment: {},
      exposedUrl: "http://10.0.0.8:45439",
    })).toThrow(/non-loopback OAuth callbacks require HTTPS/);
  });

  it("keeps interpolated hostnames inside the operator-configured domain", () => {
    expect(() => resolveManagedPaperclipRuntimePublicOrigin({
      ...baseInput,
      environment: {},
      exposedUrl: "https://evil.com/workaround.tail29c1aa.ts.net",
      exposedUrlTemplate: "https://{{workspace.branchName}}.tail29c1aa.ts.net",
    })).toThrow(/outside the hostname boundary configured by expose\.urlTemplate/);

    expect(() => resolveManagedPaperclipRuntimePublicOrigin({
      ...baseInput,
      environment: {},
      exposedUrl: "https://managed-worktree.paperclip.dev",
      exposedUrlTemplate: "https://{{workspace.branchName}}.com",
    })).toThrow(/does not define a stable hostname boundary/);
  });
});

const BUILTIN_SEED_COMMAND = "bash ./scripts/provision-worktree-runtime.sh";
/** The uid whose `.paperclip/uid-<uid>/` state the seed decision and evidence use. */
const RUNTIME_UID = process.getuid?.() ?? -1;

/** A complete v2 seed manifest, the only v2 shape that is a verified seed. */
function completeSeedManifest(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    version: 2,
    source: { instanceId: "source", configPath: "/source/config.json" },
    snapshotAt: "2026-08-18T00:00:00.000Z",
    seedMode: "full",
    migrationRevision: "0001",
    targetInstanceId: "target",
    phase: "complete",
    state: "verified",
    attemptId: "attempt",
    startedAt: "2026-08-18T00:00:00.000Z",
    finishedAt: "2026-08-18T00:01:00.000Z",
    diagnostics: [{ phase: "complete", status: "succeeded", at: "2026-08-18T00:01:00.000Z" }],
    ...overrides,
  });
}

/** A managed git worktree whose base checkout has the built-in seed script. */
async function createSeedWorktree(prefix: string) {
  const baseCwd = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const cwd = path.join(baseCwd, "worktree");
  await fs.mkdir(path.join(baseCwd, "scripts"), { recursive: true });
  await fs.writeFile(path.join(baseCwd, "scripts", "provision-worktree-runtime.sh"), "#!/usr/bin/env bash\n");
  await fs.mkdir(path.join(cwd, ".paperclip"), { recursive: true });
  const workspace = { ...buildWorkspace(cwd), baseCwd, strategy: "git_worktree" as const, worktreePath: cwd };
  return { baseCwd, cwd, workspace };
}

describe("resolveRuntimeProvisionCommand", () => {
  it("backfills deferred seeding for legacy managed git worktrees", async () => {
    const baseCwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-provision-"));
    const cwd = path.join(baseCwd, "worktree");
    try {
      await fs.mkdir(path.join(baseCwd, "scripts"), { recursive: true });
      await fs.writeFile(
        path.join(baseCwd, "scripts", "provision-worktree-runtime.sh"),
        "#!/usr/bin/env bash\n",
      );
      await fs.mkdir(path.join(cwd, ".paperclip"), { recursive: true });
      await fs.writeFile(path.join(cwd, ".paperclip", "seed-pending"), "{}\n");
      const workspace = {
        ...buildWorkspace(cwd),
        baseCwd,
        strategy: "git_worktree" as const,
        worktreePath: cwd,
      };

      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(
        "bash ./scripts/provision-worktree-runtime.sh",
      );

      await fs.mkdir(path.join(cwd, ".paperclip"), { recursive: true });
      await fs.writeFile(path.join(cwd, ".paperclip", "config.json"), "{}\n");
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(
        "bash ./scripts/provision-worktree-runtime.sh",
      );

      await fs.writeFile(path.join(cwd, ".paperclip", "seed-pending"), "{}\n");
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(
        "bash ./scripts/provision-worktree-runtime.sh",
      );
      expect(resolveRuntimeProvisionCommand({
        config: { runtimeProvisionCommand: "./custom-provision.sh" },
        workspace,
      })).toBe("./custom-provision.sh");

      await fs.writeFile(path.join(cwd, ".paperclip", "seed-complete"), "{}\n");
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(
        "bash ./scripts/provision-worktree-runtime.sh",
      );

      await fs.writeFile(
        path.join(cwd, ".paperclip", "seed-manifest.json"),
        JSON.stringify({ version: 2, state: "failed" }),
      );
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(
        "bash ./scripts/provision-worktree-runtime.sh",
      );
      await fs.writeFile(
        path.join(cwd, ".paperclip", "seed-manifest.json"),
        JSON.stringify({ version: 2, state: "verified" }),
      );
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(
        "bash ./scripts/provision-worktree-runtime.sh",
      );
      await fs.writeFile(
        path.join(cwd, ".paperclip", "seed-manifest.json"),
        JSON.stringify({
          version: 2,
          source: { instanceId: "source", configPath: "/source/config.json" },
          snapshotAt: "2026-08-18T00:00:00.000Z",
          seedMode: "full",
          migrationRevision: "0001",
          targetInstanceId: "target",
          phase: "complete",
          state: "verified",
          attemptId: "attempt",
          startedAt: "2026-08-18T00:00:00.000Z",
          finishedAt: "2026-08-18T00:01:00.000Z",
          diagnostics: [{ phase: "complete", status: "succeeded", at: "2026-08-18T00:01:00.000Z" }],
        }),
      );
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe("");
      // Complete minimal manifests keep skipping provisioning alongside full.
      const fullManifest = JSON.parse(await fs.readFile(path.join(cwd, ".paperclip", "seed-manifest.json"), "utf8"));
      await fs.writeFile(
        path.join(cwd, ".paperclip", "seed-manifest.json"),
        JSON.stringify({ ...fullManifest, seedMode: "minimal" }),
      );
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe("");
      // A legacy-unsafe manifest is not verified, so the provisioner runs and
      // refuses it loudly; a FIFO manifest is refused without blocking.
      await fs.writeFile(
        path.join(cwd, ".paperclip", "seed-manifest.json"),
        JSON.stringify({ ...fullManifest, seedMode: "minimal-no-secrets" }),
      );
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(
        "bash ./scripts/provision-worktree-runtime.sh",
      );
      await fs.rm(path.join(cwd, ".paperclip", "seed-manifest.json"));
      expect(spawnSync("mkfifo", [path.join(cwd, ".paperclip", "seed-manifest.json")]).status).toBe(0);
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(
        "bash ./scripts/provision-worktree-runtime.sh",
      );
    } finally {
      await fs.rm(baseCwd, { recursive: true, force: true });
    }
  });

  it("surfaces the runtime provision command for a pending uid-scoped worktree state dir", async () => {
    // SUP-14087: on a cross-uid worktree each uid keeps its state under
    // .paperclip/uid-<uid>/, and this uid uses its scoped dir once it holds an
    // .env. When that scoped seed-pending has no sibling seed-complete, the
    // command must be returned even though the canonical markers say nothing
    // is pending.
    const baseCwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-provision-scoped-"));
    const cwd = path.join(baseCwd, "worktree");
    try {
      await fs.mkdir(path.join(baseCwd, "scripts"), { recursive: true });
      await fs.writeFile(
        path.join(baseCwd, "scripts", "provision-worktree-runtime.sh"),
        "#!/usr/bin/env bash\n",
      );
      const scopedDir = path.join(cwd, ".paperclip", `uid-${RUNTIME_UID}`);
      await fs.mkdir(scopedDir, { recursive: true });
      await fs.writeFile(path.join(scopedDir, ".env"), "");
      await fs.writeFile(path.join(scopedDir, "seed-pending"), "{}\n");
      const workspace = {
        ...buildWorkspace(cwd),
        baseCwd,
        strategy: "git_worktree" as const,
        worktreePath: cwd,
      };

      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(
        "bash ./scripts/provision-worktree-runtime.sh",
      );

      await fs.writeFile(path.join(scopedDir, "seed-complete"), "{}\n");
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe("");
    } finally {
      await fs.rm(baseCwd, { recursive: true, force: true });
    }
  });

  it("does not re-run the seed command when a no-source seed skip is recorded", async () => {
    // SUP-15609: an env-only worktree has no database to seed; the recorded
    // skip marker is its completion evidence, so the built-in seed command must
    // not surface again on later dispatches.
    const baseCwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-provision-skip-"));
    const cwd = path.join(baseCwd, "worktree");
    try {
      await fs.mkdir(path.join(baseCwd, "scripts"), { recursive: true });
      await fs.writeFile(
        path.join(baseCwd, "scripts", "provision-worktree-runtime.sh"),
        "#!/usr/bin/env bash\n",
      );
      await fs.mkdir(path.join(cwd, ".paperclip"), { recursive: true });
      await fs.writeFile(path.join(cwd, ".paperclip", "config.json"), "{}\n");
      const workspace = {
        ...buildWorkspace(cwd),
        baseCwd,
        strategy: "git_worktree" as const,
        worktreePath: cwd,
      };

      // Without any evidence the seed command still surfaces.
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(
        "bash ./scripts/provision-worktree-runtime.sh",
      );

      await fs.writeFile(
        path.join(cwd, ".paperclip", "seed-skip-no-source"),
        JSON.stringify({ reason: "no-on-disk-seed-source", at: "2026-09-10T00:00:00.000Z" }),
      );
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe("");

      // A scoped uid state dir with its own recorded skip is complete too.
      const scopedCwd = path.join(baseCwd, "scoped-worktree");
      const scopedDir = path.join(scopedCwd, ".paperclip", `uid-${RUNTIME_UID}`);
      await fs.mkdir(scopedDir, { recursive: true });
      await fs.writeFile(path.join(scopedDir, ".env"), "");
      await fs.writeFile(path.join(scopedDir, "seed-skip-no-source"), "{}\n");
      const scopedWorkspace = {
        ...buildWorkspace(scopedCwd),
        baseCwd,
        strategy: "git_worktree" as const,
        worktreePath: scopedCwd,
      };
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace: scopedWorkspace })).toBe("");
    } finally {
      await fs.rm(baseCwd, { recursive: true, force: true });
    }
  });

  it("runs the seed command for a refused manifest even when a no-source skip is recorded", async () => {
    const { baseCwd, cwd, workspace } = await createSeedWorktree("paperclip-runtime-provision-refused-skip-");
    try {
      const manifestPath = path.join(cwd, ".paperclip", "seed-manifest.json");
      await fs.writeFile(path.join(cwd, ".paperclip", "seed-skip-no-source"), "{}\n");
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe("");

      // The provisioner reads the same manifest and refuses it loudly; the
      // marker must not skip it.
      await fs.writeFile(manifestPath, completeSeedManifest({ seedMode: "minimal-no-secrets" }));
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(BUILTIN_SEED_COMMAND);
      await fs.rm(manifestPath);
      expect(spawnSync("mkfifo", [manifestPath]).status).toBe(0);
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(BUILTIN_SEED_COMMAND);

      // A `.paperclip` link to another instance is refused, although the
      // target holds a verified manifest and a skip marker.
      const otherState = path.join(baseCwd, "other-instance", ".paperclip");
      await fs.mkdir(otherState, { recursive: true });
      await fs.writeFile(path.join(otherState, "seed-manifest.json"), completeSeedManifest());
      await fs.writeFile(path.join(otherState, "seed-skip-no-source"), "{}\n");
      await fs.rm(path.join(cwd, ".paperclip"), { recursive: true, force: true });
      await fs.symlink(otherState, path.join(cwd, ".paperclip"));
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(BUILTIN_SEED_COMMAND);

      // The same holds in this uid's scoped state dir, for a refused manifest
      // and for a scoped dir that is a link.
      const scoped = await createSeedWorktree("paperclip-runtime-provision-refused-scoped-");
      try {
        const scopedDir = path.join(scoped.cwd, ".paperclip", `uid-${RUNTIME_UID}`);
        await fs.mkdir(scopedDir);
        await fs.writeFile(path.join(scopedDir, ".env"), "");
        await fs.writeFile(path.join(scopedDir, "seed-skip-no-source"), "{}\n");
        await fs.writeFile(path.join(scopedDir, "seed-manifest.json"), "{ torn");
        expect(resolveRuntimeProvisionCommand({ config: {}, workspace: scoped.workspace })).toBe(BUILTIN_SEED_COMMAND);

        await fs.rm(scopedDir, { recursive: true, force: true });
        await fs.writeFile(path.join(otherState, ".env"), "");
        await fs.symlink(otherState, scopedDir);
        expect(resolveRuntimeProvisionCommand({ config: {}, workspace: scoped.workspace })).toBe(BUILTIN_SEED_COMMAND);
      } finally {
        await fs.rm(scoped.baseCwd, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(baseCwd, { recursive: true, force: true });
    }
  });

  it("decides on this uid's state dir and ignores another uid's scoped state", async () => {
    // SUP-14087: the built-in seed command works in this uid's state dir, so
    // another uid's scoped manifest or markers must neither start it nor skip it.
    const { baseCwd, cwd, workspace } = await createSeedWorktree("paperclip-runtime-provision-other-uid-");
    try {
      const otherDir = path.join(cwd, ".paperclip", `uid-${RUNTIME_UID + 1}`);
      await fs.mkdir(otherDir);
      await fs.writeFile(path.join(otherDir, ".env"), "");
      await fs.writeFile(path.join(cwd, ".paperclip", "seed-manifest.json"), completeSeedManifest());
      await fs.writeFile(path.join(otherDir, "seed-manifest.json"), completeSeedManifest({ seedMode: "minimal-no-secrets" }));
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe("");

      await fs.rm(path.join(cwd, ".paperclip", "seed-manifest.json"));
      await fs.rm(path.join(otherDir, "seed-manifest.json"));
      await fs.writeFile(path.join(otherDir, "seed-skip-no-source"), "{}\n");
      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe(BUILTIN_SEED_COMMAND);
    } finally {
      await fs.rm(baseCwd, { recursive: true, force: true });
    }
  });
});

describe("readWorkspaceSeedOperationEvidence", () => {
  it("does not block on a FIFO manifest and refuses a v2 minimal-no-secrets manifest", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-seed-evidence-bounded-"));
    try {
      await fs.mkdir(path.join(cwd, ".paperclip"), { recursive: true });
      const manifestPath = path.join(cwd, ".paperclip", "seed-manifest.json");
      expect(spawnSync("mkfifo", [manifestPath]).status).toBe(0);
      const startedAt = Date.now();
      expect(readLegacySeedManifestObject(manifestPath)).toBeNull();
      expect(readWorkspaceSeedOperationEvidence(cwd).verified).toBe(false);
      expect(Date.now() - startedAt).toBeLessThan(2000);
      await fs.rm(manifestPath);

      await fs.writeFile(
        manifestPath,
        JSON.stringify({
          version: 2,
          seedMode: "minimal-no-secrets",
          state: "verified",
          phase: "validation",
          diagnostics: [{ phase: "validation", status: "verified", at: "2026-09-10T00:00:00.000Z" }],
        }),
      );
      expect(readLegacySeedManifestObject(manifestPath)).toBeNull();
      expect(readWorkspaceSeedOperationEvidence(cwd).verified).toBe(false);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("accepts a recorded no-source seed skip as verified seed evidence", async () => {
    // SUP-15609: the runtime recorder marks a workspace_seed operation failed
    // when the worktree has no verified seed manifest. An env-only worktree
    // can never produce one, so the recorded no-source skip is the accepted
    // evidence.
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-seed-evidence-"));
    try {
      await fs.mkdir(path.join(cwd, ".paperclip"), { recursive: true });

      // No evidence at all: unverified.
      expect(readWorkspaceSeedOperationEvidence(cwd).verified).toBe(false);
      expect(readWorkspaceSeedOperationEvidence(cwd).metadata.seedState).toBe("absent");

      await fs.writeFile(
        path.join(cwd, ".paperclip", "seed-skip-no-source"),
        JSON.stringify({ reason: "no-on-disk-seed-source", at: "2026-09-10T00:00:00.000Z" }),
      );
      const evidence = readWorkspaceSeedOperationEvidence(cwd);
      expect(evidence.verified).toBe(true);
      expect(evidence.error).toBeNull();
      expect(evidence.metadata).toMatchObject({
        provisionKind: "workspace_seed",
        seedState: "skipped-no-source",
        seedSkippedNoSource: true,
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps refusing an unverified manifest even when a stale skip marker is present", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-seed-evidence-stale-"));
    try {
      await fs.mkdir(path.join(cwd, ".paperclip"), { recursive: true });
      await fs.writeFile(path.join(cwd, ".paperclip", "seed-skip-no-source"), "{}\n");
      await fs.writeFile(
        path.join(cwd, ".paperclip", "seed-manifest.json"),
        JSON.stringify({ version: 2, state: "pending" }),
      );

      const evidence = readWorkspaceSeedOperationEvidence(cwd);
      expect(evidence.verified).toBe(false);
      expect(evidence.error).toMatch(/without a verified manifest/);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("pairs the skip marker with the manifest in this uid's state dir", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-seed-evidence-scoped-"));
    const otherCwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-seed-evidence-other-uid-"));
    const linkedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-seed-evidence-linked-"));
    try {
      // The root manifest is absent; this uid's scoped dir holds a skip marker
      // next to a refused manifest. The refusal wins.
      const scopedDir = path.join(cwd, ".paperclip", `uid-${RUNTIME_UID}`);
      await fs.mkdir(scopedDir, { recursive: true });
      await fs.writeFile(path.join(scopedDir, ".env"), "");
      await fs.writeFile(path.join(scopedDir, "seed-skip-no-source"), "{}\n");
      await fs.writeFile(path.join(scopedDir, "seed-manifest.json"), completeSeedManifest({ seedMode: "minimal-no-secrets" }));
      let evidence = readWorkspaceSeedOperationEvidence(cwd);
      expect(evidence.verified).toBe(false);
      expect(evidence.error).toContain(path.join(scopedDir, "seed-manifest.json"));
      expect(evidence.metadata).toMatchObject({ seedState: "unreadable", seedFailurePhase: "seed_manifest_unreadable" });
      expect(evidence.metadata.seedSkippedNoSource).toBeUndefined();

      // Without a manifest in that dir its own marker is the evidence.
      await fs.rm(path.join(scopedDir, "seed-manifest.json"));
      evidence = readWorkspaceSeedOperationEvidence(cwd);
      expect(evidence.verified).toBe(true);
      expect(evidence.metadata).toMatchObject({ seedState: "skipped-no-source", seedSkippedNoSource: true });

      // Another uid's skip marker is not evidence for this uid's state dir.
      const otherDir = path.join(otherCwd, ".paperclip", `uid-${RUNTIME_UID + 1}`);
      await fs.mkdir(otherDir, { recursive: true });
      await fs.writeFile(path.join(otherDir, ".env"), "");
      await fs.writeFile(path.join(otherDir, "seed-skip-no-source"), "{}\n");
      evidence = readWorkspaceSeedOperationEvidence(otherCwd);
      expect(evidence.verified).toBe(false);
      expect(evidence.metadata.seedState).toBe("absent");

      // A `.paperclip` link is refused, so the marker behind it is not evidence.
      await fs.symlink(path.join(otherCwd, ".paperclip"), path.join(linkedCwd, ".paperclip"));
      await fs.writeFile(path.join(otherCwd, ".paperclip", "seed-skip-no-source"), "{}\n");
      evidence = readWorkspaceSeedOperationEvidence(linkedCwd);
      expect(evidence.verified).toBe(false);
      expect(evidence.metadata.seedState).toBe("unreadable");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
      await fs.rm(otherCwd, { recursive: true, force: true });
      await fs.rm(linkedCwd, { recursive: true, force: true });
    }
  });
});

describe("readWorkspaceSeedOperationEvidence refused manifests with a stale skip marker", () => {
  it.each(["minimal_no_secrets", "fifo"] as const)("refuses a %s manifest quickly", async (variant) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), `paperclip-runtime-seed-evidence-refused-${variant}-`));
    try {
      await fs.mkdir(path.join(cwd, ".paperclip"), { recursive: true });
      await fs.writeFile(path.join(cwd, ".paperclip", "seed-skip-no-source"), "{}\n");
      const manifestPath = path.join(cwd, ".paperclip", "seed-manifest.json");
      if (variant === "fifo") {
        expect(spawnSync("mkfifo", [manifestPath]).status).toBe(0);
      } else {
        await fs.writeFile(
          manifestPath,
          JSON.stringify({
            version: 2,
            seedMode: "minimal-no-secrets",
            state: "verified",
            phase: "validation",
            diagnostics: [{ phase: "validation", status: "verified", at: "2026-09-10T00:00:00.000Z" }],
          }),
        );
      }
      const startedAt = Date.now();
      const evidence = readWorkspaceSeedOperationEvidence(cwd);
      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(evidence.verified).toBe(false);
      expect(evidence.metadata.seedFailurePhase).toBe("seed_manifest_unreadable");
      expect(evidence.metadata.seedSkippedNoSource).toBeUndefined();
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("refreshRemoteTrackingBaseRef git auth", () => {
  it("does not diagnose a missing remote branch as a rejected credential", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const warnings = await refreshRemoteTrackingBaseRef(repoRoot, "origin/main", async () => ({
      configArgs: [],
      env: { GIT_TERMINAL_PROMPT: "0" },
      source: "server_environment",
      secretName: null,
    }));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("couldn't find remote ref refs/heads/main");
    expect(warnings[0]).toContain("server-environment GitHub credential");
    expect(warnings[0]).not.toContain("rejected");
    expect(warnings[0]).not.toContain("authenticated with");
  });

  it("offers the remote URL to the provider and keeps ambient behavior when it returns null", async () => {
    const { remotePath, repoRoot } = await createClonedRepoWithRemote();
    const offeredUrls: string[] = [];
    const warnings = await refreshRemoteTrackingBaseRef(repoRoot, "origin/master", async (remoteUrl) => {
      offeredUrls.push(remoteUrl);
      return null;
    });
    expect(warnings).toEqual([]);
    expect(offeredUrls).toEqual([remotePath]);
  });

  it("attributes a failed authenticated fetch to the credential that was used", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    await runGit(repoRoot, ["remote", "set-url", "origin", path.join(os.tmpdir(), "paperclip-missing-remote", "repo.git")]);
    const warnings = await refreshRemoteTrackingBaseRef(repoRoot, "origin/master", async () => ({
      configArgs: [],
      env: { GIT_TERMINAL_PROMPT: "0" },
      source: "company_secret",
      secretName: "GH_TOKEN",
    }));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Could not refresh base ref origin/master");
    expect(warnings[0]).toContain("the GH_TOKEN company-secret GitHub credential");
  });

  it("keeps the unauthenticated failure warning credential-free without a provider", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    await runGit(repoRoot, ["remote", "set-url", "origin", path.join(os.tmpdir(), "paperclip-missing-remote", "repo.git")]);
    const warnings = await refreshRemoteTrackingBaseRef(repoRoot, "origin/master");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Could not refresh base ref origin/master");
    expect(warnings[0]).not.toContain("GitHub credential");
  });
});

describe("ensureServerWorkspaceLinksCurrent", () => {
  it("relinks stale server workspace dependencies inside the current repo root", async () => {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-links-"));
    const staleRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-links-stale-"));
    const serverNodeModulesScopeDir = path.join(repoRoot, "server", "node_modules", "@paperclipai");
    const expectedPackageDir = path.join(repoRoot, "packages", "db");
    const stalePackageDir = path.join(staleRoot, "db");

    await fs.mkdir(path.join(repoRoot, "server"), { recursive: true });
    await fs.mkdir(expectedPackageDir, { recursive: true });
    await fs.mkdir(stalePackageDir, { recursive: true });
    await fs.mkdir(serverNodeModulesScopeDir, { recursive: true });
    await fs.writeFile(path.join(repoRoot, ".git"), "gitdir: /tmp/paperclip-main/.git/worktrees/runtime-links\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n  - server\n", "utf8");
    await fs.writeFile(
      path.join(repoRoot, "server", "package.json"),
      JSON.stringify({
        name: "@paperclipai/server",
        dependencies: {
          "@paperclipai/db": "workspace:*",
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(expectedPackageDir, "package.json"),
      JSON.stringify({ name: "@paperclipai/db" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(stalePackageDir, "package.json"),
      JSON.stringify({ name: "@paperclipai/db" }),
      "utf8",
    );
    await fs.symlink(stalePackageDir, path.join(serverNodeModulesScopeDir, "db"));

    await ensureServerWorkspaceLinksCurrent(path.join(repoRoot, "server"));
    expect(await fs.realpath(path.join(serverNodeModulesScopeDir, "db"))).toBe(await fs.realpath(expectedPackageDir));
  });

  it("skips relinking when server workspace dependencies already point at the repo", async () => {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-links-current-"));
    const serverNodeModulesScopeDir = path.join(repoRoot, "server", "node_modules", "@paperclipai");
    const expectedPackageDir = path.join(repoRoot, "packages", "db");

    await fs.mkdir(path.join(repoRoot, "server"), { recursive: true });
    await fs.mkdir(expectedPackageDir, { recursive: true });
    await fs.mkdir(serverNodeModulesScopeDir, { recursive: true });
    await fs.writeFile(path.join(repoRoot, ".git"), "gitdir: /tmp/paperclip-main/.git/worktrees/runtime-links-current\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n  - server\n", "utf8");
    await fs.writeFile(
      path.join(repoRoot, "server", "package.json"),
      JSON.stringify({
        name: "@paperclipai/server",
        dependencies: {
          "@paperclipai/db": "workspace:*",
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(expectedPackageDir, "package.json"),
      JSON.stringify({ name: "@paperclipai/db" }),
      "utf8",
    );
    await fs.symlink(expectedPackageDir, path.join(serverNodeModulesScopeDir, "db"));

    await ensureServerWorkspaceLinksCurrent(path.join(repoRoot, "server"));
  });

  it("skips relinking outside linked git worktrees", async () => {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-links-non-worktree-"));
    const staleRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-links-non-worktree-stale-"));
    const serverNodeModulesScopeDir = path.join(repoRoot, "server", "node_modules", "@paperclipai");
    const expectedPackageDir = path.join(repoRoot, "packages", "db");
    const stalePackageDir = path.join(staleRoot, "db");

    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, "server"), { recursive: true });
    await fs.mkdir(expectedPackageDir, { recursive: true });
    await fs.mkdir(stalePackageDir, { recursive: true });
    await fs.mkdir(serverNodeModulesScopeDir, { recursive: true });
    await fs.writeFile(path.join(repoRoot, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n  - server\n", "utf8");
    await fs.writeFile(
      path.join(repoRoot, "server", "package.json"),
      JSON.stringify({
        name: "@paperclipai/server",
        dependencies: {
          "@paperclipai/db": "workspace:*",
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(expectedPackageDir, "package.json"),
      JSON.stringify({ name: "@paperclipai/db" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(stalePackageDir, "package.json"),
      JSON.stringify({ name: "@paperclipai/db" }),
      "utf8",
    );
    await fs.symlink(stalePackageDir, path.join(serverNodeModulesScopeDir, "db"));

    await ensureServerWorkspaceLinksCurrent(path.join(repoRoot, "server"));
    expect(await fs.realpath(path.join(serverNodeModulesScopeDir, "db"))).toBe(await fs.realpath(stalePackageDir));
  });
});

describe("realizeExecutionWorkspace", () => {
  it.each(["primary", "linked"] as const)("realizes from a %s checkout with separate Git metadata without adopting its unrelated parent", async sourceKind => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-separate-owner-"));
    try {
      const wrongOwner = path.join(root, "wrong-owner"), primary = path.join(root, "source");
      const common = path.join(wrongOwner, "separate-metadata");
      await fs.mkdir(wrongOwner);
      await runGit(wrongOwner, ["init", "-b", "main"]);
      await runGit(wrongOwner, ["config", "user.email", "test@example.test"]);
      await runGit(wrongOwner, ["config", "user.name", "Test"]);
      await fs.writeFile(path.join(wrongOwner, "wrong.txt"), "UNRELATED_PARENT_BYTES");
      await runGit(wrongOwner, ["add", "."]);
      await runGit(wrongOwner, ["commit", "-m", "unrelated"]);
      await execFileAsync("git", ["init", "-b", "main", "--separate-git-dir", common, primary]);
      await runGit(primary, ["config", "user.email", "test@example.test"]);
      await runGit(primary, ["config", "user.name", "Test"]);
      await fs.writeFile(path.join(primary, "source.txt"), "AUTHORIZED_SOURCE_BYTES");
      await runGit(primary, ["add", "."]);
      await runGit(primary, ["commit", "-m", "source"]);
      const source = sourceKind === "primary" ? primary : path.join(root, "linked-source");
      if (sourceKind === "linked") await runGit(primary, ["worktree", "add", "-b", "linked-source", source]);
      const wrongHead = await readGit(wrongOwner, ["rev-parse", "HEAD"]);
      const expectedHead = await readGit(source, ["rev-parse", "HEAD"]);
      const workspace = await realizeWorktreeForTest(source, "HEAD");
      expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(expectedHead);
      expect(await fs.readFile(path.join(workspace.cwd, "source.txt"), "utf8")).toBe("AUTHORIZED_SOURCE_BYTES");
      await expect(fs.stat(path.join(workspace.cwd, "wrong.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readGit(wrongOwner, ["rev-parse", "HEAD"])).toBe(wrongHead);
      expect(await readGit(wrongOwner, ["branch", "--list", workspace.branchName!])).toBe("");
      expect(await fs.realpath(path.resolve(workspace.cwd, await readGit(workspace.cwd, ["rev-parse", "--git-common-dir"])))).toBe(await fs.realpath(common));
      const reused = await realizeWorktreeForTest(source, "HEAD");
      expect(reused.cwd).toBe(workspace.cwd);
      expect(reused.created).toBe(false);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it("defaults new git worktrees to freshly fetched origin/master", async () => {
    const sourceRepo = await createTempRepo("master");
    const remoteDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-remote-"));
    const remotePath = path.join(remoteDir, "paperclip.git");
    await execFileAsync("git", ["clone", "--bare", sourceRepo, remotePath]);

    const cloneRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-clone-"));
    const repoRoot = path.join(cloneRoot, "paperclip");
    await execFileAsync("git", ["clone", remotePath, repoRoot]);
    await runGit(repoRoot, ["config", "user.email", "paperclip@example.com"]);
    await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);

    await fs.writeFile(path.join(sourceRepo, "auth-fix.txt"), "cookie fix\n", "utf8");
    await runGit(sourceRepo, ["add", "auth-fix.txt"]);
    await runGit(sourceRepo, ["commit", "-m", "Add auth fix"]);
    await runGit(sourceRepo, ["push", remotePath, "master"]);
    const expectedRemoteHead = await readGit(sourceRepo, ["rev-parse", "master"]);
    expect(await readGit(repoRoot, ["rev-parse", "origin/master"])).not.toBe(expectedRemoteHead);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: null,
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(workspace.baseRefSha).toBe(expectedRemoteHead);
    expect(await readGit(repoRoot, ["rev-parse", "origin/master"])).toBe(expectedRemoteHead);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(expectedRemoteHead);
  });

  it("creates and reuses a git worktree for an issue-scoped branch", async () => {
    const repoRoot = await createTempRepo();
    const realizationInput = {
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    } satisfies Parameters<typeof realizeExecutionWorkspace>[0];

    const first = await realizeExecutionWorkspace(realizationInput);

    expect(first.strategy).toBe("git_worktree");
    expect(first.created).toBe(true);
    expect(first.branchCreatedByRuntime).toBe(true);
    expect(first.branchName).toBe("PAP-447-add-worktree-support");
    expect(first.cwd).toContain(path.join(".paperclip", "worktrees"));
    await expect(fs.stat(path.join(first.cwd, ".git"))).resolves.toBeTruthy();

    const second = await realizeExecutionWorkspace({
      ...realizationInput,
      recordedBranchOwnership: {
        branchName: first.branchName!,
        createdByRuntime: first.branchCreatedByRuntime,
      },
    });

    expect(second.created).toBe(false);
    expect(second.branchCreatedByRuntime).toBe(true);
    expect(second.cwd).toBe(first.cwd);
    expect(second.branchName).toBe(first.branchName);
  });

  it("provisions a fresh worktree after only the missing worktree registration is pruned", async () => {
    const repoRoot = await createTempRepo();
    const keeperPath = path.join(path.dirname(repoRoot), `keeper-${randomUUID()}`);
    const otherMissingPath = path.join(path.dirname(repoRoot), `other-missing-${randomUUID()}`);
    await runGit(repoRoot, ["worktree", "add", "-b", "keeper", keeperPath, "HEAD"]);
    await runGit(repoRoot, ["worktree", "add", "-b", "other-missing", otherMissingPath, "HEAD"]);
    const realizationInput = {
      base: {
        baseCwd: repoRoot,
        source: "project_primary" as const,
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    } satisfies Parameters<typeof realizeExecutionWorkspace>[0];
    const first = await realizeExecutionWorkspace(realizationInput);
    await fs.rm(first.cwd, { recursive: true, force: true });
    await fs.rm(otherMissingPath, { recursive: true, force: true });

    const recovered = await realizeExecutionWorkspace({
      ...realizationInput,
      recordedBranchOwnership: {
        branchName: first.branchName!,
        createdByRuntime: true,
      },
    });

    expect(recovered.cwd).toBe(first.cwd);
    await expect(fs.stat(recovered.cwd)).resolves.toBeTruthy();
    expect(await readGit(recovered.cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(first.branchName);
    const listed = await readGit(repoRoot, ["worktree", "list", "--porcelain"]);
    expect(listed).toContain(keeperPath);
    expect(listed).toContain(otherMissingPath);
    await expect(fs.stat(keeperPath)).resolves.toBeTruthy();
    await expect(fs.stat(otherMissingPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains the project provision command when an issue overrides its base branch", async () => {
    const repoRoot = await createTempRepo();
    await fs.mkdir(path.join(repoRoot, "scripts"));
    await fs.writeFile(
      path.join(repoRoot, "scripts", "provision-worktree.sh"),
      "#!/usr/bin/env bash\necho 'Unexpected repository provision fallback' >&2\nexit 1\n",
    );
    await runGit(repoRoot, ["add", "scripts/provision-worktree.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add fallback provisioner"]);
    await runGit(repoRoot, ["branch", "release"]);
    const config = buildExecutionWorkspaceAdapterConfig({
      agentConfig: {},
      projectPolicy: parseProjectExecutionWorkspacePolicy({
        enabled: true,
        defaultMode: "isolated_workspace",
        workspaceStrategy: { type: "git_worktree", baseRef: "main", provisionCommand: "true" },
      }),
      issueSettings: parseIssueExecutionWorkspaceSettings({
        mode: "isolated_workspace",
        workspaceStrategy: { type: "git_worktree", baseRef: "release" },
      }),
      mode: "isolated_workspace",
      legacyUseProjectWorkspace: null,
    });
    try {
      const workspace = await realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        config,
        issue: { id: "issue-1", identifier: "TEST-1", title: "Keep project setup" },
        agent: { id: "agent-1", name: "Test agent", companyId: "company-1" },
      });
      expect(workspace.created).toBe(true);
      expect(workspace.baseRefSha).toBe(await readGit(repoRoot, ["rev-parse", "release"]));
      await expect(fs.stat(path.join(workspace.cwd, ".git"))).resolves.toBeTruthy();
    } finally {
      await fs.rm(repoRoot, { recursive: true, force: true });
    }
  });

  it("names a failed project provision command with its exit status and output (CF1)", async () => {
    const repoRoot = await createTempRepo();
    const config = buildExecutionWorkspaceAdapterConfig({
      agentConfig: {},
      projectPolicy: parseProjectExecutionWorkspacePolicy({
        enabled: true,
        defaultMode: "isolated_workspace",
        workspaceStrategy: { type: "git_worktree", baseRef: "main", provisionCommand: "bash ./scripts/missing-provisioner.sh" },
      }),
      issueSettings: null,
      mode: "isolated_workspace",
      legacyUseProjectWorkspace: null,
    });
    try {
      const failure = await realizeExecutionWorkspace({
        base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
        config,
        issue: { id: "issue-1", identifier: "TEST-1", title: "Broken setup" },
        agent: { id: "agent-1", name: "Test agent", companyId: "company-1" },
      }).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(setupCommandFailureResultJson(failure)).toEqual({ setupCommandFailure: {
        step: "workspace_provision", command: "bash ./scripts/missing-provisioner.sh", exitCode: 127,
        output: expect.stringContaining("No such file or directory"),
        message: expect.stringMatching(/^The project's workspace provision command "bash \.\/scripts\/missing-provisioner\.sh" failed with exit code 127: .*No such file or directory/),
      } });
    } finally {
      await fs.rm(repoRoot, { recursive: true, force: true });
    }
  });

  it.each([false, true])("realizes a plain Paperclip checkout without a local seed instance (image default env: %s)", async (defaultConfigInEnv) => {
    const repoRoot = await createTempRepo();
    const paperclipHome = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-env-only-home-")));
    const previousEnv = {
      PAPERCLIP_HOME: process.env.PAPERCLIP_HOME,
      PAPERCLIP_CONFIG: process.env.PAPERCLIP_CONFIG,
      PAPERCLIP_INSTANCE_ID: process.env.PAPERCLIP_INSTANCE_ID,
    };
    try {
      await fs.mkdir(path.join(repoRoot, "scripts"));
      await fs.copyFile(provisionWorktreeScriptPath, path.join(repoRoot, "scripts", "provision-worktree.sh"));
      await runGit(repoRoot, ["add", "scripts/provision-worktree.sh"]);
      await runGit(repoRoot, ["commit", "-m", "Add Paperclip worktree provisioner"]);
      process.env.PAPERCLIP_HOME = paperclipHome;
      process.env.PAPERCLIP_INSTANCE_ID = "default";
      if (defaultConfigInEnv) process.env.PAPERCLIP_CONFIG = path.join(paperclipHome, "instances", "default", "config.json");
      else delete process.env.PAPERCLIP_CONFIG;

      const workspace = await realizeWorktreeForTest(repoRoot, "HEAD");

      expect(workspace.strategy).toBe("git_worktree");
      expect(workspace.created).toBe(true);
      expect(await readGit(workspace.cwd, ["branch", "--show-current"])).toBe(workspace.branchName);
      // Fork: without a local seed instance the provisioner writes a
      // self-contained isolated config into the worktree (config.json/.env
      // may exist); upstream #14810's config-less plain checkout is not
      // taken. No seed state may be written and the ambient home stays empty.
      for (const file of ["seed-manifest.json", "seed-pending", "seed-complete"]) {
        expect(existsSync(path.join(workspace.cwd, ".paperclip", file))).toBe(false);
      }
      expect(await fs.readdir(paperclipHome)).toEqual([]);
    } finally {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(repoRoot, { recursive: true, force: true });
      await fs.rm(paperclipHome, { recursive: true, force: true });
    }
  });

  it("defaults the repo-provided worktree provisioner for git worktree strategies", async () => {
    const repoRoot = await createTempRepo();
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "provision-worktree.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "mkdir -p .paperclip",
        "printf 'provisioned\\n' > .paperclip/default-provision-ran",
        "",
      ].join("\n"),
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/provision-worktree.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add repository worktree provisioner"]);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-default-provision",
        identifier: "PAP-17684",
        title: "Default worktree provisioning",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(
      fs.readFile(path.join(workspace.cwd, ".paperclip", "default-provision-ran"), "utf8"),
    ).resolves.toBe("provisioned\n");
  });

  it("warns when reusing a git worktree whose base ref has advanced", async () => {
    const repoRoot = await createTempRepo();

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "main",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });
    expect(initial.baseRefSha).toMatch(/^[0-9a-f]{40}$/);

    await fs.writeFile(path.join(repoRoot, "server-auth-fix.txt"), "cookie fix\n", "utf8");
    await runGit(repoRoot, ["add", "server-auth-fix.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add auth runtime fix"]);

    const reused = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "main",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(reused.created).toBe(false);
    expect(reused.cwd).toBe(initial.cwd);
    expect(reused.warnings).toEqual([
      expect.stringContaining("is behind main by 1 commit"),
    ]);
  });

  it("bases a fresh worktree on origin/master even when local master has unpushed commits", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const originHead = await readGit(repoRoot, ["rev-parse", "origin/master"]);

    await fs.writeFile(path.join(repoRoot, "unpushed.txt"), "local only\n", "utf8");
    await runGit(repoRoot, ["add", "unpushed.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Unpushed local work"]);
    const localHead = await readGit(repoRoot, ["rev-parse", "master"]);
    expect(localHead).not.toBe(originHead);

    const workspace = await realizeWorktreeForTest(repoRoot, null);

    expect(workspace.baseRefSha).toBe(originHead);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(originHead);
  });

  it("restores a base repo left on a task branch before cutting a worktree from it", async () => {
    // SUP-11285: the primary clone is an ancestor of every agent worktree and the
    // only checkout holding the default branch, so agents use it as scratch and
    // leave it parked. Tidy it on the way past — without blocking the dispatch.
    const { repoRoot } = await createClonedRepoWithRemote();
    await runGit(repoRoot, ["checkout", "-b", "someone-elses-task-branch"]);
    await fs.writeFile(path.join(repoRoot, "README.md"), "left dirty by an agent\n", "utf8");
    expect(await readGit(repoRoot, ["status", "--porcelain"])).not.toBe("");

    const workspace = await realizeWorktreeForTest(repoRoot, "master");

    // The dispatch still got its worktree...
    expect(workspace.cwd).toBeTruthy();
    // ...and the base repo is back on its default ref with no tracked modifications.
    // Untracked entries are expected to survive: by this point `.paperclip/worktrees`
    // exists and is untracked in this repo, and removing it would delete the very
    // worktree this dispatch just created.
    expect(await readGit(repoRoot, ["symbolic-ref", "--short", "HEAD"])).toBe("master");
    const trackedDirt = (await readGit(repoRoot, ["status", "--porcelain"]))
      .split("\n")
      .filter((line) => line.trim().length > 0 && !line.startsWith("??"));
    expect(trackedDirt).toEqual([]);
    expect(workspace.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("was restored to")]),
    );

    // Nothing was discarded: the modification is recoverable from a rescue ref.
    const rescueRefs = (await readGit(repoRoot, [
      "for-each-ref", "--format=%(refname)", "refs/paperclip/rescue/base-repo",
    ])).split("\n").filter(Boolean);
    expect(rescueRefs.some((ref) => ref.endsWith("/worktree"))).toBe(true);
    expect(rescueRefs.some((ref) => ref.endsWith("/head"))).toBe(true);
  });

  it("leaves untracked files in the base repo alone while restoring it", async () => {
    // The worktrees live at <repoRoot>/.paperclip/worktrees and are untracked in
    // some repos on this fleet, so anything that removes untracked content from
    // the base repo would delete live agent workspaces. Never do that.
    const { repoRoot } = await createClonedRepoWithRemote();
    await runGit(repoRoot, ["checkout", "-b", "parked"]);
    const untracked = path.join(repoRoot, "untracked-keepme.txt");
    await fs.writeFile(untracked, "not ours to delete\n", "utf8");

    await realizeWorktreeForTest(repoRoot, "master");

    expect(await readGit(repoRoot, ["symbolic-ref", "--short", "HEAD"])).toBe("master");
    expect(existsSync(untracked)).toBe(true);
  });

  it("fast-forwards a clean base repo that is behind the base ref", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();
    const advancedHead = await advanceRemoteMaster(sourceRepo, remotePath, "advanced-file.txt");

    const untracked = path.join(repoRoot, "untracked-keepme.txt");
    await fs.writeFile(untracked, "not ours to delete\n", "utf8");

    await realizeWorktreeForTest(repoRoot, "master");

    expect(await readGit(repoRoot, ["rev-parse", "HEAD"])).toBe(advancedHead);
    expect(await readGit(repoRoot, ["rev-parse", "origin/master"])).toBe(advancedHead);
    expect(existsSync(untracked)).toBe(true);
    expect(await readGit(repoRoot, ["symbolic-ref", "--short", "HEAD"])).toBe("master");
  });

  describe("base repo hygiene decision", () => {
    it("returns ok when the base repo is cleanly detached at the base ref", () => {
      expect(
        resolveBaseRepoHygieneDecision({
          currentBranch: null,
          defaultRef: "main",
          dirtyTrackedPathCount: 0,
          unmergedPathCount: 0,
          headSha: "abc123",
          baseRefSha: "abc123",
        }),
      ).toEqual({ action: "ok" });
    });

    it("still restores a base repo detached at a different commit", () => {
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: null,
        defaultRef: "main",
        dirtyTrackedPathCount: 0,
        unmergedPathCount: 0,
        headSha: "abc123",
        baseRefSha: "def456",
      });
      expect(decision.action).toBe("restore");
      if (decision.action === "restore") {
        expect(decision.reasons).toEqual(expect.arrayContaining([expect.stringContaining("detached HEAD")]));
      }
    });

    it("still restores a base repo on a named non-default branch", () => {
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: "feature-branch",
        defaultRef: "main",
        dirtyTrackedPathCount: 0,
        unmergedPathCount: 0,
        headSha: "abc123",
        baseRefSha: "def456",
      });
      expect(decision.action).toBe("restore");
      if (decision.action === "restore") {
        expect(decision.reasons).toEqual(
          expect.arrayContaining([expect.stringContaining('"feature-branch" instead of "main"')]),
        );
      }
    });

    it("still restores a base repo with unmerged paths", () => {
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: "main",
        defaultRef: "main",
        dirtyTrackedPathCount: 0,
        unmergedPathCount: 2,
        headSha: "abc123",
        baseRefSha: "abc123",
      });
      expect(decision.action).toBe("restore");
      if (decision.action === "restore") {
        expect(decision.reasons).toEqual(
          expect.arrayContaining([expect.stringContaining("2 unmerged path(s)")]),
        );
        expect(decision.snapshotTrackedChanges).toBe(true);
      }
    });

    it("still restores a base repo detached at baseRef but with dirty tracked paths", () => {
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: null,
        defaultRef: "main",
        dirtyTrackedPathCount: 3,
        unmergedPathCount: 0,
        headSha: "abc123",
        baseRefSha: "abc123",
      });
      expect(decision.action).toBe("restore");
      if (decision.action === "restore") {
        expect(decision.reasons).toEqual(
          expect.arrayContaining([expect.stringContaining("3 modified tracked path(s)")]),
        );
        expect(decision.snapshotTrackedChanges).toBe(true);
      }
    });

    it("falls back to branch-name behaviour when SHAs are unknown", () => {
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: null,
        defaultRef: "main",
        dirtyTrackedPathCount: 0,
        unmergedPathCount: 0,
        headSha: null,
        baseRefSha: null,
      });
      expect(decision.action).toBe("restore");
      if (decision.action === "restore") {
        expect(decision.reasons).toEqual(
          expect.arrayContaining([expect.stringContaining("detached HEAD")]),
        );
      }
    });

    it("returns fastForward when clean, on default ref, and behind", () => {
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: "main",
        defaultRef: "main",
        dirtyTrackedPathCount: 0,
        unmergedPathCount: 0,
        headSha: "abc123",
        baseRefSha: "def456",
        headBehindBaseRef: true,
      });
      expect(decision).toEqual({ action: "fastForward" });
    });

    it("still restores when dirty tracked and behind", () => {
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: "main",
        defaultRef: "main",
        dirtyTrackedPathCount: 1,
        unmergedPathCount: 0,
        headSha: "abc123",
        baseRefSha: "def456",
        headBehindBaseRef: true,
      });
      expect(decision.action).toBe("restore");
      if (decision.action === "restore") {
        expect(decision.reasons).toEqual(
          expect.arrayContaining([expect.stringContaining("1 modified tracked path(s)")]),
        );
        expect(decision.snapshotTrackedChanges).toBe(true);
      }
    });

    it("returns ok when ahead/behind counts are unknown", () => {
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: "main",
        defaultRef: "main",
        dirtyTrackedPathCount: 0,
        unmergedPathCount: 0,
        headSha: "abc123",
        baseRefSha: "def456",
        headBehindBaseRef: false,
      });
      expect(decision).toEqual({ action: "ok" });
    });

    it("returns diverged when ahead and behind counts are both positive", () => {
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: "main",
        defaultRef: "main",
        dirtyTrackedPathCount: 0,
        unmergedPathCount: 0,
        headSha: "a",
        baseRefSha: "b",
        headBehindBaseRef: false,
        aheadCount: 1,
        behindCount: 85,
        aheadCommitSubjects: ["docs(...)"],
      });
      expect(decision).toEqual({
        action: "diverged",
        aheadCount: 1,
        behindCount: 85,
        aheadCommitSubjects: ["docs(...)"],
      });
    });

    it("returns ok (silent) when ahead-only with behind=0", () => {
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: "main",
        defaultRef: "main",
        dirtyTrackedPathCount: 0,
        unmergedPathCount: 0,
        headSha: "a",
        baseRefSha: "b",
        headBehindBaseRef: false,
        aheadCount: 3,
        behindCount: 0,
        aheadCommitSubjects: ["feat: something"],
      });
      expect(decision).toEqual({ action: "ok" });
    });

    it("returns ok when diverged (not behind)", () => {
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: "main",
        defaultRef: "main",
        dirtyTrackedPathCount: 0,
        unmergedPathCount: 0,
        headSha: "abc123",
        baseRefSha: "def456",
        headBehindBaseRef: false,
      });
      expect(decision).toEqual({ action: "ok" });
    });
  });

  it("warns when the base repo is ahead of the base ref (clean, not behind)", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    await fs.writeFile(path.join(repoRoot, "ahead.txt"), "ahead\n", "utf8");
    await runGit(repoRoot, ["add", "ahead.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Ahead commit"]);

    const workspace = await realizeWorktreeForTest(repoRoot, "master");
    const aheadWarning = workspace.warnings.find((w) =>
      w.includes("is ahead of") && w.includes("commit(s) ahead"),
    );
    expect(aheadWarning).toBeDefined();
    expect(aheadWarning).toContain(repoRoot);
    expect(aheadWarning).toContain("1 commit(s) ahead");
    expect(aheadWarning).toContain("Ahead commits: Ahead commit");
  });

  it("warns when the base repo has diverged from the base ref (ahead and behind)", async () => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote();
    await fs.writeFile(path.join(repoRoot, "ahead.txt"), "ahead\n", "utf8");
    await runGit(repoRoot, ["add", "ahead.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Ahead commit"]);
    await runGit(repoRoot, ["push", remotePath, "master"]);

    await runGit(repoRoot, ["reset", "--hard", "HEAD~1"]);
    await fs.writeFile(path.join(repoRoot, "diverged.txt"), "diverged\n", "utf8");
    await runGit(repoRoot, ["add", "diverged.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Diverged commit"]);

    const workspace = await realizeWorktreeForTest(repoRoot, "master");
    const divergedWarning = workspace.warnings.find((w) =>
      w.includes("has diverged from") && w.includes("behind"),
    );
    expect(divergedWarning).toBeDefined();
    expect(divergedWarning).toContain(repoRoot);
    expect(divergedWarning).toContain("1 ahead");
    expect(divergedWarning).toContain("1 behind");
    expect(divergedWarning).toContain("Ahead commits: Diverged commit");
  });

  it("resets a base repo whose ahead content is already upstream, even when the upstream window exceeds the old 1000-commit cap", async () => {
    // SUP-15572 regression: a base repo more than 1000 commits behind its base ref
    // could never self-heal — the old proof bailed on the window cap before inspecting
    // a single commit. The proof is now content, so a fully-duplicate ahead set resets
    // regardless of how far behind the base is.
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();

    // Seed one real upstream commit that the local ahead commit will mirror...
    await fs.writeFile(path.join(sourceRepo, "dup.txt"), "dup\n", "utf8");
    await runGit(sourceRepo, ["add", "dup.txt"]);
    await runGit(sourceRepo, ["commit", "-m", "upstream dup"]);
    // ...and one real upstream change to a base file, so the base repo is genuinely
    // behind on content it has not synced. This is the incident shape: the two trees
    // differ, so a naive whole-tree comparison would refuse and re-freeze the repo.
    await fs.writeFile(path.join(sourceRepo, "drift.txt"), "drifted\n", "utf8");
    await runGit(sourceRepo, ["add", "drift.txt"]);
    await runGit(sourceRepo, ["commit", "-q", "-m", "upstream drift"]);
    // ...then push the base repo far past the old 1000-commit cap.
    for (let i = 0; i < 1000; i += 1) {
      await runGit(sourceRepo, ["commit", "--allow-empty", "-q", "-m", `upstream filler ${i}`]);
    }
    await runGit(sourceRepo, ["push", remotePath, "master"]);
    const remoteTip = await readGit(sourceRepo, ["rev-parse", "master"]);

    // Local: the SAME content as a local-only ahead commit. The base repo is now 1
    // ahead and 1002 behind, and its tree differs from the remote tip (drift.txt is
    // only upstream).
    await fs.writeFile(path.join(repoRoot, "dup.txt"), "dup\n", "utf8");
    await runGit(repoRoot, ["add", "dup.txt"]);
    await runGit(repoRoot, ["commit", "-m", "local dup (already upstream)"]);

    // Guard: the trees really do differ, so the reset below cannot be the trivial
    // "identical trees" case — it is the scoped content proof doing the work.
    expect(await readGit(sourceRepo, ["rev-parse", "master:drift.txt"])).toMatch(/^[0-9a-f]{40}$/);
    await expect(readGit(repoRoot, ["rev-parse", "HEAD:drift.txt"])).rejects.toThrow();

    const workspace = await realizeWorktreeForTest(repoRoot, "master");
    const resetWarning = workspace.warnings.find((w) => w.includes("was reset to") && w.includes("master"));
    expect(resetWarning).toBeDefined();
    expect(resetWarning).toContain("carried only content already at the base ref");
    // The warn-only fallback did NOT fire: the reset, not a divergence warning, ran.
    expect(workspace.warnings.some((w) => w.includes("has diverged from"))).toBe(false);
    // And the base repo's HEAD actually moved to the remote tip.
    expect(await readGit(repoRoot, ["rev-parse", "HEAD"])).toBe(remoteTip);
  }, 90_000);

  it("still preserves local commits when the ahead content is unique, even past the old 1000-commit window", async () => {
    // Fail-closed guard: removing the window cap must not turn "far behind" into
    // "auto reset". A genuinely-unique ahead commit is preserved, not discarded.
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();

    await fs.writeFile(path.join(sourceRepo, "dup.txt"), "dup\n", "utf8");
    await runGit(sourceRepo, ["add", "dup.txt"]);
    await runGit(sourceRepo, ["commit", "-m", "upstream dup"]);
    for (let i = 0; i < 1000; i += 1) {
      await runGit(sourceRepo, ["commit", "--allow-empty", "-q", "-m", `upstream filler ${i}`]);
    }
    await runGit(sourceRepo, ["push", remotePath, "master"]);

    // Local: content that is NOT upstream.
    await fs.writeFile(path.join(repoRoot, "unique.txt"), "only-here\n", "utf8");
    await runGit(repoRoot, ["add", "unique.txt"]);
    await runGit(repoRoot, ["commit", "-m", "local unique work"]);
    const localTipBefore = await readGit(repoRoot, ["rev-parse", "HEAD"]);

    const workspace = await realizeWorktreeForTest(repoRoot, "master");
    const divergedWarning = workspace.warnings.find((w) =>
      w.includes("has diverged from") && w.includes("behind"),
    );
    expect(divergedWarning).toBeDefined();
    expect(divergedWarning).toContain("Local commits preserved");
    expect(workspace.warnings.some((w) => w.includes("was reset to"))).toBe(false);
    // HEAD did not move: nothing was reset.
    expect(await readGit(repoRoot, ["rev-parse", "HEAD"])).toBe(localTipBefore);
  }, 90_000);

  it("does not emit an ahead/diverged warning when the base repo is clean and in sync", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const workspace = await realizeWorktreeForTest(repoRoot, "master");
    const aheadWarning = workspace.warnings.find((w) => w.includes("is ahead of"));
    expect(aheadWarning).toBeUndefined();
  });

  it("does not emit an ahead/diverged warning when the base repo is clean and behind (fastForward)", async () => {
    const { repoRoot, remotePath } = await createClonedRepoWithRemote();
    await fs.writeFile(path.join(repoRoot, "remote.txt"), "remote\n", "utf8");
    await runGit(repoRoot, ["add", "remote.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Remote commit"]);
    await runGit(repoRoot, ["push", remotePath, "master"]);
    await runGit(repoRoot, ["reset", "--hard", "HEAD~1"]);

    const workspace = await realizeWorktreeForTest(repoRoot, "master");
    expect(workspace.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("was fast-forwarded to")]),
    );
    const aheadWarning = workspace.warnings.find((w) => w.includes("is ahead of"));
    expect(aheadWarning).toBeUndefined();
  });

  it("does not emit an ahead/diverged warning when the base repo is dirty (restore)", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    await fs.writeFile(path.join(repoRoot, "README.md"), "dirty\n", "utf8");
    const workspace = await realizeWorktreeForTest(repoRoot, "master");
    expect(workspace.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("was restored to")]),
    );
    const aheadWarning = workspace.warnings.find((w) => w.includes("is ahead of"));
    expect(aheadWarning).toBeUndefined();
  });

  it("does not restore a base repo already at the base ref on a second dispatch (detached HEAD case)", async () => {
    // F1: when the default branch is held by an agent worktree, the first dispatch
    // detaches at the base ref. The second dispatch must see HEAD === baseRefSha and
    // skip the restore entirely — no "was restored to" warning, no new rescue ref.
    const { repoRoot } = await createClonedRepoWithRemote();
    const stealer = path.join(repoRoot, "..", "master-stealer");
    await runGit(repoRoot, ["checkout", "-b", "parked-elsewhere"]);
    await fs.writeFile(path.join(repoRoot, "extra.txt"), "extra\n", "utf8");
    await runGit(repoRoot, ["add", "extra.txt"]);
    await runGit(repoRoot, ["commit", "-m", "extra commit"]);
    await runGit(repoRoot, ["worktree", "add", stealer, "master"]);

    const first = await realizeWorktreeForTest(repoRoot, "master");
    expect(first.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("was restored to")]),
    );
    const firstRescueRefs = (await readGit(repoRoot, [
      "for-each-ref", "--format=%(refname)", "refs/paperclip/rescue/base-repo",
    ])).split("\n").filter(Boolean);
    const firstCount = firstRescueRefs.length;
    expect(firstCount).toBeGreaterThan(0);

    const second = await realizeWorktreeForTest(repoRoot, "master");
    expect(second.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("was restored to")]),
    );
    const secondRescueRefs = (await readGit(repoRoot, [
      "for-each-ref", "--format=%(refname)", "refs/paperclip/rescue/base-repo",
    ])).split("\n").filter(Boolean);
    expect(secondRescueRefs.length).toBe(firstCount);
  });

  it("produces distinct rescue-ref prefixes for two dirty base repo restores in the same second", async () => {
    // F2: the rescue prefix must include a per-run discriminator so concurrent
    // restores within the same second do not silently overwrite each other.
    const { repoRoot } = await createClonedRepoWithRemote();

    await runGit(repoRoot, ["checkout", "-b", "dirty-one"]);
    await fs.writeFile(path.join(repoRoot, "README.md"), "modification one\n", "utf8");
    await realizeWorktreeForTest(repoRoot, "master");

    await runGit(repoRoot, ["checkout", "-b", "dirty-two"]);
    await fs.writeFile(path.join(repoRoot, "README.md"), "modification two\n", "utf8");
    await realizeWorktreeForTest(repoRoot, "master");

    const rescueRefs = (await readGit(repoRoot, [
      "for-each-ref", "--format=%(refname)", "refs/paperclip/rescue/base-repo",
    ])).split("\n").filter(Boolean);
    const prefixes = new Set(rescueRefs.map((ref) => ref.replace(/\/(head|worktree)$/, "")));
    expect(prefixes.size).toBe(2);
  });

  it("still provisions when the base repo cannot be restored", async () => {
    // Hygiene is never a gate. A base repo whose default branch is checked out in
    // another worktree cannot be returned to it, and the dispatch must not care.
    const { repoRoot } = await createClonedRepoWithRemote();
    const stealer = path.join(repoRoot, "..", "master-stealer");
    await runGit(repoRoot, ["checkout", "-b", "parked-elsewhere"]);
    await runGit(repoRoot, ["worktree", "add", stealer, "master"]);

    const workspace = await realizeWorktreeForTest(repoRoot, "master");

    expect(workspace.cwd).toBeTruthy();
    // Detached at the base ref rather than contending for a branch another
    // checkout already holds.
    expect(await readGit(repoRoot, ["rev-parse", "HEAD"]))
      .toBe(await readGit(repoRoot, ["rev-parse", "origin/master"]));
    expect(await readGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "DETACHED"))
      .toBe("DETACHED");
  });

  it("maps a configured local branch base ref to origin/<branch> for fresh worktrees", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const originHead = await readGit(repoRoot, ["rev-parse", "origin/master"]);

    await fs.writeFile(path.join(repoRoot, "unpushed.txt"), "local only\n", "utf8");
    await runGit(repoRoot, ["add", "unpushed.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Unpushed local work"]);
    const localHead = await readGit(repoRoot, ["rev-parse", "master"]);
    expect(localHead).not.toBe(originHead);

    const workspace = await realizeWorktreeForTest(repoRoot, "master");

    expect(workspace.repoRef).toBe("origin/master");
    expect(workspace.baseRefSha).toBe(originHead);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(originHead);
  });

  it("fast-forwards an unstarted reused worktree to the advanced origin/master", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();

    const initial = await realizeWorktreeForTest(repoRoot, null);
    const initialHead = await readGit(initial.cwd, ["rev-parse", "HEAD"]);

    const advancedHead = await advanceRemoteMaster(sourceRepo, remotePath, "auth-fix.txt");
    expect(advancedHead).not.toBe(initialHead);

    const reused = await realizeWorktreeForTest(repoRoot, null);

    expect(reused.created).toBe(false);
    expect(reused.cwd).toBe(initial.cwd);
    expect(await readGit(reused.cwd, ["rev-parse", "HEAD"])).toBe(advancedHead);
    expect(reused.baseRefSha).toBe(advancedHead);
    expect(reused.warnings).toEqual([
      expect.stringContaining("was fast-forwarded to"),
      expect.stringContaining("No baseRef configured"),
    ]);
  });

  it("does not reset a reused worktree that already has task commits", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();

    const initial = await realizeWorktreeForTest(repoRoot, null);
    await fs.writeFile(path.join(initial.cwd, "task-work.txt"), "in progress\n", "utf8");
    await runGit(initial.cwd, ["add", "task-work.txt"]);
    await runGit(initial.cwd, ["commit", "-m", "Task work in progress"]);
    const taskHead = await readGit(initial.cwd, ["rev-parse", "HEAD"]);

    await advanceRemoteMaster(sourceRepo, remotePath, "auth-fix.txt");

    const reused = await realizeWorktreeForTest(repoRoot, null);

    expect(reused.created).toBe(false);
    expect(await readGit(reused.cwd, ["rev-parse", "HEAD"])).toBe(taskHead);
    expect(reused.warnings).toEqual([
      expect.stringContaining("was fast-forwarded to"),
      expect.stringContaining("No baseRef configured"),
      expect.stringContaining("is behind origin/master by 1 commit"),
    ]);
  });

  it("does not reset a reused worktree with untracked changes", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();

    const initial = await realizeWorktreeForTest(repoRoot, null);
    const initialHead = await readGit(initial.cwd, ["rev-parse", "HEAD"]);
    await fs.writeFile(path.join(initial.cwd, "scratch.txt"), "uncommitted scratch\n", "utf8");

    await advanceRemoteMaster(sourceRepo, remotePath, "auth-fix.txt");

    const reused = await realizeWorktreeForTest(repoRoot, null);

    expect(reused.created).toBe(false);
    expect(await readGit(reused.cwd, ["rev-parse", "HEAD"])).toBe(initialHead);
    await expect(fs.readFile(path.join(reused.cwd, "scratch.txt"), "utf8")).resolves.toBe(
      "uncommitted scratch\n",
    );
    expect(reused.warnings).toEqual([
      expect.stringContaining("was fast-forwarded to"),
      expect.stringContaining("No baseRef configured"),
      expect.stringContaining("is behind origin/master by 1 commit"),
    ]);
  });

  it("does not reset a reused worktree with untracked changes when status.showUntrackedFiles=no", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();

    const initial = await realizeWorktreeForTest(repoRoot, null);
    const initialHead = await readGit(initial.cwd, ["rev-parse", "HEAD"]);
    // Without `--untracked-files=all`, this config hides untracked files from
    // `git status --porcelain`, which would let the clean-tree guard pass and a
    // `reset --hard` destroy the scratch file below.
    await readGit(initial.cwd, ["config", "status.showUntrackedFiles", "no"]);
    await fs.writeFile(path.join(initial.cwd, "scratch.txt"), "uncommitted scratch\n", "utf8");

    await advanceRemoteMaster(sourceRepo, remotePath, "auth-fix.txt");

    const reused = await realizeWorktreeForTest(repoRoot, null);

    expect(reused.created).toBe(false);
    expect(await readGit(reused.cwd, ["rev-parse", "HEAD"])).toBe(initialHead);
    await expect(fs.readFile(path.join(reused.cwd, "scratch.txt"), "utf8")).resolves.toBe(
      "uncommitted scratch\n",
    );
    expect(reused.warnings).toEqual([
      expect.stringContaining("was fast-forwarded to"),
      expect.stringContaining("No baseRef configured"),
      expect.stringContaining("is behind origin/master by 1 commit"),
    ]);
  });

  it("bases a fresh worktree on a remote-only branch supplied as fix/foo", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();
    const remoteSha = await pushRemoteOnlyBranch(sourceRepo, remotePath, "fix/foo", "remote-only.txt");

    // The clone never learned the branch: no local ref and no remote-tracking ref.
    await expect(readGit(repoRoot, ["rev-parse", "--verify", "fix/foo"])).rejects.toThrow();
    await expect(readGit(repoRoot, ["rev-parse", "--verify", "origin/fix/foo"])).rejects.toThrow();

    const workspace = await realizeWorktreeForTest(repoRoot, "fix/foo");

    expect(workspace.created).toBe(true);
    expect(workspace.repoRef).toBe("origin/fix/foo");
    expect(workspace.baseRefSha).toBe(remoteSha);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(remoteSha);
  });

  it("bases a fresh worktree on a remote-only branch supplied as origin/fix/foo", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();
    const remoteSha = await pushRemoteOnlyBranch(sourceRepo, remotePath, "fix/bar", "remote-only.txt");

    await expect(readGit(repoRoot, ["rev-parse", "--verify", "origin/fix/bar"])).rejects.toThrow();

    const workspace = await realizeWorktreeForTest(repoRoot, "origin/fix/bar");

    expect(workspace.created).toBe(true);
    expect(workspace.repoRef).toBe("origin/fix/bar");
    expect(workspace.baseRefSha).toBe(remoteSha);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(remoteSha);
  });

  it("stops before git worktree add when the base ref is absent on origin", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();

    const error = await realizeWorktreeForTest(repoRoot, "fix/does-not-exist").then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(UnresolvedWorkspaceBaseRefError);
    const unresolved = error as UnresolvedWorkspaceBaseRefError;
    expect(unresolved.requestedRef).toBe("fix/does-not-exist");
    expect(unresolved.recoveryIdentityRef).toBe("origin/fix/does-not-exist");
    expect(unresolved.attemptedRefs).toEqual(["origin/fix/does-not-exist"]);
    const diagnostic = readUnresolvedWorkspaceBaseRefDiagnostic(Object.freeze(unresolved));
    expect(diagnostic).toEqual({ schemaVersion: 1, remoteLookup: "resolved", authLookup: "not_requested",
      fetch: "failed", fetchExitCode: 128, fetchFailureKind: "remote_ref_not_found", refResolution: "failed", refExitCode: 128 });
    diagnostic!.fetch = "succeeded";
    expect(readUnresolvedWorkspaceBaseRefDiagnostic(unresolved)?.fetch).toBe("failed");
    expect(JSON.stringify(readUnresolvedWorkspaceBaseRefDiagnostic(unresolved))).not.toContain("fix/");
    const forged = Object.assign(new UnresolvedWorkspaceBaseRefError({ requestedRef: "private-ref",
      recoveryIdentityRef: "private-ref", attemptedRefs: [] }), { baseRefDiagnostic: diagnostic });
    expect(readUnresolvedWorkspaceBaseRefDiagnostic(forged)).toBeNull();
    // No worktree directory was created for the fresh-create path.
    await expect(
      fs.stat(path.join(repoRoot, ".paperclip", "worktrees", "PAP-447-add-worktree-support")),
    ).rejects.toThrow();
  });

  it("rejects explicit main on a master-only remote and succeeds after correcting the base ref", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const error = await realizeWorktreeForTest(repoRoot, "main").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UnresolvedWorkspaceBaseRefError);
    const unresolved = error as UnresolvedWorkspaceBaseRefError;
    expect(unresolved.requestedRef).toBe("main");
    expect(unresolved.defaultBranch).toBe("master");
    expect(unresolved.attemptedRefs).toEqual(["origin/main"]);
    expect(unresolved.fetchError).toContain("couldn't find remote ref refs/heads/main");
    expect(unresolved.message).toContain("Check that the ref exists");
    expect(unresolved.message).not.toContain("authenticated fetch");
    await expect(
      fs.stat(path.join(repoRoot, ".paperclip", "worktrees", "PAP-447-add-worktree-support")),
    ).rejects.toThrow();

    const workspace = await realizeWorktreeForTest(repoRoot, "master");
    expect(workspace.created).toBe(true);
    expect(workspace.baseRefSha).toBe(await readGit(repoRoot, ["rev-parse", "origin/master"]));
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(workspace.baseRefSha);
  });

  it("gives equivalent spellings of one absent remote ref the same recovery identity", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();

    // The unqualified form and the remote-tracking form name the same remote
    // branch. Both must map to one `recoveryIdentityRef`, so recovery does not
    // treat a spelling change as a new blocker.
    const unqualified = await realizeWorktreeForTest(repoRoot, "fix/absent").then(
      () => null,
      (caught: unknown) => caught,
    );
    const remoteTracking = await realizeWorktreeForTest(repoRoot, "origin/fix/absent").then(
      () => null,
      (caught: unknown) => caught,
    );
    // The full remote-tracking spelling names the same branch as well. It must
    // map to the same canonical recovery identity, not to its raw spelling.
    const fullRemoteTracking = await realizeWorktreeForTest(repoRoot, "refs/remotes/origin/fix/absent").then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(unqualified).toBeInstanceOf(UnresolvedWorkspaceBaseRefError);
    expect(remoteTracking).toBeInstanceOf(UnresolvedWorkspaceBaseRefError);
    expect(fullRemoteTracking).toBeInstanceOf(UnresolvedWorkspaceBaseRefError);
    const unqualifiedError = unqualified as UnresolvedWorkspaceBaseRefError;
    const remoteTrackingError = remoteTracking as UnresolvedWorkspaceBaseRefError;
    const fullRemoteTrackingError = fullRemoteTracking as UnresolvedWorkspaceBaseRefError;
    // Each error keeps its own operator spelling for the human notice.
    expect(unqualifiedError.requestedRef).toBe("fix/absent");
    expect(remoteTrackingError.requestedRef).toBe("origin/fix/absent");
    expect(fullRemoteTrackingError.requestedRef).toBe("refs/remotes/origin/fix/absent");
    // All three share one canonical recovery identity.
    expect(unqualifiedError.recoveryIdentityRef).toBe("origin/fix/absent");
    expect(remoteTrackingError.recoveryIdentityRef).toBe("origin/fix/absent");
    expect(fullRemoteTrackingError.recoveryIdentityRef).toBe("origin/fix/absent");
  });

  it("surfaces an authenticated fetch failure as an unresolved base ref, not a crash", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    // Point origin at a path that no repository backs. The authenticated fetch
    // fails, so the ref never resolves and the resolver reports the fetch error.
    await runGit(repoRoot, ["remote", "set-url", "origin", path.join(os.tmpdir(), "paperclip-missing-remote.git")]);

    const error = await realizeWorktreeForTest(repoRoot, "fix/unreachable").then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(UnresolvedWorkspaceBaseRefError);
    const unresolved = error as UnresolvedWorkspaceBaseRefError;
    expect(unresolved.requestedRef).toBe("fix/unreachable");
    expect(unresolved.fetchError).toEqual(
      expect.stringContaining("Could not refresh base ref origin/fix/unreachable"),
    );
    expect(readUnresolvedWorkspaceBaseRefDiagnostic(unresolved)).toEqual({ schemaVersion: 1,
      remoteLookup: "resolved", authLookup: "not_requested", fetch: "failed", fetchExitCode: 128,
      fetchFailureKind: "unknown", refResolution: "failed", refExitCode: 128 });
  });

  it.each(["missing", "empty"] as const)("records the actual lookup and fetch outcome for a %s origin", async (mode) => {
    const { repoRoot } = await createClonedRepoWithRemote();
    await runGit(repoRoot, mode === "missing" ? ["remote", "remove", "origin"] : ["config", "remote.origin.url", ""]);
    const remoteUrl = mode === "empty" ? await readGit(repoRoot, ["remote", "get-url", "origin"]) : null;
    if (mode === "empty") expect(["", "origin"]).toContain(remoteUrl);
    let authCalls = 0;
    const error = await realizeWorktreeForTest(repoRoot, "absent-fixture", async () => { authCalls++; return null; }).catch(error => error);
    expect(error).toBeInstanceOf(UnresolvedWorkspaceBaseRefError);
    if (mode === "missing") {
      expect(error.fetchError).toBeNull();
      expect(authCalls).toBe(0);
      expect(readUnresolvedWorkspaceBaseRefDiagnostic(error)).toEqual({ schemaVersion: 1,
        remoteLookup: "failed", authLookup: "not_requested", fetch: "not_attempted", refResolution: "failed", refExitCode: 128 });
    } else if (remoteUrl === "") {
      expect(error.fetchError).toBeNull();
      expect(authCalls).toBe(1);
      expect(error.defaultBranch).toBeNull();
      expect(readUnresolvedWorkspaceBaseRefDiagnostic(error)).toEqual({ schemaVersion: 1,
        remoteLookup: "empty", authLookup: "not_requested", fetch: "not_attempted", refResolution: "failed", refExitCode: 128 });
    } else {
      // Git returns the remote name when its URL is empty, then the fetch fails.
      expect(error.fetchError).toBeTruthy();
      // Fetch and the bounded default-branch suggestion each use the credential resolver.
      expect(authCalls).toBe(2);
      expect(error.defaultBranch).toBeNull();
      expect(readUnresolvedWorkspaceBaseRefDiagnostic(error)).toEqual({ schemaVersion: 1,
        remoteLookup: "resolved", authLookup: "unavailable", fetch: "failed", fetchExitCode: 128,
        fetchFailureKind: "unknown", refResolution: "failed", refExitCode: 128 });
    }
  });

  it("isolates rejected and unavailable auth lookup evidence during concurrent real Git failures", async () => {
    const results = await Promise.all(["failed", "unavailable"].map(async authLookup => {
      const { repoRoot } = await createClonedRepoWithRemote();
      const error = await realizeWorktreeForTest(repoRoot, "absent-fixture", async () => {
        if (authLookup === "failed") throw new Error("private-auth-lookup-failure");
        return null;
      }).catch(error => error);
      expect(error).toBeInstanceOf(UnresolvedWorkspaceBaseRefError);
      expect(error.fetchError).not.toContain("private-auth-");
      return { authLookup, diagnostic: readUnresolvedWorkspaceBaseRefDiagnostic(error) };
    }));
    for (const { authLookup, diagnostic } of results) expect(diagnostic).toEqual({ schemaVersion: 1,
      remoteLookup: "resolved", authLookup, fetch: "failed", fetchExitCode: 128,
      fetchFailureKind: "remote_ref_not_found", refResolution: "failed", refExitCode: 128 });
  });

  it("names a refused sign-in as the reason when commands run only in the managed sandbox", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const refusing = createServer((_request, response) => { response.writeHead(401, { "www-authenticate": "Basic realm=x" }).end(); });
    await new Promise<void>((resolve) => refusing.listen(0, "127.0.0.1", resolve));
    await runGit(repoRoot, ["remote", "set-url", "origin", `http://127.0.0.1:${(refusing.address() as { port: number }).port}/repo.git`]);
    process.env.PAPERCLIP_HOME = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-home-"));
    const endSettings = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) } as never);
    try {
      const error = await realizeWorktreeForTest(repoRoot, "absent-fixture", async () => ({
        configArgs: ["-c", "credential.helper=!printf 'username=made-up\\npassword=made-up\\n'"], env: {}, source: "server_env",
      })).catch((cause) => cause);
      expect(readUnresolvedWorkspaceBaseRefDiagnostic(error)).toMatchObject({ fetch: "failed", fetchExitCode: 128, fetchFailureKind: "authentication_failed" });
    } finally {
      endSettings();
      await new Promise((resolve) => refusing.close(resolve));
    }
  });

  it.each([
    ["authentication_failed", "fatal: Authentication failed for 'https://fixture.example.invalid/private-repo'\n", 128],
    ["dns_failure", "fatal: unable to access 'https://fixture.example.invalid/private-repo': Could not resolve host: fixture.example.invalid\n", 128],
    ["unknown", "fatal: Authentication failed for 'https://fixture.example.invalid/private-repo'\nfatal: unable to create local lock\n", 128],
    ["unknown", "fatal: Authentication failed for 'https://fixture.example.invalid/private-repo'\n" + "private-output".repeat(700), 128],
    [undefined, "", 0],
  ] as const)("records only bounded fetch process evidence (%s)", async (kind, stderr, code) => {
    const { repoRoot } = await createClonedRepoWithRemote();
    await runGit(repoRoot, ["remote", "set-url", "origin", "https://fixture.example.invalid/private-repo"]);
    const bin = path.join(repoRoot, "fixture-bin"), calls = path.join(repoRoot, "fixture-calls.jsonl");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "git"), `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stderr.write(${JSON.stringify(stderr)}, () => { process.exitCode = ${code}; });
`);
    await fs.chmod(path.join(bin, "git"), 0o700);
    const error = await realizeWorktreeForTest(repoRoot, "absent-fixture", async () => ({
      configArgs: [], env: { PATH: `${bin}:${process.env.PATH}` }, source: "server_env",
    })).catch(error => error);
    expect(error).toBeInstanceOf(UnresolvedWorkspaceBaseRefError);
    const diagnostic = readUnresolvedWorkspaceBaseRefDiagnostic(error);
    expect(diagnostic).toEqual({ schemaVersion: 1, remoteLookup: "resolved", authLookup: "resolved",
      fetch: code === 0 ? "succeeded" : "failed", fetchExitCode: code,
      ...(kind ? { fetchFailureKind: kind } : {}), refResolution: "failed", refExitCode: 128 });
    expect(JSON.stringify(diagnostic)).not.toContain("private-");
    expect(JSON.stringify(diagnostic)).not.toContain("example.invalid");
    expect((await fs.readFile(calls, "utf8")).trim().split("\n").map(line => JSON.parse(line))).toEqual([
      ["fetch", "--prune", "origin", "+refs/heads/absent-fixture:refs/remotes/origin/absent-fixture"],
      ["ls-remote", "--symref", "origin", "HEAD"],
    ]);
    expect(error.defaultBranch).toBeNull();
  });

  it("rejects reusing an empty directory that only looks like a worktree because it sits inside the repo", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-447-add-worktree-support";
    const poisonedPath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(poisonedPath, { recursive: true });

    await expect(
      realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        config: {
          workspaceStrategy: {
            type: "git_worktree",
            branchTemplate: "{{issue.identifier}}-{{slug}}",
          },
        },
        issue: {
          id: "issue-1",
          identifier: "PAP-447",
          title: "Add Worktree Support",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
      }),
     ).rejects.toThrow(/not a reusable git worktree \(path is not registered in `git worktree list`\)\./);
  });

  it("rejects provisioning a worktree that is not writable", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-999-non-writable";

    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], { cwd: repoRoot });
    await fs.chmod(worktreePath, 0o555);

    try {
      await expect(
        realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-1",
            workspaceId: "workspace-1",
            repoUrl: null,
            repoRef: "HEAD",
          },
          config: {
            workspaceStrategy: {
              type: "git_worktree",
              branchTemplate: branchName,
              provisionCommand: "bash ./scripts/provision.sh",
            },
          },
          issue: {
            id: "issue-1",
            identifier: "PAP-999",
            title: "Non-writable worktree",
          },
          agent: {
            id: "agent-1",
            name: "Codex Coder",
            companyId: "company-1",
          },
        }),
      ).rejects.toThrow(/not writable/);
    } finally {
      await fs.chmod(worktreePath, 0o755);
    }
  });

  it("reuses the current linked worktree instead of nesting another worktree inside it", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-1355-worktree-reuse";
    const currentWorktree = path.join(repoRoot, ".paperclip", "worktrees", branchName);

    await fs.mkdir(path.dirname(currentWorktree), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, currentWorktree, "HEAD"], { cwd: repoRoot });

    const realized = await realizeExecutionWorkspace({
      base: {
        baseCwd: currentWorktree,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-1355",
        title: "worktree reuse",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    const expectedWorktreePath = await fs.realpath(currentWorktree);
    expect(realized.created).toBe(false);
    await expect(fs.realpath(realized.cwd)).resolves.toBe(expectedWorktreePath);
    await expect(fs.realpath(realized.worktreePath ?? "")).resolves.toBe(expectedWorktreePath);
  });

  it("repairs a clean linked worktree whose branch drifted from the expected issue branch", async () => {
    const repoRoot = await createTempRepo();
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await runGit(initial.cwd, ["checkout", "-b", "unexpected-branch"]);

    const repaired = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(repaired.created).toBe(false);
    expect(repaired.cwd).toBe(initial.cwd);
    await expect(readGit(initial.cwd, ["branch", "--show-current"])).resolves.toBe("PAP-447-add-worktree-support");
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          phase: "worktree_prepare",
          command: "git checkout --ignore-other-worktrees PAP-447-add-worktree-support",
          // The repair is recorded by ensureGitWorktreeBranchCoherent, which is the only place
          // allowed to normalise a reused worktree's HEAD. SUP-10665's pre-validation reset used to
          // do it first under a branchResetOnReuse flag, bypassing the eligibility checks.
          metadata: expect.objectContaining({
            branchIncoherenceRepair: true,
            expectedBranchName: "PAP-447-add-worktree-support",
            actualBranchName: "unexpected-branch",
          }),
        }),
      ]),
    );
  });

  it("restores the recorded branch on a clean linked worktree left on a scratch branch with commits on both sides", async () => {
    const repoRoot = await createTempRepo();
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await runGit(initial.cwd, ["checkout", "-b", "scratch-branch"]);
    await fs.writeFile(path.join(initial.cwd, "scratch.txt"), "scratch work\n", "utf8");
    await runGit(initial.cwd, ["add", "scratch.txt"]);
    await runGit(initial.cwd, ["commit", "-m", "Add scratch work"]);
    const scratchHead = await readGit(initial.cwd, ["rev-parse", "HEAD"]);

    await runGit(repoRoot, ["checkout", "PAP-447-add-worktree-support"]);
    await fs.writeFile(path.join(repoRoot, "expected.txt"), "expected work\n", "utf8");
    await runGit(repoRoot, ["add", "expected.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add expected work"]);
    const expectedHead = await readGit(repoRoot, ["rev-parse", "PAP-447-add-worktree-support"]);
    expect(expectedHead).not.toBe(scratchHead);

    const defaultBranch = await readGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    await runGit(repoRoot, ["checkout", defaultBranch]);

    // scratch-branch carries "Add scratch work", which the recorded branch does not. SUP-11207:
    // that commit is not at risk — scratch-branch is a real ref that still holds it — so the
    // recorded branch is restored instead of dead-blocking the workspace on every future dispatch.
    const repaired = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Add Worktree Support",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(repaired.branchName).toBe("PAP-447-add-worktree-support");
    await expect(readGit(initial.cwd, ["branch", "--show-current"]))
      .resolves.toBe("PAP-447-add-worktree-support");
    // The scratch commit was not destroyed, and the operator is told where it went.
    await expect(readGit(repoRoot, ["rev-parse", "refs/heads/scratch-branch"])).resolves.toBe(scratchHead);
    expect(repaired.warnings.join("\n")).toContain('parked on "scratch-branch"');
    expect(expectedHead).not.toBe(scratchHead);
    expect(operations.some((op) => op.metadata?.branchIncoherenceRepair === true)).toBe(true);
  });

  it("reuses an already checked out branch from git worktree metadata even when the target path differs", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-1355-worktree-reuse";
    const existingWorktree = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    await fs.mkdir(path.dirname(existingWorktree), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", branchName, existingWorktree, "HEAD"], { cwd: repoRoot });

    const realized = await realizeExecutionWorkspace({
      base: {
        baseCwd: existingWorktree,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          worktreeParentDir: ".paperclip/other-worktrees",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-1355",
        title: "worktree reuse",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    const expectedWorktreePath = await fs.realpath(existingWorktree);
    expect(realized.created).toBe(false);
    await expect(fs.realpath(realized.cwd)).resolves.toBe(expectedWorktreePath);
    expect(operations).toHaveLength(1);
    expect(operations[0]?.phase).toBe("worktree_prepare");
    expect(operations[0]?.command).toBeNull();
    expect(operations[0]?.metadata).toMatchObject({
      branchName,
      created: false,
      reused: true,
      worktreePath: expectedWorktreePath,
    });
  });

  it("slugifies unsafe issue titles for branch names and worktree folders", async () => {
    const repoRoot = await createTempRepo();

    const realized = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-unsafe",
        identifier: "PAP-991",
        title: "there should be a setting for the allowance of thumbs up / thumbs down data; `rm -rf`",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(realized.branchName).toBe(
      "PAP-991-there-should-be-a-setting-for-the-allowance-of-thumbs-up-thumbs-down-data-rm-rf",
    );
    expect(realized.branchName?.includes("/")).toBe(false);
    expect(path.basename(realized.cwd)).toBe(realized.branchName);
  });

  it("preserves intentional slashes and dots from the branch template", async () => {
    const repoRoot = await createTempRepo();

    const realized = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "feature/{{issue.identifier}}.{{slug}}",
        },
      },
      issue: {
        id: "issue-template-safe",
        identifier: "PAP-992",
        title: "Hotfix / April.1",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(realized.branchName).toBe("feature/PAP-992.hotfix-april-1");
    expect(path.basename(realized.cwd)).toBe("PAP-992.hotfix-april-1");
  });

  it.each(["configured", "builtin"] as const)("skips %s host provisioning for fresh, reused and restored sandbox worktrees", async kind => {
    const repoRoot = await createTempRepo();
    const marker = path.join(repoRoot, "host-provision-ran");
    await fs.mkdir(path.join(repoRoot, "scripts"));
    const script = kind === "configured" ? "custom.sh" : "provision-worktree.sh";
    await fs.writeFile(path.join(repoRoot, "scripts", script),
      `#!/bin/sh\nprintf 'host execution\n' > '${marker}'\n`);
    await runGit(repoRoot, ["add", "scripts"]);
    await runGit(repoRoot, ["commit", "-m", "Repository-controlled provision script"]);
    const command = kind === "configured" ? `bash ./scripts/${script}` : undefined;
    const input = {
      base: { baseCwd: repoRoot, source: "project_primary" as const, projectId: "project-1",
        workspaceId: "source-1", repoUrl: null, repoRef: "HEAD" },
      config: { workspaceStrategy: { type: "git_worktree", baseRef: "main", provisionCommand: command } },
      issue: { id: "issue-sandbox", identifier: "PAP-449", title: "Sandbox files" },
      agent: { id: "agent-1", name: "Sandbox worker", companyId: "company-1" },
      skipHostProvision: true,
    };
    const fresh = await realizeExecutionWorkspace(input);
    expect(fresh.created).toBe(true);
    expect(existsSync(marker)).toBe(false);
    const reused = await realizeExecutionWorkspace(input);
    expect(reused.cwd).toBe(fresh.cwd);
    expect(reused.created).toBe(false);
    expect(existsSync(marker)).toBe(false);
    const restoreInput = { base: input.base, issue: input.issue, agent: input.agent, skipHostProvision: true,
      workspace: { mode: "isolated_workspace", strategyType: "git_worktree", cwd: fresh.cwd,
        providerRef: fresh.cwd, projectId: "project-1", projectWorkspaceId: "source-1", repoUrl: null,
        baseRef: "main", branchName: fresh.branchName, config: { provisionCommand: command },
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA } };
    expect((await ensurePersistedExecutionWorkspaceAvailable(restoreInput))?.cwd).toBe(fresh.cwd);
    expect(existsSync(marker)).toBe(false);
    await fs.rm(fresh.cwd, { recursive: true, force: true });
    expect(existsSync(fresh.cwd)).toBe(false);
    expect((await ensurePersistedExecutionWorkspaceAvailable(restoreInput))?.cwd).toBe(fresh.cwd);
    expect(existsSync(marker)).toBe(false);
    await expect(fs.readFile(path.join(fresh.cwd, "README.md"), "utf8")).resolves.toBe("hello\n");
    await ensurePersistedExecutionWorkspaceAvailable({ ...restoreInput, skipHostProvision: undefined });
    await expect(fs.readFile(marker, "utf8")).resolves.toBe("host execution\n");
  });

  it("runs a configured provision command inside the derived worktree", async () => {
    const repoRoot = await createTempRepo();
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "provision.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf '%s\\n' \"$PAPERCLIP_WORKSPACE_BRANCH\" > .paperclip-provision-branch",
        "printf '%s\\n' \"$PAPERCLIP_WORKSPACE_BASE_CWD\" > .paperclip-provision-base",
        "printf '%s\\n' \"$PAPERCLIP_WORKSPACE_CREATED\" > .paperclip-provision-created",
      ].join("\n"),
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/provision.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add worktree provision script"]);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-448",
        title: "Run provision command",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(workspace.cwd, ".paperclip-provision-branch"), "utf8")).resolves.toBe(
      "PAP-448-run-provision-command\n",
    );
    await expect(fs.readFile(path.join(workspace.cwd, ".paperclip-provision-base"), "utf8")).resolves.toBe(
      `${repoRoot}\n`,
    );
    await expect(fs.readFile(path.join(workspace.cwd, ".paperclip-provision-created"), "utf8")).resolves.toBe(
      "true\n",
    );

    const reused = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-448",
        title: "Run provision command",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(reused.cwd, ".paperclip-provision-created"), "utf8")).resolves.toBe("false\n");
  });

  it("uses the latest repo-managed provision script when reusing an existing worktree", async () => {
    const repoRoot = await createTempRepo();
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "provision.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf 'v1\\n' > .paperclip-provision-version",
      ].join("\n"),
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/provision.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add initial provision script"]);

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-449",
        title: "Reuse latest provision script",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(initial.cwd, ".paperclip-provision-version"), "utf8")).resolves.toBe("v1\n");

    await fs.writeFile(
      path.join(repoRoot, "scripts", "provision.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf 'v2\\n' > .paperclip-provision-version",
      ].join("\n"),
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/provision.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Update provision script"]);

    await expect(fs.readFile(path.join(initial.cwd, "scripts", "provision.sh"), "utf8")).resolves.toContain("v1");

    const reused = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-449",
        title: "Reuse latest provision script",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(reused.cwd, ".paperclip-provision-version"), "utf8")).resolves.toBe("v2\n");
  }, 30_000);

  it("writes an isolated repo-local Paperclip config and worktree branding when provisioning", async () => {
    const repoRoot = await createTempRepo();
    await writeRegisteredSourceConfig(repoRoot, "worktree-base-source");
    const previousCwd = process.cwd();
    const previousPath = process.env.PATH;
    const previousConfig = process.env.PAPERCLIP_CONFIG;
    const previousHome = process.env.PAPERCLIP_HOME;
    const previousInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    const previousWorktreesDir = process.env.PAPERCLIP_WORKTREES_DIR;
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-home-"));
    const isolatedWorktreeHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktrees-"));
    const isolatedBin = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-bin-"));
    const instanceId = "worktree-base";
    const sharedConfigDir = path.join(paperclipHome, "instances", instanceId);
    const sharedConfigPath = path.join(sharedConfigDir, "config.json");
    const sharedEnvPath = path.join(sharedConfigDir, ".env");

    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = instanceId;
    process.env.PAPERCLIP_WORKTREES_DIR = isolatedWorktreeHome;
    delete process.env.PAPERCLIP_CONFIG;
    // Keep this server-side fixture on provision-worktree.sh's config writer path;
    // CLI/database seeding is covered by the CLI worktree tests.
    await fs.symlink(process.execPath, path.join(isolatedBin, "node"));
    process.env.PATH = `${isolatedBin}${path.delimiter}/usr/bin${path.delimiter}/bin`;

    await fs.mkdir(sharedConfigDir, { recursive: true });
    await fs.writeFile(
      sharedConfigPath,
      JSON.stringify(
        {
          $meta: {
            version: 1,
            updatedAt: "2026-03-26T00:00:00.000Z",
            source: "doctor",
          },
          database: {
            mode: "embedded-postgres",
            embeddedPostgresDataDir: path.join(sharedConfigDir, "db"),
            embeddedPostgresPort: 54329,
            backup: {
              enabled: true,
              intervalMinutes: 60,
              retentionDays: 30,
              dir: path.join(sharedConfigDir, "backups"),
            },
          },
          logging: {
            mode: "file",
            logDir: path.join(sharedConfigDir, "logs"),
          },
          server: {
            deploymentMode: "local_trusted",
            exposure: "private",
            host: "127.0.0.1",
            port: 3100,
            allowedHostnames: [],
            serveUi: true,
          },
          auth: {
            baseUrlMode: "auto",
            disableSignUp: false,
          },
          storage: {
            provider: "local_disk",
            localDisk: {
              baseDir: path.join(sharedConfigDir, "storage"),
            },
            s3: {
              bucket: "paperclip",
              region: "us-east-1",
              prefix: "",
              forcePathStyle: false,
            },
          },
          secrets: {
            provider: "local_encrypted",
            strictMode: false,
            localEncrypted: {
              keyFilePath: path.join(sharedConfigDir, "master.key"),
            },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    await fs.writeFile(sharedEnvPath, 'DATABASE_URL="postgres://worktree:test@db.example.com:6543/paperclip"\n', "utf8");

    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.copyFile(
      fileURLToPath(new URL("../../../scripts/setup-paperclip-worktree.sh", import.meta.url)),
      path.join(repoRoot, "scripts", "provision-worktree.sh"),
    );
    await runGit(repoRoot, ["add", "scripts/provision-worktree.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add worktree provision script"]);

    try {
      const workspaceInput = {
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        config: {
          workspaceStrategy: {
            type: "git_worktree",
            branchTemplate: "{{issue.identifier}}-{{slug}}",
            provisionCommand: "bash ./scripts/provision-worktree.sh",
          },
        },
        issue: {
          id: "issue-1",
          identifier: "PAP-885",
          title: "Show worktree banner",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
      } satisfies Parameters<typeof realizeExecutionWorkspace>[0];
      const workspace = await realizeExecutionWorkspace(workspaceInput);

      const configPath = path.join(workspace.cwd, ".paperclip", "config.json");
      const envPath = path.join(workspace.cwd, ".paperclip", ".env");
      const envContents = await fs.readFile(envPath, "utf8");
      const configContents = JSON.parse(await fs.readFile(configPath, "utf8"));
      const configStats = await fs.lstat(configPath);
      const expectedInstanceId = deriveWorktreeInstanceId(workspace.cwd);
      const expectedInstanceRoot = path.join(
        isolatedWorktreeHome,
        "instances",
        expectedInstanceId,
      );

      expect(configStats.isSymbolicLink()).toBe(false);
      expect(configContents.database.embeddedPostgresDataDir).toBe(path.join(expectedInstanceRoot, "db"));
      expect(configContents.database.embeddedPostgresDataDir).not.toBe(path.join(sharedConfigDir, "db"));
      expect(configContents.server.port).not.toBe(3100);
      expect(configContents.secrets.localEncrypted.keyFilePath).toBe(
        path.join(expectedInstanceRoot, "secrets", "master.key"),
      );
      expect(envContents).not.toContain("DATABASE_URL=");
      const envVars = parseEnvContents(envContents);
      expect(envVars.PAPERCLIP_HOME).toBe(isolatedWorktreeHome);
      expect(envVars.PAPERCLIP_INSTANCE_ID).toBe(expectedInstanceId);
      expect(await fs.realpath(envVars.PAPERCLIP_CONFIG!)).toBe(await fs.realpath(configPath));
      expect(envVars.PAPERCLIP_IN_WORKTREE).toBe("true");
      expect(envVars.PAPERCLIP_WORKTREE_NAME).toBe("PAP-885-show-worktree-banner");

      // A provisioned worktree is discovered by its next process, not by
      // replacing the source plan of this already-running server.
      const coldBoot = spawnSync(process.execPath, [
        "--import", import.meta.resolve("tsx"), "--input-type=module", "--eval",
        `import { resolvePaperclipConfigPath } from ${JSON.stringify(new URL("../paths.ts", import.meta.url).href)};
         process.stdout.write(resolvePaperclipConfigPath());`,
      ], { cwd: workspace.cwd, env: process.env, encoding: "utf8" });
      expect(coldBoot.stdout, coldBoot.stderr).toBe(configPath);

      const preservedPort = 39999;
      await fs.writeFile(
        configPath,
        JSON.stringify(
          {
            ...configContents,
            server: {
              ...configContents.server,
              port: preservedPort,
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      await fs.writeFile(envPath, `${envContents}PAPERCLIP_WORKTREE_COLOR="#112233"\n`, "utf8");

      const reusedWorkspace = await realizeExecutionWorkspace(workspaceInput);
      const reusedConfigContents = JSON.parse(await fs.readFile(configPath, "utf8"));
      const reusedEnvContents = await fs.readFile(envPath, "utf8");

      expect(reusedWorkspace.cwd).toBe(workspace.cwd);
      expect(reusedWorkspace.created).toBe(false);
      expect(reusedConfigContents.server.port).toBe(preservedPort);
      expect(reusedConfigContents.database.embeddedPostgresDataDir).toBe(path.join(expectedInstanceRoot, "db"));
      expect(reusedEnvContents).toContain('PAPERCLIP_WORKTREE_COLOR="#112233"');
    } finally {
      process.chdir(previousCwd);
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
      for (const [key, value] of [
        ["PAPERCLIP_CONFIG", previousConfig],
        ["PAPERCLIP_HOME", previousHome],
        ["PAPERCLIP_INSTANCE_ID", previousInstanceId],
        ["PAPERCLIP_WORKTREES_DIR", previousWorktreesDir],
      ] as const) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  }, 15_000);

  it(
    "provisions worktree-local pnpm node_modules instead of reusing base-repo links",
    async () => {
    const repoRoot = await createTempRepo();
    await writeRegisteredSourceConfig(repoRoot);
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, "packages", "shared"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, "server"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "package.json"),
      JSON.stringify(
        {
          name: "workspace-root",
          private: true,
          packageManager: "pnpm@9.15.4",
        },
        null,
        2,
      ),
      "utf8",
    );
    await fs.writeFile(
      path.join(repoRoot, "pnpm-workspace.yaml"),
      ["packages:", "  - packages/*", "  - server", ""].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(repoRoot, "packages", "shared", "package.json"),
      JSON.stringify(
        {
          name: "@repo/shared",
          version: "1.0.0",
          private: true,
          type: "module",
          exports: "./index.js",
        },
        null,
        2,
      ),
      "utf8",
    );
    await fs.writeFile(path.join(repoRoot, "packages", "shared", "index.js"), "export const value = 'shared';\n", "utf8");
    await fs.writeFile(
      path.join(repoRoot, "server", "package.json"),
      JSON.stringify(
        {
          name: "server",
          private: true,
          type: "module",
          dependencies: {
            "@repo/shared": "workspace:*",
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await fs.writeFile(path.join(repoRoot, "server", "index.js"), "export {};\n", "utf8");
    await fs.copyFile(provisionWorktreeScriptPath, path.join(repoRoot, "scripts", "provision-worktree.sh"));
    await fs.chmod(path.join(repoRoot, "scripts", "provision-worktree.sh"), 0o755);
    await runPnpm(repoRoot, ["install"]);
    await runGit(repoRoot, ["add", "."]);
    await runGit(repoRoot, ["commit", "-m", "Add pnpm workspace fixture"]);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision-worktree.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-551",
        title: "Provision local workspace dependencies",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect((await fs.lstat(path.join(workspace.cwd, "node_modules"))).isSymbolicLink()).toBe(false);
    expect((await fs.lstat(path.join(workspace.cwd, "server", "node_modules"))).isSymbolicLink()).toBe(false);
    await expect(fs.realpath(path.join(workspace.cwd, "server", "node_modules", "@repo", "shared"))).resolves.toBe(
      await fs.realpath(path.join(workspace.cwd, "packages", "shared")),
    );
    await expect(fs.realpath(path.join(repoRoot, "server", "node_modules", "@repo", "shared"))).resolves.toBe(
      await fs.realpath(path.join(repoRoot, "packages", "shared")),
    );
    },
    30_000,
  );

  it("provisions successfully when install is needed but there are no symlinked node_modules to move", async () => {
    const repoRoot = await createTempRepo();
    await writeRegisteredSourceConfig(repoRoot);
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "package.json"),
      JSON.stringify(
        {
          name: "workspace-root",
          private: true,
          packageManager: "pnpm@9.15.4",
        },
        null,
        2,
      ),
      "utf8",
    );
    await fs.writeFile(
      path.join(repoRoot, "pnpm-lock.yaml"),
      [
        "lockfileVersion: '9.0'",
        "",
        "settings:",
        "  autoInstallPeers: true",
        "  excludeLinksFromLockfile: false",
        "",
        "importers:",
        "  .: {}",
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.copyFile(provisionWorktreeScriptPath, path.join(repoRoot, "scripts", "provision-worktree.sh"));
    await fs.chmod(path.join(repoRoot, "scripts", "provision-worktree.sh"), 0o755);

    await fs.mkdir(path.join(repoRoot, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(repoRoot, "node_modules", ".keep"), "", "utf8");

    await runGit(repoRoot, ["add", "package.json", "pnpm-lock.yaml", "scripts/provision-worktree.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add minimal provision fixture"]);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision-worktree.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-552",
        title: "Install without moved symlinks",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(workspace.cwd, ".paperclip", "config.json"), "utf8")).resolves.toContain(
      "\"database\"",
    );
  }, 30_000);

  it("reinstalls worktree-local pnpm dependencies when package metadata changes", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-stale-deps-"));
    const baseRoot = path.join(tempRoot, "base");
    const worktreeRoot = path.join(tempRoot, "worktree");
    const fakeBin = path.join(tempRoot, "bin");
    const fakePnpmPath = path.join(fakeBin, "pnpm");
    const scriptPath = path.join(worktreeRoot, "provision-worktree.sh");
    const installLogPath = path.join(tempRoot, "install.log");

    try {
      await fs.mkdir(path.join(baseRoot, "node_modules"), { recursive: true });
      await writeRegisteredSourceConfig(baseRoot);
      await fs.mkdir(path.join(worktreeRoot, "node_modules"), { recursive: true });
      await fs.mkdir(path.join(worktreeRoot, "ui"), { recursive: true });
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.copyFile(provisionWorktreeScriptPath, scriptPath);
      await fs.chmod(scriptPath, 0o755);
      await fs.writeFile(
        path.join(worktreeRoot, "package.json"),
        JSON.stringify(
          {
            name: "workspace-root",
            private: true,
            packageManager: "pnpm@9.15.4",
          },
          null,
          2,
        ),
        "utf8",
      );
      await fs.writeFile(
        path.join(worktreeRoot, "pnpm-lock.yaml"),
        ["lockfileVersion: '9.0'", "", "importers:", "  .: {}", ""].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        path.join(worktreeRoot, "ui", "package.json"),
        JSON.stringify({ name: "ui", private: true, dependencies: {} }, null, 2),
        "utf8",
      );
      await fs.writeFile(
        fakePnpmPath,
        [
          "#!/bin/sh",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"--help\" ]; then",
          "  exit 1",
          "fi",
          "if [ \"$1\" = \"install\" ] && [ \"$2\" = \"--prod=false\" ] && [ \"$3\" = \"--frozen-lockfile\" ]; then",
          "  mkdir -p \"$PWD/node_modules\"",
          `  echo "install:$*" >> ${JSON.stringify(installLogPath)}`,
          "  exit 0",
          "fi",
          "exit 1",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(fakePnpmPath, 0o755);

      const runScript = () => execFileAsync(scriptPath, [], {
        cwd: worktreeRoot,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PAPERCLIP_WORKSPACE_BASE_CWD: baseRoot,
          PAPERCLIP_WORKSPACE_CWD: worktreeRoot,
        },
      });

      await runScript();
      await runScript();
      await expect(fs.readFile(installLogPath, "utf8")).resolves.toBe(
        "install:install --prod=false --frozen-lockfile\n",
      );

      await fs.writeFile(
        path.join(worktreeRoot, "ui", "package.json"),
        JSON.stringify(
          { name: "ui", private: true, dependencies: { "@xterm/addon-fit": "^0.11.0" } },
          null,
          2,
        ),
        "utf8",
      );

      await runScript();
      await expect(fs.readFile(installLogPath, "utf8")).resolves.toBe(
        "install:install --prod=false --frozen-lockfile\ninstall:install --prod=false --frozen-lockfile\n",
      );
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("fails instead of writing an unseeded fallback config when worktree init errors after CLI detection succeeds", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-provision-fail-"));
    const baseRoot = path.join(tempRoot, "base");
    const worktreeRoot = path.join(tempRoot, "worktree");
    const fakeBin = path.join(tempRoot, "bin");
    const fakePnpmPath = path.join(fakeBin, "pnpm");
    const scriptPath = path.join(worktreeRoot, "provision-worktree.sh");

    try {
      await fs.mkdir(baseRoot, { recursive: true });
      await writeRegisteredSourceConfig(baseRoot);
      await fs.mkdir(worktreeRoot, { recursive: true });
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.copyFile(provisionWorktreeScriptPath, scriptPath);
      await fs.chmod(scriptPath, 0o755);
      await fs.writeFile(
        fakePnpmPath,
        [
          "#!/bin/sh",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"--help\" ]; then",
          "  exit 0",
          "fi",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"worktree\" ] && [ \"$3\" = \"init\" ]; then",
          "  echo \"simulated init failure\" >&2",
          "  exit 42",
          "fi",
          "exit 0",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(fakePnpmPath, 0o755);

      let caught: Error | null = null;
      try {
        await execFileAsync(scriptPath, [], {
          cwd: worktreeRoot,
          env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
            PAPERCLIP_WORKSPACE_BASE_CWD: baseRoot,
            PAPERCLIP_WORKSPACE_CWD: worktreeRoot,
          },
        });
      } catch (error) {
        caught = error as Error;
      }

      expect(caught).toBeTruthy();
      expect(String(caught)).toContain("simulated init failure");
      await expect(fs.stat(path.join(worktreeRoot, ".paperclip", "config.json"))).rejects.toThrow();
      await expect(fs.stat(path.join(worktreeRoot, ".paperclip", ".env"))).rejects.toThrow();
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("regenerates stale worktree config that points at another host", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-stale-config-"));
    const baseRoot = path.join(tempRoot, "base");
    const worktreeRoot = path.join(tempRoot, "worktree");
    const fakeBin = path.join(tempRoot, "bin");
    const fakePnpmPath = path.join(fakeBin, "pnpm");
    const scriptPath = path.join(worktreeRoot, "provision-worktree.sh");
    const paperclipDir = path.join(worktreeRoot, ".paperclip");

    try {
      await fs.mkdir(baseRoot, { recursive: true });
      await writeRegisteredSourceConfig(baseRoot);
      await fs.mkdir(paperclipDir, { recursive: true });
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.copyFile(provisionWorktreeScriptPath, scriptPath);
      await fs.chmod(scriptPath, 0o755);
      await fs.writeFile(
        path.join(paperclipDir, "config.json"),
        JSON.stringify({
          database: {
            mode: "embedded-postgres",
            embeddedPostgresDataDir: "/Users/example/.paperclip-worktrees/instances/stale/db",
          },
          logging: {
            mode: "file",
            logDir: "/Users/example/.paperclip-worktrees/instances/stale/logs",
          },
          storage: {
            provider: "local_disk",
            localDisk: {
              baseDir: "/Users/example/.paperclip-worktrees/instances/stale/data/storage",
            },
          },
          secrets: {
            provider: "local_encrypted",
            localEncrypted: {
              keyFilePath: "/Users/example/.paperclip-worktrees/instances/stale/secrets/master.key",
            },
          },
        }),
        "utf8",
      );
      await fs.writeFile(
        path.join(paperclipDir, ".env"),
        [
          "PAPERCLIP_HOME=/Users/example/.paperclip-worktrees",
          "PAPERCLIP_INSTANCE_ID=stale",
          `PAPERCLIP_CONFIG=/Users/example/paperclip/${path.basename(worktreeRoot)}/.paperclip/config.json`,
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        fakePnpmPath,
        [
          "#!/bin/sh",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"--help\" ]; then",
          "  exit 0",
          "fi",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"worktree\" ] && [ \"$3\" = \"init\" ]; then",
          "  mkdir -p \"$PWD/.paperclip\"",
          "  printf '%s\\n' '{\"database\":{\"embeddedPostgresDataDir\":\"'$PWD'/.paperclip/runtime/db\"}}' > \"$PWD/.paperclip/config.json\"",
          "  printf '%s\\n' \"PAPERCLIP_HOME=$PWD/.paperclip/runtime\" \"PAPERCLIP_INSTANCE_ID=healthy\" \"PAPERCLIP_CONFIG=$PWD/.paperclip/config.json\" > \"$PWD/.paperclip/.env\"",
          "  exit 0",
          "fi",
          "exit 0",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(fakePnpmPath, 0o755);

      const result = await execFileAsync(scriptPath, [], {
        cwd: worktreeRoot,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PAPERCLIP_WORKSPACE_BASE_CWD: baseRoot,
          PAPERCLIP_WORKSPACE_CWD: worktreeRoot,
        },
      });

      expect(result.stderr).toContain("Existing isolated Paperclip worktree config is stale for this host; regenerating.");
      await expect(fs.readFile(path.join(paperclipDir, ".env"), "utf8")).resolves.toContain(
        `PAPERCLIP_CONFIG=${worktreeRoot}/.paperclip/config.json`,
      );
      await expect(fs.readFile(path.join(paperclipDir, "config.json"), "utf8")).resolves.toContain(worktreeRoot);
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("retries worktree-local pnpm install without a frozen lockfile when the lockfile is outdated", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-outdated-lockfile-"));
    const baseRoot = path.join(tempRoot, "base");
    const worktreeRoot = path.join(tempRoot, "worktree");
    const fakeBin = path.join(tempRoot, "bin");
    const fakePnpmPath = path.join(fakeBin, "pnpm");
    const scriptPath = path.join(worktreeRoot, "provision-worktree.sh");

    try {
      await fs.mkdir(path.join(baseRoot, "node_modules"), { recursive: true });
      await writeRegisteredSourceConfig(baseRoot);
      await fs.mkdir(worktreeRoot, { recursive: true });
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.copyFile(provisionWorktreeScriptPath, scriptPath);
      await fs.chmod(scriptPath, 0o755);
      await fs.writeFile(
        path.join(worktreeRoot, "package.json"),
        JSON.stringify(
          {
            name: "workspace-root",
            private: true,
            packageManager: "pnpm@9.15.4",
          },
          null,
          2,
        ),
        "utf8",
      );
      await fs.writeFile(
        path.join(worktreeRoot, "pnpm-lock.yaml"),
        ["lockfileVersion: '9.0'", "", "importers:", "  .: {}", ""].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        fakePnpmPath,
        [
          "#!/bin/sh",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"--help\" ]; then",
          "  exit 1",
          "fi",
          "if [ \"$1\" = \"install\" ] && [ \"$2\" = \"--prod=false\" ] && [ \"$3\" = \"--frozen-lockfile\" ]; then",
          "  echo \"ERR_PNPM_OUTDATED_LOCKFILE\" >&2",
          "  exit 1",
          "fi",
          "if [ \"$1\" = \"install\" ] && [ \"$2\" = \"--prod=false\" ] && [ \"$3\" = \"--no-frozen-lockfile\" ]; then",
          "  mkdir -p \"$PWD/node_modules\"",
          "  : > \"$PWD/node_modules/.retry-success\"",
          "  exit 0",
          "fi",
          "exit 0",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(fakePnpmPath, 0o755);

      const result = await execFileAsync(scriptPath, [], {
        cwd: worktreeRoot,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PAPERCLIP_WORKSPACE_BASE_CWD: baseRoot,
          PAPERCLIP_WORKSPACE_CWD: worktreeRoot,
        },
      });

      expect(result.stderr).toContain("retrying install without --frozen-lockfile");
      await expect(fs.readFile(path.join(worktreeRoot, "node_modules", ".retry-success"), "utf8")).resolves.toBe("");
      await expect(fs.readFile(path.join(worktreeRoot, ".paperclip", "config.json"), "utf8")).resolves.toContain(
        "\"database\"",
      );
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  // SUP-12984: a branch that only edits pnpm settings inside package.json (overrides,
  // patchedDependencies) fails the frozen install with ERR_PNPM_LOCKFILE_CONFIG_MISMATCH,
  // not ERR_PNPM_OUTDATED_LOCKFILE. The retry above matched only the latter, so those
  // branches were unprovisionable and no agent run could launch on them.
  it("retries worktree-local pnpm install when the lockfile config mismatches the branch manifests", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-lockfile-config-mismatch-"));
    const baseRoot = path.join(tempRoot, "base");
    const worktreeRoot = path.join(tempRoot, "worktree");
    const fakeBin = path.join(tempRoot, "bin");
    const fakePnpmPath = path.join(fakeBin, "pnpm");
    const scriptPath = path.join(worktreeRoot, "provision-worktree.sh");

    try {
      await fs.mkdir(path.join(baseRoot, "node_modules"), { recursive: true });
      // Upstream added a registered-seed-source guard to provision-worktree.sh that the
      // fork lane's script did not have, and it exits before the pnpm phase this test is
      // about. Give the base workspace a canonical config, as the sibling pnpm tests do.
      await writeRegisteredSourceConfig(baseRoot);
      await fs.mkdir(worktreeRoot, { recursive: true });
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.copyFile(provisionWorktreeScriptPath, scriptPath);
      await fs.chmod(scriptPath, 0o755);
      await fs.writeFile(
        path.join(worktreeRoot, "package.json"),
        JSON.stringify(
          {
            name: "workspace-root",
            private: true,
            packageManager: "pnpm@9.15.4",
            pnpm: { overrides: { undici: "5.29.0" } },
          },
          null,
          2,
        ),
        "utf8",
      );
      await fs.writeFile(
        path.join(worktreeRoot, "pnpm-lock.yaml"),
        ["lockfileVersion: '9.0'", "", "importers:", "  .: {}", ""].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        fakePnpmPath,
        [
          "#!/bin/sh",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"--help\" ]; then",
          "  exit 1",
          "fi",
          "if [ \"$1\" = \"install\" ] && [ \"$2\" = \"--prod=false\" ] && [ \"$3\" = \"--frozen-lockfile\" ]; then",
          "  echo \" ERR_PNPM_LOCKFILE_CONFIG_MISMATCH  Cannot proceed with the frozen installation.\" >&2",
          "  exit 1",
          "fi",
          "if [ \"$1\" = \"install\" ] && [ \"$2\" = \"--prod=false\" ] && [ \"$3\" = \"--no-frozen-lockfile\" ]; then",
          "  mkdir -p \"$PWD/node_modules\"",
          "  : > \"$PWD/node_modules/.retry-success\"",
          "  exit 0",
          "fi",
          "exit 0",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(fakePnpmPath, 0o755);
      // Isolate PATH to the stubs plus a node symlink. Inheriting the repo PATH leaks
      // `paperclipai` from node_modules/.bin, and upstream's script then runs a real
      // `worktree init` against the stub config instead of taking the no-CLI fallback
      // and reaching the pnpm phase this test is about.
      await fs.symlink(process.execPath, path.join(fakeBin, "node"));

      const result = await execFileAsync(scriptPath, [], {
        cwd: worktreeRoot,
        env: {
          ...process.env,
          PATH: `${fakeBin}:/usr/bin:/bin`,
          PAPERCLIP_WORKSPACE_BASE_CWD: baseRoot,
          PAPERCLIP_WORKSPACE_CWD: worktreeRoot,
        },
      });

      expect(result.stderr).toContain("retrying install without --frozen-lockfile");
      await expect(fs.readFile(path.join(worktreeRoot, "node_modules", ".retry-success"), "utf8")).resolves.toBe("");
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  // SUP-12984 negative control: the retry must be scoped to lockfile-vs-manifest
  // disagreement. An unrelated install failure (registry fetch, missing peer, EACCES)
  // must NOT be silently re-run with --no-frozen-lockfile -- that would rewrite the
  // lockfile in the worktree and mask a real breakage as a provisioning success.
  it("does not retry worktree-local pnpm install without a frozen lockfile on an unrelated failure", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-unrelated-install-failure-"));
    const baseRoot = path.join(tempRoot, "base");
    const worktreeRoot = path.join(tempRoot, "worktree");
    const fakeBin = path.join(tempRoot, "bin");
    const fakePnpmPath = path.join(fakeBin, "pnpm");
    const scriptPath = path.join(worktreeRoot, "provision-worktree.sh");

    try {
      await fs.mkdir(path.join(baseRoot, "node_modules"), { recursive: true });
      // Upstream added a registered-seed-source guard to provision-worktree.sh that the
      // fork lane's script did not have, and it exits before the pnpm phase this test is
      // about. Give the base workspace a canonical config, as the sibling pnpm tests do.
      await writeRegisteredSourceConfig(baseRoot);
      await fs.mkdir(worktreeRoot, { recursive: true });
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.copyFile(provisionWorktreeScriptPath, scriptPath);
      await fs.chmod(scriptPath, 0o755);
      await fs.writeFile(
        path.join(worktreeRoot, "package.json"),
        JSON.stringify(
          {
            name: "workspace-root",
            private: true,
            packageManager: "pnpm@9.15.4",
          },
          null,
          2,
        ),
        "utf8",
      );
      await fs.writeFile(
        path.join(worktreeRoot, "pnpm-lock.yaml"),
        ["lockfileVersion: '9.0'", "", "importers:", "  .: {}", ""].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        fakePnpmPath,
        [
          "#!/bin/sh",
          "if [ \"$1\" = \"paperclipai\" ] && [ \"$2\" = \"--help\" ]; then",
          "  exit 1",
          "fi",
          "if [ \"$1\" = \"install\" ] && [ \"$2\" = \"--prod=false\" ] && [ \"$3\" = \"--frozen-lockfile\" ]; then",
          "  echo \" ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/nope: Not Found - 404\" >&2",
          "  exit 1",
          "fi",
          "if [ \"$1\" = \"install\" ] && [ \"$2\" = \"--prod=false\" ] && [ \"$3\" = \"--no-frozen-lockfile\" ]; then",
          "  mkdir -p \"$PWD/node_modules\"",
          "  : > \"$PWD/node_modules/.retry-success\"",
          "  exit 0",
          "fi",
          "exit 0",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.chmod(fakePnpmPath, 0o755);
      // Isolate PATH to the stubs plus a node symlink. Inheriting the repo PATH leaks
      // `paperclipai` from node_modules/.bin, and upstream's script then runs a real
      // `worktree init` against the stub config instead of taking the no-CLI fallback
      // and reaching the pnpm phase this test is about.
      await fs.symlink(process.execPath, path.join(fakeBin, "node"));

      const failure = await execFileAsync(scriptPath, [], {
        cwd: worktreeRoot,
        env: {
          ...process.env,
          PATH: `${fakeBin}:/usr/bin:/bin`,
          PAPERCLIP_WORKSPACE_BASE_CWD: baseRoot,
          PAPERCLIP_WORKSPACE_CWD: worktreeRoot,
        },
      }).then(
        () => null,
        (error: Error & { code?: number; stderr?: string }) => error,
      );

      // The script must surface the original failure, not swallow it.
      expect(failure).not.toBeNull();
      expect(failure?.code).toBe(1);
      expect(failure?.stderr ?? "").toContain("ERR_PNPM_FETCH_404");
      expect(failure?.stderr ?? "").not.toContain("retrying install without --frozen-lockfile");
      // The --no-frozen-lockfile branch of the fake pnpm was never reached.
      await expect(fs.readFile(path.join(worktreeRoot, "node_modules", ".retry-success"), "utf8")).rejects.toThrow(
        /ENOENT/,
      );
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });


  it("records worktree setup and provision operations when a recorder is provided", async () => {
    const repoRoot = await createTempRepo();
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "provision.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf 'provisioned\\n'",
      ].join("\n"),
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/provision.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorder provision script"]);

    await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/provision.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-540",
        title: "Record workspace operations",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(operations.map((operation) => operation.phase)).toEqual([
      "worktree_prepare",
      "workspace_provision",
    ]);
    expect(operations[0]?.command).toContain("git worktree add");
    expect(operations[0]?.metadata).toMatchObject({
      branchName: "PAP-540-record-workspace-operations",
      created: true,
    });
    expect(operations[1]?.command).toBe("bash ./scripts/provision.sh");
  });

  it("truncates oversized provision command output before storing it in memory", async () => {
    const repoRoot = await createTempRepo();
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "noisy.js"),
      'process.stdout.write("x".repeat(400000));\n',
      "utf8",
    );
    await runGit(repoRoot, ["add", "scripts/noisy.js"]);
    await runGit(repoRoot, ["commit", "-m", "Add noisy provision script"]);

    await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "node ./scripts/noisy.js",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-1142",
        title: "Limit noisy provision output",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    const provisionOperation = operations.find((operation) => operation.phase === "workspace_provision");
    expect(provisionOperation?.result.metadata).toMatchObject({
      stdoutTruncated: true,
      stderrTruncated: false,
    });
    expect(provisionOperation?.result.stdout).toContain("[output truncated to last");
    expect(provisionOperation?.result.stdout?.length ?? 0).toBeLessThan(300000);
  }, 10_000);

  it("reuses an existing branch without resetting it when recreating a missing worktree", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-450-recreate-missing-worktree";

    await runGit(repoRoot, ["checkout", "-b", branchName]);
    await fs.writeFile(path.join(repoRoot, "feature.txt"), "preserve me\n", "utf8");
    await runGit(repoRoot, ["add", "feature.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add preserved feature"]);
    const expectedHead = (await execFileAsync("git", ["rev-parse", branchName], { cwd: repoRoot })).stdout.trim();
    await runGit(repoRoot, ["checkout", "main"]);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-450",
        title: "Recreate missing worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(workspace.branchName).toBe(branchName);
    await expect(fs.readFile(path.join(workspace.cwd, "feature.txt"), "utf8")).resolves.toBe("preserve me\n");
    const actualHead = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workspace.cwd })).stdout.trim();
    expect(actualHead).toBe(expectedHead);
  });

  it("reattaches a missing persisted git worktree before manual control starts it", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-451-restore-persisted-worktree";
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "restore.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf '%s\\n' \"$PAPERCLIP_WORKSPACE_BRANCH\" > .paperclip-restored-branch",
      ].join("\n"),
      "utf8",
    );
    await fs.chmod(path.join(repoRoot, "scripts", "restore.sh"), 0o755);
    await runGit(repoRoot, ["add", "scripts/restore.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add restore script"]);

    await runGit(repoRoot, ["checkout", "-b", branchName]);
    await fs.writeFile(path.join(repoRoot, "feature.txt"), "persisted\n", "utf8");
    await runGit(repoRoot, ["add", "feature.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add persisted feature"]);
    const expectedHead = (await execFileAsync("git", ["rev-parse", branchName], { cwd: repoRoot })).stdout.trim();
    await runGit(repoRoot, ["checkout", "main"]);

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/restore.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-451",
        title: "Restore persisted worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await fs.rm(initial.cwd, { recursive: true, force: true });

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: initial.cwd,
        providerRef: initial.worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName,
        config: {
          provisionCommand: "bash ./scripts/restore.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-451",
        title: "Restore persisted worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(restored).not.toBeNull();
    expect(restored?.cwd).toBe(initial.cwd);
    await expect(fs.readFile(path.join(initial.cwd, "feature.txt"), "utf8")).resolves.toBe("persisted\n");
    await expect(fs.readFile(path.join(initial.cwd, ".paperclip-restored-branch"), "utf8")).resolves.toBe(`${branchName}\n`);
    const actualHead = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: initial.cwd })).stdout.trim();
    expect(actualHead).toBe(expectedHead);
  }, 15_000);

  // SUP-13090: SUP-12986 and SUP-12996 failed EVERY dispatch in ~8s because their reused
  // execution workspaces run the inline provisionCommand
  // `corepack enable && pnpm install --frozen-lockfile --prefer-offline`, which never reaches
  // scripts/provision-worktree.sh and so never inherited SUP-12984's lockfile-mismatch retry.
  describe("pnpm lockfile-mismatch provision retry (SUP-13090)", () => {
    it("rewrites the frozen flag for both pnpm lockfile-mismatch codes and nothing else", () => {
      const command = "corepack enable && pnpm install --frozen-lockfile --prefer-offline";
      const expected = "corepack enable && pnpm install --no-frozen-lockfile --prefer-offline";

      expect(resolvePnpmLockfileMismatchRetryCommand(command, "x ERR_PNPM_LOCKFILE_CONFIG_MISMATCH y")).toBe(expected);
      expect(resolvePnpmLockfileMismatchRetryCommand(command, "x ERR_PNPM_OUTDATED_LOCKFILE y")).toBe(expected);

      // Not a lockfile mismatch — must not be retried.
      expect(resolvePnpmLockfileMismatchRetryCommand(command, "ERR_PNPM_FETCH_404 Not Found")).toBeNull();
      // Nothing to rewrite: retrying would re-run the identical command forever.
      expect(
        resolvePnpmLockfileMismatchRetryCommand("pnpm install --no-frozen-lockfile", "ERR_PNPM_OUTDATED_LOCKFILE"),
      ).toBeNull();
      expect(
        resolvePnpmLockfileMismatchRetryCommand("pnpm install --frozen-lockfile=false", "ERR_PNPM_OUTDATED_LOCKFILE"),
      ).toBeNull();
    });

    async function setUpReusableWorkspaceWithProvisionScript(input: {
      identifier: string;
      scriptBody: string[];
    }) {
      const repoRoot = await createTempRepo();
      const scriptPath = path.join(repoRoot, "..", `paperclip-fake-install-${randomUUID()}.sh`);
      await fs.writeFile(scriptPath, ["#!/usr/bin/env bash", ...input.scriptBody].join("\n"), "utf8");
      await fs.chmod(scriptPath, 0o755);

      const workspace = await realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        config: {
          workspaceStrategy: { type: "git_worktree", branchTemplate: "{{issue.identifier}}-{{slug}}" },
        },
        issue: { id: "issue-1", identifier: input.identifier, title: "Reuse with provision command" },
        agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      });

      const reuse = (provisionCommand: string, recorder: WorkspaceOperationRecorder) =>
        ensurePersistedExecutionWorkspaceAvailable({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-1",
            workspaceId: "workspace-1",
            repoUrl: null,
            repoRef: "HEAD",
          },
          workspace: {
            mode: "isolated_workspace",
            strategyType: "git_worktree",
            cwd: workspace.cwd,
            providerRef: workspace.worktreePath,
            projectId: "project-1",
            projectWorkspaceId: "workspace-1",
            repoUrl: null,
            baseRef: "HEAD",
            branchName: workspace.branchName,
            config: { provisionCommand },
          },
          issue: { id: "issue-1", identifier: input.identifier, title: "Reuse with provision command" },
          agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
          recorder,
        });

      return { repoRoot, workspace, scriptPath, reuse };
    }

    it("retries the reuse provision command without --frozen-lockfile on ERR_PNPM_LOCKFILE_CONFIG_MISMATCH", async () => {
      const { workspace, scriptPath, reuse } = await setUpReusableWorkspaceWithProvisionScript({
        identifier: "PAP-13090",
        scriptBody: [
          "set -uo pipefail",
          'printf "%s\\n" "$*" >> .provision-attempts',
          'for arg in "$@"; do',
          '  if [[ "$arg" == "--no-frozen-lockfile" ]]; then',
          '    printf "installed\\n" > .provision-succeeded',
          "    exit 0",
          "  fi",
          "done",
          'printf "%s\\n" " ERR_PNPM_LOCKFILE_CONFIG_MISMATCH  Cannot proceed with the frozen installation. The current \\"overrides\\" configuration doesn\'t match the value found in the lockfile" >&2',
          "exit 1",
        ],
      });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();

      const restored = await reuse(`bash ${scriptPath} --frozen-lockfile --prefer-offline`, recorder);

      expect(restored).not.toBeNull();
      await expect(fs.readFile(path.join(workspace.cwd, ".provision-succeeded"), "utf8")).resolves.toBe("installed\n");
      // Both attempts ran, in order, and only the second dropped the frozen flag.
      await expect(fs.readFile(path.join(workspace.cwd, ".provision-attempts"), "utf8")).resolves.toBe(
        ["--frozen-lockfile --prefer-offline", "--no-frozen-lockfile --prefer-offline", ""].join("\n"),
      );
      const provisionOps = operations.filter((op) => op.phase === "workspace_provision");
      expect(provisionOps).toHaveLength(2);
      expect(provisionOps[0]?.result.status).toBe("failed");
      expect(provisionOps[0]?.metadata?.lockfileMismatchRetry).toBeUndefined();
      expect(provisionOps[1]?.result.status).toBe("succeeded");
      expect(provisionOps[1]?.metadata?.lockfileMismatchRetry).toBe(true);
    }, 15_000);

    // Negative control: a provision failure that is NOT a lockfile mismatch must still fail the
    // dispatch. A blanket retry would mask registry 404s, EACCES, and missing peers.
    it("does not retry a provision failure that is not a lockfile mismatch", async () => {
      const { workspace, scriptPath, reuse } = await setUpReusableWorkspaceWithProvisionScript({
        identifier: "PAP-13091",
        scriptBody: [
          "set -uo pipefail",
          'printf "%s\\n" "$*" >> .provision-attempts',
          'printf "%s\\n" " ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/nope: Not Found" >&2',
          "exit 1",
        ],
      });
      const { recorder, operations } = createWorkspaceOperationRecorderDouble();

      await expect(reuse(`bash ${scriptPath} --frozen-lockfile --prefer-offline`, recorder)).rejects.toThrow(
        /ERR_PNPM_FETCH_404/,
      );

      await expect(fs.readFile(path.join(workspace.cwd, ".provision-attempts"), "utf8")).resolves.toBe(
        "--frozen-lockfile --prefer-offline\n",
      );
      expect(operations.filter((op) => op.phase === "workspace_provision")).toHaveLength(1);
    }, 15_000);
  });

  it("repairs a clean persisted git worktree branch mismatch when both branches point at the same commit", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-454-repair-clean-branch-mismatch";
    const actualBranch = "PAP-454-publish-head";
    const realWorktreeRoot = path.join(repoRoot, ".paperclip", "real-worktrees");
    const symlinkedWorktreeRoot = path.join(repoRoot, ".paperclip", "worktrees");
    const realWorktreePath = path.join(realWorktreeRoot, expectedBranch);
    const worktreePath = path.join(symlinkedWorktreeRoot, expectedBranch);
    await fs.mkdir(realWorktreeRoot, { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, realWorktreePath, "HEAD"]);
    await fs.symlink(realWorktreeRoot, symlinkedWorktreeRoot, "dir");
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-1",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: expectedBranch,
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-454",
        title: "Repair clean branch mismatch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(restored?.cwd).toBe(worktreePath);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          phase: "worktree_prepare",
          command: "git checkout --ignore-other-worktrees PAP-454-repair-clean-branch-mismatch",
          metadata: expect.objectContaining({
            branchIncoherenceRepair: true,
            expectedBranchName: expectedBranch,
            actualBranchName: actualBranch,
            sourceIssueId: "issue-1",
            executionWorkspaceId: "execution-workspace-1",
            fingerprint: expect.stringMatching(/^workspace_incoherence:v1:sha256:/),
          }),
        }),
      ]),
    );
  }, 15_000);

  it("reattaches a clean forward detached HEAD to the recorded persisted git worktree branch", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-454-reattach-detached-head";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", branchName]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, branchName]);
    await runGit(worktreePath, ["checkout", "--detach"]);
    await fs.writeFile(path.join(worktreePath, "detached.txt"), "detached work\n", "utf8");
    await runGit(worktreePath, ["add", "detached.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add detached work"]);
    const detachedHead = await readGit(worktreePath, ["rev-parse", "HEAD"]);

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-detached",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName,
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
      },
      issue: {
        id: "issue-detached",
        identifier: "PAP-454",
        title: "Repair detached branch mismatch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(restored?.branchName).toBe(branchName);
    expect(restored?.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("moved the recorded branch to that HEAD"),
    ]));
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(branchName);
    await expect(readGit(worktreePath, ["rev-parse", "HEAD"])).resolves.toBe(detachedHead);
  }, 15_000);

  // a detached HEAD that diverged from the recorded branch used to dead-block, because
  // reattachment is only provably lossless when the recorded branch is an ancestor. But the reason
  // divergence is unsafe is that the detached commits are reachable from no ref — and that is
  // repairable: name them on a rescue branch first, exactly as the dirty-quarantine path does, and
  // restoring the recorded branch abandons nothing.
  it("quarantines a diverged clean detached HEAD on a rescue branch before restoring the recorded branch", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "PAP-465-diverged-detached-head";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", branchName]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, branchName]);

    const forkPoint = await readGit(worktreePath, ["rev-parse", "HEAD"]);
    await fs.writeFile(path.join(worktreePath, "recorded.txt"), "recorded work\n", "utf8");
    await runGit(worktreePath, ["add", "recorded.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add recorded branch work"]);
    const recordedHead = await readGit(worktreePath, ["rev-parse", "HEAD"]);

    await runGit(worktreePath, ["checkout", "--detach", forkPoint]);
    await fs.writeFile(path.join(worktreePath, "detached.txt"), "detached work\n", "utf8");
    await runGit(worktreePath, ["add", "detached.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add diverged detached work"]);
    const detachedHead = await readGit(worktreePath, ["rev-parse", "HEAD"]);
    expect(detachedHead).not.toBe(recordedHead);

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-diverged-detached",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName,
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
      },
      issue: {
        id: "issue-diverged-detached",
        identifier: "PAP-465",
        title: "Rescue diverged detached HEAD",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(restored?.branchName).toBe(branchName);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(branchName);
    await expect(readGit(worktreePath, ["rev-parse", "HEAD"])).resolves.toBe(recordedHead);

    // The abandoned commit must survive under a name an operator can see in `git branch`.
    const rescueBranches = (await readGit(repoRoot, ["branch", "--list", "paperclip/rescue/PAP-465/*"]))
      .split("\n")
      .map((line) => line.replace(/^[*+]?\s*/, "").trim())
      .filter((line) => line.length > 0);
    expect(rescueBranches).toHaveLength(1);
    await expect(readGit(repoRoot, ["rev-parse", rescueBranches[0]])).resolves.toBe(detachedHead);
    expect(restored?.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining(rescueBranches[0]),
    ]));
  }, 15_000);

  it("rejects dirty persisted git worktree branch incoherence with bounded recovery evidence", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-455-reject-dirty-branch-mismatch";
    const actualBranch = "PAP-455-publish-head";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "HEAD"]);
    await fs.writeFile(path.join(worktreePath, "untracked.txt"), "not safe to switch\n", "utf8");

    await expect(ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-2",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: expectedBranch,
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
      },
      issue: {
        id: "issue-2",
        identifier: "PAP-455",
        title: "Reject dirty branch mismatch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      enableWorkspaceDirtyQuarantineRepair: false,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_branch_incoherence",
          fingerprint: expect.stringMatching(/^workspace_incoherence:v1:sha256:/),
          sourceIssueId: "issue-2",
          sourceIdentifier: "PAP-455",
          executionWorkspaceId: "execution-workspace-2",
          expectedBranch,
          actualBranch,
          cleanliness: "dirty",
          dirtyPathSample: ["untracked.txt"],
          provenance: expect.objectContaining({
            expectedBranchExists: true,
            actualBranchExists: true,
            sameHead: true,
            ancestryVerdict: "ancestor",
            plainLanguageReason: expect.stringContaining("same commit"),
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            attempted: false,
            succeeded: false,
            reason: "worktree is not clean",
          }),
        }),
      },
    });
  }, 15_000);

  it("routes non-reusable persisted git worktrees through workspace validation recovery", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-455-not-registered-worktree";
    const detachedWorktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await fs.mkdir(path.dirname(detachedWorktreePath), { recursive: true });
    await execFileAsync("git", ["clone", repoRoot, detachedWorktreePath]);
    await runGit(detachedWorktreePath, ["checkout", "-B", expectedBranch]);

    await expect(ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-not-registered",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: detachedWorktreePath,
        providerRef: detachedWorktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: expectedBranch,
      },
      issue: {
        id: "issue-not-registered",
        identifier: "PAP-455",
        title: "Reject unregistered persisted worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: {
          reason: "git_worktree_not_reusable",
          reasonCode: "not_registered",
          worktreePath: detachedWorktreePath,
          executionWorkspaceId: "execution-workspace-not-registered",
        },
      },
    });
  }, 15_000);

  it("adopts an existing persisted git worktree when the checked-out branch is forward of the recorded branch", async () => {
    const repoRoot = await createTempRepo();

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-456",
        title: "Keep persisted branch coherent",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    const actualBranch = "PAP-456-push-pr-head";
    await runGit(initial.cwd, ["checkout", "-b", actualBranch]);
    await fs.writeFile(path.join(initial.cwd, "publish.txt"), "publish\n", "utf8");
    await runGit(initial.cwd, ["add", "publish.txt"]);
    await runGit(initial.cwd, ["commit", "-m", "Add publish branch work"]);

    if (!initial.branchName) throw new Error("expected realized worktree branch name");
    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-3",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: initial.cwd,
        providerRef: initial.worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: initial.branchName,
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
      },
      issue: {
        id: "issue-3",
        identifier: "PAP-456",
        title: "Keep persisted branch coherent",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(restored?.branchName).toBe(actualBranch);
    expect(restored?.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("adopted it for subsequent runs"),
    ]));
    await expect(readGit(initial.cwd, ["branch", "--show-current"])).resolves.toBe(actualBranch);
  }, 15_000);

  it("classifies persisted git worktree branch incoherence as diverged when the checked-out branch is not forward", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-457-recorded-work";
    const actualBranch = "PAP-457-sibling-work";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "HEAD"]);

    await runGit(repoRoot, ["checkout", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded.txt"), "recorded branch work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorded branch work"]);

    await fs.writeFile(path.join(worktreePath, "actual.txt"), "actual branch work\n", "utf8");
    await runGit(worktreePath, ["add", "actual.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add actual branch work"]);

    // Both branches carry a commit the other does not, so neither side can be discarded — and
    // neither is. Restoring the recorded branch leaves the sibling commit on its own ref.
    const restored = await expectPersistedBranchMismatchRepaired({
      repoRoot,
      worktreePath,
      expectedBranch,
      issueId: "issue-diverged",
      executionWorkspaceId: "execution-workspace-diverged",
    });
    expect(restored.warnings.join("\n")).toContain(`parked on "${actualBranch}"`);
    await expect(readGit(repoRoot, ["log", "-1", "--format=%s", `refs/heads/${actualBranch}`]))
      .resolves.toBe("Add actual branch work");
  }, 15_000);

  it("routes a deleted recorded branch with a clean worktree to forward adoption when reconcile-forward is enabled", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-458-deleted-recorded-branch";
    const actualBranch = "PAP-458-actual-work";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "HEAD"]);
    await runGit(repoRoot, ["branch", "-D", expectedBranch]);

    let error: unknown = null;
    try {
      await ensurePersistedExecutionWorkspaceAvailable({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        workspace: {
          id: "execution-workspace-deleted-branch",
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: worktreePath,
          providerRef: worktreePath,
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
          repoUrl: null,
          baseRef: "HEAD",
          branchName: expectedBranch,
          metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
        },
        issue: {
          id: "issue-deleted-branch",
          identifier: "PAP-458",
          title: "Classify deleted branch ancestry",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
        enableWorkspaceBranchReconcileForward: true,
      });
    } catch (err) {
      error = err;
    }

    // Without a database the adoption cannot be audited, so it still fails closed —
    // but through the forward-adoption path rather than "expected branch does not exist".
    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_branch_incoherence",
          sourceIssueId: "issue-deleted-branch",
          sourceIdentifier: "PAP-458",
          executionWorkspaceId: "execution-workspace-deleted-branch",
          expectedBranch,
          actualBranch,
          cleanliness: "clean",
          provenance: expect.objectContaining({
            expectedBranchExists: false,
            actualBranchExists: true,
            expectedHeadSha: null,
            sameHead: false,
            ancestryVerdict: "unknown",
            plainLanguageReason: expect.stringContaining("missing a resolvable HEAD commit"),
          }),
          safeRepair: expect.objectContaining({
            attempted: false,
            succeeded: false,
            reason: "forward reconciliation adoption requires database access to audit after workspace realization",
          }),
        }),
      },
    });
  }, 15_000);

  it("keeps a deleted recorded branch fail-closed when reconcile-forward is disabled", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-458-deleted-recorded-branch-flag-off";
    const actualBranch = "PAP-458-actual-work-flag-off";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "HEAD"]);
    await runGit(repoRoot, ["branch", "-D", expectedBranch]);

    let error: unknown = null;
    try {
      await ensurePersistedExecutionWorkspaceAvailable({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        workspace: {
          id: "execution-workspace-deleted-branch-flag-off",
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: worktreePath,
          providerRef: worktreePath,
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
          repoUrl: null,
          baseRef: "HEAD",
          branchName: expectedBranch,
          metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
        },
        issue: {
          id: "issue-deleted-branch-flag-off",
          identifier: "PAP-458",
          title: "Classify deleted branch ancestry",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
        enableWorkspaceBranchReconcileForward: false,
      });
    } catch (err) {
      error = err;
    }

    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          cleanliness: "clean",
          provenance: expect.objectContaining({
            expectedBranchExists: false,
            actualBranchExists: true,
            ancestryVerdict: "unknown",
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            attempted: false,
            succeeded: false,
            reason: "expected branch does not exist",
          }),
        }),
      },
    });
  }, 15_000);

  it("rebinds deleted recorded branch to default branch when worktree is clean and on default", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-460-deleted-recorded-branch";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, expectedBranch]);
    await runGit(repoRoot, ["worktree", "remove", worktreePath]);
    await runGit(repoRoot, ["branch", "-D", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "--detach", worktreePath]);
    await runGit(worktreePath, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await runGit(worktreePath, ["reset", "--hard", "HEAD"]);

    const result = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-deleted-branch-default",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: expectedBranch,
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
      },
      issue: {
        id: "issue-deleted-branch-default",
        identifier: "PAP-460",
        title: "Rebind deleted branch to default",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      // Reconcile-forward off on purpose. With it on, a missing recorded branch over a
      // clean registered branch is handled by forward adoption, which shadows this
      // narrower default-branch rebind and needs a database to audit itself with; that
      // path is covered by the deleted-branch adoption test above. Off, the rebind this
      // test exists for is the code that runs, and it still needs no database.
      enableWorkspaceBranchReconcileForward: false,
    });

    expect(result?.branchName).toBe("main");
    expect(result?.pendingForwardBranchReconcile).toBeUndefined();
  }, 15_000);

  it("does NOT rebind a dirty worktree with deleted recorded branch to the default branch", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-463-dirty-deleted";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, expectedBranch]);
    await runGit(repoRoot, ["worktree", "remove", worktreePath]);
    await runGit(repoRoot, ["branch", "-D", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "--detach", worktreePath]);
    await runGit(worktreePath, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await runGit(worktreePath, ["reset", "--hard", "HEAD"]);
    await fs.writeFile(path.join(worktreePath, "dirty.txt"), "dirty work\n", "utf8");

    let error: unknown = null;
    try {
      await ensurePersistedExecutionWorkspaceAvailable({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        workspace: {
          id: "execution-workspace-dirty-deleted",
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: worktreePath,
          providerRef: worktreePath,
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
          repoUrl: null,
          baseRef: "HEAD",
          branchName: expectedBranch,
          metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
        },
        issue: {
          id: "issue-dirty-deleted",
          identifier: "PAP-463",
          title: "Dirty deleted branch non-rebind",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
        enableWorkspaceBranchReconcileForward: true,
      });
    } catch (err) {
      error = err;
    }

    expect(error).toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_branch_incoherence",
          cleanliness: "dirty",
          provenance: expect.objectContaining({
            expectedBranchExists: false,
            actualBranchIsDefaultBranch: true,
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            attempted: false,
            succeeded: false,
            reason: "worktree is not clean",
          }),
        }),
      },
    });
  }, 15_000);

  it("does NOT rebind a deleted recorded branch when the worktree is on an unrelated registered task branch", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-464-deleted-unrelated";
    const actualBranch = "PAP-999-unrelated-task";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await runGit(repoRoot, ["checkout", "-b", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded-task.txt"), "recorded task work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded-task.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorded task work"]);
    await runGit(repoRoot, ["checkout", "main"]);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "main"]);
    await fs.writeFile(path.join(worktreePath, "unrelated-task.txt"), "unrelated task work\n", "utf8");
    await runGit(worktreePath, ["add", "unrelated-task.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add unrelated task work"]);
    await runGit(repoRoot, ["branch", "-D", expectedBranch]);

    await expectPersistedBranchMismatchRejected({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      issueId: "issue-unrelated-deleted",
      executionWorkspaceId: "execution-workspace-unrelated-deleted",
      expectedAncestryVerdict: "unknown",
      // Same shape as the sibling deleted-branch case above: the recorded branch is
      // gone and the worktree is clean on its registered branch, so this now enters
      // the forward-adoption path, which fails closed here because there is no
      // database to audit the adoption with. The refusal itself is unchanged
      // (eligible/attempted/succeeded stay false), and the flag-off test still pins
      // the "expected branch does not exist" refusal.
      expectedReason: "forward reconciliation adoption requires database access to audit after workspace realization",
    });
  }, 15_000);

  it("keeps forward reconciliation fail-closed for same-content rewritten history", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-459-recorded-content";
    const actualBranch = "PAP-459-rewritten-content";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await runGit(repoRoot, ["checkout", "-b", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "same-content.txt"), "same content\n", "utf8");
    await runGit(repoRoot, ["add", "same-content.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add content on recorded branch"]);
    await runGit(repoRoot, ["checkout", "main"]);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "main"]);
    await fs.writeFile(path.join(worktreePath, "same-content.txt"), "same content\n", "utf8");
    await runGit(worktreePath, ["add", "same-content.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add content on rewritten branch"]);

    // Same content, different sha. Git cannot prove the rewritten commit is contained in the
    // recorded branch — but the rewritten commit lives on a live named branch, so restoring the
    // recorded branch strands nothing. SUP-11207: this used to dead-block the workspace forever.
    const restored = await expectPersistedBranchMismatchRepaired({
      repoRoot,
      worktreePath,
      expectedBranch,
      issueId: "issue-rewritten-history",
      executionWorkspaceId: "execution-workspace-rewritten-history",
    });
    expect(restored.warnings.join("\n")).toContain(`parked on "${actualBranch}"`);
    // The rewritten commit is still reachable from the branch it was made on.
    await expect(readGit(repoRoot, ["rev-parse", "--verify", `refs/heads/${actualBranch}`]))
      .resolves.toMatch(/^[0-9a-f]{40}$/);
  }, 15_000);

  // SUP-11207: an agent that runs `git checkout -b` inside its own execution worktree and never
  // switches back used to leave the workspace permanently dead-blocked behind
  // workspace_validation_failed on every subsequent dispatch. The commits it made are not at risk:
  // they are reachable from the branch it created, under a name `git branch` shows.
  it("restores the recorded branch when a clean worktree was left on another live named branch", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-459-recorded-task";
    const actualBranch = "PAP-999-unrelated-task";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await runGit(repoRoot, ["checkout", "-b", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded-task.txt"), "recorded task work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded-task.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorded task work"]);
    await runGit(repoRoot, ["checkout", "main"]);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "main"]);
    await fs.writeFile(path.join(worktreePath, "unrelated-task.txt"), "unrelated task work\n", "utf8");
    await runGit(worktreePath, ["add", "unrelated-task.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add unrelated task work"]);
    const strandedSha = await readGit(worktreePath, ["rev-parse", "HEAD"]);

    const restored = await expectPersistedBranchMismatchRepaired({
      repoRoot,
      worktreePath,
      expectedBranch,
      issueId: "issue-unrelated-task",
      executionWorkspaceId: "execution-workspace-unrelated-task",
    });

    // The warning must name the branch the work was left on, or an agent resuming on the recorded
    // branch just sees its previous commits vanish and redoes them.
    expect(restored.warnings.join("\n")).toContain(`parked on "${actualBranch}"`);
    await expect(readGit(repoRoot, ["rev-parse", "--verify", `refs/heads/${actualBranch}`]))
      .resolves.toBe(strandedSha);
  }, 15_000);

  // The invariant here is that a restore must never make a commit unreachable — not that it must
  // refuse. Refusal used to be the only way to honour that (SUP-11207), at the cost of
  // dead-blocking the issue forever; this change honours it by naming the commit first instead. The
  // assertions below are on reachability, which is the property that actually matters.
  it("never strands a detached HEAD's commits when restoring the recorded branch", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-460-recorded-detached";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await runGit(repoRoot, ["checkout", "-b", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded-task.txt"), "recorded task work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded-task.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorded task work"]);
    const recordedSha = await readGit(repoRoot, ["rev-parse", "HEAD"]);
    await runGit(repoRoot, ["checkout", "main"]);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["worktree", "add", "--detach", worktreePath, "main"]);
    await fs.writeFile(path.join(worktreePath, "detached-task.txt"), "detached work\n", "utf8");
    await runGit(worktreePath, ["add", "detached-task.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add detached work"]);
    const strandedSha = await readGit(worktreePath, ["rev-parse", "HEAD"]);

    const restored = await expectPersistedBranchMismatchRepaired({
      repoRoot,
      worktreePath,
      expectedBranch,
      issueId: "issue-detached-unreachable",
      executionWorkspaceId: "execution-workspace-detached-unreachable",
    });

    await expect(readGit(worktreePath, ["rev-parse", "HEAD"])).resolves.toBe(recordedSha);

    // The commit that was reachable only from the detached HEAD must now be reachable from a
    // branch ref an operator can see, and the warning must name that ref.
    const rescueBranches = (await readGit(repoRoot, ["branch", "--contains", strandedSha, "--format=%(refname:short)"]))
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(rescueBranches).toHaveLength(1);
    expect(rescueBranches[0]).toMatch(/^paperclip\/rescue\//);
    expect(restored.warnings.join("\n")).toContain(rescueBranches[0]);
  }, 15_000);

  it("repairs a clean persisted git worktree branch mismatch when the live branch is behind the recorded branch", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "PAP-459-recorded-ahead";
    const actualBranch = "PAP-459-live-behind";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, expectedBranch]);

    await runGit(repoRoot, ["checkout", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded-ahead.txt"), "recorded branch moved ahead\n", "utf8");
    await runGit(repoRoot, ["add", "recorded-ahead.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Move recorded branch ahead"]);

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: "execution-workspace-live-behind",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: expectedBranch,
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
      },
      issue: {
        id: "issue-live-behind",
        identifier: "PAP-459",
        title: "Repair diverged branch with live branch behind",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      enableWorkspaceBranchReconcileForward: true,
    });

    expect(restored).not.toBeNull();
    expect(restored!.branchName).toBe(expectedBranch);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
  }, 15_000);

  it("classifies an orphaned nested worktree directory as worktree_metadata_missing", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "SUP-11169-orphaned-worktree";

    // Create a recorded branch in the parent repository.
    await runGit(repoRoot, ["checkout", "-b", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded.txt"), "recorded branch work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add recorded branch work"]);
    await runGit(repoRoot, ["checkout", "main"]);

    // Create an orphaned, populated directory nested inside the parent repository
    // without any .git metadata. Git commands run inside it resolve upward to the
    // parent repository, which previously produced a misleading `diverged` verdict
    // sourced from the parent repo's working tree.
    const orphanedPath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await fs.mkdir(path.join(orphanedPath, "src"), { recursive: true });
    await fs.writeFile(path.join(orphanedPath, "src", "file.ts"), "export const x = 1;\n", "utf8");

    await expect(ensureGitWorktreeBranchCoherent({
      repoRoot,
      worktreePath: orphanedPath,
      expectedBranchName: expectedBranch,
      sourceIssue: {
        id: "issue-orphaned",
        identifier: "PAP-11169",
        title: "Orphaned nested worktree",
      },
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "worktree_metadata_missing",
          fingerprint: expect.stringMatching(/^workspace_metadata_missing:v1:sha256:/),
          sourceIssueId: "issue-orphaned",
          sourceIdentifier: "PAP-11169",
          expectedBranch: expectedBranch,
          actualBranch: null,
          cleanliness: "unknown",
          dirtyPathSample: [],
          provenance: expect.objectContaining({
            expectedBranchExists: true,
            actualBranchRef: null,
            actualHeadSha: null,
            registeredPathFound: false,
            ancestryVerdict: "unknown",
          }),
          safeRepair: expect.objectContaining({
            eligible: true,
            attempted: false,
            succeeded: false,
            reason: expect.stringContaining("worktree metadata is missing"),
          }),
        }),
      },
    });
  }, 15_000);

  it("classifies a registered worktree whose .git file was lost as worktree_metadata_missing", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "SUP-11169-lost-git-file";
    const actualBranch = "SUP-11169-lost-git-file-live";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);

    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, "HEAD"]);

    await fs.writeFile(path.join(worktreePath, "actual.txt"), "live work\n", "utf8");
    await runGit(worktreePath, ["add", "actual.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add live work"]);

    await fs.unlink(path.join(worktreePath, ".git"));

    await expect(ensureGitWorktreeBranchCoherent({
      repoRoot,
      worktreePath,
      expectedBranchName: expectedBranch,
      sourceIssue: {
        id: "issue-lost-git",
        identifier: "PAP-11169",
        title: "Lost git file worktree",
      },
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "worktree_metadata_missing",
          provenance: expect.objectContaining({
            registeredPathFound: false,
            ancestryVerdict: "unknown",
            actualHeadSha: null,
          }),
        }),
      },
    });
  }, 15_000);

  it("returns a structured validation failure when the worktree registry cannot be read", async () => {
    const repoRoot = await createTempRepo();
    const expectedBranch = "SUP-20435-registry-unreadable";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await runGit(repoRoot, ["worktree", "add", "-b", expectedBranch, worktreePath, "HEAD"]);
    await runGit(worktreePath, ["checkout", "--detach"]);

    const gitDir = path.join(repoRoot, ".git");
    const hiddenGitDir = path.join(repoRoot, ".git-hidden-for-test");
    await fs.rename(gitDir, hiddenGitDir);
    await fs.writeFile(gitDir, "not a git directory\n", "utf8");
    try {
      await expect(ensureGitWorktreeBranchCoherent({
        repoRoot,
        worktreePath,
        expectedBranchName: expectedBranch,
        actualBranchName: "some-other-branch",
        sourceIssue: {
          id: "issue-registry",
          identifier: "SUP-20435",
          title: "Registry unreadable",
        },
      })).rejects.toMatchObject({
        name: "WorkspaceRuntimeValidationFailure",
        code: "workspace_validation_failed",
        resultJson: {
          workspaceValidation: expect.objectContaining({
            reason: "git_worktree_registry_unreadable",
            reasonCode: "worktree_list_failed",
            worktreePath,
            repoRoot,
          }),
        },
      });
    } finally {
      await fs.rm(gitDir, { force: true });
      await fs.rename(hiddenGitDir, gitDir).catch(() => undefined);
    }
  }, 15_000);

  it("does not reuse a missing persisted local filesystem workspace", async () => {
    const baseCwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-workspace-base-"));
    const missingCwd = path.join(baseCwd, "missing-workspace");

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: null,
        repoUrl: null,
        repoRef: null,
      },
      workspace: {
        mode: "shared_workspace",
        strategyType: "project_primary",
        cwd: missingCwd,
        providerRef: null,
        projectId: "project-1",
        projectWorkspaceId: null,
        repoUrl: null,
        baseRef: null,
        branchName: null,
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-453",
        title: "Missing local workspace",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(restored).toBeNull();
  });

  it("reprovisions an existing persisted git worktree before manual control starts it", async () => {
    const repoRoot = await createTempRepo();
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, "scripts", "restore.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "printf 'reprovisioned\\n' > .paperclip-restored-state",
      ].join("\n"),
      "utf8",
    );
    await fs.chmod(path.join(repoRoot, "scripts", "restore.sh"), 0o755);
    await runGit(repoRoot, ["add", "scripts/restore.sh"]);
    await runGit(repoRoot, ["commit", "-m", "Add reprovision script"]);

    const initial = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          provisionCommand: "bash ./scripts/restore.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-452",
        title: "Reprovision persisted worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await fs.rm(path.join(initial.cwd, ".paperclip-restored-state"), { force: true });

    await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: initial.cwd,
        providerRef: initial.worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName: initial.branchName,
        config: {
          provisionCommand: "bash ./scripts/restore.sh",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-452",
        title: "Reprovision persisted worktree",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await expect(fs.readFile(path.join(initial.cwd, ".paperclip-restored-state"), "utf8")).resolves.toBe("reprovisioned\n");
  }, 15_000);

  it("rejects an empty base checkout path with a clear cause", async () => {
    // An empty base path makes the later "git" spawn fail with a raw ENOENT.
    // The reopen must throw a clear cause first that names the empty checkout.
    let error: unknown = null;
    try {
      await ensurePersistedExecutionWorkspaceAvailable({
        base: {
          baseCwd: "",
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        workspace: {
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: "/does-not-exist/worktree",
          providerRef: "/does-not-exist/worktree",
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
          repoUrl: null,
          baseRef: "HEAD",
          branchName: "feature-branch",
        },
        issue: {
          id: "issue-1",
          identifier: "PAP-461",
          title: "Empty base checkout path",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
      });
    } catch (err) {
      error = err;
    }

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "Cannot rebuild the git worktree: the base project checkout path is empty.",
    );
  });

  it("preserves a whitespace-only base checkout path and reports it as missing", async () => {
    // The reopen must use the persisted base path exactly. A trim would change
    // a whitespace-only path into an empty path and hide the real cause.
    // A directory name can consist of spaces, so keep the path unchanged and
    // let the directory-exists check report the missing checkout.
    let error: unknown = null;
    try {
      await ensurePersistedExecutionWorkspaceAvailable({
        base: {
          baseCwd: "   ",
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: "HEAD",
        },
        workspace: {
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: "/does-not-exist/worktree",
          providerRef: "/does-not-exist/worktree",
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
          repoUrl: null,
          baseRef: "HEAD",
          branchName: "feature-branch",
        },
        issue: {
          id: "issue-1",
          identifier: "PAP-461",
          title: "Whitespace base checkout path",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
      });
    } catch (err) {
      error = err;
    }

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "Cannot rebuild the git worktree: the base project checkout directory does not exist.",
    );
  });

  it("auto-detects the default branch when baseRef is not configured", async () => {
    // Create a repo with "master" as default branch (not "main")
    const repoRoot = await createTempRepo("master");

    // Set up a bare remote and push master so refs/remotes/origin/master
    // exists locally. Note: refs/remotes/origin/HEAD is NOT set by a manual
    // fetch — that requires git clone or git remote set-head. This test
    // exercises the heuristic fallback path in detectDefaultBranch.
    const bareRemote = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-bare-"));
    await runGit(bareRemote, ["init", "--bare"]);
    await runGit(repoRoot, ["remote", "add", "origin", bareRemote]);
    await runGit(repoRoot, ["push", "-u", "origin", "master"]);
    await runGit(repoRoot, ["fetch", "origin"]);

    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: null,
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          // No baseRef configured — should default to origin/master.
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-460",
        title: "Auto detect default branch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(workspace.strategy).toBe("git_worktree");
    expect(workspace.created).toBe(true);
    // The worktree should have been created successfully from the canonical remote base.
    const worktreeOp = operations.find(op => op.phase === "worktree_prepare" && op.metadata?.created);
    expect(worktreeOp).toBeDefined();
    expect(worktreeOp!.metadata!.baseRef).toBe("origin/master");
  }, 10_000);

  it("auto-detects the default branch via symbolic-ref when origin/HEAD is set", async () => {
    const repoRoot = await createTempRepo("main");
    await runGit(repoRoot, ["branch", "-f", "master", "main"]);

    const bareRemote = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-bare-symref-"));
    await runGit(bareRemote, ["init", "--bare"]);
    await runGit(repoRoot, ["remote", "add", "origin", bareRemote]);
    await runGit(repoRoot, ["branch", "-f", "master"]);
    await runGit(repoRoot, ["push", "-u", "origin", "main", "master"]);
    await runGit(repoRoot, ["fetch", "origin"]);
    // Explicitly set refs/remotes/origin/HEAD to exercise the symbolic-ref path
    // (git remote set-head -a requires the remote to advertise HEAD, so we set it manually)
    await runGit(repoRoot, ["remote", "set-head", "origin", "main"]);

    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: null,
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          // No baseRef configured — origin/master is preferred over the symbolic-ref.
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-461",
        title: "Auto detect default branch via symref",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(workspace.strategy).toBe("git_worktree");
    expect(workspace.created).toBe(true);
    const worktreeOp = operations.find(op => op.phase === "worktree_prepare" && op.metadata?.created);
    expect(worktreeOp).toBeDefined();
    expect(worktreeOp!.metadata!.baseRef).toBe("origin/master");
  }, 10_000);

  it("emits a warning when no baseRef, repoRef, or defaultRef is configured and falls back to the detected default branch", async () => {
    const repoRoot = await createTempRepo("master");
    const bareRemote = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-bare-"));
    await runGit(bareRemote, ["init", "--bare"]);
    await runGit(repoRoot, ["remote", "add", "origin", bareRemote]);
    await runGit(repoRoot, ["push", "-u", "origin", "master"]);
    await runGit(repoRoot, ["fetch", "origin"]);

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: null,
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-462",
        title: "Warn on unconfigured base",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(workspace.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("No baseRef configured"),
      ]),
    );
  }, 10_000);

  it("uses the repoRef from base input when no strategy baseRef is set", async () => {
    const repoRoot = await createTempRepo("main");
    const bareRemote = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-bare-"));
    await runGit(bareRemote, ["init", "--bare"]);
    await runGit(repoRoot, ["remote", "add", "origin", bareRemote]);
    await runGit(repoRoot, ["push", "-u", "origin", "main"]);
    await runGit(repoRoot, ["fetch", "origin"]);

    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "origin/main",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-463",
        title: "Use repoRef from base",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(workspace.strategy).toBe("git_worktree");
    expect(workspace.created).toBe(true);
    const worktreeOp = operations.find(op => op.phase === "worktree_prepare" && op.metadata?.created);
    expect(worktreeOp).toBeDefined();
    expect(worktreeOp!.metadata!.baseRef).toBe("origin/main");
  }, 10_000);

  it("uses the strategy baseRef over the base input repoRef", async () => {
    const repoRoot = await createTempRepo("main");
    const bareRemote = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-bare-"));
    await runGit(bareRemote, ["init", "--bare"]);
    await runGit(repoRoot, ["remote", "add", "origin", bareRemote]);
    await runGit(repoRoot, ["push", "-u", "origin", "main"]);
    await runGit(repoRoot, ["fetch", "origin"]);

    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "origin/some-other-branch",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          baseRef: "origin/main",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-464",
        title: "Strategy baseRef wins",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recorder,
    });

    expect(workspace.strategy).toBe("git_worktree");
    expect(workspace.created).toBe(true);
    const worktreeOp = operations.find(op => op.phase === "worktree_prepare" && op.metadata?.created);
    expect(worktreeOp).toBeDefined();
    // strategy baseRef "origin/main" should beat the base input repoRef "origin/some-other-branch"
    expect(worktreeOp!.metadata!.baseRef).toBe("origin/main");
  }, 10_000);

  it("removes a created git worktree and branch during cleanup", async () => {
    const repoRoot = await createTempRepo();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-449",
        title: "Cleanup workspace",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(workspace.branchCreatedByRuntime).toBe(true);

    const cleanup = await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        companyId: "company-1",
        id: "execution-workspace-1",
        cwd: workspace.cwd,
        providerType: "git_worktree",
        providerRef: workspace.worktreePath,
        branchName: workspace.branchName,
        repoUrl: workspace.repoUrl,
        baseRef: workspace.repoRef,
        projectId: workspace.projectId,
        projectWorkspaceId: workspace.workspaceId,
        sourceIssueId: "issue-1",
        metadata: {
          createdByRuntime: workspace.branchCreatedByRuntime,
          gitBranchOwnershipVersion: 1,
        },
      },
      projectWorkspace: {
        cwd: repoRoot,
        cleanupCommand: null,
      },
    });

    expect(cleanup.cleaned).toBe(true);
    expect(cleanup.warnings).toEqual([]);
    await expect(fs.stat(workspace.cwd)).rejects.toThrow();
    await expect(
      execFileAsync("git", ["branch", "--list", workspace.branchName!], { cwd: repoRoot }),
    ).resolves.toMatchObject({
      stdout: "",
    });
  });

  it("finishes cleanup with a saved command skipped and recorded when the managed sandbox is required", async () => {
    const repoRoot = await createTempRepo();
    const marker = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-cleanup-marker-")), "ran");
    const operations: Array<{ phase: string; status: string }> = [];
    const recorder = {
      attachExecutionWorkspaceId: async () => {},
      recordOperation: async (input: any) => {
        const result = await input.run(async () => {});
        operations.push({ phase: input.phase, status: result.status ?? "succeeded" });
        return { id: randomUUID(), phase: input.phase, status: result.status ?? "succeeded" } as any;
      },
    } as any;
    const workspace = await realizeExecutionWorkspace({
      base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
      config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "{{issue.identifier}}-{{slug}}" } },
      issue: { id: "issue-cl", identifier: "PAP-cl", title: "Cleanup" },
      agent: { id: "agent-cl", name: "Codex", companyId: "company-cl" },
    });
    const worktreePath = workspace.worktreePath!;
    const nestedCheckout = path.join(worktreePath, "vendor", "nested-repo");
    await fs.mkdir(nestedCheckout, { recursive: true });
    await execFileAsync("git", ["init"], { cwd: nestedCheckout });
    const nestedMarker = path.join(nestedCheckout, "KEEP");
    await fs.writeFile(nestedMarker, "keep");
    const worktreeSentinel = path.join(worktreePath, "SENTINEL");
    await fs.writeFile(worktreeSentinel, "untouched");
    process.env.PAPERCLIP_HOME = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-home-"));
    const restoreFloor = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) });
    try {
      const cleanup = await cleanupExecutionWorkspaceArtifacts({
        workspace: {
          companyId: "company-cl", id: "execution-workspace-cl", cwd: workspace.cwd, providerType: "git_worktree",
          providerRef: workspace.worktreePath, branchName: workspace.branchName, repoUrl: workspace.repoUrl,
          baseRef: workspace.repoRef, projectId: workspace.projectId, projectWorkspaceId: workspace.workspaceId,
          sourceIssueId: "issue-cl", metadata: { createdByRuntime: workspace.branchCreatedByRuntime, gitBranchOwnershipVersion: 1 },
        },
        projectWorkspace: { cwd: repoRoot, cleanupCommand: `touch ${marker}` },
        recorder,
      });
      expect(cleanup.cleaned).toBe(true);
      await expect(fs.stat(marker)).rejects.toThrow();
      await expect(fs.stat(worktreePath)).resolves.toBeDefined();
      await expect(fs.stat(worktreeSentinel)).resolves.toBeDefined();
      await expect(fs.stat(nestedMarker)).resolves.toBeDefined();
      await expect(fs.stat(path.join(nestedCheckout, ".git"))).resolves.toBeDefined();
      expect(operations).toEqual([{ phase: "workspace_teardown", status: "skipped" }]);
    } finally { restoreFloor(); }
  });

  it("deletes a runtime-created branch at its verified tip after a reuse realization", async () => {
    const repoRoot = await createTempRepo();
    const realizationInput = {
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-reused-cleanup",
        identifier: "PAP-17633",
        title: "Preserve branch ownership across reuse",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    } satisfies Parameters<typeof realizeExecutionWorkspace>[0];

    const initial = await realizeExecutionWorkspace(realizationInput);
    expect(initial.branchCreatedByRuntime).toBe(true);
    const verifiedBranchTip = await readGit(initial.cwd, ["rev-parse", "HEAD"]);

    const reused = await realizeExecutionWorkspace({
      ...realizationInput,
      recordedBranchOwnership: {
        branchName: initial.branchName!,
        createdByRuntime: initial.branchCreatedByRuntime,
      },
    });
    expect(reused.created).toBe(false);
    expect(reused.branchCreatedByRuntime).toBe(true);

    const cleanup = await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        companyId: "company-1",
        id: "execution-workspace-reused-cleanup",
        cwd: reused.cwd,
        providerType: "git_worktree",
        providerRef: reused.worktreePath,
        branchName: reused.branchName,
        repoUrl: reused.repoUrl,
        baseRef: reused.repoRef,
        projectId: reused.projectId,
        projectWorkspaceId: reused.workspaceId,
        sourceIssueId: "issue-reused-cleanup",
        metadata: {
          createdByRuntime: reused.branchCreatedByRuntime,
          gitBranchOwnershipVersion: 1,
        },
      },
      projectWorkspace: {
        cwd: repoRoot,
        cleanupCommand: null,
      },
      expectedBranchHeadSha: verifiedBranchTip,
    });

    expect(cleanup.cleaned).toBe(true);
    expect(cleanup.warnings).toEqual([]);
    await expect(fs.stat(reused.cwd)).rejects.toThrow();
    await expect(
      execFileAsync("git", ["rev-parse", "--verify", `refs/heads/${reused.branchName}`], {
        cwd: repoRoot,
      }),
    ).rejects.toThrow();
  });

  it("keeps a runtime-created branch when its tip changes after guarded worktree removal", async () => {
    const repoRoot = await createTempRepo();
    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-450",
        title: "Race branch cleanup",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });
    const expectedHeadSha = await readGit(workspace.cwd, ["rev-parse", "HEAD"]);
    await fs.writeFile(path.join(repoRoot, "raced.txt"), "new work\n", "utf8");
    await runGit(repoRoot, ["add", "raced.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Raced branch update"]);
    const racedHeadSha = await readGit(repoRoot, ["rev-parse", "HEAD"]);

    const cleanup = await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        companyId: "company-1",
        id: "execution-workspace-1",
        cwd: workspace.cwd,
        providerType: "git_worktree",
        providerRef: workspace.worktreePath,
        branchName: workspace.branchName,
        repoUrl: workspace.repoUrl,
        baseRef: workspace.repoRef,
        projectId: workspace.projectId,
        projectWorkspaceId: workspace.workspaceId,
        sourceIssueId: "issue-1",
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
      },
      projectWorkspace: {
        cwd: repoRoot,
        cleanupCommand: null,
      },
      expectedBranchHeadSha: expectedHeadSha,
      beforeBranchDelete: async () => {
        await runGit(repoRoot, ["update-ref", `refs/heads/${workspace.branchName}`, racedHeadSha]);
      },
    });

    expect(cleanup.cleaned).toBe(true);
    expect(cleanup.warnings).toHaveLength(1);
    expect(cleanup.warnings[0]).toContain(`Skipped deleting branch "${workspace.branchName}"`);
    expect(await readGit(repoRoot, ["rev-parse", `refs/heads/${workspace.branchName}`])).toBe(racedHeadSha);
  });

  it("keeps an unmerged runtime-created branch and warns instead of force deleting it", async () => {
    const repoRoot = await createTempRepo();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-451",
        title: "Keep unmerged branch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    await fs.writeFile(path.join(workspace.cwd, "unmerged.txt"), "still here\n", "utf8");
    await runGit(workspace.cwd, ["add", "unmerged.txt"]);
    await runGit(workspace.cwd, ["commit", "-m", "Keep unmerged work"]);

    const cleanup = await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        companyId: "company-1",
        id: "execution-workspace-1",
        cwd: workspace.cwd,
        providerType: "git_worktree",
        providerRef: workspace.worktreePath,
        branchName: workspace.branchName,
        repoUrl: workspace.repoUrl,
        baseRef: workspace.repoRef,
        projectId: workspace.projectId,
        projectWorkspaceId: workspace.workspaceId,
        sourceIssueId: "issue-1",
        metadata: {
          ...RUNTIME_OWNED_GIT_BRANCH_METADATA,
        },
      },
      projectWorkspace: {
        cwd: repoRoot,
        cleanupCommand: null,
      },
    });

    expect(cleanup.cleaned).toBe(true);
    expect(cleanup.warnings).toHaveLength(1);
    expect(cleanup.warnings[0]).toContain(`Skipped deleting branch "${workspace.branchName}"`);
    await expect(
      execFileAsync("git", ["branch", "--list", workspace.branchName!], { cwd: repoRoot }),
    ).resolves.toMatchObject({
      stdout: expect.stringContaining(workspace.branchName!),
    });
  }, 10_000);

  async function realizeWorktreeForCleanup(repoRoot: string, identifier: string, title: string) {
    return realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: { id: "issue-1", identifier, title },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    });
  }

  function cleanupInputForWorkspace(
    workspace: RealizedExecutionWorkspace,
    repoRoot: string,
    executionWorkspaceId: string,
  ) {
    return {
      workspace: {
        id: executionWorkspaceId,
        companyId: "company-1",
        cwd: workspace.cwd,
        providerType: "git_worktree",
        providerRef: workspace.worktreePath,
        branchName: workspace.branchName,
        repoUrl: workspace.repoUrl,
        baseRef: workspace.repoRef,
        projectId: workspace.projectId,
        projectWorkspaceId: workspace.workspaceId,
        sourceIssueId: "issue-1",
        metadata: { createdByRuntime: true },
      },
      projectWorkspace: { cwd: repoRoot, cleanupCommand: null },
    };
  }

  it("preserves uncommitted work in the base repo before force-removing the worktree", async () => {
    const repoRoot = await createTempRepo();
    const workspace = await realizeWorktreeForCleanup(repoRoot, "PAP-452", "Preserve dirty tree");

    // The shape that lost four diffs on 2026-07-31: edits made, never committed.
    await fs.writeFile(path.join(workspace.cwd, "README.md"), "edited by the run\n", "utf8");
    await fs.writeFile(path.join(workspace.cwd, "new-fix.ts"), "export const fix = 1;\n", "utf8");

    const executionWorkspaceId = "execution-workspace-preserve";
    const cleanup = await cleanupExecutionWorkspaceArtifacts(
      cleanupInputForWorkspace(workspace, repoRoot, executionWorkspaceId),
    );

    expect(cleanup.cleaned).toBe(true);
    await expect(fs.stat(workspace.cwd)).rejects.toThrow();

    // Both the rescue ref and the (now unmerged, so undeletable) branch still reach the work.
    const rescueRef = `refs/paperclip/rescue/${executionWorkspaceId}`;
    for (const ref of [rescueRef, workspace.branchName!]) {
      await expect(
        execFileAsync("git", ["show", `${ref}:new-fix.ts`], { cwd: repoRoot }),
      ).resolves.toMatchObject({ stdout: "export const fix = 1;\n" });
      await expect(
        execFileAsync("git", ["show", `${ref}:README.md`], { cwd: repoRoot }),
      ).resolves.toMatchObject({ stdout: "edited by the run\n" });
    }
  }, 15_000);

  it("leaves a clean worktree alone — no rescue ref and no empty commit", async () => {
    const repoRoot = await createTempRepo();
    const workspace = await realizeWorktreeForCleanup(repoRoot, "PAP-453", "Clean tree");

    const headBefore = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workspace.cwd })
    ).stdout.trim();

    const executionWorkspaceId = "execution-workspace-clean";
    const cleanup = await cleanupExecutionWorkspaceArtifacts(
      cleanupInputForWorkspace(workspace, repoRoot, executionWorkspaceId),
    );

    expect(cleanup.cleaned).toBe(true);
    expect(cleanup.warnings).toEqual([]);
    await expect(
      execFileAsync("git", ["rev-parse", "--verify", `refs/paperclip/rescue/${executionWorkspaceId}`], {
        cwd: repoRoot,
      }),
    ).rejects.toThrow();
    // A clean tree adds no commit, which is why `branch -d` could still delete the branch above.
    expect(headBefore).not.toBe("");
  }, 15_000);

  it("records the preservation as a workspace operation so triage can find it", async () => {
    const repoRoot = await createTempRepo();
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();
    const workspace = await realizeWorktreeForCleanup(repoRoot, "PAP-454", "Recorded preservation");

    await fs.writeFile(path.join(workspace.cwd, "rescued.txt"), "work\n", "utf8");

    await cleanupExecutionWorkspaceArtifacts({
      ...cleanupInputForWorkspace(workspace, repoRoot, "execution-workspace-recorded"),
      recorder,
    });

    const preservation = operations.find(
      (operation) => operation.metadata?.cleanupAction === "preserve_uncommitted_work",
    );
    expect(preservation).toBeDefined();
    expect(preservation?.result.status).toBe("succeeded");
    expect(preservation?.metadata?.commitSha).toEqual(expect.any(String));
  }, 15_000);

  it("warns but still tears down when uncommitted work cannot be preserved", async () => {
    const repoRoot = await createTempRepo();
    const workspace = await realizeWorktreeForCleanup(repoRoot, "PAP-455", "Preservation fails");

    await fs.writeFile(path.join(workspace.cwd, "doomed.txt"), "work\n", "utf8");
    // Break the worktree's link to the repo so every git command inside it fails.
    await fs.writeFile(path.join(workspace.cwd, ".git"), "gitdir: /nonexistent/paperclip\n", "utf8");

    const cleanup = await cleanupExecutionWorkspaceArtifacts(
      cleanupInputForWorkspace(workspace, repoRoot, "execution-workspace-preserve-fails"),
    );

    expect(cleanup.warnings.some((warning) => warning.includes("Could not preserve uncommitted work"))).toBe(
      true,
    );
  }, 15_000);

  it("records teardown and cleanup operations when a recorder is provided", async () => {
    const repoRoot = await createTempRepo();
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
        },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-541",
        title: "Cleanup recorder",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    const worktreesDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-cleanup-instances-"));
    const instanceId = deriveWorktreeInstanceId(workspace.cwd);
    const instanceRoot = path.join(worktreesDir, "instances", instanceId);
    await fs.mkdir(path.join(instanceRoot, "db"), { recursive: true });
    await fs.mkdir(path.join(workspace.cwd, ".paperclip"), { recursive: true });
    await fs.writeFile(
      path.join(workspace.cwd, ".paperclip", ".env"),
      `PAPERCLIP_HOME=${JSON.stringify(worktreesDir)}\nPAPERCLIP_INSTANCE_ID=${JSON.stringify(instanceId)}\n`,
      "utf8",
    );
    process.env.PAPERCLIP_WORKTREES_DIR = worktreesDir;
    const canonicalInstanceRoot = await fs.realpath(instanceRoot);

    await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        companyId: "company-1",
        id: "execution-workspace-1",
        cwd: workspace.cwd,
        providerType: "git_worktree",
        providerRef: workspace.worktreePath,
        branchName: workspace.branchName,
        repoUrl: workspace.repoUrl,
        baseRef: workspace.repoRef,
        projectId: workspace.projectId,
        projectWorkspaceId: workspace.workspaceId,
        sourceIssueId: "issue-1",
        metadata: {
          ...RUNTIME_OWNED_GIT_BRANCH_METADATA,
          worktreeInstanceRoot: instanceRoot,
        },
      },
      projectWorkspace: {
        cwd: repoRoot,
        cleanupCommand: "printf 'cleanup ok\\n'",
      },
      recorder,
    });

    expect(operations.map((operation) => operation.phase)).toEqual([
      "workspace_teardown",
      "workspace_teardown",
      "worktree_cleanup",
      "worktree_cleanup",
      "worktree_cleanup",
    ]);
    expect(operations[0]?.command).toBe("printf 'cleanup ok\\n'");
    expect(operations[1]?.metadata).toMatchObject({
      cleanupAction: "remove_worktree_instance",
      instanceRoot: canonicalInstanceRoot,
    });
    // The `.paperclip/.env` written above leaves the worktree dirty, so cleanup
    // now rescues that uncommitted work on a rescue ref before removing it.
    expect(operations[2]?.metadata).toMatchObject({
      cleanupAction: "preserve_uncommitted_work",
    });
    expect(operations[3]?.metadata).toMatchObject({
      cleanupAction: "worktree_remove",
    });
    expect(operations[4]?.metadata).toMatchObject({
      cleanupAction: "branch_delete",
    });
    await expect(fs.stat(instanceRoot)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.rm(worktreesDir, { recursive: true, force: true });
  });

  describe("local_fs terminal workspace cleanup guards", () => {
    function buildLocalFsWorkspace(overrides: {
      id: string;
      cwd: string;
    }) {
      return {
        id: overrides.id,
        companyId: "company-1",
        cwd: overrides.cwd,
        providerType: "local_fs",
        providerRef: overrides.cwd,
        branchName: null,
        repoUrl: null,
        baseRef: null,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        sourceIssueId: "issue-1",
        metadata: { createdByRuntime: true },
      };
    }

    it("refuses to remove a foreign primary checkout with unpushed commits and leaves it byte-identical", async () => {
      const repoRoot = await createTempRepo();
      await fs.writeFile(path.join(repoRoot, "unpushed.txt"), "unpushed work\n", "utf8");
      await runGit(repoRoot, ["add", "unpushed.txt"]);
      await runGit(repoRoot, ["commit", "-m", "unpushed work"]);
      const headBefore = await readGit(repoRoot, ["rev-parse", "HEAD"]);
      const treeBefore = await hashDirectoryTree(repoRoot);

      const cleanup = await cleanupExecutionWorkspaceArtifacts({
        workspace: buildLocalFsWorkspace({
          id: "execution-workspace-local-fs-foreign-repo",
          cwd: repoRoot,
        }),
        projectWorkspace: null,
      });

      expect(cleanup.cleaned).toBe(false);
      expect(cleanup.warnings).toEqual([
        `Refusing to remove path "${repoRoot}" because it is a git repository.`,
      ]);
      expect(await hashDirectoryTree(repoRoot)).toBe(treeBefore);
      expect(await readGit(repoRoot, ["rev-parse", "HEAD"])).toBe(headBefore);
      expect(await readGit(repoRoot, ["cat-file", "-t", headBefore])).toBe("commit");
    });

    it("refuses to remove a plain directory outside the runtime-managed local workspace roots", async () => {
      const foreignDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-foreign-dir-"));
      await fs.writeFile(path.join(foreignDir, "notes.txt"), "notes\n", "utf8");

      const cleanup = await cleanupExecutionWorkspaceArtifacts({
        workspace: buildLocalFsWorkspace({
          id: "execution-workspace-local-fs-foreign-dir",
          cwd: foreignDir,
        }),
        projectWorkspace: null,
      });

      expect(cleanup.cleaned).toBe(false);
      expect(cleanup.warnings).toEqual([
        `Refusing to remove path "${foreignDir}" because it is outside the runtime-managed local workspace roots.`,
      ]);
      expect((await fs.stat(foreignDir)).isDirectory()).toBe(true);
    });

    it("removes a runtime-created plain directory inside the managed agent workspace root", async () => {
      const previousHome = process.env.PAPERCLIP_HOME;
      const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-local-fs-home-"));
      process.env.PAPERCLIP_HOME = paperclipHome;
      try {
        const workspaceDir = path.join(resolveDefaultAgentWorkspaceDir("agent-local-fs"), "task-1");
        await fs.mkdir(workspaceDir, { recursive: true });
        await fs.writeFile(path.join(workspaceDir, "scratch.txt"), "scratch\n", "utf8");

        const cleanup = await cleanupExecutionWorkspaceArtifacts({
          workspace: buildLocalFsWorkspace({
            id: "execution-workspace-local-fs-managed-dir",
            cwd: workspaceDir,
          }),
          projectWorkspace: null,
        });

        expect(cleanup.cleaned).toBe(true);
        expect(cleanup.warnings).toEqual([]);
        await expect(fs.stat(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
        else process.env.PAPERCLIP_HOME = previousHome;
        await fs.rm(paperclipHome, { recursive: true, force: true });
      }
    });

    it("refuses to remove a git repository even inside the managed projects root", async () => {
      const previousHome = process.env.PAPERCLIP_HOME;
      const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-local-fs-home-"));
      process.env.PAPERCLIP_HOME = paperclipHome;
      try {
        const tempRepo = await createTempRepo();
        const managedCheckout = resolveManagedProjectWorkspaceDir({
          companyId: "company-1",
          projectId: "project-1",
          repoName: "repo",
        });
        await fs.cp(tempRepo, managedCheckout, { recursive: true });
        const headBefore = await readGit(managedCheckout, ["rev-parse", "HEAD"]);

        const cleanup = await cleanupExecutionWorkspaceArtifacts({
          workspace: buildLocalFsWorkspace({
            id: "execution-workspace-local-fs-managed-repo",
            cwd: managedCheckout,
          }),
          projectWorkspace: null,
        });

        expect(cleanup.cleaned).toBe(false);
        expect(cleanup.warnings).toEqual([
          `Refusing to remove path "${managedCheckout}" because it is a git repository.`,
        ]);
        expect(await readGit(managedCheckout, ["rev-parse", "HEAD"])).toBe(headBefore);
      } finally {
        if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
        else process.env.PAPERCLIP_HOME = previousHome;
        await fs.rm(paperclipHome, { recursive: true, force: true });
      }
    });

    it("refuses to remove a managed directory that contains a nested git repository", async () => {
      const previousHome = process.env.PAPERCLIP_HOME;
      const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-local-fs-home-"));
      process.env.PAPERCLIP_HOME = paperclipHome;
      try {
        const workspaceDir = path.join(resolveDefaultAgentWorkspaceDir("agent-local-fs"), "task-2");
        const nestedRepo = path.join(workspaceDir, "vendor", "cloned-repo");
        await fs.mkdir(nestedRepo, { recursive: true });
        await runGit(nestedRepo, ["init"]);

        const cleanup = await cleanupExecutionWorkspaceArtifacts({
          workspace: buildLocalFsWorkspace({
            id: "execution-workspace-local-fs-nested-repo",
            cwd: workspaceDir,
          }),
          projectWorkspace: null,
        });

        expect(cleanup.cleaned).toBe(false);
        expect(cleanup.warnings).toEqual([
          `Refusing to remove path "${workspaceDir}" because it contains a git repository at "${nestedRepo}".`,
        ]);
        expect((await fs.stat(nestedRepo)).isDirectory()).toBe(true);
      } finally {
        if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
        else process.env.PAPERCLIP_HOME = previousHome;
        await fs.rm(paperclipHome, { recursive: true, force: true });
      }
    });

    it("still refuses to remove a path that contains the project workspace", async () => {
      const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-project-parent-"));
      const projectWorkspaceCwd = path.join(parentDir, "primary-checkout");
      await fs.mkdir(projectWorkspaceCwd, { recursive: true });

      const cleanup = await cleanupExecutionWorkspaceArtifacts({
        workspace: buildLocalFsWorkspace({
          id: "execution-workspace-local-fs-contains-project",
          cwd: parentDir,
        }),
        projectWorkspace: {
          cwd: projectWorkspaceCwd,
          cleanupCommand: null,
        },
      });

      expect(cleanup.cleaned).toBe(false);
      expect(cleanup.warnings).toEqual([
        `Refusing to remove path "${parentDir}" because it contains the project workspace.`,
      ]);
      expect((await fs.stat(projectWorkspaceCwd)).isDirectory()).toBe(true);
    });
  });

  describe("default branch guard", () => {
    it("rejects a new worktree when the computed branch name equals the repo default", async () => {
      const { repoRoot } = await createClonedRepoWithRemote();

      await expect(
        realizeExecutionWorkspace({
          base: {
            baseCwd: repoRoot,
            source: "project_primary",
            projectId: "project-1",
            workspaceId: "workspace-1",
            repoUrl: null,
            repoRef: null,
          },
          config: {
            workspaceStrategy: {
              type: "git_worktree",
              branchTemplate: "master",
            },
          },
          issue: {
            id: "issue-1",
            identifier: "PAP-447",
            title: "Add Worktree Support",
          },
          agent: {
            id: "agent-1",
            name: "Codex Coder",
            companyId: "company-1",
          },
        }),
      ).rejects.toThrow(/matches the repo's default branch/);
    });

    it("allows a new worktree when the computed branch differs from the default", async () => {
      const { repoRoot } = await createClonedRepoWithRemote();

      const workspace = await realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: null,
        },
        config: {
          workspaceStrategy: {
            type: "git_worktree",
            branchTemplate: "{{issue.identifier}}-{{slug}}",
          },
        },
        issue: {
          id: "issue-1",
          identifier: "PAP-447",
          title: "Add Worktree Support",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
      });

      expect(workspace.created).toBe(true);
      expect(workspace.branchName).toBe("PAP-447-add-worktree-support");
    });

    it("allows creation when remote default branch detection fails (no remote)", async () => {
      const repoRoot = await createTempRepo("main");

      const workspace = await realizeExecutionWorkspace({
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: null,
        },
        config: {
          workspaceStrategy: {
            type: "git_worktree",
            branchTemplate: "{{issue.identifier}}-{{slug}}",
          },
        },
        issue: {
          id: "issue-1",
          identifier: "PAP-447",
          title: "Add Worktree Support",
        },
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
      });

      expect(workspace.created).toBe(true);
      expect(workspace.branchName).toBe("PAP-447-add-worktree-support");
    });
  });
});

describe("ensureRuntimeServicesForRun", () => {
  function configureRuntimeProvisionTestHome(workspaceRoot: string, suffix: string) {
    const previousPaperclipHome = process.env.PAPERCLIP_HOME;
    const previousPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    process.env.PAPERCLIP_HOME = workspaceRoot;
    process.env.PAPERCLIP_INSTANCE_ID = `${suffix}-${randomUUID()}`;
    return () => {
      if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousPaperclipHome;
      if (previousPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
      else process.env.PAPERCLIP_INSTANCE_ID = previousPaperclipInstanceId;
    };
  }

  function runtimeProvisionTestConfig(input: {
    provisionCommand?: string;
    serviceCommand?: string;
  }) {
    return {
      ...(input.provisionCommand
        ? { runtimeProvisionCommand: input.provisionCommand }
        : {}),
      workspaceRuntime: {
        services: [
          {
            name: "web",
            command:
              input.serviceCommand
              ?? `${JSON.stringify(process.execPath)} -e ${JSON.stringify("setInterval(() => {}, 1000)")}`,
            lifecycle: "shared",
            reuseScope: "execution_workspace",
            stopPolicy: { type: "manual" },
          },
        ],
      },
    };
  }

  function runtimeProvisionStartInput(input: {
    workspace: RealizedExecutionWorkspace;
    config: Record<string, unknown>;
    recorder?: WorkspaceOperationRecorder;
    onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  }) {
    return {
      invocationId: randomUUID(),
      actor: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-16073",
        title: "Lazy runtime provision",
      },
      workspace: input.workspace,
      executionWorkspaceId: "execution-workspace-1",
      config: input.config,
      adapterEnv: {},
      recorder: input.recorder,
      onLog: input.onLog,
    };
  }

  it.each(["configured", "builtin"] as const)("suppresses %s runtime provision scripts for remote runs without disabling local provisioning", async kind => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-remote-runtime-provision-"));
    const restorePaperclipEnv = configureRuntimeProvisionTestHome(workspaceRoot, "remote-runtime-provision");
    const marker = path.join(workspaceRoot, "runtime-script-ran");
    const command = `printf host-runtime > '${marker}'`;
    await fs.mkdir(path.join(workspaceRoot, "scripts"));
    await fs.writeFile(path.join(workspaceRoot, "scripts", "provision-worktree-runtime.sh"), `${command}\n`);
    const workspace = { ...buildWorkspace(workspaceRoot), strategy: "git_worktree" as const, worktreePath: workspaceRoot };
    const config = runtimeProvisionTestConfig({ provisionCommand: kind === "configured" ? command : undefined });
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();
    const input = { runId: randomUUID(), agent: { id: "agent-1", name: "Remote worker", companyId: "company-1" },
      issue: null, workspace, config, executionWorkspaceId: randomUUID(), adapterEnv: {}, recorder };
    try {
      expect(await ensureRuntimeServicesForRun({ ...input, skipHostProvision: true })).toHaveLength(1);
      await expect(fs.readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(operations.filter(operation => ["workspace_seed", "workspace_runtime_provision"].includes(operation.phase))).toHaveLength(0);
      await stopRuntimeServicesForExecutionWorkspace({ executionWorkspaceId: input.executionWorkspaceId, workspaceCwd: workspaceRoot });
      const local = ensureRuntimeServicesForRun({ ...input, runId: randomUUID() });
      if (kind === "builtin") await expect(local).rejects.toThrow(/without a readable seed manifest/);
      else expect(await local).toHaveLength(1);
      expect(await fs.readFile(marker, "utf8")).toBe("host-runtime");
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({ executionWorkspaceId: input.executionWorkspaceId, workspaceCwd: workspaceRoot });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
      restorePaperclipEnv();
    }
  });

  it("runs runtime provisioning once when service starts race for the same workspace", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-provision-race-"));
    const restorePaperclipEnv = configureRuntimeProvisionTestHome(workspaceRoot, "runtime-provision-race");
    const counterPath = path.join(workspaceRoot, "runtime-provision-count.txt");
    const provisionScript = [
      "const fs = require('node:fs');",
      `fs.appendFileSync(${JSON.stringify(counterPath)}, 'run\\n');`,
      "setTimeout(() => {}, 250);",
    ].join(" ");
    const config = runtimeProvisionTestConfig({
      provisionCommand: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(provisionScript)}`,
    });
    const workspace = buildWorkspace(workspaceRoot);
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    try {
      const [first, second] = await Promise.all([
        startRuntimeServicesForWorkspaceControl(runtimeProvisionStartInput({ workspace, config, recorder })),
        startRuntimeServicesForWorkspaceControl(runtimeProvisionStartInput({ workspace, config, recorder })),
      ]);

      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);
      expect((await fs.readFile(counterPath, "utf8")).trim().split("\n")).toEqual(["run"]);
      expect(operations.filter((operation) => operation.phase === "workspace_runtime_provision")).toHaveLength(1);

      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-1",
        workspaceCwd: workspaceRoot,
      });
      await startRuntimeServicesForWorkspaceControl(
        runtimeProvisionStartInput({ workspace, config, recorder }),
      );
      expect((await fs.readFile(counterPath, "utf8")).trim().split("\n")).toEqual(["run", "run"]);
      expect(operations.filter((operation) => operation.phase === "workspace_runtime_provision")).toHaveLength(2);
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-1",
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
      restorePaperclipEnv();
    }
  });

  it("logs runtime provisioning failure and retries it on the next service start", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-provision-retry-"));
    const restorePaperclipEnv = configureRuntimeProvisionTestHome(workspaceRoot, "runtime-provision-retry");
    const attemptPath = path.join(workspaceRoot, "runtime-provision-attempt.txt");
    const provisionScript = [
      "const fs = require('node:fs');",
      `const attemptPath = ${JSON.stringify(attemptPath)};`,
      "const attempt = fs.existsSync(attemptPath) ? Number(fs.readFileSync(attemptPath, 'utf8')) : 0;",
      "fs.writeFileSync(attemptPath, String(attempt + 1));",
      "if (attempt === 0) { console.error('runtime seed exploded'); process.exit(7); }",
    ].join(" ");
    const config = runtimeProvisionTestConfig({
      provisionCommand: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(provisionScript)}`,
    });
    const workspace = buildWorkspace(workspaceRoot);
    const logs: Array<{ stream: string; chunk: string }> = [];
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();
    const onLog = async (stream: "stdout" | "stderr", chunk: string) => {
      logs.push({ stream, chunk });
    };

    try {
      await expect(
        startRuntimeServicesForWorkspaceControl(
          runtimeProvisionStartInput({ workspace, config, recorder, onLog }),
        ),
      ).rejects.toThrow(/runtime seed exploded/);

      const services = await startRuntimeServicesForWorkspaceControl(
        runtimeProvisionStartInput({ workspace, config, recorder, onLog }),
      );
      expect(services).toHaveLength(1);
      expect(await fs.readFile(attemptPath, "utf8")).toBe("2");
      expect(logs).toContainEqual(expect.objectContaining({
        stream: "stderr",
        chunk: expect.stringContaining("runtime seed exploded"),
      }));
      expect(
        operations
          .filter((operation) => operation.phase === "workspace_runtime_provision")
          .map((operation) => operation.result.status),
      ).toEqual(["failed", "succeeded"]);
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-1",
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
      restorePaperclipEnv();
    }
  });

  it("records the built-in deferred seed as failed when its manifest is not verified", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-workspace-seed-operation-"));
    const restorePaperclipEnv = configureRuntimeProvisionTestHome(workspaceRoot, "workspace-seed-operation");
    const scriptsDir = path.join(workspaceRoot, "scripts");
    const markerDir = path.join(workspaceRoot, ".paperclip");
    await fs.mkdir(scriptsDir, { recursive: true });
    await fs.mkdir(markerDir, { recursive: true });
    await fs.writeFile(path.join(markerDir, "seed-pending"), "{}\n", "utf8");
    await fs.writeFile(
      path.join(scriptsDir, "provision-worktree-runtime.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `printf '%s\\n' '${JSON.stringify({ version: 2, state: "failed", phase: "source_validation" })}' > .paperclip/seed-manifest.json`,
      ].join("\n"),
      "utf8",
    );
    const config = runtimeProvisionTestConfig({});
    const workspace = {
      ...buildWorkspace(workspaceRoot),
      source: "task_session" as const,
      strategy: "git_worktree" as const,
      worktreePath: workspaceRoot,
    };
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    try {
      await expect(
        startRuntimeServicesForWorkspaceControl(
          runtimeProvisionStartInput({ workspace, config, recorder }),
        ),
      ).rejects.toThrow(/without a verified manifest.*source_validation/);

      expect(operations).toEqual([
        expect.objectContaining({
          phase: "workspace_seed",
          result: expect.objectContaining({
            status: "failed",
            exitCode: 1,
            metadata: expect.objectContaining({
              provisionKind: "workspace_seed",
              seedState: "failed",
              seedPhase: "source_validation",
              seedFailurePhase: "source_validation",
            }),
          }),
        }),
      ]);
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-1",
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
      restorePaperclipEnv();
    }
  });

  it("keeps an explicit command matching the built-in seed command as runtime provisioning", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-explicit-runtime-provision-"));
    const restorePaperclipEnv = configureRuntimeProvisionTestHome(workspaceRoot, "explicit-runtime-provision");
    const scriptsDir = path.join(workspaceRoot, "scripts");
    await fs.mkdir(scriptsDir, { recursive: true });
    await fs.writeFile(
      path.join(scriptsDir, "provision-worktree-runtime.sh"),
      "#!/usr/bin/env bash\nset -euo pipefail\n",
      "utf8",
    );
    const config = runtimeProvisionTestConfig({
      provisionCommand: "bash ./scripts/provision-worktree-runtime.sh",
    });
    const workspace = buildWorkspace(workspaceRoot);
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    try {
      const services = await startRuntimeServicesForWorkspaceControl(
        runtimeProvisionStartInput({ workspace, config, recorder }),
      );

      expect(services).toHaveLength(1);
      expect(operations).toEqual([
        expect.objectContaining({
          phase: "workspace_runtime_provision",
          metadata: expect.objectContaining({
            provisionKind: "runtime_dependencies",
          }),
          result: expect.objectContaining({
            status: "succeeded",
          }),
        }),
      ]);
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-1",
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
      restorePaperclipEnv();
    }
  });

  it("does not create a runtime provision operation when the command is absent", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-provision-noop-"));
    const restorePaperclipEnv = configureRuntimeProvisionTestHome(workspaceRoot, "runtime-provision-noop");
    const workspace = buildWorkspace(workspaceRoot);
    const config = runtimeProvisionTestConfig({});
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    try {
      const services = await startRuntimeServicesForWorkspaceControl(
        runtimeProvisionStartInput({ workspace, config, recorder }),
      );
      expect(services).toHaveLength(1);
      expect(operations).toEqual([]);
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-1",
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
      restorePaperclipEnv();
    }
  });

  it("preserves the selected persisted runtime id when starting one configured service", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-selected-id-"));
    const workspace = buildWorkspace(workspaceRoot);
    const restorePaperclipEnv = configureRuntimeProvisionTestHome(workspaceRoot, "runtime-selected-id");
    const runtimeServiceId = randomUUID();
    const config = runtimeProvisionTestConfig({});

    try {
      const services = await startRuntimeServicesForWorkspaceControl({
        ...runtimeProvisionStartInput({ workspace, config }),
        runtimeServiceId,
        serviceIndex: 0,
      });

      expect(services).toHaveLength(1);
      expect(services[0]?.id).toBe(runtimeServiceId);
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-1",
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
      restorePaperclipEnv();
    }
  });

  it("leaves manual runtime services untouched during agent runs", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-manual-"));
    const workspace = buildWorkspace(workspaceRoot);

    const services = await ensureRuntimeServicesForRun({
      runId: "run-manual",
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      config: {
        desiredState: "manual",
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command: "node -e \"throw new Error('should not start')\"",
              port: { type: "auto" },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    expect(services).toEqual([]);
  });

  it("enables UI dev middleware by default for managed Paperclip worktree runtimes", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-ui-dev-"));
    const workspace = buildWorkspace(workspaceRoot);
    const serviceScript =
      "const http=require('node:http');"
      + "http.createServer((req,res)=>{"
      + "if(req.url==='/api/health'){res.setHeader('content-type','application/json');"
      + "res.end(JSON.stringify({status:'ok'}));return;}"
      + "res.end(process.env.PAPERCLIP_UI_DEV_MIDDLEWARE||'missing');"
      + "}).listen(Number(process.env.PORT),'127.0.0.1');";

    try {
      const [runtime] = await startRuntimeServicesForWorkspaceControl({
        actor: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
        issue: null,
        workspace,
        executionWorkspaceId: "execution-workspace-ui-dev",
        config: {
          workspaceRuntime: {
            services: [{
              name: "paperclip-dev",
              command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(serviceScript)}`,
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              expose: {
                type: "url",
                urlTemplate: "http://127.0.0.1:{{port}}",
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: { type: "manual" },
            }],
          },
        },
        adapterEnv: {},
      });

      await expect(fetch(`${runtime!.url}/ui-mode`).then((response) => response.text()))
        .resolves.toBe("true");
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-ui-dev",
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("injects isolated browser callback origins into separate worktree runtimes", async () => {
    const firstRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-origin-first-"));
    const secondRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-origin-second-"));
    const firstWorkspace: RealizedExecutionWorkspace = {
      ...buildWorkspace(firstRoot),
      source: "task_session",
      strategy: "git_worktree",
      branchName: "pap-17121-first",
      worktreePath: firstRoot,
    };
    const secondWorkspace: RealizedExecutionWorkspace = {
      ...buildWorkspace(secondRoot),
      source: "task_session",
      strategy: "git_worktree",
      branchName: "pap-17121-second",
      worktreePath: secondRoot,
    };
    const serviceScript =
      "const http=require('node:http');"
      + "http.createServer((req,res)=>{"
      + "if(req.url==='/api/health'){res.setHeader('content-type','application/json');"
      + "res.end(JSON.stringify({status:'ok'}));return;}"
      + `res.end(process.env.${MANAGED_RUNTIME_PUBLIC_URL_ENV}||'missing');`
      + "}).listen(Number(process.env.PORT),'127.0.0.1');";
    const config = {
      workspaceRuntime: {
        services: [
          {
            name: "paperclip-dev",
            command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(serviceScript)}`,
            port: { type: "auto" },
            readiness: {
              type: "http",
              urlTemplate: "http://127.0.0.1:{{port}}",
              timeoutSec: 10,
              intervalMs: 100,
            },
            expose: {
              type: "url",
              urlTemplate: "https://{{workspace.branchName}}.tail29c1aa.ts.net",
            },
            lifecycle: "shared",
            reuseScope: "execution_workspace",
            stopPolicy: { type: "manual" },
          },
        ],
      },
    };
    const actor = { id: "agent-1", name: "Codex Coder", companyId: "company-1" };

    try {
      const [first] = await startRuntimeServicesForWorkspaceControl({
        actor,
        issue: null,
        workspace: firstWorkspace,
        executionWorkspaceId: "execution-workspace-first",
        config,
        adapterEnv: {},
      });
      const [second] = await startRuntimeServicesForWorkspaceControl({
        actor,
        issue: null,
        workspace: secondWorkspace,
        executionWorkspaceId: "execution-workspace-second",
        config,
        adapterEnv: {},
      });

      expect(first?.id).not.toBe(second?.id);
      await expect(fetch(`http://127.0.0.1:${first!.port}/origin`).then((response) => response.text()))
        .resolves.toBe("https://pap-17121-first.tail29c1aa.ts.net");
      await expect(fetch(`http://127.0.0.1:${second!.port}/origin`).then((response) => response.text()))
        .resolves.toBe("https://pap-17121-second.tail29c1aa.ts.net");
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-first",
        workspaceCwd: firstRoot,
      });
      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-second",
        workspaceCwd: secondRoot,
      });
      await fs.rm(firstRoot, { recursive: true, force: true });
      await fs.rm(secondRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it("requires Paperclip dev runtime services to pass /api/health readiness", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-health-"));
    const workspace = buildWorkspace(workspaceRoot);
    const runId = "run-paperclip-health";
    const serviceCommand =
      "node -e \"const http=require('node:http'); http.createServer((req,res)=>{ if (req.url==='/api/health') { res.statusCode=503; res.end('database_unreachable'); return; } res.end('ok'); }).listen(Number(process.env.PORT), '127.0.0.1')\"";

    try {
      await expect(
        ensureRuntimeServicesForRun({
          runId,
          agent: {
            id: "agent-1",
            name: "Codex Coder",
            companyId: "company-1",
          },
          issue: null,
          workspace,
          config: {
            workspaceRuntime: {
              services: [
                {
                  name: "paperclip-dev",
                  command: serviceCommand,
                  cwd: ".",
                  port: { type: "auto" },
                  readiness: {
                    type: "http",
                    urlTemplate: "http://127.0.0.1:{{port}}",
                    timeoutSec: 3,
                    intervalMs: 100,
                  },
                  expose: {
                    type: "url",
                    urlTemplate: "http://127.0.0.1:{{port}}",
                  },
                  lifecycle: "shared",
                  stopPolicy: {
                    type: "manual",
                  },
                },
              ],
            },
          },
          adapterEnv: {},
        }),
        // The 503 health server must never pass readiness. Assert only that the
        // readiness check fails for the health URL. Do not assert the exact reason
        // string: under load the last probe near the deadline can get a small
        // budget and abort with a timeout before it reads the HTTP 503 response.
      ).rejects.toThrow(/Readiness check failed for http:\/\/127\.0\.0\.1:\d+\/api\/health/);
    } finally {
      await releaseRuntimeServicesForRun(runId);
    }
  });

  it("replaces a reused Paperclip dev runtime whose 2xx health payload is unhealthy", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-misreported-health-"));
    const workspace = buildWorkspace(workspaceRoot);
    const serviceCommand =
      "node -e \"let healthy=true;const http=require('node:http');http.createServer((req,res)=>{if(req.url==='/misreport'){healthy=false;res.end('failed');return;}if(req.url==='/api/health'){res.setHeader('content-type','application/json');res.end(JSON.stringify(healthy?{status:'ok'}:{status:'unhealthy',error:'database_unreachable'}));return;}res.end('ok')}).listen(Number(process.env.PORT),'127.0.0.1')\"";
    const input = {
      actor: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-health",
      config: { workspaceRuntime: { services: [{
        name: "paperclip-dev",
        command: serviceCommand,
        cwd: ".",
        port: { type: "auto" as const },
        // This checks replacement, not startup latency. Allow the same startup
        // budget as other real-process fixtures on busy CI hosts.
        readiness: { type: "http" as const, urlTemplate: "http://127.0.0.1:{{port}}", timeoutSec: 10, intervalMs: 100 },
        expose: { type: "url" as const, urlTemplate: "http://127.0.0.1:{{port}}" },
        lifecycle: "shared" as const,
        stopPolicy: { type: "manual" as const },
      }] } },
      adapterEnv: {},
    };
    try {
      const [first] = await startRuntimeServicesForWorkspaceControl(input);
      await expect(fetch(`${first!.url}/misreport`)).resolves.toMatchObject({ ok: true });
      await expect(fetch(`${first!.url}/api/health`)).resolves.toMatchObject({ ok: true });
      const [[replacement], [concurrentReuse]] = await Promise.all([
        startRuntimeServicesForWorkspaceControl(input),
        startRuntimeServicesForWorkspaceControl(input),
      ]);
      expect(replacement?.id).not.toBe(first?.id);
      expect(replacement?.reused).toBe(false);
      expect(concurrentReuse?.id).toBe(replacement?.id);
      expect(concurrentReuse?.reused).toBe(true);
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-health",
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("reuses a shared Paperclip dev runtime after one transient unhealthy response", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-transient-health-"));
    const workspace = buildWorkspace(workspaceRoot);
    const serviceCommand =
      "node -e \"let failNext=false;const http=require('node:http');http.createServer((req,res)=>{if(req.url==='/fail-next'){failNext=true;res.end('armed');return;}if(req.url==='/api/health'){res.setHeader('content-type','application/json');const healthy=!failNext;failNext=false;res.end(JSON.stringify({status:healthy?'ok':'unhealthy'}));return;}res.end('ok')}).listen(Number(process.env.PORT),'127.0.0.1')\"";
    const input = {
      actor: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-transient-health",
      config: { workspaceRuntime: { services: [{
        name: "paperclip-dev",
        command: serviceCommand,
        cwd: ".",
        port: { type: "auto" as const },
        // This checks reuse after a transient failure, not startup latency. Allow the same startup
        // budget as other real-process fixtures on busy CI hosts.
        readiness: { type: "http" as const, urlTemplate: "http://127.0.0.1:{{port}}", timeoutSec: 10, intervalMs: 100 },
        expose: { type: "url" as const, urlTemplate: "http://127.0.0.1:{{port}}" },
        lifecycle: "shared" as const,
        stopPolicy: { type: "manual" as const },
      }] } },
      adapterEnv: {},
    };
    try {
      const [first] = await startRuntimeServicesForWorkspaceControl(input);
      await expect(fetch(`${first!.url}/fail-next`)).resolves.toMatchObject({ ok: true });
      const [reused] = await startRuntimeServicesForWorkspaceControl(input);
      expect(reused?.id).toBe(first?.id);
      expect(reused?.reused).toBe(true);
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        executionWorkspaceId: "execution-workspace-transient-health",
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects an unreachable exposed origin even when readiness uses a local probe", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-explicit-readiness-"));
    const workspace = buildWorkspace(workspaceRoot);
    const runId = "run-paperclip-explicit-readiness";
    const serviceCommand =
      "node -e \"const http=require('node:http'); http.createServer((req,res)=>{ if (req.url==='/api/health') { res.end('ok'); return; } res.statusCode=404; res.end('not found'); }).listen(Number(process.env.PORT), '127.0.0.1')\"";

    try {
      await expect(ensureRuntimeServicesForRun({
        runId,
        agent: {
          id: "agent-1",
          name: "Codex Coder",
          companyId: "company-1",
        },
        issue: null,
        workspace,
        config: {
          workspaceRuntime: {
            services: [
              {
                name: "paperclip-dev",
                command: serviceCommand,
                cwd: ".",
                port: { type: "auto" },
                readiness: {
                  type: "http",
                  urlTemplate: "http://127.0.0.1:{{port}}/api/health",
                  timeoutSec: 3,
                  intervalMs: 100,
                },
                expose: {
                  type: "url",
                  urlTemplate: "http://not-a-real-paperclip-host.invalid:{{port}}",
                },
                lifecycle: "shared",
                stopPolicy: {
                  type: "manual",
                },
              },
            ],
          },
        },
        adapterEnv: {},
      })).rejects.toThrow(/internal-only or non-resolvable.*Configure PAPERCLIP_PUBLIC_URL or BETTER_AUTH_URL/);
    } finally {
      await releaseRuntimeServicesForRun(runId);
    }
  });

  it("reuses shared runtime services across runs and starts a new service after release", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-workspace-"));
    const workspace = buildWorkspace(workspaceRoot);
    const serviceCommand =
      "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"";

    const config = {
      workspaceRuntime: {
        services: [
          {
            name: "web",
            command: serviceCommand,
            port: { type: "auto" },
            readiness: {
              type: "http",
              urlTemplate: "http://127.0.0.1:{{port}}",
              timeoutSec: 10,
              intervalMs: 100,
            },
            expose: {
              type: "url",
              urlTemplate: "http://127.0.0.1:{{port}}",
            },
            lifecycle: "shared",
            reuseScope: "project_workspace",
            stopPolicy: {
              type: "on_run_finish",
            },
          },
        ],
      },
    };

    const run1 = "run-1";
    const run2 = "run-2";
    leasedRunIds.add(run1);
    leasedRunIds.add(run2);

    const first = await ensureRuntimeServicesForRun({
      runId: run1,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      config,
      adapterEnv: {},
    });

    expect(first).toHaveLength(1);
    expect(first[0]?.reused).toBe(false);
    expect(first[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const response = await fetch(first[0]!.url!);
    expect(await response.text()).toBe("ok");

    const second = await ensureRuntimeServicesForRun({
      runId: run2,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      config,
      adapterEnv: {},
    });

    expect(second).toHaveLength(1);
    expect(second[0]?.reused).toBe(true);
    expect(second[0]?.id).toBe(first[0]?.id);

    await releaseRuntimeServicesForRun(run1);
    leasedRunIds.delete(run1);
    await releaseRuntimeServicesForRun(run2);
    leasedRunIds.delete(run2);

    const run3 = "run-3";
    leasedRunIds.add(run3);
    const third = await ensureRuntimeServicesForRun({
      runId: run3,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      config,
      adapterEnv: {},
    });

    expect(third).toHaveLength(1);
    expect(third[0]?.reused).toBe(false);
    expect(third[0]?.id).not.toBe(first[0]?.id);
  }, 10_000);

  it("does not reuse project-scoped shared services across different workspace launch contexts", async () => {
    const primaryWorkspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-primary-"));
    const worktreeWorkspaceRoot = path.join(primaryWorkspaceRoot, ".paperclip", "worktrees", "PAP-874-chat-speed-issues");
    await fs.mkdir(worktreeWorkspaceRoot, { recursive: true });

    const primaryWorkspace = buildWorkspace(primaryWorkspaceRoot);
    const executionWorkspace: RealizedExecutionWorkspace = {
      ...buildWorkspace(worktreeWorkspaceRoot),
      source: "task_session",
      strategy: "git_worktree",
      cwd: worktreeWorkspaceRoot,
      branchName: "PAP-874-chat-speed-issues",
      worktreePath: worktreeWorkspaceRoot,
    };
    // A Paperclip dev runtime must answer `/api/health` semantically before it may
    // be published, so the fake serves the same shape a real one does.
    const serviceCommand =
      "node -e \"require('node:http').createServer((req,res)=>{if(req.url==='/api/health'){res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok'}));return;}res.end(process.env.PAPERCLIP_HOME)}).listen(Number(process.env.PORT), '127.0.0.1')\"";
    const config = {
      workspaceRuntime: {
        services: [
          {
            name: "paperclip-dev",
            command: serviceCommand,
            cwd: ".",
            env: {
              PAPERCLIP_HOME: "{{workspace.cwd}}/.paperclip/runtime-services",
            },
            port: { type: "auto" },
            readiness: {
              type: "http",
              urlTemplate: "http://127.0.0.1:{{port}}",
              timeoutSec: 10,
              intervalMs: 100,
            },
            expose: {
              type: "url",
              urlTemplate: "http://127.0.0.1:{{port}}",
            },
            lifecycle: "shared",
            reuseScope: "project_workspace",
            stopPolicy: {
              type: "on_run_finish",
            },
          },
        ],
      },
    };

    const primaryRunId = "run-project-workspace";
    const executionRunId = "run-execution-workspace";
    leasedRunIds.add(primaryRunId);
    leasedRunIds.add(executionRunId);

    const primaryServices = await ensureRuntimeServicesForRun({
      runId: primaryRunId,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace: primaryWorkspace,
      config,
      adapterEnv: {},
    });

    const executionServices = await ensureRuntimeServicesForRun({
      runId: executionRunId,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace: executionWorkspace,
      executionWorkspaceId: "execution-workspace-1",
      config,
      adapterEnv: {},
    });

    expect(primaryServices).toHaveLength(1);
    expect(executionServices).toHaveLength(1);
    expect(primaryServices[0]?.reused).toBe(false);
    expect(executionServices[0]?.reused).toBe(false);
    expect(executionServices[0]?.id).not.toBe(primaryServices[0]?.id);
    expect(executionServices[0]?.executionWorkspaceId).toBe("execution-workspace-1");
    expect(executionServices[0]?.cwd).toBe(worktreeWorkspaceRoot);
    expect(executionServices[0]?.url).not.toBe(primaryServices[0]?.url);

    const primaryResponse = await fetch(primaryServices[0]!.url!);
    expect(await primaryResponse.text()).toBe(path.join(primaryWorkspaceRoot, ".paperclip", "runtime-services"));

    const executionResponse = await fetch(executionServices[0]!.url!);
    expect(await executionResponse.text()).toBe(path.join(worktreeWorkspaceRoot, ".paperclip", "runtime-services"));
  });

  it("does not leak parent Paperclip instance env into runtime service commands", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-env-"));
    const workspace = buildWorkspace(workspaceRoot);
    const envCapturePath = path.join(workspaceRoot, "captured-env.json");
    const serviceCommand = [
      "node -e",
      JSON.stringify(
        [
          "const fs = require('node:fs');",
          `fs.writeFileSync(${JSON.stringify(envCapturePath)}, JSON.stringify({`,
          "paperclipConfig: process.env.PAPERCLIP_CONFIG ?? null,",
          "paperclipHome: process.env.PAPERCLIP_HOME ?? null,",
          "paperclipInstanceId: process.env.PAPERCLIP_INSTANCE_ID ?? null,",
          "databaseUrl: process.env.DATABASE_URL ?? null,",
          "customEnv: process.env.RUNTIME_CUSTOM_ENV ?? null,",
          "port: process.env.PORT ?? null,",
          "}));",
          "require('node:http').createServer((req, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');",
        ].join(" "),
      ),
    ].join(" ");

    process.env.PAPERCLIP_CONFIG = "/tmp/base-paperclip-config.json";
    process.env.PAPERCLIP_HOME = "/tmp/base-paperclip-home";
    process.env.PAPERCLIP_INSTANCE_ID = "base-instance";
    process.env.DATABASE_URL = "postgres://shared-db.example.com/paperclip";

    const runId = "run-env";
    leasedRunIds.add(runId);

    const services = await ensureRuntimeServicesForRun({
      runId,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-1",
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command: serviceCommand,
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "on_run_finish",
              },
            },
          ],
        },
      },
      adapterEnv: {
        RUNTIME_CUSTOM_ENV: "from-adapter",
      },
    });

    expect(services).toHaveLength(1);
    const captured = JSON.parse(await fs.readFile(envCapturePath, "utf8")) as Record<string, string | null>;
    expect(captured.paperclipConfig).toBeNull();
    expect(captured.paperclipHome).toBeNull();
    expect(captured.paperclipInstanceId).toBeNull();
    expect(captured.databaseUrl).toBeNull();
    expect(captured.customEnv).toBe("from-adapter");
    expect(captured.port).toMatch(/^\d+$/);
    expect(services[0]?.executionWorkspaceId).toBe("execution-workspace-1");
    expect(services[0]?.scopeType).toBe("execution_workspace");
    expect(services[0]?.scopeId).toBe("execution-workspace-1");
  });

  it("stops execution workspace runtime services by executionWorkspaceId", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-stop-"));
    const workspace = buildWorkspace(workspaceRoot);
    const runId = "run-stop";
    leasedRunIds.add(runId);

    const services = await ensureRuntimeServicesForRun({
      runId,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-stop",
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "manual",
              },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    expect(services[0]?.url).toBeTruthy();
    await stopRuntimeServicesForExecutionWorkspace({
      executionWorkspaceId: "execution-workspace-stop",
      workspaceCwd: workspace.cwd,
    });
    await releaseRuntimeServicesForRun(runId);
    leasedRunIds.delete(runId);
    await new Promise((resolve) => setTimeout(resolve, 250));

    await expect(fetch(services[0]!.url!)).rejects.toThrow();
  });

  it("does not stop services in sibling directories when matching by workspace cwd", async () => {
    const workspaceParent = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-sibling-"));
    const targetWorkspaceRoot = path.join(workspaceParent, "project");
    const siblingWorkspaceRoot = path.join(workspaceParent, "project-extended", "service");
    await fs.mkdir(targetWorkspaceRoot, { recursive: true });
    await fs.mkdir(siblingWorkspaceRoot, { recursive: true });

    const siblingWorkspace = buildWorkspace(siblingWorkspaceRoot);
    const runId = "run-sibling";
    leasedRunIds.add(runId);

    const services = await ensureRuntimeServicesForRun({
      runId,
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace: siblingWorkspace,
      executionWorkspaceId: "execution-workspace-sibling",
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "manual",
              },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    await stopRuntimeServicesForExecutionWorkspace({
      executionWorkspaceId: "execution-workspace-target",
      workspaceCwd: targetWorkspaceRoot,
    });

    const response = await fetch(services[0]!.url!);
    expect(await response.text()).toBe("ok");

    await releaseRuntimeServicesForRun(runId);
    leasedRunIds.delete(runId);
  });

  it("starts only the selected workspace-controlled runtime service", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-control-start-"));
    const workspace = buildWorkspace(workspaceRoot);

    const services = await startRuntimeServicesForWorkspaceControl({
      actor: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-control-start",
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('web')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
            },
            {
              name: "worker",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('worker')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
            },
          ],
        },
      },
      adapterEnv: {},
      serviceIndex: 1,
    });

    expect(services).toHaveLength(1);
    expect(services[0]?.serviceName).toBe("worker");
    await expect(fetch(services[0]!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      executionWorkspaceId: "execution-workspace-control-start",
      workspaceCwd: workspace.cwd,
    });
  });

  it("stops only the selected execution workspace runtime service", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-control-stop-"));
    const workspace = buildWorkspace(workspaceRoot);

    const services = await startRuntimeServicesForWorkspaceControl({
      actor: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-control-stop",
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('web')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "manual",
              },
            },
            {
              name: "worker",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('worker')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "manual",
              },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    expect(services).toHaveLength(2);
    const web = services.find((service) => service.serviceName === "web");
    const worker = services.find((service) => service.serviceName === "worker");

    await stopRuntimeServicesForExecutionWorkspace({
      executionWorkspaceId: "execution-workspace-control-stop",
      workspaceCwd: workspace.cwd,
      runtimeServiceId: web?.id ?? null,
    });

    await expect(fetch(web!.url!)).rejects.toThrow();
    await expect(fetch(worker!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      executionWorkspaceId: "execution-workspace-control-stop",
      workspaceCwd: workspace.cwd,
      runtimeServiceId: worker?.id ?? null,
    });
  }, 10_000);
});

describe("buildWorkspaceRuntimeDesiredStatePatch", () => {
  it("derives service entries from command-first runtime config", () => {
    const services = listConfiguredRuntimeServiceEntries({
      workspaceRuntime: {
        commands: [
          { id: "web", name: "web", kind: "service", command: "pnpm dev" },
          { id: "db-migrate", name: "db:migrate", kind: "job", command: "pnpm db:migrate" },
        ],
      },
    });

    expect(services).toEqual([
      expect.objectContaining({
        id: "web",
        kind: "service",
        command: "pnpm dev",
      }),
    ]);
  });

  it("preserves sibling service state when updating a single configured runtime service", () => {
    const patch = buildWorkspaceRuntimeDesiredStatePatch({
      config: {
        workspaceRuntime: {
          services: [
            { name: "web", command: "pnpm dev" },
            { name: "worker", command: "pnpm worker" },
          ],
        },
      },
      currentDesiredState: "running",
      currentServiceStates: null,
      action: "stop",
      serviceIndex: 1,
    });

    expect(patch).toEqual({
      desiredState: "running",
      serviceStates: {
        "0": "running",
        "1": "stopped",
      },
    });
  });

  it("preserves manual service state when manually starting or stopping services", () => {
    const baseInput = {
      config: {
        workspaceRuntime: {
          services: [
            { name: "web", command: "pnpm dev" },
          ],
        },
      },
      currentDesiredState: "manual" as const,
      currentServiceStates: null,
      serviceIndex: 0,
    };

    expect(buildWorkspaceRuntimeDesiredStatePatch({
      ...baseInput,
      action: "start",
    })).toEqual({
      desiredState: "manual",
      serviceStates: {
        "0": "manual",
      },
    });

    expect(buildWorkspaceRuntimeDesiredStatePatch({
      ...baseInput,
      action: "stop",
    })).toEqual({
      desiredState: "manual",
      serviceStates: {
        "0": "manual",
      },
    });
  });
});

describe("resolveWorkspaceRuntimeReadinessTimeoutSec", () => {
  it("extends the default readiness timeout for dev-server commands", () => {
    expect(
      resolveWorkspaceRuntimeReadinessTimeoutSec({
        command: "pnpm dev",
        readiness: {
          type: "http",
          urlTemplate: "http://127.0.0.1:{{port}}",
        },
      }),
    ).toBe(90);
    expect(
      resolveWorkspaceRuntimeReadinessTimeoutSec({
        command: "npm run dev -- --host 127.0.0.1",
        readiness: {
          type: "http",
          urlTemplate: "http://127.0.0.1:{{port}}",
        },
      }),
    ).toBe(90);
  });

  it("keeps explicit readiness timeouts and non-dev defaults unchanged", () => {
    expect(
      resolveWorkspaceRuntimeReadinessTimeoutSec({
        command: "pnpm dev",
        readiness: {
          type: "http",
          timeoutSec: 12,
          urlTemplate: "http://127.0.0.1:{{port}}",
        },
      }),
    ).toBe(12);
    expect(
      resolveWorkspaceRuntimeReadinessTimeoutSec({
        command: "node server.js",
        readiness: {
          type: "http",
          urlTemplate: "http://127.0.0.1:{{port}}",
        },
      }),
    ).toBe(30);
  });
});

describe("resolveShell (shell fallback)", () => {
  const originalShell = process.env.SHELL;
  const originalPlatform = process.platform;

  afterEach(() => {
    if (originalShell !== undefined) {
      process.env.SHELL = originalShell;
    } else {
      delete process.env.SHELL;
    }
    Object.defineProperty(process, "platform", { value: originalPlatform });
  });

  it("returns process.env.SHELL when set", () => {
    process.env.SHELL = process.execPath;
    expect(resolveShell()).toBe(process.execPath);
  });

  it("trims whitespace from SHELL env var", () => {
    process.env.SHELL = `  ${process.execPath}  `;
    expect(resolveShell()).toBe(process.execPath);
  });

  it("preserves non-absolute shell names so PATH lookup still works", () => {
    process.env.SHELL = "zsh";
    expect(resolveShell()).toBe("zsh");
  });

  it("falls back to /bin/sh on non-Windows when SHELL is unset", () => {
    delete process.env.SHELL;
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(resolveShell()).toBe("/bin/sh");
  });

  it("falls back to sh (bare) on Windows when SHELL is unset", () => {
    delete process.env.SHELL;
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(resolveShell()).toBe("sh");
  });

  it("treats empty SHELL as unset and uses platform fallback", () => {
    process.env.SHELL = "";
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(resolveShell()).toBe("/bin/sh");
  });

  it("treats whitespace-only SHELL as unset and uses platform fallback", () => {
    process.env.SHELL = "   ";
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(resolveShell()).toBe("sh");
  });

  it("falls back when SHELL points to a missing absolute path", () => {
    process.env.SHELL = "/definitely/missing/zsh";
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(resolveShell()).toBe("/bin/sh");
  });
});

describe("waitForRuntimeServiceReadiness", () => {
  // A server that accepts the connection and then never answers. This is the
  // shape that used to burn the whole readiness budget in a single attempt:
  // fetch has no default timeout, so the loop never got back to its deadline
  // check until the socket gave up on its own.
  async function startStallingServer(onRequest: (attempt: number) => "stall" | "ok") {
    let attempts = 0;
    // Every accepted socket is tracked, not just the stalled ones. The probe
    // goes through fetch, whose agent keeps connections alive, so server.close()
    // would otherwise sit waiting on an idle keep-alive socket and leave this
    // listener holding its port well into the tests that follow.
    const sockets = new Set<net.Socket>();
    const server = http.createServer((_req, res) => {
      attempts += 1;
      if (onRequest(attempts) === "ok") res.end("ok");
      // Otherwise hold the request open and never answer.
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return {
      url: `http://127.0.0.1:${port}`,
      getAttempts: () => attempts,
      async close() {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it("retries past a stalled probe instead of spending the whole budget on it", async () => {
    // The first probe stalls forever and the second would succeed. Without a
    // per-probe bound the first consumes the entire window and readiness fails;
    // with one it is abandoned and the retry answers.
    const server = await startStallingServer((attempt) => (attempt === 1 ? "stall" : "ok"));
    try {
      const startedAt = Date.now();
      await waitForRuntimeServiceReadiness({
        service: { readiness: { type: "http", intervalMs: 100, timeoutSec: 30 } },
        serviceName: "web",
        command: "node server.js",
        url: server.url,
        readinessUrl: server.url,
      });
      expect(server.getAttempts()).toBeGreaterThan(1);
      expect(Date.now() - startedAt).toBeLessThan(30_000);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("reports the probe timeout rather than a stale error when nothing ever answers", async () => {
    const server = await startStallingServer(() => "stall");
    try {
      await expect(
        waitForRuntimeServiceReadiness({
          // 6s of budget against a 1s per-probe bound leaves room for several
          // attempts even when this host is loaded.
          service: { readiness: { type: "http", intervalMs: 100, timeoutSec: 6 } },
          serviceName: "web",
          command: "node server.js",
          url: server.url,
          readinessUrl: server.url,
        }),
      ).rejects.toThrow(/probe timed out after \d+ms/);
      expect(server.getAttempts()).toBeGreaterThan(1);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("keeps the earned error instead of a degenerate probe that cannot succeed", async () => {
    // The loop clamps each per-probe bound to the time left, so an attempt that
    // starts a few milliseconds before the deadline is aborted before the
    // socket can answer and its `probe timed out after Nms` buries the real
    // diagnostic. fetch is stubbed so the timing is scripted rather than raced:
    // the first probe answers 503 late in the window, which leaves the next
    // iteration under one interval of budget.
    const originalFetch = globalThis.fetch;
    const probeStartOffsetsMs: number[] = [];
    const startedAt = Date.now();
    // 1s window, 100ms interval: the first probe answers at ~850ms and the
    // 100ms inter-probe delay puts the loop back at ~950ms, with ~50ms left.
    const firstResponseDelayMs = 850;
    // Later probes answer far too late for that leftover budget, so an attempt
    // issued with it can only abort.
    const laterResponseDelayMs = 2_000;
    globalThis.fetch = (async (_input: unknown, init?: { signal?: AbortSignal }) => {
      const signal = init?.signal;
      probeStartOffsetsMs.push(Date.now() - startedAt);
      const responseDelayMs = probeStartOffsetsMs.length === 1 ? firstResponseDelayMs : laterResponseDelayMs;
      return await new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(
          () => resolve(new Response("unhealthy", { status: 503 })),
          Math.max(0, responseDelayMs - (Date.now() - startedAt)),
        );
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason ?? new DOMException("aborted", "AbortError"));
        });
      });
    }) as typeof globalThis.fetch;

    try {
      await expect(
        waitForRuntimeServiceReadiness({
          service: { readiness: { type: "http", intervalMs: 100, timeoutSec: 1 } },
          serviceName: "web",
          command: "node server.js",
          url: "http://127.0.0.1:1/",
          readinessUrl: "http://127.0.0.1:1/",
        }),
      ).rejects.toThrow(/received HTTP 503/);
      // The second iteration had less than one interval left, so it must not
      // have issued a probe at all.
      expect(probeStartOffsetsMs).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 60_000);
});

describe("readLocalServicePortOwner", () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
  });

  it("detects the owner of a listening TCP port", async () => {
    try {
      await execFileAsync("lsof", ["-v"]);
    } catch {
      return;
    }

    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : null;
      expect(port).toBeTypeOf("number");

      const owner = await readLocalServicePortOwner(port!);
      expect(owner).toBe(process.pid);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  });

  it("attributes a Windows listener to a descendant of the launched process", async () => {
    const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-windows-tools-"));
    const previousPath = process.env.PATH;
    const port = 43_123;
    const listenerPid = 43_210;
    const launchedPid = 32_000;
    await fs.writeFile(
      path.join(fakeBin, "netstat"),
      `#!/bin/sh\nprintf '  TCP    127.0.0.1:${port}    0.0.0.0:0    LISTENING    ${listenerPid}\\n'\n`,
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(fakeBin, "powershell.exe"),
      `#!/bin/sh\nprintf '${launchedPid}\\n'\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${fakeBin}${path.delimiter}${previousPath ?? ""}`;
    Object.defineProperty(process, "platform", { value: "win32" });

    try {
      await expect(readLocalServicePortOwner(port)).resolves.toBe(listenerPid);
      await expect(isLocalServiceProcessOwnedBy(listenerPid, launchedPid)).resolves.toBe(true);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(fakeBin, { recursive: true, force: true });
    }
  });

  it("accepts service cwd nested within the requested workspace", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-workspace-"));
    const serviceCwd = path.join(workspace, "server");
    await fs.mkdir(serviceCwd);

    await expect(isLocalServiceProcessInWorkspace(serviceCwd, workspace)).resolves.toBe(true);
  });

  it("preserves newlines and trailing whitespace from Darwin lsof cwd output", async () => {
    const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-lsof-tools-"));
    const previousPath = process.env.PATH;
    const reportedCwd = path.join(os.tmpdir(), "paperclip-runtime-line\nbreak ");
    const output = `p${process.pid}\0fcwd\0n${reportedCwd}\0\n`;
    await fs.writeFile(
      path.join(fakeBin, "lsof"),
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(output)});\n`,
      { mode: 0o755 },
    );
    Object.defineProperty(process, "platform", { value: "darwin" });
    process.env.PATH = fakeBin;

    try {
      await expect(readLocalServiceProcessCwd(process.pid)).resolves.toBe(reportedCwd);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(fakeBin, { recursive: true, force: true });
    }
  });

  it("returns null for invalid PIDs and a missing Darwin lsof binary", async () => {
    await expect(readLocalServiceProcessCwd(-1)).resolves.toBeNull();

    const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-missing-lsof-"));
    const previousPath = process.env.PATH;
    Object.defineProperty(process, "platform", { value: "darwin" });
    process.env.PATH = fakeBin;

    try {
      await expect(readLocalServiceProcessCwd(process.pid)).resolves.toBeNull();
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(fakeBin, { recursive: true, force: true });
    }
  });

  it("keeps a live registry record adoptable when Darwin cwd inspection confirms it", async () => {
    try {
      await execFileAsync("lsof", ["-v"]);
    } catch {
      return;
    }

    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : null;
    const serviceKey = `unsupported-cwd-${randomUUID()}`;
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-home-"));
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `unsupported-cwd-${randomUUID()}`;
    expect(port).toBeTypeOf("number");

    try {
      await writeLocalServiceRegistryRecord({
        version: 1,
        serviceKey,
        profileKind: "workspace-runtime",
        serviceName: "node",
        command: "node",
        cwd: process.cwd(),
        envFingerprint: "",
        port,
        url: null,
        pid: process.pid,
        processGroupId: null,
        provider: "local_process",
        runtimeServiceId: null,
        reuseKey: null,
        startedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        metadata: null,
      });
      Object.defineProperty(process, "platform", { value: "darwin" });

      await expect(findAdoptableLocalService({
        serviceKey,
        cwd: process.cwd(),
        port,
      })).resolves.toMatchObject({ pid: expect.any(Number), port });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      await fs.rm(paperclipHome, { recursive: true, force: true });
    }
  });

  it("trusts unavailable cwd for registry records only on unsupported platforms", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    await expect(isLocalServiceRegistryCwdCompatible(null, process.cwd())).resolves.toBe(false);

    Object.defineProperty(process, "platform", { value: "linux" });
    await expect(isLocalServiceRegistryCwdCompatible(null, process.cwd())).resolves.toBe(false);

    Object.defineProperty(process, "platform", { value: "win32" });
    await expect(isLocalServiceRegistryCwdCompatible(null, process.cwd())).resolves.toBe(true);
  });

  it("refuses to adopt a listener whose real cwd belongs to another workspace", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    try {
      await execFileAsync("lsof", ["-v"]);
    } catch {
      return;
    }

    const targetWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-target-"));
    const ownerWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-owner-"));
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-home-"));
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `cross-workspace-${randomUUID()}`;
    const serviceKey = `cross-workspace-${randomUUID()}`;
    const child = spawn(
      process.execPath,
      [
        "-e",
        "const server=require('node:http').createServer((req,res)=>res.end('ok')); server.listen(0, '127.0.0.1', () => console.log(server.address().port));",
      ],
      { cwd: ownerWorkspace, stdio: ["ignore", "pipe", "inherit"] },
    );
    const port = await new Promise<number>((resolve, reject) => {
      let output = "";
      child.stdout?.on("data", (chunk) => {
        output += String(chunk);
        const value = Number.parseInt(output.trim(), 10);
        if (Number.isInteger(value) && value > 0) resolve(value);
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Port owner exited before listening: ${code ?? "unknown"}`)));
    });

    try {
      await expect(findAdoptableLocalService({
        serviceKey,
        serviceName: "node",
        command: "node",
        cwd: targetWorkspace,
        port,
      })).resolves.toBeNull();

      await writeLocalServiceRegistryRecord({
        version: 1,
        serviceKey,
        profileKind: "workspace-runtime",
        serviceName: "node",
        command: "node",
        cwd: targetWorkspace,
        envFingerprint: "",
        port,
        url: null,
        pid: child.pid!,
        processGroupId: null,
        provider: "local_process",
        runtimeServiceId: null,
        reuseKey: null,
        startedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        metadata: null,
      });
      await expect(findAdoptableLocalService({
        serviceKey,
        serviceName: "node",
        command: "node",
        cwd: targetWorkspace,
        port,
      })).resolves.toBeNull();

      await expect(startRuntimeServicesForWorkspaceControl({
        actor: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
        issue: null,
        workspace: buildWorkspace(targetWorkspace),
        config: {
          workspaceRuntime: {
            services: [{
              name: "web",
              command: "node",
              cwd: ".",
              port,
              lifecycle: "shared",
            }],
          },
        },
        adapterEnv: {},
      })).rejects.toThrow(new RegExp(`cross-workspace port conflict.*pid ${child.pid}.*${ownerWorkspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i"));
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      await fs.rm(paperclipHome, { recursive: true, force: true });
    }
  });

  it("adopts a port owner running inside the workspace when the registry record is gone", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    try {
      await execFileAsync("lsof", ["-v"]);
    } catch {
      return;
    }

    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-adopt-"));
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-home-"));
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `adopt-port-owner-${randomUUID()}`;
    const serviceKey = `adopt-port-owner-${randomUUID()}`;
    // Detach, because managed runtime services also start detached
    // (`detached: process.platform !== "win32"`). An attached child shares the
    // runner's process group, so adoption would record the group leader — pnpm
    // or a shell — and the command check would read that leader instead.
    const child = spawn(
      process.execPath,
      [
        "-e",
        "const server=require('node:http').createServer((req,res)=>res.end('ok')); server.listen(0, '127.0.0.1', () => console.log(server.address().port));",
      ],
      { cwd: workspace, stdio: ["ignore", "pipe", "inherit"], detached: true },
    );
    const port = await new Promise<number>((resolve, reject) => {
      let output = "";
      child.stdout?.on("data", (chunk) => {
        output += String(chunk);
        const value = Number.parseInt(output.trim(), 10);
        if (Number.isInteger(value) && value > 0) resolve(value);
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Port owner exited before listening: ${code ?? "unknown"}`)));
    });

    try {
      // No registry record is written: this is the "registry lost, service still
      // running" path that falls through to adoptLocalServiceFromPortOwner.
      await expect(findAdoptableLocalService({
        serviceKey,
        serviceName: "node",
        command: "node",
        cwd: workspace,
        port,
      })).resolves.toMatchObject({ pid: expect.any(Number), port });
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      await fs.rm(paperclipHome, { recursive: true, force: true });
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it("refuses to adopt a listener whose cwd differs only by trailing whitespace", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    try {
      await execFileAsync("lsof", ["-v"]);
    } catch {
      return;
    }

    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-ws-"));
    // A sibling directory whose name is the workspace name plus one space.
    // These are different directories, so a listener in one must not be
    // adopted into the other.
    const lookalike = `${workspace} `;
    await fs.mkdir(lookalike, { recursive: true });
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-home-"));
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `adopt-whitespace-${randomUUID()}`;
    const serviceKey = `adopt-whitespace-${randomUUID()}`;
    const child = spawn(
      process.execPath,
      [
        "-e",
        "const server=require('node:http').createServer((req,res)=>res.end('ok')); server.listen(0, '127.0.0.1', () => console.log(server.address().port));",
      ],
      { cwd: lookalike, stdio: ["ignore", "pipe", "inherit"], detached: true },
    );
    const port = await new Promise<number>((resolve, reject) => {
      let output = "";
      child.stdout?.on("data", (chunk) => {
        output += String(chunk);
        const value = Number.parseInt(output.trim(), 10);
        if (Number.isInteger(value) && value > 0) resolve(value);
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Port owner exited before listening: ${code ?? "unknown"}`)));
    });

    try {
      await expect(findAdoptableLocalService({
        serviceKey,
        serviceName: "node",
        command: "node",
        cwd: workspace,
        port,
      })).resolves.toBeNull();
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      await fs.rm(paperclipHome, { recursive: true, force: true });
      await fs.rm(lookalike, { recursive: true, force: true });
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});

describeEmbeddedPostgres("workspace dirty quarantine branch repair", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-workspace-dirty-quarantine-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(workspaceRuntimeServices);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  async function createDirtyMismatchRepo(input: {
    expectedBranch: string;
    actualBranch: string;
  }) {
    const repoRoot = await createTempRepo();
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", input.expectedBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", input.expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", input.actualBranch, worktreePath, input.expectedBranch]);
    const actualBranchHead = await readGit(worktreePath, ["rev-parse", input.actualBranch]);
    await fs.appendFile(path.join(worktreePath, "README.md"), "dirty tracked work\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "untracked.txt"), "dirty untracked work\n", "utf8");
    return { repoRoot, worktreePath, actualBranchHead };
  }

  async function seedDirtyQuarantineRecords(input: {
    repoRoot: string;
    worktreePath: string;
    expectedBranch: string;
    actualBranch: string;
    sourceIdentifier?: string;
    claimant?: "idle" | "active" | "none";
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const sourceIssueId = randomUUID();
    const sourceWorkspaceId = randomUUID();
    const runId = randomUUID();
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `Q${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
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
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip App",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: input.repoRoot,
      isPrimary: true,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      startedAt: now,
      updatedAt: now,
    });
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Repair dirty branch mismatch",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      identifier: input.sourceIdentifier ?? "PAP-455",
    });
    await db.insert(executionWorkspaces).values({
      id: sourceWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: input.expectedBranch,
      status: "active",
      cwd: input.worktreePath,
      providerRef: input.worktreePath,
      baseRef: "HEAD",
      branchName: input.expectedBranch,
      providerType: "git_worktree",
      lastUsedAt: now,
      updatedAt: now,
    });
    await db
      .update(issues)
      .set({ executionWorkspaceId: sourceWorkspaceId, executionRunId: runId, updatedAt: now })
      .where(eq(issues.id, sourceIssueId));

    let claimant:
      | {
        issueId: string;
        workspaceId: string;
        runId: string | null;
        identifier: string;
      }
      | null = null;
    if (input.claimant && input.claimant !== "none") {
      const claimantIssueId = randomUUID();
      const claimantWorkspaceId = randomUUID();
      const claimantRunId = input.claimant === "active" ? randomUUID() : null;
      const claimantIdentifier = "PAP-999";
      await db.insert(issues).values({
        id: claimantIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Live branch claimant",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        identifier: claimantIdentifier,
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
      await db.insert(executionWorkspaces).values({
        id: claimantWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        sourceIssueId: claimantIssueId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: input.actualBranch,
        status: "active",
        cwd: path.join(input.repoRoot, ".paperclip", "claimants", claimantWorkspaceId),
        providerRef: path.join(input.repoRoot, ".paperclip", "claimants", claimantWorkspaceId),
        baseRef: "HEAD",
        branchName: input.actualBranch,
        providerType: "git_worktree",
        lastUsedAt: new Date(now.getTime() + 1_000),
        updatedAt: new Date(now.getTime() + 1_000),
      });
      await db
        .update(issues)
        .set({
          executionWorkspaceId: claimantWorkspaceId,
          executionRunId: claimantRunId,
          updatedAt: now,
        })
        .where(eq(issues.id, claimantIssueId));
      claimant = {
        issueId: claimantIssueId,
        workspaceId: claimantWorkspaceId,
        runId: claimantRunId,
        identifier: claimantIdentifier,
      };
    }

    return {
      companyId,
      agentId,
      projectId,
      projectWorkspaceId,
      sourceIssueId,
      sourceWorkspaceId,
      runId,
      claimant,
      sourceIdentifier: input.sourceIdentifier ?? "PAP-455",
    };
  }

  async function restoreDirtyQuarantine(input: {
    repoRoot: string;
    worktreePath: string;
    expectedBranch: string;
    actualBranch: string;
    ids: Awaited<ReturnType<typeof seedDirtyQuarantineRecords>>;
    recorder?: WorkspaceOperationRecorder | null;
  }) {
    return ensurePersistedExecutionWorkspaceAvailable({
      db,
      base: {
        baseCwd: input.repoRoot,
        source: "project_primary",
        projectId: input.ids.projectId,
        workspaceId: input.ids.projectWorkspaceId,
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: input.ids.sourceWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: input.worktreePath,
        providerRef: input.worktreePath,
        projectId: input.ids.projectId,
        projectWorkspaceId: input.ids.projectWorkspaceId,
        repoUrl: null,
        baseRef: "HEAD",
        branchName: input.expectedBranch,
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
      },
      issue: {
        id: input.ids.sourceIssueId,
        identifier: input.ids.sourceIdentifier,
        title: "Repair dirty branch mismatch",
      },
      agent: {
        id: input.ids.agentId,
        name: "Codex Coder",
        companyId: input.ids.companyId,
      },
      heartbeatRunId: input.ids.runId,
      enableWorkspaceBranchReconcileForward: true,
      enableWorkspaceDirtyQuarantineRepair: true,
      recorder: input.recorder ?? null,
    });
  }

  it("quarantines dirty foreign-branch work into a rescue branch before restoring the recorded branch", async () => {
    const expectedBranch = "PAP-455-recorded";
    const actualBranch = "PAP-455-live";
    const { repoRoot, worktreePath, actualBranchHead } = await createDirtyMismatchRepo({
      expectedBranch,
      actualBranch,
    });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-455",
      claimant: "none",
    });
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    const restored = await restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
      recorder,
    });

    expect(restored?.branchName).toBe(expectedBranch);
    const warning = restored?.warnings.find((entry) => entry.includes("dirty worktree state was quarantined"));
    expect(warning).toBeTruthy();
    const rescueBranch = warning?.match(/"([^"]+)"/)?.[1] ?? "";
    expect(rescueBranch).toMatch(/^paperclip\/rescue\/PAP-455\/\d{8}T\d{6}Z$/);
    const rescueCommitSha = await readGit(repoRoot, ["rev-parse", rescueBranch]);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe("");
    await expect(readGit(repoRoot, ["rev-parse", actualBranch])).resolves.toBe(actualBranchHead);
    await expect(readGit(repoRoot, ["show", `${rescueBranch}:untracked.txt`])).resolves.toBe("dirty untracked work");

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.companyId, ids.companyId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.issueId).toBe(ids.sourceIssueId);
    expect(comments[0]?.body).toContain(`Rescue branch: \`${rescueBranch}\``);
    expect(comments[0]?.body).toContain(`Rescue commit: \`${rescueCommitSha}\``);
    expect(comments[0]?.body).toContain("Dirty file count: `2`");
    expect(comments[0]?.body).toContain("`untracked.txt`");
    expect(comments[0]?.body).toContain("- Claimant: none");

    const activityRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.companyId, ids.companyId));
    expect(activityRows).toEqual([
      expect.objectContaining({
        action: "execution_workspace.dirty_worktree_quarantined",
        entityType: "execution_workspace",
        entityId: ids.sourceWorkspaceId,
        details: expect.objectContaining({
          rescueBranch,
          rescueCommitSha,
          fileCount: 2,
          dirtyPathSample: expect.arrayContaining(["README.md", "untracked.txt"]),
        }),
      }),
    ]);
    expect(operations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: `git checkout -b ${rescueBranch}`,
        metadata: expect.objectContaining({
          branchIncoherenceDirtyQuarantineRepair: true,
          rescueBranch,
          fileCount: 2,
        }),
      }),
      expect.objectContaining({
        command: null,
        metadata: expect.objectContaining({
          branchIncoherenceDirtyQuarantineRepair: true,
          rescueBranch,
          rescueCommitSha,
        }),
      }),
    ]));
  }, 20_000);

  // An agent that renames its branch (`git branch -m`) leaves the recorded branch gone and the
  // worktree dirty on a live branch. Quarantine used to refuse outright because the recorded branch
  // had to already exist, which dead-blocked the issue on every later dispatch. Recreating it at the
  // pre-quarantine HEAD strands nothing: the dirty state goes to the rescue branch and the live
  // branch keeps its own ref.
  it("recreates a deleted recorded branch after quarantining dirty work", async () => {
    const expectedBranch = "PAP-466-recorded-deleted";
    const actualBranch = "PAP-466-live";
    const repoRoot = await createTempRepo();
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, expectedBranch]);

    // Advance the live branch so it is not merely the recorded branch under another name.
    await fs.writeFile(path.join(worktreePath, "live.txt"), "live work\n", "utf8");
    await runGit(worktreePath, ["add", "live.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Add live branch work"]);
    const actualBranchHead = await readGit(worktreePath, ["rev-parse", "HEAD"]);

    await runGit(repoRoot, ["branch", "-D", expectedBranch]);
    await fs.appendFile(path.join(worktreePath, "README.md"), "dirty tracked work\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "untracked.txt"), "dirty untracked work\n", "utf8");

    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-466",
      claimant: "none",
    });

    const restored = await restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    });

    expect(restored?.branchName).toBe(expectedBranch);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe("");

    // The recorded branch is back, at the commit the worktree was on before the rescue.
    await expect(readGit(repoRoot, ["rev-parse", expectedBranch])).resolves.toBe(actualBranchHead);
    // The live branch is untouched, so nothing it held became unreachable.
    await expect(readGit(repoRoot, ["rev-parse", actualBranch])).resolves.toBe(actualBranchHead);

    // The dirty state still lands on a rescue branch.
    const warning = restored?.warnings.find((entry) => entry.includes("dirty worktree state was quarantined"));
    expect(warning).toBeTruthy();
    const rescueBranch = warning?.match(/"([^"]+)"/)?.[1] ?? "";
    expect(rescueBranch).toMatch(/^paperclip\/rescue\/PAP-466\/\d{8}T\d{6}Z$/);
    await expect(readGit(repoRoot, ["show", `${rescueBranch}:untracked.txt`])).resolves.toBe("dirty untracked work");

    // Recreating a branch that someone deleted must never be silent: whatever history the recorded
    // branch held before the deletion is not recoverable from here, so the operator has to be told.
    expect(restored?.warnings.join("\n")).toContain("had been deleted");
  }, 20_000);

  it("quarantines a worktree wedged mid-rebase and clears the interrupted rebase state", async () => {
    const expectedBranch = "PAP-456-recorded";
    const repoRoot = await createTempRepo("master");
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, expectedBranch]);
    await fs.writeFile(path.join(worktreePath, "README.md"), "feature change\n", "utf8");
    await runGit(worktreePath, ["commit", "-am", "Feature change"]);
    const expectedBranchHead = await readGit(worktreePath, ["rev-parse", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "README.md"), "master change\n", "utf8");
    await runGit(repoRoot, ["commit", "-am", "Master change"]);
    await expect(runGit(worktreePath, ["rebase", "master"])).rejects.toThrow();
    const rebaseStatePath = await readGit(worktreePath, ["rev-parse", "--git-path", "rebase-merge"]);
    expect(existsSync(path.resolve(worktreePath, rebaseStatePath))).toBe(true);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe("");

    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch: "PAP-456-live",
      sourceIdentifier: "PAP-456",
      claimant: "none",
    });
    const { recorder } = createWorkspaceOperationRecorderDouble();

    const restored = await restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch: "PAP-456-live",
      ids,
      recorder,
    });

    expect(restored?.branchName).toBe(expectedBranch);
    const warning = restored?.warnings.find((entry) => entry.includes("dirty worktree state was quarantined"));
    expect(warning).toContain("An interrupted git rebase was also cleared");
    const rescueBranch = warning?.match(/"([^"]+)"/)?.[1] ?? "";
    expect(rescueBranch).toMatch(/^paperclip\/rescue\/PAP-456\/\d{8}T\d{6}Z$/);

    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe("");
    expect(existsSync(path.resolve(worktreePath, rebaseStatePath))).toBe(false);
    await expect(readGit(repoRoot, ["rev-parse", expectedBranch])).resolves.toBe(expectedBranchHead);
    await expect(readGit(repoRoot, ["show", `${rescueBranch}:README.md`])).resolves.toContain("<<<<<<<");

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.companyId, ids.companyId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("Interrupted operation: `git rebase`");
  }, 20_000);

  it.each([
    ["no claimant", "none", true],
    ["an active claimant", "active", false],
  ] as const)(
    "switches a clean operator-owned worktree to its re-recorded branch only without live contention (%s)",
    async (_label, claimant, switches) => {
      const expectedBranch = "fm/PAP-457-delivery";
      const actualBranch = "PAP-457-long-card-slug-branch";
      const repoRoot = await createTempRepo();
      const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", "PAP-457");
      await fs.mkdir(path.dirname(worktreePath), { recursive: true });
      await runGit(repoRoot, ["branch", expectedBranch]);
      await runGit(repoRoot, ["worktree", "add", "-b", actualBranch, worktreePath, expectedBranch]);
      const ids = await seedDirtyQuarantineRecords({
        repoRoot,
        worktreePath,
        expectedBranch,
        actualBranch,
        sourceIdentifier: "PAP-457",
        claimant,
      });

      const restore = ensurePersistedExecutionWorkspaceAvailable({
        db,
        base: {
          baseCwd: repoRoot,
          source: "project_primary",
          projectId: ids.projectId,
          workspaceId: ids.projectWorkspaceId,
          repoUrl: null,
          repoRef: "HEAD",
        },
        workspace: {
          id: ids.sourceWorkspaceId,
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          cwd: worktreePath,
          providerRef: worktreePath,
          projectId: ids.projectId,
          projectWorkspaceId: ids.projectWorkspaceId,
          repoUrl: null,
          baseRef: "HEAD",
          branchName: expectedBranch,
          metadata: { createdByRuntime: false, gitBranchOwnershipVersion: 1 },
        },
        issue: {
          id: ids.sourceIssueId,
          identifier: ids.sourceIdentifier,
          title: "Repair dirty branch mismatch",
        },
        agent: {
          id: ids.agentId,
          name: "Codex Coder",
          companyId: ids.companyId,
        },
        heartbeatRunId: ids.runId,
      });

      if (switches) {
        await expect(restore).resolves.toMatchObject({ branchName: expectedBranch });
        await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
      } else {
        await expect(restore).rejects.toMatchObject({
          code: "workspace_validation_failed",
          resultJson: {
            workspaceValidation: expect.objectContaining({ reasonCode: "branch_mismatch" }),
          },
        });
        await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
      }
    },
  );

  // SUP-25828: the card's worktree was created on its long title-slug branch,
  // then its workspace record was re-pointed at a short delivery branch that
  // the worktree cannot be switched to (the card's own commits are not on it).
  // Reuse refuses once with a reason recovery does not retry, and leaves the
  // recorded branch, HEAD, and both branch tips alone. Only when another
  // workspace's live run is the sole blocker of the switch, or fetching the
  // recorded branch from origin fails, is the refusal retryable.
  it.each([
    ["the card's commits are not on the recorded branch", "none", true, "local", "git_worktree_recorded_branch_repointed"],
    ["another workspace's live run is the only blocker", "active", false, "local", "git_worktree_live_contention"],
    [
      "another workspace has a live run and the card's commits are not on the recorded branch",
      "active",
      true,
      "local",
      "git_worktree_recorded_branch_repointed",
    ],
    ["the recorded branch cannot be fetched from origin", "none", false, "unreachable_origin", "git_worktree_recorded_branch_fetch_failed"],
    ["the recorded branch was deleted on origin", "none", false, "deleted_on_origin", "git_worktree_recorded_branch_repointed"],
  ] as const)("refuses a persisted worktree with a re-pointed recorded branch when %s", async (
    _label,
    claimant,
    cardCommits,
    recordedSource,
    reason,
  ) => {
    const recordedBranch = "PAP-458-discord-fresh-after-close-flake";
    const creationBranch =
      "PAP-458-discord-fresh-after-close-e2e-group-is-flaky-on-the-fold-slightly-worse-after-the-chat-lock-order-fix";
    const repoRoot = await createTempRepo();
    let recordedTip: string | null = null;
    if (recordedSource === "local") {
      await runGit(repoRoot, ["checkout", "-q", "-b", recordedBranch]);
      await fs.writeFile(path.join(repoRoot, "delivery.txt"), "delivery\n", "utf8");
      await runGit(repoRoot, ["add", "delivery.txt"]);
      await runGit(repoRoot, ["commit", "-q", "-m", "Delivery branch work"]);
      await runGit(repoRoot, ["checkout", "-q", "main"]);
      recordedTip = await readGit(repoRoot, ["rev-parse", recordedBranch]);
    } else if (recordedSource === "unreachable_origin") {
      await runGit(repoRoot, ["remote", "add", "origin", path.join(repoRoot, "missing-origin.git")]);
    } else {
      const originPath = path.join(repoRoot, "origin.git");
      await runGit(repoRoot, ["init", "-q", "--bare", originPath]);
      await runGit(repoRoot, ["remote", "add", "origin", originPath]);
      await runGit(repoRoot, ["push", "-q", "origin", "main"]);
    }
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", creationBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["worktree", "add", "-q", "-b", creationBranch, worktreePath, "main"]);
    if (cardCommits) {
      await fs.writeFile(path.join(worktreePath, "card.txt"), "card work\n", "utf8");
      await runGit(worktreePath, ["add", "card.txt"]);
      await runGit(worktreePath, ["commit", "-q", "-m", "Card branch work"]);
    }
    const cardTip = await readGit(worktreePath, ["rev-parse", "HEAD"]);
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch: recordedBranch,
      actualBranch: creationBranch,
      sourceIdentifier: "PAP-458",
      claimant,
    });

    await expect(ensurePersistedExecutionWorkspaceAvailable({
      db,
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: ids.projectId,
        workspaceId: ids.projectWorkspaceId,
        repoUrl: null,
        repoRef: "main",
      },
      workspace: {
        id: ids.sourceWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: ids.projectId,
        projectWorkspaceId: ids.projectWorkspaceId,
        repoUrl: null,
        baseRef: "main",
        branchName: recordedBranch,
        metadata: { createdByRuntime: false, gitBranchOwnershipVersion: 1 },
      },
      issue: {
        id: ids.sourceIssueId,
        identifier: ids.sourceIdentifier,
        title: "Discord fresh-after-close flake",
      },
      agent: {
        id: ids.agentId,
        name: "Codex Coder",
        companyId: ids.companyId,
      },
      heartbeatRunId: ids.runId,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      message: reason === "git_worktree_recorded_branch_repointed"
        ? expect.stringMatching(
            new RegExp(
              `HEAD is on branch "${creationBranch}".*cannot be switched to "${recordedBranch}" safely: .+\\. `
                + `This happens when the recorded branch was re-pointed after the worktree was created`
                + `.*Check out or merge "${recordedBranch}" in that worktree, or reset the issue to a new execution workspace`,
            ),
          )
        : reason === "git_worktree_live_contention"
          ? expect.stringContaining("Recovery retries after that run ends")
          : expect.stringContaining(`fetching "${recordedBranch}" from origin failed`),
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason,
          reasonCode: "branch_mismatch",
          expectedBranch: recordedBranch,
          actualBranch: creationBranch,
        }),
      },
    });

    const [workspaceRow] = await db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, ids.sourceWorkspaceId));
    expect(workspaceRow?.branchName).toBe(recordedBranch);
    expect(await readGit(worktreePath, ["branch", "--show-current"])).toBe(creationBranch);
    expect(await readGit(worktreePath, ["rev-parse", "HEAD"])).toBe(cardTip);
    expect(await readGit(repoRoot, ["rev-parse", creationBranch])).toBe(cardTip);
    if (recordedTip) {
      expect(await readGit(repoRoot, ["rev-parse", recordedBranch])).toBe(recordedTip);
    }
  }, 20_000);

  it("refuses dirty quarantine repair when the live branch has an active claimant", async () => {
    const expectedBranch = "PAP-456-recorded";
    const actualBranch = "PAP-456-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-456",
      claimant: "active",
    });

    await expect(restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_live_contention",
          cleanliness: "dirty",
          dirtyPathSample: expect.arrayContaining(["README.md", "untracked.txt"]),
          contention: expect.objectContaining({
            claimedByWorkspaceId: ids.claimant!.workspaceId,
            claimedByIssueIdentifier: ids.claimant!.identifier,
            activeRun: expect.objectContaining({
              id: ids.claimant!.runId,
              status: "running",
              issueIdentifier: ids.claimant!.identifier,
            }),
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            succeeded: false,
            reason: expect.stringContaining("active run"),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBe("");
  }, 20_000);

  it("refuses dirty quarantine repair when the live branch has an idle claimant", async () => {
    const expectedBranch = "PAP-457-recorded";
    const actualBranch = "PAP-457-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-457",
      claimant: "idle",
    });

    await expect(restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_branch_incoherence",
          cleanliness: "dirty",
          dirtyPathSample: expect.arrayContaining(["README.md", "untracked.txt"]),
          contention: expect.objectContaining({
            claimedByWorkspaceId: ids.claimant!.workspaceId,
            claimedByIssueIdentifier: ids.claimant!.identifier,
            activeRun: null,
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            succeeded: false,
            reason: expect.stringContaining("no active run"),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBe("");
  }, 20_000);

  // A runtime service that is starting or stopping blocks the quarantine only
  // until it settles, so the refusal is retryable. A running or failed service
  // does not stop by itself, so that refusal waits for a manual repair.
  it.each(["starting", "stopping"] as const)(
    "refuses dirty quarantine repair while a runtime service is %s, retryably, and repairs once it stops",
    async (serviceStatus) => {
      const expectedBranch = "PAP-458-recorded";
      const actualBranch = "PAP-458-live";
      const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
      const ids = await seedDirtyQuarantineRecords({
        repoRoot,
        worktreePath,
        expectedBranch,
        actualBranch,
        sourceIdentifier: "PAP-458",
        claimant: "none",
      });
      const runtimeServiceId = randomUUID();
      await db.insert(workspaceRuntimeServices).values({
        id: runtimeServiceId,
        companyId: ids.companyId,
        projectId: ids.projectId,
        projectWorkspaceId: ids.projectWorkspaceId,
        executionWorkspaceId: ids.sourceWorkspaceId,
        issueId: ids.sourceIssueId,
        scopeType: "execution_workspace",
        scopeId: ids.sourceWorkspaceId,
        serviceName: "paperclip-dev",
        status: serviceStatus,
        lifecycle: "shared",
        reuseKey: `execution_workspace:${ids.sourceWorkspaceId}:paperclip-dev`,
        command: "pnpm dev",
        cwd: worktreePath,
        port: 49195,
        url: "http://127.0.0.1:49195",
        provider: "local_process",
        providerRef: "999999",
        ownerAgentId: ids.agentId,
        startedByRunId: ids.runId,
        lastUsedAt: new Date(),
        startedAt: new Date(),
        stoppedAt: null,
        stopPolicy: { type: "manual" },
        healthStatus: "healthy",
      });

      await expect(restoreDirtyQuarantine({
        repoRoot,
        worktreePath,
        expectedBranch,
        actualBranch,
        ids,
      })).rejects.toMatchObject({
        code: "workspace_validation_failed",
        resultJson: {
          workspaceValidation: expect.objectContaining({
            reason: "git_worktree_repair_busy",
            cleanliness: "dirty",
            safeRepair: expect.objectContaining({
              eligible: false,
              attempted: false,
              succeeded: false,
              blockedOnlyByRepairBusy: true,
              reason: expect.stringContaining(`current status is ${serviceStatus}`),
            }),
          }),
        },
      });
      await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
      await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBe("");
      await expect(readGit(repoRoot, [
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/paperclip/rescue",
      ])).resolves.toBe("");

      await db
        .update(workspaceRuntimeServices)
        .set({ status: "stopped", stoppedAt: new Date() })
        .where(eq(workspaceRuntimeServices.id, runtimeServiceId));
      const restored = await restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids });
      expect(restored?.branchName).toBe(expectedBranch);
      await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    },
    20_000,
  );

  it(
    "refuses dirty quarantine repair structurally while a runtime service is running",
    async () => {
      const serviceStatus = "running";
      const expectedBranch = "PAP-458-recorded";
      const actualBranch = "PAP-458-live";
      const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
      const ids = await seedDirtyQuarantineRecords({
        repoRoot,
        worktreePath,
        expectedBranch,
        actualBranch,
        sourceIdentifier: "PAP-458",
        claimant: "none",
      });
      const runtimeServiceId = randomUUID();
      await db.insert(workspaceRuntimeServices).values({
        id: runtimeServiceId,
        companyId: ids.companyId,
        projectId: ids.projectId,
        projectWorkspaceId: ids.projectWorkspaceId,
        executionWorkspaceId: ids.sourceWorkspaceId,
        issueId: ids.sourceIssueId,
        scopeType: "execution_workspace",
        scopeId: ids.sourceWorkspaceId,
        serviceName: "paperclip-dev",
        status: serviceStatus,
        lifecycle: "shared",
        reuseKey: `execution_workspace:${ids.sourceWorkspaceId}:paperclip-dev`,
        command: "pnpm dev",
        cwd: worktreePath,
        port: 49195,
        url: "http://127.0.0.1:49195",
        provider: "local_process",
        providerRef: "999999",
        ownerAgentId: ids.agentId,
        startedByRunId: ids.runId,
        lastUsedAt: new Date(),
        startedAt: new Date(),
        stoppedAt: null,
        stopPolicy: { type: "manual" },
        healthStatus: "healthy",
      });

      await expect(restoreDirtyQuarantine({
        repoRoot,
        worktreePath,
        expectedBranch,
        actualBranch,
        ids,
      })).rejects.toMatchObject({
        code: "workspace_validation_failed",
        resultJson: {
          workspaceValidation: expect.objectContaining({
            reason: "git_worktree_branch_incoherence",
            cleanliness: "dirty",
            safeRepair: expect.objectContaining({
              eligible: false,
              attempted: false,
              succeeded: false,
              blockedOnlyByRepairBusy: false,
              reason: expect.stringContaining(`current status is ${serviceStatus}`),
            }),
          }),
        },
      });
      await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
      await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBe("");
      await expect(readGit(repoRoot, [
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/paperclip/rescue",
      ])).resolves.toBe("");

    },
    20_000,
  );

  // A held index.lock clears when the other git process exits, so the
  // refusal is retryable and the next attempt repairs.
  it("refuses dirty quarantine repair retryably when git reports index-lock contention, and repairs once the lock is released", async () => {
    const expectedBranch = "PAP-459-recorded";
    const actualBranch = "PAP-459-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-459",
      claimant: "none",
    });
    const lockPath = await readGit(worktreePath, ["rev-parse", "--git-path", "index.lock"]);
    await fs.writeFile(lockPath, "locked\n", "utf8");
    try {
      await expect(restoreDirtyQuarantine({
        repoRoot,
        worktreePath,
        expectedBranch,
        actualBranch,
        ids,
      })).rejects.toMatchObject({
        code: "workspace_validation_failed",
        resultJson: {
          workspaceValidation: expect.objectContaining({
            reason: "git_worktree_repair_busy",
            cleanliness: "dirty",
            safeRepair: expect.objectContaining({
              attempted: true,
              succeeded: false,
              blockedOnlyByRepairBusy: true,
              reason: expect.stringContaining("index contention"),
            }),
          }),
        },
      });
    } finally {
      await fs.rm(lockPath, { force: true });
    }
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);

    const restored = await restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids });
    expect(restored?.branchName).toBe(expectedBranch);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
  }, 20_000);

  // The persisted worktree's HEAD is contained in its recorded branch, so the
  // clean switch is safe. A held index.lock makes `git checkout` fail once:
  // that is a git failure, retryable, and not a re-pointed branch. An
  // untracked file makes the switch unsafe until it is removed: that refusal
  // waits for a repair. In both cases the next attempt switches.
  it.each([
    ["a held index.lock fails the checkout", "index_lock", "git_worktree_recorded_branch_switch_failed"],
    ["an untracked file makes the worktree unclean", "untracked_file", "git_worktree_recorded_branch_repointed"],
  ] as const)("refuses the switch to the recorded branch once when %s, and switches on retry", async (
    _label,
    condition,
    reason,
  ) => {
    const recordedBranch = "PAP-461-delivery";
    const creationBranch = "PAP-461-long-card-slug-branch";
    const repoRoot = await createTempRepo();
    await runGit(repoRoot, ["checkout", "-q", "-b", recordedBranch]);
    await fs.writeFile(path.join(repoRoot, "delivery.txt"), "delivery\n", "utf8");
    await runGit(repoRoot, ["add", "delivery.txt"]);
    await runGit(repoRoot, ["commit", "-q", "-m", "Delivery branch work"]);
    await runGit(repoRoot, ["checkout", "-q", "main"]);
    const recordedTip = await readGit(repoRoot, ["rev-parse", recordedBranch]);
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", creationBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["worktree", "add", "-q", "-b", creationBranch, worktreePath, "main"]);
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch: recordedBranch,
      actualBranch: creationBranch,
      sourceIdentifier: "PAP-461",
      claimant: "none",
    });
    const restore = () => ensurePersistedExecutionWorkspaceAvailable({
      db,
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: ids.projectId,
        workspaceId: ids.projectWorkspaceId,
        repoUrl: null,
        repoRef: "main",
      },
      workspace: {
        id: ids.sourceWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: ids.projectId,
        projectWorkspaceId: ids.projectWorkspaceId,
        repoUrl: null,
        baseRef: "main",
        branchName: recordedBranch,
        metadata: { createdByRuntime: false, gitBranchOwnershipVersion: 1 },
      },
      issue: { id: ids.sourceIssueId, identifier: ids.sourceIdentifier, title: "Switch to the delivery branch" },
      agent: { id: ids.agentId, name: "Codex Coder", companyId: ids.companyId },
      heartbeatRunId: ids.runId,
    });
    const conditionPath = condition === "index_lock"
      ? await readGit(worktreePath, ["rev-parse", "--git-path", "index.lock"])
      : path.join(worktreePath, "scratch.txt");
    await fs.writeFile(conditionPath, "held\n", "utf8");
    try {
      await expect(restore()).rejects.toMatchObject({
        code: "workspace_validation_failed",
        message: condition === "index_lock"
          ? expect.stringContaining("Recovery retries the switch")
          : expect.stringContaining("the worktree has uncommitted changes"),
        resultJson: {
          workspaceValidation: expect.objectContaining({ reason, reasonCode: "branch_mismatch" }),
        },
      });
    } finally {
      await fs.rm(conditionPath, { force: true });
    }
    expect(await readGit(worktreePath, ["branch", "--show-current"])).toBe(creationBranch);

    const restored = await restore();
    expect(restored?.branchName).toBe(recordedBranch);
    expect(await readGit(worktreePath, ["branch", "--show-current"])).toBe(recordedBranch);
    expect(await readGit(repoRoot, ["rev-parse", recordedBranch])).toBe(recordedTip);
  }, 20_000);

  // The safe repair of a clean worktree on a live named branch is blocked only
  // by another workspace's active run on that branch. The evidence says so
  // (`blockedOnlyByLiveContention`), the refusal is retryable, and once the
  // claimant's run ends the next attempt restores the recorded branch.
  it("flags a repair blocked only by an active claimant as live contention, and repairs once the claimant run ends", async () => {
    const expectedBranch = "PAP-462-recorded";
    const actualBranch = "PAP-462-live";
    const repoRoot = await createTempRepo();
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", expectedBranch]);
    await runGit(repoRoot, ["worktree", "add", "-q", "-b", actualBranch, worktreePath, expectedBranch]);
    await fs.writeFile(path.join(worktreePath, "live.txt"), "live branch work\n", "utf8");
    await runGit(worktreePath, ["add", "live.txt"]);
    await runGit(worktreePath, ["commit", "-q", "-m", "Live branch work"]);
    // Diverge the recorded branch, so the repair restores it over the live
    // named branch rather than adopting the live branch as forward.
    await runGit(repoRoot, ["checkout", "-q", expectedBranch]);
    await fs.writeFile(path.join(repoRoot, "recorded.txt"), "recorded branch work\n", "utf8");
    await runGit(repoRoot, ["add", "recorded.txt"]);
    await runGit(repoRoot, ["commit", "-q", "-m", "Recorded branch work"]);
    await runGit(repoRoot, ["checkout", "-q", "main"]);
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-462",
      claimant: "active",
    });

    await expect(restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_live_contention",
          cleanliness: "clean",
          safeRepair: expect.objectContaining({ eligible: false, blockedOnlyByLiveContention: true }),
        }),
      },
    });
    expect(await readGit(worktreePath, ["branch", "--show-current"])).toBe(actualBranch);

    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, ids.claimant!.runId!));
    const restored = await restoreDirtyQuarantine({ repoRoot, worktreePath, expectedBranch, actualBranch, ids });
    expect(restored?.branchName).toBe(expectedBranch);
  }, 20_000);

  it("falls back to validation failure when git reports index-lock contention during quarantine", async () => {
    const expectedBranch = "PAP-459-recorded";
    const actualBranch = "PAP-459-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-459",
      claimant: "none",
    });
    const lockPath = await readGit(worktreePath, ["rev-parse", "--git-path", "index.lock"]);
    await fs.writeFile(lockPath, "locked\n", "utf8");
    try {
      await expect(restoreDirtyQuarantine({
        repoRoot,
        worktreePath,
        expectedBranch,
        actualBranch,
        ids,
      })).rejects.toMatchObject({
        code: "workspace_validation_failed",
        resultJson: {
          workspaceValidation: expect.objectContaining({
            cleanliness: "dirty",
            safeRepair: expect.objectContaining({
              attempted: true,
              succeeded: false,
              reason: expect.stringContaining("index contention"),
            }),
          }),
        },
      });
    } finally {
      await fs.rm(lockPath, { force: true });
    }
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
  }, 20_000);

  it("best-effort restores the recorded branch when the rescue commit fails", async () => {
    const expectedBranch = "PAP-460-recorded";
    const actualBranch = "PAP-460-live";
    const { repoRoot, worktreePath } = await createDirtyMismatchRepo({ expectedBranch, actualBranch });
    const ids = await seedDirtyQuarantineRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-460",
      claimant: "none",
    });
    const commonDirRaw = await readGit(worktreePath, ["rev-parse", "--git-common-dir"]);
    const commonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(worktreePath, commonDirRaw);
    const hookPath = path.join(commonDir, "hooks", "commit-msg");
    await fs.mkdir(path.dirname(hookPath), { recursive: true });
    await fs.writeFile(hookPath, "#!/bin/sh\necho rescue commit blocked >&2\nexit 1\n", { mode: 0o755 });

    await expect(restoreDirtyQuarantine({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      ids,
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          safeRepair: expect.objectContaining({
            attempted: true,
            succeeded: false,
            reason: expect.stringContaining("rescue commit blocked"),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBe("");
  }, 20_000);
});

describeEmbeddedPostgres("workspace sibling-branch safe restore (SUP-14781)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-workspace-sibling-restore-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(workspaceRuntimeServices);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  async function createCleanDivergedRepo(input: {
    expectedBranch: string;
    actualBranch: string;
  }) {
    const repoRoot = await createTempRepo();
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", input.expectedBranch);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    const baseSha = await readGit(repoRoot, ["rev-parse", "HEAD"]);
    await runGit(repoRoot, ["commit", "--allow-empty", "-m", "recorded tip"]);
    await runGit(repoRoot, ["branch", input.expectedBranch]);
    await runGit(repoRoot, ["reset", "--hard", baseSha]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, input.expectedBranch]);
    await runGit(worktreePath, ["checkout", "-b", input.actualBranch, baseSha]);
    await runGit(worktreePath, ["commit", "--allow-empty", "-m", "live sibling commit"]);
    const actualBranchHead = await readGit(worktreePath, ["rev-parse", input.actualBranch]);
    return { repoRoot, worktreePath, baseSha, actualBranchHead };
  }

  async function seedSiblingRestoreRecords(input: {
    repoRoot: string;
    worktreePath: string;
    expectedBranch: string;
    actualBranch: string;
    sourceIdentifier?: string;
    claimant?: "idle" | "active" | "none";
    extraClaimants?: Array<{
      kind: "idle" | "active";
      lastUsedOffsetMs: number;
      identifier?: string;
    }>;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const sourceIssueId = randomUUID();
    const sourceWorkspaceId = randomUUID();
    const runId = randomUUID();
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `Q${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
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
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paperclip App",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: input.repoRoot,
      isPrimary: true,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      startedAt: now,
      updatedAt: now,
    });
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Dispatch onto the shared worktree",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      identifier: input.sourceIdentifier ?? "PAP-9901",
    });
    await db.insert(executionWorkspaces).values({
      id: sourceWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId,
      mode: "shared_workspace",
      strategyType: "git_worktree",
      name: input.expectedBranch,
      status: "active",
      cwd: input.worktreePath,
      providerRef: input.worktreePath,
      baseRef: "HEAD",
      branchName: input.expectedBranch,
      providerType: "git_worktree",
      lastUsedAt: now,
      updatedAt: now,
    });
    await db
      .update(issues)
      .set({ executionWorkspaceId: sourceWorkspaceId, executionRunId: runId, updatedAt: now })
      .where(eq(issues.id, sourceIssueId));

    let claimant:
      | {
        issueId: string;
        workspaceId: string;
        runId: string | null;
        identifier: string;
      }
      | null = null;
    if (input.claimant && input.claimant !== "none") {
      const claimantIssueId = randomUUID();
      const claimantWorkspaceId = randomUUID();
      const claimantRunId = input.claimant === "active" ? randomUUID() : null;
      const claimantIdentifier = "PAP-9990";
      await db.insert(issues).values({
        id: claimantIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Live branch claimant",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        identifier: claimantIdentifier,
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
      await db.insert(executionWorkspaces).values({
        id: claimantWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        sourceIssueId: claimantIssueId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: input.actualBranch,
        status: "active",
        cwd: path.join(input.repoRoot, ".paperclip", "claimants", claimantWorkspaceId),
        providerRef: path.join(input.repoRoot, ".paperclip", "claimants", claimantWorkspaceId),
        baseRef: "HEAD",
        branchName: input.actualBranch,
        providerType: "git_worktree",
        lastUsedAt: new Date(now.getTime() + 1_000),
        updatedAt: new Date(now.getTime() + 1_000),
      });
      await db
        .update(issues)
        .set({
          executionWorkspaceId: claimantWorkspaceId,
          executionRunId: claimantRunId,
          updatedAt: now,
        })
        .where(eq(issues.id, claimantIssueId));
      claimant = {
        issueId: claimantIssueId,
        workspaceId: claimantWorkspaceId,
        runId: claimantRunId,
        identifier: claimantIdentifier,
      };
    }

    const extraClaimants: Array<{
      issueId: string;
      workspaceId: string;
      runId: string | null;
      identifier: string;
    }> = [];
    for (const extra of input.extraClaimants ?? []) {
      const extraIssueId = randomUUID();
      const extraWorkspaceId = randomUUID();
      const extraRunId = extra.kind === "active" ? randomUUID() : null;
      const extraIdentifier = extra.identifier ?? "PAP-9991";
      await db.insert(issues).values({
        id: extraIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Extra branch claimant",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        identifier: extraIdentifier,
      });
      if (extraRunId) {
        await db.insert(heartbeatRuns).values({
          id: extraRunId,
          companyId,
          agentId,
          invocationSource: "manual",
          status: "running",
          startedAt: now,
          updatedAt: now,
        });
      }
      await db.insert(executionWorkspaces).values({
        id: extraWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        sourceIssueId: extraIssueId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: input.actualBranch,
        status: "active",
        cwd: path.join(input.repoRoot, ".paperclip", "claimants", extraWorkspaceId),
        providerRef: path.join(input.repoRoot, ".paperclip", "claimants", extraWorkspaceId),
        baseRef: "HEAD",
        branchName: input.actualBranch,
        providerType: "git_worktree",
        lastUsedAt: new Date(now.getTime() + extra.lastUsedOffsetMs),
        updatedAt: new Date(now.getTime() + extra.lastUsedOffsetMs),
      });
      await db
        .update(issues)
        .set({
          executionWorkspaceId: extraWorkspaceId,
          executionRunId: extraRunId,
          updatedAt: now,
        })
        .where(eq(issues.id, extraIssueId));
      extraClaimants.push({
        issueId: extraIssueId,
        workspaceId: extraWorkspaceId,
        runId: extraRunId,
        identifier: extraIdentifier,
      });
    }

    return {
      companyId,
      agentId,
      projectId,
      projectWorkspaceId,
      sourceIssueId,
      sourceWorkspaceId,
      runId,
      claimant,
      extraClaimants,
      sourceIdentifier: input.sourceIdentifier ?? "PAP-9901",
    };
  }

  async function dispatchSiblingRestore(input: {
    repoRoot: string;
    worktreePath: string;
    expectedBranch: string;
    ids: Awaited<ReturnType<typeof seedSiblingRestoreRecords>>;
  }) {
    return ensurePersistedExecutionWorkspaceAvailable({
      db,
      base: {
        baseCwd: input.repoRoot,
        source: "project_primary",
        projectId: input.ids.projectId,
        workspaceId: input.ids.projectWorkspaceId,
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        id: input.ids.sourceWorkspaceId,
        mode: "shared_workspace",
        strategyType: "git_worktree",
        cwd: input.worktreePath,
        providerRef: input.worktreePath,
        projectId: input.ids.projectId,
        projectWorkspaceId: input.ids.projectWorkspaceId,
        repoUrl: null,
        baseRef: "HEAD",
        branchName: input.expectedBranch,
        metadata: RUNTIME_OWNED_GIT_BRANCH_METADATA,
      },
      issue: {
        id: input.ids.sourceIssueId,
        identifier: input.ids.sourceIdentifier,
        title: "Dispatch onto the shared worktree",
      },
      agent: {
        id: input.ids.agentId,
        name: "Codex Coder",
        companyId: input.ids.companyId,
      },
      heartbeatRunId: input.ids.runId,
      enableWorkspaceBranchReconcileForward: true,
      enableWorkspaceDirtyQuarantineRepair: false,
    });
  }

  it("restores the recorded branch when only a stale claimant (no active run) still records the live sibling branch", async () => {
    const expectedBranch = "PAP-9901-recorded";
    const actualBranch = "PAP-9901-live";
    const { repoRoot, worktreePath, actualBranchHead } = await createCleanDivergedRepo({ expectedBranch, actualBranch });
    const ids = await seedSiblingRestoreRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-9901",
      claimant: "idle",
    });

    const restored = await dispatchSiblingRestore({ repoRoot, worktreePath, expectedBranch, ids });

    expect(restored).not.toBeNull();
    expect(restored!.branchName).toBe(expectedBranch);
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(expectedBranch);
    const worktreeList = await readGit(repoRoot, ["worktree", "list", "--porcelain"]);
    expect(worktreeList).toContain(`branch refs/heads/${expectedBranch}`);
    await expect(readGit(repoRoot, ["rev-parse", actualBranch])).resolves.toBe(actualBranchHead);
  }, 20_000);

  it("still refuses the recorded branch restore when a live run holds the sibling branch", async () => {
    const expectedBranch = "PAP-9902-recorded";
    const actualBranch = "PAP-9902-live";
    const { repoRoot, worktreePath } = await createCleanDivergedRepo({ expectedBranch, actualBranch });
    const ids = await seedSiblingRestoreRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-9902",
      claimant: "active",
    });

    await expect(dispatchSiblingRestore({ repoRoot, worktreePath, expectedBranch, ids })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          cleanliness: "clean",
          contention: expect.objectContaining({
            claimedByWorkspaceId: ids.claimant!.workspaceId,
            claimedByIssueIdentifier: ids.claimant!.identifier,
            activeRun: expect.objectContaining({ status: "running" }),
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            succeeded: false,
            reason: expect.stringContaining("with active run"),
          }),
        }),
      },
    });
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
  }, 20_000);

  it("still fails closed when a stale claimant sorts ahead of a live claimant on the sibling branch", async () => {
    const expectedBranch = "PAP-9903-recorded";
    const actualBranch = "PAP-9903-live";
    const { repoRoot, worktreePath } = await createCleanDivergedRepo({ expectedBranch, actualBranch });
    const ids = await seedSiblingRestoreRecords({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      sourceIdentifier: "PAP-9903",
      claimant: "none",
      extraClaimants: [
        // Stale claimant: lastUsedAt +2000ms, so under `lastUsedAt desc` it sorts AHEAD of the
        // live claimant (+1000ms). Its dispatch already finished, so it has no active run.
        // First-match-only contention would return this row and mask the live one (fail-open).
        { kind: "idle", lastUsedOffsetMs: 2_000, identifier: "PAP-9991" },
        { kind: "active", lastUsedOffsetMs: 1_000, identifier: "PAP-9992" },
      ],
    });

    const liveClaimant = ids.extraClaimants[1]!;
    const staleClaimant = ids.extraClaimants[0]!;

    await expect(dispatchSiblingRestore({ repoRoot, worktreePath, expectedBranch, ids })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          cleanliness: "clean",
          contention: expect.objectContaining({
            claimedByWorkspaceId: liveClaimant.workspaceId,
            claimedByIssueIdentifier: liveClaimant.identifier,
            activeRun: expect.objectContaining({ status: "running" }),
          }),
          safeRepair: expect.objectContaining({
            eligible: false,
            succeeded: false,
            reason: expect.stringContaining("with active run"),
          }),
        }),
      },
    });
    // The worktree must remain parked on the live sibling branch — the stale row that sorts
    // first must not let the recorded branch yank it out from under the live run.
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe(actualBranch);
    expect(staleClaimant.workspaceId).not.toBe(liveClaimant.workspaceId);
  }, 20_000);
});

describeRuntimeControl("workspace runtime service control persistence", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalRuntimeControlDatabaseUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-workspace-runtime-control-");
    db = createDb(externalRuntimeControlDatabaseUrl ?? tempDb!.connectionString,
      externalRuntimeControlDatabaseUrl ? { maxConnections: 4 } : undefined);
  }, 20_000);

  afterAll(async () => {
    if (externalRuntimeControlDatabaseUrl) await closeRegisteredClients(externalRuntimeControlDatabaseUrl, { scope: "database" });
    await tempDb?.cleanup();
  });

  afterEach(async () => {
    // Terminate the real child processes this block starts and persist their
    // stopped rows before the row deletes below. A left-over child exits later
    // and its detached exit handler then writes a workspace_runtime_services row
    // that references the deleted project, which raises an unhandled foreign-key
    // error in the next test.
    await resetRuntimeServicesForTests({ terminateProcesses: true });
    // Delete in one transaction that first locks workspace_runtime_services, so
    // an unawaited child `exit` persist cannot re-insert a row between the
    // runtime-service delete and the company delete (see the startup
    // reconciliation afterEach below).
    await db.transaction(async (tx) => {
      await tx.execute(sql`lock table workspace_runtime_services in exclusive mode`);
      // Service control writes activity_log rows. Delete them before the company
      // delete so a lingering foreign-key row cannot block the company delete and
      // leak rows into the next test.
      await tx.delete(activityLog);
      await tx.delete(workspaceRuntimeServices);
      await tx.delete(executionWorkspaces);
      await tx.delete(projectWorkspaces);
      await tx.delete(issues);
      await tx.delete(projects);
      await tx.delete(agents);
      await tx.delete(companies);
    });
  });

  it("persists provisioning before starting and excludes provision time from readiness timeout", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-slow-control-"));
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-control-home-"));
    const previousPaperclipHome = process.env.PAPERCLIP_HOME;
    const previousPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `runtime-control-${randomUUID()}`;

    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const provisionMarkerPath = path.join(workspaceRoot, "runtime-provisioning.marker");
    const markerPath = path.join(workspaceRoot, "runtime-spawned.marker");
    const provisionScript = [
      `require("node:fs").writeFileSync(${JSON.stringify(provisionMarkerPath)}, "provisioning");`,
      "setTimeout(() => {}, 1200);",
    ].join(" ");
    const runtimeProvisionCommand =
      `${JSON.stringify(process.execPath)} -e ${JSON.stringify(provisionScript)}`;
    const serverScript = [
      `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "spawned");`,
      "setTimeout(() => {",
      "  require(\"node:http\")",
      "    .createServer((_req, res) => { res.end(\"ok\"); })",
      "    .listen(Number(process.env.PORT), \"127.0.0.1\");",
      "}, 100);",
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(serverScript)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime control",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      cwd: workspaceRoot,
      isPrimary: true,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      status: "in_progress",
      priority: "high",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Runtime control workspace",
      status: "active",
      providerType: "git_worktree",
      cwd: workspaceRoot,
      providerRef: workspaceRoot,
      branchName: "feature/runtime-control",
      baseRef: "main",
    });

    const waitForMarker = async (filePath: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (existsSync(filePath)) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("Timed out waiting for runtime service process marker");
    };
    const waitForPersistedStatus = async (status: string, requireProviderRef = false) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const row = await db
          .select()
          .from(workspaceRuntimeServices)
          .where(eq(workspaceRuntimeServices.executionWorkspaceId, executionWorkspaceId))
          .then((rows) => rows[0] ?? null);
        // The provisional starting row is durable before spawn; the child can
        // write its marker before the subsequent PID update reaches the DB.
        if (row?.status === status && (!requireProviderRef || /^\d+$/.test(row.providerRef ?? ""))) return row;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for persisted runtime service status ${status}`);
    };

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
        baseCwd: workspaceRoot,
        source: "task_session",
        projectId,
        workspaceId: projectWorkspaceId,
        repoUrl: null,
        repoRef: "main",
        strategy: "git_worktree",
        cwd: workspaceRoot,
        branchName: "feature/runtime-control",
        branchCreatedByRuntime: false,
        worktreePath: workspaceRoot,
        warnings: [],
        created: false,
      },
      executionWorkspaceId,
      config: {
        runtimeProvisionCommand,
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command,
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              port: { type: "auto", envKey: "PORT" },
              expose: { urlTemplate: "http://127.0.0.1:{{port}}" },
              readiness: { type: "http", intervalMs: 50, timeoutSec: 1 },
              stopPolicy: { type: "manual" },
            },
          ],
        },
      },
      adapterEnv: {},
    });
    startPromise.catch(() => undefined);

    try {
      await waitForMarker(provisionMarkerPath);
      const provisioningRow = await waitForPersistedStatus("provisioning");
      expect(provisioningRow).toMatchObject({
        executionWorkspaceId,
        serviceName: "web",
        status: "provisioning",
        healthStatus: "unknown",
        providerRef: null,
      });
      expect(existsSync(markerPath)).toBe(false);

      await waitForMarker(markerPath);
      // Readiness begins before the PID-bearing transaction commits. Keep the
      // listener independent of DB reads and verify the completed records.
      const services = await startPromise;
      expect(services).toHaveLength(1);
      expect(services[0]).toMatchObject({
        id: provisioningRow.id,
        companyId,
        projectId,
        projectWorkspaceId,
        executionWorkspaceId,
        issueId,
        serviceName: "web",
        status: "running",
        healthStatus: "healthy",
      });
      expect(services[0]!.providerRef).toMatch(/^\d+$/);
      expect(services[0]!.port).toEqual(expect.any(Number));

      const runningRow = await waitForPersistedStatus("running");
      expect(runningRow).toMatchObject({
        id: provisioningRow.id,
        companyId,
        projectId,
        projectWorkspaceId,
        executionWorkspaceId,
        issueId,
        serviceName: "web",
        status: "running",
        healthStatus: "healthy",
        providerRef: services[0]!.providerRef,
        port: services[0]!.port,
      });
      await expect(fetch(services[0]!.url!)).resolves.toMatchObject({ ok: true });
      const runtimeProvisionOperations = await db
        .select()
        .from(workspaceOperations)
        .where(eq(workspaceOperations.executionWorkspaceId, executionWorkspaceId));
      expect(runtimeProvisionOperations).toEqual([
        expect.objectContaining({
          phase: "workspace_runtime_provision",
          status: "succeeded",
          command: runtimeProvisionCommand,
        }),
      ]);
    } finally {
      await startPromise.catch(() => undefined);
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId,
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(paperclipHome, { recursive: true, force: true });
      if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousPaperclipHome;
      if (previousPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
      else process.env.PAPERCLIP_INSTANCE_ID = previousPaperclipInstanceId;
    }
  }, 15_000);

  async function createRuntimeFixture(input?: {
    companyId?: string;
    workspaceModes?: Array<"isolated_workspace" | "shared_workspace">;
  }) {
    const companyId = input?.companyId ?? randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const baseRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-port-fixture-"));
    const workspaceModes = input?.workspaceModes ?? ["isolated_workspace"];
    const workspaceRows = await Promise.all(workspaceModes.map(async (mode, index) => {
      const cwd = await fs.mkdtemp(path.join(baseRoot, `workspace-${index}-`));
      return {
        id: randomUUID(),
        cwd,
        mode,
      };
    }));

    await db.insert(companies).values({
      id: companyId,
      name: `Runtime ports ${companyId.slice(0, 8)}`,
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 7).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Runtime Port Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime port allocation",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      cwd: baseRoot,
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values(workspaceRows.map((workspace, index) => ({
      id: workspace.id,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: workspace.mode,
      strategyType: workspace.mode === "isolated_workspace" ? "git_worktree" : "project_primary",
      name: `Runtime workspace ${index + 1}`,
      status: "active",
      providerType: "local_fs",
      cwd: workspace.cwd,
      providerRef: workspace.cwd,
    })));

    const realizedWorkspace = (workspace: typeof workspaceRows[number]): RealizedExecutionWorkspace => ({
      baseCwd: baseRoot,
      source: "task_session",
      projectId,
      workspaceId: projectWorkspaceId,
      repoUrl: null,
      repoRef: "HEAD",
      strategy: workspace.mode === "isolated_workspace" ? "git_worktree" : "project_primary",
      cwd: workspace.cwd,
      branchName: null,
      branchCreatedByRuntime: false,
      worktreePath: workspace.mode === "isolated_workspace" ? workspace.cwd : null,
      warnings: [],
      created: false,
    });

    return {
      companyId,
      agentId,
      projectId,
      projectWorkspaceId,
      workspaces: workspaceRows,
      actor: { id: agentId, name: "Runtime Port Agent", companyId },
      realizedWorkspace,
      cleanup: async () => await fs.rm(baseRoot, { recursive: true, force: true }),
    };
  }

  function fixedPortRuntimeConfig(port: number, command?: string) {
    const serverCommand = command ?? [
      JSON.stringify(process.execPath),
      "-e",
      JSON.stringify(
        "require('node:http').createServer((_req,res)=>res.end('ok')).listen(Number(process.env.PORT),'127.0.0.1')",
      ),
    ].join(" ");
    return {
      workspaceRuntime: {
        services: [{
          name: "web",
          command: serverCommand,
          port: { type: "fixed", value: port, envKey: "PORT" },
          readiness: {
            type: "http",
            urlTemplate: "http://127.0.0.1:{{port}}",
            timeoutSec: 5,
            intervalMs: 25,
          },
          expose: { type: "url", urlTemplate: "http://127.0.0.1:{{port}}" },
          lifecycle: "shared",
          reuseScope: "execution_workspace",
          stopPolicy: { type: "manual" },
        }],
      },
    };
  }

  async function createRuntimeHome() {
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-port-home-"));
    const previousPaperclipHome = process.env.PAPERCLIP_HOME;
    const previousPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `runtime-ports-${randomUUID()}`;
    return async () => {
      if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousPaperclipHome;
      if (previousPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
      else process.env.PAPERCLIP_INSTANCE_ID = previousPaperclipInstanceId;
      await fs.rm(paperclipHome, { recursive: true, force: true });
    };
  }

  async function isLoopbackPortFree(port: number) {
    const probe = net.createServer();
    return await new Promise<boolean>((resolve) => {
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => {
        probe.close(() => resolve(true));
      });
    });
  }

  function httpsRuntimeConfig(command: string) {
    return {
      workspaceRuntime: {
        services: [{
          name: "paperclip-dev",
          command,
          env: { PAPERCLIP_PUBLIC_URL: "http://127.0.0.1:3100" },
          port: { type: "fixed", value: 45_439, envKey: "PORT" },
          readiness: {
            type: "http",
            urlTemplate: "http://127.0.0.1:{{port}}",
            timeoutSec: 5,
            intervalMs: 25,
          },
          expose: {
            type: "tailscale_https",
            hostname: "auto",
            publicPort: "same",
            includePaperclipViteHmr: true,
            failurePolicy: "fail_closed",
          },
          lifecycle: "shared",
          reuseScope: "execution_workspace",
          stopPolicy: { type: "manual" },
        }],
      },
    };
  }

  it("waits for every managed process-tree listener before requesting HTTPS exposure", async () => {
    const fixture = await createRuntimeFixture();
    const cleanupRuntimeHome = await createRuntimeHome();
    const workspace = fixture.workspaces[0]!;
    const delayedHmrScript = [
      "const http=require('node:http');",
      "const port=Number(process.env.PORT);",
      "http.createServer((req,res)=>{if(req.url==='/api/health'){res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok'}));return;}res.end('ok')}).listen(port,'127.0.0.1');",
      "setTimeout(()=>http.createServer((_req,res)=>res.end('hmr')).listen(port+10000,'127.0.0.1'),750);",
      "setInterval(()=>{},1000);",
    ].join("");
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(delayedHmrScript)}`;
    let reservedListeners: Array<{ purpose: "app" | "vite_hmr"; port: number }> = [];
    let exposeCalls = 0;
    const broker = {
      async reserve(_runtimeId: string, listeners: Array<{ purpose: "app" | "vite_hmr"; port: number }>) {
        reservedListeners = listeners.map((listener) => ({ ...listener }));
        return {
          handle: "managed-listener-handle-1234",
          reservedPorts: listeners.map((listener) => listener.port),
        };
      },
      async expose(_runtimeId: string, handle: string) {
        exposeCalls += 1;
        const owners = await Promise.all(
          reservedListeners.map((listener) => readLocalServicePortOwner(listener.port)),
        );
        if (owners.some((owner) => owner === null)) {
          throw new Error("listener_ownership_mismatch");
        }
        return {
          handle,
          publicPorts: reservedListeners.map((listener) => listener.port),
        };
      },
      async remove() {
        return { removedPorts: reservedListeners.map((listener) => listener.port) };
      },
      async list() {
        return [];
      },
    };
    setWorkspaceRuntimeExposureDepsForTests({
      broker,
      isPortAvailable: isLoopbackPortFree,
      isBrokerAvailable: async () => true,
      resolveHostname: async () => "runner.tail123.ts.net",
      probeHealth: async () => true,
      now: () => new Date().toISOString(),
    });

    try {
      const started = (await startRuntimeServicesForWorkspaceControl({
        db,
        actor: fixture.actor,
        issue: null,
        workspace: fixture.realizedWorkspace(workspace),
        executionWorkspaceId: workspace.id,
        config: httpsRuntimeConfig(command),
        adapterEnv: {},
      }))[0]!;

      expect(exposeCalls).toBe(1);
      expect(reservedListeners.map((listener) => listener.port)).toEqual([
        started.port,
        deriveViteHmrPort(started.port!),
      ]);
      expect(started).toMatchObject({
        status: "running",
        healthStatus: "healthy",
        url: `https://runner.tail123.ts.net:${started.port}`,
        exposure: { state: "ready" },
      });
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId: workspace.id,
        workspaceCwd: workspace.cwd,
      }).catch(() => undefined);
      await resetRuntimeServicesForTests({ terminateProcesses: true });
      await cleanupRuntimeHome();
      await fixture.cleanup();
    }
  }, 15_000);

  it("rejects a foreign listener that races onto a reserved HTTPS companion port", async () => {
    const fixture = await createRuntimeFixture();
    const cleanupRuntimeHome = await createRuntimeHome();
    const workspace = fixture.workspaces[0]!;
    const appOnlyScript = [
      "const http=require('node:http');",
      "http.createServer((_req,res)=>res.end('ok')).listen(Number(process.env.PORT),'127.0.0.1');",
      "setInterval(()=>{},1000);",
    ].join("");
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(appOnlyScript)}`;
    let foreignHmr: net.Server | null = null;
    let exposeCalls = 0;
    let reservedPorts: number[] = [];
    const broker = {
      async reserve(_runtimeId: string, listeners: Array<{ purpose: "app" | "vite_hmr"; port: number }>) {
        reservedPorts = listeners.map((listener) => listener.port);
        const hmrPort = listeners.find((listener) => listener.purpose === "vite_hmr")!.port;
        foreignHmr = net.createServer((socket) => socket.destroy());
        await new Promise<void>((resolve, reject) => {
          foreignHmr!.once("error", reject);
          foreignHmr!.listen(hmrPort, "127.0.0.1", resolve);
        });
        return { handle: "foreign-listener-handle-1234", reservedPorts };
      },
      async expose(_runtimeId: string, handle: string) {
        exposeCalls += 1;
        return { handle, publicPorts: reservedPorts };
      },
      async remove() {
        return { removedPorts: reservedPorts };
      },
      async list() {
        return [];
      },
    };
    setWorkspaceRuntimeExposureDepsForTests({
      broker,
      isPortAvailable: isLoopbackPortFree,
      isBrokerAvailable: async () => true,
      resolveHostname: async () => "runner.tail123.ts.net",
      probeHealth: async () => true,
      now: () => new Date().toISOString(),
    });

    try {
      await expect(startRuntimeServicesForWorkspaceControl({
        db,
        actor: fixture.actor,
        issue: null,
        workspace: fixture.realizedWorkspace(workspace),
        executionWorkspaceId: workspace.id,
        config: httpsRuntimeConfig(command),
        adapterEnv: {},
      })).rejects.toThrow(/could not bind allocated port/);
      expect(exposeCalls).toBe(0);
    } finally {
      if (foreignHmr) {
        await new Promise<void>((resolve) => foreignHmr!.close(() => resolve()));
      }
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId: workspace.id,
        workspaceCwd: workspace.cwd,
      }).catch(() => undefined);
      await resetRuntimeServicesForTests({ terminateProcesses: true });
      await cleanupRuntimeHome();
      await fixture.cleanup();
    }
  }, 15_000);

  it("allocates distinct persisted ports for concurrent isolated siblings without stopping either service", async () => {
    const fixture = await createRuntimeFixture({
      workspaceModes: ["isolated_workspace", "isolated_workspace"],
    });
    const cleanupRuntimeHome = await createRuntimeHome();
    const basePort = await findFreePort();
    const config = fixedPortRuntimeConfig(basePort);
    const startedWorkspaceIds: string[] = [];

    try {
      const [first, second] = await Promise.all(fixture.workspaces.map(async (workspace) => {
        const result = await startRuntimeServicesForWorkspaceControl({
          db,
          actor: fixture.actor,
          issue: null,
          workspace: fixture.realizedWorkspace(workspace),
          executionWorkspaceId: workspace.id,
          config,
          adapterEnv: {},
        });
        startedWorkspaceIds.push(workspace.id);
        return result[0]!;
      }));

      // A free-port probe is not a reservation. Both siblings must own distinct
      // live ports in the allocator's bounded range even if the preferred port
      // becomes unavailable before allocation.
      const lowerPort = Math.min(first.port!, second.port!);
      const upperPort = Math.max(first.port!, second.port!);
      const maxAllocatablePort = basePort + WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS - 1;
      expect(first.port).not.toBe(second.port);
      expect(lowerPort).toBeGreaterThanOrEqual(basePort);
      expect(upperPort).toBeGreaterThan(basePort);
      expect(upperPort).toBeLessThanOrEqual(maxAllocatablePort);
      expect(first.url).toBe(`http://127.0.0.1:${first.port}`);
      expect(second.url).toBe(`http://127.0.0.1:${second.port}`);
      await expect(fetch(first.url!)).resolves.toMatchObject({ ok: true });
      await expect(fetch(second.url!)).resolves.toMatchObject({ ok: true });

      const persisted = await db
        .select()
        .from(workspaceRuntimeServices)
        .where(eq(workspaceRuntimeServices.companyId, fixture.companyId));
      expect(persisted).toEqual(expect.arrayContaining([
        expect.objectContaining({
          executionWorkspaceId: fixture.workspaces[0]!.id,
          port: first.port,
          url: first.url,
          status: "running",
        }),
        expect.objectContaining({
          executionWorkspaceId: fixture.workspaces[1]!.id,
          port: second.port,
          url: second.url,
          status: "running",
        }),
      ]));
    } finally {
      await Promise.all(startedWorkspaceIds.map(async (executionWorkspaceId) => {
        const workspace = fixture.workspaces.find((entry) => entry.id === executionWorkspaceId)!;
        await stopRuntimeServicesForExecutionWorkspace({
          db,
          executionWorkspaceId,
          workspaceCwd: workspace.cwd,
        }).catch(() => undefined);
      }));
      await cleanupRuntimeHome();
      await fixture.cleanup();
    }
  }, 20_000);

  it("commits fixed-port reservations across the configured database idle timeout", async () => {
    const fixture = await createRuntimeFixture();
    const readinessDb = createDb(externalRuntimeControlDatabaseUrl ?? tempDb!.connectionString, { idleTimeoutSeconds: 1, maxConnections: 1 });
    const [initialConnection] = await readinessDb.$client<{ pid: number }[]>`select pg_backend_pid() as pid`;
    const cleanupRuntimeHome = await createRuntimeHome();
    const workspace = fixture.workspaces[0]!;
    const basePort = await findFreePort();
    const spawnedMarkerPath = path.join(workspace.cwd, "slow-readiness-spawned.marker");
    const releaseMarkerPath = path.join(workspace.cwd, "slow-readiness-release.marker");
    const serverScript = [
      "const fs=require('node:fs');",
      "const http=require('node:http');",
      `const spawned=${JSON.stringify(spawnedMarkerPath)};`,
      `const release=${JSON.stringify(releaseMarkerPath)};`,
      "fs.writeFileSync(spawned,'spawned');",
      "const timer=setInterval(()=>{",
      "if(!fs.existsSync(release))return;",
      "clearInterval(timer);",
      "http.createServer((_req,res)=>res.end('ok')).listen(Number(process.env.PORT),'127.0.0.1');",
      "},25);",
      "setInterval(()=>{},1000);",
    ].join("");
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(serverScript)}`;
    const config = fixedPortRuntimeConfig(basePort, command);
    config.workspaceRuntime.services[0]!.readiness.timeoutSec = 70;
    let startPromise: ReturnType<typeof startRuntimeServicesForWorkspaceControl> | null = null;

    try {
      startPromise = startRuntimeServicesForWorkspaceControl({
        db: readinessDb,
        actor: fixture.actor,
        issue: null,
        workspace: fixture.realizedWorkspace(workspace),
        executionWorkspaceId: workspace.id,
        config,
        adapterEnv: {},
      });
      startPromise.catch(() => undefined);

      const markerDeadline = Date.now() + 5_000;
      while (!existsSync(spawnedMarkerPath) && Date.now() < markerDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(existsSync(spawnedMarkerPath)).toBe(true);

      const parentWrite = (async () => await db
        .update(executionWorkspaces)
        .set({ updatedAt: new Date() })
        .where(eq(executionWorkspaces.id, workspace.id)))();
      const parentWriteOutcome = await Promise.race([
        parentWrite.then(() => "committed" as const),
        new Promise<"locked">((resolve) => setTimeout(() => resolve("locked"), 2_000)),
      ]);
      expect(parentWriteOutcome).toBe("committed");

      const readinessWaitStartedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 1_250));
      expect(Date.now() - readinessWaitStartedAt).toBeGreaterThanOrEqual(1_000);
      const [reconnected] = await readinessDb.$client<{ pid: number }[]>`select pg_backend_pid() as pid`;
      expect(reconnected!.pid).not.toBe(initialConnection!.pid);

      await fs.writeFile(releaseMarkerPath, "release");
      const started = (await startPromise)[0]!;
      await parentWrite;

      expect(started).toMatchObject({
        port: basePort,
        url: `http://127.0.0.1:${basePort}`,
        status: "running",
        healthStatus: "healthy",
      });
      const persisted = await db
        .select()
        .from(workspaceRuntimeServices)
        .where(eq(workspaceRuntimeServices.executionWorkspaceId, workspace.id))
        .then((rows) => rows[0] ?? null);
      expect(persisted).toMatchObject({
        port: basePort,
        url: `http://127.0.0.1:${basePort}`,
        status: "running",
      });
    } finally {
      await fs.writeFile(releaseMarkerPath, "release").catch(() => undefined);
      await startPromise?.catch(() => undefined);
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId: workspace.id,
        workspaceCwd: workspace.cwd,
      }).catch(() => undefined);
      await cleanupRuntimeHome();
      await fixture.cleanup();
      await readinessDb.$client.end({ timeout: 1 });
    }
  }, 80_000);

  it("reuses a stopped isolated workspace's actual port when it is free", async () => {
    const fixture = await createRuntimeFixture();
    const cleanupRuntimeHome = await createRuntimeHome();
    const workspace = fixture.workspaces[0]!;
    const config = fixedPortRuntimeConfig(await findFreePort());

    try {
      const first = (await startRuntimeServicesForWorkspaceControl({
        db,
        actor: fixture.actor,
        issue: null,
        workspace: fixture.realizedWorkspace(workspace),
        executionWorkspaceId: workspace.id,
        config,
        adapterEnv: {},
      }))[0]!;
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId: workspace.id,
        workspaceCwd: workspace.cwd,
      });

      const restarted = (await startRuntimeServicesForWorkspaceControl({
        db,
        actor: fixture.actor,
        issue: null,
        workspace: fixture.realizedWorkspace(workspace),
        executionWorkspaceId: workspace.id,
        config,
        adapterEnv: {},
      }))[0]!;

      expect(restarted.id).toBe(first.id);
      expect(restarted.port).toBe(first.port);
      expect(restarted.url).toBe(first.url);
      await expect(fetch(restarted.url!)).resolves.toMatchObject({ ok: true });
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId: workspace.id,
        workspaceCwd: workspace.cwd,
      }).catch(() => undefined);
      await cleanupRuntimeHome();
      await fixture.cleanup();
    }
  }, 20_000);

  it("retries a bind race on the next bounded port and persists the selected URL", async () => {
    const fixture = await createRuntimeFixture();
    const cleanupRuntimeHome = await createRuntimeHome();
    const workspace = fixture.workspaces[0]!;
    const basePort = await findFreePort();
    const markerPath = path.join(workspace.cwd, "bind-race.marker");
    const blockerPidPath = path.join(workspace.cwd, "bind-race.pid");
    const blockerReadyPath = path.join(workspace.cwd, "bind-race.ready");
    const blockerScript = [
      "const net=require('node:net');",
      "const port=Number(process.argv[1]);",
      "net.createServer((socket)=>socket.destroy()).listen(port,'127.0.0.1',",
      "()=>require('node:fs').writeFileSync(process.argv[2],'ready'));",
    ].join("");
    // The first start binds only after the blocker owns the port. A fixed delay
    // let a slow blocker start lose that race on a loaded runner, so the first
    // start bound the base port and the test saw no bind race at all.
    const raceScript = [
      "const fs=require('node:fs');",
      "const http=require('node:http');",
      "const {spawn}=require('node:child_process');",
      `const marker=${JSON.stringify(markerPath)};`,
      `const pidFile=${JSON.stringify(blockerPidPath)};`,
      `const readyFile=${JSON.stringify(blockerReadyPath)};`,
      `const blockerScript=${JSON.stringify(blockerScript)};`,
      "const port=Number(process.env.PORT);",
      "const start=()=>http.createServer((_req,res)=>res.end('ok')).listen(port,'127.0.0.1');",
      "const startWhenBlocked=()=>fs.existsSync(readyFile)?start():setTimeout(startWhenBlocked,10);",
      "if(!fs.existsSync(marker)){",
      "fs.writeFileSync(marker,String(port));",
      "const blocker=spawn(process.execPath,['-e',blockerScript,String(port),readyFile],{detached:true,stdio:'ignore'});",
      "fs.writeFileSync(pidFile,String(blocker.pid));blocker.unref();startWhenBlocked();",
      "}else{start();}",
      "setInterval(()=>{},1000);",
    ].join("");
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(raceScript)}`;

    try {
      const started = (await startRuntimeServicesForWorkspaceControl({
        db,
        actor: fixture.actor,
        issue: null,
        workspace: fixture.realizedWorkspace(workspace),
        executionWorkspaceId: workspace.id,
        config: fixedPortRuntimeConfig(basePort, command),
        adapterEnv: {},
      }))[0]!;

      expect(await fs.readFile(markerPath, "utf8")).toBe(String(basePort));
      expect(started.port).toBeGreaterThan(basePort);
      expect(started.url).toBe(`http://127.0.0.1:${started.port}`);
      await expect(fetch(started.url!)).resolves.toMatchObject({ ok: true });
      const persisted = await db
        .select()
        .from(workspaceRuntimeServices)
        .where(eq(workspaceRuntimeServices.executionWorkspaceId, workspace.id))
        .then((rows) => rows[0] ?? null);
      expect(persisted).toMatchObject({ port: started.port, url: started.url, status: "running" });
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId: workspace.id,
        workspaceCwd: workspace.cwd,
      }).catch(() => undefined);
      const blockerPid = Number.parseInt(await fs.readFile(blockerPidPath, "utf8").catch(() => ""), 10);
      if (Number.isInteger(blockerPid) && blockerPid > 0) {
        try {
          process.kill(blockerPid, "SIGTERM");
        } catch {
          // The bind-race process already exited.
        }
      }
      await cleanupRuntimeHome();
      await fixture.cleanup();
    }
  }, 20_000);

  // Exhaustion starts and stops all 32 candidates after ownership fails.
  // Give their real-process stability checks and verified cleanup bounded headroom.
  it("does not accept an occupied allocated port when listener ownership is unavailable", async () => {
    const fixture = await createRuntimeFixture();
    const cleanupRuntimeHome = await createRuntimeHome();
    const workspace = fixture.workspaces[0]!;
    // Hold every port in the bounded range except the preferred one. The child
    // binds the preferred port, its listener ownership cannot be attributed, and
    // the start must refuse it. The retry then finds the rest of the range taken
    // and returns the bounded conflict. One real child start proves the refusal;
    // refusing a fresh child on every port of the range costs one child start
    // per port and ran past the test timeout on a loaded CI runner.
    const reservation = await reserveContiguousPorts(WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS);
    const [baseReservation, ...otherReservations] = reservation.servers;
    await closeNetServer(baseReservation!);
    const basePort = reservation.basePort;
    const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-no-lsof-"));
    const fakeLsof = path.join(fakeBin, "lsof");
    const previousPath = process.env.PATH;
    await fs.writeFile(fakeLsof, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    process.env.PATH = `${fakeBin}${path.delimiter}${previousPath ?? ""}`;

    try {
      await expect(startRuntimeServicesForWorkspaceControl({
        db,
        actor: fixture.actor,
        issue: null,
        workspace: fixture.realizedWorkspace(workspace),
        executionWorkspaceId: workspace.id,
        config: fixedPortRuntimeConfig(basePort),
        adapterEnv: {},
      })).rejects.toMatchObject({
        status: 409,
        details: {
          code: "workspace_runtime_port_allocation_exhausted",
          port: basePort,
          attemptedPortCount: WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS,
        },
      });
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId: workspace.id,
        workspaceCwd: workspace.cwd,
      }).catch(() => undefined);
      await fs.rm(fakeBin, { recursive: true, force: true });
      await Promise.all(otherReservations.map((server) => closeNetServer(server).catch(() => undefined)));
      await cleanupRuntimeHome();
      await fixture.cleanup();
    }
  }, 60_000);

  it("returns a bounded structured conflict and exposes only same-company workspace references", async () => {
    const fixture = await createRuntimeFixture({
      workspaceModes: ["isolated_workspace", "isolated_workspace"],
    });
    const otherCompanyFixture = await createRuntimeFixture();
    const cleanupRuntimeHome = await createRuntimeHome();
    const reservation = await reserveContiguousPorts(WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS);
    const [baseReservation, ...otherReservations] = reservation.servers;
    await closeNetServer(baseReservation!);
    const firstWorkspace = fixture.workspaces[0]!;
    const secondWorkspace = fixture.workspaces[1]!;
    const otherCompanyWorkspace = otherCompanyFixture.workspaces[0]!;
    const config = fixedPortRuntimeConfig(reservation.basePort);

    try {
      const first = (await startRuntimeServicesForWorkspaceControl({
        db,
        actor: fixture.actor,
        issue: null,
        workspace: fixture.realizedWorkspace(firstWorkspace),
        executionWorkspaceId: firstWorkspace.id,
        config,
        adapterEnv: {},
      }))[0]!;
      expect(first.port).toBe(reservation.basePort);

      let sameCompanyError: unknown;
      try {
        await startRuntimeServicesForWorkspaceControl({
          db,
          actor: fixture.actor,
          issue: null,
          workspace: fixture.realizedWorkspace(secondWorkspace),
          executionWorkspaceId: secondWorkspace.id,
          config,
          adapterEnv: {},
        });
      } catch (error) {
        sameCompanyError = error;
      }
      expect(sameCompanyError).toMatchObject({
        status: 409,
        details: {
          code: "workspace_runtime_port_allocation_exhausted",
          port: reservation.basePort,
          attemptedPortCount: WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS,
          conflictingExecutionWorkspaceId: firstWorkspace.id,
          remediation: expect.any(String),
        },
      });
      expect(JSON.stringify(sameCompanyError)).not.toMatch(/(?:pid|cwd)/i);

      let otherCompanyError: unknown;
      try {
        await startRuntimeServicesForWorkspaceControl({
          db,
          actor: otherCompanyFixture.actor,
          issue: null,
          workspace: otherCompanyFixture.realizedWorkspace(otherCompanyWorkspace),
          executionWorkspaceId: otherCompanyWorkspace.id,
          config,
          adapterEnv: {},
        });
      } catch (error) {
        otherCompanyError = error;
      }
      expect(otherCompanyError).toMatchObject({
        status: 409,
        details: {
          code: "workspace_runtime_port_allocation_exhausted",
          port: reservation.basePort,
          attemptedPortCount: WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS,
        },
      });
      expect(otherCompanyError).not.toMatchObject({
        details: {
          conflictingExecutionWorkspaceId: firstWorkspace.id,
        },
      });
      expect(JSON.stringify(otherCompanyError)).not.toContain(firstWorkspace.id);
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId: firstWorkspace.id,
        workspaceCwd: firstWorkspace.cwd,
      }).catch(() => undefined);
      await Promise.all(otherReservations.map((server) => closeNetServer(server).catch(() => undefined)));
      await cleanupRuntimeHome();
      await fixture.cleanup();
      await otherCompanyFixture.cleanup();
    }
  }, 30_000);

  it("keeps fixed ports strict for shared persisted workspaces and identity-less starts", async () => {
    const fixture = await createRuntimeFixture({ workspaceModes: ["shared_workspace"] });
    const cleanupRuntimeHome = await createRuntimeHome();
    const workspace = fixture.workspaces[0]!;
    // Reserve the occupant port out of the ephemeral range: a stolen probe port
    // makes the occupant's own listen fail before the start under test runs.
    const occupantReservation = await reserveContiguousPorts(1);
    const occupiedPort = occupantReservation.basePort;
    const occupant = occupantReservation.servers[0]!;
    const config = fixedPortRuntimeConfig(occupiedPort);

    try {
      let sharedWorkspaceError: unknown;
      try {
        await startRuntimeServicesForWorkspaceControl({
          db,
          actor: fixture.actor,
          issue: null,
          workspace: fixture.realizedWorkspace(workspace),
          executionWorkspaceId: workspace.id,
          config,
          adapterEnv: {},
        });
      } catch (error) {
        sharedWorkspaceError = error;
      }
      expect(sharedWorkspaceError).toBeInstanceOf(Error);
      expect(sharedWorkspaceError).not.toMatchObject({ status: 409 });

      const identitylessCwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-identityless-"));
      try {
        await expect(startRuntimeServicesForWorkspaceControl({
          actor: { id: null, name: "Board", companyId: fixture.companyId },
          issue: null,
          workspace: buildWorkspace(identitylessCwd),
          config,
          adapterEnv: {},
        })).rejects.toBeInstanceOf(Error);
      } finally {
        await fs.rm(identitylessCwd, { recursive: true, force: true });
      }

      const rows = await db
        .select()
        .from(workspaceRuntimeServices)
        .where(eq(workspaceRuntimeServices.executionWorkspaceId, workspace.id));
      expect(rows.every((row) => row.port === occupiedPort)).toBe(true);
    } finally {
      await closeNetServer(occupant);
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId: workspace.id,
        workspaceCwd: workspace.cwd,
      }).catch(() => undefined);
      await cleanupRuntimeHome();
      await fixture.cleanup();
    }
  }, 20_000);
});

describeEmbeddedPostgres("workspace runtime startup reconciliation", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-workspace-runtime-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  afterEach(async () => {
    // Startup reconciliation starts real child processes and registers them.
    // Terminate them and persist their stopped rows before the row deletes
    // below. A left-over child exits later and its detached exit handler then
    // writes a workspace_runtime_services row that references the deleted
    // project, which raises an unhandled foreign-key error in the next test.
    await resetRuntimeServicesForTests({ terminateProcesses: true });
    // Stopping a runtime child fires its `exit` listener, which persists the
    // service row without being awaited. Under load that write can land between
    // the runtime-service delete and the company delete below and re-insert the
    // row, so the company delete fails its foreign key. Delete in one
    // transaction that first locks workspace_runtime_services: a late write
    // waits for the commit and then fails its own foreign key, which the runtime
    // catches and logs.
    await db.transaction(async (tx) => {
      await tx.execute(sql`lock table workspace_runtime_services in exclusive mode`);
      // Startup reconciliation writes activity_log rows (for example, exposure
      // reservation drift). Delete those rows before the company delete. A stale
      // activity_log row holds a foreign key to the company and makes the company
      // delete fail, which leaks rows into the next test.
      await tx.delete(activityLog);
      await tx.delete(workspaceRuntimeServices);
      await tx.delete(executionWorkspaces);
      await tx.delete(projectWorkspaces);
      await tx.delete(projects);
      await tx.delete(heartbeatRunEvents);
      await tx.delete(heartbeatRuns);
      // The runtime service control path writes activity_log rows through
      // logActivity. Those rows reference the company. Delete them before the
      // company to respect the activity_log.company_id foreign key.
      await tx.delete(activityLog);
      await tx.delete(agents);
      await tx.delete(companies);
    });
  });

  it("restores desired services when one row is stopped and a live registered service has no row", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-desired-reconcile-"));
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-home-"));
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `runtime-desired-reconcile-${randomUUID()}`;

    const isLoopbackPortFree = async (port: number) => {
      const probe = net.createServer();
      return await new Promise<boolean>((resolve) => {
        probe.once("error", () => resolve(false));
        probe.listen(port, "127.0.0.1", () => {
          probe.close(() => resolve(true));
        });
      });
    };
    // The stopped service must fully release its port before reconciliation.
    // A lingering process on the port lets `reconcilePersistedRuntimeServicesOnStartup`
    // adopt it (reconciled/adopted) instead of the desired-state restart (restarted).
    const waitForLoopbackPortFree = async (port: number) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await isLoopbackPortFree(port)) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`Port ${port} did not become free in time`);
    };
    const reservation = await reserveContiguousPorts(2);
    await Promise.all(reservation.servers.map((server) => closeNetServer(server)));
    const stoppedPort = reservation.basePort;
    const livePort = stoppedPort + 1;
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const command =
      "node -e \"require('node:http').createServer((req,res)=>res.end(process.env.PORT)).listen(Number(process.env.PORT), '127.0.0.1')\"";
    const workspaceRuntime = {
      services: [
        {
          name: "persisted-service",
          command,
          port: stoppedPort,
          expose: { urlTemplate: "http://127.0.0.1:{{port}}" },
          readiness: { type: "http", urlTemplate: "http://127.0.0.1:{{port}}", timeoutSec: 10, intervalMs: 50 },
          lifecycle: "shared",
          reuseScope: "execution_workspace",
          stopPolicy: { type: "manual" },
        },
        {
          name: "registry-only-service",
          command,
          port: livePort,
          expose: { urlTemplate: "http://127.0.0.1:{{port}}" },
          readiness: { type: "http", urlTemplate: "http://127.0.0.1:{{port}}", timeoutSec: 10, intervalMs: 50 },
          lifecycle: "shared",
          reuseScope: "execution_workspace",
          stopPolicy: { type: "manual" },
        },
      ],
    };

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime desired reconciliation",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      cwd: workspaceRoot,
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Runtime desired reconciliation workspace",
      status: "active",
      cwd: workspaceRoot,
      providerType: "local_fs",
      providerRef: workspaceRoot,
      metadata: {
        config: {
          workspaceRuntime,
          desiredState: "running",
          serviceStates: { "0": "running", "1": "running" },
        },
      },
    });

    const actor = { id: null, name: "Paperclip", companyId };
    const workspace = {
      ...buildWorkspace(workspaceRoot),
      projectId,
      workspaceId: projectWorkspaceId,
    };
    let stoppedServiceId: string | null = null;
    let registryOnlyServiceId: string | null = null;

    try {
      const persisted = await startRuntimeServicesForWorkspaceControl({
        db,
        actor,
        issue: null,
        workspace,
        executionWorkspaceId,
        config: { workspaceRuntime },
        adapterEnv: {},
        serviceIndex: 0,
      });
      stoppedServiceId = persisted[0]?.id ?? null;
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId,
        workspaceCwd: workspaceRoot,
        runtimeServiceId: stoppedServiceId,
      });
      // Wait for the stopped subprocess to release its port. Otherwise the
      // reconcile below can adopt the lingering process instead of restarting it.
      await waitForLoopbackPortFree(stoppedPort);

      const registryOnly = await startRuntimeServicesForWorkspaceControl({
        actor,
        issue: null,
        workspace,
        executionWorkspaceId,
        config: { workspaceRuntime },
        adapterEnv: {},
        serviceIndex: 1,
      });
      registryOnlyServiceId = registryOnly[0]?.id ?? null;
      expect(registryOnlyServiceId).toBeTruthy();
      expect(await db.select().from(workspaceRuntimeServices)).toHaveLength(1);

      await resetRuntimeServicesForTests();
      const restoreFloor = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) });
      try {
        expect(await restartDesiredRuntimeServicesOnStartup(db)).toMatchObject({ restarted: 0 });
        expect(await startRuntimeServicesForWorkspaceControl({
          db, actor, issue: null, workspace, executionWorkspaceId, config: { workspaceRuntime }, adapterEnv: {}, serviceIndex: 0,
        })).toEqual([]);
        await waitForLoopbackPortFree(stoppedPort);
      } finally { restoreFloor(); }

      await resetRuntimeServicesForTests();
      const result = await reconcilePersistedRuntimeServicesOnStartup(db);

      expect(result).toMatchObject({ reconciled: 0, adopted: 0, stopped: 0, restarted: 1, restartFailed: 0 });
      const rows = await db.select().from(workspaceRuntimeServices);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: stoppedServiceId, port: stoppedPort, status: "running" }),
        expect.objectContaining({ id: registryOnlyServiceId, port: livePort, status: "running" }),
      ]));
      await expect(fetch(`http://127.0.0.1:${stoppedPort}`)).resolves.toMatchObject({ ok: true });
      await expect(fetch(`http://127.0.0.1:${livePort}`)).resolves.toMatchObject({ ok: true });
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId,
        workspaceCwd: workspaceRoot,
      });
      await fs.rm(paperclipHome, { recursive: true, force: true });
    }
  }, 20_000);

  it("backfills a pre-existing HTTP-only managed worktree runtime to verified HTTPS in place", async () => {
    // PAP-17158: an eligible workspace created before the feature must come
    // forward on the *same* workspace/runtime-service row — not by recreating it
    // — and must never keep its HTTP URL as a healthy fallback.
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-https-backfill-"));
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-home-"));
    const previousPaperclipHome = process.env.PAPERCLIP_HOME;
    const previousPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    const previousHttpsMode = process.env.PAPERCLIP_MANAGED_RUNTIME_HTTPS;
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `runtime-https-backfill-${randomUUID()}`;

    const isLoopbackPortFree = async (port: number) => {
      const probe = net.createServer();
      return await new Promise<boolean>((resolve) => {
        probe.once("error", () => resolve(false));
        probe.listen(port, "127.0.0.1", () => {
          probe.close(() => resolve(true));
        });
      });
    };

    // Stands in for the persisted template's hard-coded 45439: a pinned port
    // outside the broker's dedicated allowlist, so the backfill has to relocate.
    const legacyPort = await findFreePort();
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    // Binds the app port, plus the HMR companion on a broker-range port, both loopback-only.
    const command =
      "node -e \"const http=require('node:http');const p=Number(process.env.PORT);for(const q of p<42000?[p]:[p,p+10000])http.createServer((req,res)=>{if(req.url==='/api/health'){res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok'}));return;}res.end('ok')}).listen(q,'127.0.0.1');setInterval(()=>{},1000)\"";
    const workspaceRuntime = {
      services: [
        {
          name: "paperclip-dev",
          command,
          env: { PAPERCLIP_PUBLIC_URL: "http://127.0.0.1:3100" },
          port: legacyPort,
          // The pre-feature block: backend URL only, no exposure declaration.
          expose: { type: "url", urlTemplate: "http://127.0.0.1:{{port}}" },
          readiness: { type: "http", urlTemplate: "http://127.0.0.1:{{port}}", timeoutSec: 10, intervalMs: 50 },
          lifecycle: "shared",
          reuseScope: "project_workspace",
          stopPolicy: { type: "manual" },
        },
      ],
    };

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime HTTPS backfill",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      cwd: workspaceRoot,
      isPrimary: true,
      metadata: {
        runtimeConfig: {
          workspaceRuntime,
          desiredState: "running",
          serviceStates: { "0": "running" },
        },
      },
    });

    const actor = { id: null, name: "Paperclip", companyId };
    const workspace = {
      ...buildWorkspace(workspaceRoot),
      projectId,
      workspaceId: projectWorkspaceId,
    };

    // A broker fake that remembers what it published, so a second reconciliation
    // can recognize its own live listeners instead of tearing them down.
    const exposedByRuntimeId = new Map<string, { port: number; purpose: "app" | "vite_hmr" }[]>();
    const pendingByHandle = new Map<string, { runtimeId: string; listeners: { port: number; purpose: "app" | "vite_hmr" }[] }>();
    let handleCounter = 0;
    const brokerCalls: string[] = [];
    const broker = {
      async reserve(runtimeId: string, listeners: { port: number; purpose: "app" | "vite_hmr" }[]) {
        brokerCalls.push("reserve");
        handleCounter += 1;
        const handle = `backfill-handle-${handleCounter}`;
        pendingByHandle.set(handle, { runtimeId, listeners: listeners.map((l) => ({ ...l })) });
        return { handle, reservedPorts: listeners.map((listener) => listener.port) };
      },
      async expose(runtimeId: string, handle: string) {
        brokerCalls.push("expose");
        const pending = pendingByHandle.get(handle);
        if (!pending || pending.runtimeId !== runtimeId) throw new Error("listener_ownership_mismatch");
        exposedByRuntimeId.set(runtimeId, pending.listeners);
        return { handle, publicPorts: pending.listeners.map((listener) => listener.port) };
      },
      async remove(runtimeId: string, handle: string) {
        brokerCalls.push("remove");
        const listeners = exposedByRuntimeId.get(runtimeId) ?? pendingByHandle.get(handle)?.listeners ?? [];
        exposedByRuntimeId.delete(runtimeId);
        pendingByHandle.delete(handle);
        return { removedPorts: listeners.map((listener) => listener.port) };
      },
      async list() {
        return [...exposedByRuntimeId.entries()].flatMap(([runtimeId, listeners]) =>
          listeners.map((listener) => ({ runtimeId, port: listener.port, purpose: listener.purpose })),
        );
      },
    };
    const installExposureDeps = () => setWorkspaceRuntimeExposureDepsForTests({
      broker,
      isPortAvailable: isLoopbackPortFree,
      isBrokerAvailable: async () => true,
      resolveHostname: async () => "runner.tail123.ts.net",
      probeHealth: async () => true,
      now: () => new Date().toISOString(),
    });

    try {
      // ---- Before: the workspace as it exists today, on plain HTTP. ----
      process.env.PAPERCLIP_MANAGED_RUNTIME_HTTPS = "off";
      const before = await startRuntimeServicesForWorkspaceControl({
        db,
        actor,
        issue: null,
        workspace,
        config: { workspaceRuntime, desiredState: "running", serviceStates: { "0": "running" } },
        adapterEnv: {},
      });
      const runtimeServiceId = before[0]?.id;
      expect(runtimeServiceId).toBeTruthy();
      expect(before[0]?.port).toBe(legacyPort);
      expect(before[0]?.url).toBe(`http://127.0.0.1:${legacyPort}`);
      const [httpRow] = await db.select().from(workspaceRuntimeServices);
      expect(httpRow.exposure).toBeNull();
      expect(httpRow.url).toBe(`http://127.0.0.1:${legacyPort}`);
      await expect(fetch(`http://127.0.0.1:${legacyPort}`)).resolves.toMatchObject({ ok: true });
      expect(brokerCalls).toEqual([]);

      // ---- Deploy: the feature turns on and Paperclip restarts. ----
      await resetRuntimeServicesForTests();
      delete process.env.PAPERCLIP_MANAGED_RUNTIME_HTTPS;
      installExposureDeps();

      const result = await reconcilePersistedRuntimeServicesOnStartup(db);
      expect(result).toMatchObject({ backfilled: 1, restarted: 1, restartFailed: 0 });
      expect(brokerCalls).toEqual(["reserve", "expose"]);

      // ---- After: same row, verified HTTPS URL, no HTTP anywhere. ----
      const afterRows = await db.select().from(workspaceRuntimeServices);
      expect(afterRows).toHaveLength(1);
      const httpsRow = afterRows[0]!;
      expect(httpsRow.id).toBe(runtimeServiceId);
      expect(httpsRow.status).toBe("running");
      expect(httpsRow.port).not.toBe(legacyPort);
      expect(httpsRow.port).toBeGreaterThanOrEqual(42_000);
      expect(httpsRow.port).toBeLessThanOrEqual(42_999);
      expect(httpsRow.url).toBe(`https://runner.tail123.ts.net:${httpsRow.port}`);
      expect(httpsRow.exposure).toMatchObject({
        provider: "tailscale_https",
        state: "ready",
        publicUrl: `https://runner.tail123.ts.net:${httpsRow.port}`,
        hostname: "runner.tail123.ts.net",
      });
      expect(httpsRow.exposureHandle).toBeTruthy();
      // The old HTTP backend is gone, not merely shadowed.
      await expect(fetch(`http://127.0.0.1:${legacyPort}`)).rejects.toThrow();

      // ---- Repeat deploy: converges, no listener churn, same port. ----
      await resetRuntimeServicesForTests();
      installExposureDeps();
      brokerCalls.length = 0;
      const second = await reconcilePersistedRuntimeServicesOnStartup(db);
      expect(second).toMatchObject({ backfilled: 0 });
      expect(brokerCalls).toEqual([]);
      const [repeatRow] = await db.select().from(workspaceRuntimeServices);
      expect(repeatRow.port).toBe(httpsRow.port);
      expect(repeatRow.url).toBe(httpsRow.url);
      expect(repeatRow.status).toBe("running");
    } finally {
      await stopRuntimeServicesForProjectWorkspace({
        db,
        projectWorkspaceId,
      }).catch(() => undefined);
      await resetRuntimeServicesForTests();
      await fs.rm(paperclipHome, { recursive: true, force: true });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
      if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousPaperclipHome;
      if (previousPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
      else process.env.PAPERCLIP_INSTANCE_ID = previousPaperclipInstanceId;
      if (previousHttpsMode === undefined) delete process.env.PAPERCLIP_MANAGED_RUNTIME_HTTPS;
      else process.env.PAPERCLIP_MANAGED_RUNTIME_HTTPS = previousHttpsMode;
    }
  }, 40_000);

  it("re-adopts a request-logging service on the same auto port after supervisor stdio closes", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-reconcile-"));
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-home-"));
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `runtime-reconcile-${randomUUID()}`;

    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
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
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      startedAt: new Date(),
      updatedAt: new Date(),
    });

    const workspace = {
      ...buildWorkspace(workspaceRoot),
      projectId: null,
      workspaceId: null,
    };
    await fs.writeFile(
      path.join(workspaceRoot, "request-logger.cjs"),
      [
        "const http = require('node:http');",
        "http.createServer((req, res) => {",
        "  process.stdout.write(`request ${req.url}\\n`, (error) => { if (!error) res.end('ok'); });",
        "}).listen(Number(process.env.PORT), '127.0.0.1');",
      ].join("\n"),
      "utf8",
    );
    leasedRunIds.add(runId);

    const services = await ensureRuntimeServicesForRun({
      db,
      runId,
      agent: {
        id: agentId,
        name: "Codex Coder",
        companyId,
      },
      issue: null,
      workspace,
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command: "node request-logger.cjs",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "agent",
              stopPolicy: {
                type: "manual",
              },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    expect(services).toHaveLength(1);
    const service = services[0];
    expect(service?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await expect(fetch(service!.url!)).resolves.toMatchObject({ ok: true });
    const originalPort = service!.port;
    const originalProviderRef = service!.providerRef;

    // Closing the parent's pipe endpoints reproduces a real control-plane exit.
    // A service whose per-request logger still targets those pipes wedges (or
    // exits) on the reconciliation health probe instead of answering it.
    await resetRuntimeServicesForTests({ simulateSupervisorExit: true });

    const result = await reconcilePersistedRuntimeServicesOnStartup(db);
    expect(result).toMatchObject({ reconciled: 1, adopted: 1, stopped: 0 });

    const persisted = await db
      .select()
      .from(workspaceRuntimeServices)
      .where(eq(workspaceRuntimeServices.id, service!.id))
      .then((rows) => rows[0] ?? null);
    expect(persisted?.status).toBe("running");
    expect(persisted?.port).toBe(originalPort);
    expect(persisted?.providerRef).toBe(originalProviderRef);
    await expect(fetch(service!.url!)).resolves.toMatchObject({ ok: true });

    await resetRuntimeServicesForTests({ terminateProcesses: true });
    leasedRunIds.delete(runId);
    await fs.rm(paperclipHome, { recursive: true, force: true });
    await fs.rm(workspaceRoot, { recursive: true, force: true });

    await expect(fetch(service!.url!)).rejects.toThrow();
  });

  it("re-adopts a live service whose shell command differs from the surviving process argv", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-pnpm-reconcile-"));
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-home-"));
    const previousPaperclipHome = process.env.PAPERCLIP_HOME;
    const previousInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `runtime-pnpm-reconcile-${randomUUID()}`;

    const port = await findFreePort();

    const companyId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const runtimeServiceId = randomUUID();
    const command = "env | sort > /tmp/guest-$$.env; exec pnpm dev --bind loopback";
    const service = {
      name: "web",
      command,
      port,
      readiness: {
        type: "http",
        urlTemplate: "http://127.0.0.1:{{port}}",
        timeoutSec: 10,
        intervalMs: 50,
      },
      expose: null,
      lifecycle: "shared",
      reuseScope: "execution_workspace",
      stopPolicy: { type: "manual" },
    };
    const reuseKey = createHash("sha256")
      .update(stableStringifyForTest({
        scopeType: "execution_workspace",
        scopeId: executionWorkspaceId,
        serviceName: service.name,
        command,
        cwd: workspaceRoot,
        port,
        env: {},
        expose: null,
      }))
      .digest("hex");
    const wrapperPath = path.join(workspaceRoot, "pnpm.cjs");
    await fs.writeFile(
      wrapperPath,
      [
        "const http = require('node:http');",
        "const port = Number(process.argv[3]);",
        "http.createServer((_req, res) => res.end('ok')).listen(port, '127.0.0.1');",
      ].join("\n"),
      "utf8",
    );
    const child = spawn(process.execPath, [wrapperPath, "dev", String(port)], {
      cwd: workspaceRoot,
      detached: process.platform !== "win32",
      stdio: "ignore",
    });
    child.unref();

    try {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          if ((await fetch(`http://127.0.0.1:${port}`)).ok) break;
        } catch {
          // Wait for the simulated package-manager launcher to bind.
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await expect(fetch(`http://127.0.0.1:${port}`)).resolves.toMatchObject({ ok: true });

      await db.insert(companies).values({
        id: companyId,
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Runtime pnpm reconciliation",
        status: "in_progress",
      });
      await db.insert(executionWorkspaces).values({
        id: executionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId: null,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Runtime pnpm reconciliation workspace",
        status: "active",
        cwd: workspaceRoot,
        providerType: "local_fs",
        providerRef: workspaceRoot,
        metadata: {
          config: {
            workspaceRuntime: { services: [service] },
            desiredState: "running",
            serviceStates: { "0": "running" },
          },
        },
      });
      await db.insert(workspaceRuntimeServices).values({
        id: runtimeServiceId,
        companyId,
        projectId,
        projectWorkspaceId: null,
        executionWorkspaceId,
        issueId: null,
        scopeType: "execution_workspace",
        scopeId: executionWorkspaceId,
        serviceName: service.name,
        status: "running",
        lifecycle: "shared",
        reuseKey,
        command,
        cwd: workspaceRoot,
        port,
        url: `http://127.0.0.1:${port}`,
        provider: "local_process",
        providerRef: String(child.pid),
        ownerAgentId: null,
        startedByRunId: null,
        lastUsedAt: new Date(),
        startedAt: new Date(),
        stoppedAt: null,
        stopPolicy: { type: "manual" },
        healthStatus: "healthy",
      });
      await writeLocalServiceRegistryRecord({
        version: 1,
        serviceKey: `workspace-runtime-web-${randomUUID()}`,
        profileKind: "workspace-runtime",
        serviceName: service.name,
        command,
        cwd: workspaceRoot,
        envFingerprint: reuseKey,
        port,
        url: `http://127.0.0.1:${port}`,
        pid: child.pid!,
        processGroupId: child.pid ?? null,
        provider: "local_process",
        runtimeServiceId,
        reuseKey,
        startedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        metadata: { executionWorkspaceId },
      });

      const result = await reconcilePersistedRuntimeServicesOnStartup(db);

      expect(result).toMatchObject({
        reconciled: 1,
        adopted: 1,
        stopped: 0,
        restarted: 0,
        restartFailed: 0,
      });
      const rows = await db
        .select()
        .from(workspaceRuntimeServices)
        .where(eq(workspaceRuntimeServices.executionWorkspaceId, executionWorkspaceId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: runtimeServiceId,
        status: "running",
        healthStatus: "healthy",
        port,
        providerRef: String(child.pid),
      });
      expect(await readLocalServicePortOwner(port)).toBe(child.pid);
      await expect(fetch(`http://127.0.0.1:${port}`)).resolves.toMatchObject({ ok: true });
    } finally {
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId,
        workspaceCwd: workspaceRoot,
      }).catch(() => undefined);
      if (child.pid) {
        try {
          if (process.platform === "win32") process.kill(child.pid, "SIGKILL");
          else process.kill(-child.pid, "SIGKILL");
        } catch {
          // The adopted runtime was already stopped through the managed path.
        }
      }
      await resetRuntimeServicesForTests();
      if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousPaperclipHome;
      if (previousInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
      else process.env.PAPERCLIP_INSTANCE_ID = previousInstanceId;
      await fs.rm(paperclipHome, { recursive: true, force: true });
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  }, 20_000);

  it("does not reuse a stopped auto-port service port while another process owns it", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-unhealthy-adopt-"));
    const paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-home-"));
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = `runtime-unhealthy-adopt-${randomUUID()}`;

    const stalePort = await findFreePort();

    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const runId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const stoppedServiceId = randomUUID();
    const serviceCommand =
      "node -e \"const http=require('node:http'); const stale=process.env.STALE_HEALTH==='1'; http.createServer((req,res)=>{ if (req.url==='/api/health') { if (stale) { res.statusCode=503; res.end('database_unreachable'); return; } res.setHeader('content-type','application/json'); res.end(JSON.stringify({status:'ok'})); return; } res.end('ok'); }).listen(Number(process.env.PORT), '127.0.0.1')\"";
    const scopeType = "agent";
    const scopeId = agentId;
    const reuseKey = createHash("sha256")
      .update(
        stableStringifyForTest({
          scopeType,
          scopeId,
          serviceName: "paperclip-dev",
          command: serviceCommand,
          cwd: workspaceRoot,
          port: null,
          env: {},
        }),
      )
      .digest("hex");

    const staleProcess = spawn(resolveShell(), ["-lc", serviceCommand], {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PORT: String(stalePort),
        STALE_HEALTH: "1",
      },
      detached: process.platform !== "win32",
      stdio: "ignore",
    });
    staleProcess.unref();

    try {
      const rootUrl = `http://127.0.0.1:${stalePort}`;
      const healthUrl = `${rootUrl}/api/health`;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          const response = await fetch(rootUrl);
          if (response.ok) break;
        } catch {
          // Keep polling until the stale process has bound its port.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await expect(fetch(rootUrl)).resolves.toMatchObject({ ok: true });
      await expect(fetch(healthUrl)).resolves.toMatchObject({ ok: false, status: 503 });

      await db.insert(companies).values({
        id: companyId,
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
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
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        invocationSource: "manual",
        status: "running",
        startedAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Runtime unhealthy adoption test",
        status: "in_progress",
      });
      await db.insert(executionWorkspaces).values({
        id: executionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId: null,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Runtime unhealthy adoption",
        status: "active",
        cwd: workspaceRoot,
        providerType: "git_worktree",
        providerRef: workspaceRoot,
      });
      await db.insert(workspaceRuntimeServices).values({
        id: stoppedServiceId,
        companyId,
        projectId,
        projectWorkspaceId: null,
        executionWorkspaceId,
        issueId: null,
        scopeType,
        scopeId,
        serviceName: "paperclip-dev",
        status: "stopped",
        lifecycle: "shared",
        reuseKey,
        command: serviceCommand,
        cwd: workspaceRoot,
        port: stalePort,
        url: rootUrl,
        provider: "local_process",
        providerRef: String(staleProcess.pid ?? ""),
        ownerAgentId: null,
        startedByRunId: null,
        lastUsedAt: new Date(),
        startedAt: new Date(),
        stoppedAt: new Date(),
        stopPolicy: { type: "manual" },
        healthStatus: "unknown",
      });

      leasedRunIds.add(runId);
      const services = await ensureRuntimeServicesForRun({
        db,
        runId,
        agent: {
          id: agentId,
          name: "Codex Coder",
          companyId,
        },
        issue: null,
        workspace: {
          ...buildWorkspace(workspaceRoot),
          projectId,
          workspaceId: null,
        },
        executionWorkspaceId,
        config: {
          workspaceRuntime: {
            services: [
              {
                name: "paperclip-dev",
                command: serviceCommand,
                cwd: ".",
                port: { type: "auto" },
                readiness: {
                  type: "http",
                  urlTemplate: "http://127.0.0.1:{{port}}",
                  timeoutSec: 10,
                  intervalMs: 100,
                },
                expose: {
                  type: "url",
                  urlTemplate: "http://127.0.0.1:{{port}}",
                },
                lifecycle: "shared",
                reuseScope: "agent",
                stopPolicy: {
                  type: "manual",
                },
              },
            ],
          },
        },
        adapterEnv: {},
      });

      expect(services).toHaveLength(1);
      expect(services[0]?.reused).toBe(false);
      expect(services[0]?.id).toBe(stoppedServiceId);
      expect(services[0]?.port).not.toBe(stalePort);
      expect(services[0]?.url).not.toBe(rootUrl);
      await expect(fetch(services[0]!.url!)).resolves.toMatchObject({ ok: true });
      await expect(fetch(healthUrl)).resolves.toMatchObject({ ok: false, status: 503 });
      const stalePortOwnerPid = await readLocalServicePortOwner(stalePort!);
      expect(stalePortOwnerPid).not.toBeNull();
      expect(staleProcess.pid).toBeTypeOf("number");
      await expect(
        isLocalServiceProcessOwnedBy(stalePortOwnerPid!, staleProcess.pid!),
      ).resolves.toBe(true);
    } finally {
      leasedRunIds.delete(runId);
      await releaseRuntimeServicesForRun(runId);
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId,
        workspaceCwd: workspaceRoot,
      });
      if (staleProcess.pid) {
        try {
          process.kill(-staleProcess.pid, "SIGKILL");
        } catch {
          try {
            process.kill(staleProcess.pid, "SIGKILL");
          } catch {
            // Ignore cleanup races.
          }
        }
      }
    }
  }, 20_000);

  it("does not adopt a live registry process from another workspace with the same runtime service ID", async () => {
    const companyId = randomUUID();
    const runtimeServiceId = randomUUID();
    const startedAt = new Date("2026-04-04T17:00:00.000Z");
    const updatedAt = new Date("2026-04-04T17:10:00.000Z");
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime reconcile test",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      cwd: "/tmp/paperclip-primary",
      isPrimary: true,
    });
    await db.insert(workspaceRuntimeServices).values({
      id: runtimeServiceId,
      companyId,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId: null,
      issueId: null,
      scopeType: "project_workspace",
      scopeId: projectWorkspaceId,
      serviceName: "paperclip-dev",
      status: "running",
      lifecycle: "shared",
      reuseKey: `project_workspace:${projectWorkspaceId}:paperclip-dev`,
      command: "pnpm dev",
      cwd: "/tmp/paperclip-primary",
      port: 49195,
      url: "http://127.0.0.1:49195",
      provider: "local_process",
      providerRef: "999999",
      ownerAgentId: null,
      startedByRunId: null,
      lastUsedAt: updatedAt,
      startedAt,
      stoppedAt: null,
      stopPolicy: { type: "manual" },
      healthStatus: "healthy",
      createdAt: startedAt,
      updatedAt,
    });
    await writeLocalServiceRegistryRecord({
      version: 1,
      serviceKey: "workspace-runtime-paperclip-dev-stale",
      profileKind: "workspace-runtime",
      serviceName: "paperclip-dev",
      command: "pnpm dev",
      cwd: process.cwd(),
      envFingerprint: "fingerprint",
      port: 49195,
      url: "http://127.0.0.1:49195",
      pid: process.pid,
      processGroupId: process.pid,
      provider: "local_process",
      runtimeServiceId,
      reuseKey: `project_workspace:${projectWorkspaceId}:paperclip-dev`,
      startedAt: startedAt.toISOString(),
      lastSeenAt: updatedAt.toISOString(),
      metadata: null,
    });

    const result = await reconcilePersistedRuntimeServicesOnStartup(db);

    expect(result).toMatchObject({ reconciled: 1, adopted: 0, stopped: 1 });
    const persisted = await db
      .select()
      .from(workspaceRuntimeServices)
      .where(eq(workspaceRuntimeServices.id, runtimeServiceId))
      .then((rows) => rows[0] ?? null);
    expect(persisted?.status).toBe("stopped");
    expect(persisted?.stoppedAt).not.toBeNull();
  });

  it("adopts stopped persisted local services when a matching registry process is alive", async () => {
    const companyId = randomUUID();
    const runtimeServiceId = randomUUID();
    const startedAt = new Date("2026-04-04T17:00:00.000Z");
    const stoppedAt = new Date("2026-04-04T17:10:00.000Z");
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const cwd = process.cwd();
    const reuseKey = `project_workspace:${projectWorkspaceId}:paperclip-dev`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime reconcile test",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      cwd,
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Execution workspace",
      status: "active",
      cwd,
      providerType: "local_fs",
      providerRef: cwd,
    });
    await db.insert(workspaceRuntimeServices).values({
      id: runtimeServiceId,
      companyId,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId,
      issueId: null,
      scopeType: "project_workspace",
      scopeId: projectWorkspaceId,
      serviceName: "paperclip-dev",
      status: "stopped",
      lifecycle: "shared",
      reuseKey,
      command: "node",
      cwd,
      port: null,
      url: null,
      provider: "local_process",
      providerRef: "stale",
      ownerAgentId: null,
      startedByRunId: null,
      lastUsedAt: stoppedAt,
      startedAt,
      stoppedAt,
      stopPolicy: { type: "manual" },
      healthStatus: "unknown",
      createdAt: startedAt,
      updatedAt: stoppedAt,
    });
    await writeLocalServiceRegistryRecord({
      version: 1,
      serviceKey: "workspace-runtime-paperclip-dev-live-stopped",
      profileKind: "workspace-runtime",
      serviceName: "paperclip-dev",
      command: "node",
      cwd,
      envFingerprint: reuseKey,
      port: null,
      url: null,
      pid: process.pid,
      processGroupId: process.pid,
      provider: "local_process",
      runtimeServiceId,
      reuseKey,
      startedAt: startedAt.toISOString(),
      lastSeenAt: stoppedAt.toISOString(),
      metadata: null,
    });

    const result = await reconcilePersistedRuntimeServicesOnStartup(db);

    expect(result).toMatchObject({ reconciled: 1, adopted: 1, stopped: 0 });
    const persisted = await db
      .select()
      .from(workspaceRuntimeServices)
      .where(eq(workspaceRuntimeServices.id, runtimeServiceId))
      .then((rows) => rows[0] ?? null);
    expect(persisted?.status).toBe("running");
    expect(persisted?.healthStatus).toBe("healthy");
    expect(persisted?.stoppedAt).toBeNull();
    expect(persisted?.providerRef).toBe(String(process.pid));
  });

  it("persists controlled execution workspace stops as stopped", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-stop-persisted-"));
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const runId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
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
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime stop test",
      status: "active",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Execution workspace stop test",
      status: "active",
      cwd: workspaceRoot,
      providerType: "local_fs",
      providerRef: workspaceRoot,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      startedAt: new Date(),
      updatedAt: new Date(),
    });

    const workspace = {
      ...buildWorkspace(workspaceRoot),
      projectId: null,
      workspaceId: null,
    };
    leasedRunIds.add(runId);

    const services = await ensureRuntimeServicesForRun({
      db,
      runId,
      agent: {
        id: agentId,
        name: "Codex Coder",
        companyId,
      },
      issue: null,
      workspace,
      executionWorkspaceId,
      config: {
        workspaceRuntime: {
          services: [
            {
              name: "web",
              command:
                "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"",
              port: { type: "auto" },
              readiness: {
                type: "http",
                urlTemplate: "http://127.0.0.1:{{port}}",
                timeoutSec: 10,
                intervalMs: 100,
              },
              lifecycle: "shared",
              reuseScope: "execution_workspace",
              stopPolicy: {
                type: "manual",
              },
            },
          ],
        },
      },
      adapterEnv: {},
    });

    expect(services[0]?.url).toBeTruthy();

    await stopRuntimeServicesForExecutionWorkspace({
      db,
      executionWorkspaceId,
      workspaceCwd: workspace.cwd,
    });
    await releaseRuntimeServicesForRun(runId);
    leasedRunIds.delete(runId);
    await new Promise((resolve) => setTimeout(resolve, 250));

    await expect(fetch(services[0]!.url!)).rejects.toThrow();

    const persisted = await db
      .select()
      .from(workspaceRuntimeServices)
      .where(eq(workspaceRuntimeServices.id, services[0]!.id))
      .then((rows) => rows[0] ?? null);

    expect(persisted?.status).toBe("stopped");
    expect(persisted?.healthStatus).toBe("unknown");
    expect(persisted?.stoppedAt).toBeTruthy();
  });

  it("restarts a stopped auto-port service on the same port when rendered env changes", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-port-reuse-env-"));
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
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
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime port reuse env test",
      status: "active",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Execution workspace port reuse env test",
      status: "active",
      cwd: workspaceRoot,
      providerType: "local_fs",
      providerRef: workspaceRoot,
    });

    const actor = {
      id: agentId,
      name: "Codex Coder",
      companyId,
    };
    const workspace = {
      ...buildWorkspace(workspaceRoot),
      projectId,
      workspaceId: null,
    };
    const serviceCommand =
      "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"";
    const makeConfig = (flag: string) => ({
      workspaceRuntime: {
        services: [
          {
            name: "web",
            command: serviceCommand,
            env: { PAPERCLIP_TEST_RUNTIME_FLAG: flag },
            port: { type: "auto" },
            readiness: {
              type: "http",
              urlTemplate: "http://127.0.0.1:{{port}}",
              timeoutSec: 10,
              intervalMs: 100,
            },
            expose: {
              type: "url",
              urlTemplate: "http://127.0.0.1:{{port}}",
            },
            lifecycle: "shared",
            reuseScope: "execution_workspace",
            stopPolicy: {
              type: "manual",
            },
          },
        ],
      },
    });

    const first = await startRuntimeServicesForWorkspaceControl({
      db,
      actor,
      issue: null,
      workspace,
      executionWorkspaceId,
      config: makeConfig("before"),
      adapterEnv: {},
    });
    expect(first).toHaveLength(1);
    await expect(fetch(first[0]!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      db,
      executionWorkspaceId,
      workspaceCwd: workspace.cwd,
    });
    await expect(fetch(first[0]!.url!)).rejects.toThrow();

    const second = await startRuntimeServicesForWorkspaceControl({
      db,
      actor,
      issue: null,
      workspace,
      executionWorkspaceId,
      config: makeConfig("after"),
      adapterEnv: {},
    });

    expect(second).toHaveLength(1);
    expect(second[0]?.id).toBe(first[0]?.id);
    expect(second[0]?.port).toBe(first[0]?.port);
    expect(second[0]?.url).toBe(first[0]?.url);
    await expect(fetch(second[0]!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      db,
      executionWorkspaceId,
      workspaceCwd: workspace.cwd,
    });
  });

  it("restarts a stopped auto-port service on the same port when it is available", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-port-reuse-"));
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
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
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Runtime port reuse test",
      status: "active",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Execution workspace port reuse test",
      status: "active",
      cwd: workspaceRoot,
      providerType: "local_fs",
      providerRef: workspaceRoot,
    });

    const actor = {
      id: agentId,
      name: "Codex Coder",
      companyId,
    };
    const workspace = {
      ...buildWorkspace(workspaceRoot),
      projectId,
      workspaceId: null,
    };
    const config = {
      workspaceRuntime: {
        services: [
          {
            name: "web",
            command:
              "node -e \"require('node:http').createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')\"",
            port: { type: "auto" },
            readiness: {
              type: "http",
              urlTemplate: "http://127.0.0.1:{{port}}",
              timeoutSec: 10,
              intervalMs: 100,
            },
            expose: {
              type: "url",
              urlTemplate: "http://127.0.0.1:{{port}}",
            },
            lifecycle: "shared",
            reuseScope: "execution_workspace",
            stopPolicy: {
              type: "manual",
            },
          },
        ],
      },
    };

    const first = await startRuntimeServicesForWorkspaceControl({
      db,
      actor,
      issue: null,
      workspace,
      executionWorkspaceId,
      config,
      adapterEnv: {},
    });
    expect(first).toHaveLength(1);
    expect(first[0]?.port).toBeGreaterThan(0);
    await expect(fetch(first[0]!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      db,
      executionWorkspaceId,
      workspaceCwd: workspace.cwd,
    });
    await expect(fetch(first[0]!.url!)).rejects.toThrow();

    const second = await startRuntimeServicesForWorkspaceControl({
      db,
      actor,
      issue: null,
      workspace,
      executionWorkspaceId,
      config,
      adapterEnv: {},
    });

    expect(second).toHaveLength(1);
    expect(second[0]?.id).toBe(first[0]?.id);
    expect(second[0]?.port).toBe(first[0]?.port);
    expect(second[0]?.url).toBe(first[0]?.url);
    await expect(fetch(second[0]!.url!)).resolves.toMatchObject({ ok: true });

    await stopRuntimeServicesForExecutionWorkspace({
      db,
      executionWorkspaceId,
      workspaceCwd: workspace.cwd,
    });
  });
});

describe("normalizeAdapterManagedRuntimeServices", () => {
  it("fills workspace defaults and derives stable ids for adapter-managed services", () => {
    const workspace = buildWorkspace("/tmp/project");
    const now = new Date("2026-03-09T12:00:00.000Z");

    const first = normalizeAdapterManagedRuntimeServices({
      adapterType: "openclaw_gateway",
      runId: "run-1",
      agent: {
        id: "agent-1",
        name: "Gateway Agent",
        companyId: "company-1",
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Worktree support",
      },
      workspace,
      reports: [
        {
          serviceName: "preview",
          url: "https://preview.example/run-1",
          providerRef: "sandbox-123",
          scopeType: "run",
        },
      ],
      now,
    });

    const second = normalizeAdapterManagedRuntimeServices({
      adapterType: "openclaw_gateway",
      runId: "run-1",
      agent: {
        id: "agent-1",
        name: "Gateway Agent",
        companyId: "company-1",
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-447",
        title: "Worktree support",
      },
      workspace,
      reports: [
        {
          serviceName: "preview",
          url: "https://preview.example/run-1",
          providerRef: "sandbox-123",
          scopeType: "run",
        },
      ],
      now,
    });

    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      companyId: "company-1",
      projectId: "project-1",
      projectWorkspaceId: "workspace-1",
      executionWorkspaceId: null,
      issueId: "issue-1",
      serviceName: "preview",
      provider: "adapter_managed",
      status: "running",
      healthStatus: "healthy",
      startedByRunId: "run-1",
    });
    expect(first[0]?.id).toBe(second[0]?.id);
  });

  it("prefers execution workspace ids over cwd for execution-scoped adapter services", () => {
    const workspace = buildWorkspace("/tmp/project");

    const refs = normalizeAdapterManagedRuntimeServices({
      adapterType: "openclaw_gateway",
      runId: "run-1",
      agent: {
        id: "agent-1",
        name: "Gateway Agent",
        companyId: "company-1",
      },
      issue: null,
      workspace,
      executionWorkspaceId: "execution-workspace-1",
      reports: [
        {
          serviceName: "preview",
          scopeType: "execution_workspace",
        },
      ],
    });

    expect(refs[0]).toMatchObject({
      scopeType: "execution_workspace",
      scopeId: "execution-workspace-1",
      executionWorkspaceId: "execution-workspace-1",
    });
  });
});

describe("preserveUnpushedWorktreeCommits", () => {
  it("returns not-preserved when remote has everything", async () => {
    const { repoRoot } = await createTempRepoWithRemote();

    const result = await preserveUnpushedWorktreeCommits({
      workspacePath: repoRoot,
      branchName: "main",
      issueIdentifier: "SUP-11202",
      repoRoot,
    });

    expect(result.preserved).toBe(false);
    expect(result.preservedRef).toBeNull();
    expect(result.commitSha).toBeNull();
    expect(result.warning).toBeNull();
  });

  it("preserves unpushed commits when push succeeds", async () => {
    const { repoRoot } = await createTempRepoWithRemote();

    await runGit(repoRoot, ["checkout", "-b", "feature-branch"]);
    await fs.writeFile(path.join(repoRoot, "feature.txt"), "feature\n", "utf8");
    await runGit(repoRoot, ["add", "feature.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add feature"]);

    const result = await preserveUnpushedWorktreeCommits({
      workspacePath: repoRoot,
      branchName: "feature-branch",
      issueIdentifier: "SUP-11202",
      repoRoot,
    });

    expect(result.preserved).toBe(true);
    expect(result.preservedRef).toBe("refs/preserved/SUP-11202/feature-branch");
    expect(result.commitSha).toBeTruthy();
    expect(result.warning).toBeNull();

    const remoteRoot = await readGit(repoRoot, ["remote", "get-url", "origin"]);
    const refExists = await readGit(remoteRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      "refs/preserved/SUP-11202/feature-branch",
    ]);
    expect(refExists).toBe("");
  });

  it("returns warning when no origin configured", async () => {
    const repoRoot = await createTempRepo();

    await runGit(repoRoot, ["checkout", "-b", "feature-branch"]);
    await fs.writeFile(path.join(repoRoot, "feature.txt"), "feature\n", "utf8");
    await runGit(repoRoot, ["add", "feature.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add feature"]);

    const result = await preserveUnpushedWorktreeCommits({
      workspacePath: repoRoot,
      branchName: "feature-branch",
      issueIdentifier: "SUP-11202",
      repoRoot,
    });

    expect(result.preserved).toBe(false);
    expect(result.preservedRef).toBeNull();
    expect(result.commitSha).toBeTruthy();
    expect(result.warning).toBeTruthy();
    expect(result.warning).toContain("Could not push");
  });

  it("preserves commits when branch was never pushed to remote", async () => {
    const { repoRoot } = await createTempRepoWithRemote();

    await runGit(repoRoot, ["checkout", "-b", "new-branch"]);
    await fs.writeFile(path.join(repoRoot, "new.txt"), "new\n", "utf8");
    await runGit(repoRoot, ["add", "new.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add new work"]);

    const result = await preserveUnpushedWorktreeCommits({
      workspacePath: repoRoot,
      branchName: "new-branch",
      issueIdentifier: "SUP-11202",
      repoRoot,
    });

    expect(result.preserved).toBe(true);
    expect(result.preservedRef).toBe("refs/preserved/SUP-11202/new-branch");
    expect(result.commitSha).toBeTruthy();
    expect(result.warning).toBeNull();

    const remoteRoot = await readGit(repoRoot, ["remote", "get-url", "origin"]);
    const refExists = await readGit(remoteRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      "refs/preserved/SUP-11202/new-branch",
    ]);
     expect(refExists).toBe("");
  });

  it("inspects worktree HEAD, not repo root HEAD, when workspace is a git worktree", async () => {
    const { repoRoot, remoteRoot } = await createTempRepoWithRemote();

    await fs.writeFile(path.join(repoRoot, "main.txt"), "main\n", "utf8");
    await runGit(repoRoot, ["add", "main.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Main repo commit"]);
    await runGit(repoRoot, ["push", "origin", "main"]);

    const worktreePath = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-worktree-test-"));
    await runGit(repoRoot, ["worktree", "add", "-b", "worktree-branch", worktreePath]);

    await fs.writeFile(path.join(worktreePath, "worktree.txt"), "worktree\n", "utf8");
    await runGit(worktreePath, ["add", "worktree.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Worktree-only commit"]);

    const repoHead = await readGit(repoRoot, ["rev-parse", "HEAD"]);
    const worktreeHead = await readGit(worktreePath, ["rev-parse", "HEAD"]);
    expect(repoHead).not.toBe(worktreeHead);

    const result = await preserveUnpushedWorktreeCommits({
      workspacePath: worktreePath,
      branchName: "worktree-branch",
      issueIdentifier: "SUP-11202",
      repoRoot,
    });

    expect(result.preserved).toBe(true);
    expect(result.commitSha).toBe(worktreeHead);
    expect(result.preservedRef).toBe("refs/preserved/SUP-11202/worktree-branch");
    expect(result.warning).toBeNull();

    const preservedCommit = await readGit(remoteRoot, ["rev-parse", "refs/preserved/SUP-11202/worktree-branch"]);
    expect(preservedCommit).toBe(worktreeHead);

    await runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
  });

  it("consults resolveGitAuth for the origin URL and applies its configArgs to the push (SUP-14982)", async () => {
    const { repoRoot, remoteRoot } = await createTempRepoWithRemote();

    await runGit(repoRoot, ["checkout", "-b", "feature-branch"]);
    await fs.writeFile(path.join(repoRoot, "feature.txt"), "feature\n", "utf8");
    await runGit(repoRoot, ["add", "feature.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add feature"]);

    // Re-point only the push at a nonexistent local path. If the resolved invocation's
    // configArgs are NOT threaded into the git process, the push would succeed against the
    // real origin and this assertion fails — so the test proves the args reached git.
    const deadPushUrl = path.join(os.tmpdir(), `paperclip-worktree-dead-push-${randomUUID()}`);
    const resolveGitAuth = vi.fn(async () => ({
      configArgs: ["-c", `remote.origin.pushurl=${deadPushUrl}`],
      env: { PAPERCLIP_GIT_TOKEN: "resolved-token" },
    }));

    const result = await preserveUnpushedWorktreeCommits({
      workspacePath: repoRoot,
      branchName: "feature-branch",
      issueIdentifier: "SUP-14982",
      repoRoot,
      resolveGitAuth,
    });

    expect(resolveGitAuth).toHaveBeenCalledTimes(1);
    expect(resolveGitAuth).toHaveBeenCalledWith(remoteRoot);
    expect(result.preserved).toBe(false);
    expect(result.warning).toBeTruthy();
    expect(result.warning).toContain("Could not push");
  });

  it("applies the resolved auth invocation's env to the push (SUP-14982)", async () => {
    const { repoRoot, remoteRoot } = await createTempRepoWithRemote();

    await runGit(repoRoot, ["checkout", "-b", "feature-branch"]);
    await fs.writeFile(path.join(repoRoot, "feature.txt"), "feature\n", "utf8");
    await runGit(repoRoot, ["add", "feature.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add feature"]);

    const deadPushUrl = path.join(os.tmpdir(), `paperclip-worktree-dead-push-${randomUUID()}`);
    const resolveGitAuth = vi.fn(async () => ({
      configArgs: [],
      env: {
        PAPERCLIP_GIT_TOKEN: "resolved-token",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "remote.origin.pushurl",
        GIT_CONFIG_VALUE_0: deadPushUrl,
      },
    }));

    const result = await preserveUnpushedWorktreeCommits({
      workspacePath: repoRoot,
      branchName: "feature-branch",
      issueIdentifier: "SUP-14982",
      repoRoot,
      resolveGitAuth,
    });

    expect(resolveGitAuth).toHaveBeenCalledWith(remoteRoot);
    expect(result.preserved).toBe(false);
    expect(result.warning).toBeTruthy();
    expect(result.warning).toContain("Could not push");
  });

  it("keeps ambient push behavior when resolveGitAuth resolves nothing (SUP-14982)", async () => {
    const { repoRoot, remoteRoot } = await createTempRepoWithRemote();

    await runGit(repoRoot, ["checkout", "-b", "feature-branch"]);
    await fs.writeFile(path.join(repoRoot, "feature.txt"), "feature\n", "utf8");
    await runGit(repoRoot, ["add", "feature.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Add feature"]);

    const resolveGitAuth = vi.fn(async () => null);

    const result = await preserveUnpushedWorktreeCommits({
      workspacePath: repoRoot,
      branchName: "feature-branch",
      issueIdentifier: "SUP-14982",
      repoRoot,
      resolveGitAuth,
    });

    expect(resolveGitAuth).toHaveBeenCalledWith(remoteRoot);
    expect(result.preserved).toBe(true);
    expect(result.preservedRef).toBe("refs/preserved/SUP-14982/feature-branch");
    expect(result.warning).toBeNull();

    const refExists = await readGit(remoteRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      "refs/preserved/SUP-14982/feature-branch",
    ]);
    expect(refExists).toBe("");
  });
});

describe("terminal workspace cleanup git resolution (SUP-15059)", () => {
  it("resolves git from the ambient PATH when present", async () => {
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-gitbin-"));
    const fakeGit = path.join(binDir, "git");
    await fs.writeFile(fakeGit, "#!/bin/sh\necho ambient-git\n", "utf8");
    await fs.chmod(fakeGit, 0o755);

    const resolved = await resolveGitExecutable(binDir, { PATH: binDir });
    expect(resolved).toBe(fakeGit);
    await fs.rm(binDir, { recursive: true, force: true });
  });

  it("falls back to the platform default PATH when git is not on the ambient PATH", async () => {
    const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-no-git-"));
    // The ambient PATH has no git; the resolver must recover a working git binary
    // from the platform default PATH instead of leaving it bare (spawn git ENOENT).
    const resolved = await resolveGitExecutable(emptyDir, { PATH: emptyDir });
    expect(resolved).not.toBe("git");
    expect(path.isAbsolute(resolved)).toBe(true);
    await expect(fs.access(resolved, fs.constants.X_OK)).resolves.toBeUndefined();
    await fs.rm(emptyDir, { recursive: true, force: true });
  });

  it("removes a git worktree via `git worktree remove` when the base repo root exists", async () => {
    const repoRoot = await createTempRepo("main");
    const worktreePath = path.join(os.tmpdir(), `paperclip-wt-${randomUUID()}`);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "-b", "sup-15059-wt"]);

    const warning = await removeGitWorktreeArtifact({
      repoRoot,
      worktreePath,
      forceWorktreeRemoval: true,
      metadata: { workspaceId: "ws-1", branchName: "sup-15059-wt" },
    });

    expect(warning).toBeNull();
    await expect(fs.stat(worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readGit(repoRoot, ["worktree", "list", "--porcelain"])).not.toContain(worktreePath);
    await fs.rm(repoRoot, { recursive: true, force: true });
  });

  it("removes the worktree directory directly when the base repo root no longer exists", async () => {
    const repoRoot = await createTempRepo("main");
    const worktreePath = path.join(os.tmpdir(), `paperclip-wt-${randomUUID()}`);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "-b", "sup-15059-wt"]);
    // Simulate the base repo being cleaned from disk while the worktree checkout remains.
    await fs.rm(repoRoot, { recursive: true, force: true });

    const warning = await removeGitWorktreeArtifact({
      repoRoot,
      worktreePath,
      forceWorktreeRemoval: true,
      metadata: { workspaceId: "ws-1", branchName: "sup-15059-wt" },
    });

    expect(warning).toContain("no longer exists");
    expect(warning).toContain("removed git worktree");
    expect(warning).not.toContain("spawn git ENOENT");
    await expect(fs.stat(worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("treats a missing worktree path as already removed and prunes the admin entry", async () => {
    const repoRoot = await createTempRepo("main");
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", "sup-20436-missing");
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["worktree", "add", worktreePath, "-b", "sup-20436-missing"]);
    await fs.rm(worktreePath, { recursive: true, force: true });
    expect(await readGit(repoRoot, ["worktree", "list", "--porcelain"])).toContain(worktreePath);

    const lock = await acquireGitWorktreeCleanupLock(worktreePath);
    await lock.releaseBranchRefLock();
    await lock.release();

    const warning = await removeGitWorktreeArtifact({
      repoRoot,
      worktreePath,
      forceWorktreeRemoval: false,
      metadata: { workspaceId: "ws-missing", branchName: "sup-20436-missing" },
    });

    expect(warning).toBeNull();
    expect(await readGit(repoRoot, ["worktree", "list", "--porcelain"])).not.toContain(worktreePath);
    await fs.rm(repoRoot, { recursive: true, force: true });
  });
});

describe("ensurePersistedExecutionWorkspaceAvailable base repo hygiene", () => {
  it("fast-forwards a clean, behind base repo on the reuse path before provisioning", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();
    const branchName = "PAP-460-reuse-fast-forward";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", branchName]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, branchName]);

    const initialHead = await readGit(repoRoot, ["rev-parse", "HEAD"]);
    const advancedHead = await advanceRemoteMaster(sourceRepo, remotePath, "fast-forward-fix.txt");
    expect(advancedHead).not.toBe(initialHead);

    const reused = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "origin/master",
      },
      workspace: {
        id: "execution-workspace-1",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "origin/master",
        branchName,
        metadata: { ...RUNTIME_OWNED_GIT_BRANCH_METADATA, baseRefSnapshot: { resolvedSha: initialHead } },
      },
      issue: {
        id: "issue-1",
        identifier: "PAP-460",
        title: "Reuse path fast-forward",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(reused).not.toBeNull();
    expect(reused!.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("was fast-forwarded to")]),
    );
    expect(await readGit(repoRoot, ["rev-parse", "HEAD"])).toBe(advancedHead);
    expect(reused!.baseRefSha).toBe(advancedHead);
  }, 15_000);

  it("does not fast-forward a dirty base repo on the reuse path (restore instead)", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const branchName = "PAP-461-reuse-dirty";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", branchName]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, branchName]);

    await fs.writeFile(path.join(repoRoot, "README.md"), "dirty modification\n", "utf8");

    const reused = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "origin/master",
      },
      workspace: {
        id: "execution-workspace-2",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "origin/master",
        branchName,
      },
      issue: {
        id: "issue-2",
        identifier: "PAP-461",
        title: "Reuse path dirty restore",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(reused).not.toBeNull();
    expect(reused!.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("was restored to")]),
    );
    const fastForwardWarning = reused!.warnings.find((w) => w.includes("was fast-forwarded to"));
    expect(fastForwardWarning).toBeUndefined();
  }, 15_000);

  it("warns (diverged) on an ahead/diverged base repo on the reuse path without reset", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();
    const branchName = "PAP-462-reuse-diverged";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", branchName]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, branchName]);

    await fs.writeFile(path.join(repoRoot, "ahead.txt"), "ahead\n", "utf8");
    await runGit(repoRoot, ["add", "ahead.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Ahead commit on base repo"]);
    const aheadHead = await readGit(repoRoot, ["rev-parse", "HEAD"]);

    const behindHead = await advanceRemoteMaster(sourceRepo, remotePath, "behind-fix.txt");
    expect(behindHead).not.toBe(aheadHead);

    const reused = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "origin/master",
      },
      workspace: {
        id: "execution-workspace-3",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "origin/master",
        branchName,
      },
      issue: {
        id: "issue-3",
        identifier: "PAP-462",
        title: "Reuse path diverged",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(reused).not.toBeNull();
    expect(reused!.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("has diverged from")]),
    );
    expect(await readGit(repoRoot, ["rev-parse", "HEAD"])).toBe(aheadHead);
  }, 15_000);

  it("resolves a bare fold/... base ref to origin/fold/... and fast-forwards on the reuse path", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();
    const slashBranch = "fold/tea-patches-v2026.722.0";
    await runGit(sourceRepo, ["checkout", "-b", slashBranch]);
    await runGit(sourceRepo, ["push", "-u", remotePath, slashBranch]);
    await runGit(repoRoot, ["fetch", "origin"]);
    await runGit(repoRoot, ["checkout", slashBranch]);

    const branchName = "PAP-463-reuse-bare-ref";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(repoRoot, ["branch", branchName]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, branchName]);

    const initialHead = await readGit(repoRoot, ["rev-parse", "HEAD"]);
    const advancedHead = await advanceRemoteBranch(sourceRepo, remotePath, slashBranch, "bare-ref-fix.txt");
    expect(advancedHead).not.toBe(initialHead);

    const reused = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: slashBranch,
      },
      workspace: {
        id: "execution-workspace-4",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: slashBranch,
        branchName,
        metadata: { baseRefSnapshot: { resolvedSha: initialHead } },
      },
      issue: {
        id: "issue-4",
        identifier: "PAP-463",
        title: "Reuse path bare fold ref",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(reused).not.toBeNull();
    expect(reused!.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("was fast-forwarded to")]),
    );
    expect(await readGit(repoRoot, ["rev-parse", "HEAD"])).toBe(advancedHead);
  }, 15_000);

  it("prepares the base repo before git worktree add on the restore-missing path", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();
    const branchName = "PAP-464-restore-missing";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });

    const initialHead = await readGit(repoRoot, ["rev-parse", "HEAD"]);
    const advancedHead = await advanceRemoteMaster(sourceRepo, remotePath, "restore-missing-fix.txt");
    expect(advancedHead).not.toBe(initialHead);

    const restored = await ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "origin/master",
      },
      workspace: {
        id: "execution-workspace-5",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: worktreePath,
        providerRef: worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "origin/master",
        branchName,
        metadata: { ...RUNTIME_OWNED_GIT_BRANCH_METADATA, baseRefSnapshot: { resolvedSha: initialHead } },
      },
      issue: {
        id: "issue-5",
        identifier: "PAP-464",
        title: "Restore missing worktree hygiene",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(restored).not.toBeNull();
    expect(restored!.created).toBe(true);
    expect(restored!.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("was fast-forwarded to")]),
    );
    expect(await readGit(repoRoot, ["rev-parse", "HEAD"])).toBe(advancedHead);
    expect(await readGit(restored!.cwd, ["rev-parse", "HEAD"])).toBe(advancedHead);
  }, 15_000);
});

describe("prepareBaseRepoForWorkspace", () => {
  it("resolves a bare fold/... base ref to origin/fold/... and fast-forwards", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();
    const slashBranch = "fold/tea-patches-v2026.722.0";
    await runGit(sourceRepo, ["checkout", "-b", slashBranch]);
    await runGit(sourceRepo, ["push", "-u", remotePath, slashBranch]);
    await runGit(repoRoot, ["fetch", "origin"]);
    await runGit(repoRoot, ["checkout", slashBranch]);

    const initialHead = await readGit(repoRoot, ["rev-parse", "HEAD"]);
    const advancedHead = await advanceRemoteBranch(sourceRepo, remotePath, slashBranch, "bare-ref-fix.txt");
    expect(advancedHead).not.toBe(initialHead);

    const result = await prepareBaseRepoForWorkspace({
      repoRoot,
      configuredBaseRef: slashBranch,
    });

    expect(result.baseRef).toBe("origin/fold/tea-patches-v2026.722.0");
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("was fast-forwarded to")]),
    );
    expect(await readGit(repoRoot, ["rev-parse", "HEAD"])).toBe(advancedHead);
  }, 15_000);

  it("returns ok warnings (no action) when the base repo is clean and on the default ref", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    const result = await prepareBaseRepoForWorkspace({
      repoRoot,
      configuredBaseRef: "origin/master",
    });

    expect(result.baseRef).toBe("origin/master");
    expect(result.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("was fast-forwarded to")]),
    );
    expect(result.warnings).not.toEqual(
      expect.arrayContaining([expect.stringContaining("was restored to")]),
    );
  }, 15_000);

  it("restores a dirty base repo and warns", async () => {
    const { repoRoot } = await createClonedRepoWithRemote();
    await fs.writeFile(path.join(repoRoot, "README.md"), "dirty\n", "utf8");

    const result = await prepareBaseRepoForWorkspace({
      repoRoot,
      configuredBaseRef: "origin/master",
    });

    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("was restored to")]),
    );
  }, 15_000);
});

describe("workspace realization request additionalSources", () => {
  function buildRealizedWorkspace(
    overrides: Partial<RealizedExecutionWorkspace> = {},
  ): RealizedExecutionWorkspace {
    return {
      baseCwd: "/anchor",
      source: "project_primary",
      projectId: "project-anchor",
      workspaceId: "workspace-anchor",
      repoUrl: "https://example.test/anchor.git",
      repoRef: "main",
      strategy: "project_primary",
      cwd: "/anchor",
      branchName: null,
      branchCreatedByRuntime: false,
      worktreePath: null,
      warnings: [],
      created: false,
      ...overrides,
    };
  }

  it("round-trips additionalSources and runtime provisioning through build/read realization request", () => {
    const workspace = buildRealizedWorkspace({
      additionalWorkspaces: [
        {
          cwd: "/managed/project-b",
          projectId: "project-b",
          workspaceId: "workspace-b",
          repoUrl: "https://example.test/b.git",
          repoRef: "release",
        },
      ],
    });

    const request = buildWorkspaceRealizationRequest({
      adapterType: "codex",
      companyId: "company-1",
      environmentId: "environment-1",
      executionWorkspaceId: "execution-workspace-1",
      issueId: "issue-1",
      heartbeatRunId: "run-1",
      requestedMode: "shared_workspace",
      workspace,
      workspaceConfig: {
        provisionCommand: null,
        runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
        teardownCommand: null,
        cleanupCommand: null,
        workspaceRuntime: null,
        desiredState: null,
        serviceStates: null,
      },
    });

    expect(request.additionalSources).toEqual([
      {
        localPath: "/managed/project-b",
        projectId: "project-b",
        projectWorkspaceId: "workspace-b",
        repoUrl: "https://example.test/b.git",
        repoRef: "release",
      },
    ]);
    // The anchor source stays scalar and unchanged alongside the new plural field.
    expect(request.source.localPath).toBe("/anchor");

    // A serialize/deserialize round-trip preserves additionalSources.
    const roundTripped = readWorkspaceRealizationRequest(
      JSON.parse(JSON.stringify(request)),
    );
    expect(roundTripped?.additionalSources).toEqual(request.additionalSources);
    expect(roundTripped?.runtimeOverlay.runtimeProvisionCommand).toBe(
      "bash ./scripts/provision-runtime.sh",
    );
  });

  it("exposes additionalSources on the realization record so targets receive the paths", () => {
    const workspace = buildRealizedWorkspace({
      additionalWorkspaces: [
        {
          cwd: "/managed/project-b",
          projectId: "project-b",
          workspaceId: "workspace-b",
          repoUrl: "https://example.test/b.git",
          repoRef: "release",
        },
      ],
    });

    const request = buildWorkspaceRealizationRequest({
      adapterType: "codex",
      companyId: "company-1",
      environmentId: "environment-1",
      executionWorkspaceId: "execution-workspace-1",
      issueId: "issue-1",
      heartbeatRunId: "run-1",
      requestedMode: "shared_workspace",
      workspace,
      workspaceConfig: null,
    });

    const now = new Date(0);
    const environment: Environment = {
      id: "environment-1",
      name: "local",
      description: null,
      driver: "local",
      status: "active",
      config: {},
      envVars: {},
      metadata: null,
      createdAt: now,
      updatedAt: now,
    };
    const lease: EnvironmentLease = {
      id: "lease-1",
      companyId: "company-1",
      environmentId: "environment-1",
      executionWorkspaceId: "execution-workspace-1",
      issueId: "issue-1",
      heartbeatRunId: "run-1",
      status: "active",
      leasePolicy: "ephemeral",
      provider: "local",
      providerLeaseId: null,
      acquiredAt: now,
      lastUsedAt: now,
      expiresAt: null,
      releasedAt: null,
      failureReason: null,
      cleanupStatus: null,
      metadata: null,
      createdAt: now,
      updatedAt: now,
    };

    const record = buildWorkspaceRealizationRecord({ environment, lease, request });

    // The record carries the resolved referenced-project path so the execution target can expose it.
    expect(record.additional).toEqual([
      {
        path: "/managed/project-b",
        projectId: "project-b",
        projectWorkspaceId: "workspace-b",
        repoUrl: "https://example.test/b.git",
        repoRef: "release",
      },
    ]);
    // The anchor stays scalar and unchanged alongside the new plural field.
    expect(record.local.path).toBe("/anchor");
  });

  // Characterization test: this test must pass on the code before and after a
  // pure refactor of the driver-trait lookup. It pins today's behavior so the
  // refactor changes no field the record writes.
  it("selects the provider and summary from the driver's traits", () => {
    const now = new Date(0);
    const workspace = buildRealizedWorkspace();
    const request = buildWorkspaceRealizationRequest({
      adapterType: "codex",
      companyId: "company-1",
      environmentId: "environment-1",
      executionWorkspaceId: "execution-workspace-1",
      issueId: "issue-1",
      heartbeatRunId: "run-1",
      requestedMode: "shared_workspace",
      workspace,
      workspaceConfig: null,
    });
    const lease: EnvironmentLease = {
      id: "lease-1",
      companyId: "company-1",
      environmentId: "environment-1",
      executionWorkspaceId: "execution-workspace-1",
      issueId: "issue-1",
      heartbeatRunId: "run-1",
      status: "active",
      leasePolicy: "ephemeral",
      provider: null,
      providerLeaseId: null,
      acquiredAt: now,
      lastUsedAt: now,
      expiresAt: null,
      releasedAt: null,
      failureReason: null,
      cleanupStatus: null,
      metadata: null,
      createdAt: now,
      updatedAt: now,
    };
    function buildEnvironment(driver: string): Environment {
      return {
        id: "environment-1",
        name: "env",
        description: null,
        driver: driver as Environment["driver"],
        status: "active",
        config: {},
        envVars: {},
        metadata: null,
        createdAt: now,
        updatedAt: now,
      };
    }

    const cases: Array<{
      driver: string;
      provider: string | null;
      summary: string;
    }> = [
      {
        driver: "local",
        provider: "local",
        summary: "Local workspace realized at /anchor.",
      },
      {
        driver: "ssh",
        provider: "ssh",
        summary: "SSH workspace realized at user@host:22:/anchor.",
      },
      {
        driver: "sandbox",
        provider: null,
        summary: "Sandbox workspace realized at /.",
      },
      {
        driver: "plugin",
        provider: null,
        summary: "Plugin workspace realized at /anchor.",
      },
      // An unknown driver string falls back to the "local" trait row: provider "local".
      {
        driver: "unknown-driver",
        provider: "local",
        summary: "Local workspace realized at /anchor.",
      },
    ];

    for (const testCase of cases) {
      const record = buildWorkspaceRealizationRecord({
        environment: buildEnvironment(testCase.driver),
        lease,
        request,
      });
      expect(record.provider).toBe(testCase.provider);
      expect(record.summary).toBe(testCase.summary);
    }
  });

  it("reads the in_place mode from the lease metadata", () => {
    const now = new Date(0);
    const workspace = buildRealizedWorkspace();
    const request = buildWorkspaceRealizationRequest({
      adapterType: "codex",
      companyId: "company-1",
      environmentId: "environment-1",
      executionWorkspaceId: "execution-workspace-1",
      issueId: "issue-1",
      heartbeatRunId: "run-1",
      requestedMode: "shared_workspace",
      workspace,
      workspaceConfig: null,
    });
    const lease: EnvironmentLease = {
      id: "lease-1",
      companyId: "company-1",
      environmentId: "environment-1",
      executionWorkspaceId: "execution-workspace-1",
      issueId: "issue-1",
      heartbeatRunId: "run-1",
      status: "active",
      leasePolicy: "ephemeral",
      provider: null,
      providerLeaseId: null,
      acquiredAt: now,
      lastUsedAt: now,
      expiresAt: null,
      releasedAt: null,
      failureReason: null,
      cleanupStatus: null,
      metadata: { workspaceRealization: { mode: "in_place" } },
      createdAt: now,
      updatedAt: now,
    };
    const environment: Environment = {
      id: "environment-1",
      name: "env",
      description: null,
      driver: "sandbox",
      status: "active",
      config: {},
      envVars: {},
      metadata: null,
      createdAt: now,
      updatedAt: now,
    };

    const record = buildWorkspaceRealizationRecord({ environment, lease, request });

    expect(record.mode).toBe("in_place");
  });

  it("reads a legacy request without additionalSources as an empty array", () => {
    const legacyRequest = {
      version: 1,
      adapterType: "codex",
      companyId: "company-1",
      environmentId: "environment-1",
      executionWorkspaceId: null,
      issueId: null,
      heartbeatRunId: "run-1",
      requestedMode: null,
      source: {
        kind: "project_primary",
        localPath: "/anchor",
        projectId: null,
        projectWorkspaceId: null,
        repoUrl: null,
        repoRef: null,
        strategy: "project_primary",
        branchName: null,
        worktreePath: null,
      },
      runtimeOverlay: {
        provisionCommand: null,
        teardownCommand: null,
        cleanupCommand: null,
        workspaceRuntime: null,
      },
    };

    const parsed = readWorkspaceRealizationRequest(legacyRequest);

    expect(parsed).not.toBeNull();
    expect(parsed?.additionalSources).toEqual([]);
    expect(parsed?.runtimeOverlay.runtimeProvisionCommand).toBeNull();
  });
});

describe("realizeExecutionWorkspace with an exact existing branch", () => {
  function realizeExistingBranch(
    repoRoot: string,
    existingBranch: string,
    strategyOverrides: Record<string, unknown> = {},
    recordedBranchOwnership: Parameters<typeof realizeExecutionWorkspace>[0]["recordedBranchOwnership"] = null,
  ) {
    return realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          existingBranch,
          ...strategyOverrides,
        },
      },
      issue: {
        id: "issue-pr-prep",
        identifier: "PAP-9001",
        title: "Prepare pull request for an existing branch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
      recordedBranchOwnership,
    });
  }

  function restoreExistingBranch(
    repoRoot: string,
    workspace: RealizedExecutionWorkspace,
    metadata: Record<string, unknown>,
  ) {
    return ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: workspace.repoRef,
      },
      workspace: {
        id: "execution-workspace-existing-branch",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: workspace.cwd,
        providerRef: workspace.worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: workspace.repoRef,
        branchName: workspace.branchName,
        metadata,
      },
      issue: {
        id: "issue-pr-prep",
        identifier: "PAP-9001",
        title: "Restore an existing-branch pull request workspace",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });
  }

  async function createBranchWithCommit(repoRoot: string, branchName: string, fileName: string) {
    const baseBranch = await readGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    await runGit(repoRoot, ["checkout", "-b", branchName]);
    await fs.writeFile(path.join(repoRoot, fileName), `${fileName}\n`, "utf8");
    await runGit(repoRoot, ["add", fileName]);
    await runGit(repoRoot, ["commit", "-m", `Add ${fileName}`]);
    await runGit(repoRoot, ["checkout", baseBranch]);
    return readGit(repoRoot, ["rev-parse", branchName]);
  }

  // Puts a `git` wrapper first on PATH that fails the first invocation whose
  // arguments contain `argvFragment` with exit code 128, then runs the real git.
  async function installGitFailOnceShim(argvFragment: string) {
    const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
    const shimDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-git-fail-once-"));
    const flagPath = path.join(shimDir, "fail-once");
    await fs.writeFile(flagPath, "", "utf8");
    await fs.writeFile(
      path.join(shimDir, "git"),
      [
        "#!/bin/sh",
        `case " $* " in *"${argvFragment}"*) if [ -e "${flagPath}" ]; then rm -f "${flagPath}"; echo "fatal: injected git failure" >&2; exit 128; fi;; esac`,
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ""}`;
    return {
      fired: () => !existsSync(flagPath),
      restore: async () => {
        process.env.PATH = previousPath;
        await fs.rm(shimDir, { recursive: true, force: true });
      },
    };
  }

  // Each of these git failures clears on its own: the first attempt fails
  // with a reason recovery retries, and a plain second attempt succeeds.
  it("retries an exact-branch attach after `git worktree add` fails once", async () => {
    const repoRoot = await createTempRepo();
    await createBranchWithCommit(repoRoot, "feature/attach-once", "attach.txt");
    const shim = await installGitFailOnceShim("worktree add");
    try {
      await expect(realizeExistingBranch(repoRoot, "feature/attach-once")).rejects.toMatchObject({
        code: "workspace_validation_failed",
        resultJson: { workspaceValidation: expect.objectContaining({ reason: "existing_branch_attach_failed" }) },
      });
      expect(shim.fired()).toBe(true);
    } finally {
      await shim.restore();
    }

    const workspace = await realizeExistingBranch(repoRoot, "feature/attach-once");
    expect(await readGit(workspace.cwd, ["branch", "--show-current"])).toBe("feature/attach-once");
  });

  it("retries a persisted worktree after the git dir read exits nonzero once", async () => {
    const repoRoot = await createTempRepo();
    await createBranchWithCommit(repoRoot, "feature/inspect-once", "inspect.txt");
    const workspace = await realizeExistingBranch(repoRoot, "feature/inspect-once");
    const metadata = { createdByRuntime: false, gitBranchOwnershipVersion: 1 };
    const shim = await installGitFailOnceShim("rev-parse --absolute-git-dir");
    try {
      await expect(restoreExistingBranch(repoRoot, workspace, metadata)).rejects.toMatchObject({
        code: "workspace_validation_failed",
        resultJson: {
          workspaceValidation: expect.objectContaining({
            reason: "git_worktree_not_reusable",
            reasonCode: "git_inspection_failed",
          }),
        },
      });
      expect(shim.fired()).toBe(true);
    } finally {
      await shim.restore();
    }

    const restored = await restoreExistingBranch(repoRoot, workspace, metadata);
    expect(restored?.cwd).toBe(workspace.cwd);
  });

  it.skipIf(process.getuid?.() === 0)(
    "retries a persisted worktree after its registration gitdir is unreadable once",
    async () => {
      const repoRoot = await createTempRepo();
      await createBranchWithCommit(repoRoot, "feature/gitdir-once", "gitdir.txt");
      const workspace = await realizeExistingBranch(repoRoot, "feature/gitdir-once");
      const metadata = { createdByRuntime: false, gitBranchOwnershipVersion: 1 };
      const adminGitdir = path.join(await readGit(workspace.cwd, ["rev-parse", "--absolute-git-dir"]), "gitdir");
      await fs.chmod(adminGitdir, 0o000);
      try {
        await expect(restoreExistingBranch(repoRoot, workspace, metadata)).rejects.toMatchObject({
          code: "workspace_validation_failed",
          resultJson: {
            workspaceValidation: expect.objectContaining({
              reason: "git_worktree_not_reusable",
              reasonCode: "git_inspection_failed",
            }),
          },
        });
      } finally {
        await fs.chmod(adminGitdir, 0o644);
      }

      const restored = await restoreExistingBranch(repoRoot, workspace, metadata);
      expect(restored?.cwd).toBe(workspace.cwd);
    },
  );

  it("attaches an isolated worktree checked out on exactly the requested branch", async () => {
    const repoRoot = await createTempRepo();
    const branchTip = await createBranchWithCommit(repoRoot, "feature/preexisting-work", "existing.txt");

    const workspace = await realizeExistingBranch(repoRoot, "feature/preexisting-work");

    expect(workspace.strategy).toBe("git_worktree");
    expect(workspace.branchName).toBe("feature/preexisting-work");
    // The worktree is freshly created, but the pinned branch pre-existed and
    // stays operator-owned so terminal cleanup never deletes it.
    expect(workspace.created).toBe(true);
    expect(workspace.branchCreatedByRuntime).toBe(false);
    expect(workspace.cwd).not.toBe(repoRoot);
    expect(workspace.cwd).toContain(path.join(".paperclip", "worktrees"));
    expect(await readGit(workspace.cwd, ["branch", "--show-current"])).toBe("feature/preexisting-work");
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(branchTip);
    expect(await readGit(repoRoot, ["rev-parse", "feature/preexisting-work"])).toBe(branchTip);
  });

  it("reuses a registered legacy worktree that already has the branch checked out", async () => {
    const repoRoot = await createTempRepo();
    const branchTip = await createBranchWithCommit(repoRoot, "feature/legacy-checkout", "legacy.txt");
    const legacyPath = path.join(repoRoot, ".worktrees", "legacy-checkout");
    await runGit(repoRoot, ["worktree", "add", legacyPath, "feature/legacy-checkout"]);

    const workspace = await realizeExistingBranch(repoRoot, "feature/legacy-checkout");

    expect(workspace.cwd).toBe(await fs.realpath(legacyPath));
    expect(workspace.branchName).toBe("feature/legacy-checkout");
    expect(workspace.created).toBe(false);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(branchTip);
    expect(await readGit(repoRoot, ["rev-parse", "feature/legacy-checkout"])).toBe(branchTip);
  });

  it("does not let exact-branch reuse inherit runtime ownership", async () => {
    const repoRoot = await createTempRepo();
    await createBranchWithCommit(repoRoot, "feature/operator-owned-reuse", "operator-reuse.txt");
    const legacyPath = path.join(repoRoot, ".worktrees", "operator-owned-reuse");
    await runGit(repoRoot, ["worktree", "add", legacyPath, "feature/operator-owned-reuse"]);

    const workspace = await realizeExistingBranch(
      repoRoot,
      "feature/operator-owned-reuse",
      {},
      {
        branchName: "feature/operator-owned-reuse",
        createdByRuntime: true,
      },
    );

    expect(workspace.created).toBe(false);
    expect(workspace.branchCreatedByRuntime).toBe(false);
  });

  it("fails closed when the requested branch does not exist and creates nothing", async () => {
    const repoRoot = await createTempRepo();

    await expect(realizeExistingBranch(repoRoot, "feature/never-created")).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "existing_branch_not_found",
          requestedExistingBranch: "feature/never-created",
        }),
      },
    });

    expect(await readGit(repoRoot, ["branch", "--list", "feature/never-created"])).toBe("");
    expect(
      existsSync(path.join(repoRoot, ".paperclip", "worktrees", "feature", "never-created")),
    ).toBe(false);
  });

  // SUP-24409: a card's workspace row names its delivery branch, so exact-branch realization refuses
  // integration and release branches and the repo's default/base refs.
  const protectedBranchRefusal = (requestedExistingBranch: string) => ({
    code: "workspace_validation_failed",
    resultJson: {
      workspaceValidation: expect.objectContaining({ reason: "existing_branch_is_protected", requestedExistingBranch }),
    },
  });

  it("refuses to attach the fork's fold branch and creates no worktree", async () => {
    const repoRoot = await createTempRepo();
    await createBranchWithCommit(repoRoot, "fold/tea-patches-v2026.722.0", "fold.txt");

    await expect(realizeExistingBranch(repoRoot, "fold/tea-patches-v2026.722.0"))
      .rejects.toMatchObject(protectedBranchRefusal("fold/tea-patches-v2026.722.0"));
    expect(existsSync(path.join(repoRoot, ".paperclip", "worktrees", "fold"))).toBe(false);
  });

  it("refuses to attach the remote's default branch", async () => {
    const { repoRoot } = await createTempRepoWithRemote("trunk");
    await runGit(repoRoot, ["remote", "set-head", "origin", "trunk"]);
    await runGit(repoRoot, ["checkout", "-b", "work"]);

    await expect(realizeExistingBranch(repoRoot, "trunk")).rejects.toMatchObject(protectedBranchRefusal("trunk"));
  });

  it("refuses to attach the project workspace's repo ref", async () => {
    const repoRoot = await createTempRepo();
    await createBranchWithCommit(repoRoot, "develop", "develop.txt");

    await expect(realizeExecutionWorkspace({
      base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "develop" },
      config: { workspaceStrategy: { type: "git_worktree", existingBranch: "develop" } },
      issue: { id: "issue-pr-prep", identifier: "PAP-9001", title: "Prepare pull request for an existing branch" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    })).rejects.toMatchObject(protectedBranchRefusal("develop"));
  });

  // SUP-24409 (RA round 2): the standard protected classes hold with no configuration naming them.
  it.each([
    "main", "master", "release/1.2", "releases/v1", "hotfix/urgent", "fold/anything", "fold-sync/2026.11",
  ])("refuses to attach the protected branch %s even when no ref configuration names it", async (branch) => {
    const repoRoot = await createTempRepo();
    // `main` is the checked-out branch; `git init` may already have left `master` behind.
    if (branch !== "main") await runGit(repoRoot, ["branch", "-f", branch]);

    await expect(realizeExistingBranch(repoRoot, branch)).rejects.toMatchObject(protectedBranchRefusal(branch));
  });

  it("refuses to attach the repo ref when the project stores it as refs/heads/<branch>", async () => {
    const repoRoot = await createTempRepo();
    await createBranchWithCommit(repoRoot, "develop", "develop.txt");

    await expect(realizeExecutionWorkspace({
      base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "refs/heads/develop" },
      config: { workspaceStrategy: { type: "git_worktree", existingBranch: "develop" } },
      issue: { id: "issue-pr-prep", identifier: "PAP-9001", title: "Prepare pull request for an existing branch" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    })).rejects.toMatchObject(protectedBranchRefusal("develop"));
  });

  it("refuses to attach the strategy's configured base ref", async () => {
    const repoRoot = await createTempRepo();
    await createBranchWithCommit(repoRoot, "develop", "develop.txt");

    await expect(realizeExistingBranch(repoRoot, "develop", { baseRef: "origin/develop" }))
      .rejects.toMatchObject(protectedBranchRefusal("develop"));
  });

  it("refuses a branch template that renders the strategy's configured base ref", async () => {
    const repoRoot = await createTempRepo();

    await expect(realizeExecutionWorkspace({
      base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
      config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "develop", baseRef: "origin/develop" } },
      issue: { id: "issue-pr-prep", identifier: "PAP-9001", title: "Prepare pull request for an existing branch" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: { workspaceValidation: expect.objectContaining({ reason: "branch_template_matches_default_branch", branchName: "develop" }) },
    });
  });

  it("refuses a branch template that renders a protected branch and creates no worktree", async () => {
    const repoRoot = await createTempRepo();

    await expect(realizeExecutionWorkspace({
      base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
      config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "release/{{issue.identifier}}" } },
      issue: { id: "issue-pr-prep", identifier: "PAP-9001", title: "Prepare pull request for an existing branch" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: { workspaceValidation: expect.objectContaining({ reason: "branch_template_matches_default_branch", branchName: "release/PAP-9001" }) },
    });
    expect(await readGit(repoRoot, ["branch", "--list", "release/PAP-9001"])).toBe("");
  });

  it.each([
    "main", "master", "release/1.2", "releases/v1", "hotfix/urgent", "fold/anything", "fold-sync/2026.11",
  ])("refuses a branch template that renders the protected branch %s with no ref configuration naming it", async (branch) => {
    const repoRoot = await createTempRepo();

    await expect(realizeExecutionWorkspace({
      base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
      config: { workspaceStrategy: { type: "git_worktree", branchTemplate: branch } },
      issue: { id: "issue-pr-prep", identifier: "PAP-9001", title: "Prepare pull request for an existing branch" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: { workspaceValidation: expect.objectContaining({ reason: "branch_template_matches_default_branch", branchName: branch }) },
    });
  });

  it("refuses a branch template that renders the remote's default branch", async () => {
    const { repoRoot } = await createTempRepoWithRemote("trunk");
    await runGit(repoRoot, ["remote", "set-head", "origin", "trunk"]);

    await expect(realizeExecutionWorkspace({
      base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
      config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "trunk" } },
      issue: { id: "issue-pr-prep", identifier: "PAP-9001", title: "Prepare pull request for an existing branch" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: { workspaceValidation: expect.objectContaining({ reason: "branch_template_matches_default_branch", branchName: "trunk" }) },
    });
  });

  it("refuses a branch template that renders the project workspace's repo ref", async () => {
    const repoRoot = await createTempRepo();
    await runGit(repoRoot, ["branch", "-f", "develop"]);

    await expect(realizeExecutionWorkspace({
      base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "develop" },
      config: { workspaceStrategy: { type: "git_worktree", branchTemplate: "{{workspace.repoRef}}" } },
      issue: { id: "issue-pr-prep", identifier: "PAP-9001", title: "Prepare pull request for an existing branch" },
      agent: { id: "agent-1", name: "Codex Coder", companyId: "company-1" },
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: { workspaceValidation: expect.objectContaining({ reason: "branch_template_matches_default_branch", branchName: "develop" }) },
    });
  });

  it("fails closed instead of reconciling when the managed worktree path holds another branch", async () => {
    const repoRoot = await createTempRepo();
    const branchTip = await createBranchWithCommit(repoRoot, "feature/pinned", "pinned.txt");
    const managedPath = path.join(repoRoot, ".paperclip", "worktrees", "feature/pinned");
    await runGit(repoRoot, ["worktree", "add", "-b", "stale-occupant", managedPath]);

    await expect(realizeExistingBranch(repoRoot, "feature/pinned")).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "existing_branch_worktree_not_reusable",
          requestedExistingBranch: "feature/pinned",
        }),
      },
    });

    expect(await readGit(repoRoot, ["rev-parse", "feature/pinned"])).toBe(branchTip);
    expect(await readGit(managedPath, ["branch", "--show-current"])).toBe("stale-occupant");
  });

  it("never fast-forwards an unstarted exact branch to a newer base ref", async () => {
    const { sourceRepo, remotePath, repoRoot } = await createClonedRepoWithRemote();
    const oldMaster = await readGit(repoRoot, ["rev-parse", "origin/master"]);
    await runGit(repoRoot, ["branch", "feature/frozen", oldMaster]);

    const first = await realizeExistingBranch(repoRoot, "feature/frozen", { baseRef: "origin/master" });
    expect(await readGit(first.cwd, ["rev-parse", "HEAD"])).toBe(oldMaster);

    const newMaster = await advanceRemoteMaster(sourceRepo, remotePath, "advance.txt");
    const reused = await restoreExistingBranch(repoRoot, first, {
      createdByRuntime: false,
      gitBranchOwnershipVersion: 1,
    });

    expect(reused?.cwd).toBe(first.cwd);
    expect(await readGit(first.cwd, ["rev-parse", "HEAD"])).toBe(oldMaster);
    expect(await readGit(repoRoot, ["rev-parse", "feature/frozen"])).toBe(oldMaster);
    expect(newMaster).not.toBe(oldMaster);
  });

  it.each(["forward branch", "detached commit"] as const)(
    "fails closed when an operator-owned persisted worktree moves to a %s",
    async (mismatchKind) => {
      const repoRoot = await createTempRepo();
      const branchName = `feature/operator-owned-${mismatchKind === "forward branch" ? "forward" : "detached"}`;
      const branchTip = await createBranchWithCommit(repoRoot, branchName, "operator-owned-tip.txt");
      const workspace = await realizeExistingBranch(repoRoot, branchName);

      if (mismatchKind === "forward branch") {
        await runGit(workspace.cwd, ["checkout", "-b", `${branchName}-other`]);
      } else {
        await runGit(workspace.cwd, ["checkout", "--detach"]);
      }
      await fs.writeFile(path.join(workspace.cwd, "unexpected-forward-work.txt"), "do not adopt\n", "utf8");
      await runGit(workspace.cwd, ["add", "unexpected-forward-work.txt"]);
      await runGit(workspace.cwd, ["commit", "-m", "Unexpected forward work"]);
      const mismatchedHead = await readGit(workspace.cwd, ["rev-parse", "HEAD"]);

      await expect(restoreExistingBranch(repoRoot, workspace, {
        createdByRuntime: false,
        gitBranchOwnershipVersion: 1,
      })).rejects.toMatchObject({
        code: "workspace_validation_failed",
        resultJson: {
          workspaceValidation: expect.objectContaining({
            reason: mismatchKind === "forward branch" ? "git_worktree_recorded_branch_repointed" : "git_worktree_not_reusable",
            reasonCode: "branch_mismatch",
          }),
        },
      });

      expect(await readGit(repoRoot, ["rev-parse", `refs/heads/${branchName}`])).toBe(branchTip);
      expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(mismatchedHead);
      if (mismatchKind === "detached commit") {
        expect(await readGit(workspace.cwd, ["branch", "--show-current"])).toBe("");
      } else {
        expect(await readGit(workspace.cwd, ["branch", "--show-current"])).toBe(`${branchName}-other`);
      }
    },
  );

  // The recorded branch of a card's workspace can be re-pointed (for example at
  // its pull request branch) after the worktree was created. A clean worktree
  // left on its original branch is switched instead of refused on every wake.
  it.each([
    ["operator-owned", "same commit", { createdByRuntime: false, gitBranchOwnershipVersion: 1 }],
    ["operator-owned", "ancestor commit", { createdByRuntime: false, gitBranchOwnershipVersion: 1 }],
    ["legacy unversioned", "same commit", { createdByRuntime: true }],
    ["legacy unversioned", "ancestor commit", { createdByRuntime: true }],
  ] as const)(
    "switches a clean %s persisted worktree on the %s to its re-recorded local branch",
    async (_ownership, headRelation, metadata) => {
      const repoRoot = await createTempRepo();
      const recordedBranch = "fm/delivery-branch";
      const recordedTip = await createBranchWithCommit(repoRoot, recordedBranch, "delivery.txt");
      const cardBranch = "PAP-9001-long-card-slug-branch";
      await runGit(repoRoot, headRelation === "same commit" ? ["branch", cardBranch, recordedBranch] : ["branch", cardBranch]);
      const cardTip = await readGit(repoRoot, ["rev-parse", `refs/heads/${cardBranch}`]);
      const workspace = await realizeExistingBranch(repoRoot, cardBranch);

      const restored = await restoreExistingBranch(
        repoRoot,
        { ...workspace, branchName: recordedBranch },
        { ...metadata },
      );

      expect(restored?.cwd).toBe(workspace.cwd);
      expect(restored?.branchName).toBe(recordedBranch);
      expect(restored?.warnings).toEqual(expect.arrayContaining([
        expect.stringContaining(`switched the clean worktree to "${recordedBranch}"`),
      ]));
      expect(await readGit(workspace.cwd, ["branch", "--show-current"])).toBe(recordedBranch);
      expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(recordedTip);
      expect(await readGit(repoRoot, ["rev-parse", `refs/heads/${recordedBranch}`])).toBe(recordedTip);
      // The commits on the branch the worktree was parked on stay reachable.
      expect(await readGit(repoRoot, ["rev-parse", `refs/heads/${cardBranch}`])).toBe(cardTip);
    },
  );

  it("creates a re-recorded branch that exists only on origin at the fetched remote tip", async () => {
    const { repoRoot } = await createTempRepoWithRemote();
    const recordedBranch = "fm/remote-only-delivery";
    const remoteTip = await createBranchWithCommit(repoRoot, recordedBranch, "remote-delivery.txt");
    await runGit(repoRoot, ["push", "origin", recordedBranch]);
    await runGit(repoRoot, ["branch", "-D", recordedBranch]);
    await runGit(repoRoot, ["update-ref", "-d", `refs/remotes/origin/${recordedBranch}`]);
    const cardBranch = "PAP-9001-remote-card-slug-branch";
    await runGit(repoRoot, ["branch", cardBranch]);
    const workspace = await realizeExistingBranch(repoRoot, cardBranch);

    const restored = await restoreExistingBranch(
      repoRoot,
      { ...workspace, branchName: recordedBranch },
      { createdByRuntime: false, gitBranchOwnershipVersion: 1 },
    );

    expect(restored?.branchName).toBe(recordedBranch);
    expect(await readGit(workspace.cwd, ["branch", "--show-current"])).toBe(recordedBranch);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(remoteTip);
    expect(await readGit(repoRoot, ["rev-parse", `refs/heads/${cardBranch}`]))
      .toBe(await readGit(repoRoot, ["rev-parse", "main"]));
  });

  it.each(["modified tracked file", "untracked file"] as const)(
    "keeps refusing a re-recorded worktree with a %s and keeps the work",
    async (dirtyKind) => {
      const repoRoot = await createTempRepo();
      const recordedBranch = "fm/dirty-delivery-branch";
      const recordedTip = await createBranchWithCommit(repoRoot, recordedBranch, "delivery.txt");
      const cardBranch = "PAP-9001-dirty-card-slug-branch";
      await runGit(repoRoot, ["branch", cardBranch]);
      const workspace = await realizeExistingBranch(repoRoot, cardBranch);
      const dirtyPath = path.join(workspace.cwd, dirtyKind === "untracked file" ? "scratch.txt" : "README.md");
      await fs.writeFile(dirtyPath, "uncommitted work\n", "utf8");

      await expect(restoreExistingBranch(
        repoRoot,
        { ...workspace, branchName: recordedBranch },
        { createdByRuntime: false, gitBranchOwnershipVersion: 1 },
      )).rejects.toMatchObject({
        code: "workspace_validation_failed",
        resultJson: {
          workspaceValidation: expect.objectContaining({
            reason: "git_worktree_recorded_branch_repointed",
            reasonCode: "branch_mismatch",
          }),
        },
      });

      expect(await readGit(workspace.cwd, ["branch", "--show-current"])).toBe(cardBranch);
      await expect(fs.readFile(dirtyPath, "utf8")).resolves.toBe("uncommitted work\n");
      expect(await readGit(repoRoot, ["rev-parse", `refs/heads/${recordedBranch}`])).toBe(recordedTip);
    },
  );

  function cleanupWorkspaceInput(
    workspace: RealizedExecutionWorkspace,
    repoRoot: string,
    expectedBranchHeadSha: string,
  ) {
    return {
      workspace: {
        companyId: "company-1",
        id: "execution-workspace-1",
        cwd: workspace.cwd,
        providerType: "git_worktree",
        providerRef: workspace.worktreePath,
        branchName: workspace.branchName,
        repoUrl: workspace.repoUrl,
        baseRef: workspace.repoRef,
        projectId: workspace.projectId,
        projectWorkspaceId: workspace.workspaceId,
        sourceIssueId: "issue-pr-prep",
        // Persist ownership the way the heartbeat does: from the branch
        // ownership signal, never from worktree creation.
        metadata: {
          createdByRuntime: workspace.branchCreatedByRuntime,
          gitBranchOwnershipVersion: 1,
        },
      },
      projectWorkspace: {
        cwd: repoRoot,
        cleanupCommand: null,
      },
      expectedBranchHeadSha,
    };
  }

  it("terminal cleanup removes the worktree but preserves the attached pre-existing branch at its tip", async () => {
    const repoRoot = await createTempRepo();
    const branchTip = await createBranchWithCommit(repoRoot, "feature/operator-owned", "operator.txt");

    const workspace = await realizeExistingBranch(repoRoot, "feature/operator-owned");
    expect(workspace.created).toBe(true);
    expect(workspace.branchCreatedByRuntime).toBe(false);

    const cleanup = await cleanupExecutionWorkspaceArtifacts(
      cleanupWorkspaceInput(workspace, repoRoot, branchTip),
    );

    expect(cleanup.cleaned).toBe(true);
    expect(cleanup.warnings).toEqual([]);
    await expect(fs.stat(workspace.cwd)).rejects.toThrow();
    expect(await readGit(repoRoot, ["rev-parse", "refs/heads/feature/operator-owned"])).toBe(branchTip);
  });

  it("treats unversioned legacy ownership as operator-owned during cleanup", async () => {
    const repoRoot = await createTempRepo();
    const branchTip = await createBranchWithCommit(repoRoot, "feature/legacy-owned", "legacy-owned.txt");
    const workspace = await realizeExistingBranch(repoRoot, "feature/legacy-owned");
    const cleanupInput = cleanupWorkspaceInput(workspace, repoRoot, branchTip);

    const cleanup = await cleanupExecutionWorkspaceArtifacts({
      ...cleanupInput,
      workspace: {
        ...cleanupInput.workspace,
        metadata: { createdByRuntime: true },
      },
    });

    expect(cleanup.cleaned).toBe(true);
    expect(cleanup.warnings).toEqual([]);
    await expect(fs.stat(workspace.cwd)).rejects.toThrow();
    expect(await readGit(repoRoot, ["rev-parse", "refs/heads/feature/legacy-owned"])).toBe(branchTip);
  });

  it("terminal cleanup preserves a pre-existing branch pinned via a literal branchTemplate", async () => {
    const repoRoot = await createTempRepo();
    const branchTip = await createBranchWithCommit(repoRoot, "feature/literal-pin", "literal.txt");

    const workspace = await realizeExecutionWorkspace({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      config: {
        workspaceStrategy: {
          type: "git_worktree",
          branchTemplate: "feature/literal-pin",
        },
      },
      issue: {
        id: "issue-pr-prep",
        identifier: "PAP-9002",
        title: "Prepare pull request via a literal branch template",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    });

    expect(workspace.branchName).toBe("feature/literal-pin");
    expect(workspace.created).toBe(true);
    expect(workspace.branchCreatedByRuntime).toBe(false);
    expect(await readGit(workspace.cwd, ["rev-parse", "HEAD"])).toBe(branchTip);

    const cleanup = await cleanupExecutionWorkspaceArtifacts(
      cleanupWorkspaceInput(workspace, repoRoot, branchTip),
    );

    expect(cleanup.cleaned).toBe(true);
    expect(cleanup.warnings).toEqual([]);
    await expect(fs.stat(workspace.cwd)).rejects.toThrow();
    expect(await readGit(repoRoot, ["rev-parse", "refs/heads/feature/literal-pin"])).toBe(branchTip);
  });

  it("restoring a persisted workspace keeps the recorded branch ownership", async () => {
    const repoRoot = await createTempRepo();
    await createBranchWithCommit(repoRoot, "feature/persisted-ownership", "persisted-ownership.txt");
    const first = await realizeExistingBranch(repoRoot, "feature/persisted-ownership");

    const operatorOwned = await restoreExistingBranch(repoRoot, first, { createdByRuntime: false });
    expect(operatorOwned?.branchCreatedByRuntime).toBe(false);

    const legacyOwned = await restoreExistingBranch(repoRoot, first, { createdByRuntime: true });
    expect(legacyOwned?.branchCreatedByRuntime).toBe(false);

    const runtimeOwned = await restoreExistingBranch(repoRoot, first, RUNTIME_OWNED_GIT_BRANCH_METADATA);
    expect(runtimeOwned?.branchCreatedByRuntime).toBe(true);
  });

  it("fails closed instead of recreating a missing branch from unversioned legacy ownership", async () => {
    const repoRoot = await createTempRepo();
    const branchName = "feature/missing-operator-owned";
    await createBranchWithCommit(repoRoot, branchName, "operator-owned.txt");
    const first = await realizeExistingBranch(repoRoot, branchName);

    await runGit(repoRoot, ["worktree", "remove", "--force", first.cwd]);
    await runGit(repoRoot, ["branch", "-D", branchName]);

    await expect(ensurePersistedExecutionWorkspaceAvailable({
      base: {
        baseCwd: repoRoot,
        source: "project_primary",
        projectId: "project-1",
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: "HEAD",
      },
      workspace: {
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        cwd: first.cwd,
        providerRef: first.worktreePath,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        repoUrl: null,
        baseRef: "HEAD",
        branchName,
        metadata: { createdByRuntime: true },
      },
      issue: {
        id: "issue-pr-prep",
        identifier: "PAP-9004",
        title: "Restore a missing operator-owned branch",
      },
      agent: {
        id: "agent-1",
        name: "Codex Coder",
        companyId: "company-1",
      },
    })).rejects.toThrow(`operator-owned branch "${branchName}" no longer exists`);

    await expect(fs.stat(first.cwd)).rejects.toThrow();
    await expect(readGit(repoRoot, ["rev-parse", "--verify", branchName])).rejects.toThrow();
  });

  it("fails closed when an existing branch is pinned on a non-worktree strategy", async () => {
    const repoRoot = await createTempRepo();
    await createBranchWithCommit(repoRoot, "feature/wrong-mode", "wrong-mode.txt");

    await expect(
      realizeExistingBranch(repoRoot, "feature/wrong-mode", { type: "project_primary" }),
    ).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "existing_branch_requires_git_worktree",
        }),
      },
    });
  });
});

describe("pruneExpiredRescueRefs (SUP-15576)", () => {
  // SUP-15576: base-repo rescue refs pin a PRE-EXISTING tip, so the pinned commit's
  // committerdate is the wrong age signal. The pruner must age base-repo refs by the
  // `<stamp>` baked into the ref name, keep aging worktree refs by committerdate, and
  // never touch refs/paperclip/manual-rescue.

  const pruneTempRoots: string[] = [];
  afterEach(async () => {
    while (pruneTempRoots.length > 0) {
      const dir = pruneTempRoots.pop();
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function gitIsolated(cwd: string, args: string[], extraEnv: Record<string, string> = {}): Promise<string> {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        ...extraEnv,
      },
    });
    return stdout.trim();
  }

  async function commitAt(cwd: string, file: string, committerDate?: string): Promise<string> {
    await fs.writeFile(path.join(cwd, file), `${file}\n`, "utf8");
    await gitIsolated(cwd, ["add", file]);
    await gitIsolated(
      cwd,
      ["commit", "-qm", file],
      committerDate ? { GIT_COMMITTER_DATE: committerDate, GIT_AUTHOR_DATE: committerDate } : {},
    );
    return gitIsolated(cwd, ["rev-parse", "HEAD"]);
  }

  async function makeRepo(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "sup15576-prune-"));
    pruneTempRoots.push(root);
    await gitIsolated(root, ["init", "-q", "-b", "main"]);
    await fs.writeFile(path.join(root, "README.md"), "base\n", "utf8");
    await gitIsolated(root, ["add", "README.md"]);
    await gitIsolated(root, ["commit", "-qm", "base"]);
    return root;
  }

  const verify = (cwd: string, ref: string) =>
    gitIsolated(cwd, ["rev-parse", "--verify", ref]).catch(() => null);

  it("ages base-repo rescue refs by their name stamp, not the pinned tip's committerdate", async () => {
    const root = await makeRepo();
    // A tip committed long ago... and a tip committed now.
    const oldTip = await commitAt(root, "old", "2020-01-01T00:00:00Z");
    const freshTip = await commitAt(root, "fresh");

    // Old stamp but fresh tip → the ref is old by its stamp, so it must be pruned.
    await gitIsolated(root, ["update-ref", "refs/paperclip/rescue/base-repo/20200101T000000Z/head", freshTip]);
    // Fresh stamp but old tip → the ref is fresh by its stamp, so it must survive.
    const nowStamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    await gitIsolated(root, ["update-ref", `refs/paperclip/rescue/base-repo/${nowStamp}/head`, oldTip]);
    // Undatable base-repo ref (no `<stamp>` prefix) → skipped, never pruned.
    await gitIsolated(root, ["update-ref", "refs/paperclip/rescue/base-repo/undatable/head", oldTip]);

    await pruneExpiredRescueRefs(root);

    expect(await verify(root, "refs/paperclip/rescue/base-repo/20200101T000000Z/head")).toBe(null);
    expect(await verify(root, `refs/paperclip/rescue/base-repo/${nowStamp}/head`)).toBe(oldTip);
    expect(await verify(root, "refs/paperclip/rescue/base-repo/undatable/head")).toBe(oldTip);
  });

  it("still ages worktree rescue refs by committerdate (regression)", async () => {
    const root = await makeRepo();
    const oldTip = await commitAt(root, "old", "2020-01-01T00:00:00Z");
    const freshTip = await commitAt(root, "fresh");

    await gitIsolated(root, ["update-ref", "refs/paperclip/rescue/ws-old", oldTip]);
    await gitIsolated(root, ["update-ref", "refs/paperclip/rescue/ws-new", freshTip]);

    await pruneExpiredRescueRefs(root);

    expect(await verify(root, "refs/paperclip/rescue/ws-old")).toBe(null);
    expect(await verify(root, "refs/paperclip/rescue/ws-new")).toBe(freshTip);
  });

  it("never touches refs/paperclip/manual-rescue, even when it pins an old tip", async () => {
    const root = await makeRepo();
    const oldTip = await commitAt(root, "old", "2020-01-01T00:00:00Z");

    await gitIsolated(root, ["update-ref", "refs/paperclip/manual-rescue/operator/record", oldTip]);
    // Seed an expired base-repo ref so the pruner actually runs its sweep.
    await gitIsolated(root, ["update-ref", "refs/paperclip/rescue/base-repo/20200101T000000Z/head", oldTip]);

    await pruneExpiredRescueRefs(root);

    expect(await verify(root, "refs/paperclip/manual-rescue/operator/record")).toBe(oldTip);
    expect(await verify(root, "refs/paperclip/rescue/base-repo/20200101T000000Z/head")).toBe(null);
  });
});

describe("runWorkspaceJobForControl", () => {
  const actor = { id: null, name: "Board", companyId: "company-1" };

  it("reports a failing operator job as an unprocessable job result, not a server error", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-workspace-job-failure-"));
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();
    const jobScript = "console.error('Restored patch differs from exact source'); process.exit(3);";

    try {
      const failure = await runWorkspaceJobForControl({
        actor,
        issue: null,
        workspace: buildWorkspace(workspaceRoot),
        command: {
          name: "Recover retained files",
          command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(jobScript)}`,
        },
        recorder,
      }).then(() => null, (error: unknown) => error);

      expect(failure).toBeInstanceOf(HttpError);
      expect(failure).toMatchObject({
        status: 422,
        message: 'Workspace job "Recover retained files" failed with exit code 3: Restored patch differs from exact source',
        details: { code: "workspace_job_failed", exitCode: 3 },
      });
      expect(operations).toHaveLength(1);
      expect(operations[0]?.result).toMatchObject({ status: "failed", exitCode: 3 });
    } finally {
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("rejects a job without a command as unprocessable", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-workspace-job-missing-"));
    const { recorder, operations } = createWorkspaceOperationRecorderDouble();

    try {
      await expect(runWorkspaceJobForControl({
        actor,
        issue: null,
        workspace: buildWorkspace(workspaceRoot),
        command: { name: "Empty job" },
        recorder,
      })).rejects.toMatchObject({ status: 422, message: 'Workspace job "Empty job" is missing command' });
      expect(operations).toHaveLength(0);
    } finally {
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});

// Kept at the end of the file so the typecheck baseline line numbers above stay put.
describe("resolveRuntimeProvisionCommand with a pending manifest and a skip marker", () => {
  it("skips the seed command for the non-scoped state directory", async () => {
    const { baseCwd, cwd, workspace } = await createSeedWorktree("paperclip-runtime-provision-pending-skip-");
    try {
      await fs.writeFile(path.join(cwd, ".paperclip", "seed-skip-no-source"), "{}\n");
      await fs.writeFile(
        path.join(cwd, ".paperclip", "seed-manifest.json"),
        completeSeedManifest({ state: "pending", phase: "pending" }),
      );

      expect(resolveRuntimeProvisionCommand({ config: {}, workspace })).toBe("");
    } finally {
      await fs.rm(baseCwd, { recursive: true, force: true });
    }
  });
});

describe("when the managed sandbox is required", () => {
  const actor = { id: "agent-1", name: "Test agent", companyId: "company-1" };
  const issue = { id: "issue-1", identifier: "TEST-1", title: "Workspace setup" };
  const restricted = { getExperimental: async () => ({ enableManagedSandboxOnly: true }) };

  it.each([true, false])("leaves host workspace commands out of setup and cleanup, and fails a job (required: %s)", async (required) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-managed-sandbox-"));
    const previousHome = process.env.PAPERCLIP_HOME, previousInstance = process.env.PAPERCLIP_INSTANCE_ID;
    process.env.PAPERCLIP_HOME = root;
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    const original = await createTempRepo();
    const repoRoot = path.join(root, "instances", "default", "projects", "company-1", "project-1", "repo");
    await fs.cp(original, repoRoot, { recursive: true });
    const marker = (name: string) => path.join(root, `${name}.txt`);
    const touch = (name: string) => `touch ${JSON.stringify(marker(name))}`;
    const ran = (name: string) => existsSync(marker(name));
    const restore = setManagedSandboxFloorSettings(required ? restricted : null);
    try {
      const outside = path.join(root, "other-worktrees");
      const workspace = await realizeExecutionWorkspace({
        base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
        config: { workspaceStrategy: { type: "git_worktree", provisionCommand: touch("provision"), worktreeParentDir: outside } },
        issue, agent: actor,
      });
      expect(workspace.created).toBe(true);
      expect(ran("provision")).toBe(!required);
      expect(existsSync(outside)).toBe(!required);

      const job = runWorkspaceJobForControl({ actor, issue: null, workspace, command: { name: "Job", command: touch("job") } });
      if (required) await expect(job).rejects.toMatchObject({ status: 403, details: { code: "managed_sandbox_host_command_unavailable" } });
      else await job;
      expect(ran("job")).toBe(!required);

      const saved = {
        id: "execution-workspace-1", companyId: "company-1", cwd: workspace.cwd, providerType: "git_worktree",
        providerRef: workspace.worktreePath, branchName: workspace.branchName, repoUrl: null, baseRef: workspace.repoRef,
        projectId: "project-1", projectWorkspaceId: "workspace-1", sourceIssueId: "issue-1",
        metadata: { createdByRuntime: true, gitBranchOwnershipVersion: 1 },
      };
      const cleanup = await cleanupExecutionWorkspaceArtifacts({
        workspace: saved, projectWorkspace: { cwd: repoRoot, cleanupCommand: touch("project-cleanup") },
        cleanupCommand: touch("cleanup"), teardownCommand: touch("teardown"),
      });
      expect(cleanup).toMatchObject({ cleaned: true, warnings: [] });
      for (const name of ["project-cleanup", "cleanup", "teardown"]) expect(ran(name), name).toBe(!required);

      const other = path.join(root, "other-folder");
      await fs.mkdir(other);
      const local = { ...saved, cwd: other, providerRef: other, providerType: "local_fs", branchName: null };
      const reopened = await ensurePersistedExecutionWorkspaceAvailable({
        base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
        workspace: { ...local, mode: "isolated_workspace", strategyType: "project_primary" }, issue, agent: actor,
      });
      expect(reopened === null).toBe(required);
      await cleanupExecutionWorkspaceArtifacts({ workspace: local, projectWorkspace: { cwd: repoRoot, cleanupCommand: null } });
      // The fork's local-filesystem safety boundary retains runtime-created
      // directories outside its managed roots even when host commands are allowed.
      expect(existsSync(other)).toBe(true);
    } finally {
      restore();
      if (previousHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previousHome;
      if (previousInstance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID; else process.env.PAPERCLIP_INSTANCE_ID = previousInstance;
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(original, { recursive: true, force: true });
    }
  });

  it.each([true, false])("deletes the finished branch of a worktree (required: %s)", async (required) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-managed-sandbox-")));
    vi.stubEnv("PAPERCLIP_HOME", root);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
    const original = await createTempRepo();
    const repoRoot = path.join(root, "instances", "default", "projects", "company-1", "project-1", "repo");
    await fs.cp(original, repoRoot, { recursive: true });
    const restore = setManagedSandboxFloorSettings(required ? restricted : null);
    try {
      const workspace = await realizeExecutionWorkspace({
        base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
        config: { workspaceStrategy: { type: "git_worktree" } }, issue, agent: actor,
      });
      const left = path.join(root, "instances", "default", "projects", "company-1", ".paperclip-branch-delete-left");
      await fs.mkdir(left);
      await fs.utimes(left, 0, 0);
      const cleanup = await cleanupExecutionWorkspaceArtifacts({
        workspace: {
          id: "execution-workspace-1", companyId: "company-1", cwd: workspace.cwd, providerType: "git_worktree",
          providerRef: workspace.worktreePath, branchName: workspace.branchName, repoUrl: null, baseRef: workspace.repoRef,
          projectId: "project-1", projectWorkspaceId: "workspace-1", sourceIssueId: "issue-1",
          metadata: { createdByRuntime: true, gitBranchOwnershipVersion: 1 },
        },
        projectWorkspace: { cwd: repoRoot, cleanupCommand: null },
        expectedBranchHeadSha: await readGit(workspace.cwd, ["rev-parse", "HEAD"]),
      });
      expect(cleanup).toMatchObject({ cleaned: true, warnings: [] });
      expect(await readGit(repoRoot, ["branch", "--list", workspace.branchName!])).toBe("");
      expect(await fs.readdir(path.join(root, "instances", "default", "projects", "company-1"))).toEqual(["project-1"]);
    } finally {
      restore();
      vi.unstubAllEnvs();
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(original, { recursive: true, force: true });
    }
  });

  it("rejects a saved ref that Git would read as an option", async () => {
    const repoRoot = await createTempRepo();
    try {
      await expect(realizeExecutionWorkspace({
        base: { baseCwd: repoRoot, source: "project_primary", projectId: "project-1", workspaceId: "workspace-1", repoUrl: null, repoRef: "HEAD" },
        config: { workspaceStrategy: { type: "git_worktree", baseRef: "--quiet" } }, issue, agent: actor,
      })).rejects.toThrow('must not start with "-"');
    } finally { await fs.rm(repoRoot, { recursive: true, force: true }); }
  });
});
