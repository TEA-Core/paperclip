import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agentWakeupRequests, agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { errorHandler } from "../middleware/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { agentRoutes } from "../routes/agents.js";
import { EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS } from "../services/recovery/external-pull-exemption.js";

const telemetryTrack = vi.hoisted(() => vi.fn());
vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () => ({ track: telemetryTrack }),
}));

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
    // tickTimers and cancelRun dispatch heartbeat work in the background; drain it
    // so it cannot race (and deadlock) the truncate below.
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.execute(sql`truncate table companies cascade`);
    telemetryTrack.mockReset();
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
      defaultResponsibleUserId: "responsible-user",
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

  async function checkInRows(agentId: string) {
    return db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.entityId, agentId), eq(activityLog.action, "agent.external_pull_checked_in")));
  }

  it("records an activity row only when the agent becomes live, not on a routine refresh", async () => {
    const { companyId, agentId } = await seed();
    const app = appFor(agentActor(companyId, agentId));

    const first = await request(app).post("/api/agents/me/check-in").send({});
    expect(first.status).toBe(200);
    expect(await checkInRows(agentId)).toEqual([
      { details: { becameLive: true, recoveryHoldsResolved: 0, liveWindowMs: EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS } },
    ]);

    const refresh = await request(app).post("/api/agents/me/check-in").send({});
    expect(refresh.status).toBe(200);
    expect(await checkInRows(agentId)).toHaveLength(1);

    await db
      .update(agents)
      .set({ lastHeartbeatAt: new Date(Date.now() - EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS - 60_000) })
      .where(eq(agents.id, agentId));
    const afterLapse = await request(app).post("/api/agents/me/check-in").send({});
    expect(afterLapse.status).toBe(200);
    const rows = await checkInRows(agentId);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => (row.details as Record<string, unknown>).becameLive === true)).toBe(true);
  });

  it("records no activity row for a paused agent that cannot become live", async () => {
    const { companyId, agentId } = await seed({ workDelivery: "external_pull" }, "paused");

    const res = await request(appFor(agentActor(companyId, agentId))).post("/api/agents/me/check-in").send({});

    expect(res.status).toBe(200);
    expect(await lastHeartbeatAt(agentId)).not.toBeNull();
    expect(await checkInRows(agentId)).toHaveLength(0);
  });

  it("keeps timer doorbells for an external_pull agent without stamping its liveness", async () => {
    const { agentId } = await seed({
      workDelivery: "external_pull",
      heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true },
    });
    const heartbeat = heartbeatService(db);
    const tickAt = new Date(Date.now() + 10 * 60_000);

    const first = await heartbeat.tickTimers(tickAt);
    expect(first.checked).toBe(1);
    const timerWakes = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.source, "timer")));
    expect(timerWakes).toHaveLength(1);
    expect(await lastHeartbeatAt(agentId)).toBeNull();

    const tooSoon = await heartbeat.tickTimers(new Date(tickAt.getTime() + 30_000));
    expect(tooSoon.enqueued + tooSoon.skipped).toBe(0);

    const due = await heartbeat.tickTimers(new Date(tickAt.getTime() + 61_000));
    expect(due.checked).toBe(1);
    const laterWakes = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.source, "timer")));
    expect(laterWakes).toHaveLength(2);
    expect(await lastHeartbeatAt(agentId)).toBeNull();
  });

  async function timerWakeCount(agentId: string) {
    const rows = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.source, "timer")));
    return rows.length;
  }

  it("an hourly doorbell still fires for a pull agent that checks in every 10 minutes, and its cadence survives a restart", async () => {
    const { agentId } = await seed({
      workDelivery: "external_pull",
      heartbeat: { enabled: true, intervalSec: 3600, wakeOnDemand: true },
    });
    const start = new Date(Date.now() + 2 * 60 * 60_000);
    const minutes = (n: number) => new Date(start.getTime() + n * 60_000);

    await heartbeatService(db).tickTimers(start);
    expect(await timerWakeCount(agentId)).toBe(1);

    for (let minute = 10; minute <= 60; minute += 10) {
      await db.update(agents).set({ lastHeartbeatAt: minutes(minute - 1) }).where(eq(agents.id, agentId));
      await heartbeatService(db).tickTimers(minutes(minute - 0.5));
    }
    expect(await timerWakeCount(agentId)).toBe(1);

    await heartbeatService(db).tickTimers(minutes(61));
    expect(await timerWakeCount(agentId)).toBe(2);
    expect((await lastHeartbeatAt(agentId))?.getTime()).toBe(minutes(59).getTime());

    const restarted = heartbeatService(db);
    await restarted.tickTimers(minutes(62));
    expect(await timerWakeCount(agentId)).toBe(2);
    await restarted.tickTimers(minutes(122));
    expect(await timerWakeCount(agentId)).toBe(3);
  });

  function firstHeartbeatEvents() {
    return telemetryTrack.mock.calls.filter((call) => call[0] === "agent.first_heartbeat");
  }

  it("fires the first-heartbeat event once, on the first check-in", async () => {
    const { companyId, agentId } = await seed();
    const app = appFor(agentActor(companyId, agentId));

    await request(app).post("/api/agents/me/check-in").send({});
    await request(app).post("/api/agents/me/check-in").send({});
    await db
      .update(agents)
      .set({ lastHeartbeatAt: new Date(Date.now() - EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS - 60_000) })
      .where(eq(agents.id, agentId));
    await request(app).post("/api/agents/me/check-in").send({});

    expect(firstHeartbeatEvents()).toEqual([["agent.first_heartbeat", expect.objectContaining({ agent_id: agentId })]]);
  });

  it("fires the first-heartbeat event once, on the first doorbell run of a pull agent that never checked in", async () => {
    const { companyId, agentId } = await seed();
    await db.update(agents).set({ status: "running" }).where(eq(agents.id, agentId));
    const runIds = [randomUUID(), randomUUID()];
    await db.insert(heartbeatRuns).values(
      runIds.map((id) => ({ id, companyId, agentId, invocationSource: "assignment", status: "queued" })),
    );
    const heartbeat = heartbeatService(db);

    await heartbeat.cancelRun(runIds[0]);
    await heartbeat.cancelRun(runIds[1]);
    await request(appFor(agentActor(companyId, agentId))).post("/api/agents/me/check-in").send({});

    expect(firstHeartbeatEvents()).toHaveLength(1);
    expect(await lastHeartbeatAt(agentId)).not.toBeNull();
  });

  it("a finished doorbell run does not stamp an external_pull agent's liveness, but still stamps an invoked agent", async () => {
    const { companyId, agentId } = await seed();
    const invokedAgentId = randomUUID();
    await db.insert(agents).values({
      id: invokedAgentId,
      companyId,
      name: "invoked",
      role: "engineer",
      status: "running",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.update(agents).set({ status: "running" }).where(eq(agents.id, agentId));
    const runIds = [randomUUID(), randomUUID()];
    await db.insert(heartbeatRuns).values([
      { id: runIds[0], companyId, agentId, invocationSource: "assignment", status: "queued" },
      { id: runIds[1], companyId, agentId: invokedAgentId, invocationSource: "assignment", status: "queued" },
    ]);
    const heartbeat = heartbeatService(db);

    await heartbeat.cancelRun(runIds[0]);
    await heartbeat.cancelRun(runIds[1]);

    expect(await lastHeartbeatAt(agentId)).toBeNull();
    expect(await lastHeartbeatAt(invokedAgentId)).not.toBeNull();
    const [pullAgent] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, agentId));
    expect(pullAgent?.status).toBe("idle");
  });
});
