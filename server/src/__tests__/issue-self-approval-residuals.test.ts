import type { IssueExecutionState } from "@paperclipai/shared";
  it("re-pends a second self-approved stage instead of treating it as completed", () => {
    const policy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
    ]);
    const [stage1, stage2] = policy.stages;
    const result = applyBoardStageDecision({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: ctoUserId,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: stage2!.id,
          currentStageIndex: 1,
          currentStageType: "approval",
          currentParticipant: { type: "user", agentId: null, userId: ctoUserId },
          returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
          deliveryAuthor: null,
          completedStageIds: [stage1!.id, stage2!.id],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      decision: "approved",
      commentBody: "Board: replacing the self-approvals",
      actorUserId: boardUserId,
      selfApprovedStageIds: new Set([stage1!.id, stage2!.id]),
      decidedStageIds: [],
      durableApprovalIds: new Map(),
    });
    expect(result.decision.stageId).toBe(stage1!.id);
    // Only the stage the board just decided stays completed; the other
    // self-approved stage must be decided again, so it is pending again.
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentStageId: stage2!.id,
      completedStageIds: [stage1!.id],
    });
  });

    } as unknown as IssueExecutionState;