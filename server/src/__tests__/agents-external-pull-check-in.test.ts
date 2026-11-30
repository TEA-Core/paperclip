import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { agentRoutes } from "../routes/agents.js";
import { EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS } from "../services/recovery/external-pull-exemption.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres external-pull check-in tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("POST /agents/me/check-in", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-external-pull-check-in-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function appFor(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    return app;
  }

  function agentActor(
    companyId: string,
    agentId: string,
    keyScope?: { kind: "standard" | "task_bridge" | "skill_test" },
  ): Express.Request["actor"] {
    return {
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      ...(keyScope ? { keyScope } : {}),
    } as Express.Request["actor"];
  }

  async function seed(runtimeConfig: Record<string, unknown> = { workDelivery: "external_pull" }, status = "idle") {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "CheckIn",
      issuePrefix: `CI${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
    });
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "external",
      role: "engineer",
      status,
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig,
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function seedSibling(companyId: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "other-external",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { workDelivery: "external_pull" },
      permissions: {},
    });
    return agentId;
  }

  async function lastHeartbeatAt(agentId: string) {
    const [row] = await db.select({ at: agents.lastHeartbeatAt }).from(agents).where(eq(agents.id, agentId));
    return row?.at ?? null;
  }

  it("stamps only the calling agent's own liveness", async () => {
    const { companyId, agentId } = await seed();
    const otherId = await seedSibling(companyId);
    const before = Date.now();

    const res = await request(appFor(agentActor(companyId, agentId))).post("/api/agents/me/check-in").send({});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      agentId,
      live: true,
      liveWindowMs: EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS,
    });
    const stamped = await lastHeartbeatAt(agentId);
    expect(stamped).not.toBeNull();
    expect(stamped!.getTime()).toBeGreaterThanOrEqual(before);
    expect(await lastHeartbeatAt(otherId)).toBeNull();
  });

  it("takes no agent id: a caller cannot refresh another agent's liveness", async () => {
    const { companyId, agentId } = await seed();
    const otherId = await seedSibling(companyId);

    const res = await request(appFor(agentActor(companyId, agentId)))
      .post("/api/agents/me/check-in")
      .send({ agentId: otherId });

    expect(res.status).toBe(200);
    expect(await lastHeartbeatAt(otherId)).toBeNull();
    expect(await lastHeartbeatAt(agentId)).not.toBeNull();
  });

  it("refuses a board actor", async () => {
    const { companyId, agentId } = await seed();
    const app = appFor({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    } as Express.Request["actor"]);

    const res = await request(app).post("/api/agents/me/check-in").send({});

    expect(res.status).toBe(401);
    expect(await lastHeartbeatAt(agentId)).toBeNull();
  });

  it("refuses an agent that does not declare external_pull so it cannot disturb its own scheduler", async () => {
    const { companyId, agentId } = await seed({});

    const res = await request(appFor(agentActor(companyId, agentId))).post("/api/agents/me/check-in").send({});

    expect(res.status).toBe(409);
    expect(await lastHeartbeatAt(agentId)).toBeNull();
  });

  it("refuses a restricted key scope", async () => {
    const { companyId, agentId } = await seed();

    const res = await request(appFor(agentActor(companyId, agentId, { kind: "task_bridge" })))
      .post("/api/agents/me/check-in")
      .send({});

    expect(res.status).toBe(403);
    expect(await lastHeartbeatAt(agentId)).toBeNull();
  });

  it("reports a paused agent as not live", async () => {
    const { companyId, agentId } = await seed({ workDelivery: "external_pull" }, "paused");

    const res = await request(appFor(agentActor(companyId, agentId))).post("/api/agents/me/check-in").send({});

    expect(res.status).toBe(200);
    expect(res.body.live).toBe(false);
  });

  it("the scheduler never ticks or stamps an external_pull agent, so only its own check-in counts", async () => {
    const { agentId } = await seed({
      workDelivery: "external_pull",
      heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true },
    });

    const result = await heartbeatService(db).tickTimers(new Date(Date.now() + 10 * 60_000));

    expect(result).toMatchObject({ checked: 0, enqueued: 0, skipped: 0 });
    expect(await lastHeartbeatAt(agentId)).toBeNull();
  });
});
