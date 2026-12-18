import { and, eq, gte, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, issueRelations, issues } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";

export const ISSUE_BLOCKERS_RESOLVED_WAKE_REASON = "issue_blockers_resolved";

export const ISSUE_CHILDREN_COMPLETED_WAKE_REASON = "issue_children_completed";

const DEPENDENCY_RESOLVED_WAKE_REASONS = [ISSUE_BLOCKERS_RESOLVED_WAKE_REASON, ISSUE_CHILDREN_COMPLETED_WAKE_REASON];

export const dependencyResolvedWakePayloadSql =
  sql`${agentWakeupRequests.payload}#>>'{_paperclipWakeContext,wakeReason}' in (${sql.join(
    DEPENDENCY_RESOLVED_WAKE_REASONS.map(reason => sql`${reason}`), sql`, `)})`;

export function isDependencyResolvedWakePayload(payload: Record<string, unknown> | null | undefined): boolean {
  const context = payload?._paperclipWakeContext;
  return context !== null && typeof context === "object" && !Array.isArray(context)
    && DEPENDENCY_RESOLVED_WAKE_REASONS.includes(String((context as Record<string, unknown>).wakeReason));
}

/**
 * Whether moving an issue into `blocked` should immediately wake its assignee
 * because every recorded blocker is already resolved ("blockers restored").
 *
 * The assignee agent blocking its own issue is declaring a wait on something
 * outside the blocker graph (a pending confirmation, a human action). Waking it
 * straight back made it re-block in a loop: every re-block stamps a new
 * `blockedTransitionAt`, so the ready-state dedup key never matched and the
 * agent was woken again on each run (five wakes in four minutes observed).
 * Board or other-actor transitions and assignee changes still wake, and the
 * dependency backstop still covers a genuinely stranded issue.
 */
export function shouldWakeOnRestoredBlockedDependency(input: {
  previousStatus: string;
  nextStatus: string;
  previousAssigneeAgentId: string | null;
  nextAssigneeAgentId: string | null;
  blockerSetEdited: boolean;
  actorType: string;
  actorAgentId: string | null;
}): boolean {
  if (input.nextStatus !== "blocked" || !input.nextAssigneeAgentId) return false;
  const assigneeChanged = input.previousAssigneeAgentId !== input.nextAssigneeAgentId;
  if (input.previousStatus === "blocked" && !input.blockerSetEdited && !assigneeChanged) return false;
  const selfBlockedByAssignee =
    input.actorType === "agent" &&
    input.actorAgentId !== null &&
    input.actorAgentId === input.nextAssigneeAgentId &&
    !assigneeChanged;
  return !selfBlockedByAssignee;
}

// A wake counts as "already delivered or in flight for the current ready state"
// for these statuses. The level-triggered state key uses this full set so that
// one wake for a ready state suppresses further wakes for the SAME state. This
// bounds reconciliation: after one wake, later passes find the completed row.
const IDEMPOTENT_DEPENDENCY_WAKE_STATUSES = [
  "queued",
  "deferred_issue_execution",
  "claimed",
  "completed",
] as const;

// A wake counts as "still in flight" for these statuses. The `completed` status
// is not in this set on purpose. Dependency readiness is level-triggered, so a
// historical completed per-edge wake must never suppress a new wake for the
// current ready state. The dedup uses this set only for the legacy per-edge key
// and for old no-cycle state keys that are still queued after a deploy.
const IN_FLIGHT_DEPENDENCY_WAKE_STATUSES = [
  "queued",
  "deferred_issue_execution",
  "claimed",
] as const;

const IDEMPOTENT_DEPENDENCY_WAKE_STATUS_SET = new Set<string>(IDEMPOTENT_DEPENDENCY_WAKE_STATUSES);
const IN_FLIGHT_DEPENDENCY_WAKE_STATUS_SET = new Set<string>(IN_FLIGHT_DEPENDENCY_WAKE_STATUSES);

export type IssueBlockersResolvedWakeCycleInput = Date | string | null | undefined;

export type IssueBlockersResolvedReadyStateInput = {
  dependentIssueId: string;
  blockerIssueIds: string[];
  blockedTransitionAt?: IssueBlockersResolvedWakeCycleInput;
};

function uniqueSortedBlockerIssueIds(blockerIssueIds: string[]): string[] {
  return [...new Set(blockerIssueIds.filter(Boolean))].sort();
}

