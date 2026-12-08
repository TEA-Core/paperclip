import { and, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { activityLog, companyMemberships, executionWorkspaces, heartbeatRuns, issueDeliveryReceipts, issues, type Db } from "@paperclipai/db";
import type { RecordOnlyDisposition } from "@paperclipai/shared";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { logActivityInTransaction, publishActivity, type ActivityPublication } from "./activity-log.js";
import { readPullRequestWorkProductLinks, unpaidLandingDebt } from "./done-transition-guard.js";
import { acquireExecutionWorkspaceLifecycleLock } from "./execution-workspace-lifecycle-lock.js";
import { bumpExecutionWorkspaceLifecycleGeneration } from "./execution-workspaces.js";
import { findLiveIssueExecutionHolder } from "./issue-execution-lease.js";
import { executeIssuePostCommitActions, issueService, type IssuePostCommitAction } from "./issues.js";
import { resolveLinkedPullRequestsWithState } from "./merge-arming.js";

export async function recordOnlyDisposition(
  db: Db,
  subject: { id: string; companyId: string; executionWorkspaceId: string | null },
  input: RecordOnlyDisposition,
  actor: { userId: string; boardApiKeyId: string | null; privileged: boolean },
) {
  const publications: ActivityPublication[] = [];
  const actions: IssuePostCommitAction[] = [];
  const svc = issueService(db);
  const result = await db.transaction(async (tx) => {
    const transaction = tx as unknown as Db;
    if (subject.executionWorkspaceId) await acquireExecutionWorkspaceLifecycleLock(tx, subject.executionWorkspaceId);
    const [issue] = await tx.select().from(issues).where(and(
      eq(issues.id, subject.id), eq(issues.companyId, subject.companyId),
    )).for("update");
    if (!issue) throw notFound("Issue not found");
    if (!actor.privileged) {
      const [member] = await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
        eq(companyMemberships.companyId, issue.companyId), eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, actor.userId), eq(companyMemberships.status, "active"),
        ne(companyMemberships.membershipRole, "viewer"),
      )).limit(1).for("share");
      if (!member) throw forbidden("Record-only disposition requires an active board company operator.");
    }
    if (issue.deliveryRequirement !== "record_only") {
      throw badRequest("Record-only disposition requires an issue already classified record_only.");
    }
    if (issue.statusVersion !== input.expectedStatusVersion || issue.executionWorkspaceId !== subject.executionWorkspaceId) {
      throw conflict("Issue status version or workspace changed; read the issue and retry.");
    }
    if (!["todo", "in_progress", "blocked"].includes(issue.status)) {
      throw conflict("Record-only disposition requires an open todo, in_progress or blocked issue.");
    }
    const [debt] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
      eq(activityLog.companyId, issue.companyId), eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, issue.id), unpaidLandingDebt(),
    )).limit(1);
    const [delivery] = await tx.select({ id: issueDeliveryReceipts.id }).from(issueDeliveryReceipts).where(and(
      eq(issueDeliveryReceipts.companyId, issue.companyId), eq(issueDeliveryReceipts.sourceIssueId, issue.id),
    )).limit(1);
    if (debt || delivery) throw conflict("Repository landing debt or delivery receipts prohibit record-only disposition.");

    // Mirror linkedRepositoryWorkRefusal in done-transition-guard.ts without changing
    // that guard. Route/real-close parity tests pin these DB-only exclusion conditions.
    const linkedPrs = await resolveLinkedPullRequestsWithState(transaction, issue.companyId, issue.id, { includeDrafts: true });
    if (linkedPrs.length > 0 || (await readPullRequestWorkProductLinks(transaction, issue)).some(product => product.kind !== "foreign")) {
      throw conflict("Linked pull requests or repository work prohibit record-only disposition.");
    }
    const context = heartbeatRuns.contextSnapshot;
    const [boundRun] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, issue.companyId), inArray(heartbeatRuns.status, ["queued", "running"]),
      or(eq(heartbeatRuns.nativeIssueId, issue.id),
        sql`${context}->>'taskId' = ${issue.id}`,
        sql`${context}->>'taskKey' = ${issue.id}`,
        sql`${context}->'paperclipIssue'->>'id' = ${issue.id}`,
        issue.executionWorkspaceId ? sql`${context}->>'executionWorkspaceId' = ${issue.executionWorkspaceId}` : undefined),
    )).limit(1);
    if (boundRun || await findLiveIssueExecutionHolder(transaction, issue.companyId, issue.id)) {
      throw conflict("Wait for queued or running work on this card to finish before disposition.");
    }
    const [workspace] = issue.executionWorkspaceId ? await tx.select().from(executionWorkspaces).where(and(
      eq(executionWorkspaces.id, issue.executionWorkspaceId), eq(executionWorkspaces.companyId, issue.companyId),
    )).for("update") : [];
    if (issue.executionWorkspaceId) {
      if (!workspace || workspace.sourceIssueId !== issue.id || workspace.mode !== "isolated_workspace") {
        throw conflict("Record-only disposition can close only this card's own isolated execution workspace.");
      }
      const [otherIssue] = await tx.select({ id: issues.id }).from(issues).where(and(
        eq(issues.executionWorkspaceId, workspace.id), ne(issues.id, issue.id),
        notInArray(issues.status, ["done", "cancelled"]),
      )).limit(1);
      if (otherIssue) throw conflict("Another open card uses this execution workspace.");
    }
    const status = input.disposition === "close_record_only" ? "done" : "cancelled";
    const updated = await svc.update(issue.id, {
      status, actorUserId: actor.userId, boardApiKeyId: actor.boardApiKeyId, companyGuard: issue.companyId,
    }, tx, publications, actions);
    if (!updated) throw notFound("Issue not found");
    const comment = await svc.addComment(issue.id,
      `Board record-only disposition: ${input.disposition}\n\nReason: ${input.reason}\n\nThis is a board disposition, not repository delivery or tier evidence.`,
      { userId: actor.userId }, { authorType: "user", boardApiKeyId: actor.boardApiKeyId }, tx);
    if (workspace && !workspace.closedAt) {
      const now = new Date();
      await tx.update(executionWorkspaces).set({
        status: "archived", closedAt: now, updatedAt: now,
        metadata: bumpExecutionWorkspaceLifecycleGeneration(workspace.metadata),
      }).where(and(eq(executionWorkspaces.id, workspace.id), eq(executionWorkspaces.companyId, issue.companyId)));
    }
    const attribution = {
      companyId: issue.companyId, actorType: "user" as const, actorId: actor.userId,
      boardApiKeyId: actor.boardApiKeyId, entityType: "issue", entityId: issue.id,
    };
    await logActivityInTransaction(transaction, {
      ...attribution, action: "issue.record_only_disposition", details: {
        disposition: input.disposition, reason: input.reason, actorUserId: actor.userId,
        executionWorkspaceId: issue.executionWorkspaceId, beforeStatus: issue.status, afterStatus: updated.status,
        beforeStatusVersion: issue.statusVersion, afterStatusVersion: updated.statusVersion, commentId: comment.id,
      },
    }, publications);
    if (status === "done") await logActivityInTransaction(transaction, {
      ...attribution, action: "issue.done_tier_declaration_skipped", details: {
        reason: "Board actor bypassed the done-tier close-evidence requirement",
        skipReason: "board_actor_bypass", decisionCarried: false,
      },
    }, publications);
    return updated;
  });
  for (const publication of publications) publishActivity(publication);
  await executeIssuePostCommitActions(db, actions);
  return result;
}
