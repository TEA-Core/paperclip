import { settledHeartbeat } from "./heartbeat/agent-status.js";
import { notifyNativeEnvironmentSettlement } from "./native-environment-settlement-notifications.js";
import { notifyExternalAgentSettlement } from "../modules/external-agents/index.js";
import { notifyNativeStatusReassessment } from "./native-status-reassessment-notifications.js";
import { notifyNativeFinalizationWork } from "./native-finalization-notifications.js";
import { notifyUnsafeWorkspaceExportRunChange } from "./unsafe-workspace-export-notifications.js";
import { notifyCancelledWorkspacePreservation } from "./cancelled-workspace-preservation-notifications.js";
import { notifyInstructionCollection } from "./instruction-collection-notifications.js";
import { notifyExecutionRunWork } from "./execution-control-notifications.js";
import { randomUUID } from "node:crypto";
import { logger } from "../middleware/logger.js";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  environmentLeases,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueThreadInteractions,
  issueWatchdogs,
  issues,
  nativeRunFinalizations,
  summarySlots,
  type Db,
} from "@paperclipai/db";
import type { SuccessfulRunHandoffState } from "@paperclipai/shared";
import { parseIssueExecutionState } from "./issue-execution-policy.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { hasLiveLegacyController } from "./legacy-controller-lease.js";
import { reportRunFailure } from "./run-failure-report.js";
import { getNativeReviewAssignment, readNativeReviewAssignmentContext } from "./native-runtime/native-review-participant.js";
import { preserveNativeFailedWorkspace } from "./native-runtime/native-failed-workspace-recovery.js";
import { conversationRunPredicate } from "./conversation-continuation.js";
import { logActivityInTransaction, publishActivity, type ActivityPublication } from "./activity-log.js";
import {
  executeIssuePostCommitActions,
  issueService,
  type IssuePostCommitAction,
} from "./issues.js";
import {
  evaluateIssueContinuationPath,
  toContinuationPathDate,
} from "./issue-continuation-path.js";
import { hydrateSuccessfulRunHandoffLiveness } from "./successful-run-handoff-state.js";
import { hasSummaryGenerationToken } from "./summary-slot-finalization.js";
import {
  evaluateDoneTransitionGuardForBackstopClose,
  getReviewLadderStateKey,
} from "./done-transition-guard.js";
import { EXECUTION_RECONCILIATION_INTERVAL_MS } from "./execution-control-deadline.js";
import { EXECUTION_FINALIZATION_DEADLINE_EXCEEDED, EXECUTION_FINALIZATION_DEADLINE_MESSAGE } from "./execution-control-deadline.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { NATIVE_STARTUP_CLEANUP_PENDING, readNativeStartupContext, promoteNativeStartupCleanup } from "./native-runtime/native-startup-cleanup.js";
import { releaseAbandonedNativeOwners } from "./native-runtime/native-failed-run-owner-release.js";

/**
 * Terminal run states — a run in any of these is not live and cannot be
 * holding a dispatch lease. Mirrors the candidate set in
 * `getConversationOwnershipBlocker`, so a run the reaper clears is exactly one
 * that could be producing a `execution_owner_active` gate.
 */
const DEAD_RUN_STATUSES: readonly string[] = ["failed", "timed_out", "interrupted", "cancelled"];

/**
 * A lease still reads as held by `getConversationOwnershipBlocker` when any of
 * these is true. This is the exact condition that keeps the
 * `execution_owner_active` dispatch gate closed.
 */
function staleOwnerLeasePredicate() {
  return or(
    isNull(environmentLeases.releasedAt),
    eq(environmentLeases.status, "pending_cleanup"),
    eq(environmentLeases.cleanupStatus, "failed"),
  );
}

/**
 * The Summarizer agent — owner of the summary-generation lane (SUP-17698).
 * The amended backfill contract (exec-CEO, 2026-09-27) pins the stranded
 * population by assignee, not by execution state: every non-terminal card
 * assigned to this agent whose continuation paths have all died is a strand
 * this reaper drains.
 */
export const SUMMARIZER_AGENT_ID = "bf538a39-f705-4600-9918-f4c8a49bb0a7";

/**
 * SUP-21901 / SUP-21910: system actor id recorded on the done-transition
 * audit rows this sweep's backstop `done` writes emit. The stranded-summary
 * reaper is a declaration-incapable system janitor (no landing and no live
 * probe exists for "continuation paths all died"), so it takes the SUP-13939
 * board-bypass shape — the tier skip itself is audited, keeping the close
 * countable in the ghost-PASS census instead of a silent gap.
 */
const EXECUTION_CONTROL_RECONCILIATION_ACTOR_ID = "system:execution-control-reconciliation";

/** Candidate window per stranded-summary scan page — the historical per-tick window, unchanged. */
const STRANDED_SUMMARY_SCAN_PAGE_SIZE = 50;

/** Max scan pages per tick, so one tick stays bounded whatever the backlog. */
const STRANDED_SUMMARY_SCAN_MAX_PAGES = 5;

/**
 * Cross-tick scan cursor: the last issue id attempted by the previous tick.
 * It advances past deferred and candidate cards alike, so a permanently
 * refused prefix cannot strand later cards forever. It wraps to the start
 * when a tick exhausts the scan. A process restart resets it to the start,
 * which only repeats one bounded scan cycle.
 */
let strandedSummaryScanCursor: string | null = null;

/** Test-only reset for the cross-tick scan cursor above. */
export function resetStrandedSummaryScanCursorForTests(): void {
  strandedSummaryScanCursor = null;
}

/** The run→issue link used by the dispatch path (§2a disjuncts 1 and 4). */
const HEARTBEAT_RUN_ISSUE_ID = sql<string>`coalesce(
  ${heartbeatRuns.contextSnapshot} ->> 'issueId',
  ${heartbeatRuns.contextSnapshot} ->> 'taskId'
)`;

/** A run in one of these statuses is a live scheduled retry (dispatch rule). */
const SCHEDULED_RETRY_RUN_STATUSES: readonly string[] = [
  "scheduled_retry",
  "queued",
  "running",
];

/** The activity actions that record a successful-run handoff state. */
const SUCCESSFUL_RUN_HANDOFF_ACTIONS = [
  "issue.successful_run_handoff_required",
  "issue.successful_run_handoff_resolved",
  "issue.successful_run_handoff_escalated",
] as const;