function hashBlockerReadyStateDigest(sortedBlockerIssueIds: string[], domain?: string): string {
  const payload = domain
    ? `${domain}\n${sortedBlockerIssueIds.join(",")}`
    : sortedBlockerIssueIds.join(",");
  return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

function buildStateKey(dependentIssueId: string, digest: string, blockerCount: number): string {
  return [
    ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
    "state",
    dependentIssueId,
    String(blockerCount),
    digest,
  ].join(":");
}

/**
 * Legacy per-edge idempotency key. One key encodes a single resolved blocker
 * edge `issue_blockers_resolved:{dependentIssueId}:{resolvedBlockerIssueId}`.
 * The dedup keeps this format only to read wake rows written before the
 * level-triggered state key existed.
 */
export function buildIssueBlockersResolvedWakeIdempotencyKey(input: {
  dependentIssueId: string;
  resolvedBlockerIssueId: string;
}) {
  return [
    ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
    input.dependentIssueId,
    input.resolvedBlockerIssueId,
  ].join(":");
}

/**
 * Pre-cycle level-triggered key. Rows written before the ready state included
 * `blockedTransitionAt` hashed only the sorted blocker ids. Lookup still reads
 * this format so an in-flight deploy-overlap wake can suppress a duplicate.
 */
export function buildIssueBlockersResolvedWakeStateKeyWithoutCycle(input: {
  dependentIssueId: string;
  blockerIssueIds: string[];
}) {
  const sortedBlockerIssueIds = uniqueSortedBlockerIssueIds(input.blockerIssueIds);
  return buildStateKey(
    input.dependentIssueId,
    hashBlockerReadyStateDigest(sortedBlockerIssueIds),
    sortedBlockerIssueIds.length,
  );
}

/**
 * Canonical dependency-ready key. The stable dependent/blocker-set identity is
 * shared by route, recovery, merge-card, and heartbeat producers across blocked
 * cycles. `blockedTransitionAt` remains in the input only for legacy lookup.
 */
export function buildIssueBlockersResolvedWakeStateKey(input: IssueBlockersResolvedReadyStateInput) {
  const sortedBlockerIssueIds = uniqueSortedBlockerIssueIds(input.blockerIssueIds);
  return buildStateKey(
    input.dependentIssueId,
    hashBlockerReadyStateDigest(sortedBlockerIssueIds, "dependency-ready-v1"),
    sortedBlockerIssueIds.length,
  );
}

/** Legacy exported name for the canonical stable dependency-ready key. */
export function buildIssueBlockersResolvedRestoredWakeIdempotencyKey(input: {
  dependentIssueId: string;
  blockerIssueIds: string[];
}) {
  return buildIssueBlockersResolvedWakeStateKey(input);
}

function parseWakeCycleDate(blockedTransitionAt: IssueBlockersResolvedWakeCycleInput): Date | null {
  if (blockedTransitionAt == null || blockedTransitionAt === "") return null;
  const parsed = blockedTransitionAt instanceof Date
    ? blockedTransitionAt
    : new Date(blockedTransitionAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

function wakeCoversIssueBlockersResolvedReadyState(
  wake: {
    status: string;
    idempotencyKey: string | null;
    requestedAt: Date;
    updatedAt: Date;
  },
  keys: {
    stateKey: string;
    oldStateKey: string;
    legacyKeys: Set<string>;
    blockedTransitionAt: Date | null;
    completedRearmCutoff: Date | null;
  },
): boolean {
  const idempotencyKey = wake.idempotencyKey;
  if (!idempotencyKey) return false;

  if (idempotencyKey === keys.stateKey) {
    if (IN_FLIGHT_DEPENDENCY_WAKE_STATUS_SET.has(wake.status)) return true;
    if (!IDEMPOTENT_DEPENDENCY_WAKE_STATUS_SET.has(wake.status)) return false;
    // The canonical key is stable across blocked generations, so a finished
    // wake only covers the generation it was REQUESTED in. A wake requested
    // before the dependent's current blockedTransitionAt belongs to an earlier
    // generation and must not suppress this one, even when it finished after
    // the new generation began.
    if (keys.blockedTransitionAt && wake.requestedAt.getTime() < keys.blockedTransitionAt.getTime()) {
      return false;
    }
    // Fork re-arm window: a same-generation wake that finished and left the
    // dependent dead is allowed to re-arm once it ages past the cutoff, which
    // is what feeds the re-arm cap and the blocked_without_blockers escalation.
    // Without this a finished stable-key wake would suppress forever and the
    // cap would never fire. No cutoff keeps upstream's plain idempotent
    // behaviour within the generation.
    if (!keys.completedRearmCutoff) return true;
    return wake.updatedAt.getTime() >= keys.completedRearmCutoff.getTime();
  }

  if (idempotencyKey === keys.oldStateKey) {
    if (IN_FLIGHT_DEPENDENCY_WAKE_STATUS_SET.has(wake.status)) return true;
    if (wake.status !== "completed") return false;
    if (!keys.blockedTransitionAt) return true;
    return wake.requestedAt.getTime() >= keys.blockedTransitionAt.getTime();
  }

  if (keys.legacyKeys.has(idempotencyKey)) {
    return IN_FLIGHT_DEPENDENCY_WAKE_STATUS_SET.has(wake.status);
  }

  return false;
}

/**
 * Find a wake that already covers the current dependency-ready state of the
 * dependent issue. The check is level-triggered per blocked generation:
 *
 * - The canonical state key matches an in-flight wake regardless of when it
 *   was requested. A wake in another idempotent status (including `completed`)
 *   matches only when it belongs to the current blocked generation
 *   (`requestedAt` at or after the current `blockedTransitionAt`). This
 *   suppresses a duplicate for the SAME dependent, blocker set and
 *   generation, regardless of which producer emitted it.
 * - The old no-cycle state key matches in-flight statuses (deploy overlap),
 *   or a `completed` wake whose `requestedAt` is at or after the current
 *   `blockedTransitionAt` (same cycle). A completed old-key wake from a
 *   previous cycle does not suppress.
 * - Each legacy per-edge key matches only a wake that is still in flight.
 * - `completedRearmCutoff` (fork) is the re-arm AGE cutoff, independent of the
 *   generation: a same-generation finished canonical-key wake stops
 *   suppressing once its `updatedAt` ages past it, so the re-arm cap and the
 *   blocked_without_blockers escalation still have something to count.
 *
 * Returns the first matching wake or `null`.
 */
export async function findExistingIssueBlockersResolvedWakeForReadyState(
  db: Db,
  input: {
    companyId: string;
    dependentIssueId: string;
    blockerIssueIds: string[];
    blockedTransitionAt?: IssueBlockersResolvedWakeCycleInput;
    completedRearmCutoff?: Date | null;
    excludeWakeupRequestIds?: string[];
  },
) {
  const stateKey = buildIssueBlockersResolvedWakeStateKey(input);
  const oldStateKey = buildIssueBlockersResolvedWakeStateKeyWithoutCycle(input);
  const legacyKeyList = [
    ...new Set(
      input.blockerIssueIds
        .filter(Boolean)
        .map((resolvedBlockerIssueId) =>
          buildIssueBlockersResolvedWakeIdempotencyKey({
            dependentIssueId: input.dependentIssueId,
            resolvedBlockerIssueId,
          }),
        ),
    ),
  ];
  const lookupKeys = [...new Set([stateKey, oldStateKey, ...legacyKeyList])];
  const blockedTransitionAt = parseWakeCycleDate(input.blockedTransitionAt);
  const excludeWakeupRequestIds = [...new Set((input.excludeWakeupRequestIds ?? []).filter(Boolean))];

  const rows = await db
    .select({
      id: agentWakeupRequests.id,
      runId: agentWakeupRequests.runId,
      status: agentWakeupRequests.status,
      idempotencyKey: agentWakeupRequests.idempotencyKey,
      requestedAt: agentWakeupRequests.requestedAt,
      updatedAt: agentWakeupRequests.updatedAt,
    })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, input.companyId),
        inArray(agentWakeupRequests.idempotencyKey, lookupKeys),
        ...(excludeWakeupRequestIds.length > 0
          ? [notInArray(agentWakeupRequests.id, excludeWakeupRequestIds)]
          : []),
      ),
    );

  const covering = rows.find((row) =>
    wakeCoversIssueBlockersResolvedReadyState(row, {
      stateKey,
      oldStateKey,
      legacyKeys: new Set(legacyKeyList),
      blockedTransitionAt,
      completedRearmCutoff: input.completedRearmCutoff ?? null,
    }),
  );
  return covering ?? null;
}

