import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { HEARTBEAT_RUN_STATUSES, isUuidLike } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { isTransactionHandle } from "../db-handle.js";

/**
 * Application-writer guard for a live heartbeat_runs insert.
 *
 * The issue lock is a proof-carrying token. insertLiveRun is the only
 * sanctioned insert of a live status. There is no database trigger: a raw
 * Drizzle insert, hand-run SQL, and a non-UUID nested binding stay outside
 * this guarantee, and a reviewer sees those as a bypass rather than a missing
 * lock line.
 */
class IssueLockTokenValue {
  readonly #brand = true;

  constructor() {
    void this.#brand;
  }
}

class StatusCasProofValue {
  readonly #brand = true;

  constructor() {
    void this.#brand;
  }
}

export type IssueLockToken = IssueLockTokenValue;
export type StatusCasProof = StatusCasProofValue;

const issueLocks = new WeakMap<IssueLockToken, { tx: object; companyId: string; issueId: string }>();
const statusCasProofs = new WeakMap<StatusCasProof, { tx: object; companyId: string; issueId: string }>();

export const LIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;
export type LiveRunStatus = (typeof LIVE_RUN_STATUSES)[number];
export const TERMINAL_RUN_STATUSES = HEARTBEAT_RUN_STATUSES.filter(
  (status): status is Exclude<(typeof HEARTBEAT_RUN_STATUSES)[number], LiveRunStatus> =>
    !LIVE_RUN_STATUSES.includes(status as LiveRunStatus),
);
export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number];

export const UNBOUND_LIVE_RUN_REASONS = [
  "no_issue_binding",
  "unsupported_nested_binding",
] as const;
export type UnboundLiveRunReason = (typeof UNBOUND_LIVE_RUN_REASONS)[number];

export type LiveRunDb = Pick<Db, "insert" | "select" | "execute">;

export class LiveRunInsertRefusedError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`live run insert refused: ${code}`);
    this.name = "LiveRunInsertRefusedError";
    this.code = code;
  }
}

/**
 * Explicit exemption for the self-declared status/assignee compare-and-set.
 * Minted only after that update returns a row. Not a continuous row lock.
 */

export type UnboundLiveRun = {
  kind: "unbound";
  reason: UnboundLiveRunReason;
};

export type StatusCasGuard = {
  kind: "status-cas";
  proof: StatusCasProof;
};

export type IssueLockGuard = {
  kind: "issue-lock";
  token: IssueLockToken;
};

export type LiveRunInsertGuard = IssueLockGuard | UnboundLiveRun | StatusCasGuard;

type HeartbeatRunInsert = typeof heartbeatRuns.$inferInsert;
export type LiveRunInsertValues = Omit<HeartbeatRunInsert, "status"> & {
  status: LiveRunStatus;
};
export type HistoricalRunInsertValues = Omit<HeartbeatRunInsert, "status"> & {
  status: TerminalRunStatus;
};

export type LiveRunIssueBinding =
  | { kind: "issue"; issueId: string }
  | { kind: "none" }
  | { kind: "unsupported" }
  | { kind: "conflict" };

type BindingSlot = { present: false } | { present: true; value: string; uuid: string | null };

function canonicalIssueIdentity(value: string): string {
  return isUuidLike(value) ? value.toLowerCase() : value;
}

function bindingSlot(value: unknown): BindingSlot {
  if (value == null) return { present: false };
  if (typeof value !== "string" || value.trim().length === 0) return { present: false };
  const trimmed = value.trim();
  const uuid = isUuidLike(trimmed) ? canonicalIssueIdentity(trimmed) : null;
  return { present: true, value: uuid ?? trimmed, uuid };
}

function paperclipIssueId(snapshot: unknown): unknown {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const nested = (snapshot as Record<string, unknown>).paperclipIssue;
  if (!nested || typeof nested !== "object" || Array.isArray(nested)) return null;
  return (nested as Record<string, unknown>).id;
}

/**
 * Bindings restore's live-run predicate can see, plus the issueId column.
 * Precedence: nativeIssueId, issueId, contextSnapshot.issueId, paperclipIssue.id.
 * Present bindings must agree before precedence is applied. A non-UUID nested
 * id is not an issue-row lock and remains unsupported.
 */
export function resolveLiveRunIssueBinding(values: {
  nativeIssueId?: string | null;
  issueId?: string | null;
  contextSnapshot?: Record<string, unknown> | null;
}): LiveRunIssueBinding {
  const snapshot = values.contextSnapshot;
  const slots = [
    bindingSlot(values.nativeIssueId),
    bindingSlot(values.issueId),
    bindingSlot(snapshot && typeof snapshot === "object" ? snapshot.issueId : null),
    bindingSlot(paperclipIssueId(snapshot)),
  ];
  const present = slots.filter((slot) => slot.present);
  if (present.length === 0) return { kind: "none" };
  if (new Set(present.map((slot) => slot.value)).size > 1) return { kind: "conflict" };
  return present[0]!.uuid
    ? { kind: "issue", issueId: present[0]!.uuid }
    : { kind: "unsupported" };
}

