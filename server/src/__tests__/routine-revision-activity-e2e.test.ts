import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  companySecrets,
  companySecretVersions,
  createDb,
  heartbeatRuns,
  issues,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { accessService } from "../services/access.js";
import type { IssueAssignmentWakeupDeps } from "../services/issue-assignment-wakeup.js";
import type * as RoutinesModule from "../services/routines.js";
import { reportUnexpectedRouteError } from "./helpers/report-unexpected-route-error.js";

function registerRoutineServiceMock() {
  vi.doMock("../services/routines.js", async () => {
    const actual = await vi.importActual<typeof RoutinesModule>("../services/routines.js");

    return {
      ...actual,
      routineService: (db: Db) =>
        actual.routineService(db, {
          heartbeat: {
            wakeup: async (agentId: string, wakeupOpts: Parameters<IssueAssignmentWakeupDeps["wakeup"]>[1]) => {
              const issueId =
                (typeof wakeupOpts?.payload?.issueId === "string" && wakeupOpts.payload.issueId) ||
                (typeof wakeupOpts?.contextSnapshot?.issueId === "string" && wakeupOpts.contextSnapshot.issueId) ||
                null;
              if (!issueId) return null;

              const issue = await db
                .select({ companyId: issues.companyId })
                .from(issues)
                .where(eq(issues.id, issueId))
                .then((rows: Array<{ companyId: string }>) => rows[0] ?? null);
              if (!issue) return null;

              const queuedRunId = randomUUID();
              await db.insert(heartbeatRuns).values({
                id: queuedRunId,
                companyId: issue.companyId,
                agentId,
                invocationSource: wakeupOpts?.source ?? "assignment",
                triggerDetail: wakeupOpts?.triggerDetail ?? null,
                status: "queued",
                contextSnapshot: { ...(wakeupOpts?.contextSnapshot ?? {}), issueId },
              });
              await db
                .update(issues)
                .set({
                  executionRunId: queuedRunId,
                  executionLockedAt: new Date(),
                })
                .where(eq(issues.id, issueId));
              return { id: queuedRunId };
            },
          },
        }),
    };
  });
}

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres routine revision activity tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("routine revision activity end-to-end", () => {
  let db!: Db;
  let tempDb: EmbeddedPostgresTestDatabase | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routine-revision-activity-e2e-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    // Dynamic imports intentionally follow resetModules so this test retains
    // the original harness's fresh module-registry and mock boundaries.
    vi.resetModules();
    vi.doUnmock("@paperclipai/shared/telemetry");
    vi.doUnmock("../telemetry.js");
    vi.doUnmock("../services/access.js");
    vi.doUnmock("../services/issues.js");
    vi.doUnmock("../services/companies.js");
    vi.doUnmock("../services/projects.js");
    vi.doUnmock("../services/company-skills.js");
    vi.doUnmock("../services/assets.js");
    vi.doUnmock("../services/agent-instructions.js");
    vi.doUnmock("../services/workspace-runtime.js");
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../services/routines.js");
    vi.doUnmock("../routes/routines.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerRoutineServiceMock();
    vi.doMock("../services/index.js", async () => {
      const { accessService } = await import("../services/access.js");
      const { documentAnnotationService } = await import("../services/document-annotations.js");
      const { logActivity } = await import("../services/activity-log.js");
      const { routineService } = await import("../services/routines.js");
      return { accessService, documentAnnotationService, logActivity, routineService };
    });
    vi.doMock("../routes/authz.js", async () => vi.importActual("../routes/authz.js"));
    vi.clearAllMocks();
  });

  async function createApp(actor: Record<string, unknown>) {
    const { errorHandler } = await import("../middleware/index.js");
    const { routineRoutes } = await import("../routes/routines.js");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { actor });
      next();
    });
    app.use("/api", routineRoutes(db));
    app.use(reportUnexpectedRouteError("routine-revision-activity-e2e"));
    app.use(errorHandler);
    return app;
  }

  async function seedFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const userId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });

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

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Routine Project",
      status: "in_progress",
    });

    const access = accessService(db);
    const membership = await access.ensureMembership(companyId, "user", userId, "owner", "active");
    await access.setMemberPermissions(
      companyId,
      membership.id,
      [{ permissionKey: "tasks:assign" }],
      userId,
    );

    return { companyId, agentId, userId };
  }

  it("stamps sourceIssueId on routine revision activity, surfaces it in activityService.forIssue/forIssues, and serves sanitized revision diffs", async () => {
    const { companyId, agentId, userId } = await seedFixture();
    const [issue] = await db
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
    const [otherIssue] = await db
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
    const [run] = await db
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

    const [secret] = await db
      .insert(companySecrets)
      .values({
        companyId,
        key: "github_token",
        name: "GITHUB_TOKEN",
        provider: "local_encrypted",
        latestVersion: 1,
      })
      .returning();
    await db.insert(companySecretVersions).values({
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
    const actSvc = activityService(db);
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
