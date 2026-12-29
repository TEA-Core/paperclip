import { randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it } from "vitest";
import { companySecrets, companySecretVersions, heartbeatRuns, issues } from "@paperclipai/db";
import { describeEmbeddedRoutinePostgres, useRoutineRoutesE2eHarness } from "./helpers/routine-routes-e2e-harness.js";

describeEmbeddedRoutinePostgres("routine revision activity end-to-end", () => {
  const harness = useRoutineRoutesE2eHarness("paperclip-routine-revision-activity-e2e-");
  const { createApp, seedFixture } = harness;

  it("stamps sourceIssueId on routine revision activity, surfaces it in activityService.forIssue/forIssues, and serves sanitized revision diffs", async () => {
    const { companyId, agentId, userId } = await seedFixture();
    const [issue] = await harness.db
      .insert(issues)
      .values({
        companyId,
        title: "Tighten PR routine",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 1,
        identifier: "TST-1",
      })
      .returning();
    const [otherIssue] = await harness.db
      .insert(issues)
      .values({
        companyId,
        title: "Unrelated task",
        status: "todo",
        priority: "medium",
        issueNumber: 2,
        identifier: "TST-2",
      })
      .returning();
    const [run] = await harness.db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        issueId: issue!.id,
        invocationSource: "assignment",
        status: "running",
        contextSnapshot: { issueId: issue!.id },
      })
      .returning();

    const [secret] = await harness.db
      .insert(companySecrets)
      .values({
        companyId,
        key: "github_token",
        name: "GITHUB_TOKEN",
        provider: "local_encrypted",
        latestVersion: 1,
      })
      .returning();
    await harness.db.insert(companySecretVersions).values({
      secretId: secret!.id,
      version: 1,
      material: { cipher: "super-secret-value-never-returned" },
      valueSha256: "abc123",
      fingerprintSha256: "abc123",
    });

    const agentApp = await createApp({
      type: "agent",
      agentId,
      companyId,
      runId: run!.id,
      source: "agent_jwt",
    });

    const createdRes = await request(agentApp)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        title: "Hourly PR follow-up",
        description: "Review open PRs.\nEligible PRs: any team PR.",
        assigneeAgentId: agentId,
        priority: "medium",
        status: "active",
      });
    expect(createdRes.status, JSON.stringify(createdRes.body)).toBe(201);
    const routineId = createdRes.body.id as string;
    const rev1Id = createdRes.body.latestRevisionId as string;

    const updatedRes = await request(agentApp)
      .patch(`/api/routines/${routineId}`)
      .send({
        description: "Review open PRs.\nEligible PRs: ONLY cryppadotta PRs.",
        env: {
          GH_TOKEN: { type: "secret_ref", secretId: secret!.id, version: "latest" },
          PLAIN_SECRET: { type: "plain", value: "plain-secret-never-returned" },
        },
      });
    expect(updatedRes.status, JSON.stringify(updatedRes.body)).toBe(200);
    const rev2Id = updatedRes.body.latestRevisionId as string;
    expect(rev2Id).not.toBe(rev1Id);

    const { activityService } = await import("../services/activity.js");
    const actSvc = activityService(harness.db);
    const forIssueRows = await actSvc.forIssue(issue!.id, 50, companyId);
    const routineEvents = forIssueRows.filter((row) => row.entityType === "routine" && row.entityId === routineId);
    expect(routineEvents.map((row) => row.action)).toEqual([
      "routine.revision_created",
      "routine.revision_created",
    ]);
    const latestEventDetails = routineEvents[0]!.details as Record<string, unknown>;
    expect(latestEventDetails.sourceIssueId).toBe(issue!.id);
    expect(latestEventDetails.revisionId).toBe(rev2Id);
    expect(latestEventDetails.previousRevisionId).toBe(rev1Id);
    expect(latestEventDetails.previousRevisionNumber).toBe(1);
    expect(latestEventDetails.routineTitle).toBe("Hourly PR follow-up");

    const forIssuesMap = await actSvc.forIssues(companyId, [issue!.id, otherIssue!.id], 50);
    expect(
      (forIssuesMap.get(issue!.id) ?? []).filter((row) => row.entityType === "routine"),
    ).toHaveLength(2);
    expect(
      (forIssuesMap.get(otherIssue!.id) ?? []).filter((row) => row.entityType === "routine"),
    ).toHaveLength(0);

    const boardApp = await createApp({
      type: "board",
      source: "local_implicit",
      userId,
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const diffRes = await request(boardApp).get(`/api/routines/${routineId}/revisions/${rev2Id}/diff`);
    expect(diffRes.status, JSON.stringify(diffRes.body)).toBe(200);
    expect(diffRes.body.routine).toMatchObject({
      id: routineId,
      title: "Hourly PR follow-up",
      latestRevisionId: rev2Id,
      latestRevisionNumber: 2,
      canRestore: true,
    });
    expect(diffRes.body.baseRevision?.id).toBe(rev1Id);
    expect(diffRes.body.targetRevision?.id).toBe(rev2Id);
    expect(diffRes.body.lookups.agents[agentId]).toBeTruthy();
    expect(diffRes.body.lookups.secrets[secret!.id]).toBe("GITHUB_TOKEN");
    expect(JSON.stringify(diffRes.body)).not.toContain("super-secret-value-never-returned");
    expect(JSON.stringify(diffRes.body)).not.toContain("plain-secret-never-returned");
    expect(diffRes.body.targetRevision?.snapshot?.routine?.env?.PLAIN_SECRET?.value).toMatch(/^sha256:[0-9a-f]{64}$/);

    const rev1DiffRes = await request(boardApp).get(`/api/routines/${routineId}/revisions/${rev1Id}/diff`);
    expect(rev1DiffRes.status).toBe(200);
    expect(rev1DiffRes.body.baseRevision).toBeNull();
    expect(rev1DiffRes.body.targetRevision?.id).toBe(rev1Id);

    // Explicit baseRevisionId=none omits baseRevision even for rev 2 (creation + edit groups).
    const noBaseDiffRes = await request(boardApp).get(
      `/api/routines/${routineId}/revisions/${rev2Id}/diff?baseRevisionId=none`,
    );
    expect(noBaseDiffRes.status).toBe(200);
    expect(noBaseDiffRes.body.baseRevision).toBeNull();
    expect(noBaseDiffRes.body.targetRevision?.id).toBe(rev2Id);

    // Stale expectedLatestRevisionId on restore is rejected with 409 Conflict.
    const staleRestoreRes = await request(boardApp)
      .post(`/api/routines/${routineId}/revisions/${rev1Id}/restore`)
      .send({ expectedLatestRevisionId: rev1Id });
    expect(staleRestoreRes.status).toBe(409);

    // Cross-company access is concealed with 404.
    const otherCompanyApp = await createApp({
      type: "board",
      source: "session",
      userId: "other-user",
      isInstanceAdmin: false,
      companyIds: [randomUUID()],
    });
    const deniedRes = await request(otherCompanyApp).get(`/api/routines/${routineId}/revisions/${rev2Id}/diff`);
    expect(deniedRes.status).toBe(404);
  });
});