export function unboundLiveRun(reason: UnboundLiveRunReason): UnboundLiveRun {
  return { kind: "unbound", reason };
}

export function statusCasGuard(proof: StatusCasProof): StatusCasGuard {
  return { kind: "status-cas", proof };
}

async function withRegisteredIssueLockToken<T>(
  tx: LiveRunDb,
  companyId: string,
  issueId: string,
  callback: (token: IssueLockToken) => Promise<T>,
): Promise<T> {
  if (!isTransactionHandle(tx)) throw new LiveRunInsertRefusedError("transaction_required");
  const token = new IssueLockTokenValue();
  issueLocks.set(token, { tx, companyId, issueId: canonicalIssueIdentity(issueId) });
  try {
    return await callback(token);
  } finally {
    issueLocks.delete(token);
  }
}

async function transactionAlreadyHoldsIssueRow(
  tx: LiveRunDb,
  companyId: string,
  issueId: string,
): Promise<boolean> {
  const [row] = await tx.execute(sql`
    select exists (
      select 1
      from issues i
      join pg_locks l
        on l.locktype = 'tuple'
       and l.pid = pg_backend_pid()
       and l.granted
       and l.relation = i.tableoid
       and l.page = split_part(trim(both '()' from i.ctid::text), ',', 1)::int
       and l.tuple = split_part(trim(both '()' from i.ctid::text), ',', 2)::int
      where i.id = ${issueId} and i.company_id = ${companyId}
    ) as held
  `);
  return Boolean((row as { held?: boolean } | undefined)?.held);
}

/**
 * Resolve the binding, then take the issue row lock in this transaction
 * before registering a token. A caller that already holds the row pays a
 * no-op re-lock. A caller that only claimed the hold gets a real lock and a
 * log line. No binding returns the matching unbound exemption.
 */
export type LiveRunBindingPolicy = "stored" | "durable-scope";

/**
 * Durable scope is the issue column, nativeIssueId, or a nested paperclipIssue id.
 * A legacy context-only issue id stays in the stored snapshot and is not a lock binding.
 */
export function resolveDurableScopeBinding(values: {
  nativeIssueId?: string | null;
  issueId?: string | null;
  contextSnapshot?: Record<string, unknown> | null;
}): LiveRunIssueBinding {
  const snapshot = values.contextSnapshot && typeof values.contextSnapshot === "object"
    ? { ...values.contextSnapshot }
    : null;
  const nested = paperclipIssueId(snapshot);
  const nestedUuid = typeof nested === "string" && isUuidLike(nested);
  if (snapshot && !values.issueId && !values.nativeIssueId && !nestedUuid) {
    delete snapshot.issueId;
  }
  return resolveLiveRunIssueBinding({
    nativeIssueId: values.nativeIssueId,
    issueId: values.issueId,
    contextSnapshot: snapshot,
  });
}

export async function withAlreadyHeldIssueGuard<T>(
  tx: LiveRunDb,
  companyId: string,
  values: {
    nativeIssueId?: string | null;
    issueId?: string | null;
    contextSnapshot?: Record<string, unknown> | null;
  },
  callback: (guard: LiveRunInsertGuard) => Promise<T>,
  policy: LiveRunBindingPolicy = "stored",
): Promise<T> {
  const binding = policy === "durable-scope" ? resolveDurableScopeBinding(values) : resolveLiveRunIssueBinding(values);
  if (binding.kind === "conflict") throw new LiveRunInsertRefusedError("binding_conflict");
  if (binding.kind !== "issue") {
    return callback(unboundLiveRun(binding.kind === "unsupported" ? "unsupported_nested_binding" : "no_issue_binding"));
  }
  if (!isTransactionHandle(tx)) throw new LiveRunInsertRefusedError("transaction_required");
  const alreadyHeld = await transactionAlreadyHoldsIssueRow(tx, companyId, binding.issueId);
  const [row] = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.id, binding.issueId), eq(issues.companyId, companyId)))
    .for("update");
  if (!row) throw new LiveRunInsertRefusedError("issue_not_found");
  if (!alreadyHeld) {
    logger.warn(
      { companyId, issueId: binding.issueId },
      "live run insert took an issue lock the caller claimed to hold",
    );
  }
  return withRegisteredIssueLockToken(tx, companyId, binding.issueId, (token) => callback({ kind: "issue-lock", token }));
}

export async function lockIssueForLiveRunInsert<T>(
  tx: LiveRunDb,
  companyId: string,
  issueId: string,
  callback: (token: IssueLockToken) => Promise<T>,
): Promise<T> {
  if (!isTransactionHandle(tx)) throw new LiveRunInsertRefusedError("transaction_required");
  const [row] = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
    .for("update");
  if (!row) throw new LiveRunInsertRefusedError("issue_not_found");
  return withRegisteredIssueLockToken(tx, companyId, issueId, callback);
}

function mintStatusCasProof(
  tx: object,
  updated: { id: string; companyId: string },
): StatusCasProof {
  if (!isTransactionHandle(tx)) throw new LiveRunInsertRefusedError("transaction_required");
  const proof = new StatusCasProofValue();
  statusCasProofs.set(proof, { tx, companyId: updated.companyId, issueId: canonicalIssueIdentity(updated.id) });
  return proof;
}

