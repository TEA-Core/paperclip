import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, executionWorkspaces, issues, projects, summarySlots } from "@paperclipai/db";
import { unprocessable } from "../errors.js";
import { materializeIsolatedTaskDirectory } from "./isolated-task-directory.js";
import { parseProjectExecutionWorkspacePolicy } from "./execution-workspace-policy.js";
import {
  bumpExecutionWorkspaceLifecycleGeneration,
  executionWorkspaceService,
} from "./execution-workspaces.js";
import { withExecutionWorkspaceLifecycleLock } from "./execution-workspace-lifecycle-lock.js";
import { instanceSettingsService } from "./instance-settings.js";
import {
  SUMMARY_NONGIT_CREATED_BY_RUNTIME,
  SUMMARY_NONGIT_METADATA_KEY,
  isRealSummaryNonGitWorkspacePath,
  summaryNonGitRoot,
} from "./summary-non-git-path.js";

const execFileAsync = promisify(execFile);

/**
 * Cwd OpenCode uses for `agent_default` when the adapter has no configured cwd:
 * the server workspace cwd, else adapter `cwd`, else the process cwd
 * (`packages/adapters/opencode-local/src/server/execute.ts`). With an issue and
 * no configured cwd the server cwd is the isolated task directory under the
 * instance root, not a label. A configured adapter cwd replaces that.
 */
export async function realizedAgentDefaultCwd(input: {
  agentId: string;
  companyId: string;
  issueId: string;
  adapterConfig: unknown;
}): Promise<string> {
  const configured = readConfiguredCwd(input.adapterConfig);
  if (configured) {
    const resolved = path.resolve(configured);
    await mkdir(resolved, { recursive: true });
    return resolved;
  }
  return materializeIsolatedTaskDirectory({
    companyId: input.companyId,
    issueId: input.issueId,
  });
}

/** True when `git -C cwd rev-parse --git-dir` succeeds, including via a parent. */
export async function cwdIsGitRepo(cwd: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["-C", cwd, "rev-parse", "--git-dir"], {
      timeout: 10_000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export type ProjectSummaryWorkspaceChoice =
  | { kind: "agent_default" }
  | { kind: "dedicated_non_git" };

/**
 * Project-scoped summary cards must not run in the shared checkout.
 * `agent_default` only when the cwd that preference would realize is not a
 * git repo. Otherwise a dedicated non-git directory. Omitting workspace keys
 * is not a choice: that lets the record-only default assign `git_worktree`.
 */
export async function chooseProjectSummaryWorkspace(
  db: Db,
  input: { companyId: string; projectId: string; agentId: string; issueId: string },
): Promise<ProjectSummaryWorkspaceChoice> {
  const [agent] = await db
    .select({ adapterConfig: agents.adapterConfig })
    .from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)));
  const [project] = await db
    .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
    .from(projects)
    .where(and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId)));
  const policy = parseProjectExecutionWorkspacePolicy(project?.executionWorkspacePolicy);
  const isolated = (await instanceSettingsService(db).getExperimental()).enableIsolatedWorkspaces;
  const home = await realizedAgentDefaultCwd({
    agentId: input.agentId,
    companyId: input.companyId,
    issueId: input.issueId,
    adapterConfig: agent?.adapterConfig,
  });
  const homeIsGit = await cwdIsGitRepo(home);
  // Preference is stripped when isolation is off, and refused when the project
  // disallows issue overrides. Either case cannot persist `agent_default`.
  if (!homeIsGit && isolated && policy?.allowIssueOverride !== false) {
    return { kind: "agent_default" };
  }
  return { kind: "dedicated_non_git" };
}

/** Same predicate the creator uses: a project-scoped summary slot owns this generation card. */
export async function isProjectSummaryGenerationIssue(
  db: Db,
  companyId: string,
  issueId: string,
): Promise<boolean> {
  const [slot] = await db
    .select({ id: summarySlots.id })
    .from(summarySlots)
    .where(and(
      eq(summarySlots.companyId, companyId),
      eq(summarySlots.generatingIssueId, issueId),
      eq(summarySlots.scopeKind, "project"),
    ))
    .limit(1);
  return Boolean(slot);
}

/**
 * Provisions outside any checkout. The instance root can itself be a Git repo,
 * so a child of it is not sufficient.
 */
