import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentRuntimeState,
  agentWakeupRequests,
  activityLog,
  companies,
  companySkills,
  costEvents,
  createDb,
  environmentLeases,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRelations,
  issues,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const SUCCESS_ADAPTER = "error_clears_on_running_adapter";

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat agent error-reason-clears-on-running tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function waitForRunToFinish(
  heartbeat: ReturnType<typeof heartbeatService>,
  runId: string,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await heartbeat.getRun(runId);
    if (run && !["queued", "running"].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return await heartbeat.getRun(runId);
}

describeEmbeddedPostgres("heartbeat agent errorReason clears on running transition", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  // The adapter finishes in microseconds, so an ungated run can move the agent
  // error -> running -> idle between two 50ms polls and the "running" assertion
  // then sees the terminal state. Hold the adapter inside execute() until the
  // test has observed the running transition, which makes it deterministic.
  let releaseAdapterRun: (() => void) | null = null;
  let adapterRunGate: Promise<void> = Promise.resolve();

  function holdAdapterRun() {
    adapterRunGate = new Promise<void>((resolve) => {
      releaseAdapterRun = resolve;
    });
  }

  function releaseHeldAdapterRun() {
    releaseAdapterRun?.();
    releaseAdapterRun = null;
    adapterRunGate = Promise.resolve();
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-error-clears-on-running-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: SUCCESS_ADAPTER,
      execute: async () => {
        await adapterRunGate;
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          errorMessage: null,
          summary: "Run completed successfully.",
          provider: "test",
          model: "test-model",
        };
      },
      testEnvironment: async () => ({
        adapterType: SUCCESS_ADAPTER,
        status: "pass",
        checks: [],
        testedAt: new Date().toISOString(),
      }),
    });
  }, 20_000);

  // afterEach drains every in-flight run execution before this runs, so one
  // delete pass is deterministic. The prior teardown paired this with a 25ms
  // sleep and a second delete to outwait late event writes; the drain makes
  // that timing crutch unnecessary.
  async function cleanupHeartbeatRunDependents() {
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
  }

  afterEach(async () => {
    releaseHeldAdapterRun();
    // A gated run released here (or one the test body timed out on) keeps writing
    // heartbeat_run_events from executeRun's finally block after the run row reads
    // terminal. Await the tracked executions so no run write is still in flight
    // before teardown deletes rows, otherwise delete(heartbeatRuns) can hit the
    // heartbeat_run_events_run_id_heartbeat_runs_id_fk constraint.
    await heartbeat.drainActiveRunExecutions();
    await db.delete(costEvents);
    await db.delete(activityLog);
    await db.delete(environmentLeases);
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await cleanupHeartbeatRunDependents();
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companies);
  });

  afterAll(async () => {
    unregisterServerAdapter(SUCCESS_ADAPTER);
    await tempDb?.cleanup();
  });

  it("clears errorReason when a new run starts for an agent in error", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ErrorAgent",
      role: "engineer",
      status: "error",
      errorReason: "some prior failure",
      adapterType: SUCCESS_ADAPTER,
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });

    holdAdapterRun();
    const run = await heartbeat.invoke(agentId, "on_demand", {}, "manual");
    expect(run).not.toBeNull();

    try {
      await expect
        .poll(
          () =>
            db
              .select({ status: agents.status, errorReason: agents.errorReason })
              .from(agents)
              .where(eq(agents.id, agentId))
              .then((rows) => rows[0] ?? null),
          { timeout: 5_000, interval: 50 },
        )
        .toEqual({ status: "running", errorReason: null });
    } finally {
      releaseHeldAdapterRun();
    }

    const finishedRun = await waitForRunToFinish(heartbeat, run!.id);
    expect(finishedRun?.status).toBe("succeeded");

    await expect
      .poll(
        () =>
          db
            .select({ status: agents.status, errorReason: agents.errorReason })
            .from(agents)
            .where(eq(agents.id, agentId))
            .then((rows) => rows[0] ?? null),
        { timeout: 5_000, interval: 50 },
      )
      .toEqual({ status: "idle", errorReason: null });
    // The two polls plus waitForRunToFinish each allow up to 5s on their own, so
    // vitest's 5s default can expire before the assertions do. Match the timeout
    // the sibling embedded-Postgres heartbeat suites use.
  }, 30_000);
});
