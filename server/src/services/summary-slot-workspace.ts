import { execFile } from "node:child_process";
import fsSync from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { executionWorkspaces, issues, summarySlots } from "@paperclipai/db";
import { unprocessable } from "../errors.js";
import {
  bumpExecutionWorkspaceLifecycleGeneration,
  executionWorkspaceService,
} from "./execution-workspaces.js";
import { withExecutionWorkspaceLifecycleLock } from "./execution-workspace-lifecycle-lock.js";
import {
  SUMMARY_NONGIT_CREATED_BY_RUNTIME,
  SUMMARY_NONGIT_METADATA_KEY,
  isSummaryNonGitWorkspacePath,
  summaryNonGitDirectory,
  summaryNonGitRoot,
} from "./summary-non-git-path.js";
import {
  ensureSharedGroupOwnership,
  type EnsureSharedGroupOwnershipOptions,
} from "./shared-group-ownership.js";

const execFileAsync = promisify(execFile);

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

/**
 * True when this issue's bound execution workspace is its dedicated summary
 * folder: summary-marked, `shared_workspace` / `project_primary`, owned by
 * the card itself, with its directory in the summary namespace. The row is
 * the recognition, not the summary slot: the folder is bound before the
 * slot names the card, and a run in that window must already stay in shared
 * mode. Putting the reuse into the project's isolated `git_worktree` mode
 * makes workspace validation refuse the plain folder before the run starts.
 */
export async function isProjectSummaryWorkspaceReuse(
  db: Db,
  companyId: string,
  issue: { id: string; executionWorkspaceId?: string | null },
): Promise<boolean> {
  if (!issue.executionWorkspaceId) return false;
  const [workspace] = await db
    .select({
      mode: executionWorkspaces.mode,
      strategyType: executionWorkspaces.strategyType,
      providerType: executionWorkspaces.providerType,
      sourceIssueId: executionWorkspaces.sourceIssueId,
      cwd: executionWorkspaces.cwd,
      metadata: executionWorkspaces.metadata,
    })
    .from(executionWorkspaces)
    .where(and(
      eq(executionWorkspaces.id, issue.executionWorkspaceId),
      eq(executionWorkspaces.companyId, companyId),
    ))
    .limit(1);
  return Boolean(
    workspace
    && workspace.mode === "shared_workspace"
    && workspace.strategyType === "project_primary"
    && workspace.providerType === "local_fs"
    && workspace.sourceIssueId === issue.id
    && workspace.metadata?.[SUMMARY_NONGIT_METADATA_KEY] === true
    && workspace.cwd
    && isSummaryNonGitWorkspacePath(workspace.cwd),
  );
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

async function resolveSummarySharedGroupGid(
  options?: EnsureSharedGroupOwnershipOptions,
): Promise<number | null> {
  const groupName = options?.groupName ?? "agents";
  if (options?.resolveGid) return options.resolveGid(groupName);
  try {
    const { stdout } = await execFileAsync("getent", ["group", groupName], {
      timeout: 5_000,
      maxBuffer: 4096,
    });
    const parts = stdout.trim().split(":");
    const gid = parts.length >= 3 ? Number.parseInt(parts[2], 10) : Number.NaN;
    return Number.isNaN(gid) ? null : gid;
  } catch {
    return null;
  }
}

/**
 * Gives every summary-namespace ancestor of `leafParent` (down to and
 * including the namespace root) the shared group plus traverse-only bits:
 * setgid and group execute, never group read or write. A group member can
 * reach the leaf through these directories but cannot replace entries in
 * them. Fail-open, and a no-op when no shared group is configured, matching
 * the leaf ownership call.
 */
async function ensureSummaryParentTraverse(
  leafParent: string,
  options?: EnsureSharedGroupOwnershipOptions,
): Promise<void> {
  const gid = await resolveSummarySharedGroupGid(options);
  if (gid == null) return;
  const root = path.resolve(summaryNonGitRoot());
  const chain: string[] = [];
  let current = path.resolve(leafParent);
  for (;;) {
    chain.push(current);
    if (current === root) break;
    const parent = path.dirname(current);
    if (parent === current || !current.startsWith(root + path.sep)) return;
    current = parent;
  }
  chain.reverse();
  const serverUid = typeof process.getuid === "function" ? process.getuid() : null;
  const openFlags = fsSync.constants.O_RDONLY
    | (fsSync.constants.O_NOFOLLOW ?? 0)
    | (fsSync.constants.O_DIRECTORY ?? 0);
  for (const dir of chain) {
    try {
      const handle = await open(dir, openFlags);
      try {
        const stat = await handle.stat();
        if (!stat.isDirectory() || serverUid == null || stat.uid !== serverUid) return;
        if (stat.gid !== gid) await handle.chown(stat.uid, gid);
        await handle.chmod(((stat.mode & 0o7777) & ~0o70) | 0o2010);
      } finally {
        await handle.close();
      }
    } catch {
      return;
    }
  }
}

/**
 * Provisions outside any checkout. The instance root can itself be a Git repo,
 * so a child of it is not sufficient.
 */
export async function provisionNonGitSummaryDirectory(
  companyId: string,
  issueId: string,
  options?: { unique?: boolean; sharedGroupOwnership?: EnsureSharedGroupOwnershipOptions },
): Promise<string> {
  if (await cwdIsGitRepo(os.tmpdir())) {
    throw unprocessable("Cannot provision a non-git summary workspace: temp directory is inside a git checkout", {
      code: "summary_workspace_git_cwd",
    });
  }
  const baseCwd = summaryNonGitDirectory(companyId, issueId);
  await mkdir(path.dirname(baseCwd), { recursive: true });
  const cwd = options?.unique
    ? await mkdtemp(`${baseCwd}-`)
    : baseCwd;
  if (!options?.unique) await mkdir(cwd, { recursive: true, mode: 0o700 });
  // Split-uid deployments run the agent as a different user in the shared
  // `agents` group; a plain 0700 folder would lock the agent out of its own
  // working directory. The leaf gets the same shared-group ownership call
  // the worktree paths get (fail-open there and here, so a same-uid install
  // without the group is unchanged). The namespace parents get group
  // traverse only, never group write, so a group member cannot replace
  // entries in them.
  await ensureSharedGroupOwnership(cwd, options?.sharedGroupOwnership);
  await ensureSummaryParentTraverse(path.dirname(cwd), options?.sharedGroupOwnership);
  if (await cwdIsGitRepo(cwd)) {
    throw unprocessable("Provisioned summary workspace is inside a git checkout", {
      code: "summary_workspace_git_cwd",
      cwd,
    });
  }
  return cwd;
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
      return Boolean(updated) && isSummaryNonGitWorkspacePath(provisionedCwd);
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
      return Boolean(
        winner?.status === "active"
        && winner.sourceIssueId === input.issueId
        && winner.cwd
        && isSummaryNonGitWorkspacePath(winner.cwd)
        && await isProjectSummaryGenerationIssue(db, input.companyId, input.issueId)
      );
    }
    throw error;
  }
}