/**
 * Zero-blocker heal wakes have no resolved blocker to key on, so they get
 * their own key leaf in the same namespace. The key is per-issue and
 * permanent: once the heal wake row exists in an idempotent status the
 * backstop never re-wakes that issue on a later sweep pass.
 */
export function buildIssueZeroBlockerHealWakeIdempotencyKey(input: {
  dependentIssueId: string;
}) {
  return [
    ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
    input.dependentIssueId,
    "zero_blocker",
  ].join(":");
}

/**
 * The single dependency-unblock wake contract. Every route that can resolve a
 * blocker — PATCH /issues/:id, the comment decision path, and recovery-action
 * resolution — builds its wake here so the reason, payload, context snapshot and
 * idempotency key stay byte-identical no matter which path closed the blocker.
 *
 * Kept structurally typed (no heartbeat import) because heartbeat.ts already
 * imports this module.
 */
export type IssueBlockersResolvedWakeup = {
  source: "automation";
  triggerDetail: "system";
  reason: typeof ISSUE_BLOCKERS_RESOLVED_WAKE_REASON;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  requestedByActorType: "user" | "agent" | "system";
  requestedByActorId: string | null;
  contextSnapshot: Record<string, unknown>;
};

/**
 * Companion audit record for a wake emitted through the contract above. Callers
 * pass the result straight to `logActivity` so every path emits the same
 * `issue.blockers_resolved_wake_emitted` entry after the enqueue resolves.
 */
