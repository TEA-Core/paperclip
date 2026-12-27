import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { routines } from "@paperclipai/db";
import { describeEmbeddedRoutinePostgres, useRoutineRoutesE2eHarness } from "./helpers/routine-routes-e2e-harness.js";

describeEmbeddedRoutinePostgres("routine policy flip races end-to-end", () => {
  const harness = useRoutineRoutesE2eHarness("paperclip-routine-policy-races-e2e-");
  const { createApp, postRoutineRun, seedFixture, seedIsolatedByDefaultProject, setAllowIssueOverride, withPendingPolicyFlip } = harness;

  describe.each([1, 2, 5])("with a connection pool of %i (SUP-21022)", () => {
  it("serializes the policy check with the save when the project policy flips (SUP-21022)", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();
    await seedIsolatedByDefaultProject(companyId, projectId);
    await setAllowIssueOverride(projectId, true);
    const app = await createApp({
      type: "board",
      userId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });
    const baseRes = await request(app)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Revision source",
        assigneeAgentId: agentId,
        executionWorkspacePreference: "shared_workspace",
      });
    expect([200, 201], JSON.stringify(baseRes.body)).toContain(baseRes.status);
    const sourceRevisionId = baseRes.body.latestRevisionId as string;
    const clearRes = await request(app)
      .patch(`/api/routines/${baseRes.body.id}`)
      .send({ executionWorkspacePreference: null });
    expect(clearRes.status, JSON.stringify(clearRes.body)).toBe(200);

    const patchRes = (await withPendingPolicyFlip(projectId, () =>
      request(app)
        .patch(`/api/routines/${baseRes.body.id}`)
        .send({ executionWorkspacePreference: "shared_workspace" })
        .then((res) => res),
    )) as request.Response;
    expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(422);
    expect(patchRes.body.details?.code).toBe("workspace_issue_override_disallowed");

    await setAllowIssueOverride(projectId, true);
    const createdRes = (await withPendingPolicyFlip(projectId, () =>
      request(app)
        .post(`/api/companies/${companyId}/routines`)
        .send({
          projectId,
          title: "Flipped create",
          assigneeAgentId: agentId,
          executionWorkspacePreference: "shared_workspace",
        })
        .then((res) => res),
    )) as request.Response;
    expect(createdRes.status, JSON.stringify(createdRes.body)).toBe(422);
    expect(createdRes.body.details?.code).toBe("workspace_issue_override_disallowed");

    await setAllowIssueOverride(projectId, true);
    const restoreRes = (await withPendingPolicyFlip(projectId, () =>
      request(app)
        .post(`/api/routines/${baseRes.body.id}/revisions/${sourceRevisionId}/restore`)
        .send({})
        .then((res) => res),
    )) as request.Response;
    expect(restoreRes.status, JSON.stringify(restoreRes.body)).toBe(422);
    expect(restoreRes.body.details?.code).toBe("workspace_issue_override_disallowed");

    const stored = await harness.db
      .select({ executionWorkspacePreference: routines.executionWorkspacePreference })
      .from(routines)
      .where(eq(routines.projectId, projectId));
    expect(stored.every((row) => row.executionWorkspacePreference === null)).toBe(true);
  }, 60_000);

  it("fails the run with the override-disallowed reason when project policy flips after the routine is saved (SUP-21022)", async () => {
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
        title: "Flipped-policy routine",
        assigneeAgentId: agentId,
        executionWorkspacePreference: "shared_workspace",
      });
    expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);

    await setAllowIssueOverride(projectId, false);
    const runRes = await postRoutineRun(app, createRes.body.id, { source: "manual" });
    expect(runRes.status, JSON.stringify(runRes.body)).toBe(202);
    expect(runRes.body.status).toBe("failed");
    expect(runRes.body.failureReason).toContain("allowIssueOverride is false");
    expect(runRes.body.linkedIssueId ?? null).toBeNull();
  }, 30_000);
  });
});