/**
 * Release environment leases that a dead holder run left wedging the
 * `execution_owner_active` dispatch gate.
 *
 * The holder run is dead (terminal) but its lease was never released, so the
 * gate's reader keeps reporting "wait for cleanup" for a cleanup that can never
 * run — the only actors who may release are the (gated) assignee and the
 * creator. This reaper clears that strand.
 *
 * The clear is **liveness-based, not age-based**: a lease whose holder run is
 * still `queued`/`running` is never released, and the liveness is re-verified
 * under the run lock before the write, so a candidate that goes live between
 * the scan and the update is left untouched.
 *
 * The candidate query requires `conversationRunPredicate()` — the same
 * predicate `getConversationOwnershipBlocker` uses to decide that a lease
 * holds the `execution_owner_active` gate. This ensures the reaper only
 * releases leases that are actually blocking dispatch through that gate and
 * never touches a provider-backed or non-conversation lease whose teardown
 * belongs to the pending-cleanup sweep.
 */
export async function reapStaleExecutionOwnerLeases(
  db: Db,
  now = new Date(),
): Promise<{ scanned: number; reaped: number }> {
  const candidates = await db
    .select({
      leaseId: environmentLeases.id,
      companyId: environmentLeases.companyId,
      runId: heartbeatRuns.id,
    })
    .from(environmentLeases)
    .innerJoin(
      heartbeatRuns,
      and(
        eq(environmentLeases.heartbeatRunId, heartbeatRuns.id),
        eq(environmentLeases.companyId, heartbeatRuns.companyId),
      ),
    )
    .where(
      and(
        isNotNull(environmentLeases.heartbeatRunId),
        eq(heartbeatRuns.runtimeMode, "legacy"),
        inArray(heartbeatRuns.status, [...DEAD_RUN_STATUSES]),
        conversationRunPredicate(),
        staleOwnerLeasePredicate(),
      ),
    )
    .limit(50);

  let reaped = 0;
  let nextCandidate = 0;
  await Promise.all(
    Array.from({ length: Math.min(5, candidates.length) }, async () => {
      while (nextCandidate < candidates.length) {
        const candidate = candidates[nextCandidate++]!;
        try {
          const cleared = await db.transaction(async (tx) => {
            await tx.execute(
              sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`,
            );
            const [run] = await tx
              .select({ status: heartbeatRuns.status })
              .from(heartbeatRuns)
              .where(
                and(
                  eq(heartbeatRuns.id, candidate.runId),
                  eq(heartbeatRuns.companyId, candidate.companyId),
                ),
              )
              .for("update");
            // Re-check liveness under the lock: a run that is no longer terminal
            // (or is gone) must not have its lease released.
            if (!run || !DEAD_RUN_STATUSES.includes(run.status)) return false;
            const [updated] = await tx
              .update(environmentLeases)
              .set({
                status: "released",
                releasedAt: now,
                cleanupStatus: "success",
                updatedAt: now,
              })
              .where(
                and(
                  eq(environmentLeases.id, candidate.leaseId),
                  // Re-check the wedge under lock so a concurrent release, or a
                  // lease a live holder re-armed, is left untouched.
                  staleOwnerLeasePredicate(),
                ),
              )
              .returning({ id: environmentLeases.id });
            return updated?.id != null;
          });
          if (cleared) reaped += 1;
        } catch {
          // A lock/statement timeout leaves this lease for the next tick; the
          // sweep is periodic, so a skipped candidate is retried.
          logger.warn(
            { runId: candidate.runId },
            "Stale execution-owner lease reaping remains pending; continuing with other leases",
          );
        }
      }
    }),
  );
  return { scanned: candidates.length, reaped };
}

/**
 * A token-bearing task younger than this may still be mid-mint: `generate()`
 * creates the issue and arms the slot in separate writes.
 */
const UNBOUND_SUMMARY_GENERATION_MIN_AGE_MS = 15 * 60 * 1000;

/**
 * Cancel summary generation tasks that no slot is bound to (SUP-20900). Only
 * `generate()` binds a slot, and only a bound task can pass the Summarizer write
 * guard, so a token-bearing task with no `summary_slots.generating_issue_id`
 * pointing at it (self-armed by the Summarizer heartbeat, a manual routine run,
 * or reopened after its binding was released) can never be completed and only
 * feeds the 403 loop. Keyed on the token block and the binding by the issue's
 * own id, not on the assignee, so a bound task that review reassigned to another
 * agent is left alone. Cancellation goes through the standard update funnel;
 * finalize is a no-op for an unbound issue.
 */
async function reapUnboundSummaryGenerationIssues(
  db: Db,
  now: Date,
): Promise<{ scanned: number; terminalized: number }> {
  const cutoff = new Date(now.getTime() - UNBOUND_SUMMARY_GENERATION_MIN_AGE_MS);
  const unbound = (issueId: unknown, companyId: unknown) => sql`not exists (
    select 1
    from ${summarySlots}
    where ${summarySlots.companyId} = ${companyId}
      and ${summarySlots.generatingIssueId} = ${issueId}
  )`;
  const candidates = await db
    .select({ issueId: issues.id, companyId: issues.companyId })
    .from(issues)
    .where(
      and(
        notInArray(issues.status, ["done", "cancelled"]),
        lte(issues.createdAt, cutoff),
        sql`${issues.description} like '%"generationIssueId"%'`,
        unbound(issues.id, issues.companyId),
      ),
    )
    .limit(50);

  let terminalized = 0;
  for (const candidate of candidates) {
    try {
      const postCommitActivityPublications: ActivityPublication[] = [];
      const postCommitIssueActions: IssuePostCommitAction[] = [];
      const cancelled = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`,
        );
        const [issue] = await tx
          .select()
          .from(issues)
          .where(and(eq(issues.id, candidate.issueId), eq(issues.companyId, candidate.companyId)))
          .for("update");
        // Re-check under the row lock: the issue may have closed, or a
        // concurrent generate() may have bound a slot to it, since the scan.
        if (!issue) return false;
        if (issue.status === "done" || issue.status === "cancelled") return false;
        if (issue.createdAt.getTime() > cutoff.getTime()) return false;
        if (!hasSummaryGenerationToken(issue.description)) return false;
        const [bound] = await tx
          .select({ one: sql<number>`1` })
          .from(summarySlots)
          .where(
            and(
              eq(summarySlots.companyId, issue.companyId),
              eq(summarySlots.generatingIssueId, issue.id),
            ),
          )
          .limit(1);
        if (bound) return false;
        const updated = await issueService(db).update(
          issue.id,
          { status: "cancelled", companyGuard: issue.companyId },
          tx,
          postCommitActivityPublications,
          postCommitIssueActions,
        );
        return updated?.status === "cancelled";
      });
      if (cancelled) {
        terminalized += 1;
        for (const publication of postCommitActivityPublications) publishActivity(publication);
        if (postCommitIssueActions.length > 0) {
          await executeIssuePostCommitActions(db, postCommitIssueActions);
        }
      }
    } catch {
      logger.warn(
        { issueId: candidate.issueId },
        "Unbound summary-generation cancellation remains pending; continuing with other issues",
      );
    }
  }
  return { scanned: candidates.length, terminalized };
}

/**
 * Terminalize summary-generation cards assigned to the Summarizer whose
 * continuation paths have all died (SUP-17698 backfill, amended contract).
 *
 * A card that never writes — bounced to `changes_requested`, or never
 * dispatched at all (`executionState: null`) — stays non-terminal forever:
 * `in_progress`/`blocked`/`todo` with no run is swept by nothing, and the
 * read-path dead-binding reclaim (SUP-16945) clears the slot binding without
 * terminalizing the issue. The 2026-09-27 sweep measured 17 such cards: six
 * with `executionState.status = "changes_requested"` and eleven with
 * `executionState: null`.
 *
 * The selector is the amended population, not an execution state: every
 * non-terminal card assigned to the Summarizer with no continuation path of
 * any kind — no live run (a stamped run still `queued`/`running`, or the
 * assignee's live running run targeting the card), no pending thread
 * interaction, no armed monitor, no active watchdog or scheduled retry, no
 * live recovery action, no live successful-run handoff, and outside the §2a
 * settle window. A stamped run that is already terminal is NOT a live run:
 * the amended contract selects on the absence of a *live* run, so a card
 * whose last run died but whose status never settled is exactly the strand
 * this reaper drains. The §2a disjuncts reuse the canonical
 * `evaluateIssueContinuationPath` predicate so the reaper and the dispatch
 * path cannot drift; the pending-interaction exclusion is the amended
 * contract's addition (a question awaiting a human is a continuation the
 * §2a predicate does not model).
 *
 * Terminalization reuses the standard issue-update funnel, so the status flip,
 * slot release via `finalizeSummarySlotsForTerminalIssue`, interaction expiry,
 * and activity logging all land in one transaction with normal close-out
 * semantics. Every continuation path is re-verified under the issue row lock,
 * so a card that gained a live run, a pending interaction, or a terminal
 * status between scan and write is left to its own owner; a re-run over
 * already-terminal rows matches nothing and is a no-op.
 *
 * Blocked cards stay in this population: `blocked` is non-terminal, and the
 * SUP-17698 contract terminalizes a blocked strand whose continuation paths
 * have all died. A card that becomes blocked between the scan and the row
 * lock is skipped for that tick, keeping its slot binding, and left to
 * whoever blocked it; only a card already blocked at scan time is reaped.
 *
 * A previously refused card defers only while its current evaluated ladder
 * key matches the latest refusal's durable cursor. The key includes the
 * completed/skipped/unsatisfied sets (with durable decisions folded in), stage
 * count, and first unsatisfied id/type/index, so a changed refusal re-arms it.
 * Capped evaluations refresh `lastEvaluatedLadderStateKey` without changing the
 * original audit evidence, its DB timestamp, or the three-row/hour INSERT cap.
 * Legacy keyless rows therefore converge on the first refused evaluation even
 * after the audit cap is exhausted. Keys do not expire or compare clocks.
 *
 * The deferral check runs after the scan query, with its refusal and issue
 * reads batched per page. The scan therefore pages in stable id order and
 * refills the window past deferred cards, at most five pages per tick. A
 * module-level cursor starts each tick past the last card the previous
 * tick attempted and wraps when the scan is exhausted, so deferred or
 * permanently refused rows cannot occupy the whole window on every tick
 * and starve newer cards. A database error in a batched deferral read
 * rejects the whole tick rather than closing a card on unread state.
 *
 * Recovery evidence from a decision-only approval is returned with the other
 * close audits and persisted inside the successful close transaction, after
 * the settle read. It cannot keep its own close perpetually unsettled. The
 * quiet-window reference time is read from the database, not the app clock.
 */
/**
 * Split one scan page into deferred and reapable cards. A card defers when
 * its latest ladder refusal evaluated exactly the ladder state the card is
 * still in (see the `reapStrandedSummaryGenerationIssues` docblock). Any
 * state change re-arms the card; a keyless legacy refusal never defers. A
 * card whose row is gone defers as well — there is nothing left to reap.
 * The refusal and issue reads are batched: one query each for the page.
 * A database error in either read rejects the whole tick, so no card is
 * closed on a deferral state that could not be read.
 */
async function partitionDeferredStrandedSummaryCards(
  db: Db,
  pageRows: { issueId: string; companyId: string; status: string }[],
): Promise<{ issueId: string; companyId: string; status: string }[]> {
  if (pageRows.length === 0) return [];
  const companyIds = [...new Set(pageRows.map((row) => row.companyId))];
  const issueIds = pageRows.map((row) => row.issueId);
  const refusalRows = await db
    .selectDistinctOn([activityLog.companyId, activityLog.entityId], {
      companyId: activityLog.companyId,
      entityId: activityLog.entityId,
      details: activityLog.details,
    })
    .from(activityLog)
    .where(
      and(
        inArray(activityLog.companyId, companyIds),
        eq(activityLog.entityType, "issue"),
        inArray(activityLog.entityId, issueIds),
        eq(activityLog.action, "issue.done_transition_ladder_refused"),
      ),
    )
    .orderBy(
      asc(activityLog.companyId),
      asc(activityLog.entityId),
      desc(activityLog.createdAt),
      desc(activityLog.id),
    );
  const refusedKeyByIssue = new Map<string, string | null>();
  for (const row of refusalRows) {
    const key = `${row.companyId}:${row.entityId}`;
    const cachedKey = row.details?.lastEvaluatedLadderStateKey
      ?? row.details?.ladderStateKey;
    refusedKeyByIssue.set(key, typeof cachedKey === "string" ? cachedKey : null);
  }
  const currentIssues = await db
    .select()
    .from(issues)
    .where(inArray(issues.id, issueIds));
  const currentIssueByKey = new Map<string, (typeof currentIssues)[number]>(
    currentIssues.map((issue) => [`${issue.companyId}:${issue.id}`, issue] as const),
  );
  const candidates: { issueId: string; companyId: string; status: string }[] = [];
  for (const candidate of pageRows) {
    const key = `${candidate.companyId}:${candidate.issueId}`;
    const refusedKey = refusedKeyByIssue.get(key) ?? null;
    if (refusedKey === null) {
      candidates.push(candidate);
      continue;
    }
    const currentIssue = currentIssueByKey.get(key);
    if (!currentIssue) continue;
    const currentKey = await getReviewLadderStateKey(db, currentIssue);
    if (currentKey !== refusedKey) candidates.push(candidate);
  }
  return candidates;
}

export async function reapStrandedSummaryGenerationIssues(
  db: Db,
  now = new Date(),
): Promise<{ scanned: number; terminalized: number }> {
  // Unbound token-bearing tasks first, so they end `cancelled` rather than
  // `done` by the continuation-path class below.
  const unboundReaping = await reapUnboundSummaryGenerationIssues(db, now);
  // The deferral check runs after the scan query, so a fixed limit would
  // let deferred rows occupy the whole window and starve newer cards. Page
  // the scan in stable id order, starting from the cross-tick cursor, and
  // refill the window past deferred cards. One tick reads at most
  // STRANDED_SUMMARY_SCAN_MAX_PAGES pages and collects at most one page of
  // candidates. The cursor then points past the last attempted card, and
  // wraps to the start when the scan is exhausted, so later cards are
  // reached in a bounded number of ticks. What counts as deferred is
  // unchanged.
  const candidates: { issueId: string; companyId: string; status: string }[] = [];
  const attemptedIds = new Set<string>();
  const startCursor = strandedSummaryScanCursor;
  let afterId: string | null = startCursor;
  let wrapped = false;
  let exhausted = false;
  let lastAttemptedId: string | null = startCursor;
  for (let page = 0; page < STRANDED_SUMMARY_SCAN_MAX_PAGES; page++) {
    if (candidates.length >= STRANDED_SUMMARY_SCAN_PAGE_SIZE) break;
    const pageRows = await db
      .select({
        issueId: issues.id,
        companyId: issues.companyId,
        status: issues.status,
      })
      .from(issues)
      .where(
        and(
          eq(issues.assigneeAgentId, SUMMARIZER_AGENT_ID),
          notInArray(issues.status, ["done", "cancelled"]),
          isNull(issues.monitorNextCheckAt),
          afterId ? gt(issues.id, afterId) : undefined,
          sql`not exists (
            select 1
            from ${issueThreadInteractions}
            where ${issueThreadInteractions.companyId} = ${issues.companyId}
              and ${issueThreadInteractions.issueId} = ${issues.id}
              and ${issueThreadInteractions.status} = 'pending'
          )`,
          sql`not exists (
            select 1
            from ${issueRecoveryActions}
            where ${issueRecoveryActions.companyId} = ${issues.companyId}
              and ${issueRecoveryActions.sourceIssueId} = ${issues.id}
              and ${issueRecoveryActions.status} in ('active', 'escalated')
          )`,
        ),
      )
      .orderBy(asc(issues.id))
      .limit(STRANDED_SUMMARY_SCAN_PAGE_SIZE);
    if (pageRows.length === 0) {
      if (afterId !== null && !wrapped) {
        // The cursor sits past every live card (rows closed or were removed
        // since it was set): wrap once and scan from the start in this tick.
        wrapped = true;
        afterId = null;
        lastAttemptedId = null;
        continue;
      }
      exhausted = true;
      break;
    }
    afterId = pageRows[pageRows.length - 1]!.issueId;
    lastAttemptedId = afterId;
    // After a wrap, only the head up to the tick's starting cursor is new;
    // rows past it were already attempted in this tick.
    const freshRows = wrapped && startCursor !== null
      ? pageRows.filter((row) => row.issueId <= startCursor && !attemptedIds.has(row.issueId))
      : pageRows.filter((row) => !attemptedIds.has(row.issueId));
    for (const row of freshRows) attemptedIds.add(row.issueId);
    const pageCandidates = await partitionDeferredStrandedSummaryCards(db, freshRows);
    for (const candidate of pageCandidates) {
      if (candidates.length >= STRANDED_SUMMARY_SCAN_PAGE_SIZE) break;
      candidates.push(candidate);
    }
    if (candidates.length >= STRANDED_SUMMARY_SCAN_PAGE_SIZE) {
      // Rows after the last collected candidate in this page were not
      // attempted, so the cursor stops at that candidate, not the page end.
      lastAttemptedId = candidates[candidates.length - 1]!.issueId;
      break;
    }
    if (wrapped && startCursor !== null && afterId >= startCursor) {
      exhausted = true;
      break;
    }
    if (pageRows.length < STRANDED_SUMMARY_SCAN_PAGE_SIZE) {
      if (!wrapped && startCursor !== null) {
        // Reached the end from a mid-scan cursor: wrap and cover the head
        // of the scan in this same tick, within the page budget.
        wrapped = true;
        afterId = null;
        continue;
      }
      exhausted = true;
      break;
    }
  }
  strandedSummaryScanCursor = exhausted ? null : lastAttemptedId;

  let terminalized = 0;
  let nextCandidate = 0;
  await Promise.all(
    Array.from({ length: Math.min(5, candidates.length) }, async () => {
      while (nextCandidate < candidates.length) {
        const candidate = candidates[nextCandidate++]!;
        try {
          // SUP-21901 / SUP-21910: this reaper is a backstop `done` writer, so
          // the terminal write must pass the SAME shared done-transition guard
          // the PATCH door runs. Run BEFORE the close transaction on an
          // unlocked full-row read (the delivery guard probes GitHub; under
          // the row lock that reproduces the FOR KEY SHARE deadlock the
          // recovery door fix documented). A delivery/ladder refusal defers
          // the card — a true positive the sweep must not bypass — while the
          // tier branch records the audited system-bypass row; the in-tx
          // continuation re-checks below stay authoritative.
          const [guardIssue] = await db
            .select()
            .from(issues)
            .where(
              and(
                eq(issues.id, candidate.issueId),
                eq(issues.companyId, candidate.companyId),
              ),
            )
            .limit(1);
          if (!guardIssue) continue;
          const guardVerdict = await evaluateDoneTransitionGuardForBackstopClose({
            db,
            issue: guardIssue,
            actorId: EXECUTION_CONTROL_RECONCILIATION_ACTOR_ID,
            closeComment: null,
          });
          if (!guardVerdict.allowed) {
            logger.warn(
              {
                issueId: candidate.issueId,
                code: guardVerdict.code,
                reason: guardVerdict.reason,
              },
              "Stranded summary-generation terminalization refused by the done-transition guard; continuing with other issues",
            );
            continue;
          }
          // Persisted INSIDE the close transaction below, after the settle
          // read: a pre-transaction insert would make the card look freshly
          // active to the settle window and silently un-close it.
          const tierSkipAudit = guardVerdict.doneTierSkipAudit;
          const postCommitActivityPublications: ActivityPublication[] = [];
          const postCommitIssueActions: IssuePostCommitAction[] = [];
          const settled = await db.transaction(async (tx) => {
            await tx.execute(
              sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`,
            );
            const [issue] = await tx
              .select()
              .from(issues)
              .where(
                and(
                  eq(issues.id, candidate.issueId),
                  eq(issues.companyId, candidate.companyId),
                ),
              )
              .for("update");
            // Re-check the stranded shape under the row lock: a card that
            // went terminal, changed assignee, or gained a continuation path
            // since the scan belongs to its own owner.
            if (!issue) return false;
            if (issue.status === "done" || issue.status === "cancelled") return false;
            if (issue.status === "blocked" && candidate.status !== "blocked") return false;
            if (issue.assigneeAgentId !== SUMMARIZER_AGENT_ID) return false;
            // Amended-contract continuation path: an armed monitor.
            if (issue.monitorNextCheckAt) return false;

            // Amended-contract continuation path: a pending thread
            // interaction awaiting a human answer (§2a does not model it).
            const [pendingInteraction] = await tx
              .select({ one: sql<number>`1` })
              .from(issueThreadInteractions)
              .where(
                and(
                  eq(issueThreadInteractions.companyId, issue.companyId),
                  eq(issueThreadInteractions.issueId, issue.id),
                  eq(issueThreadInteractions.status, "pending"),
                ),
              )
              .limit(1);
            if (pendingInteraction) return false;

            // §2a disjunct 1 (activeRun): a stamped run still queued|running,
            // or the assignee's live running run targeting this issue. A
            // stamped run in any terminal state is not live.
            let activeRun = false;
            const stampedRunIds = [issue.executionRunId, issue.checkoutRunId].filter(
              (value): value is string => typeof value === "string" && value.length > 0,
            );
            if (stampedRunIds.length > 0) {
              const stampedRuns = await tx
                .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
                .from(heartbeatRuns)
                .where(inArray(heartbeatRuns.id, stampedRunIds));
              activeRun = stampedRuns.some(
                (row) => row.status === "queued" || row.status === "running",
              );
            }
            if (!activeRun) {
              const [assigneeLiveRun] = await tx
                .select({ one: sql<number>`1` })
                .from(heartbeatRuns)
                .where(
                  and(
                    eq(heartbeatRuns.agentId, issue.assigneeAgentId),
                    eq(heartbeatRuns.status, "running"),
                    eq(HEARTBEAT_RUN_ISSUE_ID, issue.id),
                  ),
                )
                .limit(1);
              activeRun = Boolean(assigneeLiveRun);
            }

            // §2a disjunct 3 (watchdog): a live task watchdog on the issue.
            const [watchdogRow] = await tx
              .select({ one: sql<number>`1` })
              .from(issueWatchdogs)
              .where(
                and(
                  eq(issueWatchdogs.companyId, issue.companyId),
                  eq(issueWatchdogs.issueId, issue.id),
                  eq(issueWatchdogs.status, "active"),
                ),
              )
              .limit(1);

            // §2a disjunct 4 (scheduledRetry): a scheduled_retry/queued/running
            // run with a scheduledRetryReason targeting this issue (same rule
            // as the dispatch path).
            const [scheduledRetryRow] = await tx
              .select({ one: sql<number>`1` })
              .from(heartbeatRuns)
              .where(
                and(
                  eq(heartbeatRuns.companyId, issue.companyId),
                  inArray(heartbeatRuns.status, [...SCHEDULED_RETRY_RUN_STATUSES]),
                  isNotNull(heartbeatRuns.scheduledRetryReason),
                  eq(HEARTBEAT_RUN_ISSUE_ID, issue.id),
                ),
              )
              .limit(1);

            // §2a disjunct 6 (activeRecoveryAction): the D2 live-only reader.
            // An `escalated` action parked on the board is not a live
            // continuation path; only a genuinely `active` action is.
            const activeRecoveryAction = await issueRecoveryActionService(
              tx as unknown as Db,
            ).getLiveContinuationForIssue(issue.companyId, issue.id);

            // §2a disjunct 5 (successfulRunHandoff): the latest handoff
            // activity row, liveness-hydrated exactly like the dispatch path.
            let successfulRunHandoff: SuccessfulRunHandoffState | null = null;
            const [handoffRow] = await tx
              .select({
                action: activityLog.action,
                createdAt: activityLog.createdAt,
              })
              .from(activityLog)
              .where(
                and(
                  eq(activityLog.companyId, issue.companyId),
                  eq(activityLog.entityType, "issue"),
                  eq(activityLog.entityId, issue.id),
                  inArray(activityLog.action, [...SUCCESSFUL_RUN_HANDOFF_ACTIONS]),
                ),
              )
              .orderBy(desc(activityLog.createdAt))
              .limit(1);
            if (handoffRow) {
              const state =
                handoffRow.action === "issue.successful_run_handoff_required"
                  ? "required"
                  : handoffRow.action === "issue.successful_run_handoff_resolved"
                    ? "resolved"
                    : "escalated";
              const handoffStates = new Map<string, SuccessfulRunHandoffState>([
                [
                  issue.id,
                  {
                    state,
                    required: state === "required",
                    hasLiveContinuation: false,
                    sourceRunId: null,
                    correctiveRunId: null,
                    assigneeAgentId: null,
                    detectedProgressSummary: null,
                    createdAt: handoffRow.createdAt,
                  },
                ],
              ]);
              await hydrateSuccessfulRunHandoffLiveness(tx, issue.companyId, handoffStates);
              successfulRunHandoff = handoffStates.get(issue.id) ?? null;
            }

            // Settle-window input: max(updatedAt, latest comment, latest
            // activity-log row) — the same three sources the dispatch path
            // feeds the canonical predicate.
            const [commentRow] = await tx
              .select({
                latestCommentAt: sql<Date | null>`MAX(${issueComments.createdAt})`,
              })
              .from(issueComments)
              .where(
                and(
                  eq(issueComments.companyId, issue.companyId),
                  eq(issueComments.issueId, issue.id),
                ),
              );
            const [logRow] = await tx
              .select({
                latestLogAt: sql<Date | null>`MAX(${activityLog.createdAt})`,
                databaseNow: sql<Date>`clock_timestamp()`.mapWith(issues.updatedAt),
              })
              .from(activityLog)
              .where(
                and(
                  eq(activityLog.companyId, issue.companyId),
                  eq(activityLog.entityType, "issue"),
                  eq(activityLog.entityId, issue.id),
                ),
              );
            const lastActivityAt = [
              issue.updatedAt,
              commentRow?.latestCommentAt ?? null,
              logRow?.latestLogAt ?? null,
            ]
              .map(toContinuationPathDate)
              .filter((value): value is Date => value !== null)
              .reduce<Date | null>(
                (latest, candidate) =>
                  latest === null || candidate.getTime() > latest.getTime()
                    ? candidate
                    : latest,
                null,
              );

            // One canonical decision: the card is terminalizable only when NO
            // §2a disjunct holds and it has settled outside the window.
            const continuation = evaluateIssueContinuationPath({
              activeRun,
              monitorNextCheckAt: issue.monitorNextCheckAt,
              watchdog: watchdogRow ? { present: true } : null,
              scheduledRetry: scheduledRetryRow ? { present: true } : null,
              activeRecoveryAction,
              successfulRunHandoff,
              lastActivityAt,
            }, { now: logRow!.databaseNow });
            if (continuation.ok) return false;
            await guardVerdict.finalizeLandingDebt(tx as unknown as Db, issue, issue.statusVersion + 1);

            // SUP-21901 / SUP-21910: the audited system tier-bypass row (the
            // SUP-13939 census shape) lands in the SAME transaction as the
            // terminal write — the census can never miss a close the sweep
            // made, and a rollback kills both.
            if (tierSkipAudit) {
              await logActivityInTransaction(tx as unknown as Parameters<typeof logActivityInTransaction>[0], tierSkipAudit);
            }

            // The funnel re-locks this same row (a no-op inside this
            // transaction), flips the status, and runs the terminal side
            // effects in place. Post-commit work is deferred to the queues
            // below because this write is part of an external transaction.
            const updated = await issueService(db).update(
              issue.id,
              { status: "done", companyGuard: issue.companyId },
              tx,
              postCommitActivityPublications,
              postCommitIssueActions,
            );
            if (updated?.status !== "done") throw new Error("summary task vanished before its accepted close");
            // SUP-23925: the deferred tier close rows commit on THIS
            // transaction, only after the terminal write landed.
            if (updated?.status === "done" && guardVerdict.closeRowAudits.length > 0) {
              for (const audit of guardVerdict.closeRowAudits) {
                await logActivityInTransaction(tx as unknown as Parameters<typeof logActivityInTransaction>[0], audit);
              }
            }
            return updated?.status === "done";
          });
          if (settled) {
            terminalized += 1;
            for (const publication of postCommitActivityPublications) publishActivity(publication);
            if (postCommitIssueActions.length > 0) {
              await executeIssuePostCommitActions(db, postCommitIssueActions);
            }
          }
        } catch {
          // A lock/statement timeout leaves this card for the next tick; the
          // sweep is periodic, so a skipped candidate is retried.
          logger.warn(
            { issueId: candidate.issueId },
            "Stranded summary-generation terminalization remains pending; continuing with other issues",
          );
        }
      }
    }),
  );
  return {
    scanned: candidates.length + unboundReaping.scanned,
    terminalized: terminalized + unboundReaping.terminalized,
  };
}

/** Only newly recorded control deadlines are eligible. Upgrades never replay ambiguous historical runs. */
export async function reconcileAbandonedExecutionControl(
  db: Db,
  now = new Date(),
  options: { startupCleanup?: (scope: { companyId: string; runId: string }) => Promise<unknown> } = {},
) {
  // Clear dead-holder leases first, so a terminal run cannot keep the
  // execution_owner_active gate wedged. Runs in the same periodic sweep — no
  // second, competing sweep — and is strictly liveness-based.
  const leaseReaping = await reapStaleExecutionOwnerLeases(db, now);
    // Terminalize Summarizer cards whose continuation paths have all died
    // (SUP-17698 backfill, amended contract). Same periodic sweep, same
    // single-flight guarantee, strictly liveness-based.
  const summaryReaping = await reapStrandedSummaryGenerationIssues(db);
  const nativeDue = await db
    .select({
      runId: nativeRunFinalizations.runId,
      issueId: nativeRunFinalizations.issueId,
      companyId: nativeRunFinalizations.companyId,
      failureCode: nativeRunFinalizations.failureCode,
      leaseOwner: nativeRunFinalizations.leaseOwner,
      controllerGeneration: nativeRunFinalizations.controllerGeneration,
      attempt: nativeRunFinalizations.attempt,
    })
    .from(nativeRunFinalizations)
    .where(
      and(
        isNotNull(nativeRunFinalizations.controlDeadlineAt),
        lte(nativeRunFinalizations.controlDeadlineAt, now),
      ),
    )
    .orderBy(asc(nativeRunFinalizations.controlDeadlineAt), asc(nativeRunFinalizations.runId))
    .limit(50);
  const controlDue = await db
    .select({
      runId: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      context: heartbeatRuns.contextSnapshot,
      nativeIssueId: nativeRunFinalizations.issueId,
      failureCode: nativeRunFinalizations.failureCode,
      leaseOwner: nativeRunFinalizations.leaseOwner,
      controllerGeneration: nativeRunFinalizations.controllerGeneration,
      attempt: nativeRunFinalizations.attempt,
    })
    .from(heartbeatRuns)
    .leftJoin(nativeRunFinalizations, eq(nativeRunFinalizations.runId, heartbeatRuns.id))
    .where(
      and(
        isNotNull(heartbeatRuns.executionControlDeadlineAt),
        lte(heartbeatRuns.executionControlDeadlineAt, now),
      ),
    )
    .orderBy(asc(heartbeatRuns.executionControlDeadlineAt), asc(heartbeatRuns.id))
    .limit(50);
  const due = [
    ...new Map(
      [
        ...nativeDue,
        ...controlDue.map((row) => ({
          ...row,
          issueId: row.nativeIssueId ?? (
            typeof row.context?.issueId === "string"
              ? row.context.issueId
              : null),
        })),
      ].map((row) => [row.runId, row]),
    ).values(),
  ];
  let surfaced = 0;
  // Bound contention latency across independent tasks: a locked task must not
  // consume the entire reconciliation window for every task behind it.
  let nextCandidate = 0;
  await Promise.all(Array.from({ length: Math.min(5, due.length) }, async () => {
    while (nextCandidate < due.length) {
      const candidate = due[nextCandidate++]!;
      try {
        if (candidate.failureCode === NATIVE_STARTUP_CLEANUP_PENDING) {
          if (!options.startupCleanup) continue;
          try {
            await options.startupCleanup({ companyId: candidate.companyId, runId: candidate.runId });
          } finally {
            await db.transaction(async tx => {
              if (candidate.issueId) await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, candidate.issueId)).for("update");
              const [owner] = await tx.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, candidate.runId)).for("update");
              if (owner?.failureCode !== NATIVE_STARTUP_CLEANUP_PENDING || !owner.controlDeadlineAt || owner.controlDeadlineAt > now ||
                  owner.leaseOwner !== candidate.leaseOwner || owner.controllerGeneration !== candidate.controllerGeneration || owner.attempt !== candidate.attempt) return;
              const cleanupRetryAt = new Date(Math.max(now.getTime(), Date.now()) + EXECUTION_RECONCILIATION_INTERVAL_MS);
              await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionFinalization);
              await tx.update(nativeRunFinalizations).set({ controlDeadlineAt: cleanupRetryAt }).where(eq(nativeRunFinalizations.runId, candidate.runId));
              await tx.update(heartbeatRuns).set({ executionControlDeadlineAt: cleanupRetryAt }).where(and(eq(heartbeatRuns.id, candidate.runId),
                isNotNull(heartbeatRuns.executionControlDeadlineAt), lte(heartbeatRuns.executionControlDeadlineAt, now)));
            });
          }
          continue;
        }
        // Set inside the transaction only when the write below genuinely
        // transitions the run into "failed". Read after the transaction
        // commits, so a rolled-back write never reports a false failure.
        let terminalRunToReport: typeof heartbeatRuns.$inferSelect | null = null;
        const repaired = await db.transaction(async (tx) => {
          await tx.execute(
            sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`,
          );
          const task = candidate.issueId
            ? (
                await tx
                  .select()
                  .from(issues)
                  .where(
                    and(
                      eq(issues.id, candidate.issueId),
                      eq(issues.companyId, candidate.companyId),
                    ),
                  )
                  .for("update")
              )[0]
            : null;
          const [coordinator] = await tx
            .select()
            .from(nativeRunFinalizations)
            .where(
              and(
                eq(nativeRunFinalizations.runId, candidate.runId),
                eq(nativeRunFinalizations.companyId, candidate.companyId),
              ),
            )
            .for("update");
          const [run] = await tx
            .select()
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.id, candidate.runId),
                eq(heartbeatRuns.companyId, candidate.companyId),
              ),
            )
            .for("update");
          if (
            !run ||
            ![
              coordinator?.controlDeadlineAt,
              run.executionControlDeadlineAt,
            ].some((deadline) => deadline && deadline <= now)
          )
            return false;
          if (coordinator?.failureCode === NATIVE_STARTUP_CLEANUP_PENDING) return false;
          const startupContext = coordinator && readNativeStartupContext(run, coordinator);
          if (startupContext) {
            if (!await promoteNativeStartupCleanup(tx as unknown as Db, run, coordinator!, now)) {
              const retryAt = new Date(Math.max(now.getTime() + EXECUTION_RECONCILIATION_INTERVAL_MS,
                startupContext.deadlineAtMs, coordinator!.leaseExpiresAt?.getTime() ?? 0));
              await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionFinalization);
              await tx.update(nativeRunFinalizations).set({ controlDeadlineAt: retryAt }).where(eq(nativeRunFinalizations.runId, run.id));
              await tx.update(heartbeatRuns).set({ executionControlDeadlineAt: retryAt }).where(eq(heartbeatRuns.id, run.id));
            }
            return false;
          }
          if (coordinator && !coordinator.resultId && run.status === "running") {
            const nativeOwnerLeaseAt = coordinator.leaseOwner && coordinator.leaseExpiresAt && coordinator.leaseExpiresAt > now
              ? coordinator.leaseExpiresAt : null;
            const sameRunResumeScheduled = coordinator.phase === "retryable_failure" && !coordinator.leaseOwner;
            const nativeSettlementDue = Boolean(coordinator.controlDeadlineAt && coordinator.controlDeadlineAt <= now);
            if (!nativeSettlementDue && (nativeOwnerLeaseAt || sameRunResumeScheduled)) {
              await tx.update(heartbeatRuns).set({ executionControlDeadlineAt: null }).where(eq(heartbeatRuns.id, run.id));
              return false;
            }
            if (nativeOwnerLeaseAt) {
              await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionFinalization);
              await tx.update(nativeRunFinalizations).set({ controlDeadlineAt: nativeOwnerLeaseAt })
                .where(eq(nativeRunFinalizations.runId, run.id));
              await tx.update(heartbeatRuns).set({ executionControlDeadlineAt: run.executionControlDeadlineAt ? nativeOwnerLeaseAt : null })
                .where(eq(heartbeatRuns.id, run.id));
              return false;
            }
          }
          await tx
            .update(heartbeatRuns)
            .set({ executionControlDeadlineAt: null })
            .where(eq(heartbeatRuns.id, run.id));
          if (
            [
              "succeeded",
              "failed",
              "cancelled",
              "timed_out",
              "interrupted",
            ].includes(run.status)
          ) {
            if (coordinator?.controlDeadlineAt)
              await tx
                .update(nativeRunFinalizations)
                .set({ controlDeadlineAt: null })
                .where(eq(nativeRunFinalizations.runId, run.id));
            return true;
          }
          // A persisted result belongs to the existing finalizer, not a replacement provider.
          if (coordinator?.resultId) {
            await notifyNativeFinalizationWork(tx, { companyId: run.companyId, runId: run.id });
            await tx
              .update(nativeRunFinalizations)
              .set({
                controlDeadlineAt: null,
                leaseOwner: null,
                leaseExpiresAt: null,
                updatedAt: now,
              })
              .where(eq(nativeRunFinalizations.runId, run.id));
            return true;
          }
          if (await hasLiveLegacyController(tx as unknown as Db, run)) {
            await tx
              .update(heartbeatRuns)
              .set({ executionControlDeadlineAt: run.controllerLeaseExpiresAt })
              .where(eq(heartbeatRuns.id, run.id));
            return false;
          }
          const cause = EXECUTION_FINALIZATION_DEADLINE_EXCEEDED;
          const nextAction = EXECUTION_FINALIZATION_DEADLINE_MESSAGE;
          // The deadline replaces the run's error code. Keep the earlier
          // diagnosis as its root cause, as the native finalizer does.
          const priorFailureCode = coordinator?.failureCode ?? run.errorCode;
          const recordsOriginalFailure = Boolean(priorFailureCode) && priorFailureCode !== cause &&
            typeof run.resultJson?.originalFailureCode !== "string";
          if (coordinator)
            await tx
              .update(nativeRunFinalizations)
              .set({
                phase: "terminal_failure",
                controlDeadlineAt: null,
                leaseOwner: null,
                leaseExpiresAt: null,
                recoveryState: "blocked",
                nextAttemptAt: null,
                failureCode: cause,
                failureDetail: {
                  ...coordinator.failureDetail,
                  nextAction,
                  recoveryOwner: { kind: "board" },
                },
                updatedAt: now,
              })
              .where(eq(nativeRunFinalizations.runId, run.id));
          await notifyInstructionCollection(tx, { companyId: run.companyId, runId: run.id });
          await notifyExternalAgentSettlement(tx, { companyId: run.companyId, runId: run.id });
          await notifyNativeEnvironmentSettlement(tx, { companyId: run.companyId, runId: run.id });
          await notifyCancelledWorkspacePreservation(tx, { companyId: run.companyId, runId: run.id });
          await notifyUnsafeWorkspaceExportRunChange(tx, run);
          await notifyExecutionRunWork(tx, { companyId: run.companyId, runId: run.id });
          const [updatedRun] = await tx
            .update(heartbeatRuns)
            .set({
              status: "failed",
              executionStatusDeliveryId: randomUUID(),
              finishedAt: now,
              ...(coordinator
                ? { nativePhase: "terminal_failure", nativePhaseUpdatedAt: now }
                : {}),
              errorCode: cause,
              error: nextAction,
              nextAction,
              ...(recordsOriginalFailure
                ? { resultJson: { ...run.resultJson, originalFailureCode: priorFailureCode } }
                : {}),
              updatedAt: now,
            })
            .where(eq(heartbeatRuns.id, run.id))
            .returning();
          if (updatedRun && updatedRun.status !== run.status) {
            terminalRunToReport = updatedRun;
          }
          await tx
            .update(agents)
            // A run settling records a heartbeat, as finalizeAgentStatus does, so
            // the changed-rows agent rule (recovery/changed-tasks.ts) does not
            // read it as a pause or resume and re-check the agent's whole backlog.
            .set({ status: "idle", lastHeartbeatAt: settledHeartbeat(now), updatedAt: now })
            .where(
              and(
                eq(agents.id, run.agentId),
                eq(agents.companyId, run.companyId),
                eq(agents.status, "running"),
                eq(agents.lifecycleState, "ready"),
                sql`not exists (select 1 from ${heartbeatRuns} where ${heartbeatRuns.agentId} = ${run.agentId} and ${heartbeatRuns.status} = 'running')`,
              ),
            );
          const nativeReviewContext = readNativeReviewAssignmentContext(run.contextSnapshot);
          const nativeReviewAssignment = nativeReviewContext && task
            ? await getNativeReviewAssignment(tx as unknown as Db, {
                companyId: run.companyId,
                issueId: task.id,
                agentId: run.agentId,
                contextSnapshot: nativeReviewContext,
              })
            : null;
          const review = task?.status === "in_review" ? parseIssueExecutionState(task.executionState) : null;
          const isCurrentReviewer = (review?.status === "pending" &&
            review.currentParticipant?.type === "agent" && review.currentParticipant.agentId === run.agentId)
            || nativeReviewAssignment?.interaction.status === "pending";
          if (
            !task ||
            (task.assigneeAgentId !== run.agentId && !isCurrentReviewer) ||
            ["done", "cancelled"].includes(task.status) ||
            (task.executionRunId && task.executionRunId !== run.id) ||
            (task.checkoutRunId && task.checkoutRunId !== run.id)
          ) {
            if (updatedRun) await preserveNativeFailedWorkspace(tx as unknown as Db, updatedRun);
            return true;
          }
          await notifyNativeStatusReassessment(tx, { companyId: task.companyId, issueId: task.id });
          await tx
            .update(issues)
            .set({ executionRunId: null, checkoutRunId: null, updatedAt: now })
            .where(eq(issues.id, task.id));
          await issueRecoveryActionService(
            tx as unknown as Db,
          ).upsertSourceScoped({
            companyId: run.companyId,
            sourceIssueId: task.id,
            kind: "active_run_watchdog",
            ownerType: "board",
            ownerAgentId: null,
            returnOwnerAgentId: task.assigneeAgentId,
            cause,
            fingerprint: `execution-control:${run.id}`,
            evidence: {
              runId: run.id,
              ...(isCurrentReviewer ? { reviewParticipantAgentId: run.agentId } : {}),
              originalFailureCode: coordinator?.failureCode ?? run.errorCode,
              providerOwnership: "unverified",
            },
            nextAction,
            wakePolicy: null,
            maxAttempts: 3,
            supersedeOnIdentityChange: true,
          });
          if (updatedRun) await preserveNativeFailedWorkspace(tx as unknown as Db, updatedRun);
          return true;
        });
        if (repaired) surfaced += 1;
        if (terminalRunToReport) void reportRunFailure(db, terminalRunToReport);
      } catch {
        logger.warn(
          { runId: candidate.runId },
          "Execution finalization reconciliation remains pending; continuing with other runs",
        );
      }
    }
  }));
  // Owners left on runs that already ended outside the native executor have no
  // control deadline; their expired lease is the due time.
  const releasedOwners = await releaseAbandonedNativeOwners(db, now).catch((error: unknown) => {
    logger.warn({ err: error }, "Abandoned native owner release remains pending");
    return 0;
  });
  return {
    scanned: due.length,
    surfaced,
    reaped: leaseReaping.reaped,
    summaryTerminalized: summaryReaping.terminalized,
    releasedOwners,
  };
}
