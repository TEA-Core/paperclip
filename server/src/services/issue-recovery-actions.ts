import { notifyAttentionRetentionWork } from "./retention-work-notifications.js";
import { notifyIssueGraphRecovery } from "./issue-recovery-notifications.js";
import { notifyNativeRecoveryNotices } from "./native-recovery-notice-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "./unsafe-workspace-export-notifications.js";
import { writeExecutionControl } from "./execution-control-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { and, asc, desc, eq, inArray, isNull, isNotNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns, issueRecoveryActions, issues, nativeRunFinalizations, workspaceOperations } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import type {
  IssueRecoveryAction,
  IssueRecoveryActionKind,
  IssueRecoveryActionOwnerType,
  IssueRecoveryActionOutcome,
  IssueRecoveryActionStatus,
} from "@paperclipai/shared";
import { isTransactionHandle } from "./db-handle.js";
import { isTerminalRecoveryAction } from "./issue-continuation-path.js";
import { REVIEW_PARTICIPANT_LIVE_WINDOW_MS, participantRanSince } from "./recovery/participant-liveness.js";

import { isRecoveryActionBoardParked, recoveryActionNotBoardParked } from "./recovery-carrier-park-state.js";
import { isNativeWorkspaceFinalizationOperationActive } from "./workspace-operations.js";
import { exhaustedSystemRecoveryAction, readSystemRecovery } from "./system-recovery-state.js";

const ACTIVE_RECOVERY_ACTION_STATUSES = ["active", "escalated"] as const satisfies readonly IssueRecoveryActionStatus[];
const MAX_UPSERT_RETRIES = 3;

/**
 * The attempt ceiling the stale-wake sweep applies to recovery actions that
 * carry no explicit `maxAttempts`
 * (`candidate.maxAttempts ?? DEFAULT_RECOVERY_ACTION_MAX_ATTEMPTS`).
 *
 * SUP-14151: also the ceiling a minted/re-minted `attemptCount` is clamped to,
 * so a successor can never be minted past the budget the sweep will hold it to.
 * Exported so the sweep's default ceiling and the upsert clamp share one
 * source of truth instead of drifting apart.
 */
export const DEFAULT_RECOVERY_ACTION_MAX_ATTEMPTS = 5;

/**
 * SUP-24251 (redo of SUP-22273): the stranded-participant recovery kinds whose
 * attempt accounting stands down while the action's owner agent (or, on a
 * board-owned row, the pending participant it was minted for) is live. For
 * these kinds the stale-wake sweep neither burns an attempt nor escalates
 * while that agent ran after `lastAttemptAt`, and a re-mint caps its inherited
 * depth one below the ceiling while that agent ran after the predecessor's
 * last update. A live agent that cannot clear the card is not a wedge; an idle
 * one still walks the action to exhaustion exactly as before.
 */
export const OWNER_LIVE_HOLD_RECOVERY_KINDS: ReadonlySet<string> = new Set<IssueRecoveryActionKind>([
  "stranded_assigned_issue",
  "review_stage_unarmed",
]);

type IssueRecoveryActionRow = typeof issueRecoveryActions.$inferSelect;
type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbOrTransaction = Db | DbTransaction;

function asDatabaseDate(value: string | Date | null) {
  return typeof value === "string" ? new Date(value) : value;
}

function isRecoveryBudgetExhausted(evidence: Record<string, unknown>) {
  const budget = evidence.recoveryBudget;
  return Boolean(
    budget &&
      typeof budget === "object" &&
      !Array.isArray(budget) &&
      (budget as Record<string, unknown>).state === "exhausted",
  );
}

export type UpsertIssueRecoveryActionInput = {
  companyId: string;
  sourceIssueId: string;
  recoveryIssueId?: string | null;
  kind: IssueRecoveryActionKind;
  ownerType?: IssueRecoveryActionOwnerType;
  ownerAgentId?: string | null;
  ownerUserId?: string | null;
  previousOwnerAgentId?: string | null;
  returnOwnerAgentId?: string | null;
  cause: string;
  fingerprint: string;
  evidence?: Record<string, unknown>;
  /** Evidence written only when this upsert creates a new action row. */
  evidenceOnCreate?: Record<string, unknown>;
  nextAction: string;
  wakePolicy?: Record<string, unknown> | null;
  monitorPolicy?: Record<string, unknown> | null;
  maxAttempts?: number | null;
  timeoutAt?: Date | null;
  lastAttemptAt?: Date | null;
  attemptCount?: number;
  // When true, a change of (cause, fingerprint) does not overwrite the active
  // action in place. The service resolves the prior action and inserts a new
  // one. The new failure then gets a distinct recovery identity and a fresh
  // operator notice, and the prior identity stays as a resolved record.
  supersedeOnIdentityChange?: boolean;
  // When true, an existing active action is returned unchanged. A concurrent
  // writer that wins the insert keeps its owner, cause, and evidence.
  createOnly?: boolean;
  // Rollout compatibility for active pre-policy actions. Refresh their
  // evidence/attempt metadata without silently changing the recorded owner or
  // the wake/monitor contract that made that owner authoritative.
  preserveExistingOwner?: boolean;
};

export type ResolveIssueRecoveryActionInput = {
  companyId: string;
  sourceIssueId: string;
  actionId?: string | null;
  kind?: IssueRecoveryActionKind | null;
  cause?: string | null;
  fingerprint?: string | null;
  status: Extract<IssueRecoveryActionStatus, "resolved" | "cancelled">;
  outcome: IssueRecoveryActionOutcome;
  resolutionNote?: string | null;
  evidence?: Record<string, unknown>;
  /**
   * An action the sweep escalated at its attempt ceiling
   * (`escalated` + `outcome: "exhausted"`) is terminal: it may only be
   * cleared by an explicit board/operator resolution. Ordinary callers
   * (source revalidation, sweep folds) must leave this unset so
   * exhaustion cannot be silently erased and re-minted as a fresh
   * post-ceiling action on the next upsert. (SUP-13698)
   */
  boardResolution?: boolean;
  sourceTerminal?: boolean;
};

export const SOURCE_TERMINAL_RESOLUTION = "source_terminal";

/** A spent saved-work recovery is described from its current state. Text saved
 * by an older release could ask a person to inspect the run's environment. */
function readModelNextAction(row: IssueRecoveryActionRow): string {
  const system = readSystemRecovery(row.evidence);
  return system?.state === "exhausted" && row.evidence?.workspaceRecovery
    ? exhaustedSystemRecoveryAction(system, row.evidence) : row.nextAction;
}

