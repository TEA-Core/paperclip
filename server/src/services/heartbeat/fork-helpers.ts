// TEA-Core fork helpers shared by more than one heartbeat module. Upstream split the
// heartbeat monolith into services/heartbeat/*; these fork-only module-level helpers
// lived at the top of the fork's heartbeat.ts and are read by several of the new
// modules (run-control, run-lifecycle, queue, run-completion, session preparation).
// heartbeat.ts re-exports the ones tests and other services import from it.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";
import { parseObject } from "../../adapters/utils.js";
import { DISPATCH_UNLAUNCHED_ERROR_CODE } from "../heartbeat-stop-metadata.js";
import { isProcessGroupAlive } from "../local-service-supervisor.js";
import { NON_RETRYABLE_PREFLIGHT_FAILURE_CODES } from "../non-retryable-preflight-failure-codes.js";
import { UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES } from "../recovery/service.js";
import {
  terminateRunScratchProcessGroup,
  type RunScratchTerminationOutcome,
} from "../run-scratch.js";
import { HEARTBEAT_RUN_TERMINAL_STATUSES } from "./recovery.js";
import { PRE_ADAPTER_SETUP_FAILURE_CODES } from "./run-lifecycle.js";
import { CONFIGURATION_INCOMPLETE_FAILURE_CODE } from "./run-preparation.js";
import { WORKSPACE_VALIDATION_FAILURE_CODE } from "./workspaces.js";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Guard a single `heartbeat_runs.context_snapshot` write (SUP-15284): a driver-level failure is
 * recorded via `record` and the run continues instead of dying. The snapshot write is
 * diagnostic — losing it must never end the run. Never throws.
 */
export async function runContextSnapshotWriteGuarded<T>(input: {
  writeSite: string;
  runId: string;
  write: () => Promise<T>;
  fallback: T;
  record: (failure: { error: unknown; writeSite: string; runId: string }) => void | Promise<void>;
}): Promise<T> {
  try {
    return await input.write();
  } catch (error) {
    try {
      await input.record({ error, writeSite: input.writeSite, runId: input.runId });
    } catch {
      // Recording must never re-throw into the guarded write path.
    }
    return input.fallback;
  }
}

// SUP-11280: the opencode adapter's database growth guard kills a run whose tool
// output arrives faster than the database can absorb it. The kill is a property
// of the COMMAND the run chose, not of the runtime, so re-dispatching the same
// issue re-runs the same command and trips at the same place. On 2026-08-06 that
// cost two identical 250 MB trips on SUP-11109 within four minutes. Recovery
// blocks instead, with the remediation in the comment.
export const OPENCODE_DB_GROWTH_LIMIT_FAILURE_CODE = "opencode_db_growth_limit";
export const OPENCODE_DB_GROWTH_LIMIT_RECOVERY_CAUSE = "opencode_db_growth_limit";

export function isOpenCodeDatabaseGrowthLimitFailedRun(
  run: Pick<typeof heartbeatRuns.$inferSelect, "errorCode"> | null | undefined,
) {
  return run?.errorCode === OPENCODE_DB_GROWTH_LIMIT_FAILURE_CODE;
}

// Fold 2c / D12 (operator decision 2026-09-15): upstream first-strike. A run that failed
// with a preflight refusal upstream labels non-retryable gets no immediate-recovery run;
// see the note above PRE_ADAPTER_SETUP_FAILURE_CODES (heartbeat/run-lifecycle.ts).
export function isNonRetryablePreflightFailedRun(
  run: Pick<typeof heartbeatRuns.$inferSelect, "errorCode"> | null | undefined,
) {
  return run?.errorCode != null && NON_RETRYABLE_PREFLIGHT_FAILURE_CODES.has(run.errorCode);
}

