import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  approvals,
  chatConversations,
  chatEndpoints,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  toolActionDeliveries,
  toolActionRequests,
  toolApplications,
  toolConnections,
  toolInvocations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import type { Issue } from "@paperclipai/shared";
import {
  createAttentionReadTiming,
  type AttentionReviewLivenessSubPhase,
} from "../services/attention-read-timing.js";
import { loadIdleExternalChatIssueIds } from "../services/attention-feed-presentation.js";
import { loadAttentionSourceLanes } from "../services/attention-source-lanes.js";
import {
  loadConsolidatedReviewAttentionFacts,
  loadSharedAttentionLivenessFacts,
} from "../services/issue-review-attention-queries.js";
import { issueService } from "../services/issues.js";
import {
  classifyIssueGraphLiveness,
  classifyIssueReviewPaths,
  createIssueReviewPathClassifier,
} from "../services/recovery/issue-graph-liveness.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres review attention tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// The inferred list() return type drops the attention fields that its rows carry at runtime.
type IssueServiceWithListProjection = Omit<ReturnType<typeof issueService>, "list"> & {
  list(
    ...args: Parameters<ReturnType<typeof issueService>["list"]>
  ): Promise<Array<Awaited<ReturnType<ReturnType<typeof issueService>["list"]>>[number] & Pick<Issue, "reviewAttention">>>;
};

