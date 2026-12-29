import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { activityLog, agents, issues, projects, routineRuns, routines, routineTriggers } from "@paperclipai/db";
import { describeEmbeddedRoutinePostgres, useRoutineRoutesE2eHarness } from "./helpers/routine-routes-e2e-harness.js";

describeEmbeddedRoutinePostgres("routine execution policy end-to-end", () => {
  const harness = useRoutineRoutesE2eHarness("paperclip-routine-execution-policy-e2e-");
  const { createApp, postRoutineRun, seedFixture, insertAgent, selfReviewPolicy, insertSelfSeatedRoutine, expectSeatConflictRunFailure } = harness;

  it("carries a routine executionPolicy onto the materialised issue", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();
    const firstReviewerId = randomUUID();
    const secondReviewerId = randomUUID();
    const approverId = randomUUID();
    await harness.db.insert(agents).values([
      {
        id: firstReviewerId,
        companyId,
        name: "FirstReviewer",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: secondReviewerId,
        companyId,
        name: "SecondReviewer",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: approverId,
        companyId,
        name: "Approver",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    const app = await createApp({
      type: "board",
      userId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const executionPolicy = {
      mode: "auto",
      returnAssigneeAgentId: agentId,
      stages: [{ type: "review", participants: [{ type: "agent", agentId: firstReviewerId }] }],
    };

    const createRes = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Laddered parent routine",
        description: "Carries a review ladder",
        assigneeAgentId: agentId,
        executionPolicy,
      });

    expect([200, 201]).toContain(createRes.status);
    expect(createRes.body.executionPolicy.returnAssigneeAgentId).toBe(agentId);
    expect(createRes.body.executionPolicy.stages[0].type).toBe("review");

    const routineId = createRes.body.id as string;

    const detailRes = await request(app).get(`/api/routines/${routineId}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.executionPolicy.returnAssigneeAgentId).toBe(agentId);
    expect(detailRes.body.executionPolicy.stages[0].type).toBe("review");

    const invalidCreateRes = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Bad policy",
        assigneeAgentId: agentId,
        executionPolicy: { mode: "nonsense" },
      });
    expect(invalidCreateRes.status).toBe(400);

    const ladder = {
      mode: "normal",
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: firstReviewerId }] },
        { type: "review", participants: [{ type: "agent", agentId: secondReviewerId }] },
        { type: "approval", participants: [{ type: "agent", agentId: approverId }] },
      ],
    };

    const patchRes = await request(app)
      .patch(`/api/routines/${routineId}`)
      .send({ executionPolicy: ladder });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.executionPolicy.stages).toHaveLength(3);
    expect(
      patchRes.body.executionPolicy.stages.map((stage: { type: string }) => stage.type),
    ).toEqual(["review", "review", "approval"]);
    expect(patchRes.body.executionPolicy.returnAssigneeAgentId ?? null).toBeNull();

    const runRes = await postRoutineRun(app, routineId, { source: "manual" });
    expect(runRes.status).toBe(202);
    expect(runRes.body.status).toBe("issue_created");

    const [issue] = await harness.db
      .select({ executionPolicy: issues.executionPolicy })
      .from(issues)
      .where(eq(issues.id, runRes.body.linkedIssueId));

    type LadderStage = {
      id?: string;
      type: string;
      approvalsNeeded?: number;
      participants?: Array<{
        id?: string;
        type: string;
        agentId?: string | null;
        userId?: string | null;
      }>;
    };
    const policy = issue?.executionPolicy as
      | {
          mode?: string;
          commentRequired?: boolean;
          returnAssigneeAgentId?: string | null;
          stages?: LadderStage[];
        }
      | null
      | undefined;
    expect(policy).not.toBeNull();

    expect({
      mode: policy?.mode ?? null,
      commentRequired: policy?.commentRequired ?? null,
      returnAssigneeAgentId: policy?.returnAssigneeAgentId ?? null,
      stages: (policy?.stages ?? []).map((stage) => ({
        type: stage.type,
        approvalsNeeded: stage.approvalsNeeded ?? null,
        participants: (stage.participants ?? []).map((participant) => ({
          type: participant.type,
          agentId: participant.agentId ?? null,
          userId: participant.userId ?? null,
        })),
      })),
    }).toEqual({
      mode: "normal",
      commentRequired: true,
      returnAssigneeAgentId: null,
      stages: [
        {
          type: "review",
          approvalsNeeded: 1,
          participants: [{ type: "agent", agentId: firstReviewerId, userId: null }],
        },
        {
          type: "review",
          approvalsNeeded: 1,
          participants: [{ type: "agent", agentId: secondReviewerId, userId: null }],
        },
        {
          type: "approval",
          approvalsNeeded: 1,
          participants: [{ type: "agent", agentId: approverId, userId: null }],
        },
      ],
    });
    expect(policy?.returnAssigneeAgentId ?? null).toBeNull();
  }, 15_000);

  it("refuses an agent creating a routine that seats itself as reviewer", async () => {
    const { companyId, agentId, projectId } = await seedFixture();
    const app = await createApp({ type: "agent", agentId, companyId });

    const res = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Self-reviewed routine",
        assigneeAgentId: agentId,
        executionPolicy: selfReviewPolicy(agentId),
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({
      code: "execution_policy_seat_conflict",
      seat: "reviewer",
      participantId: agentId,
    });
    expect(await harness.db.select().from(routines).where(eq(routines.companyId, companyId))).toHaveLength(0);
  });

  it("refuses an agent updating its routine to seat itself as reviewer", async () => {
    const { companyId, agentId, projectId } = await seedFixture();
    const reviewerId = await insertAgent(companyId, "Reviewer");
    const app = await createApp({ type: "agent", agentId, companyId });

    const createRes = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Reviewed routine",
        assigneeAgentId: agentId,
        executionPolicy: selfReviewPolicy(reviewerId),
      });
    expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);
    const routineId = createRes.body.id as string;

    const res = await request(app)
      .patch(`/api/routines/${routineId}`)
      .send({ executionPolicy: selfReviewPolicy(agentId) });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({
      code: "execution_policy_seat_conflict",
      seat: "reviewer",
      participantId: agentId,
    });
    const [stored] = await harness.db.select().from(routines).where(eq(routines.id, routineId));
    expect((stored.executionPolicy as { stages: Array<{ participants: Array<{ agentId: string }> }> })
      .stages[0].participants[0].agentId).toBe(reviewerId);
  });

  it("fails a scheduled run whose routine seats its assignee, creates no issue, and dispatches once the seat is lawful", async () => {
    const fixture = await seedFixture();
    const { companyId, agentId } = fixture;
    const routineId = await insertSelfSeatedRoutine(fixture, "Legacy self-reviewed routine");
    const { routineService } = await import("../services/routines.js");
    const svc = routineService(harness.db);
    const { trigger } = await svc.createTrigger(routineId, { kind: "schedule", cronExpression: "0 0 * * *", timezone: "UTC", enabled: true }, { requester: null });
    const dueAt = new Date("2020-01-01T00:00:00.000Z");
    await harness.db.update(routineTriggers).set({ nextRunAt: dueAt }).where(eq(routineTriggers.id, trigger.id));

    expect(await svc.tickScheduledTriggers(new Date())).toEqual({ triggered: 1 });
    const [run] = await harness.db.select().from(routineRuns).where(eq(routineRuns.routineId, routineId));
    expect(run.source).toBe("schedule");
    expectSeatConflictRunFailure(run, agentId);
    expect(await harness.db.select().from(issues).where(eq(issues.companyId, companyId))).toHaveLength(0);
    const [firedTrigger] = await harness.db.select().from(routineTriggers).where(eq(routineTriggers.id, trigger.id));
    expect(firedTrigger.lastResult).toBe("Execution failed");
    const runActivity = await harness.db.select().from(activityLog).where(eq(activityLog.action, "routine.run_triggered"));
    expect(runActivity).toMatchObject([{
      companyId,
      entityType: "routine_run",
      entityId: run.id,
      details: { routineId, source: "schedule", status: "failed", failureReason: run.failureReason },
    }]);

    // A routine whose seats are lawful dispatches as before.
    const reviewerId = await insertAgent(companyId, "Reviewer");
    await harness.db.update(routines).set({ executionPolicy: selfReviewPolicy(reviewerId) }).where(eq(routines.id, routineId));
    await harness.db.update(routineTriggers).set({ nextRunAt: dueAt }).where(eq(routineTriggers.id, trigger.id));
    expect(await svc.tickScheduledTriggers(new Date())).toEqual({ triggered: 1 });
    const [lawful] = await harness.db.select().from(routineRuns)
      .where(eq(routineRuns.status, "issue_created"));
    expect(lawful).toMatchObject({ routineId, source: "schedule", failureReason: null });
    const [issue] = await harness.db.select().from(issues).where(eq(issues.id, lawful.linkedIssueId!));
    expect(issue.assigneeAgentId).toBe(agentId);
  }, 15_000);

  it("fails a webhook run whose routine seats its assignee and creates no issue", async () => {
    vi.stubEnv("PAPERCLIP_API_URL", "http://localhost:3100");
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
    const fixture = await seedFixture();
    const { companyId, agentId } = fixture;
    const routineId = await insertSelfSeatedRoutine(fixture, "Legacy self-reviewed webhook routine");
    const { routineService } = await import("../services/routines.js");
    const svc = routineService(harness.db);
    const { trigger } = await svc.createTrigger(routineId, { kind: "webhook", signingMode: "none", enabled: true, replayWindowSec: 300 }, { requester: null });

    const run = await svc.firePublicTrigger(trigger.publicId!, {
      idempotencyKey: "seat-conflict-delivery",
      payload: { event: "deploy" },
    });
    expect(run).toMatchObject({ source: "webhook" });
    const [stored] = await harness.db.select().from(routineRuns).where(eq(routineRuns.routineId, routineId));
    expectSeatConflictRunFailure(stored, agentId);
    expect(await harness.db.select().from(issues).where(eq(issues.companyId, companyId))).toHaveLength(0);
    const runActivity = await harness.db.select().from(activityLog).where(eq(activityLog.action, "routine.run_triggered"));
    expect(runActivity).toMatchObject([{
      entityId: stored.id,
      details: { routineId, source: "webhook", status: "failed", failureReason: stored.failureReason },
    }]);
  }, 15_000);

  it("refuses a manual run whose assignee override lands on a seated agent, and accepts a lawful one", async () => {
    const { companyId, agentId, projectId } = await seedFixture();
    const reviewerId = await insertAgent(companyId, "Reviewer");
    const app = await createApp({ type: "agent", agentId, companyId });

    const createRes = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Reviewed routine",
        assigneeAgentId: agentId,
        executionPolicy: selfReviewPolicy(reviewerId),
      });
    expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);
    const routineId = createRes.body.id as string;

    for (const source of ["manual", "api"]) {
      const refused = await postRoutineRun(app, routineId, { source, assigneeAgentId: reviewerId });
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(refused.body.details).toMatchObject({
        code: "execution_policy_seat_conflict",
        seat: "reviewer",
        participantId: reviewerId,
        conflictingRole: "assignee",
      });
    }
    expect(await harness.db.select().from(issues).where(eq(issues.companyId, companyId))).toHaveLength(0);
    expect(await harness.db.select().from(routineRuns).where(eq(routineRuns.routineId, routineId))).toHaveLength(0);

    const accepted = await postRoutineRun(app, routineId, { source: "manual" });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    expect(accepted.body.status).toBe("issue_created");
  }, 15_000);

  it("refuses a manual run whose routine has no policy when the inherited project default seats the assignee", async () => {
    const { companyId, agentId, projectId } = await seedFixture();
    const reviewerId = await insertAgent(companyId, "Reviewer");
    const app = await createApp({ type: "agent", agentId, companyId });

    const createRes = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({ projectId, title: "Policy-less routine", assigneeAgentId: agentId });
    expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);
    const routineId = createRes.body.id as string;
    // The project ladder lands after the routine exists, so only the run can
    // see that the issue it would create inherits a seat for its assignee.
    await harness.db
      .update(projects)
      .set({ defaultExecutionPolicy: selfReviewPolicy(agentId) })
      .where(eq(projects.id, projectId));

    for (const source of ["manual", "api"]) {
      const refused = await postRoutineRun(app, routineId, { source });
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(refused.body.details).toMatchObject({
        code: "execution_policy_seat_conflict",
        seat: "reviewer",
        participantId: agentId,
      });
    }
    expect(await harness.db.select().from(issues).where(eq(issues.companyId, companyId))).toHaveLength(0);
    expect(await harness.db.select().from(routineRuns).where(eq(routineRuns.routineId, routineId))).toHaveLength(0);

    await harness.db
      .update(projects)
      .set({ defaultExecutionPolicy: selfReviewPolicy(reviewerId) })
      .where(eq(projects.id, projectId));
    const accepted = await postRoutineRun(app, routineId, { source: "manual" });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    expect(accepted.body.status).toBe("issue_created");
  }, 15_000);

  it("dispatches a routine without executionPolicy with the default issue policy", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();
    const app = await createApp({
      type: "board",
      userId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const createRes = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Plain routine",
        assigneeAgentId: agentId,
      });
    expect([200, 201]).toContain(createRes.status);
    expect(createRes.body.executionPolicy ?? null).toBeNull();

    const runRes = await postRoutineRun(app, createRes.body.id, { source: "manual" });
    expect(runRes.status).toBe(202);
    expect(runRes.body.status).toBe("issue_created");

    const [issue] = await harness.db
      .select({ executionPolicy: issues.executionPolicy })
      .from(issues)
      .where(eq(issues.id, runRes.body.linkedIssueId));

    expect(issue?.executionPolicy ?? null).toBeNull();
  }, 15_000);
});
