import { and, eq, gte, inArray, lte, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, companies, issues } from "@paperclipai/db";
import type { IssueUnblockDescriptor } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { ISSUE_VERSION_CONFLICT_CODE, issueService } from "./issues.js";
import { childCarrierStampBlock } from "./child-carrier-attribution.js";
import {
  createAuthorityGuard,
  openArmRecord,
  disableAutoMerge,
  keepAutoMergeDisarmPending,
  enableAutoMerge,
  fetchGitHubNodeId,
  isGitHubTokenResolution,
  resolveCardPullRequest,
  resolveGitHubTokenForRepo,
  resolveLinkedPullRequestsWithState,
  fetchHeadViaTokenCandidates,
  fetchHeadApprovedStatusViaTokenCandidates,
  fetchLastMergeQueueEjectionViaTokenCandidates,
  consumableReleaseStatusId,
  narrowToDelivered,
  notDeliveredReasonForPr,
  resolveGitHubTokenCandidatesForRepo,
  verifyMergedPullRequestOnBaseBranch,
  resolveCardDeliveryBaseRef,
  MERGE_ARMING_REFUSED_ON_CLOSE_ACTION,
  type LinkedPullRequest,
} from "./merge-arming.js";
import { loadOwnPullRequestPredicate, unpaidLandingDebt } from "./done-transition-guard.js";
import { createGitHubExternalObjectProvider } from "./github-external-object-provider.js";
import {
  isSharedCarrierRefusal,
  resolveCarrierOwner,
  issueInBlockerClosure,
  listNonTerminalRootCauseBlockers,
} from "./blocker-closure.js";
import type {
  ExternalObjectResolveResult,
  ExternalObjectResolver,
} from "./external-objects.js";

/**
 * Backstop sweep for decision-carried `done` closes (SUP-13352).
 *
 * The SUP-13207 board direction B exemption lets a review approval land `done`
 * while its linked PRs are still open, because the approval is exactly what
 * arms the merge. Nothing after that transition checks that the armed merge
 * actually LANDED: an hourly re-arm sweep re-arms merges but never audits
 * closed-unmerged PRs on already-`done` issues (measured 2026-08-18: SUP-13326
 * sat `done` with #3158 closed-unmerged and the branch deleted).
 *
 * This sweep periodically finds decision-carried skips recorded by the
 * done-transition guard, measures the linked PRs live, and emits an audit row
 * per (issue, PR): `issue.done_close_landing_confirmed` when merged,
 * `issue.done_close_landing_failed` when closed-unmerged or still open past
 * the grace window (the latter also gets a system comment + assignee wake,
 * because a comment alone never wakes a closed/done issue). Unmeasurable PRs
 * are deferred to a later sweep — nothing unmeasured is ever reported.
 *
 * A card's own closed-unmerged PR with no merged own sibling is a lost
 * deliverable: the done card is parked `blocked` with a board-owned unblock
 * descriptor (SUP-26042), so the board keeps a button instead of a terminal
 * `done`.
 *
 * A card's own live open draft past grace is not failed: the card is parked
 * `blocked` with a `gh pr ready` step (see docs/approval-final-delivery-preflight.md,
 * "Done-close draft safety").
 */

const DEFAULT_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
// SUP-15953: the re-enqueue leg gets its OWN eligibility window. The landing
// VERDICT must wait the full DEFAULT_GRACE_MS (24h) — a merge deserves time to
// land before it is called failed — but a queue EJECTION happens in minutes, and
// a 24h gate on the re-enqueue leg left the platform with no re-arm path at all
// for the first day (support-RE filled the hole by hand, cycle after cycle). One
// sweep interval is the floor: an ejected PR is visible to the re-enqueue leg a
// sweep or two after it is ejected, while the verdict still waits its full 24h.
const DEFAULT_REENQUEUE_GRACE_MS = 60 * 60 * 1000;
// A PR re-enqueued into the merge queue can be EJECTED by the queue (failing
// checks, conflicts, behind the base branch) and left `open` again — in which
// case the confirm/failed/escalated branches are all unreachable for it. So the
// "already re-enqueued, skip" behavior is bounded to this many total re-enqueue
// attempts PER PULL REQUEST (company-wide): beyond it, a still-open PR is
// re-examined on the next sweep and escalates instead of being re-enqueued
// (or skipped) forever.
//
// The bound is on the PR, NOT on (issue, PR). A shared carrier PR can be linked
// from N `done` sibling cards, and scoping the counter to the issue would give
// each sibling its own quota of 3 — an effective bound of 3xN that grows with
// every sibling that closes `done` (measured 2026-09-07: 3 cards / 5 adds on
// #3443). So the cap and the single escalation are counted across the whole
// company on the PR key (see sweepCandidate). The hourly sweep interval spaces
// the attempts out; the cap bounds the total PER PR, so the sweep cannot
// re-enqueue in a tight loop.
export const MAX_REENQUEUE_ATTEMPTS = 3;

export const DONE_CLOSE_LANDING_ACTOR_ID = "system:done-close-landing-backstop";
export const DONE_CLOSE_LANDING_CONFIRMED_ACTION = "issue.done_close_landing_confirmed";
export const DONE_CLOSE_LANDING_FAILED_ACTION = "issue.done_close_landing_failed";
export const DONE_CLOSE_LANDING_REENQUEUED_ACTION = "issue.done_close_landing_reenqueued";
export const DONE_CLOSE_LANDING_REENQUEUE_REFUSED_ACTION = "issue.done_close_landing_reenqueue_refused";
export const DONE_CLOSE_LANDING_ESCALATED_ACTION = "issue.done_close_landing_escalated";
// An open draft cannot be armed. A board-owned blocked park stays discoverable
// after the seven-day done lookback; an audit follows notification and bounds retries.
export const DONE_CLOSE_LANDING_DRAFT_STRANDED_ACTION = "issue.done_close_landing_draft_stranded";
// SUP-15381 (ADR-091 D1): a shared-carrier child whose close was refused by the
// prefix predicate cannot land through its own card. Instead of re-opening it
// into a board park that its own parent blocks on, the landing obligation is
// attributed to the card that owns the carrier branch and the child is left
// done. This row is the only record for that disposition (mirrors the
// superseded-carrier ledger: an audit row, no status change).
export const DONE_CLOSE_LANDING_ATTRIBUTED_ACTION = "issue.done_close_landing_attributed";
const DECISION_CARRIED_SKIP_REASON_PREFIX = "open_linked_prs_decision_carried:";
const SKIPPED_ACTION = "issue.done_transition_guard_skipped";

export type DoneCloseLandingWakeup = (agentId: string, options: {
  source: "automation";
  triggerDetail: "system";
  reason: "issue_commented";
  payload: Record<string, unknown>;
}) => Promise<unknown>;

export interface DoneCloseLandingBackstopOptions {
  /** Wake shape matching the merged-PR confirmation sweep (issue_commented). */
  wakeup?: DoneCloseLandingWakeup;
  /** How long after the decision-carried skip a merge had to land. */
  graceMs?: number;
  /**
   * SUP-15953: how long after the decision-carried skip a RE-ENQUEUE is
   * permitted. Deliberately far shorter than `graceMs` (the landing-verdict
   * window) because a queue ejection happens in minutes. A candidate inside this
   * window but outside `graceMs` is eligible for re-enqueue ONLY — never for a
   * confirmed / failed / escalated verdict. Defaults to one sweep interval.
   */
  reenqueueGraceMs?: number;
  /** Oldest skip the sweep will consider (bounds the first run). */
  lookbackMs?: number;
  /** Minimum spacing between actual measurement runs. */
  sweepIntervalMs?: number;
  now?: () => Date;
}

export interface DoneCloseLandingSweepResult {
  /** False when the min-interval gate short-circuited the tick (no-op). */
  due: boolean;
  /** Done cards in lookback plus this sweep's own blocked parks. */
  candidates: number;
  confirmed: number;
  failed: number;
  deferred: number;
  reenqueued: number;
  escalated: number;
  draftStranded: number;
  /**
   * SUP-21651 (AC3): cards this sweep dispositioned as unable to arm (escalated
   * because the carrier cannot land them), named so a cycle that armed nothing
   * is never read as an all-clear. `identifier` falls back to the issue id when
   * the card has no human-readable identifier.
   */
  unarmable: Array<{ identifier: string; pr: string; reason: string }>;
}

export type MeasuredPullRequestState = "merged" | "closed" | "open";

/**
 * SUP-15315: outcome of the re-enqueue head-authorization gate.
 *  - `authorized`: the live head is covered by the card's pinned approval stamp
 *    OR carries its own `paperclip/approved` success status — safe to re-enqueue.
 *  - `refused`: the head is positively UNSTAMPED (stamp stranded or absent and no
 *    live status) — never re-enqueue; write the refusal and escalate.
 *  - `deferred`: the live head or its approval status could not be read this tick
 *    (network/auth/404) — fail closed, defer to a later sweep, never report.
 */
export type RequeueAuthorization =
  | { kind: "authorized"; headSha: string }
  | { kind: "refused"; headSha: string; approvedHeadSha: string | null; reason: string }
  | { kind: "deferred"; reason: string };

interface CandidateIssue {
  id: string;
  companyId: string;
  status: string;
  deliveryRequirement?: "repository_delivery" | "record_only";
  identifier: string | null;
  assigneeAgentId: string | null;
  unblockDescriptor?: IssueUnblockDescriptor | null;
  statusVersion?: number;
  /** Compare-and-set token for this sweep's own park writes (SUP-26042). */
  updatedAt?: Date;
}

interface CandidateRow {
  details: Record<string, unknown> | null;
  landingDebtOwed?: boolean;
  createdAt: Date;
  issue: CandidateIssue;
}

interface SweepCounts {
  confirmed: number;
  failed: number;
  deferred: number;
  reenqueued: number;
  escalated: number;
  draftStranded: number;
  unarmable: Array<{ identifier: string; pr: string; reason: string }>;
}

/** A live-measured PR, captured in the first pass before any disposition. */
interface MeasuredLanding {
  pr: LinkedPullRequest;
  prKey: string;
  state: MeasuredPullRequestState;
  // Live provider `data.draft`; `"unknown"` when the snapshot carries no readable
  // draft flag. Only the OPEN branch consumes it (merged/closed need no draft),
  // where `"unknown"` fails closed and defers.
  draft: boolean | "unknown";
  closedAt: string | null;
  headSha: string | null;
  mergeCommitSha: string | null;
}

