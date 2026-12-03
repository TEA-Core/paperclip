import type { ActorInfo } from "./types.js";
import type { Db } from "@paperclipai/db";
import { toolAccessAuditEvents } from "@paperclipai/db";
import { isTransactionHandle } from "../db-handle.js";
import { recordToolRuntimeAuditWriteFailure } from "../tool-runtime-metrics.js";

export function createToolAccessAudit(db: Db, auditDb?: Db) {
  async function audit(input: {
    companyId: string;
    connectionId?: string | null;
    catalogEntryId?: string | null;
    action: string;
    outcome: "success" | "failure";
    reasonCode?: string | null;
    details?: Record<string, unknown>;
    actor?: ActorInfo;
  }) {
    try {
      await db.insert(toolAccessAuditEvents).values({
        companyId: input.companyId,
        connectionId: input.connectionId ?? null,
        catalogEntryId: input.catalogEntryId ?? null,
        actorType: input.actor?.actorType ?? "system",
        actorId: input.actor?.actorId ?? null,
        action: input.action,
        outcome: input.outcome,
        reasonCode: input.reasonCode ?? null,
        details: input.details ?? {},
      });
    } catch (error) {
      // SUP-17464: a failed audit insert aborts the transaction it ran in.
      // Re-issuing the failure counter on that same handle right now would
      // issue another statement on the aborted transaction, get "current
      // transaction is aborted", and — because recordToolRuntimeAuditWriteFailure
      // swallows that error — silently drop the counter signal. A later
      // event-loop turn is neither ordered after the rollback nor safe to
      // reuse the released sub-client, so instead record the counter on a
      // different, live connection: auditDb when `db` is a transaction,
      // `db` itself when it is already the pool. The original error still
      // propagates to the caller.
      const failureTarget = isTransactionHandle(db) ? auditDb : db;
      if (failureTarget) {
        await recordToolRuntimeAuditWriteFailure(failureTarget, input.companyId);
      }
      throw error;
    }
  }
  return audit;
}

export type ToolAccessAudit = ReturnType<typeof createToolAccessAudit>;