// SUP-15589: how many consecutive pre-adapter setup failures on one issue are
// tolerated before automatic re-dispatch is refused. See
// countConsecutivePreAdapterSetupFailures for the loop this bounds.
export const PRE_ADAPTER_SETUP_FAILURE_MAX_ATTEMPTS = 3;
const PRE_ADAPTER_SETUP_FAILURE_LOOKBACK = 50;
// Count the run of consecutive pre-adapter setup failures at the newest end of an
// issue's terminal runs.
//
// SUP-15589: an unbounded re-dispatch loop alternates a stale-run handoff
// (`source: "assignment"`, enqueued by enqueueStaleRunHandoffWake) that fails at
// pre-adapter setup with a run cancelled as `issue_assignee_changed`. Neither
// existing guard counts it:
//   - the stale-run hop counter only advances when a handoff run is itself
//     re-cancelled as stale; a handoff run that fails at setup never re-enters that
//     gate, so the counter pins at 1, and
//   - didAutomaticRecoveryFail keys on the failing run's own retryReason, which a
//     stale-run handoff carries none of.
// A replacement dispatch is only produced while the streak is below the bound. A run
// cancelled before the adapter started (for example `issue_assignee_changed`) is not
// a dispatch attempt, so the streak looks through it; a success or a run that
// reached the adapter ends the streak.
function countConsecutivePreAdapterSetupFailures(
  rows: ReadonlyArray<{ status: string; errorCode: string | null }>,
): number {
  let consecutive = 0;
  for (const row of rows) {
    const preAdapterFailure =
      row.errorCode != null && PRE_ADAPTER_SETUP_FAILURE_CODES.has(row.errorCode);
    if (row.status === "succeeded") break;
    if (row.status === "cancelled" && !preAdapterFailure) continue;
    if (preAdapterFailure) {
      consecutive += 1;
      continue;
    }
    break;
  }
  return consecutive;
}

// SUP-15589: read this issue's recent terminal runs and count how many in a row
// failed before the adapter started. Used by both automatic re-dispatch producers
// (the stale-run handoff and the immediate-recovery retry) to refuse a
// replacement once a pre-adapter setup failure keeps repeating.
export async function countPreAdapterSetupFailureStreakForIssue(
  db: Db,
  companyId: string,
  issueId: string,
): Promise<number> {
  const rows = await db
    .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        inArray(heartbeatRuns.status, [...HEARTBEAT_RUN_TERMINAL_STATUSES]),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(PRE_ADAPTER_SETUP_FAILURE_LOOKBACK);
  return countConsecutivePreAdapterSetupFailures(rows);
}

export const EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON = "execution_review_participant_recovery";
export const WORKSPACE_VALIDATION_RECOVERY_CAUSE = "workspace_validation_failed";
export const CONFIGURATION_INCOMPLETE_RECOVERY_CAUSE = "configuration_incomplete";
export const EXECUTION_REVIEW_PARTICIPANT_RECOVERY_CAUSE = "execution_review_participant_recovery";
// A reviewer that runs to completion and comments without deciding is deliberately
// deferring, not dead, so its stage keeps getting re-armed instead of escalating.
// Bound the re-arming anyway: a reviewer that defers forever is its own kind of
// stall, and the recovery owner should hear about it rather than the stage looping.
export const EXECUTION_REVIEW_PARTICIPANT_DEFERRAL_RETRY_LIMIT = 3;
// SUP-16813: the failure codes that mean a run was admitted to `running` but never reached
// the adapter - no child process, no environment lease, no agent turn - so nothing was
// attempted and the participant's one retry was never used. Deliberately NARROWER than
// PRE_ADAPTER_SETUP_FAILURE_CODES: that set also contains `setup_failed`, and a retry that
// launched and then crashed really did consume an attempt (SUP-16646) and must keep
// counting as spent. The SUP-15589 three-strike streak already bounds `setup_failed` on the
// release path. Expressed with the existing code constants, not hand-copied literals.
export const PRE_LAUNCH_ALLOCATION_FAILURE_CODES = new Set<string>([
  DISPATCH_UNLAUNCHED_ERROR_CODE,
  WORKSPACE_VALIDATION_FAILURE_CODE,
  CONFIGURATION_INCOMPLETE_FAILURE_CODE,
]);
// SUP-16813: because a pre-launch allocation retry is not a spent attempt (see the set
// above), a persistently-failing workspace (for example a broken `pnpm install`) would
// otherwise re-dispatch the reviewer on every restore and livelock the card the other way.
// Cap those re-dispatches and block once the cap is spent - the same count-terminal-runs
// shape as EXECUTION_REVIEW_PARTICIPANT_DEFERRAL_RETRY_LIMIT just above.
export const EXECUTION_REVIEW_PARTICIPANT_PRE_LAUNCH_RETRY_LIMIT = 3;

// Append the owning issue's attribution to a human-readable heartbeat-failure
// message so downstream consumers (e.g. the stack-admin gate 3 per-issue rule)
// can attribute the failure to its issue. Stable, greppable shape:
// " (issue: SUP-1234 <uuid>)" when the identifier is known, " (issue: <uuid>)"
// otherwise. Empty string when the run has no owning issue (no fabricated
// attribution).
export function issueAttributionSuffix(issueId: string | null, issueIdentifier: string | null): string {
  if (!issueId) return "";
  return issueIdentifier ? ` (issue: ${issueIdentifier} ${issueId})` : ` (issue: ${issueId})`;
}

