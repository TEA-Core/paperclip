import { createHmac, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
  folders,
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
  routineRevisions,
  routineRuns,
  routines,
  routineTriggers,
  userWorkspacePreferences,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { accessService } from "../services/access.js";
import { reportUnexpectedRouteError } from "./helpers/report-unexpected-route-error.js";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";

function registerRoutineServiceMock() {
  vi.doMock("../services/routines.js", async () => {
    const actual = await vi.importActual<typeof import("../services/routines.js")>("../services/routines.js");

    return {
      ...actual,
      routineService: (db: any) =>
        actual.routineService(db, {
          heartbeat: {
            wakeup: async (agentId: string, wakeupOpts: any) => {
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
    `Skipping embedded Postgres routine route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("routine routes end-to-end", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routines-e2e-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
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
    await tempDb?.cleanup();
  });

  beforeEach(() => {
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

  async function createApp(actor: Record<string, unknown>, database: typeof db = db) {
    const { errorHandler } = await import("../middleware/index.js");
    const { routineRoutes } = await import("../routes/routines.js");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", routineRoutes(database));
    app.use(reportUnexpectedRouteError("routines-e2e"));
    app.use(errorHandler);
    return app;
  }

  async function createAuthenticatedApp() {
    const { actorMiddleware } = await import("../middleware/auth.js");
    const { routineRoutes } = await import("../routes/routines.js");
    const { errorHandler } = await import("../middleware/index.js");
    const resolveSession = vi.fn(async () => null);
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession }));
    app.use("/api", routineRoutes(db));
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
      await new Promise((resolve) => setTimeout(resolve, 25));
      response = await request(app)
        .post(`/api/routines/${routineId}/run`)
        .send(body);
    }
    return response;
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

    return { companyId, agentId, projectId, userId };
  }

  async function insertAgent(companyId: string, name: string) {
    const id = randomUUID();
    await db.insert(agents).values({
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

  it("returns not found without queries for malformed routine and trigger IDs on every resource route", async () => {
    const { companyId, agentId, userId } = await seedFixture();
    const actors = [
      { type: "board", userId, source: "session", companyIds: [companyId] },
      { type: "agent", agentId, companyId },
      { type: "none" },
    ];
    const fullId = "12345678-1234-4234-8234-123456789abc";
    for (const actor of actors) {
      const app = await createApp(actor);
      const spies = [
        vi.spyOn(db, "select"), vi.spyOn(db, "insert"),
        vi.spyOn(db, "update"), vi.spyOn(db, "delete"),
      ];
      try {
        for (const id of [fullId.slice(0, 8), "not-a-uuid", ` ${fullId}`, `${fullId}\n`, `{${fullId}\n}`]) {
          for (const pending of routineResourceRequests(app, id)) {
            const response = await pending;
            expect(response.status, JSON.stringify(response.body)).toBe(404);
            expect(response.body).toEqual({ error: pending.url.includes("/routine-triggers/")
              ? "Routine trigger not found" : "Routine not found" });
          }
        }
        const invalidBody = await request(app).patch("/api/routines/not-a-uuid").send({ title: 42 });
        expect(invalidBody.status).toBe(400);
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }
  }, 20_000);

  it("keeps missing and cross-company routine resources indistinguishable", async () => {
    const { companyId, agentId, userId } = await seedFixture();
    const routineId = randomUUID();
    const triggerId = randomUUID();
    await db.insert(routines).values({ id: routineId, companyId, assigneeAgentId: agentId, title: "Private routine" });
    await db.insert(routineTriggers).values({ id: triggerId, companyId, routineId, kind: "api" });
    for (const actor of [
      { type: "board", userId, source: "session", isInstanceAdmin: true, companyIds: [randomUUID()] },
      { type: "agent", agentId: randomUUID(), companyId: randomUUID() },
      { type: "none" },
    ]) {
      const app = await createApp(actor);
      for (const [id, tid] of [[routineId, triggerId], [routineId.toUpperCase(), `{${triggerId}}`], [randomUUID(), randomUUID()]]) {
        for (const pending of routineResourceRequests(app, id!, tid!)) {
          const response = await pending;
          expect(response.status, JSON.stringify(response.body)).toBe(404);
          expect(response.body).toEqual({ error: pending.url.includes("/routine-triggers/")
            ? "Routine trigger not found" : "Routine not found" });
        }
      }
    }
    expect(await db.select().from(routines)).toMatchObject([{ id: routineId, title: "Private routine" }]);
    expect(await db.select().from(routineTriggers)).toMatchObject([{ id: triggerId, enabled: true }]);
    expect(await db.select().from(activityLog)).toEqual([]);
  }, 20_000);

  it("preserves UUID routine reads and assignee-only mutations", async () => {
    const { companyId, agentId, userId } = await seedFixture();
    const routineId = randomUUID();
    const triggerId = randomUUID();
    await db.insert(routines).values({ id: routineId, companyId, assigneeAgentId: agentId, title: "Private routine" });
    await db.insert(routineTriggers).values({ id: triggerId, companyId, routineId, kind: "api" });
    const owner = await createApp({ type: "agent", agentId, companyId });
    const otherAgent = await createApp({ type: "agent", agentId: randomUUID(), companyId });
    const board = await createApp({ type: "board", userId, source: "session", companyIds: [companyId] });
    for (const app of [owner, otherAgent, board]) {
      const response = await request(app).get(`/api/routines/${routineId.toUpperCase()}`);
      expect(response.status).toBe(200);
      expect(response.body.id).toBe(routineId);
    }
    for (const [index, pending] of routineResourceRequests(otherAgent, routineId, triggerId).entries()) {
      const response = await pending;
      expect(response.status, JSON.stringify(response.body)).toBe(index < 2 ? 200 : 403);
    }
    const updated = await request(owner).patch(`/api/routines/${routineId}`).send({ title: "Owner update" });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.title).toBe("Owner update");
    const changedTrigger = await request(board).patch(`/api/routine-triggers/${triggerId}`).send({ enabled: false });
    expect(changedTrigger.status, JSON.stringify(changedTrigger.body)).toBe(200);
    expect(changedTrigger.body.enabled).toBe(false);
  }, 20_000);

  it.each(["bearer", "hmac_sha256", "github_hmac", "none"] as const)(
    "authenticates %s HTTP deliveries, persists payloads, and enforces trigger lifecycle",
    async (signingMode) => {
      vi.stubEnv("PAPERCLIP_API_URL", "http://localhost:3100");
      vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
      const { companyId, agentId, projectId, userId } = await seedFixture();
      const board = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
      const created = await request(board).post(`/api/companies/${companyId}/routines`).send({
        projectId, assigneeAgentId: agentId, title: "Webhook {{event}}",
        description: "Handle {{event}}", variables: [{ name: "event", type: "text", required: true }],
        concurrencyPolicy: "always_enqueue",
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const routineId = created.body.id;
      const configured = await request(board).post(`/api/routines/${routineId}/triggers`).send({ kind: "webhook", signingMode });
      expect(configured.status, JSON.stringify(configured.body)).toBe(201);
      const { trigger, secretMaterial } = configured.body;
      const detail = await request(board).get(`/api/routines/${routineId}`);
      expect(detail.body.triggers[0].webhookUrl).toBe(secretMaterial.webhookUrl);
      const path = new URL(secretMaterial.webhookUrl).pathname;
      const { actorMiddleware } = await import("../middleware/auth.js");
      const { boardMutationGuard } = await import("../middleware/board-mutation-guard.js");
      const { routineRoutes } = await import("../routes/routines.js");
      const { errorHandler } = await import("../middleware/error-handler.js");
      const ingress = express();
      ingress.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
      ingress.use(actorMiddleware(db, {
        deploymentMode: "authenticated",
        // A webhook must not acquire an ambient board session or need CSRF headers.
        resolveSession: async () => { throw new Error("Webhook must not resolve a browser session"); },
      }));
      ingress.use("/api", boardMutationGuard(), routineRoutes(db));
      ingress.use(errorHandler);
      const raw = '{ "event": "deploy", "detail": { "text": "café" } }';
      const timestamp = String(Math.floor(Date.now() / 1000));
      function delivery(secret = secretMaterial.webhookSecret, body = raw, ts = timestamp) {
        const req = request(ingress).post(path).set("Content-Type", "application/json");
        if (signingMode === "bearer") req.set("Authorization", `Bearer ${secret}`);
        if (signingMode === "hmac_sha256") {
          req.set("X-Paperclip-Timestamp", ts).set("X-Paperclip-Signature",
            `sha256=${createHmac("sha256", secret).update(`${ts}.`).update(raw).digest("hex")}`);
        }
        if (signingMode === "github_hmac") req.set("X-Hub-Signature-256",
          `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`);
        return req.send(body);
      }
      if (signingMode !== "none") expect((await delivery("wrong-secret")).status).toBe(401);
      if (signingMode === "hmac_sha256" || signingMode === "github_hmac") {
        expect((await delivery(undefined, raw.replace("deploy", "tampered"))).status).toBe(401);
      }
      if (signingMode === "hmac_sha256") {
        expect((await delivery(undefined, raw, "1")).status).toBe(401);
        const malformed = await request(ingress).post(path).set("Content-Type", "application/json")
          .set("X-Paperclip-Timestamp", timestamp).set("X-Paperclip-Signature", "é".repeat(64)).send(raw);
        expect(malformed.status).toBe(401);
      }
      expect((await request(ingress).post(path).type("text").send(raw)).status).toBe(415);
      expect((await request(ingress).post(path).send([])).status).toBe(400);
      const accepted = await delivery();
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
      expect(accepted.body).toMatchObject({ source: "webhook", status: "issue_created" });
      const [issue] = await db.select().from(issues).where(eq(issues.id, accepted.body.linkedIssueId));
      expect(issue).toMatchObject({ companyId, assigneeAgentId: agentId, title: "Webhook deploy", description: "Handle deploy" });
      const history = await request(board).get(`/api/routines/${routineId}/runs`);
      expect(history.body[0].triggerPayload).toMatchObject({ event: "deploy", detail: { text: "café" } });
      await db.update(issues).set({ status: "done", executionRunId: null }).where(eq(issues.id, issue.id));
      if (signingMode === "hmac_sha256") {
        expect((await delivery()).status).toBe(409);
      } else {
        const first = await delivery().set("Idempotency-Key", "delivery-2");
        const retry = await delivery().set("Idempotency-Key", "delivery-2");
        expect(retry.status).toBe(202);
        expect(retry.body.id).toBe(first.body.id);
        await db.update(issues).set({ status: "done", executionRunId: null }).where(eq(issues.id, first.body.linkedIssueId));
      }
      if (signingMode !== "none") {
        const rotated = await request(board).post(`/api/routine-triggers/${trigger.id}/rotate-secret`).send({});
        expect(rotated.status).toBe(200);
        expect(rotated.body.trigger.lastWebhookDelivery).toBeNull();
        expect((await delivery()).status).toBe(401);
        expect((await delivery(rotated.body.secretMaterial.webhookSecret)).status).toBe(202);
      }
      await request(board).patch(`/api/routine-triggers/${trigger.id}`).send({ enabled: false });
      expect((await delivery()).status).toBe(409);
      await request(board).patch(`/api/routine-triggers/${trigger.id}`).send({ enabled: true });
      await request(board).patch(`/api/routines/${routineId}`).send({ status: "paused" });
      expect((await delivery()).status).toBe(409);
    },
  );

  it("uses the normal public webhook for verified caller provenance and routine-wide receipts", async () => {
    vi.stubEnv("PAPERCLIP_API_URL", "http://localhost:3100");
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", randomUUID().repeat(2));
    const { companyId, agentId, projectId, userId } = await seedFixture();
    const board = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
    const created = await request(board).post(`/api/companies/${companyId}/routines`).send({
      projectId, assigneeAgentId: agentId, title: "Ordinary webhook", concurrencyPolicy: "always_enqueue",
    });
    expect(created.status).toBe(201);
    const routineId = created.body.id;
    const a = await request(board).post(`/api/routines/${routineId}/triggers`).send({ kind: "webhook", signingMode: "app_webhook" });
    const b = await request(board).post(`/api/routines/${routineId}/triggers`).send({ kind: "webhook", signingMode: "app_webhook" });
    expect(a.status).toBe(201); expect(b.status).toBe(201);
    const [source] = await db.insert(issues).values({ companyId, title: "Caller source", createdByUserId: userId }).returning();
    const [caller] = await db.insert(heartbeatRuns).values({ companyId, agentId, nativeIssueId: source!.id, status: "running" }).returning();
    const token = createLocalAgentJwt(agentId, companyId, "codex_local", caller!.id)!;
    const { app: publicApp, resolveSession } = await createAuthenticatedApp();
    const delivery = (config: typeof a.body, scope = "routine") => request(publicApp)
      .post(new URL(config.secretMaterial.webhookUrl).pathname)
      .set("Authorization", `Bearer ${config.secretMaterial.webhookSecret}`)
      .set("X-Paperclip-Source-Run-Token", token).set("X-Paperclip-Idempotency-Scope", scope)
      .set("Idempotency-Key", "external-occurrence-1").send({ event: "any-provider.failure", createdByRunId: randomUUID() });
    expect((await delivery(a.body, "global")).status).toBe(400);
    const first = await delivery(a.body), retry = await delivery(b.body);
    expect(first.status, JSON.stringify(first.body)).toBe(202);
    expect(retry.status).toBe(202);
    expect(first.body.createdByRunId).toBe(caller!.id);
    expect(retry.body.id).toBe(first.body.id);
    expect(await db.select().from(routineRuns)).toHaveLength(1);
    expect(await db.select().from(issues)).toHaveLength(2);
    expect(resolveSession).not.toHaveBeenCalled();
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, caller!.id));
    expect((await delivery(a.body)).status).toBe(401);
    expect(await db.select().from(routineRuns)).toHaveLength(1);
    const removedPath = new URL(a.body.secretMaterial.webhookUrl).pathname.replace(/\/fire$/, "/sentry-run-failures");
    expect((await request(publicApp).post(removedPath).send({})).status).toBe(404);
  });

  it("preserves the authenticated caller and upstream routine through the routine HTTP API", async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", randomUUID().repeat(2));
    const { companyId, agentId, projectId, userId } = await seedFixture();
    const board = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
    const create = (title: string) => request(board).post(`/api/companies/${companyId}/routines`)
      .send({ projectId, assigneeAgentId: agentId, title });
    const upstream = await create("Upstream routine"), downstream = await create("API consumer");
    expect(upstream.status).toBe(201); expect(downstream.status).toBe(201);
    const source = await request(board).post(`/api/routines/${upstream.body.id}/run`).send({});
    expect(source.status, JSON.stringify(source.body)).toBe(202);
    const [task] = await db.select().from(issues).where(eq(issues.id, source.body.linkedIssueId));
    const [caller] = await db.update(heartbeatRuns).set({ status: "running" })
      .where(eq(heartbeatRuns.id, task!.executionRunId!)).returning();
    const { app } = await createAuthenticatedApp();
    const token = createLocalAgentJwt(agentId, companyId, "codex_local", caller!.id)!;
    const response = await request(app).post(`/api/routines/${downstream.body.id}/run`)
      .set("Authorization", `Bearer ${token}`).send({ source: "api" });
    expect(response.status, JSON.stringify(response.body)).toBe(202);
    expect(response.body.createdByRunId).toBe(caller!.id);
    const [receipt] = await db.select().from(routineRuns).where(eq(routineRuns.id, response.body.id));
    expect(receipt?.createdByRunId).toBe(caller!.id);
    const { readTaskCreationProvenance } = await import("../services/task-creation-provenance.js");
    expect(await readTaskCreationProvenance(db, companyId, response.body.linkedIssueId))
      .toEqual({ status: "complete", routineIds: [upstream.body.id, downstream.body.id].sort(), shareable: true });
  });

  it("keeps setup deliveries out of runs, persists test receipts, and restores removed triggers", async () => {
    vi.stubEnv("PAPERCLIP_API_URL", "http://localhost:3100");
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
    const { companyId, agentId, projectId, userId } = await seedFixture();
    const board = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
    const created = await request(board).post(`/api/companies/${companyId}/routines`).send({
      projectId, assigneeAgentId: agentId, title: "Verify deployment", description: "Inspect deployment", concurrencyPolicy: "always_enqueue",
    });
    expect(created.status).toBe(201);
    const routineId = created.body.id;
    const configured = await request(board).post(`/api/routines/${routineId}/triggers`).send({ kind: "webhook", signingMode: "bearer", setupPending: true });
    expect(configured.status).toBe(201);
    const { trigger, secretMaterial } = configured.body;
    const path = new URL(secretMaterial.webhookUrl).pathname;
    const publicApp = await createApp({ type: "none" });
    const deliver = (key: string, secret = secretMaterial.webhookSecret) => request(publicApp).post(path).set("Authorization", `Bearer ${secret}`).set("Idempotency-Key", key).send({ event: "deployment.completed" });
    await request(board).patch(`/api/routines/${routineId}`).send({ status: "paused" });
    expect((await deliver("bad", "wrong")).status).toBe(401);
    let detail = await request(board).get(`/api/routines/${routineId}`);
    expect(detail.body.triggers[0]).toMatchObject({ setupPending: true, lastWebhookDelivery: { status: "rejected", test: true } });
    const tested = await deliver("setup-event");
    expect(tested.status, JSON.stringify(tested.body)).toBe(202);
    expect(tested.body).toMatchObject({ status: "test_received", routineStarted: false, linkedIssueId: null });
    expect(await db.select().from(routineRuns)).toHaveLength(0);
    expect(await db.select().from(issues)).toHaveLength(0);
    expect(await db.select().from(heartbeatRuns)).toHaveLength(0);
    // Read through a fresh app instance to prove the state is database-backed.
    const reopened = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
    detail = await request(reopened).get(`/api/routines/${routineId}`);
    expect(detail.body.triggers[0]).toMatchObject({ setupPending: true, lastWebhookDelivery: { status: "received", test: true } });
    expect(JSON.stringify(detail.body)).not.toContain(secretMaterial.webhookSecret);
    expect((await request(board).patch(`/api/routine-triggers/${trigger.id}`).send({ setupPending: false })).status).toBe(200);
    await request(board).patch(`/api/routines/${routineId}`).send({ status: "active" });
    expect((await deliver("setup-event")).body.status).toBe("test_received");
    expect(await db.select().from(routineRuns)).toHaveLength(0);
    const live = await deliver("live-event");
    expect(live.status, JSON.stringify(live.body)).toBe(202);
    expect(live.body.status).toBe("issue_created");
    expect(await db.select().from(issues)).toHaveLength(1);
    expect((await deliver("live-event")).body.id).toBe(live.body.id);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "routine.run_triggered"))).toHaveLength(1);
    expect(await db.select().from(issues)).toHaveLength(1);
    expect((await request(board).patch(`/api/routine-triggers/${trigger.id}`).send({ archived: true })).status).toBe(200);
    expect((await deliver("removed-event")).status).toBe(404);
    expect((await request(board).get(`/api/routines/${routineId}`)).body.triggers).toHaveLength(0);
    expect((await request(board).patch(`/api/routine-triggers/${trigger.id}`).send({ archived: false })).status).toBe(200);
    detail = await request(board).get(`/api/routines/${routineId}`);
    expect(detail.body.triggers[0].webhookUrl).toBe(secretMaterial.webhookUrl);
    expect((await deliver("restored-event")).status).toBe(202);
    const schedule = await request(board).post(`/api/routines/${routineId}/triggers`).send({ kind: "schedule", cronExpression: "0 9 * * 1-5", timezone: "America/Chicago" });
    expect(schedule.status).toBe(201);
    await request(board).patch(`/api/routine-triggers/${schedule.body.trigger.id}`).send({ archived: true });
    expect((await request(board).get(`/api/routines/${routineId}`)).body.triggers).toHaveLength(1);
    await request(board).patch(`/api/routine-triggers/${schedule.body.trigger.id}`).send({ archived: false });
    expect((await request(board).get(`/api/routines/${routineId}`)).body.triggers).toHaveLength(2);
  });

  it("puts a live webhook back into test mode without starting runs and restores its last real delivery", async () => {
    vi.stubEnv("PAPERCLIP_API_URL", "http://localhost:3100");
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
    const { companyId, agentId, projectId, userId } = await seedFixture();
    const board = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
    const created = await request(board).post(`/api/companies/${companyId}/routines`).send({
      projectId, assigneeAgentId: agentId, title: "Triage alerts", description: "Look at the alert", concurrencyPolicy: "always_enqueue",
    });
    expect(created.status).toBe(201);
    const routineId = created.body.id;
    const configured = await request(board).post(`/api/routines/${routineId}/triggers`).send({ kind: "webhook", signingMode: "bearer" });
    expect(configured.status).toBe(201);
    const { trigger, secretMaterial } = configured.body;
    const path = new URL(secretMaterial.webhookUrl).pathname;
    const publicApp = await createApp({ type: "none" });
    const deliver = (key: string) => request(publicApp).post(path)
      .set("Authorization", `Bearer ${secretMaterial.webhookSecret}`).set("Idempotency-Key", key).send({ event: "alert.fired" });
    const triggerRow = async () => (await db.select().from(routineTriggers).where(eq(routineTriggers.id, trigger.id)))[0]!;

    const live = await deliver("live-1");
    expect(live.body.status, JSON.stringify(live.body)).toBe("issue_created");
    expect(await db.select().from(issues)).toHaveLength(1);
    const realDelivery = (await triggerRow()).lastWebhookDelivery!;
    expect(realDelivery).toMatchObject({ status: "received", test: false });
    expect(realDelivery.previous).toBeUndefined();

    const outsider = await createApp({ type: "board", userId: randomUUID(), source: "session", companyIds: [randomUUID()] });
    expect((await request(outsider).patch(`/api/routine-triggers/${trigger.id}`).send({ setupPending: true })).status).toBe(404);
    expect((await triggerRow()).setupPending).toBe(false);

    const started = await request(board).patch(`/api/routine-triggers/${trigger.id}`).send({ setupPending: true });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body).toMatchObject({ setupPending: true, lastWebhookDelivery: realDelivery });
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "routine.trigger_test_started"))).toHaveLength(1);
    const revisions = await request(board).get(`/api/routines/${routineId}/revisions`);
    expect(revisions.body.map((revision: { changeSummary: string }) => revision.changeSummary)).toContain("Started testing webhook");

    for (const key of ["test-1", "test-2"]) {
      const tested = await deliver(key);
      expect(tested.status, JSON.stringify(tested.body)).toBe(202);
      expect(tested.body).toMatchObject({ status: "test_received", routineStarted: false, linkedIssueId: null });
    }
    expect(await db.select().from(issues)).toHaveLength(1);
    expect(await db.select().from(routineRuns)).toHaveLength(1);
    expect((await triggerRow()).lastWebhookDelivery).toMatchObject({
      status: "received", test: true, previous: { ...realDelivery, test: false },
    });

    const finished = await request(board).patch(`/api/routine-triggers/${trigger.id}`).send({ setupPending: false });
    expect(finished.status).toBe(200);
    expect(finished.body).toMatchObject({ setupPending: false, lastWebhookDelivery: realDelivery });
    expect((await triggerRow()).lastWebhookDelivery).toEqual(realDelivery);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "routine.trigger_setup_finished"))).toHaveLength(1);
    expect((await request(board).get(`/api/routines/${routineId}/revisions`)).body
      .map((revision: { changeSummary: string }) => revision.changeSummary)).toContain("Finished testing webhook");

    // A sender retry of an event received during testing stays a test receipt.
    expect((await deliver("test-1")).body.status).toBe("test_received");
    expect(await db.select().from(issues)).toHaveLength(1);
    const next = await deliver("live-2");
    expect(next.body.status, JSON.stringify(next.body)).toBe("issue_created");
    expect(await db.select().from(issues)).toHaveLength(2);
    expect((await triggerRow()).lastWebhookDelivery).toMatchObject({ status: "received", test: false });
    expect((await triggerRow()).lastWebhookDelivery?.previous).toBeUndefined();
  });

  it("starts each test of a never-used webhook without the last test's result", async () => {
    vi.stubEnv("PAPERCLIP_API_URL", "http://localhost:3100");
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
    const { companyId, agentId, projectId, userId } = await seedFixture();
    const board = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
    const created = await request(board).post(`/api/companies/${companyId}/routines`).send({ projectId, assigneeAgentId: agentId, title: "Quiet hook" });
    const routineId = created.body.id;
    const configured = await request(board).post(`/api/routines/${routineId}/triggers`).send({ kind: "webhook", signingMode: "bearer" });
    const { trigger, secretMaterial } = configured.body;
    const path = new URL(secretMaterial.webhookUrl).pathname;
    const publicApp = await createApp({ type: "none" });
    const triggerRow = async () => (await db.select().from(routineTriggers).where(eq(routineTriggers.id, trigger.id)))[0]!;

    expect((await request(board).patch(`/api/routine-triggers/${trigger.id}`).send({ setupPending: true })).status).toBe(200);
    const tested = await request(publicApp).post(path).set("Authorization", `Bearer ${secretMaterial.webhookSecret}`)
      .set("Idempotency-Key", "test-1").send({ event: "ping" });
    expect(tested.body.status).toBe("test_received");
    expect((await triggerRow()).lastWebhookDelivery).toMatchObject({ status: "received", test: true, previous: null });

    expect((await request(board).patch(`/api/routine-triggers/${trigger.id}`).send({ setupPending: false })).status).toBe(200);
    expect((await triggerRow()).lastWebhookDelivery).toBeNull();
    expect((await request(board).patch(`/api/routine-triggers/${trigger.id}`).send({ setupPending: true })).status).toBe(200);
    // A new test starts clean: nothing reads as "Test event received" before an event arrives.
    expect((await triggerRow()).lastWebhookDelivery).toBeNull();
    expect(await db.select().from(issues)).toHaveLength(0);
  });

  it("only starts testing on an active, enabled webhook", async () => {
    vi.stubEnv("PAPERCLIP_API_URL", "http://localhost:3100");
    const { companyId, agentId, projectId, userId } = await seedFixture();
    const board = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
    const created = await request(board).post(`/api/companies/${companyId}/routines`).send({
      projectId, assigneeAgentId: agentId, title: "Triage alerts", description: "Look at the alert",
    });
    const routineId = created.body.id;
    const webhook = (await request(board).post(`/api/routines/${routineId}/triggers`).send({ kind: "webhook", signingMode: "bearer" })).body.trigger;
    const schedule = (await request(board).post(`/api/routines/${routineId}/triggers`)
      .send({ kind: "schedule", cronExpression: "0 9 * * 1-5", timezone: "UTC" })).body.trigger;
    const startTesting = (id: string, extra: Record<string, unknown> = {}) =>
      request(board).patch(`/api/routine-triggers/${id}`).send({ setupPending: true, ...extra });

    const scheduleAttempt = await startTesting(schedule.id);
    expect(scheduleAttempt.status).toBe(422);
    expect(scheduleAttempt.body.error).toBe("Only webhooks can be tested");

    const disablingAttempt = await startTesting(webhook.id, { enabled: false });
    expect(disablingAttempt.status).toBe(409);
    expect((await request(board).patch(`/api/routine-triggers/${webhook.id}`).send({ enabled: false })).status).toBe(200);
    const disabledAttempt = await startTesting(webhook.id);
    expect(disabledAttempt.status).toBe(409);
    expect(disabledAttempt.body.error).toBe("Turn the webhook on before testing it");
    await request(board).patch(`/api/routine-triggers/${webhook.id}`).send({ enabled: true });

    await request(board).patch(`/api/routine-triggers/${webhook.id}`).send({ archived: true });
    const archivedAttempt = await startTesting(webhook.id);
    expect(archivedAttempt.status).toBe(409);
    expect(archivedAttempt.body.error).toBe("This webhook was removed");
    await request(board).patch(`/api/routine-triggers/${webhook.id}`).send({ archived: false });

    await db.update(routines).set({ status: "archived" }).where(eq(routines.id, routineId));
    const archivedRoutineAttempt = await startTesting(webhook.id);
    expect(archivedRoutineAttempt.status).toBe(409);
    expect(archivedRoutineAttempt.body.error).toBe("This routine is archived");

    expect((await db.select().from(routineTriggers).where(eq(routineTriggers.id, webhook.id)))[0]?.setupPending).toBe(false);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "routine.trigger_test_started"))).toHaveLength(0);
  });

  it("supports creating, scheduling, and manually running a routine through the API", async () => {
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
        title: "Daily standup prep",
        description: "Summarize blockers and open PRs",
        assigneeAgentId: agentId,
        priority: "high",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        activityGatePolicy: "require_external_activity",
        activityGateScope: "project",
      });

    expect([200, 201]).toContain(createRes.status);
    expect(createRes.body.title).toBe("Daily standup prep");
    expect(createRes.body.assigneeAgentId).toBe(agentId);
    expect(createRes.body.activityGatePolicy).toBe("require_external_activity");
    expect(createRes.body.activityGateScope).toBe("project");

    const routineId = createRes.body.id as string;

    const updateRes = await request(app)
      .patch(`/api/routines/${routineId}`)
      .send({
        activityGatePolicy: "always",
        activityGateScope: "company",
      });

    expect(updateRes.status).toBe(200);
    expect(updateRes.body.activityGatePolicy).toBe("always");
    expect(updateRes.body.activityGateScope).toBe("company");

    const triggerRes = await request(app)
      .post(`/api/routines/${routineId}/triggers`)
      .send({
        kind: "schedule",
        label: "Weekday morning",
        cronExpression: "0 10 * * 1-5",
        timezone: "UTC",
      });

    expect([200, 201], JSON.stringify(triggerRes.body)).toContain(triggerRes.status);
    const createdTrigger = triggerRes.body.trigger ?? triggerRes.body;
    expect(createdTrigger.kind).toBe("schedule");
    expect(createdTrigger.enabled).toBe(true);
    expect(triggerRes.body.secretMaterial).toBeNull();

    const runRes = await postRoutineRun(app, routineId, {
      source: "manual",
      payload: { origin: "e2e-test" },
    });

    expect(runRes.status).toBe(202);
    expect(runRes.body.status).toBe("issue_created");
    expect(runRes.body.source).toBe("manual");
    expect(runRes.body.linkedIssueId).toBeTruthy();

    const listRes = await request(app).get(`/api/companies/${companyId}/routines`);
    expect(listRes.status).toBe(200);
    const listed = listRes.body.find((r: { id: string }) => r.id === routineId);
    expect(listed).toBeDefined();
    expect(listed.activityGatePolicy).toBe("always");
    expect(listed.activityGateScope).toBe("company");
    expect(listed.triggers).toHaveLength(1);
    expect(listed.triggers[0].cronExpression).toBe("0 10 * * 1-5");
    expect(listed.triggers[0].timezone).toBe("UTC");

    const detailRes = await request(app).get(`/api/routines/${routineId}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.activityGatePolicy).toBe("always");
    expect(detailRes.body.activityGateScope).toBe("company");
    expect(detailRes.body.triggers).toHaveLength(1);
    expect(detailRes.body.triggers[0]?.id).toBe(createdTrigger.id);
    expect(detailRes.body.recentRuns).toHaveLength(1);
    expect(detailRes.body.recentRuns[0]?.id).toBe(runRes.body.id);
    expect(detailRes.body.activeIssue?.id).toBe(runRes.body.linkedIssueId);

    const runsRes = await request(app).get(`/api/routines/${routineId}/runs?limit=10`);
    expect(runsRes.status).toBe(200);
    const [persistedRun] = await db
      .select({ id: routineRuns.id })
      .from(routineRuns)
      .where(eq(routineRuns.id, runRes.body.id));
    expect(persistedRun?.id).toBe(runRes.body.id);

    const [issue] = await db
      .select({
        id: issues.id,
        originId: issues.originId,
        originKind: issues.originKind,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, runRes.body.linkedIssueId));

    expect(issue).toMatchObject({
      id: runRes.body.linkedIssueId,
      originId: routineId,
      originKind: "routine_execution",
    });
    expect(issue?.executionRunId).toBeTruthy();

    const actions = await db
      .select({
        action: activityLog.action,
      })
      .from(activityLog)
      .where(eq(activityLog.companyId, companyId));

    expect(actions.map((entry) => entry.action)).toEqual(
      expect.arrayContaining([
        "routine.created",
        "routine.trigger_created",
        "routine.run_triggered",
      ]),
    );
  }, 15_000);

  it("carries a routine executionPolicy onto the materialised issue", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();
    const firstReviewerId = randomUUID();
    const secondReviewerId = randomUUID();
    const approverId = randomUUID();
    await db.insert(agents).values([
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

    const [issue] = await db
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
    expect(await db.select().from(routines).where(eq(routines.companyId, companyId))).toHaveLength(0);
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
    const [stored] = await db.select().from(routines).where(eq(routines.id, routineId));
    expect((stored.executionPolicy as { stages: Array<{ participants: Array<{ agentId: string }> }> })
      .stages[0].participants[0].agentId).toBe(reviewerId);
  });

  async function insertSelfSeatedRoutine(
    fixture: { companyId: string; agentId: string; projectId: string; userId: string },
    title: string,
  ) {
    const routineId = randomUUID();
    // Stored before the routine-level seat rule existed: the routine seats its
    // own assignee as reviewer.
    await db.insert(routines).values({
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

  it("fails a scheduled run whose routine seats its assignee, creates no issue, and dispatches once the seat is lawful", async () => {
    const fixture = await seedFixture();
    const { companyId, agentId } = fixture;
    const routineId = await insertSelfSeatedRoutine(fixture, "Legacy self-reviewed routine");
    const { routineService } = await import("../services/routines.js");
    const svc = routineService(db);
    const { trigger } = await svc.createTrigger(routineId, { kind: "schedule", cronExpression: "0 0 * * *", timezone: "UTC", enabled: true }, { requester: null });
    const dueAt = new Date("2020-01-01T00:00:00.000Z");
    await db.update(routineTriggers).set({ nextRunAt: dueAt }).where(eq(routineTriggers.id, trigger.id));

    expect(await svc.tickScheduledTriggers(new Date())).toEqual({ triggered: 1 });
    const [run] = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routineId));
    expect(run.source).toBe("schedule");
    expectSeatConflictRunFailure(run, agentId);
    expect(await db.select().from(issues).where(eq(issues.companyId, companyId))).toHaveLength(0);
    const [firedTrigger] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, trigger.id));
    expect(firedTrigger.lastResult).toBe("Execution failed");
    const runActivity = await db.select().from(activityLog).where(eq(activityLog.action, "routine.run_triggered"));
    expect(runActivity).toMatchObject([{
      companyId,
      entityType: "routine_run",
      entityId: run.id,
      details: { routineId, source: "schedule", status: "failed", failureReason: run.failureReason },
    }]);

    // A routine whose seats are lawful dispatches as before.
    const reviewerId = await insertAgent(companyId, "Reviewer");
    await db.update(routines).set({ executionPolicy: selfReviewPolicy(reviewerId) }).where(eq(routines.id, routineId));
    await db.update(routineTriggers).set({ nextRunAt: dueAt }).where(eq(routineTriggers.id, trigger.id));
    expect(await svc.tickScheduledTriggers(new Date())).toEqual({ triggered: 1 });
    const [lawful] = await db.select().from(routineRuns)
      .where(eq(routineRuns.status, "issue_created"));
    expect(lawful).toMatchObject({ routineId, source: "schedule", failureReason: null });
    const [issue] = await db.select().from(issues).where(eq(issues.id, lawful.linkedIssueId!));
    expect(issue.assigneeAgentId).toBe(agentId);
  }, 15_000);

  it("fails a webhook run whose routine seats its assignee and creates no issue", async () => {
    vi.stubEnv("PAPERCLIP_API_URL", "http://localhost:3100");
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
    const fixture = await seedFixture();
    const { companyId, agentId } = fixture;
    const routineId = await insertSelfSeatedRoutine(fixture, "Legacy self-reviewed webhook routine");
    const { routineService } = await import("../services/routines.js");
    const svc = routineService(db);
    const { trigger } = await svc.createTrigger(routineId, { kind: "webhook", signingMode: "none", enabled: true, replayWindowSec: 300 }, { requester: null });

    const run = await svc.firePublicTrigger(trigger.publicId!, {
      idempotencyKey: "seat-conflict-delivery",
      payload: { event: "deploy" },
    });
    expect(run).toMatchObject({ source: "webhook" });
    const [stored] = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routineId));
    expectSeatConflictRunFailure(stored, agentId);
    expect(await db.select().from(issues).where(eq(issues.companyId, companyId))).toHaveLength(0);
    const runActivity = await db.select().from(activityLog).where(eq(activityLog.action, "routine.run_triggered"));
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
    expect(await db.select().from(issues).where(eq(issues.companyId, companyId))).toHaveLength(0);
    expect(await db.select().from(routineRuns).where(eq(routineRuns.routineId, routineId))).toHaveLength(0);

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
    await db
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
    expect(await db.select().from(issues).where(eq(issues.companyId, companyId))).toHaveLength(0);
    expect(await db.select().from(routineRuns).where(eq(routineRuns.routineId, routineId))).toHaveLength(0);

    await db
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

    const [issue] = await db
      .select({ executionPolicy: issues.executionPolicy })
      .from(issues)
      .where(eq(issues.id, runRes.body.linkedIssueId));

    expect(issue?.executionPolicy ?? null).toBeNull();
  }, 15_000);

  it("honors an explicit empty routine ladder as no ladder on the card (SUP-17459)", async () => {
    const { companyId, agentId, projectId, userId } = await seedFixture();

    // The project carries a review ladder so "inherit the project default"
    // and "no ladder" are observably different on the materialised card.
    await db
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

    const [issue] = await db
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

    await db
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

    const [issue] = await db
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

    const [issue] = await db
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

    const [issue] = await db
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

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
      isPrimary: true,
      sharedWorkspaceKey: "routine-primary",
    });
    await db.insert(executionWorkspaces).values({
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
    await db
      .update(projects)
      .set({
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "shared_workspace",
        },
      })
      .where(eq(projects.id, projectId));
    await db.insert(instanceSettings).values({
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

    const [issue] = await db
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

  async function seedIsolatedByDefaultProject(companyId: string, projectId: string) {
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

    const [issue] = await db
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

    const [issue] = await db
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

  async function setAllowIssueOverride(projectId: string, allowIssueOverride: boolean) {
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
    await db.insert(projects).values({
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
    await db.insert(projects).values({
      id: strictProjectId,
      companyId,
      name: "Strict project",
      status: "in_progress",
      executionWorkspacePolicy: { enabled: true, allowIssueOverride: false },
    });
    const folderId = randomUUID();
    await db.insert(folders).values({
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
    const lockHolder = db.transaction(async (tx) => {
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
      const waiting = await db.execute(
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

    const [stored] = await db
      .select({
        projectId: routines.projectId,
        executionWorkspacePreference: routines.executionWorkspacePreference,
      })
      .from(routines)
      .where(eq(routines.id, routineId));
    expect(stored).toEqual({ projectId, executionWorkspacePreference: "shared_workspace" });
  }, 30_000);

  describe.each([1, 2, 5])("with a connection pool of %i (SUP-21022)", (maxConnections) => {
    it("completes concurrent routine PATCHes without stalling on the pool", async () => {
      const { companyId, agentId, projectId, userId } = await seedFixture();
      await seedIsolatedByDefaultProject(companyId, projectId);
      const limitedDb = createDb(tempDb!.connectionString, { maxConnections });
      const actor = {
        type: "board",
        userId,
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyId],
      };
      const app = await createApp(actor, limitedDb);
      const createRes = await request(app)
        .post(`/api/companies/${companyId}/routines`)
        .send({ projectId, title: "Pool routine", assigneeAgentId: agentId });
      expect([200, 201], JSON.stringify(createRes.body)).toContain(createRes.status);

      const preferences = ["shared_workspace", "isolated_workspace", "inherit", "agent_default"];
      const burst = Promise.all(
        Array.from({ length: Math.max(maxConnections * 2, 3) }, (_, i) =>
          request(app)
            .patch(`/api/routines/${createRes.body.id}`)
            .send({ executionWorkspacePreference: preferences[i % preferences.length] })
            .then((res) => res.status),
        ),
      );
      const timedOut = Symbol("timed out");
      const outcome = await Promise.race([
        burst,
        new Promise<symbol>((resolve) => setTimeout(() => resolve(timedOut), 20_000)),
      ]);
      expect(outcome).not.toBe(timedOut);
      expect(outcome).toEqual(Array.from({ length: Math.max(maxConnections * 2, 3) }, () => 200));
    }, 40_000);
  describe("an agent acting for the routine's person", () => {
    /** A second agent, working in the person's own chat, so it acts for them. */
    async function helperFor(companyId: string, personUserId: string) {
      const [helper] = await db.insert(agents).values({
        companyId, name: "Helper", role: "general", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      }).returning();
      const [chat] = await db.insert(issues).values({ companyId, title: "Chat", createdByUserId: personUserId, responsibleUserId: personUserId }).returning();
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: helper!.id, issueId: chat!.id, scopeKind: "issue", status: "running", contextSnapshot: { issueId: chat!.id } }).returning();
      const app = await createApp({
        type: "agent", agentId: helper!.id, companyId, runId: run!.id, source: "agent_jwt",
        onBehalfOfUserId: personUserId, onBehalfOfMemberships: [{ companyId, membershipRole: "owner", status: "active" }],
      });
      return { app, helperId: helper!.id };
    }

    async function personRoutine(companyId: string, agentId: string, userId: string, values: Record<string, unknown> = {}) {
      const board = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
      const created = await request(board).post(`/api/companies/${companyId}/routines`).send({ assigneeAgentId: agentId, title: "Weekly pipeline", ...values });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      return created.body.id as string;
    }

    it("reschedules its person's routine run by another agent in one revision, with one schedule however often it races", async () => {
      const { companyId, agentId, userId } = await seedFixture();
      const routineId = await personRoutine(companyId, agentId, userId);
      const { app } = await helperFor(companyId, userId);
      const revisions = async () => db.select().from(routineRevisions).where(eq(routineRevisions.routineId, routineId));
      const before = (await revisions()).length;

      // No zone given, none on the routine and none saved for the person: the agent must name one.
      const unnamed = await request(app).patch(`/api/routines/${routineId}`).send({ title: "Pipeline review", schedule: { cronExpression: "30 9 * * 1" } });
      expect(unnamed.status).toBe(422);
      expect((await revisions()).length).toBe(before);

      await db.insert(userWorkspacePreferences).values({ userId, timeZone: "Europe/Berlin" });
      const changed = await request(app).patch(`/api/routines/${routineId}`).send({ title: "Pipeline review", schedule: { cronExpression: "30 9 * * 1" } });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      const after = await revisions();
      expect(after.length).toBe(before + 1);
      expect(after.find((revision) => revision.revisionNumber === Math.max(...after.map((r) => r.revisionNumber)))?.changeSummary).toBe("Updated routine and schedule");
      const schedules = async () => db.select().from(routineTriggers).where(eq(routineTriggers.routineId, routineId));
      expect(await schedules()).toMatchObject([{ kind: "schedule", enabled: true, cronExpression: "30 9 * * 1", timezone: "Europe/Berlin" }]);

      // Two changes at once: the routine lock keeps one enabled schedule.
      await db.delete(routineTriggers).where(eq(routineTriggers.routineId, routineId));
      const raced = await Promise.all([
        request(app).patch(`/api/routines/${routineId}`).send({ schedule: { cronExpression: "0 8 * * *", timezone: "UTC" } }),
        request(app).patch(`/api/routines/${routineId}`).send({ schedule: { cronExpression: "0 18 * * *", timezone: "UTC" } }),
      ]);
      expect(raced.map((res) => res.status)).toEqual([200, 200]);
      expect((await schedules()).filter((trigger) => trigger.enabled)).toHaveLength(1);

      const off = await request(app).patch(`/api/routines/${routineId}`).send({ schedule: null });
      expect(off.status).toBe(200);
      expect((await schedules()).every((trigger) => !trigger.enabled)).toBe(true);

      // Handing the routine to another person with a new time: the time is in the new person's zone.
      const nextPerson = randomUUID();
      await accessService(db).ensureMembership(companyId, "user", nextPerson, "operator", "active");
      await db.insert(userWorkspacePreferences).values({ userId: nextPerson, timeZone: "Asia/Tokyo" });
      await db.delete(routineTriggers).where(eq(routineTriggers.routineId, routineId));
      const board = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
      const handed = await request(board).patch(`/api/routines/${routineId}`).send({ responsibleUserId: nextPerson, schedule: { cronExpression: "0 9 * * *" } });
      expect(handed.status, JSON.stringify(handed.body)).toBe(200);
      expect(await schedules()).toMatchObject([{ enabled: true, timezone: "Asia/Tokyo" }]);
    });

    it("refuses another person's routine, and needs the person's tasks:assign to take, turn on or reschedule one it does not run", async () => {
      const { companyId, agentId, userId } = await seedFixture();
      const memberId = randomUUID();
      await accessService(db).ensureMembership(companyId, "user", memberId, "operator", "active");
      // A member who may not assign tasks, as under a restricted assignment policy.
      vi.doMock("../services/index.js", async () => {
        const [{ accessService: realAccess }, { documentAnnotationService }, { logActivity }, { routineService }] = await Promise.all([
          import("../services/access.js"), import("../services/document-annotations.js"),
          import("../services/activity-log.js"), import("../services/routines.js"),
        ]);
        const accessService = (database: typeof db) => {
          const access = realAccess(database);
          return { ...access, canUser: async (...args: Parameters<typeof access.canUser>) =>
            (args[1] === memberId && args[2] === "tasks:assign" ? false : access.canUser(...args)) };
        };
        return { accessService, documentAnnotationService, logActivity, routineService };
      });
      const ownersRoutine = await personRoutine(companyId, agentId, userId);
      const membersRoutine = await personRoutine(companyId, agentId, userId, { status: "paused" });
      await db.update(routines).set({ responsibleUserId: memberId }).where(eq(routines.id, membersRoutine));

      const { app: forMember, helperId } = await helperFor(companyId, memberId);
      // Not the member's routine: no change at all.
      expect((await request(forMember).patch(`/api/routines/${ownersRoutine}`).send({ title: "x" })).status).toBe(403);
      // The member's routine: an ordinary change is fine, but the member may not assign tasks.
      expect((await request(forMember).patch(`/api/routines/${membersRoutine}`).send({ title: "Member pipeline" })).status).toBe(200);
      expect((await request(forMember).patch(`/api/routines/${membersRoutine}`).send({ assigneeAgentId: helperId })).status).toBe(403);
      expect((await request(forMember).patch(`/api/routines/${membersRoutine}`).send({ status: "active" })).status).toBe(403);
      expect((await request(forMember).patch(`/api/routines/${membersRoutine}`).send({ schedule: { cronExpression: "0 9 * * 1", timezone: "UTC" } })).status).toBe(403);
      expect((await request(forMember).post(`/api/routines/${membersRoutine}/triggers`).send({ kind: "schedule", cronExpression: "0 9 * * 1", timezone: "UTC" })).status).toBe(403);
      // Nor change an existing trigger, start the routine, or restore a revision of it.
      const board = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
      const trigger = await request(board).post(`/api/routines/${membersRoutine}/triggers`).send({ kind: "schedule", cronExpression: "0 9 * * 1", timezone: "UTC", enabled: false });
      expect(trigger.status, JSON.stringify(trigger.body)).toBe(201);
      expect((await request(forMember).patch(`/api/routine-triggers/${trigger.body.trigger.id}`).send({ enabled: true })).status).toBe(403);
      expect((await request(forMember).delete(`/api/routine-triggers/${trigger.body.trigger.id}`)).status).toBe(403);
      expect((await request(forMember).post(`/api/routines/${membersRoutine}/run`).send({})).status).toBe(403);
      const [revision] = await db.select().from(routineRevisions).where(eq(routineRevisions.routineId, membersRoutine)).limit(1);
      expect((await request(forMember).post(`/api/routines/${membersRoutine}/revisions/${revision!.id}/restore`).send({})).status).toBe(403);

      // The owner may assign tasks, so an agent acting for them may take the routine.
      const { app: forOwner, helperId: ownersHelper } = await helperFor(companyId, userId);
      const taken = await request(forOwner).patch(`/api/routines/${ownersRoutine}`).send({ assigneeAgentId: ownersHelper });
      expect(taken.status, JSON.stringify(taken.body)).toBe(200);
      // The agent that runs a routine still reschedules its own, also through its trigger.
      const runner = await createApp({ type: "agent", agentId, companyId });
      expect((await request(runner).patch(`/api/routines/${membersRoutine}`).send({ schedule: { cronExpression: "0 9 * * 1", timezone: "UTC" } })).status).toBe(200);
      expect((await request(runner).patch(`/api/routine-triggers/${trigger.body.trigger.id}`).send({ cronExpression: "0 10 * * 1" })).status).toBe(200);
    });

    it("filters the list in the query: words, status and routines filed under no responsibility", async () => {
      const { companyId, agentId, userId } = await seedFixture();
      await db.delete(instanceSettings);
      await db.insert(instanceSettings).values({ experimental: { enableResponsibilities: true } });
      const filed = await personRoutine(companyId, agentId, userId, { title: "Pipeline filed" });
      const loose = await personRoutine(companyId, agentId, userId, { title: "Pipeline loose", status: "paused" });
      await personRoutine(companyId, agentId, userId, { title: "Standup" });
      const [hiring] = await db.insert(responsibilities).values({ companyId, ownerUserId: userId, title: "Hiring", status: "active" }).returning();
      await db.insert(responsibilityLinks).values({ companyId, responsibilityId: hiring!.id, routineId: filed });
      const board = await createApp({ type: "board", source: "local_implicit", userId, isInstanceAdmin: true });
      const list = async (query: string) => (await request(board).get(`/api/companies/${companyId}/routines?${query}`)).body.map((routine: { id: string }) => routine.id);

      expect(await list("q=PIPELINE")).toEqual(expect.arrayContaining([filed, loose]));
      expect(await list("q=PIPELINE")).toHaveLength(2);
      expect(await list("q=pipeline&unfiled=true&status=paused")).toEqual([loose]);
      expect(await list(`responsibilityId=${hiring!.id}`)).toEqual([filed]);

      // The responsibility filters are part of the Responsibilities experiment; plain searches are not.
      await db.update(instanceSettings).set({ experimental: { enableResponsibilities: false } });
      (await import("../services/instance-settings-cache.js")).invalidateInstanceSettingsCache();
      const off = await request(board).get(`/api/companies/${companyId}/routines?unfiled=true`);
      expect(off.status).toBe(404);
      expect(off.body.code).toBe("responsibilities_disabled");
      expect(await list("q=standup")).toHaveLength(1);
    });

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

  // Holds an uncommitted policy flip so the request under test sees the old, permissive policy until the flip commits.
  async function withPendingPolicyFlip(projectId: string, run: () => Promise<unknown>) {
    let commitFlip!: () => void;
    const flipHeld = new Promise<void>((resolve) => {
      commitFlip = resolve;
    });
    let flipStaged!: () => void;
    const flipReady = new Promise<void>((resolve) => {
      flipStaged = resolve;
    });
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
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    commitFlip();
    await flip;
    return pending;
  }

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

    const stored = await db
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