export async function provisionNonGitSummaryDirectory(
  companyId: string,
  issueId: string,
  options?: { unique?: boolean },
): Promise<string> {
  if (await cwdIsGitRepo(os.tmpdir())) {
    throw unprocessable("Cannot provision a non-git summary workspace: temp directory is inside a git checkout", {
      code: "summary_workspace_git_cwd",
    });
  }
  const canonicalTmp = await realpath(os.tmpdir());
  const root = await ensureCanonicalDirectory(path.join(canonicalTmp, path.basename(summaryNonGitRoot())));
  const companyCwd = await ensureContainedDirectory(root, companyId);
  const baseCwd = path.join(companyCwd, issueId);
  if (path.dirname(baseCwd) !== companyCwd) {
    throw unprocessable("Cannot provision a non-git summary workspace outside its company namespace", {
      code: "summary_workspace_invalid_cwd",
    });
  }
  const cwd = options?.unique
    ? await mkdtemp(`${baseCwd}-`)
    : await ensureCanonicalDirectory(baseCwd);
  const canonicalCwd = options?.unique ? await verifyCanonicalDirectory(cwd) : cwd;
  if (path.dirname(canonicalCwd) !== companyCwd || await cwdIsGitRepo(canonicalCwd)) {
    throw unprocessable("Provisioned summary workspace is inside a git checkout", {
      code: "summary_workspace_git_cwd",
      cwd: canonicalCwd,
    });
  }
  return canonicalCwd;
}

async function ensureContainedDirectory(parent: string, child: string): Promise<string> {
  const candidate = path.join(parent, child);
  if (path.dirname(candidate) !== parent) {
    throw unprocessable("Cannot provision a non-git summary workspace outside its namespace", {
      code: "summary_workspace_invalid_cwd",
    });
  }
  return ensureCanonicalDirectory(candidate);
}

async function ensureCanonicalDirectory(candidate: string): Promise<string> {
  await mkdir(candidate, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  return verifyCanonicalDirectory(candidate);
}

async function verifyCanonicalDirectory(candidate: string): Promise<string> {
  const entry = await lstat(candidate);
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw unprocessable("Cannot provision a non-git summary workspace through a symlink", {
      code: "summary_workspace_invalid_cwd",
      cwd: candidate,
    });
  }
  if (typeof process.getuid === "function"
    && (entry.uid !== process.getuid() || (entry.mode & 0o077) !== 0)) {
    throw unprocessable("Cannot provision a non-git summary workspace through an untrusted directory", {
      code: "summary_workspace_invalid_cwd",
      cwd: candidate,
    });
  }
  const canonical = await realpath(candidate);
  if (canonical !== candidate) {
    throw unprocessable("Cannot provision a non-git summary workspace through a symlink", {
      code: "summary_workspace_invalid_cwd",
      cwd: candidate,
    });
  }
  return canonical;
}

interface SummaryIssueWorkspaceUpdate {
  (
    id: string,
    data: {
      executionWorkspaceId: string;
      projectWorkspaceId: null;
      executionWorkspacePreference: "reuse_existing";
      executionWorkspaceSettings: { mode: "shared_workspace" };
      systemWorkspaceBinding: true;
    },
    dbOrTx: Db,
    postCommitActivityPublications: undefined,
    postCommitActions: undefined,
    options: { bindRuntimeSharedWorkspace: true },
  ): Promise<{ executionWorkspaceId: string | null } | null>;
  (
    id: string,
    data: { assigneeAgentId: string },
  ): Promise<{ executionWorkspaceId: string | null } | null>;
}

