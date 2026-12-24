import { describe, expect, it } from "vitest";
import {
  applyIssueExecutionPolicyTransition,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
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
    })).toThrow(HttpError);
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
    });
    expect(result.decision?.outcome).not.toBe("cancelled");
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
