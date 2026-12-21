import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  authUsers,
  companyMemberships,
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issueTreeHolds,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { issueService } from "../services/issues.js";
import { buildReleaseAssurancePolicy } from "../services/release-assurance.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres stale execution lock route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("stale issue execution lock routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-stale-execution-lock-routes-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return app;
  }

  async function seedCompanyAgentAndRuns() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const failedRunId = randomUUID();
    const currentRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({ id: "board-user", name: "Board", email: "board@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "board-user", status: "active", membershipRole: "admin" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: failedRunId,
        companyId,
        agentId,
        status: "failed",
        invocationSource: "manual",
        finishedAt: new Date(),
      },
      {
        id: currentRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "manual",
        startedAt: new Date(),
      },
    ]);

    return { companyId, agentId, failedRunId, currentRunId };
  }

  /**
   * Anchor the actor's run on the issue it is about to write to.
   *
   * Agent writes are contained per heartbeat run, and that guard fails closed on
   * a run whose contextSnapshot names no issue — it cannot tell whether the
   * write is cross-issue, so it refuses rather than leave the cap uncountable.
   * The runs here are seeded before their issue exists, so they are stamped
   * afterwards, which is also what a real run working the issue looks like.
   */
  async function anchorRunToIssue(runId: string, issueId: string) {
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { issueId } })
      .where(eq(heartbeatRuns.id, runId));
  }

  function agentActor(companyId: string, agentId: string, runId: string): Express.Request["actor"] {
    return {
      type: "agent",
      agentId,
      companyId,
      runId,
      source: "agent_jwt",
    };
  }

  function carrierPark(agentId: string, reason: string) {
    return {
      version: 1 as const,
      sourceIssueId: randomUUID(),
      recoveryActionId: randomUUID(),
      decisionInteractionId: randomUUID(),
      expectedStatus: "in_progress",
      expectedStatusVersion: 1,
      expectedAssigneeAgentId: agentId,
      expectedAssigneeUserId: null,
      expectedActionUpdatedAt: new Date().toISOString(),
      expectedDecisionUpdatedAt: new Date().toISOString(),
      expectedBlockers: [] as Array<{ id: string; status: string; statusVersion: number }>,
      reason,
    };
  }

  async function expectReleased(
    issueId: string,
    res: { status: number; body: Record<string, unknown> },
    expected: { status: "in_progress" | "todo"; assigneeAgentId: string | null },
  ) {
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe(expected.status);
    expect(res.body.assigneeAgentId).toBe(expected.assigneeAgentId);
    expect(res.body.checkoutRunId).toBeNull();
    expect(res.body.executionRunId).toBeNull();
    const [row] = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionAgentNameKey: issues.executionAgentNameKey,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row?.status).toBe(expected.status);
    expect(row?.assigneeAgentId).toBe(expected.assigneeAgentId);
    expect(row?.checkoutRunId).toBeNull();
    expect(row?.executionRunId).toBeNull();
    expect(row?.executionAgentNameKey).toBeNull();
    expect(row?.executionLockedAt).toBeNull();
    const events = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
    expect(events).toContainEqual(expect.objectContaining({
      action: "issue.released",
      entityId: issueId,
      details: expect.objectContaining({ status: expected.status }),
    }));
  }

  function boardActor(companyId: string): Express.Request["actor"] {
    return {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "admin", status: "active" }],
      isInstanceAdmin: false,
      source: "session",
    };
  }

  it("allows an assigned agent PATCH to recover a terminal stale executionRunId", async () => {
    const { companyId, agentId, failedRunId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale execution lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: failedRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });
    await db.update(heartbeatRuns)
      .set({ contextSnapshot: { issueId } })
      .where(eq(heartbeatRuns.id, currentRunId));

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Recovered execution lock" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.title).toBe("Recovered execution lock");

    const row = await db
      .select({
        title: issues.title,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      title: "Recovered execution lock",
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
    });
  });

  it.each([
    { status: "done" as const, title: "Done release preserves owner", completedAt: new Date(), retainAssignee: true },
    { status: "cancelled" as const, title: "Cancelled release preserves owner", cancelledAt: new Date(), retainAssignee: true },
    { status: "in_review" as const, title: "In review release preserves status" },
    { status: "blocked" as const, title: "Blocked release preserves status" },
    { status: "backlog" as const, title: "Backlog release relinquishes ownership" },
    { status: "todo" as const, title: "Todo release relinquishes ownership" },
    { status: "in_progress" as const, title: "Active release requeues work", expectedStatus: "todo" },
  ])(
    "$title and clears execution locks",
    async ({ status, title, completedAt, cancelledAt, retainAssignee, expectedStatus = status }) => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title,
        status,
        priority: "medium",
        assigneeAgentId: agentId,
        checkoutRunId: currentRunId,
        executionRunId: currentRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
        ...(completedAt ? { completedAt } : {}),
        ...(cancelledAt ? { cancelledAt } : {}),
      });

      const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .post(`/api/issues/${issueId}/release`)
        .send();

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const expectedAssignee = retainAssignee ? agentId : null;
      expect(res.body).toMatchObject({ status: expectedStatus, assigneeAgentId: expectedAssignee });

      const row = await db
        .select({
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
          executionAgentNameKey: issues.executionAgentNameKey,
          executionLockedAt: issues.executionLockedAt,
          completedAt: issues.completedAt,
          cancelledAt: issues.cancelledAt,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
      expect(row).toEqual({
        status: expectedStatus,
        assigneeAgentId: expectedAssignee,
        checkoutRunId: null,
        executionRunId: null,
        executionAgentNameKey: null,
        executionLockedAt: null,
        completedAt: completedAt ?? null,
        cancelledAt: cancelledAt ?? null,
      });

      const events = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
      expect(events).toContainEqual(expect.objectContaining({
        action: "issue.released", companyId, agentId, runId: currentRunId,
      }));

      if (retainAssignee) {
        // Repeated cleanup, including by the board, must not erase attribution.
        const retried = await request(createApp(boardActor(companyId)))
          .post(`/api/issues/${issueId}/release`)
          .send();
        expect(retried.status, JSON.stringify(retried.body)).toBe(200);
        expect(retried.body).toMatchObject({ status, assigneeAgentId: agentId, checkoutRunId: null, executionRunId: null });
        const [saved] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(saved).toMatchObject(row);
      }
    },
  );

  it.each([
    {
      label: "a scheduled monitor",
      title: "keeps in_progress when releasing a card with a live monitor",
    },
    {
      label: "a recorded recovery-carrier park",
      title: "keeps in_progress when releasing a card with a recorded park",
    },
  ])("$title", async ({ label }) => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    const nextCheckAt = new Date(Date.now() + 60 * 60_000);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: label,
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
      ...(label === "a scheduled monitor" ? {
        monitorNextCheckAt: nextCheckAt,
        executionPolicy: {
          monitor: {
            nextCheckAt: nextCheckAt.toISOString(),
            notes: "Check the parked deploy",
            scheduledBy: "assignee",
          },
        },
        executionState: {
          status: "idle",
          currentStageId: null,
          currentStageIndex: null,
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: null,
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          monitor: {
            status: "scheduled",
            nextCheckAt: nextCheckAt.toISOString(),
            lastTriggeredAt: null,
            attemptCount: 0,
            notes: "Check the parked deploy",
            scheduledBy: "assignee",
            clearedAt: null,
            clearReason: null,
          },
        },
      } : {}),
    });
    if (label === "a recorded recovery-carrier park") {
      await db.insert(issueTreeHolds).values({
        companyId,
        rootIssueId: issueId,
        mode: "pause",
        status: "active",
        recoveryCarrierPark: {
          version: 1,
          sourceIssueId: randomUUID(),
          recoveryActionId: randomUUID(),
          decisionInteractionId: randomUUID(),
          expectedStatus: "in_progress",
          expectedStatusVersion: 1,
          expectedAssigneeAgentId: agentId,
          expectedAssigneeUserId: null,
          expectedActionUpdatedAt: new Date().toISOString(),
          expectedDecisionUpdatedAt: new Date().toISOString(),
          expectedBlockers: [],
          reason: "Board parked this recovery carrier",
        },
      });
    }
    await anchorRunToIssue(currentRunId, issueId);

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    await expectReleased(issueId, res, { status: "in_progress", assigneeAgentId: agentId });

    const comment = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/comments`)
      .send({ body: "The parked owner can still report after release." });
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
  });

  it("still demotes an in_progress card whose monitor was cleared", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Cleared monitor is a start-over release",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
      monitorNextCheckAt: new Date(Date.now() + 60 * 60_000),
      executionState: {
        status: "idle",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: null,
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: {
          status: "cleared",
          nextCheckAt: null,
          lastTriggeredAt: null,
          attemptCount: 0,
          notes: null,
          scheduledBy: null,
          clearedAt: new Date().toISOString(),
          clearReason: "manual",
        },
      },
    });
    await anchorRunToIssue(currentRunId, issueId);

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    await expectReleased(issueId, res, { status: "todo", assigneeAgentId: null });
  });

  it("still demotes an in_progress card whose park hold was already released", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Released park is a start-over release",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
    });
    await db.insert(issueTreeHolds).values({
      companyId,
      rootIssueId: issueId,
      mode: "pause",
      status: "released",
      recoveryCarrierPark: {
        version: 1,
        sourceIssueId: randomUUID(),
        recoveryActionId: randomUUID(),
        decisionInteractionId: randomUUID(),
        expectedStatus: "in_progress",
        expectedStatusVersion: 1,
        expectedAssigneeAgentId: agentId,
        expectedAssigneeUserId: null,
        expectedActionUpdatedAt: new Date().toISOString(),
        expectedDecisionUpdatedAt: new Date().toISOString(),
        expectedBlockers: [],
        reason: "Park already lifted",
      },
    });
    await anchorRunToIssue(currentRunId, issueId);

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    await expectReleased(issueId, res, { status: "todo", assigneeAgentId: null });
  });

  it("returns todo when a board member releases an enrolled policy with no monitor deadline", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    const enrolled = normalizeIssueExecutionPolicy(buildReleaseAssurancePolicy(agentId), {
      allowReleaseAssuranceAuthority: true,
    });
    expect(enrolled?.approvalAuthority).toBe("release_assurance");
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Enrolled policy without a monitor deadline",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
      executionPolicy: { ...enrolled! },
    });

    const res = await request(createApp(boardActor(companyId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    await expectReleased(issueId, res, { status: "todo", assigneeAgentId: null });
  });

  it("keeps in_progress when the only waiting record is the policy monitor deadline", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    const nextCheckAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Policy monitor deadline only",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
      executionPolicy: {
        monitor: {
          nextCheckAt,
          notes: "Check the parked deploy",
          scheduledBy: "assignee",
        },
      },
    });
    await anchorRunToIssue(currentRunId, issueId);

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    await expectReleased(issueId, res, { status: "in_progress", assigneeAgentId: agentId });
  });

  it("returns todo when an unrelated company park is the only hold", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    const otherIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: issueId,
        companyId,
        title: "Released card has no park",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        checkoutRunId: currentRunId,
        executionRunId: currentRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
      },
      {
        id: otherIssueId,
        companyId,
        title: "Unrelated parked card",
        status: "in_progress",
        priority: "medium",
      },
    ]);
    await db.insert(issueTreeHolds).values({
      companyId,
      rootIssueId: otherIssueId,
      mode: "pause",
      status: "active",
      recoveryCarrierPark: carrierPark(agentId, "Park on another card"),
    });
    await anchorRunToIssue(currentRunId, issueId);

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    await expectReleased(issueId, res, { status: "todo", assigneeAgentId: null });
  });

  it("returns todo when the active hold is not a pause", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Cancel hold is not a park",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });
    await db.insert(issueTreeHolds).values({
      companyId,
      rootIssueId: issueId,
      mode: "cancel",
      status: "active",
      recoveryCarrierPark: carrierPark(agentId, "Cancel hold"),
    });
    await anchorRunToIssue(currentRunId, issueId);

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    await expectReleased(issueId, res, { status: "todo", assigneeAgentId: null });
  });

  it("returns todo when a pause hold has no recovery carrier park", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Ordinary pause is not a recorded park",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });
    await db.insert(issueTreeHolds).values({
      companyId,
      rootIssueId: issueId,
      mode: "pause",
      status: "active",
    });
    await anchorRunToIssue(currentRunId, issueId);

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    await expectReleased(issueId, res, { status: "todo", assigneeAgentId: null });
  });

  /**
   * A stillborn run — created, `running`, and then never executed. It never reaches a terminal
   * status, so a terminal-only staleness check leaves its issue pinned with no actor able to
   * clear it: the assignee is refused for not holding the lock and everyone else for not being
   * the assignee.
   */
  async function insertStillbornRun(companyId: string, agentId: string, ageMs = 30 * 60 * 1000) {
    const stillbornRunId = randomUUID();
    const startedAt = new Date(Date.now() - ageMs);
    await db.insert(heartbeatRuns).values({
      id: stillbornRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "manual",
      startedAt,
      createdAt: startedAt,
    });
    return stillbornRunId;
  }

  it("allows an assigned agent PATCH to break a stillborn execution lock that never went terminal", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const stillbornRunId = await insertStillbornRun(companyId, agentId);
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stillborn execution lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: stillbornRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });
    await anchorRunToIssue(currentRunId, issueId);

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Recovered stillborn lock" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = await db
      .select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: currentRunId, executionRunId: currentRunId });
  });

  it("still refuses to break an execution lock held by a live foreign run", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const liveForeignRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: liveForeignRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "manual",
      startedAt: new Date(),
      lastOutputAt: new Date(),
      logBytes: 4096,
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Live execution lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: liveForeignRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Should not steal a live lock" });

    expect(res.status).toBe(409);

    const row = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.executionRunId).toBe(liveForeignRunId);
  });

  it("lets the assignee release an issue pinned by a stillborn checkout run", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const stillbornRunId = await insertStillbornRun(companyId, agentId);
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stillborn checkout release",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: stillbornRunId,
      executionRunId: stillbornRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = await db
      .select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ checkoutRunId: null, executionRunId: null });
  });

  it("allows the rightful assignee to release after the owning run failed", async () => {
    const { companyId, agentId, failedRunId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Failed run release",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: failedRunId,
      executionRunId: failedRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      status: "todo",
      assigneeAgentId: null,
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
    });
  });

  it("lets the current assignee recover a timed_out stale checkout owner during PATCH", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const timedOutRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: timedOutRunId,
      companyId,
      agentId,
      status: "timed_out",
      invocationSource: "manual",
      finishedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale checkout lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: timedOutRunId,
      executionRunId: timedOutRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });
    await db.update(heartbeatRuns)
      .set({ contextSnapshot: { issueId } })
      .where(eq(heartbeatRuns.id, currentRunId));

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Recovered stale checkout lock" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
    });
  });

  // SUP-9864: the refusal has to say whether the named holder is alive. Without
  // that, a duplicate run of the same agent reads "409 + a run id" as evidence
  // of a dead lock and escalates.
  it("names the holder's liveness on an ownership conflict", async () => {
    const { companyId, agentId, failedRunId } = await seedCompanyAgentAndRuns();
    const liveOwnerRunId = randomUUID();
    const issueId = randomUUID();
    const ownerStartedAt = new Date();
    await db.insert(heartbeatRuns).values({
      id: liveOwnerRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "manual",
      startedAt: ownerStartedAt,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Live checkout lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: liveOwnerRunId,
      executionRunId: liveOwnerRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, failedRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "blocked" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.details?.checkoutRun).toMatchObject({
      id: liveOwnerRunId,
      agentId,
      status: "running",
      startedAt: ownerStartedAt.toISOString(),
      finishedAt: null,
    });
    // The caller here is a *terminal* run losing a race with a live holder, not
    // a concurrently-dispatched duplicate. It still needs the liveness facts,
    // but the duplicate code would be wrong.
    expect(res.body?.code).toBeUndefined();
  });

  it("codes an ownership conflict between two live runs of one agent as an orphaned duplicate", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const holderRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: holderRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Duplicate dispatch",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: holderRunId,
      executionRunId: holderRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "blocked" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.code).toBe("orphaned_duplicate_run");
    expect(res.body?.details?.checkoutRun?.status).toBe("running");
    expect(res.body?.details?.actorRun).toMatchObject({
      id: currentRunId,
      status: "running",
    });
  });

  it("still returns 409 when a different live checkout owner is active", async () => {
    const { companyId, agentId, failedRunId } = await seedCompanyAgentAndRuns();
    const liveOwnerRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: liveOwnerRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "manual",
      startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Live checkout lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: liveOwnerRunId,
      executionRunId: liveOwnerRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, failedRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Should fail" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error).toBe("Issue run ownership conflict");
  });

  it("preserves live checkout ownership on checkout conflicts without retry side effects", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const contenderRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: contenderRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Live checkout race",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, contenderRunId)))
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["todo", "backlog", "blocked", "in_review"],
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({
      error: "Issue checkout conflict",
    });

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      status: "in_progress",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
    });

    const checkoutActivity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.action, "issue.checked_out"));
    expect(checkoutActivity).toHaveLength(0);
  });

  it("restricts admin force-release to board users with company access and writes an audit event", async () => {
    const { companyId, agentId, failedRunId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Admin force release",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: failedRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/admin/force-release`)
      .expect(403);
    await request(createApp({
      type: "board",
      userId: "outside-user",
      companyIds: [],
      memberships: [],
      isInstanceAdmin: false,
      source: "session",
    }))
      .post(`/api/issues/${issueId}/admin/force-release`)
      .expect(404);

    const res = await request(createApp(boardActor(companyId)))
      .post(`/api/issues/${issueId}/admin/force-release?clearAssignee=true`)
      .send();

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.issue).toMatchObject({
      id: issueId,
      assigneeAgentId: null,
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
    });
    expect(res.body.previous).toEqual({
      checkoutRunId: currentRunId,
      executionRunId: failedRunId,
    });

    const audit = await db
      .select({
        action: activityLog.action,
        actorType: activityLog.actorType,
        actorId: activityLog.actorId,
        details: activityLog.details,
      })
      .from(activityLog)
      .where(eq(activityLog.action, "issue.admin_force_release"))
      .then((rows) => rows[0]);
    expect(audit).toMatchObject({
      action: "issue.admin_force_release",
      actorType: "user",
      actorId: "board-user",
      details: {
        issueId,
        actorUserId: "board-user",
        prevCheckoutRunId: currentRunId,
        prevExecutionRunId: failedRunId,
        clearAssignee: true,
      },
    });
  });

  it("self-heals a stale checkoutRunId via clearCheckoutRunIfTerminal on checkout (Fix B path)", async () => {
    // Reproduces the recurrence pattern: prior owning run died, executionRunId
    // was cleared by releaseIssueExecutionAndPromote, but checkoutRunId stayed
    // pinned to the dead run. The new agent's POST /checkout would 409 forever
    // without the clearCheckoutRunIfTerminal helper in svc.checkout.
    const { companyId, agentId, failedRunId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "OtherAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale checkout lock after reassignment",
      // Status off in_progress + checkoutRunId still set — adoptStaleCheckoutRun
      // cannot recover from this; only clearCheckoutRunIfTerminal can.
      status: "todo",
      priority: "high",
      assigneeAgentId: otherAgentId,
      checkoutRunId: failedRunId,
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });

    const res = await request(createApp(agentActor(companyId, otherAgentId, currentRunId)))
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId: otherAgentId,
        expectedStatuses: ["todo", "backlog", "blocked", "in_review"],
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      status: "in_progress",
      assigneeAgentId: otherAgentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
    });
  });

  it("allows an assigned agent PATCH to adopt a lock held by an unstarted scheduled_retry run", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const scheduledRetryRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: scheduledRetryRunId,
      companyId,
      agentId,
      status: "scheduled_retry",
      invocationSource: "manual",
      startedAt: null,
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Unstarted scheduled_retry lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: scheduledRetryRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });
    await anchorRunToIssue(currentRunId, issueId);

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Recovered scheduled_retry lock" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = await db
      .select({
        title: issues.title,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      title: "Recovered scheduled_retry lock",
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
    });
  });

  it("still 409s when the scheduled_retry holder has actually started (non-null startedAt)", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const startedRetryRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: startedRetryRunId,
      companyId,
      agentId,
      status: "scheduled_retry",
      invocationSource: "manual",
      startedAt: new Date(),
      lastOutputAt: new Date(),
      logBytes: 4096,
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Started scheduled_retry lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: startedRetryRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Should not steal a started retry lock" });

    expect(res.status).toBe(409);

    const row = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row?.executionRunId).toBe(startedRetryRunId);
  });

  it("lets the assignee release an issue pinned by an unstarted scheduled_retry run", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const scheduledRetryRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: scheduledRetryRunId,
      companyId,
      agentId,
      status: "scheduled_retry",
      invocationSource: "manual",
      startedAt: null,
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Unstarted scheduled_retry release",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: scheduledRetryRunId,
      executionRunId: scheduledRetryRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      status: "todo",
      assigneeAgentId: null,
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
    });
  });

  it("keeps a report's live run bound when its manager tries to move the running task to backlog", async () => {
    // A lead "pausing" work by editing statuses: before this guard the status
    // change released the execution lock and left the report's run running,
    // no longer bound to its task.
    const { companyId, agentId: reportAgentId, currentRunId: reportRunId } = await seedCompanyAgentAndRuns();
    const leadAgentId = randomUUID();
    const leadRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(agents).values({
      id: leadAgentId,
      companyId,
      name: "LaunchLead",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.update(agents).set({ reportsTo: leadAgentId }).where(eq(agents.id, reportAgentId));
    await db.insert(heartbeatRuns).values({
      id: leadRunId,
      companyId,
      agentId: leadAgentId,
      status: "running",
      invocationSource: "manual",
      startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Build the launch website",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: reportAgentId,
      checkoutRunId: reportRunId,
      executionRunId: reportRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });
    await db.update(heartbeatRuns)
      .set({ contextSnapshot: { issueId } })
      .where(eq(heartbeatRuns.id, reportRunId));

    const res = await request(createApp(agentActor(companyId, leadAgentId, leadRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "backlog" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toMatchObject({ code: "issue_status_change_live_run", runId: reportRunId });
    expect(res.body.error).toContain("More task actions, then Pause subtree");

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      status: "in_progress",
      assigneeAgentId: reportAgentId,
      checkoutRunId: reportRunId,
      executionRunId: reportRunId,
    });
    const run = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, reportRunId)).then((rows) => rows[0]);
    expect(run?.status).toBe("running");
  });

  it("rejects a status change whose checked execution lock changed before the write", async () => {
    // The route checks the lock, then a checkout lands before the write. The
    // write must not release the newly acquired lock.
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Checked out after the check",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    await expect(issueService(db).update(issueId, {
      status: "backlog",
      expectedExecutionLock: { executionRunId: null, checkoutRunId: null },
    })).rejects.toMatchObject({ status: 409, details: { code: "issue_execution_lock_changed" } });

    const row = await db
      .select({ status: issues.status, checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ status: "in_progress", checkoutRunId: currentRunId, executionRunId: currentRunId });

    // A lock that was released after the check (the route's own confirmed Stop)
    // does not block the write.
    await db.update(issues).set({ checkoutRunId: null, executionRunId: null }).where(eq(issues.id, issueId));
    const updated = await issueService(db).update(issueId, {
      status: "backlog",
      expectedExecutionLock: { executionRunId: currentRunId, checkoutRunId: currentRunId },
    });
    expect(updated?.status).toBe("backlog");
  });

  it("does not add scheduled_retry to TERMINAL_HEARTBEAT_RUN_STATUSES membership", async () => {
    const { TERMINAL_HEARTBEAT_RUN_STATUSES } = await import("../services/issues.js");
    expect(TERMINAL_HEARTBEAT_RUN_STATUSES.has("scheduled_retry")).toBe(false);
    expect(TERMINAL_HEARTBEAT_RUN_STATUSES.has("succeeded")).toBe(true);
    expect(TERMINAL_HEARTBEAT_RUN_STATUSES.has("cancelled")).toBe(true);
  });
});
