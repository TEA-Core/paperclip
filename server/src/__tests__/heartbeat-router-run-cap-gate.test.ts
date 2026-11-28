import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import {
  countRouterRunCapGatedRunning,
  createRouterRunCapGate,
  type RouterRunCapMode,
} from "../services/router-run-cap.ts";
import { runningProcesses } from "../adapters/index.ts";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Router run cap gate test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres router run cap gate tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat router run cap start gate", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat: ReturnType<typeof heartbeatService> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-router-run-cap-gate-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await heartbeat?.drainActiveRunExecutions();
    heartbeat = null;
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    await db.execute(sql`truncate table ${companies} cascade`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function insertCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Router Run Cap Co",
      status: "active",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function insertAgent(companyId: string, adapterConfig: Record<string, unknown>) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Gate Agent ${agentId.slice(0, 6)}`,
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig,
      runtimeConfig: {
        heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true, maxConcurrentRuns: 1 },
      },
      permissions: {},
    });
    return agentId;
  }

  async function insertRun(companyId: string, agentId: string, status: "running" | "queued" | "succeeded", at = new Date()) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status,
      createdAt: at,
      startedAt: status === "queued" ? null : at,
      finishedAt: status === "succeeded" ? at : null,
    });
    return runId;
  }

  // A manual wake from a user resolves its identity from the receipt, so it is claimable.
  async function insertClaimableRun(companyId: string, agentId: string) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      runId,
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      payload: { manualUserWake: true },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
    });
    return runId;
  }

  async function runStatus(runId: string) {
    const [row] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    return row?.status ?? null;
  }

  async function gateWithCap(mode: RouterRunCapMode, cap: number) {
    const gate = createRouterRunCapGate({
      mode,
      baseUrl: "http://router.test:9091",
      countGatedRunning: () => countRouterRunCapGatedRunning(db),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ cap, reason: "capacity_saturated", ts: new Date().toISOString() }), {
          status: 200,
        })) as typeof fetch,
    });
    await gate.pollOnce();
    return gate;
  }

  async function seedAtCap() {
    const companyId = await insertCompany();
    const busyAgentId = await insertAgent(companyId, { routerRunCap: true });
    const gatedAgentId = await insertAgent(companyId, { routerRunCap: true });
    const ungatedAgentId = await insertAgent(companyId, {});
    await insertRun(companyId, busyAgentId, "running");
    const gatedRunId = await insertClaimableRun(companyId, gatedAgentId);
    const ungatedRunId = await insertClaimableRun(companyId, ungatedAgentId);
    return { gatedRunId, ungatedRunId };
  }

  it("counts only running runs of opted-in agents, not queued or finished ones", async () => {
    const companyId = await insertCompany();
    const optedIn = await insertAgent(companyId, { routerRunCap: true });
    const notOptedIn = await insertAgent(companyId, { routerRunCap: "true" });
    await insertRun(companyId, optedIn, "running");
    await insertRun(companyId, optedIn, "running");
    await insertRun(companyId, notOptedIn, "running");
    await insertClaimableRun(companyId, optedIn);
    await insertRun(companyId, optedIn, "queued");
    await insertRun(companyId, optedIn, "queued");
    await insertRun(companyId, optedIn, "succeeded");
    expect(await countRouterRunCapGatedRunning(db)).toBe(2);
  });

  it("does not count a released silent author, like the maxConcurrentRuns slot rule", async () => {
    const companyId = await insertCompany();
    const agentId = await insertAgent(companyId, { routerRunCap: true });
    const silentRunId = await insertRun(companyId, agentId, "running", new Date(Date.now() - 2 * 60 * 60 * 1000));
    await db.insert(issues).values({
      id: randomUUID(),
      companyId,
      title: "Authored card",
      status: "todo",
      assigneeAgentId: agentId,
      originRunId: silentRunId,
    });
    expect(await countRouterRunCapGatedRunning(db)).toBe(0);

    // Fresh output means the author still occupies its slot.
    await db.update(heartbeatRuns).set({ lastOutputAt: new Date() }).where(eq(heartbeatRuns.id, silentRunId));
    expect(await countRouterRunCapGatedRunning(db)).toBe(1);
  });

  it("enforce holds an opted-in agent's queued run at the cap and leaves other agents alone", async () => {
    const { gatedRunId, ungatedRunId } = await seedAtCap();
    heartbeat = heartbeatService(db, { routerRunCapGate: await gateWithCap("enforce", 1) });

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    expect(await runStatus(gatedRunId)).toBe("queued");
    expect(await runStatus(ungatedRunId)).not.toBe("queued");
  });

  it("enforce starts the held run once the cap has room", async () => {
    const { gatedRunId } = await seedAtCap();
    heartbeat = heartbeatService(db, { routerRunCapGate: await gateWithCap("enforce", 2) });

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    expect(await runStatus(gatedRunId)).not.toBe("queued");
  });

  it("shadow never holds a start", async () => {
    const { gatedRunId } = await seedAtCap();
    heartbeat = heartbeatService(db, { routerRunCapGate: await gateWithCap("shadow", 1) });

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    expect(await runStatus(gatedRunId)).not.toBe("queued");
  });
});