/** Bind a fresh project summary card to a local_fs workspace whose cwd is not a git repo. */
export async function bindDedicatedNonGitSummaryWorkspace(
  db: Db,
  updateIssue: SummaryIssueWorkspaceUpdate,
  input: { companyId: string; projectId: string; issueId: string; assigneeAgentId: string },
): Promise<void> {
  const cwd = await provisionNonGitSummaryDirectory(input.companyId, input.issueId);
  let workspaceId: string | null = null;
  const cleanup = async () => {
    if (workspaceId) {
      await db.delete(executionWorkspaces).where(eq(executionWorkspaces.id, workspaceId));
    }
    await rm(cwd, { recursive: true, force: true });
  };
  try {
    const workspace = await executionWorkspaceService(db).create({
      companyId: input.companyId,
      projectId: input.projectId,
      projectWorkspaceId: null,
      sourceIssueId: null,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Summary workspace",
      status: "active",
      cwd,
      repoUrl: null,
      branchName: null,
      providerType: "local_fs",
      metadata: {
        [SUMMARY_NONGIT_CREATED_BY_RUNTIME]: true,
        [SUMMARY_NONGIT_METADATA_KEY]: true,
      },
    });
    if (!workspace) {
      throw unprocessable("Summary workspace was not created", { code: "summary_workspace_create_failed" });
    }
    workspaceId = workspace.id;
    const bound = await updateIssue(
      input.issueId,
      {
        executionWorkspaceId: workspace.id,
        projectWorkspaceId: null,
        executionWorkspacePreference: "reuse_existing",
        executionWorkspaceSettings: { mode: "shared_workspace" },
        systemWorkspaceBinding: true,
      },
      db,
      undefined,
      undefined,
      { bindRuntimeSharedWorkspace: true },
    );
    if (!bound || bound.executionWorkspaceId !== workspace.id) {
      throw unprocessable("Summary workspace binding did not land", {
        code: "summary_workspace_bind_failed",
        issueId: input.issueId,
      });
    }
    const owned = await executionWorkspaceService(db).update(workspace.id, {
      sourceIssueId: input.issueId,
    });
    if (!owned || owned.sourceIssueId !== input.issueId) {
      throw unprocessable("Summary workspace was not owned by the generation card", {
        code: "summary_workspace_owner_failed",
        issueId: input.issueId,
      });
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  let assigned: { executionWorkspaceId: string | null } | null;
  try {
    assigned = await updateIssue(input.issueId, {
      assigneeAgentId: input.assigneeAgentId,
    });
  } catch (error) {
    const [persisted] = await db.select({ assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.id, input.issueId));
    if (persisted?.assigneeAgentId !== input.assigneeAgentId) await cleanup();
    throw error;
  }
  if (!assigned) {
    await cleanup();
    throw unprocessable("Summary generation card assignment did not land", {
      code: "summary_workspace_assignment_failed",
      issueId: input.issueId,
    });
  }
}

/**
 * Re-open the same workspace row onto a fresh non-git directory. Does not insert
 * a row. Returns false when the issue is not a project summary card.
 */
export async function restoreArchivedProjectSummaryWorkspace(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    workspaceId: string;
  },
): Promise<boolean> {
  let provisionedCwd: string | null = null;
  try {
    const restored = await withExecutionWorkspaceLifecycleLock(db, input.workspaceId, async (tx) => {
      if (!(await isProjectSummaryGenerationIssue(tx as unknown as Db, input.companyId, input.issueId))) return false;
      const [workspace] = await tx
        .select()
        .from(executionWorkspaces)
        .where(and(
          eq(executionWorkspaces.id, input.workspaceId),
          eq(executionWorkspaces.companyId, input.companyId),
          eq(executionWorkspaces.sourceIssueId, input.issueId),
        ));
      if (!workspace || workspace.status !== "archived") return false;
      provisionedCwd = await provisionNonGitSummaryDirectory(input.companyId, input.issueId, { unique: true });
      // Keep stored ownership. An unowned row is restored off the shared
      // checkout, but it must not become runtime-created.
      const metadata = bumpExecutionWorkspaceLifecycleGeneration(workspace.metadata);
      const [updated] = await tx
        .update(executionWorkspaces)
        .set({
          status: "active",
          cwd: provisionedCwd,
          providerType: "local_fs",
          strategyType: "project_primary",
          branchName: null,
          repoUrl: null,
          mode: "shared_workspace",
          cleanupReason: null,
          closedAt: null,
          metadata,
          updatedAt: new Date(),
        })
        .where(and(
          eq(executionWorkspaces.id, workspace.id),
          eq(executionWorkspaces.companyId, input.companyId),
          eq(executionWorkspaces.status, "archived"),
        ))
        .returning({ id: executionWorkspaces.id });
      return Boolean(updated) && await isRealSummaryNonGitWorkspacePath(provisionedCwd);
    });
    if (!restored && provisionedCwd) {
      await rm(provisionedCwd, { recursive: true, force: true });
    }
    return restored;
  } catch (error) {
    if (provisionedCwd) await rm(provisionedCwd, { recursive: true, force: true });
    if (!provisionedCwd && error instanceof Error && error.message === "workspace_source_scope_changed") {
      const [winner] = await db
        .select({
          status: executionWorkspaces.status,
          sourceIssueId: executionWorkspaces.sourceIssueId,
          cwd: executionWorkspaces.cwd,
        })
        .from(executionWorkspaces)
        .where(and(
          eq(executionWorkspaces.id, input.workspaceId),
          eq(executionWorkspaces.companyId, input.companyId),
        ));
      const winnerCwdIsDirectory = winner?.cwd
        ? await lstat(winner.cwd).then((entry) => entry.isDirectory()).catch(() => false)
        : false;
      return Boolean(
        winner?.status === "active"
        && winner.sourceIssueId === input.issueId
        && winner.cwd
        && winnerCwdIsDirectory
        && await isRealSummaryNonGitWorkspacePath(winner.cwd)
        && await isProjectSummaryGenerationIssue(db, input.companyId, input.issueId)
      );
    }
    throw error;
  }
}

function readConfiguredCwd(adapterConfig: unknown): string | null {
  if (!adapterConfig || typeof adapterConfig !== "object" || !("cwd" in adapterConfig)) return null;
  const cwd = adapterConfig.cwd;
  if (typeof cwd !== "string") return null;
  const trimmed = cwd.trim();
  return trimmed.length > 0 ? trimmed : null;
}
