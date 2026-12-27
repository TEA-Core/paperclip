import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { expect, it } from "vitest";
import { folders, issues, projects, routines } from "@paperclipai/db";
import { describeEmbeddedRoutinePostgres, useRoutineRoutesE2eHarness } from "./helpers/routine-routes-e2e-harness.js";

describeEmbeddedRoutinePostgres("routine workspace preference end-to-end", () => {
  const harness = useRoutineRoutesE2eHarness("paperclip-routine-workspace-preference-e2e-");
  const { createApp, postRoutineRun, seedFixture, seedIsolatedByDefaultProject, setAllowIssueOverride } = harness;

  it("creates issues in the shared workspace when the routine sets executionWorkspacePreference (SUP-21022)", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();
    await seedIsolatedByDefaultProject(companyId, projectId);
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
        title: "Shared-workspace routine",
        assigneeAgentId: agentId,
        executionWorkspacePreference: "shared_workspace",
      });
    expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);
    expect(createRes.body.executionWorkspacePreference).toBe("shared_workspace");

    const detailRes = await request(app).get(`/api/routines/${createRes.body.id}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.executionWorkspacePreference).toBe("shared_workspace");

    const runRes = await postRoutineRun(app, createRes.body.id, { source: "manual" });
    expect(runRes.status).toBe(202);

    const [issue] = await harness.db
      .select({
        executionWorkspacePreference: issues.executionWorkspacePreference,
        executionWorkspaceSettings: issues.executionWorkspaceSettings,
      })
      .from(issues)
      .where(eq(issues.id, runRes.body.linkedIssueId));
    expect(issue?.executionWorkspacePreference).toBe("shared_workspace");
    expect(issue?.executionWorkspaceSettings).toEqual({ mode: "shared_workspace" });
  }, 15_000);

  it("keeps the project workspace default for routines without executionWorkspacePreference (SUP-21022)", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();
    await seedIsolatedByDefaultProject(companyId, projectId);
    const app = await createApp({
      type: "board",
      userId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const createRes = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({ projectId, title: "Default-workspace routine", assigneeAgentId: agentId });
    expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);
    expect(createRes.body.executionWorkspacePreference ?? null).toBeNull();

    const runRes = await postRoutineRun(app, createRes.body.id, { source: "manual" });
    expect(runRes.status).toBe(202);

    const [issue] = await harness.db
      .select({
        executionWorkspacePreference: issues.executionWorkspacePreference,
        executionWorkspaceSettings: issues.executionWorkspaceSettings,
      })
      .from(issues)
      .where(eq(issues.id, runRes.body.linkedIssueId));
    expect(issue?.executionWorkspacePreference ?? null).toBeNull();
    expect(issue?.executionWorkspaceSettings).toEqual({ mode: "isolated_workspace" });
  }, 15_000);

  it("lets a routine PATCH set and clear executionWorkspacePreference and rejects reuse_existing (SUP-21022)", async () => {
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
      .send({ projectId, title: "Patched routine", assigneeAgentId: agentId });
    expect([200, 201]).toContain(createRes.status);

    const setRes = await request(app)
      .patch(`/api/routines/${createRes.body.id}`)
      .send({ executionWorkspacePreference: "shared_workspace" });
    expect(setRes.status, JSON.stringify(setRes.body)).toBe(200);
    expect(setRes.body.executionWorkspacePreference).toBe("shared_workspace");

    const badRes = await request(app)
      .patch(`/api/routines/${createRes.body.id}`)
      .send({ executionWorkspacePreference: "reuse_existing" });
    expect(badRes.status).toBe(400);

    const clearRes = await request(app)
      .patch(`/api/routines/${createRes.body.id}`)
      .send({ executionWorkspacePreference: null });
    expect(clearRes.status).toBe(200);
    expect(clearRes.body.executionWorkspacePreference ?? null).toBeNull();
  }, 15_000);

  it("enforces project allowIssueOverride on routine executionWorkspacePreference at create and PATCH (SUP-21022)", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();
    await seedIsolatedByDefaultProject(companyId, projectId);
    await setAllowIssueOverride(projectId, false);
    const app = await createApp({
      type: "board",
      userId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const refusedCreate = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Override-disallowed routine",
        assigneeAgentId: agentId,
        executionWorkspacePreference: "shared_workspace",
      });
    expect(refusedCreate.status, JSON.stringify(refusedCreate.body)).toBe(422);
    expect(refusedCreate.body.details?.code).toBe("workspace_issue_override_disallowed");

    const inheritCreate = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Inherit routine",
        assigneeAgentId: agentId,
        executionWorkspacePreference: "inherit",
      });
    expect([200, 201], JSON.stringify(inheritCreate.body)).toContain(inheritCreate.status);

    const unsetCreate = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({ projectId, title: "Unset routine", assigneeAgentId: agentId });
    expect([200, 201], JSON.stringify(unsetCreate.body)).toContain(unsetCreate.status);

    const refusedPatch = await request(app)
      .patch(`/api/routines/${unsetCreate.body.id}`)
      .send({ executionWorkspacePreference: "shared_workspace" });
    expect(refusedPatch.status, JSON.stringify(refusedPatch.body)).toBe(422);
    expect(refusedPatch.body.details?.code).toBe("workspace_issue_override_disallowed");

    await setAllowIssueOverride(projectId, true);
    const allowedCreate = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Override-allowed routine",
        assigneeAgentId: agentId,
        executionWorkspacePreference: "shared_workspace",
      });
    expect([200, 201], JSON.stringify(allowedCreate.body)).toContain(allowedCreate.status);
    const allowedPatch = await request(app)
      .patch(`/api/routines/${unsetCreate.body.id}`)
      .send({ executionWorkspacePreference: "shared_workspace" });
    expect(allowedPatch.status, JSON.stringify(allowedPatch.body)).toBe(200);
  }, 30_000);

  it("refuses moving a preference-bearing routine into a project that disallows overrides (SUP-21022)", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();
    await seedIsolatedByDefaultProject(companyId, projectId);
    const strictProjectId = randomUUID();
    await harness.db.insert(projects).values({
      id: strictProjectId,
      companyId,
      name: "Strict project",
      status: "in_progress",
      executionWorkspacePolicy: { enabled: true, allowIssueOverride: false },
    });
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
        title: "Movable routine",
        assigneeAgentId: agentId,
        executionWorkspacePreference: "shared_workspace",
      });
    expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);

    const moveRes = await request(app)
      .patch(`/api/routines/${createRes.body.id}`)
      .send({ projectId: strictProjectId });
    expect(moveRes.status, JSON.stringify(moveRes.body)).toBe(422);
    expect(moveRes.body.details?.code).toBe("workspace_issue_override_disallowed");
  }, 30_000);

  it("revalidates the final project and preference under the routine lock when PATCHes race (SUP-21022)", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();
    await seedIsolatedByDefaultProject(companyId, projectId);
    const strictProjectId = randomUUID();
    await harness.db.insert(projects).values({
      id: strictProjectId,
      companyId,
      name: "Strict project",
      status: "in_progress",
      executionWorkspacePolicy: { enabled: true, allowIssueOverride: false },
    });
    const folderId = randomUUID();
    await harness.db.insert(folders).values({
      id: folderId,
      companyId,
      kind: "routine",
      name: "Race folder",
      slug: "race-folder",
    });
    const app = await createApp({
      type: "board",
      userId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });
    const createRes = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({ projectId, title: "Racing routine", assigneeAgentId: agentId });
    expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);
    const routineId = createRes.body.id as string;

    // Park request 1 after its pre-lock policy check by holding a lock on the folder lookup it does next.
    let releaseFolderLock!: () => void;
    const folderLockHeld = new Promise<void>((resolve) => {
      releaseFolderLock = resolve;
    });
    let folderLockAcquired!: () => void;
    const folderLockReady = new Promise<void>((resolve) => {
      folderLockAcquired = resolve;
    });
    const lockHolder = harness.db.transaction(async (tx) => {
      await tx.execute(sql`lock table folders in access exclusive mode`);
      folderLockAcquired();
      await folderLockHeld;
    });
    await folderLockReady;

    const moveRequest = request(app)
      .patch(`/api/routines/${routineId}`)
      .send({ projectId: strictProjectId, folderId })
      .then((res) => res);
    for (let i = 0; i < 100; i += 1) {
      const waiting = await harness.db.execute(
        sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%folders%'`,
      );
      if (waiting.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const preferenceRes = await request(app)
      .patch(`/api/routines/${routineId}`)
      .send({ executionWorkspacePreference: "shared_workspace" });
    expect(preferenceRes.status, JSON.stringify(preferenceRes.body)).toBe(200);

    releaseFolderLock();
    await lockHolder;
    const moveRes = await moveRequest;
    expect(moveRes.status, JSON.stringify(moveRes.body)).toBe(422);
    expect(moveRes.body.details?.code).toBe("workspace_issue_override_disallowed");

    const [stored] = await harness.db
      .select({
        projectId: routines.projectId,
        executionWorkspacePreference: routines.executionWorkspacePreference,
      })
      .from(routines)
      .where(eq(routines.id, routineId));
    expect(stored).toEqual({ projectId, executionWorkspacePreference: "shared_workspace" });
  }, 30_000);
});
