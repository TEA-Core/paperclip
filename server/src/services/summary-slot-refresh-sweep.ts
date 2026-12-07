import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueRecoveryActions, issues, summarySlots } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { instanceSettingsService } from "./instance-settings.js";
import {
  queueIssueAssignmentWakeup,
  type IssueAssignmentWakeupDeps,
} from "./issue-assignment-wakeup.js";
import { summarySlotService } from "./summary-slots.js";
import { generationWroteSlotSql, releaseSummarySlotBinding } from "./summary-slot-finalization.js";
import type {
  SummarySlotKey,
  SummarySlotScopeKind,
  SummarySlotStatus,
} from "@paperclipai/shared";

/**
 * Summary-slot refresh sweep (SUP-12426, shape 2).
 *
 * Summary generation is gated to board operators in
 * `routes/summary-slots.ts` (`assertCanGenerateSummary`), so there is no
 * non-board path that can ask a slot to regenerate. As a result a stale slot
 * (never generated, or generated more than the staleness threshold ago) and a
 * failed slot can never be re-claimed: the only writer is the board, and the
 * board's manual trigger requires a board-typed credential. This sweep
 * recovers that path the same way the carrier-promotion and
 * done-close-landing backstops do: it is fired by the heartbeat tick every
 * 30s and a min-interval gate makes every non-due tick a cheap no-op.
 *
 * A candidate is:
 *   - a `failed` slot (always retried), or
 *   - a `generating` slot (the service re-checks the linked issue: an active,
 *     progressing issue means in-flight and is left alone; a dead/wedged issue
 *     is re-claimed — see below), or
 *   - an `idle` slot that is stale: `lastGeneratedAt` is null, or older than
 *     the staleness threshold (`SUMMARY_SLOT_REFRESH_STALE_MS`, default 24h;
 *     12h for `workspaces_overview` slots, SUP-20900). Fresh idle slots are
 *     excluded at the query so a recently-written summary is never re-fired.
 *
 * For each candidate the sweep calls `summarySlotService(db).generate` at the
 * service layer — the exact consume-contract that the HTTP route uses. For a fresh
 * claim it records the route-equivalent `summary_slot.generate_requested`
 * activity entry and fires the same assignment wakeup the route fires so the
 * Summarizer claims it. For a slot that is already `generating` with an active,
 * progressing issue it does not re-fire `generate`, but re-delivers the
 * assignee wake so a wake that was rejected on the minting tick is retried
 * instead of leaving the slot stranded unwoken — EXCEPT when the linked
 * generation issue has already written the slot's surviving revision
 * (SUP-22977): that wake would re-run a completed generation, so it is skipped
 * and the tick is a no-op read for that slot. The route's board gate is left
 * untouched: this path is board-side, in-process, and does not introduce any
 * new credential or auth branch.
 *
 * Wedged-generation recovery (SUP-15764): `generate` treats a `generating`
 * slot as in-flight while its generation issue is *active* (`status` not in
 * `{done, cancelled}`), and `blocked` counts as active. A slot pinned behind a
 * permanently-`blocked` generation issue would otherwise be re-woken on every
 * due tick, forever, and logged nothing. Before claiming such a `generating`
 * candidate the sweep classifies it as *wedged* when ANY of:
 *   - its generation issue is `blocked` and carries an active recovery action
 *     in status `escalated` (`reason: "blocked_escalated_recovery"`), or
 *   - its generation issue is `blocked` at all (`reason:
 *     "blocked_generation_parked"`, SUP-22977) — parked is parked with or
 *     without an escalation trail; while a blocked generation holds the claim,
 *     the sweep can neither mint the next hour's generation nor let the slot
 *     serve a fresher revision, and the hourly re-wake burned summarizer runs
 *     against an already-written deliverable; or
 *   - the linked generation issue has made no progress for longer than the
 *     bounded, env-tunable window `SUMMARY_SLOT_REFRESH_WEDGED_MS` (default
 *     6h) (`reason: "generating_age_exceeded"`). Progress is measured off the
 *     issue's own `updatedAt`, not the slot row's: the slot row stops moving
 *     the moment it flips to `generating`, while the issue keeps a live
 *     progress clock. When the linked issue row is missing the slot's own
 *     `updatedAt` is the fallback.
 * A wedged slot is re-claimed: the sweep clears the stale `generating` link (a
 * compare-and-set, so a race with a concurrent claim never clobbers newer state)
 * so `generate` mints a fresh issue instead of short-circuiting to
 * `alreadyGenerating`, and records a `summary_slot.generate_requested` entry
 * flagged `wedgedRecovery: true` so the recovery is visible in the activity
 * log instead of a silent strand. A slot that is merely in-flight (its issue
 * progressing or recently updated) is never re-claimed, so live generations
 * are not thrashed.
 *
 * Completed-generation release (SUP-23039): before the wedged classification,
 * a `generating` candidate whose discovery SELECT says its generation issue
 * already wrote the slot's surviving revision (`wroteSurvivingRevision`) and
 * whose issue is non-terminal with no live run and no active/escalated
 * recovery action is COMPLETE — the deliverable landed, and a `record_only`
 * generation card can never emit the close form the terminal finalizer keys
 * off, so the binding is released to `idle` right here
 * (`releaseSummarySlotBinding`, same identity predicate, compare-and-set) and
 * no fresh generation is minted. Without this, a parked written generation is
 * re-minted every sweep hour, burning a summarizer run against an
 * already-written deliverable and parking a fresh un-closable card each time.
 * The read path (`summary-slots.ts` `isDeadGenerationBinding`) mirrors the
 * same release so a board read self-heals the tile as soon as the run
 * terminates instead of after `DEAD_GENERATION_GRACE_MS`.
 *
 * Two safeguards make that re-claim safe (round-3 review fixes):
 *   - The clear is *progress-guarded*: it re-reads the linked issue's progress
 *     timestamp immediately before clearing and folds the same "has the issue
 *     advanced since we classified it" condition into the clear's compare-and-set
 *     so that, even in the gap between classification and the write, a clear that
 *     would clobber a just-progressed live generation matches 0 rows and no-ops.
 *     The slot stays `generating` and is treated as in-flight on that tick.
 *   - The clear + `generate` is *failure-safe*: the clear commits `idle` before
 *     `generate` runs, so if `generate` then throws the slot would be left `idle`
 *     with a recent `lastGeneratedAt` and drop out of the idle-staleness arm of the
 *     candidate query (a silent strand). The sweep therefore restores candidacy by
 *     compare-and-set marking the slot `failed` (always retried) whenever a wedged
 *     clear was issued and `generate` did not land. The restore is itself guarded on
 *     the post-clear `idle` state, so it can never clobber a slot that already
 *     re-claimed and flipped back to `generating`.
 */

