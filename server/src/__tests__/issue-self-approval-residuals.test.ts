import { describe, expect, it } from "vitest";
import type { IssueExecutionState } from "@paperclipai/shared";
import { agents, type Db } from "@paperclipai/db";
import {
  applyBoardStageDecision,
  applyExecutionPolicyReArm,
  applyIssueExecutionPolicyTransition,
  listCurrentPolicyApprovedStageIds,
  normalizeIssueExecutionPolicy,
} from "../services/issue-execution-policy.js";
import { evaluateCertificateProvenance } from "../services/release-ladder.js";
import { assertSubject } from "../services/review-entry-precondition.js";

const coderAgentId = "11111111-1111-4111-8111-111111111111";
const qaAgentId = "22222222-2222-4222-8222-222222222222";
const deliveredAgentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const secondReviewerAgentId = "44444444-4444-4444-8444-444444444444";
const ctoUserId = "cto-user";
const boardUserId = "board-user";
const companyId = "55555555-5555-4555-8555-555555555555";
const issueId = "66666666-6666-4666-8666-666666666666";

function makePolicy(
  stages: Array<{
    type: "review" | "approval";
    participants: Array<{ type: "agent" | "user"; agentId?: string; userId?: string }>;
  }>,
  extra?: Record<string, unknown>,
) {
  return normalizeIssueExecutionPolicy({ ...extra, stages })!;
}

describe("durable approval reuse excludes agents on the delivery list (P17)", () => {
  it("does not count an approval whose only delivery link is deliveredByAgentIds", () => {
    const policy = makePolicy([
      {
        type: "review",
        participants: [
          { type: "agent", agentId: deliveredAgentId },
          { type: "agent", agentId: qaAgentId },
        ],
      },
    ]);
    const stageId = policy.stages[0]!.id;
    const base = {
      issue: {
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        createdByAgentId: null,
        executionState: { deliveredByAgentIds: [deliveredAgentId] },
      },
      policy,
      boardDecisionParticipants: new Map(),
      closer: { type: "agent" as const, agentId: coderAgentId, userId: null },
    };
    const row = (actorAgentId: string) => ({
      id: `decision-${actorAgentId}`,
      stageId,
      stageType: "review",
      outcome: "approved",
      actorAgentId,
      actorUserId: null,
      createdAt: new Date("2026-11-12T19:09:34Z"),
    });

    expect(listCurrentPolicyApprovedStageIds({ ...base, decisions: [row(deliveredAgentId)] })).toEqual([]);
    // Control: an independent participant's approval still counts.
    expect(listCurrentPolicyApprovedStageIds({ ...base, decisions: [row(qaAgentId)] })).toEqual([stageId]);
  });
});

// A minimal Db stand-in: decision rows come from the fixture, and every agent
// actor resolves to a current, active agent of the card's company so only the
// authorship checks in release-ladder can refuse.
function fakeDb(decisions: Array<Record<string, unknown>>): Db {
  return {
    select: () => {
      let rows: Array<Record<string, unknown>> = decisions;
      const builder: Record<string, unknown> = {
        from: (table: unknown) => {
          rows = table === agents ? [{ companyId, status: "active" }] : decisions;
          return builder;
        },
        where: () => builder,
        innerJoin: () => builder,
        then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      };
      return builder;
    },
  } as unknown as Db;
}

function certificateRow(input: {
  createdByAgentId?: string | null;
  executionState: Record<string, unknown>;
}) {
  return {
    id: issueId,
    companyId,
    identifier: null,
    createdByAgentId: input.createdByAgentId ?? null,
    createdByUserId: null,
    assigneeAgentId: coderAgentId,
    assigneeUserId: null,
    executionState: input.executionState,
    executionPolicy: {
      returnAssigneeAgentId: coderAgentId,
      stages: [{ id: "stage-1" }, { id: "stage-2" }],
    },
  };
}

function decision(input: {
  id: string;
  stageId: string;
  actorAgentId: string;
  createdAt?: string;
}) {
  return {
    id: input.id,
    stageId: input.stageId,
    outcome: "approved",
    actorAgentId: input.actorAgentId,
    actorUserId: null,
    createdAt: new Date(input.createdAt ?? "2026-11-12T19:09:34Z"),
  };
}