export function buildIssueBlockersResolvedWakeEmittedActivity(input: {
  companyId: string;
  /** Which route emitted it, e.g. `issue_update` / `issue_comment`. */
  emittedBy: string;
  agentId: string;
  runId: string | null;
  agentApiKeyId?: string | null;
  triggerRunId?: string | null;
  wakeup: {
    payload?: Record<string, unknown> | null;
    idempotencyKey?: string | null;
    contextSnapshot?: Record<string, unknown>;
  };
  wakeupRunId: string | null;
  /** Used when the wake payload carries no dependent issue id. */
  fallbackDependentIssueId: string;
  defaultSource: string;
}) {
  const payload = input.wakeup.payload && typeof input.wakeup.payload === "object" ? input.wakeup.payload : {};
  const dependentIssueId =
    typeof payload.issueId === "string" ? payload.issueId : input.fallbackDependentIssueId;
  return {
    companyId: input.companyId,
    actorType: "system" as const,
    actorId: input.emittedBy,
    agentId: input.agentId,
    runId: input.runId,
    agentApiKeyId: input.agentApiKeyId,
    action: "issue.blockers_resolved_wake_emitted",
    entityType: "issue" as const,
    entityId: dependentIssueId,
    details: {
      source: input.wakeup.contextSnapshot?.source ?? input.defaultSource,
      wakeupRunId: input.wakeupRunId,
      ...(input.triggerRunId ? { triggerRunId: input.triggerRunId } : {}),
      idempotencyKey: input.wakeup.idempotencyKey ?? null,
      resolvedBlockerIssueId:
        typeof payload.resolvedBlockerIssueId === "string" ? payload.resolvedBlockerIssueId : null,
      blockerIssueIds: Array.isArray(payload.blockerIssueIds) ? payload.blockerIssueIds : [],
    },
  };
}

export async function findExistingIssueBlockersResolvedWakeForAnyKey(
  db: Db,
  input: {
    companyId: string;
    idempotencyKeys: string[];
    completedRearmCutoff?: Date | null;
  },
) {
  const idempotencyKeys = [...new Set(input.idempotencyKeys.filter(Boolean))];
  if (idempotencyKeys.length === 0) return null;

  const inFlightStatuses = [...IN_FLIGHT_DEPENDENCY_WAKE_STATUSES];
  const statusFilter = input.completedRearmCutoff
    ? or(
        inArray(agentWakeupRequests.status, inFlightStatuses),
        and(
          eq(agentWakeupRequests.status, "completed"),
          gte(agentWakeupRequests.updatedAt, input.completedRearmCutoff),
        ),
      )
    : inArray(agentWakeupRequests.status, [...IDEMPOTENT_DEPENDENCY_WAKE_STATUSES]);

  return db
    .select({
      id: agentWakeupRequests.id,
      status: agentWakeupRequests.status,
      idempotencyKey: agentWakeupRequests.idempotencyKey,
    })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, input.companyId),
        inArray(agentWakeupRequests.idempotencyKey, idempotencyKeys),
        statusFilter,
      ),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);
}

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function hasUnfinishedBlockers(dbOrTx: Db | DbTransaction, task: { companyId: string; id: string }): Promise<boolean> {
  try {
    return await dbOrTx.transaction(async (read) => (await read
      .select({ blockerId: issueRelations.issueId })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(and(
        eq(issueRelations.companyId, task.companyId),
        eq(issueRelations.relatedIssueId, task.id),
        eq(issueRelations.type, "blocks"),
        ne(issues.status, "done"),
      ))
      .limit(1)).length > 0);
  } catch (err) {
    logger.warn({ err, issueId: task.id }, "failed to read task blockers");
    return false;
  }
}
