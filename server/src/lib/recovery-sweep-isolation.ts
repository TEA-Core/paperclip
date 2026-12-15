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

function safeRead(value: unknown, key: string): unknown {
  try {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isCanonicalWikiHandoffRefusal(error: unknown): boolean {
  try {
    if (!(error instanceof HttpError)) return false;
    if (safeRead(error, "status") !== 422) return false;
    const details = safeRead(error, "details");
    return (
      details !== null &&
      typeof details === "object" &&
      safeRead(details, "subGuard") === "wiki_handoff" &&
      safeRead(details, "reason") === "wiki_handoff_non_canonical_assignee"
    );
  } catch {
    return false;
  }
}

const loggedRecoverySweepFailures = new Map<string, Set<string>>();

export function resetRecoverySweepLogDedupeForTests(): void {
  loggedRecoverySweepFailures.clear();
}

const ALLOWED_ERROR_CLASSES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
  "HttpError",
  "DrizzleQueryError",
  "PostgresError",
]);

const ALLOWED_DRIVER_CODES = new Set([
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "23505",
]);

function safeErrorClass(err: unknown): string {
  let isError = false;
  try {
    isError = err instanceof Error;
  } catch {
    isError = false;
  }
  if (!isError) return "other";
  const constructor = safeRead(err, "constructor");
  const name = typeof constructor === "function" ? safeRead(constructor, "name") : undefined;
  return typeof name === "string" && ALLOWED_ERROR_CLASSES.has(name) ? name : "other";
}

function safeErrorCode(err: unknown): string {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const code = safeRead(current, "code");
    if (typeof code === "string") {
      if (ALLOWED_DRIVER_CODES.has(code)) return code;
    }
    current = safeRead(current, "cause");
  }
  return "other";
}

export function recoverySweepErrorLogSummary(err: unknown): {
  errorClass: string;
  errorCode: string;
} {
  return {
    errorClass: safeErrorClass(err),
    errorCode: safeErrorCode(err),
  };
}

export function handleRecoverySweepIssueError(
  issue: { id: string; identifier?: string | null },
  sweep: RecoverySweepName,
  err: unknown,
): false {
  let transient = false;
  try {
    transient = isTransientDbConnectionError(err);
  } catch {
    transient = false;
  }
  if (transient) throw err;
  const { errorClass, errorCode } = recoverySweepErrorLogSummary(err);
  const failureKind = `${errorClass}:${errorCode}`;
  const cardKey = `${sweep}:${issue.id}`;
  let kinds = loggedRecoverySweepFailures.get(cardKey);
  if (!kinds) {
    kinds = new Set<string>();
    loggedRecoverySweepFailures.set(cardKey, kinds);
  }
  if (!kinds.has(failureKind)) {
    kinds.add(failureKind);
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
    loggedRecoverySweepFailures.delete(`${sweep}:${issue.id}`);
    return true;
  } catch (err) {
    return handleRecoverySweepIssueError(issue, sweep, err);
  }
}
