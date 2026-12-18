import { and, eq } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";

/**
 * Application-writer guard for a live heartbeat_runs insert.
 *
 * The issue lock is a proof-carrying token. insertLiveRun is the only
 * sanctioned insert of a live status. There is no database trigger: a raw
 * Drizzle insert, hand-run SQL, and a non-UUID nested binding stay outside
 * this guarantee, and a reviewer sees those as a bypass rather than a missing
 * lock line.
 */
const issueLockMintKey = Symbol("issue-lock-mint");
const statusCasMintKey = Symbol("status-cas-mint");
const issueLocks = new WeakMap<IssueLockToken, { tx: object; companyId: string; issueId: string }>();
const statusCasProofs = new WeakMap<StatusCasProof, { tx: object; companyId: string; issueId: string }>();

export const LIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;
export type LiveRunStatus = (typeof LIVE_RUN_STATUSES)[number];

export const UNBOUND_LIVE_RUN_REASONS = [
  "no_issue_binding",
  "unsupported_nested_binding",
] as const;
export type UnboundLiveRunReason = (typeof UNBOUND_LIVE_RUN_REASONS)[number];

export type LiveRunDb = Pick<Db, "insert" | "select">;

export class LiveRunInsertRefusedError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`live run insert refused: ${code}`);
    this.name = "LiveRunInsertRefusedError";
    this.code = code;
  }
}

/** Opaque proof that this transaction holds the issue row lock. Not constructable outside this module. */
export class IssueLockToken {
  readonly #brand = true;

  constructor(key: typeof issueLockMintKey, tx: object, companyId: string, issueId: string) {
    if (key !== issueLockMintKey) throw new LiveRunInsertRefusedError("forged_issue_lock");
    void this.#brand;
    issueLocks.set(this, { tx, companyId, issueId });
  }
}

/**
 * Explicit exemption for the self-declared status/assignee compare-and-set.
 * Minted only after that update returns a row. Not a continuous row lock.
 */
export class StatusCasProof {
  readonly #brand = true;

  constructor(key: typeof statusCasMintKey, tx: object, companyId: string, issueId: string) {
    if (key !== statusCasMintKey) throw new LiveRunInsertRefusedError("forged_status_cas");
    void this.#brand;
    statusCasProofs.set(this, { tx, companyId, issueId });
  }
}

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
  status: Exclude<NonNullable<HeartbeatRunInsert["status"]>, LiveRunStatus>;
};

export type LiveRunIssueBinding =
  | { kind: "issue"; issueId: string }
  | { kind: "none" }
  | { kind: "unsupported" }
  | { kind: "conflict" };

type BindingSlot = { present: false } | { present: true; uuid: string | null };

function bindingSlot(value: unknown): BindingSlot {
  if (value == null) return { present: false };
  if (typeof value !== "string" || value.trim().length === 0) return { present: false };
  const trimmed = value.trim();
  return { present: true, uuid: isUuidLike(trimmed) ? trimmed : null };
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
 * A later UUID that disagrees is a conflict. A non-UUID nested id is not an
 * issue-row lock; it is unsupported only when no UUID binding is present.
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
  const uuids = [...new Set(present.flatMap((slot) => (slot.uuid ? [slot.uuid] : [])))];
  if (uuids.length > 1) return { kind: "conflict" };
  if (uuids.length === 1) return { kind: "issue", issueId: uuids[0]! };
  if (present.length > 0) return { kind: "unsupported" };
  return { kind: "none" };
}

export function unboundLiveRun(reason: UnboundLiveRunReason): UnboundLiveRun {
  return { kind: "unbound", reason };
}

export function statusCasGuard(proof: StatusCasProof): StatusCasGuard {
  return { kind: "status-cas", proof };
}

/**
 * Mint an issue-lock guard when the resolved binding is already one of the
 * held issue ids. Does not lock a different issue. No binding returns the
 * matching unbound exemption.
 */
export async function guardAlreadyHeldIssue(
  tx: LiveRunDb,
  companyId: string,
  heldIssueIds: readonly (string | null | undefined)[],
  values: {
    nativeIssueId?: string | null;
    issueId?: string | null;
    contextSnapshot?: Record<string, unknown> | null;
  },
): Promise<LiveRunInsertGuard> {
  const binding = resolveLiveRunIssueBinding(values);
  if (binding.kind === "conflict") throw new LiveRunInsertRefusedError("binding_conflict");
  if (binding.kind === "issue") {
    if (!heldIssueIds.includes(binding.issueId)) throw new LiveRunInsertRefusedError("held_issue_binding_mismatch");
    return { kind: "issue-lock", token: await lockIssueForLiveRunInsert(tx, companyId, binding.issueId) };
  }
  return unboundLiveRun(binding.kind === "unsupported" ? "unsupported_nested_binding" : "no_issue_binding");
}

export async function lockIssueForLiveRunInsert(
  tx: LiveRunDb,
  companyId: string,
  issueId: string,
): Promise<IssueLockToken> {
  const [row] = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
    .for("update");
  if (!row) throw new LiveRunInsertRefusedError("issue_not_found");
  return new IssueLockToken(issueLockMintKey, tx, companyId, issueId);
}

/** Call only with the row returned by the self-declared status/assignee compare-and-set. */
export function statusCasProofForUpdatedIssue(
  tx: object,
  updated: { id: string; companyId: string },
): StatusCasProof {
  return new StatusCasProof(statusCasMintKey, tx, updated.companyId, updated.id);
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
  if (proof.issueId !== issueId) throw new LiveRunInsertRefusedError("token_issue_mismatch");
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
): Promise<typeof heartbeatRuns.$inferSelect> {
  assertLiveStatus(values.status);
  if (!values.companyId) throw new LiveRunInsertRefusedError("company_required");
  const binding = resolveLiveRunIssueBinding(values);
  if (binding.kind === "conflict") throw new LiveRunInsertRefusedError("binding_conflict");

  if (guard.kind === "issue-lock") {
    if (binding.kind !== "issue") throw new LiveRunInsertRefusedError("issue_lock_without_binding");
    assertProof(issueLocks.get(guard.token), tx, values.companyId, binding.issueId, "forged_issue_lock");
  } else if (guard.kind === "status-cas") {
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
  if (LIVE_RUN_STATUSES.includes(values.status as LiveRunStatus)) {
    throw new LiveRunInsertRefusedError("historical_status_required");
  }
  const [run] = await tx.insert(heartbeatRuns).values(values).returning();
  if (!run) throw new LiveRunInsertRefusedError("insert_failed");
  return run;
}