describe("certified delivery provenance (P34, P35, P37)", () => {
  it("refuses a certified decision made by an agent recorded only in the delivery list (P34)", async () => {
    const cert = decision({ id: "cert", stageId: "stage-1", actorAgentId: deliveredAgentId });
    const row = certificateRow({
      executionState: {
        completedStageIds: ["stage-1"],
        deliveredByAgentIds: [deliveredAgentId],
      },
    });
    await expect(evaluateCertificateProvenance(fakeDb([cert]), row, "cert")).resolves.toContain(
      "made by someone who authored the work",
    );
  });

  it("refuses a certified decision made by the return assignee (P37)", async () => {
    const cert = decision({ id: "cert", stageId: "stage-1", actorAgentId: coderAgentId });
    const row = certificateRow({
      executionState: {
        completedStageIds: ["stage-1"],
        returnAssignee: { type: "agent", agentId: coderAgentId },
      },
    });
    await expect(evaluateCertificateProvenance(fakeDb([cert]), row, "cert")).resolves.toContain(
      "made by someone who authored the work",
    );
  });

  it("refuses when another completed stage's latest decision is by a work author (P35)", async () => {
    const cert = decision({ id: "cert", stageId: "stage-1", actorAgentId: qaAgentId });
    const other = decision({
      id: "other",
      stageId: "stage-2",
      actorAgentId: coderAgentId,
      createdAt: "2026-11-12T20:09:34Z",
    });
    const row = certificateRow({
      executionState: {
        completedStageIds: ["stage-1", "stage-2"],
        returnAssignee: { type: "agent", agentId: coderAgentId },
      },
    });
    await expect(evaluateCertificateProvenance(fakeDb([cert, other]), row, "cert")).resolves.toContain(
      "the latest decision of stage stage-2: made by someone who authored the work",
    );
  });

  it("refuses a certified decision made by the card's creator user (L04 seam)", async () => {
    const cert = {
      id: "cert-user",
      stageId: "stage-1",
      outcome: "approved",
      actorAgentId: null,
      actorUserId: "creator-user",
      createdAt: new Date("2026-11-12T19:09:34Z"),
    };
    const row = {
      ...certificateRow({
        executionState: {
          completedStageIds: ["stage-1"],
          returnAssignee: { type: "agent", agentId: coderAgentId },
        },
      }),
      createdByUserId: "creator-user",
    };
    await expect(evaluateCertificateProvenance(fakeDb([cert]), row, "cert-user")).resolves.toContain(
      "made by someone who authored the work",
    );
  });

  it("does not re-judge the certified decision's own stage from a later row", async () => {
    const cert = decision({ id: "cert", stageId: "stage-1", actorAgentId: qaAgentId });
    const later = decision({
      id: "later",
      stageId: "stage-1",
      actorAgentId: coderAgentId,
      createdAt: "2026-11-12T21:09:34Z",
    });
    const row = certificateRow({
      executionState: {
        completedStageIds: ["stage-1"],
        returnAssignee: { type: "agent", agentId: coderAgentId },
      },
    });
    await expect(evaluateCertificateProvenance(fakeDb([cert, later]), row, "cert")).resolves.toBeNull();
  });

  it("accepts a certified decision by an independent reviewer (control)", async () => {
    const cert = decision({ id: "cert", stageId: "stage-1", actorAgentId: qaAgentId });
    const row = certificateRow({
      executionState: {
        completedStageIds: ["stage-1"],
        returnAssignee: { type: "agent", agentId: coderAgentId },
      },
    });
    await expect(evaluateCertificateProvenance(fakeDb([cert]), row, "cert")).resolves.toBeNull();
  });
});

