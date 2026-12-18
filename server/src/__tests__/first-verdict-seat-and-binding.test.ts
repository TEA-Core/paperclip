import { describe, expect, it } from "vitest";
import {
  certifiedExecutionDecisionBinding,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
  seatedAgentStageReviewer,
} from "../services/issue-execution-policy.ts";

// Letters in the id keep the letter-case row meaningful.
const reviewerAgentId = "abcdefab-abcd-4abc-8abc-abcdefabcdef";
const otherAgentId = "33333333-3333-4333-8333-333333333333";
const stageId = "11111111-1111-4111-8111-111111111111";
const otherStageId = "44444444-4444-4444-8444-444444444444";
const headA = "a".repeat(40);
const headB = "b".repeat(40);
const round = "2026-11-27T09:00:00.000Z";
const decisionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const agent = (agentId: string) => ({ type: "agent" as const, agentId, userId: null });
const policy = (stages: Array<{ id: string; participants: Array<Record<string, unknown>> }>) =>
  normalizeIssueExecutionPolicy({ mode: "normal", stages: stages.map((stage) => ({ type: "review", approvalsNeeded: 1, ...stage })) });

function pendingState(participant: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return parseIssueExecutionState({
    status: "pending",
    currentStageId: stageId,
    currentStageIndex: 0,
    currentStageType: "review",
    currentParticipant: participant,
    returnAssignee: null,
    completedStageIds: [],
    lastDecisionId: null,
    lastDecisionOutcome: null,
    ...overrides,
  });
}

describe("seatedAgentStageReviewer (SUP-24409 first-verdict admission)", () => {
  const seatedPolicy = policy([{ id: stageId, participants: [agent(reviewerAgentId)] }]);
  const approval = { stageId, outcome: "approved" };

  it("is true only for the agent that holds the pending stage's seat and is seated on it by the policy", () => {
    expect(seatedAgentStageReviewer(pendingState(agent(reviewerAgentId)), seatedPolicy, approval, reviewerAgentId)).toBe(true);
    // The policy may seat several reviewers; the one currently seated qualifies.
    const shared = policy([{ id: stageId, participants: [agent(otherAgentId), agent(reviewerAgentId)] }]);
    expect(seatedAgentStageReviewer(pendingState(agent(reviewerAgentId)), shared, approval, reviewerAgentId)).toBe(true);
  });

  // Each row breaks exactly one condition of the admission; every one refuses.
  it.each([
    ["the actor is another agent", () => seatedAgentStageReviewer(pendingState(agent(reviewerAgentId)), seatedPolicy, approval, otherAgentId)],
    ["no agent is authenticated (null)", () => seatedAgentStageReviewer(pendingState(agent(reviewerAgentId)), seatedPolicy, approval, null)],
    ["no agent is authenticated (undefined)", () => seatedAgentStageReviewer(pendingState(agent(reviewerAgentId)), seatedPolicy, approval, undefined)],
    ["the seat is held by a user whose id equals the actor's", () => seatedAgentStageReviewer(pendingState({ type: "user", userId: reviewerAgentId }), seatedPolicy, approval, reviewerAgentId)],
    // The state parser normalizes stored ids, so this row hands the helper an unnormalized seat directly.
    ["the seated agent id equals the actor's in another letter case", () => {
      const state = pendingState(agent(reviewerAgentId))!;
      return seatedAgentStageReviewer({ ...state, currentParticipant: agent(reviewerAgentId.toUpperCase()) }, seatedPolicy, approval, reviewerAgentId);
    }],
    ["the policy seats another agent on the stage", () => seatedAgentStageReviewer(pendingState(agent(reviewerAgentId)), policy([{ id: stageId, participants: [agent(otherAgentId)] }]), approval, reviewerAgentId)],
    ["the policy has no such stage", () => seatedAgentStageReviewer(pendingState(agent(reviewerAgentId)), policy([{ id: otherStageId, participants: [agent(reviewerAgentId)] }]), approval, reviewerAgentId)],
    ["the policy is missing", () => seatedAgentStageReviewer(pendingState(agent(reviewerAgentId)), null, approval, reviewerAgentId)],
    ["the decision is on another stage", () => seatedAgentStageReviewer(pendingState(agent(reviewerAgentId)), seatedPolicy, { stageId: otherStageId, outcome: "approved" }, reviewerAgentId)],
    ["the decision is not an approval", () => seatedAgentStageReviewer(pendingState(agent(reviewerAgentId)), seatedPolicy, { stageId, outcome: "changes_requested" }, reviewerAgentId)],
    ["there is no decision", () => seatedAgentStageReviewer(pendingState(agent(reviewerAgentId)), seatedPolicy, null, reviewerAgentId)],
    ["the stage pointer moved off the stage", () => seatedAgentStageReviewer(pendingState(agent(reviewerAgentId), { currentStageId: otherStageId }), policy([{ id: otherStageId, participants: [agent(reviewerAgentId)] }]), approval, reviewerAgentId)],
    ["the ladder is no longer pending", () => seatedAgentStageReviewer(pendingState(agent(reviewerAgentId), { status: "completed" }), seatedPolicy, approval, reviewerAgentId)],
    ["the execution state is missing", () => seatedAgentStageReviewer(null, seatedPolicy, approval, reviewerAgentId)],
  ])("refuses when %s", (_label, seated) => {
    expect(seated()).toBe(false);
  });
});

describe("certifiedExecutionDecisionBinding with a first-verdict tag (SUP-24409)", () => {
  // The round was delivered on another head (for example an older, agent-asserted branch head); the
  // first verdict is bound to the head the landing proof verified instead.
  const state = parseIssueExecutionState({
    status: "pending",
    currentStageId: stageId,
    currentStageIndex: 0,
    currentStageType: "review",
    currentParticipant: agent(reviewerAgentId),
    returnAssignee: null,
    completedStageIds: [],
    lastDecisionId: decisionId,
    lastDecisionOutcome: "approved",
    pendingSince: round,
    delivery: { headSha: headB },
  });
  const written = (uncertified: unknown) => ({ ...state, approvalStatus: { finalDeliveryUncertified: uncertified } });
  const roundBinding = { reviewRoundStartedAt: new Date(round) };

  it("binds the decision to the verified landed head of its own first-verdict tag, not the round's recorded head", () => {
    expect(certifiedExecutionDecisionBinding(state, written({ decisionId, headSha: headA, mergeCommitSha: "c".repeat(40) }), decisionId))
      .toEqual({ deliveredHeadSha: headA, ...roundBinding });
  });

  it.each([
    ["the tag belongs to another decision", { decisionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", headSha: headA }],
    ["the tag's head is not a full 40-hex SHA", { decisionId, headSha: "abc1234" }],
    ["the tag carries no head", { decisionId, reason: "merged-before-verdict: every linked pull_request work product merged" }],
    ["there is no tag", undefined],
  ])("keeps the state's recorded head when %s", (_label, uncertified) => {
    expect(certifiedExecutionDecisionBinding(state, written(uncertified), decisionId))
      .toEqual({ deliveredHeadSha: headB, ...roundBinding });
  });

  it("still binds a certified final delivery first", () => {
    const certified = { ...state, approvalStatus: { finalDeliveryUncertified: { decisionId, headSha: headA }, finalDelivery: { decisionId, headSha: headB } } };
    expect(certifiedExecutionDecisionBinding(state, certified, decisionId)).toEqual({ deliveredHeadSha: headB, ...roundBinding });
  });
});
