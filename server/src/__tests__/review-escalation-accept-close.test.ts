import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentApiKeys,
  agentWakeupRequests,
  agents,
  approvals,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issueExecutionDecisions,
  issueInboxArchives,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { applyReviewEscalationDecision } from "../services/issue-stage-decision.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// SUP-17552: accepting a round-cap review escalation whose escalated review stage
// is the FINAL stage must render the same `done` close the normal reviewer-approval
// route does — `status = "done"` AND `completedAt` set — not leave the card parked
// `in_progress` with `completedAt: null` (the SUP-17292 defect). The mocked
// `issue-execution-policy-routes.test.ts` asserts the update patch; this file proves
// the persisted row through the real service + database so `completedAt` is covered.
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres review-escalation accept close tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("review-escalation accept closes the final stage done", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  type WakeupOptions = Parameters<ReturnType<typeof heartbeatService>["wakeup"]>[1];
  const enqueueWakeup = vi.fn(async (_agentId: string, _options: WakeupOptions) => ({
    id: randomUUID(),
  }));

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-review-escalation-accept-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    enqueueWakeup.mockClear();
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.delete(issueThreadInteractions);
    await db.delete(issueExecutionDecisions);
    await db.delete(issueApprovals);
    await db.delete(approvals);
    await db.delete(issueComments);
    await db.delete(issueRecoveryActions);
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueInboxArchives);
    await db.delete(issues);
    await db.delete(companyMemberships);
    await db.delete(agentApiKeys);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(boardApiKeys);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany(prefix: string) {
    const companyId = randomUUID();
    const reviewerAgentId = randomUUID();
    const returnAgentId = randomUUID();
    const escalationUserId = `${prefix.toLowerCase()}-escalation-user`;
    await db.insert(companies).values({
      id: companyId,
      name: `${prefix} Company`,
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: reviewerAgentId,
        companyId,
        name: `${prefix} Reviewer`,
        role: "engineer",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: returnAgentId,
        companyId,
        name: `${prefix} Return`,
        role: "engineer",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: escalationUserId,
      status: "active",
      membershipRole: "operator",
    });
    return { companyId, reviewerAgentId, returnAgentId, escalationUserId };
  }

  // The SUP-17292 shape: a review stage that exhausted its round cap
  // (`changesRequestedCount: 3`), so the card is parked on a human with the agent
  // it should return to preserved as `executionState.returnAssignee`, and a pending
  // `review-escalation:*` confirmation addressed to that human.
  async function seedRoundCapEscalation(input: {
    companyId: string;
    reviewerAgentId: string;
    returnAgentId: string;
    escalationUserId: string;
    identifier: string;
    deliveryRequirement?: "repository_delivery" | "record_only";
  }) {
    const issueId = randomUUID();
    const escalatedStageId = randomUUID();
    const stages = [
      {
        id: escalatedStageId,
        type: "review",
        approvalsNeeded: 1,
        participants: [{ id: randomUUID(), type: "agent", agentId: input.reviewerAgentId }],
      },
    ];
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      identifier: input.identifier,
      title: input.identifier,
      status: "in_review",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: input.escalationUserId,
      responsibleUserId: input.escalationUserId,
      deliveryRequirement: input.deliveryRequirement ?? "repository_delivery",
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages,
      },
      executionState: {
        status: "pending",
        currentStageId: escalatedStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "user", userId: input.escalationUserId },
        returnAssignee: { type: "agent", agentId: input.returnAgentId },
        completedStageIds: [],
        changesRequestedCount: 3,
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    // Three prior request-changes verdicts, as SUP-17292 carried.
    await db.insert(issueExecutionDecisions).values(
      Array.from({ length: 3 }, () => ({
        companyId: input.companyId,
        issueId,
        stageId: escalatedStageId,
        stageType: "review",
        actorAgentId: input.reviewerAgentId,
        outcome: "changes_requested",
        body: "Changes requested.",
      })),
    );
    const [interaction] = await db
      .insert(issueThreadInteractions)
      .values({
        companyId: input.companyId,
        issueId,
        kind: "request_confirmation",
        status: "pending",
        createdByUserId: input.escalationUserId,
        addresseeUserId: input.escalationUserId,
        continuationPolicy: "wake_assignee",
        requestedResolverPolicy: "human_only",
        effectiveResolverPolicy: "human_only",
        idempotencyKey: `review-escalation:${issueId}:${escalatedStageId}:3:0123456789abcdef`,
        payload: {
          version: 1,
          prompt: "Approve this review, or request further changes (round cap reached).",
        },
      })
      .returning();
    return { issueId, escalatedStageId, interactionId: interaction.id };
  }

  function app(actor: Record<string, unknown>) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    testApp.use(
      "/api",
      issueRoutes(db, {} as any, {
        stalledReviewDecisionEnqueueWakeup: enqueueWakeup as any,
      }),
    );
    testApp.use(errorHandler);
    return testApp;
  }

  function boardActor(companyId: string, userId: string) {
    return {
      type: "board",
      source: "session",
      userId,
      companyIds: [companyId],
      memberships: [{ companyId, status: "active", membershipRole: "operator" }],
      isInstanceAdmin: false,
    };
  }

  it("record_only escalation acceptance uses the shared guard without repository delivery (SUP-21258)", async () => {
    for (const [prefix, deliveryRequirement] of [
      ["R21258A", "record_only"],
      ["R21258B", "repository_delivery"],
    ] as const) {
      const seeded = await seedCompany(prefix);
      const { issueId, interactionId } = await seedRoundCapEscalation({
        companyId: seeded.companyId,
        reviewerAgentId: seeded.reviewerAgentId,
        returnAgentId: seeded.returnAgentId,
        escalationUserId: seeded.escalationUserId,
        identifier: `${prefix}-1`,
        deliveryRequirement,
      });

      const res = await request(app(boardActor(seeded.companyId, seeded.escalationUserId)))
        .post(`/api/issues/${issueId}/interactions/${interactionId}/accept`)
        .send({});

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const row = await db
        .select({ status: issues.status, deliveryRequirement: issues.deliveryRequirement })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      expect(row).toMatchObject({ status: "done", deliveryRequirement });
      const guardAuditRows = await db
        .select({ action: activityLog.action, details: activityLog.details })
        .from(activityLog)
        .where(eq(activityLog.entityId, issueId));
      const recordOnlyAudits = guardAuditRows.filter((row) =>
        row.action === "issue.done_transition_guard_skipped" &&
        row.details && typeof row.details === "object" && "skipReason" in row.details && (row.details as { skipReason?: unknown }).skipReason === "record_only_delivery_skipped",
      );
      expect(recordOnlyAudits).toHaveLength(deliveryRequirement === "record_only" ? 1 : 0);
      if (deliveryRequirement === "record_only") {
        expect(recordOnlyAudits[0]?.details).toMatchObject({
          reason: "Record-only delivery requirement: repository/PR delivery is not required; transition allowed",
          skipReason: "record_only_delivery_skipped",
          branch: null,
          defaultRef: null,
          owner: null,
          repo: null,
          decisionCarried: true,
          source: "done_transition_guard",
        });
      }
      await db.delete(issueThreadInteractions);
      await db.delete(issueExecutionDecisions);
      await db.delete(issueApprovals);
      await db.delete(approvals);
      await db.delete(issueComments);
      await db.delete(issueRecoveryActions);
      await db.delete(activityLog);
      await db.delete(heartbeatRunEvents);
      await db.delete(heartbeatRuns);
      await db.delete(agentWakeupRequests);
      await db.delete(issueInboxArchives);
      await db.delete(issues);
      await db.delete(companyMemberships);
      await db.delete(agents);
      await db.delete(companies);
      enqueueWakeup.mockClear();
    }
  });

  it("closes the final stage done with completedAt set (SUP-17292 regression)", async () => {
    const seeded = await seedCompany("REC");
    const { issueId, interactionId, escalatedStageId } = await seedRoundCapEscalation({
      companyId: seeded.companyId,
      reviewerAgentId: seeded.reviewerAgentId,
      returnAgentId: seeded.returnAgentId,
      escalationUserId: seeded.escalationUserId,
      identifier: "REC-1",
    });

    const res = await request(app(boardActor(seeded.companyId, seeded.escalationUserId)))
      .post(`/api/issues/${issueId}/interactions/${interactionId}/accept`)
      .send({});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ id: interactionId, status: "accepted" });

    const row = await db
      .select({
        status: issues.status,
        completedAt: issues.completedAt,
        executionState: issues.executionState,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);

    expect(row?.status).toBe("done");
    expect(row?.completedAt).not.toBeNull();
    expect(row?.executionState).toMatchObject({
      status: "completed",
      currentStageId: null,
      completedStageIds: [escalatedStageId],
      lastDecisionOutcome: "approved",
    });

    // A closed card has no continuation wake target: the accept door must not wake
    // the return assignee back into a done card.
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("records the board key on a future verification lost by the accept close", async () => {
    const seeded = await seedCompany("RECMON");
    const { issueId, interactionId } = await seedRoundCapEscalation({
      companyId: seeded.companyId,
      reviewerAgentId: seeded.reviewerAgentId,
      returnAgentId: seeded.returnAgentId,
      escalationUserId: seeded.escalationUserId,
      identifier: "RECMON-1",
      deliveryRequirement: "record_only",
    });
    const nextCheckAt = "2099-12-01T12:00:00.000Z";
    const [seededIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    await db.update(issues).set({
      executionPolicy: {
        ...(seededIssue!.executionPolicy as Record<string, unknown>),
        monitor: { nextCheckAt, recoveryPolicy: "wake_owner", notes: "Verify deployment tomorrow" },
      },
      monitorNextCheckAt: new Date(nextCheckAt),
    }).where(eq(issues.id, issueId));
    await db.insert(authUsers).values({
      id: seeded.escalationUserId,
      name: "Escalation User",
      email: "escalation-user@example.com",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const keyId = randomUUID();
    await db.insert(boardApiKeys).values({
      id: keyId,
      userId: seeded.escalationUserId,
      name: "escalation-key",
      keyHash: randomUUID(),
      scope: "all_access",
    });

    const res = await request(app({
      ...boardActor(seeded.companyId, seeded.escalationUserId),
      source: "board_key",
      keyId,
    }))
      .post(`/api/issues/${issueId}/interactions/${interactionId}/accept`)
      .send({});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [closed] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(closed).toMatchObject({ status: "done", monitorNextCheckAt: null });
    const clears = (await db.select().from(activityLog).where(eq(activityLog.entityId, issueId)))
      .filter((row) => row.action === "issue.monitor_cleared");
    expect(clears).toHaveLength(1);
    expect(clears[0]).toMatchObject({
      actorType: "user",
      actorId: seeded.escalationUserId,
      boardApiKeyId: keyId,
      details: {
        previousNextCheckAt: nextCheckAt,
        recoveryPolicy: "wake_owner",
        reason: "cleared_by_close_future_check",
      },
    });
  });

  // The decision runs as the stage's seated agent: the lost-check record names
  // that agent, its run, and the key's responsible user, and a run that Stop has
  // cancelled cannot approve and close.
  async function seedAgentSeatedFinalReview() {
    const seeded = await seedCompany("RECAG");
    const { issueId } = await seedRoundCapEscalation({
      companyId: seeded.companyId,
      reviewerAgentId: seeded.reviewerAgentId,
      returnAgentId: seeded.returnAgentId,
      escalationUserId: seeded.escalationUserId,
      identifier: "RECAG-1",
      deliveryRequirement: "record_only",
    });
    const nextCheckAt = "2099-12-01T12:00:00.000Z";
    const [seededIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    await db.update(issues).set({
      assigneeAgentId: seeded.reviewerAgentId,
      assigneeUserId: null,
      responsibleUserId: null,
      executionPolicy: {
        ...(seededIssue!.executionPolicy as Record<string, unknown>),
        monitor: { nextCheckAt, recoveryPolicy: "wake_owner", notes: "Verify deployment tomorrow" },
      },
      executionState: {
        ...(seededIssue!.executionState as Record<string, unknown>),
        currentParticipant: { type: "agent", agentId: seeded.reviewerAgentId },
      },
      monitorNextCheckAt: new Date(nextCheckAt),
    }).where(eq(issues.id, issueId));
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: seeded.companyId, agentId: seeded.reviewerAgentId, status: "running",
      contextSnapshot: { issueId },
    }).returning();
    const [key] = await db.insert(agentApiKeys).values({
      companyId: seeded.companyId, agentId: seeded.reviewerAgentId, name: "reviewer-key",
      keyHash: randomUUID(), responsibleUserId: "key-owner",
    }).returning();
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    return { seeded, issue: issue!, run: run!, key: key!, nextCheckAt };
  }

  it("refuses an escalation approval by the agent that recorded the delivery (SUP-28683, mutant M34)", async () => {
    const { seeded, issue, run, key } = await seedAgentSeatedFinalReview();
    const headSha = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";
    await db.update(issues).set({
      executionState: {
        ...(issue.executionState as Record<string, unknown>),
        currentParticipant: { type: "agent", agentId: seeded.reviewerAgentId },
        deliveryAuthor: { type: "agent", agentId: seeded.returnAgentId },
        delivery: { branch: "RECAG-1-delivery", headSha, recordedByRunId: run.id, recordedAt: new Date().toISOString() },
      },
    }).where(eq(issues.id, issue.id));
    const [seededIssue] = await db.select().from(issues).where(eq(issues.id, issue.id));
    await expect(applyReviewEscalationDecision({
      db,
      issue: seededIssue!,
      requestedStatus: "done",
      decisionBody: "Approved.",
      finalStageDisposition: "done",
      actor: { agentId: seeded.reviewerAgentId, userId: null, runId: run.id, agentApiKeyId: key.id },
    })).rejects.toThrow(/own delivery|another reviewer/i);
    const rows = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issue.id));
    expect(rows.filter((r) => r.outcome === "approved")).toEqual([]);
  });

  it("records the seated agent, its run and its key on a future verification lost by the decision close", async () => {
    const { seeded, issue, run, key, nextCheckAt } = await seedAgentSeatedFinalReview();
    const resolution = await applyReviewEscalationDecision({
      db,
      issue,
      requestedStatus: "done",
      decisionBody: "Approved.",
      finalStageDisposition: "done",
      actor: { agentId: seeded.reviewerAgentId, userId: null, runId: run.id, agentApiKeyId: key.id },
    });
    expect(resolution?.status).toBe("done");
    const clears = (await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id)))
      .filter((row) => row.action === "issue.monitor_cleared");
    expect(clears).toHaveLength(1);
    expect(clears[0]).toMatchObject({
      actorType: "agent",
      actorId: seeded.reviewerAgentId,
      agentId: seeded.reviewerAgentId,
      runId: run.id,
      responsibleUserId: "key-owner",
      details: { previousNextCheckAt: nextCheckAt, reason: "cleared_by_close_future_check" },
    });
  });

  it("a non-board user escalation accept is refused and writes no close rows", async () => {
    const seeded = await seedCompany("PRB");
    const seed = { companyId: seeded.companyId, reviewerAgentId: seeded.reviewerAgentId, returnAgentId: seeded.returnAgentId, escalationUserId: seeded.escalationUserId };
    const issueId = randomUUID();
    const stageId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seed.companyId,
      identifier: "PRB-1",
      title: "PRB-1",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: seed.escalationUserId,
      responsibleUserId: seed.escalationUserId,
      deliveryRequirement: "record_only",
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [
          {
            id: stageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId: seed.reviewerAgentId }],
          },
        ],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "user", userId: seed.escalationUserId },
        returnAssignee: { type: "agent", agentId: seed.returnAgentId },
        completedStageIds: [],
        changesRequestedCount: 3,
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    await db.insert(issueExecutionDecisions).values(
      Array.from({ length: 3 }, () => ({
        companyId: seed.companyId,
        issueId,
        stageId,
        stageType: "review",
        actorAgentId: seed.reviewerAgentId,
        outcome: "changes_requested",
        body: "Changes requested.",
      })),
    );
    const [interaction] = await db
      .insert(issueThreadInteractions)
      .values({
        companyId: seed.companyId,
        issueId,
        kind: "request_confirmation",
        status: "pending",
        createdByUserId: seed.escalationUserId,
        addresseeUserId: seed.escalationUserId,
        continuationPolicy: "wake_assignee",
        requestedResolverPolicy: "human_only",
        effectiveResolverPolicy: "human_only",
        idempotencyKey: `review-escalation:${issueId}:${stageId}:3:0123456789abcdef`,
        payload: {
          version: 1,
          prompt: "Approve this review, or request further changes (round cap reached).",
        },
      })
      .returning();
    const userActor = {
      type: "user",
      source: "session",
      userId: seed.escalationUserId,
      companyIds: [seed.companyId],
      memberships: [{ companyId: seed.companyId, status: "active", membershipRole: "operator" }],
      isInstanceAdmin: false,
    };
    const res = await request(app(userActor))
      .post(`/api/issues/${issueId}/interactions/${interaction.id}/accept`)
      .send({});

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    const rows = await db.select({ action: activityLog.action }).from(activityLog).where(eq(activityLog.entityId, issueId));
    expect(rows.map((row) => row.action)).toEqual([]);
  });

  it("a non-closing escalation accept writes no guard-skip row", async () => {
    const seeded = await seedCompany("NCL");
    const issueId = randomUUID();
    const firstStageId = randomUUID();
    const secondStageId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      identifier: "NCL-1",
      title: "NCL-1",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: seeded.escalationUserId,
      responsibleUserId: seeded.escalationUserId,
      deliveryRequirement: "repository_delivery",
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [
          {
            id: firstStageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId: seeded.reviewerAgentId }],
          },
          {
            id: secondStageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "user", userId: seeded.escalationUserId }],
          },
        ],
      },
      executionState: {
        status: "pending",
        currentStageId: firstStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "user", userId: seeded.escalationUserId },
        returnAssignee: { type: "agent", agentId: seeded.returnAgentId },
        completedStageIds: [],
        changesRequestedCount: 3,
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    await db.insert(issueExecutionDecisions).values(
      Array.from({ length: 3 }, () => ({
        companyId: seeded.companyId,
        issueId,
        stageId: firstStageId,
        stageType: "review",
        actorAgentId: seeded.reviewerAgentId,
        outcome: "changes_requested",
        body: "Changes requested.",
      })),
    );
    const [interaction] = await db
      .insert(issueThreadInteractions)
      .values({
        companyId: seeded.companyId,
        issueId,
        kind: "request_confirmation",
        status: "pending",
        createdByUserId: seeded.escalationUserId,
        addresseeUserId: seeded.escalationUserId,
        continuationPolicy: "wake_assignee",
        requestedResolverPolicy: "human_only",
        effectiveResolverPolicy: "human_only",
        idempotencyKey: `review-escalation:${issueId}:${firstStageId}:3:0123456789abcdef`,
        payload: {
          version: 1,
          prompt: "Approve this review, or request further changes (round cap reached).",
        },
      })
      .returning();

    const res = await request(app(boardActor(seeded.companyId, seeded.escalationUserId)))
      .post(`/api/issues/${issueId}/interactions/${interaction.id}/accept`)
      .send({});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [row] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
    expect(row?.status).toBe("in_review");
    const guardSkips = await db
      .select({ action: activityLog.action })
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId));
    expect(guardSkips.filter((entry) => entry.action === "issue.done_transition_guard_skipped")).toHaveLength(0);
  });

  it("refuses a decision close from a cancelled run and leaves the review and monitor untouched", async () => {
    const { seeded, issue, run, key, nextCheckAt } = await seedAgentSeatedFinalReview();
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
    await expect(applyReviewEscalationDecision({
      db,
      issue,
      requestedStatus: "done",
      decisionBody: "Approved.",
      finalStageDisposition: "done",
      actor: { agentId: seeded.reviewerAgentId, userId: null, runId: run.id, agentApiKeyId: key.id },
    })).rejects.toMatchObject({ details: { code: "agent_run_cancelled" } });
    const [after] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(after).toMatchObject({ status: "in_review", monitorNextCheckAt: new Date(nextCheckAt) });
    const decisions = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issue.id));
    expect(decisions).toHaveLength(3);
    const clears = (await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id)))
      .filter((row) => row.action === "issue.monitor_cleared");
    expect(clears).toEqual([]);
  });
});
