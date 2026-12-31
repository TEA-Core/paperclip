import { deliveryAgentHistory } from "./delivery-agent-history.js";
import { randomUUID } from "node:crypto";
import type {
  IssueExecutionDecision,
  IssueExecutionMonitorClearReason,
  IssueExecutionMonitorPolicy,
  IssueExecutionMonitorState,
  IssueExecutionParticipantSeat,
  IssueExecutionPolicy,
  IssueExecutionStage,
  IssueExecutionStagePrincipal,
  IssueExecutionStallHandoff,
  IssueExecutionStallSignal,
  IssueExecutionState,
  IssueMonitorScheduledBy,
} from "@paperclipai/shared";
import { gitCommitShaSchema, isEmptyExecutionState, issueExecutionPolicySchema, issueExecutionStateSchema } from "@paperclipai/shared";
import { conflict, unprocessable, type HttpError } from "../errors.js";
import { latestDecisionPerStage, resolveDeliverySelfApprovalPrincipals, resolveSelfApprovalPrincipals } from "./approval-status-reconciler.js";
import { resolveCallerSeat, seatAuthorityNextAction } from "./seat-authority-refusal.js";

type AssigneeLike = {
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

type IssueLike = AssigneeLike & {
  status: string;
  responsibleUserId?: string | null;
  createdByAgentId?: string | null;
  createdByUserId?: string | null;
  executionPolicy?: IssueExecutionPolicy | Record<string, unknown> | null;
  executionState?: IssueExecutionState | Record<string, unknown> | null;
  monitorNextCheckAt?: Date | null;
  monitorWakeRequestedAt?: Date | null;
  monitorLastTriggeredAt?: Date | null;
  monitorAttemptCount?: number | null;
  monitorNotes?: string | null;
  monitorScheduledBy?: string | null;
};

type ActorLike = {
  agentId?: string | null;
  userId?: string | null;
};

type RequestedAssigneePatch = {
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

type TransitionInput = {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  previousPolicy?: IssueExecutionPolicy | null;
  requestedStatus?: string;
  requestedAssigneePatch: RequestedAssigneePatch;
  actor: ActorLike;
  /**
   * SUP-16977: the RAW `issues.executionState` column exactly as read from the
   * database, before schema parsing/pruning. `input.issue.executionState` is
   * already the pruned, parsed state by the time `applyMonitorTransition` runs
   * (`applyIssueExecutionPolicyTransition` rebuilds it from `pruned.state`),
   * so the live out-of-band `approvalStatus` subtree can only be re-applied
   * from this raw column.
   */
  rawExecutionState?: Record<string, unknown> | null;
  allowBoardOverride?: boolean;
  commentBody?: string | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  monitorExplicitlyUpdated?: boolean;
  /**
   * When set, a `changes_requested` bounce routes to this principal instead of
   * the policy/legacy return assignee. The summary-generation issue path uses
   * it to guarantee the task always bounces back to the Summarizer agent even
   * when its policy carries a non-Summarizer `returnAssigneeAgentId`
   * (SUP-15768).
   */
  forcedReturnAssignee?: IssueExecutionStagePrincipal | null;
  /**
   * SUP-16525 §4: opt-in authorized re-arm. When true and the issue carries a
   * policy plus an execution state, the transition is short-circuited to
   * `applyExecutionPolicyReArm` instead of the normal stage-advance logic. This
   * is the single sanitized recovery for a policy change that cannot keep the
   * live stage in place (the shape INV-LADDER-1 fails closed on); callers must
   * set it expressly — it is never inferred from the policy diff.
   */
  rearmPointer?: boolean;
  /**
   * Board ruling 2026-10-02 (F1): the route authorized this write only through
   * the org-chain ancestor escape hatch. Used solely to name the caller's seat
   * (`details.callerSeat: "ancestor-hatch"`) on a seat-authority refusal.
   */
  actorViaAncestorHatch?: boolean;
  /**
   * R20: whether the policy's stall arbiter can take work now (an agent of
   * this company that is not paused, terminated or pending approval). The
   * engine cannot read agents, so the caller resolves it from the agent row.
   * Absent counts as unavailable: a caller that never checked can never hand
   * a stalled stage to an agent that will not run it — the round falls
   * through to the ordinary ceiling behaviour instead.
   */
  stallArbiterAvailable?: boolean;
  /**
   * SUP-24054: current-policy stage ids whose durable approval still holds
   * (`listCurrentPolicyApprovedStageIds`). Read only when a `done` request
   * starts the workflow (no active stage). If the executionState projection is
   * absent while the decision rows survive, then when every stage is in this
   * set nothing is re-armed and the requested `done` reaches the
   * done-transition guard, which recovers the ladder from the same rows
   * (SUP-14912). Absent counts as empty.
   */
  decidedStageIds?: readonly string[];
  /**
   * SUP-24233: the full 40-hex head this close delivers, set by the route only
   * after it proved that the latest decision row of every stage in
   * `decidedStageIds` names exactly this head (`durableApprovalHeadMismatches`);
   * the route refuses the close otherwise. The all-approved close writes its
   * completed projection only when this is set, so a completed ladder always
   * rests on approvals of the head being closed.
   */
  decidedStagesHeadSha?: string | null;
  /**
   * SUP-14912: policy stage ids whose latest durable decision row is
   * `approved`, whoever recorded it (`reliedApprovalStageIds`, the rows the
   * done-transition guard recovers the ladder from). Read only when a `done`
   * meets a live cycle whose stage pointer no longer resolves: when every stage
   * is in this set the review ran, so the `done` reaches the guard instead of
   * the `unexecuted_review_stage` refusal. Absent counts as empty.
   */
  decisionApprovedStageIds?: readonly string[];
  /**
   * SUP-28073: the route proved this repository_delivery card carries no
   * pull_request work product of its own and no published merge stamp, so a
   * review-stage participant's `cancelled` write is a superseded close. It
   * records the superseded terminal encoding (decision outcome `cancelled`)
   * only with a verified `supersededDeliveryProof`; otherwise it is refused
   * and never falls back to the changes_requested coercion. Absent or false
   * keeps today's behaviour. Never set by board override paths.
   */
  supersededCloseEligible?: boolean;
  /**
   * The route's verification of the declared delivering pull request
   * (`supersededByPullRequest`). Read only on a superseded close.
   */
  supersededDeliveryProof?: SupersededDeliveryProof;
};

/**
 * Why the route could not verify a declared superseding pull request.
 * `declaration_missing`: the update named none. `card_repository_unresolvable`:
 * the card has no github.com delivery repository. `other_repository`: the
 * declaration names another repository. `not_linked_to_sibling_or_parent`: the
 * parent and no sibling of this card in this company records the pull request
 * as a `pull_request` work product. `not_merged`: GitHub reports it open or
 * closed without a merge. `github_unreadable`: GitHub gave no readable answer.
 */
export type SupersededDeliveryProofFailure =
  | "declaration_missing"
  | "card_repository_unresolvable"
  | "other_repository"
  | "not_linked_to_sibling_or_parent"
  | "not_merged"
  | "github_unreadable";

/** The route's verification of a `supersededByPullRequest` declaration. */
export type SupersededDeliveryProof =
  | { verified: true }
  | { verified: false; reason: SupersededDeliveryProofFailure; cardRepository?: string };

/** Error code of the refusal a superseded close gets without a verified proof. */
export const SUPERSEDED_DELIVERY_PROOF_UNVERIFIED_CODE = "superseded_delivery_proof_unverified";

const SUPERSEDED_DELIVERY_PROOF_FINDINGS: Record<SupersededDeliveryProofFailure, string> = {
  declaration_missing: "No delivering pull request was declared.",
  card_repository_unresolvable:
    "This card has no github.com delivery repository, so no pull request can be proven to be its superseding delivery.",
  other_repository: "The declared pull request is in another repository.",
  not_linked_to_sibling_or_parent:
    "Neither the parent nor any sibling card of this company records the declared pull request as its pull request.",
  not_merged: "GitHub reports the declared pull request as open or closed without a merge.",
  github_unreadable: "GitHub gave no readable answer for the declared pull request.",
};

/**
 * The refusal that replaces the changes_requested coercion for a superseded
 * close whose delivery proof is missing or unverifiable. It names the field to
 * send and what the server will accept.
 */
function supersededDeliveryProofRefusal(proof: SupersededDeliveryProof | undefined): HttpError {
  const reason: SupersededDeliveryProofFailure = proof?.verified === false ? proof.reason : "declaration_missing";
  const cardRepository = proof?.verified === false ? proof.cardRepository : undefined;
  const repository = cardRepository ? ` (${cardRepository})` : "";
  return unprocessable(
    `Closing this superseded review stage as cancelled requires proof that another card delivered the work. `
      + `${SUPERSEDED_DELIVERY_PROOF_FINDINGS[reason]} `
      + `Send supersededByPullRequest with the owner, repo and pullRequestNumber of a pull request that is merged on GitHub, `
      + `is in this card's repository${repository}, and is recorded as a pull request on a sibling or the parent card of this company.`,
    { code: SUPERSEDED_DELIVERY_PROOF_UNVERIFIED_CODE, reason, ...(cardRepository ? { cardRepository } : {}) },
  );
}

export type ReviewEscalationSignal = {
  escalatedToUserId: string;
  stageId: string;
  stageType: string;
  maxRounds: number;
  changesRequestedCount: number;
  returnAssignee: IssueExecutionStagePrincipal;
};

/**
 * R20: emitted ONLY on the transition that hands a stalled review stage to its
 * stall arbiter. A pure signal like `reviewEscalation`: the route that records
 * the accompanying `changes_requested` decision writes the activity row.
 */
export type StallEscalationSignal = {
  arbiterAgentId: string;
  stageId: string;
  stageType: string;
  afterRounds: number;
  maxRounds: number;
  changesRequestedCount: number;
  signals: IssueExecutionStallSignal[];
  fromParticipant: IssueExecutionStagePrincipal | null;
  returnAssignee: IssueExecutionStagePrincipal;
  deliveredHeadSha: string | null;
};

/** Activity action recording a review-stall hand-off to the stall arbiter (R20). */
export const REVIEW_STALL_ESCALATED_ACTION = "issue.review_stall_escalated";

type TransitionResult = {
  patch: Record<string, unknown>;
  decision?: Pick<IssueExecutionDecision, "stageId" | "stageType" | "outcome" | "body">;
  workflowControlledAssignment?: boolean;
  /**
   * Stage ids that were present in the incoming `executionState.completedStageIds`
   * / `skippedStageIds` but no longer exist in the policy being written. Pruned
   * so the state stays scoped to the surviving policy revision (SUP-14590).
   */
  droppedStageIds?: string[];
  /**
   * Set ONLY when a changes-requested round cap is exhausted and the pending
   * review is escalated to the responsible human instead of bouncing back to the
   * implementer. This is a pure signal: the service does not create the
   * interaction. The route that records the accompanying `changes_requested`
   * decision uses it to mint exactly one review-escalation interaction addressed
   * to that human (SUP-14805). The hold re-assertion path never sets this, so a
   * re-asserting drift PATCH cannot mint a duplicate.
   */
  reviewEscalation?: ReviewEscalationSignal;
  /**
   * Set ONLY when a stalled review stage is handed to the policy's stall
   * arbiter (R20). Never set by drift re-assertion of an existing hand-off.
   */
  stallEscalation?: StallEscalationSignal;
};

/**
 * Consecutive agent-initiated changes-requested rounds tolerated on one stage
 * before the pending review escalates to the responsible human. Policies can
 * override via `maxReviewRounds`; human decisions always reset the counter.
 * The raised ceiling of 10 (R20) applies only to a policy that carries
 * `stallEscalation`: a loop that still makes progress may run to 10, a stalled
 * one is caught earlier by the arbiter. A policy without `stallEscalation`
 * keeps `BASE_MAX_REVIEW_ROUNDS`, so the raise never yields a bare 10.
 * Do not roll back by editing this constant: the rollback procedure (clear
 * stored `stallEscalation` first) is in docs/guides/execution-policy.md,
 * "Round Ceiling and Stall Escalation".
 */
export const DEFAULT_MAX_REVIEW_ROUNDS = 10;

/** Pre-R20 default ceiling, kept for policies with no stall arbiter. */
export const BASE_MAX_REVIEW_ROUNDS = 3;

/**
 * R20 stall signal written by a reviewer: a decision-comment line that is
 * exactly `Code acceptable: yes` (the remaining finding is not something the
 * implementer can change). The whole line must be the marker, case-insensitive;
 * it may be a list item or block quote and may bold the key or the answer.
 * Prose that mentions the phrase, or a line that adds anything after `yes`,
 * does not count.
 */
const CODE_ACCEPTABLE_MARKER =
  /^[ \t]*(?:[-*>][ \t]*)?(?:\*\*|__)?code acceptable(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(?:\*\*|__)?yes(?:\*\*|__)?[ \t\r]*$/im;

const COMPLETED_STATUS: IssueExecutionState["status"] = "completed";
const PENDING_STATUS: IssueExecutionState["status"] = "pending";
const CHANGES_REQUESTED_STATUS: IssueExecutionState["status"] = "changes_requested";
const MONITOR_INVALID_MESSAGE = "Monitor can only be scheduled on issues assigned to an agent in in_progress, in_review, or blocked";
const MONITOR_BOUNDS_EXHAUSTED_MESSAGE = "Monitor bounds are already exhausted";
const STAGE_DECISION_COMMENT_HINT = "Include the decision comment in the same PATCH request; prior comments are not considered.";
export const REDACTED_ISSUE_MONITOR_EXTERNAL_REF = "[redacted]";

function normalizeMonitorNotes(notes: string | null | undefined) {
  if (typeof notes !== "string") return null;
  const trimmed = notes.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeMonitorText(value: string | null | undefined) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function redactIssueMonitorExternalRef(value: string | null | undefined) {
  return normalizeMonitorText(value) ? REDACTED_ISSUE_MONITOR_EXTERNAL_REF : null;
}

function monitorMetadataFromPolicy(monitor: IssueExecutionMonitorPolicy) {
  return {
    kind: monitor.kind ?? null,
    serviceName: normalizeMonitorText(monitor.serviceName),
    externalRef: redactIssueMonitorExternalRef(monitor.externalRef),
    timeoutAt: monitor.timeoutAt ?? null,
    maxAttempts: monitor.maxAttempts ?? null,
    recoveryPolicy: monitor.recoveryPolicy ?? null,
  };
}

function monitorMetadataFromState(state: IssueExecutionMonitorState | null | undefined) {
  return {
    kind: state?.kind ?? null,
    serviceName: normalizeMonitorText(state?.serviceName),
    externalRef: redactIssueMonitorExternalRef(state?.externalRef),
    timeoutAt: state?.timeoutAt ?? null,
    maxAttempts: state?.maxAttempts ?? null,
    recoveryPolicy: state?.recoveryPolicy ?? null,
  };
}

function recoveredFact(state: IssueExecutionMonitorState | null | undefined) {
  return state?.exhaustionRecoveredAt ? { exhaustionRecoveredAt: state.exhaustionRecoveredAt } : {};
}

function blankExecutionState(): IssueExecutionState {
  return {
    status: "idle",
    currentStageId: null,
    currentStageAttemptId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: null,
    deliveryAuthor: null,
    reviewRequest: null,
    completedStageIds: [],
    lastDecisionId: null,
    lastDecisionOutcome: null,
    monitor: null,
  };
}

function isoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

function monitorStatesEqual(left: IssueExecutionMonitorState | null, right: IssueExecutionMonitorState | null): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function liveApprovalStatus(rawColumn: unknown): unknown {
  if (rawColumn && typeof rawColumn === "object" && "approvalStatus" in rawColumn) {
    return (rawColumn as Record<string, unknown>).approvalStatus;
  }
  return undefined;
}

/**
 * SUP-16977: `rawColumn` is the raw `issues.executionState` column read from
 * the database. The live out-of-band `approvalStatus` subtree is re-applied
 * LAST so it always wins over any stale parsed copy — the same
 * "live subtree is authoritative" rule the merge-arming jsonb_set writers
 * state. When the column holds only `{"approvalStatus": {...}}` the schema
 * parse fails (`parseIssueExecutionState` -> null) and `base` is the blank
 * state, which carries no `approvalStatus` key at all; re-applying here is
 * the only path that keeps the record alive across monitor transitions.
 */
function executionStateWithMonitor(
  stageState: IssueExecutionState | null,
  monitorState: IssueExecutionMonitorState | null,
  rawColumn?: unknown,
): IssueExecutionState | null {
  if (!stageState && !monitorState) return null;
  const base = stageState ? { ...stageState } : blankExecutionState();
  const state: IssueExecutionState = {
    ...base,
    monitor: monitorState,
  };
  const approvalStatus = liveApprovalStatus(rawColumn);
  if (approvalStatus !== undefined) {
    return { ...state, approvalStatus };
  }
  return state;
}

function derivePersistedMonitorState(input: {
  issue: IssueLike;
  state: IssueExecutionState | null;
  policy: IssueExecutionPolicy | null;
}): IssueExecutionMonitorState | null {
  const fromState = input.state?.monitor ?? null;
  const scheduledMonitor = input.policy?.monitor ?? null;
  const nextCheckAt = isoString(input.issue.monitorNextCheckAt) ?? scheduledMonitor?.nextCheckAt ?? fromState?.nextCheckAt ?? null;
  const lastTriggeredAt = isoString(input.issue.monitorLastTriggeredAt) ?? fromState?.lastTriggeredAt ?? null;
  const attemptCount = input.issue.monitorAttemptCount ?? fromState?.attemptCount ?? 0;
  const notes = scheduledMonitor?.notes ?? normalizeMonitorNotes(input.issue.monitorNotes) ?? fromState?.notes ?? null;
  const scheduledByRaw = input.issue.monitorScheduledBy ?? scheduledMonitor?.scheduledBy ?? fromState?.scheduledBy ?? null;
  const scheduledBy =
    scheduledByRaw === "assignee" || scheduledByRaw === "board" ? scheduledByRaw : null;
  const metadata = scheduledMonitor ? monitorMetadataFromPolicy(scheduledMonitor) : monitorMetadataFromState(fromState);
  // The sticky "a recovery already ran" fact lives only in the persisted state.
  const recovered = recoveredFact(fromState);

  if (nextCheckAt) {
    return {
      status: "scheduled",
      nextCheckAt,
      lastTriggeredAt,
      attemptCount,
      notes,
      scheduledBy,
      ...metadata,
      ...recovered,
      clearedAt: null,
      clearReason: null,
    };
  }

  if (fromState?.status === "cleared") {
    return {
      ...fromState,
      notes,
      scheduledBy,
      attemptCount,
      lastTriggeredAt,
      ...metadata,
      ...recovered,
    };
  }

  if (fromState?.status === "triggered" || lastTriggeredAt || attemptCount > 0) {
    return {
      status: "triggered",
      nextCheckAt: null,
      lastTriggeredAt,
      attemptCount,
      notes,
      scheduledBy,
      ...metadata,
      ...recovered,
      clearedAt: null,
      clearReason: null,
    };
  }

  return null;
}

function buildScheduledMonitorState(
  previous: IssueExecutionMonitorState | null,
  monitor: IssueExecutionMonitorPolicy,
): IssueExecutionMonitorState {
  return {
    status: "scheduled",
    nextCheckAt: monitor.nextCheckAt,
    lastTriggeredAt: previous?.lastTriggeredAt ?? null,
    attemptCount: previous?.attemptCount ?? 0,
    notes: monitor.notes ?? null,
    scheduledBy: monitor.scheduledBy,
    ...monitorMetadataFromPolicy(monitor),
    // Only a board-armed write ends the epoch; an agent re-arm keeps the fact (it is refused anyway).
    ...(monitor.scheduledBy === "board" ? {} : recoveredFact(previous)),
    clearedAt: null,
    clearReason: null,
  };
}

function buildTriggeredMonitorState(input: {
  previous: IssueExecutionMonitorState | null;
  triggeredAt: Date;
}): IssueExecutionMonitorState {
  return {
    status: "triggered",
    nextCheckAt: null,
    lastTriggeredAt: input.triggeredAt.toISOString(),
    attemptCount: (input.previous?.attemptCount ?? 0) + 1,
    notes: input.previous?.notes ?? null,
    scheduledBy: input.previous?.scheduledBy ?? null,
    ...monitorMetadataFromState(input.previous),
    ...recoveredFact(input.previous),
    clearedAt: null,
    clearReason: null,
  };
}

function buildClearedMonitorState(input: {
  previous: IssueExecutionMonitorState | null;
  clearReason: IssueExecutionMonitorClearReason;
  clearedAt: Date;
  /** The exhaustion recovery ran for an agent-armed monitor: record the sticky fact. */
  exhaustionRecovered?: boolean;
}): IssueExecutionMonitorState {
  return {
    status: "cleared",
    nextCheckAt: null,
    lastTriggeredAt: input.previous?.lastTriggeredAt ?? null,
    attemptCount: input.previous?.attemptCount ?? 0,
    notes: input.previous?.notes ?? null,
    scheduledBy: input.previous?.scheduledBy ?? null,
    ...monitorMetadataFromState(input.previous),
    ...recoveredFact(input.previous),
    ...(input.exhaustionRecovered ? { exhaustionRecoveredAt: input.clearedAt.toISOString() } : {}),
    clearedAt: input.clearedAt.toISOString(),
    clearReason: input.clearReason,
  };
}

function issueAllowsMonitor(status: string, assigneeAgentId: string | null, assigneeUserId: string | null) {
  return Boolean(assigneeAgentId) && !assigneeUserId && (status === "in_progress" || status === "in_review" || status === "blocked");
}

function monitorClearReasonForIssue(
  status: string,
  assigneeAgentId: string | null,
  assigneeUserId: string | null,
): IssueExecutionMonitorClearReason | null {
  if (status === "done") return "done";
  if (status === "cancelled") return "cancelled";
  if (!issueAllowsMonitor(status, assigneeAgentId, assigneeUserId)) {
    if (assigneeUserId || !assigneeAgentId) return "invalid_assignee";
    return "invalid_status";
  }
  return null;
}

function parseMonitorDate(value: string | null | undefined) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function exhaustedMonitorClearReason(input: {
  monitor: IssueExecutionMonitorPolicy;
  attemptCount: number;
  now: Date;
}): IssueExecutionMonitorClearReason | null {
  const timeoutAt = parseMonitorDate(input.monitor.timeoutAt ?? null);
  if (timeoutAt && input.now.getTime() >= timeoutAt.getTime()) {
    return "timeout_exceeded";
  }
  const maxAttempts = input.monitor.maxAttempts ?? null;
  if (maxAttempts !== null && input.attemptCount >= maxAttempts) {
    return "max_attempts_exhausted";
  }
  return null;
}

function nextAssigneeIds(input: {
  issue: IssueLike;
  requestedAssigneePatch: RequestedAssigneePatch;
  stagePatch: Record<string, unknown>;
}) {
  const assigneeAgentId =
    input.stagePatch.assigneeAgentId !== undefined
      ? (input.stagePatch.assigneeAgentId as string | null)
      : input.requestedAssigneePatch.assigneeAgentId !== undefined
        ? input.requestedAssigneePatch.assigneeAgentId ?? null
        : input.issue.assigneeAgentId ?? null;
  const assigneeUserId =
    input.stagePatch.assigneeUserId !== undefined
      ? (input.stagePatch.assigneeUserId as string | null)
      : input.requestedAssigneePatch.assigneeUserId !== undefined
        ? input.requestedAssigneePatch.assigneeUserId ?? null
        : input.issue.assigneeUserId ?? null;
  return { assigneeAgentId, assigneeUserId };
}

export function stripMonitorFromExecutionPolicy(policy: IssueExecutionPolicy | null): IssueExecutionPolicy | null {
  if (!policy) return null;
  if (!policy.monitor) return policy;
  const { monitor: _monitor, ...rest } = policy;
  return rest;
}

export function setIssueExecutionPolicyMonitorScheduledBy(
  policy: IssueExecutionPolicy | null,
  scheduledBy: IssueMonitorScheduledBy,
): IssueExecutionPolicy | null {
  if (!policy?.monitor) return policy;
  return {
    ...policy,
    monitor: {
      ...policy.monitor,
      scheduledBy,
    },
  };
}

/** Read a stored policy. This does not apply write-side authority checks. */
export function readPersistedIssueExecutionPolicy(input: unknown) {
  if (input == null) return null;
  const parsed = issueExecutionPolicySchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

export function normalizeIssueExecutionPolicy(
  input: unknown,
  // Untrusted callers (the API routes) redact `monitor.externalRef` because it is
  // secret-adjacent. Trusted internal writers set it to a Paperclip run id they must
  // be able to read back — `hasPendingProviderQuotaRecoveryMonitor` compares the
  // persisted ref against the latest run id to avoid restamping a live monitor — so
  // they opt out of redaction.
  options?: {
    preserveMonitorExternalRef?: boolean;
    preserveEmptyPolicy?: boolean;
    // SUP-20771: only the trusted board enrollment may select the release-assurance
    // approval authority. Every create/PATCH/copy path normalizes through here, so
    // refusing it by default keeps a worker from choosing its own approval seat.
    allowReleaseAssuranceAuthority?: boolean;
  },
): IssueExecutionPolicy | null {
  if (input == null) return null;
  const parsed = issueExecutionPolicySchema.safeParse(input);
  if (!parsed.success) {
    throw unprocessable("Invalid execution policy", parsed.error.flatten());
  }
  const releaseAssurance = parsed.data.approvalAuthority === "release_assurance";
  if (releaseAssurance && !options?.allowReleaseAssuranceAuthority) {
    throw unprocessable("approvalAuthority release_assurance can only be selected by a board enrollment");
  }

  const stages = parsed.data.stages
    .map((stage) => {
      const participants: IssueExecutionStage["participants"] = stage.participants
        .map((participant) => ({
          id: participant.id ?? randomUUID(),
          type: participant.type,
          agentId: participant.type === "agent" ? participant.agentId ?? null : null,
          userId: participant.type === "user" ? participant.userId ?? null : null,
        }))
        .filter((participant) => (participant.type === "agent" ? Boolean(participant.agentId) : Boolean(participant.userId)));

      const dedupedParticipants: IssueExecutionStage["participants"] = [];
      const seen = new Set<string>();
      for (const participant of participants) {
        const key = participant.type === "agent" ? `agent:${participant.agentId}` : `user:${participant.userId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        dedupedParticipants.push(participant);
      }

      if (dedupedParticipants.length === 0) return null;
      return {
        id: stage.id ?? randomUUID(),
        type: stage.type,
        phase: stage.phase,
        approvalsNeeded: 1 as const,
        participants: dedupedParticipants,
      };
    })
    .filter((stage): stage is NonNullable<typeof stage> => stage !== null);

  if (
    releaseAssurance &&
    !(
      stages.length === 1 &&
      stages[0].type === "approval" &&
      stages[0].participants.length === 1 &&
      stages[0].participants[0].type === "agent"
    )
  ) {
    throw unprocessable("approvalAuthority release_assurance requires exactly one approval stage with exactly one agent participant");
  }

  const monitor = parsed.data.monitor
    ? {
      nextCheckAt: parsed.data.monitor.nextCheckAt,
      notes: normalizeMonitorNotes(parsed.data.monitor.notes),
      scheduledBy: parsed.data.monitor.scheduledBy,
      kind: parsed.data.monitor.kind ?? null,
      serviceName: normalizeMonitorText(parsed.data.monitor.serviceName),
      externalRef: options?.preserveMonitorExternalRef
        ? normalizeMonitorText(parsed.data.monitor.externalRef)
        : redactIssueMonitorExternalRef(parsed.data.monitor.externalRef),
      timeoutAt: parsed.data.monitor.timeoutAt ?? null,
      maxAttempts: parsed.data.monitor.maxAttempts ?? null,
      recoveryPolicy: parsed.data.monitor.recoveryPolicy ?? null,
    }
    : null;

  const reviewPreset = parsed.data.reviewPreset;
  const authorizationPolicy = parsed.data.authorizationPolicy;
  const returnAssigneeAgentId = parsed.data.returnAssigneeAgentId ?? null;
  const baseRef = parsed.data.baseRef ?? null;
  const stallEscalation = parsed.data.stallEscalation ?? null;
  if (stallEscalation) {
    // At afterRounds == ceiling the responsible human receives the stage first;
    // the arbiter acts at that round only when the issue has no responsible human.
    const ceiling = parsed.data.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
    if (stallEscalation.afterRounds > ceiling) {
      throw unprocessable(
        `executionPolicy.stallEscalation.afterRounds (${stallEscalation.afterRounds}) must not exceed the review-round ceiling (${ceiling}); the round ceiling would escalate to a human before the stall arbiter could act`,
        { field: "stallEscalation.afterRounds", afterRounds: stallEscalation.afterRounds, ceiling },
      );
    }
    // The arbiter is a second opinion outside the reviewers and the author:
    // as the return assignee it would judge its own work, and as a review
    // participant the hand-off would let it approve the stage it arbitrates.
    if (sameAgentId(stallEscalation.toAgentId, returnAssigneeAgentId)) {
      throw unprocessable(
        "executionPolicy.stallEscalation.toAgentId must not be the policy's returnAssigneeAgentId; the arbiter would judge its own work",
        { field: "stallEscalation.toAgentId", agentId: stallEscalation.toAgentId },
      );
    }
    const reviewParticipant = stages.some((stage) =>
      stage.type === "review" && stageHasAgent(stage, stallEscalation.toAgentId),
    );
    if (reviewParticipant) {
      throw unprocessable(
        "executionPolicy.stallEscalation.toAgentId must not be a review-stage participant; the stall arbiter advises outside the reviewers and never approves the stage",
        { field: "stallEscalation.toAgentId", agentId: stallEscalation.toAgentId },
      );
    }
  }

  if (
    stages.length === 0 &&
    !monitor &&
    !reviewPreset &&
    !authorizationPolicy &&
    !returnAssigneeAgentId &&
    !baseRef &&
    parsed.data.maxReviewRounds == null &&
    !parsed.data.requiredQualityReview
  ) {
    // SUP-17459: an explicitly-provided policy with no stages is "no ladder",
    // distinct from a null policy (which inherits the project default at
    // issue create). Trusted internal callers that must preserve that
    // distinction (routine dispatch) opt in via `preserveEmptyPolicy`.
    if (options?.preserveEmptyPolicy) {
      return {
        mode: parsed.data.mode ?? "normal",
        commentRequired: true,
        stages: [],
      };
    }
    return null;
  }

  return {
    mode: parsed.data.mode ?? "normal",
    commentRequired: true,
    stages,
    ...(returnAssigneeAgentId ? { returnAssigneeAgentId } : {}),
    ...(parsed.data.requiredQualityReview ? { requiredQualityReview: parsed.data.requiredQualityReview } : {}),
    ...(monitor ? { monitor } : {}),
    ...(reviewPreset ? { reviewPreset } : {}),
    ...(authorizationPolicy ? { authorizationPolicy } : {}),
    ...(parsed.data.maxReviewRounds != null ? { maxReviewRounds: parsed.data.maxReviewRounds } : {}),
    ...(stallEscalation ? { stallEscalation: { afterRounds: stallEscalation.afterRounds, toAgentId: stallEscalation.toAgentId.toLowerCase() } } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(releaseAssurance ? { approvalAuthority: "release_assurance" as const } : {}),
  };
}

/**
 * SUP-13634: rejects PATCH executionPolicy shapes that would strip the close
 * ladder before the write (and any reviewer/approver detach side-effect) can
 * run.
 *
 * The close ladder is a ratified control (ADR-029/ADR-072); it must not be
 * removable with a two-character value or a bare null. Three destructive
 * shapes are rejected at the write boundary:
 *
 * - an explicitly empty `stages` array (`executionPolicy.stages: []`), unless
 *   the stored policy is *already* stage-less, in which case the array removes
 *   nothing (SUP-13925);
 * - an explicit `executionPolicy: null` on an issue whose stored policy holds
 *   stages, a monitor, or other content that normalization keeps (SUP-24000);
 * - any other body over an issue that currently has stages, where the body
 *   normalizes back to null (e.g. `{}` or `{mode: "normal"}`) so it cannot
 *   silently clear the ladder.
 *
 * `null` over a `null` stored policy stays a no-op and is allowed. SUP-24000:
 * `null` over a stored `stages: []` policy with no other content is also
 * allowed. That policy normalizes to null without the explicit-empty preserve,
 * so the null removes nothing that this guard protects. A
 * monitor-only policy (or a policy with authorization/review-preset content
 * but no stages) can still be cleared or replaced with a body that is not
 * null-as-is and that omits the `stages` field.
 *
 * SUP-13925: the empty-`stages` rejection is scoped to writes that actually
 * remove something. A monitor-only watcher's stored policy is
 * `{mode, stages: [], monitor}` by design, and the natural re-arm idiom is to
 * read that policy, edit `monitor.nextCheckAt`, and write the whole object
 * back. That round-trip carries an explicit `stages: []` and used to 422, which
 * left the only working re-arm path a partial `{monitor: {...}}` body that
 * relies on merge semantics. The round-trip is faithful ONLY while the body
 * keeps carrying the `monitor` key. SUP-22890 falsified the original safety
 * argument ("the identical stored result is reachable by omitting the `stages`
 * key entirely"): omitting `stages` PRESERVES the stored stages (SUP-15377),
 * while the same explicit `stages: []` body with `monitor` dropped normalizes
 * to `null` (SUP-17459 no-ladder collapse) and silently destroys the watcher's
 * only wake path. The null-collapse backstop below now protects a stored
 * monitor, refusing that destructive round-trip with a 422 naming the monitor.
 * Over a policy that *has* stages the rejection is unchanged — that is the
 * case ADR-029/ADR-072 guard.
 *
 * SUP-15377: an omitted `stages` key is a preserve signal, not a clear. The
 * schema's `.default([])` silently turned every stage-less partial write —
 * most routinely a monitor re-arm sending `{mode, commentRequired, monitor}`
 * with no `stages` — into a ladder destruction. The pre-validate middleware
 * now captures `stagesKeyAbsent` before parsing, and `resolvePatchExecutionPolicy`
 * carries the stored stages forward onto the normalized result so those
 * partial writes keep the ladder. This guard scopes its null-clear backstop to
 * bodies where `stagesKeyAbsent` is false, so an omission is no longer rejected
 * here; `resolvePatchExecutionPolicy` performs the preserve. An explicit empty
 * stages array must still retain a stored monitor in the request body, even when
 * another field keeps normalization non-null.
 */
export function assertPatchableExecutionPolicyWrite(input: {
  raw: unknown;
  currentPolicy: IssueExecutionPolicy | null;
  /** True when the client expressly included `stages: []` in the PATCH body,
   *  before the schema default `[]` is applied. */
  stagesExplicitlyEmpty: boolean;
  /** True when the PATCH body omitted the `stages` key entirely (a non-array
   *  object with no `stages` property), captured in pre-validate middleware
   *  before the schema's `.default([])` erases the distinction. Omitting the
   *  key preserves the stored stages rather than clearing them (SUP-15377). */
  stagesKeyAbsent: boolean;
  /** SUP-16525: the issue's stored execution state. When present with a
   *  non-null currentStageId, INV-LADDER-1 rejects stage inserts behind
   *  the live pointer. */
  executionState?: IssueExecutionState | null;
  /** SUP-16525 §4: the caller has expressly, and through an authorized path,
   *  asked for the live pointer to be re-armed as part of this write. INV-LADDER-1
   *  protects the pointer from an *implicit* prefix mutation; a re-arm rewrites
   *  both halves of the pointer from the incoming policy, so the preservation
   *  invariant does not apply. Set this ONLY from an explicit,
   *  authorization-checked request — never inferred from the policy diff. */
  rearmPointer?: boolean;
}): void {
  const { raw, currentPolicy, stagesExplicitlyEmpty, stagesKeyAbsent, executionState, rearmPointer } = input;

  // SUP-13925: only reject when there is a close ladder to strip. `stages: []`
  // over a stored policy that is already stage-less removes no stage, but it is
  // a faithful round-trip only while the body keeps the policy's other content
  // (most importantly `monitor`) intact — the null-collapse backstop below
  // (SUP-22890) refuses the shape that would destroy it. `currentPolicy ===
  // null` still rejects: there is no stored shape being round-tripped, so an
  // explicit empty array there is the ladder-free policy the guard was written
  // to keep off the board.
  if (stagesExplicitlyEmpty && (currentPolicy === null || currentPolicy.stages.length > 0)) {
    throw unprocessable("executionPolicy.stages must not be empty");
  }

  // SUP-24000: the stored explicit-empty policy (SUP-22135) is non-null, but
  // when it holds nothing else, a normalization without the preserve option
  // returns null. A null body removes no content from it, so allow the null,
  // as for a null stored policy.
  if (raw === null && currentPolicy !== null && normalizeIssueExecutionPolicy(currentPolicy) !== null) {
    throw unprocessable(
      "executionPolicy must not be set to null on an issue that currently has a policy; send the full replacement policy instead",
    );
  }

  // SUP-13634 fail-closed backstop: a body that normalizes back to null over
  // stored removable content would silently clear it. SUP-15377: a body that
  // OMITS the `stages` key is no longer a clear — the stored stages are
  // carried forward by `resolvePatchExecutionPolicy` — so this backstop is
  // scoped to bodies where the key was not omitted. SUP-22890: the protected
  // surface is a close ladder OR a stored monitor. A monitor-only watcher
  // (`stages: []`) fell through the stages-only gate, so the SUP-13925
  // round-trip with `monitor` dropped normalized to null and wiped the card's
  // only wake path while reporting 200. The refusal names the field at risk.
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw) &&
      currentPolicy !== null && !stagesKeyAbsent &&
      (currentPolicy.monitor || currentPolicy.stages.length > 0)) {
    const monitorKeyPresent = Object.prototype.hasOwnProperty.call(raw, "monitor");
    if (stagesExplicitlyEmpty && currentPolicy.monitor && !monitorKeyPresent) {
      throw unprocessable(
        "executionPolicy must not clear the issue's monitor; send the full replacement policy including the monitor, or omit the stages key to clear it explicitly",
      );
    }
    const normalized = normalizeIssueExecutionPolicy(raw);
    if (normalized === null) {
      throw unprocessable(
        currentPolicy.stages.length > 0
          ? "executionPolicy must not clear the issue's existing close stages; send the full replacement policy instead"
          : "executionPolicy must not clear the issue's monitor; send the full replacement policy including the monitor, or omit the stages key to clear it explicitly",
      );
    }
  }

  // SUP-16525 INV-LADDER-1: reject stage inserts behind the live stage pointer.
  // Vacuous when the client omitted the stages key (preserve-on-omit: the
  // stored stages are carried forward unchanged, so no insertion is possible).
  // Also vacuous on an authorized §4 re-arm, which rewrites the pointer from
  // the incoming policy instead of preserving it.
  if (
    !rearmPointer &&
    executionState?.currentStageId &&
    !stagesKeyAbsent &&
    raw !== null &&
    typeof raw === "object" &&
    !Array.isArray(raw)
  ) {
    const normalized = normalizeIssueExecutionPolicy(raw);
    if (normalized && normalized.stages.length > 0) {
      assertNoStageInsertedBehindPointer({ policy: normalized, executionState });
    }
  }
}

/**
 * SUP-15377: the normalized execution policy a PATCH should store, with
 * preserve-on-omit semantics for the `stages` key.
 *
 * Omitting `stages` in a PATCH body is a partial-update signal for that one
 * key — "leave my stages alone" — not a clear. The schema's `.default([])`
 * would otherwise turn every stage-less partial write (most commonly a monitor
 * re-arm) into a silent ladder destruction. When the client omitted the
 * `stages` key and the stored policy holds a close ladder, the stored stages
 * are carried forward onto the normalized result so the partial write keeps
 * the ladder.
 *
 * A caller that genuinely wants a stage-less policy must send `stages: []`
  * explicitly; `assertPatchableExecutionPolicyWrite` still refuses that over a
  * stored ladder. Over an already stage-less policy, omission is a no-op (there
  * is nothing to preserve), matching the SUP-13925 monitor-only round-trip.
  *
  * SUP-22135: over a stored policy that is ALREADY explicitly stage-less, every
  * guard-admitted body (explicit `stages: []` round-trip or a partial write
  * whose defaulted stages are empty) resolves to that same stage-less shape —
  * it never collapses to null and wipes the stored policy. A null stored policy
  * still normalizes bare-empty bodies to null; default inheritance is
  * unaffected.
 *
 * A malformed non-object body is returned as `null` rather than thrown: the
 * route has already validated the body against the schema before calling this,
 * so a non-object body is defense-in-depth, not a reachable state.
 *
 * SUP-16525: the resolver is the single boundary that produces the *stored*
 * policy, so it re-runs INV-LADDER-1 over the resolved shape. The route asserts
 * on the client body first; running the invariant again here makes the
 * `executionState` parameter load-bearing rather than decorative — a direct
 * caller that resolves a policy for an armed issue cannot persist a ladder that
 * breaks the pointer, even if it skipped the assert.
 */
export function resolvePatchExecutionPolicy(input: {
  raw: unknown;
  currentPolicy: IssueExecutionPolicy | null;
  stagesKeyAbsent: boolean;
  storedStagesExplicitlyEmpty?: boolean;
  /** SUP-16525: the issue's stored execution state. When present with a
   *  non-null currentStageId, INV-LADDER-1 rejects stage inserts behind the
   *  live pointer (including a shifted/mismatched duplicated pointer). */
  executionState?: IssueExecutionState | null;
  /** SUP-16525 §4: mirror of `assertPatchableExecutionPolicyWrite`'s flag — an
   *  explicit, authorization-checked re-arm resolves the policy for a pointer
   *  rewrite, so the preservation invariant must not refuse it. */
  rearmPointer?: boolean;
}): IssueExecutionPolicy | null {
  const {
    raw,
    currentPolicy,
    stagesKeyAbsent,
    storedStagesExplicitlyEmpty = false,
    executionState,
    rearmPointer,
  } = input;
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return null;

  const storedStages =
    currentPolicy !== null && currentPolicy.stages.length > 0 ? currentPolicy.stages : null;
  const effectiveRaw =
    stagesKeyAbsent && storedStages !== null
      ? { ...(raw as Record<string, unknown>), stages: storedStages }
      : raw;
  // SUP-22135: preserve only a policy whose raw stored representation explicitly
  // carried `stages: []`; legacy monitor-only rows without that key normalize to
  // null and retain their historical default-inheritance behavior.
  const preserveStoredEmptyPolicy =
    storedStagesExplicitlyEmpty && currentPolicy !== null && currentPolicy.stages.length === 0;
  const resolved = normalizeIssueExecutionPolicy(
    effectiveRaw,
    preserveStoredEmptyPolicy ? { preserveEmptyPolicy: true } : undefined,
  );

  // Preserve-on-omit carries the stored stages forward unchanged, so no insert
  // is possible on that path; only an explicit `stages` body can move the
  // pointer. Skip the invariant there to keep the omission path a pure no-op.
  // An authorized §4 re-arm is likewise exempt: it produces the pointer anew.
  if (
    !rearmPointer &&
    executionState?.currentStageId &&
    !stagesKeyAbsent &&
    resolved !== null &&
    resolved.stages.length > 0
  ) {
    assertNoStageInsertedBehindPointer({ policy: resolved, executionState });
  }

  return resolved;
}

/**
 * INV-LADDER-1 (SUP-16525): rejects stage inserts behind the live stage pointer.
 *
 * For a stored execution state S with a non-null currentStageId, and an incoming
 * policy P', the write is admissible iff:
 *   C1: every stage id in S.completedStageIds ∪ S.skippedStageIds that survives
 *       in P' has a position strictly before pos'(S.currentStageId); AND
 *   C2: no stage id that is NOT in S.completedStageIds ∪ S.skippedStageIds
 *       occupies a position before pos'(S.currentStageId).
 *
 * The invariant is vacuous when S.currentStageId is null (no ladder active).
 *
 * §5 pointer consistency: the stored state carries a *duplicated* pointer —
 * both `currentStageId` and `currentStageIndex`. A write is rejected unless the
 * incoming policy keeps `currentStageId` at exactly `S.currentStageIndex`:
 *   - if S.currentStageId is not found in P' the write is rejected (dangling
 *     pointer — the client removed the stage the state points to);
 *   - if S.currentStageId is itself in completedStageIds/skippedStageIds the
 *     write is rejected (a resolved stage cannot still be the live pointer); and
 *   - unless S.currentStageIndex is a number and P'.stages[S.currentStageIndex]
 *     .id === S.currentStageId the write is rejected (a missing/non-numeric or
 *     shifted stored index leaves the two halves of the pointer disagreeing).
 * All are fail-closed: the sanctioned recovery for a policy or state that no
 * longer keeps the live stage in place is the §4 re-arm, not a raw PATCH.
 */
export function assertNoStageInsertedBehindPointer(input: {
  policy: IssueExecutionPolicy;
  executionState: IssueExecutionState | null;
}): void {
  const { policy, executionState } = input;
  const currentStageId = executionState?.currentStageId;
  if (!currentStageId) return;

  const currentIdx = policy.stages.findIndex((s) => s.id === currentStageId);
  if (currentIdx === -1) {
    throw unprocessable(
      "executionPolicy must retain the issue's current stage; the stage pointer references a stage that is not in the incoming policy",
      { code: "execution_policy_current_stage_removed", currentStageId },
    );
  }

  // Captured here, enforced after C1/C2 (see the §5 backstop below).
  const storedIndex = executionState!.currentStageIndex;

  const resolvedIds = new Set([
    ...(executionState!.completedStageIds ?? []),
    ...(executionState!.skippedStageIds ?? []),
  ]);

  // §5 fail-closed: the live pointer must not itself be a resolved
  // (completed/skipped) stage. Such a state is internally inconsistent — a
  // resolved stage cannot still be the stage the issue is waiting on — and a
  // write that keeps it must be refused rather than propagated. The previous
  // C1 loop explicitly excluded `currentStageId` from the "must be strictly
  // before the pointer" rule, which silently accepted it.
  if (resolvedIds.has(currentStageId)) {
    throw unprocessable(
      "executionPolicy keeps a current stage pointer that is already completed or skipped; the live pointer must be an unresolved stage",
      {
        code: "execution_policy_stage_inserted_behind_pointer",
        offendingStageId: currentStageId,
        currentStageId,
      },
    );
  }

  // C1: all surviving completed/skipped stages must be strictly before the pointer
  for (const stage of policy.stages) {
    if (resolvedIds.has(stage.id)) {
      const idx = policy.stages.findIndex((s) => s.id === stage.id);
      if (idx >= currentIdx) {
        throw unprocessable(
          "executionPolicy must not place a completed or skipped stage at or after the current stage pointer",
          { code: "execution_policy_stage_inserted_behind_pointer", offendingStageId: stage.id, currentStageId },
        );
      }
    }
  }

  // C2: no unresolved stage may occupy a position before the pointer
  for (let i = 0; i < currentIdx; i++) {
    const stage = policy.stages[i];
    if (!resolvedIds.has(stage.id)) {
      throw unprocessable(
        "executionPolicy must not insert an unresolved stage before the current stage pointer",
        { code: "execution_policy_stage_inserted_behind_pointer", offendingStageId: stage.id, currentStageId },
      );
    }
  }

  // §5 duplicated-pointer consistency (backstop, checked after C1/C2 so those
  // keep their more specific messages): the persisted state stores currentStageId
  // *and* currentStageIndex. A policy that keeps the id but moves it leaves the
  // stored numeric index pointing at a different stage — e.g. removing a
  // completed stage from the prefix shifts the live stage without inserting
  // anything before it, which both positional loops above stay silent on.
  //
  // Fail closed on a MISSING/non-numeric index too: a non-null live pointer
  // whose stored `currentStageIndex` is null (or otherwise not a number) cannot
  // be verified, so the duplicated pointer is already inconsistent. Accepting it
  // would let a later write trust a numeric index that does not exist.
  if (typeof storedIndex !== "number" || policy.stages[storedIndex]?.id !== currentStageId) {
    throw unprocessable(
      "executionPolicy would leave the stored currentStageIndex inconsistent with currentStageId; the duplicated pointer must be repaired through the authorized re-arm path",
      {
        code: "execution_policy_stage_inserted_behind_pointer",
        offendingStageId:
          typeof storedIndex === "number" ? policy.stages[storedIndex]?.id ?? null : null,
        currentStageId,
        currentStageIndex: typeof storedIndex === "number" ? storedIndex : null,
      },
    );
  }
}

/**
 * SUP-16525 §4: authorized re-arm of the execution state pointer after a policy
 * change. Rewinds currentStageId/currentStageIndex to the first stage in P' that
 * is not in S.completedStageIds. Does NOT add skipped-over stages to
 * completedStageIds; does NOT write skippedStageIds.
 *
 * Returns null when all stages in P' are already completed (no re-arm target).
 */
export function rearmExecutionPolicyPointer(input: {
  policy: IssueExecutionPolicy;
  executionState: IssueExecutionState;
}): { currentStageId: string; currentStageIndex: number } | null {
  const { policy, executionState } = input;
  const completed = new Set(executionState.completedStageIds ?? []);
  const next = policy.stages.find((s) => !completed.has(s.id));
  if (!next) return null;
  const idx = policy.stages.findIndex((s) => s.id === next.id);
  return { currentStageId: next.id, currentStageIndex: idx };
}

/**
 * SUP-16525 §4: the authorized *persisted* re-arm path. `rearmExecutionPolicyPointer`
 * is the pure calculator; this is the single writer that turns its result into a
 * concrete patch, so a policy change that no longer keeps the live stage in place
 * has a real recovery path rather than a dangling helper.
 *
 * The re-armed stage is the first stage in P' not in `S.completedStageIds`,
 * mirroring `nextPendingStage`. `completedStageIds`/`skippedStageIds` are carried
 * forward unchanged — a re-arm is explicitly NOT a completion, so the re-armed
 * stage lands in NEITHER list — and the pending-review counter resets to 0 for
 * the fresh round. `patch.status` is `in_review` and the target stage's
 * participant is assigned, exactly like a normal pending-stage patch.
 *
 * Returns `{ patch: {} }` when P' has no un-completed stage (nothing to re-arm:
 * the ladder is fully resolved, so the completed state stands).
 */
export function applyExecutionPolicyReArm(input: {
  issue: IssueLike;
  policy: IssueExecutionPolicy;
  executionState: IssueExecutionState;
  /** The actor of the policy write that re-arms the pointer (SUP-24563 seat record). */
  seatedBy?: IssueExecutionStagePrincipal | null;
}): TransitionResult {
  const { issue, policy, executionState } = input;
  const rearm = rearmExecutionPolicyPointer({ policy, executionState });
  if (!rearm) return { patch: {} };

  const stage = policy.stages[rearm.currentStageIndex];
  if (!stage || stage.id !== rearm.currentStageId) return { patch: {} };

  const returnAssignee = resolveReturnAssignee({
    policy,
    existingState: executionState,
    currentAssignee: assigneePrincipal(issue),
  });
  const participant = selectStageParticipant(stage, {
    exclude: returnAssignee,
    excludeAgentIds: deliveredAgentExclusions(executionState),
  });
  if (!participant) {
    throw unprocessable(
      `Cannot re-arm the execution pointer: the target stage has no eligible participant; ${participantExclusionReason}`,
      { code: "execution_policy_rearm_no_participant", stageId: stage.id },
    );
  }

  const patch: Record<string, unknown> = {};
  buildPendingStagePatch({
    patch,
    previous: executionState,
    policy,
    stage,
    participant,
    returnAssignee,
    changesRequestedCount: 0,
    seatedBy: input.seatedBy ?? null,
  });
  return { patch, workflowControlledAssignment: true };
}

/**
 * Normalizes a project-level default execution policy for issue creation.
 *
 * Unlike `normalizeIssueExecutionPolicy`, a malformed stored default returns
 * null instead of throwing: the default is injected on behalf of the project,
 * not supplied by the caller, so a bad project row must not make every issue
 * create in that project fail with 422. Issues then keep the pre-existing
 * null-policy behavior rather than being rejected outright.
 */
export function resolveProjectDefaultIssueExecutionPolicy(input: unknown): IssueExecutionPolicy | null {
  if (input == null) return null;
  try {
    return normalizeIssueExecutionPolicy(input);
  } catch {
    return null;
  }
}

export function parseIssueExecutionState(input: unknown): IssueExecutionState | null {
  if (input == null) return null;
  const parsed = issueExecutionStateSchema.safeParse(input);
  if (!parsed.success) return null;
  return parsed.data;
}

export function assigneePrincipal(input: AssigneeLike): IssueExecutionStagePrincipal | null {
  if (input.assigneeAgentId) {
    return { type: "agent", agentId: input.assigneeAgentId, userId: null };
  }
  if (input.assigneeUserId) {
    return { type: "user", userId: input.assigneeUserId, agentId: null };
  }
  return null;
}

function actorPrincipal(actor: ActorLike): IssueExecutionStagePrincipal | null {
  if (actor.agentId) return { type: "agent", agentId: actor.agentId, userId: null };
  if (actor.userId) return { type: "user", userId: actor.userId, agentId: null };
  return null;
}

/**
 * Exact principal identity: same type and byte-equal agent or user id. This is
 * the authorization compare (actor versus seat, return-assignee exclusion,
 * stage membership) and it deliberately does NOT fold agent-id case. The
 * stale-snapshot compares (`executionDecisionParticipantSignature`,
 * `stallHoldSignature`, `foldExecutionStateAgentIds`,
 * `foldExecutionPolicyAgentIds`) fold agent-id case only to decide whether a
 * row changed under the lock; folding here would widen who may act on a stage.
 */
function principalsEqual(a: IssueExecutionStagePrincipal | null, b: IssueExecutionStagePrincipal | null): boolean {
  if (!a || !b) return false;
  if (a.type !== b.type) return false;
  return a.type === "agent" ? a.agentId === b.agentId : a.userId === b.userId;
}

function resolveMaxReviewRounds(policy: IssueExecutionPolicy | null): number {
  const configured = policy?.maxReviewRounds;
  if (typeof configured === "number" && configured > 0) return configured;
  return policy?.stallEscalation ? DEFAULT_MAX_REVIEW_ROUNDS : BASE_MAX_REVIEW_ROUNDS;
}

/**
 * Rounds from which a human non-participant on a pending stage counts as an
 * escalated hold. Without an explicit `maxReviewRounds` this stays at the
 * pre-R20 default ceiling, not the raised one: holds escalated at round 3
 * before the ceiling rose must stay held, and a new escalation always lands at
 * or above the ceiling, so it is recognised too.
 */
function resolveEscalatedHoldMinRounds(policy: IssueExecutionPolicy | null): number {
  const configured = policy?.maxReviewRounds;
  return typeof configured === "number" && configured > 0 ? configured : BASE_MAX_REVIEW_ROUNDS;
}

/** Agent ids are uuids; compare them case-insensitively wherever the arbiter is involved. */
function sameAgentId(left: string | null | undefined, right: string | null | undefined): boolean {
  return Boolean(left) && Boolean(right) && left!.toLowerCase() === right!.toLowerCase();
}

function principalIsAgent(principal: IssueExecutionStagePrincipal | null | undefined, agentId: string): boolean {
  return principal?.type === "agent" && sameAgentId(principal.agentId, agentId);
}

function stageHasAgent(stage: IssueExecutionStage, agentId: string): boolean {
  return stage.participants.some((participant) => principalIsAgent(participant, agentId));
}

/**
 * R20: the pending review stage is held by its stall arbiter. The arbiter is
 * deliberately not a stage participant, so without this the stage-membership
 * repair would re-seat a configured reviewer on the next PATCH and undo the
 * hand-off. Only the arbiter the CURRENT policy names, on the stage the
 * hand-off record names, counts: removing `stallEscalation` from the policy
 * dissolves the hold back to a configured reviewer.
 */
function isStallArbiterHold(input: {
  policy: IssueExecutionPolicy;
  state: IssueExecutionState | null;
  stage: IssueExecutionStage;
  participant: IssueExecutionStagePrincipal;
}): boolean {
  const arbiterId = input.policy.stallEscalation?.toAgentId;
  const handoff = input.state?.stallHandoff;
  return (
    Boolean(arbiterId) &&
    handoff?.stageId === input.stage.id &&
    sameAgentId(handoff.arbiterAgentId, arbiterId) &&
    principalIsAgent(input.participant, arbiterId!) &&
    !stageHasAgent(input.stage, arbiterId!)
  );
}

/**
 * The one case-fold rule for agent ids in a stored execution row, shared by
 * the decision snapshot compare and the route's raw-row compares. The seated
 * participant folds trim + lowercase; the policy's participant list and
 * `stallEscalation.toAgentId` fold lowercase only. User ids are never folded.
 * These folds only decide whether a row is stale; they never decide who may
 * act (see `principalsEqual`).
 */
function foldSeatedAgentId(agentId: string | null | undefined): string {
  return (agentId ?? "").trim().toLowerCase();
}

/** Policy-side agent-id fold (stage participants and `stallEscalation.toAgentId`): lowercase only. */
function foldPolicyAgentId(agentId: string | null | undefined): string {
  return (agentId ?? "").toLowerCase();
}

/** True for a non-null, non-array object (a jsonb record). */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Raw jsonb `executionState` with the seated agent id folded; every other field is untouched. */
export function foldExecutionStateAgentIds(state: unknown): unknown {
  if (!isPlainRecord(state) || !isPlainRecord(state.currentParticipant)) return state;
  const participant = state.currentParticipant;
  if (participant.type !== "agent" || typeof participant.agentId !== "string") return state;
  return { ...state, currentParticipant: { ...participant, agentId: foldSeatedAgentId(participant.agentId) } };
}

/** Raw jsonb `executionPolicy` with stage participant and `stallEscalation.toAgentId` agent ids folded; every other field is untouched. */
export function foldExecutionPolicyAgentIds(policy: unknown): unknown {
  if (!isPlainRecord(policy)) return policy ?? null;
  const folded: Record<string, unknown> = { ...policy };
  if (Array.isArray(policy.stages)) {
    folded.stages = policy.stages.map((stage) => {
      if (!isPlainRecord(stage) || !Array.isArray(stage.participants)) return stage;
      return {
        ...stage,
        participants: stage.participants.map((participant) =>
          isPlainRecord(participant) && participant.type === "agent" && typeof participant.agentId === "string"
            ? { ...participant, agentId: foldPolicyAgentId(participant.agentId) }
            : participant,
        ),
      };
    });
  }
  if (isPlainRecord(policy.stallEscalation) && typeof policy.stallEscalation.toAgentId === "string") {
    folded.stallEscalation = { ...policy.stallEscalation, toAgentId: foldPolicyAgentId(policy.stallEscalation.toAgentId) };
  }
  return folded;
}

/**
 * R20: the policy controls that decide whether, when and to whom a stalled
 * review stage is handed off — the round ceiling, the stall policy and each
 * stage's identity and participants (agent ids case-folded) — in a comparable
 * form. Two policies with equal signatures hand a stall off identically.
 */
function stallHoldSignature(policy: IssueExecutionPolicy | null): string {
  return JSON.stringify([
    policy?.maxReviewRounds ?? null,
    policy?.stallEscalation?.afterRounds ?? null,
    policy?.stallEscalation ? foldPolicyAgentId(policy.stallEscalation.toAgentId) : null,
    (policy?.stages ?? []).map((stage) => [
      stage.id,
      stage.type,
      stage.participants.map((participant) =>
        participant.type === "agent" ? `agent:${foldPolicyAgentId(participant.agentId)}` : `user:${participant.userId ?? ""}`,
      ),
    ]),
  ]);
}

/**
 * R20: whether `previous` and `next` differ in any control that governs a
 * stall hand-off or the round ceiling. The decision transaction compares the
 * policy a decision on a stall-escalation card was computed from with the
 * policy re-read under the row lock, and refuses the decision (hand-off or
 * ordinary bounce) when the policy has since changed.
 */
export function stallHoldControlsDiffer(previous: IssueExecutionPolicy | null, next: IssueExecutionPolicy | null): boolean {
  return stallHoldSignature(previous) !== stallHoldSignature(next);
}

function deliveryBindingValue(delivery: unknown, key: "prNumber" | "prUrl" | "headSha"): unknown {
  if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) return null;
  // jsonb delivery is an untyped object; only these three binding fields are compared.
  const record = delivery as Record<string, unknown>;
  const value = record[key];
  return value ?? null;
}

/**
 * SUP-23260: whether the delivery binding an execution decision was computed
 * from differs from the binding on the locked row. A same-head refresh can
 * add `prNumber` and `prUrl` after the unlocked read; writing the snapshot
 * back would erase them. `headSha` is included so a moved head is not
 * overwritten either. Other delivery fields are not part of this compare.
 */
export function deliveryBindingDiffers(
  previous: IssueExecutionState | null,
  next: IssueExecutionState | null,
): boolean {
  const left = previous?.delivery;
  const right = next?.delivery;
  return (
    deliveryBindingValue(left, "prNumber") !== deliveryBindingValue(right, "prNumber") ||
    deliveryBindingValue(left, "prUrl") !== deliveryBindingValue(right, "prUrl") ||
    deliveryBindingValue(left, "headSha") !== deliveryBindingValue(right, "headSha")
  );
}

/**
 * Comparable form of the seated participant for the stale-snapshot compare.
 * Agent ids fold trim + lowercase. User ids are trimmed but keep their case.
 * Not an authorization compare: actor-versus-seat stays exact.
 */
function executionDecisionParticipantSignature(
  participant: IssueExecutionStagePrincipal | null | undefined,
): string | null {
  if (!participant) return null;
  if (participant.type === "agent") {
    const agentId = foldSeatedAgentId(participant.agentId);
    return agentId.length > 0 ? `agent:${agentId}` : "agent:";
  }
  const userId = participant.userId?.trim() ?? "";
  return userId.length > 0 ? `user:${userId}` : "user:";
}

/**
 * Refuses (409 `review_stall_policy_changed`) a decision computed from a read
 * whose execution state or stall-hold policy controls no longer match the row
 * under the lock. Agent ids compare case-insensitively here, so a case-only
 * rewrite of a stored agent id is not stale; whether the actor holds the seat
 * is decided separately and exactly by the transition.
 */
export function assertExecutionDecisionSnapshotCurrent(
  readState: IssueExecutionState | null,
  readPolicy: IssueExecutionPolicy | null,
  locked: { status?: string | null; executionState?: unknown; executionPolicy?: unknown } | null | undefined,
  issueId: string,
  readStatus?: string | null,
): void {
  const lockedState = parseIssueExecutionState(locked?.executionState ?? null);
  if (
    (lockedState?.deliveredHeadSha ?? null) !== (readState?.deliveredHeadSha ?? null) ||
    (lockedState?.currentStageId ?? null) !== (readState?.currentStageId ?? null) ||
    executionDecisionParticipantSignature(lockedState?.currentParticipant) !==
      executionDecisionParticipantSignature(readState?.currentParticipant) ||
    (lockedState?.lastDecisionId ?? null) !== (readState?.lastDecisionId ?? null) ||
    (lockedState?.changesRequestedCount ?? 0) !== (readState?.changesRequestedCount ?? 0) ||
    (readStatus !== undefined && (locked?.status ?? null) !== readStatus) ||
    stallHoldControlsDiffer(readPolicy, normalizeIssueExecutionPolicy(locked?.executionPolicy ?? null)) ||
    deliveryBindingDiffers(readState, lockedState)
  ) {
    throw conflict(
      "The delivered head, the delivery binding (pull request number, URL or head), the execution policy (round ceiling, stall arbiter or stages), the review stage, the seated participant, the last decision, the review-round counter or the issue status changed while this decision was in flight; this decision was not recorded and the stage was not handed off. A concurrent decision on this stage, including another accept or reject of the same escalation, also causes this refusal. Re-read the issue before deciding; if the decision you intended is already recorded, do not repeat it.",
      {
        code: "review_stall_policy_changed",
        issueId,
        stageId: readState?.currentStageId ?? null,
      },
    );
  }
}

/**
 * R20: the stage-run's hand-off record seats `agentId` as the stall arbiter of
 * the pending stage. Keyed on the hand-off record, not on the current policy:
 * a later policy edit (by anyone) that names another arbiter or lists this
 * agent as a stage participant does not turn the arbiter into a reviewer of
 * the stage-run it was handed.
 */
function seatedByStallHandoff(state: IssueExecutionState | null, stageId: string | null, agentId: string): boolean {
  const handoff = state?.stallHandoff;
  return Boolean(handoff) && handoff!.stageId === stageId && sameAgentId(handoff!.arbiterAgentId, agentId);
}

/**
 * R20: `actorAgentId` currently holds the pending stage as its stall arbiter.
 * While seated, the arbiter may not write the execution policy or the review
 * policy at all: any such write could lift its own hold (ceiling, afterRounds,
 * arbiter, the stall policy) or seat it as a reviewer of the stage it
 * arbitrates.
 */
export function isSeatedStallArbiter(state: IssueExecutionState | null, actorAgentId: string | null | undefined): boolean {
  return (
    Boolean(actorAgentId) &&
    state?.status === PENDING_STATUS &&
    principalIsAgent(state.currentParticipant, actorAgentId!) &&
    seatedByStallHandoff(state, state.currentStageId, actorAgentId!)
  );
}

/**
 * The decision comment without fenced code blocks (``` or ~~~): a marker line
 * quoted inside a code fence is an example, not the reviewer's verdict. An
 * unclosed fence runs to the end of the comment, as in Markdown. A fence
 * closes only on a true closing line: the opener's fence character, a marker
 * at least as long as the opener, and nothing after it but spaces, tabs and an
 * optional CR, so a pseudo-closer (```js, ``` text) cannot end it.
 */
function commentOutsideCodeFences(body: string): string {
  let fence: string | null = null;
  const kept: string[] = [];
  for (const line of body.split("\n")) {
    const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
    if (fence !== null) {
      const closer = /^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/.exec(line)?.[1];
      if (closer !== undefined && closer[0] === fence[0] && closer.length >= fence.length) fence = null;
      continue;
    }
    if (marker !== null) {
      fence = marker;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

/** Same delivered head, compared only between full git shas: a malformed value is never a stall signal. */
function sameHeadSha(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = gitCommitShaSchema.safeParse(left);
  const b = gitCommitShaSchema.safeParse(right);
  return a.success && b.success && a.data.toLowerCase() === b.data.toLowerCase();
}

/**
 * R20 stall trigger, evaluated on an agent changes-requested decision. A
 * review stage is handed to its arbiter when the consecutive agent rounds
 * reach `afterRounds` AND the loop shows a stall signal: the head delivered
 * for this round is the head the previous decision already bounced, or the
 * reviewer's decision says the code is acceptable. A loop that still makes
 * progress (a new head, findings about the code) keeps bouncing to the
 * implementer up to the round ceiling. At most one hand-off per stage-run, and
 * none when the caller could not confirm the arbiter can take work now.
 */
function resolveStallHandoff(input: {
  policy: IssueExecutionPolicy;
  state: IssueExecutionState | null;
  stage: IssueExecutionStage;
  returnAssignee: IssueExecutionStagePrincipal;
  nextRounds: number;
  commentBody: string;
  arbiterAvailable: boolean;
}): { arbiter: IssueExecutionStagePrincipal; signals: IssueExecutionStallSignal[] } | null {
  const config = input.policy.stallEscalation;
  if (!config || input.stage.type !== "review") return null;
  if (input.state?.stallHandoff?.stageId === input.stage.id) return null;
  if (input.nextRounds < config.afterRounds) return null;
  if (!input.arbiterAvailable) return null;
  // Self-approval guards: the arbiter never receives a stage it already sits
  // on as a reviewer, nor one whose work it authored or will be handed back.
  if (
    stageHasAgent(input.stage, config.toAgentId) ||
    principalIsAgent(input.returnAssignee, config.toAgentId) ||
    principalIsAgent(input.state?.deliveryAuthor, config.toAgentId)
  ) {
    return null;
  }
  const signals: IssueExecutionStallSignal[] = [];
  if (sameHeadSha(input.state?.deliveredHeadSha, input.state?.bouncedHeadSha)) signals.push("same_head_rebounced");
  if (CODE_ACCEPTABLE_MARKER.test(commentOutsideCodeFences(input.commentBody))) signals.push("code_acceptable");
  return signals.length > 0
    ? { arbiter: { type: "agent", agentId: config.toAgentId, userId: null }, signals }
    : null;
}

/**
 * The human a review stage escalates to when agents exhaust their
 * changes-requested rounds. Without one the loop keeps handing back to the
 * return assignee (pre-existing behavior) rather than stalling the stage.
 */
function reviewEscalationUserId(issue: IssueLike): string | null {
  const responsible = issue.responsibleUserId?.trim();
  if (responsible) return responsible;
  const creator = issue.createdByUserId?.trim();
  if (creator) return creator;
  return null;
}

function findStageById(policy: IssueExecutionPolicy, stageId: string | null | undefined) {
  if (!stageId) return null;
  return policy.stages.find((stage) => stage.id === stageId) ?? null;
}

function nextPendingStage(policy: IssueExecutionPolicy, state: IssueExecutionState | null) {
  const completed = new Set(state?.completedStageIds ?? []);
  return policy.stages.find((stage) => !completed.has(stage.id)) ?? null;
}

function nextPendingStageAfter(
  policy: IssueExecutionPolicy,
  completedStage: IssueExecutionStage,
  state: IssueExecutionState | null,
) {
  const completed = new Set(state?.completedStageIds ?? []);
  const completedIndex = policy.stages.findIndex((stage) => stage.id === completedStage.id);
  return policy.stages.find((stage, index) => index > completedIndex && !completed.has(stage.id)) ?? null;
}

/** Agent ids that may not be seated on a stage: every agent recorded as
 * having delivered on this card (`deliveryAgentHistory` reads the persistent
 * `deliveredByAgentIds` list plus the recorded delivery author). Such an
 * agent cannot approve its own delivery, so seating it would strand the
 * stage on a reviewer whose approval is refused. */
function deliveredAgentExclusions(state: unknown): ReadonlySet<string> {
  return new Set(deliveryAgentHistory(state));
}

const participantExclusionReason =
  "the return assignee and any agent that delivered on this issue are excluded from participant selection";

function isDeliveryEligible(
  participant: IssueExecutionStagePrincipal,
  deliveredAgentIds?: ReadonlySet<string>,
  deliveryAuthor?: IssueExecutionStagePrincipal | null,
): boolean {
  return participant.type !== "agent" || !participant.agentId ||
    (!deliveredAgentIds?.has(participant.agentId) &&
      !(deliveryAuthor?.type === "agent" && deliveryAuthor.agentId === participant.agentId));
}

function selectStageParticipant(
  stage: IssueExecutionStage,
  opts?: {
    preferred?: IssueExecutionStagePrincipal | null;
    exclude?: IssueExecutionStagePrincipal | null;
    excludeAgentIds?: ReadonlySet<string>;
    deliveryAuthor?: IssueExecutionStagePrincipal | null;
  },
): IssueExecutionStagePrincipal | null {
  // The exclusion is ABSOLUTE. SUP-10602 previously added an allowSelfAsFallback
  // path that, when the exclude left zero participants, fell back to the full
  // participant list "so the stage remains reachable". Reachable meant the
  // excluded principal was handed its own gate: an approval stage routed to the
  // return assignee and it approved itself, recorded as an ordinary `approved`
  // decision that is indistinguishable from a real one. A ratified gate must
  // never be satisfiable by the principal it exists to gate, so returning null
  // here is correct; the deadlock SUP-10602 was chasing is now prevented at the
  // door by assertIssueExecutionPolicyGatesAreEnforceable(), which refuses to
  // store a policy whose stage is gated solely by its own return assignee.
  const exclude = opts?.exclude ?? null;
  const eligible = stage.participants.filter(
    (participant) =>
      !principalsEqual(participant, exclude) &&
      isDeliveryEligible(participant, opts?.excludeAgentIds, opts?.deliveryAuthor),
  );
  if (eligible.length === 0) return null;
  if (opts?.preferred) {
    const preferred = eligible.find((participant) => principalsEqual(participant, opts.preferred ?? null));
    if (preferred) return preferred;
  }
  const first = eligible[0];
  return first ? { type: first.type, agentId: first.agentId ?? null, userId: first.userId ?? null } : null;
}

/**
 * Exact stage membership through `principalsEqual`: a seat whose agent id
 * matches a configured participant only by letter case is not a member, so the
 * membership repair re-seats the configured participant instead.
 */
function stageHasParticipant(stage: IssueExecutionStage, participant: IssueExecutionStagePrincipal | null): boolean {
  if (!participant) return false;
  return stage.participants.some((candidate) => principalsEqual(candidate, participant));
}

function patchForPrincipal(principal: IssueExecutionStagePrincipal | null) {
  if (!principal) {
    return { assigneeAgentId: null, assigneeUserId: null };
  }
  return principal.type === "agent"
    ? { assigneeAgentId: principal.agentId ?? null, assigneeUserId: null }
    : { assigneeAgentId: null, assigneeUserId: principal.userId ?? null };
}

/**
 * A stage dropped by canAutoSkipPendingStage lands in `completedStageIds`, which
 * is the same place a genuinely approved stage lands — and a skip writes no
 * `issue_execution_decisions` row, so afterwards nothing distinguishes the two.
 * 7 review stages on closed issues were found in that state on 2026-08-19 and
 * could not be audited. `skippedStageIds` is the discriminator: a stage id in
 * both lists reached `completed` WITHOUT anyone deciding it.
 */
function mergeSkippedStageIds(
  previous: IssueExecutionState | null,
  added?: string[],
): string[] {
  return Array.from(new Set([...(previous?.skippedStageIds ?? []), ...(added ?? [])]));
}

/**
 * A persisted ladder that is `pending` on no stage, or on a stage the policy
 * does not have. Such a ladder cannot name the stage that still needs a
 * decision, so a done transition must not run on it: a computed auto-skip
 * could pass an unapproved stage. A state that does not parse is not covered.
 */
export function isPendingExecutionLadderUnresolvable(
  policy: Pick<IssueExecutionPolicy, "stages"> | null,
  executionState: unknown,
): boolean {
  const state = parseIssueExecutionState(executionState);
  if (state?.status !== "pending") return false;
  const pointer = state.currentStageId;
  return !pointer || !(policy?.stages ?? []).some((stage) => stage.id === pointer);
}

/** String stage ids in a transition patch's `skippedStageIds`. Other shapes contribute none. */
export function skippedStageIdsFromExecutionState(executionState: unknown): string[] {
  if (executionState == null || typeof executionState !== "object" || Array.isArray(executionState)) {
    return [];
  }
  if (!("skippedStageIds" in executionState)) return [];
  const raw = executionState.skippedStageIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === "string");
}

/**
 * Guard view of a same-request auto-skip. Only skipped ids on the transition
 * patch are merged. A stored live seat stays, so a later mechanism still names
 * the pre-patch participant. A patch with no skipped ids does not borrow ids
 * from the stored row.
 */
export function executionStateWithSameRequestSkips(
  storedState: unknown,
  patchState: unknown,
): unknown {
  const skipped = skippedStageIdsFromExecutionState(patchState);
  if (skipped.length === 0) return storedState;
  if (isEmptyExecutionState(storedState) || typeof storedState !== "object" || Array.isArray(storedState)) {
    return patchState;
  }
  return {
    ...(storedState as Record<string, unknown>),
    skippedStageIds: Array.from(new Set([...skippedStageIdsFromExecutionState(storedState), ...skipped])),
  };
}

/**
 * R20 review-stall bookkeeping carried onto a rebuilt state. The delivered head
 * survives a stage change (the next stage reviews the same delivery); the
 * bounced head and the arbiter hand-off belong to one stage-run and only carry
 * while the rebuilt state stays on that stage. Absent keys stay absent so a
 * state that never used the bookkeeping keeps its exact shape.
 */
function carriedStallFields(
  previous: IssueExecutionState | null,
  stageId: string | null,
): Pick<IssueExecutionState, "deliveredHeadSha" | "bouncedHeadSha" | "stallHandoff" | "deliveredByAgentIds"> {
  if (!previous) return {};
  const sameStage = stageId !== null && previous.currentStageId === stageId;
  return {
    ...(previous.deliveredByAgentIds ? { deliveredByAgentIds: previous.deliveredByAgentIds } : {}),
    ...(previous.deliveredHeadSha ? { deliveredHeadSha: previous.deliveredHeadSha } : {}),
    ...(sameStage && previous.bouncedHeadSha ? { bouncedHeadSha: previous.bouncedHeadSha } : {}),
    ...(sameStage && previous.stallHandoff ? { stallHandoff: previous.stallHandoff } : {}),
  };
}

function recordCompletedStageRounds(
  previous: IssueExecutionState | null,
  completedStageIds: readonly string[],
): Pick<IssueExecutionState, "completedStageRounds"> {
  const rounds = { ...(previous?.completedStageRounds ?? {}) };
  const roundStageId = previous?.status === PENDING_STATUS ? previous.currentStageId : null;
  if (roundStageId && previous?.pendingSince && completedStageIds.includes(roundStageId)) {
    rounds[roundStageId] = previous.pendingSince;
  }
  return Object.keys(rounds).length > 0 ? { completedStageRounds: rounds } : {};
}

function buildCompletedState(
  previous: IssueExecutionState | null,
  currentStage: IssueExecutionStage | null,
  decidedStageIds: readonly string[] = [],
): IssueExecutionState {
  const completedStageIds = Array.from(
    new Set([...(previous?.completedStageIds ?? []), ...decidedStageIds, ...(currentStage ? [currentStage.id] : [])]),
  );
  return {
    status: COMPLETED_STATUS,
    currentStageId: null,
    currentStageAttemptId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: previous?.returnAssignee ?? null,
    deliveryAuthor: previous?.deliveryAuthor ?? null,
    reviewRequest: null,
    completedStageIds,
    skippedStageIds: mergeSkippedStageIds(previous),
    lastDecisionId: previous?.lastDecisionId ?? null,
    lastDecisionOutcome: "approved",
    monitor: previous?.monitor ?? null,
    changesRequestedCount: 0,
    approvalStatus: previous?.approvalStatus,
    delivery: previous?.delivery,
    childCarrierClaim: previous?.childCarrierClaim,
    ...recordCompletedStageRounds(previous, completedStageIds),
    ...carriedStallFields(previous, null),
  };
}

function buildStateWithCompletedStages(input: {
  previous: IssueExecutionState | null;
  completedStageIds: string[];
  skippedStageIds?: string[];
  returnAssignee: IssueExecutionStagePrincipal | null;
}): IssueExecutionState {
  return {
    status: input.previous?.status ?? PENDING_STATUS,
    currentStageId: input.previous?.currentStageId ?? null,
    currentStageAttemptId: input.previous?.currentStageAttemptId ?? null,
    currentStageIndex: input.previous?.currentStageIndex ?? null,
    currentStageType: input.previous?.currentStageType ?? null,
    currentParticipant: input.previous?.currentParticipant ?? null,
    returnAssignee: input.previous?.returnAssignee ?? input.returnAssignee,
    deliveryAuthor: input.previous?.deliveryAuthor ?? null,
    reviewRequest: input.previous?.reviewRequest ?? null,
    completedStageIds: input.completedStageIds,
    skippedStageIds: mergeSkippedStageIds(input.previous, input.skippedStageIds),
    lastDecisionId: input.previous?.lastDecisionId ?? null,
    lastDecisionOutcome: input.previous?.lastDecisionOutcome ?? null,
    monitor: input.previous?.monitor ?? null,
    approvalStatus: input.previous?.approvalStatus,
    delivery: input.previous?.delivery,
    childCarrierClaim: input.previous?.childCarrierClaim,
    ...recordCompletedStageRounds(input.previous, input.completedStageIds),
    ...carriedStallFields(input.previous, input.previous?.currentStageId ?? null),
  };
}

function buildSkippedStageCompletedState(input: {
  previous: IssueExecutionState | null;
  completedStageIds: string[];
  skippedStageIds?: string[];
  returnAssignee: IssueExecutionStagePrincipal | null;
}): IssueExecutionState {
  return {
    status: COMPLETED_STATUS,
    currentStageId: null,
    currentStageAttemptId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: input.previous?.returnAssignee ?? input.returnAssignee,
    deliveryAuthor: input.previous?.deliveryAuthor ?? null,
    reviewRequest: null,
    completedStageIds: input.completedStageIds,
    skippedStageIds: mergeSkippedStageIds(input.previous, input.skippedStageIds),
    lastDecisionId: input.previous?.lastDecisionId ?? null,
    lastDecisionOutcome: input.previous?.lastDecisionOutcome ?? null,
    monitor: input.previous?.monitor ?? null,
    approvalStatus: input.previous?.approvalStatus,
    delivery: input.previous?.delivery,
    childCarrierClaim: input.previous?.childCarrierClaim,
    ...recordCompletedStageRounds(input.previous, input.completedStageIds),
    ...carriedStallFields(input.previous, null),
  };
}

function toStagePrincipal(principal: IssueExecutionStagePrincipal): IssueExecutionStagePrincipal {
  return principal.type === "agent"
    ? { type: "agent", agentId: principal.agentId ?? null, userId: null }
    : { type: "user", userId: principal.userId ?? null, agentId: null };
}

/**
 * SUP-24563: the record of who seated `participant`: always the actor of the
 * seating transition. A participant that re-seats itself is recorded as its
 * own seater, whoever seated it before, so a seat another principal gave it
 * never carries over to work the participant itself moved back into review.
 */
function buildParticipantSeat(
  participant: IssueExecutionStagePrincipal,
  seatedBy: IssueExecutionStagePrincipal | null,
): IssueExecutionParticipantSeat {
  return { participant: toStagePrincipal(participant), seatedBy: seatedBy ? toStagePrincipal(seatedBy) : null };
}

function buildPendingState(input: {
  previous: IssueExecutionState | null;
  stage: IssueExecutionStage;
  stageIndex: number;
  participant: IssueExecutionStagePrincipal;
  returnAssignee: IssueExecutionStagePrincipal | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  changesRequestedCount?: number;
  deliveryAuthor?: IssueExecutionStagePrincipal | null;
  seatedBy: IssueExecutionStagePrincipal | null;
  preserveAttemptId?: boolean;
}): IssueExecutionState {
  const preserveAttemptId =
    input.preserveAttemptId === true &&
    input.previous?.status === PENDING_STATUS &&
    input.previous.currentStageId === input.stage.id &&
    principalsEqual(input.previous.currentParticipant, input.participant);
  return {
    status: PENDING_STATUS,
    currentStageId: input.stage.id,
    currentStageAttemptId: preserveAttemptId
      ? (input.previous?.currentStageAttemptId ?? null)
      : randomUUID(),
    currentStageIndex: input.stageIndex,
    currentStageType: input.stage.type,
    currentParticipant: input.participant,
    returnAssignee: input.returnAssignee,
    deliveryAuthor: input.deliveryAuthor ?? input.previous?.deliveryAuthor ?? null,
    participantSeat: buildParticipantSeat(input.participant, input.seatedBy),
    reviewRequest: input.reviewRequest ?? null,
    completedStageIds: input.previous?.completedStageIds ?? [],
    skippedStageIds: mergeSkippedStageIds(input.previous),
    lastDecisionId: input.previous?.lastDecisionId ?? null,
    lastDecisionOutcome: input.previous?.lastDecisionOutcome ?? null,
    monitor: input.previous?.monitor ?? null,
    changesRequestedCount: input.changesRequestedCount ?? input.previous?.changesRequestedCount ?? 0,
    pendingSince: new Date().toISOString(),
    ...recordCompletedStageRounds(input.previous, []),
    approvalStatus: input.previous?.approvalStatus,
    delivery: input.previous?.delivery,
    childCarrierClaim: input.previous?.childCarrierClaim,
    ...carriedStallFields(input.previous, input.stage.id),
  };
}

function buildChangesRequestedState(
  previous: IssueExecutionState | null,
  currentStage: IssueExecutionStage,
  returnAssignee: IssueExecutionStagePrincipal,
  changesRequestedCount: number,
): IssueExecutionState {
  // A null `previous` is the board-override shape: a stuck card that never
  // entered the pending phase (no executionState row) still has a resolvable
  // target stage, so the decision must land on a fully-formed state rather than
  // spreading nothing. The fallback fills every required field so the widened
  // state satisfies the schema; non-null `previous` keeps its exact prior shape.
  return {
    ...(previous ?? {
      currentStageIndex: null,
      currentParticipant: null,
      deliveryAuthor: null,
      completedStageIds: [],
      skippedStageIds: [],
      lastDecisionId: null,
      pendingSince: null,
    }),
    status: CHANGES_REQUESTED_STATUS,
    currentStageId: currentStage.id,
    currentStageAttemptId: null,
    currentStageType: currentStage.type,
    returnAssignee,
    reviewRequest: null,
    lastDecisionOutcome: "changes_requested",
    changesRequestedCount,
    // R20: the bounced round's delivered head becomes the comparison point for
    // the next round, which starts with no head until its delivery records one.
    ...(previous?.deliveredHeadSha || previous?.bouncedHeadSha
      ? { deliveredHeadSha: null, bouncedHeadSha: previous.deliveredHeadSha ?? null }
      : {}),
  };
}

function buildPendingStagePatch(input: {
  patch: Record<string, unknown>;
  previous: IssueExecutionState | null;
  policy: IssueExecutionPolicy;
  stage: IssueExecutionStage;
  participant: IssueExecutionStagePrincipal;
  returnAssignee: IssueExecutionStagePrincipal | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  changesRequestedCount?: number;
  deliveryAuthor?: IssueExecutionStagePrincipal | null;
  /** The actor of the seating transition; null when there is none (SUP-24563). */
  seatedBy: IssueExecutionStagePrincipal | null;
  preserveAttemptId?: boolean;
}) {
  input.patch.status = "in_review";
  Object.assign(input.patch, patchForPrincipal(input.participant));
  input.patch.executionState = buildPendingState({
    previous: input.previous,
    stage: input.stage,
    stageIndex: input.policy.stages.findIndex((candidate) => candidate.id === input.stage.id),
    participant: input.participant,
    returnAssignee: input.returnAssignee,
    reviewRequest: input.reviewRequest,
    changesRequestedCount: input.changesRequestedCount,
    deliveryAuthor: input.deliveryAuthor,
    seatedBy: input.seatedBy,
    preserveAttemptId: input.preserveAttemptId,
  });
}

function clearExecutionStatePatch(input: {
  patch: Record<string, unknown>;
  issueStatus: string;
  requestedStatus?: string;
  returnAssignee: IssueExecutionStagePrincipal | null;
}) {
  input.patch.executionState = null;
  if (input.requestedStatus === undefined && input.issueStatus === "in_review" && input.returnAssignee) {
    input.patch.status = "in_progress";
    Object.assign(input.patch, patchForPrincipal(input.returnAssignee));
  }
}

function resolveReturnAssignee(input: {
  policy: IssueExecutionPolicy | null;
  existingState: IssueExecutionState | null;
  currentAssignee: IssueExecutionStagePrincipal | null;
}): IssueExecutionStagePrincipal | null {
  if (input.policy?.returnAssigneeAgentId) {
    return { type: "agent", agentId: input.policy.returnAssigneeAgentId, userId: null };
  }
  return input.existingState ? input.existingState.returnAssignee : input.currentAssignee;
}

function canAutoSkipPendingStage(input: {
  stage: IssueExecutionStage;
  returnAssignee: IssueExecutionStagePrincipal | null;
  requestedStatus?: string;
}) {
  if (input.requestedStatus !== "done" || input.stage.type !== "review" || !input.returnAssignee) {
    return false;
  }
  return input.stage.participants.length > 0 &&
    input.stage.participants.every((participant) => principalsEqual(participant, input.returnAssignee));
}

/**
 * True when a status transition on this issue can resolve to a review
 * `changes_requested` bounce: there is an active pending review stage and the
 * requested status is a request-changes status (not a re-arm to `in_review`,
 * not an approval to `done`). Summary-generation issues use this to decide
 * when to resolve the Summarizer as the forced return assignee (SUP-15768):
 * the lookup is only meaningful on the bounce itself, so it must not run on
 * unrelated transitions (reopen, approve, re-arm, statusless patches) — those
 * would issue a summary-slot DB query they do not need and break mocked route
 * flows. This is a superset of the exact bounce (it does not also require the
 * actor to be the active participant), which is fine: on the extra cases the
 * resolver returns the Summarizer only for linked generation issues and `null`
 * otherwise.
 */
export function isReviewChangesRequestedTransition(input: {
  policy: IssueExecutionPolicy | null;
  executionState: IssueExecutionState | null;
  requestedStatus: string | null | undefined;
}): boolean {
  if (!input.policy || !input.executionState) return false;
  if (input.executionState.status !== PENDING_STATUS) return false;
  if (typeof input.requestedStatus !== "string") return false;
  if (input.requestedStatus === "in_review" || input.requestedStatus === "done") return false;
  const activeStage = findStageById(input.policy, input.executionState.currentStageId);
  return activeStage?.type === "review";
}

/**
 * SUP-17552: whether approving the issue's current pending stage would complete
 * every stage in its policy. This is the engine's final-stage approval branch
 * (`applyIssueExecutionStageTransition`: `requestedStatus === "done"` with
 * `nextPendingStageAfter(...) === null`), which deliberately leaves `patch.status`
 * untouched so the caller must render the `done` close. Exported so a non-PATCH
 * approval door (the review round-cap escalation-accept) can pre-flight the
 * shared done-transition guard on exactly the branch the reviewer-approval path
 * takes, instead of forcing the return-assignee hand-back.
 *
 * Returns false when there is no resolvable policy/state, the workflow is not
 * pending, or a later pending stage would remain.
 */
export function approvingCurrentStageCompletesLadder(input: {
  policy: IssueExecutionPolicy | null;
  executionState: IssueExecutionState | null;
}): boolean {
  const { policy, executionState } = input;
  if (!policy || !executionState || executionState.status !== PENDING_STATUS) return false;
  const activeStage = findStageById(policy, executionState.currentStageId);
  if (!activeStage) return false;
  return nextPendingStageAfter(policy, activeStage, buildCompletedState(executionState, activeStage)) === null;
}

export function assertExpectedExecutionStageMatch(input: {
  executionState: unknown;
  expectedStageId: string;
  expectedStageAttemptId?: string | null;
  actor: ActorLike;
}): void {
  const state = parseIssueExecutionState(input.executionState);
  const currentStageAttemptId = state?.currentStageAttemptId ?? null;
  if (
    !state ||
    state.status !== PENDING_STATUS ||
    state.currentStageId !== input.expectedStageId ||
    (input.expectedStageAttemptId !== undefined && currentStageAttemptId !== input.expectedStageAttemptId)
  ) {
    throw conflict("This review or approval stage has changed. Refresh the task to see its current state.", {
      code: "execution_stage_changed",
      expectedExecutionStageId: input.expectedStageId,
      ...(input.expectedStageAttemptId !== undefined
        ? { expectedExecutionStageAttemptId: input.expectedStageAttemptId }
        : {}),
      currentStageId: state?.currentStageId ?? null,
      currentStageAttemptId,
      currentStageStatus: state?.status ?? null,
    });
  }
  const actor = actorPrincipal(input.actor);
  if (!state.currentParticipant || !principalsEqual(state.currentParticipant, actor)) {
    throw conflict("You are no longer the active reviewer or approver for this stage.", {
      code: "execution_stage_participant_mismatch",
      expectedExecutionStageId: input.expectedStageId,
      ...(input.expectedStageAttemptId !== undefined
        ? { expectedExecutionStageAttemptId: input.expectedStageAttemptId }
        : {}),
    });
  }
}

/**
 * A board update can compute `executionState: null` before another writer
 * commits a completed projection. Under the row lock, drop that clear when a
 * fresh transition on the locked row would keep the projection.
 */
export function retainCompletedProjectionAgainstStaleClear(input: {
  patch: Record<string, unknown>;
  fresh: { patch: Record<string, unknown> };
}): void {
  if (input.patch.executionState !== null) return;
  if (input.fresh.patch.executionState === null) return;
  if (input.fresh.patch.executionState === undefined) {
    delete input.patch.executionState;
    return;
  }
  input.patch.executionState = input.fresh.patch.executionState;
}

function applyIssueExecutionStageTransition(input: TransitionInput): TransitionResult {
  const patch: Record<string, unknown> = {};
  const existingState = parseIssueExecutionState(input.issue.executionState);
  // The scoped issue state is the pruned parse, which drops a delivery-history
  // only state entirely; seat exclusions read the raw stored state.
  const deliveredExclusions = deliveredAgentExclusions(
    input.rawExecutionState ?? input.issue.executionState,
  );
  const currentAssignee = assigneePrincipal(input.issue);
  const actor = actorPrincipal(input.actor);
  const requestedAssigneePatchProvided =
    input.requestedAssigneePatch.assigneeAgentId !== undefined || input.requestedAssigneePatch.assigneeUserId !== undefined;
  const explicitAssignee = assigneePrincipal(input.requestedAssigneePatch);
  const currentStage = input.policy ? findStageById(input.policy, existingState?.currentStageId) : null;
  const requestedStatus = input.requestedStatus;
  const activeStage = currentStage && existingState?.status === PENDING_STATUS ? currentStage : null;
  const effectiveReviewRequest = input.reviewRequest === undefined
    ? existingState?.reviewRequest ?? null
    : input.reviewRequest;

  if (!input.policy) {
    if (existingState) {
      patch.executionState = null;
      if (input.issue.status === "in_review" && existingState.returnAssignee) {
        patch.status = "in_progress";
        Object.assign(patch, patchForPrincipal(existingState.returnAssignee));
      }
    }
    return { patch };
  }

  if (
    (input.issue.status === "done" || input.issue.status === "cancelled") &&
    requestedStatus &&
    requestedStatus !== "done" &&
    requestedStatus !== "cancelled" &&
    existingState?.status !== COMPLETED_STATUS
  ) {
    patch.executionState = null;
    return { patch };
  }

  if (existingState?.currentStageId && !currentStage) {
    // The stored stage id no longer resolves against the (possibly just
    // replaced) policy — e.g. the caller PATCHed a brand-new executionPolicy
    // in the same request that regenerated stage ids. When a review cycle is
    // genuinely live (pending, or awaiting the assignee's response to
    // changes requested), letting `done` ride along on that request would
    // silently drop the cycle and mark the issue complete through a review
    // that never ran — so `done` is rejected. Every other requested status,
    // including a board cancellation that deliberately abandons the cycle,
    // keeps the established clear/return-to-executor behavior below, exactly
    // like a bare policy edit with no requested status.
    // Fork (SUP-14912): when the latest decision row of every current stage is
    // `approved` (`decisionApprovedStageIds`), the review did run; the done
    // reaches the done-transition guard, which recovers the ladder from those
    // rows, and the close binds them to the delivered head (SUP-24233).
    const hasLiveReviewCycle =
      existingState.status === PENDING_STATUS || existingState.status === CHANGES_REQUESTED_STATUS;
    const everyStageDurablyApproved = input.policy.stages.length > 0 &&
      input.policy.stages.every((stage) => (input.decisionApprovedStageIds ?? []).includes(stage.id));
    if (hasLiveReviewCycle && requestedStatus === "done" && !everyStageDurablyApproved) {
      throw unprocessable(
        "This issue has an unexecuted review stage from a live review cycle. Resolve the review before marking it done.",
        { code: "unexecuted_review_stage" },
      );
    }
    clearExecutionStatePatch({
      patch,
      issueStatus: input.issue.status,
      requestedStatus,
      returnAssignee: existingState.returnAssignee,
    });
    return { patch };
  }

  // Board override on a workflow that has no active (pending) stage — the
  // completed shape (status "completed", currentStageId null). Both override
  // branches below live inside `if (activeStage)`, so a completed workflow
  // fell through to the tail and returned an empty patch: the board's
  // documented escape hatch was unreachable exactly where an operator needs it
  // (SUP-15305). There is no stage to advance or re-pend. A requested
  // non-in_review status or an assignee/unassign change still changes the card
  // (the route writes those fields), but it must not null the completed
  // projection. Nulling it let a later in_review re-arm from nothing while the
  // stage's durable approved row remained, so the projection and the decision
  // row disagreed. Keeping the projection leaves them in step, and a requested
  // in_review fails loud — it would strand the issue in_review with no active
  // participant, or skip a review the caller just asked for. A further review
  // is an explicit re-arm (`rearmExecutionPolicy` plus a stage that is not
  // already completed), not a status write. A board `done`/`cancelled` is a
  // close, not an escape hatch: the done guard reads the pre-patch row either
  // way, so the close skips this branch, reaches the #7893 terminal no-op and
  // keeps the completed ladder record (completedStageIds, approvalStatus)
  // (SUP-24054).
  const boardTerminalClose = requestedStatus === "done" || requestedStatus === "cancelled";
  if (
    !activeStage &&
    input.allowBoardOverride &&
    existingState?.status === COMPLETED_STATUS &&
    !boardTerminalClose
  ) {
    const attemptedBoardAdvance =
      requestedAssigneePatchProvided ||
      (requestedStatus !== undefined && requestedStatus !== "in_review");
    if (requestedStatus === "in_review" || attemptedBoardAdvance) {
      if (requestedStatus === "in_review") {
        throw unprocessable(
          "Board override cannot move this issue to in_review: the execution workflow is completed and has no active stage to re-arm",
        );
      }
      return { patch };
    }
  }

  if (activeStage) {
    const currentParticipant =
      existingState?.currentParticipant ??
      selectStageParticipant(activeStage, {
        exclude: resolveReturnAssignee({
          policy: input.policy,
          existingState,
          currentAssignee,
        }),
        excludeAgentIds: deliveredExclusions,
      });
    if (!currentParticipant) {
      throw unprocessable(
        `No eligible ${activeStage.type} participant is configured for this issue (stage ${activeStage.id}); ${participantExclusionReason}`,
      );
    }

    // An escalated review is deliberately held by a human who is not in the
    // stage's configured participants. Re-selecting a configured (agent)
    // participant would silently undo the escalation on the next unrelated
    // PATCH, so the hold is sticky until the escalated human decides — their
    // own decisions fall through to the participant decision branch below.
    const escalatedHold =
      currentParticipant.type === "user" &&
      !stageHasParticipant(activeStage, currentParticipant) &&
      (existingState?.changesRequestedCount ?? 0) >= resolveEscalatedHoldMinRounds(input.policy);
    if (escalatedHold && !principalsEqual(currentParticipant, actor)) {
      // An empty patch would not override the caller's own requested fields,
      // so a status or assignee change from a non-escalated actor must be
      // rejected outright — mirroring the "only the active participant can
      // advance" rule below — and a drifted assignee must be re-asserted
      // rather than left pointing away from the escalated human.
      const attemptedAdvanceDuringHold =
        (requestedStatus !== undefined && requestedStatus !== "in_review") ||
        (requestedAssigneePatchProvided && !principalsEqual(explicitAssignee, currentParticipant));
      if (attemptedAdvanceDuringHold) {
        throw unprocessable("Only the escalated reviewer can advance the current execution stage");
      }
      const holdDrifted =
        input.issue.status !== "in_review" ||
        !principalsEqual(currentAssignee, currentParticipant);
      if (holdDrifted) {
        patch.status = "in_review";
        Object.assign(patch, patchForPrincipal(currentParticipant));
        patch.executionState = buildPendingState({
          previous: existingState,
          stage: activeStage,
          stageIndex: input.policy.stages.findIndex((candidate) => candidate.id === activeStage.id),
          participant: currentParticipant,
          returnAssignee: existingState?.returnAssignee ?? null,
          reviewRequest: effectiveReviewRequest,
          seatedBy: actor,
          preserveAttemptId: true,
        });
      }
      return { patch };
    }
    // R20: a stage handed to its stall arbiter is held the same way — the
    // arbiter is not a configured participant, so the membership repair below
    // would otherwise re-seat a reviewer and undo the hand-off. Every path
    // after this treats the arbiter as the active participant.
    const stallArbiterHold = isStallArbiterHold({
      policy: input.policy,
      state: existingState,
      stage: activeStage,
      participant: currentParticipant,
    });
    if (!escalatedHold && !stallArbiterHold && !stageHasParticipant(activeStage, currentParticipant)) {
      const returnAssignee = resolveReturnAssignee({
        policy: input.policy,
        existingState,
        currentAssignee,
      });
      const participant = selectStageParticipant(activeStage, {
        preferred: explicitAssignee ?? existingState?.currentParticipant ?? null,
        exclude: returnAssignee,
        excludeAgentIds: deliveredExclusions,
      });
      if (!participant) {
        if (selectStageParticipant(activeStage, { exclude: returnAssignee })) {
          throw unprocessable(
            `No eligible ${activeStage.type} participant is configured for this issue (stage ${activeStage.id}); ${participantExclusionReason}`,
          );
        }
        clearExecutionStatePatch({
          patch,
          issueStatus: input.issue.status,
          requestedStatus,
          returnAssignee,
        });
        return { patch };
      }

      buildPendingStagePatch({
        patch,
        previous: existingState,
        policy: input.policy,
        stage: activeStage,
        participant,
        returnAssignee: returnAssignee ?? actor,
        reviewRequest: effectiveReviewRequest,
        seatedBy: actor,
      });
      return {
        patch,
        workflowControlledAssignment: true,
      };
    }

    if (principalsEqual(currentParticipant, actor)) {
      if (
        requestedStatus === "done" &&
        (stallArbiterHold || (currentParticipant.type === "agent" && Boolean(currentParticipant.agentId) && seatedByStallHandoff(existingState, activeStage.id, currentParticipant.agentId!)))
      ) {
        // The arbiter is a second opinion, not a reviewer: approving here would
        // skip the required reviewer (synthesis Q1, "advises only"). Keyed on the
        // hand-off record as well as the hold, so a later policy edit that names
        // another arbiter or lists this agent on the stage cannot lift it.
        throw unprocessable(
          "The stall arbiter advises only and cannot approve this review stage. Request changes with a directive for the implementer (the next delivery returns to the stage reviewer), or park the card blocked naming the blocker and its owner.",
          {
            code: "stall_arbiter_cannot_approve",
            stageId: activeStage.id,
            arbiterAgentId: currentParticipant.agentId ?? null,
          },
        );
      }
      // SUP-28073: post-create supersession terminal encoding. The active
      // review-stage participant (never a board override) closes a superseded card
      // as `cancelled`: the decision row records outcome `cancelled` — not
      // approved, not changes_requested — so no approval consumer (merge
      // stamp, ladder, durable-approval close, blocker release as landed)
      // can read it as an approval, and the return assignee is not woken.
      // Eligibility (repository_delivery, no own PR work product, no
      // published merge stamp) and the delivery proof (the declared merged
      // pull request of a sibling or the parent card) are proved by the route.
      // A superseded close without a verified proof is refused here: it must
      // not fall back to the changes_requested coercion, which would wake the
      // return assignee over work another card delivered. Ineligible cards keep
      // that coercion. Later stages are never marked passed: completedStageIds
      // is carried over untouched.
      if (
        requestedStatus === "cancelled" &&
        activeStage.type === "review" &&
        !input.allowBoardOverride &&
        input.supersededCloseEligible === true
      ) {
        if (input.supersededDeliveryProof?.verified !== true) {
          throw supersededDeliveryProofRefusal(input.supersededDeliveryProof);
        }
        if (!input.commentBody?.trim()) {
          throw unprocessable(`Closing a superseded review stage as cancelled requires a comment naming the superseding delivery. ${STAGE_DECISION_COMMENT_HINT}`);
        }
        patch.executionState = {
          status: COMPLETED_STATUS,
          currentStageId: null,
          currentStageAttemptId: null,
          currentStageIndex: null,
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: existingState?.returnAssignee ?? null,
          deliveryAuthor: existingState?.deliveryAuthor ?? null,
          reviewRequest: null,
          completedStageIds: [...(existingState?.completedStageIds ?? [])],
          skippedStageIds: mergeSkippedStageIds(existingState),
          lastDecisionId: existingState?.lastDecisionId ?? null,
          lastDecisionOutcome: "cancelled",
          monitor: existingState?.monitor ?? null,
          changesRequestedCount: existingState?.changesRequestedCount ?? 0,
          approvalStatus: existingState?.approvalStatus,
          delivery: existingState?.delivery,
          childCarrierClaim: existingState?.childCarrierClaim,
          ...carriedStallFields(existingState, null),
        };
        return {
          patch,
          decision: {
            stageId: activeStage.id,
            stageType: activeStage.type,
            outcome: "cancelled",
            body: input.commentBody.trim(),
          },
        };
      }

      if (requestedStatus === "done") {
        // SUP-28683: the participant verdict path must apply the same
        // self-approval union the board routes apply. The actor here IS the
        // current participant, so without this an agent seated as reviewer
        // that built and delivered the change (deliveryAuthor is that agent)
        // could approve its own delivery and arm a merge. Refuse before any
        // decision is recorded; changes_requested and blocked stay available
        // to the same actor, so the card is not stranded by this refusal.
        const selfPrincipals = resolveDeliverySelfApprovalPrincipals(
          input.policy as unknown as Record<string, unknown>,
          (input.rawExecutionState ?? existingState ?? {}) as Record<string, unknown>,
          input.issue.createdByAgentId ?? null,
        );
        const actorIsSelfApprovalPrincipal =
          actor?.type === "agent"
            ? Boolean(actor.agentId) && selfPrincipals.agentIds.has(actor.agentId!)
            : actor?.type === "user"
              ? Boolean(actor.userId) && selfPrincipals.userIds.has(actor.userId!)
              : false;
        if (actorIsSelfApprovalPrincipal) {
          throw unprocessable(
            "You cannot approve your own delivery on this issue: the delivery author cannot record the approving verdict. Ask another reviewer to approve it, or request changes / park the card blocked naming the blocker instead.",
            { code: "self_approval", stageId: activeStage.id, stageType: activeStage.type },
          );
        }
        if (!input.commentBody?.trim()) {
          throw unprocessable(`Approving a review or approval stage requires a comment. ${STAGE_DECISION_COMMENT_HINT}`);
        }
        const approvedState = buildCompletedState(existingState, activeStage);
        // Only stages after the stage being approved are advance candidates.
        // Scanning the whole policy could wrap back to the first stage when
        // earlier completedStageIds no longer match the policy (e.g. stage ids
        // were regenerated by a mid-flow policy edit), turning a final-stage
        // approval into an endless re-review loop (#7893).
        const nextStage = nextPendingStageAfter(input.policy, activeStage, approvedState);

        if (!nextStage) {
          patch.executionState = approvedState;
          return {
            patch,
            decision: {
              stageId: activeStage.id,
              stageType: activeStage.type,
              outcome: "approved",
              body: input.commentBody.trim(),
            },
          };
        }

        const participant = selectStageParticipant(nextStage, {
          preferred: explicitAssignee,
          exclude: resolveReturnAssignee({
            policy: input.policy,
            existingState,
            currentAssignee,
          }),
          excludeAgentIds: deliveredExclusions,
        });
        if (!participant) {
          throw unprocessable(`No eligible ${nextStage.type} participant is configured for this issue (stage ${nextStage.id}); ${participantExclusionReason}`);
        }

        buildPendingStagePatch({
          patch,
          previous: approvedState,
          policy: input.policy,
          stage: nextStage,
          participant,
          returnAssignee: resolveReturnAssignee({
            policy: input.policy,
            existingState,
            currentAssignee,
          }) ?? actor,
          reviewRequest: input.reviewRequest ?? null,
          seatedBy: actor,
        });
        return {
          patch,
          decision: {
            stageId: activeStage.id,
            stageType: activeStage.type,
            outcome: "approved",
            body: input.commentBody.trim(),
          },
          workflowControlledAssignment: true,
        };
      }

      if (
        input.allowBoardOverride &&
        requestedStatus &&
        requestedStatus !== "in_review" &&
        requestedStatus !== "in_progress"
      ) {
        patch.executionState = null;
        return { patch };
      }

      // ADR-072: when an agent review/approval-stage participant cannot record
      // an honest decision — e.g. an independent downstream guard refuses the
      // `done` close it tried and there is no real changes-requested to file —
      // it must be able to PARK the card `blocked` without fabricating a
      // decision. Parking writes no execution decision and leaves the armed
      // stage exactly as it was (same stage id, same round history, same
      // participant), so the same participant can resume once the blocker
      // clears. This escape is deliberately scoped to `blocked`: every other
      // non-in_review status keeps the changes_requested coercion below.
      if (requestedStatus === "blocked") {
        if (!input.commentBody?.trim()) {
          throw unprocessable(`Parking a review or approval stage blocked requires a comment naming the blocker and the unblock action. ${STAGE_DECISION_COMMENT_HINT}`);
        }
        return { patch };
      }

      if (requestedStatus && requestedStatus !== "in_review") {
        if (!input.commentBody?.trim()) {
          throw unprocessable(`Requesting changes requires a comment. ${STAGE_DECISION_COMMENT_HINT}`);
        }
        const returnAssignee =
          input.forcedReturnAssignee ??
          resolveReturnAssignee({
            policy: input.policy,
            existingState,
            currentAssignee,
          });
        if (!returnAssignee) {
          throw unprocessable("This execution stage has no return assignee");
        }
        const decision = {
          stageId: activeStage.id,
          stageType: activeStage.type,
          outcome: "changes_requested" as const,
          body: input.commentBody.trim(),
        };
        // Human decisions reset the round counter: the cap exists to stop
        // unattended agent↔agent ping-pong, not to limit human review.
        const actorIsHuman = actor?.type === "user";
        const nextRounds = actorIsHuman ? 0 : (existingState?.changesRequestedCount ?? 0) + 1;
        if (!actorIsHuman && nextRounds >= resolveMaxReviewRounds(input.policy)) {
          const escalationUserId = reviewEscalationUserId(input.issue);
          if (escalationUserId) {
            // Rounds exhausted: keep the stage pending but hand it to the
            // responsible human instead of bouncing back to the implementer.
            // The recorded changes-requested decision carries the reviewer's
            // reasoning; the human approves, requests changes (resetting the
            // counter), or re-scopes.
            buildPendingStagePatch({
              patch,
              previous: existingState,
              policy: input.policy,
              stage: activeStage,
              participant: { type: "user", agentId: null, userId: escalationUserId },
              returnAssignee,
              reviewRequest: effectiveReviewRequest,
              changesRequestedCount: nextRounds,
              seatedBy: actor,
            });
            return {
              patch,
              decision,
              workflowControlledAssignment: true,
              reviewEscalation: {
                escalatedToUserId: escalationUserId,
                stageId: activeStage.id,
                stageType: activeStage.type,
                maxRounds: resolveMaxReviewRounds(input.policy),
                changesRequestedCount: nextRounds,
                returnAssignee,
              },
            };
          }
        }
        const stallHandoff = actorIsHuman
          ? null
          : resolveStallHandoff({
              policy: input.policy,
              state: existingState,
              stage: activeStage,
              returnAssignee,
              nextRounds,
              commentBody: decision.body,
              arbiterAvailable: input.stallArbiterAvailable === true,
            });
        if (stallHandoff) {
          // R20: a stalled loop goes to the arbiter once, on the same card and
          // the same pending stage, instead of back to the implementer. The
          // reviewer's decision above is still recorded; the round count keeps
          // running, so the ceiling still escalates to the human after it.
          const fromParticipant: IssueExecutionStagePrincipal = {
            type: currentParticipant.type,
            agentId: currentParticipant.agentId ?? null,
            userId: currentParticipant.userId ?? null,
          };
          const handoff: IssueExecutionStallHandoff = {
            stageId: activeStage.id,
            arbiterAgentId: stallHandoff.arbiter.agentId!,
            fromParticipant,
            changesRequestedCount: nextRounds,
            signals: stallHandoff.signals,
            handedOffAt: new Date().toISOString(),
          };
          buildPendingStagePatch({
            patch,
            previous: {
              ...existingState!,
              bouncedHeadSha: existingState!.deliveredHeadSha ?? null,
              stallHandoff: handoff,
            },
            policy: input.policy,
            stage: activeStage,
            participant: stallHandoff.arbiter,
            returnAssignee,
            reviewRequest: effectiveReviewRequest,
            changesRequestedCount: nextRounds,
            seatedBy: actor,
          });
          return {
            patch,
            decision,
            workflowControlledAssignment: true,
            stallEscalation: {
              arbiterAgentId: handoff.arbiterAgentId,
              stageId: activeStage.id,
              stageType: activeStage.type,
              afterRounds: input.policy.stallEscalation!.afterRounds,
              maxRounds: resolveMaxReviewRounds(input.policy),
              changesRequestedCount: nextRounds,
              signals: stallHandoff.signals,
              fromParticipant,
              returnAssignee,
              deliveredHeadSha: existingState!.deliveredHeadSha ?? null,
            },
          };
        }
        patch.status = "in_progress";
        Object.assign(patch, patchForPrincipal(returnAssignee));
        const nextState = buildChangesRequestedState(existingState!, activeStage, returnAssignee, nextRounds);
        const participant = selectStageParticipant(activeStage, {
          exclude: returnAssignee,
          excludeAgentIds: deliveredExclusions,
        });
        if (!participant) {
          throw unprocessable(
            `No eligible ${activeStage.type} participant is configured for this issue (stage ${activeStage.id}); ${participantExclusionReason}`,
          );
        }
        patch.executionState = { ...nextState, currentParticipant: participant };
        return {
          patch,
          decision,
          workflowControlledAssignment: true,
        };
      }
    }

    const attemptedStageAdvance =
      (requestedStatus !== undefined && requestedStatus !== "in_review") ||
      (requestedAssigneePatchProvided && !principalsEqual(explicitAssignee, currentParticipant));
    const stageStateDrifted =
      input.issue.status !== "in_review" ||
      !principalsEqual(currentAssignee, currentParticipant) ||
      !principalsEqual(existingState?.currentParticipant ?? null, currentParticipant);

    if (input.allowBoardOverride && attemptedStageAdvance) {
      if (requestedStatus !== undefined && requestedStatus !== "in_review") {
        patch.executionState = null;
        return { patch };
      }
      // Assignee-only override: the issue stays in_review, so clearing the
      // execution state would strand it with no participant or return
      // assignment. Re-pend the stage when the board's chosen assignee is an
      // eligible stage participant; otherwise (unassign or a non-participant)
      // dissolve the review — storing an ineligible participant would be
      // silently replaced by the stage-membership repair on the next
      // transition.
      if (explicitAssignee && stageHasParticipant(activeStage, explicitAssignee)) {
        if (!isDeliveryEligible(explicitAssignee, deliveredExclusions)) {
          throw unprocessable(
            `The selected ${activeStage.type} participant is ineligible for this issue (stage ${activeStage.id}); ${participantExclusionReason}`,
          );
        }
        buildPendingStagePatch({
          patch,
          previous: existingState,
          policy: input.policy,
          stage: activeStage,
          participant: explicitAssignee,
          returnAssignee: existingState?.returnAssignee ?? currentAssignee ?? actor,
          reviewRequest: effectiveReviewRequest,
          seatedBy: actor,
        });
        return { patch };
      }
      patch.executionState = null;
      if (input.issue.status === "in_review") {
        patch.status = "in_progress";
      }
      return { patch };
    }

    if (attemptedStageAdvance && !stageStateDrifted) {
      // Board ruling 2026-10-02 (F1): caller-aware. The prefix is byte-identical
      // (agent doctrine quotes it); the caller's seat and a pointer to the owning
      // doctrine section follow it and travel in details, with the stage and its
      // participant, so no caller improvises another write to move it.
      const callerSeat = resolveCallerSeat(
        { agentId: input.actor.agentId ?? null, userId: input.actor.userId ?? null, viaAncestorHatch: input.actorViaAncestorHatch },
        input.issue,
      );
      const nextAction = seatAuthorityNextAction(callerSeat);
      throw unprocessable(
        `Only the active reviewer or approver can advance the current execution stage. ${nextAction}`,
        {
          callerSeat,
          nextAction,
          stageId: activeStage.id,
          stageType: activeStage.type,
          currentParticipant: {
            type: currentParticipant.type,
            agentId: currentParticipant.agentId ?? null,
            userId: currentParticipant.userId ?? null,
          },
        },
      );
    }

    if (stageStateDrifted) {
      const returnAssignee = resolveReturnAssignee({
        policy: input.policy,
        existingState,
        currentAssignee,
      });
      const participant = isDeliveryEligible(currentParticipant, deliveredExclusions)
        ? currentParticipant
        : selectStageParticipant(activeStage, {
            exclude: returnAssignee,
            excludeAgentIds: deliveredExclusions,
          });
      if (!participant) {
        throw unprocessable(
          `No eligible ${activeStage.type} participant is configured for this issue (stage ${activeStage.id}); ${participantExclusionReason}`,
        );
      }
      buildPendingStagePatch({
        patch,
        previous: existingState,
        policy: input.policy,
        stage: activeStage,
        participant,
        returnAssignee: returnAssignee ?? actor,
        reviewRequest: effectiveReviewRequest,
        seatedBy: actor,
        preserveAttemptId: true,
      });
      return {
        patch,
        workflowControlledAssignment: true,
      };
    }

    return { patch };
  }

  const shouldStartWorkflow =
    requestedStatus === "done" ||
    requestedStatus === "in_review";

  if (!shouldStartWorkflow) {
    return { patch };
  }

  // A workflow whose execution already completed is terminal for approve/done:
  // closing the issue must not restart the chain at the first stage (#7893).
  if (requestedStatus === "done" && existingState?.status === COMPLETED_STATUS) {
    return { patch };
  }

  // SUP-24054: durable approvals survive a reopen. When every stage has a current
  // approved decision row, nothing is re-armed and the requested `done` reaches
  // the done-transition guard, which recovers the ladder from the same rows
  // (SUP-14912). A partial ladder re-arms from the start as before.
  // SUP-24233: when those approvals are bound to the head being closed
  // (`decidedStagesHeadSha`), the close also writes the completed projection,
  // so the readers of `completedStageIds`/`lastDecisionOutcome` (head review,
  // delivery-receipt recovery, merge arming) see a completed ladder. Its stages
  // are exactly the policy's, each of which `decidedStageIds` (built by the
  // route from the decision rows) has just shown to be durably approved; no
  // earlier projection id is carried. Without a bound head no projection is
  // written (fail closed); the route refuses such a close before it gets here.
  // `approvalStatus` is carried, not rebuilt.
  if (
    requestedStatus === "done" &&
    input.policy.stages.length > 0 &&
    input.policy.stages.every((stage) => (input.decidedStageIds ?? []).includes(stage.id))
  ) {
    if (input.decidedStagesHeadSha) {
      patch.executionState = {
        ...buildCompletedState(existingState, null),
        completedStageIds: input.policy.stages.map((stage) => stage.id),
      };
    }
    return { patch };
  }
  let pendingStage =
    existingState?.status === CHANGES_REQUESTED_STATUS && currentStage
      ? currentStage
      : nextPendingStage(input.policy, existingState);
  if (!pendingStage) return { patch };

  // Participant exclusion and the auto-skip test use the resolved return
  // assignee as-is, so a stale state never turns a sole-participant review
  // into an auto-skip.
  const returnAssignee = resolveReturnAssignee({
    policy: input.policy,
    existingState,
    currentAssignee,
  });
  // Arming from a non-pending state (idle, changes_requested, completed): a
  // leftover state whose returnAssignee is null must not erase who the work
  // returns to, so the stamped value falls back to the current assignee.
  const stampedReturnAssignee = returnAssignee ?? currentAssignee;
  const skippedStageIds = [...(existingState?.completedStageIds ?? [])];
  const newlySkippedStageIds: string[] = [];
  let participant = selectStageParticipant(pendingStage, {
    preferred:
      existingState?.status === CHANGES_REQUESTED_STATUS
        ? explicitAssignee ?? existingState.currentParticipant ?? null
        : explicitAssignee,
    exclude: returnAssignee,
    excludeAgentIds: deliveredExclusions,
    deliveryAuthor: currentAssignee,
  });
  while (!participant && canAutoSkipPendingStage({ stage: pendingStage, returnAssignee, requestedStatus })) {
    skippedStageIds.push(pendingStage.id);
    newlySkippedStageIds.push(pendingStage.id);
    pendingStage = nextPendingStage(
      input.policy,
      buildStateWithCompletedStages({
        previous: existingState,
        completedStageIds: skippedStageIds,
        skippedStageIds: newlySkippedStageIds,
        returnAssignee,
      }),
    );
    if (!pendingStage) {
      patch.executionState = buildSkippedStageCompletedState({
        previous: existingState,
        completedStageIds: skippedStageIds,
        skippedStageIds: newlySkippedStageIds,
        returnAssignee,
      });
      return { patch };
    }
    participant = selectStageParticipant(pendingStage, {
      preferred:
        existingState?.status === CHANGES_REQUESTED_STATUS
          ? explicitAssignee ?? existingState.currentParticipant ?? null
          : explicitAssignee,
      exclude: returnAssignee,
      excludeAgentIds: deliveredExclusions,
      deliveryAuthor: currentAssignee,
    });
  }
  if (!participant) {
    // Reached only when the exclusion emptied the stage and the auto-skip did
    // not apply (an approval stage, or a review stage on a transition other
    // than `done`). Re-selecting without the exclusion is exactly the
    // self-approval the exclusion exists to prevent, so this fails loud.
    throw unprocessable(
      `No eligible ${pendingStage.type} participant is configured for this issue (stage ${pendingStage.id}); ${participantExclusionReason}`,
    );
  }

  // The assignee of record at delivery is the delivery author. Capturing it
  // here (before the patch reassigns the issue to the review participant)
  // keeps the diff author distinguishable on the recorded shape; the
  // exclusion above already keeps the author from being selected as the
  // participant of their own stage.
  buildPendingStagePatch({
    patch,
    previous:
      skippedStageIds.length === (existingState?.completedStageIds ?? []).length
        ? existingState
        : buildStateWithCompletedStages({
            previous: existingState,
            completedStageIds: skippedStageIds,
            skippedStageIds: newlySkippedStageIds,
            returnAssignee,
          }),
    policy: input.policy,
    stage: pendingStage,
    participant,
    returnAssignee: stampedReturnAssignee,
    reviewRequest: input.reviewRequest ?? null,
    deliveryAuthor: currentAssignee,
    seatedBy: actor,
  });
  return {
    patch,
    workflowControlledAssignment: true,
  };
}

function applyMonitorTransition(input: TransitionInput, stagePatch: Record<string, unknown>) {
  const patch: Record<string, unknown> = {};
  const previousPolicy = input.previousPolicy ?? normalizeIssueExecutionPolicy(input.issue.executionPolicy ?? null);
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: previousPolicy,
  });
  const nextStatus =
    typeof stagePatch.status === "string"
      ? (stagePatch.status as string)
      : input.requestedStatus ?? input.issue.status;
  const { assigneeAgentId, assigneeUserId } = nextAssigneeIds({
    issue: input.issue,
    requestedAssigneePatch: input.requestedAssigneePatch,
    stagePatch,
  });
  const stageState =
    stagePatch.executionState !== undefined
      ? parseIssueExecutionState(stagePatch.executionState)
      : existingState;
  const invalidReason = input.policy?.monitor
    ? monitorClearReasonForIssue(nextStatus, assigneeAgentId, assigneeUserId)
    : null;

  let targetMonitorState = currentMonitorState;

  if (input.policy?.monitor) {
    if (invalidReason) {
      // An explicit monitor update, or a status that can never hold a
      // monitor, is refused; a stage transition that merely changes the
      // assignee out from under the monitor (review start) clears it
      // instead of rejecting the whole transition (upstream behavior).
      if (input.monitorExplicitlyUpdated || invalidReason === "invalid_status") {
        throw unprocessable(MONITOR_INVALID_MESSAGE);
      }
      patch.executionPolicy = stripMonitorFromExecutionPolicy(input.policy);
      patch.monitorNextCheckAt = null;
      patch.monitorWakeRequestedAt = null;
      targetMonitorState = buildClearedMonitorState({
        previous: currentMonitorState,
        clearReason: invalidReason,
        clearedAt: new Date(),
      });
    } else {
      const exhaustedReason = exhaustedMonitorClearReason({
        monitor: input.policy.monitor,
        attemptCount: currentMonitorState?.attemptCount ?? 0,
        now: new Date(),
      });
      // Recovery is evaluated only by a due dispatch, and after the last
      // permitted fire the owner's re-arm is the only way a later dispatch can
      // exist. So an agent-armed re-arm of a monitor that has fired before and
      // names a `recoveryPolicy` is persisted like any other schedule (refusing
      // it would leave the configured recovery unreachable): the due dispatch
      // sees attemptCount + 1 over the bounds and runs exhaustion + recovery
      // instead of a check. Board-armed monitors, monitors without an explicit
      // recoveryPolicy, and the initial arm (nothing fired) keep the refusal.
      // Once the exhaustion recovery ran (`exhaustionRecoveredAt`, recorded when it
      // runs and kept by every clear, re-arm and bound change), the owner agent
      // cannot re-arm this issue's monitor again: one recovery per epoch, so an agent
      // cannot cycle re-arm -> exhaustion -> recovery. Only a board-armed write
      // (which drops the fact) starts a new epoch.
      if (currentMonitorState?.exhaustionRecoveredAt && input.policy.monitor.scheduledBy === "assignee") {
        throw unprocessable(MONITOR_BOUNDS_EXHAUSTED_MESSAGE, {
          clearReason: exhaustedReason ?? "max_attempts_exhausted",
          recoveryAlreadyRan: true,
        });
      }
      const exhaustionReachesRecovery =
        (currentMonitorState?.attemptCount ?? 0) > 0 &&
        input.policy.monitor.scheduledBy === "assignee" &&
        input.policy.monitor.recoveryPolicy != null;
      if (exhaustedReason && !exhaustionReachesRecovery) {
        throw unprocessable(MONITOR_BOUNDS_EXHAUSTED_MESSAGE, { clearReason: exhaustedReason });
      }
      patch.monitorNextCheckAt = new Date(input.policy.monitor.nextCheckAt);
      patch.monitorWakeRequestedAt = null;
      patch.monitorNotes = input.policy.monitor.notes ?? null;
      patch.monitorScheduledBy = input.policy.monitor.scheduledBy;
      targetMonitorState = buildScheduledMonitorState(currentMonitorState, input.policy.monitor);
    }
  } else if (previousPolicy?.monitor) {
    patch.monitorNextCheckAt = null;
    patch.monitorWakeRequestedAt = null;
    patch.executionPolicy = stripMonitorFromExecutionPolicy(input.policy ?? previousPolicy);
    targetMonitorState = buildClearedMonitorState({
      previous: currentMonitorState,
      clearReason:
        input.monitorExplicitlyUpdated
          ? "manual"
          : monitorClearReasonForIssue(nextStatus, assigneeAgentId, assigneeUserId) ?? "manual",
      clearedAt: new Date(),
    });
  }

  if (stagePatch.executionState !== undefined || !monitorStatesEqual(currentMonitorState, targetMonitorState)) {
    // SUP-16977: thread the raw column so the live approvalStatus subtree is
    // re-applied last even when the parsed state was pruned or failed to parse.
    // Direct callers (recovery paths) pass the raw DB row as issue.executionState;
    // the policy-transition path threads it explicitly via rawExecutionState.
    const rawColumn =
      input.rawExecutionState ?? (input.issue.executionState as Record<string, unknown> | null | undefined);
    const nextExecutionState = executionStateWithMonitor(stageState, targetMonitorState, rawColumn);
    const previousDeferral =
      !input.monitorExplicitlyUpdated &&
      targetMonitorState?.status === "scheduled" &&
      currentMonitorState?.status === "scheduled" &&
      currentMonitorState.nextCheckAt === targetMonitorState.nextCheckAt &&
      rawColumn && typeof rawColumn === "object" && !Array.isArray(rawColumn) &&
      "monitorDeferral" in rawColumn
        ? rawColumn.monitorDeferral
        : undefined;
    patch.executionState =
      nextExecutionState && previousDeferral !== undefined
        ? { ...nextExecutionState, monitorDeferral: previousDeferral }
        : nextExecutionState;
  }

  return patch;
}

export function buildInitialIssueMonitorFields(input: {
  policy: IssueExecutionPolicy | null;
  status: string;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
}) {
  if (!input.policy?.monitor) return {};
  if (!issueAllowsMonitor(input.status, input.assigneeAgentId ?? null, input.assigneeUserId ?? null)) {
    throw unprocessable(MONITOR_INVALID_MESSAGE);
  }
  const exhaustedReason = exhaustedMonitorClearReason({
    monitor: input.policy.monitor,
    attemptCount: 0,
    now: new Date(),
  });
  if (exhaustedReason) {
    throw unprocessable(MONITOR_BOUNDS_EXHAUSTED_MESSAGE, { clearReason: exhaustedReason });
  }

  const monitorState = buildScheduledMonitorState(null, input.policy.monitor);
  return {
    monitorNextCheckAt: new Date(input.policy.monitor.nextCheckAt),
    monitorWakeRequestedAt: null,
    monitorNotes: input.policy.monitor.notes ?? null,
    monitorScheduledBy: input.policy.monitor.scheduledBy,
    executionState: executionStateWithMonitor(null, monitorState) as Record<string, unknown> | null,
  };
}

export function buildIssueMonitorTriggeredPatch(input: {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  triggeredAt: Date;
}) {
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: input.policy,
  });
  const nextMonitorState = buildTriggeredMonitorState({
    previous: currentMonitorState,
    triggeredAt: input.triggeredAt,
  });

  return {
    executionPolicy: stripMonitorFromExecutionPolicy(input.policy) as Record<string, unknown> | null,
    executionState: executionStateWithMonitor(existingState, nextMonitorState, input.issue.executionState) as Record<string, unknown> | null,
    monitorNextCheckAt: null,
    monitorWakeRequestedAt: null,
    monitorLastTriggeredAt: input.triggeredAt,
    monitorAttemptCount: nextMonitorState.attemptCount,
    monitorNotes: nextMonitorState.notes,
    monitorScheduledBy: nextMonitorState.scheduledBy,
  };
}

export function buildIssueMonitorClearedPatch(input: {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  clearReason: IssueExecutionMonitorClearReason;
  clearedAt?: Date;
  exhaustionRecovered?: boolean;
}) {
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: input.policy,
  });
  const nextMonitorState = buildClearedMonitorState({
    previous: currentMonitorState,
    clearReason: input.clearReason,
    clearedAt: input.clearedAt ?? new Date(),
    exhaustionRecovered: input.exhaustionRecovered,
  });

  return {
    executionPolicy: stripMonitorFromExecutionPolicy(input.policy) as Record<string, unknown> | null,
    executionState: executionStateWithMonitor(existingState, nextMonitorState, input.issue.executionState) as Record<string, unknown> | null,
    monitorNextCheckAt: null,
    monitorWakeRequestedAt: null,
  };
}

export interface PruneExecutionStateResult {
  state: IssueExecutionState | null;
  droppedStageIds: string[];
}

/**
 * Scope a persisted `executionState` to the stages that actually exist in a
 * policy revision. `completedStageIds` and `skippedStageIds` only carry meaning
 * for stage ids the issue was written under; when the policy is re-delivered
 * with freshly-minted stage ids (see `normalizeIssueExecutionPolicy`), ids from
 * the prior revision are orphans and must not survive. Enforces the invariant
 * `completedStageIds ⊆ stages` and `skippedStageIds ⊆ stages` (SUP-14590).
 */
export function pruneExecutionStateForStages(
  state: IssueExecutionState | null,
  stageIds: string[],
): PruneExecutionStateResult {
  if (!state) return { state: null, droppedStageIds: [] };
  const surviving = new Set(stageIds);
  const completed = state.completedStageIds ?? [];
  const skipped = state.skippedStageIds ?? [];
  const survivingCompleted = completed.filter((id) => surviving.has(id));
  const survivingSkipped = skipped.filter((id) => surviving.has(id));
  const droppedStageIds = Array.from(
    new Set([
      ...completed.filter((id) => !surviving.has(id)),
      ...skipped.filter((id) => !surviving.has(id)),
    ]),
  );
  if (survivingCompleted.length === completed.length && survivingSkipped.length === skipped.length) {
    return { state, droppedStageIds: [] };
  }
  return {
    state: {
      ...state,
      completedStageIds: survivingCompleted,
      skippedStageIds: survivingSkipped,
    },
    droppedStageIds,
  };
}

export function applyIssueExecutionPolicyTransition(input: TransitionInput): TransitionResult {
  const survivingStageIds = input.policy?.stages.map((stage) => stage.id) ?? [];
  const pruned = pruneExecutionStateForStages(parseIssueExecutionState(input.issue.executionState), survivingStageIds);
  const scopedInput: TransitionInput = {
    ...input,
    issue: {
      ...input.issue,
      executionState: pruned.state as Record<string, unknown> | null,
    },
    // SUP-16977: capture the raw column BEFORE the scoped input replaces it
    // with the pruned parsed state, so the monitor path can re-apply the live
    // approvalStatus subtree.
    rawExecutionState: input.rawExecutionState ?? (input.issue.executionState as Record<string, unknown> | null | undefined),
  };

  // SUP-16525 §4: an explicit re-arm request bypasses the stage-advance logic
  // entirely — its whole purpose is to re-seat a pointer the normal flow cannot
  // keep consistent after a policy rewrite. It runs against the *pruned* state so
  // its re-armed `completedStageIds`/`skippedStageIds` stay scoped to the policy
  // being written (SUP-14590). Falls through when there is no policy or no
  // execution state to re-arm.
  if (input.rearmPointer && input.policy && pruned.state) {
    const rearmed = applyExecutionPolicyReArm({
      issue: scopedInput.issue,
      policy: input.policy,
      executionState: pruned.state,
      seatedBy: actorPrincipal(input.actor),
    });
    if (pruned.droppedStageIds.length > 0) rearmed.droppedStageIds = pruned.droppedStageIds;
    return rearmed;
  }

  const stageResult = applyIssueExecutionStageTransition(scopedInput);
  const monitorPatch = applyMonitorTransition(scopedInput, stageResult.patch);
  Object.assign(stageResult.patch, monitorPatch);
  if (pruned.droppedStageIds.length > 0) {
    stageResult.droppedStageIds = pruned.droppedStageIds;
    // Some transitions (e.g. a PATCH that only re-stamps the policy while the
    // active stage is unchanged) return without touching executionState. The
    // invariant must hold the moment the new stages are written, so persist the
    // pruned arrays over the raw state, keeping every other field intact.
    if (stageResult.patch.executionState === undefined) {
      const rawState = input.issue.executionState;
      if (rawState && typeof rawState === "object") {
        stageResult.patch.executionState = {
          ...rawState,
          completedStageIds: pruned.state?.completedStageIds ?? [],
          skippedStageIds: pruned.state?.skippedStageIds ?? [],
        };
      }
    }
  }
  if (stageResult.patch.executionState) {
    const deliveredByAgentIds = [...new Set([
      ...deliveryAgentHistory(input.issue.executionState),
      ...deliveryAgentHistory(stageResult.patch.executionState),
    ])];
    if (deliveredByAgentIds.length) {
      stageResult.patch.executionState = {
        ...(stageResult.patch.executionState as Record<string, unknown>),
        deliveredByAgentIds,
      };
    }
  }
  return stageResult;
}

/** Status decision reason when verified native work enters a configured review stage. */
export const COMPLETION_REVIEW_STAGE_REASON = "execution_stage_review_required";
/** Status decision reason when the configured review policy refuses the completion, as the route would. */
export const COMPLETION_REVIEW_STAGE_REJECTED_REASON = "execution_stage_transition_rejected";

export type CompletionReviewStageEntry =
  | { kind: "none" }
  | { kind: "starts"; patch: Record<string, unknown>; state: IssueExecutionState }
  | { kind: "rejected"; message: string };

/**
 * What a worker's completion does to the task's configured execution policy,
 * exactly as the issue route would apply `status: "done"`: start the next
 * pending stage (with the monitor transition for the new assignee), leave the
 * task free to close, or refuse the transition. Refusals fail closed.
 */
export function completionReviewStageEntry(issue: IssueLike, actorAgentId: string): CompletionReviewStageEntry {
  let patch: Record<string, unknown>;
  try {
    const policy = normalizeIssueExecutionPolicy(issue.executionPolicy ?? null);
    if (!policy) return { kind: "none" };
    ({ patch } = applyIssueExecutionPolicyTransition({
      issue, policy, previousPolicy: policy, requestedStatus: "done",
      requestedAssigneePatch: {}, actor: { agentId: actorAgentId, userId: null },
    }));
  } catch (error) {
    return { kind: "rejected", message: error instanceof Error ? error.message : String(error) };
  }
  const state = patch.executionState as IssueExecutionState | null | undefined;
  if (patch.status !== "in_review" || state?.status !== "pending" || !state.currentParticipant) return { kind: "none" };
  return { kind: "starts", patch, state };
}

export function applyIssueMonitorPolicyTransition(input: TransitionInput): TransitionResult {
  return { patch: applyMonitorTransition(input, {}) };
}

/**
 * SUP-24054: one `issue_execution_decisions` row, as the durable-approval check
 * for a `done` request reads it.
 */
export type DurableApprovalDecisionRow = {
  id: string;
  stageId: string;
  stageType: string;
  outcome: string;
  actorAgentId: string | null;
  actorUserId: string | null;
  createdAt: Date;
  /** The delivered head the decision was made on (SUP-25518); null on a legacy row. */
  deliveredHeadSha?: string | null;
};

export type HeadBoundDecisionRow = Pick<DurableApprovalDecisionRow, "id" | "stageId" | "createdAt" | "deliveredHeadSha">;

/**
 * SUP-24233: a full commit SHA, lowercased: exactly 40 hexadecimal characters.
 * Anything else (null, empty, abbreviated, padded) is null, so it can never be
 * equal to a head.
 */
function fullCommitSha(value: string | null | undefined): string | null {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : null;
}

/**
 * SUP-24233 (release assurance B1): the listed stages whose approval is not
 * bound to `headSha`. A stage is bound only when its LATEST decision row
 * records exactly that full 40-hex head. A stage with no row, a latest row with
 * no head (a legacy row), an abbreviated head or another head is unbound, and
 * so is every stage when `headSha` is not a full SHA. An empty result means
 * every listed stage was approved on `headSha`.
 */
export function durableApprovalHeadMismatches(
  decisions: readonly HeadBoundDecisionRow[],
  stageIds: readonly string[],
  headSha: string | null,
): Array<{ stageId: string; deliveredHeadSha: string | null }> {
  const head = fullCommitSha(headSha);
  const listed = new Set(stageIds);
  const latest = latestDecisionPerStage(decisions.filter((decision) => listed.has(decision.stageId)));
  return stageIds.flatMap((stageId) => {
    const recorded = latest.get(stageId)?.deliveredHeadSha ?? null;
    return head !== null && fullCommitSha(recorded) === head ? [] : [{ stageId, deliveredHeadSha: recorded }];
  });
}

/**
 * SUP-24233: the policy stages whose recorded approval a `done` that records
 * no decision of its own closes on. A stage counts when it has a decision row,
 * one of the execution states lists it as completed or its latest decision row
 * is `approved`, and no state or same-request skip lists it as skipped. Every
 * returned stage must be bound to the closing head
 * (`durableApprovalHeadMismatches`), so a stage whose latest row records no
 * head (a legacy row) is a mismatch.
 */
export function reliedApprovalStageIds(input: {
  policy: { stages: ReadonlyArray<{ id: string }> } | null;
  states: ReadonlyArray<IssueExecutionState | Record<string, unknown> | null | undefined>;
  decisions: ReadonlyArray<HeadBoundDecisionRow & { outcome: string }>;
  skippedStageIds?: readonly string[];
}): string[] {
  const stageIds = (input.policy?.stages ?? []).map(({ id }) => id);
  if (stageIds.length === 0) return [];
  const listed = new Set(stageIds);
  const parsed = input.states.map((state) => parseIssueExecutionState(state));
  const completed = new Set(parsed.flatMap((state) => state?.completedStageIds ?? []));
  const skipped = new Set([...parsed.flatMap((state) => state?.skippedStageIds ?? []), ...(input.skippedStageIds ?? [])]);
  const latest = latestDecisionPerStage(input.decisions.filter((decision) => listed.has(decision.stageId)));
  return stageIds.filter((id) => {
    const row = latest.get(id);
    return row !== undefined && (completed.has(id) || row.outcome === "approved") && !skipped.has(id);
  });
}

/** SUP-24054: the issue fields the durable-approval check reads. */
export type DurableApprovalIssue = AssigneeLike & {
  createdByAgentId?: string | null;
  executionState?: IssueExecutionState | Record<string, unknown> | null;
};

/**
 * SUP-24054 (release-assurance B1/B2): the current-policy stages whose durable
 * approval still holds, for the all-stages-approved skip of a `done` workflow
 * start (`decidedStageIds`). A stage counts only when its LATEST decision row
 * is `approved` and the current policy would still accept that row. Anything
 * else leaves the stage undecided, so the start re-arms review exactly as it
 * does without durable approvals:
 * - a row for a stage the current policy no longer carries proves the policy
 *   was edited after that decision, so no approval counts;
 * - the row's stage type differs from the current stage type;
 * - the row's actor is not a current participant of the stage. Membership is
 *   exact (`stageHasParticipant`): an agent id that matches a participant only
 *   by letter case is not a member. A board stage-decision row (SUP-15805) is
 *   checked through the participant it was recorded for
 *   (`boardDecisionParticipants`, keyed by decision id); a user row that is
 *   neither a participant nor a board stage decision does not count;
 * - the row's actor, or the participant a board stage decision was recorded
 *   for, is a self-approval principal: `resolveSelfApprovalPrincipals`, the
 *   current assignee (the delivery author of the `done`) and the `closer` (the
 *   principal requesting the `done`). Agent ids match here case-insensitively,
 *   which refuses more.
 * A shrink that removed a stage with no decision row leaves the rows and the
 * policy identical to a legit shorter ladder; this check cannot tell them apart.
 */
export function listCurrentPolicyApprovedStageIds(input: {
  issue: DurableApprovalIssue;
  policy: IssueExecutionPolicy;
  decisions: readonly DurableApprovalDecisionRow[];
  boardDecisionParticipants: ReadonlyMap<string, IssueExecutionStagePrincipal | null>;
  closer: IssueExecutionStagePrincipal | null;
}): string[] {
  const stagesById = new Map(input.policy.stages.map((stage) => [stage.id, stage]));
  if (input.decisions.some((decision) => !stagesById.has(decision.stageId))) return [];

  const selfPrincipals = resolveDeliverySelfApprovalPrincipals(
    input.policy as unknown as Record<string, unknown>,
    (input.issue.executionState ?? {}) as Record<string, unknown>,
    input.issue.createdByAgentId ?? null,
  );
  for (const principal of [assigneePrincipal(input.issue), input.closer]) {
    if (principal?.type === "agent" && principal.agentId) selfPrincipals.agentIds.add(principal.agentId);
    if (principal?.type === "user" && principal.userId) selfPrincipals.userIds.add(principal.userId);
  }
  const isSelf = (principal: IssueExecutionStagePrincipal | null) =>
    principal !== null &&
    (principal.type === "agent"
      ? [...selfPrincipals.agentIds].some((agentId) => sameAgentId(agentId, principal.agentId))
      : selfPrincipals.userIds.has(principal.userId ?? ""));

  const approved: string[] = [];
  for (const [stageId, latest] of latestDecisionPerStage(input.decisions)) {
    const stage = stagesById.get(stageId)!;
    if (latest.outcome !== "approved" || latest.stageType !== stage.type) continue;
    const decider: IssueExecutionStagePrincipal | null = latest.actorAgentId
      ? { type: "agent", agentId: latest.actorAgentId, userId: null }
      : latest.actorUserId
        ? { type: "user", userId: latest.actorUserId, agentId: null }
        : null;
    if (isSelf(decider)) continue;
    const decidedFor = input.boardDecisionParticipants.has(latest.id)
      ? input.boardDecisionParticipants.get(latest.id) ?? null
      : decider;
    if (isSelf(decidedFor) || !stageHasParticipant(stage, decidedFor)) continue;
    approved.push(stageId);
  }
  return approved;
}

export type BoardStageDecision = "approved" | "changes_requested";

export interface BoardStageDecisionInput {
  issue: IssueLike;
  policy: IssueExecutionPolicy;
  decision: BoardStageDecision;
  commentBody: string;
  /**
   * Stage ids that already carry a durable `approved` decision row. Target
   * selection consults these alongside the projection's completed/skipped sets,
   * so a stage whose projection was cleared (e.g. by a board `done` PATCH) is
   * never silently re-targeted and superseded (SUP-15805 addendum item 3).
   */
  decidedStageIds?: readonly string[];
  /**
   * The acting board user's id. Used to refuse a board approval of that user's
   * own delivery — the self-satisfying shape the agent-path Guard B rejects
   * (SUP-15805 addendum item 4).
   */
  actorUserId?: string | null;
  /**
   * SUP-25518: the id of the latest durable `approved` row for each stage in
   * `decidedStageIds` whose row is bound to the current delivered head and
   * review round ({@link executionDecisionBindingMatches}). An approval whose
   * current stage is still pending on such a row reconciles that stage from
   * this row before any later stage is targeted, and writes no second decision
   * row. A pending current stage whose approval is absent here (unbound or
   * stale) is decided afresh by the board approval.
   */
  durableApprovalIds?: ReadonlyMap<string, string>;
  selfApprovedStageIds?: ReadonlySet<string>;
}

export interface BoardStageDecisionResult {
  patch: Record<string, unknown>;
  decision: Pick<IssueExecutionDecision, "stageId" | "stageType" | "outcome" | "body">;
  targetStage: IssueExecutionStage;
  /**
   * The stage participant the board is deciding on behalf of (the agent the
   * decision displaces). Null when the stage has no configured participant.
   */
  displacedParticipant: IssueExecutionStagePrincipal | null;
  workflowControlledAssignment: boolean;
  /**
   * SUP-25518: the existing durable decision, bound to the current head and
   * round, that the patch reconciles the projection from. When set, the caller
   * records this id as `lastDecisionId` and inserts no decision row. Null for
   * a fresh decision, including a fresh approval of a pending stage whose
   * durable approval is bound to another head or round.
   */
  reconciledDecisionId: string | null;
}

/**
 * No undecided execution stage remains for a board decision to act on: the
 * card's policy has no stages, or every stage is already completed or skipped.
 * The route maps this to `409 { reason: "no_undecided_stage" }` (SUP-15805).
 */
export class BoardStageNoUndecidedStageError extends Error {
  readonly reason = "no_undecided_stage" as const;

  constructor() {
    super("No undecided execution stage to decide on this issue");
    this.name = "BoardStageNoUndecidedStageError";
  }
}

/**
 * A board user asked to approve a stage whose return assignee is that same user:
 * the user would be approving their own delivery. Guard B refuses this shape on
 * the agent path; the board route must not be a hole (SUP-15805 addendum item 4).
 * The route maps this to `409 { reason: "self_approval" }`.
 */
export class BoardStageSelfApprovalError extends Error {
  readonly reason = "self_approval" as const;

  constructor() {
    super("A board user cannot approve their own delivery on this issue");
    this.name = "BoardStageSelfApprovalError";
  }
}

/**
 * The stage a board decision acts on. The active pending stage when one exists;
 * otherwise the first policy stage not yet completed or skipped. This covers the
 * live shape of the stuck cards (SUP-15547 / 13951 / 15638), where the card sits
 * with a stuck `executionState` (or no executionState at all) and no active
 * pending stage.
 */
function resolveBoardTargetStage(
  policy: IssueExecutionPolicy,
  previous: IssueExecutionState | null,
  decidedStageIds?: readonly string[],
): IssueExecutionStage | null {
  const durablyDecided = new Set(decidedStageIds ?? []);
  // SUP-15851 A2: prefer the current stage for a pending OR changes_requested
  // card, mirroring the participant path — a policy revision can insert a stage
  // ahead of the bounced one, so the decision must land on the CURRENT stage, not
  // the first undecided one. The durable-decided escape and the findStageById null
  // fall-through are preserved.
  if (
    (previous?.status === PENDING_STATUS || previous?.status === CHANGES_REQUESTED_STATUS) &&
    previous?.currentStageId
  ) {
    const active = findStageById(policy, previous.currentStageId);
    if (active && !durablyDecided.has(active.id)) return active;
  }
  const decided = new Set([
    ...(previous?.completedStageIds ?? []),
    ...(previous?.skippedStageIds ?? []),
    ...durablyDecided,
  ]);
  return policy.stages.find((stage) => !decided.has(stage.id)) ?? null;
}

/**
 * SUP-25518: the head and review round an execution decision is made on. The
 * head is the delivery identity recorded for the round (`delivery.headSha`,
 * else the stall bookkeeping `deliveredHeadSha`); the round is the current
 * stage's `pendingSince`, stamped each time a stage arms. Either is null when
 * the state records none.
 */
export interface ExecutionDecisionBinding {
  deliveredHeadSha: string | null;
  reviewRoundStartedAt: Date | null;
}

export function executionDecisionBinding(
  state: IssueExecutionState | Record<string, unknown> | null | undefined,
): ExecutionDecisionBinding {
  const parsed = parseIssueExecutionState(state);
  const deliveryHead = deliveryBindingValue(parsed?.delivery, "headSha");
  const head =
    typeof deliveryHead === "string" && deliveryHead.length > 0 ? deliveryHead : parsed?.deliveredHeadSha ?? null;
  const roundMs = parsed?.pendingSince ? Date.parse(parsed.pendingSince) : Number.NaN;
  return {
    deliveredHeadSha: head && head.length > 0 ? head : null,
    reviewRoundStartedAt: Number.isNaN(roundMs) ? null : new Date(roundMs),
  };
}

/**
 * The binding for a decision whose own request certified a delivered head.
 * When the written state stamps `approvalStatus.finalDelivery` for this
 * decision, the decision is bound to that stamped head, the one value the
 * final delivery preflight read, so the decision and the certification cannot
 * name different heads. Otherwise the state's recorded head binds it.
 *
 * SUP-24409: a first formal verdict on a merged-first landing certifies no
 * open head, so it stamps `approvalStatus.finalDeliveryUncertified` for its
 * decision with the landed head the preflight verified (`headSha`). That head
 * binds the decision the same way, so the decision row and the tag cannot
 * name different heads. A tag with no full 40-hex head binds nothing.
 */
export function certifiedExecutionDecisionBinding(
  state: IssueExecutionState | Record<string, unknown> | null | undefined,
  writtenState: unknown,
  decisionId: string,
): ExecutionDecisionBinding {
  const binding = executionDecisionBinding(state);
  const approvalStatus =
    writtenState && typeof writtenState === "object"
      ? (writtenState as { approvalStatus?: unknown }).approvalStatus
      : null;
  const finalDelivery =
    approvalStatus && typeof approvalStatus === "object"
      ? (approvalStatus as { finalDelivery?: unknown }).finalDelivery
      : null;
  if (finalDelivery && typeof finalDelivery === "object") {
    const { headSha, decisionId: stampedDecisionId } = finalDelivery as { headSha?: unknown; decisionId?: unknown };
    if (stampedDecisionId === decisionId && typeof headSha === "string" && headSha.length > 0) {
      return { ...binding, deliveredHeadSha: headSha };
    }
  }
  const uncertified =
    approvalStatus && typeof approvalStatus === "object" && "finalDeliveryUncertified" in approvalStatus
      ? approvalStatus.finalDeliveryUncertified
      : null;
  if (uncertified && typeof uncertified === "object" && "headSha" in uncertified && "decisionId" in uncertified) {
    const { headSha, decisionId: stampedDecisionId } = uncertified;
    if (stampedDecisionId === decisionId && typeof headSha === "string" && /^[0-9a-f]{40}$/.test(headSha)) {
      return { ...binding, deliveredHeadSha: headSha };
    }
  }
  return binding;
}

/**
 * SUP-24409: whether `actorAgentId` is the seated agent reviewer whose
 * approval of `decision`'s stage may be recorded as a first formal verdict on
 * a merged-first landing. The workflow is pending on exactly that stage, the
 * decision approves it, the current participant is an agent and is exactly
 * this actor, and the policy seats this agent on that stage. Ids compare
 * exactly, letter case included: this decides who may approve, not whether
 * the card changed. A board or user actor, another agent, a user seat, or a
 * decision on another stage is not the seated reviewer.
 */
export function seatedAgentStageReviewer(
  state: IssueExecutionState | null,
  policy: IssueExecutionPolicy | null,
  decision: { stageId: string; outcome: string } | null | undefined,
  actorAgentId: string | null | undefined,
): boolean {
  if (state?.status !== PENDING_STATUS || !state.currentStageId || !actorAgentId) return false;
  if (!decision || decision.outcome !== "approved" || decision.stageId !== state.currentStageId) return false;
  const participant = state.currentParticipant;
  if (participant?.type !== "agent" || participant.agentId !== actorAgentId) return false;
  return (policy?.stages ?? []).some(
    (stage) => stage.id === state.currentStageId &&
      stage.participants.some((candidate) => candidate.type === "agent" && candidate.agentId === actorAgentId),
  );
}

/**
 * SUP-25518: whether a durable decision row may be reused for the current
 * round. Both bindings must be recorded and equal, and the head the final
 * delivery preflight would certify (`certifiedHeadSha`, when one resolved)
 * must be the row's head. An unbound (legacy) row never matches.
 */
export function executionDecisionBindingMatches(
  row: { deliveredHeadSha: string | null; reviewRoundStartedAt: Date | null },
  current: ExecutionDecisionBinding,
  certifiedHeadSha: string | null,
): boolean {
  if (!row.deliveredHeadSha || !row.reviewRoundStartedAt) return false;
  if (!current.deliveredHeadSha || !current.reviewRoundStartedAt) return false;
  if (row.deliveredHeadSha !== current.deliveredHeadSha) return false;
  if (row.reviewRoundStartedAt.getTime() !== current.reviewRoundStartedAt.getTime()) return false;
  return certifiedHeadSha === null || certifiedHeadSha === row.deliveredHeadSha;
}

/**
 * SUP-25518: the pending current stage whose latest durable verdict is already
 * `approved`. This is the drift shape left when a write re-pends a stage after
 * its approval committed. A board non-terminal override of a completed workflow
 * no longer nulls that projection; rows already re-armed, and any other writer
 * that still re-pends a decided stage, keep this path. The target selector
 * treats the stage as decided, so without this the board cannot act.
 * `decisionId` is the row to reconcile from when it is bound to the current
 * head and round, else null: the board approval is then a fresh decision.
 */
function resolveDurablyApprovedPendingStage(
  policy: IssueExecutionPolicy,
  previous: IssueExecutionState | null,
  decidedStageIds?: readonly string[],
  durableApprovalIds?: ReadonlyMap<string, string>,
): { stage: IssueExecutionStage; decisionId: string | null } | null {
  if (previous?.status !== PENDING_STATUS || !previous.currentStageId) return null;
  const stage = findStageById(policy, previous.currentStageId);
  if (!stage || !(decidedStageIds ?? []).includes(stage.id)) return null;
  return { stage, decisionId: durableApprovalIds?.get(stage.id) ?? null };
}

/**
 * SUP-15805: a board user approves or requests changes on an execution stage on
 * behalf of an (unresponsive or absent) agent participant. Unlike the PATCH
 * decision path this function is NOT bound to `principalsEqual(participant,
 * actor)` — the board decides the stage regardless of who the configured
 * participant is. The round counter is always reset: a board decision is a human
 * decision, so the agent↔agent changes-requested cap never escalates here.
 *
 * The card is advanced but never closed:
 * - `approved` on a non-final stage re-pends the next stage (`in_review`);
 * - `approved` on the final stage completes the execution state and routes the
 *   card back to its return assignee `in_progress`, mirroring
 *   `applyReviewEscalationDecision`, rather than stranding it `in_review` with no
 *   reviewer (the SUP-10525 no-review-path state);
 * - `changes_requested` lands the card in `todo` (not `in_progress`): a board
 *   hand-back cannot assume a wake path exists (the live stuck cards return to an
 *   external-pull agent with `wakeOnDemand` false), so the card is queued for the
 *   return assignee instead of being stranded mid-flight.
 *
 * A board user may not approve their own delivery (the return assignee is that
 * same user): {@link BoardStageSelfApprovalError}.
 */
export function applyBoardStageDecision(input: BoardStageDecisionInput): BoardStageDecisionResult {
  // SUP-15851 A1: scope the state to the stages the current policy revision
  // carries before resolving the target, so an orphan completedStageIds /
  // skippedStageIds entry from a prior revision is not re-persisted (mirrors
  // applyIssueExecutionPolicyTransition).
  const previous = pruneExecutionStateForStages(
    parseIssueExecutionState(input.issue.executionState),
    input.policy.stages.map((stage) => stage.id),
  ).state;
  const selfApprovedStageIds = input.decision === "approved" ? input.selfApprovedStageIds : undefined;
  const replacementStage = input.decision === "approved"
    ? input.policy.stages.find((stage) => selfApprovedStageIds?.has(stage.id))
    : undefined;
  if (previous && selfApprovedStageIds?.size) {
    previous.completedStageIds = previous.completedStageIds.filter((id) => !selfApprovedStageIds.has(id));
    previous.skippedStageIds = previous.skippedStageIds?.filter((id) => !selfApprovedStageIds.has(id));
  }
  const currentAssignee = assigneePrincipal(input.issue);
  // SUP-25518: an approval on a current stage still pending on a durable
  // approval acts on that stage before any later stage is targeted, so a later
  // stage's own approver is never skipped. A row bound to the current head and
  // round is applied exactly as it would have applied when it was recorded (the
  // caller writes no new row); an unbound or stale row is never reused, and the
  // board approval is recorded as a fresh decision.
  const durablyApproved =
    input.decision === "approved"
      ? resolveDurablyApprovedPendingStage(input.policy, previous, input.decidedStageIds, input.durableApprovalIds)
      : null;
  const targetStage =
    replacementStage ?? durablyApproved?.stage ?? resolveBoardTargetStage(input.policy, previous, input.decidedStageIds);
  const reconciledDecisionId = replacementStage ? null : durablyApproved?.decisionId ?? null;
  if (!targetStage) throw new BoardStageNoUndecidedStageError();

  const returnAssignee = resolveReturnAssignee({
    policy: input.policy,
    existingState: previous,
    currentAssignee,
  });
  const displacedParticipant =
    replacementStage && previous?.currentStageId !== targetStage.id
      ? null
      : previous?.currentParticipant ??
        selectStageParticipant(targetStage, {
          exclude: returnAssignee,
        });
  const body = input.commentBody.trim();

  if (input.decision === "approved") {
    if (input.actorUserId) {
      // SUP-15964: the board self-approval gate is deliberately STRICTER than
      // Guard B. Guard B resolves one principal through the first-match cascade
      // (resolveGatedPrincipal); the board path must refuse the board user when
      // they match ANY stakeholder it is meant to separate — the return assignee
      // or the delivery author. The union matters because a `returnAssignee`
      // that resolves to an agent short-circuits the cascade and would otherwise
      // leave a `deliveryAuthor` board user able to approve their own delivery.
      // The union is exported from approval-status-reconciler so both stay in
      // one module; `resolveGatedPrincipal` (Guard B, mechanism D) is unchanged.
      const gated = resolveSelfApprovalPrincipals(
        input.policy as unknown as Record<string, unknown>,
        (previous ?? {}) as Record<string, unknown>,
        input.issue.createdByAgentId ?? null,
      );
      if (gated.userIds.has(input.actorUserId)) {
        throw new BoardStageSelfApprovalError();
      }
    }
    const completedState = buildCompletedState(previous, targetStage, input.decidedStageIds);
    const nextStage = nextPendingStageAfter(input.policy, targetStage, completedState);
    const patch: Record<string, unknown> = {};
    const deliveredExclusions = deliveredAgentExclusions(input.issue.executionState);
    if (replacementStage && previous?.status === PENDING_STATUS &&
      previous.currentStageId !== targetStage.id && nextStage &&
      (!previous.currentParticipant || isDeliveryEligible(previous.currentParticipant, deliveredExclusions))) {
      patch.executionState = {
        ...previous,
        completedStageIds: completedState.completedStageIds,
        completedStageRounds: completedState.completedStageRounds,
      };
    } else if (nextStage) {
      const participant = selectStageParticipant(nextStage, {
        exclude: returnAssignee,
        excludeAgentIds: deliveredExclusions,
      });
      if (!participant) {
        throw unprocessable(
          `No eligible ${nextStage.type} participant is configured for this issue (stage ${nextStage.id}); ${participantExclusionReason}`,
        );
      }
      buildPendingStagePatch({
        patch,
        previous: completedState,
        policy: input.policy,
        stage: nextStage,
        participant,
        returnAssignee: returnAssignee ?? null,
        reviewRequest: previous?.currentStageId === nextStage.id ? previous.reviewRequest : null,
        seatedBy: input.actorUserId ? { type: "user", userId: input.actorUserId, agentId: null } : null,
      });
    } else {
      // Final stage: complete the ladder and hand the card back to its return
      // assignee in_progress (never `done`), matching the review-escalation path.
      // With no return assignee there is no one to hand back to: queue the card
      // (`todo`, mirroring the changes-requested hand-back) and clear the
      // workflow-controlled assignee, so it is never left assigned to — or woken
      // against — the participant the board displaced.
      patch.executionState = completedState;
      if (returnAssignee) {
        patch.status = "in_progress";
      } else {
        patch.status = "todo";
      }
      Object.assign(patch, patchForPrincipal(returnAssignee));
    }
    return {
      patch,
      decision: { stageId: targetStage.id, stageType: targetStage.type, outcome: "approved", body },
      targetStage,
      displacedParticipant,
      workflowControlledAssignment: true,
      reconciledDecisionId,
    };
  }

  if (!returnAssignee) {
    throw unprocessable("This execution stage has no return assignee");
  }
  const patch: Record<string, unknown> = {};
  patch.status = "todo";
  Object.assign(patch, patchForPrincipal(returnAssignee));
  patch.executionState = buildChangesRequestedState(previous, targetStage, returnAssignee, 0);
  return {
    patch,
    decision: {
      stageId: targetStage.id,
      stageType: targetStage.type,
      outcome: "changes_requested",
      body,
    },
    targetStage,
    displacedParticipant,
    workflowControlledAssignment: true,
    reconciledDecisionId: null,
  };
}

/**
 * SUP-24612: the pending state of a stage participant a board decision would
 * displace while it is still being asked for its verdict. Recorded on the
 * `issue.board_stage_override` audit row beside the board's stated reason.
 */
export interface DisplacedParticipantPendingState {
  status: "pending";
  stageId: string;
  stageIndex: number | null;
  stageType: IssueExecutionStage["type"];
  participant: IssueExecutionStagePrincipal;
  pendingSince: string | null;
}

/**
 * SUP-24612: a displaced participant is mid-flight when the (locked) execution
 * state is still `pending` on the very stage the board is deciding AND that
 * stage's current participant is the one being displaced. The state row is the
 * record's own statement that the stage still awaits this participant's verdict,
 * it covers agent and user participants alike, and it costs no extra read.
 * Returns null when the board displaces nobody or a participant who already
 * decided (any non-pending state, or a pending state on another stage).
 *
 * SUP-25769: also null when the deciding `actor` IS the pending participant
 * (same principal type and id): that decision is the participant's own verdict,
 * not a displacement, so no reason is required and none is recorded.
 */
export function resolveDisplacedParticipantPendingState(
  previous: IssueExecutionState | null,
  targetStage: IssueExecutionStage,
  displaced: IssueExecutionStagePrincipal | null,
  actor: IssueExecutionStagePrincipal | null,
): DisplacedParticipantPendingState | null {
  if (!previous || previous.status !== PENDING_STATUS) return null;
  if (previous.currentStageId !== targetStage.id) return null;
  const participant = previous.currentParticipant;
  if (!participant || !principalsEqual(participant, displaced)) return null;
  if (principalsEqual(participant, actor)) return null;
  return {
    status: "pending",
    stageId: targetStage.id,
    stageIndex: previous.currentStageIndex ?? null,
    stageType: targetStage.type,
    participant,
    pendingSince: previous.pendingSince ?? null,
  };
}

/**
 * SUP-15878: the typed error code for a `done` transition refused on the
 * parent-close ladder gap (laddered children + no `approval` stage).
 */
export const MISSING_APPROVAL_STAGE_ERROR_CODE = "done_transition_missing_approval_stage";

export interface MissingApprovalStageGap {
  /**
   * Number of laddered (decomposition) children that gate the close,
   * post-exclusions — the canonical mechanism-D count from
   * `countLadderedChildren`. A card owes a close ladder only when this is
   * `>= 2`; redo/delivery and platform-generated children are excluded and do
   * NOT count toward it.
   */
  ladderedChildCount: number;
  /** Identifiers of the laddered children that gate the close. */
  ladderedChildIdentifiers: string[];
  /**
   * Identifiers of children excluded from the ladder count by the canonical
   * carve-outs (work-type:redo / work-type:delivery), so a reader can falsify
   * the count without re-deriving it by hand.
   */
  excludedChildIdentifiers: string[];
  /** Stage types stored on the card's executionPolicy, in ladder order. */
  stageTypes: string[];
  remediation: string;
}

/**
 * SUP-15878: a card with at least two laddered child issues (the canonical
 * post-exclusion mechanism-D predicate) but no `approval` stage in its
 * executionPolicy can never reach a recorded approval decision.
 * `diagnoseMissingApprovalStage` returns the diagnostic for that gap (or
 * `null` when the ladder is fine, or when the card owes no close ladder —
 * fewer than two laddered children, e.g. a redo/delivery-only or otherwise
 * excluded child set). The laddered count and identifiers are passed in from
 * the caller (the shared `countLadderedChildren` helper) rather than
 * re-derived here, so the predicate cannot drift from the done-transition
 * guard.
 */
export function diagnoseMissingApprovalStage(input: {
  policy: IssueExecutionPolicy | null;
  ladderedChildCount: number;
  ladderedChildIdentifiers: string[];
  excludedChildIdentifiers: string[];
}): MissingApprovalStageGap | null {
  if (input.ladderedChildCount < 2) return null;
  const stages = input.policy?.stages ?? [];
  if (stages.some((stage) => stage.type === "approval")) return null;
  const stageTypes = stages.map((stage) => stage.type);
  return {
    ladderedChildCount: input.ladderedChildCount,
    ladderedChildIdentifiers: input.ladderedChildIdentifiers,
    excludedChildIdentifiers: input.excludedChildIdentifiers,
    stageTypes,
    remediation:
      `Add an "approval" stage to this issue's executionPolicy before it can be marked done: ` +
      `a card with ${input.ladderedChildCount} laddered child issue(s) and no approval stage cannot reach ` +
      `a recorded approval decision (stored stage types: ${stageTypes.length > 0 ? stageTypes.join(", ") : "none"}).`,
  };
}