function toReadModel(row: IssueRecoveryActionRow): IssueRecoveryAction {
  return {
    id: row.id,
    companyId: row.companyId,
    sourceIssueId: row.sourceIssueId,
    recoveryIssueId: row.recoveryIssueId,
    kind: row.kind as IssueRecoveryAction["kind"],
    status: row.status as IssueRecoveryAction["status"],
    ownerType: row.ownerType as IssueRecoveryAction["ownerType"],
    ownerAgentId: row.ownerAgentId,
    ownerUserId: row.ownerUserId,
    previousOwnerAgentId: row.previousOwnerAgentId,
    returnOwnerAgentId: row.returnOwnerAgentId,
    cause: row.cause,
    fingerprint: row.fingerprint,
    evidence: row.evidence,
    nextAction: readModelNextAction(row),
    wakePolicy: row.wakePolicy,
    monitorPolicy: row.monitorPolicy,
    attemptCount: row.attemptCount,
    maxAttempts: row.maxAttempts,
    timeoutAt: row.timeoutAt,
    lastAttemptAt: row.lastAttemptAt,
    outcome: row.outcome as IssueRecoveryAction["outcome"],
    resolutionNote: row.resolutionNote,
    resolvedAt: row.resolvedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function isUniqueRecoveryActionConflict(error: unknown) {
  const seen = new Set<unknown>();
  let candidate = error;
  // Drizzle wraps the driver error in cause. Only this specific uniqueness
  // conflict can reuse the existing bounded source-scoped upsert retry.
  for (let depth = 0; depth < 8 && candidate && typeof candidate === "object"; depth++) {
    if (seen.has(candidate)) break;
    seen.add(candidate);
    const maybe = candidate as { code?: string; constraint?: string; constraint_name?: string; message?: string; cause?: unknown };
    if (maybe.code === "23505" && (
        maybe.constraint === "issue_recovery_actions_active_source_uq" ||
        maybe.constraint === "issue_recovery_actions_active_fingerprint_uq" ||
        maybe.constraint_name === "issue_recovery_actions_active_source_uq" ||
        maybe.constraint_name === "issue_recovery_actions_active_fingerprint_uq" ||
        typeof maybe.message === "string" && (
          maybe.message.includes("issue_recovery_actions_active_source_uq") ||
          maybe.message.includes("issue_recovery_actions_active_fingerprint_uq")
        )
      )) return true;
    candidate = maybe.cause;
  }
  return false;
}

export function issueRecoveryActionService(db: DbOrTransaction) {
  return createIssueRecoveryActionService(db, false);
}

function createIssueRecoveryActionService(db: DbOrTransaction, issueRowLocked: boolean) {
  const upsertQueues = new Map<string, Promise<void>>();

  async function runExclusiveUpsert<T>(
    input: UpsertIssueRecoveryActionInput,
    task: () => Promise<T>,
  ): Promise<T> {
    const key = `${input.companyId}:${input.sourceIssueId}`;
    const previous = upsertQueues.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.catch(() => undefined).then(() => current);
    upsertQueues.set(key, next);

    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (upsertQueues.get(key) === next) {
        upsertQueues.delete(key);
      }
    }
  }

  // Coordinator retries reuse the original native run. They are not legacy
  // scheduled retries, and workspace export can run while the heartbeat still
  // records its earlier failure. Project their actual activity for every reader.
  async function projectNativeRunActivity(
    companyId: string,
    actions: IssueRecoveryAction[],
    dbOrTx: DbOrTransaction,
  ) {
    const nativeActions = actions.filter((action) => action.wakePolicy?.kind === "resume_native_run");
    for (const action of nativeActions) action.nativeRunActivity = null;
    const runIds = [...new Set(nativeActions.flatMap((action) => {
      const runId = action.wakePolicy?.runId;
      return typeof runId === "string" && isUuidLike(runId) ? [runId] : [];
    }))];
    if (runIds.length === 0) return;
    const activity = await dbOrTx.select({
      runId: heartbeatRuns.id,
      issueId: heartbeatRuns.nativeIssueId,
      status: heartbeatRuns.status,
      finishedAt: heartbeatRuns.finishedAt,
      workspaceOperationId: workspaceOperations.id,
    }).from(heartbeatRuns).leftJoin(workspaceOperations, and(
      eq(workspaceOperations.companyId, heartbeatRuns.companyId),
      eq(workspaceOperations.heartbeatRunId, heartbeatRuns.id),
      eq(workspaceOperations.issueId, heartbeatRuns.nativeIssueId),
      eq(workspaceOperations.phase, "workspace_finalize"),
      eq(workspaceOperations.status, "running"),
      isNull(workspaceOperations.finishedAt),
      sql`${workspaceOperations.metadata}->>'owningService' = 'native_workspace_finalizer'`,
    )).where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.runtimeMode, "native"),
      inArray(heartbeatRuns.id, runIds),
      or(
        and(inArray(heartbeatRuns.status, ["queued", "running"]), isNull(heartbeatRuns.finishedAt)),
        isNotNull(workspaceOperations.id),
      ),
    )).orderBy(desc(workspaceOperations.startedAt));
    const activityByRun = new Map<string, (typeof activity)[number]>();
    for (const row of activity) {
      const liveOperation = row.workspaceOperationId && row.issueId
        && isNativeWorkspaceFinalizationOperationActive({
          operationId: row.workspaceOperationId, companyId, runId: row.runId, issueId: row.issueId,
        });
      const liveHeartbeat = ["queued", "running"].includes(row.status) && row.finishedAt === null;
      if (!liveHeartbeat && !liveOperation) continue;
      const projected = { ...row, workspaceOperationId: liveOperation ? row.workspaceOperationId : null };
      if (!activityByRun.has(row.runId) || (!activityByRun.get(row.runId)?.workspaceOperationId && liveOperation)) {
        activityByRun.set(row.runId, projected);
      }
    }
    for (const action of nativeActions) {
      const row = activityByRun.get(String(action.wakePolicy?.runId).toLowerCase());
      if (!row || row.issueId !== action.sourceIssueId) continue;
      action.nativeRunActivity = {
        runId: row.runId,
        status: row.workspaceOperationId || row.status === "running" ? "running" : "queued",
        workspaceOperationId: row.workspaceOperationId,
      };
    }
  }

  async function getActiveForIssue(
    companyId: string,
    sourceIssueId: string,
    dbOrTx: DbOrTransaction = db,
  ): Promise<IssueRecoveryAction | null> {
    const row = await dbOrTx
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
          inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
        ),
      )
      .orderBy(desc(issueRecoveryActions.updatedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!row) return null;
    const action = toReadModel(row);
    await projectNativeRunActivity(companyId, [action], dbOrTx);
    return action;
  }

  async function getActiveOwnershipForIssue(companyId: string, sourceIssueId: string) {
    const [owner] = await db.select({ ownerType: issueRecoveryActions.ownerType, cause: issueRecoveryActions.cause })
      .from(issueRecoveryActions)
      .where(and(
        eq(issueRecoveryActions.companyId, companyId),
        eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
        inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
      ))
      .orderBy(desc(issueRecoveryActions.updatedAt))
      .limit(1);
    return owner ?? null;
  }

  // ADR-093 D2: `getActiveForIssue` counts BOTH `active` and `escalated` rows
  // because the re-entrancy guard, attempt-ceiling lookups, and the board sweep
  // all need to see an escalated action (it is still "in flight" for those
  // purposes). The continuation-path disjunct, however, asks a different
  // question: "is there a *live* recovery ladder that will actually run?" An
  // action that has exhausted its handoff ceiling and escalated to the board
  // (`status: 'escalated'`, `ownerType: 'board'`, `ownerAgentId: null`) is the
  // opposite of live — the ladder is dead and parked on a human. Filtering on
  // `active` only is what keeps an escalated action from masquerading as a live
  // continuation path (the SUP-14761 defect). This reader is deliberately a
  // second reader, not a narrowing of `ACTIVE_RECOVERY_ACTION_STATUSES`, so the
  // write-path guard and sweep keep seeing escalated rows.
  async function getLiveContinuationForIssue(
    companyId: string,
    sourceIssueId: string,
    dbOrTx: DbOrTransaction = db,
  ): Promise<IssueRecoveryAction | null> {
    const row = await dbOrTx
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
          eq(issueRecoveryActions.status, "active"),
        ),
      )
      .orderBy(desc(issueRecoveryActions.updatedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    return row ? toReadModel(row) : null;
  }

  async function getLatestResolvedForIssue(
    companyId: string,
    sourceIssueId: string,
    kind?: IssueRecoveryActionKind,
  ): Promise<IssueRecoveryAction | null> {
    const predicates = [
      eq(issueRecoveryActions.companyId, companyId),
      eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
      eq(issueRecoveryActions.status, "resolved"),
    ];
    if (kind) predicates.push(eq(issueRecoveryActions.kind, kind));
    const row = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(...predicates))
      .orderBy(desc(issueRecoveryActions.resolvedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    return row ? toReadModel(row) : null;
  }

  async function getLatestForFingerprint(
    companyId: string,
    sourceIssueId: string,
    fingerprint: string,
  ): Promise<IssueRecoveryAction | null> {
    const row = await db
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
          eq(issueRecoveryActions.fingerprint, fingerprint),
        ),
      )
      .orderBy(desc(issueRecoveryActions.updatedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    return row ? toReadModel(row) : null;
  }

  // SUP-15847: `attemptCount` is per-row, so a re-mint that only looked at the
  // most recently updated row could restart at a lower count whenever a newer
  // row for the same fingerprint existed with a small count (the SUP-15825
  // "5, then 1, then 2" reading). `max(attemptCount)` is a high-water mark, not
  // the cumulative total: a board reset mints a low-count successor after a
  // high-count predecessor, so the high-water understates the true cost the
  // fingerprint has already incurred. The cumulative depth is a property of the
  // fingerprint, not of any one row, so read every row in chronological order
  // and fold it.
  //
  // The fold `depth = max(depth + 1, row.attemptCount)`:
  //   - a row whose internal counter exceeds the running total (a carried, not
  //     reset, counter) advances depth to that counter, so a continuation never
  //     double-counts the attempts it already carried;
  //   - a row carrying a smaller counter (a reset successor) contributes one
  //     more attempt, so a reset -> re-park cycle can never restart the depth
  //     below the cost already paid.
  // For a monotonic no-reset history the fold equals the high-water mark, so
  // existing carry-forward and ceiling behavior is unchanged; it only diverges
  // (upward) when reset rows are present.
  async function getFingerprintHistory(
    companyId: string,
    sourceIssueId: string,
    fingerprint: string,
    dbOrTx: DbOrTransaction = db,
  ): Promise<{ latest: IssueRecoveryAction | null; cumulativeDepth: number }> {
    const rows = await dbOrTx
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
          eq(issueRecoveryActions.fingerprint, fingerprint),
        ),
      )
      .orderBy(asc(issueRecoveryActions.createdAt), asc(issueRecoveryActions.id));
    if (rows.length === 0) return { latest: null, cumulativeDepth: 0 };
    // SUP-15847 (round 2): fold only the rows since the most recent board-reset
    // boundary. Rows before it belong to a lineage a board resolution already
    // closed and paid out, so counting them again would blow the fresh attempt
    // budget the board granted on the successor's next re-park.
    let boundaryIndex = -1;
    for (let i = 0; i < rows.length; i++) {
      if (rowHasLineageResetBoundary(rows[i]!)) boundaryIndex = i;
    }
    const foldStart = boundaryIndex >= 0 ? boundaryIndex : 0;
    let cumulativeDepth = 0;
    for (let i = foldStart; i < rows.length; i++) {
      const row = rows[i]!;
      cumulativeDepth = Math.max(cumulativeDepth + 1, row.attemptCount);
    }
    let latest = rows[0]!;
    for (const row of rows) {
      if (row.updatedAt.getTime() > latest.updatedAt.getTime()) latest = row;
    }
    return { latest: toReadModel(latest), cumulativeDepth };
  }

  async function getFingerprintAttemptTotals(
    companyId: string,
    sourceIssueId: string,
  ): Promise<Record<string, number>> {
    const rows = await db
      .select({
        fingerprint: issueRecoveryActions.fingerprint,
        attemptCount: issueRecoveryActions.attemptCount,
        evidence: issueRecoveryActions.evidence,
      })
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
        ),
      )
      .orderBy(asc(issueRecoveryActions.createdAt), asc(issueRecoveryActions.id));
    // SUP-15847: same durable cumulative depth as `getFingerprintHistory`,
    // exposed per fingerprint for the read route. A `max(attemptCount)`
    // projection understates the true cost whenever reset rows exist.
    //
    // Round 3: group the chronologically-ordered rows by fingerprint and fold
    // each group independently. Each fingerprint's board-reset boundary is its
    // own most-recent `lineageReset` row (round 2), so a reset for one
    // fingerprint can never skip rows or seed the depth of another interleaved
    // fingerprint. Keeping the boundary and the running depth scoped to one
    // fingerprint each is what the round-3 review asked for explicitly.
    const byFingerprint = new Map<string, typeof rows>();
    for (const row of rows) {
      const group = byFingerprint.get(row.fingerprint);
      if (group) group.push(row);
      else byFingerprint.set(row.fingerprint, [row]);
    }
    const totals: Record<string, number> = {};
    for (const [fingerprint, groupRows] of byFingerprint) {
      let boundaryIndex = -1;
      for (let i = 0; i < groupRows.length; i++) {
        if (rowHasLineageResetBoundary(groupRows[i]!)) boundaryIndex = i;
      }
      let depth = 0;
      for (let i = boundaryIndex >= 0 ? boundaryIndex : 0; i < groupRows.length; i++) {
        depth = Math.max(depth + 1, groupRows[i]!.attemptCount);
      }
      totals[fingerprint] = depth;
    }
    return totals;
  }

  // SUP-15847: the latest recorded run for the issue, used to decide whether a
  // re-park's `evidence.latestRunId` has actually advanced. Mirrors
  // `recovery.getLatestIssueRun` so the "is there a newer run?" question is
  // answered the same way the reconciler answers it.
  async function getLatestIssueRunId(companyId: string, sourceIssueId: string): Promise<string | null> {
    const row = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${sourceIssueId}`,
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    return row?.id ?? null;
  }

  function readEvidenceRunId(evidence: Record<string, unknown> | null | undefined): string | null {
    const value = evidence?.latestRunId;
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  // SUP-15847: the predecessor is a resolved row and the incoming evidence
  // cites the exact run that row was resolved on. That is a re-park on stale
  // evidence, not a new failure.
  function isStaleReparkEvidence(
    prev: IssueRecoveryAction | null,
    input: UpsertIssueRecoveryActionInput,
  ): boolean {
    if (!prev || prev.status !== "resolved") return false;
    const priorRunId = readEvidenceRunId(prev.evidence);
    const incomingRunId = readEvidenceRunId(input.evidence);
    return priorRunId != null && incomingRunId != null && priorRunId === incomingRunId;
  }

  // SUP-15847 (round 2): a board reset — an exhausted predecessor explicitly
  // resolved and re-minted at attempt 1 — closes the attempt lineage that
  // precedes it. The fresh successor starts an independent attempt budget. This
  // marker is stamped on the boundary row at mint time so the cumulative-depth
  // fold (below) stops counting at the most recent reset instead of resurrecting
  // the old exhausted history on the next re-park, which is what re-escalated
  // a fresh board-reset budget on its very next stale re-park.
  const LINEAGE_RESET_EVIDENCE_KEY = "lineageReset" as const;

  function rowHasLineageResetBoundary(row: { evidence: unknown }): boolean {
    const marker = (row.evidence as Record<string, unknown> | null)?.[LINEAGE_RESET_EVIDENCE_KEY];
    return Boolean(marker && typeof marker === "object" && !Array.isArray(marker));
  }

  // A fresh-budget successor keeps its boundary across in-place evidence
  // rewrites (sweep bumps, reconciler re-upserts): if the incoming evidence does
  // not already carry the marker and the existing row does, carry it forward so
  // the fold still starts at this row.
  function carryLineageResetBoundary(
    existingEvidence: Record<string, unknown> | undefined,
    nextEvidence: Record<string, unknown> | undefined,
  ): Record<string, unknown> {
    const base: Record<string, unknown> = nextEvidence ?? {};
    if (base[LINEAGE_RESET_EVIDENCE_KEY]) return base;
    const inherited = existingEvidence?.[LINEAGE_RESET_EVIDENCE_KEY];
    if (inherited && typeof inherited === "object" && !Array.isArray(inherited)) {
      return { ...base, [LINEAGE_RESET_EVIDENCE_KEY]: inherited };
    }
    return base;
  }

  async function listActiveForIssues(companyId: string, sourceIssueIds: string[]) {
    if (sourceIssueIds.length === 0) return new Map<string, IssueRecoveryAction>();
    const rows = await db
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          inArray(issueRecoveryActions.sourceIssueId, [...new Set(sourceIssueIds)]),
          inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
        ),
      )
      .orderBy(desc(issueRecoveryActions.updatedAt));
    const result = new Map<string, IssueRecoveryAction>();
    for (const row of rows) {
      if (!result.has(row.sourceIssueId)) result.set(row.sourceIssueId, toReadModel(row));
    }
    await projectNativeRunActivity(companyId, [...result.values()], db);
    return result;
  }

  async function listAllForIssue(companyId: string, sourceIssueId: string): Promise<IssueRecoveryAction[]> {
    const rows = await db
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, sourceIssueId),
        ),
      )
      .orderBy(desc(issueRecoveryActions.updatedAt));
    return rows.map(toReadModel);
  }

  async function retryUpsertSourceScoped(
    input: UpsertIssueRecoveryActionInput,
    retryCount: number,
    error?: unknown,
  ): Promise<IssueRecoveryAction> {
    if (issueRowLocked && error) throw error; // Retry only after the surrounding transaction rolls back.
    if (retryCount >= MAX_UPSERT_RETRIES) {
      if (error) throw error;
      throw new Error(
        `Failed to upsert active recovery action for issue ${input.sourceIssueId} after ${MAX_UPSERT_RETRIES} retries`,
      );
    }
    return upsertSourceScopedUnlocked(input, retryCount + 1);
  }

  function buildInsertValues(
    input: UpsertIssueRecoveryActionInput,
    ownerType: IssueRecoveryActionOwnerType,
    now: Date,
    // SUP-13698/SUP-14151: the fresh-mint path carries (and clamps) the
    // predecessor's attempt budget forward. Defaulting to `input.attemptCount`
    // here would reset every re-mint to 1, so the sweep ceiling is never
    // reachable and an exhausted action is re-escalated forever.
    attemptCountOverride?: number,
    // SUP-15847: extra evidence merged last, used to type a below-ceiling stale
    // re-park distinctly (`staleRepark`) without changing any other caller.
    evidenceExtra?: Record<string, unknown>,
  ) {
    return {
      companyId: input.companyId,
      sourceIssueId: input.sourceIssueId,
      recoveryIssueId: input.recoveryIssueId ?? null,
      kind: input.kind,
      status: "active" as const,
      ownerType,
      ownerAgentId: input.ownerAgentId ?? null,
      ownerUserId: input.ownerUserId ?? null,
      previousOwnerAgentId: input.previousOwnerAgentId ?? null,
      returnOwnerAgentId: input.returnOwnerAgentId ?? null,
      cause: input.cause,
      fingerprint: input.fingerprint,
      evidence: {
        ...(input.evidence ?? {}),
        ...(input.evidenceOnCreate ?? {}),
        ...(evidenceExtra ?? {}),
      },
      nextAction: input.nextAction,
      wakePolicy: input.wakePolicy ?? null,
      monitorPolicy: input.monitorPolicy ?? null,
      attemptCount: attemptCountOverride ?? input.attemptCount ?? 1,
      maxAttempts: input.maxAttempts ?? null,
      timeoutAt: input.timeoutAt ?? null,
      lastAttemptAt: input.lastAttemptAt ?? now,
    };
  }

  // Resolve the prior active action, then insert a new one in one transaction.
  // The prior identity stays as a cancelled record and the new failure gets a
  // fresh action row with its own id. The partial unique index on the active
  // status stays satisfied because only the new row is active at commit.
  async function supersedePriorAndInsert(
    input: UpsertIssueRecoveryActionInput,
    priorActionId: string,
    ownerType: IssueRecoveryActionOwnerType,
    now: Date,
    retryCount: number,
  ): Promise<IssueRecoveryAction> {
    try {
      const created = await db.transaction(async (tx) => {
        await notifyAttentionRetentionWork(tx, { companyId: input.companyId });
        await notifyIssueGraphRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
        await notifyNativeRecoveryNotices(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionDisposition);
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionContinuation);
        await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
        const [superseded] = await tx
          .update(issueRecoveryActions)
          .set({
            status: "cancelled",
            outcome: "cancelled",
            resolutionNote: "A new failure with a different identity superseded this recovery action.",
            resolvedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(issueRecoveryActions.id, priorActionId),
              inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
            ),
          )
          .returning();
        // Another writer resolved the prior action first. Abort and retry the
        // whole upsert so the retry reads the current active state.
        if (!superseded) return null;
        const [row] = await tx
          .insert(issueRecoveryActions)
          .values(buildInsertValues(input, ownerType, now))
          .returning();
        return row ?? null;
      });
      if (!created) return retryUpsertSourceScoped(input, retryCount);
      return toReadModel(created);
    } catch (error) {
      if (!isUniqueRecoveryActionConflict(error)) throw error;
      return retryUpsertSourceScoped(input, retryCount, error);
    }
  }

  async function upsertSourceScopedUnlocked(
    input: UpsertIssueRecoveryActionInput,
    retryCount = 0,
  ): Promise<IssueRecoveryAction> {
    const existing = await getActiveForIssue(input.companyId, input.sourceIssueId);
    const now = new Date();
    const recoveryWorkScope = { companyId: input.companyId, issueId: input.sourceIssueId };
    if (existing && input.createOnly) return existing;
    if (!existing) {
      const [source] = await db.select({ status: issues.status }).from(issues)
        .where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.sourceIssueId))).limit(1);
      if (source && (source.status === "done" || source.status === "cancelled")) {
        const [settled] = await db.select().from(issueRecoveryActions).where(and(
          eq(issueRecoveryActions.companyId, input.companyId),
          eq(issueRecoveryActions.sourceIssueId, input.sourceIssueId),
          eq(issueRecoveryActions.status, "resolved"),
          eq(issueRecoveryActions.cause, input.cause),
          eq(issueRecoveryActions.fingerprint, input.fingerprint),
          eq(issueRecoveryActions.resolutionNote, SOURCE_TERMINAL_RESOLUTION),
        )).limit(1);
        if (settled) return toReadModel(settled);
      }
    }
    const ownerType = input.ownerType ?? (input.ownerAgentId ? "agent" : "board");
    if (existing) {
      if (await isRecoveryActionBoardParked(db, input.companyId, existing.id)) return existing;
      // A distinct failure identity must not overwrite the active action of a
      // prior identity. Resolve the prior action and insert a new one, so the
      // operator gets a new notice for the new failure.
      if (
        input.supersedeOnIdentityChange &&
        (existing.cause !== input.cause || existing.fingerprint !== input.fingerprint)
      ) {
        return supersedePriorAndInsert(input, existing.id, ownerType, now, retryCount);
      }
      // An action the sweep already escalated at its attempt ceiling
      // (`escalated` + `outcome: "exhausted"`) is terminal until a board
      // resolution or a genuinely new action supersedes it. Returning it as-is
      // refuses to resurrect it to `active`, bump `attemptCount` past the
      // ceiling, or erase its exhaustion record — which is what re-triggered the
      // per-sweep exhaustion comment forever.
      if (isTerminalRecoveryAction(existing)) {
        return existing;
      }
      // `maxAttempts` is an execution budget, not display metadata. Once the
      // same recovery identity consumes it, retain one inspectable board-owned
      // action but remove every automatic wake/monitor path. Repeated sweep or
      // finalizer writes then become idempotent instead of silently advancing
      // beyond the advertised cap. A distinct identity can still supersede the
      // exhausted action through the branch above.
      if (isRecoveryBudgetExhausted(existing.evidence ?? {})) {
        // Older sweeps replaced this operator-only hold with instructions to
        // start another run. Restore the exact copyback recovery instructions
        // without reopening its budget or erasing a recorded stop confirmation.
        if (existing.cause === "native_workspace_finalization_owner_unverified"
          && input.cause === existing.cause && input.fingerprint === existing.fingerprint
          && !existing.evidence?.workspaceOwnerStop && existing.nextAction !== input.nextAction) {
          const [updated] = await writeExecutionControl(db, [DELIVERY_QUEUES.executionDisposition, DELIVERY_QUEUES.executionContinuation], async tx => {
            const [monitored] = await tx.select({ id: issues.id }).from(issues).where(and(
              eq(issues.companyId, input.companyId),
              eq(issues.id, input.sourceIssueId),
              isNotNull(issues.monitorNextCheckAt),
            )).limit(1);
            if (monitored) await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
            return tx.update(issueRecoveryActions).set({ nextAction: input.nextAction, updatedAt: now })
              .where(and(eq(issueRecoveryActions.id, existing.id),
                inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
                sql`${issueRecoveryActions.evidence}->'workspaceOwnerStop' is null`)).returning();
          }, { companyId: input.companyId, issueId: input.sourceIssueId });
          if (updated) return toReadModel(updated);
        }
        return existing;
      }
      const nextAttemptCount =
        input.attemptCount ?? existing.attemptCount + 1;
      const effectiveMaxAttempts = input.preserveExistingOwner
        ? existing.maxAttempts
        : input.maxAttempts === undefined
          ? existing.maxAttempts
          : input.maxAttempts;
      // Upstream escalates in place once the budget is consumed. SUP-14151 requires
      // that a re-upsert which asserts NO budget of its own must never bump an active
      // row past the ceiling nor escalate it — the sweep owns that transition. So the
      // in-place escalation fires only when this call actually carries `maxAttempts`.
      if (
        input.maxAttempts !== undefined &&
        effectiveMaxAttempts !== null &&
        nextAttemptCount >= effectiveMaxAttempts
      ) {
        const attemptsUsed = Math.max(
          existing.attemptCount,
          Math.min(nextAttemptCount, effectiveMaxAttempts),
        );
        const [exhausted] = await writeExecutionControl(db, [DELIVERY_QUEUES.executionDisposition, DELIVERY_QUEUES.executionContinuation], async tx => {
          await notifyIssueGraphRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
          await notifyNativeRecoveryNotices(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
          if ((!input.preserveExistingOwner && existing.cause !== input.cause)
            || (input.evidence?.runId !== undefined && input.evidence.runId !== existing.evidence?.runId)) {
            await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
          }
          return tx
            .update(issueRecoveryActions)
            .set({
              status: "escalated",
              ownerType: existing.ownerType === "system" || input.ownerType === "system" ? "system" : "board",
              ownerAgentId: null,
              ownerUserId: null,
              previousOwnerAgentId:
                existing.ownerAgentId ?? existing.previousOwnerAgentId,
              returnOwnerAgentId:
                input.returnOwnerAgentId ??
                existing.returnOwnerAgentId ??
                existing.ownerAgentId,
              evidence: {
                ...(existing.evidence ?? {}),
                ...(input.evidence ?? {}),
                recoveryBudget: {
                  state: "exhausted",
                  attemptsUsed,
                  maxAttempts: effectiveMaxAttempts,
                  exhaustedAt: now.toISOString(),
                  cause: existing.cause,
                  fingerprint: existing.fingerprint,
                },
              },
              nextAction: existing.cause === "native_workspace_finalization_owner_unverified"
                ? input.nextAction
                : `Automatic recovery exhausted after ${attemptsUsed}/${effectiveMaxAttempts} attempts. ` +
                "Review the infrastructure failure and explicitly choose a replacement run or provider configuration.",
              wakePolicy: null,
              monitorPolicy: null,
              attemptCount: attemptsUsed,
              maxAttempts: effectiveMaxAttempts,
              timeoutAt: null,
              lastAttemptAt: input.lastAttemptAt ?? now,
              outcome: "escalated",
              resolutionNote: null,
              resolvedAt: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(issueRecoveryActions.id, existing.id),
                inArray(issueRecoveryActions.status, [
                  ...ACTIVE_RECOVERY_ACTION_STATUSES,
                ]),
              ),
            )
            .returning();
        }, { companyId: input.companyId, issueId: input.sourceIssueId });
        if (!exhausted) {
          return retryUpsertSourceScoped(input, retryCount);
        }
        return toReadModel(exhausted);
      }
      const [updated] = await writeExecutionControl(db, [DELIVERY_QUEUES.executionDisposition, DELIVERY_QUEUES.executionContinuation], async tx => {
        await notifyIssueGraphRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
        await notifyNativeRecoveryNotices(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
        if ((!input.preserveExistingOwner && existing.cause !== input.cause)
          || (input.evidence?.runId !== undefined && input.evidence.runId !== existing.evidence?.runId)) {
          await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
        }
        return tx
          .update(issueRecoveryActions)
          .set({
            recoveryIssueId: input.preserveExistingOwner
              ? existing.recoveryIssueId
              : input.recoveryIssueId ?? null,
            kind: input.preserveExistingOwner ? existing.kind : input.kind,
            status: input.preserveExistingOwner ? existing.status : "active",
            ownerType: input.preserveExistingOwner ? existing.ownerType : ownerType,
            ownerAgentId: input.preserveExistingOwner
              ? existing.ownerAgentId
              : input.ownerAgentId ?? null,
            ownerUserId: input.preserveExistingOwner
              ? existing.ownerUserId
              : input.ownerUserId ?? null,
            previousOwnerAgentId: input.preserveExistingOwner
              ? existing.previousOwnerAgentId
              : input.previousOwnerAgentId ?? existing.previousOwnerAgentId,
            returnOwnerAgentId: input.preserveExistingOwner
              ? existing.returnOwnerAgentId
              : input.returnOwnerAgentId ?? existing.returnOwnerAgentId,
            cause: input.preserveExistingOwner ? existing.cause : input.cause,
            fingerprint: input.preserveExistingOwner ? existing.fingerprint : input.fingerprint,
            evidence: input.preserveExistingOwner
              ? carryLineageResetBoundary(
                  existing.evidence,
                  {
                    ...(existing.evidence ?? {}),
                    ...(input.evidence ?? {}),
                  },
                )
              : carryLineageResetBoundary(
                  existing.evidence,
                  input.evidence ?? existing.evidence,
                ),
            nextAction: input.preserveExistingOwner ? existing.nextAction : input.nextAction,
            wakePolicy: input.preserveExistingOwner
              ? existing.wakePolicy
              : input.wakePolicy ?? null,
            monitorPolicy: input.preserveExistingOwner
              ? existing.monitorPolicy
              : input.monitorPolicy ?? null,
            // SUP-14151: never bump past the effective ceiling -- the sweep holds this
            // row to `maxAttempts ?? DEFAULT_RECOVERY_ACTION_MAX_ATTEMPTS`, so a
            // post-ceiling count would escalate on the very next pass.
            attemptCount: input.attemptCount ?? Math.min(
              existing.attemptCount + 1,
              input.maxAttempts ?? existing.maxAttempts ?? DEFAULT_RECOVERY_ACTION_MAX_ATTEMPTS,
            ),
            maxAttempts: input.preserveExistingOwner
              ? existing.maxAttempts
              : input.maxAttempts === undefined
                ? existing.maxAttempts
                : input.maxAttempts,
            timeoutAt: input.preserveExistingOwner
              ? asDatabaseDate(existing.timeoutAt)
              : input.timeoutAt ?? null,
            lastAttemptAt: input.preserveExistingOwner
              ? asDatabaseDate(existing.lastAttemptAt)
              : input.lastAttemptAt ?? now,
            outcome: input.preserveExistingOwner ? existing.outcome : null,
            resolutionNote: input.preserveExistingOwner ? existing.resolutionNote : null,
            resolvedAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(issueRecoveryActions.id, existing.id),
              inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
            ),
          )
          .returning();
      }, { companyId: input.companyId, issueId: input.sourceIssueId });
      if (!updated) {
        return retryUpsertSourceScoped(input, retryCount);
      }
      return toReadModel(updated!);
    }

    try {
      const { latest: prev, cumulativeDepth } = await getFingerprintHistory(
        input.companyId,
        input.sourceIssueId,
        input.fingerprint,
      );
      // SUP-13698: when the latest action for this fingerprint already consumed
      // its full sweep budget (attemptCount >= maxAttempts, stamped by the
      // escalation), start a fresh attempt budget instead of carrying the
      // post-ceiling count forward. Carrying it would mint a new action
      // already past its ceiling, which the next sweep re-escalates and
      // re-comments on immediately. This is the deliberate board-resolution
      // reset, so it must keep winning over the cumulative depth.
      const predecessorBudgetExhausted =
        prev != null && prev.maxAttempts != null && prev.attemptCount >= prev.maxAttempts;
      const effectiveMaxAttempts = input.maxAttempts ?? DEFAULT_RECOVERY_ACTION_MAX_ATTEMPTS;
      // SUP-15847: a re-park whose evidence has not advanced past the row that
      // was just resolved is a stale re-park -- it is driven by an unchanged
      // `latestRunId`, not a new failure.
      const staleRepark = isStaleReparkEvidence(prev, input);
      // SUP-17408: the run-agnostic mirror of the stale-repark ceiling. The
      // detectors for these causes emit evidence with no `latestRunId` on either
      // side of the lineage, so `staleRepark` is always false for them and the
      // exhausted-mint below (gated on `staleRepark`) could never arm: the
      // successor re-mints at the clamped ceiling every sweep tick forever. For
      // a run-agnostic cause the cumulative depth is the only signal, so the
      // ceiling must stop depending on run-id evidence. `staleRepark` remains
      // the run-keyed *fast path*; it is no longer a precondition.
      //
      // A re-park whose predecessor is a *real, consumed budget* (a non-null
      // `maxAttempts` at or past the ceiling — the terminal sentinel this
      // ceiling itself mints, or a caller-supplied budget) is the deliberate
      // board/budget reset, not a run-agnostic re-mint: it must mint a fresh
      // attempt-1 active row, not another terminal. The production loop's
      // predecessors always carry `maxAttempts: null` (buildInsertValues), so
      // `predecessorBudgetExhausted` is false there and the ceiling still arms.
      const runAgnosticRepark =
        !predecessorBudgetExhausted &&
        !staleRepark &&
        prev != null &&
        (prev.status === "resolved" || prev.status === "escalated") &&
        prev.attemptCount >= effectiveMaxAttempts &&
        readEvidenceRunId(input.evidence) == null;
      // SUP-15847: carry the fingerprint's durable cumulative depth forward,
      // not the high-water `max(attemptCount)`. A resolve -> re-park cycle
      // previously read a low per-row count (or the high-water of a reset
      // predecessor) and restarted the ladder, defeating the ceiling.
      // SUP-17408: a run-agnostic re-mint at the ceiling must NOT fire the
      // predecessor-budget reset; that carve-out is encoded in `runAgnosticRepark`
      // (its `!predecessorBudgetExhausted` guard), so `carriedAttemptCount` stays
      // at cumulative depth and the gate below can fire. A real budget reset
      // (`predecessorBudgetExhausted` true) keeps `runAgnosticRepark` false and
      // still wins — the SUP-13698 reset to attempt 1.
      const effectivePredecessorExhausted = predecessorBudgetExhausted && !runAgnosticRepark;
      // SUP-24251 (redo of SUP-22273): for a stranded-participant kind whose
      // owner (or, on a board-owned mint, the pending participant) ran after
      // the predecessor's last update, the agent is live, not wedged. Cap the
      // inherited depth one below the ceiling so the successor is neither born
      // at the ceiling for the next sweep to escalate nor minted terminal by the
      // run-agnostic gate below. An explicit `attemptCount` and a board budget
      // reset stay authoritative; an owner idle since the predecessor keeps the
      // uncapped carry-forward. The successor's own agents come before the
      // predecessor's: a board-owned mint for a pending participant names that
      // participant in `previousOwnerAgentId`, and the predecessor's former
      // owner is not the agent the successor waits on.
      const liveOwnerAgentId =
        input.ownerAgentId ?? input.previousOwnerAgentId ?? prev?.ownerAgentId ?? prev?.previousOwnerAgentId ?? null;
      const ownerLiveDepthCap =
        input.attemptCount === undefined &&
        !effectivePredecessorExhausted &&
        prev != null &&
        liveOwnerAgentId != null &&
        OWNER_LIVE_HOLD_RECOVERY_KINDS.has(input.kind) &&
        (await participantRanSince(
          db,
          input.companyId,
          liveOwnerAgentId,
          new Date(prev.updatedAt).getTime(),
          REVIEW_PARTICIPANT_LIVE_WINDOW_MS,
        ));
      const carriedAttemptCount = effectivePredecessorExhausted
        ? 1
        : ownerLiveDepthCap
          ? Math.min(cumulativeDepth + 1, Math.max(1, effectiveMaxAttempts - 1))
          : cumulativeDepth + 1;
      // SUP-14151: clamp the carried count to the effective ceiling. The
      // predecessor-budget reset above only fires when the predecessor carries
      // a non-null maxAttempts; where it was null the count carried forward
      // unbounded and the successor was minted already past a ceiling it later
      // acquired (the `attemptCount 18 > maxAttempts 5` reading from SUP-14139).
      // An explicit `attemptCount` is authoritative: the bounded disposition
      // repair is the one caller that supplies it, and it has already resolved
      // the true count for this fingerprint (run stamp, persisted action, or
      // legacy park history). Every carry-forward caller above passes none, so
      // the SUP-13698/SUP-14151 clamp still governs each of them.
      const nextAttemptCount = input.attemptCount ??
        (effectivePredecessorExhausted ? 1 : Math.min(carriedAttemptCount, effectiveMaxAttempts));
      const staleReparkEvidence = staleRepark
        ? { staleRepark: { detected: true, latestRunId: readEvidenceRunId(input.evidence) } }
        : undefined;
      // SUP-15847 (round 2): a board reset mints a fresh attempt-1 successor
      // after an exhausted predecessor was explicitly resolved. Stamp the
      // boundary on that row so the durable-depth fold and the read projection
      // stop counting the closed lineage it just replaced. Only the reset path
      // itself stamps it — a caller that supplies an explicit `attemptCount` is
      // setting the authoritative count and is not starting a fresh lineage.
      const resetRemint = effectivePredecessorExhausted && input.attemptCount === undefined;
      const insertEvidenceExtra: Record<string, unknown> = {
        ...(staleReparkEvidence ?? {}),
        ...(resetRemint
          ? { [LINEAGE_RESET_EVIDENCE_KEY]: { inheritedDepthBefore: cumulativeDepth } }
          : {}),
      };
      // Once the fingerprint has consumed its cumulative budget, mint the
      // successor directly as the board-facing exhausted action instead of an
      // active row the sweep would only re-escalate on the next pass.
      if (
        input.attemptCount === undefined &&
        !effectivePredecessorExhausted &&
        carriedAttemptCount > effectiveMaxAttempts &&
        (staleRepark || runAgnosticRepark)
      ) {
        if (staleRepark) {
          // Run-keyed fast path (SUP-15847): only suppress when the cited run
          // really is the issue's latest run, so a genuinely newer failure still
          // gets a normal active action.
          const staleRunId = readEvidenceRunId(prev!.evidence)!;
          const latestIssueRunId = await getLatestIssueRunId(input.companyId, input.sourceIssueId);
          // Only suppress when the cited run really is the issue's latest run.
          if (latestIssueRunId != null && latestIssueRunId === staleRunId) {
            const [escalated] = await writeExecutionControl(db, [DELIVERY_QUEUES.executionDisposition, DELIVERY_QUEUES.executionContinuation], async tx => {
              await notifyIssueGraphRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
              await notifyNativeRecoveryNotices(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
              await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
              return tx
              .insert(issueRecoveryActions)
              .values({
                ...buildInsertValues(input, "board", now, effectiveMaxAttempts),
                status: "escalated" as const,
                ownerType: "board" as const,
                ownerAgentId: null,
                ownerUserId: null,
                previousOwnerAgentId: prev!.ownerAgentId ?? input.previousOwnerAgentId ?? null,
                returnOwnerAgentId: prev!.ownerAgentId ?? input.returnOwnerAgentId ?? null,
                evidence: {
                  ...(input.evidence ?? {}),
                  recoveryBudget: {
                    state: "exhausted",
                    attemptsUsed: effectiveMaxAttempts,
                    maxAttempts: effectiveMaxAttempts,
                    exhaustedAt: now.toISOString(),
                    cause: input.cause,
                    fingerprint: input.fingerprint,
                    suppressedStaleRepark: true,
                  },
                },
                nextAction:
                  `Automatic recovery exhausted after ${effectiveMaxAttempts}/${effectiveMaxAttempts} attempts on an unchanged run ` +
                  `(${staleRunId}). Dispatch a new run or choose a replacement configuration; the same stale evidence will not re-park.`,
                wakePolicy: null,
                monitorPolicy: null,
                attemptCount: effectiveMaxAttempts,
                maxAttempts: effectiveMaxAttempts,
                // DB-level terminal sentinel (`escalated` + `outcome: "exhausted"`),
                // matching the sweep. Ordinary callers cannot clear it without a
                // board resolution, so the stale loop cannot restart.
                outcome: "exhausted",
                resolutionNote: null,
                resolvedAt: null,
              })
              .returning();
            }, recoveryWorkScope);
            return toReadModel(escalated!);
          }
        } else {
          // Run-agnostic ceiling (SUP-17408): there is no run id to cross-check
          // against the issue's latest run, so the cumulative depth alone is the
          // signal. Mint the same terminal board-facing shape, just without the
          // stale-run citation.
          const [escalated] = await writeExecutionControl(db, [DELIVERY_QUEUES.executionDisposition, DELIVERY_QUEUES.executionContinuation], async tx => {
            await notifyIssueGraphRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
            await notifyNativeRecoveryNotices(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
            await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
            return tx
            .insert(issueRecoveryActions)
            .values({
              ...buildInsertValues(input, "board", now, effectiveMaxAttempts),
              status: "escalated" as const,
              ownerType: "board" as const,
              ownerAgentId: null,
              ownerUserId: null,
              previousOwnerAgentId: prev!.ownerAgentId ?? input.previousOwnerAgentId ?? null,
              returnOwnerAgentId: prev!.ownerAgentId ?? input.returnOwnerAgentId ?? null,
              evidence: {
                ...(input.evidence ?? {}),
                recoveryBudget: {
                  state: "exhausted",
                  attemptsUsed: effectiveMaxAttempts,
                  maxAttempts: effectiveMaxAttempts,
                  exhaustedAt: now.toISOString(),
                  cause: input.cause,
                  fingerprint: input.fingerprint,
                  runAgnosticCeiling: true,
                },
              },
              nextAction:
                `Automatic recovery exhausted after ${effectiveMaxAttempts}/${effectiveMaxAttempts} attempts. ` +
                "This cause reports no run identity, so the ceiling is enforced on cumulative depth. " +
                "Dispatch a new run or choose a replacement configuration; the same evidence will not re-park.",
              wakePolicy: null,
              monitorPolicy: null,
              attemptCount: effectiveMaxAttempts,
              maxAttempts: effectiveMaxAttempts,
              // DB-level terminal sentinel (`escalated` + `outcome: "exhausted"`),
              // matching the sweep. Ordinary callers cannot clear it without a
              // board resolution, so the loop cannot restart.
              outcome: "exhausted",
              resolutionNote: null,
              resolvedAt: null,
            })
            .returning();
          }, recoveryWorkScope);
          return toReadModel(escalated!);
        }
      }
      const [created] = await writeExecutionControl(db, [DELIVERY_QUEUES.executionDisposition, DELIVERY_QUEUES.executionContinuation], async tx => {
        await notifyIssueGraphRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
        await notifyNativeRecoveryNotices(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
        await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
        return tx
        .insert(issueRecoveryActions)
        .values(buildInsertValues(
          // A capped successor's wake clock starts at the predecessor's last
          // update, so the stale-wake sweep's live-owner hold sees the same
          // owner run that justified the cap instead of burning the reserved
          // attempt on its first pass. This overrides the caller's
          // `lastAttemptAt`: the escalation path stamps the mint time there,
          // which is after that run, so a lost initial wake would otherwise
          // let the sweep burn the reserved attempt and escalate.
          ownerLiveDepthCap
            ? { ...input, lastAttemptAt: asDatabaseDate(prev.updatedAt) }
            : input,
          ownerType,
          now,
          nextAttemptCount,
          insertEvidenceExtra,
        ))
        .returning();
      }, recoveryWorkScope);
      return toReadModel(created!);
    } catch (error) {
      if (!isUniqueRecoveryActionConflict(error)) throw error;
      return retryUpsertSourceScoped(input, retryCount, error);
    }
  }

  async function upsertSourceScoped(
    input: UpsertIssueRecoveryActionInput,
  ): Promise<IssueRecoveryAction> {
    if (issueRowLocked) return upsertSourceScopedUnlocked(input);
    return runExclusiveUpsert(input, async () => {
      let retryCount = 0;
      while (true) {
        try {
          return await db.transaction(async (tx) => {
            // Serialize action creation with restore-participant's issue-row lock.
            const [source] = await tx.select({ id: issues.id }).from(issues)
              .where(and(eq(issues.id, input.sourceIssueId), eq(issues.companyId, input.companyId)))
              .for("update");
            if (!source) throw new Error("Recovery action source issue does not exist");
            return createIssueRecoveryActionService(tx as unknown as Db, true).upsertSourceScoped(input);
          });
        } catch (error) {
          if (!isUniqueRecoveryActionConflict(error) || ++retryCount >= MAX_UPSERT_RETRIES) throw error;
        }
      }
    });
  }

  async function resolveActiveForIssue(
    input: ResolveIssueRecoveryActionInput,
    dbOrTx: DbOrTransaction = db,
  ): Promise<IssueRecoveryAction | null> {
    if (!issueRowLocked && !isTransactionHandle(dbOrTx)) {
      return db.transaction(async tx => {
        const [source] = await tx.select({ id: issues.id }).from(issues).where(and(
          eq(issues.id, input.sourceIssueId), eq(issues.companyId, input.companyId),
        )).for("update");
        if (!source) return null;
        const runner = tx as unknown as Db; // The source lock also serializes board park admission.
        return createIssueRecoveryActionService(runner, true).resolveActiveForIssue(input);
      });
    }
    if (!issueRowLocked) {
      // Explicit transaction callers must retain the same source lock through
      // resolution; a statement snapshot taken before park commit is not enough.
      await dbOrTx.select({ id: issues.id }).from(issues).where(and(
        eq(issues.id, input.sourceIssueId), eq(issues.companyId, input.companyId),
      )).for("update");
    }
    const now = new Date();
    const predicates = [
      eq(issueRecoveryActions.companyId, input.companyId),
      eq(issueRecoveryActions.sourceIssueId, input.sourceIssueId),
      inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_ACTION_STATUSES]),
    ];
    if (input.actionId) {
      predicates.push(eq(issueRecoveryActions.id, input.actionId));
    }
    if (input.kind) {
      predicates.push(eq(issueRecoveryActions.kind, input.kind));
    }
    if (input.cause) {
      predicates.push(eq(issueRecoveryActions.cause, input.cause));
    }
    if (input.fingerprint) {
      predicates.push(eq(issueRecoveryActions.fingerprint, input.fingerprint));
    }
    predicates.push(recoveryActionNotBoardParked(input.companyId, sql`${issueRecoveryActions.id}`));
    if (!input.boardResolution) {
      // SUP-13698: a sweep-escalated action that exhausted its attempt ceiling
      // (`escalated` + `outcome: "exhausted"`) is terminal until an explicit
      // board resolution. Ordinary callers must not erase it: clearing it
      // re-mints a new action carrying a post-ceiling attemptCount, which the
      // next sweep re-escalates and re-comments on, forever.
      predicates.push(
        or(
          ne(issueRecoveryActions.status, "escalated"),
          ne(issueRecoveryActions.outcome, "exhausted"),
          isNull(issueRecoveryActions.outcome),
        )!,
      );
    }

    const [candidate] = await dbOrTx.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
      .where(and(...predicates)).limit(1);
    if (!candidate) return null;

    const releaseWaiter = async (tx: DbOrTransaction) => {
      const [waiter] = await tx.select({ id: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
        .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, nativeRunFinalizations.runId)).where(and(
          eq(nativeRunFinalizations.companyId, input.companyId), eq(nativeRunFinalizations.issueId, input.sourceIssueId),
          eq(nativeRunFinalizations.phase, "observed"), isNull(nativeRunFinalizations.resultId),
          isNotNull(nativeRunFinalizations.leaseOwner), inArray(heartbeatRuns.status, ["failed", "timed_out", "interrupted"]),
        )).limit(1);
      if (waiter) await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionFinalization);
    };

    const releaseParkedMonitor = async (tx: DbOrTransaction) => {
      const [monitored] = await tx.select({ id: issues.id }).from(issues).where(and(
        eq(issues.companyId, input.companyId),
        eq(issues.id, input.sourceIssueId),
        isNotNull(issues.monitorNextCheckAt),
      )).limit(1);
      if (monitored) await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
    };

    if (input.sourceTerminal) {
      const [settled] = await dbOrTx.transaction(async tx => {
        await releaseWaiter(tx as unknown as DbOrTransaction);
        await notifyNativeRecoveryNotices(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
        await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
        return tx.update(issueRecoveryActions)
          .set({ status: input.status, outcome: input.outcome, resolutionNote: input.resolutionNote ?? null, resolvedAt: now, updatedAt: now })
          .where(and(...predicates, sql`exists (select 1 from ${issues} where ${issues.id} = ${issueRecoveryActions.sourceIssueId}
            and ${issues.companyId} = ${issueRecoveryActions.companyId} and ${issues.status} in ('done', 'cancelled'))`))
          .returning();
      });
      return settled ? toReadModel(settled) : null;
    }

    const [updated] = await writeExecutionControl(dbOrTx, [DELIVERY_QUEUES.executionDisposition, DELIVERY_QUEUES.executionContinuation], async tx => {
      const pending = await tx.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
        .where(and(...predicates)).limit(1);
      if (!pending.length) return [];
      // Resolving another attention releases this issue's preserved Native
      // waiter to one normal inspection. No recurring monitor or new turn.
      await releaseWaiter(tx as unknown as DbOrTransaction);
      await releaseParkedMonitor(tx as unknown as DbOrTransaction);
      await notifyIssueGraphRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
      await notifyNativeRecoveryNotices(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
      await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: input.companyId, issueId: input.sourceIssueId });
      return tx
        .update(issueRecoveryActions)
        .set({
          status: input.status,
          outcome: input.outcome,
          resolutionNote: input.resolutionNote ?? null,
          resolvedAt: now,
          updatedAt: now,
          ...(input.evidence ? { evidence: input.evidence } : {}),
        })
        .where(and(...predicates))
        .returning();
    }, { companyId: input.companyId, issueId: input.sourceIssueId });

    return updated ? toReadModel(updated) : null;
  }

  return {
    getActiveForIssue,
    getActiveOwnershipForIssue,
    getLiveContinuationForIssue,
    getLatestResolvedForIssue,
    getLatestForFingerprint,
    getFingerprintAttemptTotals,
    listActiveForIssues,
    listAllForIssue,
    resolveActiveForIssue,
    upsertSourceScoped,
  };
}

export { toReadModel as issueRecoveryActionReadModel };