const DEFAULT_STALE_MS = 24 * 60 * 60 * 1000;
// The workspaces overview is the one slot class the board expects fresher than a
// day (SUP-20900); every other class keeps DEFAULT_STALE_MS.
const DEFAULT_WORKSPACES_OVERVIEW_STALE_MS = 12 * 60 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_WEDGED_MS = 6 * 60 * 60 * 1000;

export const SUMMARY_SLOT_REFRESH_ACTOR_ID = "system:summary-slot-refresh";

/** Generation issues in these statuses are terminal and owned by the finalizer/read-path reclaim. */
const TERMINAL_ISSUE_STATUSES = new Set<string>(["done", "cancelled"]);

export interface SummarySlotRefreshSweepOptions {
  /** How old (ms since `lastGeneratedAt`) a summary must be before it counts as stale. */
  staleMs?: number;
  /** Minimum spacing between actual measurement runs. */
  sweepIntervalMs?: number;
  /**
   * How long (ms since `updatedAt`) a `generating` slot may stay pinned behind
   * its generation issue before the sweep treats it as wedged and re-claims it,
   * even if the issue is not `blocked`. Read from `SUMMARY_SLOT_REFRESH_WEDGED_MS`
   * when omitted (default 6h).
   */
  wedgedMs?: number;
  now?: () => Date;
  /**
   * The heartbeat wakeup dispatcher. Injected so the sweep can wake the
   * Summarizer to claim each freshly-minted generation task — the same wake
   * the HTTP route fires after `generate`. When omitted (e.g. in unit tests),
   * generation tasks are still created but not explicitly woken.
   */
  wakeup?: IssueAssignmentWakeupDeps["wakeup"];
}

