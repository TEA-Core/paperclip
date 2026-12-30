import { describe, expect, it } from "vitest";
import {
  applyIssueExecutionPolicyTransition,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
  SUPERSEDED_DELIVERY_PROOF_UNVERIFIED_CODE,
  type SupersededDeliveryProof,
} from "../services/issue-execution-policy.ts";
import { ladderIsTerminallyApproved, shouldPublishApprovalStatus } from "../services/merge-arming.ts";
import { HttpError } from "../errors.js";

const coderAgentId = "11111111-1111-4111-8111-111111111111";
const qaAgentId = "22222222-2222-4222-8222-222222222222";
const ctoUserId = "cto-user";

function twoStagePolicy() {
  return normalizeIssueExecutionPolicy({
    stages: [
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
    ],
  })!;
}

function pendingIssue(policy: ReturnType<typeof twoStagePolicy>) {
  return {
    status: "in_review",
    assigneeAgentId: qaAgentId,
    assigneeUserId: null,
    executionPolicy: policy,
    executionState: {
      status: "pending",
      currentStageId: policy.stages[0].id,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
      deliveryAuthor: { type: "agent", agentId: coderAgentId },
      completedStageIds: [],
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      changesRequestedCount: 2,
    },
  };
}

function pendingApprovalIssue(policy: ReturnType<typeof twoStagePolicy>) {
  const issue = pendingIssue(policy);
  return {
    ...issue,
    assigneeAgentId: null,
    assigneeUserId: ctoUserId,
    executionState: {
      ...issue.executionState,
      currentStageId: policy.stages[1].id,
      currentStageIndex: 1,
      currentStageType: "approval",
      currentParticipant: { type: "user", userId: ctoUserId },
      completedStageIds: [policy.stages[0].id],
    },
  };
}

