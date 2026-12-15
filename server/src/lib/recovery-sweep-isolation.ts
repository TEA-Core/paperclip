import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { isTransientDbConnectionError } from "./db-connection-errors.js";

export const RECOVERY_SWEEP_NAMES = [
  "task_watchdogs.reconcile_task_watchdogs",
  "recovery.host_restart_strand_sweep",
  "recovery.reconcile_unassigned_blocking_issue",
  "recovery.reconcile_stranded_assigned_issues",
  "recovery.sweep_stale_issue_locks",
  "recovery.reconcile_exhausted_recovery_drain",
  "recovery.reconcile_blocked_without_blockers",
  "recovery.reconcile_dispatch_suppression_parks",
  "recovery.reconcile_todo_stranded_cards",
  "recovery.reconcile_stale_recovery_action_wakes",
  "recovery.reconcile_stillborn_assigned_backlog",
  "recovery.reconcile_pending_review_rearm",
  "recovery.ingest_stale_in_review_child_issues",
  "recovery.reconcile_cancelled_only_blocker_dependents",
  "recovery.reconcile_undispatchable_assigned",
  "recovery.completed_run_strand_sweep",
] as const;

export type RecoverySweepName = (typeof RECOVERY_SWEEP_NAMES)[number];

function isCanonicalWikiHandoffRefusal(error: unknown): boolean {
  if (!(error instanceof HttpError) || error.status !== 422) return false;
  const details = error.details;
  return (
    details !== null &&
    typeof details === "object" &&
    "subGuard" in details && details.subGuard === "wiki_handoff" &&
    "reason" in details && details.reason === "wiki_handoff_non_canonical_assignee"
  );
}

const loggedRecoverySweepFailures = new Set<string>();

export function resetRecoverySweepLogDedupeForTests(): void {
  loggedRecoverySweepFailures.clear();
}

function safeErrorCode(err: unknown): string | null {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z0-9_]{1,32}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

export function handleRecoverySweepIssueError(
  issue: { id: string; identifier?: string | null },
  sweep: RecoverySweepName,
  err: unknown,
): false {
  if (isTransientDbConnectionError(err)) throw err;
  const errorClass = err instanceof Error ? err.constructor.name : typeof err;
  const errorCode = safeErrorCode(err);
  const dedupeKey = `${sweep}:${issue.id}:${errorClass}:${errorCode ?? ""}`;
  if (!loggedRecoverySweepFailures.has(dedupeKey)) {
    loggedRecoverySweepFailures.add(dedupeKey);
    logger.error(
      {
        errorClass,
        errorCode,
        issueId: issue.id,
        identifier: issue.identifier ?? null,
        sweep,
        ...(isCanonicalWikiHandoffRefusal(err)
          ? { refusalReason: "wiki_handoff_non_canonical_assignee" }
          : {}),
      },
      "recovery sweep skipped a card after an error; writes made earlier in the same iteration (recovery action, comment, wake) may already have persisted",
    );
  }
  return false;
}

/**
 * Per-card isolation for recovery sweeps: one card whose recovery write is refused or fails must
 * not abort the sweep for every other card. Returns
 * `true` when `run` completed and `false` when the card was skipped for this sweep after an
 * error, so callers can count it. Writes made earlier in the same `run` (recovery action,
 * comment, wake) are not rolled back. A lost database connection is rethrown: that is not a
 * one-card problem, so the caller must handle the sweep-wide failure instead of silently skipping
 * every card.
 */
export async function runRecoverySweepIssue(
  issue: { id: string; identifier?: string | null },
  sweep: RecoverySweepName,
  run: () => Promise<void>,
): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (err) {
    return handleRecoverySweepIssueError(issue, sweep, err);
  }
}
