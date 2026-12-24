import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
  ensureSharedGroupTraversalPath,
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
 * True when this issue is a project summary generation card whose bound
 * execution workspace is its dedicated summary folder: summary-marked,
 * `shared_workspace` / `project_primary`, owned by the card itself. A run
 * that reuses that row must stay in shared mode; putting it into the
 * project's isolated `git_worktree` mode makes workspace validation refuse
 * the plain folder before the run starts.
 */
export async function isProjectSummaryWorkspaceReuse(
  db: Db,
  companyId: string,
  issue: { id: string; executionWorkspaceId?: string | null },
): Promise<boolean> {
  if (!issue.executionWorkspaceId) return false;
  if (!(await isProjectSummaryGenerationIssue(db, companyId, issue.id))) return false;
  const [workspace] = await db
    .select({
      mode: executionWorkspaces.mode,
      strategyType: executionWorkspaces.strategyType,
      sourceIssueId: executionWorkspaces.sourceIssueId,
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
    && workspace.sourceIssueId === issue.id
    && workspace.metadata?.[SUMMARY_NONGIT_METADATA_KEY] === true,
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
  // working directory. Give the folder (and its summary-namespace parents)
  // the same shared group ownership the worktree paths get.
  await ensureSharedGroupTraversalPath(cwd, summaryNonGitRoot(), options?.sharedGroupOwnership);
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
