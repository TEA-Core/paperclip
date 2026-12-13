import { and, eq } from "drizzle-orm";
import { authUsers, companyMemberships, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import type { IssueThreadInteractionKind } from "@paperclipai/shared";
import { HttpError, unprocessable } from "../errors.js";
import { resolveDeploymentMode } from "../config-file.js";
import { logActivity } from "./activity-log.js";
import { authorizationService } from "./authorization.js";
import { isCloudManagedInstance } from "./cloud-instance.js";
import { TARGET_BOUND_INTERACTION_KINDS } from "./issue-interaction-kinds.js";

interface IssueScope { id: string; companyId: string }
export interface InteractionCreationActor {
  systemId?: string | null;
  agentId?: string | null;
  userId?: string | null;
  runId?: string | null;
  boardApiKeyId?: string | null;
}
export interface InteractionRecipient {
  kind: IssueThreadInteractionKind;
  effectiveResolverPolicy: string;
  addresseeUserId?: string | null;
  addresseeAgentId?: string | null;
  createdByUserId?: string | null;
  idempotencyKey?: string | null;
}

export async function assertInteractionAddresseeUserAvailable(
  db: Db,
  issue: IssueScope,
  issueRow: Record<string, unknown> | undefined,
  userId: string,
  requireMembership = false,
) {
  const cloudManaged = isCloudManagedInstance();
  const localImplicit = userId === "local-board"
    && !cloudManaged && resolveDeploymentMode() === "local_trusted";
  const [membership] = requireMembership && !localImplicit
    ? await db.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
        eq(companyMemberships.companyId, issue.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
      )).limit(1).for("share")
    : [];
  const [user] = !localImplicit && (!requireMembership || membership)
    ? await db.select({ id: authUsers.id }).from(authUsers).where(eq(authUsers.id, userId)).limit(1).for("share")
    : [];
  const eligible = localImplicit || Boolean(user && (!requireMembership || membership));
  const decision = eligible ? await authorizationService(db).decide({
    actor: { type: "board", userId, source: localImplicit ? "local_implicit" : cloudManaged ? "cloud_tenant" : "session" },
    action: "issue:mutate",
    resource: { type: "issue", companyId: issue.companyId, issueId: issue.id, ...issueRow },
  }) : null;
  if (!decision?.allowed) throw unprocessable("addresseeUserId must identify a user authorized to respond in this company", {
    code: "interaction_addressee_user_unavailable",
    ...(requireMembership ? { reason: !localImplicit && !membership ? "membership_inactive"
      : !user && !localImplicit ? "user_not_found" : "not_authorized" } : {}),
  });
}

export async function assertConfirmationRecipientReachable(
  db: Db, issue: IssueScope, recipient: InteractionRecipient, issueRow?: Record<string, unknown>,
) {
  if (!(TARGET_BOUND_INTERACTION_KINDS as readonly string[]).includes(recipient.kind)
    && recipient.kind !== "connection_intent") return;
  const details = { code: "interaction_unaddressable", kind: recipient.kind, idempotencyKey: recipient.idempotencyKey ?? null };
  const humanOnly = recipient.effectiveResolverPolicy === "human_only";
  if (!recipient.addresseeUserId && (humanOnly || !recipient.addresseeAgentId)) {
    throw unprocessable(humanOnly ? "This confirmation requires a reachable human addressee" : "This confirmation requires a reachable addressee", {
      ...details, reason: humanOnly ? "missing_human_addressee" : "missing_addressee",
    });
  }
  if (recipient.effectiveResolverPolicy === "not_creator"
    && recipient.addresseeUserId && recipient.addresseeUserId === recipient.createdByUserId) {
    throw unprocessable("The confirmation creator cannot be its only addressee", {
      ...details, reason: "creator_is_addressee",
    });
  }
  if (!recipient.addresseeUserId) return;
  try {
    const resource = issueRow ?? await db.select().from(issues)
      .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId))).then(rows => rows[0]);
    await assertInteractionAddresseeUserAvailable(db, issue, resource, recipient.addresseeUserId, true);
  } catch (error) {
    const denial = error instanceof HttpError ? error.details : null;
    if (!(error instanceof HttpError) || error.status !== 422 || !denial || typeof denial !== "object"
      || !("code" in denial) || denial.code !== "interaction_addressee_user_unavailable") throw error;
    throw unprocessable("The confirmation addressee is not reachable in this company", {
      ...details, reason: "recipient_unavailable", recipientReason: "reason" in denial ? denial.reason : undefined,
    });
  }
}

export function isInteractionCreationRefusal(error: unknown): error is HttpError {
  if (!(error instanceof HttpError) || error.status !== 422 || !error.details || typeof error.details !== "object") return false;
  return "code" in error.details && error.details.code === "interaction_unaddressable";
}

export async function recordInteractionCreationRefusal(db: Db, issue: IssueScope, actor: InteractionCreationActor, error: unknown) {
  if (!isInteractionCreationRefusal(error)) return;
  await logActivity(db, {
    companyId: issue.companyId,
    actorType: actor.systemId ? "system" : actor.agentId ? "agent" : actor.userId ? "user" : "system",
    actorId: actor.systemId ?? actor.agentId ?? actor.userId ?? "issue-thread-interactions",
    boardApiKeyId: actor.boardApiKeyId ?? null,
    agentId: actor.agentId ?? null,
    runId: actor.runId ?? null,
    action: "issue.thread_interaction_create_refused",
    entityType: "issue",
    entityId: issue.id,
    issueId: issue.id,
    details: error.details as Record<string, unknown>,
  });
}

export async function resolveConfirmationRunUser(db: Db, input: {
  companyId: string; runId?: string | null; responsibleUserId?: string | null; identityContextId?: string | null;
}) {
  if (input.identityContextId) return input.responsibleUserId ?? null;
  if (!input.runId) return input.responsibleUserId ?? null;
  const [run] = await db.select({ responsibleUserId: heartbeatRuns.responsibleUserId }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId))).limit(1);
  return run?.responsibleUserId ?? input.responsibleUserId ?? null;
}
