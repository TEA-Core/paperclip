import { deriveProjectDefaultWorkspaceBinding, hasActiveTaskWorkspaceRunHolder, isProjectDerivedWorkspaceBindingStale } from "./project-move-workspace-reconciliation.js";
import { ifGitFails, ifGitGivesNoResult } from "@paperclipai/adapter-utils/server-git";
import { ownTaskRepository, prepareTaskRepository } from "./task-repository-preparation.js";
import { notifyStatusCardIssueChange } from "./status-card-notifications.js";
import { PENDING_FOLDER_NOTICE_KEY } from "./heartbeat/unused-saved-settings.js";
import { permittedHostFolder } from "./managed-sandbox-host-floor.js";
import { effectiveProjectWorkspacePolicy } from "./project-workspace-provider.js";
import { readRemoteWorkspaceAuthority, readWorkspaceProviderBinding, taskWorkspaceSelectionSchema, type TaskWorkspaceSelection, type TaskWorkspaceIntent, hasWorkspaceRestoreFailure, deriveProjectUrlKey, WORKSPACE_OVERVIEW_LINKED_ISSUE_LIMIT } from "@paperclipai/shared";
import { cleanupRemoteWorkspaceAllocation, inspectRemoteWorkspacePersistence, type DestroyRemoteWorkspaceLease } from "./remote-workspace-lifecycle.js";
import { inspectPluginWorkspace, removePluginWorkspace, restorePluginWorkspace, pluginWorkspaceSupportsMergeAncestry, type WorkspaceWorkers } from "./plugin-workspaces.js";
import { pluginWorkspaceReservationHasUsers } from "./plugin-workspace-reservations.js";
import { acquireExecutionWorkspaceLifecycleLock, withExecutionWorkspaceLifecycleLock } from "./execution-workspace-lifecycle-lock.js";
import { measureRunTransaction } from "./execution-transaction-timing.js";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { assertExecutionWorkspaceRecordAccess, assertTaskWorkspaceExecutionAccess, assertTaskWorkspaceSourceProjectAccess } from "./task-workspace-access.js";
import { verifiedRecordedIsolatedRemoteSource, withIsolatedRepositorySourceLock } from "./isolated-remote-workspace-source.js";
import { workspaceSourceIdentities, retainCurrentWorkspaceSource, withWorkspaceSourceLocks } from "./workspace-source-lock.js";
import { localWorkspaceSourcePaths } from "./execution-workspace-source-roots.js";
import { deleteReclaimedSummaryWorkspaceRow } from "./summary-non-git-path.js";
import { expireReconstructableGitWorkspace, gitWorkspaceLastActivityAt, hasPendingGitExpiration, listIssuesUsingGitWorkspace } from "./git-workspace-expiration.js";
import { expireIsolatedTaskDirectory, hasPendingTaskDirectoryRetention, isIsolatedTaskDirectoryWorkspace, isRetryableTaskDirectorySkip,
  mayBeIsolatedTaskDirectoryWorkspace, readTaskDirectoryRetention, restoreIsolatedTaskDirectory, supersedeTaskDirectoryRestorePoint,
  sweepIsolatedTaskDirectories, inspectIsolatedTaskDirectoryFolders, taskDirectoryFoldersForHints, taskDirectoryCandidateFilter, TASK_DIRECTORY_RESTORE_POINT_EXPIRED_WARNING, TASK_DIRECTORY_RETENTION_KEY,
  TASK_DIRECTORY_RETRY_MS } from "./isolated-task-directory-retention.js";
import { hasPendingIsolatedRepositoryRehomeCleanup, isIsolatedRepositoryRehomeCandidate, rehomeExpiredIsolatedRestoration, rehomeIsolatedRepositoryWorkspace, sweepOrphanedIsolatedRepositorySources } from "./isolated-repository-rehome.js";
import { hasPendingNestedCloneMigration, isNestedCloneMigrationCandidate, nextNestedCloneMigrationBatch, pendingNestedCloneMigrationNames, listNestedCloneMigrationNames, migrateNestedRepositoryClone,
  NESTED_CLONE_MIGRATION_RETRY_REASONS, type NestedCloneMigrationRotation } from "./nested-clone-migration.js";
import type { StorageService } from "../storage/types.js";
import { getStorageService } from "../storage/index.js";
import { readGitCacheRestoration, restoreGitCacheBase, recoverGitCacheExpirationLocks, GitCacheRestorationFailure, gitRestorePointExpired,
  classifyWorkspaceRestorationError, type GitCacheRestorationStep, type WorkspaceRestorationFailureKind } from "./git-workspace-restoration.js";

export const GIT_RESTORE_POINT_EXPIRED_WARNING = "The saved state of this workspace expired, so it was reopened as a fresh workspace on its branch. Unpushed and uncommitted work from before it was cleaned up is no longer available.";
import { parseObject } from "../adapters/utils.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";
import { CONTROLLER_PROVISION_COPY_ONLY, workspaceRequiresCopyOnlyProvisioning } from "./workspace-host-provision.js";
import { instanceSettingsService } from "./instance-settings.js";
import { hasRunningHeartbeatRunForIssue } from "./heartbeat-run-issue-lookup.js";
import { taskWorkspaceSelectableCondition } from "./task-workspace-selection.js";
import { bindsRelativesExecutionWorkspace, buildIndependentTaskWorkspaceSettings } from "./task-workspace-lineage.js";
import { executionWorkspaceRepositoryService, canonicalRepositoryRoot } from "./execution-workspace-repositories.js";
import { assertSelectedWorkspaceTrust, type TaskWorkspaceCreationTrustContext } from "./task-repository-acquisition.js";
import { forbidden, conflict, notFound, unprocessable } from "../errors.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { authorizationService, executionWorkspaceReadSqlCondition, projectReadSqlCondition, issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import type { SQL } from "drizzle-orm";
import { nativeSessionProviderEvidence } from "./native-runtime/native-session-resume.js";
import { notifyTerminalWorkspaceWork, TERMINAL_WORKSPACE_PLUGIN_HINT, TERMINAL_WORKSPACE_RETRY_MS, type TerminalWorkspaceTargets } from "./terminal-workspace-work.js";
import {
  clearTerminalWorkspaceRetry, readTerminalWorkspaceRetry, recordTerminalWorkspaceFailure, terminalWorkspaceFailure,
  TERMINAL_WORKSPACE_RETRY_KEY, type TerminalWorkspaceFailure,
  clearTerminalWorkspaceHold, readTerminalWorkspaceHold, recordTerminalWorkspaceHold, terminalWorkspaceRecheckDelayMs,
  TERMINAL_WORKSPACE_HOLD_KEY, type TerminalWorkspaceHold,
} from "./terminal-workspace-retry.js";
import {
  deleteWorkspaceCompactionTrash,
  findRegenerableWorkspaceDirs,
  isLinkedGitWorktree,
  moveWorkspaceDirsToTrash,
  purgeStaleWorkspaceCompactionTrash,
  restoreWorkspaceDirsFromTrash,
} from "./workspace-compaction.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, ne, notExists, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  executionWorkspaces,
  agents,
  heartbeatRuns,
  nativeRunFinalizations,
  environmentLeases,
  workspaceOperations,
  issueComments,
  issueWorkProducts,
  issues,
  projects,
  projectWorkspaces,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import type {
  ExecutionWorkspace,
  ExecutionWorkspaceDeliveryState,
  ExecutionWorkspaceSummary,
  ExecutionWorkspaceCloseAction,
  ExecutionWorkspaceCloseGitReadiness,
  ExecutionWorkspaceCloseReadiness,
  ExecutionWorkspaceConfig,
  WorkspaceOverviewResponse,
  WorkspaceOverviewItem,
  WorkspaceOverviewLinkedIssue,
  WorkspaceRuntimeDesiredState,
  WorkspaceRuntimeService,
  WorkspaceOverviewPrimaryService,
  WorkspaceOverviewQuery,
  GitWorktreeBranchAncestryVerdict,
  IssueRecoveryAction,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import {
  applyIssueExecutionPolicyTransition,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
} from "./issue-execution-policy.js";
import { buildExecutionWorkspaceAdapterConfig, resolveEffectiveWorkspaceStrategyType, gateProjectExecutionWorkspacePolicy, parseIssueExecutionWorkspaceSettings, resolveExecutionWorkspaceMode, parseIssueAssigneeAdapterOverrides, applyDefaultIsolatedExecutionWorkspacePolicy } from "./execution-workspace-policy.js";
import {
  parseProjectExecutionWorkspacePolicy,
  WORKSPACE_PATH_HELD_CODE,
  WORKSPACE_PATH_HELD_REMEDIATION,
} from "./execution-workspace-policy.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { logActivity, logActivityInTransaction, logActivityInTransactionBestEffort, publishActivity, type ActivityPublication, type LogActivityInput } from "./activity-log.js";
import {
  createPullRequestMergeDetailsResolver,
  extractGitHubPullRequestReferences,
  type GitHubPullRequestReference,
  setBoundedPullRequestCacheEntry,
  type PullRequestMergeDetailsResolver,
} from "./github-pull-request-merge.js";
import { createGitHubWorkspaceDeliveryResolver, type GitHubWorkspaceDeliveryResolver, type GitHubWorkspaceDeliveryResult } from "./github-workspace-delivery.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { createGitRemoteAuthProvider, createIssueGitRemoteAuthProvider } from "./git-credentials.js";
import { readProjectWorkspaceRuntimeConfig } from "./project-workspace-runtime-config.js";
import { workspaceGitOperationScheduler } from "./workspace-git-operation-scheduler.js";
import { isRuntimeOwnedGitBranch } from "./execution-workspace-branch-ownership.js";
import {
  listCurrentRuntimeServicesForExecutionWorkspaces,
  listCurrentRuntimeServicesForProjectWorkspaces,
  selectConfiguredRuntimeServiceRows,
} from "./workspace-runtime-read-model.js";
import { detectDefaultBranch, normalizeDefaultBranchForComparison, reclaimRuntimeCreatedSummaryWorkspace } from "./workspace-runtime.js";
import { summaryNonGitReclaimAllowed } from "./summary-non-git-path.js";

export type TaskWorkspaceBindingPatch = Partial<Pick<typeof issues.$inferInsert,
  "executionWorkspaceId" | "projectWorkspaceId" | "executionWorkspacePreference" | "executionWorkspaceSettings"
>>;

type ExecutionWorkspaceRow = typeof executionWorkspaces.$inferSelect;
type WorkspaceRuntimeServiceRow = typeof workspaceRuntimeServices.$inferSelect;
type RuntimeServiceReadDb = Pick<Db, "select">;
type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
const execFileAsync = promisify(execFile);
const TERMINAL_ISSUE_STATUSES = new Set(["done", "cancelled"]);

// Return the timestamp when an issue became terminal. A `done` issue uses
// `completedAt`. A `cancelled` issue uses `cancelledAt`. The reaper cooldown
// measures the age of the terminal transition from this timestamp. Fall back to
// `updatedAt` when the terminal timestamp is null, so an old issue that lacks a
// recorded transition time still gates the cooldown. Return null for a
// non-terminal issue.
function issueTerminalTimestamp(issue: {
  status: string;
  completedAt: Date | null;
  cancelledAt: Date | null;
  updatedAt: Date;
}): Date | null {
  if (issue.status === "done") return issue.completedAt ?? issue.updatedAt;
  if (issue.status === "cancelled") return issue.cancelledAt ?? issue.updatedAt;
  return null;
}

const WORKSPACE_BRANCH_INCOHERENCE_REASON = "git_worktree_branch_incoherence";
const WORKSPACE_VALIDATION_RECOVERY_CAUSE = "workspace_validation_failed";
export const ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON = "issue_terminal";
const TERMINAL_CLEAN_NOTHING_UNIQUE_ARCHIVE_REASON = "terminal, clean, nothing unique";
// A determinate refusal: the worktree no longer matches the delivery the sweep
// verified. Only a change to the worktree or to the recorded workspace state can
// clear it, so the sweep records it once and does not retry it.
const TERMINAL_CLEANUP_WORKTREE_CHANGED_REFUSAL =
  "Refusing terminal workspace cleanup because the git worktree changed after delivery was verified";
const TERMINAL_CLEANUP_WORKTREE_CHANGED_REASON =
  `${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON} | ${TERMINAL_CLEANUP_WORKTREE_CHANGED_REFUSAL}`;

const TERMINAL_CLEANUP_FAILED_ACTION = "execution_workspace.issue_terminal_cleanup_failed";
// SUP-24302: every other terminal cleanup refusal is retried a bounded number
// of times per archive lifecycle, and the wait before each retry doubles. The
// attempt count is the number of cleanup-failure activity rows that carry the
// row's current lifecycle generation, so counting needs no workspace write. A
// new archive lifecycle (a reopen and a later archive) starts a new count.
export const TERMINAL_CLEANUP_MAX_ATTEMPTS = 5;
export const TERMINAL_CLEANUP_RETRY_BACKOFF_BASE_MS = 10 * 60 * 1000;
// A stranded terminal workspace (a determinate refusal, or another refusal at
// the attempt ceiling) is surfaced once per lifecycle generation: a system
// comment on the source issue plus this activity row, which is also the
// idempotency marker. The escalation writes nothing to the workspace row and
// calls no cleanup, removal, release or return path.
export const TERMINAL_CLEANUP_ESCALATED_ACTION = "execution_workspace.issue_terminal_cleanup_escalated";
export const TERMINAL_CLEANUP_ESCALATION_MARKER = "[Terminal workspace cleanup escalation]";
// One escalation pass handles at most this many stranded rows; the next sweep
// continues. Rows that already have an escalation are excluded by the query, so
// they never fill the batch and starve a newly stranded row.
export const TERMINAL_CLEANUP_ESCALATION_BATCH_LIMIT = 100;
const TERMINAL_CLEANUP_ACTOR_ID = "workspace_terminality_reaper";
// Failure text for a cleanup that returns cleaned: false with no warning. That
// refusal records the bare reason "issue_terminal".
const TERMINAL_CLEANUP_NO_DETAIL_FAILURE = "cleanup did not complete";

// A terminal cleanup failure reason: "issue_terminal | <failure>", or the bare
// "issue_terminal" that a refusal with no warning records.
function terminalCleanupFailureReasonSql() {
  return sql<boolean>`(
    ${executionWorkspaces.cleanupReason} = ${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON}
    OR ${executionWorkspaces.cleanupReason} LIKE 'issue_terminal | %'
  )`;
}

// The row's lifecycle generation as jsonb, read the same way as
// readExecutionWorkspaceLifecycleGeneration: a missing or non-number value is 0.
function currentLifecycleGenerationJsonbSql() {
  return sql`CASE
    WHEN jsonb_typeof(${executionWorkspaces.metadata} -> ${EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY}) = 'number'
      THEN ${executionWorkspaces.metadata} -> ${EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY}
    ELSE '0'::jsonb
  END`;
}

// Count, capped at the ceiling, of this lifecycle's activity rows with the given
// action for the outer execution_workspaces row.
function terminalCleanupActivityCountSql(action: string) {
  return sql<number>`(
    SELECT count(*)::int FROM (
      SELECT 1 FROM ${activityLog} cleanup_activity
      WHERE cleanup_activity.company_id = ${executionWorkspaces.companyId}
        AND cleanup_activity.entity_type = 'execution_workspace'
        AND cleanup_activity.entity_id = ${executionWorkspaces.id}::text
        AND cleanup_activity.action = ${action}
        AND cleanup_activity.details -> 'lifecycleGeneration' = ${currentLifecycleGenerationJsonbSql()}
      LIMIT ${TERMINAL_CLEANUP_MAX_ATTEMPTS}
    ) capped_activity
  )`;
}

async function countTerminalCleanupActivity(
  dbOrTx: Db,
  input: { companyId: string; workspaceId: string; action: string; lifecycleGeneration: number },
): Promise<number> {
  const [row] = await dbOrTx
    .select({ count: sql<number>`count(*)::int` })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, input.companyId),
      eq(activityLog.entityType, "execution_workspace"),
      eq(activityLog.entityId, input.workspaceId),
      eq(activityLog.action, input.action),
      sql<boolean>`${activityLog.details} -> 'lifecycleGeneration' = to_jsonb(${input.lifecycleGeneration}::int)`,
    ));
  return row?.count ?? 0;
}

function buildTerminalCleanupEscalationComment(input: {
  workspaceId: string;
  workspaceName: string | null;
  path: string | null;
  branchName: string | null;
  failure: string;
  cause: "determinate_refusal" | "attempt_ceiling";
}): string {
  const lines = [
    TERMINAL_CLEANUP_ESCALATION_MARKER,
    "",
    `The terminal workspace sweep stopped the cleanup of execution workspace ${input.workspaceId}`
      + `${input.workspaceName ? ` (${input.workspaceName})` : ""}.`,
    input.cause === "determinate_refusal"
      ? "The refusal does not clear by itself, so the sweep does not retry it."
      : `The cleanup failed ${TERMINAL_CLEANUP_MAX_ATTEMPTS} times, so the sweep does not retry it.`,
    "",
    `Refusal: ${input.failure}`,
  ];
  if (input.path) lines.push(`Path: ${input.path}`);
  if (input.branchName) lines.push(`Branch: ${input.branchName}`);
  lines.push(
    "",
    "What this means: the workspace stays in cleanup_failed. Its worktree, branch and files stay as they are.",
    "Who looks at it: the board and the assignee of this issue.",
    "How it is removed: only the terminal workspace sweep removes a stranded worktree, and only when its cleanup gate proves that the work landed and the worktree is clean.",
    "This comment does not ask anyone to delete, archive or return the workspace.",
  );
  return lines.join("\n");
}

const SHARED_SESSION_RECORD_ARCHIVE_REASON = "shared session record";
const WORKSPACE_REAPER_DRY_RUN_ENV = "PAPERCLIP_WORKSPACE_REAPER_DRY_RUN";
const WORKSPACE_REAPER_RECLAIM_CLEAN_ENV = "PAPERCLIP_WORKSPACE_REAPER_RECLAIM_CLEAN_WORKTREES";
// One host namespace: companies and nested/symlinked paths can share storage.
const WORKSPACE_PATH_PUBLICATION_LOCK = "execution-workspace:host-path-publication";

async function canonicalWorkspacePath(value: string): Promise<string> {
  const absolute = path.resolve(value);
  try {
    return await fs.realpath(absolute);
  } catch (error) {
    if (!isAbsentFilesystemPath(error)) throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(await canonicalWorkspacePath(parent), path.basename(absolute));
  }
}

function workspacePathContains(target: string, holder: string): boolean {
  return target === holder || holder.startsWith(`${target}${path.sep}`);
}

async function acquireWorkspacePathPublicationLock(tx: DbTransaction, cleanup = false): Promise<boolean> {
  // Publishers share the lock: only destructive cleanup excludes them.
  const [row] = await tx.execute<{ acquired: boolean }>(cleanup
    ? sql`select pg_try_advisory_xact_lock(hashtextextended(${WORKSPACE_PATH_PUBLICATION_LOCK}, 0)) as acquired`
    : sql`select pg_try_advisory_xact_lock_shared(hashtextextended(${WORKSPACE_PATH_PUBLICATION_LOCK}, 0)) as acquired`);
  if (row?.acquired) return false;
  await tx.execute(cleanup
    ? sql`select pg_advisory_xact_lock(hashtextextended(${WORKSPACE_PATH_PUBLICATION_LOCK}, 0))`
    : sql`select pg_advisory_xact_lock_shared(hashtextextended(${WORKSPACE_PATH_PUBLICATION_LOCK}, 0))`);
  return true;
}

async function revalidateWorkspacePathAfterCleanup(
  workspace: Pick<ExecutionWorkspaceRow, "cwd" | "providerRef" | "providerType">,
) {
  // Opt-in cleanup removes only Git worktrees, never remote provider resources.
  if (workspace.providerType !== "git_worktree") return;
  const workspacePath = workspace.providerRef ?? workspace.cwd;
  if (!workspacePath) return;
  const checkPath = path.join(workspacePath, ".git");
  if (!(await pathExists(checkPath))) {
    throw conflict("Workspace was removed while allocation waited for cleanup; provision it again.");
  }
}

export type TerminalWorkspaceSweepSkipCounts = {
  skippedActiveRun: number;
  skippedNonTerminalTree: number;
  skippedUndelivered: number;
  skippedUnpushed: number;
  skippedRemoteCheckFailed: number;
  skippedNoRepoRoot: number;
  skippedTrackedDirty: number;
  skippedGitUnverified: number;
  skippedRace: number;
  skippedReopened: number;
  skippedCooldown: number;
};

export function formatTerminalWorkspaceReaperSkipLogLine(
  result: Partial<TerminalWorkspaceSweepSkipCounts>,
): string {
  const count = (value: number | undefined) => value ?? 0;
  const parts = [
    `skippedActiveRun=${count(result.skippedActiveRun)}`,
    `skippedNonTerminalTree=${count(result.skippedNonTerminalTree)}`,
    `skippedUndelivered=${count(result.skippedUndelivered)}`,
    `skippedUnpushed=${count(result.skippedUnpushed)}`,
    `skippedRemoteCheckFailed=${count(result.skippedRemoteCheckFailed)}`,
    `skippedNoRepoRoot=${count(result.skippedNoRepoRoot)}`,
    `skippedTrackedDirty=${count(result.skippedTrackedDirty)}`,
    `skippedGitUnverified=${count(result.skippedGitUnverified)}`,
    `skippedRace=${count(result.skippedRace)}`,
    `skippedReopened=${count(result.skippedReopened)}`,
    `skippedCooldown=${count(result.skippedCooldown)}`,
  ];
  return `terminal issue workspace reaper skipped all candidates ${parts.join(" ")}`;
}

type ExecutionWorkspaceCwdKind = "missing" | "not_git" | "git" | "unreadable";

async function classifyExecutionWorkspaceCwd(workspacePath: string | null): Promise<ExecutionWorkspaceCwdKind> {
  if (!workspacePath) return "missing";
  try {
    await fs.stat(workspacePath);
  } catch (error) {
    return isAbsentFilesystemPath(error) ? "missing" : "unreadable";
  }
  try {
    await fs.stat(path.join(workspacePath, ".git"));
    return "git";
  } catch (error) {
    return isAbsentFilesystemPath(error) ? "not_git" : "unreadable";
  }
}

async function countCommitsMissingFromRemote(workspacePath: string): Promise<number | null> {
  try {
    const output = await runGit(["rev-list", "--count", "HEAD", "--not", "--remotes"], workspacePath);
    const count = Number.parseInt(output.stdout.trim(), 10);
    return Number.isFinite(count) ? count : null;
  } catch {
    return null;
  }
}

type TerminalCleanupGitRunner = (args: string[]) => Promise<{ stdout: string }>;

// A terminal row can record the delivery (PR) branch while its worktree is on
// the branch the runtime created at `git worktree add -b`, or on a detached
// HEAD after a squash merge. The recorded branch is then gone and the names can
// never match again. Terminal cleanup tolerates that mismatch only when the
// recorded branch is absent as a local ref, HEAD is landed (an ancestor of the
// base ref, or the head of a recorded merged PR), and no HEAD commit is missing
// from every remote. The caller still requires a clean worktree at the verified
// HEAD. Any git error or unexpected output returns false, so cleanup refuses.
export async function terminalCleanupBranchMismatchIsLanded(input: {
  recordedBranchName: string;
  headSha: string;
  isMergedIntoBase: boolean | null;
  mergedPullRequestHeadShas: readonly string[];
  git: TerminalCleanupGitRunner;
}): Promise<boolean> {
  if (input.isMergedIntoBase !== true && !input.mergedPullRequestHeadShas.includes(input.headSha)) return false;
  try {
    try {
      await input.git(["rev-parse", "--verify", "--quiet", `refs/heads/${input.recordedBranchName}`]);
      return false;
    } catch (error) {
      // Exit 1 is the only "no such ref" answer. Any other failure is unknown.
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
      if (code !== 1) return false;
    }
    const missing = await input.git(["rev-list", "--count", "HEAD", "--not", "--remotes"]);
    return missing.stdout.trim() === "0";
  } catch {
    return false;
  }
}

function workspaceReaperDryRunEnabled(override: boolean | undefined) {
  if (override === true) return true;
  if (override === false) return false;
  const raw = process.env[WORKSPACE_REAPER_DRY_RUN_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function emptyTerminalSweepResult() {
  return {
    checked: 0,
    eligible: 0,
    archived: 0,
    cleanupFailed: 0,
    wouldArchive: 0,
    skippedActiveRun: 0,
    skippedNonTerminalTree: 0,
    skippedUndelivered: 0,
    skippedUnpushed: 0,
    skippedRemoteCheckFailed: 0,
    skippedNoRepoRoot: 0,
    skippedTrackedDirty: 0,
    skippedGitUnverified: 0,
    skippedRace: 0,
    skippedReopened: 0,
    skippedCooldown: 0,
    skippedBackoff: 0,
    clearedStaleReopenPending: 0,
    compacted: 0,
    compactionFailed: 0,
    escalated: 0,
  };
}

// Node reports a missing worktree cwd as `spawn <git> ENOENT`. The git path can
// contain spaces, so the match is not limited to a single non-space token. The
// live stuck rows use `/usr/bin/git`.
const STUCK_GIT_SPAWN_ENOENT_CLEANUP_REASON_PATTERN = String.raw`^${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON} \| spawn .+ ENOENT$`;
const stuckGitSpawnEnoentCleanupReasonPattern = new RegExp(
  STUCK_GIT_SPAWN_ENOENT_CLEANUP_REASON_PATTERN,
);

export function isStuckGitSpawnEnoentCleanupReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && stuckGitSpawnEnoentCleanupReasonPattern.test(reason);
}

// The reopen-failure reason kept on the row when a rebuild does not finish. The
// value is sanitized: it never contains a repository URL, a host path, or git
// output.
export const EXECUTION_WORKSPACE_REOPEN_FAILED_REASON = "reopen_failed";

// How long the terminal reaper waits before it reclaims a stranded reopen-pending
// flag. A reopen sets the flag while the source issue is still terminal. The
// consuming request clears the flag within seconds when the request ends. If the
// server exits first, or every clear retry fails, the flag stays set and both the
// reaper and the archive route skip the workspace forever. After this grace the
// reaper reclaims the flag, but only when no run still owns it. The reaper checks
// for a live consuming run first, so a request that outruns this grace keeps its
// fence. A run has a heartbeat row the reaper can see. An HTTP consuming request
// has none, so the route re-stamps the flag on an interval below this grace, and
// the fresh timestamp keeps the fence. The grace is a backstop for a flag whose
// consumer is gone, not a hard deadline on the request.
export const STALE_REOPEN_PENDING_CONSUMPTION_GRACE_MS = 5 * 60 * 1000;

// The metadata key that holds the workspace lifecycle generation. The generation
// is a monotonic integer. Every archive and every reopen increases it by one. A
// destructive cleanup captures the generation it archived at, then re-reads the
// generation under the lifecycle lock immediately before it deletes the worktree.
// A reopen that ran in between raises the generation, so the stale cleanup finds
// a mismatch and does nothing. This fences a queued or in-flight cleanup against
// a workspace that a reopen already restored.
export const EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY = "lifecycleGeneration";

export function readExecutionWorkspaceLifecycleGeneration(
  metadata: Record<string, unknown> | null | undefined,
): number {
  const raw = metadata?.[EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY];
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0;
}

// Return a metadata object with the lifecycle generation increased by one. The
// caller keeps every other metadata key.
export function bumpExecutionWorkspaceLifecycleGeneration(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]:
      readExecutionWorkspaceLifecycleGeneration(metadata) + 1,
  };
}

function reopenableWorkspaceMode() {
  return or(eq(executionWorkspaces.mode, "isolated_workspace"),
    sql<boolean>`(${executionWorkspaces.metadata}->${TASK_DIRECTORY_RETENTION_KEY}) IS NOT NULL`);
}

function isClosedExecutionWorkspaceStatus(status: string | null | undefined): boolean {
  return status === "archived" || status === "cleanup_failed";
}

// SUP-15543 (round-1 fix): the fail-closed precondition for an authorized in-place
// execution-workspace re-provision. Given the pinned vehicle's current status and
// whether a reopen of it is in flight, decide whether the re-provision close can
// cleanly invalidate it. `closePinnedWorkspaceForReprovision` only lands on a row
// whose status is one of the live-closeable values (active/idle/in_review) under
// a status fence; any other value is a transient/in-flight state (e.g. a row that
// is still provisioning or closing) the fence will not touch. Refusing those keeps
// the correction from being committed on top of a vehicle that could not be
// invalidated. A row that is already terminal (archived/cleanup_failed), or that
// no longer exists (a dangling pointer), still proceeds: the vehicle is dead or
// already detached, so clearing or rebinding the card's pointer is the safe,
// meaningful action the operator asked for.
export function decideReprovisionProceed(
  status: string | null | undefined,
  reopenPending: boolean,
): {
  proceed: boolean;
  reason: "ok" | "already_closed" | "missing" | "reopening" | "not_live";
} {
  if (status === null || status === undefined) return { proceed: true, reason: "missing" };
  if (isClosedExecutionWorkspaceStatus(status)) {
    return { proceed: true, reason: "already_closed" };
  }
  if (status === "active" || status === "idle" || status === "in_review") {
    return reopenPending ? { proceed: false, reason: "reopening" } : { proceed: true, reason: "ok" };
  }
  return { proceed: false, reason: "not_live" };
}

// The metadata key that marks a workspace as reopened for a source issue that is
// still terminal. A reopen sets this flag in the same write that publishes the
// row as active. The source issue is still terminal at that moment, because the
// route changes the issue out of the terminal state only after the reopen
// returns. Both destructive paths (the terminal reaper and the archive route)
// exclude a flagged workspace, so neither one archives and destroys a worktree
// that a reopen rebuilt while the caller has not yet consumed it. The reaper
// clears the flag on a later pass once the source issue leaves the terminal
// state, so a normal terminal cycle can reap the workspace again.
export const EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY = "reopenPendingConsumption";

// The metadata key that holds the time a reopen set the reopen-pending flag. The
// terminal reaper reads this timestamp to tell a fresh, in-flight reopen from a
// stranded flag whose consumer never cleared it. A reopen writes this key in the
// same write that sets the flag, and every clear removes both keys together.
export const EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY = "reopenPendingConsumptionSince";

export function metadataHasReopenPendingConsumption(
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  return metadata?.[EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY] === true;
}

// Read the time a reopen set the reopen-pending flag. Return null when the flag
// carries no valid timestamp. The terminal reaper uses this to tell a fresh,
// in-flight reopen from a stranded flag whose consumer never cleared it.
export function readMetadataReopenPendingConsumptionSince(
  metadata: Record<string, unknown> | null | undefined,
): Date | null {
  const raw = metadata?.[EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY];
  if (typeof raw !== "string") return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// Return a metadata object with the reopen-pending flag set. The caller keeps
// every other metadata key. The `at` timestamp records when the reopen set the
// flag, so the terminal reaper can reclaim a stranded flag after a grace period.
export function setMetadataReopenPendingConsumption(
  metadata: Record<string, unknown> | null | undefined,
  at: Date,
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
    [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: at.toISOString(),
  };
}

// Return a metadata object with the reopen-pending flag removed. The caller
// keeps every other metadata key. The function removes the flag and its
// timestamp together, so no orphan timestamp survives a clear.
export function clearMetadataReopenPendingConsumption(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const next = { ...(metadata ?? {}) };
  delete next[EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY];
  delete next[EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY];
  return next;
}

/** What a kept provider workspace's inspection depends on, apart from its lifecycle generation and the remote. */
function terminalHoldFingerprint(workspace: typeof executionWorkspaces.$inferSelect,
  issueTree: Array<{ id: string; status: string; completedAt: Date | null; cancelledAt: Date | null; updatedAt: Date }>,
  deliveryCandidate: { operationId: string; headSha: string; destinationRef: string } | null) {
  return createHash("sha256").update(JSON.stringify([
    workspace.updatedAt.toISOString(), workspace.status, workspace.providerRef, workspace.repoUrl, workspace.branchName, workspace.baseRef,
    readWorkspaceProviderBinding(workspace.metadata) ?? null,
    deliveryCandidate && [deliveryCandidate.operationId, deliveryCandidate.headSha, deliveryCandidate.destinationRef],
    issueTree.map(issue => [issue.id, issue.status, issueTerminalTimestamp(issue)?.toISOString() ?? null] as const)
      .sort((a, b) => a[0].localeCompare(b[0])),
  ])).digest("hex");
}

function terminalWorkspaceTargetFilter(targets: TerminalWorkspaceTargets) {
  const ids = (values: string[]) => sql.join(values.map(id => sql`${id}::uuid`), sql`, `);
  const byWorkspace = targets.workspaceIds.length ? sql`${executionWorkspaces.id} in (${ids(targets.workspaceIds)})` : undefined;
  const byIssue = targets.issueIds.length ? sql`(${executionWorkspaces.sourceIssueId} in (
      with recursive ancestry(id, parent_id) as (
        select id, parent_id from ${issues} where id in (${ids(targets.issueIds)})
        union
        select parent.id, parent.parent_id from ${issues} parent inner join ancestry on parent.id = ancestry.parent_id
      ) select id from ancestry)
    or ${executionWorkspaces.id} in (select execution_workspace_id from ${issues}
      where id in (${ids(targets.issueIds)}) and execution_workspace_id is not null))` : undefined;
  return or(byWorkspace, byIssue) ?? sql`false`;
}

const workspaceSourceKeys = ["providerType", "cwd", "providerRef", "projectId", "projectWorkspaceId", "sourceIssueId", "mode", "strategyType", "branchName", "repoUrl", "baseRef"] as const;

function preserveWorkspaceMetadataForPatch(
  current: typeof executionWorkspaces.$inferSelect, patch: Partial<typeof executionWorkspaces.$inferInsert>,
) {
  const nextPatch = { ...patch };
  if (readRemoteWorkspaceAuthority(current.metadata)) {
    for (const key of workspaceSourceKeys) {
      if (patch[key] !== undefined && patch[key] !== current[key]) throw conflict("Remote workspace coordinates belong to its sandbox storage");
    }
  }
  const remoteAuthorityKeys = ["remoteWorkspace", "remoteWorkspaceSnapshotRepositories", "lifecycleGeneration", "reopenPendingConsumption", "reopenPendingConsumptionSince", "remoteWorkspaceMigration", "remoteWorkspaceRecoverySourceRunIds", "remoteWorkspaceRecoveredFiles", "legacyWorkspaceRecoveryMigration"] as const;
  if (patch.metadata !== undefined && remoteAuthorityKeys.some(key => current.metadata?.[key] !== undefined || patch.metadata?.[key] !== undefined)) {
    nextPatch.metadata = { ...patch.metadata };
    for (const key of remoteAuthorityKeys) {
      if (current.metadata?.[key] !== undefined) nextPatch.metadata[key] = current.metadata[key];
      else delete nextPatch.metadata[key];
    }
  }
  if (current.providerType === "plugin") {
    for (const key of workspaceSourceKeys) {
      if (patch[key] !== undefined && patch[key] !== current[key]) throw conflict("Managed workspace coordinates belong to its storage plugin");
    }
    if (patch.metadata !== undefined) {
      nextPatch.metadata = { ...nextPatch.metadata };
      for (const key of ["workspaceProvider", "workspaceProviderOwner", "workspaceProviderSource", "workspaceProviderPreparationPlacement", "workspaceProviderDestinationRef", "workspaceProviderBaseSha", "workspaceProviderRemoved", "workspaceProviderBranchMode", "workspaceProviderRemoval", "workspaceProviderRetired", "workspaceProviderRestoration", "lifecycleGeneration", "reopenPendingConsumption", "reopenPendingConsumptionSince"] as const) {
        if (current.metadata?.[key] !== undefined) nextPatch.metadata[key] = current.metadata[key];
        else delete nextPatch.metadata[key];
      }
    }
  }
  const coreOwnedKeys = ["workspaceProviderFresh", "runnerTaskFreshWorkspace", "runnerTaskWorkspaceOwner", TERMINAL_WORKSPACE_RETRY_KEY,
    TERMINAL_WORKSPACE_HOLD_KEY, PENDING_FOLDER_NOTICE_KEY] as const;
  if (patch.metadata !== undefined && (patch.metadata !== null || coreOwnedKeys.some(key => current.metadata?.[key] !== undefined))) {
    nextPatch.metadata = { ...(nextPatch.metadata ?? patch.metadata) };
    for (const key of coreOwnedKeys) {
      if (current.metadata?.[key] !== undefined) nextPatch.metadata[key] = current.metadata[key];
      else delete nextPatch.metadata[key];
    }
  }
  const retainedSources = {
    ...parseObject(parseObject(patch.metadata)._issuePrivacySources),
    ...parseObject(current.metadata?._issuePrivacySources),
  };
  if (patch.sourceIssueId !== undefined && patch.sourceIssueId !== current.sourceIssueId && current.sourceIssueId) {
    retainedSources[current.sourceIssueId] = true;
  }
  if (Object.keys(retainedSources).length > 0) {
    nextPatch.metadata = {
      ...(nextPatch.metadata !== undefined ? nextPatch.metadata ?? {} : current.metadata ?? {}),
      _issuePrivacySources: retainedSources,
    };
  }
  if (current.metadata?.[CONTROLLER_PROVISION_COPY_ONLY] === true) {
    nextPatch.metadata = { ...(nextPatch.metadata ?? current.metadata), [CONTROLLER_PROVISION_COPY_ONLY]: true };
  }
  return nextPatch;
}

export type ReopenClosedIsolatedExecutionWorkspaceResult =
  // `generation` is the lifecycle generation the reopen published the active row
  // at. It owns the reopen-pending flag. A later clear must present this same
  // generation, so a stale actor never clears a newer reopen's fence.
  | { ok: true; workspace: ExecutionWorkspace; reopened: true; generation: number; warning?: string }
  | { ok: true; workspace: ExecutionWorkspace; reopened: false; generation: number; detached?: true }
  | { ok: false; code: "not_reopenable" | "rebuild_failed" | "issue_not_live"; message: string; diagnostic?: WorkspaceReopenDiagnostic; cause?: unknown };

export type WorkspaceReopenFailureStep = GitCacheRestorationStep | "managed_base" | "copy_identity" | "expiration_locks"
  | "workspace_rebuild" | "publish" | "transaction";
export type WorkspaceReopenDiagnostic = { step: WorkspaceReopenFailureStep; kind: WorkspaceRestorationFailureKind };

export function workspaceReopenDiagnostic(step: WorkspaceReopenFailureStep, error: unknown): WorkspaceReopenDiagnostic {
  if (error instanceof GitCacheRestorationFailure && error.step) return { step: error.step, kind: classifyWorkspaceRestorationError(error) };
  return { step, kind: error === undefined ? "unknown" : classifyWorkspaceRestorationError(error) };
}

export type ExecutionWorkspaceServiceOptions = {
  pluginWorkerManager?: WorkspaceWorkers;
  destroyRemoteWorkspaceLease?: DestroyRemoteWorkspaceLease;
  gitCacheExpirationEnabled?: boolean;
  gitBaseExpirationEnabled?: boolean;
  gitCacheExpirationDryRun?: boolean;
  isolatedSourceRehomeEnabled?: boolean;
  isolatedSourceRehomeDryRun?: boolean;
  nestedCloneMigrationEnabled?: boolean;
  nestedCloneMigrationDryRun?: boolean;
  gitRestorePoints?: { storage: StorageService; terminalDelayMs: number; keyDurable: boolean; idleMs?: number | null };
  taskDirectoryRetention?: { dryRun: boolean; terminalDelayMs: number; orphanGraceMs: number; perSweep?: number; trackedLimit?: number };
  terminalWorkspaceInspectionBackoffMs?: number;
  resolveWorkspaceDelivery?: GitHubWorkspaceDeliveryResolver;
  now?: () => Date;
  beforeTerminalWorkspaceCleanup?: (workspace: ExecutionWorkspaceRow) => Promise<void>;
  // The terminal-workspace reaper waits this many days after an issue tree
  // becomes terminal before it archives the workspace. A value of 0 disables
  // the cooldown. The default is 1 day.
  workspaceReaperCooldownDays?: number;
  // Host dry-run. Also enabled by PAPERCLIP_WORKSPACE_REAPER_DRY_RUN. Default off.
  dryRun?: boolean;
  // Opt-in widening; unset preserves the record-only archive contract.
  reclaimCleanWorktrees?: boolean;
  // The reaper removes regenerable files (installed dependencies, build output,
  // tool caches) from a terminal workspace this long after its issue tree
  // becomes terminal. The worktree, its branch, its commits, and every source
  // file stay, so the task can resume in place. Unset or null disables
  // compaction.
  workspaceCompactionDelayMs?: number | null;
  // Test hook. Runs after compaction moves directories out of the worktree and
  // before it re-checks the guard under the lifecycle lock.
  afterWorkspaceCompactionMove?: (workspace: ExecutionWorkspaceRow) => Promise<void>;
  inspectGitCloseReadiness?: typeof inspectGitCloseReadiness;
  resolvePullRequestDetails?: PullRequestMergeDetailsResolver;
};

function parseGitHubRepository(repoUrl: string | null) {
  if (!repoUrl) return null;
  const match = /^(?:https?:\/\/(?:www\.)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(repoUrl.trim());
  if (!match) return null;
  return { owner: match[1]!.toLowerCase(), repo: match[2]!.toLowerCase() };
}

function pullRequestMatchesWorkspaceRepository(
  reference: GitHubPullRequestReference,
  workspace: Pick<ExecutionWorkspaceRow, "repoUrl">,
) {
  const repository = parseGitHubRepository(workspace.repoUrl);
  return Boolean(
    repository
    && repository.owner === reference.owner.toLowerCase()
    && repository.repo === reference.repo.toLowerCase(),
  );
}

export function deriveExecutionWorkspaceDeliveryState(input: {
  hasMergedPullRequestProduct: boolean;
  hasUnmergedPullRequestProduct: boolean;
  aheadOfBase: boolean;
}): ExecutionWorkspaceDeliveryState {
  // SUP-14644 (ruling SUP-14643): the verdict is recorded-state only.
  // R2: a recorded merged marker (status "merged" + non-null mergedAt) is the
  // only path to merged_via_pr; a PR row without the marker never suffices.
  // R3: unmerged requires both an unmerged branch and a recorded non-merged
  // PR; without a PR record the answer is not unmerged.
  // R4: everything else fails safe to unknown.
  // R1: ancestry-derived merged verdicts are retired; the ancestor test
  // survives only as a git-readiness corroborator, never as a verdict input.
  if (input.hasMergedPullRequestProduct) return "merged_via_pr";
  if (input.aheadOfBase && input.hasUnmergedPullRequestProduct) return "unmerged";
  return "unknown";
}

export type ExecutionWorkspaceBranchReconcileMode = "forward" | "override" | "quarantine_restore" | "default_branch_rebind";

export type ExecutionWorkspaceBranchReconcileActor = {
  actorType: "agent" | "user" | "system";
  actorId: string;
  agentId: string | null;
  runId: string | null;
};

export type ExecutionWorkspaceBranchRefResolution = "resolved" | "missing" | "error";

export type ExecutionWorkspaceBranchReconcileInspection = {
  fingerprint: string;
  worktreePath: string;
  repoRoot: string;
  fromBranch: string;
  toBranch: string;
  fromSha: string | null;
  toSha: string | null;
  fromBranchRefStatus: ExecutionWorkspaceBranchRefResolution;
  toBranchRefStatus: ExecutionWorkspaceBranchRefResolution;
  ancestryVerdict: GitWorktreeBranchAncestryVerdict;
  cleanliness: "clean" | "dirty" | "unknown";
  statusEntryCount: number | null;
  plainLanguageReason: string;
  defaultBranch: string | null;
  actualBranchIsDefaultBranch: boolean;
};

export type ExecutionWorkspaceBranchReconcileResult = {
  workspace: ExecutionWorkspace;
  inspection: ExecutionWorkspaceBranchReconcileInspection;
  recoveryAction: IssueRecoveryAction | null;
  auditCommentId: string | null;
  rescueRef: {
    branchName: string;
    commitSha: string;
    fileCount: number;
    sourceAuditCommentId: string | null;
    claimantAuditCommentId: string | null;
  } | null;
  restoredSourceIssue: {
    id: string;
    companyId: string;
    status: string;
    assigneeAgentId: string | null;
  } | null;
  sourceIssueStatusChanged: boolean;
};

export type ExecutionWorkspaceGitWorktreeContention = {
  claimedByWorkspaceId: string;
  claimedByIssueId: string | null;
  claimedByIssueIdentifier: string | null;
  activeRun: {
    id: string;
    status: "queued" | "running";
    issueId: string | null;
    issueIdentifier: string | null;
  } | null;
} | null;

/**
 * A live run that already occupies an execution workspace on behalf of a
 * *different* issue.
 *
 * Distinct from {@link ExecutionWorkspaceGitWorktreeContention}, which asks
 * whether two workspace *rows* collide on one path or branch. This asks the
 * question that matters at dispatch: is somebody else's agent editing this
 * working tree right now?
 */
export type ExecutionWorkspaceActiveRunOccupancy = {
  runId: string;
  runStatus: "queued" | "running";
  issueId: string | null;
  issueIdentifier: string | null;
} | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNullableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function cloneRecord(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if (Object.prototype.hasOwnProperty.call(value, "__proto__")) {
    return { ...value };
  }
  return Object.assign({}, value);
}

function assigneeMatchesExecutionPrincipal(input: {
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
}, principal: { type: string; agentId?: string | null; userId?: string | null } | null): boolean {
  if (!principal) return false;
  if (principal.type === "agent") {
    return input.assigneeAgentId === principal.agentId && input.assigneeUserId === null;
  }
  if (principal.type === "user") {
    return input.assigneeAgentId === null && input.assigneeUserId === principal.userId;
  }
  return false;
}

function quarantineRestoreRequestedSourceStatus(input: {
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  executionState: unknown;
}): "todo" | undefined {
  const state = parseIssueExecutionState(input.executionState);
  if (
    state?.status === "pending" &&
    input.status === "in_review" &&
    assigneeMatchesExecutionPrincipal(input, state.currentParticipant)
  ) {
    return undefined;
  }
  return "todo";
}

function readDesiredState(value: unknown): WorkspaceRuntimeDesiredState | null {
  return value === "running" || value === "stopped" || value === "manual" ? value : null;
}

function readServiceStates(value: unknown): ExecutionWorkspaceConfig["serviceStates"] {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value).filter(([, state]) =>
    state === "running" || state === "stopped" || state === "manual"
  );
  return entries.length > 0
    ? Object.fromEntries(entries) as ExecutionWorkspaceConfig["serviceStates"]
    : null;
}

function isAbsentFilesystemPath(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function pathExists(value: string | null | undefined) {
  if (!value) return false;
  try {
    await fs.access(value);
    return true;
  } catch (error) {
    if (isAbsentFilesystemPath(error)) return false;
    throw error;
  }
}

/**
 * Returns false only when no `.git` entry exists on the path or any ancestor.
 * Uses lstat so a dangling `.git` symlink still counts, and treats any error
 * other than ENOENT as "may exist" so unreadable locations fail closed.
 */
async function hasGitMarkerInPathOrAncestors(start: string) {
  let current: string;
  try {
    current = await fs.realpath(start);
  } catch {
    return true;
  }
  while (true) {
    try {
      await fs.lstat(path.join(current, ".git"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

async function runGit(args: string[], cwd: string) {
  return await execFileAsync("git", ["-C", cwd, ...args], { cwd });
}

async function runExpensiveGitStatus(input: {
  args: readonly string[];
  cwd: string;
  operation: string;
  fairnessKeys?: readonly string[];
}) {
  return workspaceGitOperationScheduler.run({
    workspacePath: input.cwd,
    args: input.args,
    operation: input.operation,
    fairnessKeys: input.fairnessKeys,
    cacheTtlMs: 0,
    // Status is an inspection. With optional locks on it rewrites the index,
    // which would make a dry-run sweep change the worktree it reports on.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    bypassSingleFlight: true,
    // Nested task worktrees can exceed the scheduler's 1 MiB default.
    // Keep exact file counts for readiness and reconciliation checks.
    maxStdoutBytes: 32 * 1024 * 1024,
  });
}

async function readGitStdout(args: string[], cwd: string): Promise<string | null> {
  const output = await runGit(args, cwd);
  return output.stdout.trim() || null;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(rec[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function formatBranchForMessage(branch: string | null | undefined) {
  return branch && branch.length > 0 ? branch : "<detached>";
}

function fingerprintWorkspaceBranchIncoherence(input: {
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
    .update(stableStringify({
      version: 1,
      reason: WORKSPACE_BRANCH_INCOHERENCE_REASON,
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

async function resolveLocalBranchCommit(
  repoRoot: string,
  branch: string,
): Promise<{ status: ExecutionWorkspaceBranchRefResolution; sha: string | null }> {
  try {
    // --quiet makes an absent ref exit 1 with empty output instead of exiting
    // 128 with a fatal message, so a missing branch stays distinguishable from
    // git failing to inspect the repository at all.
    const sha = await readGitStdout(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], repoRoot);
    return sha ? { status: "resolved", sha } : { status: "missing", sha: null };
  } catch (error) {
    const code = typeof error === "object" && error && "code" in error
      ? (error as { code?: unknown }).code
      : null;
    return { status: code === 1 ? "missing" : "error", sha: null };
  }
}

async function getGitWorktreeBranchAncestryVerdict(input: {
  repoRoot: string;
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}): Promise<GitWorktreeBranchAncestryVerdict> {
  if (!input.expectedHeadSha || !input.actualHeadSha) return "unknown";

  try {
    await runGit(["merge-base", "--is-ancestor", input.expectedHeadSha, input.actualHeadSha], input.repoRoot);
    return "ancestor";
  } catch (error) {
    const code = typeof error === "object" && error && "code" in error
      ? (error as { code?: unknown }).code
      : null;
    return code === 1 ? "diverged" : "unknown";
  }
}

function explainGitWorktreeBranchReconcileInspection(input: {
  fromBranch: string;
  toBranch: string;
  fromSha: string | null;
  toSha: string | null;
  ancestryVerdict: GitWorktreeBranchAncestryVerdict;
}) {
  if (!input.fromSha || !input.toSha) {
    return `Paperclip could not determine branch ancestry because "${input.fromBranch}" or "${input.toBranch}" is missing a resolvable HEAD commit.`;
  }
  if (input.fromSha === input.toSha) {
    return `The recorded branch "${input.fromBranch}" and checked-out branch "${input.toBranch}" resolve to the same commit.`;
  }
  if (input.ancestryVerdict === "ancestor") {
    return `The recorded branch "${input.fromBranch}" is an ancestor of the checked-out branch "${input.toBranch}".`;
  }
  if (input.ancestryVerdict === "diverged") {
    return `The recorded branch "${input.fromBranch}" is not an ancestor of the checked-out branch "${input.toBranch}".`;
  }
  return `Paperclip could not determine whether "${input.toBranch}" is forward of "${input.fromBranch}".`;
}

async function inspectExecutionWorkspaceBranchForReconcile(
  workspace: Pick<ExecutionWorkspace, "id" | "sourceIssueId" | "cwd" | "providerRef" | "branchName">,
): Promise<ExecutionWorkspaceBranchReconcileInspection> {
  const fromBranch = readNullableString(workspace.branchName);
  if (!fromBranch) {
    throw unprocessable("Execution workspace has no recorded branch to reconcile");
  }

  const worktreePath = readNullableString(workspace.providerRef) ?? readNullableString(workspace.cwd);
  if (!worktreePath) {
    throw unprocessable("Execution workspace needs a local worktree path before Paperclip can reconcile its branch record");
  }

  const repoRoot = await readGitStdout(["rev-parse", "--show-toplevel"], worktreePath).catch(() => null);
  if (!repoRoot) {
    throw unprocessable("Execution workspace path is not inside a git repository");
  }

  const toBranch = await readGitStdout(["symbolic-ref", "--quiet", "--short", "HEAD"], worktreePath).catch(() => null);
  if (!toBranch) {
    throw unprocessable("Execution workspace is detached; Paperclip cannot reconcile it to a branch name");
  }

  const status = await runExpensiveGitStatus({
    args: ["status", "--porcelain", "--untracked-files=all"],
    cwd: worktreePath,
    operation: "execution_workspaces.branch_reconcile_status",
    fairnessKeys: [
      `workspace:${workspace.id}`,
      ...(workspace.sourceIssueId ? [`issue:${workspace.sourceIssueId}`] : []),
    ],
  })
    .then((output) => output.stdout)
    .catch(ifGitGivesNoResult(() => null));
  const statusLines = status === null
    ? null
    : status.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const cleanliness: ExecutionWorkspaceBranchReconcileInspection["cleanliness"] =
    status === null ? "unknown" : status.trim().length > 0 ? "dirty" : "clean";

  const fromRef = await resolveLocalBranchCommit(repoRoot, fromBranch);
  const toRef = await resolveLocalBranchCommit(repoRoot, toBranch);
  const fromSha = fromRef.sha;
  const toSha = await readGitStdout(["rev-parse", "HEAD"], worktreePath).catch(() => null);
  const ancestryVerdict = await getGitWorktreeBranchAncestryVerdict({
    repoRoot,
    expectedHeadSha: fromSha,
    actualHeadSha: toSha,
  });

  const defaultBranch = repoRoot ? await detectDefaultBranch(repoRoot) : null;
  const actualBranchIsDefaultBranch =
    Boolean(toBranch) &&
    Boolean(defaultBranch) &&
    normalizeDefaultBranchForComparison(toBranch) ===
      normalizeDefaultBranchForComparison(defaultBranch);

  return {
    fingerprint: fingerprintWorkspaceBranchIncoherence({
      sourceIssueId: workspace.sourceIssueId ?? null,
      executionWorkspaceId: workspace.id,
      worktreePath,
      expectedBranch: fromBranch,
      actualBranch: toBranch,
      cleanliness,
      expectedHeadSha: fromSha,
      actualHeadSha: toSha,
    }),
    worktreePath: path.resolve(worktreePath),
    repoRoot: path.resolve(repoRoot),
    fromBranch,
    toBranch,
    fromSha,
    toSha,
    fromBranchRefStatus: fromRef.status,
    toBranchRefStatus: toRef.status,
    ancestryVerdict,
    cleanliness,
    statusEntryCount: statusLines?.length ?? null,
    defaultBranch,
    actualBranchIsDefaultBranch,
    plainLanguageReason: explainGitWorktreeBranchReconcileInspection({
      fromBranch,
      toBranch,
      fromSha,
      toSha,
      ancestryVerdict,
    }),
  };
}

function formatBranchReconcileAuditComment(input: {
  mode: ExecutionWorkspaceBranchReconcileMode;
  reason: string | null;
  workspaceId: string;
  inspection: ExecutionWorkspaceBranchReconcileInspection;
  recoveryActionId: string | null;
  rescueRef: ExecutionWorkspaceBranchReconcileResult["rescueRef"];
}) {
  return [
    "Execution workspace branch reconciled.",
    "",
    `- Workspace: \`${input.workspaceId}\``,
    `- Mode: \`${input.mode}\``,
    `- From branch: \`${formatBranchForMessage(input.inspection.fromBranch)}\``,
    `- To branch: \`${formatBranchForMessage(input.inspection.toBranch)}\``,
    `- From SHA: \`${input.inspection.fromSha ?? "unknown"}\``,
    `- To SHA: \`${input.inspection.toSha ?? "unknown"}\``,
    `- Verdict: \`${input.inspection.ancestryVerdict}\``,
    `- Fingerprint: \`${input.inspection.fingerprint}\``,
    `- Recovery action: ${input.recoveryActionId ? `\`${input.recoveryActionId}\`` : "none matched"}`,
    ...(input.rescueRef
      ? [
          `- Rescue ref: \`${input.rescueRef.branchName}\``,
          `- Rescue commit: \`${input.rescueRef.commitSha}\``,
          `- Rescued file count: \`${input.rescueRef.fileCount}\``,
        ]
      : []),
    ...(input.reason ? [`- Operator reason: ${input.reason}`] : []),
  ].join("\n");
}

function isWorkspaceRuntimeValidationFailure(error: unknown): error is {
  code: "workspace_validation_failed";
  message: string;
  resultJson: Record<string, unknown>;
} {
  if (!error || typeof error !== "object") return false;
  const maybe = error as { code?: unknown; resultJson?: unknown; message?: unknown };
  return maybe.code === "workspace_validation_failed" &&
    typeof maybe.message === "string" &&
    Boolean(maybe.resultJson) &&
    typeof maybe.resultJson === "object" &&
    !Array.isArray(maybe.resultJson);
}

function assertBranchReconcileWorkspaceIsSafe(input: {
  workspaceStatus: ExecutionWorkspace["status"];
  inspection: ExecutionWorkspaceBranchReconcileInspection;
  runtimeServices: WorkspaceRuntimeService[];
  allowActiveWorkspace?: boolean;
}) {
  const allowedStatuses = input.allowActiveWorkspace ? ["idle", "active"] : ["idle"];
  if (!allowedStatuses.includes(input.workspaceStatus)) {
    throw unprocessable("Execution workspace branch reconciliation requires the workspace to be idle", {
      workspaceStatus: input.workspaceStatus,
      inspection: input.inspection,
    });
  }

  if (input.inspection.cleanliness !== "clean") {
    throw unprocessable("Execution workspace branch reconciliation requires a clean worktree", {
      inspection: input.inspection,
    });
  }

  assertBranchReconcileRuntimeServicesStopped({
    inspection: input.inspection,
    runtimeServices: input.runtimeServices,
  });
}

function assertBranchReconcileRuntimeServicesStopped(input: {
  inspection: ExecutionWorkspaceBranchReconcileInspection;
  runtimeServices: WorkspaceRuntimeService[];
}) {
  const activeRuntimeServices = input.runtimeServices.filter((service) => service.status !== "stopped");
  if (activeRuntimeServices.length > 0) {
    throw unprocessable("Execution workspace branch reconciliation requires all runtime services to be stopped", {
      inspection: input.inspection,
      runtimeServices: activeRuntimeServices.map((service) => ({
        id: service.id,
        serviceName: service.serviceName,
        status: service.status,
      })),
    });
  }
}

function assertLockedBranchReconcileWorkspaceStillMatchesInspection(input: {
  lockedRow: ExecutionWorkspaceRow;
  inspectedRow: ExecutionWorkspaceRow;
  inspection: ExecutionWorkspaceBranchReconcileInspection;
}) {
  const lockedPath = readNullableString(input.lockedRow.providerRef) ?? readNullableString(input.lockedRow.cwd);
  const lockedBranch = readNullableString(input.lockedRow.branchName);
  const currentPath = lockedPath ? path.resolve(lockedPath) : null;

  if (
    input.lockedRow.sourceIssueId !== input.inspectedRow.sourceIssueId ||
    input.lockedRow.projectWorkspaceId !== input.inspectedRow.projectWorkspaceId ||
    lockedBranch !== input.inspection.fromBranch ||
    currentPath !== input.inspection.worktreePath
  ) {
    throw conflict("Execution workspace changed during branch reconciliation; retry with the latest workspace state", {
      workspaceId: input.lockedRow.id,
      expected: {
        status: input.inspectedRow.status,
        sourceIssueId: input.inspectedRow.sourceIssueId,
        projectWorkspaceId: input.inspectedRow.projectWorkspaceId,
        branchName: input.inspection.fromBranch,
        worktreePath: input.inspection.worktreePath,
      },
      current: {
        status: input.lockedRow.status,
        sourceIssueId: input.lockedRow.sourceIssueId,
        projectWorkspaceId: input.lockedRow.projectWorkspaceId,
        branchName: lockedBranch,
        worktreePath: currentPath,
      },
    });
  }
}

async function quarantineRestoreDirtyWorkspaceBranch(input: {
  db: Db;
  workspace: Pick<ExecutionWorkspace, "id" | "sourceIssueId">;
  inspection: ExecutionWorkspaceBranchReconcileInspection;
  actor: ExecutionWorkspaceBranchReconcileActor;
}): Promise<NonNullable<ExecutionWorkspaceBranchReconcileResult["rescueRef"]>> {
  const sourceIssue = await input.db
    .select({
      id: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      workMode: issues.workMode,
    })
    .from(issues)
    .where(eq(issues.id, input.workspace.sourceIssueId!))
    .then((rows) => rows[0] ?? null);
  if (!sourceIssue) throw notFound("Source issue not found");

  const { ensureGitWorktreeBranchCoherent } = await import("./workspace-runtime.js");
  try {
    const result = await ensureGitWorktreeBranchCoherent({
      db: input.db,
      repoRoot: input.inspection.repoRoot,
      worktreePath: input.inspection.worktreePath,
      expectedBranchName: input.inspection.fromBranch,
      actualBranchName: input.inspection.toBranch,
      sourceIssue,
      executionWorkspaceId: input.workspace.id,
      heartbeatRunId: input.actor.runId,
      enableWorkspaceBranchReconcileForward: false,
      enableWorkspaceDirtyQuarantineRepair: true,
      persistForwardReconcile: false,
      reconcileOperationPhase: "worktree_prepare",
      recorder: null,
    });

    if (!result.dirtyQuarantineRepair) {
      throw unprocessable("Quarantine restore requires a dirty foreign-branch worktree to repair", {
        inspection: input.inspection,
      });
    }

    return {
      branchName: result.dirtyQuarantineRepair.rescueBranch,
      commitSha: result.dirtyQuarantineRepair.rescueCommitSha,
      fileCount: result.dirtyQuarantineRepair.fileCount,
      sourceAuditCommentId: result.dirtyQuarantineRepair.sourceAuditCommentId,
      claimantAuditCommentId: result.dirtyQuarantineRepair.claimantAuditCommentId,
    };
  } catch (error) {
    if (isWorkspaceRuntimeValidationFailure(error)) {
      throw unprocessable(error.message, {
        code: error.code,
        ...error.resultJson,
      });
    }
    throw error;
  }
}

async function localBranchExists(repoRoot: string, branch: string): Promise<boolean> {
  return runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot)
    .then(() => true)
    .catch(() => false);
}

// readOnly skips the default-branch probe, which fetches from the remote. The
// reaper dry run uses it, and defaultBranchCheckSkipped says when it applied.
async function inspectGitCloseReadiness(
  workspace: ExecutionWorkspace,
  options: { readOnly?: boolean } = {},
): Promise<{
  git: ExecutionWorkspaceCloseGitReadiness | null;
  warnings: string[];
  statusInspectionSucceeded: boolean;
  defaultBranchCheckSkipped?: boolean;
}> {
  const warnings: string[] = [];
  const workspacePath = readNullableString(workspace.providerRef) ?? readNullableString(workspace.cwd);
  const createdByRuntime = workspace.providerType === "git_worktree"
    ? isRuntimeOwnedGitBranch(workspace.metadata)
    : workspace.metadata?.createdByRuntime === true;
  const expectsGitInspection =
    workspace.providerType === "git_worktree" ||
    Boolean(workspace.repoUrl || workspace.baseRef || workspace.branchName || workspacePath);

  if (!expectsGitInspection) {
    return { git: null, warnings, statusInspectionSucceeded: true };
  }

  if (!workspacePath) {
    warnings.push("Workspace has no local path, so Paperclip cannot inspect git status before close.");
    return { git: null, warnings, statusInspectionSucceeded: false };
  }

  let workspacePathExists = false;
  try {
    workspacePathExists = await pathExists(workspacePath);
  } catch (error) {
    warnings.push(
      `Could not inspect git status for "${workspacePath}": ${error instanceof Error ? error.message : String(error)}`,
    );
    return { git: null, warnings, statusInspectionSucceeded: false };
  }
  if (!workspacePathExists) {
    warnings.push(`Workspace path "${workspacePath}" does not exist, so Paperclip cannot inspect git status before close.`);
    return {
      git: {
        repoRoot: null,
        workspacePath,
        branchName: workspace.branchName,
        baseRef: workspace.baseRef,
        hasDirtyTrackedFiles: false,
        hasUntrackedFiles: false,
        dirtyEntryCount: 0,
        untrackedEntryCount: 0,
        aheadCount: null,
        behindCount: null,
        isMergedIntoBase: null,
        createdByRuntime,
        recordedBranchExists: null,
        recordedBranchDeleted: false,
        safeRebindToDefaultBranch: false,
      },
      warnings,
      statusInspectionSucceeded: true,
    };
  }

  let repoRoot: string | null = null;
  try {
    repoRoot = (await runGit(["rev-parse", "--show-toplevel"], workspacePath)).stdout.trim() || null;
  } catch (error) {
    // A plain directory (e.g. a local_fs shared workspace) has no git state to
    // lose. Only treat it that way when no `.git` exists on the path, so a
    // broken or unreadable repository still fails closed.
    if (workspace.providerType !== "git_worktree" && !(await hasGitMarkerInPathOrAncestors(workspacePath))) {
      return {
        git: {
          repoRoot: null,
          workspacePath,
          branchName: workspace.branchName,
          baseRef: workspace.baseRef,
          hasDirtyTrackedFiles: false,
          hasUntrackedFiles: false,
          dirtyEntryCount: 0,
          untrackedEntryCount: 0,
          aheadCount: null,
          behindCount: null,
          isMergedIntoBase: null,
          createdByRuntime,
          recordedBranchExists: null,
          recordedBranchDeleted: false,
          safeRebindToDefaultBranch: false,
        },
        warnings,
        statusInspectionSucceeded: true,
      };
    }
    warnings.push(
      `Could not inspect git status for "${workspacePath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let branchName = workspace.branchName;
  if (repoRoot && !branchName) {
    try {
      branchName = (await runGit(["rev-parse", "--abbrev-ref", "HEAD"], workspacePath)).stdout.trim() || null;
    } catch {
      branchName = workspace.branchName;
    }
  }

  let dirtyEntryCount = 0;
  let untrackedEntryCount = 0;
  let statusInspectionSucceeded = false;
  if (repoRoot) {
    try {
      const statusOutput = (await runExpensiveGitStatus({
        args: ["status", "--porcelain=v1", "--untracked-files=all"],
        cwd: workspacePath,
        operation: "execution_workspaces.close_readiness_status",
        fairnessKeys: [
          `company:${workspace.companyId}`,
          `workspace:${workspace.id}`,
          ...(workspace.sourceIssueId ? [`issue:${workspace.sourceIssueId}`] : []),
        ],
      })).stdout;
      for (const line of statusOutput.split(/\r?\n/)) {
        if (!line) continue;
        if (line.startsWith("??")) {
          untrackedEntryCount += 1;
          continue;
        }
        dirtyEntryCount += 1;
      }
      statusInspectionSucceeded = true;
    } catch (error) {
      warnings.push(
        `Could not read git working tree status for "${workspacePath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  let aheadCount: number | null = null;
  let behindCount: number | null = null;
  let isMergedIntoBase: boolean | null = null;
  const baseRef = workspace.baseRef;

  if (repoRoot && baseRef) {
    try {
      const counts = (await runGit(["rev-list", "--left-right", "--count", `${baseRef}...HEAD`], workspacePath)).stdout.trim();
      const match = /^(\d+)\s+(\d+)$/.exec(counts);
      if (!match) throw new Error("Git returned invalid ahead/behind counts");
      behindCount = Number(match[1]);
      aheadCount = Number(match[2]);
      isMergedIntoBase = aheadCount === 0;
    } catch (error) {
      warnings.push(
        `Could not compare this workspace against ${baseRef}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  let recordedBranchExists: boolean | null = null;
  let recordedBranchDeleted = false;
  let safeRebindToDefaultBranch = false;
  let defaultBranchCheckSkipped = false;

  if (repoRoot && workspace.branchName) {
    recordedBranchExists = await localBranchExists(repoRoot, workspace.branchName);
    if (!recordedBranchExists) {
      recordedBranchDeleted = true;
      const isClean = dirtyEntryCount === 0 && untrackedEntryCount === 0;
      if (isClean && options.readOnly) {
        defaultBranchCheckSkipped = true;
        warnings.push(
          `The recorded branch "${workspace.branchName}" no longer exists in the repository. Paperclip skipped the default-branch check because it would fetch from the remote.`,
        );
      } else if (isClean) {
        const currentBranch = await readGitStdout(
          ["symbolic-ref", "--quiet", "--short", "HEAD"],
          workspacePath,
        ).catch(() => null);
        const defaultBranch = await detectDefaultBranch(repoRoot);
        const isOnDefaultBranch =
          Boolean(currentBranch) &&
          Boolean(defaultBranch) &&
          normalizeDefaultBranchForComparison(currentBranch) ===
            normalizeDefaultBranchForComparison(defaultBranch);
        if (isOnDefaultBranch) {
          safeRebindToDefaultBranch = true;
          warnings.push(
            `The recorded branch "${workspace.branchName}" no longer exists in the repository. Since the worktree is clean and HEAD is on the default branch "${currentBranch}", Paperclip can safely rebind this workspace to the default branch without destroying any work.`,
          );
        } else {
          warnings.push(
            `The recorded branch "${workspace.branchName}" no longer exists in the repository, and the worktree is clean, but HEAD is not on the default branch. Paperclip cannot safely rebind to the default branch until the worktree is moved to the default branch.`,
          );
        }
      } else {
        warnings.push(
          `The recorded branch "${workspace.branchName}" no longer exists in the repository, but the worktree is dirty. Paperclip cannot safely rebind to the default branch until the dirty state is resolved.`,
        );
      }
    }
  }

  return {
    git: {
      repoRoot,
      workspacePath,
      branchName,
      baseRef,
      hasDirtyTrackedFiles: dirtyEntryCount > 0,
      hasUntrackedFiles: untrackedEntryCount > 0,
      dirtyEntryCount,
      untrackedEntryCount,
      aheadCount,
      behindCount,
      isMergedIntoBase,
      createdByRuntime,
      recordedBranchExists,
      recordedBranchDeleted,
      safeRebindToDefaultBranch,
    },
    warnings,
    statusInspectionSucceeded,
    ...(defaultBranchCheckSkipped ? { defaultBranchCheckSkipped } : {}),
  };
}

export function readExecutionWorkspaceConfig(metadata: Record<string, unknown> | null | undefined): ExecutionWorkspaceConfig | null {
  const raw = isRecord(metadata?.config) ? metadata.config : null;
  if (!raw) return null;

  const config: ExecutionWorkspaceConfig = {
    environmentId: readNullableString(raw.environmentId),
    provisionCommand: readNullableString(raw.provisionCommand),
    runtimeProvisionCommand: readNullableString(raw.runtimeProvisionCommand),
    teardownCommand: readNullableString(raw.teardownCommand),
    cleanupCommand: readNullableString(raw.cleanupCommand),
    workspaceRuntime: cloneRecord(raw.workspaceRuntime),
    desiredState: readDesiredState(raw.desiredState),
    serviceStates: readServiceStates(raw.serviceStates),
  };

  const hasConfig = Object.values(config).some((value) => {
    if (value === null) return false;
    if (typeof value === "object") return Object.keys(value).length > 0;
    return true;
  });

  return hasConfig ? config : null;
}

const LIVE_EXECUTION_RUN_STATUSES = ["queued", "running"] as const;

function liveRunAssociatedWithIssue(): SQL {
  return or(
    eq(heartbeatRuns.id, issues.checkoutRunId),
    eq(heartbeatRuns.id, issues.executionRunId),
    eq(heartbeatRuns.issueId, issues.id),
    eq(heartbeatRuns.nativeIssueId, issues.id),
    sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issues.id}::text`,
    sql`${heartbeatRuns.contextSnapshot} ->> 'taskId' = ${issues.id}::text`,
  )!;
}

/**
 * Detach issues pointing at a closed execution workspace.
 *
 * Clearing the id alone would strand `executionWorkspacePreference:
 * "reuse_existing"` with a null id — the unrealizable pair that
 * `assertReusableExecutionWorkspaceBound` refuses at write time. This write
 * bypasses issueService, so it clears the paired preference itself (as the
 * heartbeat detach path does); otherwise the next PATCH touching workspace
 * fields would 422 on state the close wrote. Other preferences are left alone:
 * they are mode intents that stay meaningful without an id, and nulling them
 * would silently move where the next run lands.
 *
 * The write is not a blind clear. A card still needs the workspace when the
 * row is no longer closed (a reopen won the race), when the card is not
 * terminal (it was reopened or is still active), or when its checkout or
 * execution run is queued or running. Those cards are left bound. A deliberate
 * shared-session archive, reprovision, or unrestorable-directory recovery
 * passes `detachOpenIssues` so idle open cards are cleared; a live run is
 * still kept, except `recoveringIssueId`, the run that is about to provision
 * a fresh workspace. Each detached card gets an activity row so the clear is
 * visible.
 *
 * The scope is deliberately mode-agnostic. An isolated workspace is not
 * necessarily owned by a single card: a child can inherit its parent's vehicle
 * under `reuse_existing`, so one workspace row can be pointed at by a whole
 * subtree. Archiving it therefore has to detach every finished issue that
 * points at it, not only the card whose PATCH triggered the close — otherwise
 * the untouched siblings keep a dangling pointer at a closed row and dispatch
 * throws `inherited_workspace_reuse_unavailable` (SUP-17621).
 */
export async function detachIssuesFromClosedExecutionWorkspace(
  db: Db,
  input: {
    companyId: string;
    executionWorkspaceId: string;
    detachOpenIssues?: boolean;
    recoveringIssueId?: string | null;
    cleanupReason?: string | null;
    cause?: string | null;
    archivedAt?: Date | null;
    actor?: Pick<LogActivityInput, "actorType" | "actorId" | "agentId" | "runId" | "agentApiKeyId" | "boardApiKeyId">;
    postCommitPublications?: ActivityPublication[];
  },
) {
  const noLiveRun = notExists(
    db.select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, issues.companyId),
        inArray(heartbeatRuns.status, [...LIVE_EXECUTION_RUN_STATUSES]),
        liveRunAssociatedWithIssue(),
      )),
  );
  const workspaceStillClosed = sql<boolean>`exists (
    select 1 from ${executionWorkspaces} closed_workspace
    where closed_workspace.id = ${input.executionWorkspaceId}
      and closed_workspace.company_id = ${input.companyId}
      and closed_workspace.status in ('archived', 'cleanup_failed')
  )`;
  const finishedOrDeliberate = input.detachOpenIssues
    ? undefined
    : inArray(issues.status, ["done", "cancelled"]);
  const eligible = input.recoveringIssueId
    ? or(eq(issues.id, input.recoveringIssueId), and(finishedOrDeliberate, noLiveRun))
    : and(finishedOrDeliberate, noLiveRun);
  const detached = await db
    .update(issues)
    .set({
      executionWorkspaceId: null,
      executionWorkspacePreference: sql`case when ${issues.executionWorkspacePreference} = 'reuse_existing' then null else ${issues.executionWorkspacePreference} end`,
      updatedAt: new Date(),
    })
    .where(and(
      eq(issues.companyId, input.companyId),
      eq(issues.executionWorkspaceId, input.executionWorkspaceId),
      workspaceStillClosed,
      eligible,
    ))
    .returning({ id: issues.id });
  for (const issue of detached) {
    await logActivityInTransaction(db, {
      companyId: input.companyId,
      actorType: input.actor?.actorType ?? "system",
      actorId: input.actor?.actorId ?? "execution_workspace_detach",
      agentId: input.actor?.agentId,
      runId: input.actor?.runId,
      agentApiKeyId: input.actor?.agentApiKeyId,
      boardApiKeyId: input.actor?.boardApiKeyId,
      action: "issue.execution_workspace_detached",
      entityType: "issue",
      entityId: issue.id,
      issueId: issue.id,
      createdAt: input.archivedAt ?? undefined,
      details: {
        executionWorkspaceId: input.executionWorkspaceId,
        cleanupReason: input.cleanupReason ?? null,
        cause: input.cause ?? null,
        reason: "closed_execution_workspace",
      },
    }, input.postCommitPublications);
  }
  return detached;
}

export function mergeExecutionWorkspaceConfig(
  metadata: Record<string, unknown> | null | undefined,
  patch: Partial<ExecutionWorkspaceConfig> | null,
): Record<string, unknown> | null {
  const nextMetadata = isRecord(metadata) ? { ...metadata } : {};
  const current = readExecutionWorkspaceConfig(metadata) ?? {
    environmentId: null,
    provisionCommand: null,
    runtimeProvisionCommand: null,
    teardownCommand: null,
    cleanupCommand: null,
    workspaceRuntime: null,
    desiredState: null,
    serviceStates: null,
  };

  if (patch === null) {
    delete nextMetadata.config;
    return Object.keys(nextMetadata).length > 0 ? nextMetadata : null;
  }

  const nextConfig: ExecutionWorkspaceConfig = {
    environmentId: patch.environmentId !== undefined ? readNullableString(patch.environmentId) : current.environmentId,
    provisionCommand: patch.provisionCommand !== undefined ? readNullableString(patch.provisionCommand) : current.provisionCommand,
    runtimeProvisionCommand:
      patch.runtimeProvisionCommand !== undefined
        ? readNullableString(patch.runtimeProvisionCommand)
        : current.runtimeProvisionCommand,
    teardownCommand: patch.teardownCommand !== undefined ? readNullableString(patch.teardownCommand) : current.teardownCommand,
    cleanupCommand: patch.cleanupCommand !== undefined ? readNullableString(patch.cleanupCommand) : current.cleanupCommand,
    workspaceRuntime: patch.workspaceRuntime !== undefined ? cloneRecord(patch.workspaceRuntime) : current.workspaceRuntime,
    desiredState:
      patch.desiredState !== undefined
        ? readDesiredState(patch.desiredState)
        : current.desiredState,
    serviceStates:
      patch.serviceStates !== undefined ? readServiceStates(patch.serviceStates) : current.serviceStates,
  };

  const hasConfig = Object.values(nextConfig).some((value) => {
    if (value === null) return false;
    if (typeof value === "object") return Object.keys(value).length > 0;
    return true;
  });

  if (hasConfig) {
    nextMetadata.config = {
      environmentId: nextConfig.environmentId,
      provisionCommand: nextConfig.provisionCommand,
      runtimeProvisionCommand: nextConfig.runtimeProvisionCommand,
      teardownCommand: nextConfig.teardownCommand,
      cleanupCommand: nextConfig.cleanupCommand,
      workspaceRuntime: nextConfig.workspaceRuntime,
      desiredState: nextConfig.desiredState,
      serviceStates: nextConfig.serviceStates ?? null,
    };
  } else {
    delete nextMetadata.config;
  }

  return Object.keys(nextMetadata).length > 0 ? nextMetadata : null;
}

function toRuntimeService(
  row: WorkspaceRuntimeServiceRow & { configIndex?: number | null },
): WorkspaceRuntimeService {
  return {
    id: row.id,
    companyId: row.companyId,
    projectId: row.projectId ?? null,
    projectWorkspaceId: row.projectWorkspaceId ?? null,
    executionWorkspaceId: row.executionWorkspaceId ?? null,
    issueId: row.issueId ?? null,
    scopeType: row.scopeType as WorkspaceRuntimeService["scopeType"],
    scopeId: row.scopeId ?? null,
    serviceName: row.serviceName,
    status: row.status as WorkspaceRuntimeService["status"],
    lifecycle: row.lifecycle as WorkspaceRuntimeService["lifecycle"],
    reuseKey: row.reuseKey ?? null,
    command: row.command ?? null,
    cwd: row.cwd ?? null,
    port: row.port ?? null,
    url: row.url ?? null,
    provider: row.provider as WorkspaceRuntimeService["provider"],
    providerRef: row.providerRef ?? null,
    ownerAgentId: row.ownerAgentId ?? null,
    startedByRunId: row.startedByRunId ?? null,
    lastUsedAt: row.lastUsedAt,
    startedAt: row.startedAt,
    stoppedAt: row.stoppedAt ?? null,
    stopPolicy: (row.stopPolicy as Record<string, unknown> | null) ?? null,
    healthStatus: row.healthStatus as WorkspaceRuntimeService["healthStatus"],
    exposure: (row.exposure as WorkspaceRuntimeService["exposure"]) ?? null,
    configIndex: row.configIndex ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toExecutionWorkspaceRuntimeService(
  row: WorkspaceRuntimeServiceRow & { configIndex?: number | null },
): WorkspaceRuntimeService {
  return toRuntimeService(row);
}

function toExecutionWorkspace(
  row: ExecutionWorkspaceRow,
  runtimeServices: WorkspaceRuntimeService[] = [],
  deliveryState: ExecutionWorkspaceDeliveryState = "unknown",
): ExecutionWorkspace {
  let metadata = row.metadata ?? null;
  if (metadata?.workspaceProviderPreparationPlacement !== undefined) {
    metadata = { ...metadata };
    delete metadata.workspaceProviderPreparationPlacement;
  }
  return {
    id: row.id,
    companyId: row.companyId,
    projectId: row.projectId,
    projectWorkspaceId: row.projectWorkspaceId ?? null,
    sourceIssueId: row.sourceIssueId ?? null,
    mode: row.mode as ExecutionWorkspace["mode"],
    strategyType: row.strategyType as ExecutionWorkspace["strategyType"],
    name: row.name,
    status: row.status as ExecutionWorkspace["status"],
    deliveryState,
    cwd: row.cwd ?? null,
    repoUrl: row.repoUrl ?? null,
    baseRef: row.baseRef ?? null,
    branchName: row.branchName ?? null,
    providerType: row.providerType as ExecutionWorkspace["providerType"],
    providerRef: row.providerRef ?? null,
    derivedFromExecutionWorkspaceId: row.derivedFromExecutionWorkspaceId ?? null,
    lastUsedAt: row.lastUsedAt,
    openedAt: row.openedAt,
    closedAt: row.closedAt ?? null,
    cleanupEligibleAt: row.cleanupEligibleAt ?? null,
    cleanupReason: row.cleanupReason ?? null,
    config: readExecutionWorkspaceConfig((row.metadata as Record<string, unknown> | null) ?? null),
    metadata,
    runtimeServices,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toExecutionWorkspaceSummary(
  row: Pick<ExecutionWorkspaceRow, "id" | "name" | "mode" | "status" | "cwd" | "branchName" | "projectWorkspaceId" | "lastUsedAt">,
): ExecutionWorkspaceSummary {
  return {
    id: row.id,
    name: row.name,
    mode: row.mode as ExecutionWorkspaceSummary["mode"],
    status: row.status as ExecutionWorkspaceSummary["status"],
    cwd: row.cwd ?? null,
    branchName: row.branchName ?? null,
    projectWorkspaceId: row.projectWorkspaceId ?? null,
    lastUsedAt: row.lastUsedAt,
  };
}

function maxDate(...values: Array<Date | string | null | undefined>): Date {
  let latest = new Date(0);
  for (const value of values) {
    if (!value) continue;
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(date.getTime()) && date.getTime() > latest.getTime()) latest = date;
  }
  return latest;
}

function toWorkspaceOverviewPrimaryService(
  service: WorkspaceRuntimeService | null,
): WorkspaceOverviewPrimaryService | null {
  if (!service) return null;
  return {
    id: service.id,
    serviceName: service.serviceName,
    status: service.status,
    url: service.url,
    port: service.port,
    healthStatus: service.healthStatus,
    exposure: service.exposure ?? null,
    updatedAt: service.updatedAt,
  };
}

function selectPrimaryOverviewService(services: WorkspaceRuntimeService[]) {
  return services.find((service) => service.status === "running" && service.url)
    ?? services.find((service) => service.url)
    ?? services.find((service) => service.status === "running")
    ?? services[0]
    ?? null;
}

function usesInheritedProjectRuntimeServices(row: ExecutionWorkspaceRow) {
  if (row.mode !== "shared_workspace" || !row.projectWorkspaceId) return false;
  return !readExecutionWorkspaceConfig((row.metadata as Record<string, unknown> | null) ?? null)?.workspaceRuntime;
}

function noActiveRuntimeServicesForWorkspaceCondition(row: ExecutionWorkspaceRow) {
  const inheritedProjectWorkspaceId = usesInheritedProjectRuntimeServices(row) ? row.projectWorkspaceId : null;
  const activeServiceConditions = inheritedProjectWorkspaceId
    ? and(
        eq(workspaceRuntimeServices.companyId, row.companyId),
        or(
          and(
            eq(workspaceRuntimeServices.projectWorkspaceId, inheritedProjectWorkspaceId),
            eq(workspaceRuntimeServices.scopeType, "project_workspace"),
          ),
          eq(workspaceRuntimeServices.executionWorkspaceId, row.id),
        ),
        ne(workspaceRuntimeServices.status, "stopped"),
      )
    : and(
        eq(workspaceRuntimeServices.companyId, row.companyId),
        eq(workspaceRuntimeServices.executionWorkspaceId, row.id),
        ne(workspaceRuntimeServices.status, "stopped"),
      );
  return sql`not exists (select 1 from ${workspaceRuntimeServices} where ${activeServiceConditions})`;
}

export function selectEffectiveRuntimeServicesForExecutionWorkspace(
  row: ExecutionWorkspaceRow,
  executionRuntimeServiceRows: WorkspaceRuntimeServiceRow[],
  projectRuntimeServiceRows: WorkspaceRuntimeServiceRow[],
  projectWorkspaceMetadata: Record<string, unknown> | null,
): Array<WorkspaceRuntimeServiceRow & { configIndex?: number | null }> {
  if (!usesInheritedProjectRuntimeServices(row)) {
    const workspaceRuntime = readExecutionWorkspaceConfig(
      (row.metadata as Record<string, unknown> | null) ?? null,
    )?.workspaceRuntime ?? null;
    return workspaceRuntime
      ? selectConfiguredRuntimeServiceRows(executionRuntimeServiceRows, workspaceRuntime, {
          fallbackScopeTypes: ["execution_workspace"],
        })
      : executionRuntimeServiceRows;
  }

  const workspaceRuntime = readProjectWorkspaceRuntimeConfig(projectWorkspaceMetadata)?.workspaceRuntime ?? null;
  const effectiveProjectRows = selectConfiguredRuntimeServiceRows(
    projectRuntimeServiceRows,
    workspaceRuntime,
  );
  const executionScopedRows = selectConfiguredRuntimeServiceRows(
    executionRuntimeServiceRows.filter(
      (runtimeService) => runtimeService.scopeType !== "project_workspace",
    ),
    workspaceRuntime,
  );
  return [...effectiveProjectRows, ...executionScopedRows].sort(
    (left, right) =>
      (left.configIndex ?? Number.MAX_SAFE_INTEGER) -
      (right.configIndex ?? Number.MAX_SAFE_INTEGER),
  );
}

async function loadEffectiveRuntimeServicesByExecutionWorkspace(
  db: RuntimeServiceReadDb,
  companyId: string,
  rows: ExecutionWorkspaceRow[],
) {
  if (rows.length === 0) return new Map<string, Array<WorkspaceRuntimeServiceRow & { configIndex?: number | null }>>();
  const inheritedRows = rows.filter((row) => usesInheritedProjectRuntimeServices(row));
  const projectWorkspaceIds = inheritedRows
    .map((row) => row.projectWorkspaceId)
    .filter((value): value is string => Boolean(value));
  const uniqueProjectWorkspaceIds = [...new Set(projectWorkspaceIds)];
  const [executionRuntimeServices, projectRuntimeServices, projectWorkspaceRows] = await Promise.all([
    listCurrentRuntimeServicesForExecutionWorkspaces(
      db,
      companyId,
      rows.map((row) => row.id),
    ),
    uniqueProjectWorkspaceIds.length > 0
      ? listCurrentRuntimeServicesForProjectWorkspaces(
          db,
          companyId,
          uniqueProjectWorkspaceIds,
        )
      : Promise.resolve(new Map<string, WorkspaceRuntimeServiceRow[]>()),
    uniqueProjectWorkspaceIds.length > 0
      ? db
          .select({
            id: projectWorkspaces.id,
            metadata: projectWorkspaces.metadata,
          })
          .from(projectWorkspaces)
          .where(
            and(
              eq(projectWorkspaces.companyId, companyId),
              inArray(projectWorkspaces.id, uniqueProjectWorkspaceIds),
            ),
          )
      : Promise.resolve([]),
  ]);
  const projectWorkspaceMetadataById = new Map(
    projectWorkspaceRows.map((row) => [
      row.id,
      (row.metadata as Record<string, unknown> | null) ?? null,
    ]),
  );

  return new Map(
    rows.map((row) => [
      row.id,
      selectEffectiveRuntimeServicesForExecutionWorkspace(
        row,
        executionRuntimeServices.get(row.id) ?? [],
        row.projectWorkspaceId ? (projectRuntimeServices.get(row.projectWorkspaceId) ?? []) : [],
        row.projectWorkspaceId ? (projectWorkspaceMetadataById.get(row.projectWorkspaceId) ?? null) : null,
      ),
    ] as const),
  );
}

type WorkspaceOverviewPageRow = ExecutionWorkspaceRow & {
  projectName: string | null;
  projectWorkspaceMetadata: Record<string, unknown> | null;
};

type WorkspaceOverviewIssueRow = WorkspaceOverviewLinkedIssue & {
  executionWorkspaceId: string;
};

function hasSettledBootstrapNoWorkReceipt(
  finalization: typeof nativeRunFinalizations.$inferSelect,
  run: typeof heartbeatRuns.$inferSelect,
): boolean {
  if (
    run.runtimeMode !== "native"
    || run.status !== "failed"
    || run.finishedAt === null
    || finalization.leaseOwner !== null
    || finalization.resultId !== null
    || run.processPid !== null
    || run.processGroupId !== null
    || hasWorkspaceRestoreFailure(run.resultJson)
    || run.runnerProfileJson?.nativeWorkspaceSync != null
    || run.runnerProfileJson?.nativeWorkspaceFinalizationOwner != null
  ) {
    return false;
  }
  const recovery = parseObject(run.resultJson?.executionRecovery);
  if (recovery.kind === "bootstrap" && recovery.providerWorkStarted === false) return true;
  const failureDetail = parseObject(finalization.failureDetail);
  return failureDetail.recoveryMode === "bootstrap_retry"
    && failureDetail.providerSessionEstablished === false
    && failureDetail.providerEventsExist === false
    && failureDetail.checkpointExists === false;
}

async function inspectPendingTaskWorkspaceRecovery(
  tx: DbTransaction,
  input: { companyId: string; issueId: string; excludeRunId?: string },
  options?: { allowSupersededBootstrapRetry?: boolean },
): Promise<{ blocked: boolean; retireableBootstrapRunIds: string[] }> {
  const rows = await tx.select({ finalization: nativeRunFinalizations, run: heartbeatRuns })
    .from(nativeRunFinalizations).innerJoin(heartbeatRuns, and(
      eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId), eq(heartbeatRuns.id, nativeRunFinalizations.runId),
    )).where(and(eq(nativeRunFinalizations.companyId, input.companyId), eq(nativeRunFinalizations.issueId, input.issueId),
      input.excludeRunId ? ne(nativeRunFinalizations.runId, input.excludeRunId) : undefined));
  if (rows.length === 0) return { blocked: false, retireableBootstrapRunIds: [] };
  const allowSupersededBootstrapRetry = options?.allowSupersededBootstrapRetry === true;
  if (rows.some(({ finalization, run }) => finalization.leaseOwner ||
      !["succeeded", "interrupted", "failed", "cancelled", "timed_out"].includes(run.status) ||
      (!["committed", "terminal_failure"].includes(finalization.phase)
        && !(allowSupersededBootstrapRetry
          && finalization.phase === "retryable_failure"
          && hasSettledBootstrapNoWorkReceipt(finalization, run))))) {
    return { blocked: true, retireableBootstrapRunIds: [] };
  }
  const runIds = rows.map(({ run }) => run.id);
  const [pendingLease] = await tx.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, input.companyId), inArray(environmentLeases.heartbeatRunId, runIds),
    or(and(isNull(environmentLeases.releasedAt),
        sql`not coalesce(${environmentLeases.status} = 'retained'
          and ${environmentLeases.leasePolicy} = 'reuse_by_environment'
          and ${environmentLeases.cleanupStatus} = 'success', false)`),
      eq(environmentLeases.status, "pending_cleanup"), eq(environmentLeases.cleanupStatus, "failed"),
      sql`${environmentLeases.metadata} ? 'nativeWorkspaceExportResume'`),
  )).limit(1);
  if (pendingLease) return { blocked: true, retireableBootstrapRunIds: [] };
  const operations = await tx.select({ runId: workspaceOperations.heartbeatRunId, status: workspaceOperations.status })
    .from(workspaceOperations).where(and(eq(workspaceOperations.companyId, input.companyId),
      inArray(workspaceOperations.heartbeatRunId, runIds), eq(workspaceOperations.phase, "workspace_finalize")))
    .orderBy(desc(workspaceOperations.createdAt),
      asc(sql`case when ${workspaceOperations.status} = 'succeeded' then 1 else 0 end`));
  const latest = new Map<string, string>();
  for (const operation of operations) {
    if (operation.runId && !latest.has(operation.runId)) latest.set(operation.runId, operation.status);
  }
  const bootstrapRunIds = rows.filter(({ finalization, run }) => {
    if (!hasSettledBootstrapNoWorkReceipt(finalization, run)) return false;
    const status = latest.get(run.id);
    if (finalization.phase === "terminal_failure") return status === "failed";
    return allowSupersededBootstrapRetry && finalization.phase === "retryable_failure" && status !== "running";
  }).map(({ run }) => run.id);
  const providerEvidence = await nativeSessionProviderEvidence(tx, bootstrapRunIds);
  const noWorkFailures = new Set(bootstrapRunIds.filter(id => !providerEvidence.has(id)));
  const blocked = rows.some(({ finalization, run }) => {
    if (finalization.phase === "retryable_failure") return !noWorkFailures.has(run.id);
    const status = latest.get(run.id);
    if (status !== undefined) return status !== "succeeded" && !noWorkFailures.has(run.id);
    return finalization.phase === "terminal_failure" && finalization.resultId !== null;
  });
  if (blocked) return { blocked: true, retireableBootstrapRunIds: [] };
  const retireableBootstrapRunIds = rows
    .filter(({ finalization, run }) => finalization.phase === "retryable_failure" && noWorkFailures.has(run.id))
    .map(({ run }) => run.id);
  return { blocked: false, retireableBootstrapRunIds };
}

async function hasPendingTaskWorkspaceRecovery(tx: DbTransaction, input: {
  companyId: string; issueId: string; excludeRunId?: string;
}) {
  return (await inspectPendingTaskWorkspaceRecovery(tx, input)).blocked;
}

/**
 * Clears a task's binding to a relative's execution workspace that an older
 * release created, so its next run realizes its own workspace from the project
 * base. The relative and the shared workspace are never changed. Does nothing
 * while another run of the task (other than `runId`) is running or its earlier
 * run still owns workspace finalization or recovery. Runs inside the caller's
 * transaction; returns whether the binding was released.
 */
export async function releaseAncestorWorkspaceBinding(tx: DbTransaction, input: { companyId: string; issueId: string; runId?: string }) {
  const [task] = await tx.select().from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).for("update");
  if (!task?.executionWorkspaceId || task.workspacePendingSelection) return false;
  if (!await bindsRelativesExecutionWorkspace(tx, { companyId: input.companyId, executionWorkspaceId: task.executionWorkspaceId, task })) {
    return false;
  }
  if (await hasActiveTaskWorkspaceRunHolder(tx, {
    companyId: input.companyId, issueId: input.issueId, executionRunId: task.executionRunId, excludeRunId: input.runId,
  })) return false;
  if (await hasPendingTaskWorkspaceRecovery(tx, { companyId: input.companyId, issueId: input.issueId, excludeRunId: input.runId })) return false;
  const selection = task.workspaceSelection;
  await notifyStatusCardIssueChange(tx, task.companyId);
  await tx.update(issues).set({
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    // Without a project workspace the old settings described the relative's
    // task files; the project's defaults apply instead, as for a top-level task.
    executionWorkspaceSettings: task.projectWorkspaceId
      ? buildIndependentTaskWorkspaceSettings(task.executionWorkspaceSettings)
      : null,
    ...(selection?.selection.kind === "existing" ? { workspaceSelection: null } : {}),
    workspaceBindingRevision: task.workspaceBindingRevision + 1,
    updatedAt: new Date(),
  }).where(eq(issues.id, task.id));
  return true;
}

// Compaction trash older than this belongs to no compaction in progress: the
// move and the guard finish in one short transaction.
const WORKSPACE_COMPACTION_TRASH_STALE_MS = 60 * 60 * 1000;
const WORKSPACE_COMPACTION_TRASH_PURGE_INTERVAL_MS = 30 * 60 * 1000;
const TERMINAL_HOLD_RESET_LIMIT = 65_536;

export function executionWorkspaceService(db: Db, opts: ExecutionWorkspaceServiceOptions = {}) {
  const destroyRemoteLease: DestroyRemoteWorkspaceLease = input => opts.destroyRemoteWorkspaceLease
    ? opts.destroyRemoteWorkspaceLease(input)
    : import("./environment-runtime.js").then(({ environmentRuntimeService }) => environmentRuntimeService(db).destroyRemoteWorkspaceLease(input));
  async function inspectWorkspace(
    workspace: ExecutionWorkspace,
    options: { readOnly?: boolean } = {},
    recoveryPullRequest?: { number: number; headSha: string },
  ) {
    if (readRemoteWorkspaceAuthority(workspace.metadata)) {
      const state = await inspectRemoteWorkspacePersistence(db, workspace);
      return { statusInspectionSucceeded: state.ready, warnings: state.reason ? [state.reason] : [], git: null };
    }
    if (workspace.providerType !== "plugin") return (opts.inspectGitCloseReadiness ?? inspectGitCloseReadiness)(workspace, options);
    const [row] = await db.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.id, workspace.id), eq(executionWorkspaces.companyId, workspace.companyId)));
    if (!row) throw notFound("Workspace is unavailable");
    let state;
    try { state = await inspectPluginWorkspace(db, opts.pluginWorkerManager, row, recoveryPullRequest); }
    catch (error) {
      const failure = terminalWorkspaceFailure(error);
      return { statusInspectionSucceeded: false, warnings: [`Workspace storage inspection is unavailable; data was retained. ${failure.message}`], git: null, failure };
    }
    return { statusInspectionSucceeded: true, warnings: [], git: {
      repoRoot: `/workspaces/${workspace.id}`, workspacePath: `/workspaces/${workspace.id}`,
      branchName: state.branchName, baseRef: workspace.baseRef,
      hasDirtyTrackedFiles: state.hasDirtyTrackedFiles || state.hasLocalOnlyData,
      hasUntrackedFiles: state.hasUntrackedFiles, dirtyEntryCount: state.hasDirtyTrackedFiles ? 1 : 0,
      untrackedEntryCount: state.hasUntrackedFiles ? 1 : 0, aheadCount: null, behindCount: null,
      isMergedIntoBase: state.isMergedIntoBase, createdByRuntime: workspace.metadata?.createdByRuntime === true,
      recordedBranchExists: null, recordedBranchDeleted: false, safeRebindToDefaultBranch: false,
      headSha: state.headSha,
    } };
  }
  async function resolveSourceWorkspaceConfiguration(input: {
    companyId: string; issueId?: string | null; assigneeAgentId?: string | null;
    assigneeAdapterOverrides?: unknown; executionWorkspaceSettings?: unknown;
    executionWorkspacePolicy: unknown; typedSelection?: boolean; projectId?: string | null; executionPolicy?: unknown;
    sourceWorkspaceId?: string | null; inheritProviderDefaults?: boolean;
  }, reader: Db | DbTransaction = db) {
    const [task] = input.issueId ? await reader.select().from(issues).where(and(
      eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
    )) : [];
    const assigneeAgentId = task ? task.assigneeAgentId : input.assigneeAgentId;
    const [agent] = assigneeAgentId ? await reader.select({ adapterConfig: agents.adapterConfig, permissions: agents.permissions }).from(agents)
      .where(and(eq(agents.id, assigneeAgentId), eq(agents.companyId, input.companyId))) : [];
    const overrides = assigneeAgentId ? parseIssueAssigneeAdapterOverrides(task ? task.assigneeAdapterOverrides : input.assigneeAdapterOverrides) : null;
    const experimental = await instanceSettingsService(db).getExperimental();
    const sourceId = input.sourceWorkspaceId ?? task?.projectWorkspaceId;
    const sourceProjectId = input.projectId ?? task?.projectId;
    const [source] = sourceId || sourceProjectId ? await reader.select({ repoUrl: projectWorkspaces.repoUrl }).from(projectWorkspaces).where(and(
      eq(projectWorkspaces.companyId, input.companyId),
      sourceId ? eq(projectWorkspaces.id, sourceId) : eq(projectWorkspaces.projectId, sourceProjectId!),
    )).orderBy(desc(projectWorkspaces.isPrimary), asc(projectWorkspaces.createdAt), asc(projectWorkspaces.id)).limit(1) : [];
    const effectivePolicy = input.inheritProviderDefaults === false
      ? parseProjectExecutionWorkspacePolicy(input.executionWorkspacePolicy)
      : await effectiveProjectWorkspacePolicy(reader, input.companyId, input.executionWorkspacePolicy, Boolean(source?.repoUrl));
    const projectPolicy = applyDefaultIsolatedExecutionWorkspacePolicy({
      projectPolicy: gateProjectExecutionWorkspacePolicy(effectivePolicy, experimental.enableIsolatedWorkspaces || Boolean(effectivePolicy?.storageProviderPluginId)),
      defaultIsolatedWorkspacesEnabled: experimental.enableIsolatedWorkspaces && experimental.enableIsolatedWorkspacesByDefault,
      hasProjectWorkspace: true,
    });
    const settingsEnabled = experimental.enableIsolatedWorkspaces || Boolean(effectivePolicy?.storageProviderPluginId) || input.typedSelection || task?.workspaceSelection || task?.executionWorkspaceId;
    const issueSettings = settingsEnabled ? parseIssueExecutionWorkspaceSettings(input.executionWorkspaceSettings) : null;
    const projectId = task ? task.projectId : input.projectId;
    const [organization] = projectId ? await reader.select({ companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
      .from(projects).where(and(eq(projects.id, projectId), eq(projects.companyId, input.companyId))) : [];
    const trust = resolveCoreTrustPreset({ companyId: input.companyId, agent,
      project: organization, workspaceSourceProject: { companyId: input.companyId, executionWorkspacePolicy: input.executionWorkspacePolicy },
      issue: { companyId: input.companyId, executionPolicy: task ? task.executionPolicy : input.executionPolicy } });
    if (trust.kind === "denied") throw forbidden(trust.detail, { code: trust.reason });
    const resolvedMode = resolveExecutionWorkspaceMode({ projectPolicy, issueSettings, legacyUseProjectWorkspace: overrides?.useProjectWorkspace ?? null });
    const mode = trust.kind === "low_trust_review" && resolvedMode === "shared_workspace" ? "isolated_workspace" : resolvedMode;
    const config = buildExecutionWorkspaceAdapterConfig({ agentConfig: parseObject(agent?.adapterConfig), projectPolicy, issueSettings, mode,
      legacyUseProjectWorkspace: overrides?.useProjectWorkspace ?? null, adapterConfigOverrides: overrides?.adapterConfig });
    return { strategy: resolveEffectiveWorkspaceStrategyType(mode, config), config };
  }

  async function resolveSourceWorkspaceStrategy(input: Parameters<typeof resolveSourceWorkspaceConfiguration>[0], reader: Db | DbTransaction = db) {
    return (await resolveSourceWorkspaceConfiguration(input, reader)).strategy;
  }

  async function validateSelection(input: { taskCreation?: TaskWorkspaceCreationTrustContext; companyId: string; actor: AuthorizationActor; selection: TaskWorkspaceSelection; issueId?: string | null; parentIssueId?: string | null; assigneeAgentId?: string | null; assigneeUserId?: string | null; assigneeAdapterOverrides?: unknown; projectId?: string | null; executionPolicy?: unknown; preserveImplicitDefaultSettings?: boolean }, reader: Db | DbTransaction = db, storedForRun = false) {
    const selection = taskWorkspaceSelectionSchema.parse(input.selection);
    if (selection.kind === "existing") {
      const [workspace] = await reader.select().from(executionWorkspaces).where(and(
        eq(executionWorkspaces.id, selection.workspaceId), eq(executionWorkspaces.companyId, input.companyId),
        taskWorkspaceSelectableCondition(),
        storedForRun ? undefined : await executionWorkspaceReadSqlCondition(reader, input.actor),
      ));
      if (!workspace) throw notFound("Workspace is unavailable or inaccessible");
      if (!storedForRun) {
        await assertExecutionWorkspaceRecordAccess(reader, input.actor, input.companyId, workspace.id);
      }
      await assertSelectedWorkspaceTrust(reader, {
        companyId: input.companyId, sourceProjectId: workspace.projectId, sourceWorkspaceId: workspace.id,
        actor: input.actor, issueId: input.issueId, assigneeAgentId: input.assigneeAgentId, taskCreation: input.taskCreation,
      });
      return { executionWorkspaceId: workspace.id, projectWorkspaceId: workspace.projectWorkspaceId,
        executionWorkspacePreference: "reuse_existing", executionWorkspaceSettings: { mode: workspace.mode } };
    }
    if (selection.kind === "configured_source") {
      const [source] = await reader.select({ id: projectWorkspaces.id, projectId: projectWorkspaces.projectId, executionWorkspacePolicy: projects.executionWorkspacePolicy }).from(projectWorkspaces)
        .innerJoin(projects, eq(projects.id, projectWorkspaces.projectId)).where(and(
          eq(projectWorkspaces.id, selection.projectWorkspaceId), eq(projectWorkspaces.companyId, input.companyId),
          await projectReadSqlCondition(reader, input.actor),
        ));
      if (!source) throw notFound("Workspace source is unavailable or inaccessible");
      const mode = selection.mode === "shared" ? "shared_workspace" : "isolated_workspace";
      let executionWorkspaceSettings: Record<string, unknown> = { mode };
      if (input.preserveImplicitDefaultSettings) {
        const [task] = input.issueId ? await reader.select({ settings: issues.executionWorkspaceSettings,
          intent: issues.workspaceSelection }).from(issues).where(and(eq(issues.id, input.issueId),
          eq(issues.companyId, input.companyId), await issueReadSqlCondition(reader, input.actor))) : [];
        if (!task || !["project", "task_default"].includes(task.intent?.source ?? "")
          || !isDeepStrictEqual(task.intent?.selection, selection)) throw conflict("Task workspace default changed");
        executionWorkspaceSettings = { ...parseObject(task.settings), mode };
      }
      await resolveSourceWorkspaceStrategy({ ...input, typedSelection: true,
        executionWorkspaceSettings, executionWorkspacePolicy: source.executionWorkspacePolicy, sourceWorkspaceId: source.id }, reader);
      await assertTaskWorkspaceSourceProjectAccess(reader, input.actor, input.companyId, source.projectId);
      return { executionWorkspaceId: null, projectWorkspaceId: source.id, executionWorkspacePreference: null,
        executionWorkspaceSettings };
    }
    return { executionWorkspaceId: null, projectWorkspaceId: null, executionWorkspacePreference: null,
      executionWorkspaceSettings: { mode: "shared_workspace" } };
  }

  async function validateStoredSelectionForRun(input: Parameters<typeof validateSelection>[0], reader: Db | DbTransaction = db) {
    if (!input.issueId) throw forbidden("Persisted workspace selection requires a current task");
    await assertTaskWorkspaceExecutionAccess(reader, input.actor, input.companyId, {
      issueId: input.issueId,
      persistedSelection: input.selection,
    });
    return validateSelection(input, reader, true);
  }

  async function inspectTaskWorkspace(companyId: string, issueId: string, actor: AuthorizationActor) {
    const [task] = await db.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId), await issueReadSqlCondition(db, actor)));
    if (!task) throw notFound("Task not found");
    return inspectReadAuthorizedTaskWorkspace(task, actor);
  }

  async function inspectReadAuthorizedTaskWorkspace(task: typeof issues.$inferSelect, actor: AuthorizationActor) {
    const companyId = task.companyId;
    const [workspace] = task.executionWorkspaceId ? await db.select().from(executionWorkspaces)
      .where(and(eq(executionWorkspaces.id, task.executionWorkspaceId), eq(executionWorkspaces.companyId, companyId), await executionWorkspaceReadSqlCondition(db, actor))) : [];
    if (task.executionWorkspaceId && !workspace) throw notFound("Workspace is unavailable or inaccessible");
    if (workspace) await assertExecutionWorkspaceRecordAccess(db, actor, companyId, workspace.id);
    return { issueId: task.id, bindingRevision: task.workspaceBindingRevision, selection: task.workspaceSelection,
      pendingSelection: task.workspacePendingSelection, workspace: workspace ? toExecutionWorkspace(workspace) : null };
  }

  async function selectTaskWorkspace(input: { companyId: string; issueId: string; actor: AuthorizationActor;
    selection: TaskWorkspaceSelection; expectedBindingRevision: number; requestKey: string; source?: "recovery" }) {
    if (input.source === "recovery" && input.actor.type !== "board") throw forbidden("Workspace recovery requires a user");
    return db.transaction(async tx => {
      const [task] = await tx.select().from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
        await issueReadSqlCondition(tx, input.actor))).for("update");
      if (!task) throw notFound("Task not found");
      const decision = await authorizationService(tx).decide({ actor: input.actor, action: "issue:mutate", resource: {
        type: "issue", companyId: task.companyId, issueId: task.id,
        status: task.status, assigneeAgentId: task.assigneeAgentId, assigneeUserId: task.assigneeUserId,
      } });
      if (!decision.allowed) throw forbidden("Task workspace modification is not allowed");
      if (task.workspaceSelection?.request?.key === input.requestKey) {
        if (task.workspaceSelection.request.expectedBindingRevision !== input.expectedBindingRevision ||
            JSON.stringify(taskWorkspaceSelectionSchema.parse(task.workspaceSelection.selection)) !== JSON.stringify(taskWorkspaceSelectionSchema.parse(input.selection))) {
          throw conflict("Workspace selection request key was already used for different intent");
        }
        return { kind: "applied" as const, bindingRevision: task.workspaceBindingRevision };
      }
      if (task.workspacePendingSelection?.requestKey === input.requestKey) {
        if ((task.workspacePendingSelection.intent.request?.expectedBindingRevision ?? task.workspacePendingSelection.expectedBindingRevision) !== input.expectedBindingRevision ||
            JSON.stringify(taskWorkspaceSelectionSchema.parse(task.workspacePendingSelection.intent.selection)) !== JSON.stringify(taskWorkspaceSelectionSchema.parse(input.selection))) {
          throw conflict("Workspace selection request key was already used for different intent");
        }
        return { kind: "scheduled" as const, applies: "next_normal_admission" as const, bindingRevision: task.workspaceBindingRevision };
      }
      if (task.workspaceBindingRevision !== input.expectedBindingRevision) throw conflict("Task workspace binding changed; inspect it before selecting again");
      await validateSelection(input, tx);
      const intent: TaskWorkspaceIntent = { version: 1, request: { key: input.requestKey, expectedBindingRevision: input.expectedBindingRevision }, selection: input.selection, source: input.source ?? "explicit" };
      const nextRevision = task.workspaceBindingRevision + 1;
      await notifyStatusCardIssueChange(tx, task.companyId);
      await tx.update(issues).set({ workspaceBindingRevision: nextRevision,
        workspacePendingSelection: { version: 1, requestKey: input.requestKey,
          expectedBindingRevision: nextRevision, intent }, updatedAt: new Date() }).where(eq(issues.id, task.id));
      return { kind: "scheduled" as const, applies: "next_normal_admission" as const, bindingRevision: nextRevision };
    });
  }

  async function applyPendingTaskWorkspaceSelection(input: { companyId: string; issueId: string; runId: string; actor: AuthorizationActor }) {
    return db.transaction(async tx => {
      const [task] = await tx.select().from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).for("update");
      if (!task?.workspacePendingSelection) return false;
      const pending = task.workspacePendingSelection;
      if (pending.expectedBindingRevision !== task.workspaceBindingRevision) throw conflict("Pending workspace selection is stale");
      const holder = await hasRunningHeartbeatRunForIssue(tx, {
        companyId: input.companyId,
        issueId: input.issueId,
        excludeRunId: input.runId,
      });
      if (holder) throw conflict("Previous task run must finish persistence before changing its workspace");
      const recovery = await inspectPendingTaskWorkspaceRecovery(
        tx,
        { ...input, excludeRunId: input.runId },
        { allowSupersededBootstrapRetry: true },
      );
      if (recovery.blocked) throw conflict("Previous task run still owns workspace recovery; finish recovery before changing its workspace");
      const patch = await validateStoredSelectionForRun({ ...input, selection: pending.intent.selection }, tx);
      let assigneeAdapterOverrides = task.assigneeAdapterOverrides;
      if (pending.intent.source === "recovery") {
        patch.executionWorkspaceSettings = { ...parseObject(task.executionWorkspaceSettings), ...patch.executionWorkspaceSettings };
        const [source] = await tx.select({ policy: projects.executionWorkspacePolicy }).from(projectWorkspaces)
          .innerJoin(projects, eq(projects.id, projectWorkspaces.projectId)).where(and(
            eq(projectWorkspaces.companyId, input.companyId), eq(projectWorkspaces.id, patch.projectWorkspaceId!),
          ));
        const { strategy, config } = await resolveSourceWorkspaceConfiguration({ ...input, typedSelection: true,
          executionWorkspacePolicy: source?.policy, executionWorkspaceSettings: patch.executionWorkspaceSettings, sourceWorkspaceId: patch.projectWorkspaceId }, tx);
        if (strategy === "git_worktree") {
          const workspaceStrategy = { ...parseObject(config.workspaceStrategy), type: "git_worktree",
            existingBranch: null, branchTemplate: "retry-{{issue.id}}" };
          patch.executionWorkspaceSettings = { ...patch.executionWorkspaceSettings, workspaceStrategy };
          const adapterConfig = parseObject(assigneeAdapterOverrides?.adapterConfig);
          if (adapterConfig.workspaceStrategy) {
            assigneeAdapterOverrides = { ...assigneeAdapterOverrides, adapterConfig: { ...adapterConfig,
              workspaceStrategy } };
          }
        }
      }
      const now = new Date();
      if (recovery.retireableBootstrapRunIds.length > 0) {
        await tx.update(nativeRunFinalizations).set({
          phase: "terminal_failure",
          nextAttemptAt: null,
          leaseExpiresAt: null,
          controlDeadlineAt: null,
          recoveryState: "blocked",
          updatedAt: now,
        }).where(and(
          eq(nativeRunFinalizations.companyId, input.companyId),
          eq(nativeRunFinalizations.issueId, input.issueId),
          inArray(nativeRunFinalizations.runId, recovery.retireableBootstrapRunIds),
          eq(nativeRunFinalizations.phase, "retryable_failure"),
          isNull(nativeRunFinalizations.leaseOwner),
        ));
        await tx.update(heartbeatRuns).set({
          nativePhase: "terminal_failure",
          nativePhaseUpdatedAt: now,
          updatedAt: now,
        }).where(and(
          eq(heartbeatRuns.companyId, input.companyId),
          inArray(heartbeatRuns.id, recovery.retireableBootstrapRunIds),
          eq(heartbeatRuns.status, "failed"),
        ));
      }
      await notifyStatusCardIssueChange(tx, task.companyId);
      await tx.update(issues).set({ ...patch, assigneeAdapterOverrides, workspaceSelection: pending.intent, workspacePendingSelection: null,
        workspaceBindingRevision: task.workspaceBindingRevision + 1, updatedAt: now }).where(eq(issues.id, task.id));
      return true;
    });
  }

  /**
   * Releases a subtask from a workspace it shares with an ancestor (the shape
   * older releases created by default) so this admission realizes the
   * subtask's own workspace from the project base. The task that created the
   * workspace keeps it and its files; a relative bound to it (an ancestor that
   * selected a descendant's workspace included) is the one released. While an earlier run of this subtask is still
   * running, finalizing, or under recovery, the binding is kept so that writer
   * can save its files first; a later admission releases it. Never throws for
   * that wait: the run proceeds on its current binding and nobody is asked to act.
   */
  async function releaseAncestorWorkspaceBindingAtAdmission(input: { companyId: string; issueId: string; runId: string }) {
    // Cheap unlocked pre-check: a task bound to a workspace it created keeps it.
    // When a relative selected that workspace, the relative is the one that moves.
    const [candidate] = await db.select({ sourceIssueId: executionWorkspaces.sourceIssueId })
      .from(issues).innerJoin(executionWorkspaces, eq(executionWorkspaces.id, issues.executionWorkspaceId))
      .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).limit(1);
    if (!candidate || candidate.sourceIssueId === input.issueId) return false;
    return db.transaction(tx => releaseAncestorWorkspaceBinding(tx, input));
  }

  async function reconcileProjectWorkspaceForProjectMove(input: {
    companyId: string;
    task: typeof issues.$inferSelect;
    nextProjectId: string | null;
    assigneeAgentId?: string | null;
    assigneeAdapterOverrides?: unknown;
    executionPolicy?: unknown;
    isolatedWorkspacesEnabled: boolean;
  }, tx: DbTransaction) {
    const stale = await isProjectDerivedWorkspaceBindingStale(tx, {
      companyId: input.companyId,
      task: { ...input.task, projectId: input.nextProjectId },
      previousProjectId: input.task.projectId,
    });
    if (!stale) return {};
    const holder = await hasActiveTaskWorkspaceRunHolder(tx, {
      companyId: input.companyId, issueId: input.task.id, executionRunId: input.task.executionRunId,
    });
    if (holder || await hasPendingTaskWorkspaceRecovery(tx, { companyId: input.companyId, issueId: input.task.id })) return {};
    const initializingSource =
      input.task.projectWorkspaceId == null && input.task.workspaceSelection == null;
    const derived = await deriveProjectDefaultWorkspaceBinding(tx, {
      companyId: input.companyId,
      projectId: input.nextProjectId,
      assigneeAgentId: input.assigneeAgentId,
      assigneeAdapterOverrides: input.assigneeAdapterOverrides,
      executionPolicy: input.executionPolicy,
      isolatedWorkspacesEnabled: input.isolatedWorkspacesEnabled,
      ...(initializingSource && input.task.executionWorkspaceSettings != null
        ? { existingExecutionWorkspaceSettings: input.task.executionWorkspaceSettings }
        : {}),
      allowTrustDenial: true,
      resolveSourceWorkspaceStrategy,
    });
    return {
      ...derived,
      workspaceBindingRevision: input.task.workspaceBindingRevision + 1,
    };
  }

  async function reconcileStaleProjectWorkspaceAtAdmission(input: { companyId: string; issueId: string; runId: string }) {
    const [candidate] = await db.select({
      projectId: issues.projectId,
      executionWorkspaceId: issues.executionWorkspaceId,
      projectWorkspaceId: issues.projectWorkspaceId,
      workspaceSelection: issues.workspaceSelection,
      workspacePendingSelection: issues.workspacePendingSelection,
    }).from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).limit(1);
    const needsReconciliation = async (task: typeof candidate, reader: Db | DbTransaction) => {
      if (task.executionWorkspaceId != null || task.workspacePendingSelection != null) return false;
      if (task.projectId && task.projectWorkspaceId == null && task.workspaceSelection == null) return true;
      return task.workspaceSelection?.source === "project"
        && task.workspaceSelection.selection.kind === "configured_source"
        && await isProjectDerivedWorkspaceBindingStale(reader, { companyId: input.companyId, task });
    };
    if (!candidate || !await needsReconciliation(candidate, db)) return false;
    const experimental = await instanceSettingsService(db).getExperimental();
    return db.transaction(async tx => {
      const [task] = await measureRunPhase("workspace.row_lock", () => tx.select().from(issues).where(and(
        eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
      )).for("update"));
      if (!task || !await needsReconciliation(task, tx)) return false;
      const holder = await hasActiveTaskWorkspaceRunHolder(tx, {
        companyId: input.companyId, issueId: input.issueId, executionRunId: task.executionRunId, excludeRunId: input.runId,
      });
      if (holder || await hasPendingTaskWorkspaceRecovery(tx, { companyId: input.companyId, issueId: input.issueId, excludeRunId: input.runId })) return false;
      const initializingSource = task.projectWorkspaceId == null && task.workspaceSelection == null;
      const derived = await deriveProjectDefaultWorkspaceBinding(tx, {
        companyId: input.companyId,
        projectId: task.projectId,
        assigneeAgentId: task.assigneeAgentId,
        assigneeAdapterOverrides: task.assigneeAdapterOverrides,
        executionPolicy: task.executionPolicy,
        isolatedWorkspacesEnabled: experimental.enableIsolatedWorkspaces,
        ...(initializingSource ? { existingExecutionWorkspaceSettings: task.executionWorkspaceSettings } : {}),
        allowTrustDenial: true,
        resolveSourceWorkspaceStrategy,
      });
      if (initializingSource && !derived.projectWorkspaceId) return false;
      await notifyStatusCardIssueChange(tx, input.companyId);
      await tx.update(issues).set({
        ...derived,
        workspaceBindingRevision: task.workspaceBindingRevision + 1,
        updatedAt: new Date(),
      }).where(eq(issues.id, task.id));
      return true;
    });
  }

  async function bindTaskWorkspace(companyId: string, issueId: string, workspaceId: string,
    patch: TaskWorkspaceBindingPatch = {}, detachedWorkspaceId: string | null = null, requireUnbound = false) {
    return withExecutionWorkspaceLifecycleLock(db, workspaceId, async tx => {
      const [task] = await measureRunPhase("workspace.row_lock", () => tx.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).for("no key update"));
      const [workspace] = await measureRunPhase("workspace.row_lock", () => tx.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.id, workspaceId), eq(executionWorkspaces.companyId, companyId))).for("no key update"));
      if (!task || !workspace) throw notFound("Task workspace unavailable");
      if (isClosedExecutionWorkspaceStatus(workspace.status)) {
        throw conflict("Task workspace is closed and cannot be bound");
      }
      if (requireUnbound && task.executionWorkspaceId !== null) throw conflict("Task workspace binding changed");
      if (detachedWorkspaceId && task.executionWorkspaceId !== workspaceId) {
        if (task.executionWorkspaceId !== detachedWorkspaceId) throw conflict("Task workspace binding changed");
        await notifyTerminalWorkspaceWork(tx, `workspace:${detachedWorkspaceId}`);
        await tx.update(executionWorkspaces).set({ status: "idle", cleanupReason: null, updatedAt: new Date() })
          .where(and(eq(executionWorkspaces.companyId, companyId), eq(executionWorkspaces.id, detachedWorkspaceId),
            eq(executionWorkspaces.status, "active")));
      }
      await tx.update(executionWorkspaces).set({ metadata: { ...workspace.metadata,
        _issuePrivacySources: { ...(workspace.metadata?._issuePrivacySources as Record<string, unknown> ?? {}), [task.id]: true } } }).where(eq(executionWorkspaces.id, workspaceId));
      const nextRevision = task.workspaceBindingRevision + (task.executionWorkspaceId === workspaceId ? 0 : 1);
      const pending = task.workspacePendingSelection;
      const pendingAfterFirstBinding = !task.executionWorkspaceId && pending?.expectedBindingRevision === task.workspaceBindingRevision
        ? { ...pending, expectedBindingRevision: nextRevision }
        : pending;
      await notifyStatusCardIssueChange(tx, companyId);
      const [bound] = await tx.update(issues).set({ ...patch, executionWorkspaceId: workspaceId,
        workspaceBindingRevision: nextRevision, workspacePendingSelection: pendingAfterFirstBinding, updatedAt: new Date() })
        .where(eq(issues.id, issueId)).returning();
      return bound;
    });
  }

  async function assertTaskWorkspaceUpdateAccess(input: {
    task: typeof issues.$inferSelect; actor: AuthorizationActor;
  }, tx: DbTransaction) {
    const { task, actor } = input;
    // A control-plane mutation may target an authorized child task while the
    // caller's JWT remains bound to its parent run. Admission validates run
    // identity separately when that child actually executes.
    const decision = await authorizationService(tx).decide({ actor, action: "issue:mutate", resource: {
      type: "issue", companyId: task.companyId, issueId: task.id, projectId: task.projectId,
      status: task.status, assigneeAgentId: task.assigneeAgentId, assigneeUserId: task.assigneeUserId,
    } });
    if (!decision.allowed) throw forbidden(decision.explanation);
    const [workspace] = task.executionWorkspaceId ? await tx.select({
      id: executionWorkspaces.id, projectId: executionWorkspaces.projectId,
      projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
    }).from(executionWorkspaces).where(and(eq(executionWorkspaces.id, task.executionWorkspaceId),
      eq(executionWorkspaces.companyId, task.companyId))) : [];
    if (task.executionWorkspaceId && !workspace) throw notFound("Task workspace is unavailable");
    await assertTaskWorkspaceSourceProjectAccess(tx, actor, task.companyId, workspace?.projectId ?? null);
    const sourceId = workspace?.projectWorkspaceId ?? task.projectWorkspaceId;
    const [source] = sourceId ? await tx.select({ projectId: projectWorkspaces.projectId })
      .from(projectWorkspaces).where(and(eq(projectWorkspaces.id, sourceId),
        eq(projectWorkspaces.companyId, task.companyId))) : [];
    if (sourceId && !source) throw notFound("Workspace source is unavailable or inaccessible");
    const sourceProjectId = source?.projectId ?? workspace?.projectId;
    if (!sourceProjectId) return;
    await assertTaskWorkspaceSourceProjectAccess(tx, actor, task.companyId, sourceProjectId);
    const [sourceProject] = await tx.select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
      .from(projects).where(and(eq(projects.id, sourceProjectId), eq(projects.companyId, task.companyId)));
    if (!sourceProject) throw notFound("Workspace source is unavailable or inaccessible");
    await resolveSourceWorkspaceStrategy({ companyId: task.companyId, issueId: task.id,
      executionWorkspaceSettings: task.executionWorkspaceSettings,
      executionWorkspacePolicy: sourceProject.executionWorkspacePolicy, sourceWorkspaceId: sourceId, inheritProviderDefaults: !workspace }, tx);
  }

  async function prepareTaskWorkspaceUpdate(input: {
    companyId: string; issueId: string; patch: TaskWorkspaceBindingPatch;
  }, tx: DbTransaction) {
    const [task] = await measureRunPhase("workspace.row_lock", () => tx.select().from(issues).where(and(
      eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
    )).for("no key update"));
    if (!task) throw notFound("Task not found");
    const fields = ["executionWorkspaceId", "projectWorkspaceId", "executionWorkspacePreference", "executionWorkspaceSettings"] as const;
    const changedFields = fields.filter(field => input.patch[field] !== undefined && !isDeepStrictEqual(input.patch[field], task[field]));
    if (changedFields.length === 0) return {};
    // Fork SUP-16886: an `agent_default` card resolves to the agent home and never
    // uses a project workspace, so clearing a stale `projectWorkspaceId` from it
    // changes no workspace source. That heal stays reachable with bound files and
    // a live run, and no write re-derives the pair from the selected workspace.
    const nextPreference = input.patch.executionWorkspacePreference !== undefined
      ? input.patch.executionWorkspacePreference
      : task.executionWorkspacePreference;
    const prefersAgentDefault = nextPreference === "agent_default";
    if (prefersAgentDefault && changedFields.length === 1 && changedFields[0] === "projectWorkspaceId" &&
        input.patch.projectWorkspaceId === null) return {};
    if (input.patch.projectWorkspaceId !== undefined && input.patch.projectWorkspaceId !== task.projectWorkspaceId &&
        task.executionWorkspaceId && input.patch.executionWorkspaceId !== null) {
      throw conflict("Task already has bound files; schedule a workspace selection or explicitly clear its binding when changing the source");
    }
    const holder = await hasActiveTaskWorkspaceRunHolder(tx, {
      companyId: input.companyId, issueId: input.issueId, executionRunId: task.executionRunId,
    });
    const unsettled = await hasPendingTaskWorkspaceRecovery(tx, input);
    if (holder || unsettled) throw conflict("Task run still owns its workspace; schedule a workspace selection for the next admission");
    const [selectedWorkspace] = input.patch.executionWorkspaceId
      ? await tx.select({ projectWorkspaceId: executionWorkspaces.projectWorkspaceId }).from(executionWorkspaces).where(and(
        eq(executionWorkspaces.id, input.patch.executionWorkspaceId), eq(executionWorkspaces.companyId, input.companyId),
      )).limit(1)
      : [];
    if (input.patch.executionWorkspaceId && !selectedWorkspace) throw notFound("Execution workspace not found");
    return { workspaceBindingRevision: task.workspaceBindingRevision + 1,
      workspacePendingSelection: null, workspaceSelection: null,
      ...(selectedWorkspace ? { projectWorkspaceId: prefersAgentDefault ? null : selectedWorkspace.projectWorkspaceId } : {}) };
  }

  const recoveryActionsSvc = issueRecoveryActionService(db);
  const resolveWorkspaceDelivery = opts.resolveWorkspaceDelivery ?? createGitHubWorkspaceDeliveryResolver(db);
  const resolvePullRequestDetails = opts.resolvePullRequestDetails ?? createPullRequestMergeDetailsResolver(db);
  const now = opts.now ?? (() => new Date());
  // The reaper waits this long after an issue tree becomes terminal before it
  // archives the workspace. A value of 0 disables the cooldown, so the reaper
  // archives a terminal workspace on the same sweep. A negative value also
  // disables the cooldown.
  const workspaceReaperCooldownMs = Math.max(
    0,
    (opts.workspaceReaperCooldownDays ?? 1) * 24 * 60 * 60 * 1000,
  );
  const workspaceCompactionDelayMs = typeof opts.workspaceCompactionDelayMs === "number"
    ? Math.max(0, opts.workspaceCompactionDelayMs)
    : null;
  // The latest terminal timestamp each workspace was compacted for. A workspace
  // is compacted once per terminal cycle: a resumed task can regenerate its
  // files, and the next terminal cycle compacts them again. The memo is only a
  // cache; after a restart compaction re-scans, finds nothing, and records it.
  const compactedTerminalAt = new Map<string, number>();
  const compactionTrashPurgedAt = new Map<string, number>();
  // Worktree parent directories whose trash a `compact: false` sweep skipped.
  // The next compacting sweep purges them first, because that sweep may have
  // archived the last workspace in a directory, and no later candidate would
  // reach it.
  const deferredCompactionTrashParents = new Set<string>();

  // SUP-14139: path exclusivity. Two live rows over one worktree path is how two
  // issues ended up undecidable in a single directory (SUP-13445/SUP-14124). The
  // allocation must fail loudly instead of minting a second row over a path a
  // live row already holds.
  async function assertNoLiveWorkspaceHoldsAllocatedPath(
    data: Pick<
      typeof executionWorkspaces.$inferInsert,
      "companyId" | "projectWorkspaceId" | "strategyType" | "cwd" | "sourceIssueId"
    >,
    dbOrTx: Db = db,
  ) {
    if (data.strategyType !== "git_worktree" || !data.projectWorkspaceId || !data.cwd) return;
    const holders = await dbOrTx
      .select({
        id: executionWorkspaces.id,
        sourceIssueId: executionWorkspaces.sourceIssueId,
      })
      .from(executionWorkspaces)
      .where(
        and(
          eq(executionWorkspaces.companyId, data.companyId),
          eq(executionWorkspaces.projectWorkspaceId, data.projectWorkspaceId),
          eq(executionWorkspaces.cwd, data.cwd),
          inArray(executionWorkspaces.status, ["active", "idle", "in_review"]),
        ),
      );
    // An issue re-provisioning its OWN worktree is not contention: fresh-worktree
    // reuse and branch reconciliation both re-allocate the same path for the same
    // source issue. Only a holder sourced by a *different* issue (or an unsourced
    // holder, which nothing can claim) is the SUP-13445/SUP-14124 shape.
    const holder = holders.find(
      (row) => !(data.sourceIssueId && row.sourceIssueId && row.sourceIssueId === data.sourceIssueId),
    );
    if (!holder) return;
    const holderIssue = holder.sourceIssueId
      ? await dbOrTx
          .select({ identifier: issues.identifier })
          .from(issues)
          .where(eq(issues.id, holder.sourceIssueId))
          .then((rows) => rows[0] ?? null)
      : null;
    const holderRef = holderIssue
      ? `issue ${holderIssue.identifier} (${holder.sourceIssueId})`
      : `issue ${holder.sourceIssueId}`;
    throw conflict(
      `Cannot allocate execution workspace at ${data.cwd}: the path is already held by live execution workspace ${holder.id} of ${holderRef}. ${WORKSPACE_PATH_HELD_REMEDIATION}`,
      {
        code: WORKSPACE_PATH_HELD_CODE,
        field: "cwd",
        cwd: data.cwd,
        projectWorkspaceId: data.projectWorkspaceId,
        holdingWorkspaceId: holder.id,
        holdingIssueId: holder.sourceIssueId,
        holdingIssueIdentifier: holderIssue?.identifier ?? null,
        remediation: WORKSPACE_PATH_HELD_REMEDIATION,
      },
    );
  }
  // The terminal-workspace reaper scans the candidate set in fixed-size pages.
  // It keeps this keyset cursor between sweeps so each sweep continues after the
  // previous page. A skipped candidate keeps its updatedAt, so a cursor is
  // required: without it the query re-selects the oldest ineligible rows every
  // sweep and starves eligible rows behind them. The cursor resets to the start
  // when a sweep reaches the end of the candidate set.
  let terminalSweepCursor: { updatedAt: string; id: string } | null = null;
  const pullRequestStateCache = new Map<
    string,
    {
      details: Awaited<ReturnType<PullRequestMergeDetailsResolver>>;
      checkedAtMs: number;
    }
  >();
  const pullRequestStateCacheTtlMs = 5 * 60 * 1000;
  const terminalInspections = new Map<string, { revision: string; issueIds: Set<string>; nextAt: number; parked?: boolean }>();
  // A `workspace:` or `issue:` hint ends the persisted inspection holds it names
  // that were checked at or before the hint. A sweep visit clears such a hold
  // from the row, so an entry is dropped once a full rotation that started after
  // it completes. A hint without a scope ends every hold.
  const terminalHoldResets = new Map<string, number>();
  let terminalHoldResetAllAt = Number.NEGATIVE_INFINITY;
  let terminalHoldRotationStartedAt: number | null = null;
  const terminalWorkspaceDeadlines = new Map<string, number>();
  const isolatedRehomeDeadlines = new Map<string, number>();
  const isolatedRehomeNotBefore = new Map<string, number>();
  const ISOLATED_REHOME_RETRY_MS = 60 * 60 * 1000;
  const nestedCloneMigrationDeadlines = new Map<string, number>();
  const nestedCloneMigrationNotBefore = new Map<string, number>();
  const nestedCloneMigrationRetryAt = new Map<string, number>();
  const nestedCloneMigrationRotations = new Map<string, NestedCloneMigrationRotation>();
  const ISOLATED_ORPHAN_RETRY_MS = 24 * 60 * 60 * 1000;
  let isolatedOrphanSweepDueAt = 0;
  let isolatedOrphanCursor: string | null = null;
  let isolatedOrphanKept = false;
  const taskDirectoryDeadlines = new Map<string, number>();
  let taskDirectoryWalkDueAt = 0;
  let taskDirectoryWalkCursor: string | null = null;
  let taskDirectoryWalkRetryAt: number | null = null;
  const taskDirectoryFolderDue = new Map<string, number>();
  const taskDirectoryHints = new Set<string>();
  const taskDirectoryRowSkips = new Map<string, { updatedAt: number; retryAt: number | null; issueId: string | null }>();
  const TASK_DIRECTORY_FOLDERS_PER_SWEEP = 8;
  const TASK_DIRECTORY_HINTS_PER_SWEEP = 64;
  const remember = <K, V>(map: Map<K, V>, key: K, value: V) => {
    if (!map.has(key) && map.size >= 4096) map.delete(map.keys().next().value!);
    map.set(key, value);
  };
  const TASK_DIRECTORY_TRACKED_LIMIT = opts.taskDirectoryRetention?.trackedLimit ?? 4096;
  const rememberFolder = (key: string, dueAt: number) => {
    if (!taskDirectoryFolderDue.has(key) && taskDirectoryFolderDue.size >= TASK_DIRECTORY_TRACKED_LIMIT) {
      taskDirectoryWalkDueAt = Math.min(taskDirectoryWalkDueAt, dueAt);
      return;
    }
    taskDirectoryFolderDue.set(key, dueAt);
  };
  async function runTaskDirectoryFolderWork(signal?: AbortSignal) {
    const settings = opts.taskDirectoryRetention!;
    const options = { dryRun: settings.dryRun, now: now(), orphanGraceMs: settings.orphanGraceMs, terminalDelayMs: settings.terminalDelayMs,
      signal, beforeDelete: opts.beforeTerminalWorkspaceCleanup,
      restorePoint: opts.gitRestorePoints ? { storage: opts.gitRestorePoints.storage, keyDurable: opts.gitRestorePoints.keyDurable } : undefined };
    const nowMs = options.now.getTime();
    let results: Awaited<ReturnType<typeof inspectIsolatedTaskDirectoryFolders>> = [];
    try {
      if (taskDirectoryWalkDueAt <= nowMs) {
        const batch = await sweepIsolatedTaskDirectories(db, { ...options, after: taskDirectoryWalkCursor, limit: TASK_DIRECTORY_FOLDERS_PER_SWEEP });
        results = batch.results;
        if (batch.retryAt !== null) taskDirectoryWalkRetryAt = Math.min(taskDirectoryWalkRetryAt ?? Infinity, batch.retryAt);
        taskDirectoryWalkCursor = batch.next;
        if (taskDirectoryWalkCursor) taskDirectoryWalkDueAt = nowMs;
        else {
          taskDirectoryWalkDueAt = taskDirectoryWalkRetryAt ?? Number.POSITIVE_INFINITY;
          taskDirectoryWalkRetryAt = null;
        }
      } else {
        const hints = [...taskDirectoryHints].slice(0, TASK_DIRECTORY_HINTS_PER_SWEEP);
        for (const hint of hints) taskDirectoryHints.delete(hint);
        const hinted = hints.length === 0 ? [] : await taskDirectoryFoldersForHints(db, {
          workspaceIds: hints.filter(hint => hint.startsWith("workspace:")).map(hint => hint.slice("workspace:".length)),
          issueIds: hints.filter(hint => hint.startsWith("issue:")).map(hint => hint.slice("issue:".length)),
        });
        const folders = new Map(hinted.map(folder => [`${folder.companyId}/${folder.issueId}`, folder]));
        for (const [key, dueAt] of taskDirectoryFolderDue) {
          if (dueAt > nowMs) continue;
          const [companyId, issueId] = key.split("/");
          folders.set(key, { companyId: companyId!, issueId: issueId! });
        }
        const batch = [...folders.entries()].slice(0, TASK_DIRECTORY_FOLDERS_PER_SWEEP);
        for (const [key] of batch) taskDirectoryFolderDue.delete(key);
        for (const [key] of [...folders.entries()].slice(TASK_DIRECTORY_FOLDERS_PER_SWEEP)) rememberFolder(key, nowMs);
        results = await inspectIsolatedTaskDirectoryFolders(db, batch.map(([, folder]) => folder), options);
      }
    } catch (error) {
      signal?.throwIfAborted();
      logger.warn({ err: error }, "isolated task directory sweep failed; it retries later");
      taskDirectoryWalkDueAt = Math.min(taskDirectoryWalkDueAt, nowMs + TASK_DIRECTORY_RETRY_MS);
    }
    for (const folder of results) {
      const key = `${folder.companyId}/${folder.issueId}`;
      if (folder.walkRetryAt !== undefined) taskDirectoryWalkDueAt = Math.min(taskDirectoryWalkDueAt, folder.walkRetryAt);
      if (folder.retryAt !== undefined) rememberFolder(key, folder.retryAt);
      else taskDirectoryFolderDue.delete(key);
      logger.info({ event: "execution_workspace.task_directory_cleanup", dryRun: settings.dryRun, ...folder }, "Isolated task directory inspected");
    }
    taskDirectoryDeadlines.clear();
    if (Number.isFinite(taskDirectoryWalkDueAt)) taskDirectoryDeadlines.set("walk", taskDirectoryWalkDueAt);
    if (taskDirectoryHints.size > 0) taskDirectoryDeadlines.set("hints", now().getTime());
    if (taskDirectoryFolderDue.size > 0) taskDirectoryDeadlines.set("folders", Math.min(...taskDirectoryFolderDue.values()));
  }
  let terminalSweepRescanRequested = false;
  // The reaper freezes an upper bound on updatedAt at the start of each
  // rotation. The scan only reads candidates at or below the bound, so a steady
  // stream of newer candidates cannot keep every page full and stop the cursor
  // from ever reaching the end. A frozen set is finite, so the cursor always
  // reaches a short page and resets, and older candidates that became eligible
  // are revisited on the next rotation. The next rotation captures a new bound,
  // so candidates updated after the previous bound enter the scan then.
  let terminalSweepBoundary: Date | null = null;
  // The scheduler starts a sweep on each tick and does not wait for the previous
  // sweep to finish. A sweep that outlasts the tick interval overlaps the next
  // sweep. Both sweeps share the cursor and the boundary above. Interleaved
  // reads and writes can leave a non-null cursor with a null boundary, which
  // removes the upper bound and makes the scan chase newer churn again. This
  // flag lets only one sweep run at a time, so one sweep owns the shared state.
  let terminalSweepInProgress = false;

  async function listWorkspaceIssueTree(workspace: Pick<ExecutionWorkspaceRow, "companyId" | "sourceIssueId">) {
    const sourceIssueId = workspace.sourceIssueId;
    if (!sourceIssueId) return [];
    // A read-only lookup: rebuild it after a transient pooled disconnect.
    return retryIdempotentDatabaseOperation(() => db
      .select({
        id: issues.id,
        status: issues.status,
        completedAt: issues.completedAt,
        cancelledAt: issues.cancelledAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, workspace.companyId),
        sql<boolean>`
          ${issues.id} IN (
            WITH RECURSIVE issue_tree(id) AS (
              SELECT ${issues.id}
              FROM ${issues}
              WHERE ${issues.companyId} = ${workspace.companyId}
                AND ${issues.id} = ${sourceIssueId}
              UNION ALL
              SELECT child.id
              FROM ${issues} child
              JOIN issue_tree parent ON child.parent_id = parent.id
              WHERE child.company_id = ${workspace.companyId}
            )
            SELECT id FROM issue_tree
          )
        `,
      )));
  }

  async function listDeliveryPullRequestProducts(
    workspace: Pick<ExecutionWorkspaceRow, "companyId" | "sourceIssueId">,
  ) {
    const sourceIssueId = workspace.sourceIssueId;
    if (!sourceIssueId) return [];

    // A read-only lookup: rebuild it after a transient pooled disconnect.
    return retryIdempotentDatabaseOperation(() => db
      .select({
        id: issueWorkProducts.id,
        url: issueWorkProducts.url,
        externalId: issueWorkProducts.externalId,
        title: issueWorkProducts.title,
        summary: issueWorkProducts.summary,
        status: issueWorkProducts.status,
        metadata: issueWorkProducts.metadata,
      })
      .from(issueWorkProducts)
      .where(and(
        eq(issueWorkProducts.companyId, workspace.companyId),
        eq(issueWorkProducts.type, "pull_request"),
        eq(issueWorkProducts.issueId, sourceIssueId),
      ))
      .orderBy(desc(issueWorkProducts.updatedAt))
      .limit(100));
  }

  async function listDeliveryPullRequestReferences(
    workspace: ExecutionWorkspaceRow,
    loadedProducts?: Awaited<ReturnType<typeof listDeliveryPullRequestProducts>>,
  ) {
    const products = loadedProducts ?? await listDeliveryPullRequestProducts(workspace);
    return products.flatMap(product => extractGitHubPullRequestReferences([
      product.url, product.externalId, product.title, product.summary,
      product.metadata ? JSON.stringify(product.metadata) : null,
    ])).filter(reference => pullRequestMatchesWorkspaceRepository(reference, workspace));
  }

  async function cachedDeliveryPullRequestDetails(workspace: ExecutionWorkspaceRow, reference: GitHubPullRequestReference) {
    const key = `${workspace.companyId}:${reference.owner.toLowerCase()}/${reference.repo.toLowerCase()}#${reference.number}`;
    const cached = pullRequestStateCache.get(key);
    if (cached && now().getTime() - cached.checkedAtMs < pullRequestStateCacheTtlMs) return cached.details;
    const details = await resolvePullRequestDetails(workspace.companyId, reference);
    setBoundedPullRequestCacheEntry(pullRequestStateCache, key, { details, checkedAtMs: now().getTime() });
    return details;
  }

  async function workspaceDeliveryCandidate(workspace: ExecutionWorkspaceRow) {
    const binding = readWorkspaceProviderBinding(workspace.metadata);
    if (!binding) return null;
    const source = parseObject(workspace.metadata?.workspaceProviderSource);
    const destinationRef = Object.hasOwn(workspace.metadata ?? {}, "workspaceProviderDestinationRef")
      ? readNullableString(workspace.metadata?.workspaceProviderDestinationRef)
      : readNullableString(workspace.baseRef) ?? readNullableString(source.repoRef) ?? readNullableString(source.defaultRef);
    if (!destinationRef || destinationRef === "HEAD" || !parseGitHubRepository(workspace.repoUrl)) return null;
    const operations = await db.select({ id: workspaceOperations.id, status: workspaceOperations.status, createdAt: workspaceOperations.createdAt,
      finishedAt: workspaceOperations.finishedAt, metadata: workspaceOperations.metadata })
      .from(workspaceOperations).where(and(eq(workspaceOperations.companyId, workspace.companyId),
        eq(workspaceOperations.executionWorkspaceId, workspace.id), eq(workspaceOperations.phase, "workspace_finalize")))
      .orderBy(desc(workspaceOperations.createdAt), desc(workspaceOperations.id)).limit(2);
    const [operation, previous] = operations;
    if (operation && previous && operation.createdAt.getTime() === previous.createdAt.getTime()) return null;
    if (!operation || operation.status !== "succeeded" || !operation.finishedAt) return null;
    const inspection = parseObject(parseObject(operation.metadata?.pluginWorkspace).inspection);
    const headSha = readNullableString(inspection.headSha);
    const inspectedBranchName = readNullableString(inspection.branchName);
    if (
      !headSha
      || !/^[a-f0-9]{40}$/i.test(headSha)
      || !workspace.branchName
      || !inspectedBranchName
      || inspectedBranchName !== workspace.branchName
    ) return null;
    return { operationId: operation.id, headSha: headSha.toLowerCase(), branchName: inspectedBranchName, destinationRef,
      projectSource: { projectId: binding.projectId, workspaceId: binding.projectWorkspaceId } };
  }

  // SUP-20761: the recorded-marker test shared by the hydrated git path — a PR
  // row counts as merged only with status "merged" AND a non-null recorded
  // mergedAt.
  function isRecordedMergedPullRequest(product: { status: string; metadata: unknown }): boolean {
    return product.status === "merged"
      && readNullableString(isRecord(product.metadata) ? product.metadata.mergedAt : null) !== null;
  }

  function deriveRecordedDeliveryState(
    products: Array<{ status: string; metadata: unknown }>,
  ): ExecutionWorkspaceDeliveryState {
    const hasMergedPullRequestProduct = products.some((product) => isRecordedMergedPullRequest(product));
    return deriveExecutionWorkspaceDeliveryState({
      hasMergedPullRequestProduct,
      hasUnmergedPullRequestProduct: products.some((product) => !isRecordedMergedPullRequest(product)),
      // SUP-20761: the batch path never scans git. The already-batched PR
      // product rows carry the persisted ahead-of-base evidence instead:
      // recordAtOpen (pr-delivery) records the branch head SHA at PR-open
      // time, and a recorded open PR can only exist for a branch that was
      // ahead of its base. A PR row without that recorded SHA carries no
      // ahead-of-base evidence and must fail safe to unknown, matching the
      // hydrated policy for a branch that is not ahead.
      aheadOfBase: products.some((product) =>
        !isRecordedMergedPullRequest(product)
        && readNullableString(isRecord(product.metadata) ? product.metadata.headSha : null) !== null,
      ),
    });
  }

  async function assessDelivery(
    workspace: ExecutionWorkspaceRow,
    git: ExecutionWorkspaceCloseGitReadiness | null,
    precomputedIssueTree?: Awaited<ReturnType<typeof listWorkspaceIssueTree>>,
    deliveryProof?: Extract<GitHubWorkspaceDeliveryResult, { status: "delivered" }>,
  ) {
    const issueTree = precomputedIssueTree ?? await listWorkspaceIssueTree(workspace);
    const sourceIssue = issueTree.find((issue) => issue.id === workspace.sourceIssueId) ?? null;
    const sourceIssueTerminal = Boolean(sourceIssue && TERMINAL_ISSUE_STATUSES.has(sourceIssue.status));
    const subtreeTerminal = Boolean(sourceIssue && issueTree.every((issue) => TERMINAL_ISSUE_STATUSES.has(issue.status)));
    // The cooldown anchor is the most recent terminal timestamp across the whole
    // issue tree. The reaper compares it against the cooldown window. A null
    // anchor means no issue in the tree is terminal yet, so the cooldown never
    // applies (the terminal-tree gates above already block the archive).
    let cooldownAnchor: Date | null = null;
    for (const issue of issueTree) {
      const terminalAt = issueTerminalTimestamp(issue);
      if (terminalAt && (!cooldownAnchor || terminalAt.getTime() > cooldownAnchor.getTime())) {
        cooldownAnchor = terminalAt;
      }
    }
    const workspaceHeadSha = workspace.providerType === "plugin" ? git?.headSha ?? null : sourceIssueTerminal && git?.repoRoot && git.workspacePath
      ? await runGit(["rev-parse", "HEAD"], git.workspacePath)
        .then((result) => result.stdout.trim() || null)
        .catch(() => null)
      : null;

    // SUP-14644 (ruling SUP-14643): the delivery verdict is derived from
    // recorded work-product state only. A recorded merged marker
    // (status "merged" + a non-blank string metadata.mergedAt) is the sole
    // path to merged_via_pr. Any pull_request product without the full merged
    // marker counts as an unmerged record. No live GitHub resolution and no
    // ancestry inference feed the verdict; absent a PR record the state fails
    // safe to unknown downstream.
    const deliveryPullRequestProducts = await listDeliveryPullRequestProducts(workspace);
    // Upstream live resolution: a delivered proof, or PR details that name a
    // merged PR whose head matches this workspace, also proves delivery. The
    // recorded-marker path below remains for rows that carry the marker.
    let liveMergedPullRequest = false;
    if (deliveryProof) {
      liveMergedPullRequest = deliveryProof.evidence.kind === "merged_pr" && deliveryProof.headSha === workspaceHeadSha;
    } else if (sourceIssueTerminal) {
      const expectedHeadRef = workspace.providerType === "plugin" && workspace.metadata?.workspaceProviderBranchMode !== "existing"
        ? (git?.branchName ?? workspace.branchName)
        : workspace.branchName;
      for (const reference of await listDeliveryPullRequestReferences(workspace, deliveryPullRequestProducts)) {
        const details = await cachedDeliveryPullRequestDetails(workspace, reference);
        if (
          details.state === "merged"
          && details.headRef === expectedHeadRef
          && details.headSha === workspaceHeadSha
          && workspaceHeadSha !== null
        ) {
          liveMergedPullRequest = true;
          break;
        }
      }
    }
    // readNullableString returns null for non-strings and for blank/
    // whitespace-only strings, so only a genuine non-blank string mergedAt
    // satisfies the marker (a `false`/`0`/object or "   " must not).
    const hasMergedMarker = (product: (typeof deliveryPullRequestProducts)[number]): boolean =>
      product.status === "merged"
      && readNullableString(product.metadata?.mergedAt) !== null;
    const hasMergedPullRequestProduct = liveMergedPullRequest
      || deliveryPullRequestProducts.some((product) => hasMergedMarker(product));
    const hasUnmergedPullRequestProduct = deliveryPullRequestProducts.some((product) => !hasMergedMarker(product));
    const aheadOfBase = typeof git?.aheadCount === "number" && git.aheadCount > 0;
    // Head SHAs that recorded merged PRs carry. Terminal cleanup accepts one as
    // landed-HEAD evidence for a squash-merged worktree.
    const mergedPullRequestHeadShas = deliveryPullRequestProducts
      .filter((product) => hasMergedMarker(product))
      .map((product) => readNullableString(product.metadata?.headSha))
      .filter((sha): sha is string => sha !== null);
    if (liveMergedPullRequest && workspaceHeadSha && !mergedPullRequestHeadShas.includes(workspaceHeadSha)) {
      mergedPullRequestHeadShas.push(workspaceHeadSha);
    }

    return {
      deliveryState: deriveExecutionWorkspaceDeliveryState({
        hasMergedPullRequestProduct,
        hasUnmergedPullRequestProduct,
        aheadOfBase,
      }),
      liveMergedPullRequest,
      sourceIssueTerminal,
      subtreeTerminal,
      cooldownAnchor,
      workspaceDirty: Boolean(git?.hasDirtyTrackedFiles || git?.hasUntrackedFiles),
      hasPullRequestProduct: deliveryPullRequestProducts.length > 0,
      workspaceHeadSha,
      mergedPullRequestHeadShas,
    };
  }

  async function terminalCleanupReferenceReason(workspace: ExecutionWorkspaceRow, reader: RuntimeServiceReadDb) {
    const [openIssue] = await reader.select({ id: issues.id }).from(issues).where(and(
      eq(issues.executionWorkspaceId, workspace.id),
      sql`${issues.status} NOT IN ('done', 'cancelled')`,
    )).limit(1);
    if (openIssue) return "workspace is linked to an open issue";
    const workspacePath = readNullableString(workspace.providerRef) ?? readNullableString(workspace.cwd);
    if (!workspacePath) return null;
    const target = await canonicalWorkspacePath(workspacePath);
    const references = await reader.select({
      id: executionWorkspaces.id,
      cwd: executionWorkspaces.cwd,
      providerRef: executionWorkspaces.providerRef,
      providerType: executionWorkspaces.providerType,
    }).from(executionWorkspaces).where(and(
      ne(executionWorkspaces.id, workspace.id),
      inArray(executionWorkspaces.status, ["active", "idle", "in_review"]),
    ));
    const paths = new Set<string>();
    for (const reference of references) {
      if (reference.providerType === "cloud_sandbox") continue;
      if (reference.cwd) paths.add(reference.cwd);
      if (reference.providerRef && ["local_fs", "git_worktree"].includes(reference.providerType)) {
        paths.add(reference.providerRef);
      }
    }
    for (const value of paths) {
      try {
        if (workspacePathContains(target, await canonicalWorkspacePath(value))) {
          // Do not disclose another company's row identity.
          return "path overlaps an active execution workspace";
        }
      } catch {
        // An unreadable holder might alias the target. Keep this candidate
        // without aborting the sweep or disclosing the other company's path.
        return "active execution workspace path could not be verified";
      }
    }
    return null;
  }

  async function cleanNoPrWorktreeCanBeReclaimed(workspace: ExecutionWorkspaceRow, fetchRemote: boolean) {
    const workspacePath = workspace.providerRef;
    if (!workspacePath || !workspace.branchName || workspace.mode !== "isolated_workspace"
      || workspace.providerType !== "git_worktree" || !path.isAbsolute(workspacePath)
      || /[\s\x00-\x1f\x7f]/.test(workspacePath) || workspacePath.split(path.sep).includes("..")) return false;
    try {
      const target = await fs.realpath(workspacePath);
      const commonDirRaw = await readGitStdout(["rev-parse", "--git-common-dir"], workspacePath);
      if (!commonDirRaw) return false;
      const commonDir = await fs.realpath(path.resolve(workspacePath, commonDirRaw));
      if (path.basename(commonDir) !== ".git") return false;
      const managedRoot = await canonicalWorkspacePath(path.join(path.dirname(commonDir), ".paperclip", "worktrees"));
      if (!target.startsWith(`${managedRoot}${path.sep}`)) return false;
      const topLevel = await readGitStdout(["rev-parse", "--show-toplevel"], workspacePath);
      if (!topLevel || await fs.realpath(topLevel) !== target) return false;
      const branch = await readGitStdout(["symbolic-ref", "--quiet", "--short", "HEAD"], workspacePath);
      if (branch !== workspace.branchName) return false;
      // Ignored data is not disposable by default (.env, databases, nested trees).
      const ignored = await runGit(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], workspacePath);
      if (ignored.stdout.length > 0) return false;
      if (!fetchRemote) return true;
      const remoteUrl = await readGitStdout(["remote", "get-url", "origin"], workspacePath);
      if (!remoteUrl) return false;
      const resolveAuth = createGitRemoteAuthProvider(db, workspace.companyId);
      const auth = await resolveAuth(remoteUrl);
      // Prune stale remote tips before treating them as durable delivery evidence.
      await execFileAsync("git", [
        "-C", workspacePath, ...(auth?.configArgs ?? []), "fetch", "--no-tags", "--prune",
        "origin", "+refs/heads/*:refs/remotes/origin/*",
      ], {
        cwd: workspacePath,
        timeout: 60_000,
        env: { ...process.env, ...auth?.env, GIT_TERMINAL_PROMPT: "0" },
      });
      const missing = await runGit(["rev-list", "--count", "HEAD", "--not", "--remotes=origin/*"], workspacePath);
      return missing.stdout.trim() === "0";
    } catch {
      return false;
    }
  }

  async function assertTerminalCleanupGitStateUnchanged(
    workspace: ExecutionWorkspaceRow,
    expectedHeadSha: string | null,
    mergedPullRequestHeadShas: readonly string[],
    reader: RuntimeServiceReadDb,
    reclaimRecordOnly = false,
  ) {
    if (workspace.providerType !== "git_worktree") return;
    const workspacePath = readNullableString(workspace.providerRef) ?? readNullableString(workspace.cwd);
    const referenceReason = await terminalCleanupReferenceReason(workspace, reader);
    if (referenceReason) throw new Error(`Refusing terminal workspace cleanup because ${referenceReason}`);
    if (reclaimRecordOnly && !(await cleanNoPrWorktreeCanBeReclaimed(workspace, false))) {
      throw new Error("Refusing terminal workspace cleanup because ignored data or branch identity changed");
    }
    if (workspacePath && !(await pathExists(workspacePath))) {
      // The checkout is already gone. There is no HEAD left to re-verify, and
      // spawning git with that cwd is the ENOENT that stuck these rows. A
      // directory that still exists stays fail-closed below. The caller prunes
      // the leftover admin entry from the repo root.
      return;
    }
    if (!workspacePath || !expectedHeadSha) {
      throw new Error("Refusing terminal workspace cleanup because the expected git HEAD is unknown");
    }

    const [current, currentHeadSha, currentBranchName] = await Promise.all([
      inspectWorkspace(toExecutionWorkspace(workspace)),
      readGitStdout(["rev-parse", "HEAD"], workspacePath).catch(() => null),
      readGitStdout(["symbolic-ref", "--quiet", "--short", "HEAD"], workspacePath).catch(() => null),
    ]);
    if (!current.statusInspectionSucceeded) {
      throw new Error("Refusing terminal workspace cleanup because the git status could not be verified");
    }
    if (
      !current.git?.repoRoot
      || current.git.hasDirtyTrackedFiles
      || current.git.hasUntrackedFiles
      || currentHeadSha !== expectedHeadSha
      || (workspace.branchName && currentBranchName !== workspace.branchName
        && !(await terminalCleanupBranchMismatchIsLanded({
          recordedBranchName: workspace.branchName,
          headSha: expectedHeadSha,
          isMergedIntoBase: current.git.isMergedIntoBase,
          mergedPullRequestHeadShas,
          git: (args) => runGit(args, workspacePath),
        })))
    ) {
      throw new Error(TERMINAL_CLEANUP_WORKTREE_CHANGED_REFUSAL);
    }
  }

  type IssueTreeRow = Awaited<ReturnType<typeof listWorkspaceIssueTree>>[number];

  async function readPageIssueTrees(workspaces: Array<Pick<ExecutionWorkspaceRow, "id" | "companyId" | "sourceIssueId">>) {
    const trees = new Map<string, IssueTreeRow[]>();
    const roots = workspaces.filter(workspace => workspace.sourceIssueId)
      .map(workspace => ({ companyId: workspace.companyId, issueId: workspace.sourceIssueId! }));
    if (roots.length === 0) return trees;
    const rows = await retryIdempotentDatabaseOperation(() => db
      .select({ id: issues.id, companyId: issues.companyId, parentId: issues.parentId, status: issues.status,
        completedAt: issues.completedAt, cancelledAt: issues.cancelledAt, updatedAt: issues.updatedAt })
      .from(issues)
      .where(sql<boolean>`(${issues.companyId}, ${issues.id}) IN (
        WITH RECURSIVE issue_tree(company_id, id) AS (
          SELECT (root->>'companyId')::uuid, (root->>'issueId')::uuid FROM jsonb_array_elements(${JSON.stringify(roots)}::jsonb) root
          UNION
          SELECT child.company_id, child.id FROM ${issues} child
          JOIN issue_tree parent ON child.parent_id = parent.id AND child.company_id = parent.company_id
        )
        SELECT company_id, id FROM issue_tree
      )`));
    const byId = new Map(rows.map(row => [row.id, row]));
    const children = new Map<string, typeof rows>();
    for (const row of rows) {
      if (!row.parentId) continue;
      const siblings = children.get(row.parentId);
      if (siblings) siblings.push(row); else children.set(row.parentId, [row]);
    }
    for (const workspace of workspaces) {
      const root = workspace.sourceIssueId ? byId.get(workspace.sourceIssueId) : undefined;
      if (!root || root.companyId !== workspace.companyId) { trees.set(workspace.id, []); continue; }
      const tree: IssueTreeRow[] = [];
      const seen = new Set<string>();
      const stack = [root];
      while (stack.length) {
        const row = stack.pop()!;
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        tree.push({ id: row.id, status: row.status, completedAt: row.completedAt, cancelledAt: row.cancelledAt, updatedAt: row.updatedAt });
        for (const child of children.get(row.id) ?? []) if (child.companyId === workspace.companyId) stack.push(child);
      }
      trees.set(workspace.id, tree);
    }
    return trees;
  }

  async function readPageLinkedIssueIds(workspaces: Array<Pick<ExecutionWorkspaceRow, "id" | "companyId">>) {
    const linked = new Map<string, string[]>();
    if (workspaces.length === 0) return linked;
    const rows = await db.select({ id: issues.id, workspaceId: issues.executionWorkspaceId }).from(issues).where(and(
      inArray(issues.companyId, [...new Set(workspaces.map(workspace => workspace.companyId))]),
      inArray(issues.executionWorkspaceId, workspaces.map(workspace => workspace.id))));
    for (const row of rows) {
      if (!row.workspaceId) continue;
      const ids = linked.get(row.workspaceId);
      if (ids) ids.push(row.id);
      else linked.set(row.workspaceId, [row.id]);
    }
    return linked;
  }

  async function readPageActiveRunWorkspaces(workspaces: Array<Pick<ExecutionWorkspaceRow, "id" | "companyId" | "sourceIssueId">>) {
    if (workspaces.length === 0) return new Set<string>();
    const pairs = workspaces.map(workspace => ({ id: workspace.id, companyId: workspace.companyId, sourceIssueId: workspace.sourceIssueId }));
    const rows = await db.execute<{ id: string }>(sql`SELECT workspace.id::text AS id
      FROM jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) AS workspace(id uuid, "companyId" uuid, "sourceIssueId" uuid)
      WHERE EXISTS (
        SELECT 1 FROM ${issues} linked
        JOIN ${heartbeatRuns} live_run ON live_run.company_id = linked.company_id
          AND live_run.id IN (linked.checkout_run_id, linked.execution_run_id)
          AND live_run.status IN ('queued', 'running')
        WHERE linked.company_id = workspace."companyId"
          AND (linked.execution_workspace_id = workspace.id OR linked.id = workspace."sourceIssueId")
      )`);
    return new Set(rows.map(row => row.id));
  }

  async function workspaceHasActiveRun(workspace: Pick<ExecutionWorkspaceRow, "id" | "companyId" | "sourceIssueId">) {
    const linkedIssues = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, workspace.companyId),
        or(
          eq(issues.executionWorkspaceId, workspace.id),
          ...(workspace.sourceIssueId ? [eq(issues.id, workspace.sourceIssueId)] : []),
        ),
      ));
    const runIds = [...new Set(linkedIssues.flatMap((issue) => [
      issue.checkoutRunId,
      issue.executionRunId,
    ]).filter((runId): runId is string => Boolean(runId)))];
    if (runIds.length === 0) return false;
    const active = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, workspace.companyId),
        inArray(heartbeatRuns.id, runIds),
        inArray(heartbeatRuns.status, ["queued", "running"]),
      ))
      .limit(1);
    return active.length > 0;
  }

  type FenceableWorkspaceRow = {
    status: string;
    metadata: Record<string, unknown> | null;
  };

  // The single generation-fenced gateway for a terminal-workspace write. It owns
  // the whole guarded step. It acquires the per-workspace lifecycle lock, it
  // re-reads the fresh row, and it compares the current lifecycle generation to
  // the generation the caller captured. It runs the caller's write body only
  // when the current generation still equals `expectedGeneration` and the fresh
  // row still passes the caller's `isWriteTarget` guard. Otherwise it emits the
  // optional skip log and returns the caller's skip value. Every fenced
  // terminal-workspace write routes through this function, so no other function
  // re-derives the lock, the fresh read, or the generation compare.
  async function fenceLifecycleGenerationWrite<T>(input: {
    workspaceId: string;
    expectedGeneration: number;
    isWriteTarget: (fresh: FenceableWorkspaceRow) => boolean;
    onSkip: () => T;
    skipLog?: { event: string; message: string };
    sweepOwned?: boolean;
    write: (context: { tx: DbTransaction; fresh: FenceableWorkspaceRow }) => Promise<T>;
  }): Promise<T> {
    return withExecutionWorkspaceLifecycleLock(db, input.workspaceId, async (tx) => {
      const row = await tx
        .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, input.workspaceId))
        .then((rows) => rows[0] ?? null);
      const fresh: FenceableWorkspaceRow | null = row
        ? { status: row.status, metadata: row.metadata as Record<string, unknown> | null }
        : null;
      const currentGeneration = fresh ? readExecutionWorkspaceLifecycleGeneration(fresh.metadata) : null;
      if (
        !fresh
        || currentGeneration !== input.expectedGeneration
        || !input.isWriteTarget(fresh)
      ) {
        if (input.skipLog) {
          logger.info(
            {
              event: input.skipLog.event,
              reason: "reopened",
              executionWorkspaceId: input.workspaceId,
              capturedGeneration: input.expectedGeneration,
              currentGeneration,
              currentStatus: fresh?.status ?? null,
            },
            input.skipLog.message,
          );
        }
        return input.onSkip();
      }
      if (!input.sweepOwned) await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${input.workspaceId}`));
      return input.write({ tx, fresh });
    });
  }

  // Clear the reopen-pending flag through the lifecycle gateway. Every caller
  // presents the lifecycle generation that owns the fence it wants to clear. The
  // gateway removes the flag only when the current generation still equals
  // `expectedGeneration`. A newer reopen raises the generation and re-sets the
  // flag, so its fence has a different owner. This check stops a stale actor (a
  // delayed response cleanup, a retry, or an aged reaper snapshot) from clearing
  // a newer reopen's live fence.
  //
  // A caller that reclaims a stranded flag passes `requireStaleSinceBefore`. The
  // write-target guard then re-reads the flag timestamp from the fresh row and
  // clears the flag only when that timestamp is still older than the cutoff. This
  // re-confirms the strand decision against the live row instead of an aged
  // snapshot.
  async function clearReopenPendingConsumptionUnderLock(
    workspaceId: string,
    options: { expectedGeneration: number; requireStaleSinceBefore?: Date; requireNonTerminalSourceIssueId?: string; sweepOwned?: boolean },
  ): Promise<boolean> {
    return fenceLifecycleGenerationWrite<boolean>({
      workspaceId,
      expectedGeneration: options.expectedGeneration,
      sweepOwned: options.sweepOwned,
      isWriteTarget: (fresh) => {
        if (!metadataHasReopenPendingConsumption(fresh.metadata)) return false;
        if (options.requireStaleSinceBefore) {
          const freshSince = readMetadataReopenPendingConsumptionSince(fresh.metadata);
          const stillStale =
            freshSince === null
            || freshSince.getTime() <= options.requireStaleSinceBefore.getTime();
          // The live row shows a fresh flag, so the consumer is still in flight.
          if (!stillStale) return false;
        }
        return true;
      },
      onSkip: () => false,
      write: async ({ tx, fresh }) => {
        if (options.requireNonTerminalSourceIssueId) {
          // Issue updates may take the issue row lock before a workspace lock.
          // Do not wait on that row while holding the workspace lifecycle lock:
          // skip this clear and retry on a later sweep instead of deadlocking.
          const rows = Array.from(await tx.execute(
            sql`select ${issues.status} from ${issues} where ${issues.id} = ${options.requireNonTerminalSourceIssueId} for share skip locked`,
          ));
          const source = rows[0] as { status?: string } | undefined;
          if (!source?.status || TERMINAL_ISSUE_STATUSES.has(source.status)) return false;
        }
        await tx
          .update(executionWorkspaces)
          .set({
            metadata: clearMetadataReopenPendingConsumption(fresh.metadata),
            updatedAt: new Date(),
          })
          .where(eq(executionWorkspaces.id, workspaceId));
        return true;
      },
    });
  }

  // Re-stamp the reopen-pending timestamp for a workspace whose consuming request
  // is still in flight. The request that reopens and consumes the worktree is an
  // HTTP request, not a heartbeat run, so `workspaceHasActiveRun` cannot see it.
  // Without a refresh, a request that runs longer than the stale grace period lets
  // the terminal reaper clear the live fence, and a later sweep archives and
  // destroys the worktree under the request. The consuming route calls this on an
  // interval shorter than the grace period, so the flag never looks stale while the
  // request lives. The refresh runs under the lifecycle lock and re-stamps the
  // timestamp only while the flag is still set and the current generation still
  // equals `expectedGeneration`, so it never revives a cleared flag and never
  // refreshes a newer reopen's fence. It returns true when it re-stamped the flag.
  async function refreshReopenPendingConsumptionUnderLock(
    workspaceId: string,
    options: { expectedGeneration: number },
  ): Promise<boolean> {
    return fenceLifecycleGenerationWrite<boolean>({
      workspaceId,
      expectedGeneration: options.expectedGeneration,
      // A newer reopen or an archive raised the generation. The gateway then
      // skips, so this refresh never re-stamps another owner's fence.
      isWriteTarget: (fresh) => metadataHasReopenPendingConsumption(fresh.metadata),
      onSkip: () => false,
      write: async ({ tx, fresh }) => {
        await tx
          .update(executionWorkspaces)
          .set({
            metadata: setMetadataReopenPendingConsumption(fresh.metadata, now()),
            updatedAt: new Date(),
          })
          .where(eq(executionWorkspaces.id, workspaceId));
        return true;
      },
    });
  }

  // Reads, inside the caller's transaction, whether compaction may touch the
  // workspace files right now: the issue tree is terminal, no queued or running
  // heartbeat run works on the tree or the workspace, and no runtime service
  // still runs from the worktree.
  async function terminalWorkspaceCompactionGuardPasses(tx: DbTransaction, workspace: ExecutionWorkspaceRow) {
    const rows = await tx.execute<{ allowed: boolean }>(sql`
      WITH RECURSIVE issue_tree(id, status) AS (
        SELECT root.id, root.status
        FROM ${issues} root
        WHERE root.company_id = ${workspace.companyId}
          AND root.id = ${workspace.sourceIssueId}
        UNION ALL
        SELECT child.id, child.status
        FROM ${issues} child
        JOIN issue_tree parent ON child.parent_id = parent.id
        WHERE child.company_id = ${workspace.companyId}
      )
      SELECT (
        EXISTS (SELECT 1 FROM issue_tree)
        AND NOT EXISTS (SELECT 1 FROM issue_tree WHERE status NOT IN ('done', 'cancelled'))
        AND NOT EXISTS (
          SELECT 1
          FROM ${issues} linked_issue
          JOIN ${heartbeatRuns} live_run
            ON live_run.id = linked_issue.checkout_run_id
            OR live_run.id = linked_issue.execution_run_id
          WHERE linked_issue.company_id = ${workspace.companyId}
            AND (
              linked_issue.execution_workspace_id = ${workspace.id}
              OR linked_issue.id IN (SELECT id FROM issue_tree)
            )
            AND live_run.company_id = ${workspace.companyId}
            AND live_run.status IN ('queued', 'running')
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ${heartbeatRuns} issue_run
          WHERE issue_run.company_id = ${workspace.companyId}
            AND issue_run.status IN ('queued', 'running')
            AND coalesce(
              issue_run.native_issue_id::text,
              nullif(issue_run.context_snapshot->>'issueId', ''),
              nullif(issue_run.context_snapshot->>'taskId', '')
            ) IN (SELECT id::text FROM issue_tree)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ${workspaceRuntimeServices} service
          WHERE service.company_id = ${workspace.companyId}
            AND service.execution_workspace_id = ${workspace.id}
            AND service.status <> 'stopped'
        )
      ) AS allowed
    `);
    return rows[0]?.allowed === true;
  }

  // Deletes compaction trash that an interrupted compaction or a failed delete
  // left beside a worktree. The sweep calls this for every worktree candidate,
  // independent of the per-cycle compaction memo, so leftover trash is found
  // after a restart and after a workspace has nothing left to compact. Each
  // worktree parent directory is checked at most once per interval.
  function deferCompactionTrashPurge(workspace: ExecutionWorkspaceRow) {
    const worktreePath = workspace.providerRef ?? workspace.cwd;
    if (workspace.providerType !== "git_worktree" || !worktreePath) return;
    if (deferredCompactionTrashParents.size >= 1024) return;
    deferredCompactionTrashParents.add(path.dirname(path.resolve(worktreePath)));
  }

  // Checks the abort signal before each directory. A stopping server leaves the
  // unprocessed directories queued for the next sweep.
  async function purgeDeferredCompactionTrash(signal?: AbortSignal) {
    for (const parentDir of [...deferredCompactionTrashParents]) {
      signal?.throwIfAborted();
      deferredCompactionTrashParents.delete(parentDir);
      compactionTrashPurgedAt.set(parentDir, now().getTime());
      await purgeStaleWorkspaceCompactionTrash(parentDir, WORKSPACE_COMPACTION_TRASH_STALE_MS).catch((error) => {
        logger.warn({ err: error, parentDir }, "failed to purge stale workspace compaction trash");
      });
    }
  }

  async function purgeCompactionTrashIfDue(workspace: ExecutionWorkspaceRow) {
    const worktreePath = workspace.providerRef ?? workspace.cwd;
    if (workspace.providerType !== "git_worktree" || !worktreePath) return;
    const parentDir = path.dirname(path.resolve(worktreePath));
    const nowMs = now().getTime();
    const lastPurgedAt = compactionTrashPurgedAt.get(parentDir);
    if (lastPurgedAt !== undefined && nowMs - lastPurgedAt < WORKSPACE_COMPACTION_TRASH_PURGE_INTERVAL_MS) return;
    if (compactionTrashPurgedAt.size >= 1024) compactionTrashPurgedAt.delete(compactionTrashPurgedAt.keys().next().value!);
    compactionTrashPurgedAt.set(parentDir, nowMs);
    await purgeStaleWorkspaceCompactionTrash(parentDir, WORKSPACE_COMPACTION_TRASH_STALE_MS).catch((error) => {
      logger.warn({ err: error, parentDir }, "failed to purge stale workspace compaction trash");
    });
  }

  // Removes regenerable files (installed dependencies, build output, tool
  // caches) from a terminal workspace. The workspace row stays active and the
  // worktree, its branch, its commits, and every tracked or untracked source
  // file stay in place, so a resumed task continues where it stopped and its
  // provisioning regenerates the removed files. This applies to workspaces the
  // reaper cannot archive: an undelivered branch, leftover files, or a workspace
  // still inside the archive cooldown.
  async function compactTerminalWorkspace(
    workspace: ExecutionWorkspaceRow,
    signal?: AbortSignal,
  ): Promise<"compacted" | "nothing_to_compact" | "not_compactable" | "busy"> {
    const worktreePath = workspace.providerRef ?? workspace.cwd;
    if (
      workspace.providerType !== "git_worktree"
      || workspace.mode === "shared_workspace"
      || !workspace.sourceIssueId
      || !worktreePath
    ) {
      return "not_compactable";
    }
    if (!(await isLinkedGitWorktree(worktreePath))) return "not_compactable";
    const projectWorkspaceCwd = workspace.projectWorkspaceId
      ? await db
          .select({ cwd: projectWorkspaces.cwd })
          .from(projectWorkspaces)
          .where(and(
            eq(projectWorkspaces.companyId, workspace.companyId),
            eq(projectWorkspaces.id, workspace.projectWorkspaceId),
          ))
          .then((rows) => rows[0]?.cwd ?? null)
      : null;
    if (projectWorkspaceCwd && path.resolve(projectWorkspaceCwd) === path.resolve(worktreePath)) {
      return "not_compactable";
    }

    const relativePaths = await findRegenerableWorkspaceDirs(worktreePath, { signal });
    if (relativePaths.length === 0) return "nothing_to_compact";

    const snapshotGeneration = readExecutionWorkspaceLifecycleGeneration(
      workspace.metadata as Record<string, unknown> | null,
    );
    // Hold the lifecycle lock while the directories move. The guard runs before
    // the move and again after it, in the same transaction. A task that resumes
    // in between leaves the terminal state or starts a run first, so the second
    // check fails and the directories move back before anything is deleted.
    const move = await db.transaction(async (tx) => {
      await acquireExecutionWorkspaceLifecycleLock(tx, workspace.id);
      const [fresh] = await tx
        .select({
          status: executionWorkspaces.status,
          closedAt: executionWorkspaces.closedAt,
          metadata: executionWorkspaces.metadata,
        })
        .from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.id, workspace.id), eq(executionWorkspaces.companyId, workspace.companyId)));
      const freshMetadata = (fresh?.metadata as Record<string, unknown> | null) ?? null;
      if (
        !fresh
        || isClosedExecutionWorkspaceStatus(fresh.status)
        || fresh.closedAt
        || metadataHasReopenPendingConsumption(freshMetadata)
        || readExecutionWorkspaceLifecycleGeneration(freshMetadata) !== snapshotGeneration
        || !(await terminalWorkspaceCompactionGuardPasses(tx, workspace))
      ) {
        return null;
      }
      const moved = await moveWorkspaceDirsToTrash(worktreePath, relativePaths);
      try {
        await opts.afterWorkspaceCompactionMove?.(workspace);
        if (!(await terminalWorkspaceCompactionGuardPasses(tx, workspace))) {
          await restoreWorkspaceDirsFromTrash(worktreePath, moved);
          await deleteWorkspaceCompactionTrash(moved.trashDir);
          return null;
        }
      } catch (error) {
        await restoreWorkspaceDirsFromTrash(worktreePath, moved);
        await deleteWorkspaceCompactionTrash(moved.trashDir);
        throw error;
      }
      return moved;
    });
    if (!move) return "busy";

    await deleteWorkspaceCompactionTrash(move.trashDir).catch((error) => {
      logger.warn(
        { err: error, executionWorkspaceId: workspace.id, trashDir: move.trashDir },
        "failed to delete compacted workspace files; a later compaction retries",
      );
    });
    if (move.moved.length === 0) return "nothing_to_compact";
    await logActivity(db, {
      companyId: workspace.companyId,
      actorType: "system",
      actorId: "workspace_terminality_reaper",
      action: "execution_workspace.regenerable_files_removed",
      entityType: "execution_workspace",
      entityId: workspace.id,
      details: {
        sourceIssueId: workspace.sourceIssueId,
        removedPaths: move.moved.map((entry) => entry.relativePath),
      },
    });
    return "compacted";
  }

  async function cleanupPendingPluginWorkspaceReservation(workspace: ExecutionWorkspaceRow): Promise<boolean> {
    return fenceLifecycleGenerationWrite({
      workspaceId: workspace.id,
      expectedGeneration: readExecutionWorkspaceLifecycleGeneration(workspace.metadata),
      sweepOwned: true,
      isWriteTarget: fresh => isClosedExecutionWorkspaceStatus(fresh.status)
        && !metadataHasReopenPendingConsumption(fresh.metadata)
        && isDeepStrictEqual(fresh.metadata?.workspaceProviderRemoval, workspace.metadata?.workspaceProviderRemoval),
      onSkip: () => false,
      write: async ({ tx }) => {
        const [current] = await tx.select().from(executionWorkspaces).where(and(
          eq(executionWorkspaces.companyId, workspace.companyId), eq(executionWorkspaces.id, workspace.id),
        ));
        if (!current || current.providerType !== "plugin" || current.providerRef !== null
          || readWorkspaceProviderBinding(current.metadata) || !current.metadata?.workspaceProviderRemoval
          || await pluginWorkspaceReservationHasUsers(tx as unknown as Db, current)) return false;
        await removePluginWorkspace(tx as unknown as Db, opts.pluginWorkerManager, current, null);
        return true;
      },
    });
  }

  async function cleanupTerminalWorkspace(
    workspace: ExecutionWorkspaceRow,
    expectedHeadSha: string | null,
    mergedPullRequestHeadShas: readonly string[],
    capturedGeneration: number,
    reclaimRecordOnly = false,
    recoveryPullRequest?: { number: number; headSha: string },
    beforeRemove?: () => Promise<void>,
  ): Promise<{ cleaned: boolean; warnings: string[]; skippedReopened?: boolean }> {
    // The gateway holds the per-workspace lifecycle lock across the destructive
    // actions. A reopen takes the same lock, so a reopen cannot rebuild the
    // worktree while this cleanup runs, and this cleanup cannot delete a worktree
    // that a reopen already restored. All cleanup writes use this transaction,
    // including runtime-service and operation-log updates. A failed generation
    // guard skips cleanup rather than destroying a rebuilt worktree.
    const terminalCleanupPublications: ActivityPublication[] = [];
    const result = await fenceLifecycleGenerationWrite<{ cleaned: boolean; warnings: string[]; skippedReopened?: boolean }>({
      workspaceId: workspace.id,
      expectedGeneration: capturedGeneration,
      sweepOwned: true,
      isWriteTarget: (fresh) => isClosedExecutionWorkspaceStatus(fresh.status),
      skipLog: {
        event: "execution_workspace.cleanup_skipped",
        message: "execution workspace cleanup skipped because it was reopened",
      },
      onSkip: () => ({ cleaned: false, warnings: [], skippedReopened: true }),
      write: ({ tx }) => runTerminalWorkspaceCleanup(workspace, expectedHeadSha, mergedPullRequestHeadShas, tx, reclaimRecordOnly,
        recoveryPullRequest, beforeRemove, terminalCleanupPublications),
    });
    for (const publication of terminalCleanupPublications) publishActivity(publication);
    return result;
  }

  async function reclaimArchivedSummaryWorkspace(
    workspace: ExecutionWorkspaceRow,
  ): Promise<{ cleaned: boolean; warnings: string[]; skippedReopened?: boolean }> {
    const capturedGeneration = readExecutionWorkspaceLifecycleGeneration(
      workspace.metadata as Record<string, unknown> | null,
    );
    try {
      return await fenceLifecycleGenerationWrite({
        workspaceId: workspace.id,
        expectedGeneration: capturedGeneration,
        sweepOwned: true,
        isWriteTarget: (fresh) => fresh.status === "archived",
        onSkip: () => ({ cleaned: false, warnings: [], skippedReopened: true }),
        write: async ({ tx }) => {
          const fresh = await tx
            .select()
            .from(executionWorkspaces)
            .where(and(
              eq(executionWorkspaces.id, workspace.id),
              eq(executionWorkspaces.companyId, workspace.companyId),
              eq(executionWorkspaces.status, "archived"),
            ))
            .then((rows) => rows[0] ?? null);
          if (!fresh) return { cleaned: false, warnings: [], skippedReopened: true };
          return reclaimRuntimeCreatedSummaryWorkspace(tx as unknown as Db, { workspace: fresh });
        },
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "workspace_source_scope_changed") throw error;
      const fresh = await db.select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
        .from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.id, workspace.id), eq(executionWorkspaces.companyId, workspace.companyId)))
        .then((rows) => rows[0] ?? null);
      if (!fresh || fresh.status !== "archived"
        || readExecutionWorkspaceLifecycleGeneration(fresh.metadata) !== capturedGeneration) {
        return { cleaned: false, warnings: [], skippedReopened: true };
      }
      throw error;
    }
  }

  async function runTerminalWorkspaceCleanup(
    workspace: ExecutionWorkspaceRow,
    expectedHeadSha: string | null,
    mergedPullRequestHeadShas: readonly string[],
    tx: DbTransaction,
    reclaimRecordOnly: boolean,
    recoveryPullRequest?: { number: number; headSha: string },
    beforeRemove?: () => Promise<void>,
    terminalCleanupPublications: ActivityPublication[] = [],
  ) {
    if (readRemoteWorkspaceAuthority(workspace.metadata)) {
      if (await workspaceHasActiveRun(workspace)) throw conflict("Workspace still has active execution");
      return cleanupRemoteWorkspaceAllocation({ db, workspace, destroyLease: destroyRemoteLease });
    }
    if (workspace.providerType === "plugin") {
      if (await workspaceHasActiveRun(workspace)) throw conflict("Workspace still has active execution");
      await removePluginWorkspace(db, opts.pluginWorkerManager, workspace, expectedHeadSha, recoveryPullRequest, beforeRemove);
      return { cleaned: true, warnings: [] };
    }
    const cleanupDb = tx as unknown as Db;
    const [
      {
        acquireGitWorktreeCleanupLock,
        cleanupExecutionWorkspaceArtifacts,
        stopRuntimeServicesForExecutionWorkspace,
      },
      { workspaceOperationService },
    ] = await Promise.all([
      import("./workspace-runtime.js"),
      import("./workspace-operations.js"),
    ]);
    const [projectWorkspace, projectPolicy] = await Promise.all([
      workspace.projectWorkspaceId
        ? db
            .select({ cwd: projectWorkspaces.cwd, cleanupCommand: projectWorkspaces.cleanupCommand })
            .from(projectWorkspaces)
            .where(and(
              eq(projectWorkspaces.companyId, workspace.companyId),
              eq(projectWorkspaces.id, workspace.projectWorkspaceId),
            ))
            .then((rows) => rows[0] ?? null)
        : null,
      db
        .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
        .from(projects)
        .where(and(eq(projects.companyId, workspace.companyId), workspace.projectId ? eq(projects.id, workspace.projectId) : sql`false`))
        .then((rows) => parseProjectExecutionWorkspacePolicy(rows[0]?.executionWorkspacePolicy)),
    ]);
    const config = readExecutionWorkspaceConfig((workspace.metadata as Record<string, unknown> | null) ?? null);

    const cleanupLock = workspace.providerType === "git_worktree" && (workspace.providerRef ?? workspace.cwd)
      ? await acquireGitWorktreeCleanupLock(workspace.providerRef ?? workspace.cwd!)
      : null;
    try {
      await assertTerminalCleanupGitStateUnchanged(workspace, expectedHeadSha, mergedPullRequestHeadShas, tx, reclaimRecordOnly);
      await opts.beforeTerminalWorkspaceCleanup?.(workspace);
      if (reclaimRecordOnly && !(await cleanNoPrWorktreeCanBeReclaimed(workspace, true))) {
        throw new Error("Refusing terminal workspace cleanup because fresh remote reachability is unverified");
      }
      if (reclaimRecordOnly) {
        await acquireWorkspacePathPublicationLock(tx, true);
        // Widened deletion excludes even non-cooperating SQL writers.
        // Keep legacy cleanup free of host-wide table locks.
        await tx.execute(sql`LOCK TABLE ${executionWorkspaces}, ${issues} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
      }
      await assertTerminalCleanupGitStateUnchanged(workspace, expectedHeadSha, mergedPullRequestHeadShas, tx, reclaimRecordOnly);
      await stopRuntimeServicesForExecutionWorkspace({
        db: cleanupDb,
        executionWorkspaceId: workspace.id,
        workspaceCwd: workspace.cwd,
      });
      const cleanup = await cleanupExecutionWorkspaceArtifacts({
        db: cleanupDb,
        workspace,
        projectWorkspace,
        cleanupCommand: config?.cleanupCommand ?? null,
        teardownCommand: config?.teardownCommand ?? projectPolicy?.workspaceStrategy?.teardownCommand ?? null,
        recorder: workspaceOperationService(cleanupDb).createRecorder({
          companyId: workspace.companyId,
          executionWorkspaceId: workspace.id,
        }),
        assertSafeToCleanup: () => assertTerminalCleanupGitStateUnchanged(
          workspace,
          expectedHeadSha,
          mergedPullRequestHeadShas,
          tx,
          reclaimRecordOnly,
        ),
        beforeBranchDelete: () => cleanupLock?.releaseBranchRefLock() ?? Promise.resolve(),
        expectedBranchHeadSha: expectedHeadSha,
        // Git index, HEAD, and branch-ref locks prevent a clean HEAD change
        // from crossing final validation. The branch lock is released only
        // after non-forced worktree removal, then deletion is anchored to the
        // verified HEAD so a raced ref update fails closed.
        runCleanupCommands: false,
        forceWorktreeRemoval: false,
      });
      if (cleanup.cleaned && workspace.mode === "shared_workspace") {
        await notifyStatusCardIssueChange(tx, workspace.companyId);
        await detachIssuesFromClosedExecutionWorkspace(cleanupDb, {
          companyId: workspace.companyId,
          executionWorkspaceId: workspace.id,
          detachOpenIssues: true,
          cleanupReason: ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON,
          cause: "terminal_cleanup",
          archivedAt: workspace.closedAt,
          postCommitPublications: terminalCleanupPublications,
        });
      }
      if (cleanup.cleaned) {
        await deleteReclaimedSummaryWorkspaceRow(tx as unknown as Db, workspace);
      }
      const cleanupReason = [ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON, ...cleanup.warnings].join(" | ");
      if (!cleanup.cleaned || cleanup.warnings.length > 0) {
        await tx
          .update(executionWorkspaces)
          .set({
            ...(cleanup.cleaned ? {} : { status: "cleanup_failed" }),
            cleanupReason,
            updatedAt: now(),
          })
          .where(eq(executionWorkspaces.id, workspace.id));
      }
      return cleanup;
    } finally {
      await cleanupLock?.release();
    }
  }

  // Write the cleanup-failed status under the per-workspace lifecycle lock, but
  // only while the row is still closed at the generation the reaper captured. The
  // reaper calls this from its catch handler after a cleanup threw. The cleanup
  // transaction already rolled back and released the lock, so a reopen can run in
  // the window before this write. A reopen raises the generation and restores the
  // row to active. A later archive lowers the row back to closed but keeps the
  // higher generation. The generation compare then skips this write, so stale
  // cleanup-failure state never lands on a newer archive lifecycle. The function
  // returns true when it wrote the status, or false when the fence skipped it.
  async function markTerminalCleanupFailedFenced(input: {
    workspaceId: string;
    capturedGeneration: number;
    cleanupReason: string;
  }): Promise<boolean> {
    // A reopen restored the row after the cleanup threw when the guard fails. The
    // gateway then skips, so the stale cleanup-failure status never overwrites the
    // newer lifecycle state.
    return fenceLifecycleGenerationWrite<boolean>({
      workspaceId: input.workspaceId,
      expectedGeneration: input.capturedGeneration,
      sweepOwned: true,
      isWriteTarget: (fresh) => isClosedExecutionWorkspaceStatus(fresh.status),
      skipLog: {
        event: "execution_workspace.cleanup_failed_write_skipped",
        message: "execution workspace cleanup-failure write skipped because it was reopened",
      },
      onSkip: () => false,
      write: async ({ tx }) => {
        await tx
          .update(executionWorkspaces)
          .set({
            status: "cleanup_failed",
            cleanupReason: input.cleanupReason,
            updatedAt: now(),
          })
          .where(eq(executionWorkspaces.id, input.workspaceId));
        return true;
      },
    });
  }

  // Record one failed terminal cleanup attempt. The row carries the lifecycle
  // generation the attempt captured, so the retry filter can count this
  // lifecycle's attempts. The determinate refusal and the attempt that reaches
  // the ceiling carry retrySuspended: the sweep does not select the row again.
  async function logTerminalCleanupFailure(
    workspace: Pick<ExecutionWorkspaceRow, "id" | "companyId" | "sourceIssueId">,
    failure: string,
    lifecycleGeneration: number,
  ) {
    const priorAttempts = await countTerminalCleanupActivity(db, {
      companyId: workspace.companyId,
      workspaceId: workspace.id,
      action: TERMINAL_CLEANUP_FAILED_ACTION,
      lifecycleGeneration,
    });
    const retrySuspended = failure === TERMINAL_CLEANUP_WORKTREE_CHANGED_REFUSAL
      || priorAttempts + 1 >= TERMINAL_CLEANUP_MAX_ATTEMPTS;
    await logActivity(db, {
      companyId: workspace.companyId,
      actorType: "system",
      actorId: TERMINAL_CLEANUP_ACTOR_ID,
      action: TERMINAL_CLEANUP_FAILED_ACTION,
      entityType: "execution_workspace",
      entityId: workspace.id,
      details: {
        sourceIssueId: workspace.sourceIssueId,
        failure,
        lifecycleGeneration,
        ...(retrySuspended ? { retrySuspended: true } : {}),
      },
    });
  }

  // Surface one stranded terminal workspace on its source issue. Read-only with
  // respect to the workspace: the transaction takes the lifecycle advisory lock
  // to serialize concurrent escalations, re-reads the row, and writes only the
  // issue comment and the activity marker. Returns true when it escalated.
  async function escalateStrandedTerminalCleanup(candidate: {
    id: string;
    companyId: string;
    sourceIssueId: string;
    cleanupReason: string;
    lifecycleGeneration: number;
  }): Promise<boolean> {
    // issues.ts imports this module, so a static import would form a cycle.
    const { issueService } = await import("./issues.js");
    const failure = candidate.cleanupReason === ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON
      ? TERMINAL_CLEANUP_NO_DETAIL_FAILURE
      : candidate.cleanupReason.slice(`${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON} | `.length);
    const cause = candidate.cleanupReason === TERMINAL_CLEANUP_WORKTREE_CHANGED_REASON
      ? "determinate_refusal" as const
      : "attempt_ceiling" as const;
    return db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await acquireExecutionWorkspaceLifecycleLock(tx, candidate.id);
      const [fresh] = await tx
        .select({
          status: executionWorkspaces.status,
          cleanupReason: executionWorkspaces.cleanupReason,
          metadata: executionWorkspaces.metadata,
          name: executionWorkspaces.name,
          cwd: executionWorkspaces.cwd,
          providerRef: executionWorkspaces.providerRef,
          branchName: executionWorkspaces.branchName,
        })
        .from(executionWorkspaces)
        .where(and(
          eq(executionWorkspaces.id, candidate.id),
          eq(executionWorkspaces.companyId, candidate.companyId),
        ));
      if (
        !fresh
        || fresh.status !== "cleanup_failed"
        || fresh.cleanupReason !== candidate.cleanupReason
        || readExecutionWorkspaceLifecycleGeneration(fresh.metadata) !== candidate.lifecycleGeneration
      ) {
        return false;
      }
      // Re-read the source issue under the same lock: a reopen after candidate
      // selection must not post a comment or use this generation's marker.
      const [source] = await tx
        .select({ status: issues.status })
        .from(issues)
        .where(and(eq(issues.id, candidate.sourceIssueId), eq(issues.companyId, candidate.companyId)));
      if (!source || !TERMINAL_ISSUE_STATUSES.has(source.status)) return false;
      const escalations = await countTerminalCleanupActivity(txDb, {
        companyId: candidate.companyId,
        workspaceId: candidate.id,
        action: TERMINAL_CLEANUP_ESCALATED_ACTION,
        lifecycleGeneration: candidate.lifecycleGeneration,
      });
      if (escalations > 0) return false;
      const comment = await issueService(txDb).addComment(
        candidate.sourceIssueId,
        buildTerminalCleanupEscalationComment({
          workspaceId: candidate.id,
          workspaceName: fresh.name,
          path: readNullableString(fresh.providerRef) ?? readNullableString(fresh.cwd),
          branchName: fresh.branchName,
          failure,
          cause,
        }),
        {},
        { authorType: "system" },
        txDb,
      );
      await logActivityInTransaction(txDb, {
        companyId: candidate.companyId,
        actorType: "system",
        actorId: TERMINAL_CLEANUP_ACTOR_ID,
        action: TERMINAL_CLEANUP_ESCALATED_ACTION,
        entityType: "execution_workspace",
        entityId: candidate.id,
        details: {
          sourceIssueId: candidate.sourceIssueId,
          failure,
          cause,
          lifecycleGeneration: candidate.lifecycleGeneration,
          commentId: comment.id,
        },
      });
      return true;
    });
  }

  // Escalate every stranded terminal workspace that has no escalation for its
  // current lifecycle generation. Stranded means cleanup_failed under a terminal
  // reason with a terminal source issue, and either the determinate refusal or
  // another refusal at the attempt ceiling. Idempotent: the sweep runs it after
  // each live pass, so it is also the backfill for rows stranded before this
  // change. Read-only with respect to workspace state.
  async function escalateStrandedTerminalCleanups(): Promise<{ escalated: number; failed: number }> {
    const result = { escalated: 0, failed: 0 };
    const stranded = await db
      .select({
        id: executionWorkspaces.id,
        companyId: executionWorkspaces.companyId,
        sourceIssueId: executionWorkspaces.sourceIssueId,
        cleanupReason: executionWorkspaces.cleanupReason,
        metadata: executionWorkspaces.metadata,
      })
      .from(executionWorkspaces)
      .innerJoin(issues, and(
        eq(issues.id, executionWorkspaces.sourceIssueId),
        eq(issues.companyId, executionWorkspaces.companyId),
      ))
      .where(and(
        eq(executionWorkspaces.status, "cleanup_failed"),
        terminalCleanupFailureReasonSql(),
        inArray(issues.status, ["done", "cancelled"]),
        or(
          eq(executionWorkspaces.cleanupReason, TERMINAL_CLEANUP_WORKTREE_CHANGED_REASON),
          sql<boolean>`${terminalCleanupActivityCountSql(TERMINAL_CLEANUP_FAILED_ACTION)} >= ${TERMINAL_CLEANUP_MAX_ATTEMPTS}`,
        ),
        sql<boolean>`${terminalCleanupActivityCountSql(TERMINAL_CLEANUP_ESCALATED_ACTION)} = 0`,
      ))
      .orderBy(asc(executionWorkspaces.updatedAt), asc(executionWorkspaces.id))
      .limit(TERMINAL_CLEANUP_ESCALATION_BATCH_LIMIT);
    for (const row of stranded) {
      try {
        const escalated = await escalateStrandedTerminalCleanup({
          id: row.id,
          companyId: row.companyId,
          sourceIssueId: row.sourceIssueId!,
          cleanupReason: row.cleanupReason!,
          lifecycleGeneration: readExecutionWorkspaceLifecycleGeneration(row.metadata),
        });
        if (!escalated) continue;
        result.escalated += 1;
        logger.info(
          {
            event: TERMINAL_CLEANUP_ESCALATED_ACTION,
            executionWorkspaceId: row.id,
            sourceIssueId: row.sourceIssueId,
          },
          "escalated a stranded terminal workspace cleanup to its source issue",
        );
      } catch (err) {
        result.failed += 1;
        logger.warn(
          { err, executionWorkspaceId: row.id },
          "terminal workspace cleanup escalation failed; a later sweep retries it",
        );
      }
    }
    return result;
  }

  // A failed terminal cleanup is already closed. The retry must not raise the
  // lifecycle generation: the fence above belongs to the failed archive. Promote
  // back to archived only while that generation and cleanup_failed are current.
  async function markTerminalCleanupArchived(input: {
    workspaceId: string;
    capturedGeneration: number;
    cleanupReason: string;
  }): Promise<boolean> {
    return fenceLifecycleGenerationWrite<boolean>({
      workspaceId: input.workspaceId,
      expectedGeneration: input.capturedGeneration,
      isWriteTarget: (fresh) => fresh.status === "cleanup_failed",
      onSkip: () => false,
      write: async ({ tx }) => {
        await tx
          .update(executionWorkspaces)
          .set({
            status: "archived",
            cleanupReason: input.cleanupReason,
            updatedAt: now(),
          })
          .where(eq(executionWorkspaces.id, input.workspaceId));
        return true;
      },
    });
  }

  function buildListConditions(
    companyId: string,
    filters?: {
      projectId?: string;
      projectWorkspaceId?: string;
      issueId?: string;
      status?: string;
      reuseEligible?: boolean;
      selectableForTask?: boolean;
      readCondition?: SQL<boolean>;
      ids?: string[];
    },
  ) {
    const conditions = [eq(executionWorkspaces.companyId, companyId)];
    if (filters?.readCondition) conditions.push(filters.readCondition);
    if (filters?.ids) conditions.push(inArray(executionWorkspaces.id, filters.ids));
    if (filters?.projectId) conditions.push(eq(executionWorkspaces.projectId, filters.projectId));
    if (filters?.projectWorkspaceId) {
      conditions.push(eq(executionWorkspaces.projectWorkspaceId, filters.projectWorkspaceId));
    }
    if (filters?.issueId) conditions.push(eq(executionWorkspaces.sourceIssueId, filters.issueId));
    if (filters?.status) {
      const statuses = filters.status.split(",").map((value) => value.trim()).filter(Boolean);
      if (statuses.length === 1) conditions.push(eq(executionWorkspaces.status, statuses[0]!));
      else if (statuses.length > 1) conditions.push(inArray(executionWorkspaces.status, statuses));
    }
    if (filters?.selectableForTask) conditions.push(taskWorkspaceSelectableCondition());
    if (filters?.reuseEligible) {
      conditions.push(inArray(executionWorkspaces.status, ["active", "idle", "in_review"]));
      conditions.push(isNull(executionWorkspaces.closedAt));
      conditions.push(inArray(executionWorkspaces.mode, ["isolated_workspace", "operator_branch", "adapter_managed", "cloud_sandbox"]));
    }
    return conditions;
  }

  function buildOverviewConditions(companyId: string, filters: WorkspaceOverviewQuery) {
    const conditions = [eq(executionWorkspaces.companyId, companyId)];
    if (filters.projectId) conditions.push(eq(executionWorkspaces.projectId, filters.projectId));
    if (filters.status && filters.status.length > 0) {
      if (filters.status.length === 1) conditions.push(eq(executionWorkspaces.status, filters.status[0]!));
      else conditions.push(inArray(executionWorkspaces.status, filters.status));
    } else {
      conditions.push(ne(executionWorkspaces.status, "archived"));
    }
    return conditions;
  }

  return {
    requestTaskRepository: executionWorkspaceRepositoryService(db).request,
    listTaskRepositories: executionWorkspaceRepositoryService(db).list,
    prepareTaskRepositoriesForAdmission: executionWorkspaceRepositoryService(db).prepareForAdmission,
    assertTaskRepositoryPublicationAllowed: executionWorkspaceRepositoryService(db).assertPublicationAllowed,
    prepareConfiguredRepositoryCopy: executionWorkspaceRepositoryService(db).prepareConfiguredRepositoryCopy,
    assertTaskRepositoryRecoveryBinding: executionWorkspaceRepositoryService(db).assertRecoveryBinding,
    resolveSourceWorkspaceStrategy, validateSelection, validateStoredSelectionForRun, inspectTaskWorkspace, inspectReadAuthorizedTaskWorkspace, selectTaskWorkspace, applyPendingTaskWorkspaceSelection, releaseAncestorWorkspaceBindingAtAdmission, reconcileProjectWorkspaceForProjectMove, reconcileStaleProjectWorkspaceAtAdmission, hasPendingTaskWorkspaceRecovery: (input: { companyId: string; issueId: string; excludeRunId?: string }, tx?: DbTransaction) => hasPendingTaskWorkspaceRecovery((tx ?? db) as DbTransaction, input), bindTaskWorkspace, prepareTaskWorkspaceUpdate, assertTaskWorkspaceUpdateAccess,
    listOverview: async (
      companyId: string,
      filters: WorkspaceOverviewQuery,
      readCondition?: SQL<boolean>,
    ): Promise<WorkspaceOverviewResponse> => {
      const conditions = buildOverviewConditions(companyId, filters);
      if (readCondition) conditions.push(readCondition);
      const whereClause = and(...conditions, sql`(${executionWorkspaces.projectId} IS NULL OR ${projects.id} IS NOT NULL)`);

      const [totalRow, rows] = await Promise.all([
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(executionWorkspaces)
          .leftJoin(
            projects,
            and(
              eq(projects.id, executionWorkspaces.projectId),
              eq(projects.companyId, companyId),
            ),
          )
          .where(whereClause)
          .then((result) => result[0] ?? { count: 0 }),
        db
          .select({
            id: executionWorkspaces.id,
            companyId: executionWorkspaces.companyId,
            projectId: executionWorkspaces.projectId,
            projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
            sourceIssueId: executionWorkspaces.sourceIssueId,
            mode: executionWorkspaces.mode,
            strategyType: executionWorkspaces.strategyType,
            name: executionWorkspaces.name,
            status: executionWorkspaces.status,
            cwd: executionWorkspaces.cwd,
            repoUrl: executionWorkspaces.repoUrl,
            baseRef: executionWorkspaces.baseRef,
            branchName: executionWorkspaces.branchName,
            providerType: executionWorkspaces.providerType,
            providerRef: executionWorkspaces.providerRef,
            derivedFromExecutionWorkspaceId: executionWorkspaces.derivedFromExecutionWorkspaceId,
            lastUsedAt: executionWorkspaces.lastUsedAt,
            openedAt: executionWorkspaces.openedAt,
            closedAt: executionWorkspaces.closedAt,
            cleanupEligibleAt: executionWorkspaces.cleanupEligibleAt,
            cleanupReason: executionWorkspaces.cleanupReason,
            metadata: executionWorkspaces.metadata,
            createdAt: executionWorkspaces.createdAt,
            updatedAt: executionWorkspaces.updatedAt,
            projectName: projects.name,
            projectWorkspaceMetadata: projectWorkspaces.metadata,
          })
          .from(executionWorkspaces)
          .leftJoin(
            projects,
            and(
              eq(projects.id, executionWorkspaces.projectId),
              eq(projects.companyId, companyId),
            ),
          )
          .leftJoin(
            projectWorkspaces,
            and(
              eq(projectWorkspaces.id, executionWorkspaces.projectWorkspaceId),
              eq(projectWorkspaces.companyId, companyId),
            ),
          )
          .where(whereClause)
          .orderBy(
            desc(executionWorkspaces.lastUsedAt),
            desc(executionWorkspaces.updatedAt),
            asc(executionWorkspaces.id),
          )
          .limit(filters.limit)
          .offset(filters.offset),
      ]);

      const pageRows = rows as WorkspaceOverviewPageRow[];
      if (pageRows.length === 0) {
        return {
          items: [],
          total: totalRow.count,
          limit: filters.limit,
          offset: filters.offset,
          hasMore: false,
          nextOffset: null,
        };
      }

      const workspaceIds = pageRows.map((row) => row.id);
      const [runtimeServicesByWorkspaceId, linkedIssueCountRows, linkedIssueRows] = await Promise.all([
        loadEffectiveRuntimeServicesByExecutionWorkspace(db, companyId, pageRows),
        db
          .select({
            executionWorkspaceId: issues.executionWorkspaceId,
            count: sql<number>`count(*)::int`,
          })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              visibleIssueCondition(),
              inArray(issues.executionWorkspaceId, workspaceIds),
            ),
          )
          .groupBy(issues.executionWorkspaceId),
        db.execute(sql`
          select
            ranked.execution_workspace_id as "executionWorkspaceId",
            ranked.id,
            ranked.identifier,
            ranked.title,
            ranked.status,
            ranked.priority,
            ranked.updated_at as "updatedAt"
          from (
            select
              ${issues.executionWorkspaceId} as execution_workspace_id,
              ${issues.id} as id,
              ${issues.identifier} as identifier,
              ${issues.title} as title,
              ${issues.status} as status,
              ${issues.priority} as priority,
              ${issues.updatedAt} as updated_at,
              row_number() over (
                partition by ${issues.executionWorkspaceId}
                order by ${issues.updatedAt} desc, ${issues.id} asc
              ) as row_number
            from ${issues}
            where ${issues.companyId} = ${companyId}
              and ${issues.hiddenAt} is null
              and ${issues.executionWorkspaceId} in (${sql.join(workspaceIds.map((id) => sql`${id}`), sql`, `)})
          ) ranked
          where ranked.row_number <= ${WORKSPACE_OVERVIEW_LINKED_ISSUE_LIMIT}
          order by ranked.execution_workspace_id asc, ranked.row_number asc
        `),
      ]);

      const linkedIssueCountByWorkspaceId = new Map(
        linkedIssueCountRows
          .filter((row) => row.executionWorkspaceId)
          .map((row) => [row.executionWorkspaceId!, row.count]),
      );
      const linkedIssuesByWorkspaceId = new Map<string, WorkspaceOverviewLinkedIssue[]>();
      for (const issue of linkedIssueRows as unknown as WorkspaceOverviewIssueRow[]) {
        const existing = linkedIssuesByWorkspaceId.get(issue.executionWorkspaceId) ?? [];
        existing.push({
          id: issue.id,
          identifier: issue.identifier,
          title: issue.title,
          status: issue.status,
          priority: issue.priority,
          updatedAt: issue.updatedAt,
        });
        linkedIssuesByWorkspaceId.set(issue.executionWorkspaceId, existing);
      }

      const items: WorkspaceOverviewItem[] = pageRows.map((row) => {
        const runtimeServices = (runtimeServicesByWorkspaceId.get(row.id) ?? []).map(toRuntimeService);
        const runningServiceCount = runtimeServices.filter((service) => service.status === "running").length;
        const primaryService = selectPrimaryOverviewService(runtimeServices);
        const config = readExecutionWorkspaceConfig((row.metadata as Record<string, unknown> | null) ?? null);
        const inheritedProjectRuntimeConfig = usesInheritedProjectRuntimeServices(row)
          ? readProjectWorkspaceRuntimeConfig(row.projectWorkspaceMetadata)
          : null;
        const linkedIssues = linkedIssuesByWorkspaceId.get(row.id) ?? [];
        const primaryServiceSummary = toWorkspaceOverviewPrimaryService(primaryService);

        return {
          key: `execution:${row.id}`,
          kind: "execution_workspace",
          workspaceId: row.id,
          workspaceName: row.name,
          projectId: row.projectId,
          projectUrlKey: row.projectId && row.projectName ? deriveProjectUrlKey(row.projectName, row.projectId) : null,
          projectName: row.projectName,
          mode: row.mode as WorkspaceOverviewItem["mode"],
          strategyType: row.strategyType as WorkspaceOverviewItem["strategyType"],
          cwd: row.cwd ?? null,
          branchName: row.branchName ?? row.baseRef ?? null,
          lastUpdatedAt: maxDate(
            row.lastUsedAt,
            row.updatedAt,
            linkedIssues[0]?.updatedAt,
            primaryServiceSummary?.updatedAt,
          ),
          projectWorkspaceId: row.projectWorkspaceId ?? null,
          executionWorkspaceId: row.id,
          executionWorkspaceStatus: row.status as WorkspaceOverviewItem["executionWorkspaceStatus"],
          serviceCount: runtimeServices.length,
          runningServiceCount,
          primaryServiceUrl: primaryService?.url ?? null,
          primaryServiceUrlRunning: primaryService?.status === "running",
          primaryService: primaryServiceSummary,
          hasRuntimeConfig: Boolean(config?.workspaceRuntime ?? inheritedProjectRuntimeConfig?.workspaceRuntime),
          linkedIssueCount: linkedIssueCountByWorkspaceId.get(row.id) ?? 0,
          linkedIssues,
        };
      });

      const nextOffset = filters.offset + items.length;
      const total = totalRow.count;
      return {
        items,
        total,
        limit: filters.limit,
        offset: filters.offset,
        hasMore: nextOffset < total,
        nextOffset: nextOffset < total ? nextOffset : null,
      };
    },

    list: async (companyId: string, filters?: {
      projectId?: string;
      projectWorkspaceId?: string;
      issueId?: string;
      status?: string;
      reuseEligible?: boolean;
      selectableForTask?: boolean;
      readCondition?: SQL<boolean>;
    }) => {
      const conditions = buildListConditions(companyId, filters);
      const rows = await db
        .select()
        .from(executionWorkspaces)
        .where(and(...conditions))
        .orderBy(desc(executionWorkspaces.lastUsedAt), desc(executionWorkspaces.createdAt));
      if (rows.length === 0) return [];
      const runtimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(db, companyId, rows);
      // Collection reads are deliberately DB-only. Delivery-state hydration
      // inspects git and may resolve pull requests, so doing it for every row
      // lets a large inventory launch an unbounded number of child processes.
      // Detail and close-readiness reads retain the live hydration path.
      return rows.map((row) =>
        toExecutionWorkspace(
          row,
          (runtimeServicesByWorkspaceId.get(row.id) ?? []).map(toRuntimeService),
        ),
      );
    },

    listSummaries: async (companyId: string, filters?: {
      projectId?: string;
      projectWorkspaceId?: string;
      issueId?: string;
      status?: string;
      reuseEligible?: boolean;
      selectableForTask?: boolean;
      readCondition?: SQL<boolean>;
      ids?: string[];
    }, pagination?: { limit: number; cursor?: string }) => {
      const conditions = buildListConditions(companyId, filters);
      if (pagination?.cursor) conditions.push(gt(executionWorkspaces.id, pagination.cursor));
      const query = db
        .select({
          id: executionWorkspaces.id,
          name: executionWorkspaces.name,
          mode: executionWorkspaces.mode,
          status: executionWorkspaces.status,
          cwd: executionWorkspaces.cwd,
          branchName: executionWorkspaces.branchName,
          projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
          lastUsedAt: executionWorkspaces.lastUsedAt,
        })
        .from(executionWorkspaces)
        .where(and(...conditions));
      const rows = await (pagination
        ? query.orderBy(asc(executionWorkspaces.id)).limit(pagination.limit)
        : query.orderBy(desc(executionWorkspaces.lastUsedAt), desc(executionWorkspaces.createdAt)));
      return rows.map((row) => toExecutionWorkspaceSummary(row));
    },

    findGitWorktreeContention: async (input: {
      companyId: string;
      worktreePath: string;
      liveBranchName: string | null;
      excludingExecutionWorkspaceId?: string | null;
    }): Promise<ExecutionWorkspaceGitWorktreeContention> => {
      const resolvedWorktreePath = path.resolve(input.worktreePath);
      const pathOrBranchConditions = [
        eq(executionWorkspaces.providerRef, input.worktreePath),
        eq(executionWorkspaces.cwd, input.worktreePath),
      ];
      if (input.liveBranchName) {
        pathOrBranchConditions.push(eq(executionWorkspaces.branchName, input.liveBranchName));
      }

      const candidates = await db
        .select({
          id: executionWorkspaces.id,
          cwd: executionWorkspaces.cwd,
          providerRef: executionWorkspaces.providerRef,
          branchName: executionWorkspaces.branchName,
          sourceIssueId: executionWorkspaces.sourceIssueId,
          sourceIssueIdentifier: issues.identifier,
        })
        .from(executionWorkspaces)
        .leftJoin(
          issues,
          and(
            eq(issues.companyId, executionWorkspaces.companyId),
            eq(issues.id, executionWorkspaces.sourceIssueId),
          ),
        )
        .where(and(
          eq(executionWorkspaces.companyId, input.companyId),
          isNull(executionWorkspaces.closedAt),
          ne(executionWorkspaces.status, "archived"),
          input.excludingExecutionWorkspaceId
            ? ne(executionWorkspaces.id, input.excludingExecutionWorkspaceId)
            : sql`true`,
          or(...pathOrBranchConditions),
        ))
        .orderBy(desc(executionWorkspaces.lastUsedAt), desc(executionWorkspaces.updatedAt))
        .limit(20);

      let firstMatch: ExecutionWorkspaceGitWorktreeContention = null;
      let liveMatch: ExecutionWorkspaceGitWorktreeContention = null;
      for (const candidate of candidates) {
        const candidatePath = readNullableString(candidate.providerRef) ?? readNullableString(candidate.cwd);
        const matchesPath = candidatePath ? path.resolve(candidatePath) === resolvedWorktreePath : false;
        const matchesBranch = Boolean(input.liveBranchName && candidate.branchName === input.liveBranchName);
        if (!matchesPath && !matchesBranch) continue;

        const linkedIssueConditions = [eq(issues.executionWorkspaceId, candidate.id)];
        if (candidate.sourceIssueId) linkedIssueConditions.push(eq(issues.id, candidate.sourceIssueId));
        const linkedIssueRows = await db
          .select({
            id: issues.id,
            identifier: issues.identifier,
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
          })
          .from(issues)
          .where(and(
            eq(issues.companyId, input.companyId),
            isNull(issues.hiddenAt),
            linkedIssueConditions.length === 1 ? linkedIssueConditions[0]! : or(...linkedIssueConditions),
          ))
          .orderBy(desc(issues.updatedAt))
          .limit(20);

        const runToIssue = new Map<string, { id: string; identifier: string | null }>();
        for (const issue of linkedIssueRows) {
          if (issue.executionRunId) runToIssue.set(issue.executionRunId, { id: issue.id, identifier: issue.identifier ?? null });
          if (issue.checkoutRunId) runToIssue.set(issue.checkoutRunId, { id: issue.id, identifier: issue.identifier ?? null });
        }

        let activeRun: NonNullable<ExecutionWorkspaceGitWorktreeContention>["activeRun"] = null;
        const runIds = [...runToIssue.keys()];
        if (runIds.length > 0) {
          const [row] = await db
            .select({
              id: heartbeatRuns.id,
              status: heartbeatRuns.status,
            })
            .from(heartbeatRuns)
            .where(and(
              eq(heartbeatRuns.companyId, input.companyId),
              inArray(heartbeatRuns.id, runIds),
              inArray(heartbeatRuns.status, ["queued", "running"]),
            ))
            .orderBy(desc(heartbeatRuns.startedAt), desc(heartbeatRuns.createdAt))
            .limit(1);
          if (row && (row.status === "queued" || row.status === "running")) {
            const issue = runToIssue.get(row.id) ?? null;
            activeRun = {
              id: row.id,
              status: row.status,
              issueId: issue?.id ?? null,
              issueIdentifier: issue?.identifier ?? null,
            };
          }
        }

        const claimedIssue =
          linkedIssueRows.find((issue) => issue.id === candidate.sourceIssueId)
          ?? linkedIssueRows[0]
          ?? null;

        const record: NonNullable<ExecutionWorkspaceGitWorktreeContention> = {
          claimedByWorkspaceId: candidate.id,
          claimedByIssueId: claimedIssue?.id ?? candidate.sourceIssueId ?? null,
          claimedByIssueIdentifier:
            claimedIssue?.identifier ?? candidate.sourceIssueIdentifier ?? null,
          activeRun,
        };
        if (firstMatch === null) firstMatch = record;
        // SUP-14781: candidates are ordered lastUsedAt desc, so a stale row (its dispatch
        // already finished, activeRun null) can sort ahead of a genuinely live one. Returning
        // the first match alone answered "is the *first* claimant live", letting the clean
        // safe-restore predicates fail open under a live competing run. Prefer the first live
        // claimant when any exists so callers see real contention; otherwise keep the first
        // match so an idle claim still surfaces (the dirty-quarantine path stays fail-closed).
        if (record.activeRun && liveMatch === null) liveMatch = record;
      }

      return liveMatch ?? firstMatch;
    },

    /**
     * SUP-11260: is another issue's run live inside this execution workspace?
     *
     * A workspace is shared by design — children and redo issues inherit their
     * parent's worktree so delivery stays on one branch. What was never checked
     * is whether the previous occupant has *left*. Two agents in one worktree
     * interleave commits, rebases and resets on a single branch; one observed
     * `git reset` destroyed a sibling's commit 41 seconds after it was made.
     *
     * Two ways to be occupied, both needed. The issue binding is set before
     * dispatch, so it catches a run still provisioning; the run's own context
     * snapshot is written after provisioning, so it catches a run whose issue
     * binding has since moved on. Neither alone closes the window.
     */
    findActiveRunOccupyingWorkspace: async (input: {
      companyId: string;
      executionWorkspaceId: string;
      excludingIssueId?: string | null;
      excludingRunId?: string | null;
      /**
       * The asking run's queue position, used to break ties between two runs
       * that are both merely queued. Without it each would see the other as an
       * occupant, both would wait out the budget, and both would end up forking
       * a fresh workspace — safe, but neither gets the branch it wanted. With
       * it exactly one of the pair waits.
       */
      contenderRunCreatedAt?: Date | null;
    }): Promise<ExecutionWorkspaceActiveRunOccupancy> => {
      const excludingIssueId = readNullableString(input.excludingIssueId ?? null);
      const excludingRunId = readNullableString(input.excludingRunId ?? null);
      const contenderCreatedAt = input.contenderRunCreatedAt ?? null;

      const boundIssues = await db
        .select({
          id: issues.id,
          identifier: issues.identifier,
          executionRunId: issues.executionRunId,
          checkoutRunId: issues.checkoutRunId,
        })
        .from(issues)
        .where(and(
          eq(issues.companyId, input.companyId),
          eq(issues.executionWorkspaceId, input.executionWorkspaceId),
          isNull(issues.hiddenAt),
          excludingIssueId ? ne(issues.id, excludingIssueId) : sql`true`,
        ))
        .limit(50);

      const runToIssue = new Map<string, { id: string; identifier: string | null }>();
      for (const issue of boundIssues) {
        const summary = { id: issue.id, identifier: issue.identifier ?? null };
        if (issue.executionRunId) runToIssue.set(issue.executionRunId, summary);
        if (issue.checkoutRunId) runToIssue.set(issue.checkoutRunId, summary);
      }
      const boundRunIds = [...runToIssue.keys()];

      const [row] = await db
        .select({
          id: heartbeatRuns.id,
          status: heartbeatRuns.status,
          contextSnapshot: heartbeatRuns.contextSnapshot,
        })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, input.companyId),
          // A run that is already executing always holds the worktree. A run that
          // is only queued holds it only if it got in line first, so that two
          // queued siblings cannot each defer to the other.
          contenderCreatedAt
            ? or(
                eq(heartbeatRuns.status, "running"),
                and(
                  eq(heartbeatRuns.status, "queued"),
                  or(
                    lt(heartbeatRuns.createdAt, contenderCreatedAt),
                    and(
                      eq(heartbeatRuns.createdAt, contenderCreatedAt),
                      excludingRunId
                        ? sql`${heartbeatRuns.id}::text < ${excludingRunId}`
                        : sql`true`,
                    ),
                  ),
                ),
              )
            : inArray(heartbeatRuns.status, ["queued", "running"]),
          excludingRunId ? ne(heartbeatRuns.id, excludingRunId) : sql`true`,
          or(
            boundRunIds.length > 0 ? inArray(heartbeatRuns.id, boundRunIds) : sql`false`,
            sql`${heartbeatRuns.contextSnapshot} ->> 'executionWorkspaceId' = ${input.executionWorkspaceId}`,
          ),
          // Our own issue's other runs are not contention: the same issue's work
          // on one branch is what the worktree is for, and serialising an issue
          // against itself would deadlock continuation and recovery runs.
          excludingIssueId
            ? sql`(${heartbeatRuns.contextSnapshot} ->> 'issueId') is distinct from ${excludingIssueId}`
            : sql`true`,
        ))
        .orderBy(desc(heartbeatRuns.startedAt), desc(heartbeatRuns.createdAt))
        .limit(1);

      if (!row) return null;
      if (row.status !== "queued" && row.status !== "running") return null;

      const context = isRecord(row.contextSnapshot) ? row.contextSnapshot : null;
      const contextIssueId = readNullableString(context?.issueId);
      const linked = runToIssue.get(row.id) ?? null;
      const issueId = linked?.id ?? contextIssueId;
      let issueIdentifier = linked?.identifier ?? null;
      if (!issueIdentifier && issueId) {
        issueIdentifier = await db
          .select({ identifier: issues.identifier })
          .from(issues)
          .where(and(eq(issues.companyId, input.companyId), eq(issues.id, issueId)))
          .then((rows) => rows[0]?.identifier ?? null);
      }

      return {
        runId: row.id,
        runStatus: row.status,
        issueId,
        issueIdentifier,
      };
    },

    fromStoredRow: (row: ExecutionWorkspaceRow) => toExecutionWorkspace(row, []),

    getStoredById: async (companyId: string, id: string, options?: { includeRuntimeServices: boolean }) => {
      const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
      if (row && row.companyId !== companyId) throw forbidden("Task workspace access is no longer available");
      if (!row) return null;
      const runtimeServices = options?.includeRuntimeServices
        ? await loadEffectiveRuntimeServicesByExecutionWorkspace(db, companyId, [row]) : null;
      return toExecutionWorkspace(row, (runtimeServices?.get(row.id) ?? []).map(toRuntimeService));
    },

    cleanupRemoteStorage: async (workspace: ExecutionWorkspace) => cleanupRemoteWorkspaceAllocation({
      db, workspace, destroyLease: destroyRemoteLease,
    }),

    getById: async (id: string) => {
      const row = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, id))
        .then((rows) => rows[0] ?? null);
      if (!row) return null;
      const { refreshPersistedRuntimeServiceHealth } = await import("./workspace-runtime.js");
      await refreshPersistedRuntimeServiceHealth({
        db,
        companyId: row.companyId,
        executionWorkspaceId: row.id,
        projectWorkspaceId: row.projectWorkspaceId,
      });
      const runtimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(db, row.companyId, [row]);
      return toExecutionWorkspace(
        row,
        (runtimeServicesByWorkspaceId.get(row.id) ?? []).map(toRuntimeService),
      );
    },

    getByIds: async (companyId: string, ids: string[]) => {
      if (ids.length === 0) return new Map<string, ExecutionWorkspace>();
      const rows = await db
        .select()
        .from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.companyId, companyId), inArray(executionWorkspaces.id, ids)));
      const sourceIssueIds = rows
        .map((row) => row.sourceIssueId)
        .filter((id): id is string => Boolean(id));
      const products = sourceIssueIds.length > 0
        ? await db
          .select({ issueId: issueWorkProducts.issueId, status: issueWorkProducts.status, metadata: issueWorkProducts.metadata })
          .from(issueWorkProducts)
          .where(and(
            eq(issueWorkProducts.companyId, companyId),
            eq(issueWorkProducts.type, "pull_request"),
            inArray(issueWorkProducts.issueId, sourceIssueIds),
          ))
        : [];
      const productsByIssueId = new Map<string, Array<{ status: string; metadata: unknown }>>();
      for (const product of products) {
        const issueProducts = productsByIssueId.get(product.issueId) ?? [];
        issueProducts.push(product);
        productsByIssueId.set(product.issueId, issueProducts);
      }
      const runtimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(db, companyId, rows);
      return new Map(
        rows.map((row) => [
          row.id,
          toExecutionWorkspace(
            row,
            (runtimeServicesByWorkspaceId.get(row.id) ?? []).map(toRuntimeService),
            deriveRecordedDeliveryState(productsByIssueId.get(row.sourceIssueId ?? "") ?? []),
          ),
        ]),
      );
    },

    getCloseReadiness: async (id: string): Promise<ExecutionWorkspaceCloseReadiness | null> => {
      const workspace = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, id))
        .then((rows) => rows[0] ?? null);
      if (!workspace) return null;

      const runtimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(db, workspace.companyId, [workspace]);
      const runtimeServices = (runtimeServicesByWorkspaceId.get(workspace.id) ?? []).map(toRuntimeService);

      const linkedIssues = await db
        .select({
          id: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
        })
        .from(issues)
        .where(and(eq(issues.companyId, workspace.companyId), eq(issues.executionWorkspaceId, workspace.id)));

      const projectWorkspace = workspace.projectWorkspaceId
        ? await db
            .select({
              id: projectWorkspaces.id,
              cwd: projectWorkspaces.cwd,
              cleanupCommand: projectWorkspaces.cleanupCommand,
              isPrimary: projectWorkspaces.isPrimary,
            })
            .from(projectWorkspaces)
            .where(
              and(
                eq(projectWorkspaces.companyId, workspace.companyId),
                eq(projectWorkspaces.id, workspace.projectWorkspaceId),
              ),
            )
            .then((rows) => rows[0] ?? null)
        : null;

      const primaryProjectWorkspace = workspace.projectId
        ? await db
            .select({
              id: projectWorkspaces.id,
            })
            .from(projectWorkspaces)
            .where(
              and(
                eq(projectWorkspaces.companyId, workspace.companyId),
                eq(projectWorkspaces.projectId, workspace.projectId),
                eq(projectWorkspaces.isPrimary, true),
              ),
            )
            .then((rows) => rows[0] ?? null)
        : null;

      const projectPolicy = workspace.projectId
        ? await db
            .select({
              executionWorkspacePolicy: projects.executionWorkspacePolicy,
            })
            .from(projects)
            .where(and(eq(projects.id, workspace.projectId), eq(projects.companyId, workspace.companyId)))
            .then((rows) => parseProjectExecutionWorkspacePolicy(rows[0]?.executionWorkspacePolicy))
        : null;

      const executionWorkspace = toExecutionWorkspace(workspace, runtimeServices);
      const config = readExecutionWorkspaceConfig((workspace.metadata as Record<string, unknown> | null) ?? null);
      const {
        git,
        warnings: gitWarnings,
        statusInspectionSucceeded,
      } = await inspectWorkspace(executionWorkspace);
      const { deliveryState } = await assessDelivery(workspace, git);
      const warnings = [...gitWarnings];
      const blockingReasons: string[] = [];
      const remoteWorkspace = readRemoteWorkspaceAuthority(workspace.metadata);
      if (!statusInspectionSucceeded) {
        blockingReasons.push(remoteWorkspace ? gitWarnings[0] ?? "The remote workspace save is incomplete."
          : "Paperclip could not verify the workspace git status. Retry before destructive cleanup.");
      }
      const isSharedWorkspace = executionWorkspace.mode === "shared_workspace";
      const workspacePath = readNullableString(executionWorkspace.providerRef) ?? readNullableString(executionWorkspace.cwd);
      const resolvedWorkspacePath = workspacePath ? path.resolve(workspacePath) : null;
      const resolvedPrimaryWorkspacePath = projectWorkspace?.cwd ? path.resolve(projectWorkspace.cwd) : null;
      const isProjectPrimaryWorkspace =
        workspace.projectWorkspaceId != null
        && workspace.projectWorkspaceId === primaryProjectWorkspace?.id
        && resolvedWorkspacePath != null
        && resolvedPrimaryWorkspacePath != null
        && resolvedWorkspacePath === resolvedPrimaryWorkspacePath;

      const linkedIssueSummaries = linkedIssues.map((issue) => ({
        ...issue,
        isTerminal: TERMINAL_ISSUE_STATUSES.has(issue.status),
      }));

      const blockingIssues = linkedIssueSummaries.filter((issue) => !issue.isTerminal);
      if (blockingIssues.length > 0) {
        const linkedIssueMessage =
          blockingIssues.length === 1
            ? "This workspace is still linked to an open issue."
            : `This workspace is still linked to ${blockingIssues.length} open issues.`;
        if (isSharedWorkspace) {
          warnings.push(`${linkedIssueMessage} Archiving it will detach this shared workspace session from those issues, but keep the underlying project workspace available.`);
        } else {
          blockingReasons.push(linkedIssueMessage);
        }
      }

      if (isSharedWorkspace && !remoteWorkspace) {
        warnings.push("This shared workspace session points at project workspace infrastructure. Archiving it only removes the session record.");
      }

      if (runtimeServices.some((service) => service.status !== "stopped")) {
        warnings.push(
          runtimeServices.length === 1
            ? "Closing this workspace will stop 1 attached runtime service."
            : `Closing this workspace will stop ${runtimeServices.length} attached runtime services.`,
        );
      }

      if (git?.hasDirtyTrackedFiles) {
        warnings.push(
          git.dirtyEntryCount === 1
            ? "The workspace has 1 modified tracked file."
            : `The workspace has ${git.dirtyEntryCount} modified tracked files.`,
        );
      }
      if (git?.hasUntrackedFiles) {
        warnings.push(
          git.untrackedEntryCount === 1
            ? "The workspace has 1 untracked file."
            : `The workspace has ${git.untrackedEntryCount} untracked files.`,
        );
      }
      if (
        git?.aheadCount
        && git.aheadCount > 0
        && git.isMergedIntoBase === false
        && deliveryState !== "merged_via_pr"
      ) {
        warnings.push(
          git.aheadCount === 1
            ? `This workspace is 1 commit ahead of ${git.baseRef ?? "the base ref"} and is not merged.`
            : `This workspace is ${git.aheadCount} commits ahead of ${git.baseRef ?? "the base ref"} and is not merged.`,
        );
      }
      if (git?.behindCount && git.behindCount > 0) {
        warnings.push(
          git.behindCount === 1
            ? `This workspace is 1 commit behind ${git.baseRef ?? "the base ref"}.`
            : `This workspace is ${git.behindCount} commits behind ${git.baseRef ?? "the base ref"}.`,
        );
      }

      const plannedActions: ExecutionWorkspaceCloseAction[] = [
        {
          kind: "archive_record",
          label: "Archive workspace record",
          description: "Keep the execution workspace history and issue linkage, but remove it from active workspace lists.",
          command: null,
        },
      ];

      if (runtimeServices.some((service) => service.status !== "stopped")) {
        plannedActions.push({
          kind: "stop_runtime_services",
          label: runtimeServices.length === 1 ? "Stop attached runtime service" : "Stop attached runtime services",
          description:
            runtimeServices.length === 1
              ? `${runtimeServices[0]?.serviceName ?? "A runtime service"} will be stopped before cleanup.`
              : `${runtimeServices.length} runtime services will be stopped before cleanup.`,
          command: null,
        });
      }

      const configuredCleanupCommands = [
        {
          kind: "cleanup_command" as const,
          label: "Run workspace cleanup command",
          description: "Workspace-specific cleanup runs before teardown.",
          command: config?.cleanupCommand ?? null,
        },
        {
          kind: "cleanup_command" as const,
          label: "Run project workspace cleanup command",
          description: "Project workspace cleanup runs before execution workspace teardown.",
          command: projectWorkspace?.cleanupCommand ?? null,
        },
      ];
      for (const action of configuredCleanupCommands) {
        if (!action.command || executionWorkspace.providerType === "plugin" || remoteWorkspace) continue;
        plannedActions.push(action);
      }

      const teardownCommand = config?.teardownCommand ?? projectPolicy?.workspaceStrategy?.teardownCommand ?? null;
      if (teardownCommand && executionWorkspace.providerType !== "plugin" && !remoteWorkspace) {
        plannedActions.push({
          kind: "teardown_command",
          label: "Run teardown command",
          description: "Teardown runs after cleanup commands during workspace close.",
          command: teardownCommand,
        });
      }

      if (executionWorkspace.providerType === "plugin") {
        plannedActions.push({ kind: "remove_provider_workspace", label: "Remove provider workspace",
          description: "The storage plugin will verify remote recovery and remove the workspace.", command: null });
      }
      if (remoteWorkspace) {
        plannedActions.push({ kind: "remove_provider_workspace", label: "Release remote workspace compute",
          description: "Release the sandbox and keep the saved workspace files.", command: null });
        if (configuredCleanupCommands.some(action => action.command) || teardownCommand) {
          blockingReasons.push("Remote workspace close does not support custom cleanup or teardown commands.");
        }
      }

      if (executionWorkspace.providerType === "git_worktree" && workspacePath) {
        plannedActions.push({
          kind: "git_worktree_remove",
          label: "Remove git worktree",
          description: `Paperclip will run git worktree cleanup for ${workspacePath}.`,
          command: `git worktree remove --force ${workspacePath}`,
        });
      }

      if (executionWorkspace.providerType !== "plugin" && !remoteWorkspace && git?.createdByRuntime && executionWorkspace.branchName && !git?.recordedBranchDeleted) {
        plannedActions.push({
          kind: "git_branch_delete",
          label: "Delete runtime-created branch",
          description: "Paperclip will try to delete the runtime-created branch after removing the worktree.",
          command: `git branch -d ${executionWorkspace.branchName}`,
        });
      }

      if (executionWorkspace.providerType === "local_fs" && git?.createdByRuntime && workspacePath) {
        const resolvedWorkspacePath = path.resolve(workspacePath);
        const resolvedProjectWorkspacePath = projectWorkspace?.cwd ? path.resolve(projectWorkspace.cwd) : null;
        const containsProjectWorkspace = resolvedProjectWorkspacePath
          ? (
              resolvedWorkspacePath === resolvedProjectWorkspacePath ||
              resolvedProjectWorkspacePath.startsWith(`${resolvedWorkspacePath}${path.sep}`)
            )
          : false;
        if (containsProjectWorkspace) {
          warnings.push(`Paperclip will archive this workspace but keep "${workspacePath}" because it contains the project workspace.`);
        } else {
          plannedActions.push({
            kind: "remove_local_directory",
            label: "Remove runtime-created directory",
            description: `Paperclip will remove the runtime-created directory at ${workspacePath}.`,
            command: `rm -rf ${workspacePath}`,
          });
        }
      }

      const state =
        blockingReasons.length > 0
          ? "blocked"
          : warnings.length > 0
            ? "ready_with_warnings"
            : "ready";

      return {
        workspaceId: workspace.id,
        deliveryState,
        state,
        blockingReasons,
        warnings,
        linkedIssues: linkedIssueSummaries,
        plannedActions,
        isDestructiveCloseAllowed: blockingReasons.length === 0,
        isSharedWorkspace,
        isProjectPrimaryWorkspace,
        git,
        runtimeServices,
      };
    },

    // `compact: false` skips workspace compaction and compaction-trash deletion
    // for this sweep only. Pending compactions keep their deadlines, so a later
    // sweep runs them.
    sweepTerminalWorkspaces: async (limit = 500, signal?: AbortSignal, options: { compact?: boolean; allowRemoteDeliveryChecks?: boolean; targets?: TerminalWorkspaceTargets } = {}) => {
      // Skip this sweep while another sweep runs. A concurrent sweep would share
      // the cursor and the boundary and could corrupt the rotation state. A
      // skipped tick is safe: the next tick runs the sweep with intact state.
      if (terminalSweepInProgress) {
        return emptyTerminalSweepResult();
      }
      const previousCursor = terminalSweepCursor;
      const previousBoundary = terminalSweepBoundary;
      terminalSweepInProgress = true;
      try {
      // Reaper dry run: each destructive step below (trash purge, task-directory
      // work, re-home, nested-clone migration, compaction, cache expiration,
      // storage cleanup) runs in its own dry-run mode or not at all.
      const dryRun = workspaceReaperDryRunEnabled(opts.dryRun);
      if (!dryRun && options.compact !== false) await purgeDeferredCompactionTrash(signal);
      if (!dryRun && opts.taskDirectoryRetention) await runTaskDirectoryFolderWork(signal);
      // Closed rows that still carry follow-up work: plugin storage removal,
      // remote allocation cleanup, cache expiration, nested-clone migration, re-home cleanup and
      // task-directory retention.
      const closedFollowUpFilter = or(
        and(eq(executionWorkspaces.providerType, "plugin"), inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
          sql`(${executionWorkspaces.metadata}->>'workspaceProviderRemoved') IS DISTINCT FROM 'true'`),
        and(inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
          sql`${executionWorkspaces.metadata}->'remoteWorkspace'->>'schema' = 'paperclip.remote-workspace.v1'`,
          sql`jsonb_typeof(${executionWorkspaces.metadata}->'remoteWorkspace'->'location') = 'object'`),
        opts.gitCacheExpirationEnabled ? and(inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
          sql`${executionWorkspaces.metadata}->'gitCacheExpiration'->>'completed' = 'false'`) : undefined,
        opts.nestedCloneMigrationEnabled ? and(inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
          sql`(${executionWorkspaces.metadata}->'nestedCloneMigrationPending') IS NOT NULL`) : undefined,
        opts.gitCacheExpirationEnabled && opts.isolatedSourceRehomeEnabled ? and(inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
          sql`(${executionWorkspaces.metadata}->'isolatedRepositoryRehome') IS NOT NULL`,
          sql`(${executionWorkspaces.metadata}->'isolatedRepositoryRehome'->>'cleanedAt') IS NULL`) : undefined,
        opts.taskDirectoryRetention ? taskDirectoryCandidateFilter() : undefined,
        and(
          eq(executionWorkspaces.status, "archived"),
          eq(executionWorkspaces.providerType, "local_fs"),
          sql`${executionWorkspaces.metadata}->>'createdByRuntime' = 'true'`,
          sql`${executionWorkspaces.metadata}->>'paperclipSummaryNonGit' = 'true'`,
        ),
      );
      const openCandidateFilter = and(
        sql<boolean>`${executionWorkspaces.sourceIssueId} IS NOT NULL`,
        or(and(inArray(executionWorkspaces.status, ["active", "idle", "in_review"]), isNull(executionWorkspaces.closedAt)),
          closedFollowUpFilter),
      );
      // Retry terminal cleanup failures under the same safety gates: a holder,
      // lock, unverified status or remote can clear. A determinate refusal does
      // not clear by itself, so it is not retried. Any write that changes the
      // recorded status or reason makes the row eligible again. Every other
      // refusal is retried at most TERMINAL_CLEANUP_MAX_ATTEMPTS times in one
      // lifecycle, and the wait after attempt N is the base backoff times 2^(N-1),
      // measured from the row's last write.
      // One narrow exception (terminalCleanupBranchMismatchRetryFilter): a
      // determinate refusal on a row that records a branch and a merged PR, and
      // has no escalation in this lifecycle, gets a cleanup attempt on each sweep
      // until the end-of-sweep escalation records its marker. The refusal
      // can come from the recorded branch alone (the branch is gone after the
      // merge), which the cleanup gate may accept only when it proves the
      // HEAD landed and the worktree clean; otherwise it refuses and nothing is
      // removed. Escalation runs after selection on purpose: a row this attempt
      // removes is not escalated, a row it keeps is escalated and not selected
      // again.
      const retryDueAt = now().toISOString();
      const terminalCleanupBranchMismatchRetryFilter = and(
        eq(executionWorkspaces.cleanupReason, TERMINAL_CLEANUP_WORKTREE_CHANGED_REASON),
        sql<boolean>`${executionWorkspaces.branchName} IS NOT NULL AND ${executionWorkspaces.branchName} <> ''`,
        sql<boolean>`EXISTS (
          SELECT 1 FROM ${issueWorkProducts} merged_pr
          WHERE merged_pr.company_id = ${executionWorkspaces.companyId}
            AND merged_pr.issue_id = ${executionWorkspaces.sourceIssueId}
            AND merged_pr.type = 'pull_request'
            AND merged_pr.status = 'merged'
            AND jsonb_typeof(merged_pr.metadata -> 'mergedAt') = 'string'
            AND (merged_pr.metadata ->> 'mergedAt') ~ '\\S'
        )`,
        sql<boolean>`${terminalCleanupActivityCountSql(TERMINAL_CLEANUP_ESCALATED_ACTION)} = 0`,
      );
      const terminalCleanupRetryFilter = and(
        eq(executionWorkspaces.status, "cleanup_failed"),
        terminalCleanupFailureReasonSql(),
        sql<boolean>`${executionWorkspaces.sourceIssueId} IS NOT NULL`,
        or(
          and(
            ne(executionWorkspaces.cleanupReason, TERMINAL_CLEANUP_WORKTREE_CHANGED_REASON),
            sql<boolean>`EXISTS (
              SELECT 1
              FROM (SELECT ${terminalCleanupActivityCountSql(TERMINAL_CLEANUP_FAILED_ACTION)} AS attempts) cleanup_attempts
              WHERE cleanup_attempts.attempts < ${TERMINAL_CLEANUP_MAX_ATTEMPTS}
                AND (
                  cleanup_attempts.attempts = 0
                  OR ${executionWorkspaces.updatedAt} <= ${retryDueAt}::timestamptz
                    - interval '1 millisecond'
                      * (${TERMINAL_CLEANUP_RETRY_BACKOFF_BASE_MS}::double precision * power(2, cleanup_attempts.attempts - 1))
                )
            )`,
          ),
          terminalCleanupBranchMismatchRetryFilter,
        ),
      );
      const baseCandidateFilter = or(openCandidateFilter, terminalCleanupRetryFilter);
      // Continue the scan after the previous sweep's last row. The keyset
      // predicate uses the same (updatedAt, id) order as the query, so each
      // sweep advances past the rows it already inspected instead of re-reading
      // the oldest ineligible candidates.
      const targets = options.targets;
      const cursor = targets ? null : terminalSweepCursor;
      // Freeze an upper bound on updatedAt at the start of each rotation. Without
      // a bound, a steady stream of newer candidates keeps every page full, so
      // the cursor never reaches the end and never resets, and older candidates
      // that became eligible are never revisited. The frozen bound makes the
      // rotation cover a finite set, so the cursor always reaches a short page.
      if (!targets && !cursor) {
        terminalSweepBoundary = now();
        terminalHoldRotationStartedAt = terminalSweepBoundary.getTime();
        terminalWorkspaceDeadlines.clear();
        isolatedRehomeDeadlines.clear();
        nestedCloneMigrationDeadlines.clear();
        terminalSweepRescanRequested = false;
        if (opts.gitCacheExpirationEnabled && opts.isolatedSourceRehomeEnabled && isolatedOrphanSweepDueAt <= now().getTime()) {
          const orphanDryRun = dryRun || (opts.isolatedSourceRehomeDryRun ?? false);
          const batch = await sweepOrphanedIsolatedRepositorySources(db, { dryRun: orphanDryRun, signal, after: isolatedOrphanCursor }).catch((error: unknown) => {
            signal?.throwIfAborted();
            logger.warn({ err: error }, "isolated repository source orphan sweep failed; it retries later");
            return null;
          });
          for (const orphan of batch?.results ?? []) {
            logger.info({ event: "execution_workspace.isolated_source_orphan_cleanup", dryRun: orphanDryRun, ...orphan }, "Orphaned isolated repository source inspected");
          }
          isolatedOrphanKept ||= !batch || batch.results.some(orphan => !orphan.removed);
          isolatedOrphanCursor = batch?.next ?? null;
          if (isolatedOrphanCursor) isolatedOrphanSweepDueAt = now().getTime();
          else {
            isolatedOrphanSweepDueAt = isolatedOrphanKept ? now().getTime() + ISOLATED_ORPHAN_RETRY_MS : Number.POSITIVE_INFINITY;
            isolatedOrphanKept = false;
          }
        }
        if (Number.isFinite(isolatedOrphanSweepDueAt) && isolatedOrphanSweepDueAt > 0) isolatedRehomeDeadlines.set("isolated-source-orphans", isolatedOrphanSweepDueAt);
      }
      const boundary = terminalSweepBoundary;
      const boundaryFilter = boundary
        ? lte(executionWorkspaces.updatedAt, boundary)
        : undefined;
      const cursorFilter = cursor
        ? sql`(${executionWorkspaces.updatedAt}, ${executionWorkspaces.id}) > (${cursor.updatedAt}::timestamptz, ${cursor.id}::uuid)`
        : undefined;
      // Keep pending-reopen rows in the rotation so the old generation fence
      // can be cleared after a source issue reopens, without inspecting git.
      // A row whose source issue is not terminal is otherwise left out (no git
      // work for live tasks), except for maintenance that does not wait for a
      // terminal source: closed-row follow-up work, re-home and nested-clone
      // migration of open rows, and idle cache expiration. None of these runs a
      // close-readiness inspection on a non-terminal tree.
      const sourceTerminal = inArray(issues.status, ["done", "cancelled"]);
      const nonTerminalMaintenanceFilter = or(
        closedFollowUpFilter,
        opts.nestedCloneMigrationEnabled ? and(ne(executionWorkspaces.providerType, "plugin"),
          sql<boolean>`${executionWorkspaces.cwd} IS NOT NULL`, sql<boolean>`${executionWorkspaces.projectId} IS NOT NULL`) : undefined,
        opts.gitCacheExpirationEnabled && (opts.isolatedSourceRehomeEnabled || opts.gitRestorePoints?.idleMs)
          ? and(ne(executionWorkspaces.providerType, "plugin"), eq(executionWorkspaces.mode, "isolated_workspace"),
            eq(executionWorkspaces.strategyType, "git_worktree"))
          : undefined,
      );
      const scanFilter = targets ? and(baseCandidateFilter, terminalWorkspaceTargetFilter(targets))
        : and(baseCandidateFilter, boundaryFilter, cursorFilter, or(
          sourceTerminal,
          sql<boolean>`${executionWorkspaces.metadata}->>${EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY} = 'true'`,
          nonTerminalMaintenanceFilter,
        ));
      const candidateQuery = db
        .select({ workspace: executionWorkspaces, cursorAt: sql<string>`${executionWorkspaces.updatedAt}::text`, sourceIssueStatus: issues.status })
        .from(executionWorkspaces)
        .innerJoin(issues, and(
          eq(issues.id, executionWorkspaces.sourceIssueId),
          eq(issues.companyId, executionWorkspaces.companyId),
        ))
        .where(scanFilter)
        .orderBy(asc(executionWorkspaces.updatedAt), asc(executionWorkspaces.id));
      const candidates = await (targets ? candidateQuery : candidateQuery.limit(limit));
      // Advance the cursor to this page's last row. A short page means the scan
      // reached the end of the bounded candidate set, so reset the cursor and
      // the bound to start a new rotation on the next sweep.
      const rotationCompleted = !targets && candidates.length < limit;
      const completedRotationStartedAt = terminalHoldRotationStartedAt;
      if (rotationCompleted) {
        terminalSweepCursor = null;
        terminalSweepBoundary = null;
      } else if (!targets) {
        const lastCandidate = candidates[candidates.length - 1]!;
        terminalSweepCursor = { updatedAt: lastCandidate.cursorAt, id: lastCandidate.workspace.id };
      }
      const result = { ...emptyTerminalSweepResult(), checked: candidates.length };
      // Dry run: one log line per candidate, and no write to a file, ref, reflog,
      // index, FETCH_HEAD or database row. It still spawns read-only git inspection
      // (rev-parse, status, rev-list, merge-base, show-ref) but never a fetch.
      // archive_record_only, keep and clear_reopen_pending match the live pass on
      // unchanged inputs, except the missing-recorded-branch keep below.
      // not_previewed rows are not forecast.
      const logDryRun = (
        workspace: Pick<ExecutionWorkspaceRow, "id" | "cwd" | "providerRef">,
        action: "archive_record_only" | "not_previewed" | "clear_reopen_pending" | "keep",
        reason: string,
        details: Record<string, unknown> = {},
      ) => {
        if (!dryRun) return;
        logger.info(
          {
            executionWorkspaceId: workspace.id,
            path: readNullableString(workspace.providerRef) ?? readNullableString(workspace.cwd),
            action,
            reason,
            ...details,
          },
          "terminal issue workspace reaper dry run",
        );
      };
      const keep = (
        workspace: Pick<ExecutionWorkspaceRow, "id" | "cwd" | "providerRef">,
        reason: string,
        ...counters: (keyof TerminalWorkspaceSweepSkipCounts)[]
      ) => {
        for (const counter of counters) result[counter] += 1;
        logDryRun(workspace, "keep", reason);
      };
      if (targets) for (const id of [...targets.workspaceIds, ...candidates.map(candidate => candidate.workspace.id)]) terminalWorkspaceDeadlines.delete(id);
      const readinessByWorkingTree = new Map<string, ReturnType<typeof inspectWorkspace>>();
      const pageWorkspaces = candidates.map(candidate => candidate.workspace);
      const [pageIssueTrees, pageActiveRunWorkspaces, pageLinkedIssueIds] = await Promise.all([
        readPageIssueTrees(pageWorkspaces), readPageActiveRunWorkspaces(pageWorkspaces),
        readPageLinkedIssueIds(pageWorkspaces.filter(workspace => workspace.metadata?.[TERMINAL_WORKSPACE_HOLD_KEY] !== undefined))]);
      // Clear a persisted hold that a hint or a malformed record has ended, so
      // the reset survives this process and the hint entry can be pruned.
      const releaseEndedTerminalHold = async (target: ExecutionWorkspaceRow) => {
        const hold = target.metadata?.[TERMINAL_WORKSPACE_HOLD_KEY] as { checkedAt?: unknown } | undefined;
        if (hold === undefined) return target;
        const checkedAt = typeof hold?.checkedAt === "string" ? Date.parse(hold.checkedAt) : Number.NaN;
        const issueIds = [...(pageIssueTrees.get(target.id) ?? []).map(issue => issue.id), ...(pageLinkedIssueIds.get(target.id) ?? [])];
        const resetAt = Math.max(terminalHoldResetAllAt, terminalHoldResets.get(`workspace:${target.id}`) ?? Number.NEGATIVE_INFINITY,
          ...issueIds.map(id => terminalHoldResets.get(`issue:${id}`) ?? Number.NEGATIVE_INFINITY));
        if (Number.isFinite(checkedAt) && resetAt < checkedAt) return target;
        await clearTerminalWorkspaceHold(db, target.id);
        const metadata = { ...target.metadata };
        delete metadata[TERMINAL_WORKSPACE_HOLD_KEY];
        return { ...target, metadata };
      };
      const backOffTerminalWorkspace = async (snapshot: ExecutionWorkspaceRow, failure: TerminalWorkspaceFailure) => {
        const [target] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, snapshot.id));
        if (!target) return;
        const generation = readExecutionWorkspaceLifecycleGeneration(target.metadata);
        const removalFence = (target.metadata?.workspaceProviderRemoval as { generation?: unknown } | null | undefined)?.generation === generation;
        if (generation !== readExecutionWorkspaceLifecycleGeneration(snapshot.metadata) && !removalFence) return;
        const retry = await recordTerminalWorkspaceFailure(db, target, generation, failure, now());
        terminalWorkspaceDeadlines.set(target.id, Date.parse(retry.retryAt));
        logger.warn({ event: "execution_workspace.terminal_cleanup_retry", executionWorkspaceId: target.id, sourceIssueId: target.sourceIssueId,
          failures: retry.failures, retryAt: retry.retryAt, failure: retry.failure }, "terminal workspace cleanup failed; a later sweep retries");
      };
      const setTerminalWorkspaceDeadline = (workspaceId: string, recheckAt: number | null, compactionAt: number | null) => {
        const nextAt = Math.min(recheckAt ?? Number.POSITIVE_INFINITY, compactionAt ?? Number.POSITIVE_INFINITY);
        if (Number.isFinite(nextAt)) terminalWorkspaceDeadlines.set(workspaceId, nextAt);
        else terminalWorkspaceDeadlines.delete(workspaceId);
      };
      const settleTerminalWorkspaceRetry = async (target: ExecutionWorkspaceRow) => {
        if (target.metadata?.[TERMINAL_WORKSPACE_RETRY_KEY] !== undefined) await clearTerminalWorkspaceRetry(db, target.id);
      };
      let taskDirectoryBudget = opts.taskDirectoryRetention?.perSweep ?? 8;
      const expireTaskDirectory = async (workspace: ExecutionWorkspaceRow, notBefore: Date) => {
        const settings = opts.taskDirectoryRetention!;
        const skipped = taskDirectoryRowSkips.get(workspace.id);
        if (skipped && skipped.updatedAt === workspace.updatedAt.getTime() && (skipped.retryAt === null || skipped.retryAt > now().getTime())) {
          if (skipped.retryAt !== null) terminalWorkspaceDeadlines.set(workspace.id, skipped.retryAt);
          return;
        }
        if (taskDirectoryBudget <= 0) {
          terminalWorkspaceDeadlines.set(workspace.id, now().getTime());
          return;
        }
        taskDirectoryBudget -= 1;
        const taskDirectoryDryRun = dryRun || settings.dryRun;
        const expiration = await expireIsolatedTaskDirectory(db, workspace, { dryRun: taskDirectoryDryRun, now: now(), notBefore, signal,
          beforeDelete: opts.beforeTerminalWorkspaceCleanup,
          restorePoint: opts.gitRestorePoints ? { storage: opts.gitRestorePoints.storage, keyDurable: opts.gitRestorePoints.keyDurable } : undefined });
        if (expiration.candidate) result.eligible += 1;
        if (expiration.expired) result.archived += 1;
        const retryAt = !expiration.expired && isRetryableTaskDirectorySkip(expiration.skipReason) ? now().getTime() + TASK_DIRECTORY_RETRY_MS : null;
        if (retryAt !== null) terminalWorkspaceDeadlines.set(workspace.id, retryAt);
        else terminalWorkspaceDeadlines.delete(workspace.id);
        if (expiration.expired) taskDirectoryRowSkips.delete(workspace.id);
        else remember(taskDirectoryRowSkips, workspace.id, { updatedAt: workspace.updatedAt.getTime(), retryAt, issueId: workspace.sourceIssueId });
        logger.info({ event: "execution_workspace.task_directory_retention", executionWorkspaceId: workspace.id,
          companyId: workspace.companyId, sourceIssueId: workspace.sourceIssueId, dryRun: taskDirectoryDryRun,
          outcome: expiration.expired ? "removed" : taskDirectoryDryRun && expiration.candidate ? "dry_run" : "skipped", ...expiration },
        "Isolated task directory retention inspected");
      };

      for (const candidate of candidates) {
        signal?.throwIfAborted();
        let workspace = {
          ...await releaseEndedTerminalHold(candidate.workspace),
          sourceIssueStatus: candidate.sourceIssueStatus,
        };
        if (await summaryNonGitReclaimAllowed(workspace, db) && isClosedExecutionWorkspaceStatus(workspace.status)) {
          if (pageActiveRunWorkspaces.has(workspace.id)) {
            keep(workspace, "active run", "skippedActiveRun");
            terminalWorkspaceDeadlines.delete(workspace.id);
            continue;
          }
          if (dryRun) {
            logDryRun(workspace, "archive_record_only", "runtime-created summary directory");
            continue;
          }
          try {
            const cleanup = await reclaimArchivedSummaryWorkspace(workspace);
            if (cleanup.skippedReopened) result.skippedReopened += 1;
            else if (cleanup.cleaned) result.archived += 1;
            else result.cleanupFailed += 1;
          } catch {
            result.cleanupFailed += 1;
          }
          continue;
        }
        // Trash deletion is part of compaction, so a sweep that skips compaction
        // also leaves leftover trash for a later sweep.
        if (options.compact !== false && !dryRun) await purgeCompactionTrashIfDue(workspace);
        else deferCompactionTrashPurge(workspace);
        if (workspace.providerType === "plugin" && workspace.providerRef === null
          && isClosedExecutionWorkspaceStatus(workspace.status) && workspace.metadata?.workspaceProviderRemoval) {
          const retry = readTerminalWorkspaceRetry(workspace.metadata, readExecutionWorkspaceLifecycleGeneration(workspace.metadata));
          if (retry && Date.parse(retry.retryAt) > now().getTime()) {
            terminalWorkspaceDeadlines.set(workspace.id, Date.parse(retry.retryAt));
            result.skippedBackoff += 1;
            continue;
          }
          try {
            if (await cleanupPendingPluginWorkspaceReservation(workspace)) {
              result.eligible += 1;
              result.archived += 1;
              terminalWorkspaceDeadlines.delete(workspace.id);
              await settleTerminalWorkspaceRetry(workspace);
            } else {
              result.skippedActiveRun += 1;
              terminalWorkspaceDeadlines.set(workspace.id, now().getTime() + TERMINAL_WORKSPACE_RETRY_MS);
            }
          } catch (error) {
            result.cleanupFailed += 1;
            await backOffTerminalWorkspace(workspace, terminalWorkspaceFailure(error));
          }
          continue;
        }
        if (opts.gitCacheExpirationEnabled && opts.isolatedSourceRehomeEnabled
          && (isIsolatedRepositoryRehomeCandidate(workspace) || hasPendingIsolatedRepositoryRehomeCleanup(workspace))) {
          const dueAt = isolatedRehomeNotBefore.get(workspace.id) ?? 0;
          if (dueAt > now().getTime()) isolatedRehomeDeadlines.set(workspace.id, dueAt);
          else {
            const rehomeDryRun = dryRun || (opts.isolatedSourceRehomeDryRun ?? false);
            const rehome = await rehomeIsolatedRepositoryWorkspace(db, workspace, { dryRun: rehomeDryRun, now: now(), signal });
            logger.info({ event: "execution_workspace.isolated_source_rehome", executionWorkspaceId: workspace.id,
              companyId: workspace.companyId, dryRun: rehomeDryRun, ...rehome }, "Isolated repository source re-home inspected");
            const [after] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
            if (after && (isIsolatedRepositoryRehomeCandidate(after) || hasPendingIsolatedRepositoryRehomeCleanup(after))) {
              if (isolatedRehomeNotBefore.size >= 4096) isolatedRehomeNotBefore.delete(isolatedRehomeNotBefore.keys().next().value!);
              const retryAt = now().getTime() + ISOLATED_REHOME_RETRY_MS;
              isolatedRehomeNotBefore.set(workspace.id, retryAt);
              isolatedRehomeDeadlines.set(workspace.id, retryAt);
            } else {
              isolatedRehomeNotBefore.delete(workspace.id);
              isolatedRehomeDeadlines.delete(workspace.id);
            }
            if (!after) continue;
            workspace = { ...after, sourceIssueStatus: workspace.sourceIssueStatus };
          }
          if (isClosedExecutionWorkspaceStatus(workspace.status) && !hasPendingGitExpiration(workspace)) continue;
        }
        if (opts.nestedCloneMigrationEnabled && workspace.providerType !== "plugin" && !readRemoteWorkspaceAuthority(workspace.metadata)
          && (isNestedCloneMigrationCandidate(workspace) || hasPendingNestedCloneMigration(workspace))) {
          const nestedOnly = isClosedExecutionWorkspaceStatus(workspace.status) && !hasPendingGitExpiration(workspace)
            && !hasPendingIsolatedRepositoryRehomeCleanup(workspace);
          const notBefore = nestedCloneMigrationNotBefore.get(workspace.id) ?? 0;
          if (notBefore > now().getTime()) {
            const retryAt = nestedCloneMigrationRetryAt.get(workspace.id);
            if (retryAt !== undefined) nestedCloneMigrationDeadlines.set(workspace.id, retryAt);
          } else {
            const listed = await listNestedCloneMigrationNames(db, workspace).catch(() => [] as string[]);
            const batch = nextNestedCloneMigrationBatch(listed, pendingNestedCloneMigrationNames(workspace),
              nestedCloneMigrationRotations.get(workspace.id));
            const names = batch.names;
            if (nestedCloneMigrationRotations.size >= 4096) nestedCloneMigrationRotations.delete(nestedCloneMigrationRotations.keys().next().value!);
            nestedCloneMigrationRotations.set(workspace.id, batch.rotation);
            const migrationDryRun = dryRun || (opts.nestedCloneMigrationDryRun ?? false);
            let remaining = batch.overflow, retry = batch.retryOverflow && !migrationDryRun;
            for (const name of names) {
              const migration = await migrateNestedRepositoryClone(db, workspace, name, { dryRun: migrationDryRun, signal });
              logger.info({ event: "execution_workspace.nested_clone_migration", executionWorkspaceId: workspace.id,
                companyId: workspace.companyId, dryRun: migrationDryRun, ...migration }, "Nested repository clone migration inspected");
              if (migration.outcome !== "migrated" && migration.outcome !== "recovered") remaining = true;
              else nestedCloneMigrationRotations.set(workspace.id, { ...batch.rotation, exhausted: null });
              if (!migrationDryRun && migration.reason && NESTED_CLONE_MIGRATION_RETRY_REASONS.has(migration.reason)) retry = true;
            }
            const [after] = names.length > 0 ? await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id)) : [workspace];
            if (!migrationDryRun && after && hasPendingNestedCloneMigration(after)) retry = true;
            // The retry gate and advertised deadline describe one obligation.
            // An early inspection must not move it by reading the clock again.
            const retryAt = now().getTime() + ISOLATED_REHOME_RETRY_MS;
            if (remaining) {
              if (nestedCloneMigrationNotBefore.size >= 4096) nestedCloneMigrationNotBefore.delete(nestedCloneMigrationNotBefore.keys().next().value!);
              nestedCloneMigrationNotBefore.set(workspace.id, retryAt);
            } else nestedCloneMigrationNotBefore.delete(workspace.id);
            if (retry) {
              if (nestedCloneMigrationRetryAt.size >= 4096) nestedCloneMigrationRetryAt.delete(nestedCloneMigrationRetryAt.keys().next().value!);
              nestedCloneMigrationRetryAt.set(workspace.id, retryAt);
              nestedCloneMigrationDeadlines.set(workspace.id, retryAt);
            } else {
              nestedCloneMigrationRetryAt.delete(workspace.id);
              nestedCloneMigrationDeadlines.delete(workspace.id);
            }
            if (!after) continue;
            workspace = { ...after, sourceIssueStatus: workspace.sourceIssueStatus };
          }
          if (nestedOnly) continue;
        }
        if (opts.taskDirectoryRetention && hasPendingTaskDirectoryRetention(workspace)) {
          await expireTaskDirectory(workspace, now());
          continue;
        }
        const issueTree = workspace.sourceIssueId === candidate.workspace.sourceIssueId
          ? pageIssueTrees.get(workspace.id) ?? await listWorkspaceIssueTree(workspace) : await listWorkspaceIssueTree(workspace);
        const sourceIssue = issueTree.find((issue) => issue.id === workspace.sourceIssueId);
        const reopenPending = metadataHasReopenPendingConsumption(
          workspace.metadata as Record<string, unknown> | null,
        );
        if (reopenPending) terminalWorkspaceDeadlines.set(workspace.id, now().getTime());
        const treeOpen = issueTree.some(issue => !TERMINAL_ISSUE_STATUSES.has(issue.status));
        const remoteWorkspace = readRemoteWorkspaceAuthority(workspace.metadata);
        const gitExpirationCandidate = workspace.providerType !== "plugin" && !remoteWorkspace && Boolean(opts.gitCacheExpirationEnabled)
          && (hasPendingGitExpiration(workspace) || (workspace.mode === "isolated_workspace" && workspace.strategyType === "git_worktree"));
        const usingIssueIds = sourceIssue && gitExpirationCandidate && !reopenPending
          && TERMINAL_ISSUE_STATUSES.has(sourceIssue.status)
          ? await listIssuesUsingGitWorkspace(db, workspace, issueTree.map(issue => issue.id)) : null;
        const expirationTree = usingIssueIds ? issueTree.filter(issue => usingIssueIds.has(issue.id)) : issueTree;
        // The candidate snapshot decides a live source (fork): its reopen fence is
        // cleared only after the locked re-check below confirms it is still live.
        const sourceLive = !TERMINAL_ISSUE_STATUSES.has(workspace.sourceIssueStatus);
        if (sourceLive || !sourceIssue || expirationTree.some(issue => !TERMINAL_ISSUE_STATUSES.has(issue.status))) {
          const nonTerminalReason = sourceLive ? "source issue is not terminal" : "issue tree is not terminal";
          if (reopenPending && dryRun) {
            result.skippedNonTerminalTree += 1;
            logDryRun(workspace, "clear_reopen_pending", nonTerminalReason);
            continue;
          }
          if (reopenPending) {
            // Candidate selection is a snapshot. While the source issue is live,
            // confirm it is still non-terminal under the lifecycle lock before
            // clearing its fence.
            await clearReopenPendingConsumptionUnderLock(workspace.id, { sweepOwned: true,
              expectedGeneration: readExecutionWorkspaceLifecycleGeneration(
                workspace.metadata as Record<string, unknown> | null,
              ),
              ...(sourceLive ? { requireNonTerminalSourceIssueId: workspace.sourceIssueId! } : {}),
            });
          }
          const idleMs = opts.gitRestorePoints?.idleMs;
          const pendingExpiration = opts.gitCacheExpirationEnabled && workspace.providerType !== "plugin" && !remoteWorkspace && hasPendingGitExpiration(workspace);
          if (pendingExpiration || (sourceIssue && idleMs && !reopenPending && opts.gitCacheExpirationEnabled && workspace.providerType !== "plugin" && !remoteWorkspace
            && !isClosedExecutionWorkspaceStatus(workspace.status)
            && workspace.mode === "isolated_workspace" && workspace.strategyType === "git_worktree")) {
            const lastActivityAt = pendingExpiration ? null : await gitWorkspaceLastActivityAt(db, workspace);
            const idleDueAt = pendingExpiration ? now().getTime() : (lastActivityAt?.getTime() ?? 0) + idleMs!;
            if (idleDueAt <= now().getTime()) {
              const expiration = await expireReconstructableGitWorkspace(db, workspace, {
                dryRun: dryRun || (opts.gitCacheExpirationDryRun ?? false), expireBase: opts.gitBaseExpirationEnabled ?? false,
                now: now(), signal, beforeDelete: opts.beforeTerminalWorkspaceCleanup,
                idleCutoff: idleMs ? new Date(now().getTime() - idleMs) : undefined,
                restorePoint: opts.gitRestorePoints ? { storage: opts.gitRestorePoints.storage, notBefore: new Date(idleDueAt),
                  keyDurable: opts.gitRestorePoints.keyDurable } : undefined,
              });
              if (expiration.candidate) result.eligible += 1;
              if (expiration.expired) result.archived += 1;
              const [after] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
              if (!expiration.expired || (after && hasPendingGitExpiration(after))) {
                terminalWorkspaceDeadlines.set(workspace.id, now().getTime() + 60 * 60 * 1000);
              }
              logger.info({ event: "execution_workspace.git_cache_expiration", executionWorkspaceId: workspace.id,
                companyId: workspace.companyId, dryRun: dryRun || (opts.gitCacheExpirationDryRun ?? false), idle: true, ...expiration },
              "Git workspace cache expiration inspected");
              continue;
            }
            terminalWorkspaceDeadlines.set(workspace.id, idleDueAt);
          }
          keep(workspace, nonTerminalReason, "skippedNonTerminalTree");
          continue;
        }
        const expirationTerminalAt = Math.max(...expirationTree.map(issue => issueTerminalTimestamp(issue)!.getTime()));
        const latestTerminalAt = treeOpen ? expirationTerminalAt : Math.max(...issueTree.map(issue => issueTerminalTimestamp(issue)!.getTime()));
        if (opts.taskDirectoryRetention && !treeOpen && !reopenPending && !isClosedExecutionWorkspaceStatus(workspace.status)
          && mayBeIsolatedTaskDirectoryWorkspace(workspace) && await isIsolatedTaskDirectoryWorkspace(workspace)) {
          const dueAt = latestTerminalAt + opts.taskDirectoryRetention.terminalDelayMs;
          if (dueAt > now().getTime()) {
            terminalWorkspaceDeadlines.set(workspace.id, dueAt);
            keep(workspace, "inside the task directory retention delay", "skippedCooldown");
          } else await expireTaskDirectory(workspace, new Date(dueAt));
          continue;
        }
        // Compaction runs once per terminal cycle, after its own delay and
        // before the archive cooldown, so a workspace the reaper cannot archive
        // yet (or ever) stops holding regenerable files.
        const compactionPending = workspaceCompactionDelayMs !== null
          && !treeOpen
          && !isClosedExecutionWorkspaceStatus(workspace.status)
          && !reopenPending
          && compactedTerminalAt.get(workspace.id) !== latestTerminalAt;
        const compactionDueAt = latestTerminalAt + (workspaceCompactionDelayMs ?? 0);
        const archiveDueAt = latestTerminalAt + workspaceReaperCooldownMs;
        terminalWorkspaceDeadlines.set(workspace.id, reopenPending ? now().getTime()
          : compactionPending ? Math.min(compactionDueAt, archiveDueAt) : archiveDueAt);
        if (compactionPending && !dryRun && options.compact !== false && compactionDueAt <= now().getTime()) {
          try {
            const outcome = await compactTerminalWorkspace(workspace, signal);
            if (outcome === "compacted") result.compacted += 1;
            if (outcome !== "busy") {
              if (compactedTerminalAt.size >= 4096) compactedTerminalAt.delete(compactedTerminalAt.keys().next().value!);
              compactedTerminalAt.set(workspace.id, latestTerminalAt);
              terminalWorkspaceDeadlines.set(workspace.id, archiveDueAt);
            }
          } catch (error) {
            if (signal?.aborted) throw error;
            result.compactionFailed += 1;
            logger.warn(
              { err: error, executionWorkspaceId: workspace.id, sourceIssueId: workspace.sourceIssueId },
              "terminal workspace compaction failed; a later sweep retries",
            );
          }
        }
        if (gitExpirationCandidate) {
          const expiration = await expireReconstructableGitWorkspace(db, workspace, {
            dryRun: dryRun || (opts.gitCacheExpirationDryRun ?? false), expireBase: opts.gitBaseExpirationEnabled ?? false,
            now: now(), signal, beforeDelete: opts.beforeTerminalWorkspaceCleanup,
            restorePoint: opts.gitRestorePoints ? {
              storage: opts.gitRestorePoints.storage,
              notBefore: new Date(expirationTerminalAt + opts.gitRestorePoints.terminalDelayMs),
              keyDurable: opts.gitRestorePoints.keyDurable,
            } : undefined,
          });
          const expirationDueAt = now().getTime() + 60 * 60 * 1000;
          terminalWorkspaceDeadlines.set(workspace.id,
            compactionPending && compactedTerminalAt.get(workspace.id) !== latestTerminalAt
              ? Math.min(expirationDueAt, compactionDueAt) : expirationDueAt);
          if (expiration.candidate) result.eligible += 1;
          if (expiration.expired) result.archived += 1;
          logger.info({ event: "execution_workspace.git_cache_expiration", executionWorkspaceId: workspace.id,
            companyId: workspace.companyId, dryRun: dryRun || (opts.gitCacheExpirationDryRun ?? false), ...expiration },
          "Git workspace cache expiration inspected");
          continue;
        }
        const executionWorkspace = toExecutionWorkspace(workspace);
        const isOpenRow = workspace.status === "active" || workspace.status === "idle" || workspace.status === "in_review";
        // Remote workspaces keep upstream's delivery gate: their files live off
        // this host, and a closed remote row's cleanup destroys its allocation,
        // so they never take the record-only archive paths below.
        const sharedSession = isOpenRow && workspace.mode === "shared_workspace" && !remoteWorkspace;
        // Plugin and remote storage is not a local path; only local cwds are classified.
        const cwdKind = isOpenRow && workspace.providerType !== "plugin" && !remoteWorkspace
          ? await classifyExecutionWorkspaceCwd(readNullableString(workspace.providerRef) ?? readNullableString(workspace.cwd))
          : "git";
        if (cwdKind === "unreadable") {
          keep(workspace, "cwd could not be read", "skippedUndelivered", "skippedGitUnverified");
          continue;
        }
        // A missing or non-git cwd has no repository state to protect. Archive
        // the record without Git readiness or cleanup.
        const archiveWithoutGit = isOpenRow && (cwdKind === "not_git" || cwdKind === "missing");
        let git: ExecutionWorkspaceCloseGitReadiness | null = null;
        // The live sweep's inspection can fetch the default branch; the dry run's never does.
        let defaultBranchCheckSkipped = false;
        if (dryRun && !reopenPending && !archiveWithoutGit && !sharedSession) {
          // Merged-delivery rows and stuck spawn-ENOENT retries go through the
          // inherited cleanup, which the dry run never reaches. Decide from
          // recorded state before any readiness or git call. This runs before the
          // cooldown and active-run gates and counts in no skip counter, so the
          // dry skip counters cover previewed rows only and differ from live.
          const recorded = await assessDelivery(workspace, null, issueTree);
          const inheritedCleanup = workspace.status === "cleanup_failed"
            || recorded.deliveryState === "merged_via_pr"
            || recorded.deliveryState === "merged_by_ancestry";
          if (inheritedCleanup && recorded.sourceIssueTerminal && recorded.subtreeTerminal) {
            logDryRun(workspace, "not_previewed", "inherited cleanup path");
            continue;
          }
        }
        if (workspaceReaperCooldownMs > 0 && latestTerminalAt + workspaceReaperCooldownMs > now().getTime()) {
          keep(workspace, "inside the cooldown", "skippedCooldown");
          continue;
        }
        const terminalRetry = readTerminalWorkspaceRetry(workspace.metadata, readExecutionWorkspaceLifecycleGeneration(workspace.metadata));
        if (terminalRetry && Date.parse(terminalRetry.retryAt) > now().getTime()) {
          terminalWorkspaceDeadlines.set(workspace.id, Date.parse(terminalRetry.retryAt));
          result.skippedBackoff += 1;
          continue;
        }
        if (pageActiveRunWorkspaces.has(workspace.id)) {
          if (reopenPending) keep(workspace, "reopen fence held by an active run", "skippedReopened");
          else keep(workspace, "active run", "skippedActiveRun");
          terminalWorkspaceDeadlines.delete(workspace.id);
          continue;
        }
        if (remoteWorkspace && isClosedExecutionWorkspaceStatus(workspace.status)) {
          const generation = readExecutionWorkspaceLifecycleGeneration(workspace.metadata);
          try {
            const cleanup = await cleanupTerminalWorkspace(workspace, null, [], generation);
            if (cleanup.skippedReopened) result.skippedReopened += 1;
            else if (!cleanup.cleaned) result.cleanupFailed += 1;
            else { result.archived += 1; terminalWorkspaceDeadlines.delete(workspace.id); await settleTerminalWorkspaceRetry(workspace); }
          } catch (error) {
            result.cleanupFailed += 1;
            await backOffTerminalWorkspace(workspace, terminalWorkspaceFailure(error));
            await markTerminalCleanupFailedFenced({ workspaceId: workspace.id, capturedGeneration: generation,
              cleanupReason: `${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON} | ${error instanceof Error ? error.message : String(error)}` });
          }
          continue;
        }
        let deliveryCandidate: Awaited<ReturnType<typeof workspaceDeliveryCandidate>> = null;
        let deliveryProof: Extract<GitHubWorkspaceDeliveryResult, { status: "delivered" }> | undefined;
        if (workspace.providerType === "plugin" && !reopenPending
          && !workspace.metadata?.workspaceProviderRemoval && !workspace.metadata?.workspaceProviderRestoration) {
          try {
            if (!(await pluginWorkspaceSupportsMergeAncestry(db, opts.pluginWorkerManager, workspace))) {
              deliveryCandidate = await workspaceDeliveryCandidate(workspace);
              if (!deliveryCandidate) {
                result.skippedUndelivered += 1;
                if (compactionPending && compactedTerminalAt.get(workspace.id) !== latestTerminalAt)
                  terminalWorkspaceDeadlines.set(workspace.id, compactionDueAt);
                else terminalWorkspaceDeadlines.delete(workspace.id);
                continue;
              }
            }
          } catch {
            result.skippedUndelivered += 1;
            continue;
          }
        }
        if (deliveryCandidate && options.allowRemoteDeliveryChecks === false) {
          result.skippedBackoff += 1;
          continue;
        }
        // Each inspection of a provider workspace is a provider operation. Skip
        // it while an earlier inspection kept the workspace and nothing that
        // could change that answer has changed.
        const pendingCompactionAt = compactionPending && compactedTerminalAt.get(workspace.id) !== latestTerminalAt ? compactionDueAt : null;
        const holdGeneration = readExecutionWorkspaceLifecycleGeneration(workspace.metadata);
        const holdFingerprint = workspace.providerType === "plugin" && !reopenPending
          && !workspace.metadata?.workspaceProviderRemoval && !workspace.metadata?.workspaceProviderRestoration
          ? terminalHoldFingerprint(workspace, issueTree, deliveryCandidate) : null;
        const priorHold = holdFingerprint ? readTerminalWorkspaceHold(workspace.metadata, holdGeneration) : null;
        if (priorHold && priorHold.fingerprint === holdFingerprint
          && (priorHold.recheckAt === null || Date.parse(priorHold.recheckAt) > now().getTime())) {
          setTerminalWorkspaceDeadline(workspace.id, priorHold.recheckAt === null ? null : Date.parse(priorHold.recheckAt), pendingCompactionAt);
          result.skippedBackoff += 1;
          continue;
        }
        if (opts.terminalWorkspaceInspectionBackoffMs) {
          const revision = createHash("sha256").update(JSON.stringify([
            workspace.updatedAt, workspace.metadata,
            [...issueTree].sort((a, b) => a.id.localeCompare(b.id)),
          ])).digest("hex");
          const previous = terminalInspections.get(workspace.id);
          if (previous?.revision === revision && (previous.parked || previous.nextAt > now().getTime())) {
            if (previous.parked) {
              if (compactionPending && compactedTerminalAt.get(workspace.id) !== latestTerminalAt)
                terminalWorkspaceDeadlines.set(workspace.id, compactionDueAt);
              else terminalWorkspaceDeadlines.delete(workspace.id);
            }
            result.skippedBackoff += 1;
            logDryRun(workspace, "keep", "inspection backoff");
            continue;
          }
          if (terminalInspections.size >= 256) terminalInspections.delete(terminalInspections.keys().next().value!);
          terminalInspections.set(workspace.id, {
            revision, issueIds: new Set(issueTree.map(issue => issue.id)),
            nextAt: now().getTime() + opts.terminalWorkspaceInspectionBackoffMs,
          });
        }
        if (deliveryCandidate) {
          try {
            const proof = await resolveWorkspaceDelivery({ companyId: workspace.companyId, repoUrl: workspace.repoUrl,
              headSha: deliveryCandidate.headSha, destinationRef: deliveryCandidate.destinationRef, projectSource: deliveryCandidate.projectSource,
              pullRequests: await listDeliveryPullRequestReferences(workspace) });
            if (proof.status !== "delivered" || proof.headSha !== deliveryCandidate.headSha) {
              result.skippedUndelivered += 1;
              if (proof.status === "unknown" && ["unsupported_source_or_destination", "unsupported_destination_ref"].includes(proof.reason)) {
                const inspection = terminalInspections.get(workspace.id);
                if (inspection) inspection.parked = true;
                if (compactionPending && compactedTerminalAt.get(workspace.id) !== latestTerminalAt)
                  terminalWorkspaceDeadlines.set(workspace.id, compactionDueAt);
                else terminalWorkspaceDeadlines.delete(workspace.id);
              }
              continue;
            }
            deliveryProof = proof;
          } catch {
            result.skippedUndelivered += 1;
            continue;
          }
        }
        const recoveryPullRequest = deliveryProof?.evidence.kind === "merged_pr"
          ? { number: deliveryProof.evidence.number, headSha: deliveryProof.headSha } : undefined;
        const expectedDeliveryCandidate = deliveryCandidate;
        const expectedDeliveryProof = deliveryProof;
        const verifyDeliveryBeforeRemove = expectedDeliveryCandidate && expectedDeliveryProof ? async () => {
          const [current] = await db.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.id, workspace.id),
            eq(executionWorkspaces.companyId, workspace.companyId)));
          const currentCandidate = current ? await workspaceDeliveryCandidate(current) : null;
          if (!current || current.repoUrl !== workspace.repoUrl || current.branchName !== workspace.branchName
            || current.providerRef !== workspace.providerRef || currentCandidate?.operationId !== expectedDeliveryCandidate.operationId
            || currentCandidate.headSha !== expectedDeliveryCandidate.headSha || currentCandidate.destinationRef !== expectedDeliveryCandidate.destinationRef
            || currentCandidate.projectSource.projectId !== expectedDeliveryCandidate.projectSource.projectId
            || currentCandidate.projectSource.workspaceId !== expectedDeliveryCandidate.projectSource.workspaceId)
            throw conflict("Workspace changed after delivery was verified");
          const freshProof = await resolveWorkspaceDelivery({ companyId: current.companyId, repoUrl: current.repoUrl,
            headSha: currentCandidate.headSha, destinationRef: currentCandidate.destinationRef, projectSource: currentCandidate.projectSource,
            pullRequests: await listDeliveryPullRequestReferences(current) });
          if (freshProof.status !== "delivered" || freshProof.headSha !== expectedDeliveryProof.headSha
            || freshProof.destinationRef !== expectedDeliveryProof.destinationRef || freshProof.evidence.kind !== expectedDeliveryProof.evidence.kind
            || (recoveryPullRequest && (freshProof.evidence.kind !== "merged_pr" || freshProof.evidence.number !== recoveryPullRequest.number)))
            throw conflict("Workspace delivery could not be confirmed before removal");
        } : undefined;
        if (!archiveWithoutGit && !sharedSession) {
          const workspacePath = readNullableString(workspace.providerRef) ?? readNullableString(workspace.cwd);
          const createdByRuntime = workspace.providerType === "git_worktree"
            ? isRuntimeOwnedGitBranch(workspace.metadata)
            : workspace.metadata?.createdByRuntime === true;
          const readinessKey = workspace.providerType === "plugin" ? `plugin:${workspace.id}:${readExecutionWorkspaceLifecycleGeneration(workspace.metadata)}` : workspacePath
            ? JSON.stringify([workspace.companyId, workspacePath, workspace.baseRef, workspace.branchName, createdByRuntime])
            : `workspace:${workspace.id}`;
          let inspection = readinessByWorkingTree.get(readinessKey);
          if (!inspection) {
            inspection = inspectWorkspace(toExecutionWorkspace(workspace), { readOnly: dryRun }, recoveryPullRequest);
            readinessByWorkingTree.set(readinessKey, inspection);
          }
          const inspected = await inspection;
          const { statusInspectionSucceeded } = inspected;
          git = inspected.git;
          if (!statusInspectionSucceeded) {
            if (remoteWorkspace) terminalWorkspaceDeadlines.delete(workspace.id);
            if ("failure" in inspected) await backOffTerminalWorkspace(workspace, inspected.failure);
            keep(workspace, "git status could not be verified", "skippedUndelivered", "skippedGitUnverified");
            continue;
          }
          defaultBranchCheckSkipped = "defaultBranchCheckSkipped" in inspected && inspected.defaultBranchCheckSkipped === true;
          if (workspace.metadata?.[TERMINAL_WORKSPACE_RETRY_KEY] !== undefined) {
            await settleTerminalWorkspaceRetry(workspace);
            const metadata = { ...workspace.metadata };
            delete metadata[TERMINAL_WORKSPACE_RETRY_KEY];
            workspace = { ...workspace, metadata };
          }
        }
        if (deliveryCandidate && (git?.headSha !== deliveryCandidate.headSha || git.branchName !== deliveryCandidate.branchName
          || (await workspaceDeliveryCandidate(workspace))?.operationId !== deliveryCandidate.operationId)) {
          result.skippedUndelivered += 1;
          continue;
        }
        const assessment = await assessDelivery(workspace, git, issueTree, deliveryProof);
        if (!assessment.sourceIssueTerminal || !assessment.subtreeTerminal) {
          if (reopenPending) {
            // The source issue left the terminal state, so the reopen transition
            // committed. Clear the reopen-pending flag under the lifecycle lock so
            // a later terminal cycle can archive the workspace again. Pass the
            // generation from this snapshot, so the clear skips a newer reopen that
            // raised the generation and installed its own fence after this read.
            await clearReopenPendingConsumptionUnderLock(workspace.id, { sweepOwned: true,
              expectedGeneration: readExecutionWorkspaceLifecycleGeneration(
                workspace.metadata as Record<string, unknown> | null,
              ),
            });
          }
          keep(workspace, "issue tree is not terminal", "skippedNonTerminalTree");
          continue;
        }
        // Record-only archives preserve files, branches and runtime services.
        // Only the explicitly enabled, clean, verified no-PR case can widen this.
        let recordOnlyReason: string | null = null;
        const mergedDelivery = assessment.deliveryState === "merged_via_pr"
          || assessment.deliveryState === "merged_by_ancestry";
        if (archiveWithoutGit) {
          recordOnlyReason = cwdKind === "missing" ? "cwd does not exist" : "cwd is not a git repository";
        } else if (sharedSession) {
          // A shared session is a record of a reused workspace, so it archives
          // without a delivery verdict.
          recordOnlyReason = SHARED_SESSION_RECORD_ARCHIVE_REASON;
        } else if (!mergedDelivery) {
          if (remoteWorkspace) terminalWorkspaceDeadlines.delete(workspace.id);
          if (assessment.hasPullRequestProduct) {
            keep(workspace, "delivery is not recorded as merged", "skippedUndelivered");
            continue;
          }
          // Provider storage archives only on a merged delivery; the no-PR
          // remote check below reads a local worktree.
          if (workspace.providerType === "plugin") {
            keep(workspace, "delivery is not recorded as merged", "skippedUndelivered");
            continue;
          }
          // SUP-14644: the verdict stays recorded-state only. A row with no PR
          // product archives under its own reason when nothing in it is unique.
          if (git?.hasDirtyTrackedFiles) {
            keep(workspace, "tracked modifications", "skippedUndelivered", "skippedTrackedDirty");
            continue;
          }
          if (!git?.repoRoot || !git.workspacePath) {
            keep(workspace, "no git repository root", "skippedUndelivered", "skippedNoRepoRoot");
            continue;
          }
          if (defaultBranchCheckSkipped) {
            // Not counted as a skip: the live outcome differs.
            keep(workspace, "not previewed: the recorded branch is missing. The live sweep first fetches the default branch, which updates remote-tracking refs, their reflog and FETCH_HEAD but no work-tree file, and then archives the row as a record only when no commit is missing from the remote");
            continue;
          }
          const commitsMissing = await countCommitsMissingFromRemote(git.workspacePath);
          if (commitsMissing === null) {
            keep(workspace, "remote check failed", "skippedUndelivered", "skippedRemoteCheckFailed");
            continue;
          }
          if (commitsMissing > 0) {
            keep(workspace, "commits missing from the remote", "skippedUndelivered", "skippedUnpushed");
            continue;
          }
          recordOnlyReason = git.hasUntrackedFiles ? "untracked files" : TERMINAL_CLEAN_NOTHING_UNIQUE_ARCHIVE_REASON;
        } else if (assessment.workspaceDirty) {
          keep(workspace, "worktree has local changes", "skippedUndelivered");
          continue;
        }
        const cleanupReason = recordOnlyReason
          ? `${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON} | ${recordOnlyReason}`
          : ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON;
        // Hold the archive during the cooldown window. The anchor is the most
        // recent terminal timestamp across the issue tree. A person can reopen
        // the work inside this window. A cooldown of 0 disables the check, so the
        // reaper archives the workspace on the same sweep. The archive statement
        // below re-checks the same cutoff under the lifecycle lock, so the loop
        // check and the guarded statement agree.
        const cooldownCutoff = workspaceReaperCooldownMs > 0
          ? new Date(now().getTime() - workspaceReaperCooldownMs)
          : null;
        if (
          cooldownCutoff
          && assessment.cooldownAnchor
          && assessment.cooldownAnchor.getTime() > cooldownCutoff.getTime()
        ) {
          keep(workspace, "inside the cooldown", "skippedCooldown");
          continue;
        }
        if (reopenPending) {
          const pendingSince = readMetadataReopenPendingConsumptionSince(
            workspace.metadata as Record<string, unknown> | null,
          );
          const staleBefore = new Date(now().getTime() - STALE_REOPEN_PENDING_CONSUMPTION_GRACE_MS);
          const stranded =
            pendingSince === null
            || pendingSince.getTime() <= staleBefore.getTime();
          if (!stranded) {
            // A reopen published this workspace as active while the source issue
            // is still terminal, and the consuming request is still in flight. Do
            // not archive it now. The authoritative check is the NOT reopenPending
            // predicate in the archive statement below; this early skip avoids the
            // work when the snapshot already shows the flag.
            keep(workspace, "reopen in flight", "skippedReopened");
            continue;
          }
          // The flag is older than the grace period, but age alone does not prove
          // the consuming request ended. An authorized request can run longer than
          // the grace period. A live consuming run still owns the fence, so keep it
          // and skip. This stops the sweep from clearing the fence of a slow request
          // that a later sweep would then archive and destroy under the request.
          if (await workspaceHasActiveRun(workspace)) {
            keep(workspace, "reopen fence held by an active run", "skippedReopened");
            continue;
          }
          if (dryRun) {
            logDryRun(workspace, "clear_reopen_pending", "reopen-pending flag outlived its grace period");
            continue;
          }
          // The reopen-pending flag outlived its consumption window and no run owns
          // it. The consuming request ended without moving the issue out of the
          // terminal state, or the server exited before it cleared the flag. Clear
          // the stranded flag under the lifecycle lock so a later sweep can reclaim
          // the workspace. Keep the row active, so a retried resume can still reuse
          // the rebuilt worktree. Pass this snapshot's generation and re-confirm
          // staleness against the fresh row under the lock, so a newer reopen that
          // raised the generation or refreshed the timestamp keeps its live fence.
          const cleared = await clearReopenPendingConsumptionUnderLock(workspace.id, { sweepOwned: true,
            expectedGeneration: readExecutionWorkspaceLifecycleGeneration(
              workspace.metadata as Record<string, unknown> | null,
            ),
            requireStaleSinceBefore: staleBefore,
          });
          if (cleared) {
            result.clearedStaleReopenPending += 1;
            logger.info(
              {
                event: "execution_workspace.reopen",
                outcome: "stale_reopen_pending_cleared",
                executionWorkspaceId: workspace.id,
                sourceIssueId: workspace.sourceIssueId,
                pendingSince: pendingSince?.toISOString() ?? null,
              },
              "cleared a stranded reopen-pending flag on a terminal workspace",
            );
          }
          continue;
        }
        if (pageActiveRunWorkspaces.has(workspace.id)) {
          keep(workspace, "active run", "skippedActiveRun");
          terminalWorkspaceDeadlines.delete(workspace.id);
          continue;
        }
        const reclaimEnabled = opts.reclaimCleanWorktrees
          ?? /^(1|true|yes)$/i.test(process.env[WORKSPACE_REAPER_RECLAIM_CLEAN_ENV]?.trim() ?? "");
        const cleanupRecordOnly = reclaimEnabled
          && recordOnlyReason === TERMINAL_CLEAN_NOTHING_UNIQUE_ARCHIVE_REASON
          && !sharedSession
          && cwdKind === "git"
          && await cleanNoPrWorktreeCanBeReclaimed(workspace, !dryRun);
        // SUP-20746: a recorded merged-delivery marker must not bypass the
        // unpushed-commit check. The inherited cleanup destroys the worktree and
        // the branch ref, so before any destructive cleanup require the
        // checked-out commits to exist on a remote. Keep the row when the check
        // fails or commits are missing. Record-only archives change no work
        // tree. A missing worktree has no repo root, so the check skips and the
        // leftover admin entry still prunes through the inherited cleanup.
        if (!assessment.liveMergedPullRequest && !recordOnlyReason && workspace.providerType !== "plugin" && git?.repoRoot && git.workspacePath) {
          const commitsMissing = await countCommitsMissingFromRemote(git.workspacePath);
          if (commitsMissing === null) {
            keep(workspace, "remote check failed", "skippedUndelivered", "skippedRemoteCheckFailed");
            continue;
          }
          if (commitsMissing > 0) {
            keep(workspace, "commits missing from the remote", "skippedUndelivered", "skippedUnpushed");
            continue;
          }
        }
        if (dryRun && !recordOnlyReason) {
          logDryRun(workspace, "not_previewed", "inherited cleanup path");
          continue;
        }
        if (dryRun && cleanupRecordOnly) {
          logDryRun(workspace, "not_previewed", "opt-in clean worktree cleanup requires fresh remote verification");
          continue;
        }
        const [openLink] = await db.select({ id: issues.id }).from(issues).where(and(
          eq(issues.companyId, workspace.companyId),
          eq(issues.executionWorkspaceId, workspace.id),
          sql`${issues.status} NOT IN ('done', 'cancelled')`,
        )).limit(1);
        if (openLink) {
          keep(workspace, "workspace is linked to an open issue", "skippedNonTerminalTree");
          continue;
        }
        if (workspace.providerType === "plugin" && isClosedExecutionWorkspaceStatus(workspace.status)) {
          result.eligible += 1;
          const generation = readExecutionWorkspaceLifecycleGeneration(workspace.metadata);
          try {
            const cleanup = await cleanupTerminalWorkspace(
              workspace,
              assessment.workspaceHeadSha,
              assessment.mergedPullRequestHeadShas,
              generation,
              false,
              recoveryPullRequest,
              verifyDeliveryBeforeRemove,
            );
            if (cleanup.skippedReopened) result.skippedReopened += 1;
            else if (!cleanup.cleaned) result.cleanupFailed += 1;
            else { result.archived += 1; terminalWorkspaceDeadlines.delete(workspace.id); await settleTerminalWorkspaceRetry(workspace); }
          } catch (error) {
            result.cleanupFailed += 1;
            await backOffTerminalWorkspace(workspace, terminalWorkspaceFailure(error));
            await markTerminalCleanupFailedFenced({ workspaceId: workspace.id, capturedGeneration: generation,
              cleanupReason: `${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON} | ${error instanceof Error ? error.message : String(error)}` });
            logger.warn({ err: error, executionWorkspaceId: workspace.id }, "workspace storage cleanup remains pending");
          }
          continue;
        }
        if (workspace.status === "cleanup_failed") {
          if (workspace.cleanupReason === TERMINAL_CLEANUP_WORKTREE_CHANGED_REASON) {
            // The retry filter lets a determinate refusal through until it is
            // escalated. Attempt it only when the checked-out branch differs from
            // the recorded branch (a detached HEAD or a failed read gives null),
            // the one cause that the cleanup gate can accept; the gate checks the
            // branch again. Any other cause stands, and the end-of-sweep
            // escalation surfaces it.
            const checkedOutBranch = git?.repoRoot && git.workspacePath
              ? await readGitStdout(["symbolic-ref", "--quiet", "--short", "HEAD"], git.workspacePath).catch(() => null)
              : undefined;
            if (checkedOutBranch === undefined || checkedOutBranch === workspace.branchName) {
              keep(workspace, "the determinate refusal is not a recorded-branch mismatch");
              continue;
            }
          }
          result.eligible += 1;
          const capturedGeneration = readExecutionWorkspaceLifecycleGeneration(
            workspace.metadata as Record<string, unknown> | null,
          );
          if (recordOnlyReason && !cleanupRecordOnly) {
            if (await markTerminalCleanupArchived({
              workspaceId: workspace.id, capturedGeneration, cleanupReason,
            })) result.archived += 1;
            else result.skippedReopened += 1;
            continue;
          }
          try {
            const cleanup = await cleanupTerminalWorkspace(
              workspace,
              assessment.workspaceHeadSha,
              assessment.mergedPullRequestHeadShas,
              capturedGeneration,
              cleanupRecordOnly,
            );
            if (cleanup.skippedReopened) {
              result.skippedReopened += 1;
              continue;
            }
            if (!cleanup.cleaned) {
              result.cleanupFailed += 1;
              await logTerminalCleanupFailure(
                workspace,
                cleanup.warnings.join(" | ") || TERMINAL_CLEANUP_NO_DETAIL_FAILURE,
                capturedGeneration,
              );
              continue;
            }
            const promoted = await markTerminalCleanupArchived({
              workspaceId: workspace.id,
              capturedGeneration,
              cleanupReason: cleanup.warnings.length > 0
                ? [ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON, ...cleanup.warnings].join(" | ")
                : ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON,
            });
            if (!promoted) {
              result.skippedReopened += 1;
              continue;
            }
            await logActivity(db, {
              companyId: workspace.companyId,
              actorType: "system",
              actorId: "workspace_terminality_reaper",
              action: "execution_workspace.issue_terminal_archived",
              entityType: "execution_workspace",
              entityId: workspace.id,
              details: {
                sourceIssueId: workspace.sourceIssueId,
                deliveryState: assessment.deliveryState,
                cleanupReason: ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON,
                retriedTerminalCleanup: true,
              },
            });
            result.archived += 1;
          } catch (error) {
            result.cleanupFailed += 1;
            const failure = error instanceof Error ? error.message : String(error);
            await markTerminalCleanupFailedFenced({
              workspaceId: workspace.id,
              capturedGeneration,
              cleanupReason: `${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON} | ${failure}`,
            });
            await logTerminalCleanupFailure(workspace, failure, capturedGeneration);
          }
          continue;
        }
        if (dryRun && recordOnlyReason) {
          result.wouldArchive += 1;
          logDryRun(workspace, "archive_record_only", cleanupReason);
          continue;
        }
        result.eligible += 1;
        const closedAt = now();
        // Raise the lifecycle generation on archive. The cleanup below captures
        // this generation and re-checks it before it deletes the worktree, so a
        // reopen that runs in between fences the cleanup off.
        const archivedMetadata = bumpExecutionWorkspaceLifecycleGeneration(
          workspace.metadata as Record<string, unknown> | null,
        );
        // Take the per-workspace lifecycle lock before the archive decision, so a
        // concurrent reopen cannot publish an active row between the predicate
        // checks and the archive write. The archive statement re-checks the
        // status, the terminal predicates, and the reopen-pending flag under the
        // lock, so it never archives a workspace that a reopen just restored.
        const archivePublications: ActivityPublication[] = [];
        const archived = await withExecutionWorkspaceLifecycleLock(db, workspace.id, async (tx) => {
          if (cleanupRecordOnly) {
            await acquireWorkspacePathPublicationLock(tx, true);
            await tx.execute(sql`LOCK TABLE ${executionWorkspaces}, ${issues} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
            if (await terminalCleanupReferenceReason(workspace, tx)) return null;
          }
          const boundIssues = await tx.select({ id: issues.id, status: issues.status }).from(issues).where(and(
            eq(issues.companyId, workspace.companyId),
            eq(issues.executionWorkspaceId, workspace.id),
          )).for("update");
          if (boundIssues.some((issue) => !TERMINAL_ISSUE_STATUSES.has(issue.status))) return null;
          const row = await tx
            .update(executionWorkspaces)
            .set({
              status: "archived",
              closedAt,
              cleanupEligibleAt: workspace.cleanupEligibleAt ?? closedAt,
              cleanupReason,
              metadata: archivedMetadata,
              updatedAt: closedAt,
            })
            .where(and(
              eq(executionWorkspaces.id, workspace.id),
              eq(executionWorkspaces.companyId, workspace.companyId),
              ...(deliveryProof ? workspaceSourceKeys.map(key => sql`${executionWorkspaces[key]} IS NOT DISTINCT FROM ${workspace[key]}`) : []),
              deliveryProof ? sql`${executionWorkspaces.metadata} IS NOT DISTINCT FROM ${JSON.stringify(workspace.metadata)}::jsonb` : undefined,
              inArray(executionWorkspaces.status, ["active", "idle", "in_review"]),
              isNull(executionWorkspaces.closedAt),
              sql<boolean>`(${executionWorkspaces.metadata} ->> ${EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY}) IS DISTINCT FROM 'true'`,
              sql<boolean>`EXISTS (
                SELECT 1
                FROM ${issues} source_issue
                WHERE source_issue.company_id = ${workspace.companyId}
                  AND source_issue.id = ${workspace.sourceIssueId}
                  AND source_issue.status IN ('done', 'cancelled')
              )`,
              sql<boolean>`NOT EXISTS (
                SELECT 1
                FROM ${issues} linked_issue
                JOIN ${heartbeatRuns} live_run
                  ON live_run.id = linked_issue.checkout_run_id
                  OR live_run.id = linked_issue.execution_run_id
                WHERE linked_issue.company_id = ${workspace.companyId}
                  AND (
                    linked_issue.execution_workspace_id = ${workspace.id}
                    OR linked_issue.id = ${workspace.sourceIssueId}
                  )
                  AND live_run.company_id = ${workspace.companyId}
                  AND live_run.status IN ('queued', 'running')
              )`,
              sql<boolean>`NOT EXISTS (
                WITH RECURSIVE issue_tree(id, status) AS (
                  SELECT root.id, root.status
                  FROM ${issues} root
                  WHERE root.company_id = ${workspace.companyId}
                    AND root.id = ${workspace.sourceIssueId}
                  UNION ALL
                  SELECT child.id, child.status
                  FROM ${issues} child
                  JOIN issue_tree parent ON child.parent_id = parent.id
                  WHERE child.company_id = ${workspace.companyId}
                )
                SELECT 1 FROM issue_tree WHERE status NOT IN ('done', 'cancelled')
              )`,
              // Re-check the cooldown under the lifecycle lock. This predicate
              // matches the loop check above: block the archive when any issue in
              // the tree became terminal after the cutoff. The tree walk mirrors
              // the terminal-tree walk above. A null cutoff means the cooldown is
              // disabled, so this predicate drops out of the guard.
              cooldownCutoff
                ? sql<boolean>`NOT EXISTS (
                WITH RECURSIVE cooldown_tree(id, status, completed_at, cancelled_at, updated_at) AS (
                  SELECT root.id, root.status, root.completed_at, root.cancelled_at, root.updated_at
                  FROM ${issues} root
                  WHERE root.company_id = ${workspace.companyId}
                    AND root.id = ${workspace.sourceIssueId}
                  UNION ALL
                  SELECT child.id, child.status, child.completed_at, child.cancelled_at, child.updated_at
                  FROM ${issues} child
                  JOIN cooldown_tree parent ON child.parent_id = parent.id
                  WHERE child.company_id = ${workspace.companyId}
                )
                SELECT 1 FROM cooldown_tree
                WHERE COALESCE(
                  CASE
                    WHEN status = 'done' THEN completed_at
                    WHEN status = 'cancelled' THEN cancelled_at
                  END,
                  updated_at
                ) > ${cooldownCutoff.toISOString()}::timestamptz
              )`
                : undefined,
            ))
            .returning()
            .then((rows) => rows[0] ?? null);
          // Detach record-only issues before any cleanup. A closed row left on
          // them breaks dispatch (SUP-17621).
          if (row && recordOnlyReason) {
            await detachIssuesFromClosedExecutionWorkspace(tx as unknown as Db, {
              companyId: row.companyId,
              executionWorkspaceId: row.id,
              cleanupReason: recordOnlyReason,
              cause: "terminal_cleanup",
              archivedAt: row.closedAt,
              postCommitPublications: archivePublications,
            });
          }
          return row;
        }).catch((error: unknown) => {
          let cause = error;
          for (let depth = 0; depth < 8 && cause && typeof cause === "object"; depth += 1) {
            if ("code" in cause && (cause.code === "55P03" || cause.code === "40P01")) return null;
            cause = "cause" in cause ? cause.cause : null;
          }
          throw error;
        });
        if (!archived) {
          result.skippedRace += 1;
          continue;
        }
        for (const publication of archivePublications) publishActivity(publication);
        terminalWorkspaceDeadlines.delete(workspace.id);

        await logActivity(db, {
          companyId: archived.companyId,
          actorType: "system",
          actorId: "workspace_terminality_reaper",
          action: "execution_workspace.issue_terminal_archived",
          entityType: "execution_workspace",
          entityId: archived.id,
          details: {
            sourceIssueId: archived.sourceIssueId,
            deliveryState: assessment.deliveryState,
            cleanupEligibleAt: archived.cleanupEligibleAt?.toISOString() ?? null,
            cleanupReason,
          },
        });
        if (recordOnlyReason && !cleanupRecordOnly) {
          if (await summaryNonGitReclaimAllowed(archived, db)) {
            try {
              const cleanup = await reclaimArchivedSummaryWorkspace(archived);
              if (cleanup.skippedReopened) {
                result.skippedReopened += 1;
                continue;
              }
              if (!cleanup.cleaned) {
                result.cleanupFailed += 1;
                continue;
              }
            } catch {
              result.cleanupFailed += 1;
              continue;
            }
          }
          result.archived += 1;
          continue;
        }

        const capturedGeneration = readExecutionWorkspaceLifecycleGeneration(
          archived.metadata as Record<string, unknown> | null,
        );
        try {
          const cleanup = await cleanupTerminalWorkspace(
            archived,
            assessment.workspaceHeadSha,
            assessment.mergedPullRequestHeadShas,
            capturedGeneration,
            cleanupRecordOnly,
            recoveryPullRequest,
            verifyDeliveryBeforeRemove,
          );
          if (cleanup.skippedReopened) result.skippedReopened += 1;
          else if (cleanup.cleaned) { result.archived += 1; await settleTerminalWorkspaceRetry(archived); }
          else {
            result.cleanupFailed += 1;
            await logTerminalCleanupFailure(
              archived,
              cleanup.warnings.join(" | ") || TERMINAL_CLEANUP_NO_DETAIL_FAILURE,
              capturedGeneration,
            );
          }
        } catch (error) {
          result.cleanupFailed += 1;
          if (archived.providerType === "plugin" || remoteWorkspace) await backOffTerminalWorkspace(archived, terminalWorkspaceFailure(error));
          const failure = error instanceof Error ? error.message : String(error);
          // Mark cleanup_failed only while the row is still closed at the
          // generation this sweep captured. A reopen that raced after the failure
          // raises the generation and restores the row; a later archive keeps the
          // higher generation. The fenced write then skips, so stale
          // cleanup-failure state never lands on a newer archive lifecycle.
          await markTerminalCleanupFailedFenced({
            workspaceId: archived.id,
            capturedGeneration,
            cleanupReason: `${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON} | ${failure}`,
          });
          await logTerminalCleanupFailure(archived, failure, capturedGeneration);
        }
      }
      if (dryRun) {
        logger.info(result, "terminal issue workspace reaper dry run summary");
        return result;
      }
      // Surface stranded rows, including rows stranded before this sweep or
      // before this code shipped. Read-only with respect to workspace state; a
      // failed escalation is retried on a later sweep.
      try {
        result.escalated = (await escalateStrandedTerminalCleanups()).escalated;
      } catch (err) {
        logger.warn({ err }, "terminal workspace cleanup escalation pass failed; a later sweep retries it");
      }
      return result;
      } catch (error) {
        if (!options.targets) {
          terminalSweepCursor = previousCursor;
          terminalSweepBoundary = previousBoundary;
          terminalSweepRescanRequested = true;
        }
        throw error;
      } finally {
        terminalSweepInProgress = false;
      }
    },

    escalateStrandedTerminalCleanups,

    hasTerminalWorkspaceSweepContinuation: () => terminalSweepCursor !== null || terminalSweepRescanRequested,

    terminalWorkspaceWorkSettled: (hints?: ReadonlySet<string>, options: { targeted?: boolean } = {}) => {
      if ((terminalSweepInProgress || terminalSweepCursor !== null) && !options.targeted) {
        terminalSweepRescanRequested = true;
      }
      pullRequestStateCache.clear();
      if (opts.taskDirectoryRetention) {
        if (!hints) taskDirectoryRowSkips.clear();
        for (const hint of hints ?? []) {
          if (!hint.startsWith("workspace:") && !hint.startsWith("issue:")) continue;
          if (taskDirectoryHints.size < TASK_DIRECTORY_TRACKED_LIMIT) taskDirectoryHints.add(hint);
          else taskDirectoryWalkDueAt = Math.min(taskDirectoryWalkDueAt, now().getTime());
          taskDirectoryDeadlines.set("hints", now().getTime());
          if (hint.startsWith("workspace:")) taskDirectoryRowSkips.delete(hint.slice("workspace:".length));
          else for (const [id, skip] of taskDirectoryRowSkips) if (`issue:${skip.issueId}` === hint) taskDirectoryRowSkips.delete(id);
        }
      }
      // A provider refresh (activation, upgrade, capability change, company
      // re-enablement) can change how any plugin workspace inspects, and holds
      // apply only to plugin workspaces, so it ends every hold.
      const resetAt = now().getTime();
      if (!hints || hints.has(TERMINAL_WORKSPACE_PLUGIN_HINT)) terminalHoldResetAllAt = resetAt;
      for (const hint of hints ?? []) {
        if (!hint.startsWith("workspace:") && !hint.startsWith("issue:")) continue;
        if (terminalHoldResets.size >= TERMINAL_HOLD_RESET_LIMIT) {
          terminalHoldResets.clear();
          terminalHoldResetAllAt = resetAt;
          break;
        }
        terminalHoldResets.set(hint, resetAt);
      }
      if (!hints) { terminalInspections.clear(); return; }
      for (const [id, inspection] of terminalInspections) {
        if (hints.has(`workspace:${id}`) || [...inspection.issueIds].some(issueId => hints.has(`issue:${issueId}`))) {
          terminalInspections.delete(id);
        }
      }
    },

    listPluginTerminalWorkspaceIds: async () => {
      const rows = await db.select({ id: executionWorkspaces.id }).from(executionWorkspaces).where(and(
        eq(executionWorkspaces.providerType, "plugin"),
        sql<boolean>`${executionWorkspaces.sourceIssueId} IS NOT NULL`,
        or(and(inArray(executionWorkspaces.status, ["active", "idle", "in_review"]), isNull(executionWorkspaces.closedAt)),
          and(inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
            sql`(${executionWorkspaces.metadata}->>'workspaceProviderRemoved') IS DISTINCT FROM 'true'`)),
      ));
      return rows.map(row => row.id);
    },

    takeDueTerminalWorkspaceTargets: (): { workspaceIds: string[]; rotation: boolean } => {
      const at = now().getTime();
      const due = (deadlines: Map<string, number>) => [...deadlines].filter(([, deadline]) => deadline <= at).map(([id]) => id);
      const workspaceKey = (key: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key);
      const migrations = [...due(isolatedRehomeDeadlines), ...due(nestedCloneMigrationDeadlines)];
      const rotation = due(taskDirectoryDeadlines).length > 0 || migrations.some(key => !workspaceKey(key));
      return { workspaceIds: [...new Set([...due(terminalWorkspaceDeadlines), ...migrations.filter(workspaceKey)])], rotation };
    },

    nextTerminalWorkspaceSweepAt: async () => {
      if (terminalWorkspaceDeadlines.size === 0 && isolatedRehomeDeadlines.size === 0 && nestedCloneMigrationDeadlines.size === 0
        && taskDirectoryDeadlines.size === 0) return null;
      const next = [...terminalWorkspaceDeadlines.values(), ...isolatedRehomeDeadlines.values(), ...nestedCloneMigrationDeadlines.values(),
        ...taskDirectoryDeadlines.values()].reduce((earliest, deadline) => Math.min(earliest, deadline), Infinity);
      const nowMs = now().getTime();
      if (next <= nowMs && opts.terminalWorkspaceInspectionBackoffMs) {
        return Math.min(nowMs + opts.terminalWorkspaceInspectionBackoffMs,
          ...[...terminalInspections.values()].filter(inspection => inspection.nextAt > nowMs).map(inspection => inspection.nextAt));
      }
      return next;
    },

    create: async (data: typeof executionWorkspaces.$inferInsert) => {
      // The path-exclusivity check is a read; the insert that follows is a write.
      // Without serialization two concurrent allocations both pass the read and
      // both insert — the exact "two active rows over one directory" shape this
      // guard exists to prevent. AC5 forbids a migration (so no partial unique
      // index), so the check and its insert share one transaction behind an
      // advisory lock keyed on the contended path.
      const pathGuardKey =
        data.strategyType === "git_worktree" && data.projectWorkspaceId && data.cwd
          ? `execution-workspace:path:${data.companyId}:${data.projectWorkspaceId}:${data.cwd}`
          : null;
      const row = await measureRunTransaction(db, "workspace", async tx => {
        const waitedForCleanup = await acquireWorkspacePathPublicationLock(tx);
        if (waitedForCleanup) {
          await revalidateWorkspacePathAfterCleanup({
            cwd: data.cwd ?? null, providerRef: data.providerRef ?? null, providerType: data.providerType ?? "local_fs",
          });
        }
        if (pathGuardKey) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${pathGuardKey}, 0))`);
        }
        await assertNoLiveWorkspaceHoldsAllocatedPath(data, tx as unknown as Db);
        await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, data.id ? `workspace:${data.id}`
          : data.sourceIssueId ? `issue:${data.sourceIssueId}` : undefined));
        return measureRunPhase("workspace.write", () => tx.insert(executionWorkspaces).values(data).returning().then(rows => rows[0] ?? null));
      });
      return row ? toExecutionWorkspace(row) : null;
    },

    update: async (id: string, patch: Partial<typeof executionWorkspaces.$inferInsert>) => {
      const publishesPath = patch.cwd !== undefined || patch.providerRef !== undefined
        || patch.providerType !== undefined
        || (patch.status !== undefined && ["active", "idle", "in_review"].includes(patch.status));
      const revalidatePublishedPath = async (tx: DbTransaction, current: { status: string; cwd: string | null; providerRef: string | null; providerType: string }) => {
        const waitedForCleanup = publishesPath && await acquireWorkspacePathPublicationLock(tx);
        if (waitedForCleanup && ["active", "idle", "in_review"].includes(patch.status ?? current.status)) {
          await revalidateWorkspacePathAfterCleanup({ ...current, ...patch });
        }
      };
      if (patch.metadata === undefined && !workspaceSourceKeys.some(key => patch[key] !== undefined)) {
        const row = await measureRunTransaction(db, "workspace", async tx => {
          const [current] = await tx.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
          if (current) await revalidatePublishedPath(tx, current);
          await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${id}`));
          return measureRunPhase("workspace.write", () => tx.update(executionWorkspaces).set({ ...patch, updatedAt: new Date() })
            .where(eq(executionWorkspaces.id, id)).returning().then(rows => rows[0] ?? null));
        });
        return row ? toExecutionWorkspace(row) : null;
      }
      return measureRunTransaction(db, "workspace", async tx => {
        const [current] = await measureRunPhase("workspace.row_lock", () => tx.select().from(executionWorkspaces).where(
          eq(executionWorkspaces.id, id),
        ).for("no key update"));
        if (!current) return null;
        await revalidatePublishedPath(tx, current);
        const nextPatch = preserveWorkspaceMetadataForPatch(current, patch);
        await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${id}`));
        const [row] = await measureRunPhase("workspace.write", () => tx.update(executionWorkspaces).set({ ...nextPatch, updatedAt: new Date() })
          .where(and(eq(executionWorkspaces.id, id), eq(executionWorkspaces.companyId, current.companyId))).returning());
        return row ? toExecutionWorkspace(row) : null;
      });
    },

    // SUP-15543 (round-1 fix): fail-closed pre-check for an authorized in-place
    // re-provision. Reads the pinned row under the per-workspace lifecycle lock and
    // reports whether the re-provision close will cleanly invalidate it, delegating
    // the status->decision mapping to decideReprovisionProceed. The caller (the issue
    // PATCH route) calls this BEFORE committing the issue update; a `proceed: false`
    // result means the vehicle is in a state the close cannot land on (an in-flight
    // reopen, or a transient/non-live status such as a row still provisioning or
    // closing), so the route must refuse the correction and leave the card
    // untouched. A terminal row, or a missing (dangling) pointer, reports
    // `proceed: true` because clearing/rebinding the pointer is still the safe,
    // meaningful action the operator asked for.
    assessReprovisionClose: async (
      workspaceId: string,
      scope: { companyId: string },
    ): Promise<{
      proceed: boolean;
      reason: "ok" | "already_closed" | "missing" | "reopening" | "not_live";
      status: string | null;
    }> => {
      return db.transaction(async (tx) => {
        await acquireExecutionWorkspaceLifecycleLock(tx, workspaceId);
        const row = await tx
          .select()
          .from(executionWorkspaces)
          .where(
            and(
              eq(executionWorkspaces.id, workspaceId),
              eq(executionWorkspaces.companyId, scope.companyId),
            ),
          )
          .then((rows) => rows[0] ?? null);
        if (!row) {
          return { ...decideReprovisionProceed(null, false), status: null };
        }
        const reopenPending = metadataHasReopenPendingConsumption(
          row.metadata as Record<string, unknown> | null,
        );
        return { ...decideReprovisionProceed(row.status, reopenPending), status: row.status };
      });
    },

    // SUP-15543: mark a card's pinned execution workspace reclaimable as part of an
    // authorized in-place re-provision. The caller (the issue PATCH route) has
    // already cleared the card's executionWorkspaceId pointer in the same
    // transaction; this only flips the abandoned row to a terminal, reclaimable
    // state so the reaper can free the worktree. The write runs under the
    // per-workspace lifecycle lock and is fenced on the lifecycle generation so a
    // concurrent reopen never has its live fence clobbered. A row that is already
    // closed, or in the middle of a reopen, is left untouched (reported via the
    // outcome). Passing `tx` folds the write into the caller's transaction so the
    // pointer clear and the close commit or roll back together; omitting `tx`
    // wraps it in its own transaction.
    //
    // SUP-17621: closing the vehicle must also detach EVERY issue bound to it,
    // not just the card whose PATCH triggered the close. A workspace row can be
    // pointed at by an entire subtree (a child inherits its parent's vehicle
    // under `reuse_existing`), so clearing only the triggering card's pointer
    // left the siblings pinned to an archived row with `reuse_existing` — the
    // exact half-state that throws `inherited_workspace_reuse_unavailable` on
    // dispatch. The detach runs in this same transaction (and under the same
    // lifecycle lock) so the archive and the detach commit or roll back
    // together.
    closePinnedWorkspaceForReprovision: async (
      workspaceId: string,
      scope: {
        companyId: string;
        actor?: Pick<LogActivityInput, "actorType" | "actorId" | "agentId" | "runId" | "agentApiKeyId" | "boardApiKeyId">;
        postCommitPublications?: ActivityPublication[];
      },
      tx?: unknown,
    ): Promise<{
      outcome: "archived" | "already_closed" | "reopening" | "not_live" | "missing";
      workspace: ExecutionWorkspace | null;
    }> => {
      const apply = async (dbOrTx: DbTransaction, postCommitPublications: ActivityPublication[]) => {
        await acquireExecutionWorkspaceLifecycleLock(dbOrTx, workspaceId);
        const fresh = await dbOrTx
          .select()
          .from(executionWorkspaces)
          .where(and(
            eq(executionWorkspaces.id, workspaceId),
            eq(executionWorkspaces.companyId, scope.companyId),
          ))
          .then((rows) => rows[0] ?? null);
        if (!fresh) return { outcome: "missing" as const, workspace: null };
        if (isClosedExecutionWorkspaceStatus(fresh.status)) {
          // Already terminal: the vehicle is gone. Still detach every card bound
          // to it so a dangling pointer (and its unrealizable reuse_existing
          // preference) cannot survive the close (SUP-17621). Idle open siblings
          // are a deliberate abandon; cards with live runs remain bound.
          await detachIssuesFromClosedExecutionWorkspace(dbOrTx as unknown as Db, {
            companyId: scope.companyId,
            executionWorkspaceId: workspaceId,
            detachOpenIssues: true,
            cleanupReason: fresh.cleanupReason,
            cause: "reprovision_close",
            archivedAt: fresh.closedAt,
            actor: scope.actor,
            postCommitPublications,
          });
          return { outcome: "already_closed" as const, workspace: toExecutionWorkspace(fresh) };
        }
        if (metadataHasReopenPendingConsumption(fresh.metadata as Record<string, unknown> | null)) {
          // A reopen is in flight on this row; leave its live fence alone. The
          // card's pointer is already cleared, so the next dispatch provisions a
          // fresh card-owned worktree regardless.
          return { outcome: "reopening" as const, workspace: toExecutionWorkspace(fresh) };
        }
        const metadata = bumpExecutionWorkspaceLifecycleGeneration(
          fresh.metadata as Record<string, unknown> | null,
        );
        const now = new Date();
        const row = await dbOrTx
          .update(executionWorkspaces)
          .set({
            status: "archived",
            closedAt: now,
            cleanupEligibleAt: now,
            cleanupReason: "re-provisioned_by_patch",
            metadata,
            updatedAt: now,
          })
          .where(and(
            eq(executionWorkspaces.id, workspaceId),
            inArray(executionWorkspaces.status, ["active", "idle", "in_review"]),
            sql<boolean>`(${executionWorkspaces.metadata} ->> ${EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY}) IS DISTINCT FROM 'true'`,
          ))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!row) {
          // Lost the race to a concurrent close/reopen. Re-read to report the true
          // state rather than claiming a write that did not land.
          const reread = await dbOrTx
            .select()
            .from(executionWorkspaces)
            .where(eq(executionWorkspaces.id, workspaceId))
            .then((rows) => rows[0] ?? null);
          if (isClosedExecutionWorkspaceStatus(reread?.status)) {
            // A concurrent close won and left the row terminal; detach the cards
            // bound to it exactly as the winning close would have (SUP-17621).
            await detachIssuesFromClosedExecutionWorkspace(dbOrTx as unknown as Db, {
              companyId: scope.companyId,
              executionWorkspaceId: workspaceId,
              detachOpenIssues: true,
              cleanupReason: reread?.cleanupReason,
              cause: "reprovision_close",
              archivedAt: reread?.closedAt,
              actor: scope.actor,
              postCommitPublications,
            });
            return {
              outcome: "already_closed" as const,
              workspace: reread ? toExecutionWorkspace(reread) : null,
            };
          }
          return {
            outcome: "not_live" as const,
            workspace: reread ? toExecutionWorkspace(reread) : null,
          };
        }
        // The vehicle is now terminal. Detach every card still pointing at it —
        // the triggering card's pointer was cleared by the caller, but siblings
        // that inherited this vehicle under `reuse_existing` were not, and a
        // pointer at an archived row is the half-state dispatch refuses
        // (SUP-17621).
        await detachIssuesFromClosedExecutionWorkspace(dbOrTx as unknown as Db, {
          companyId: scope.companyId,
          executionWorkspaceId: workspaceId,
          detachOpenIssues: true,
          cleanupReason: "re-provisioned_by_patch",
          cause: "reprovision_close",
          archivedAt: row.closedAt,
          actor: scope.actor,
          postCommitPublications,
        });
        return { outcome: "archived" as const, workspace: toExecutionWorkspace(row) };
      };
      if (tx) return apply(tx as unknown as DbTransaction, scope.postCommitPublications ?? []);
      const postCommitPublications: ActivityPublication[] = [];
      const result = await db.transaction((innerTx) => apply(innerTx, postCommitPublications));
      for (const publication of postCommitPublications) publishActivity(publication);
      return result;
    },

    // Reopen one closed isolated execution workspace so an authorized issue can
    // use it again. The caller must first authorize the request on the issue.
    reopenClosedIsolatedExecutionWorkspaceForIssue: async (input: {
      workspaceId: string;
      issue: { id: string; companyId: string; projectId: string | null };
      actor: { agentId: string | null; actorType: string; boardApiKeyId?: string | null };
      authorizationActor: AuthorizationActor;
      // When true, the reopen is conditional on the issue still being live at the
      // reopen boundary: the persisted issue status is re-read inside this same
      // advisory-locked transaction, and a terminal card refuses the rebuild
      // (code "issue_not_live") before `active` or the reopen-pending fence is
      // published. The checkout route passes true, because a checkout keeps the
      // card live and a terminal close that lands at the boundary must not leave
      // a rebuilt worktree on a closed card. The comment/update routes omit it:
      // they reopen a workspace precisely so a terminal card can be moved back to
      // live by the route mutation that follows.
      requireLiveIssue?: boolean;
      // Test-only seam at the rebuild boundary. When provided, it is awaited inside
      // the open transaction, after the live-status row-lock read and before the
      // workspace is published. Inert in production (every call site omits it); a
      // regression uses it to hold the reopen open at the boundary so a concurrent
      // terminal close can be observed to block on the issue row lock.
      rebuildBarrier?: () => Promise<void>;
    }): Promise<ReopenClosedIsolatedExecutionWorkspaceResult> => {
      const { issue, actor } = input;
      const [boundSnapshot] = await db.select({ id: issues.id, assigneeAgentId: issues.assigneeAgentId }).from(issues).where(and(
        eq(issues.id, issue.id), eq(issues.companyId, issue.companyId),
        eq(issues.executionWorkspaceId, input.workspaceId),
        await issueReadSqlCondition(db, input.authorizationActor),
      ));
      const authorizedSnapshot = boundSnapshot ? await db.select().from(executionWorkspaces).where(and(
        eq(executionWorkspaces.id, input.workspaceId), eq(executionWorkspaces.companyId, issue.companyId),
        reopenableWorkspaceMode(),
      )).then(rows => rows[0] ?? null) : null;
      const taskAgentId = boundSnapshot?.assigneeAgentId ?? actor.agentId;
      if (!authorizedSnapshot) return { ok: false, code: "not_reopenable", message: "Execution workspace is not reopenable" };
      await assertTaskWorkspaceExecutionAccess(db, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: authorizedSnapshot.id });
      const sourceIssueId = authorizedSnapshot.sourceIssueId;
      const reopen = async (): Promise<ReopenClosedIsolatedExecutionWorkspaceResult> => {
      const freshSnapshot = await db.select().from(executionWorkspaces).where(and(
        eq(executionWorkspaces.id, input.workspaceId), eq(executionWorkspaces.companyId, issue.companyId),
        reopenableWorkspaceMode(),
      )).then(rows => rows[0] ?? null);
      if (!freshSnapshot || freshSnapshot.sourceIssueId !== sourceIssueId) {
        return { ok: false, code: "not_reopenable", message: "Execution workspace source changed during reopen" };
      }
      if (readRemoteWorkspaceAuthority(freshSnapshot.metadata)) {
        return withExecutionWorkspaceLifecycleLock(db, freshSnapshot.id, async tx => {
          const [row] = await tx.select().from(executionWorkspaces).where(and(
            eq(executionWorkspaces.companyId, issue.companyId), eq(executionWorkspaces.id, freshSnapshot.id)));
          if (!row || row.sourceIssueId !== sourceIssueId) return { ok: false, code: "not_reopenable", message: "Workspace source changed" };
          await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: row.id });
          const persistence = await inspectRemoteWorkspacePersistence(tx, row);
          if (!persistence.ready) return { ok: false, code: "rebuild_failed", message: persistence.reason ?? "Saved workspace is unavailable" };
          const generation = readExecutionWorkspaceLifecycleGeneration(row.metadata);
          if (!isClosedExecutionWorkspaceStatus(row.status)) return { ok: true, reopened: false, workspace: toExecutionWorkspace(row), generation };
          const [active] = await tx.update(executionWorkspaces).set({ status: "active", closedAt: null,
            cleanupReason: null, cleanupEligibleAt: null, lastUsedAt: now(), updatedAt: now(),
            metadata: setMetadataReopenPendingConsumption(bumpExecutionWorkspaceLifecycleGeneration(row.metadata), now()),
          }).where(eq(executionWorkspaces.id, row.id)).returning();
          await notifyTerminalWorkspaceWork(tx, `workspace:${row.id}`);
          return { ok: true, reopened: true, workspace: toExecutionWorkspace(active!), generation: generation + 1 };
        });
      }
      const reopenSource = async (): Promise<ReopenClosedIsolatedExecutionWorkspaceResult> => {
      const snapshot = freshSnapshot.providerType === "plugin" ? freshSnapshot : await rehomeExpiredIsolatedRestoration(db, freshSnapshot);
      if (snapshot.providerType === "plugin") {
        return withExecutionWorkspaceLifecycleLock(db, snapshot.id, async tx => {
          const [row] = await tx.select().from(executionWorkspaces).where(and(
            eq(executionWorkspaces.id, snapshot.id), eq(executionWorkspaces.companyId, issue.companyId)));
          if (!row || row.sourceIssueId !== sourceIssueId || row.metadata?.workspaceProviderRetired === true) return { ok: false, code: "not_reopenable", message: "Workspace source changed" };
          await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: row.id });
          const generation = readExecutionWorkspaceLifecycleGeneration(row.metadata);
          if (!isClosedExecutionWorkspaceStatus(row.status)) return { ok: true, reopened: false, workspace: toExecutionWorkspace(row), generation };
          try {
            const restored = await restorePluginWorkspace(db, opts.pluginWorkerManager, row);
            if (restored.kind === "detached") {
              const [boundTask] = await tx.select({
                id: issues.id,
                executionWorkspaceId: issues.executionWorkspaceId,
                workspaceSelection: issues.workspaceSelection,
                workspacePendingSelection: issues.workspacePendingSelection,
                workspaceBindingRevision: issues.workspaceBindingRevision,
              }).from(issues).where(and(
                eq(issues.id, issue.id),
                eq(issues.companyId, issue.companyId),
              )).for("update");
              if (boundTask && boundTask.executionWorkspaceId === row.id) {
                const selection = boundTask.workspaceSelection;
                const pendingSelection = boundTask.workspacePendingSelection;
                await tx.update(issues).set({
                  executionWorkspaceId: null,
                  executionWorkspacePreference: null,
                  ...(selection?.selection.kind === "existing" && selection.selection.workspaceId === row.id
                    ? { workspaceSelection: null }
                    : {}),
                  ...(pendingSelection?.intent.selection.kind === "existing" && pendingSelection.intent.selection.workspaceId === row.id
                    ? { workspacePendingSelection: null }
                    : {}),
                  workspaceBindingRevision: boundTask.workspaceBindingRevision + 1,
                  updatedAt: now(),
                }).where(and(
                  eq(issues.id, issue.id),
                  eq(issues.companyId, issue.companyId),
                  eq(issues.executionWorkspaceId, row.id),
                ));
                await notifyStatusCardIssueChange(tx, issue.companyId);
              }
              const [currentRow] = await tx.select().from(executionWorkspaces).where(and(
                eq(executionWorkspaces.id, row.id), eq(executionWorkspaces.companyId, issue.companyId)));
              return { ok: true, reopened: false, detached: true, workspace: toExecutionWorkspace(currentRow ?? row), generation };
            }
            const nextMetadata = restored.metadata;
            const [active] = await tx.update(executionWorkspaces).set({ status: "active", closedAt: null,
              ...(restored.kind === "restored" ? { providerRef: restored.metadata.workspaceProvider.workspaceRef } : {}),
              cleanupReason: null, cleanupEligibleAt: null, lastUsedAt: now(), updatedAt: now(),
              metadata: setMetadataReopenPendingConsumption(bumpExecutionWorkspaceLifecycleGeneration(nextMetadata), now()),
            }).where(eq(executionWorkspaces.id, row.id)).returning();
            await notifyTerminalWorkspaceWork(tx, `workspace:${row.id}`);
            return { ok: true, reopened: true, workspace: toExecutionWorkspace(active!), generation: generation + 1 };
          } catch (error) {
            logger.warn({ event: "execution_workspace.reopen", outcome: "rebuild_failed", executionWorkspaceId: row.id,
              issueId: issue.id, companyId: issue.companyId, error: error instanceof Error ? error.message : String(error) },
              "plugin execution workspace reopen failed");
            return { ok: false, code: "rebuild_failed", message: "Workspace storage restoration is incomplete; retry reopening" };
          }
        });
      }
      await assertTaskWorkspaceExecutionAccess(db, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: snapshot.id });
      const folder = snapshot.providerRef ?? snapshot.cwd;
      if (folder && await permittedHostFolder(folder, { companyId: issue.companyId, agentId: taskAgentId }) === null) {
        return { ok: true, reopened: false, workspace: toExecutionWorkspace(snapshot),
          generation: readExecutionWorkspaceLifecycleGeneration(snapshot.metadata) };
      }
      let recipe: ReturnType<typeof readGitCacheRestoration> = null;
      const rebuildFailed = (step: WorkspaceReopenFailureStep, error: unknown, restoration = recipe !== null): ReopenClosedIsolatedExecutionWorkspaceResult => {
        const diagnostic = workspaceReopenDiagnostic(step, error);
        logger.warn({ event: "execution_workspace.reopen", outcome: "rebuild_failed", executionWorkspaceId: snapshot.id,
          issueId: issue.id, companyId: issue.companyId, ...diagnostic }, "execution workspace reopen rebuild failed");
        return { ok: false, code: "rebuild_failed", diagnostic, cause: error,
          message: restoration ? new GitCacheRestorationFailure().message : "Failed to rebuild the execution workspace" };
      };
      try { recipe = readGitCacheRestoration(snapshot); }
      catch (error) { return rebuildFailed("recipe", error, true); }
      const freshStart = recipe !== null && isClosedExecutionWorkspaceStatus(snapshot.status) && gitRestorePointExpired(recipe);
      const gitAuth = createIssueGitRemoteAuthProvider(db, snapshot.companyId, issue.id);
      const [
        { ensurePersistedExecutionWorkspaceAvailable },
        { workspaceOperationService },
        { ensureManagedProjectWorkspace },
      ] = await Promise.all([
        import("./workspace-runtime.js"),
        import("./workspace-operations.js"),
        import("./heartbeat.js"),
      ]);
      const [projectWorkspace, projectPolicy] = await Promise.all([
        snapshot.projectWorkspaceId
          ? db
              .select({ cwd: projectWorkspaces.cwd })
              .from(projectWorkspaces)
              .where(and(
                eq(projectWorkspaces.companyId, snapshot.companyId),
                eq(projectWorkspaces.id, snapshot.projectWorkspaceId),
              ))
              .then((rows) => rows[0] ?? null)
          : null,
        db
          .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
          .from(projects)
          .where(and(eq(projects.companyId, snapshot.companyId), snapshot.projectId ? eq(projects.id, snapshot.projectId) : sql`false`))
          .then((rows) => parseProjectExecutionWorkspacePolicy(rows[0]?.executionWorkspacePolicy)),
      ]);
      let resolvedBaseCwd: string | null;
      try {
        if (projectWorkspace?.cwd) await retainCurrentWorkspaceSource(projectWorkspace.cwd);
        if (recipe?.sourcePath) await retainCurrentWorkspaceSource(recipe.sourcePath);
        if (isClosedExecutionWorkspaceStatus(snapshot.status)) {
          const repository = { companyId: snapshot.companyId, repoUrl: snapshot.repoUrl, resolveGitAuth: gitAuth };
          const bases = snapshot.strategyType === "git_worktree" ? [recipe?.sourcePath, projectWorkspace?.cwd] : [];
          for (const cwd of new Set(bases)) if (cwd) await prepareTaskRepository({ ...repository, cwd });
          if (folder) await prepareTaskRepository({ ...repository, cwd: folder, own: await ownTaskRepository(snapshot, folder, [recipe?.sourcePath, projectWorkspace?.cwd], { db, executionWorkspaceId: snapshot.id }) });
        }
        resolvedBaseCwd = recipe && isClosedExecutionWorkspaceStatus(snapshot.status)
          ? await restoreGitCacheBase(snapshot, recipe, gitAuth, undefined, { freshStart })
          : await verifiedRecordedIsolatedRemoteSource(snapshot) ?? projectWorkspace?.cwd ?? null;
      } catch (error) {
        return rebuildFailed("source_verify", error);
      }
      if (isClosedExecutionWorkspaceStatus(snapshot.status) && resolvedBaseCwd == null && snapshot.strategyType === "git_worktree" && snapshot.projectId) {
        try {
          const managedWorkspace = await ensureManagedProjectWorkspace({
            companyId: snapshot.companyId,
            projectId: snapshot.projectId,
            repoUrl: snapshot.repoUrl,
            prepareLocalSource: async (sourceCwd, targetCwd) => {
              const sourceIdentity = await fs.realpath(sourceCwd);
              const targetIdentity = await canonicalRepositoryRoot(targetCwd);
              return async () => {
                if (await fs.realpath(sourceCwd) !== sourceIdentity
                  || await canonicalRepositoryRoot(targetCwd) !== targetIdentity) {
                  throw forbidden("Execution workspace copy identity changed during reopen");
                }
                await assertTaskWorkspaceExecutionAccess(db, input.authorizationActor, issue.companyId, {
                  issueId: issue.id, workspaceId: snapshot.id,
                });
              };
            },
            resolveGitAuth: createIssueGitRemoteAuthProvider(db, snapshot.companyId, issue.id),
          });
          resolvedBaseCwd = managedWorkspace.cwd;
        } catch (error) {
          return rebuildFailed("managed_base", error);
        }
      }
      let copyIdentity: { sourceCwd: string; configuredSourceCwd: string; targetCwd: string } | null = null;
      if (isClosedExecutionWorkspaceStatus(snapshot.status) && snapshot.strategyType === "git_worktree") {
        try {
          if (!resolvedBaseCwd || !(snapshot.providerRef ?? snapshot.cwd)) throw new Error("Missing workspace copy identity");
          const targetCwd = await canonicalRepositoryRoot(snapshot.providerRef ?? snapshot.cwd!);
          if (snapshot.cwd && await canonicalRepositoryRoot(snapshot.cwd) !== targetCwd) {
            throw new Error("Workspace checkout and provider roots disagree");
          }
          const sourceRoot = await readGitStdout(["rev-parse", "--show-toplevel"], resolvedBaseCwd);
          if (!sourceRoot) throw new Error("Missing workspace Git source identity");
          copyIdentity = {
            sourceCwd: await fs.realpath(sourceRoot),
            configuredSourceCwd: await fs.realpath(resolvedBaseCwd), targetCwd,
          };
        } catch (error) {
          return rebuildFailed("copy_identity", error);
        }
      }
      const result = await db.transaction(async (tx): Promise<ReopenClosedIsolatedExecutionWorkspaceResult> => {
        await acquireExecutionWorkspaceLifecycleLock(tx, input.workspaceId);
        await acquireWorkspacePathPublicationLock(tx);
        const [boundTask] = await tx.select().from(issues).where(and(
          eq(issues.id, issue.id), eq(issues.companyId, issue.companyId),
          eq(issues.executionWorkspaceId, input.workspaceId),
          await issueReadSqlCondition(tx, input.authorizationActor),
        ));
        if (!boundTask) return { ok: false, code: "not_reopenable", message: "Execution workspace is not reopenable" };
        const row = await tx
          .select()
          .from(executionWorkspaces)
          .where(and(
            eq(executionWorkspaces.id, input.workspaceId),
            eq(executionWorkspaces.companyId, issue.companyId),
            reopenableWorkspaceMode(),
          ))
          .then((rows) => rows[0] ?? null);
        if (!row) {
          // disclose no workspace detail.
          return { ok: false, code: "not_reopenable", message: "Execution workspace is not reopenable" };
        }
        await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: row.id });
        if (!isClosedExecutionWorkspaceStatus(row.status)) {
          // A concurrent reopen already restored the row. Report success without a
          // second rebuild so the caller continues normally. The other request
          // owns the reopen-pending flag, so return its generation and let the
          // caller skip the consumption guard.
          return {
            ok: true,
            reopened: false,
            workspace: toExecutionWorkspace(row),
            generation: readExecutionWorkspaceLifecycleGeneration(row.metadata as Record<string, unknown> | null),
          };
        }

        // SUP-16162 (redo): a checkout may rebuild a closed isolated workspace only
        // while the persisted checkout state that authorized reopening is still
        // live at the reopen boundary. The route's pre-reopen status read is a
        // separate transaction and cannot reserve the issue's live state, so a
        // terminal close that commits after that read but before the rebuild would
        // otherwise publish `active` + the reopen-pending fence on a card that is
        // now closed. Re-read the persisted issue status inside this same
        // advisory-locked transaction — the very unit that publishes the row — so a
        // terminal (or gone) card refuses the rebuild before any work is done. This
        // is the atomic status/reopen boundary the checkout route relies on.
        if (input.requireLiveIssue) {
          // Row-locking read (FOR SHARE) of the source issue row, held for the
          // remainder of this transaction. The terminal close takes an exclusive row
          // lock on the same issues row before it writes done/cancelled, so the two
          // serialize on that row: a close that wins first commits and this read
          // observes the terminal status; a close that lands after this read blocks
          // until this transaction ends, so the card is live at the boundary. A
          // plain read carries no ordering authority under READ COMMITTED — the
          // share lock is what makes this check an atomic boundary with the close.
          const liveRows = Array.from(
            await tx.execute(
              sql`select ${issues.status} from ${issues} where ${issues.id} = ${issue.id} for share`,
            ),
          );
          const liveIssue = liveRows[0] as { status?: string } | undefined;
          if (!liveIssue?.status || liveIssue.status === "done" || liveIssue.status === "cancelled") {
            logger.warn(
              {
                event: "execution_workspace.reopen",
                outcome: "issue_not_live",
                executionWorkspaceId: row.id,
                issueId: issue.id,
                companyId: row.companyId,
                actorType: actor.actorType,
                actorAgentId: actor.agentId ?? null,
              },
              "execution workspace reopen refused: source issue is not live",
            );
            return { ok: false, code: "issue_not_live", message: "The issue is no longer live" };
          }
        }
        await input.rebuildBarrier?.();
        if (copyIdentity && !["projectId", "projectWorkspaceId", "cwd", "providerRef", "repoUrl", "baseRef", "branchName", "strategyType", "mode", "metadata"]
          .every(key => isDeepStrictEqual(row[key as keyof typeof row], snapshot[key as keyof typeof snapshot]))) {
          return { ok: false, code: "not_reopenable", message: "Execution workspace source changed during reopen" };
        }
        if (copyIdentity && snapshot.projectWorkspaceId) {
          const [currentSource] = await tx.select({ cwd: projectWorkspaces.cwd }).from(projectWorkspaces)
            .where(and(eq(projectWorkspaces.id, snapshot.projectWorkspaceId), eq(projectWorkspaces.companyId, snapshot.companyId)));
          if (!isDeepStrictEqual(currentSource ?? null, projectWorkspace)) {
            return { ok: false, code: "not_reopenable", message: "Execution workspace source changed during reopen" };
          }
        }
        try { await recoverGitCacheExpirationLocks(row); }
        catch (error) { return rebuildFailed("expiration_locks", error, true); }
        const verifyCopyIdentity = copyIdentity ? async (sourceCwd: string, targetCwd: string) => {
          if (await fs.realpath(sourceCwd) !== copyIdentity.sourceCwd
            || await fs.realpath(resolvedBaseCwd!) !== copyIdentity.configuredSourceCwd
            || await canonicalRepositoryRoot(targetCwd) !== copyIdentity.targetCwd) {
            throw forbidden("Execution workspace copy identity changed during reopen");
          }
          await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, {
            issueId: issue.id, workspaceId: row.id,
          });
        } : undefined;

        const config = readExecutionWorkspaceConfig(row.metadata as Record<string, unknown> | null);
        const nextGeneration = readExecutionWorkspaceLifecycleGeneration(
          row.metadata as Record<string, unknown> | null,
        ) + 1;
        const nextMetadata = bumpExecutionWorkspaceLifecycleGeneration(
          row.metadata as Record<string, unknown> | null,
        );
        delete nextMetadata.gitCacheExpiration;
        const rebuildMetadata = { ...(row.metadata as Record<string, unknown> | null ?? {}) };
        if (freshStart) {
          delete rebuildMetadata.gitCacheRestoration;
          delete rebuildMetadata.gitCacheExpiration;
        }
        const freshCheckouts = freshStart && Boolean(row.projectId) && (recipe?.contents?.checkouts.length ?? 0) > 0;
        const prepareFreshProjectRepositories = async (targetCwd: string) => {
          const { prepareProjectRepositoryWorkspaces } = await import("./heartbeat/workspaces.js");
          const repositoryRows = await tx.select().from(projectWorkspaces).where(and(
            eq(projectWorkspaces.companyId, row.companyId), eq(projectWorkspaces.projectId, row.projectId!),
          )).orderBy(asc(projectWorkspaces.createdAt), asc(projectWorkspaces.id));
          await prepareProjectRepositoryWorkspaces({ cwd: targetCwd, anchorRepoUrl: row.repoUrl, workspaces: repositoryRows,
            sharedBase: { companyId: row.companyId, projectId: row.projectId! }, resolveGitAuth: gitAuth,
            prepareLocalSource: async sourceCwd => {
              const sourceIdentity = await fs.realpath(sourceCwd);
              return async () => {
                if (await fs.realpath(sourceCwd) !== sourceIdentity) throw forbidden("Execution workspace copy identity changed during reopen");
                await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: row.id });
              };
            } });
        };
        const recorder = workspaceOperationService(db).createRecorder({
          companyId: row.companyId,
          executionWorkspaceId: row.id,
        });

        // Test-only rebuild-boundary seam: hold the open transaction (and the issue
        // row lock acquired above) here so a concurrent close can be observed to
        // block. No-op in production.
        await input.rebuildBarrier?.();

        // SUP-17623: a failed rebuild must not leave any card pinned to a closed
        // workspace. Release every non-terminal binding on this vehicle in this
        // same transaction — under the lifecycle lock already held here — so the
        // pointer clears and the reopen-failure marker commit or roll back
        // together. `executionWorkspaceId = row.id` is the rebind guard: a card
        // that was re-bound to a different workspace while the rebuild ran no
        // longer points at this vehicle and is left alone. The id is cleared
        // together with the `reuse_existing` preference, the pair that
        // assertReusableExecutionWorkspaceBound 422s at write time; other
        // preferences are kept, since they are mode intents that stay meaningful
        // without an id. Terminal cards keep their pointer: they never dispatch,
        // and the closed vehicle must stay retryable for the next resume. The
        // workspace row itself stays closed and retryable.
        const detachIssueBindingsFromFailedReopen = async () => {
          const detached = await tx
            .update(issues)
            .set({
              executionWorkspaceId: null,
              executionWorkspacePreference: sql`case when ${issues.executionWorkspacePreference} = 'reuse_existing' then null else ${issues.executionWorkspacePreference} end`,
              updatedAt: new Date(),
            })
            .where(and(
              eq(issues.companyId, row.companyId),
              eq(issues.executionWorkspaceId, row.id),
              ne(issues.status, "done"),
              ne(issues.status, "cancelled"),
            ))
            .returning({ id: issues.id });
          logger.info(
            {
              event: "execution_workspace.reopen",
              outcome: "issue_pointers_detached_on_rebuild_failure",
              executionWorkspaceId: row.id,
              issueId: issue.id,
              detachedIssueIds: detached.map((entry) => entry.id),
              companyId: row.companyId,
            },
            "execution workspace reopen: detached issue pointers after failed rebuild",
          );
          return detached.map((entry) => entry.id);
        };

        let rebuildError: string | null = null;
        let rebuildCause: unknown;
        let rebuildDiagnostic: WorkspaceReopenDiagnostic | null = null;
        let taskDirectoryWarning: string | null = null;
        const taskDirectoryState = readTaskDirectoryRetention(row);
        try {
          if (taskDirectoryState) {
            const restored = await restoreIsolatedTaskDirectory({ storage: opts.gitRestorePoints?.storage ?? getStorageService(), workspace: row });
            if (restored.expired) taskDirectoryWarning = TASK_DIRECTORY_RESTORE_POINT_EXPIRED_WARNING;
            logger.info({ event: "execution_workspace.task_directory_restore", executionWorkspaceId: row.id, companyId: row.companyId,
              issueId: issue.id, ...restored }, "Isolated task directory restored for reopen");
          }
          const [assignee, organization, sourceProject] = await Promise.all([
            boundTask.assigneeAgentId ? tx.select({ companyId: agents.companyId, permissions: agents.permissions }).from(agents)
              .where(and(eq(agents.id, boundTask.assigneeAgentId), eq(agents.companyId, row.companyId)))
              .then(rows => rows[0] ?? null) : null,
            boundTask.projectId ? tx.select({ companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy }).from(projects)
              .where(and(eq(projects.id, boundTask.projectId), eq(projects.companyId, row.companyId)))
              .then(rows => rows[0] ?? null) : null,
            row.projectId ? tx.select({ companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy }).from(projects)
              .where(and(eq(projects.id, row.projectId), eq(projects.companyId, row.companyId)))
              .then(rows => rows[0] ?? null) : row.projectWorkspaceId
                ? tx.select({ companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
                  .from(projectWorkspaces).innerJoin(projects, eq(projects.id, projectWorkspaces.projectId))
                  .where(and(eq(projectWorkspaces.id, row.projectWorkspaceId), eq(projectWorkspaces.companyId, row.companyId), eq(projects.companyId, row.companyId)))
                  .then(rows => rows[0] ?? null) : null,
          ]);
          if ((boundTask.assigneeAgentId && !assignee) || (boundTask.projectId && !organization)
            || ((row.projectId || row.projectWorkspaceId) && !sourceProject)) {
            throw forbidden("Execution workspace trust policy is unavailable");
          }
          const trust = resolveCoreTrustPreset({ companyId: row.companyId, agent: assignee, issue: boundTask,
            project: organization, workspaceSourceProject: sourceProject });
          if (trust.kind === "denied") throw forbidden(trust.detail, { code: trust.reason });
          const copyOnlyProvisioning = await workspaceRequiresCopyOnlyProvisioning(tx, {
            companyId: row.companyId, task: boundTask, sourceProjectId: row.projectId,
            sourceWorkspaceId: row.projectWorkspaceId, boundWorkspace: row,
          });
          if (copyOnlyProvisioning) nextMetadata[CONTROLLER_PROVISION_COPY_ONLY] = true;
          const realized = await ensurePersistedExecutionWorkspaceAvailable({
            db: tx as unknown as Db,
            resolveGitAuth: gitAuth,
            persistContentsRestoredAt: async at => {
              const currentRecipe = nextMetadata.gitCacheRestoration;
              const updated = await db.update(executionWorkspaces).set({
                metadata: sql`jsonb_set(${executionWorkspaces.metadata}, '{gitCacheRestoration,contentsRestoredAt}', ${JSON.stringify(at)}::jsonb)`,
              }).where(and(eq(executionWorkspaces.id, row.id), eq(executionWorkspaces.companyId, row.companyId),
                sql`${executionWorkspaces.metadata}->'gitCacheRestoration' = ${JSON.stringify(currentRecipe)}::jsonb`))
                .returning({ id: executionWorkspaces.id });
              if (updated.length !== 1) throw new GitCacheRestorationFailure();
              nextMetadata.gitCacheRestoration = { ...currentRecipe as Record<string, unknown>, contentsRestoredAt: at };
            },
            persistRestorePointAppliedAt: async at => {
              const currentRecipe = nextMetadata.gitCacheRestoration as Record<string, unknown>;
              const appliedRecipe = { ...currentRecipe, restorePoint: { ...currentRecipe.restorePoint as Record<string, unknown>, appliedAt: at } };
              const updated = await db.update(executionWorkspaces).set({
                metadata: sql`jsonb_set(${executionWorkspaces.metadata}, '{gitCacheRestoration}', ${JSON.stringify(appliedRecipe)}::jsonb)`,
              }).where(and(eq(executionWorkspaces.id, row.id), eq(executionWorkspaces.companyId, row.companyId),
                sql`${executionWorkspaces.metadata}->'gitCacheRestoration' = ${JSON.stringify(currentRecipe)}::jsonb`))
                .returning({ id: executionWorkspaces.id });
              if (updated.length !== 1) throw new GitCacheRestorationFailure();
              nextMetadata.gitCacheRestoration = appliedRecipe;
            },
            prepareRestoredLocalSource: async sourceCwd => {
              const sourceIdentity = await fs.realpath(sourceCwd);
              const targetIdentity = await canonicalRepositoryRoot(row.cwd!);
              return async () => {
                if (await fs.realpath(sourceCwd) !== sourceIdentity
                  || await canonicalRepositoryRoot(row.cwd!) !== targetIdentity) {
                  throw forbidden("Execution workspace copy identity changed during reopen");
                }
                await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, {
                  issueId: issue.id, workspaceId: row.id,
                });
              };
            },
            skipHostProvision: trust.kind === "low_trust_review" || copyOnlyProvisioning,
            beforeSourceCopy: verifyCopyIdentity,
            afterSourceCopy: freshCheckouts ? async (sourceCwd: string, targetCwd: string) => {
              await verifyCopyIdentity?.(sourceCwd, targetCwd);
              await prepareFreshProjectRepositories(targetCwd);
            } : verifyCopyIdentity,
            base: {
              baseCwd: resolvedBaseCwd ?? row.cwd ?? "",
              source: "task_session",
              projectId: row.projectId,
              workspaceId: row.projectWorkspaceId,
              repoUrl: row.repoUrl,
              repoRef: row.baseRef,
            },
            workspace: {
              id: row.id,
              mode: row.mode,
              strategyType: row.strategyType,
              cwd: row.cwd,
              providerRef: row.providerRef,
              projectId: row.projectId,
              projectWorkspaceId: row.projectWorkspaceId,
              repoUrl: row.repoUrl,
              baseRef: row.baseRef,
              branchName: row.branchName,
              metadata: freshStart ? rebuildMetadata : row.metadata as Record<string, unknown> | null,
              config: {
                ...config,
                provisionCommand:
                  config?.provisionCommand
                  ?? projectPolicy?.workspaceStrategy?.provisionCommand
                  ?? null,
              },
            },
            issue: row.sourceIssueId
              ? { id: row.sourceIssueId, identifier: null, title: row.name }
              : null,
            taskAgentId,
            agent: {
              id: actor.agentId ?? null,
              name: actor.actorType === "user" ? "User" : "Agent",
              companyId: row.companyId,
            },
            recorder,
          });
          if (!realized) {
            rebuildError = "Execution workspace could not be rebuilt";
            rebuildDiagnostic = workspaceReopenDiagnostic("workspace_rebuild", undefined);
          }
        } catch (error) {
          rebuildError = error instanceof Error ? error.message : String(error);
          rebuildCause = error;
          rebuildDiagnostic = workspaceReopenDiagnostic("workspace_rebuild", error);
        }

        if (rebuildError) {
          // The rebuild failed. Keep the row closed and retryable. Raise the
          // generation so a queued cleanup that captured the old generation does
          // nothing. Clear cleanupEligibleAt so the reaper does not destroy the
          // half-built worktree while a later reopen retries.
          await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${row.id}`));
          await tx
            .update(executionWorkspaces)
            .set({
              cleanupReason: EXECUTION_WORKSPACE_REOPEN_FAILED_REASON,
              cleanupEligibleAt: null,
              metadata: nextMetadata,
              updatedAt: new Date(),
            })
            .where(eq(executionWorkspaces.id, row.id));
          // The server log carries the underlying cause for diagnosis. The audit
          // event and the returned message stay free of repo URLs, host paths,
          // and git output.
          logger.warn(
            {
              event: "execution_workspace.reopen",
              outcome: "rebuild_failed",
              executionWorkspaceId: row.id,
              issueId: issue.id,
              companyId: row.companyId,
              actorType: actor.actorType,
              actorAgentId: actor.agentId ?? null,
              generation: nextGeneration,
              ...rebuildDiagnostic,
              error: rebuildError,
            },
            "execution workspace reopen rebuild failed",
          );
          // Release the cards' claims on the closed vehicle so the failed reopen
          // cannot strand them (SUP-17623).
          const detachedIssueIds = await detachIssueBindingsFromFailedReopen();
          await logActivityInTransaction(tx as unknown as Db, {
            companyId: row.companyId,
            actorType: actor.actorType === "user" ? "user" : "agent",
            boardApiKeyId: actor.boardApiKeyId,
            actorId: actor.agentId ?? "system",
            agentId: actor.actorType === "user" ? null : actor.agentId,
            action: "execution_workspace.reopen_failed",
            entityType: "execution_workspace",
            entityId: row.id,
            details: {
              issueId: issue.id,
              outcome: "rebuild_failed",
              generation: nextGeneration,
              detachedIssueIds,
              ...rebuildDiagnostic,
            },
          });
          return { ok: false, code: "rebuild_failed", cause: rebuildCause, ...(rebuildDiagnostic ? { diagnostic: rebuildDiagnostic } : {}),
            message: recipe ? new GitCacheRestorationFailure().message : "Failed to rebuild the execution workspace" };
        }

        // The rebuild succeeded. Publish the row as active in one write, and clear
        // the closed markers. Set the reopen-pending flag in the same write. The
        // source issue is still terminal at this point, because the route changes
        // the issue out of the terminal state only after this reopen returns. The
        // flag stops the terminal reaper and the archive route from archiving and
        // destroying the rebuilt worktree in that window.
        // Keep the refresh guard after reopening so normal preparation cannot
        // advance the saved checkout to upstream HEAD. Its intact branch may now
        // receive newer task commits; the next expiration records a fresh recipe.
        if (freshStart) delete nextMetadata.gitCacheRestoration;
        else if (recipe) nextMetadata.gitCacheRestoration = { ...nextMetadata.gitCacheRestoration as Record<string, unknown>, restoredAt: now().toISOString() };
        if (taskDirectoryState) {
          delete nextMetadata[TASK_DIRECTORY_RETENTION_KEY];
          await supersedeTaskDirectoryRestorePoint(tx, row);
        }
        const activeMetadata = setMetadataReopenPendingConsumption(nextMetadata, now());
        await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${row.id}`));
        const activeRow = await tx
          .update(executionWorkspaces)
          .set({
            status: "active",
            closedAt: null,
            cleanupReason: null,
            cleanupEligibleAt: null,
            metadata: activeMetadata,
            lastUsedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(executionWorkspaces.id, row.id))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!activeRow) {
          // The publish write found no row: the vehicle is gone (hard-deleted
          // between the rebuild and the publication). The cards must not be left
          // pointing at a row that is no longer active (SUP-17623).
          await detachIssueBindingsFromFailedReopen();
          return rebuildFailed("publish", undefined);
        }
        logger.info(
          {
            event: "execution_workspace.reopen",
            outcome: "reopened",
            executionWorkspaceId: row.id,
            issueId: issue.id,
            companyId: row.companyId,
            actorType: actor.actorType,
            actorAgentId: actor.agentId ?? null,
            generation: nextGeneration,
          },
          "execution workspace reopened",
        );
        await logActivityInTransaction(tx as unknown as Db, {
          companyId: row.companyId,
          actorType: actor.actorType === "user" ? "user" : "agent",
          boardApiKeyId: actor.boardApiKeyId,
          actorId: actor.agentId ?? "system",
          agentId: actor.actorType === "user" ? null : actor.agentId,
          action: "execution_workspace.reopened",
          entityType: "execution_workspace",
          entityId: row.id,
          details: {
            issueId: issue.id,
            outcome: "reopened",
            generation: nextGeneration,
            ...(freshStart ? { restorePointExpired: true, warning: GIT_RESTORE_POINT_EXPIRED_WARNING } : {}),
            ...(taskDirectoryWarning ? { restorePointExpired: true, warning: taskDirectoryWarning } : {}),
          },
        });
        const reopenWarning = freshStart ? GIT_RESTORE_POINT_EXPIRED_WARNING : taskDirectoryWarning;
        if (reopenWarning) {
          const { issueService } = await import("./issues.js");
          await issueService(db).addComment(issue.id, reopenWarning, {}, { authorType: "system" }, tx);
        }
        return { ok: true, reopened: true, workspace: toExecutionWorkspace(activeRow), generation: nextGeneration,
          ...(reopenWarning ? { warning: reopenWarning } : {}) };
      }).catch((error): ReopenClosedIsolatedExecutionWorkspaceResult => {
        logger.warn({ error, executionWorkspaceId: snapshot.id }, "Execution workspace reopen failed");
        return rebuildFailed("transaction", error);
      });
      return result;
      };
      if (freshSnapshot.providerType === "plugin") return reopenSource();
      const projectIds = new Set<string>(), issueIds = new Set<string>();
      if (freshSnapshot.projectId) projectIds.add(freshSnapshot.projectId);
      try {
        for (const cwd of localWorkspaceSourcePaths(freshSnapshot)) {
          const identities = await workspaceSourceIdentities(freshSnapshot.companyId, cwd);
          for (const id of identities.projectIds) projectIds.add(id);
          for (const id of identities.issueIds) issueIds.add(id);
        }
      } catch {
        return { ok: false, code: "rebuild_failed", message: freshSnapshot.metadata?.gitCacheRestoration
          ? new GitCacheRestorationFailure().message : "Failed to rebuild the execution workspace" };
      }
      return withWorkspaceSourceLocks(db, { companyId: freshSnapshot.companyId, projectIds: [...projectIds], issueIds: [...issueIds] }, reopenSource);
      };
      return authorizedSnapshot.sourceIssueId
        ? withIsolatedRepositorySourceLock(db, authorizedSnapshot.companyId, authorizedSnapshot.sourceIssueId, reopen)
        : reopen();
    },

    // Clear the reopen-pending flag after a caller failed to consume a reopened
    // workspace. A reopen publishes the rebuilt worktree as active and sets the
    // flag while the source issue is still terminal. The route then moves the
    // issue out of the terminal state, and the terminal reaper clears the flag
    // once it observes the non-terminal issue. If that move never lands (the
    // route mutation returns null, throws, or leaves the issue terminal), the
    // issue stays terminal and the flag stays set. The terminal reaper and the
    // archive route both skip a reopen-pending row, so the rebuilt worktree leaks
    // and no path can reclaim it. This method clears the flag under the lifecycle
    // lock, so the reaper can archive and reclaim the worktree. It keeps the row
    // active, so a retried resume can still reuse the rebuilt worktree. The
    // method is idempotent: it does nothing when the flag is already clear.
    // Re-stamp the reopen-pending timestamp while a consuming request is still in
    // flight. The consuming route calls this on an interval shorter than the stale
    // grace period, so the terminal reaper never treats the live fence as stranded.
    // The refresh runs only while the flag is still set and the generation still
    // matches `expectedGeneration`, so it never revives a cleared flag and never
    // refreshes a newer reopen's fence. It returns { refreshed } so the caller can
    // stop the interval once the fence is no longer its own.
    refreshReopenPendingConsumption: async (input: {
      workspaceId: string;
      expectedGeneration: number;
    }): Promise<{ refreshed: boolean }> => {
      const refreshed = await refreshReopenPendingConsumptionUnderLock(input.workspaceId, {
        expectedGeneration: input.expectedGeneration,
      });
      return { refreshed };
    },

    clearReopenPendingConsumptionForUnconsumedReopen: async (input: {
      workspaceId: string;
      issue: { id: string; companyId: string };
      actor: { agentId: string | null; actorType: string; boardApiKeyId?: string | null };
      // The generation the reopen published the active row at. It owns the flag.
      // The clear runs only while the current generation still matches, so it never
      // clears a newer reopen's fence.
      expectedGeneration: number;
    }): Promise<{ cleared: boolean }> => {
      const cleared = await clearReopenPendingConsumptionUnderLock(input.workspaceId, {
        expectedGeneration: input.expectedGeneration,
      });
      if (cleared) {
        logger.info(
          {
            event: "execution_workspace.reopen",
            outcome: "unconsumed_reopen_cleared",
            executionWorkspaceId: input.workspaceId,
            issueId: input.issue.id,
            companyId: input.issue.companyId,
            actorType: input.actor.actorType,
            actorAgentId: input.actor.agentId ?? null,
          },
          "execution workspace reopen-pending flag cleared after an unconsumed reopen",
        );
        await logActivity(db, {
          companyId: input.issue.companyId,
          actorType: input.actor.actorType === "user" ? "user" : "agent",
          boardApiKeyId: input.actor.boardApiKeyId,
          actorId: input.actor.agentId ?? "system",
          agentId: input.actor.actorType === "user" ? null : input.actor.agentId,
          action: "execution_workspace.reopen_unconsumed",
          entityType: "execution_workspace",
          entityId: input.workspaceId,
          details: {
            issueId: input.issue.id,
            outcome: "unconsumed_reopen_cleared",
          },
        });
      }
      return { cleared };
    },

    // Archive one workspace under the per-workspace lifecycle lock. The archive
    // route calls this so the transition to archived and the destruction fence
    // both run under the same lock as a reopen. The lock stops a concurrent
    // reopen from publishing an active row between the status re-check and the
    // archive write. The archive runs only while the row is still open (not
    // already archived by a race) and clears the reopen-pending flag.
    //
    // The method refuses to archive a row that carries the reopen-pending flag.
    // A reopen sets that flag when it publishes a rebuilt worktree as active
    // while the source issue is still terminal. The method returns a distinct
    // "reopen_pending" outcome for that row. It does not clear the flag and does
    // not archive. The route maps that outcome to HTTP 409 and returns before any
    // destructive cleanup, so the archive control never removes a rebuilt
    // worktree during the reopen consumption window.
    archiveWorkspaceUnderLifecycleLock: async (input: {
      id: string;
      patch: Partial<typeof executionWorkspaces.$inferInsert>;
      closedAt: Date;
      detach?: {
        companyId: string;
        detachOpenIssues: boolean;
        recoveringIssueId?: string | null;
        cleanupReason?: string | null;
        cause?: string | null;
        archivedAt?: Date | null;
        actor?: Pick<LogActivityInput, "actorType" | "actorId" | "agentId" | "runId" | "agentApiKeyId" | "boardApiKeyId">;
      };
    }): Promise<
      | { outcome: "archived"; workspace: ExecutionWorkspace; capturedGeneration: number }
      | { outcome: "reopen_pending" }
      | null
    > => {
      const [identity] = await db.select({ companyId: executionWorkspaces.companyId }).from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, input.id));
      if (!identity) return null;
      const postCommitPublications: ActivityPublication[] = [];
      const result = await withExecutionWorkspaceLifecycleLock(db, input.id, async (tx) => {
        const fresh = await measureRunPhase("workspace.row_lock", () => tx
          .select()
          .from(executionWorkspaces)
          .where(and(eq(executionWorkspaces.id, input.id), eq(executionWorkspaces.companyId, identity.companyId)))
          .for("no key update")
          .then((rows) => rows[0] ?? null));
        if (!fresh || isClosedExecutionWorkspaceStatus(fresh.status)) {
          // The row is missing or already closed by a concurrent path. Do not
          // archive again.
          return null;
        }
        if (metadataHasReopenPendingConsumption(fresh.metadata as Record<string, unknown> | null)) {
          // A reopen published this row as active while its source issue is still
          // terminal. A caller will consume the rebuilt worktree. Refuse the
          // archive and keep the flag, so the destructive path never removes the
          // rebuilt worktree. The route maps this to HTTP 409.
          return { outcome: "reopen_pending" as const };
        }
        const nextPatch = preserveWorkspaceMetadataForPatch(fresh, input.patch);
        const baseMetadata =
          (nextPatch.metadata as Record<string, unknown> | null | undefined)
          ?? (fresh.metadata as Record<string, unknown> | null);
        const archiveMetadata = clearMetadataReopenPendingConsumption(
          bumpExecutionWorkspaceLifecycleGeneration(baseMetadata),
        );
        await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${input.id}`));
        const archived = await tx
          .update(executionWorkspaces)
          .set({
            ...nextPatch,
            status: "archived",
            closedAt: input.closedAt,
            cleanupReason: null,
            metadata: archiveMetadata,
            updatedAt: new Date(),
          })
          .where(and(
            eq(executionWorkspaces.id, input.id),
            eq(executionWorkspaces.companyId, fresh.companyId),
            // Defense in depth: never archive a reopen-pending row even if the
            // flag appears between the read above and this write. The lifecycle
            // lock already serializes reopen and archive, so this predicate only
            // adds a second, authoritative guard at the write.
            sql<boolean>`(${executionWorkspaces.metadata} ->> ${EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY}) IS DISTINCT FROM 'true'`,
          ))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!archived) return null;
        if (input.detach) {
          await notifyStatusCardIssueChange(tx, input.detach.companyId);
          await detachIssuesFromClosedExecutionWorkspace(tx as unknown as Db, {
            companyId: input.detach.companyId,
            executionWorkspaceId: input.id,
            detachOpenIssues: input.detach.detachOpenIssues,
            recoveringIssueId: input.detach.recoveringIssueId ?? null,
            cleanupReason: input.detach.cleanupReason ?? null,
            cause: input.detach.cause ?? null,
            archivedAt: input.detach.archivedAt ?? input.closedAt,
            actor: input.detach.actor,
            postCommitPublications,
          });
        }
        return {
          outcome: "archived" as const,
          workspace: toExecutionWorkspace(archived),
          capturedGeneration: readExecutionWorkspaceLifecycleGeneration(archiveMetadata),
        };
      });
      for (const publication of postCommitPublications) publishActivity(publication);
      return result;
    },

    // Apply the terminal cleanup outcome to a workspace row through the lifecycle
    // gateway. The archive route calls this after the destruction fence ran, to
    // record cleanup warnings and, when the destroy failed, the cleanup_failed
    // status. A reopen that raced after the fence returned restores the row to an
    // open status and raises the generation. The gateway re-reads the fresh row
    // under the lock and writes only while the row is still closed at
    // `capturedGeneration`. So a stale cleanup patch never overwrites the closedAt,
    // the cleanup reason, or the status of a freshly rebuilt worktree. The method
    // returns the updated row, or null when the guard skipped the write.
    applyClosedWorkspaceCleanupOutcome: async (input: {
      id: string;
      closedAt: Date;
      capturedGeneration: number;
      cleanupReason: string | null;
      markCleanupFailed: boolean;
    }): Promise<ExecutionWorkspace | null> => {
      // A reopen restored the row after the destruction fence returned when the
      // guard fails. The gateway then skips, so the write never overwrites the
      // newly active lifecycle state.
      return fenceLifecycleGenerationWrite<ExecutionWorkspace | null>({
        workspaceId: input.id,
        expectedGeneration: input.capturedGeneration,
        isWriteTarget: (fresh) => isClosedExecutionWorkspaceStatus(fresh.status),
        onSkip: () => null,
        write: async ({ tx }) => {
          const row = await tx
            .update(executionWorkspaces)
            .set({
              closedAt: input.closedAt,
              cleanupReason: input.cleanupReason,
              ...(input.markCleanupFailed ? { status: "cleanup_failed" as const } : {}),
              updatedAt: new Date(),
            })
            .where(eq(executionWorkspaces.id, input.id))
            .returning()
            .then((rows) => rows[0] ?? null);
          return row ? toExecutionWorkspace(row) : null;
        },
      });
    },

    // Read the lifecycle generation of a workspace row. The archive route captures
    // this before it destroys, so it can hand the value to the destruction fence.
    readLifecycleGeneration: async (id: string): Promise<number | null> => {
      const row = await db
        .select({ metadata: executionWorkspaces.metadata })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, id))
        .then((rows) => rows[0] ?? null);
      return row ? readExecutionWorkspaceLifecycleGeneration(row.metadata as Record<string, unknown> | null) : null;
    },

    // Run a destructive workspace cleanup through the lifecycle gateway. The
    // caller passes the generation it captured at archive time. If a reopen raised
    // the generation or restored the row to an open status, the gateway skips the
    // destroy callback, so a cleanup never deletes a worktree that a reopen
    // rebuilt.
    fenceClosedWorkspaceDestruction: async <T>(input: {
      workspaceId: string;
      capturedGeneration: number;
      destroy: () => Promise<T>;
    }): Promise<{ skippedReopened: true } | { skippedReopened: false; result: T }> => {
      return fenceLifecycleGenerationWrite<
        { skippedReopened: true } | { skippedReopened: false; result: T }
      >({
        workspaceId: input.workspaceId,
        expectedGeneration: input.capturedGeneration,
        isWriteTarget: (fresh) => isClosedExecutionWorkspaceStatus(fresh.status),
        skipLog: {
          event: "execution_workspace.cleanup_skipped",
          message: "execution workspace cleanup skipped because it was reopened",
        },
        onSkip: () => ({ skippedReopened: true as const }),
        write: async () => ({ skippedReopened: false as const, result: await input.destroy() }),
      });
    },

    reconcileExecutionWorkspaceBranch: async (
      id: string,
      input: {
        mode: ExecutionWorkspaceBranchReconcileMode;
        reason?: string | null;
        actor: ExecutionWorkspaceBranchReconcileActor;
        alternateRecoveryFingerprints?: string[] | null;
      },
    ): Promise<ExecutionWorkspaceBranchReconcileResult> => {
      const existingRow = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, id))
        .then((rows) => rows[0] ?? null);
      if (!existingRow) throw notFound("Execution workspace not found");
      if (existingRow.providerType === "plugin") throw conflict("Branch repair belongs to the workspace storage plugin");

      const existing = toExecutionWorkspace(existingRow);
      if (!existing.sourceIssueId) {
        throw unprocessable("Execution workspace needs a source issue before Paperclip can audit branch reconciliation");
      }

      const reconcilePath = existing.providerRef ?? existing.cwd;
      if (reconcilePath && (await permittedHostFolder(reconcilePath, { companyId: existing.companyId })) === null) {
        throw unprocessable("This instance keeps workspace jobs inside the managed sandbox.", {
          code: "managed_sandbox_host_command_unavailable",
        });
      }

      const inspection = await inspectExecutionWorkspaceBranchForReconcile(existing);
      // A recorded branch whose ref is confirmed absent (not merely unreadable)
      // has nothing to lose, so adopting the clean checked-out branch is
      // trivially forward-only — provided the adopted branch's own local ref
      // resolves, so a nonexistent branch name is never persisted.
      const recordedBranchAdoptable =
        inspection.fromBranchRefStatus === "missing" &&
        inspection.toBranchRefStatus === "resolved";
      if (
        input.mode === "forward" &&
        inspection.ancestryVerdict !== "ancestor" &&
        !(recordedBranchAdoptable && inspection.cleanliness === "clean")
      ) {
        throw unprocessable(
          "Forward branch reconciliation requires the recorded branch to be an ancestor of the checked-out branch",
          { inspection },
        );
      }

      if (input.mode === "default_branch_rebind") {
        if (inspection.fromSha !== null) {
          throw unprocessable(
            "Default branch rebind requires the recorded branch to be deleted from the repository",
            { inspection },
          );
        }
        if (inspection.cleanliness !== "clean") {
          throw unprocessable(
            "Default branch rebind requires a clean worktree",
            { inspection },
          );
        }
        if (!inspection.actualBranchIsDefaultBranch) {
          throw unprocessable(
            "Default branch rebind requires the worktree to be on the default branch",
            { inspection },
          );
        }
      }

      const reason = readNullableString(input.reason);
      const rescueRef = input.mode === "quarantine_restore"
        ? await (async () => {
            const runtimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(
              db,
              existing.companyId,
              [existingRow],
            );
            assertBranchReconcileRuntimeServicesStopped({
              inspection,
              runtimeServices: (runtimeServicesByWorkspaceId.get(existing.id) ?? []).map(toRuntimeService),
            });
            // The git rescue has to happen before the DB transaction because the
            // transaction may be retried/rolled back, while git side effects cannot.
            // The preflight runtime-service guard above keeps known local services
            // from holding files open during the non-transactional git sequence.
            return quarantineRestoreDirtyWorkspaceBranch({
              db,
              workspace: existing,
              inspection,
              actor: input.actor,
            });
          })()
        : null;
      const now = new Date();
      const allowActiveWorkspace =
        (input.mode === "forward" || input.mode === "default_branch_rebind") &&
        input.actor.actorType === "system" &&
        input.actor.actorId === "workspace_runtime" &&
        Boolean(input.actor.runId);
      return db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        // Runtime-service activation takes this same row lock before spawning
        // local services and persists a `starting` row before releasing it.
        const lockedRow = await tx
          .select()
          .from(executionWorkspaces)
          .where(eq(executionWorkspaces.id, existing.id))
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!lockedRow) throw notFound("Execution workspace not found");

        assertLockedBranchReconcileWorkspaceStillMatchesInspection({
          lockedRow,
          inspectedRow: existingRow,
          inspection,
        });

        if (usesInheritedProjectRuntimeServices(lockedRow)) {
          await tx
            .select({ id: projectWorkspaces.id })
            .from(projectWorkspaces)
            .where(
              and(
                eq(projectWorkspaces.companyId, lockedRow.companyId),
                eq(projectWorkspaces.id, lockedRow.projectWorkspaceId!),
              ),
            )
            .for("update");
        }

        await tx
          .select({ id: workspaceRuntimeServices.id })
          .from(workspaceRuntimeServices)
          .where(
            usesInheritedProjectRuntimeServices(lockedRow)
              ? and(
                  eq(workspaceRuntimeServices.companyId, lockedRow.companyId),
                  or(
                    and(
                      eq(workspaceRuntimeServices.projectWorkspaceId, lockedRow.projectWorkspaceId!),
                      eq(workspaceRuntimeServices.scopeType, "project_workspace"),
                    ),
                    eq(workspaceRuntimeServices.executionWorkspaceId, lockedRow.id),
                  ),
                )
              : and(
                  eq(workspaceRuntimeServices.companyId, lockedRow.companyId),
                  eq(workspaceRuntimeServices.executionWorkspaceId, lockedRow.id),
                ),
          )
          .for("update");

        const lockedRuntimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(
          txDb,
          lockedRow.companyId,
          [lockedRow],
        );
        const lockedRuntimeServices = (lockedRuntimeServicesByWorkspaceId.get(lockedRow.id) ?? []).map(toRuntimeService);
        const lockedWorkspace = toExecutionWorkspace(lockedRow, lockedRuntimeServices);
        if (!lockedWorkspace.sourceIssueId) {
          throw unprocessable("Execution workspace needs a source issue before Paperclip can audit branch reconciliation");
        }

        let updatedRow: ExecutionWorkspaceRow = lockedRow;
        if (input.mode !== "quarantine_restore") {
          assertBranchReconcileWorkspaceIsSafe({
            workspaceStatus: lockedWorkspace.status,
            inspection,
            runtimeServices: lockedRuntimeServices,
            allowActiveWorkspace,
          });
          if (lockedWorkspace.branchName !== inspection.fromBranch) {
            throw unprocessable("Execution workspace branch changed during reconciliation; retry with a fresh inspection", {
              workspaceBranch: lockedWorkspace.branchName,
              inspection,
            });
          }

          const updatePatch: Partial<typeof executionWorkspaces.$inferInsert> = {
            branchName: inspection.toBranch,
            updatedAt: now,
          };
          const restoration = readGitCacheRestoration(lockedRow);
          if (restoration) {
            updatePatch.metadata = {
              ...lockedRow.metadata,
              gitCacheRestoration: { ...restoration, branchName: inspection.toBranch },
            };
          }
          if (lockedWorkspace.name === inspection.fromBranch) {
            updatePatch.name = inspection.toBranch;
          }

          await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${lockedWorkspace.id}`));
          const [branchUpdatedRow] = await tx
            .update(executionWorkspaces)
            .set(updatePatch)
            .where(
              and(
                eq(executionWorkspaces.id, lockedWorkspace.id),
                allowActiveWorkspace
                  ? inArray(executionWorkspaces.status, ["idle", "active"])
                  : eq(executionWorkspaces.status, "idle"),
                eq(executionWorkspaces.branchName, inspection.fromBranch),
                noActiveRuntimeServicesForWorkspaceCondition(lockedRow),
              ),
            )
            .returning();
          if (!branchUpdatedRow) {
            const latestRuntimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(
              txDb,
              lockedRow.companyId,
              [lockedRow],
            );
            const latestRuntimeServices = (latestRuntimeServicesByWorkspaceId.get(lockedRow.id) ?? []).map(toRuntimeService);
            assertBranchReconcileWorkspaceIsSafe({
              workspaceStatus: lockedWorkspace.status,
              inspection,
              runtimeServices: latestRuntimeServices,
              allowActiveWorkspace,
            });
            throw unprocessable("Execution workspace branch reconciliation requires the workspace to stay idle with stopped runtime services during the update", {
              inspection,
            });
          }
          updatedRow = branchUpdatedRow;
        }

        let recoveryAction = await recoveryActionsSvc.resolveActiveForIssue(
          {
            companyId: lockedWorkspace.companyId,
            sourceIssueId: lockedWorkspace.sourceIssueId,
            kind: "workspace_validation",
            cause: WORKSPACE_VALIDATION_RECOVERY_CAUSE,
            fingerprint: inspection.fingerprint,
            status: "resolved",
            outcome: "restored",
            resolutionNote: input.mode === "quarantine_restore" && rescueRef
              ? `Execution workspace dirty worktree quarantined on "${rescueRef.branchName}" and restored recorded branch "${inspection.fromBranch}".`
              : `Execution workspace branch record reconciled from "${inspection.fromBranch}" to "${inspection.toBranch}".`,
          },
          tx,
        );
        if (!recoveryAction) {
          for (const alternateFingerprint of input.alternateRecoveryFingerprints ?? []) {
            if (!alternateFingerprint || alternateFingerprint === inspection.fingerprint) continue;
            recoveryAction = await recoveryActionsSvc.resolveActiveForIssue(
              {
                companyId: existing.companyId,
                sourceIssueId: existing.sourceIssueId!,
                kind: "workspace_validation",
                cause: WORKSPACE_VALIDATION_RECOVERY_CAUSE,
                fingerprint: alternateFingerprint,
                status: "resolved",
                outcome: "restored",
                resolutionNote: input.mode === "quarantine_restore" && rescueRef
                  ? `Execution workspace dirty worktree quarantined on "${rescueRef.branchName}" and restored recorded branch "${inspection.fromBranch}".`
                  : `Execution workspace branch record reconciled from "${inspection.fromBranch}" to "${inspection.toBranch}".`,
              },
              tx,
            );
            if (recoveryAction) break;
          }
        }

        let restoredSourceIssue: ExecutionWorkspaceBranchReconcileResult["restoredSourceIssue"] = null;
        let sourceIssueStatusChanged = false;
        if (input.mode === "quarantine_restore") {
          const [sourceBefore] = await tx
            .select({
              id: issues.id,
              companyId: issues.companyId,
              status: issues.status,
              assigneeAgentId: issues.assigneeAgentId,
              assigneeUserId: issues.assigneeUserId,
              executionPolicy: issues.executionPolicy,
              executionState: issues.executionState,
              monitorNextCheckAt: issues.monitorNextCheckAt,
              monitorWakeRequestedAt: issues.monitorWakeRequestedAt,
              monitorLastTriggeredAt: issues.monitorLastTriggeredAt,
              monitorAttemptCount: issues.monitorAttemptCount,
              monitorNotes: issues.monitorNotes,
              monitorScheduledBy: issues.monitorScheduledBy,
            })
            .from(issues)
            .where(eq(issues.id, lockedWorkspace.sourceIssueId))
            .for("update");
          if (!sourceBefore) throw notFound("Source issue not found");

          const requestedStatus = quarantineRestoreRequestedSourceStatus(sourceBefore);
          const policy = normalizeIssueExecutionPolicy(sourceBefore.executionPolicy ?? null);
          const transition = applyIssueExecutionPolicyTransition({
            issue: sourceBefore,
            policy,
            previousPolicy: policy,
            requestedStatus,
            requestedAssigneePatch: {},
            actor: {
              agentId: input.actor.agentId ?? null,
              userId: input.actor.actorType === "user" ? input.actor.actorId : null,
            },
            commentBody: null,
          });
          const { issueService } = await import("./issues.js");
          const updatedIssue = await issueService(db).update(
            lockedWorkspace.sourceIssueId,
            {
              ...(requestedStatus ? { status: requestedStatus } : {}),
              ...transition.patch,
              ...(transition.workflowControlledAssignment
                ? { workflowControlledAssignment: true }
                : {}),
              actorAgentId: input.actor.agentId ?? null,
              actorUserId: input.actor.actorType === "user" ? input.actor.actorId : null,
              ...(transition.workflowControlledAssignment ? { workflowControlledAssignment: true } : {}),
            },
            tx,
          );
          if (!updatedIssue) throw notFound("Source issue not found");
          restoredSourceIssue = {
            id: updatedIssue.id,
            companyId: updatedIssue.companyId,
            status: updatedIssue.status,
            assigneeAgentId: updatedIssue.assigneeAgentId,
          };
          sourceIssueStatusChanged = sourceBefore.status !== updatedIssue.status;
        }

        // Keep all actor-authored comments on the central attribution path so
        // an agent reconcile records its signed responsible user and policy
        // reason just like comments written through the issue routes.
        const { issueService } = await import("./issues.js");
        const auditComment = await issueService(txDb).addComment(
          lockedWorkspace.sourceIssueId,
          formatBranchReconcileAuditComment({
            mode: input.mode,
            reason,
            workspaceId: existing.id,
            inspection,
            recoveryActionId: recoveryAction?.id ?? null,
            rescueRef,
          }),
          {
            agentId: input.actor.actorType === "agent" ? input.actor.agentId ?? undefined : undefined,
            userId: input.actor.actorType === "user" ? input.actor.actorId : undefined,
            runId: input.actor.runId,
          },
          {
            authorType: input.actor.actorType,
            authorizationReason: "execution_workspace_branch_reconcile",
          },
          tx,
        );

        return {
          workspace: toExecutionWorkspace(updatedRow, lockedRuntimeServices),
          inspection,
          recoveryAction,
          auditCommentId: auditComment?.id ?? null,
          rescueRef,
          restoredSourceIssue,
          sourceIssueStatusChanged,
        };
      });
    },

    clearEnvironmentSelection: async (companyId: string, environmentId: string) => {
      return db.transaction(async (tx) => {
        const rows = await tx
          .select({
            id: executionWorkspaces.id,
            metadata: executionWorkspaces.metadata,
          })
          .from(executionWorkspaces)
          .where(eq(executionWorkspaces.companyId, companyId));

        let cleared = 0;
        const updatedAt = new Date();
        for (const row of rows) {
          const metadata = (row.metadata as Record<string, unknown> | null) ?? null;
          const config = readExecutionWorkspaceConfig(metadata);
          if (config?.environmentId !== environmentId) continue;

          await tx
            .update(executionWorkspaces)
            .set({
              metadata: mergeExecutionWorkspaceConfig(metadata, { environmentId: null }),
              updatedAt,
            })
            .where(eq(executionWorkspaces.id, row.id));
          cleared += 1;
        }

        return cleared;
      });
    },
  };
}

export { toExecutionWorkspace };