describe("SUP-28073 superseded terminal encoding", () => {
  it("participant cancelled with comment records outcome cancelled, passes no later stage, wakes nobody", () => {
    const policy = twoStagePolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: pendingIssue(policy),
      policy,
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Superseded: payload landed via sibling card; no changes requested.",
      supersededCloseEligible: true,
      supersededDeliveryProof: { verified: true },
    });
    expect(result.decision).toMatchObject({ stageId: policy.stages[0].id, outcome: "cancelled" });
    expect(result.workflowControlledAssignment).toBeUndefined();
    const state = result.patch.executionState as Record<string, unknown>;
    expect(state.lastDecisionOutcome).toBe("cancelled");
    expect(state.completedStageIds).toEqual([]);
    expect(state.currentStageId).toBeNull();
    expect(state.changesRequestedCount).toBe(2);
    expect(result.patch.status).toBeUndefined();
  });

  it("requires a comment", () => {
    const policy = twoStagePolicy();
    expect(() => applyIssueExecutionPolicyTransition({
      issue: pendingIssue(policy),
      policy,
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "  ",
      supersededCloseEligible: true,
      supersededDeliveryProof: { verified: true },
    })).toThrow(HttpError);
  });

  it.each([
    ["declaration_missing", undefined],
    ["card_repository_unresolvable", { verified: false, reason: "card_repository_unresolvable" }],
    ["other_repository", { verified: false, reason: "other_repository", cardRepository: "acme/web" }],
    ["not_linked_to_sibling_or_parent", { verified: false, reason: "not_linked_to_sibling_or_parent" }],
    ["not_merged", { verified: false, reason: "not_merged" }],
    ["github_unreadable", { verified: false, reason: "github_unreadable" }],
  ] as const)("refuses an eligible close whose proof is %s instead of coercing to changes_requested", (_label, proof) => {
    const policy = twoStagePolicy();
    let thrown: unknown;
    try {
      applyIssueExecutionPolicyTransition({
        issue: pendingIssue(policy),
        policy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Superseded by sibling delivery.",
        supersededCloseEligible: true,
        ...(proof ? { supersededDeliveryProof: proof as SupersededDeliveryProof } : {}),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    expect((thrown as HttpError).status).toBe(422);
    expect((thrown as HttpError).details).toMatchObject({ code: SUPERSEDED_DELIVERY_PROOF_UNVERIFIED_CODE, reason: _label });
    expect((thrown as HttpError).message).toContain("supersededByPullRequest");
  });

  it("refuses the missing proof before the missing comment", () => {
    const policy = twoStagePolicy();
    let thrown: unknown;
    try {
      applyIssueExecutionPolicyTransition({
        issue: pendingIssue(policy),
        policy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "   ",
        supersededCloseEligible: true,
      });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as HttpError).status).toBe(422);
    expect((thrown as HttpError).details).toMatchObject({
      code: SUPERSEDED_DELIVERY_PROOF_UNVERIFIED_CODE,
      reason: "declaration_missing",
    });
  });

  it("names the card's repository when the declaration points at another one", () => {
    const policy = twoStagePolicy();
    expect(() => applyIssueExecutionPolicyTransition({
      issue: pendingIssue(policy),
      policy,
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Superseded by sibling delivery.",
      supersededCloseEligible: true,
      supersededDeliveryProof: { verified: false, reason: "other_repository", cardRepository: "acme/web" },
    })).toThrow(/acme\/web/);
  });

  it("ineligible card keeps today's changes_requested coercion", () => {
    const policy = twoStagePolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: pendingIssue(policy),
      policy,
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "cancel please",
      supersededCloseEligible: false,
    });
    expect(result.decision?.outcome).toBe("changes_requested");
    const state = result.patch.executionState as Record<string, unknown>;
    expect(state.lastDecisionOutcome).toBe("changes_requested");
  });

  it("approval-stage participant keeps today's changes_requested coercion", () => {
    const policy = twoStagePolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: pendingApprovalIssue(policy),
      policy,
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { userId: ctoUserId },
      commentBody: "cancel please",
      supersededCloseEligible: true,
      supersededDeliveryProof: { verified: true },
    });
    expect(result.decision?.outcome).toBe("changes_requested");
    const state = result.patch.executionState as Record<string, unknown>;
    expect(state.lastDecisionOutcome).toBe("changes_requested");
  });

  it("board override path never records the superseded encoding", () => {
    const policy = twoStagePolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: pendingIssue(policy),
      policy,
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      allowBoardOverride: true,
      commentBody: "board close",
      supersededCloseEligible: true,
      supersededDeliveryProof: { verified: true },
    });
    expect(result.decision?.outcome).not.toBe("cancelled");
  });

  it("second review stage: whole resulting state and whole decision match the literal encoding", () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: coderAgentId }] },
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ],
    })!;
    const [firstStage, secondStage, approvalStage] = policy.stages;
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: secondStage.id,
          currentStageAttemptId: "99999999-9999-4999-8999-999999999999",
          currentStageIndex: 1,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          deliveryAuthor: { type: "agent", agentId: coderAgentId },
          reviewRequest: { instructions: "Review the superseding delivery" },
          completedStageIds: [firstStage.id],
          skippedStageIds: [approvalStage.id],
          lastDecisionId: "88888888-8888-4888-8888-888888888888",
          lastDecisionOutcome: "changes_requested",
          changesRequestedCount: 3,
          pendingSince: "2026-12-20T00:00:00.000Z",
          completedStageRounds: { [firstStage.id]: "2026-12-19T00:00:00.000Z" },
          deliveredHeadSha: "d".repeat(40),
          bouncedHeadSha: "b".repeat(40),
          stallHandoff: {
            stageId: secondStage.id,
            arbiterAgentId: "77777777-7777-4777-8777-777777777777",
            fromParticipant: { type: "agent", agentId: coderAgentId },
            changesRequestedCount: 3,
            signals: [],
            handedOffAt: "2026-12-20T01:00:00.000Z",
          },
          approvalStatus: { approvedHeadSha: "a".repeat(40) },
          delivery: { branch: "SUP-28055-sibling", headSha: "d".repeat(40) },
          childCarrierClaim: { carrierIssueId: "66666666-6666-4666-8666-666666666666" },
        },
      },
      policy,
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Superseded: payload landed via sibling card; no changes requested.",
      supersededCloseEligible: true,
      supersededDeliveryProof: { verified: true },
    });
    expect(result.decision).toEqual({
      stageId: secondStage.id,
      stageType: "review",
      outcome: "cancelled",
      body: "Superseded: payload landed via sibling card; no changes requested.",
    });
    expect(result.patch.executionState).toEqual({
      status: "completed",
      currentStageId: null,
      currentStageAttemptId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: { type: "agent", agentId: coderAgentId },
      deliveryAuthor: { type: "agent", agentId: coderAgentId },
      reviewRequest: null,
      completedStageIds: [firstStage.id],
      skippedStageIds: [approvalStage.id],
      lastDecisionId: "88888888-8888-4888-8888-888888888888",
      lastDecisionOutcome: "cancelled",
      monitor: null,
      changesRequestedCount: 3,
      approvalStatus: { approvedHeadSha: "a".repeat(40) },
      delivery: { branch: "SUP-28055-sibling", headSha: "d".repeat(40) },
      childCarrierClaim: { carrierIssueId: "66666666-6666-4666-8666-666666666666" },
      deliveredHeadSha: "d".repeat(40),
      deliveredByAgentIds: [coderAgentId],
    });
    expect(result.workflowControlledAssignment).toBeUndefined();
  });

  it("state without an approvalStatus subtree stays without it, not an empty object", () => {
    const policy = twoStagePolicy();
    const issue = pendingIssue(policy);
    const result = applyIssueExecutionPolicyTransition({
      issue,
      policy,
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Superseded by sibling delivery.",
      supersededCloseEligible: true,
      supersededDeliveryProof: { verified: true },
    });
    const state = result.patch.executionState as Record<string, unknown>;
    expect(state.approvalStatus).toBeUndefined();
    expect(state.approvalStatus).not.toEqual({});
    expect(result.decision?.outcome).toBe("cancelled");
  });

  it("comment with surrounding spaces is stored trimmed in the decision body", () => {
    const policy = twoStagePolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: pendingIssue(policy),
      policy,
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "   Superseded by sibling delivery.   ",
      supersededCloseEligible: true,
      supersededDeliveryProof: { verified: true },
    });
    expect(result.decision?.body).toBe("Superseded by sibling delivery.");
  });

  it("cancelled record grants no approval consumer anything", () => {
    const policy = twoStagePolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: pendingIssue(policy),
      policy,
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Superseded by sibling delivery.",
      supersededCloseEligible: true,
      supersededDeliveryProof: { verified: true },
    });
    const state = result.patch.executionState as { completedStageIds?: string[]; lastDecisionOutcome?: string | null };
    // Merge stamp publisher gate.
    expect(shouldPublishApprovalStatus(result.decision)).toBe(false);
    // Stamp ladder / merge-arming gate.
    expect(ladderIsTerminallyApproved(policy, state)).toBe(false);
    // State validator accepts the new outcome without reading it as approved.
    const parsed = parseIssueExecutionState(result.patch.executionState);
    expect(parsed?.lastDecisionOutcome).toBe("cancelled");
  });
});