export async function updateIssueForSelfDeclaredLiveRun(
  tx: LiveRunDb & Pick<Db, "update">,
  params: {
    companyId: string;
    issueId: string;
    agentId: string;
    allowedStatuses: readonly ("todo" | "in_progress" | "blocked")[];
    now: Date;
  },
): Promise<{ updated: typeof issues.$inferSelect; proof: StatusCasProof } | null> {
  if (!isTransactionHandle(tx)) throw new LiveRunInsertRefusedError("transaction_required");
  const [updated] = await tx
    .update(issues)
    .set({
      assigneeAgentId: params.agentId,
      assigneeUserId: null,
      status: "in_progress",
      startedAt: params.now,
      updatedAt: params.now,
    })
    .where(and(
      eq(issues.id, params.issueId),
      eq(issues.companyId, params.companyId),
      inArray(issues.status, params.allowedStatuses),
      or(isNull(issues.assigneeAgentId), eq(issues.assigneeAgentId, params.agentId)),
      isNull(issues.executionRunId),
    ))
    .returning();
  if (!updated) return null;
  return { updated, proof: mintStatusCasProof(tx, updated) };
}

function assertProof(
  proof: { tx: object; companyId: string; issueId: string } | undefined,
  tx: object,
  companyId: string,
  issueId: string,
  forgedCode: string,
): void {
  if (!proof) throw new LiveRunInsertRefusedError(forgedCode);
  if (proof.tx !== tx) throw new LiveRunInsertRefusedError("token_transaction_mismatch");
  if (proof.companyId !== companyId) throw new LiveRunInsertRefusedError("token_company_mismatch");
  if (canonicalIssueIdentity(proof.issueId) !== canonicalIssueIdentity(issueId)) {
    throw new LiveRunInsertRefusedError("token_issue_mismatch");
  }
}

function assertLiveStatus(status: string): asserts status is LiveRunStatus {
  if (!LIVE_RUN_STATUSES.includes(status as LiveRunStatus)) {
    throw new LiveRunInsertRefusedError("live_status_required");
  }
}

export async function insertLiveRun(
  tx: LiveRunDb,
  guard: LiveRunInsertGuard,
  values: LiveRunInsertValues,
  policy: LiveRunBindingPolicy = "stored",
): Promise<typeof heartbeatRuns.$inferSelect> {
  assertLiveStatus(values.status);
  if (!values.companyId) throw new LiveRunInsertRefusedError("company_required");
  const binding = policy === "durable-scope" ? resolveDurableScopeBinding(values) : resolveLiveRunIssueBinding(values);
  if (binding.kind === "conflict") throw new LiveRunInsertRefusedError("binding_conflict");

  if (guard.kind === "issue-lock") {
    if (binding.kind !== "issue") throw new LiveRunInsertRefusedError("issue_lock_without_binding");
    assertProof(issueLocks.get(guard.token), tx, values.companyId, binding.issueId, "forged_issue_lock");
  } else if (guard.kind === "status-cas") {
    if (!isTransactionHandle(tx)) throw new LiveRunInsertRefusedError("transaction_required");
    if (binding.kind !== "issue") throw new LiveRunInsertRefusedError("status_cas_without_binding");
    assertProof(statusCasProofs.get(guard.proof), tx, values.companyId, binding.issueId, "forged_status_cas");
    logger.info(
      { companyId: values.companyId, issueId: binding.issueId },
      "live run insert used an explicit status-cas exemption",
    );
  } else {
    if (!UNBOUND_LIVE_RUN_REASONS.includes(guard.reason)) {
      throw new LiveRunInsertRefusedError("unbound_reason_mismatch");
    }
    if (binding.kind === "issue") throw new LiveRunInsertRefusedError("unbound_with_binding");
    if (guard.reason === "no_issue_binding" && binding.kind !== "none") {
      throw new LiveRunInsertRefusedError("unbound_reason_mismatch");
    }
    if (guard.reason === "unsupported_nested_binding" && binding.kind !== "unsupported") {
      throw new LiveRunInsertRefusedError("unbound_reason_mismatch");
    }
    logger.info(
      { companyId: values.companyId, reason: guard.reason },
      "live run insert used an explicit unbound exemption",
    );
  }

  const [run] = await tx.insert(heartbeatRuns).values(values).returning();
  if (!run) throw new LiveRunInsertRefusedError("insert_failed");
  return run;
}

export async function insertHistoricalRun(
  tx: LiveRunDb,
  values: HistoricalRunInsertValues,
): Promise<typeof heartbeatRuns.$inferSelect> {
  if (!(TERMINAL_RUN_STATUSES as readonly string[]).includes(values.status)) {
    throw new LiveRunInsertRefusedError("historical_status_required");
  }
  const [run] = await tx.insert(heartbeatRuns).values(values).returning();
  if (!run) throw new LiveRunInsertRefusedError("insert_failed");
  return run;
}