// Structured log-record fields carrying the owning issue's attribution. Empty
// object when the run has no owning issue.
export function issueAttributionLogFields(issueId: string | null, issueIdentifier: string | null): Record<string, string> {
  if (!issueId) return {};
  return { issueId, ...(issueIdentifier ? { issueIdentifier } : {}) };
}

export function didAutomaticRecoveryFail(
  latestRun: Pick<typeof heartbeatRuns.$inferSelect, "status" | "contextSnapshot"> | null,
  expectedRetryReason:
    | "assignment_recovery"
    | "issue_continuation_needed"
    | typeof EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
) {
  if (!latestRun) return false;

  const latestContext = parseObject(latestRun.contextSnapshot);
  const latestRetryReason = readNonEmptyString(latestContext.retryReason);
  return (
    latestRetryReason === expectedRetryReason &&
    UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
      latestRun.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
    )
  );
}

export function isExecutionReviewParticipantRecoveryRun(
  run: Pick<typeof heartbeatRuns.$inferSelect, "contextSnapshot"> | null,
) {
  if (!run) return false;
  const context = parseObject(run.contextSnapshot);
  return (
    readNonEmptyString(context.retryReason) ===
    EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON
  );
}

/**
 * SUP-16646: a run reaped with a pre-launch allocation failure code (`dispatch_unlaunched`,
 * `workspace_validation_failed`, `configuration_incomplete`) was admitted to `running` but
 * never registered a child process or an environment lease, so the dispatch never started -
 * nothing was attempted. Callers that treat a terminal retry as a "spent attempt" must
 * exclude this shape, otherwise a pure launch/allocation failure permanently spends the
 * retry it never used. Contrast a launched-and-crashed retry (`setup_failed`,
 * `opencode_exit_1`, ...), which really did consume an attempt and must keep counting.
 *
 * SUP-16813 widened this from `dispatch_unlaunched` alone to the whole
 * PRE_LAUNCH_ALLOCATION_FAILURE_CODES set: SUP-16775 measured a
 * `workspace_validation_failed` recovery retry (the workspace provision command exited 1
 * before any lease) pinning a review stage exactly the way SUP-16646's
 * `dispatch_unlaunched` did. `setup_failed` is deliberately NOT in the set - see the set's
 * declaration for why.
 */
export function isNeverLaunchedDispatchRun(
  run: { errorCode?: string | null } | null | undefined,
): boolean {
  return (
    run?.errorCode != null &&
    PRE_LAUNCH_ALLOCATION_FAILURE_CODES.has(run.errorCode)
  );
}

/**
 * SUP-16646: the review-participant block decision, isolated so the invariant is unit
 * testable at the same boundary production uses. A non-invokable or missing participant
 * always blocks. An attempted recovery always blocks, except the proof-of-life deferral
 * (a succeeded retry that left a comment) re-arms the stage until its retry limit is spent.
 *
 * SUP-16813 adds the pre-launch allocation retry cap: a pre-launch failure is not a spent
 * attempt (see isNeverLaunchedDispatchRun), so it re-dispatches the reviewer. Once that
 * re-dispatch count reaches EXECUTION_REVIEW_PARTICIPANT_PRE_LAUNCH_RETRY_LIMIT the block
 * fires anyway, so a persistently-failing workspace cannot livelock the card the other way.
 */
export function shouldBlockReviewParticipantRecovery(input: {
  recoveryAgentPresent: boolean;
  recoveryAgentInvokable: boolean;
  reviewRecoveryAlreadyAttempted: boolean;
  reviewParticipantDeferred: boolean;
  reviewDeferralRetriesExhausted: boolean;
  reviewPreLaunchRetriesExhausted: boolean;
}): boolean {
  if (!input.recoveryAgentInvokable || !input.recoveryAgentPresent) return true;
  if (input.reviewPreLaunchRetriesExhausted) return true;
  return (
    input.reviewRecoveryAlreadyAttempted &&
    !(input.reviewParticipantDeferred && !input.reviewDeferralRetriesExhausted)
  );
}

/**
 * SUP-16646: a review-participant recovery retry counts as a spent attempt unless it was
 * reaped a pre-launch allocation failure code (`dispatch_unlaunched`,
 * `workspace_validation_failed`, `configuration_incomplete`; widened by SUP-16813 from
 * `dispatch_unlaunched` alone). Those shapes were admitted to `running` but never
 * registered a child process or an environment lease, so the dispatch never started and
 * nothing was attempted. Counting one as spent would burn the participant's one retry on a
 * pure launch/allocation failure and permanently pin the review block, so no restore can
 * dispatch the reviewer. A retry that launched and crashed still counts, and must still
 * block. The unbounded re-dispatch this widening allows is capped at the call site by
 * EXECUTION_REVIEW_PARTICIPANT_PRE_LAUNCH_RETRY_LIMIT.
 */
