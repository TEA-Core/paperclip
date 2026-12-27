import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { expect, it } from "vitest";
import { executionWorkspaces, instanceSettings, issues, projectWorkspaces, projects } from "@paperclipai/db";
import { describeEmbeddedRoutinePostgres, useRoutineRoutesE2eHarness } from "./helpers/routine-routes-e2e-harness.js";

describeEmbeddedRoutinePostgres("routine defaults and workspace selection end-to-end", () => {
  const harness = useRoutineRoutesE2eHarness("paperclip-routine-defaults-workspace-e2e-");
  const { createApp, postRoutineRun, seedFixture, insertAgent } = harness;

  it("honors an explicit empty routine ladder as no ladder on the card (SUP-17459)", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();

    // The project carries a review ladder so "inherit the project default"
    // and "no ladder" are observably different on the materialised card.
    await harness.db
      .update(projects)
      .set({
        defaultExecutionPolicy: {
          mode: "normal",
          stages: [{ type: "review", participants: [{ type: "agent", agentId }] }],
        },
      })
      .where(eq(projects.id, projectId));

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
        title: "No-ladder sweep routine",
        assigneeAgentId: agentId,
        executionPolicy: { mode: "normal", stages: [] },
      });
    expect([200, 201]).toContain(createRes.status);
    expect(createRes.body.executionPolicy.stages).toHaveLength(0);

    const detailRes = await request(app).get(`/api/routines/${createRes.body.id}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.executionPolicy.stages).toHaveLength(0);

    const runRes = await postRoutineRun(app, createRes.body.id, { source: "manual" });
    expect(runRes.status).toBe(202);
    expect(runRes.body.status).toBe("issue_created");

    const [issue] = await harness.db
      .select({ executionPolicy: issues.executionPolicy })
      .from(issues)
      .where(eq(issues.id, runRes.body.linkedIssueId));

    type LadderStage = {
      type: string;
      participants?: Array<{ type: string; agentId?: string | null }>;
    };
    const cardPolicy = issue?.executionPolicy as { stages?: LadderStage[] } | null | undefined;
    // The card carries a real, non-null empty policy: no review stage, so the
    // assignee can close the card itself instead of the project default ladder.
    expect(cardPolicy).not.toBeNull();
    expect(cardPolicy!.stages).toEqual([]);
  }, 15_000);

  it("inherits the project default when a routine executionPolicy is PATCHed back to null (SUP-17459)", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();
    const reviewerId = await insertAgent(companyId, "Reviewer");
    // The project ladder seats an agent that neither files nor holds the
    // card: a run is refused when the inherited ladder seats its assignee.
    const projectReviewerId = await insertAgent(companyId, "ProjectReviewer");

    await harness.db
      .update(projects)
      .set({
        defaultExecutionPolicy: {
          mode: "normal",
          stages: [{ type: "review", participants: [{ type: "agent", agentId: projectReviewerId }] }],
        },
      })
      .where(eq(projects.id, projectId));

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
        title: "Laddered routine",
        assigneeAgentId: agentId,
        executionPolicy: {
          mode: "normal",
          stages: [{ type: "review", participants: [{ type: "agent", agentId: reviewerId }] }],
        },
      });
    expect([200, 201]).toContain(createRes.status);
    const routineId = createRes.body.id as string;

    const clearRes = await request(app)
      .patch(`/api/routines/${routineId}`)
      .send({ executionPolicy: null });
    expect(clearRes.status).toBe(200);
    expect(clearRes.body.executionPolicy ?? null).toBeNull();

    const detailRes = await request(app).get(`/api/routines/${routineId}`);
    expect(detailRes.body.executionPolicy ?? null).toBeNull();

    const runRes = await postRoutineRun(app, routineId, { source: "manual" });
    expect(runRes.status).toBe(202);
    expect(runRes.body.status).toBe("issue_created");

    const [issue] = await harness.db
      .select({ executionPolicy: issues.executionPolicy })
      .from(issues)
      .where(eq(issues.id, runRes.body.linkedIssueId));

    type LadderStage = {
      type: string;
      participants?: Array<{ type: string; agentId?: string | null }>;
    };
    const cardPolicy = issue?.executionPolicy as { stages?: LadderStage[] } | null | undefined;
    // A null routine policy means "inherit the project default" — the card is
    // born with the project's review ladder, exactly as before this feature.
    expect(cardPolicy).not.toBeNull();
    const stages = cardPolicy!.stages ?? [];
    expect(stages).toHaveLength(1);
    expect(stages[0]?.type).toBe("review");
    expect(stages[0]?.participants?.[0]?.agentId ?? null).toBe(projectReviewerId);
  }, 15_000);

  it("runs routines with variable inputs and interpolates the execution issue description", async () => {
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
        title: "Repository triage",
        description: "Review {{repo}} for {{priority}} bugs",
        assigneeAgentId: agentId,
        variables: [
          { name: "repo", type: "text", required: true },
          { name: "priority", type: "select", required: true, defaultValue: "high", options: ["high", "low"] },
        ],
      });

    expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);

    const runRes = await postRoutineRun(app, createRes.body.id, {
      source: "manual",
      variables: { repo: "paperclip" },
    });

    expect(runRes.status).toBe(202);
    expect(runRes.body.triggerPayload).toEqual({
      variables: {
        repo: "paperclip",
        priority: "high",
      },
    });

    const [issue] = await harness.db
      .select({ description: issues.description })
      .from(issues)
      .where(eq(issues.id, runRes.body.linkedIssueId));

    expect(issue?.description).toBe("Review paperclip for high bugs");
  });

  it("defaults activity gates and rejects invalid activity gate values", async () => {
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
        title: "Default activity gate",
        assigneeAgentId: agentId,
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.activityGatePolicy).toBe("always");
    expect(createRes.body.activityGateScope).toBe("company");

    const invalidCreateRes = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Invalid activity gate",
        assigneeAgentId: agentId,
        activityGatePolicy: "when_busy",
      });

    expect(invalidCreateRes.status).toBe(400);

    const invalidPatchRes = await request(app)
      .patch(`/api/routines/${createRes.body.id}`)
      .send({ activityGateScope: "agent" });

    expect(invalidPatchRes.status).toBe(400);
  });

  it("allows drafting a routine without defaults and running it with one-off overrides", async () => {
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
        title: "Draft routine",
        description: "No saved defaults",
      });

    expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);
    expect(createRes.body.projectId ?? null).toBeNull();
    expect(createRes.body.assigneeAgentId ?? null).toBeNull();
    expect(createRes.body.status).toBe("paused");

    const runRes = await postRoutineRun(app, createRes.body.id, {
      source: "manual",
      projectId,
      assigneeAgentId: agentId,
    });

    expect(runRes.status).toBe(202);
    expect(runRes.body.status).toBe("issue_created");

    const [issue] = await harness.db
      .select({
        projectId: issues.projectId,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(eq(issues.id, runRes.body.linkedIssueId));

    expect(issue).toEqual({
      projectId,
      assigneeAgentId: agentId,
    });
  });

  it("persists execution workspace selections from manual routine runs", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const app = await createApp({
      type: "board",
      userId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    await harness.db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
      sharedWorkspaceKey: "routine-primary",
    });
    await harness.db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Routine worktree",
      status: "active",
      providerType: "git_worktree",
    });
    await harness.db
      .update(projects)
      .set({
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "shared_workspace",
        },
      })
      .where(eq(projects.id, projectId));
    await harness.db.insert(instanceSettings).values({
      experimental: { enableIsolatedWorkspaces: true },
    });

    const createRes = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Workspace-aware routine",
        assigneeAgentId: agentId,
      });

    expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);

    const runRes = await postRoutineRun(app, createRes.body.id, {
      source: "manual",
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "isolated_workspace" },
    });

    expect(runRes.status).toBe(202);

    const [issue] = await harness.db
      .select({
        projectWorkspaceId: issues.projectWorkspaceId,
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
        executionWorkspaceSettings: issues.executionWorkspaceSettings,
      })
      .from(issues)
      .where(eq(issues.id, runRes.body.linkedIssueId));

    expect(issue).toEqual({
      projectWorkspaceId,
      executionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "isolated_workspace" },
    });
  });
});
