import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, authUsers, companyMemberships, issueExecutionDecisions } from "@paperclipai/db";
import {
  evaluateStageIntegrity,
  latestDecisionPerStage,
  resolveDeliverySelfApprovalPrincipals,
  type CandidateRow,
} from "./approval-status-reconciler.js";

/**
 * Whether a card's recorded ladder really is a completed APPROVING ladder, for a board release
 * (SUP-20772). Returns null when it is, else why not.
 *
 * `evaluateStageIntegrity` (Guard B) proves each completed stage has a decision and that the one
 * principal it resolves did not decide it. It does not look at the outcome, at attribution, or at the
 * wider set of principals who authored the work, so on top of it this requires, for EVERY stage in the
 * policy, that the LATEST decision is an approval, is attributed to a principal, and is not by anyone
 * who authored the work (the return assignee, delivery author, recorded delivery agents, and
 * creator user, with the creator agent as a fallback when no delivery principal is resolved).
 *
 * `conn` is the caller's connection (the publication lock's transaction), never a second pool borrow.
 */
export async function evaluateApprovingLadder(
  conn: Db,
  row: CandidateRow,
): Promise<string | null> {
  const integrity = await evaluateStageIntegrity(conn, row);
  if (integrity) return integrity.detail;

  const policy = (row.executionPolicy && typeof row.executionPolicy === "object" ? row.executionPolicy : {}) as Record<string, unknown>;
  const state = (row.executionState && typeof row.executionState === "object" ? row.executionState : {}) as Record<string, unknown>;
  const stageIds = (Array.isArray(policy.stages) ? policy.stages : [])
    .map((stage) => (stage && typeof stage === "object" ? (stage as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === "string");
  if (stageIds.length === 0) return "the policy has no stages";

  const decisions = await loadDecisions(conn, row);
  const authors = workAuthors(row, policy, state);
  for (const stageId of stageIds) {
    const forStage = decisions.filter((d) => d.stageId === stageId);
    if (forStage.length === 0) return `stage ${stageId} has no decision`;
    // The latest decision of a stage is the newest by time. The database records no order among
    // decisions that share an instant (the id is random and is never used to order them, and no pointer
    // is trusted to), so every decision at the newest instant must be an eligible approval: a rejection
    // or an ineligible decider among them refuses, whichever order they were really made in.
    const newest = Math.max(...forStage.map((d) => d.createdAt.getTime()));
    for (const d of forStage.filter((candidate) => candidate.createdAt.getTime() === newest)) {
      const problem = await decisionProblem(conn, row, authors, d);
      if (problem) return `the latest decision of stage ${stageId}: ${problem}`;
    }
  }
  return null;
}

/**
 * Whether the decision a card's certified final delivery names was a genuine approval: the same
 * outcome, attribution, authorship and current-membership rules the ladder applies, so a certificate
 * minted by a decider who has since left (or by an author) is not a stand-in for the review.
 */
export async function evaluateCertificateProvenance(
  conn: Db,
  row: CandidateRow,
  decisionId: string,
): Promise<string | null> {
  const policy = (row.executionPolicy && typeof row.executionPolicy === "object" ? row.executionPolicy : {}) as Record<string, unknown>;
  const state = (row.executionState && typeof row.executionState === "object" ? row.executionState : {}) as Record<string, unknown>;
  const decisions = await loadDecisions(conn, row);
  const decision = decisions.find((d) => d.id === decisionId);
  if (!decision) return "the certified delivery's decision does not exist on this card";
  const authors = workAuthors(row, policy, state);
  const problem = await decisionProblem(conn, row, authors, decision);
  if (problem) return `the certified delivery's decision: ${problem}`;
  const completed = new Set(Array.isArray(state.completedStageIds) ? state.completedStageIds : []);
  const latestByStage = latestDecisionPerStage(decisions);
  for (const stageId of completed) {
    if (stageId === decision.stageId) continue;
    const latest = latestByStage.get(stageId);
    if (latest?.outcome === "approved" && isWorkAuthor(authors, latest)) {
      return `the latest decision of stage ${stageId}: made by someone who authored the work`;
    }
  }
  return null;
}

function loadDecisions(conn: Db, row: CandidateRow) {
  return conn
    .select({
      id: issueExecutionDecisions.id,
      stageId: issueExecutionDecisions.stageId,
      outcome: issueExecutionDecisions.outcome,
      actorAgentId: issueExecutionDecisions.actorAgentId,
      actorUserId: issueExecutionDecisions.actorUserId,
      createdAt: issueExecutionDecisions.createdAt,
    })
    .from(issueExecutionDecisions)
    .where(and(eq(issueExecutionDecisions.issueId, row.id), eq(issueExecutionDecisions.companyId, row.companyId)));
}

function workAuthors(row: CandidateRow, policy: Record<string, unknown>, state: Record<string, unknown>) {
  const authors = resolveDeliverySelfApprovalPrincipals(policy, state, row.createdByAgentId ?? null);
  // The card's creator user is an author too. A creator agent counts only as
  // the fallback inside resolveDeliverySelfApprovalPrincipals, when no return
  // assignee, delivery author, or recorded deliverer is on the card.
  if (row.createdByUserId) authors.userIds.add(row.createdByUserId);
  return authors;
}

type LoadedDecision = Awaited<ReturnType<typeof loadDecisions>>[number];

function isWorkAuthor(authors: ReturnType<typeof workAuthors>, decision: LoadedDecision) {
  return Boolean(
    (decision.actorAgentId && authors.agentIds.has(decision.actorAgentId)) ||
    (decision.actorUserId && authors.userIds.has(decision.actorUserId)),
  );
}

/** Why one decision is not an eligible approval of this card, or null when it is. */
async function decisionProblem(
  conn: Db,
  row: CandidateRow,
  authors: ReturnType<typeof workAuthors>,
  decision: LoadedDecision,
): Promise<string | null> {
  if (decision.outcome !== "approved") return `${decision.outcome}, not approved`;
  if (!decision.actorAgentId && !decision.actorUserId) return "not attributed to anyone";
  if (isWorkAuthor(authors, decision)) return "made by someone who authored the work";
  // The decider must still be eligible in this card's company: an agent of the company that is not
  // terminated or awaiting approval, or a user who still exists and has an active membership in it.
  if (decision.actorAgentId) {
    const [agent] = await conn
      .select({ companyId: agents.companyId, status: agents.status })
      .from(agents)
      .where(eq(agents.id, decision.actorAgentId));
    if (!agent || agent.companyId !== row.companyId || (agent.status === "terminated" || agent.status === "deleted") || agent.status === "pending_approval") {
      return "made by an agent that is not a current agent of this company";
    }
    // Inside the head-bound release a paused agent's approval has lapsed (the ordinary approval path keeps it).
    if (agent.status === "paused") return "made by an agent that is paused";
  }
  if (decision.actorUserId) {
    const [member] = await conn
      .select({ id: companyMemberships.id })
      .from(companyMemberships)
      .innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
      .where(and(
        eq(companyMemberships.companyId, row.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, decision.actorUserId),
        eq(companyMemberships.status, "active"),
      ));
    if (!member) return "made by a user who does not exist or is not an active member of this company";
  }
  return null;
}