describe("board replacement of a self-approved first stage on a two-stage card", () => {
  it("replaces stage 1 first, then decides stage 2 on the next board decision", () => {
    const policy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
    ]);
    const [stage1, stage2] = policy.stages;
    // Stage 1 was self-approved (its durable row is not reusable) and the card
    // has already moved on to stage 2.
    const first = applyBoardStageDecision({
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
          currentStageAttemptId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
          deliveryAuthor: null,
          completedStageIds: [stage1!.id],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      decision: "approved",
      commentBody: "Board: replacing the self-approval of stage 1",
      actorUserId: boardUserId,
      selfApprovedStageIds: new Set([stage1!.id]),
      decidedStageIds: [],
      durableApprovalIds: new Map(),
    });

    expect(first.decision).toMatchObject({ stageId: stage1!.id, outcome: "approved" });
    expect(first.targetStage.id).toBe(stage1!.id);
    expect(first.displacedParticipant).toBeNull();
    expect(first.reconciledDecisionId).toBeNull();
    // Stage 2 stays pending for its own participant; stage 1 is completed by
    // the board's fresh decision, not by the durable self-approval row.
    expect(first.patch.executionState).toMatchObject({
      status: "pending",
      currentStageId: stage2!.id,
      currentStageAttemptId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      currentParticipant: { type: "user", userId: ctoUserId, agentId: null },
      completedStageIds: [stage1!.id],
    });

    const second = applyBoardStageDecision({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: ctoUserId,
        executionPolicy: policy,
        executionState: first.patch.executionState as Record<string, unknown>,
      },
      policy,
      decision: "approved",
      commentBody: "Board: approving stage 2",
      actorUserId: boardUserId,
    });

    expect(second.decision).toMatchObject({ stageId: stage2!.id, outcome: "approved" });
    expect(second.patch.status).toBe("in_progress");
    expect(second.patch.assigneeAgentId).toBe(coderAgentId);
    expect(second.patch.executionState).toMatchObject({
      status: "completed",
      completedStageIds: [stage1!.id, stage2!.id],
    });
  });

  it("does not leave a replaced self-approved stage in skippedStageIds", () => {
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
          completedStageIds: [],
          skippedStageIds: [stage1!.id],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      decision: "approved",
      commentBody: "Board: replacing the self-approval of stage 1",
      actorUserId: boardUserId,
      selfApprovedStageIds: new Set([stage1!.id]),
    });
    expect(result.decision.stageId).toBe(stage1!.id);
    const state = result.patch.executionState as { skippedStageIds?: string[]; completedStageIds?: string[] };
    expect(state.completedStageIds).toContain(stage1!.id);
    expect(state.skippedStageIds ?? []).not.toContain(stage1!.id);
  });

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

  it("targets the replacement stage even when the current stage carries a durable approval", () => {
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
          completedStageIds: [stage1!.id],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      decision: "approved",
      commentBody: "Board: replacing the self-approval of stage 1",
      actorUserId: boardUserId,
      selfApprovedStageIds: new Set([stage1!.id]),
      decidedStageIds: [stage2!.id],
      durableApprovalIds: new Map([[stage2!.id, "durable-stage-2"]]),
    });
    // The board's fresh decision replaces stage 1; it is not reconciled from
    // stage 2's durable row.
    expect(result.decision.stageId).toBe(stage1!.id);
    expect(result.reconciledDecisionId).toBeNull();
  });
});