export interface SummarySlotRefreshSweepResult {
  /** False when the min-interval gate short-circuited the tick (no-op). */
  due: boolean;
  /** True when the instance `experimental.enableSummaries` gate passed; false means the tick was a settings no-op. */
  summariesEnabled: boolean;
  /** Slots selected this tick that needed a generation claim. */
  candidates: number;
  /** Slots whose `generate` minted a fresh task AND whose assignee wake was delivered (or no wake dispatcher was configured). */
  claimed: number;
  /** Slots already in flight: a live generation issue existed, so no re-fire; the assignee wake is re-delivered so a previously-rejected wake is retried. */
  inFlight: number;
  /**
   * Slots whose generation already completed its deliverable (wrote the
   * surviving revision) with a dead run: the binding was released to `idle`
   * and no fresh generation was minted (SUP-23039).
   */
  released: number;
  /** Slots whose `generate`, its assignee wake, or an in-flight re-wake threw (Summarizer not configured, target gone, wake rejected, etc.); retried next sweep. */
  failed: number;
}

type SummarySlotRefreshCandidate = {
  companyId: string;
  scopeKind: SummarySlotScopeKind;
  slotKey: SummarySlotKey;
  scopeId: string | null;
  status: SummarySlotStatus;
  generatingIssueId: string | null;
  updatedAt: Date;
  /**
   * Whether the linked generation issue already wrote the slot's surviving
   * revision (identity-based: slot document -> latest revision -> creating
   * run's context snapshot issue id). Computed in the discovery SELECT
   * (SUP-22977); `null`/`false`/missing means "not written (or unknown)", and
   * the sweep fails open by re-delivering the wake.
   */
  wroteSurvivingRevision?: boolean | null;
};

/** Why a `generating` candidate was classified as wedged and re-claimed. */
type WedgedReason =
  | "blocked_escalated_recovery"
  | "blocked_generation_parked"
  | "generating_age_exceeded";

/** Reads a positive-integer millisecond env var, falling back to `fallbackMs` on missing or invalid values. */
function readMsEnv(name: string, fallbackMs: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallbackMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallbackMs;
}

/** Session task key mirroring `summarySlotSessionTaskKey` in routes/summary-slots.ts. */
function summarySlotRefreshTaskKey(c: SummarySlotRefreshCandidate): string {
  return `summary-slot:${c.companyId}:${c.scopeKind}:${c.scopeId ?? "company"}:${c.slotKey}`;
}

/**
 * Builds the summary-slot refresh sweep service. `sweep` is meant to be fired
 * by the heartbeat tick every 30s; the min-interval gate inside makes
 * non-due ticks cheap no-ops.
 */
