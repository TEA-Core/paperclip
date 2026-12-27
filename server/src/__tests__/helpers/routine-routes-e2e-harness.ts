import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  companySecrets,
  companySecretVersions,
  companySecretBindings,
  secretAccessEvents,
  createDb,
  documentAnnotationAnchorSnapshots,
  documentAnnotationComments,
  documentAnnotationThreads,
  documentRevisions,
  documents,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  instanceSettings,
  issues,
  principalPermissionGrants,
  projectWorkspaces,
  projects,
  responsibilities,
  responsibilityLinks,
  routineDocuments,
  routineRuns,
  routines,
  routineTriggers,
  userWorkspacePreferences,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./embedded-postgres.js";
import { accessService } from "../../services/access.js";
import type { IssueAssignmentWakeupDeps } from "../../services/issue-assignment-wakeup.js";
import type * as RoutinesModule from "../../services/routines.js";
import { reportUnexpectedRouteError } from "./report-unexpected-route-error.js";

function registerRoutineServiceMock() {
  vi.doMock("../../services/routines.js", async () => {
    const actual = await vi.importActual<typeof RoutinesModule>("../../services/routines.js");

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
export const describeEmbeddedRoutinePostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres routine route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

export type RoutineRoutesFixture = {
  companyId: string;
  agentId: string;
  projectId: string;
  userId: string;
};

/** Registers the original routine-route lifecycle and returns its lazily started context. */
export function useRoutineRoutesE2eHarness(prefix: string) {
  let db: Db | null = null;
  let tempDb: EmbeddedPostgresTestDatabase | null = null;
  const currentDb = () => {
    if (!db) throw new Error("routine-route embedded Postgres is not started yet — read .db inside a test");
    return db;
  };
  const connectionString = () => {
    if (!tempDb) throw new Error("routine-route embedded Postgres is not started yet — read .connectionString inside a test");
    return tempDb.connectionString;
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase(prefix);
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (!db) return;
    await db.delete(activityLog);
    await db.delete(secretAccessEvents);
    await db.delete(companySecretBindings);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(documentAnnotationAnchorSnapshots);
    await db.delete(documentAnnotationComments);
    await db.delete(documentAnnotationThreads);
    await db.delete(responsibilityLinks);
    await db.delete(responsibilities);
    await db.delete(userWorkspacePreferences);
    await db.delete(routineRuns);
    await db.delete(routineTriggers);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(routineDocuments);
    await db.delete(routines);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(instanceSettings);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 }).catch(() => {});
    await tempDb?.cleanup();
    tempDb = null;
    db = null;
  });

  beforeEach(() => {
    // Literal dynamic imports intentionally follow resetModules so every test
    // retains the original fresh module-registry and sequential-mock boundary.
    vi.resetModules();
    vi.doUnmock("@paperclipai/shared/telemetry");
    vi.doUnmock("../../telemetry.js");
    vi.doUnmock("../../services/access.js");
    vi.doUnmock("../../services/issues.js");
    vi.doUnmock("../../services/companies.js");
    vi.doUnmock("../../services/projects.js");
    vi.doUnmock("../../services/company-skills.js");
    vi.doUnmock("../../services/assets.js");
    vi.doUnmock("../../services/agent-instructions.js");
    vi.doUnmock("../../services/workspace-runtime.js");
    vi.doUnmock("../../services/index.js");
    vi.doUnmock("../../services/routines.js");
    vi.doUnmock("../../routes/routines.js");
    vi.doUnmock("../../routes/authz.js");
    vi.doUnmock("../../middleware/index.js");
    registerRoutineServiceMock();
    vi.doMock("../../services/index.js", async () => {
      const { accessService } = await import("../../services/access.js");
      const { documentAnnotationService } = await import("../../services/document-annotations.js");
      const { logActivity } = await import("../../services/activity-log.js");
      const { routineService } = await import("../../services/routines.js");
      return { accessService, documentAnnotationService, logActivity, routineService };
    });
    vi.doMock("../../routes/authz.js", async () => vi.importActual("../../routes/authz.js"));
    vi.clearAllMocks();
  });

  async function createApp(actor: Record<string, unknown>, database: Db = currentDb()) {
    const { errorHandler } = await import("../../middleware/index.js");
    const { routineRoutes } = await import("../../routes/routines.js");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { actor });
      next();
    });
    app.use("/api", routineRoutes(database));
    app.use(reportUnexpectedRouteError("routines-e2e"));
    app.use(errorHandler);
    return app;
  }

  async function createAuthenticatedApp() {
    const { actorMiddleware } = await import("../../middleware/auth.js");
    const { routineRoutes } = await import("../../routes/routines.js");
    const { errorHandler } = await import("../../middleware/index.js");
    const resolveSession = vi.fn(async () => null);
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(currentDb(), { deploymentMode: "authenticated", resolveSession }));
    app.use("/api", routineRoutes(currentDb()));
    app.use(errorHandler);
    return { app, resolveSession };
  }

  async function postRoutineRun(
    app: express.Express,
    routineId: string,
    body: Record<string, unknown>,
  ) {
    let response = await request(app)
      .post(`/api/routines/${routineId}/run`)
      .send(body);
    if (response.status === 500) {
      const retryDelay = Promise.withResolvers<void>();
      setTimeout(retryDelay.resolve, 25);
      await retryDelay.promise;
      response = await request(app)
        .post(`/api/routines/${routineId}/run`)
        .send(body);
    }
    return response;
  }

  async function seedFixture(): Promise<RoutineRoutesFixture> {
    const db = currentDb();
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

    return { companyId, agentId, projectId, userId };
  }

  async function insertAgent(companyId: string, name: string) {
    const id = randomUUID();
    await currentDb().insert(agents).values({
      id,
      companyId,
      name,
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return id;
  }

  const selfReviewPolicy = (agentId: string) => ({
    mode: "normal",
    stages: [{ type: "review", participants: [{ type: "agent", agentId }] }],
  });

  function routineResourceRequests(app: express.Express, routineId: string, triggerId = routineId) {
    const path = `/api/routines/${encodeURIComponent(routineId)}`;
    const triggerPath = `/api/routine-triggers/${encodeURIComponent(triggerId)}`;
    const nestedId = "12345678-1234-4234-8234-123456789abc";
    return [
      request(app).get(path),
      request(app).get(`${path}/runs`),
      request(app).get(`${path}/revisions`),
      request(app).get(`${path}/description/annotations`),
      request(app).get(`${path}/description/annotations/${nestedId}`),
      request(app).post(`${path}/description/annotations`).send({
        baseRevisionId: nestedId, baseRevisionNumber: 1, body: "Review this text",
        selector: {
          quote: { exact: "text" },
          position: { normalizedStart: 0, normalizedEnd: 4, markdownStart: 0, markdownEnd: 4 },
        },
      }),
      request(app).post(`${path}/description/annotations/${nestedId}/comments`).send({ body: "Review" }),
      request(app).patch(`${path}/description/annotations/${nestedId}`).send({ status: "resolved" }),
      request(app).patch(path).send({ title: "Updated routine" }),
      request(app).post(`${path}/revisions/${nestedId}/restore`).send({}),
      request(app).post(`${path}/triggers`).send({ kind: "api" }),
      request(app).post(`${path}/run`).send({}),
      request(app).patch(triggerPath).send({ enabled: false }),
      request(app).delete(triggerPath),
      request(app).post(`${triggerPath}/rotate-secret`).send({}),
    ];
  }

  async function insertSelfSeatedRoutine(fixture: RoutineRoutesFixture, title: string) {
    const routineId = randomUUID();
    // Stored before the routine-level seat rule existed: the routine seats its
    // own assignee as reviewer.
    await currentDb().insert(routines).values({
      id: routineId,
      companyId: fixture.companyId,
      projectId: fixture.projectId,
      title,
      assigneeAgentId: fixture.agentId,
      createdByAgentId: fixture.agentId,
      responsibleUserId: fixture.userId,
      concurrencyPolicy: "always_enqueue",
      executionPolicy: selfReviewPolicy(fixture.agentId),
    });
    return routineId;
  }

  function expectSeatConflictRunFailure(
    run: { status: string; linkedIssueId: string | null; failureReason: string | null; completedAt: Date | null } | undefined,
    agentId: string,
  ) {
    expect(run).toMatchObject({ status: "failed", linkedIssueId: null });
    expect(run?.completedAt).toBeTruthy();
    expect(run?.failureReason).toContain("Execution policy seat conflict");
    expect(run?.failureReason).toContain(`assignee agent ${agentId} as reviewer`);
  }

  async function seedIsolatedByDefaultProject(companyId: string, projectId: string) {
    const db = currentDb();
    const projectWorkspaceId = randomUUID();
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
      sharedWorkspaceKey: "routine-primary",
    });
    await db
      .update(projects)
      .set({
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "isolated_workspace",
          defaultProjectWorkspaceId: projectWorkspaceId,
          workspaceStrategy: { type: "git_worktree" },
        },
      })
      .where(eq(projects.id, projectId));
    await db
      .insert(instanceSettings)
      .values({ experimental: { enableIsolatedWorkspaces: true } })
      .onConflictDoUpdate({
        target: instanceSettings.singletonKey,
        set: { experimental: { enableIsolatedWorkspaces: true } },
      });
  }

  async function setAllowIssueOverride(projectId: string, allowIssueOverride: boolean) {
    const db = currentDb();
    const [project] = await db
      .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
      .from(projects)
      .where(eq(projects.id, projectId));
    await db
      .update(projects)
      .set({
        executionWorkspacePolicy: {
          ...((project?.executionWorkspacePolicy as Record<string, unknown> | null) ?? {}),
          allowIssueOverride,
        },
      })
      .where(eq(projects.id, projectId));
  }

  // Holds an uncommitted policy flip so the request under test sees the old, permissive policy until the flip commits.
  async function withPendingPolicyFlip(projectId: string, run: () => Promise<unknown>) {
    const db = currentDb();
    const { promise: flipHeld, resolve: commitFlip } = Promise.withResolvers<void>();
    const { promise: flipReady, resolve: flipStaged } = Promise.withResolvers<void>();
    const flip = db.transaction(async (tx) => {
      await tx.execute(sql`
        update projects
        set execution_workspace_policy = jsonb_set(execution_workspace_policy, '{allowIssueOverride}', 'false'::jsonb)
        where id = ${projectId}
      `);
      flipStaged();
      await flipHeld;
    });
    await flipReady;
    const pending = run();
    for (let i = 0; i < 100; i += 1) {
      const waiting = await db.execute(
        sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%projects%'`,
      );
      if (waiting.length > 0) break;
      const retryDelay = Promise.withResolvers<void>();
      setTimeout(retryDelay.resolve, 50);
      await retryDelay.promise;
    }
    commitFlip();
    await flip;
    return pending;
  }

  return {
    get db() {
      return currentDb();
    },
    get connectionString() {
      return connectionString();
    },
    createApp,
    createAuthenticatedApp,
    postRoutineRun,
    seedFixture,
    insertAgent,
    selfReviewPolicy,
    routineResourceRequests,
    insertSelfSeatedRoutine,
    expectSeatConflictRunFailure,
    seedIsolatedByDefaultProject,
    setAllowIssueOverride,
    withPendingPolicyFlip,
  };
}