describe("seating a reviewer skips agents on the delivery list", () => {
  it("seats the next allowed reviewer when a board approval advances the ladder", () => {
    const policy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      {
        type: "review",
        participants: [
          { type: "agent", agentId: deliveredAgentId },
          { type: "agent", agentId: secondReviewerAgentId },
        ],
      },
    ]);
    const [stage1, stage2] = policy.stages;
    const result = applyBoardStageDecision({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: stage1!.id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId, userId: null },
          returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
          deliveryAuthor: null,
          deliveredByAgentIds: [deliveredAgentId],
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      decision: "approved",
      commentBody: "Board: approving stage 1",
      actorUserId: boardUserId,
    });

    expect(result.patch.assigneeAgentId).toBe(secondReviewerAgentId);
    expect(result.patch.executionState).toMatchObject({
      currentStageId: stage2!.id,
      currentParticipant: { type: "agent", agentId: secondReviewerAgentId, userId: null },
    });
  });

  it("fails clearly when every configured reviewer is on the delivery list", () => {
    const policy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      { type: "review", participants: [{ type: "agent", agentId: deliveredAgentId }] },
    ]);
    const [stage1] = policy.stages;
    expect(() =>
      applyBoardStageDecision({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: stage1!.id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId, userId: null },
            returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
            deliveryAuthor: null,
            deliveredByAgentIds: [deliveredAgentId],
            completedStageIds: [],
            skippedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            changesRequestedCount: 0,
          },
        },
        policy,
        decision: "approved",
        commentBody: "Board: approving stage 1",
        actorUserId: boardUserId,
      }),
    ).toThrow(/No eligible review participant is configured.*delivered/);
  });

  it("seats the next allowed reviewer when the delivered agent is recorded only as delivery author", () => {
    const policy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      {
        type: "review",
        participants: [
          { type: "agent", agentId: deliveredAgentId },
          { type: "agent", agentId: secondReviewerAgentId },
        ],
      },
    ]);
    const [stage1] = policy.stages;
    const result = applyBoardStageDecision({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: stage1!.id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId, userId: null },
          returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
          deliveryAuthor: { type: "agent", agentId: deliveredAgentId, userId: null },
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      decision: "approved",
      commentBody: "Board: approving stage 1",
      actorUserId: boardUserId,
    });

    expect(result.patch.assigneeAgentId).toBe(secondReviewerAgentId);
  });

  it("seats the first eligible participant when nobody on the stage delivered", () => {
    const thirdAgentId = "99999999-9999-4999-8999-999999999999";
    const policy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      {
        type: "review",
        participants: [
          { type: "agent", agentId: secondReviewerAgentId },
          { type: "agent", agentId: thirdAgentId },
        ],
      },
    ]);
    const [stage1] = policy.stages;
    const result = applyBoardStageDecision({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: stage1!.id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId, userId: null },
          returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
          deliveryAuthor: null,
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      decision: "approved",
      commentBody: "Board: approving stage 1",
      actorUserId: boardUserId,
    });

    expect(result.patch.assigneeAgentId).toBe(secondReviewerAgentId);
  });

  it("seats the next allowed reviewer when a delivery first arms the stage", () => {
    const policy = makePolicy(
      [
        {
          type: "review",
          participants: [
            { type: "agent", agentId: deliveredAgentId },
            { type: "agent", agentId: secondReviewerAgentId },
          ],
        },
      ],
      { returnAssigneeAgentId: coderAgentId },
    );
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: { deliveredByAgentIds: [deliveredAgentId] },
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: "Delivering for review",
    });

    expect(result.patch.assigneeAgentId).toBe(secondReviewerAgentId);
    expect(result.patch.executionState).toMatchObject({
      currentParticipant: { type: "agent", agentId: secondReviewerAgentId, userId: null },
    });
  });

  it("seats the next allowed reviewer when a participant approval advances the ladder", () => {
    const policy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      {
        type: "review",
        participants: [
          { type: "agent", agentId: deliveredAgentId },
          { type: "agent", agentId: secondReviewerAgentId },
        ],
      },
    ]);
    const [stage1, stage2] = policy.stages;
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: stage1!.id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId, userId: null },
          returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
          deliveryAuthor: null,
          deliveredByAgentIds: [deliveredAgentId],
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Approving stage 1",
    });

    expect(result.decision).toMatchObject({ stageId: stage1!.id, outcome: "approved" });
    expect(result.patch.assigneeAgentId).toBe(secondReviewerAgentId);
    expect(result.patch.executionState).toMatchObject({
      currentStageId: stage2!.id,
      currentParticipant: { type: "agent", agentId: secondReviewerAgentId, userId: null },
    });
  });

  it("names the next allowed participant as displaced when a board decision has no seated participant", () => {
    const policy = makePolicy([
      {
        type: "review",
        participants: [
          { type: "agent", agentId: deliveredAgentId },
          { type: "agent", agentId: secondReviewerAgentId },
        ],
      },
    ]);
    const [stage1] = policy.stages;
    const result = applyBoardStageDecision({
      issue: {
        status: "in_review",
        assigneeAgentId: secondReviewerAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: stage1!.id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: null,
          returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
          deliveryAuthor: null,
          deliveredByAgentIds: [deliveredAgentId],
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      decision: "approved",
      commentBody: "Board: approving the only stage",
      actorUserId: boardUserId,
    });

    expect(result.displacedParticipant).toEqual({
      type: "agent",
      agentId: secondReviewerAgentId,
      userId: null,
    });
  });
  it("seats the next allowed reviewer when a re-arm re-seats the stage", () => {
    const policy = makePolicy([
      {
        type: "review",
        participants: [
          { type: "agent", agentId: deliveredAgentId },
          { type: "agent", agentId: secondReviewerAgentId },
        ],
      },
    ]);
    const state = {
      status: "pending",
      currentStageId: policy.stages[0]!.id,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: deliveredAgentId, userId: null },
      returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
      deliveryAuthor: null,
      deliveredByAgentIds: [deliveredAgentId],
      reviewRequest: null,
      completedStageIds: [],
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      changesRequestedCount: 0,
    } as unknown as IssueExecutionState;
    const result = applyExecutionPolicyReArm({
      issue: {
        status: "in_review",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: state as unknown as Record<string, unknown>,
      },
      policy,
      executionState: state,
    });
    expect(result.patch.assigneeAgentId).toBe(secondReviewerAgentId);
    expect(result.patch.executionState).toMatchObject({
      currentParticipant: { type: "agent", agentId: secondReviewerAgentId, userId: null },
    });
  });

  it("seats the next allowed reviewer when the seated participant is not a stage participant", () => {
    const outsiderAgentId = "12121212-1212-4212-8212-121212121212";
    const policy = makePolicy([
      {
        type: "review",
        participants: [
          { type: "agent", agentId: deliveredAgentId },
          { type: "agent", agentId: secondReviewerAgentId },
        ],
      },
    ]);
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: outsiderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0]!.id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: outsiderAgentId, userId: null },
          returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
          deliveryAuthor: null,
          deliveredByAgentIds: [deliveredAgentId],
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
    });
    expect(result.patch.assigneeAgentId).toBe(secondReviewerAgentId);
    expect(result.patch.executionState).toMatchObject({
      currentParticipant: { type: "agent", agentId: secondReviewerAgentId, userId: null },
    });
  });

  it("seats the next allowed reviewer when the stage has no seated participant", () => {
    const policy = makePolicy([
      {
        type: "review",
        participants: [
          { type: "agent", agentId: deliveredAgentId },
          { type: "agent", agentId: secondReviewerAgentId },
        ],
      },
    ]);
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: deliveredAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0]!.id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: null,
          returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
          deliveryAuthor: null,
          deliveredByAgentIds: [deliveredAgentId],
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
    });
    expect(result.patch.assigneeAgentId).toBe(secondReviewerAgentId);
    expect(result.patch.executionState).toMatchObject({
      currentParticipant: { type: "agent", agentId: secondReviewerAgentId, userId: null },
    });
  });

  it("keeps the next review seat with an allowed reviewer after a changes-requested bounce", () => {
    const policy = makePolicy([
      {
        type: "review",
        participants: [
          { type: "agent", agentId: deliveredAgentId },
          { type: "agent", agentId: qaAgentId },
          { type: "agent", agentId: secondReviewerAgentId },
        ],
      },
    ]);
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0]!.id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId, userId: null },
          returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
          deliveryAuthor: null,
          deliveredByAgentIds: [deliveredAgentId],
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        },
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Please revise",
    });
    expect(result.decision).toMatchObject({ outcome: "changes_requested" });
    expect(result.patch.executionState).toMatchObject({
      currentParticipant: { type: "agent", agentId: qaAgentId, userId: null },
    });
  });
});