export function createSummarySlotRefreshSweepService(
  db: Db,
  opts: SummarySlotRefreshSweepOptions = {},
) {
  const staleMs = opts.staleMs ?? readMsEnv("SUMMARY_SLOT_REFRESH_STALE_MS", DEFAULT_STALE_MS);
  const sweepIntervalMs =
    opts.sweepIntervalMs ?? readMsEnv("SUMMARY_SLOT_REFRESH_SWEEP_INTERVAL_MS", DEFAULT_SWEEP_INTERVAL_MS);
  const wedgedMs = opts.wedgedMs ?? readMsEnv("SUMMARY_SLOT_REFRESH_WEDGED_MS", DEFAULT_WEDGED_MS);
  const now = opts.now ?? (() => new Date());
  let lastRunAt: number | null = null;

  /** Runs one sweep pass: gate on cadence, check the summaries flag, then discover and claim. */
  async function sweep(): Promise<SummarySlotRefreshSweepResult> {
    const checkedAt = now();
    // The heartbeat tick fires every 30s; generation is expensive, so every
    // non-due tick is a no-op.
    if (lastRunAt !== null && checkedAt.getTime() - lastRunAt < sweepIntervalMs) {
      return { due: false, summariesEnabled: false, candidates: 0, claimed: 0, inFlight: 0, released: 0, failed: 0 };
    }
    lastRunAt = checkedAt.getTime();

    const experimental = await instanceSettingsService(db).getExperimental();
    if (experimental.enableSummaries !== true) {
      return { due: true, summariesEnabled: false, candidates: 0, claimed: 0, inFlight: 0, released: 0, failed: 0 };
    }

    const result: SummarySlotRefreshSweepResult = {
      due: true,
      summariesEnabled: true,
      candidates: 0,
      claimed: 0,
      inFlight: 0,
      released: 0,
      failed: 0,
    };

    const staleCutoff = new Date(checkedAt.getTime() - staleMs);
    const overviewStaleCutoff = new Date(checkedAt.getTime() - DEFAULT_WORKSPACES_OVERVIEW_STALE_MS);
    const candidates = await db
      .select({
        companyId: summarySlots.companyId,
        scopeKind: summarySlots.scopeKind,
        slotKey: summarySlots.slotKey,
        scopeId: summarySlots.scopeId,
        status: summarySlots.status,
        generatingIssueId: summarySlots.generatingIssueId,
        updatedAt: summarySlots.updatedAt,
        wroteSurvivingRevision: sql<boolean>`${generationWroteSlotSql(
          summarySlots.companyId,
          summarySlots.generatingIssueId,
        )}`,
      })
      .from(summarySlots)
      .where(
        or(
          eq(summarySlots.status, "failed"),
          eq(summarySlots.status, "generating"),
          and(
            eq(summarySlots.status, "idle"),
            or(
              isNull(summarySlots.lastGeneratedAt),
              and(
                eq(summarySlots.scopeKind, "workspaces_overview"),
                lt(summarySlots.lastGeneratedAt, overviewStaleCutoff),
              ),
              and(
                ne(summarySlots.scopeKind, "workspaces_overview"),
                lt(summarySlots.lastGeneratedAt, staleCutoff),
              ),
            ),
          ),
        ),
      );

    if (candidates.length === 0) return result;

    const slotService = summarySlotService(db);

    /**
     * Delivers the assignee wake for a (fresh or in-flight) generation issue,
     * mirroring the HTTP route. Rethrows when the wake is rejected so the caller
     * can count it a failure and retry on the next sweep instead of silently
     * claiming a slot whose Summarizer was never woken.
     */
    async function fireWakeFor(
      generatingIssue: { id: string; assigneeAgentId?: string | null; status: string },
      taskKey: string,
    ): Promise<void> {
      if (!opts.wakeup) return;
      await queueIssueAssignmentWakeup({
        heartbeat: { wakeup: opts.wakeup },
        issue: {
          id: generatingIssue.id,
          assigneeAgentId: generatingIssue.assigneeAgentId ?? null,
          status: generatingIssue.status,
        },
        reason: "summary_slot_generation_requested",
        mutation: "summary_slot.generate",
        contextSource: "summary-slot-refresh-sweep",
        requestedByActorType: "system",
        taskKey,
        // Mirror the HTTP route (routes/summary-slots.ts): a rejected assignee
        // wake must surface as a failure, not resolve silently. Without this the
        // helper logs-and-resolves on a rejected wake and this tick would count a
        // claim for a slot whose Summarizer was never woken.
        rethrowOnError: true,
      });
    }

    /**
     * Decides whether a `generating` candidate is wedged behind a
     * non-progressing generation issue (SUP-15764). Independent rules, any of
     * which marks the slot for re-claim:
     *   - the generation issue is `blocked` and has an active recovery action
     *     in status `escalated` — definitively parked on a human, so it will
     *     never progress on its own; or
     *   - the generation issue is `blocked` at all (SUP-22977) — a parked
     *     generation holds the claim hostage with the same effect, whether or
     *     not an escalation trail exists; or
     *   - the generation has made no progress for the bounded `wedgedMs`
     *     window. Progress is measured off the linked issue's `updatedAt` (the
     *     issue is what is actually doing the work), NOT the slot row's
     *     `updatedAt`: the slot row stops moving the moment it flips to
     *     `generating`, so measuring off it would re-claim a slot whose issue
     *     was just updated to `in_review` (thrash a live generation). When the
     *     linked issue row is missing we fall back to the slot's `updatedAt`.
     * A slot whose issue is merely active and recent (e.g. `in_review` just
     * updated) is NOT wedged, so live generations are left alone.
     *
     * Also returns `observedUpdatedAt` — the linked issue's progress timestamp as
     * read here — so the caller's clear can re-validate (and fold into its own
     * compare-and-set) that the issue has not progressed since this classification.
     */
    async function classifyGeneratingCandidate(
      candidate: SummarySlotRefreshCandidate,
      checkedAt: Date,
    ): Promise<{
      wedged: boolean;
      reason: WedgedReason | null;
      supersededIssueId: string | null;
      observedUpdatedAt: Date | null;
    }> {
      const supersededIssueId = candidate.generatingIssueId;
      const issue = supersededIssueId
        ? await db
            .select({ status: issues.status, updatedAt: issues.updatedAt })
            .from(issues)
            .where(and(eq(issues.id, supersededIssueId), eq(issues.companyId, candidate.companyId)))
            .then((rows) => rows[0] ?? null)
        : null;
      const observedUpdatedAt = issue?.updatedAt ?? null;

      // Rule 1: definitively parked on a human.
      if (supersededIssueId && issue?.status === "blocked") {
        const escalated = await db
          .select({ id: issueRecoveryActions.id })
          .from(issueRecoveryActions)
          .where(
            and(
              eq(issueRecoveryActions.companyId, candidate.companyId),
              eq(issueRecoveryActions.sourceIssueId, supersededIssueId),
              eq(issueRecoveryActions.status, "escalated"),
            ),
          )
          .then((rows) => rows.length > 0);
        if (escalated) {
          return { wedged: true, reason: "blocked_escalated_recovery", supersededIssueId, observedUpdatedAt };
        }
        // SUP-22977: a generation issue parked `blocked` WITHOUT an escalated
        // recovery action is just as parked — nothing progresses it but a human
        // (or the assignee unblocking it), and while it holds the claim the
        // sweep can neither mint the next generation nor let the slot serve a
        // fresher one. The escalated check above only distinguished the reason
        // for telemetry; both branches reclaim the slot. A parked generation
        // that later resumes and writes fails closed against the slot's write
        // identity guard (the claim was superseded), so releasing here is safe.
        return { wedged: true, reason: "blocked_generation_parked", supersededIssueId, observedUpdatedAt };
      }

      // Rule 2: no progress for the bounded window, clocked off the linked
      // generation issue's progress timestamp; fall back to the slot row only
      // when the linked issue is missing.
      const progressAt = issue?.updatedAt ?? candidate.updatedAt;
      if (progressAt && checkedAt.getTime() - progressAt.getTime() > wedgedMs) {
        return { wedged: true, reason: "generating_age_exceeded", supersededIssueId, observedUpdatedAt };
      }
      return { wedged: false, reason: null, supersededIssueId, observedUpdatedAt };
    }

    /**
     * Releases a generation binding whose deliverable already landed
     * (SUP-23039). Discovery projected `wroteSurvivingRevision` (the
     * generation-identity chain: slot document -> latest revision -> writing
     * run's context snapshot issue id), and the linked generation issue is
     * non-terminal with no live run and no active/escalated recovery action —
     * the same guards as the read-path reclaim. Such a generation is COMPLETE:
     * the slot's surviving revision was written by this generation's run, and
     * no close form is required to prove it (a `record_only` generation card
     * can never emit one). Pre-SUP-23039, the wedged classification treated a
     * parked written generation like any other parked claim and re-minted a
     * fresh generation every sweep, burning a summarizer run per hour against
     * an already-written deliverable and parking a new un-closable
     * `record_only` card each time.
     *
     * The release reuses `releaseSummarySlotBinding` so the idle/failed
     * decision is the same shared identity predicate the terminal finalizer
     * and the read-path reclaim use (written -> `idle`). The write is
     * compare-and-set (still `generating` behind this exact issue), so a slot
     * already released or re-claimed in a race matches 0 rows and the newer
     * state is never clobbered. Returns true when the release write was issued
     * (the caller must skip `generate` for that slot this tick).
     */
    async function releaseWrittenGenerationDeliverable(
      candidate: SummarySlotRefreshCandidate,
    ): Promise<boolean> {
      if (!candidate.wroteSurvivingRevision || !candidate.generatingIssueId) return false;
      const issue = await db
        .select({
          status: issues.status,
          executionRunId: issues.executionRunId,
          checkoutRunId: issues.checkoutRunId,
        })
        .from(issues)
        .where(and(eq(issues.id, candidate.generatingIssueId), eq(issues.companyId, candidate.companyId)))
        .then((rows) => rows[0] ?? null);
      // A terminal issue is owned by the terminal-transition finalizer / the
      // read-path reclaim; a live run means the generation is still working and
      // may still be finishing.
      if (
        !issue ||
        TERMINAL_ISSUE_STATUSES.has(issue.status) ||
        issue.executionRunId ||
        issue.checkoutRunId
      ) {
        return false;
      }
      // An active or escalated recovery action owns the issue's next step —
      // the same statuses `getActiveForIssue` treats as in-flight (ADR-093 D2).
      const activeRecovery = await db
        .select({ id: issueRecoveryActions.id })
        .from(issueRecoveryActions)
        .where(
          and(
            eq(issueRecoveryActions.companyId, candidate.companyId),
            eq(issueRecoveryActions.sourceIssueId, candidate.generatingIssueId),
            inArray(issueRecoveryActions.status, ["active", "escalated"]),
          ),
        )
        .then((rows) => rows.length > 0);
      if (activeRecovery) return false;
      await releaseSummarySlotBinding(
        db,
        { id: candidate.generatingIssueId, companyId: candidate.companyId },
        "Summary generation task stopped before writing a summary.",
      );
      return true;
    }

    /**
     * Clears a wedged slot's stale `generating` link so the next `generate` call
     * mints a fresh generation issue instead of short-circuiting to
     * `alreadyGenerating` (the dedupe in `summarySlotService.generate` only
     * guards `status === "generating" && generatingIssueId`). This is the
     * minimal, in-process recovery write the board-side sweep owns; it never
     * touches `lastGeneratedAt` or `documentId`.
     *
     * Returns `true` when the clear write was issued, `false` when it was aborted
     * because the linked generation issue progressed between classification and
     * the clear (in which case the slot is live in-flight and must not be clobbered).
     *
     * Compare-and-set, and progress-guarded (round-3 fix): the write is guarded by
     * the slot still being in the exact state the sweep discovered — `status ===
     * "generating"` behind the SAME `generatingIssueId`. Before the write it
     * re-reads the linked issue's progress timestamp and, if that timestamp has
     * advanced past the value `classifyGeneratingCandidate` observed
     * (`observedUpdatedAt`), aborts without writing — the generation progressed in
     * the gap, so it is in-flight, not wedged. The same "has the issue advanced"
     * condition is also folded into the compare-and-set as a `NOT EXISTS` so that
     * even the re-read-to-write gap cannot clobber a just-progressed generation.
     * If a write or a newer generation claim landed in that gap instead, the
     * guard matches 0 rows and the newer state is left untouched (never clobber a
     * live claim back to `idle`).
     */
    async function clearStaleGenerationLink(
      candidate: SummarySlotRefreshCandidate,
      checkedAt: Date,
      observedUpdatedAt: Date | null,
    ): Promise<boolean> {
      // Re-validate immediately before the write: if the linked generation issue
      // advanced its progress timestamp since we classified it, it is live
      // in-flight — do not clobber it. (A missing row is not "progress": the FK
      // would have nulled the link, so the compare-and-set below is a no-op.)
      if (candidate.generatingIssueId && observedUpdatedAt) {
        const reRead = await db
          .select({ updatedAt: issues.updatedAt })
          .from(issues)
          .where(and(eq(issues.id, candidate.generatingIssueId), eq(issues.companyId, candidate.companyId)))
          .then((rows) => rows[0] ?? null);
        if (reRead && reRead.updatedAt.getTime() > observedUpdatedAt.getTime()) {
          return false;
        }
      }

      // Fold the issue-progress condition into the atomic compare-and-set so the
      // re-read-to-write gap is also guarded: the slot is only cleared while the
      // linked issue's progress timestamp has not advanced past `observedUpdatedAt`.
      const issueUnchangedGuard =
        candidate.generatingIssueId && observedUpdatedAt
          ? sql`NOT EXISTS (
              SELECT 1
              FROM issues
              WHERE id = ${candidate.generatingIssueId}
                AND updated_at > ${observedUpdatedAt.toISOString()}::timestamptz
            )`
          : undefined;

      await db
        .update(summarySlots)
        .set({
          status: "idle",
          generatingIssueId: null,
          failureReason: null,
          updatedAt: checkedAt,
        })
        .where(
          and(
            eq(summarySlots.companyId, candidate.companyId),
            eq(summarySlots.scopeKind, candidate.scopeKind),
            eq(summarySlots.slotKey, candidate.slotKey),
            eq(summarySlots.status, "generating"),
            candidate.scopeId === null ? isNull(summarySlots.scopeId) : eq(summarySlots.scopeId, candidate.scopeId),
            candidate.generatingIssueId === null
              ? isNull(summarySlots.generatingIssueId)
              : eq(summarySlots.generatingIssueId, candidate.generatingIssueId),
            issueUnchangedGuard,
          ),
        );
      return true;
    }

    /**
     * Restores a wedged slot to candidacy after a `generate` that threw following
     * the stale-link clear. The clear commits `status: "idle"` before `generate`
     * runs; if `generate` then throws, the slot would be left `idle` with a recent
     * `lastGeneratedAt` and drop out of the idle-staleness arm of the candidate
     * query — a silent strand (round-3 fix). Marking it `failed` (always retried)
     * forces it back into candidacy next sweep without touching `lastGeneratedAt`
     * or `documentId`.
     *
     * Compare-and-set on the post-clear state (`status === "idle"` with no
     * `generatingIssueId`): if `generate` actually succeeded and re-claimed the
     * slot (now `generating` with a fresh issue), the guard matches 0 rows and the
     * fresh claim is never clobbered back to `failed`.
     */
    async function restoreSlotCandidacy(candidate: SummarySlotRefreshCandidate, checkedAt: Date): Promise<void> {
      await db
        .update(summarySlots)
        .set({
          status: "failed",
          failureReason: "summary-slot-refresh-sweep: wedged re-claim threw; retry next sweep",
          generatingIssueId: null,
          updatedAt: checkedAt,
        })
        .where(
          and(
            eq(summarySlots.companyId, candidate.companyId),
            eq(summarySlots.scopeKind, candidate.scopeKind),
            eq(summarySlots.slotKey, candidate.slotKey),
            eq(summarySlots.status, "idle"),
            isNull(summarySlots.generatingIssueId),
            candidate.scopeId === null ? isNull(summarySlots.scopeId) : eq(summarySlots.scopeId, candidate.scopeId),
          ),
        );
    }

    for (const candidate of candidates) {
      result.candidates += 1;
      let wedgedRecovery: { reason: WedgedReason; supersededIssueId: string | null } | null = null;
      let clearIssued = false;
      try {
        // A `generating` slot pinned behind a non-progressing issue would
        // otherwise be re-woken on every due tick and logged nothing
        // (SUP-15764). Classify it; if it is wedged, clear the stale link so the
        // `generate` below re-claims the slot with a fresh issue instead of
        // returning `alreadyGenerating`. The clear is progress-guarded: if the
        // linked issue advanced since classification it aborts, the slot stays
        // `generating`, and the `generate` below dedupes to in-flight.
        if (candidate.status === "generating") {
          // SUP-23039: a generation whose deliverable already landed and whose
          // run is dead is complete — release the binding to `idle` and skip
          // the wedged classification / re-mint entirely. While the generation
          // is still working (live run) or a recovery ladder owns it, this
          // returns false and the classification below proceeds unchanged.
          if (candidate.wroteSurvivingRevision) {
            const released = await releaseWrittenGenerationDeliverable(candidate);
            if (released) {
              result.released += 1;
              continue;
            }
          }
          const verdict = await classifyGeneratingCandidate(candidate, checkedAt);
          if (verdict.wedged && verdict.reason) {
            clearIssued = await clearStaleGenerationLink(candidate, checkedAt, verdict.observedUpdatedAt);
            if (clearIssued) {
              wedgedRecovery = { reason: verdict.reason, supersededIssueId: verdict.supersededIssueId };
            }
          }
        }

        const res = await slotService.generate(
          {
            companyId: candidate.companyId,
            scopeKind: candidate.scopeKind,
            slotKey: candidate.slotKey,
            scopeId: candidate.scopeId,
          },
          { agentId: null, userId: null, runId: null },
        );
        if (res.alreadyGenerating) {
          // A live generation issue already owns this slot: do not re-fire
          // `generate` (no second issue). But re-deliver the assignee wake — a
          // wake that was rejected on the tick that minted the issue would
          // otherwise strand the slot: it stays `generating` with an active
          // issue, so it is a candidate on every sweep, and without a re-wake the
          // Summarizer is never told to claim it. A rejected re-wake throws into
          // the catch below and counts `failed`, so the slot is retried, not
          // stranded.
          //
          // SUP-22977: skip the re-wake when THIS generation issue already wrote
          // the slot's surviving revision. The wake re-runs the assignee, and a
          // completed write re-fired hourly just burns summarizer runs against a
          // generation whose deliverable already landed (observed live: three
          // wakes for one written revision while the served header froze). The
          // written check is identity-based (slot document -> latest revision ->
          // creating run's context snapshot issue id), computed in the discovery
          // SELECT; a revision landing between discovery and here misses the
          // guard once and is caught on the next tick, and a missing/unknown
          // link fails open to the pre-existing re-wake behavior.
          if (!candidate.wroteSurvivingRevision) {
            await fireWakeFor(res.generatingIssue, summarySlotRefreshTaskKey(candidate));
          }
          // In-flight only when the re-wake was delivered (or no dispatcher is
          // configured, or the wake was skipped because the generation already
          // wrote the slot); a rejected re-wake lands in the catch -> `failed`.
          result.inFlight += 1;
          continue;
        }
        // Fresh claim: a generation issue was minted and the slot flipped to
        // `generating`. Record the route-equivalent audit entry (AGENTS.md:
        // "activity logging for mutating actions") before firing the wake, so
        // the claim is audited even if the wake then fails. A wedged re-claim
        // is flagged so the recovery is visible in the log instead of a silent
        // strand.
        await logActivity(db, {
          companyId: candidate.companyId,
          actorType: "system",
          actorId: SUMMARY_SLOT_REFRESH_ACTOR_ID,
          action: "summary_slot.generate_requested",
          entityType: "summary_slot",
          entityId: res.slot.id,
          issueId: res.generatingIssue.id,
          details: {
            scopeKind: res.slot.scopeKind,
            scopeId: res.slot.scopeId,
            slotKey: res.slot.slotKey,
            generatingIssueId: res.generatingIssue.id,
            alreadyGenerating: res.alreadyGenerating,
            source: "summary-slot-refresh-sweep",
            ...(wedgedRecovery
              ? {
                  wedgedRecovery: true,
                  wedgedReason: wedgedRecovery.reason,
                  supersededGenerationIssueId: wedgedRecovery.supersededIssueId,
                }
              : {}),
          },
        });
        await fireWakeFor(res.generatingIssue, summarySlotRefreshTaskKey(candidate));
        // Count the claim only after the wake has been delivered (or no wake
        // dispatcher was configured). A rejected wake throws and lands in the
        // catch below, so it counts `failed` and is retried next sweep — never
        // a false `claimed`.
        result.claimed += 1;
      } catch (err) {
        // A wedged clear already committed `status: "idle"` before `generate` ran,
        // so a throw here would otherwise leave the slot `idle` with a recent
        // `lastGeneratedAt` and out of the idle-staleness arm of the candidate
        // query — a silent strand. Restore candidacy (compare-and-set to
        // `failed`) so the slot is re-claimed next sweep. The restore is guarded
        // on the post-clear `idle` state, so it is a no-op when `generate` actually
        // succeeded and re-claimed the slot. Best-effort: a failed restore is
        // logged, not allowed to abort the sweep.
        if (clearIssued) {
          await restoreSlotCandidacy(candidate, checkedAt).catch((restoreErr) => {
            logger.warn(
              {
                err: restoreErr,
                actorId: SUMMARY_SLOT_REFRESH_ACTOR_ID,
                companyId: candidate.companyId,
                scopeKind: candidate.scopeKind,
                slotKey: candidate.slotKey,
              },
              "summary slot refresh sweep: candidacy restore after wedged clear failed",
            );
          });
        }
        result.failed += 1;
        logger.warn(
          { err, actorId: SUMMARY_SLOT_REFRESH_ACTOR_ID, companyId: candidate.companyId, scopeKind: candidate.scopeKind, slotKey: candidate.slotKey },
          "summary slot refresh sweep: generate failed; will retry next sweep",
        );
      }
    }

    return result;
  }

  return { sweep };
}