describeEmbeddedPostgres("issue review attention", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: IssueServiceWithListProjection;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-review-attention-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 30_000);

  afterEach(async () => {
    await db.delete(toolActionDeliveries);
    await db.delete(toolActionRequests);
    await db.delete(toolInvocations);
    await db.delete(chatConversations);
    await db.delete(chatEndpoints);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(issueThreadInteractions);
    await db.delete(issueApprovals);
    await db.delete(approvals);
    await db.delete(issueRecoveryActions);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Review Attention Co",
      issuePrefix: "RVA",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Review Agent",
      role: "engineer",
      status: "idle",
    });
    return { companyId, agentId };
  }

  async function insertReview(input: {
    companyId: string;
    agentId: string;
    identifier: string;
    assigneeUserId?: string | null;
    executionState?: Record<string, unknown> | null;
    monitorNextCheckAt?: Date | null;
    executionPolicy?: Record<string, unknown> | null;
    lastStatusDecisionId?: string | null;
  }) {
    const id = randomUUID();
    await db.insert(issues).values({
      id,
      companyId: input.companyId,
      identifier: input.identifier,
      title: input.identifier,
      status: "in_review",
      priority: "medium",
      assigneeAgentId: input.assigneeUserId ? null : input.agentId,
      assigneeUserId: input.assigneeUserId ?? null,
      executionState: input.executionState ?? null,
      monitorNextCheckAt: input.monitorNextCheckAt ?? null,
      executionPolicy: input.executionPolicy ?? null,
      lastStatusDecisionId: input.lastStatusDecisionId ?? null,
    });
    return id;
  }

  it("surfaces a pathless agent-owned review as stalled and a queued recovery as covered", async () => {
    const { companyId, agentId } = await seed();
    const issueId = await insertReview({ companyId, agentId, identifier: "RVA-1" });

    let row = (await svc.list(companyId, { status: "in_review" })).find((issue) => issue.id === issueId);
    expect(row?.reviewAttention).toMatchObject({
      state: "stalled",
      paths: [],
    });
    expect(row?.reviewAttention?.reason).toContain("no participant, interaction, approval");

    const recoveryIdempotencyKey = `issue_review_path_lost:${issueId}:fingerprint`;
    const recoveryWake = {
      companyId,
      agentId,
      source: "automation",
      reason: "issue_review_path_lost",
      status: "queued",
      payload: { issueId },
      idempotencyKey: recoveryIdempotencyKey,
    };
    await db.insert(agentWakeupRequests).values(recoveryWake);
    await expect(db.insert(agentWakeupRequests).values(recoveryWake)).rejects.toMatchObject({
      cause: {
        code: "23505",
        constraint_name: "agent_wakeup_requests_review_path_recovery_idempotency_uq",
      },
    });

    row = (await svc.list(companyId, { status: "in_review" })).find((issue) => issue.id === issueId);
    expect(row?.reviewAttention).toMatchObject({
      state: "covered",
      paths: [expect.objectContaining({ kind: "queued_wake", responder: "Review Agent" })],
    });
  });

  it("does not treat an exhausted review recovery action as a maintained path", async () => {
    const { companyId, agentId } = await seed();
    const deadAgentId = randomUUID();
    await db.insert(agents).values({
      id: deadAgentId,
      companyId,
      name: "Dead Reviewer",
      role: "engineer",
      status: "paused",
    });
    const deadParticipantState = {
      status: "pending",
      currentStageType: "review",
      currentStageIndex: 0,
      completedStageIds: [],
      currentParticipant: { type: "agent", agentId: deadAgentId },
    };
    const exhaustedIssueId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-EXHAUSTED",
      executionState: deadParticipantState,
    });
    const activeIssueId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-ACTIVE",
      executionState: deadParticipantState,
    });
    await db.insert(issueRecoveryActions).values([
      {
        companyId,
        sourceIssueId: exhaustedIssueId,
        kind: "review_stage_unarmed",
        status: "escalated",
        outcome: "exhausted",
        ownerType: "agent",
        ownerAgentId: deadAgentId,
        cause: "review_stage_armed_stranded",
        fingerprint: "review-stage-exhausted",
        evidence: {},
        nextAction: "Restore review path",
      },
      {
        companyId,
        sourceIssueId: activeIssueId,
        kind: "review_stage_unarmed",
        status: "active",
        outcome: null,
        ownerType: "agent",
        ownerAgentId: deadAgentId,
        cause: "review_stage_armed_stranded",
        fingerprint: "review-stage-active",
        evidence: {},
        nextAction: "Restore review path",
      },
    ]);

    const rows = await svc.list(companyId, { status: "in_review" });
    const byId = new Map(rows.map((row) => [row.id, row.reviewAttention]));
    expect(byId.get(exhaustedIssueId)).toMatchObject({ state: "stalled", paths: [] });
    expect(byId.get(exhaustedIssueId)?.reason).toContain("paused");
    expect(byId.get(activeIssueId)).toMatchObject({
      state: "covered",
      paths: [expect.objectContaining({ kind: "recovery" })],
    });
  });

  it("reports every healthy review path as covered", async () => {
    const { companyId, agentId } = await seed();
    const interactionIssueId = await insertReview({ companyId, agentId, identifier: "RVA-2" });
    const humanOnlyInteractionIssueId = await insertReview({ companyId, agentId, identifier: "RVA-2H" });
    const approvalIssueId = await insertReview({ companyId, agentId, identifier: "RVA-3" });
    const monitorIssueId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-4",
      monitorNextCheckAt: new Date(Date.now() + 60_000),
      executionPolicy: { monitor: { maxAttempts: 3 } },
    });
    const humanIssueId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-5",
      assigneeUserId: "board-user",
    });
    const participantIssueId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-6",
      // Armed within the participant grace window (SUP-15565) so a live
      // invokable participant is still a maintained execution_participant path.
      executionState: {
        status: "pending",
        currentParticipant: { type: "agent", agentId },
        pendingSince: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
      },
    });
    const activeRunIssueId = await insertReview({ companyId, agentId, identifier: "RVA-7" });
    const recoveryIssueId = await insertReview({ companyId, agentId, identifier: "RVA-8" });

    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: interactionIssueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Approve?" },
    });
    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: humanOnlyInteractionIssueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      resolverPolicyProvenance: "explicit",
      effectiveResolverPolicySource: "requested",
      payload: { version: 1, prompt: "Human review?" },
    });
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "request_board_approval",
      status: "pending",
      payload: { title: "Review" },
    });
    await db.insert(issueApprovals).values({ companyId, issueId: approvalIssueId, approvalId });
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { issueId: activeRunIssueId },
    });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: recoveryIssueId,
      kind: "missing_disposition",
      status: "active",
      ownerType: "agent",
      ownerAgentId: agentId,
      cause: "review_path_lost",
      fingerprint: "review-path",
      evidence: {},
      nextAction: "Restore review path",
    });

    const rows = await svc.list(companyId, { status: "in_review" });
    const byId = new Map(rows.map((row) => [row.id, row.reviewAttention]));
    const expectedKinds = new Map([
      [interactionIssueId, "interaction"],
      [humanOnlyInteractionIssueId, "interaction"],
      [approvalIssueId, "approval"],
      [monitorIssueId, "monitor"],
      [humanIssueId, "human_reviewer"],
      [participantIssueId, "execution_participant"],
      [activeRunIssueId, "active_run"],
      [recoveryIssueId, "recovery"],
    ]);

    for (const [issueId, kind] of expectedKinds) {
      expect(byId.get(issueId), kind).toMatchObject({
        state: "covered",
        paths: expect.arrayContaining([expect.objectContaining({ kind })]),
      });
    }
    expect(byId.get(interactionIssueId)?.paths).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "interaction", responder: "Review Agent" }),
    ]));
    expect(byId.get(approvalIssueId)?.paths).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "approval", responder: "Eligible approver" }),
    ]));
    expect(byId.get(humanOnlyInteractionIssueId)?.paths).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "interaction", responder: "Eligible responder" }),
    ]));
  });

  it("classifies an escalated human hold as stalled without loosening healthy reviews", async () => {
    const { companyId, agentId } = await seed();
    // Escalated hold: the card is parked on a human (assigneeUserId set, agent
    // assignee cleared) and that same human is the pending
    // executionState.currentParticipant, with the agent preserved as the return
    // assignee. Both user-shaped review paths resolve to the hold user, so none
    // of them is a maintained action path -> the hold is `stalled` (SUP-14806).
    const holdUserId = "esc-hold-user";
    const escalatedHoldIssueId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-ESC-1",
      assigneeUserId: holdUserId,
      executionState: {
        status: "pending",
        currentParticipant: { type: "user", userId: holdUserId },
        returnAssignee: { type: "agent", agentId },
      },
    });
    // Regression: a live agent participant is a maintained path -> stays covered.
    const agentParticipantIssueId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-ESC-2",
      // Armed within the participant grace window (SUP-15565): a live
      // invokable participant still maintains the card.
      executionState: {
        status: "pending",
        currentParticipant: { type: "agent", agentId },
        pendingSince: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
      },
    });

    const rows = await svc.list(companyId, { status: "in_review" });
    const byId = new Map(rows.map((row) => [row.id, row.reviewAttention]));
    expect(byId.get(escalatedHoldIssueId)).toMatchObject({
      state: "stalled",
      paths: [],
    });
    expect(byId.get(agentParticipantIssueId)).toMatchObject({
      state: "covered",
      paths: [expect.objectContaining({ kind: "execution_participant" })],
    });
  });

  it("does not let a transiently skipped recovery consume its fingerprint", async () => {
    const { companyId, agentId } = await seed();
    const idempotencyKey = `issue_review_path_lost:${randomUUID()}:fingerprint`;
    const baseWake = {
      companyId,
      agentId,
      source: "automation",
      reason: "issue_review_path_lost",
      payload: {},
      idempotencyKey,
    };

    await db.insert(agentWakeupRequests).values({
      ...baseWake,
      status: "skipped",
      finishedAt: new Date(),
    });

    await expect(db.insert(agentWakeupRequests).values({
      ...baseWake,
      status: "queued",
    })).resolves.toBeDefined();
  });

  it("does not score a dead review stage covered on stale undelivered wakes (SUP-15369)", async () => {
    const { companyId, agentId } = await seed();
    // The review participant is a dead (paused) agent, so it is not a live
    // execution_participant path — mirroring SUP-15248's stuck review stage.
    const deadAgentId = randomUUID();
    await db.insert(agents).values({
      id: deadAgentId,
      companyId,
      name: "Dead Reviewer",
      role: "engineer",
      status: "paused",
    });

    const deadParticipantState = {
      status: "pending",
      currentStageType: "review",
      currentStageIndex: 0,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      reviewRequest: null,
      changesRequestedCount: 0,
      currentParticipant: { type: "agent", agentId: deadAgentId },
    };

    const staleIssueId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-STALE-1",
      executionState: deadParticipantState,
    });

    // The exact SUP-15248 shape: nine undelivered review re-arm wakes, all older
    // than the participant re-arm deferral window (30 min) and never delivered.
    // Production re-arms use reason `execution_review_requested` with
    // payload.rearm=true (recovery/service.ts PENDING_REVIEW_REARM_REASON), so the
    // fixture mirrors that instead of the pre-fix test-only reason.
    const staleAgeMs = 24 * 60 * 60 * 1000;
    for (let i = 0; i < 9; i += 1) {
      await db.insert(agentWakeupRequests).values({
        companyId,
        agentId: deadAgentId,
        source: "automation",
        reason: "execution_review_requested",
        status: "queued",
        payload: { issueId: staleIssueId, mutation: "update", rearm: true },
        requestedAt: new Date(Date.now() - staleAgeMs - i * 60_000),
      });
    }

    // The 3/3 exhausted re-arm budget: the three re-arm attempts the platform
    // already made reached a terminal status (completed/failed/timed_out).
    // Terminal wakes are not `queued_wake` maintained paths — the attention fetch
    // only reads queued/deferred/claimed rows — so their presence proves the
    // exhausted-budget state is still not counted as covered.
    const consumedRearmStatuses: string[] = ["completed", "failed", "timed_out"];
    for (let i = 0; i < consumedRearmStatuses.length; i += 1) {
      await db.insert(agentWakeupRequests).values({
        companyId,
        agentId: deadAgentId,
        source: "automation",
        reason: "execution_review_requested",
        status: consumedRearmStatuses[i],
        payload: { issueId: staleIssueId, mutation: "update", rearm: true },
        requestedAt: new Date(Date.now() - (i + 1) * 5 * 60 * 1000),
        finishedAt: new Date(Date.now() - i * 5 * 60 * 1000),
      });
    }

    // The real production 3/3 shape: when the re-arm budget is exhausted, the
    // platform upserts a `pending_review_rearm_cap_exhausted` recovery action
    // (ownerType: board) on the review issue (recovery/service.ts). That action is
    // the terminal "re-arming stopped, escalate to board" marker — NOT a maintained
    // action path — so it must not keep the card `covered`. Seed it to prove the
    // exhausted undecided review still scores stalled even with the marker present.
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: staleIssueId,
      kind: "pending_review_rearm_cap_exhausted",
      status: "active",
      ownerType: "board",
      previousOwnerAgentId: deadAgentId,
      cause: "pending_review_rearm_cap_exhausted",
      fingerprint: `prr:${companyId}:${staleIssueId}`,
      evidence: { identifier: "RVA-STALE-1", reArmCount: 3, reArmMax: 3, reArmWindowMs: 30 * 60 * 1000 },
      nextAction: "This issue's pending review was re-armed repeatedly without a decision. Review and take action.",
    });

    let row = (await svc.list(companyId, { status: "in_review" })).find((issue) => issue.id === staleIssueId);
    expect(row?.reviewAttention?.state).not.toBe("covered");
    expect(row?.reviewAttention).toMatchObject({ state: "stalled", paths: [] });

    // Control: a fresh queued re-arm wake (within the deferral window) is still a
    // maintained path -> covered.
    const freshIssueId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-STALE-2",
      executionState: deadParticipantState,
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId: deadAgentId,
      source: "automation",
      reason: "execution_review_requested",
      status: "queued",
      payload: { issueId: freshIssueId, mutation: "update", rearm: true },
      requestedAt: new Date(),
    });
    row = (await svc.list(companyId, { status: "in_review" })).find((issue) => issue.id === freshIssueId);
    expect(row?.reviewAttention).toMatchObject({
      state: "covered",
      paths: [expect.objectContaining({ kind: "queued_wake" })],
    });
  });

  describe("execution_participant freshness gate (SUP-15565)", () => {
    // A live, invokable review participant who has never been woken for this
    // card must stop keeping the card `covered` indefinitely. The gate bounds
    // the execution_participant path by the stage-arm grace window; past it,
    // only a card-scoped live path (active run / non-stale queued wake on THIS
    // card) keeps the card covered.

    const pastGraceIso = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const withinGraceIso = () => new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const pendingAgentState = (agentId: string, pendingSince: string) => ({
      status: "pending",
      currentParticipant: { type: "agent", agentId },
      pendingSince,
    });

    it("stalls a card whose live participant is past the grace with no card-scoped path", async () => {
      const { companyId, agentId } = await seed();
      const issueId = await insertReview({
        companyId,
        agentId,
        identifier: "RVA-FRESH-1",
        executionState: pendingAgentState(agentId, pastGraceIso()),
      });

      const row = (await svc.list(companyId, { status: "in_review" })).find((issue) => issue.id === issueId);
      expect(row?.reviewAttention).toMatchObject({ state: "stalled", paths: [] });
    });

    it("keeps a card covered via execution_participant when the stage armed within the grace", async () => {
      const { companyId, agentId } = await seed();
      const issueId = await insertReview({
        companyId,
        agentId,
        identifier: "RVA-FRESH-2",
        executionState: pendingAgentState(agentId, withinGraceIso()),
      });

      const row = (await svc.list(companyId, { status: "in_review" })).find((issue) => issue.id === issueId);
      expect(row?.reviewAttention).toMatchObject({
        state: "covered",
        paths: [expect.objectContaining({ kind: "execution_participant" })],
      });
    });

    it("stalls a card when its participant is past the grace but only busy on another card", async () => {
      const { companyId, agentId } = await seed();
      const cardIssueId = await insertReview({
        companyId,
        agentId,
        identifier: "RVA-FRESH-3",
        executionState: pendingAgentState(agentId, pastGraceIso()),
      });
      // The participant's only live activity is a run on a different in_review
      // card; that run is not scoped to this card, so it does not maintain it.
      const otherIssueId = await insertReview({ companyId, agentId, identifier: "RVA-FRESH-3B" });
      await db.insert(heartbeatRuns).values({
        companyId,
        agentId,
        status: "running",
        contextSnapshot: { issueId: otherIssueId },
      });

      const row = (await svc.list(companyId, { status: "in_review" })).find((issue) => issue.id === cardIssueId);
      expect(row?.reviewAttention).toMatchObject({ state: "stalled", paths: [] });
    });

    it("keeps a card covered via queued_wake when the participant is past the grace but has a fresh card-scoped wake", async () => {
      const { companyId, agentId } = await seed();
      const issueId = await insertReview({
        companyId,
        agentId,
        identifier: "RVA-FRESH-4",
        executionState: pendingAgentState(agentId, pastGraceIso()),
      });
      await db.insert(agentWakeupRequests).values({
        companyId,
        agentId,
        source: "automation",
        reason: "execution_review_requested",
        status: "queued",
        payload: { issueId, mutation: "update", rearm: true },
        requestedAt: new Date(),
      });

      const row = (await svc.list(companyId, { status: "in_review" })).find((issue) => issue.id === issueId);
      expect(row?.reviewAttention).toMatchObject({
        state: "covered",
        paths: expect.arrayContaining([expect.objectContaining({ kind: "queued_wake" })]),
      });
    });

    it("does not count a same-card active run owned by another agent as the participant's card-scoped live path", async () => {
      const { companyId, agentId } = await seed();
      const otherAgentId = randomUUID();
      await db.insert(agents).values({
        id: otherAgentId,
        companyId,
        name: "Other Agent",
        role: "engineer",
        status: "idle",
      });
      const issueId = await insertReview({
        companyId,
        agentId,
        identifier: "RVA-FRESH-5",
        executionState: pendingAgentState(agentId, pastGraceIso()),
      });
      // Another agent is actively running ON THIS CARD: a live path for the
      // card, but not a maintained action path for the participant.
      await db.insert(heartbeatRuns).values({
        companyId,
        agentId: otherAgentId,
        status: "running",
        contextSnapshot: { issueId },
      });

      const row = (await svc.list(companyId, { status: "in_review" })).find((issue) => issue.id === issueId);
      const kinds = (row?.reviewAttention?.paths ?? []).map((path) => path.kind);
      expect(kinds).not.toContain("execution_participant");
      expect(kinds).toContain("active_run");
    });

    it("treats a legacy stage without pendingSince as stale even when updatedAt was just bumped by an unrelated update", async () => {
      const { companyId, agentId } = await seed();
      const issueId = await insertReview({
        companyId,
        agentId,
        identifier: "RVA-FRESH-6",
        executionState: {
          status: "pending",
          currentParticipant: { type: "agent", agentId },
        },
      });
      await db.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, issueId));

      const row = (await svc.list(companyId, { status: "in_review" })).find((issue) => issue.id === issueId);
      const kinds = (row?.reviewAttention?.paths ?? []).map((path) => path.kind);
      expect(kinds).not.toContain("execution_participant");
    });
  });

  // SUP-15713: the wire projection (svc.list -> listIssueReviewAttentionMap)
  // previously gated its input to status === "in_review", so the SUP-15696 shape
  // — an in_progress card whose stage-decision write was rejected while the
  // stage stayed pending with an invokable currentParticipant — reported
  // reviewAttention: none on the actual API path even though the pure
  // classifier had been widened. These tests assert the service projection, not
  // the pure classifier, so acceptance #1 is pinned at the wire.
  describe("review liveness status gate service projection (SUP-15713)", () => {
    const twoHourAgoIso = () => new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const fiveMinAgoIso = () => new Date(Date.now() - 5 * 60 * 1000).toISOString();

    const pendingReviewStage = (participantAgentId: string, pendingSince: string) => ({
      status: "pending",
      currentStageType: "review",
      currentStageIndex: 0,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: "changes_requested",
      changesRequestedCount: 1,
      currentParticipant: { type: "agent", agentId: participantAgentId },
      pendingSince,
    });

    async function seedCompanyWithTwoAgents() {
      const companyId = randomUUID();
      const leadId = randomUUID();
      const participantId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name: "Review Attention Co",
        issuePrefix: "RVA",
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: leadId,
        companyId,
        name: "Lead Agent",
        role: "engineer",
        status: "idle",
      });
      await db.insert(agents).values({
        id: participantId,
        companyId,
        name: "Support CR",
        role: "engineer",
        status: "idle",
      });
      return { companyId, leadId, participantId };
    }

    async function insertActiveCard(input: {
      companyId: string;
      status: string;
      identifier: string;
      assigneeAgentId: string | null;
      executionState: Record<string, unknown> | null;
    }) {
      const id = randomUUID();
      await db.insert(issues).values({
        id,
        companyId: input.companyId,
        identifier: input.identifier,
        title: input.identifier,
        status: input.status,
        priority: "medium",
        assigneeAgentId: input.assigneeAgentId,
        assigneeUserId: null,
        executionState: input.executionState,
      });
      return id;
    }

    it("produces a non-none stalled reviewAttention for an in_progress card with a stale pending review stage", async () => {
      const { companyId, leadId, participantId } = await seedCompanyWithTwoAgents();
      const issueId = await insertActiveCard({
        companyId,
        status: "in_progress",
        identifier: "SUP-15696-REPRO",
        assigneeAgentId: leadId,
        executionState: pendingReviewStage(participantId, twoHourAgoIso()),
      });

      const row = (await svc.list(companyId, { status: "in_progress" })).find((issue) => issue.id === issueId);
      // Before the gate widened this was {state: "none", paths: [], reason: null}.
      expect(row?.reviewAttention?.state).toBe("stalled");
      expect(row?.reviewAttention?.paths).toEqual([]);
      // The finding names the participant that is awaiting the decision.
      expect(row?.reviewAttention?.reason).toContain("Support CR");
    });

    it("reports a fresh in_progress review participant as a maintained execution_participant path", async () => {
      const { companyId, leadId, participantId } = await seedCompanyWithTwoAgents();
      const issueId = await insertActiveCard({
        companyId,
        status: "in_progress",
        identifier: "SUP-15713-FRESH",
        assigneeAgentId: leadId,
        executionState: pendingReviewStage(participantId, fiveMinAgoIso()),
      });

      const row = (await svc.list(companyId, { status: "in_progress" })).find((issue) => issue.id === issueId);
      expect(row?.reviewAttention).toMatchObject({
        state: "covered",
        paths: [expect.objectContaining({ kind: "execution_participant" })],
      });
    });

    it("still reports none for a done or cancelled card carrying a stale pending executionState", async () => {
      const { companyId, leadId, participantId } = await seedCompanyWithTwoAgents();
      for (const status of ["done", "cancelled"]) {
        const issueId = await insertActiveCard({
          companyId,
          status,
          identifier: `SUP-15713-TERM-${status}`,
          assigneeAgentId: leadId,
          executionState: pendingReviewStage(participantId, twoHourAgoIso()),
        });
        const row = (await svc.list(companyId, { status })).find((issue) => issue.id === issueId);
        expect(row?.reviewAttention, status).toEqual({ state: "none", paths: [], reason: null });
      }
    });

    it("excludes terminal cards from a preloaded review-liveness pass", async () => {
      const { companyId, leadId, participantId } = await seedCompanyWithTwoAgents();
      const activeId = await insertActiveCard({
        companyId,
        status: "in_progress",
        identifier: "RVA-PRELOADED-ACTIVE",
        assigneeAgentId: leadId,
        executionState: pendingReviewStage(participantId, fiveMinAgoIso()),
      });
      const terminalIds: string[] = [];
      for (const status of ["done", "cancelled"]) {
        terminalIds.push(await insertActiveCard({
          companyId,
          status,
          identifier: `RVA-PRELOADED-${status}`,
          assigneeAgentId: leadId,
          executionState: pendingReviewStage(participantId, fiveMinAgoIso()),
        }));
      }

      const stored = await db.select().from(issues).where(eq(issues.companyId, companyId));
      const activeReviewCounts: number[] = [];
      const attention = await svc.listReviewAttention(
        companyId,
        stored.map((row) => ({ id: row.id, companyId: row.companyId, status: row.status })),
        db,
        {
          preloaded: {
            reviewIssues: stored.map((row) => ({ ...row, externalConversationState: null })),
          },
          traceSubPhase: async (phase, work, attributes) => {
            if (phase === "load_issues") {
              const count = attributes?.["attention.read.review_liveness.active_review_count"];
              if (count !== undefined) activeReviewCounts.push(count);
            }
            return work(() => undefined);
          },
        },
      );

      expect(activeReviewCounts).toEqual([1]);
      expect(attention.get(activeId)).toMatchObject({
        state: "covered",
        paths: [expect.objectContaining({ kind: "execution_participant" })],
      });
      for (const id of terminalIds) {
        expect(attention.get(id)).toEqual({ state: "none", paths: [], reason: null });
      }
    });
  });

  it("classifies tool-action review continuations across undelivered, queued, run-linked, and deduplicated paths", async () => {
    const { companyId, agentId } = await seed();
    const pausedAgentId = randomUUID();
    await db.insert(agents).values({
      id: pausedAgentId,
      companyId,
      name: "Paused Agent",
      role: "engineer",
      status: "paused",
    });

    const undeliveredIssueId = await insertReview({ companyId, agentId, identifier: "RVA-T1" });
    const pausedUndeliveredIssueId = await insertReview({ companyId, agentId: pausedAgentId, identifier: "RVA-T2" });
    const deliveredActiveWakeIssueId = await insertReview({ companyId, agentId, identifier: "RVA-T3" });
    const deliveredDedupWakeIssueId = await insertReview({ companyId, agentId, identifier: "RVA-T4" });
    const deliveredRunLinkedIssueId = await insertReview({ companyId, agentId, identifier: "RVA-T5" });
    const deliveredRunDedupIssueId = await insertReview({ companyId, agentId, identifier: "RVA-T6" });
    const historicalDeliveredIssueId = await insertReview({ companyId, agentId, identifier: "RVA-T7" });

    async function seedToolDelivery(params: {
      issueId: string;
      ownerAgentId: string;
      deliveredAt: Date | null;
      interactionStatus?: "accepted" | "pending";
    }) {
      const [interaction] = await db.insert(issueThreadInteractions).values({
        companyId,
        issueId: params.issueId,
        kind: "request_confirmation",
        status: params.interactionStatus ?? "accepted",
        createdByAgentId: params.ownerAgentId,
        payload: { version: 1, prompt: "Approve tool?" },
        ...(params.interactionStatus === "pending" ? {} : { result: { version: 1, outcome: "accepted" }, resolvedAt: new Date() }),
      }).returning();
      const [invocation] = await db.insert(toolInvocations).values({
        companyId,
        agentId: params.ownerAgentId,
        issueId: params.issueId,
        toolName: "demo_tool",
        approvalState: "approved",
        status: "pending",
      }).returning();
      const [request] = await db.insert(toolActionRequests).values({
        companyId,
        invocationId: invocation!.id,
        issueId: params.issueId,
        interactionId: interaction!.id,
        status: "executing",
        canonicalArgumentsHash: `hash-${params.issueId}`,
        canonicalArgumentsSummary: { type: "object" } as never,
        requestedByAgentId: params.ownerAgentId,
      }).returning();
      await db.insert(toolActionDeliveries).values({
        actionRequestId: request!.id,
        companyId,
        issueId: params.issueId,
        interactionId: interaction!.id,
        deliveredAt: params.deliveredAt,
      });
      return request!.id;
    }

    // 1. Undelivered + settled interaction + active agent -> covered by tool_action_review
    await seedToolDelivery({ issueId: undeliveredIssueId, ownerAgentId: agentId, deliveredAt: null });

    // 2. Undelivered + paused agent + no active continuation -> stalled
    await seedToolDelivery({ issueId: pausedUndeliveredIssueId, ownerAgentId: pausedAgentId, deliveredAt: null });

    // 3. Delivered + active queued tool-action-response wake without payload issueId -> covered
    const deliveredWakeReqId = await seedToolDelivery({
      issueId: deliveredActiveWakeIssueId,
      ownerAgentId: agentId,
      deliveredAt: new Date(),
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      reason: "tool_action_response",
      status: "queued",
      payload: {},
      idempotencyKey: `tool-action-response:${deliveredWakeReqId}`,
    });

    // 4. Delivered + active queued wake WITH payload issueId -> covered once (deduplicated)
    const dedupWakeReqId = await seedToolDelivery({
      issueId: deliveredDedupWakeIssueId,
      ownerAgentId: agentId,
      deliveredAt: new Date(),
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      reason: "tool_action_response",
      status: "queued",
      payload: { issueId: deliveredDedupWakeIssueId },
      idempotencyKey: `tool-action-response:${dedupWakeReqId}`,
    });

    // 5. Delivered + coalesced wake linked to running run without issueId in context -> covered by tool_action_review
    const runLinkedReqId = await seedToolDelivery({
      issueId: deliveredRunLinkedIssueId,
      ownerAgentId: agentId,
      deliveredAt: new Date(),
    });
    const [unscopedRunningRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "running",
      contextSnapshot: {},
    }).returning();
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      reason: "tool_action_response",
      status: "coalesced",
      runId: unscopedRunningRun!.id,
      payload: {},
      idempotencyKey: `tool-action-response:${runLinkedReqId}`,
    });

    // 6. Delivered + coalesced wake linked to running run WITH issueId in context -> active_run only (deduplicated)
    const runDedupReqId = await seedToolDelivery({
      issueId: deliveredRunDedupIssueId,
      ownerAgentId: agentId,
      deliveredAt: new Date(),
    });
    const [scopedRunningRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { issueId: deliveredRunDedupIssueId },
    }).returning();
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      reason: "tool_action_response",
      status: "coalesced",
      runId: scopedRunningRun!.id,
      payload: {},
      idempotencyKey: `tool-action-response:${runDedupReqId}`,
    });

    // 7. Delivered + completed wake linked to succeeded run -> stalled
    const historicalReqId = await seedToolDelivery({
      issueId: historicalDeliveredIssueId,
      ownerAgentId: agentId,
      deliveredAt: new Date(),
    });
    const [completedRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "succeeded",
      contextSnapshot: { issueId: historicalDeliveredIssueId },
    }).returning();
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      reason: "tool_action_response",
      status: "completed",
      runId: completedRun!.id,
      payload: { issueId: historicalDeliveredIssueId },
      idempotencyKey: `tool-action-response:${historicalReqId}`,
    });

    const rows = await svc.list(companyId, { status: "in_review" });
    const byId = new Map(rows.map((row) => [row.id, row.reviewAttention]));

    expect(byId.get(undeliveredIssueId)).toMatchObject({
      state: "covered",
      paths: [expect.objectContaining({ kind: "queued_wake", label: "Queued tool action review wake" })],
    });
    expect(byId.get(pausedUndeliveredIssueId)?.state).toBe("stalled");
    expect(byId.get(deliveredActiveWakeIssueId)).toMatchObject({
      state: "covered",
      paths: [expect.objectContaining({ kind: "queued_wake", label: "Queued tool action review wake" })],
    });
    expect(byId.get(deliveredDedupWakeIssueId)?.state).toBe("covered");
    expect(byId.get(deliveredDedupWakeIssueId)?.paths).toHaveLength(1);
    expect(byId.get(deliveredDedupWakeIssueId)?.paths[0]?.kind).toBe("queued_wake");
    expect(byId.get(deliveredRunLinkedIssueId)).toMatchObject({
      state: "covered",
      paths: [expect.objectContaining({ kind: "queued_wake", label: "Queued tool action review wake" })],
    });
    expect(byId.get(deliveredRunDedupIssueId)?.state).toBe("covered");
    expect(byId.get(deliveredRunDedupIssueId)?.paths.map((path) => path.kind)).toEqual(["active_run"]);
    expect(byId.get(historicalDeliveredIssueId)?.state).toBe("stalled");
  });

  it("preserves coalesce(issueId, taskId) semantics and 2-step idle Slack review exclusion", async () => {
    const { companyId, agentId } = await seed();
    const emptyIssueIdRunTarget = await insertReview({ companyId, agentId, identifier: "RVA-C1" });
    const taskIdOnlyRunTarget = await insertReview({ companyId, agentId, identifier: "RVA-C2" });
    const idleSlackReviewId = await insertReview({ companyId, agentId, identifier: "RVA-C3" });
    const activeSlackReviewId = await insertReview({ companyId, agentId, identifier: "RVA-C4" });

    // Empty-string issueId is non-null in SQL coalesce(issueId, taskId) so it
    // must NOT fall back to taskId; omitted/null issueId DOES match taskId.
    await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId,
        status: "running",
        contextSnapshot: { issueId: "", taskId: emptyIssueIdRunTarget },
      },
      {
        companyId,
        agentId,
        status: "running",
        contextSnapshot: { taskId: taskIdOnlyRunTarget },
      },
      {
        companyId,
        agentId,
        status: "running",
        contextSnapshot: { issueId: activeSlackReviewId },
      },
    ]);

    const slackApplicationId = randomUUID();
    const slackConnectionId = randomUUID();
    const slackEndpointId = randomUUID();
    await db.insert(toolApplications).values({
      id: slackApplicationId,
      companyId,
      applicationKey: `chat:slack:${slackEndpointId}`,
      name: "Slack",
      type: "chat",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: slackConnectionId,
      companyId,
      applicationId: slackApplicationId,
      name: "Slack",
      uid: `chat-slack-${slackEndpointId}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
    });
    await db.insert(chatEndpoints).values({
      id: slackEndpointId,
      companyId,
      connectionId: slackConnectionId,
      provider: "slack",
      publicId: randomUUID(),
      providerAccountId: "T-slack",
      status: "active",
      assignedAgentId: agentId,
      allowDirectMessages: true,
      allowGroupChats: true,
      allowUnlinkedPeople: false,
    });
    await db.insert(chatConversations).values([
      {
        companyId,
        endpointId: slackEndpointId,
        issueId: idleSlackReviewId,
        externalConversationId: "C1",
        externalThreadId: "1.1",
        externalLabel: "Idle Slack",
        state: "waiting",
      },
      {
        companyId,
        endpointId: slackEndpointId,
        issueId: activeSlackReviewId,
        externalConversationId: "C1",
        externalThreadId: "1.2",
        externalLabel: "Active Slack",
        state: "waiting",
      },
    ]);

    // Call listReviewAttention without precomputed `externalConversationState`
    // to exercise the 2-step Slack prefilter path directly.
    const map = await svc.listReviewAttention(companyId, [
      { id: emptyIssueIdRunTarget, companyId, status: "in_review" },
      { id: taskIdOnlyRunTarget, companyId, status: "in_review" },
      { id: idleSlackReviewId, companyId, status: "in_review" },
      { id: activeSlackReviewId, companyId, status: "in_review" },
    ]);

    expect(map.get(emptyIssueIdRunTarget)?.state).toBe("stalled");
    expect(map.get(taskIdOnlyRunTarget)).toMatchObject({
      state: "covered",
      paths: [expect.objectContaining({ kind: "active_run" })],
    });
    expect(map.get(idleSlackReviewId)?.state).toBe("none");
    expect(map.get(activeSlackReviewId)).toMatchObject({
      state: "covered",
      paths: [expect.objectContaining({ kind: "active_run" })],
    });
  });

  it("matches standalone listReviewAttention across a mixed fixture when using preloaded facts in loadAttentionSourceLanes", async () => {
    const { companyId, agentId } = await seed();
    const stalledReviewId = await insertReview({ companyId, agentId, identifier: "RVA-L1" });
    const revisionApprovalReviewId = await insertReview({ companyId, agentId, identifier: "RVA-L2" });
    const pendingApprovalReviewId = await insertReview({ companyId, agentId, identifier: "RVA-L3" });
    const activeRunReviewId = await insertReview({ companyId, agentId, identifier: "RVA-L4" });
    const queuedWakeReviewId = await insertReview({ companyId, agentId, identifier: "RVA-L5" });
    const hiddenInteractionReviewId = await insertReview({ companyId, agentId, identifier: "RVA-L6" });
    const scheduledMonitorReviewId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-L7",
      monitorNextCheckAt: new Date(Date.now() + 5 * 60_000),
      executionPolicy: { monitor: { maxAttempts: 3 }, unrelatedPolicyKey: { keepOutOfProjection: true } },
    });
    const nearTermMonitorReviewId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-L8",
      monitorNextCheckAt: new Date(Date.now() + 20_000),
      executionPolicy: { monitor: { maxAttempts: 3 }, unrelatedPolicyKey: { keepOutOfProjection: true } },
    });
    const humanReviewerReviewId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-L9",
      assigneeUserId: "board-user",
    });
    const participantReviewId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-L10",
      executionState: {
        status: "pending",
        currentParticipant: { type: "agent", agentId },
        pendingSince: new Date(Date.now() - 5 * 60_000).toISOString(),
      },
    });
    const recoveryActionReviewId = await insertReview({ companyId, agentId, identifier: "RVA-L11" });
    const strandedRecoveryReviewId = await insertReview({ companyId, agentId, identifier: "RVA-L12" });

    const revisionApprovalId = randomUUID();
    const pendingApprovalId = randomUUID();
    await db.insert(approvals).values([
      {
        id: revisionApprovalId,
        companyId,
        type: "request_board_approval",
        status: "revision_requested",
        payload: { title: "Revise" },
      },
      {
        id: pendingApprovalId,
        companyId,
        type: "request_board_approval",
        status: "pending",
        payload: { title: "Approve" },
      },
    ]);
    await db.insert(issueApprovals).values([
      { companyId, issueId: revisionApprovalReviewId, approvalId: revisionApprovalId },
      { companyId, issueId: pendingApprovalReviewId, approvalId: pendingApprovalId },
    ]);
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { issueId: activeRunReviewId },
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      reason: "issue_commented",
      status: "queued",
      payload: { issueId: queuedWakeReviewId },
    });
    // `suggest_routine` is excluded from `loadInteractionLane`, so it reaches
    // `lane_review_liveness` and must still be covered by `interactionRows`.
    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: hiddenInteractionReviewId,
      kind: "suggest_routine",
      status: "pending",
      continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Suggest?" },
    });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: recoveryActionReviewId,
      kind: "missing_disposition",
      status: "active",
      ownerType: "agent",
      ownerAgentId: agentId,
      cause: "review_path_lost",
      fingerprint: "review-path-preloaded",
      evidence: {},
      nextAction: "Restore review path",
    });
    await db.insert(issues).values({
      companyId,
      identifier: "RVA-REC-1",
      title: "Stranded review recovery",
      status: "todo",
      priority: "medium",
      originKind: "stranded_issue_recovery",
      originId: strandedRecoveryReviewId,
    });

    const observedSubPhases: AttentionReviewLivenessSubPhase[] = [];
    const baseTiming = createAttentionReadTiming();
    const timing: typeof baseTiming = {
      ...baseTiming,
      traceReviewLiveness(subPhase, work, attributes) {
        observedSubPhases.push(subPhase);
        return baseTiming.traceReviewLiveness(subPhase, work, attributes);
      },
    };

    const lanes = await loadAttentionSourceLanes({
      readDb: db,
      companyId,
      readCondition: sql`true`,
      dismissals: new Map(),
      timing,
      summaryOnly: true,
      countsOnly: false,
      includeQueues: false,
      includeApprovals: true,
      includeAllSources: true,
      includeJoins: false,
      openDecisionLimit: 50,
    });

    // Both `pending` and `revision_requested` approvals cover reviews during
    // prefiltering, while only `pending` populates `pendingApprovalByIssueId`.
    expect(lanes.pre.pendingApprovalByIssueId.get(pendingApprovalReviewId)).toBe(pendingApprovalId);
    expect(lanes.pre.pendingApprovalByIssueId.has(revisionApprovalReviewId)).toBe(false);
    expect(lanes.pre.suspectReviewRows.map((row) => row.id).sort()).toEqual([
      stalledReviewId,
      activeRunReviewId,
      queuedWakeReviewId,
      nearTermMonitorReviewId,
      participantReviewId,
      strandedRecoveryReviewId,
    ].sort());

    // Compare the preloaded `lane_review_liveness` output against standalone
    // `listReviewAttention` (without `preloaded`) for every suspect review.
    const standalone = await svc.listReviewAttention(
      companyId,
      lanes.pre.suspectReviewRows.map((row) => ({ id: row.id, companyId: row.companyId, status: row.status })),
    );
    expect(lanes.reviewAttentionByIssueId).toEqual(standalone);
    expect(lanes.reviewAttentionByIssueId.get(stalledReviewId)?.state).toBe("stalled");
    expect(lanes.reviewAttentionByIssueId.get(activeRunReviewId)?.state).toBe("covered");
    expect(lanes.reviewAttentionByIssueId.get(queuedWakeReviewId)?.state).toBe("covered");
    expect(lanes.reviewAttentionByIssueId.get(nearTermMonitorReviewId)?.state).toBe("covered");
    expect(lanes.reviewAttentionByIssueId.get(strandedRecoveryReviewId)?.state).toBe("covered");

    // Also prove full equivalence when calling `listReviewAttention` with ALL
    // `reviewRows` preloaded (including reviews with approvals, recovery actions,
    // non-feed `suggest_routine` interactions, scheduled monitors, human reviewers,
    // and execution participants).
    const allPreloaded = await svc.listReviewAttention(companyId, lanes.pre.reviewRows, db, {
      preloaded: {
        reviewIssues: lanes.pre.reviewRows.map((row) => ({
          ...row,
          conversationAgentId: null,
          conversationUserId: null,
          conversationState: null,
          externalConversationState: null,
        })),
        agents: lanes.pre.preloadedAgents,
        activeRecoveryActions: lanes.pre.activeRecoveryActionFacts,
        pendingOrRevisionApprovals: lanes.pre.pendingOrRevisionApprovalFacts,
        pendingInteractions: lanes.pre.pendingInteractionFacts,
      },
    });
    const allStandalone = await svc.listReviewAttention(
      companyId,
      lanes.pre.reviewRows.map((row) => ({ id: row.id, companyId: row.companyId, status: row.status })),
    );
    expect(allPreloaded).toEqual(allStandalone);
    for (const id of [
      revisionApprovalReviewId,
      pendingApprovalReviewId,
      hiddenInteractionReviewId,
      scheduledMonitorReviewId,
      humanReviewerReviewId,
      participantReviewId,
      recoveryActionReviewId,
    ]) {
      expect(allPreloaded.get(id)?.state, id).toBe("covered");
    }

    // Preloaded facts skip `approvals` and `recovery_actions` queries inside
    // `lane_review_liveness` while running the 1-query consolidated bundle even
    // when `traceReviewLiveness` is active.
    expect(observedSubPhases).toContain("load_issues");
    expect(observedSubPhases).toContain("consolidated_facts");
    expect(observedSubPhases).toContain("classify");
    expect(observedSubPhases).not.toContain("approvals");
    expect(observedSubPhases).not.toContain("recovery_actions");
    expect(observedSubPhases).not.toContain("active_runs");
    expect(observedSubPhases).not.toContain("wakes");
    expect(baseTiming.header()).toContain("attention_lane_review_liveness;dur=");
    expect(baseTiming.header()).not.toContain("consolidated_facts");
  });

  it("skips all database queries for terminal and statuses that cannot hold pending review", async () => {
    const { companyId, agentId } = await seed();
    // Fork SUP-15713: in_progress can hold a pending review stage, and the thin
    // list projection omits executionState, so that status must qualify in SQL.
    const statuses = ["done", "cancelled", "todo", "blocked", "backlog"] as const;
    const rows = statuses.map((status) => ({
      id: randomUUID(),
      companyId,
      status,
      externalConversationState: null as null,
      lastStatusDecisionId: randomUUID(),
      assigneeAgentId: agentId,
    }));

    let queryCount = 0;
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      queryCount += 1;
      return Reflect.apply(origUnsafe, this, args);
    };

    let externalWaitCalls = 0;
    try {
      const map = await svc.listReviewAttention(companyId, rows, db, {
        readExternalReviewWaits: async () => {
          externalWaitCalls += 1;
          return [];
        },
      });
      expect(queryCount).toBe(0);
      expect(externalWaitCalls).toBe(0);
      for (const row of rows) {
        expect(map.get(row.id)).toEqual({ state: "none", paths: [], reason: null });
      }
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }
  });

  it("matches traced path across all review states and external waits in one consolidated fact query", async () => {
    const { companyId, agentId } = await seed();
    const stalledId = await insertReview({ companyId, agentId, identifier: "RVA-C1" });
    const humanId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-C2",
      assigneeUserId: "board-user",
    });
    const participantUserId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-C3",
      executionState: { status: "pending", currentParticipant: { type: "user", userId: "reviewer-user" } },
    });
    const activeRunId = await insertReview({ companyId, agentId, identifier: "RVA-C4" });
    const queuedWakeId = await insertReview({ companyId, agentId, identifier: "RVA-C5" });
    const interactionId = await insertReview({ companyId, agentId, identifier: "RVA-C6" });
    const approvalIssueId = await insertReview({ companyId, agentId, identifier: "RVA-C7" });
    const recoveryActionIssueId = await insertReview({ companyId, agentId, identifier: "RVA-C8" });
    const recoveryChildSourceId = await insertReview({ companyId, agentId, identifier: "RVA-C9" });
    const fakeDecisionId = randomUUID();
    const externalWaitIssueId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-C10",
      lastStatusDecisionId: fakeDecisionId,
    });
    const doneId = randomUUID();
    const cancelledId = randomUUID();
    await db.insert(issues).values([
      { id: doneId, companyId, identifier: "RVA-D1", title: "Done", status: "done", priority: "medium", assigneeAgentId: agentId },
      { id: cancelledId, companyId, identifier: "RVA-D2", title: "Cancelled", status: "cancelled", priority: "medium", assigneeAgentId: agentId },
      {
        companyId,
        identifier: "RVA-REC-C9",
        title: "Recover C9",
        status: "todo",
        priority: "medium",
        originKind: "stranded_issue_recovery",
        originId: recoveryChildSourceId,
      },
    ]);
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { issueId: activeRunId },
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      reason: "issue_commented",
      status: "queued",
      payload: { issueId: queuedWakeId },
    });
    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: interactionId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Confirm?" },
    });
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "request_board_approval",
      status: "pending",
      payload: { title: "Approve" },
    });
    await db.insert(issueApprovals).values({ companyId, issueId: approvalIssueId, approvalId });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: recoveryActionIssueId,
      kind: "missing_disposition",
      status: "active",
      ownerType: "agent",
      ownerAgentId: agentId,
      cause: "review_path_lost",
      fingerprint: "review-path-consolidated",
      evidence: {},
      nextAction: "Restore review path",
    });

    const waitCreatedAt = new Date("2026-01-01T00:00:00.000Z");
    const mockReadExternalWaits = async (candidateIds: string[]) =>
      candidateIds
        .filter((id) => id === externalWaitIssueId)
        .map((issueId) => ({
          id: fakeDecisionId,
          companyId,
          issueId,
          status: "waiting",
          createdAt: waitCreatedAt,
        }));

    const reviewInputIds = [
      stalledId,
      humanId,
      participantUserId,
      activeRunId,
      queuedWakeId,
      interactionId,
      approvalIssueId,
      recoveryActionIssueId,
      recoveryChildSourceId,
      externalWaitIssueId,
    ];
    const hintedInputs = [
      ...reviewInputIds.map((id) => ({
        id,
        companyId,
        status: "in_review" as const,
        externalConversationState: null as null,
        lastStatusDecisionId: id === externalWaitIssueId ? fakeDecisionId : null,
        assigneeAgentId: id === humanId ? null : agentId,
      })),
      { id: doneId, companyId, status: "done" as const, externalConversationState: null as null, lastStatusDecisionId: null, assigneeAgentId: agentId },
      { id: cancelledId, companyId, status: "cancelled" as const, externalConversationState: null as null, lastStatusDecisionId: null, assigneeAgentId: agentId },
    ];
    const unhintedInputs = hintedInputs.map(({ id, companyId: cId, status, externalConversationState }) => ({
      id,
      companyId: cId,
      status,
      externalConversationState,
    }));

    let consolidatedQueryCount = 0;
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      consolidatedQueryCount += 1;
      return Reflect.apply(origUnsafe, this, args);
    };

    let consolidatedWithHints: Awaited<ReturnType<typeof svc.listReviewAttention>>;
    try {
      consolidatedWithHints = await svc.listReviewAttention(companyId, hintedInputs, db, {
        readExternalReviewWaits: mockReadExternalWaits,
      });
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }

    expect(consolidatedQueryCount).toBe(1);
    expect(consolidatedWithHints.get(externalWaitIssueId)).toMatchObject({
      state: "covered",
      paths: [expect.objectContaining({ kind: "external_response", ref: fakeDecisionId })],
    });
    expect(consolidatedWithHints.get(doneId)).toEqual({ state: "none", paths: [], reason: null });
    expect(consolidatedWithHints.get(cancelledId)).toEqual({ state: "none", paths: [], reason: null });

    const consolidatedWithoutHints = await svc.listReviewAttention(companyId, unhintedInputs, db, {
      readExternalReviewWaits: mockReadExternalWaits,
    });
    let tracedQueryCount = 0;
    let capturedTracedSql = "";
    let capturedTracedParams: unknown[] = [];
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      tracedQueryCount += 1;
      if (typeof args[0] === "string" && args[0].includes("_active_runs")) {
        capturedTracedSql = args[0];
        capturedTracedParams = Array.isArray(args[1]) ? args[1] : [];
      }
      return Reflect.apply(origUnsafe, this, args);
    };
    let tracedWithExternalWaits: Awaited<ReturnType<typeof svc.listReviewAttention>>;
    try {
      tracedWithExternalWaits = await svc.listReviewAttention(companyId, hintedInputs, db, {
        readExternalReviewWaits: mockReadExternalWaits,
        traceSubPhase: async (_subPhase, work) => work(() => undefined),
      });
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }
    expect(tracedQueryCount).toBe(1);
    expect(capturedTracedSql).toContain("_active_runs");
    const historicalRuns = Array.from({ length: 100 }, () => ({
      id: randomUUID(),
      companyId,
      agentId,
      status: "succeeded",
      contextSnapshot: { issueId: activeRunId },
    }));
    await db.insert(heartbeatRuns).values(historicalRuns);
    await db.insert(agentWakeupRequests).values(
      historicalRuns.map((run) => ({
        companyId,
        agentId,
        source: "automation",
        reason: "issue_assigned",
        status: "completed",
        runId: run.id,
        payload: { issueId: stalledId },
      })),
    );
    await db.$client.unsafe("VACUUM ANALYZE heartbeat_runs, agent_wakeup_requests");
    const literal = (value: unknown) =>
      Array.isArray(value)
        ? `'{${value.map((item) => String(item).replaceAll('"', '\\"').replaceAll("'", "''")).join(",")}}'`
        : `'${String(value).replaceAll("'", "''")}'`;
    const genericPlanJson = await db.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL enable_seqscan = off");
      await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
      await tx.unsafe(`PREPARE review_attention_bundle AS ${capturedTracedSql}`);
      const plan = await tx.unsafe(
        `EXPLAIN (FORMAT JSON) EXECUTE review_attention_bundle(${capturedTracedParams.map(literal).join(", ")})`,
      );
      await tx.unsafe("DEALLOCATE review_attention_bundle");
      return JSON.stringify(plan);
    });
    // Statistics and row counts may change which valid index wins. Pin the
    // performance floor, not PostgreSQL's index choice: no sequential scan of
    // heartbeat_runs, while the tracedQueryCount assertion above still requires
    // exactly one consolidated query.
    const containsHeartbeatSeqScan = (node: unknown): boolean => {
      if (Array.isArray(node)) return node.some(containsHeartbeatSeqScan);
      if (!node || typeof node !== "object") return false;
      const plan = node as Record<string, unknown>;
      if (plan["Node Type"] === "Seq Scan" && plan["Relation Name"] === "heartbeat_runs") return true;
      return Object.values(plan).some(containsHeartbeatSeqScan);
    };
    expect(containsHeartbeatSeqScan(JSON.parse(genericPlanJson))).toBe(false);
    expect(genericPlanJson).toContain("agent_wakeup_requests_active_status_idx");
    expect(genericPlanJson).toContain("agent_wakeup_requests_company_active_null_issue_idx");
    expect(genericPlanJson).toContain("agent_wakeup_requests_tool_action_delivery_uq");

    expect(consolidatedWithHints).toEqual(consolidatedWithoutHints);
    expect(consolidatedWithHints).toEqual(tracedWithExternalWaits);
  });

  it("loads idle external chat issue ids in a single SQL round-trip and matches heartbeat_runs_company_live_ctx_issue_idx", async () => {
    const { companyId, agentId } = await seed();
    const idleIssueId = await insertReview({ companyId, agentId, identifier: "RVA-IDLE-1" });
    const activeIssueId = await insertReview({ companyId, agentId, identifier: "RVA-ACTIVE-1" });
    const slackApplicationId = randomUUID();
    const slackConnectionId = randomUUID();
    const endpointId = randomUUID();
    await db.insert(toolApplications).values({
      id: slackApplicationId,
      companyId,
      applicationKey: `chat:slack:${endpointId}`,
      name: "Slack",
      type: "chat",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: slackConnectionId,
      companyId,
      applicationId: slackApplicationId,
      name: "Slack",
      uid: `chat-slack-${endpointId}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
    });
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId: slackConnectionId,
      provider: "slack",
      publicId: randomUUID(),
      providerAccountId: "T-slack",
      status: "active",
      assignedAgentId: agentId,
      allowDirectMessages: true,
      allowGroupChats: true,
      allowUnlinkedPeople: false,
    });
    await db.insert(chatConversations).values([
      {
        companyId,
        endpointId,
        issueId: idleIssueId,
        externalConversationId: "C-IDLE",
        externalThreadId: "T-IDLE",
        externalLabel: "Idle Slack",
        state: "waiting",
      },
      {
        companyId,
        endpointId,
        issueId: activeIssueId,
        externalConversationId: "C-ACT",
        externalThreadId: "T-ACT",
        externalLabel: "Active Slack",
        state: "waiting",
      },
    ]);
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { taskId: activeIssueId },
    });

    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      queries.push({
        sql: typeof args[0] === "string" ? args[0] : "",
        params: Array.isArray(args[1]) ? args[1] : [],
      });
      return Reflect.apply(origUnsafe, this, args);
    };
    let idleIds: string[];
    try {
      idleIds = await loadIdleExternalChatIssueIds(db, companyId);
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }

    expect(idleIds).toEqual([idleIssueId]);
    expect(queries).toHaveLength(1);
    expect(queries[0]!.params).not.toContain("slack");
    expect(queries[0]!.params).not.toContain("waiting");
    expect(queries[0]!.sql).toContain("coalesce(r.context_snapshot->>'issueId', r.context_snapshot->>'taskId')");
  });

  it("shares preloaded review and blocker graph facts across loadAttentionSourceLanes without duplicate SQL queries and short-circuits empty external waits", async () => {
    const { companyId, agentId } = await seed();
    const pausedAgentId = randomUUID();
    await db.insert(agents).values({
      id: pausedAgentId,
      companyId,
      name: "Paused Blocker Agent",
      role: "engineer",
      status: "paused",
    });

    // Review lane fixtures: stalled with lastStatusDecisionId (triggers external-wait candidate check),
    // active run, queued wake, pending interaction, and harness liveness escalation.
    const stalledExternalCandidateReviewId = await insertReview({
      companyId,
      agentId,
      identifier: "RVA-SF-1",
      lastStatusDecisionId: randomUUID(),
    });
    const activeRunReviewId = await insertReview({ companyId, agentId, identifier: "RVA-SF-2" });
    const queuedWakeReviewId = await insertReview({ companyId, agentId, identifier: "RVA-SF-3" });
    const interactionReviewId = await insertReview({ companyId, agentId, identifier: "RVA-SF-4" });

    // Blocked lane fixtures:
    // 1. Blocked root -> explicit blocker with active executionRunId (covered)
    // 2. Blocked root -> explicit blocker with queued wake (covered)
    // 3. Blocked root -> explicit blocker with pending wake_assignee interaction (covered)
    // 4. Blocked root -> explicit blocker with revision_requested approval (covered)
    // 5. Blocked root -> explicit blocker with agent-owned active recovery action + live recovery run (covered)
    // 6. Blocked root -> open child assigned to paused agent + hidden open child (needs attention on visible child)
    const liveBlockerRunId = randomUUID();
    const liveRecoveryRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: randomUUID(),
        companyId,
        agentId,
        status: "running",
        contextSnapshot: { issueId: activeRunReviewId },
      },
      {
        id: liveBlockerRunId,
        companyId,
        agentId,
        status: "running",
        contextSnapshot: {},
      },
    ]);

    const insertTask = async (values: Partial<typeof issues.$inferInsert> & { identifier: string; status: string }) => {
      const id = randomUUID();
      await db.insert(issues).values({
        id,
        companyId,
        title: values.identifier,
        priority: "medium",
        ...values,
      });
      return id;
    };

    const blockedByRunRootId = await insertTask({ identifier: "RVA-BLK-1", status: "blocked" });
    const runBlockerId = await insertTask({
      identifier: "RVA-BLKR-1",
      status: "todo",
      assigneeAgentId: agentId,
      executionRunId: liveBlockerRunId,
    });

    const blockedByWakeRootId = await insertTask({ identifier: "RVA-BLK-2", status: "blocked" });
    const wakeBlockerId = await insertTask({
      identifier: "RVA-BLKR-2",
      status: "todo",
      assigneeAgentId: agentId,
    });

    const blockedByInteractionRootId = await insertTask({ identifier: "RVA-BLK-3", status: "blocked" });
    const interactionBlockerId = await insertTask({
      identifier: "RVA-BLKR-3",
      status: "todo",
      assigneeAgentId: agentId,
    });

    const blockedByApprovalRootId = await insertTask({ identifier: "RVA-BLK-4", status: "blocked" });
    const approvalBlockerId = await insertTask({
      identifier: "RVA-BLKR-4",
      status: "todo",
      assigneeAgentId: agentId,
    });

    const blockedByRecoveryRootId = await insertTask({ identifier: "RVA-BLK-5", status: "blocked" });
    const recoveryBlockerId = await insertTask({
      identifier: "RVA-BLKR-5",
      status: "todo",
      assigneeAgentId: agentId,
    });

    const blockedParentWithPausedChildId = await insertTask({ identifier: "RVA-BLK-6", status: "blocked" });
    const pausedChildId = await insertTask({
      identifier: "RVA-CHILD-1",
      status: "todo",
      parentId: blockedParentWithPausedChildId,
      assigneeAgentId: pausedAgentId,
    });
    // Hidden in_progress child must NOT make `blockedParentWithPausedChildId` look live!
    await insertTask({
      identifier: "RVA-CHILD-HIDDEN",
      status: "in_progress",
      parentId: blockedParentWithPausedChildId,
      assigneeAgentId: agentId,
      hiddenAt: new Date(),
    });

    const { issueRelations } = await import("@paperclipai/db");
    await db.insert(issueRelations).values([
      { companyId, issueId: runBlockerId, relatedIssueId: blockedByRunRootId, type: "blocks" },
      { companyId, issueId: wakeBlockerId, relatedIssueId: blockedByWakeRootId, type: "blocks" },
      { companyId, issueId: interactionBlockerId, relatedIssueId: blockedByInteractionRootId, type: "blocks" },
      { companyId, issueId: approvalBlockerId, relatedIssueId: blockedByApprovalRootId, type: "blocks" },
      { companyId, issueId: recoveryBlockerId, relatedIssueId: blockedByRecoveryRootId, type: "blocks" },
    ]);

    const recoveryActionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: recoveryActionId,
      companyId,
      sourceIssueId: recoveryBlockerId,
      kind: "missing_disposition",
      status: "active",
      ownerType: "agent",
      ownerAgentId: agentId,
      cause: "blocker_stalled",
      fingerprint: "shared-facts-recovery",
      evidence: {},
      nextAction: "Recover blocker",
    });
    await db.insert(heartbeatRuns).values({
      id: liveRecoveryRunId,
      companyId,
      agentId,
      status: "queued",
      contextSnapshot: { recoveryActionId },
    });

    await db.insert(agentWakeupRequests).values([
      {
        companyId,
        agentId,
        source: "automation",
        reason: "issue_commented",
        status: "queued",
        payload: { issueId: queuedWakeReviewId },
      },
      {
        companyId,
        agentId,
        source: "automation",
        reason: "issue_assigned",
        status: "queued",
        payload: { issueId: wakeBlockerId },
      },
    ]);

    await db.insert(issueThreadInteractions).values([
      {
        companyId,
        issueId: interactionReviewId,
        kind: "request_confirmation",
        status: "pending",
        continuationPolicy: "wake_assignee",
        payload: { version: 1, prompt: "Confirm review?" },
      },
      {
        companyId,
        issueId: interactionBlockerId,
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy: "wake_assignee",
        payload: { version: 1, questions: [] },
      },
    ]);

    const revApprovalId = randomUUID();
    await db.insert(approvals).values({
      id: revApprovalId,
      companyId,
      type: "request_board_approval",
      status: "revision_requested",
      payload: { title: "Revise blocker" },
    });
    await db.insert(issueApprovals).values({
      companyId,
      issueId: approvalBlockerId,
      approvalId: revApprovalId,
    });

    const executedSql: string[] = [];
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      if (typeof args[0] === "string") executedSql.push(args[0]);
      return Reflect.apply(origUnsafe, this, args);
    };
    let lanes: Awaited<ReturnType<typeof loadAttentionSourceLanes>>;
    try {
      lanes = await loadAttentionSourceLanes({
        readDb: db,
        companyId,
        readCondition: sql`true`,
        dismissals: new Map(),
        timing: createAttentionReadTiming(),
        summaryOnly: true,
        countsOnly: true,
        includeQueues: false,
        includeApprovals: true,
        includeAllSources: true,
        includeJoins: true,
        openDecisionLimit: 50,
      });
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }

    // 1. Exact classification equivalence with standalone listReviewAttention & listBlockerAttentionBatch!
    const standaloneReviews = await svc.listReviewAttention(
      companyId,
      lanes.pre.suspectReviewRows.map((row) => ({ id: row.id, companyId: row.companyId, status: row.status })),
    );
    expect(lanes.reviewAttentionByIssueId).toEqual(standaloneReviews);
    expect(lanes.reviewAttentionByIssueId.get(stalledExternalCandidateReviewId)?.state).toBe("stalled");
    expect(lanes.reviewAttentionByIssueId.get(activeRunReviewId)?.state).toBe("covered");
    expect(lanes.reviewAttentionByIssueId.get(queuedWakeReviewId)?.state).toBe("covered");

    const standaloneBlockers = await svc.listBlockerAttentionBatch(companyId, lanes.blockedIssues);
    for (const root of lanes.blockedIssues) {
      expect(lanes.blockerAttentionOf(root), root.identifier ?? root.id).toEqual(
        standaloneBlockers.attention.get(root.id),
      );
    }
    expect(lanes.blockerAttentionOf(lanes.blockedIssues.find((b) => b.id === blockedByRunRootId)!)).toMatchObject({
      state: "covered",
      blockingTreeLive: true,
    });
    expect(lanes.blockerAttentionOf(lanes.blockedIssues.find((b) => b.id === blockedByWakeRootId)!)).toMatchObject({
      state: "covered",
      blockingTreeLive: true,
    });
    expect(lanes.blockerAttentionOf(lanes.blockedIssues.find((b) => b.id === blockedByInteractionRootId)!)).toMatchObject({
      state: "covered",
      blockingTreeLive: true,
    });
    expect(lanes.blockerAttentionOf(lanes.blockedIssues.find((b) => b.id === blockedByApprovalRootId)!)).toMatchObject({
      state: "covered",
      blockingTreeLive: true,
    });
    expect(lanes.blockerAttentionOf(lanes.blockedIssues.find((b) => b.id === blockedByRecoveryRootId)!)).toMatchObject({
      state: "covered",
      blockingTreeLive: true,
    });
    expect(lanes.blockerAttentionOf(lanes.blockedIssues.find((b) => b.id === blockedParentWithPausedChildId)!)).toMatchObject({
      state: "needs_attention",
      blockingTreeLive: false,
      terminalBlockerIssueId: pausedChildId,
    });

    // 2. Assert zero duplicate SQL queries across review liveness and blocker graph!
    const pendingInteractionQueries = executedSql.filter(
      (q) =>
        q.includes('"issue_thread_interactions"') &&
        q.includes("= 'pending'") &&
        !q.includes('"tool_action_deliveries"'),
    );
    expect(pendingInteractionQueries).toHaveLength(1);

    const recoveryActionQueries = executedSql.filter(
      (q) => q.includes('from "issue_recovery_actions"') && !q.includes('"issue_recovery_actions" hold'),
    );
    expect(recoveryActionQueries).toHaveLength(1);

    // Live runs and active wakes are fetched once in the shared liveness bundle,
    // never re-queried in `lane_blocker_graph` or `lane_review_liveness`.
    const sharedLivenessBundleQueries = executedSql.filter((q) => q.includes('_shared."activeRuns"'));
    expect(sharedLivenessBundleQueries).toHaveLength(1);
    expect(executedSql.some((q) => q.includes("_active_runs"))).toBe(false);
    expect(
      executedSql.some(
        (q) => q.includes('from "agent_wakeup_requests"') && !q.includes('_shared."activeWakes"'),
      ),
    ).toBe(false);

    const issueApprovalsJoinQueries = executedSql.filter(
      (q) => q.includes('"issue_approvals"') && q.includes("revision_requested"),
    );
    expect(issueApprovalsJoinQueries).toHaveLength(1);

    const livenessEscalationQueries = executedSql.filter((q) => q.includes("harness_liveness_escalation"));
    expect(livenessEscalationQueries).toHaveLength(1);

    const companyAgentsQueries = executedSql.filter(
      (q) => q.includes('from "agents"') && !q.includes('"agent_runtime_state"'),
    );
    expect(companyAgentsQueries).toHaveLength(1);

    // Zero heavy status_decisions + chat_conversations LATERAL queries when 0 active chat endpoints exist!
    const externalWaitLateralQueries = executedSql.filter((q) => q.includes('"status_decisions"'));
    expect(externalWaitLateralQueries).toHaveLength(0);

    // Blocker BFS queries inline positive integer LIMIT literals instead of parameterized `limit $N`!
    const blockerBfsQueries = executedSql.filter(
      (q) => (q.includes('"issue_relations"') || q.includes('"issues"."parent_id" in'))
        && !q.includes("recovery_park_carrier"),
    );
    expect(blockerBfsQueries.length).toBeGreaterThanOrEqual(2);
    for (const q of blockerBfsQueries) {
      expect(q).not.toMatch(/\blimit\s+\$\d+/i);
      expect(q).toMatch(/\blimit\s+\d+\b/i);
    }
  });

  it("short-circuits empty targetReviewIds and scopes activeWakes and runLinkedToolWakes to candidate review issues", async () => {
    const { companyId, agentId } = await seed();
    const targetReviewId = randomUUID();
    const targetFallbackWakeReviewId = randomUUID();
    const targetToolReviewId = randomUUID();
    const unrelatedIssueId = randomUUID();

    await db.insert(issues).values([
      { id: targetReviewId, companyId, title: "Target review", status: "in_review", assigneeAgentId: agentId },
      { id: targetFallbackWakeReviewId, companyId, title: "Target fallback wake review", status: "in_review", assigneeAgentId: agentId },
      { id: targetToolReviewId, companyId, title: "Target tool review", status: "in_review", assigneeAgentId: agentId },
      { id: unrelatedIssueId, companyId, title: "Unrelated issue", status: "in_progress", assigneeAgentId: agentId },
    ]);

    const targetInvocationId = randomUUID();
    const unrelatedInvocationId = randomUUID();
    const targetActiveToolRequestId = randomUUID();
    const targetRunLinkedToolRequestId = randomUUID();
    const unrelatedToolRequestId = randomUUID();
    const targetRunId = randomUUID();
    const unrelatedRunId = randomUUID();

    await db.insert(toolInvocations).values([
      {
        id: targetInvocationId,
        companyId,
        toolName: "review.action",
        issueId: targetToolReviewId,
        agentId,
        approvalState: "approved",
        status: "pending",
      },
      {
        id: unrelatedInvocationId,
        companyId,
        toolName: "other.action",
        issueId: unrelatedIssueId,
        agentId,
        approvalState: "approved",
        status: "pending",
      },
    ]);
    await db.insert(toolActionRequests).values([
      {
        id: targetActiveToolRequestId,
        companyId,
        invocationId: targetInvocationId,
        issueId: targetToolReviewId,
        requestedByAgentId: agentId,
        canonicalArgumentsHash: "hash-target-active",
        canonicalArgumentsSummary: { type: "object" } as never,
      },
      {
        id: targetRunLinkedToolRequestId,
        companyId,
        invocationId: targetInvocationId,
        issueId: targetToolReviewId,
        requestedByAgentId: agentId,
        canonicalArgumentsHash: "hash-target-run-linked",
        canonicalArgumentsSummary: { type: "object" } as never,
      },
      {
        id: unrelatedToolRequestId,
        companyId,
        invocationId: unrelatedInvocationId,
        issueId: unrelatedIssueId,
        requestedByAgentId: agentId,
        canonicalArgumentsHash: "hash-unrelated",
        canonicalArgumentsSummary: { type: "object" } as never,
      },
    ]);
    await db.insert(heartbeatRuns).values([
      { id: targetRunId, companyId, agentId, invocationSource: "on_demand", status: "running" },
      { id: unrelatedRunId, companyId, agentId, invocationSource: "on_demand", status: "running" },
    ]);

    const targetDirectWakeId = randomUUID();
    const targetFallbackWakeId = randomUUID();
    const targetToolActiveWakeId = randomUUID();
    const targetRunLinkedToolWakeId = randomUUID();
    const unrelatedActiveWakeId = randomUUID();
    const unrelatedRunLinkedToolWakeId = randomUUID();

    await db.insert(agentWakeupRequests).values([
      {
        id: targetDirectWakeId,
        companyId,
        agentId,
        source: "assignment",
        status: "queued",
        payload: { issueId: targetReviewId },
      },
      {
        id: targetFallbackWakeId,
        companyId,
        agentId,
        source: "assignment",
        status: "queued",
        payload: { _paperclipWakeContext: { issueId: targetFallbackWakeReviewId } },
      },
      {
        id: targetToolActiveWakeId,
        companyId,
        agentId,
        source: "assignment",
        status: "queued",
        idempotencyKey: `tool-action-response:${targetActiveToolRequestId}`,
        payload: {},
      },
      {
        id: unrelatedActiveWakeId,
        companyId,
        agentId,
        source: "assignment",
        status: "queued",
        payload: { issueId: unrelatedIssueId },
      },
      {
        id: targetRunLinkedToolWakeId,
        companyId,
        agentId,
        source: "assignment",
        status: "completed",
        runId: targetRunId,
        idempotencyKey: `tool-action-response:${targetRunLinkedToolRequestId}`,
        payload: {},
      },
      {
        id: unrelatedRunLinkedToolWakeId,
        companyId,
        agentId,
        source: "assignment",
        status: "completed",
        runId: unrelatedRunId,
        idempotencyKey: `tool-action-response:${unrelatedToolRequestId}`,
        payload: {},
      },
    ]);

    // 1. Empty targetReviewIds with no agents/users requested executes 0 SQL statements.
    const origUnsafe = (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe;
    let sqlCount = 0;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      sqlCount += 1;
      return Reflect.apply(origUnsafe, this, args);
    };
    try {
      const emptyResult = await loadConsolidatedReviewAttentionFacts(db, companyId, [], {
        loadIssues: true,
        loadAgents: false,
        loadApprovals: true,
        loadRecoveryActions: true,
      });
      expect(sqlCount).toBe(0);
      expect(emptyResult.activeWakes).toEqual([]);
      expect(emptyResult.runLinkedToolWakes).toEqual([]);
    } finally {
      (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = origUnsafe;
    }

    // 2. Non-empty targetReviewIds returns ONLY wakes and run-linked tool wakes for candidate review issues.
    const scoped = await loadConsolidatedReviewAttentionFacts(
      db,
      companyId,
      [targetReviewId, targetFallbackWakeReviewId, targetToolReviewId],
      {
        loadIssues: true,
        loadAgents: false,
        loadApprovals: false,
        loadRecoveryActions: false,
      },
    );
    expect(scoped.activeWakes.map((row) => row.id).sort()).toEqual(
      [targetDirectWakeId, targetFallbackWakeId, targetToolActiveWakeId].sort(),
    );
    expect(scoped.runLinkedToolWakes.map((row) => row.id)).toEqual([targetRunLinkedToolWakeId]);
  });

  it("scopes active tool-action wakes before touching tool_action_requests, matches column-bound and native-bound active runs, and ignores malformed tool wake keys", async () => {
    const { companyId, agentId } = await seed();
    const columnBoundIssueId = randomUUID();
    const nativeBoundIssueId = randomUUID();
    const legacySnapshotIssueId = randomUUID();
    const toolOnlyIssueId = randomUUID();

    await db.insert(issues).values([
      { id: columnBoundIssueId, companyId, title: "Column-bound run review", status: "in_review", assigneeAgentId: agentId },
      { id: nativeBoundIssueId, companyId, title: "Native-bound run review", status: "in_review", assigneeAgentId: agentId },
      { id: legacySnapshotIssueId, companyId, title: "Legacy snapshot run review", status: "in_review", assigneeAgentId: agentId },
      { id: toolOnlyIssueId, companyId, title: "Historical tool requests review", status: "in_review", assigneeAgentId: agentId },
    ]);

    const invocationId = randomUUID();
    const historicalToolRequestIds = Array.from({ length: 120 }, () => randomUUID());
    const targetHistoricalToolRequestId = historicalToolRequestIds[historicalToolRequestIds.length - 1]!;
    await db.insert(toolInvocations).values({
      id: invocationId,
      companyId,
      toolName: "review.action",
      issueId: toolOnlyIssueId,
      agentId,
      approvalState: "approved",
      status: "pending",
    });
    await db.insert(toolActionRequests).values(
      historicalToolRequestIds.map((id, idx) => ({
        id,
        companyId,
        invocationId,
        issueId: toolOnlyIssueId,
        requestedByAgentId: agentId,
        canonicalArgumentsHash: `hash-historical-tool-${idx}`,
        canonicalArgumentsSummary: { type: "object" } as never,
      })),
    );

    const columnBoundRunId = randomUUID();
    const nativeBoundRunId = randomUUID();
    const legacySnapshotRunId = randomUUID();
    const scheduledRetryRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: columnBoundRunId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: columnBoundIssueId,
        invocationSource: "on_demand",
        status: "running",
        contextSnapshot: null,
      },
      {
        id: nativeBoundRunId,
        companyId,
        agentId,
        scopeKind: "company",
        issueId: null,
        nativeIssueId: nativeBoundIssueId,
        invocationSource: "on_demand",
        status: "running",
        contextSnapshot: null,
      },
      {
        id: legacySnapshotRunId,
        companyId,
        agentId,
        scopeKind: "company",
        issueId: null,
        invocationSource: "on_demand",
        status: "queued",
        contextSnapshot: { taskId: legacySnapshotIssueId },
      },
      {
        id: scheduledRetryRunId,
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: toolOnlyIssueId,
        invocationSource: "on_demand",
        status: "scheduled_retry",
        contextSnapshot: { issueId: toolOnlyIssueId },
      },
    ]);

    await db.$client.unsafe("VACUUM ANALYZE tool_action_requests, agent_wakeup_requests, heartbeat_runs");

    type PlanNode = {
      "Relation Name"?: string;
      "Index Name"?: string;
      "Actual Loops"?: number;
      "Actual Rows"?: number;
      "Rows Removed by Filter"?: number;
      Plans?: PlanNode[];
    };
    const collectToolActionNodes = (node: PlanNode, out: PlanNode[] = []): PlanNode[] => {
      if (node["Relation Name"] === "tool_action_requests") out.push(node);
      for (const child of node.Plans ?? []) collectToolActionNodes(child, out);
      return out;
    };
    const collectIndexNames = (node: PlanNode, out: string[] = []): string[] => {
      if (node["Index Name"]) out.push(node["Index Name"]);
      for (const child of node.Plans ?? []) collectIndexNames(child, out);
      return out;
    };
    const formatExplainLiteral = (value: unknown) =>
      Array.isArray(value)
        ? `'{${value.map((item) => String(item).replaceAll('"', '\\"').replaceAll("'", "''")).join(",")}}'`
        : `'${String(value).replaceAll("'", "''")}'`;
    const explainCapturedQuery = async (capturedSql: string, capturedParams: unknown[]) => {
      const rows = await db.$client.begin(async (tx) => {
        await tx.unsafe("SET LOCAL enable_seqscan = off");
        await tx.unsafe(`PREPARE review_wake_explain AS ${capturedSql}`);
        const plan = await tx.unsafe(
          `EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE review_wake_explain(${capturedParams.map(formatExplainLiteral).join(", ")})`,
        );
        await tx.unsafe("DEALLOCATE review_wake_explain");
        return plan as unknown as Array<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>;
      });
      return rows[0]!["QUERY PLAN"][0]!.Plan;
    };

    const runWithCapture = async () => {
      let capturedSql = "";
      let capturedParams: unknown[] = [];
      let queryCount = 0;
      const origUnsafe = (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe;
      (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
        queryCount += 1;
        if (typeof args[0] === "string") {
          capturedSql = args[0];
          capturedParams = Array.isArray(args[1]) ? args[1] : [];
        }
        return Reflect.apply(origUnsafe, this, args);
      };
      try {
        const result = await loadConsolidatedReviewAttentionFacts(
          db,
          companyId,
          [columnBoundIssueId, nativeBoundIssueId, legacySnapshotIssueId, toolOnlyIssueId],
          {
            loadIssues: true,
            loadAgents: false,
            loadApprovals: false,
            loadRecoveryActions: false,
            // Check wake matching separately from undelivered deliveries so tool_action_requests
            // nodes in EXPLAIN ANALYZE reflect only active/run-linked wake lookups.
            undeliveredToolDeliveryIssueIds: [],
          },
        );
        return { result, capturedSql, capturedParams, queryCount };
      } finally {
        (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = origUnsafe;
      }
    };

    // 1. Zero active wakes: column-bound, native-bound, and legacy snapshot runs match (in both loaders),
    //    scheduled_retry is excluded, and EXPLAIN ANALYZE proves 0 loops / 0 rows scanned on tool_action_requests
    //    despite 120 historical rows.
    const expectedActiveRuns = [
      { id: columnBoundRunId, issueId: columnBoundIssueId },
      { id: nativeBoundRunId, issueId: nativeBoundIssueId },
      { id: legacySnapshotRunId, issueId: legacySnapshotIssueId },
    ].sort((a, b) => a.id.localeCompare(b.id));

    const zeroWakeRun = await runWithCapture();
    expect(
      zeroWakeRun.result.activeRuns
        .map((row) => ({ id: row.id, issueId: row.issueId }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(expectedActiveRuns);

    const sharedFacts = await loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false });
    expect(
      sharedFacts.activeRuns
        .map((row) => ({ id: row.id, issueId: row.issueId }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(expectedActiveRuns);

    expect(zeroWakeRun.result.activeWakes).toEqual([]);
    expect(zeroWakeRun.result.runLinkedToolWakes).toEqual([]);
    expect(zeroWakeRun.queryCount).toBe(1);
    expect(zeroWakeRun.capturedSql).toContain("_active_tool_action_wakes");
    expect(zeroWakeRun.capturedSql).not.toContain("_review_tool_action_keys");

    const zeroWakePlan = await explainCapturedQuery(zeroWakeRun.capturedSql, zeroWakeRun.capturedParams);
    const zeroWakeToolNodes = collectToolActionNodes(zeroWakePlan);
    for (const node of zeroWakeToolNodes) {
      expect(node["Actual Loops"] ?? 0).toBe(0);
      expect(node["Actual Rows"] ?? 0).toBe(0);
    }

    // 2. Valid active tool-action wake: matches via bounded PK lookup (<= 1 row scanned across 20 historical requests).
    const validToolWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: validToolWakeId,
      companyId,
      agentId,
      source: "assignment",
      status: "queued",
      idempotencyKey: `tool-action-response:${targetHistoricalToolRequestId}`,
      payload: {},
    });

    const oneWakeRun = await runWithCapture();
    expect(oneWakeRun.result.activeWakes.map((row) => row.id)).toEqual([validToolWakeId]);
    const oneWakePlan = await explainCapturedQuery(oneWakeRun.capturedSql, oneWakeRun.capturedParams);
    const oneWakeToolNodes = collectToolActionNodes(oneWakePlan);
    const executedToolNodes = oneWakeToolNodes.filter((node) => (node["Actual Loops"] ?? 0) > 0);
    expect(executedToolNodes).toHaveLength(1);
    expect(collectIndexNames(executedToolNodes[0]!)).toContain("tool_action_requests_pkey");
    expect(executedToolNodes[0]!["Actual Rows"]).toBe(1);
    expect(executedToolNodes[0]!["Actual Loops"]).toBe(1);
    expect(executedToolNodes[0]!["Rows Removed by Filter"] ?? 0).toBe(0);

    // 3. Malformed tool-action-response idempotency key on an active wake must not fail UUID parsing.
    const malformedWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: malformedWakeId,
      companyId,
      agentId,
      source: "assignment",
      status: "queued",
      idempotencyKey: "tool-action-response:not-a-valid-uuid",
      payload: {},
    });

    const malformedResult = await loadConsolidatedReviewAttentionFacts(
      db,
      companyId,
      [columnBoundIssueId, legacySnapshotIssueId, toolOnlyIssueId],
      {
        loadIssues: false,
        loadAgents: false,
        loadApprovals: false,
        loadRecoveryActions: false,
        undeliveredToolDeliveryIssueIds: [],
      },
    );
    expect(malformedResult.activeWakes.map((row) => row.id)).toEqual([validToolWakeId]);
  });
});

// SUP-15713: review liveness was gated on `status === "in_review"`, so a card
// whose stage-decision write was rejected (returned to active work, e.g.
// in_progress) while the stage stayed `pending` with an invokable
// `currentParticipant` was invisible to every liveness path and to
// `reviewAttention`. These pure-function tests pin the widened gate: admit a
// card that is in review OR carrying a live pending stage decision, while
// still excluding terminal statuses and preserving blocker-chain precedence.
describe("review liveness status widening (SUP-15713)", () => {
  const companyId = "co-sup-15713";
  const graceMs = 30 * 60 * 1000;

  function agent(overrides: Record<string, unknown> = {}) {
    return {
      id: "exec-cto",
      companyId,
      name: "exec-CTO",
      role: "cto",
      title: null,
      status: "idle",
      reportsTo: null,
      ...overrides,
    };
  }

  const cto = agent();
  const supportCR = agent({
    id: "support-cr",
    name: "support-CR",
    role: "engineer",
    reportsTo: "exec-cto",
  });

  function pendingReviewState(participantAgentId: string, pendingSince: string) {
    return {
      status: "pending",
      currentStageType: "review",
      currentStageIndex: 0,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      changesRequestedCount: 1,
      currentParticipant: { type: "agent", agentId: participantAgentId },
      pendingSince,
    };
  }

  function card(overrides: Record<string, unknown> = {}) {
    return {
      id: "card-sup-15696",
      companyId,
      identifier: "SUP-15696",
      title: "Review liveness strand",
      status: "in_progress",
      assigneeAgentId: "exec-cto",
      assigneeUserId: null,
      createdByAgentId: null,
      createdByUserId: null,
      // Stage armed 2h ago (past the 30m grace) with a live invokable
      // participant and no card-scoped wake/run — the exact SUP-15696 shape.
      executionState: pendingReviewState("support-cr", new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()),
      ...overrides,
    };
  }

  it("produces a liveness finding for an in_progress card with a stale pending review stage", () => {
    const findings = classifyIssueGraphLiveness({
      issues: [card()],
      relations: [],
      agents: [supportCR, cto],
      participantGraceMs: graceMs,
      now: new Date(),
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      issueId: "card-sup-15696",
      state: "in_review_without_action_path",
      recommendedOwnerAgentId: "exec-cto",
      incidentKey: `harness_liveness:${companyId}:card-sup-15696:in_review_without_action_path:card-sup-15696`,
    });
    // The finding names the participant that is awaiting the decision.
    expect(findings[0].reason).toContain("support-CR");
  });

  it("reports a fresh in_progress review participant as a maintained execution_participant path", () => {
    const issue = card({
      executionState: pendingReviewState("support-cr", new Date(Date.now() - 5 * 60 * 1000).toISOString()),
    });
    const paths = classifyIssueReviewPaths(
      { issues: [issue], relations: [], agents: [supportCR, cto], participantGraceMs: graceMs, now: new Date() },
      issue,
    );
    expect(paths).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "execution_participant", agentId: "support-cr" })]),
    );
  });

  it.each(["in_progress", "todo", "backlog", "blocked"])(
    "keeps batched and single review paths aligned for a pending stage on %s",
    (status) => {
      const now = new Date("2026-11-16T12:00:00Z");
      const issue = card({ status, executionState: pendingReviewState("support-cr", now.toISOString()) });
      const input = { issues: [issue], relations: [], agents: [supportCR, cto], participantGraceMs: graceMs, now };
      const expected = [{ kind: "execution_participant", ref: "support-cr", agentId: "support-cr", userId: null, since: null }];
      expect(createIssueReviewPathClassifier(input)(issue)).toEqual(expected);
      expect(classifyIssueReviewPaths(input, issue)).toEqual(expected);
    },
  );

  it.each([
    { status: "paused", companyId },
    { status: "idle", companyId: "other-company" },
  ])("does not widen review paths for an unavailable or foreign participant: %j", (participant) => {
    const now = new Date("2026-11-16T12:00:00Z");
    const issue = card({ executionState: pendingReviewState("support-cr", now.toISOString()) });
    const input = { issues: [issue], relations: [], agents: [{ ...supportCR, ...participant }, cto], now };
    expect(createIssueReviewPathClassifier(input)(issue)).toEqual([]);
    expect(classifyIssueReviewPaths(input, issue)).toEqual([]);
    expect(classifyIssueGraphLiveness(input)).toEqual([]);
  });

  it.each(["done", "cancelled"])("does not return review paths for a fresh pending stage on %s", (status) => {
    const now = new Date("2026-11-16T12:00:00Z");
    const issue = card({ status, executionState: pendingReviewState("support-cr", now.toISOString()) });
    const input = { issues: [issue], relations: [], agents: [supportCR, cto], now };
    expect(createIssueReviewPathClassifier(input)(issue)).toEqual([]);
    expect(classifyIssueReviewPaths(input, issue)).toEqual([]);
    expect(classifyIssueGraphLiveness(input)).toEqual([]);
  });

  it("does not produce a review finding when a blocked card still has an unresolved first-class blocker", () => {
    const findings = classifyIssueGraphLiveness({
      issues: [
        card({ status: "blocked" }),
        {
          id: "blocker-sup-15713",
          companyId,
          identifier: "BLK-1",
          title: "First-class blocker",
          status: "todo",
          assigneeAgentId: null,
          assigneeUserId: null,
          executionState: null,
        },
      ],
      relations: [{ companyId, blockerIssueId: "blocker-sup-15713", blockedIssueId: "card-sup-15696" }],
      agents: [supportCR, cto],
      participantGraceMs: graceMs,
      now: new Date(),
    });

    // The blocker chain still owns the card: exactly one finding, and it is a
    // blocked finding — not a review finding.
    expect(findings).toHaveLength(1);
    expect(findings[0].state).toBe("blocked_by_unassigned_issue");
  });

  it("produces no finding for done or cancelled cards carrying a stale pending executionState", () => {
    for (const status of ["done", "cancelled"]) {
      const findings = classifyIssueGraphLiveness({
        issues: [card({ status })],
        relations: [],
        agents: [supportCR, cto],
        participantGraceMs: graceMs,
        now: new Date(),
      });
      expect(findings, status).toEqual([]);
    }
  });

});