function readMsEnv(name: string, fallbackMs: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallbackMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallbackMs;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readFinalDeliveryPullRequest(
  executionState: Record<string, unknown> | null,
): LinkedPullRequest | null {
  const finalDelivery = readRecord(readRecord(executionState?.approvalStatus)?.finalDelivery);
  const owner = readString(finalDelivery?.owner);
  const repo = readString(finalDelivery?.repo);
  const number = finalDelivery?.number;
  if (!owner || !repo || typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) {
    return null;
  }
  return unmentionedPullRequest("final-delivery", owner, repo, number);
}

function unmentionedPullRequest(id: string, owner: string, repo: string, number: number): LinkedPullRequest {
  return {
    id,
    owner,
    repo,
    number,
    nodeId: null,
    headRefName: null,
    displayName: `${owner}/${repo}#${number}`,
    title: null,
    cachedState: null,
    lastErrorCode: null,
    reviewDecision: null,
  };
}

function samePullRequestKey(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/** Only this sweep's board-owned draft park may be rediscovered while blocked. */
function isBackstopDraftPark(issue: CandidateIssue): boolean {
  const descriptor = issue.unblockDescriptor;
  return issue.status === "blocked" &&
    descriptor?.owner === "board" &&
    descriptor.action.startsWith("Run gh pr ready ") &&
    descriptor.action.includes("merge-arming/republish");
}

// SUP-26042: the closed-unmerged park descriptor. The prefix and marker are
// how discovery rediscovers this sweep's own park; keep them in step with the
// LIKE pattern in buildDiscoveryQuery.
const CLOSED_UNMERGED_PARK_PREFIX = "Re-open and merge ";
const CLOSED_UNMERGED_PARK_MARKER = "closed unmerged past the done-close grace window";
const CLOSED_UNMERGED_PARK_ALTERNATIVE = ", or land this card's deliverable";

/** Only this sweep's board-owned closed-unmerged park may be rediscovered while blocked. */
function isBackstopClosedUnmergedPark(issue: CandidateIssue): boolean {
  const descriptor = issue.unblockDescriptor;
  return issue.status === "blocked" &&
    descriptor?.owner === "board" &&
    descriptor.action.startsWith(CLOSED_UNMERGED_PARK_PREFIX) &&
    descriptor.action.includes(CLOSED_UNMERGED_PARK_MARKER);
}

// Closes every escalation park descriptor; discovery rediscovers the park by it.
const ESCALATION_PARK_MARKER = "[done-close landing escalation]";

/** Only this sweep's board-owned escalation park may be rediscovered while blocked. */
function isBackstopEscalationPark(issue: CandidateIssue): boolean {
  const descriptor = issue.unblockDescriptor;
  return issue.status === "blocked" &&
    descriptor?.owner === "board" &&
    descriptor.action.endsWith(ESCALATION_PARK_MARKER);
}

/** The PRs this sweep's closed-unmerged park names; only their merge clears it. */
function readParkedPullRequests(issue: CandidateIssue): LinkedPullRequest[] {
  if (!isBackstopClosedUnmergedPark(issue)) return [];
  const named = issue.unblockDescriptor!.action
    .slice(CLOSED_UNMERGED_PARK_PREFIX.length)
    .split(CLOSED_UNMERGED_PARK_ALTERNATIVE)[0]!;
  return named.split(", ").flatMap((key) => {
    const match = /^([^/]+)\/([^#]+)#([1-9][0-9]*)$/.exec(key);
    return match ? [unmentionedPullRequest("closed-unmerged-park", match[1]!, match[2]!, Number(match[3]))] : [];
  });
}

/** A compare-and-set miss from issueService.update: the card changed since discovery. */
function isIssueVersionConflict(err: unknown): boolean {
  return err instanceof HttpError &&
    err.status === 409 &&
    readRecord(err.details)?.code === ISSUE_VERSION_CONFLICT_CODE;
}

/** SUP-15953: idempotency key for one (PR, head, ejection-reason) refusal. */
function refusalKey(pr: string, headSha: string, ejectionReason: string): string {
  return `${pr}\u0000${headSha}\u0000${ejectionReason}`;
}

/**
 * Build (but do not execute) discovery for done cards whose linked PR may not
 * have landed and blocked cards parked by this sweep.
 * Extracted so the exact WHERE predicate can be asserted in isolation (AC1).
 *
 * Two candidate sources, both first-class activity rows:
 *   1. decision-carried close: `issue.done_transition_guard_skipped` whose
 *      `details->>'reason'` carries the `open_linked_prs_decision_carried:`
 *      prefix (SUP-13352). The guard writes this row on a decision-carrying close
 *      with an open linked PR regardless of `mergeArmingEnabled`, so a
 *      never-armed card still produces it (SUP-14959/#514 carries exactly this row).
 *   2. arming refusal on close (SUP-14900): `issue.merge_arming_refused_on_close`.
 */
export function buildDiscoveryQuery(db: Db, windowStart: Date, discoveryCutoff: Date) {
  const issueIdAsText = sql<string>`${issues.id}::text`;
  return db
    .select({
      details: activityLog.details,
      landingDebtOwed: sql<boolean>`coalesce(${unpaidLandingDebt()}, false)`,
      createdAt: activityLog.createdAt,
      issue: {
        id: issues.id,
        companyId: issues.companyId,
        status: issues.status,
        deliveryRequirement: issues.deliveryRequirement,
        identifier: issues.identifier,
        assigneeAgentId: issues.assigneeAgentId,
        unblockDescriptor: issues.unblockDescriptor,
        statusVersion: issues.statusVersion,
        updatedAt: issues.updatedAt,
      },
    })
    .from(activityLog)
    .innerJoin(
      issues,
      and(
        eq(activityLog.entityId, issueIdAsText),
        eq(activityLog.companyId, issues.companyId),
      ),
    )
    .where(
      and(
        eq(activityLog.entityType, "issue"),
        // Unpaid reclassification debt survives both the mutable label and
        // every reopen. Legacy close markers remain additional candidates;
        // they never discharge the debt row.
        or(
          ne(issues.deliveryRequirement, "record_only"),
          unpaidLandingDebt(),
          and(
            sql`${activityLog.details}->>'storedDeliveryRequirement' = 'repository_delivery'`,
            sql`${activityLog.details}->>'closeStatusVersion' = ${issues.statusVersion}::text`,
          ),
        ),
        or(
          and(
            eq(activityLog.action, SKIPPED_ACTION),
            sql`${activityLog.details}->>'reason' LIKE 'open_linked_prs_decision_carried:%'`,
          ),
          eq(activityLog.action, MERGE_ARMING_REFUSED_ON_CLOSE_ACTION),
          unpaidLandingDebt(),
        ),
        lte(activityLog.createdAt, discoveryCutoff),
        or(
          and(eq(issues.status, "done"), or(gte(activityLog.createdAt, windowStart), unpaidLandingDebt())),
          and(
            eq(issues.status, "blocked"),
            sql`${issues.unblockDescriptor}->>'owner' = 'board'`,
            sql`${issues.unblockDescriptor}->>'action' LIKE 'Run gh pr ready %merge-arming/republish%'`,
          ),
          and(
            eq(issues.status, "blocked"),
            sql`${issues.unblockDescriptor}->>'owner' = 'board'`,
            sql`${issues.unblockDescriptor}->>'action' LIKE ${`${CLOSED_UNMERGED_PARK_PREFIX}%${CLOSED_UNMERGED_PARK_MARKER}%`}`,
          ),
          and(
            eq(issues.status, "blocked"),
            sql`${issues.unblockDescriptor}->>'owner' = 'board'`,
            sql`${issues.unblockDescriptor}->>'action' LIKE ${`%${ESCALATION_PARK_MARKER}`}`,
          ),
        ),
      ),
    );
}

/**
 * Qualify raw discovery rows: retain the latest transition-of-record per issue,
 * a done card inside lookback or this sweep's own blocked park (retained past
 * lookback), and a decision-carried skip or arming-refusal reason. Mirrors the
 * SQL WHERE before measurement.
 *
 * SUP-15953: `discoveryCutoff` is the WIDER of the verdict grace and the
 * re-enqueue grace, so a recently ejected PR is a candidate here. Verdict
 * eligibility is a separate, later check against `graceCutoff` (passed to
 * `sweepCandidate`); this function only qualifies candidacy, not disposition.
 */
export function selectLandingCandidates(
  rows: CandidateRow[],
  windowStart: Date,
  graceCutoff: Date,
  discoveryCutoff: Date = graceCutoff,
): CandidateRow[] {
  const latestByIssue = new Map<string, CandidateRow>();
  for (const row of rows) {
    const existing = latestByIssue.get(row.issue.id);
    if (!existing || row.createdAt.getTime() > existing.createdAt.getTime()) {
      latestByIssue.set(row.issue.id, row);
    }
  }
  return [...latestByIssue.values()].filter((row) => {
    const parked = isBackstopDraftPark(row.issue)
      || isBackstopClosedUnmergedPark(row.issue)
      || isBackstopEscalationPark(row.issue);
    if (row.issue.status !== "done" && !parked) return false;
    const createdAt = row.createdAt.getTime();
    if (createdAt > discoveryCutoff.getTime() || (createdAt < windowStart.getTime() && !parked && !row.landingDebtOwed)) return false;
    const details = readRecord(row.details);
    const isDecisionCarried =
      readString(details?.reason)?.startsWith(DECISION_CARRIED_SKIP_REASON_PREFIX) === true;
    const isArmingRefused = readString(details?.refusalReason) !== null;
    return isDecisionCarried || isArmingRefused || row.landingDebtOwed === true;
  });
}

/**
 * Classify a LIVE provider snapshot into a landing state, measured from the raw
 * snapshot rather than `createPullRequestMergeDetailsResolver`, which conflates
 * closed-unmerged with open (`merged | open | unknown`). Anything not
 * positively proven returns `"unknown"` and the pair is deferred.
 */
export function classifyPullRequestLanding(
  result: ExternalObjectResolveResult,
): MeasuredPullRequestState | "unknown" {
  if (!result.ok) return "unknown";
  const snapshot = result.snapshot;
  const data = readRecord(snapshot.data);
  if (
    snapshot.statusKey === "merged"
    || data?.merged === true
    || data?.merged_at != null
  ) return "merged";
  if (data?.state === "closed") return "closed";
  if (data?.state === "open") return "open";
  return "unknown";
}

export function createDoneCloseLandingBackstopService(
  db: Db,
  opts: DoneCloseLandingBackstopOptions = {},
) {
  const graceMs = opts.graceMs ?? readMsEnv("DONE_CLOSE_LANDING_GRACE_MS", DEFAULT_GRACE_MS);
  const reenqueueGraceMs =
    opts.reenqueueGraceMs
    ?? readMsEnv("DONE_CLOSE_LANDING_REENQUEUE_GRACE_MS", DEFAULT_REENQUEUE_GRACE_MS);
  const lookbackMs = opts.lookbackMs ?? readMsEnv("DONE_CLOSE_LANDING_LOOKBACK_MS", DEFAULT_LOOKBACK_MS);
  const sweepIntervalMs = opts.sweepIntervalMs ?? readMsEnv("DONE_CLOSE_LANDING_SWEEP_INTERVAL_MS", DEFAULT_SWEEP_INTERVAL_MS);
  const now = opts.now ?? (() => new Date());
  let lastRunAt: number | null = null;

  async function sweep(): Promise<DoneCloseLandingSweepResult> {
    const checkedAt = now();
    // The heartbeat tick fires every 30s; GitHub measurement is expensive, so
    // every non-due tick is a no-op.
    if (lastRunAt !== null && checkedAt.getTime() - lastRunAt < sweepIntervalMs) {
      return { due: false, candidates: 0, confirmed: 0, failed: 0, deferred: 0, reenqueued: 0, escalated: 0, draftStranded: 0, unarmable: [] };
    }
    lastRunAt = checkedAt.getTime();
    const result: DoneCloseLandingSweepResult = {
      due: true,
      candidates: 0,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 0,
      draftStranded: 0,
      unarmable: [],
    };

    const windowStart = new Date(checkedAt.getTime() - lookbackMs);
    const graceCutoff = new Date(checkedAt.getTime() - graceMs);
    const reenqueueCutoff = new Date(checkedAt.getTime() - reenqueueGraceMs);
    // SUP-15953: discovery widens to the LESS restrictive of the two cutoffs so a
    // recently ejected PR is visible to the re-enqueue leg. The verdict legs
    // still require the unchanged 24h `graceCutoff` (checked per candidate).
    const discoveryCutoff = new Date(
      Math.max(graceCutoff.getTime(), reenqueueCutoff.getTime()),
    );
    const rows = await buildDiscoveryQuery(db, windowStart, discoveryCutoff);
    const candidates = selectLandingCandidates(rows, windowStart, graceCutoff, discoveryCutoff);
    result.candidates = candidates.length;
    if (candidates.length === 0) return result;

    const provider = createGitHubExternalObjectProvider(db);
    const resolver = provider.resolvers.find((candidate) => candidate.objectType === "pull_request") ?? null;
    const svc = issueService(db);

    for (const row of candidates) {
      const counts: SweepCounts = { confirmed: 0, failed: 0, deferred: 0, reenqueued: 0, escalated: 0, draftStranded: 0, unarmable: [] };
      try {
        await sweepCandidate(row, counts, { resolver, svc, graceCutoff });
      } catch (err) {
        logger.warn(
          { err, issueId: row.issue.id },
          "done-close landing backstop: candidate sweep failed; will retry next sweep",
        );
      }
      result.confirmed += counts.confirmed;
      result.failed += counts.failed;
      result.deferred += counts.deferred;
      result.reenqueued += counts.reenqueued;
      result.escalated += counts.escalated;
      result.draftStranded += counts.draftStranded;
      result.unarmable.push(...counts.unarmable);
    }
    return result;
  }

  async function sweepCandidate(
    row: CandidateRow,
    counts: SweepCounts,
    deps: { resolver: ExternalObjectResolver | null; svc: ReturnType<typeof issueService>; graceCutoff: Date },
  ) {
    const issue = row.issue;
    const details = readRecord(row.details);
    if (
      issue.deliveryRequirement === "record_only" &&
      !row.landingDebtOwed &&
      !(
        readString(details?.storedDeliveryRequirement) === "repository_delivery" &&
        details?.closeStatusVersion === issue.statusVersion
      )
    ) return;
    // SUP-15953: verdicts (confirmed/failed/escalated) require the full landing
    // grace. A candidate inside the wider re-enqueue window but outside this
    // bound is eligible for the re-enqueue leg ONLY.
    const verdictEligible = row.createdAt.getTime() <= deps.graceCutoff.getTime();
    // SUP-14900: an arming-refusal candidate carries `refusalReason` (there is no
    // guard `skipReason`/`reason` for it); a decision-carried candidate carries the
    // guard's skipReason/reason. Prefer the refusal reason so the report names the
    // actual cause.
    const refusalReason = readString(details?.refusalReason);
    const isArmingRefusal = refusalReason !== null;
    const skipReason =
      refusalReason ?? readString(details?.skipReason) ?? readString(details?.reason);

    const companyRow = await db
      .select({ mergeArmingEnabled: companies.mergeArmingEnabled })
      .from(companies)
      .where(eq(companies.id, issue.companyId));
    const mergeArmingEnabled = companyRow[0]?.mergeArmingEnabled === true;

    const cardState = await readCardExecutionState(db, issue.id);
    const finalDeliveryPr = readFinalDeliveryPullRequest(cardState);
    const finalDeliveryHeadSha = readString(
      readRecord(readRecord(cardState?.approvalStatus)?.finalDelivery)?.headSha,
    );
    const finalDeliveryKey = finalDeliveryPr
      ? `${finalDeliveryPr.owner}/${finalDeliveryPr.repo}#${finalDeliveryPr.number}`
      : null;
    const prs: LinkedPullRequest[] = await resolveLinkedPullRequestsWithState(
      db,
      issue.companyId,
      issue.id,
      { includeDrafts: true },
    );
    const closedUnmergedPark = isBackstopClosedUnmergedPark(issue);
    const parkedPrs = readParkedPullRequests(issue);
    for (const recorded of [...(finalDeliveryPr ? [finalDeliveryPr] : []), ...parkedPrs]) {
      if (!prs.some((pr) =>
        samePullRequestKey(`${pr.owner}/${pr.repo}#${pr.number}`, `${recorded.owner}/${recorded.repo}#${recorded.number}`),
      )) {
        prs.push(recorded);
      }
    }
    if (prs.length === 0) {
      // SUP-14917: zero cached mentions — the PR was delivered from a workspace and
      // never posted in-thread, so this sweep used to see nothing. Resolve it the
      // SAME way merge-arming does (shared live workspace discovery) so the card is
      // visible here too instead of silently unaudited forever.
      const resolution = await resolveCardPullRequest(
        db,
        issue.companyId,
        issue.id,
        issue.identifier ?? "",
        { closingTransition: true, includeDrafts: true },
      );
      if (resolution.kind === "none") return;
      if (resolution.kind === "undetermined" || resolution.kind === "ambiguous") {
        // Not positively provable this tick; defer to a later sweep — never report.
        counts.deferred += 1;
        return;
      }
      prs.push({
        id: "workspace-discovered",
        owner: resolution.owner,
        repo: resolution.repo,
        number: resolution.number,
        nodeId: null,
        headRefName: resolution.headRefName,
        displayName: resolution.displayName,
        title: null,
        cachedState: null,
        lastErrorCode: null,
        reviewDecision: null,
        draft: resolution.draft,
      });
    }

    // Idempotency with no new column/table, split by the scope each disposition
    // actually owns (SUP-15316):
    //   • CONFIRMED / FAILED are the PER-CARD landing ledger. A merged/closed PR
    //     linked from N `done` cards must record one audit row PER card, so they
    //     stay scoped to this card (entityId = issue.id). Do NOT widen these —
    //     widening them would suppress the per-card ledger row whenever a sibling
    //     card lands the same PR first.
    //   • REENQUEUED / ESCALATED are the PR-SCOPED shared bound. The resource the
    //     cap protects is the PR, not the card: a shared carrier PR linked from N
    //     `done` siblings would otherwise get N × MAX_REENQUEUE_ATTEMPTS adds and
    //     N independent board escalations (measured 2026-09-07: 3 cards / 5 adds
    //     on #3443, two duplicate board unblockDescriptors on one PR). So the
    //     re-enqueue count and the single escalation are read company-wide,
    //     matched on the PR key, never on entityId = issue.id.
    //   • A refused attempt (SUP-15315,
    //     issue.done_close_landing_reenqueue_refused) is a DIFFERENT action and is
    //     deliberately never counted here, so it cannot consume cap quota.
    const prKeys = prs.map((pr) => `${pr.owner}/${pr.repo}#${pr.number}`);
    const prText = sql<string>`${activityLog.details}->>'pr'`;
    const existing = await db
      .select({
        details: activityLog.details,
        action: activityLog.action,
        entityId: activityLog.entityId,
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.entityType, "issue"),
          inArray(
            activityLog.action,
            [
              DONE_CLOSE_LANDING_CONFIRMED_ACTION,
              DONE_CLOSE_LANDING_FAILED_ACTION,
              DONE_CLOSE_LANDING_REENQUEUED_ACTION,
              DONE_CLOSE_LANDING_ESCALATED_ACTION,
              DONE_CLOSE_LANDING_ATTRIBUTED_ACTION,
              DONE_CLOSE_LANDING_REENQUEUE_REFUSED_ACTION,
              DONE_CLOSE_LANDING_DRAFT_STRANDED_ACTION,
            ],
          ),
          // This card's own rows (per-card ledger) OR any company row that
          // dispositions one of this card's PRs (PR-scoped shared bound).
          or(
            eq(activityLog.entityId, issue.id),
            and(
              eq(activityLog.companyId, issue.companyId),
              inArray(prText, prKeys),
            ),
          ),
        ),
      );
    // Per-card ledger: only THIS card's confirmed/failed rows count, so a sibling
    // card landing the same PR does not suppress this card's audit row (AC3).
    const alreadyConfirmed = new Set(
      existing
        .filter(
          (r) =>
            r.action === DONE_CLOSE_LANDING_CONFIRMED_ACTION && r.entityId === issue.id,
        )
        .map((r) => readString(readRecord(r.details)?.pr))
        .filter((value): value is string => value !== null),
    );
    const alreadyFailed = new Set(
      existing
        .filter(
          (r) =>
            r.action === DONE_CLOSE_LANDING_FAILED_ACTION && r.entityId === issue.id,
        )
        .map((r) => readString(readRecord(r.details)?.pr))
        .filter((value): value is string => value !== null),
    );
    // SUP-15381: per-card attribution ledger. Each shared-carrier child is a
    // distinct done issue; once ITS attribution row exists it must not be
    // re-attributed on every sweep (no status change, so the per-card scope —
    // like confirmed/failed — is what bounds the spam).
    const alreadyAttributed = new Set(
      existing
        .filter(
          (r) =>
            r.action === DONE_CLOSE_LANDING_ATTRIBUTED_ACTION && r.entityId === issue.id,
        )
        .map((r) => readString(readRecord(r.details)?.pr))
        .filter((value): value is string => value !== null),
    );
    // Per-card draft-stranded ledger bounds comments, not the required park.
    // If an earlier update failed after logging, the next sweep must still
    // repair the done card before the 7-day discovery window expires.
    const alreadyDraftStranded = new Set(
      existing
        .filter(
          (r) =>
            r.action === DONE_CLOSE_LANDING_DRAFT_STRANDED_ACTION && r.entityId === issue.id,
        )
        .map((r) => readString(readRecord(r.details)?.pr))
        .filter((value): value is string => value !== null),
    );
    // PR-scoped bound: count prior re-enqueues across the whole company for each
    // of this card's PRs, so MAX_REENQUEUE_ATTEMPTS caps TOTAL re-enqueues per PR
    // regardless of how many `done` cards link it.
    const reenqueueCounts = new Map<string, number>();
    for (const r of existing) {
      if (r.action !== DONE_CLOSE_LANDING_REENQUEUED_ACTION) continue;
      const prKey = readString(readRecord(r.details)?.pr);
      if (prKey === null) continue;
      reenqueueCounts.set(prKey, (reenqueueCounts.get(prKey) ?? 0) + 1);
    }
    // PR-scoped: at most one card is set `blocked` per PR per exhaustion; later
    // sibling cards see the escalated row and do not re-escalate the same PR.
    const alreadyEscalated = new Set(
      existing
        .filter((r) => r.action === DONE_CLOSE_LANDING_ESCALATED_ACTION)
        .map((r) => readString(readRecord(r.details)?.pr))
        .filter((value): value is string => value !== null),
    );
    // SUP-15953: an ejection refusal is keyed on (PR, head, ejectionReason) so a
    // PR that is conflict-ejected on an unchanged head records ONE refusal row,
    // not one per sweep. The refusal never consumes a MAX_REENQUEUE_ATTEMPTS slot.
    const alreadyRefused = new Set<string>();
    for (const r of existing) {
      if (r.action !== DONE_CLOSE_LANDING_REENQUEUE_REFUSED_ACTION) continue;
      const refusal = readRecord(r.details);
      const pr = readString(refusal?.pr);
      const head = readString(refusal?.headSha);
      const ejectionReason = readString(refusal?.ejectionReason);
      if (pr !== null && head !== null && ejectionReason !== null) {
        alreadyRefused.add(refusalKey(pr, head, ejectionReason));
      }
    }
    if (finalDeliveryKey && [...alreadyConfirmed].some((prKey) =>
      samePullRequestKey(prKey, finalDeliveryKey),
    )) {
      return;
    }

    // Two-pass reconciliation (SUP-14971): measure EVERY linked PR on the card
    // before dispositioning any of them. The card-level question is "did this
    // card's work land ANYWHERE?" — a `merged` sibling means a closed-unmerged
    // sibling is a superseded carrier (its work was re-delivered and merged as
    // the sibling), not a landing failure. The old single loop dispositioned each
    // PR in isolation and reported the carrier as failed, telling the assignee to
    // re-merge work that had already landed.
    const measured: MeasuredLanding[] = [];

    // SUP-15315: head-authorization gate. The re-enqueue path must not arm a
    // merge on a head the merge boundary has not authorized. Fetch the card's
    // pinned approval stamp once per candidate so the per-PR gate can compare
    // the live head against it. Only needed when the re-enqueue lane is open.
    const approvedHeadSha = mergeArmingEnabled
      ? await readApprovedHeadSha(db, issue.id)
      : null;

    // One live measurement of a linked PR; null when it cannot be measured.
    const measureLanding = async (pr: LinkedPullRequest): Promise<MeasuredLanding | null> => {
      if (!deps.resolver) return null;
      let state: MeasuredPullRequestState | "unknown" = "unknown";
      let draft: boolean | "unknown" = "unknown";
      let data: Record<string, unknown> | null = null;
      try {
        const resolved = await deps.resolver.resolve({
          companyId: issue.companyId,
          object: {
            externalId: `${pr.owner}/${pr.repo}#pull/${pr.number}`,
            sanitizedCanonicalUrl: `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`,
          } as never,
        });
        state = classifyPullRequestLanding(resolved);
        data = resolved.ok ? readRecord(resolved.snapshot.data) : null;
        const liveDraft = data?.draft;
        draft = typeof liveDraft === "boolean" ? liveDraft : "unknown";
      } catch {
        state = "unknown";
      }
      if (state === "unknown") return null;

      const closedAt =
        state === "merged"
          ? readString(data?.merged_at)
          : state === "closed"
            ? readString(data?.closed_at)
            : null;

      return {
        pr: {
          ...pr,
          draft: state === "open" && draft === true ? true : pr.draft,
          headRefName: readString(data?.headRef) ?? pr.headRefName,
          title: readString(data?.title) ?? pr.title,
          headRepoFullName: readString(data?.headRepoFullName),
        },
        prKey: `${pr.owner}/${pr.repo}#${pr.number}`,
        state,
        draft,
        closedAt,
        headSha: readString(data?.headSha),
        mergeCommitSha: readString(data?.merge_commit_sha),
      };
    };

    // The delivery base that provably contains this merge, or null when unproven.
    // The recorded finalDelivery PR must also have merged at its certified head.
    const verifyDeliveryMerge = async (landing: MeasuredLanding): Promise<string | null> => {
      if (!landing.mergeCommitSha) return null;
      if (
        finalDeliveryKey
        && samePullRequestKey(landing.prKey, finalDeliveryKey)
        && (!finalDeliveryHeadSha || landing.headSha !== finalDeliveryHeadSha)
      ) return null;
      const tokenCandidates = await resolveGitHubTokenCandidatesForRepo(
        db,
        issue.companyId,
        landing.pr.owner,
        landing.pr.repo,
      );
      const baseRef = await resolveCardDeliveryBaseRef(db, issue.companyId, issue.id);
      let verification: Awaited<ReturnType<typeof verifyMergedPullRequestOnBaseBranch>> = {
        outcome: "unproven",
        reason: "no GitHub credentials",
      };
      for (const candidate of tokenCandidates) {
        verification = await verifyMergedPullRequestOnBaseBranch(
          candidate.token,
          landing.pr.owner,
          landing.pr.repo,
          baseRef,
          landing.mergeCommitSha,
          { requireVerifiedBranch: true },
        );
        if (verification.outcome !== "auth-failed") break;
      }
      return verification.outcome === "proven" ? baseRef : null;
    };

    if (closedUnmergedPark) {
      // SUP-26042: this sweep's own closed-unmerged park clears only when every
      // PR it names is merged and verified on the delivery base (also a merge
      // between the pre-park re-measure and the park commit). Otherwise the card
      // stays parked and its other dispositions continue below.
      const landed: Array<MeasuredLanding & { deliveryBaseRef: string }> = [];
      for (const pr of parkedPrs) {
        const landing = await measureLanding(pr);
        if (landing?.state !== "merged") break;
        const deliveryBaseRef = await verifyDeliveryMerge(landing);
        if (!deliveryBaseRef) break;
        landed.push({ ...landing, deliveryBaseRef });
      }
      if (parkedPrs.length > 0 && landed.length === parkedPrs.length && issue.updatedAt) {
        try {
          // Compare-and-set: a card the board moved since discovery is left alone.
          await deps.svc.update(issue.id, {
            status: "done",
            unblockDescriptor: null,
            expectedUpdatedAt: issue.updatedAt,
          });
        } catch (err) {
          if (isIssueVersionConflict(err)) return;
          throw err;
        }
        for (const landing of landed) {
          if (alreadyConfirmed.has(landing.prKey)) continue;
          await logActivity(db, {
            companyId: issue.companyId,
            actorType: "system",
            actorId: DONE_CLOSE_LANDING_ACTOR_ID,
            agentId: null,
            runId: null,
            agentApiKeyId: null,
            action: DONE_CLOSE_LANDING_CONFIRMED_ACTION,
            entityType: "issue",
            entityId: issue.id,
            issueId: issue.id,
            details: {
              identifier: issue.identifier ?? null,
              pr: landing.prKey,
              prState: landing.state,
              closedAt: landing.closedAt,
              skipReason: skipReason ?? null,
              refusal: isArmingRefusal,
              mergeCommitSha: landing.mergeCommitSha,
              deliveryBaseRef: landing.deliveryBaseRef,
              parkCleared: true,
            },
          });
          counts.confirmed += 1;
        }
        await deps.svc.addComment(
          issue.id,
          `[Done-close landing] ${issue.identifier ?? "(unknown issue)"}: PR ${landed.map((landing) => landing.prKey).join(", ")} merged after the closed-unmerged park and is verified on the delivery base. The park is cleared and this card is done again.`,
          {},
          { authorType: "system" },
        );
        return;
      }
    }

    for (const pr of prs) {
      const prKey = `${pr.owner}/${pr.repo}#${pr.number}`;
      if (alreadyFailed.has(prKey) || alreadyConfirmed.has(prKey)) continue;
      const landing = await measureLanding(pr);
      if (landing === null) {
        // Never disposition an unmeasured PR; retry on a later sweep.
        counts.deferred += 1;
        continue;
      }
      // A parked card is confirmed only by the park clear above.
      if (closedUnmergedPark && landing.state === "merged") {
        counts.deferred += 1;
        continue;
      }
      measured.push(landing);
    }

    const gatingFinalKey = closedUnmergedPark ? null : finalDeliveryKey;
    const finalMeasured = gatingFinalKey
      ? measured.find((landing) => samePullRequestKey(landing.prKey, gatingFinalKey))
      : undefined;
    if (gatingFinalKey && !finalMeasured) return;
    if (finalMeasured?.state === "merged") {
      const baseRef = verdictEligible ? await verifyDeliveryMerge(finalMeasured) : null;
      if (!baseRef) {
        counts.deferred += 1;
        return;
      }
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: "system",
        actorId: DONE_CLOSE_LANDING_ACTOR_ID,
        agentId: null,
        runId: null,
        agentApiKeyId: null,
        action: DONE_CLOSE_LANDING_CONFIRMED_ACTION,
        entityType: "issue",
        entityId: issue.id,
        issueId: issue.id,
        details: {
          identifier: issue.identifier ?? null,
          pr: finalMeasured.prKey,
          prState: finalMeasured.state,
          closedAt: finalMeasured.closedAt,
          skipReason: skipReason ?? null,
          finalDelivery: true,
          mergeCommitSha: finalMeasured.mergeCommitSha,
          deliveryBaseRef: baseRef,
        },
      });
      await deps.svc.addComment(
        issue.id,
        `[Done-close landing] ${issue.identifier ?? "(unknown issue)"}: recorded finalDelivery ${finalMeasured.prKey} is merged, and merge commit ${finalMeasured.mergeCommitSha} is contained in the verified delivery base ${baseRef}. The landing-delegated obligation is discharged; this card ${issue.status === "done" ? "remains done" : "stays blocked for the board to close"}.`,
        {},
        { authorType: "system" },
      );
      counts.confirmed += 1;
      return;
    }

    // Did ANY of this card's own PRs merge? If so, a closed-unmerged sibling is a
    // superseded carrier. The still-open-past-grace arm is intentionally left
    // unchanged (out of scope for this fix): it still takes the re-enqueue/escalate
    // path.
    const needsOwnership = measured.some((m) => m.state === "closed" || (m.state === "open" && m.draft === true));
    const confirmedSiblings: MeasuredLanding[] = [];
    if (needsOwnership) {
      // A confirmed row records no ownership, so a prior merge is measured again.
      for (const pr of prs) {
        if (!alreadyConfirmed.has(`${pr.owner}/${pr.repo}#${pr.number}`)) continue;
        const landing = await measureLanding(pr);
        if (landing === null) {
          counts.deferred += 1;
          return;
        }
        confirmedSiblings.push(landing);
      }
    }
    const isOwnPr = await loadOwnPullRequestPredicate(
      db,
      issue,
      needsOwnership ? [...confirmedSiblings, ...measured].map((m) => m.pr) : [],
    );
    const mergedSiblingKeys = [...confirmedSiblings, ...measured]
      .filter((m) => m.state === "merged" && isOwnPr(m.pr))
      .map((m) => m.prKey);
    const hasMergedSibling = mergedSiblingKeys.length > 0;

    // The park is per card, not per PR: one blocked update names every own
    // draft that needs `gh pr ready`, and one comment/wake covers the newly
    // reported ones (sent on the last own draft's iteration).
    const ownOpenDrafts = verdictEligible
      ? measured.filter(
          (m) =>
            m.state === "open" &&
            m.draft === true &&
            isOwnPr(m.pr),
        )
      : [];
    const newlyStrandedDrafts: string[] = [];
    const pendingDraftAudits: Array<Parameters<typeof logActivity>[1]> = [];
    // SUP-26042: an own closed-unmerged PR with no merged sibling is a lost
    // deliverable. One blocked park per card names every such PR
    // measured this sweep (a PR with a prior failed row is never measured here
    // again, so a later sweep cannot re-park). It is written before any audit
    // row: a failed update leaves the PRs unaudited and the next sweep retries.
    const closedUnmerged = verdictEligible && !hasMergedSibling
      ? measured.filter((m) => m.state === "closed" && isOwnPr(m.pr)).map((m) => m.prKey)
      : [];
    // One park per card: no later park in this or a following sweep overwrites
    // the descriptor of a draft park or a closed-unmerged park.
    let cardParked = closedUnmergedPark || isBackstopDraftPark(issue);
    if (closedUnmerged.length > 0 && !cardParked) {
      if (!issue.updatedAt) {
        counts.deferred += 1;
        return;
      }
      // Re-measure every PR right before the write. A merge or reopen since the
      // first measurement defers the whole card; nothing is written this sweep.
      // A merge after this read is cleared by the park rediscovery above.
      for (const landing of measured) {
        const again = await measureLanding(landing.pr);
        if (again === null || again.state !== landing.state) {
          counts.deferred += 1;
          return;
        }
      }
      try {
        // Compare-and-set under the issue row lock: a card that changed since
        // discovery (reopened, re-dispositioned) is never overwritten.
        await deps.svc.update(issue.id, {
          status: "blocked",
          unblockDescriptor: {
            owner: "board",
            action: `${CLOSED_UNMERGED_PARK_PREFIX}${closedUnmerged.join(", ")}${CLOSED_UNMERGED_PARK_ALTERNATIVE} through another linked PR, then verify it is on the delivery base branch before closing this card done; ${closedUnmerged.length === 1 ? "the PR was" : "the PRs were"} ${CLOSED_UNMERGED_PARK_MARKER} with no merged sibling, so the deliverable is not landed`,
          },
          expectedUpdatedAt: issue.updatedAt,
        });
      } catch (err) {
        if (!isIssueVersionConflict(err)) throw err;
        counts.deferred += 1;
        return;
      }
      cardParked = true;
    }

    for (const { pr, prKey, state, draft, closedAt } of measured) {
      const foreignDraft = state === "open" && draft === true && !isOwnPr(pr);
      const isSupersededCarrier = state === "closed" && hasMergedSibling;

      if (state === "merged") {
        if (!verdictEligible) {
          // Visible to the re-enqueue leg's widened window, but the landing
          // VERDICT still waits the full grace (SUP-15953) — defer, never report.
          counts.deferred += 1;
          continue;
        }
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: "system",
          actorId: DONE_CLOSE_LANDING_ACTOR_ID,
          agentId: null,
          runId: null,
          agentApiKeyId: null,
          action: DONE_CLOSE_LANDING_CONFIRMED_ACTION,
          entityType: "issue",
          entityId: issue.id,
          issueId: issue.id,
          details: {
            identifier: issue.identifier ?? null,
            pr: prKey,
            prState: state,
            closedAt,
            skipReason: skipReason ?? null,
            refusal: isArmingRefusal,
          },
        });
        counts.confirmed += 1;
        continue;
      }

      if (state === "closed") {
        if (!verdictEligible) {
          // No PR is reported failed before the full landing grace (SUP-15953).
          counts.deferred += 1;
          continue;
        }
        const audit = {
          companyId: issue.companyId,
          actorType: "system" as const,
          actorId: DONE_CLOSE_LANDING_ACTOR_ID,
          agentId: null,
          runId: null,
          agentApiKeyId: null,
          action: DONE_CLOSE_LANDING_FAILED_ACTION,
          entityType: "issue" as const,
          entityId: issue.id,
          issueId: issue.id,
          details: {
            identifier: issue.identifier ?? null,
            pr: prKey,
            prState: state,
            closedAt,
            skipReason: skipReason ?? null,
            refusal: isArmingRefusal,
            ...(isSupersededCarrier
              ? { supersededBy: mergedSiblingKeys.join(", ") }
              : {}),
          },
        };
        if (isSupersededCarrier) {
          // The card's work provably landed via the merged sibling. The audit row
          // (with `supersededBy`) is the only record: no park, neither the
          // comment nor the assignee wake fires, and it does not count as failed.
          await logActivity(db, audit);
          continue;
        }
        const cause = isArmingRefusal
          ? `merge arming was REFUSED at close (${refusalReason}) and the approved head was never certified`
          : "the decision-carried merge never landed";
        await deps.svc.addComment(
          issue.id,
          `[Done-close landing] ${issue.identifier ?? "(unknown issue)"}: PR ${prKey} is closed-unmerged past the done-close grace window — ${cause}. ${cardParked ? "This card is parked blocked, not done: re-open/merge" : "Re-open/merge"} the PR and verify the deliverable.`,
          {},
          { authorType: "system" },
        );
        if (opts.wakeup && issue.assigneeAgentId) {
          await opts.wakeup(issue.assigneeAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_commented",
            payload: { issueId: issue.id, mutation: "comment" },
          });
        }
        // The audit row follows the notification, or it would suppress a retry.
        await logActivity(db, audit);
        counts.failed += 1;
        continue;
      }

      // A live open draft cannot enter the merge queue. Park the done card with
      // an explicit board action; the audit row only suppresses repeated comments,
      // never the park if an earlier update failed.
      // Use the LIVE draft flag, not the cached mention. Unknown flags defer.
      if (draft === "unknown") {
        counts.deferred += 1;
        continue;
      }
      if (state === "open" && draft === true && !foreignDraft) {
        if (!verdictEligible) {
          // A freshly-closed card gets the landing grace before naming a draft
          // stranded (same conservatism as _failed); defer to a later sweep.
          counts.deferred += 1;
          continue;
        }
        const alreadyReported = alreadyDraftStranded.has(prKey);
        if (!hasMergedSibling && !cardParked) {
          // Persist the park before notification; a failed update leaves the
          // card done and eligible on the next sweep.
          await deps.svc.update(issue.id, {
            status: "blocked",
            unblockDescriptor: {
              owner: "board",
              action: `Run ${ownOpenDrafts.map((d) => `gh pr ready ${d.pr.number} for ${d.prKey}`).join("; ")}, then republish approval at the ready head via the board merge-arming/republish action; verify the PR lands before closing this card done`,
            },
          });
          cardParked = true;
        }
        if (!alreadyReported) {
          const audit = {
            companyId: issue.companyId,
            actorType: "system" as const,
            actorId: DONE_CLOSE_LANDING_ACTOR_ID,
            agentId: null,
            runId: null,
            agentApiKeyId: null,
            action: DONE_CLOSE_LANDING_DRAFT_STRANDED_ACTION,
            entityType: "issue" as const,
            entityId: issue.id,
            issueId: issue.id,
            details: {
              identifier: issue.identifier ?? null,
              pr: prKey,
              prState: state,
              draft: true,
              skipReason: skipReason ?? null,
              refusal: isArmingRefusal,
              ...(hasMergedSibling
                ? { supersededBy: mergedSiblingKeys.join(", ") }
                : {}),
            },
          };
          // A merged sibling needs no notification. An unmerged draft's audit
          // must follow the successful comment/wake, or it would suppress retry.
          if (hasMergedSibling) await logActivity(db, audit);
          else pendingDraftAudits.push(audit);
        }
        if (hasMergedSibling) {
          // The card's work landed via the merged sibling: audit only.
          continue;
        }
        if (!alreadyReported) newlyStrandedDrafts.push(prKey);
        if (
          newlyStrandedDrafts.length > 0 &&
          prKey === ownOpenDrafts[ownOpenDrafts.length - 1]!.prKey
        ) {
          await deps.svc.addComment(
            issue.id,
            `[Done-close landing] ${issue.identifier ?? "(unknown issue)"}: PR ${newlyStrandedDrafts.join(", ")} ${newlyStrandedDrafts.length === 1 ? "is" : "are"} still an open DRAFT past the done-close grace window. This card is parked blocked until ${newlyStrandedDrafts.length === 1 ? "the PR is" : "the PRs are"} ready, approval is republished, and the deliverable lands.`,
            {},
            { authorType: "system" },
          );
          if (opts.wakeup && issue.assigneeAgentId) {
            await opts.wakeup(issue.assigneeAgentId, {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_commented",
              payload: { issueId: issue.id, mutation: "comment" },
            });
          }
          for (const audit of pendingDraftAudits) await logActivity(db, audit);
          counts.draftStranded += 1;
        }
        continue;
      }

      // SUP-15381 (ADR-091 D1): a shared-carrier child whose close was refused by
      // the prefix predicate can NEVER land through its own card — the head ref
      // belongs to the parent's shared branch and can never carry this card's
      // identifier prefix (SUP-15098 / SUP-15126 / SUP-15203).
      //
      // Split on `deadlocked` (SUP-17092/B): when the child sits inside the carrier
      // owner's OWN blocker closure, the attribution is provably a deadlock — no
      // agent has a live path to land it, and resting the card `done` is a false
      // terminal (it removes the board's only button and, pre-SUP-17098, discharged
      // the card as a resolved dependency, waking dependents on a delivery that
      // provably never landed). The deadlocked case therefore PARKS the card
      // `blocked` with a first-class unblock descriptor. When the carrier owner
      // still has a live actionable path (`deadlocked === false`), SUP-15381's
      // rationale stands — attribute and leave done; SUP-17098's predicate keys on
      // the attribution row below to withhold the dependent wake in that case.
      if (isSharedCarrierRefusal(refusalReason)) {
        const carrier = await resolveCarrierOwner(db, issue.companyId, issue.id);
        if (carrier) {
          // SUP-17092/B round-1 (deadlocked-attribution-row-skips-required-park):
          // the deadlocked disposition is a LIVE property — re-derive it on every
          // sweep instead of freezing it from a prior attribution row. A prior row
          // bounds RE-LOGGING / re-commenting only, never the park itself: a card
          // is only ever a sweep candidate while it is `done` (discovery selects
          // status = done), so a deadlocked card still sitting `done` here means the
          // park it implies has not stuck (the `svc.update` threw, or the run was
          // interrupted right after the log). The prior early-continue skipped that
          // card forever, leaving a false terminal `done` and keeping its dependent
          // wake suppressed — the exact ghost pass this removes.
          const alreadyAttributedForPr = alreadyAttributed.has(prKey);
          const deadlocked = await issueInBlockerClosure(
            db,
            issue.companyId,
            carrier.ownerId,
            issue.id,
          );
          const carrierName = carrier.identifier ?? carrier.ownerId;
          if (deadlocked) {
            // SUP-17092/B: provable deadlock — park `blocked` with a first-class
            // unblock descriptor naming the carrier owner and its root-cause
            // non-terminal blockers, instead of leaving the card a false `done`.
            const rootCauseNames = (
              await listNonTerminalRootCauseBlockers(db, issue.companyId, carrier.ownerId)
            ).map((r) => r.identifier ?? r.id);
            if (!alreadyAttributedForPr) {
              await logActivity(db, {
                companyId: issue.companyId,
                actorType: "system",
                actorId: DONE_CLOSE_LANDING_ACTOR_ID,
                agentId: null,
                runId: null,
                agentApiKeyId: null,
                action: DONE_CLOSE_LANDING_ATTRIBUTED_ACTION,
                entityType: "issue",
                entityId: issue.id,
                issueId: issue.id,
                details: {
                  identifier: issue.identifier ?? null,
                  pr: prKey,
                  prState: "open",
                  sharedCarrier: true,
                  refusal: isArmingRefusal,
                  skipReason: skipReason ?? null,
                  carrierOwnerId: carrier.ownerId,
                  carrierIdentifier: carrier.identifier,
                  deadlocked: true,
                  rootCauseBlockers: rootCauseNames,
                },
              });
            }
            // A candidate still `done` has no park yet, or it did not stick:
            // apply it now.
            if (issue.status !== "blocked" && !cardParked) {
              const rootCauseSuffix =
                rootCauseNames.length > 0
                  ? ` Root-cause non-terminal blockers: ${rootCauseNames.join(", ")}.`
                  : "";
              await deps.svc.update(issue.id, {
                status: "blocked",
                unblockDescriptor: {
                  owner: "board",
                  action:
                    `Park resolved by the board: land the shared-carrier branch ${prKey} owned by ${carrierName} ` +
                    `(this card's delivery was refused at the ADR-091 D1 prefix predicate and sits inside ${carrierName}'s own blocker closure, so it is parked, not done). ` +
                    `Unblock by resolving ${carrierName} so its shared head can carry ${issue.identifier ?? "this card"}'s identifier prefix and merge; this card is not a live dependency until it lands.${rootCauseSuffix}`,
                },
              });
              await deps.svc.addComment(
                issue.id,
                `[Done-close landing] ${issue.identifier ?? "(unknown issue)"}: PR ${prKey} is a shared-carrier deliverable refused at the ADR-091 D1 prefix predicate — its head belongs to the shared branch owned by ${carrierName}, so this card cannot land on its own. This card sits inside ${carrierName}'s own blocker closure, so the attribution is a provable deadlock: it is parked (status blocked) with a first-class unblock descriptor rather than left terminal, because a terminal done would remove the board's only button and, pre-SUP-17098, discharge it as a resolved dependency. A re-open/park IS recorded here: the attribution row plus this block.${rootCauseSuffix}`,
                {},
                { authorType: "system" },
              );
            }
            continue;
          }
          // deadlocked === false: SUP-15381's disposition stands — attribute and
          // leave done (no status change). SUP-17098's predicate keys on the
          // attribution row to stop the phantom dependency discharge. Idempotent:
          // a prior row already recorded the attribution, so do not re-log/re-comment.
          if (!alreadyAttributedForPr) {
            await logActivity(db, {
              companyId: issue.companyId,
              actorType: "system",
              actorId: DONE_CLOSE_LANDING_ACTOR_ID,
              agentId: null,
              runId: null,
              agentApiKeyId: null,
              action: DONE_CLOSE_LANDING_ATTRIBUTED_ACTION,
              entityType: "issue",
              entityId: issue.id,
              issueId: issue.id,
              details: {
                identifier: issue.identifier ?? null,
                pr: prKey,
                prState: "open",
                sharedCarrier: true,
                refusal: isArmingRefusal,
                skipReason: skipReason ?? null,
                carrierOwnerId: carrier.ownerId,
                carrierIdentifier: carrier.identifier,
                deadlocked: false,
                rootCauseBlockers: [],
              },
            });
            await deps.svc.addComment(
              issue.id,
              `[Done-close landing] ${issue.identifier ?? "(unknown issue)"}: PR ${prKey} is a shared-carrier deliverable refused at the ADR-091 D1 prefix predicate — its head belongs to the shared branch owned by ${carrierName}, so this card cannot land on its own. The landing obligation is attributed to ${carrierName} and this card is left done. No re-open or park is recorded here.`,
              {},
              { authorType: "system" },
            );
          }
          continue;
        }
      }

      if (foreignDraft) continue;

      // state === "open" past the grace window: re-enqueue (bounded) or escalate.
      // A prior re-enqueue does NOT mean the PR will land: the merge queue ejects
      // PRs (failing checks, conflicts, behind the base branch) and an ejected PR
      // is `open` again — at which point the confirm/failed branches can't fire.
      // So "already re-enqueued → skip forever" is replaced with a bounded attempt
      // count: re-examine on every sweep, re-enqueue only while under the cap, and
      // once exhausted let a still-open PR fall through to the _escalated path.
      const priorReenqueues = reenqueueCounts.get(prKey) ?? 0;
      const reenqueueExhausted = priorReenqueues >= MAX_REENQUEUE_ATTEMPTS;

      // SUP-17133: delivery-repo guard. Merge-arming refuses to stamp a PR whose
      // head repo is not this card's delivery repo (`notDeliveredReasonForPr`,
      // ADR-091 D5), but the re-enqueue leg had no such check — it would call
      // `enableAutoMerge` on the very PR arming had deliberately refused, and
      // report the structural cross-repo case to the board as a token/API fault.
      // Apply the IDENTICAL merge-arming predicate (single source of truth —
      // `narrowToDelivered`), BEFORE any ejection/head/token/node-id/enableAutoMerge
      // work, and spend no MAX_REENQUEUE_ATTEMPTS slot on a cross-repo head. A
      // predicate that cannot be evaluated (`identity-unresolved`: the card has no
      // resolvable delivery identity) preserves the pre-existing re-enqueue
      // behaviour — it is never a silent widen to arming an unproven head.
      let deliveryRefusal: { reason: string; headRepo: string; deliveryRepo: string } | null = null;
      const delivery = await narrowToDelivered(db, issue.companyId, issue.id, [pr]);
      if (delivery.outcome === "not-delivered") {
        deliveryRefusal = {
          reason: notDeliveredReasonForPr(
            pr,
            delivery.deliveryRepo,
            delivery.deliveryBranch,
            delivery.requiredIdentifier,
          ),
          headRepo: `${pr.owner}/${pr.repo}`,
          deliveryRepo: `${delivery.deliveryRepo.owner}/${delivery.deliveryRepo.repo}`,
        };
      }

      // SUP-15315: head-authorization gate. Set when the live head is positively
      // UNSTAMPED (refused); the pair then falls through to the escalation path
      // below with the head-moved cause instead of being armed.
      let refusedHead: { headSha: string; approvedHeadSha: string | null; reason: string } | null = null;
      // SUP-15953: set when the last merge-queue ejection was `merge_conflict` and
      // the head has NOT moved since. The re-enqueue is refused (recorded, bounded
      // to one row per PR+head), and no MAX_REENQUEUE_ATTEMPTS slot is consumed.
      let ejectionRefusal: { headSha: string; reason: string; ejectedAt: string | null } | null = null;

      if (deliveryRefusal === null && !reenqueueExhausted && mergeArmingEnabled) {
        // SUP-15953 predicate FIRST: a conflict-ejected PR cannot be landed by
        // re-enqueueing the same head, so never spend a head-authorization read or
        // a queue add on it. An unreadable ejection read or reason fails closed.
        const ejectionGate = await authorizeReenqueueAfterEjection(issue.companyId, pr);
        if (ejectionGate.kind === "deferred") {
          counts.deferred += 1;
          continue;
        }
        if (ejectionGate.kind === "refused") {
          ejectionRefusal = ejectionGate;
          await recordEjectionRefusal(issue, prKey, ejectionGate, alreadyRefused);
        } else {
          const gate = await authorizeReenqueueHead(issue.companyId, pr, approvedHeadSha, cardState);
          if (gate.kind === "deferred") {
            // AC4: unresolvable head or approval status — fail closed, never
            // re-enqueue and never report; retry on a later sweep.
            counts.deferred += 1;
            continue;
          }
          if (gate.kind === "refused") {
            // AC2/AC3: head positively unstamped — record the refusal and fall
            // through to the escalation path below with the head-moved cause.
            refusedHead = gate;
          } else {
            const reenqueueSucceeded = await attemptReenqueue(
              issue.companyId,
              pr,
              gate.headSha,
              // Right before the arm the head and the approval are read again, with the certificate
              // as it is now: the authorization above was given for one head and may not outlive it.
              async () => authorizeReenqueueHead(
                issue.companyId,
                pr,
                approvedHeadSha,
                mergeArmingEnabled ? await readCardExecutionState(db, issue.id) : null,
              ),
              issue.id,
            );
            if (reenqueueSucceeded) {
              await logActivity(db, {
                companyId: issue.companyId,
                actorType: "system",
                actorId: DONE_CLOSE_LANDING_ACTOR_ID,
                agentId: null,
                runId: null,
                agentApiKeyId: null,
                action: DONE_CLOSE_LANDING_REENQUEUED_ACTION,
                entityType: "issue",
                entityId: issue.id,
                issueId: issue.id,
                details: {
                  identifier: issue.identifier ?? null,
                  pr: prKey,
                  prState: "open",
                  skipReason: skipReason ?? null,
                  refusal: isArmingRefusal,
                },
              });
              counts.reenqueued += 1;
              continue;
            }
          }
        }
      }
      // Carrier authority is an owner-controlled wait, never a manual-merge remedy.
      if (await childCarrierStampBlock(db, issue.companyId, {
        owner: pr.owner, repo: pr.repo, number: pr.number, headRef: pr.headRefName,
      }, issue.id)) {
        counts.deferred += 1;
        continue;
      }

      // SUP-15953: a candidate inside the widened re-enqueue window but outside
      // the landing-verdict window gets NO verdict yet — including escalation —
      // UNLESS the re-enqueue cap is exhausted (SUP-17656: #825). An exhausted
      // PR must escalate now; waiting the full 24h grace would leave the card
      // silently stuck with no re-enqueue attempts remaining.
      if (!verdictEligible && !reenqueueExhausted) {
        counts.deferred += 1;
        continue;
      }

      // Escalate: the PR's head repo is not this card's delivery repo (SUP-17133,
      // ADR-091 D5), the re-enqueue cap is exhausted (still open), the lane is
      // closed, the re-enqueue attempt failed this tick, or the live head was
      // positively UNSTAMPED (head-authorization refusal).
      const escalationReason = deliveryRefusal
        ? deliveryRefusal.reason
        : reenqueueExhausted
          ? `the PR has been re-enqueued ${priorReenqueues} times and is still open past the done-close grace window — the merge queue is not landing it (e.g. failing checks, conflicts, or it is behind the base branch)`
          : refusedHead
            ? refusedHead.reason
            : ejectionRefusal
              ? ejectionRefusal.reason
              : mergeArmingEnabled
                ? "re-enqueue attempt failed (no resolvable GitHub token or API error)"
                : "merge arming lane is closed for this company (mergeArmingEnabled=false) — no agent can re-enqueue the PR into the merge queue";
      counts.unarmable.push({ identifier: issue.identifier ?? issue.id, pr: prKey, reason: escalationReason });
      if (!alreadyEscalated.has(prKey)) {
        const reason = escalationReason;
        // The park precedes notification, so a failed comment or wake leaves the
        // card discoverable; it never replaces a draft or closed-unmerged park.
        if (!cardParked) {
          await deps.svc.update(issue.id, {
            status: "blocked",
            unblockDescriptor: {
              owner: "board",
              action: `${deliveryRefusal
                ? `File the deliverable under a project bound to ${deliveryRefusal.headRepo} (ADR-091 D5); ${prKey} is not this card's delivery repo (${deliveryRefusal.deliveryRepo}), so the backstop will not re-enqueue it`
                : reenqueueExhausted
                  ? `Fix and merge PR ${prKey} (re-enqueued ${MAX_REENQUEUE_ATTEMPTS}x, still not landing — check CI checks, conflicts, or rebase onto the base branch) or re-open the card`
                  : refusedHead
                    ? `Re-approve PR ${prKey} at its current head ${refusedHead.headSha.slice(0, 7)} to re-stamp paperclip/approved (approval stamp is ${refusedHead.approvedHeadSha ? `stranded on ${refusedHead.approvedHeadSha.slice(0, 7)}` : "missing"}) — re-review, not rebase/CI, is the unblock; the merge queue will not arm an unauthorized head`
                    : ejectionRefusal
                      ? `Rebase PR ${prKey} onto its base branch to produce a new head (last merge_conflict ejection left head ${ejectionRefusal.headSha.slice(0, 7)} unchanged) — the sweep re-enqueues it automatically once the head has moved`
                      : `Manually merge or re-enqueue PR ${prKey} into the merge queue (merge arming lane is ${mergeArmingEnabled ? "open but re-enqueue failed" : "closed for this company"})`} ${ESCALATION_PARK_MARKER}`,
            },
          });
        }
        await deps.svc.addComment(
          issue.id,
          deliveryRefusal
            ? `[Done-close landing] ${issue.identifier ?? "(unknown issue)"}: PR ${prKey} cannot be re-enqueued — ${deliveryRefusal.reason}. The backstop will not arm a merge on a PR this card did not deliver.`
            : reenqueueExhausted
              ? `[Done-close landing] ${issue.identifier ?? "(unknown issue)"}: PR ${prKey} is still open past the done-close grace window after ${MAX_REENQUEUE_ATTEMPTS} re-enqueue attempts — the merge queue is not landing it (${reason}). Board/operator must fix the PR (checks/conflicts/rebase) and merge it, or re-open the card.`
              : refusedHead
                ? `[Done-close landing] ${issue.identifier ?? "(unknown issue)"}: PR ${prKey} cannot be re-enqueued — ${refusedHead.reason}. Re-review and re-approve the PR at its current head to re-stamp paperclip/approved (or land it through the review lane); the merge queue will not arm an unauthorized head.`
                : ejectionRefusal
                  ? `[Done-close landing] ${issue.identifier ?? "(unknown issue)"}: PR ${prKey} cannot be re-enqueued — ${ejectionRefusal.reason}. Rebase the branch onto the base branch to produce a new head; the sweep re-enqueues a conflict-ejected PR automatically once its head has moved.`
                  : `[Done-close landing] ${issue.identifier ?? "(unknown issue)"}: PR ${prKey} is still open past the done-close grace window and cannot be re-enqueued by an agent — ${reason}. Board/operator must manually enable merge arming or merge the PR.`,
          {},
          { authorType: "system" },
        );
        if (opts.wakeup && issue.assigneeAgentId) {
          await opts.wakeup(issue.assigneeAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_commented",
            payload: { issueId: issue.id, mutation: "comment" },
          });
        }
        // The ledger rows follow the notification, or they would suppress a retry.
        if (refusedHead) {
          // SUP-15315 (AC2): durable refusal row — the live head is not covered
          // by an authorized head, so no re-enqueue row is written for it.
          await logActivity(db, {
            companyId: issue.companyId,
            actorType: "system",
            actorId: DONE_CLOSE_LANDING_ACTOR_ID,
            agentId: null,
            runId: null,
            agentApiKeyId: null,
            action: DONE_CLOSE_LANDING_REENQUEUE_REFUSED_ACTION,
            entityType: "issue",
            entityId: issue.id,
            issueId: issue.id,
            details: {
              identifier: issue.identifier ?? null,
              pr: prKey,
              headSha: refusedHead.headSha,
              approvedHeadSha: refusedHead.approvedHeadSha,
              reason: refusedHead.reason,
            },
          });
        }
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: "system",
          actorId: DONE_CLOSE_LANDING_ACTOR_ID,
          agentId: null,
          runId: null,
          agentApiKeyId: null,
          action: DONE_CLOSE_LANDING_ESCALATED_ACTION,
          entityType: "issue",
          entityId: issue.id,
          issueId: issue.id,
          details: {
            identifier: issue.identifier ?? null,
            pr: prKey,
            prState: "open",
            reason,
            skipReason: skipReason ?? null,
            refusal: isArmingRefusal,
          },
        });
        counts.escalated += 1;
      }
    }
  }

  /** The card's execution state as it is now (its certified delivery and any confirmed board release). */
  async function readCardExecutionState(db: Db, issueId: string) {
    const row = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    return (row[0]?.executionState as Record<string, unknown> | null | undefined) ?? null;
  }

  async function readApprovedHeadSha(
    db: Db,
    issueId: string,
  ): Promise<string | null> {
    const row = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    const state = row[0]?.executionState as Record<string, unknown> | null | undefined;
    const approvalStatus = state?.approvalStatus as
      | Record<string, unknown>
      | null
      | undefined;
    const sha = approvalStatus?.approvedHeadSha;
    return typeof sha === "string" && sha.length > 0 ? sha : null;
  }

  /**
   * SUP-15315 / SUP-17965: authorizes a PR's live head for the re-enqueue path.
   * Resolves the live head SHA and REQUIRES that head to carry a real
   * `paperclip/approved` success status — the same predicate the merge boundary
   * (`check-paperclip-approved.sh`) consumes. Only then is the head `authorized`;
   * otherwise it is positively UNSTAMPED → `refused`. Any unreadable head or
   * status → `deferred` (fail closed, AC4).
   *
   * SUP-17965 (#846): the previous version short-circuited to `authorized` when
   * the live head equaled the card's pinned anchor (`approvedHeadSha`) WITHOUT a
   * status read. The anchor is written before/independently of the stamp publish,
   * so a terminal (done) card whose first publish was skipped/failed/never ran
   * has an anchor but no real stamp — the re-enqueue was then refused by the
   * boundary on the very next check and re-enqueued again, indefinitely, burning
   * runner-hours. A terminal card can never (re)publish a stamp, so the anchor
   * must NOT be trusted as a stamp: the live head's real status is the single
   * source of truth. This hard-refuses case (b) (no stamp can ever exist) while
   * case (a) (head moved, a fresh re-approval can re-stamp the new head) still
   * authorizes once that fresh approval lands a success status on the live head.
   */
  async function authorizeReenqueueHead(
    companyId: string,
    pr: LinkedPullRequest,
    approvedHeadSha: string | null,
    cardState: Record<string, unknown> | null,
  ): Promise<RequeueAuthorization> {
    const head = await fetchHeadViaTokenCandidates(
      db,
      companyId,
      pr.owner,
      pr.repo,
      pr.number,
    );
    if (!head.ok) return { kind: "deferred", reason: head.reason };
    const liveHeadSha = head.headSha;
    // SUP-17965: the anchor alone is not a stamp. Even when it covers the live
    // head, verify the head actually carries a paperclip/approved success status
    // — that is the exact predicate the merge boundary enforces, so a re-enqueued
    // head is one the boundary will not immediately re-eject.
    const status = await fetchHeadApprovedStatusViaTokenCandidates(
      db,
      companyId,
      pr.owner,
      pr.repo,
      liveHeadSha,
      // Strict reading (SUP-20772): the newest paperclip/approved status must be a control-plane success,
      // never a forged or historical one. A board release is a human decision, not a review, so it
      // re-enqueues a card only when the card's own review certified this exact repository, PR and head
      // AND the publisher confirmed that very status: a release whose confirmation is unknown or voided
      // is never consumed.
      {
        strict: true,
        confirmedReleaseStatusId: cardState
          ? consumableReleaseStatusId(cardState, { owner: pr.owner, repo: pr.repo, number: pr.number, headSha: liveHeadSha })
          : null,
      },
    );
    if (!status.ok) return { kind: "deferred", reason: status.reason };
    if (status.approved) return { kind: "authorized", headSha: liveHeadSha };
    const shortLive = liveHeadSha.slice(0, 7);
    const shortAnchor = approvedHeadSha !== null ? approvedHeadSha.slice(0, 7) : null;
    let reason: string;
    if (approvedHeadSha !== null && liveHeadSha === approvedHeadSha) {
      // Case (b): the card's approval anchor points at the live head, but that
      // head carries no paperclip/approved success status. A terminal card cannot
      // publish a new stamp, so re-enqueueing would only re-run the failing
      // Approval precondition. (#846)
      reason =
        `approval can never publish for this head: the card's approval anchor is on the live head ${shortLive} but that head carries no paperclip/approved success status — a terminal card cannot (re)publish a stamp, so re-enqueue would only re-run the failing Approval precondition`;
    } else if (approvedHeadSha !== null) {
      // Case (a): the head moved past the stamped head; a fresh re-approval can
      // re-stamp the new head, so this refusal is provisional, not terminal.
      reason =
        `approval stamp stranded: the card approved head ${shortAnchor} but the live head is ${shortLive}, and that head carries no paperclip/approved success status`;
    } else {
      reason =
        `no valid approval on head: the live head ${shortLive} carries no paperclip/approved success status and the card has no pinned approvedHeadSha`;
    }
    return { kind: "refused", headSha: liveHeadSha, approvedHeadSha, reason };
  }

  /**
   * SUP-15953: decide whether a still-open PR may be re-enqueued given its last
   * merge-queue ejection. A `merge_conflict` ejection on an UNCHANGED head cannot
   * be discharged by re-enqueueing — the same conflict ejects it again — so the
   * re-enqueue is refused until the head moves. "Head moved" is proven by the
   * live head commit's creation time POSTDATING the ejection (the same
   * head-changed-since-ejection predicate the SUP-15952 sweep uses), NOT by
   * comparing the head to the merge-queue group commit. `failed_checks` and every
   * other reason stay on the old behaviour (re-enqueue is the remedy). Fails
   * CLOSED (deferred) when the ejection read cannot be trusted.
   */
  async function authorizeReenqueueAfterEjection(
    companyId: string,
    pr: LinkedPullRequest,
  ): Promise<
    | { kind: "allow" }
    | { kind: "deferred" }
    | { kind: "refused"; headSha: string; reason: string; ejectedAt: string | null }
  > {
    const ejection = await fetchLastMergeQueueEjectionViaTokenCandidates(
      db,
      companyId,
      pr.owner,
      pr.repo,
      pr.number,
    );
    if (!ejection.ok) return { kind: "deferred" };
    if (ejection.lastEjection === null) return { kind: "allow" };
    // An ejection event whose reason could not be read is NOT evidence of a
    // non-conflict reason — fail closed rather than blind re-enqueue.
    if (ejection.lastEjection.reason === null) return { kind: "deferred" };
    if (ejection.lastEjection.reason !== "merge_conflict") return { kind: "allow" };
    // A `merge_conflict` ejection is discharged only by a NEW head: the live
    // head commit must postdate the ejection. `beforeCommit.oid` is the
    // merge-queue GROUP commit — a synthetic commit structurally distinct from
    // the PR head — so it is deliberately NOT compared here by oid; doing so
    // would treat every unchanged head as "moved" and blind-re-enqueue the
    // conflict. Finding:
    // merge-conflict-ejection-compares-head-to-queue-group-commit.
    const liveHeadSha = ejection.headRefOid;
    const headCommitAt = ejection.headCommitAt;
    const ejectedAt = ejection.lastEjection.createdAt;
    const headCommitMs = headCommitAt !== null ? Date.parse(headCommitAt) : NaN;
    const ejectedMs = ejectedAt !== null ? Date.parse(ejectedAt) : NaN;
    if (Number.isNaN(headCommitMs) || Number.isNaN(ejectedMs)) {
      // We cannot prove whether the head moved since the ejection — fail closed
      // rather than risk a blind re-enqueue of a conflict-ejected head.
      return { kind: "deferred" };
    }
    if (headCommitMs > ejectedMs) return { kind: "allow" };
    const prKey = `${pr.owner}/${pr.repo}#${pr.number}`;
    const shortHead = liveHeadSha.slice(0, 7);
    return {
      kind: "refused",
      headSha: liveHeadSha,
      ejectedAt,
      reason:
        `PR ${prKey} was ejected from the merge queue with reason "merge_conflict"` +
        `${ejectedAt ? ` at ${ejectedAt}` : ""}` +
        ` and its head ${shortHead} has not been re-pushed since — re-enqueueing the same head would hit the same conflict`,
    };
  }

  async function recordEjectionRefusal(
    issue: CandidateRow["issue"],
    prKey: string,
    refusal: { headSha: string; reason: string; ejectedAt: string | null },
    alreadyRefused: Set<string>,
  ): Promise<void> {
    const key = refusalKey(prKey, refusal.headSha, "merge_conflict");
    if (alreadyRefused.has(key)) return;
    alreadyRefused.add(key);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "system",
      actorId: DONE_CLOSE_LANDING_ACTOR_ID,
      agentId: null,
      runId: null,
      agentApiKeyId: null,
      action: DONE_CLOSE_LANDING_REENQUEUE_REFUSED_ACTION,
      entityType: "issue",
      entityId: issue.id,
      issueId: issue.id,
      details: {
        identifier: issue.identifier ?? null,
        pr: prKey,
        headSha: refusal.headSha,
        reason: refusal.reason,
        ejectionReason: "merge_conflict",
        ejectedAt: refusal.ejectedAt,
        refusalKind: "merge_conflict_head_unchanged",
      },
    });
  }

  async function attemptReenqueue(
    companyId: string,
    pr: LinkedPullRequest,
    authorizedHeadSha: string,
    reauthorize: () => Promise<RequeueAuthorization>,
    issueId: string,
  ): Promise<boolean> {
    const tokenResult = await resolveGitHubTokenForRepo(db, companyId, pr.owner, pr.repo);
    if (!isGitHubTokenResolution(tokenResult)) {
      logger.info(
        { companyId, owner: pr.owner, repo: pr.repo, reason: tokenResult.reason },
        "done-close backstop: re-enqueue skipped — no GitHub token",
      );
      return false;
    }
    const nodeId = pr.nodeId
      ?? (await fetchGitHubNodeId(tokenResult.token, pr.owner, pr.repo, pr.number)).nodeId;
    if (!nodeId) {
      logger.info(
        { companyId, pr: `${pr.owner}/${pr.repo}#${pr.number}` },
        "done-close backstop: re-enqueue skipped — could not resolve PR node ID",
      );
      return false;
    }
    // The card's authority, captured just before the final read of the head and the approval: a decision
    // reversed, a certificate removed or a reviewer terminated after this point is a difference.
    const guard = await createAuthorityGuard(db, companyId, issueId, { headSha: authorizedHeadSha });
    const authorityChanged = async () => (await guard.stillHolds()) ?? await childCarrierStampBlock(db, companyId, {
      owner: pr.owner, repo: pr.repo, number: pr.number, headSha: authorizedHeadSha, headRef: pr.headRefName,
    }, issueId);
    const again = await reauthorize();
    if (again.kind !== "authorized" || again.headSha !== authorizedHeadSha) {
      logger.info(
        { companyId, pr: `${pr.owner}/${pr.repo}#${pr.number}`, authorizedHeadSha },
        "done-close backstop: re-enqueue skipped — the head or its approval changed after the authorization",
      );
      return false;
    }
    if (await authorityChanged()) return false;
    // The take-back record goes on the card BEFORE the enable call (an arm GitHub accepts is then covered even if this
    // process dies right after); nothing is armed when it cannot be written.
    const armRecord = await openArmRecord(db, companyId, issueId, pr, `${pr.owner}/${pr.repo}#${pr.number}`, nodeId, authorizedHeadSha, guard);
    if (!armRecord.ok) {
      logger.warn({ companyId, pr: `${pr.owner}/${pr.repo}#${pr.number}`, message: armRecord.message }, "done-close backstop: re-enqueue skipped — the take-back record could not be opened");
      return false;
    }
    // GitHub refuses the mutation if the PR's head is not the one authorized.
    const result = await enableAutoMerge(tokenResult.token, nodeId, {
      expectedHeadOid: authorizedHeadSha,
      // Before the first attempt and before every retry.
      beforeAttempt: authorityChanged,
    });
    await armRecord.settleEnable(result);
    if (result.success) {
      // A revocation that committed while the call was in flight could not be seen before it.
      // A recheck that cannot be completed is treated as a change: an arm that cannot be re-verified is taken back.
      const changed = await authorityChanged().catch((error) =>
        `the authority could not be re-verified (${error instanceof Error ? error.message : String(error)})`);
      if (changed) {
        const disabled = await disableAutoMerge(tokenResult.token, nodeId);
        if (disabled.success) await armRecord.forget();
        // An accepted arm that could not be turned off stays on the card and is retried every reconciler tick.
        const kept = disabled.success ? "" : await keepAutoMergeDisarmPending(db, companyId, issueId, pr, nodeId, authorizedHeadSha, changed, disabled.error);
        const where = { companyId, pr: `${pr.owner}/${pr.repo}#${pr.number}`, changed, disabled: disabled.success, disableError: disabled.error, kept };
        if (disabled.success) {
          logger.warn(where, "done-close backstop: re-enqueue taken back — the card's authority changed while auto-merge was being enabled");
        } else {
          logger.error(where, "done-close backstop: auto-merge could NOT be disabled after the card's authority changed while it was being enabled; it must be disabled by hand");
        }
        return false;
      }
      await armRecord.forget();
    }
    if (!result.success) {
      if (result.mayHaveApplied) {
        logger.warn(
          { companyId, pr: `${pr.owner}/${pr.repo}#${pr.number}`, error: result.error },
          "done-close backstop: re-enqueue unconfirmed; the take-back record is retained",
        );
        return false;
      }
      logger.info(
        { companyId, pr: `${pr.owner}/${pr.repo}#${pr.number}`, error: result.error },
        "done-close backstop: re-enqueue failed",
      );
      return false;
    }
    logger.info(
      { companyId, pr: `${pr.owner}/${pr.repo}#${pr.number}`, alreadyQueued: result.alreadyQueued },
      "done-close backstop: re-enqueued PR into merge queue",
    );
    return true;
  }

  return { sweep };
}