describe("conditional first review entry on a reset card", () => {
  const workspaceId = "77777777-7777-4777-8777-777777777777";
  const runId = "88888888-8888-4888-8888-888888888888";

  function subject(executionState: Record<string, unknown>) {
    const executionPolicy = {
      mode: "normal",
      stages: [
        {
          id: "99999999-9999-4999-8999-999999999999",
          type: "review",
          participants: [{ type: "agent", agentId: qaAgentId }],
        },
      ],
    };
    const issue = {
      statusVersion: 3,
      executionWorkspaceId: workspaceId,
      executionPolicy,
      executionState,
      assigneeAgentId: coderAgentId,
      assigneeUserId: null,
      executionRunId: runId,
      checkoutRunId: runId,
      deliveryRequirement: "record_only",
      completedAt: null,
      cancelledAt: null,
      status: "in_progress",
    };
    const expected = {
      expectedStatusVersion: 3,
      expectedExecutionWorkspaceId: workspaceId,
      expectedExecutionPolicy: executionPolicy,
      expectedExecutionState: executionState,
    };
    return { issue, expected };
  }

  it("treats a delivery-history-only state as never entered", () => {
    const { issue, expected } = subject({ deliveredByAgentIds: [deliveredAgentId] });
    expect(() =>
      assertSubject(
        issue as never,
        expected as never,
        { agentId: coderAgentId, userId: null, runId },
      ),
    ).not.toThrow();
  });

  it("still refuses a state with a live pending stage", () => {
    const { issue, expected } = subject({
      status: "pending",
      currentStageId: "99999999-9999-4999-8999-999999999999",
      deliveredByAgentIds: [deliveredAgentId],
    });
    expect(() =>
      assertSubject(
        issue as never,
        expected as never,
        { agentId: coderAgentId, userId: null, runId },
      ),
    ).toThrow(/never-entered review ladder/);
  });
});
