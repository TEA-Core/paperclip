import { and, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { activityLog, companyMemberships, executionWorkspaces, heartbeatRuns, issueDeliveryReceipts, issues, type Db } from "@paperclipai/db";
import type { RecordOnlyDisposition } from "@paperclipai/shared";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { logActivityInTransaction, logActivityInTransactionBestEffort, publishActivity, type ActivityPublication } from "./activity-log.js";
import { readPullRequestWorkProductLinks, unpaidLandingDebt } from "./done-transition-guard.js";
import { acquireExecutionWorkspaceLifecycleLock } from "./execution-workspace-lifecycle-lock.js";
import { findLiveIssueExecutionHolder } from "./issue-execution-lease.js";
import { applyIssueMonitorPolicyTransition, normalizeIssueExecutionPolicy, parseIssueExecutionState } from "./issue-execution-policy.js";
import { issueReferenceService } from "./issue-references.js";
import { executeIssuePostCommitActions, issueService, recordedLostFutureMonitorCheck, type IssuePostCommitAction } from "./issues.js";
import { resolveLinkedPullRequestsWithState } from "./merge-arming.js";

export async function recordOnlyDisposition(
  db: Db,
  subject: { id: string; companyId: string; executionWorkspaceId: string | null },
  input: RecordOnlyDisposition,
  actor: { userId: string; boardApiKeyId: string | null; privileged: boolean; authorizationReason: string },
  relayStop: boolean,
  shadowAudit: Parameters<typeof logActivityInTransaction>[1] | null = null,
) {
  const publications: ActivityPublication[] = [];
  const actions: IssuePostCommitAction[] = [];
  const svc = issueService(db);
  const references = issueReferenceService(db);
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
    if (!issue.executionWorkspaceId) throw conflict("Record-only disposition requires this issue's own execution workspace.");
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
      eq(heartbeatRuns.companyId, issue.companyId), inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
      or(eq(heartbeatRuns.nativeIssueId, issue.id),
        sql`${context}->>'taskId' = ${issue.id}`,
        sql`${context}->>'taskKey' = ${issue.id}`,
        sql`${context}->'paperclipIssue'->>'id' = ${issue.id}`,
        sql`${context}->>'executionWorkspaceId' = ${issue.executionWorkspaceId}`),
    )).limit(1);
    if (boundRun || await findLiveIssueExecutionHolder(transaction, issue.companyId, issue.id)) {
      throw conflict("Wait for or cancel queued, running or scheduled-retry work on this card before disposition.");
    }
    const [workspace] = await tx.select().from(executionWorkspaces).where(and(
      eq(executionWorkspaces.id, issue.executionWorkspaceId), eq(executionWorkspaces.companyId, issue.companyId),
    )).for("update");
    if (!workspace || workspace.sourceIssueId !== issue.id || workspace.mode !== "isolated_workspace") {
      throw conflict("Record-only disposition can close only this card's own isolated execution workspace.");
    }
    const [otherIssue] = await tx.select({ id: issues.id }).from(issues).where(and(
      eq(issues.executionWorkspaceId, workspace.id), ne(issues.id, issue.id),
      notInArray(issues.status, ["done", "cancelled"]),
    )).limit(1);
    if (otherIssue) throw conflict("Another open card uses this execution workspace.");
    const status = input.disposition === "close_record_only" ? "done" : "cancelled";
    const policy = normalizeIssueExecutionPolicy(issue.executionPolicy ?? null);
    const stateCleanup = parseIssueExecutionState(issue.executionState)?.status === "pending" ? { executionState: null } : {};
    const { patch: monitorPatch } = applyIssueMonitorPolicyTransition({
      issue: { ...issue, ...stateCleanup }, policy, previousPolicy: policy, requestedStatus: status,
      requestedAssigneePatch: {}, actor: { userId: actor.userId },
    });
    const updateFields = { status, ...stateCleanup, ...monitorPatch };
    const updated = await svc.update(issue.id, {
      ...updateFields, actorUserId: actor.userId, boardApiKeyId: actor.boardApiKeyId, companyGuard: issue.companyId,
    }, tx, publications, actions);
    if (!updated) throw notFound("Issue not found");
    const referencesBefore = await references.listIssueReferenceSummary(issue.id, tx);
    const comment = await svc.addComment(issue.id,
      `Board record-only disposition: ${input.disposition}\n\nReason: ${input.reason}\n\nThis is a board disposition, not repository delivery or tier evidence.`,
      { userId: actor.userId }, { authorType: "user", boardApiKeyId: actor.boardApiKeyId }, tx);
    await references.syncComment(comment.id, tx);
    const referenceDiff = references.diffIssueReferenceSummary(
      referencesBefore, await references.listIssueReferenceSummary(issue.id, tx));
    const referenceDetails = Object.fromEntries(Object.entries({
      addedReferencedIssues: referenceDiff.addedReferencedIssues,
      removedReferencedIssues: referenceDiff.removedReferencedIssues,
      currentReferencedIssues: referenceDiff.currentReferencedIssues,
    }).flatMap(([key, related]) => related.length > 0
      ? [[key, related.map(({ id, identifier, title }) => ({ id, identifier, title }))]] : []));
    const attribution = {
      companyId: issue.companyId, actorType: "user" as const, actorId: actor.userId,
      boardApiKeyId: actor.boardApiKeyId, entityType: "issue", entityId: issue.id,
    };
    const changes = updated.changes ?? {};
    await logActivityInTransaction(transaction, {
      ...attribution, action: "issue.updated", details: {
        ...updateFields, identifier: updated.identifier, authorizationReason: actor.authorizationReason, changes,
        _previous: Object.fromEntries(Object.entries(changes).map(([key, change]) => [key, change.from])),
      },
    }, publications);
    await logActivityInTransaction(transaction, {
      ...attribution, action: "issue.comment_added", details: {
        commentId: comment.id, bodySnippet: comment.body.slice(0, 120), identifier: updated.identifier,
        issueTitle: updated.title, authorizationReason: actor.authorizationReason, updated: true, ...referenceDetails,
      },
    }, publications);
    if (issue.monitorNextCheckAt && !updated.monitorNextCheckAt && !recordedLostFutureMonitorCheck(updated)) {
      await logActivityInTransaction(transaction, {
        ...attribution, action: "issue.monitor_cleared", details: {
          identifier: updated.identifier, previousNextCheckAt: issue.monitorNextCheckAt.toISOString(),
          reason: status, notes: issue.monitorNotes,
        },
      }, publications);
    }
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
    if (status === "done" && shadowAudit) {
      await logActivityInTransactionBestEffort(transaction, shadowAudit, publications);
    }
    const stopRelay = relayStop ? await svc.addStopRelayCommentIfNeeded(updated, tx) : null;
    return { issue: updated, previousStatus: issue.status, comment, stopRelay };
  });
  for (const publication of publications) publishActivity(publication);
  await executeIssuePostCommitActions(db, actions);
  return result;
}