export function isSpentReviewParticipantRecoveryAttempt(
  run: Pick<
    typeof heartbeatRuns.$inferSelect,
    "contextSnapshot" | "errorCode"
  > | null,
) {
  return (
    isExecutionReviewParticipantRecoveryRun(run) &&
    !isNeverLaunchedDispatchRun(run)
  );
}

export function isExecutionReviewParticipantRecoveryEligibleRun(
  run: Pick<typeof heartbeatRuns.$inferSelect, "contextSnapshot"> | null,
) {
  if (!run) return false;
  const context = parseObject(run.contextSnapshot);
  const wakeReason = readNonEmptyString(context.wakeReason);
  return (
    wakeReason === "execution_review_requested" ||
    wakeReason === "execution_approval_requested" ||
    isExecutionReviewParticipantRecoveryRun(run)
  );
}

const RUNTIME_STATE_SESSION_WORKSPACE_KEYS = ["cwd", "workspaceId", "repoUrl", "repoRef"] as const;

/**
 * `agentRuntimeState.sessionId` is the resume source for wakes that carry no
 * task/issue key, but `stateJson` was left `{}`, so that session travelled with
 * no record of the directory it was created in. Workspace resolution then had no
 * `previousSessionParams.cwd` to honour and fell through to the agent-home
 * fallback, while the session id was still handed to the adapter — which for
 * `opencode_local` means `--session <s> --dir <other>`, a combination that hangs
 * the child forever.
 *
 * Persisting the workspace next to the session id lets the next run resolve back
 * through the `source: "task_session"` branch instead.
 */
export function buildRuntimeStateSessionJson(
  previousStateJson: unknown,
  session: { sessionId: string | null; params: Record<string, unknown> | null },
): Record<string, unknown> {
  const stateJson = parseObject(previousStateJson);
  const sessionId = readNonEmptyString(session.sessionId);
  if (!sessionId) {
    delete stateJson.session;
    return stateJson;
  }
  const params = parseObject(session.params);
  const stored: Record<string, unknown> = { sessionId };
  for (const key of RUNTIME_STATE_SESSION_WORKSPACE_KEYS) {
    const value = readNonEmptyString(params[key]);
    if (value) stored[key] = value;
  }
  stateJson.session = stored;
  return stateJson;
}

/**
 * Counterpart to `buildRuntimeStateSessionJson`. Returns resume params only when
 * the stored state describes the session we are actually about to resume and
 * records the directory it belongs to; anything less is not proof of a workspace
 * and is better left to start a fresh session.
 */
export function readRuntimeStateSessionParams(
  stateJson: unknown,
  legacySessionId: string | null,
): Record<string, unknown> | null {
  const sessionId = readNonEmptyString(legacySessionId);
  if (!sessionId) return null;
  const stored = parseObject(parseObject(stateJson).session);
  if (readNonEmptyString(stored.sessionId) !== sessionId) return null;
  const cwd = readNonEmptyString(stored.cwd);
  if (!cwd) return null;
  const params: Record<string, unknown> = { sessionId, cwd };
  for (const key of RUNTIME_STATE_SESSION_WORKSPACE_KEYS) {
    if (key === "cwd") continue;
    const value = readNonEmptyString(stored[key]);
    if (value) params[key] = value;
  }
  return params;
}

/**
 * SUP-13949: bound the escalation ladder for a finished run's process group.
 *
 * Thin on purpose — the policy lives in `terminateRunScratchProcessGroup`; this
 * only pins the liveness probe so both the teardown path and the periodic
 * backstop agree on what "still alive" means.
 */
export function terminateRunScratchProcessGroupForRun(
  processGroupId: number | null | undefined,
): Promise<RunScratchTerminationOutcome> {
  return terminateRunScratchProcessGroup({ processGroupId, isProcessGroupAlive });
}

export function truncateAgentErrorReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const plain = reason
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b(?:[@-Z\\\-_]|\[[0-?]*[ -/]*[@-~])/g, "");
  const trimmed = plain.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 500) return trimmed;
  const limit = 499;
  const search = trimmed.slice(0, limit);
  const sentenceEnd = search.lastIndexOf(". ");
  if (sentenceEnd >= 0) {
    return `${search.slice(0, sentenceEnd + 1)}…`;
  }
  const ws = search.lastIndexOf(" ");
  if (ws >= 0) {
    return `${search.slice(0, ws)}…`;
  }
  return `${search}…`;
}

