import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerTaskDrainExpiryWork } from "../services/task-admission.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  costEvents,
  activityLog,
  agents,
  authUsers,
  agentRuntimeState,
  agentWakeupRequests,
  companies,
  companyMemberships,
  companySkills,
  createDb,
  environments,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  plugins,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService, getTaskDrainStatus, startTaskDrain, stopTaskDrain } from "../services/heartbeat.ts";
import { subscribeCompanyLiveEvents } from "../services/live-events.ts";
import express from "express";
import request from "supertest";
import { instanceSettingsRoutes } from "../routes/instance-settings.js";
import { errorHandler } from "../middleware/error-handler.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres task-drain admission release tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat task-drain admission release", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-task-drain-admission-release-");
    db = createDb(tempDb.connectionString);
    await db.insert(authUsers).values({ id: "responsible-user", name: "Drain fixture sponsor",
      email: "drain-sponsor@example.test", createdAt: new Date(), updatedAt: new Date() });
  }, 60_000);

  function isHeartbeatRunDependentFkError(error: unknown) {
    const message = error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : String(error);
    return (
      message.includes("heartbeat_run_events_run_id_heartbeat_runs_id_fk") ||
      message.includes("activity_log_run_id_heartbeat_runs_id_fk")
    );
  }

  async function deleteHeartbeatRunsWithDependents() {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await db.delete(heartbeatRunEvents);
      await db.delete(activityLog);
      try {
        await db.delete(costEvents);
        await db.delete(heartbeatRuns);
        return;
      } catch (error) {
        if (!isHeartbeatRunDependentFkError(error) || attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }

  afterEach(async () => {
    stopTaskDrain();
    await deleteHeartbeatRunsWithDependents();
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedAgentAndIssue() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      membershipRole: "operator", status: "active" });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Drain Race Agent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      },
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          intervalSec: 60,
          wakeOnDemand: true,
        },
      },
      permissions: {},
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Work claimed just before a drain trips",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
    });

    return { companyId, agentId, issueId };
  }

  async function seedQueuedRun() {
    const { companyId, agentId, issueId } = await seedAgentAndIssue();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "assignment",
      status: "queued",
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    });

    return { companyId, agentId, issueId, runId, wakeupRequestId };
  }

  it("releases the run, wakeup, and issue lock when a task drain trips right after the run is claimed", async () => {
    const { companyId, issueId, runId, wakeupRequestId } = await seedQueuedRun();
    const heartbeat = heartbeatService(db);

    // The claim path publishes a "heartbeat.run.status" live event with
    // status "running" the moment it flips the run row, before the run is
    // dispatched to executeRun's second suppression check. Starting the
    // drain from that same event reproduces the gap the fix closes: the
    // drain trips after the first admission check passed but before the
    // second one runs.
    const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
      const payload = event.payload as { runId?: string; status?: string };
      if (event.type === "heartbeat.run.status" && payload.runId === runId && payload.status === "running") {
        startTaskDrain({});
      }
    });

    try {
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
    } finally {
      unsubscribe();
    }

    const run = await db
      .select({
        status: heartbeatRuns.status,
        startedAt: heartbeatRuns.startedAt,
        responsibleUserId: heartbeatRuns.responsibleUserId,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(run).toMatchObject({ status: "queued", startedAt: null, responsibleUserId: null });

    const wakeup = await db
      .select({ status: agentWakeupRequests.status, claimedAt: agentWakeupRequests.claimedAt })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup).toMatchObject({ status: "queued", claimedAt: null });

    const issue = await db
      .select({
        executionRunId: issues.executionRunId,
        executionAgentNameKey: issues.executionAgentNameKey,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue).toMatchObject({
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });

    const status = getTaskDrainStatus();
    expect(status.draining).toBe(true);
    expect(status.activeRuns).toBe(0);
    expect(status.pendingWakes).toBe(0);
    expect(status.quiescent).toBe(true);

    // The released run is not orphaned: once the drain lifts, the normal
    // admission path picks it back up and it runs to completion.
    stopTaskDrain();
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const finished = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(finished?.status).toBe("succeeded");
  }, 20_000);

  it.each(["release", "paused agent", "new drain"] as const)("reconsiders queued work after maintenance with current gates: %s", async gate => {
    const { companyId, agentId, issueId } = await seedAgentAndIssue();
    const heartbeat = heartbeatService(db);
    const counterDir = mkdtempSync(join(tmpdir(), "drain-executor-"));
    const counter = join(counterDir, "executions");
    await db.update(agents).set({ adapterConfig: { command: process.execPath,
      args: ["-e", `require("node:fs").appendFileSync(${JSON.stringify(counter)}, process.env.PAPERCLIP_RUN_ID + "\\n")`] } })
      .where(eq(agents.id, agentId));
    startTaskDrain({});
    await heartbeat.wakeup(agentId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      requestedByActorType: "system", requestedByActorId: "issue_assignment",
    });
    await heartbeat.drainActiveRunExecutions();
    const [queued] = await db.select({ id: heartbeatRuns.id, wakeupRequestId: heartbeatRuns.wakeupRequestId })
      .from(heartbeatRuns);
    expect(queued).toBeDefined();
    if (gate === "paused agent") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
    const unsubscribe = subscribeCompanyLiveEvents(companyId, event => {
      if (gate === "new drain" && event.type === "activity.logged" && event.payload.action === "instance.task_drain.stopped") startTaskDrain({});
    });
    try {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = { type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true };
        next();
      });
      app.use("/api", instanceSettingsRoutes(db));
      app.use(errorHandler);
      const response = await request(app).delete("/api/instance/task-drain");
      expect(response.status).toBe(200);
      await heartbeat.drainActiveRunExecutions();
      const runs = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, startedAt: heartbeatRuns.startedAt })
        .from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, queued!.wakeupRequestId!));
      expect(runs).toHaveLength(1);
      const executions = existsSync(counter) ? readFileSync(counter, "utf8").trim().split("\n") : [];
      if (gate === "release") {
        expect(runs[0]).toMatchObject({ id: queued!.id, status: "succeeded" });
        expect(executions.filter(id => id === queued!.id)).toHaveLength(1);
        await request(app).delete("/api/instance/task-drain").expect(200);
        await heartbeat.drainActiveRunExecutions();
        expect(readFileSync(counter, "utf8").trim().split("\n").filter(id => id === queued!.id)).toHaveLength(1);
      } else {
        expect(runs[0]?.startedAt).toBeNull();
        expect(executions).toEqual([]);
      }
    } finally {
      unsubscribe();
      await heartbeat.drainActiveRunExecutions();
      rmSync(counterDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("preserves the plugin worker manager when DELETE releases a queued sandbox run", async () => {
    const { companyId, agentId, issueId } = await seedAgentAndIssue();
    const environmentId = randomUUID();
    const pluginId = randomUUID();
    const pluginKey = `test.drain-sandbox.${pluginId}`;
    const provider = "drain-sandbox";
    const acquisitionFailure = "drain_release_plugin_acquisition_reached";
    const calls: Array<{ pluginId: string; method: string; params: unknown }> = [];
    const pluginWorkers = {
      isRunning: (id: string) => id === pluginId,
      getWorker: () => ({ supportedMethods: ["environmentAcquireLease"] }),
      call: async (id: string, method: string, params: unknown) => {
        calls.push({ pluginId: id, method, params });
        throw new Error(acquisitionFailure);
      },
    } as unknown as PluginWorkerManager;
    const heartbeat = heartbeatService(db, { pluginWorkerManager: pluginWorkers });
    try {
      await db.insert(plugins).values({
        id: pluginId, pluginKey, packageName: "@test/drain-sandbox", version: "1.0.0", apiVersion: 1,
        categories: ["automation"], status: "ready",
        manifestJson: {
          id: pluginKey, apiVersion: 1, version: "1.0.0", displayName: "Drain sandbox",
          description: "Task-drain release fixture", author: "Paperclip", categories: ["automation"],
          capabilities: ["environment.drivers.register"], entrypoints: { worker: "worker.js" },
          environmentDrivers: [{ driverKey: provider, kind: "sandbox_provider", displayName: "Drain sandbox", configSchema: { type: "object" } }],
        },
      });
      await db.insert(environments).values({ id: environmentId, name: `Drain sandbox ${environmentId}`,
        driver: "sandbox", status: "active", config: { provider } });
      await db.update(agents).set({ defaultEnvironmentId: environmentId }).where(eq(agents.id, agentId));
      startTaskDrain({});
      await heartbeat.wakeup(agentId, {
        source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_assigned" },
        requestedByActorType: "system", requestedByActorId: "issue_assignment",
      });
      await heartbeat.drainActiveRunExecutions();
      const [queued] = await db.select().from(heartbeatRuns);
      expect(queued).toMatchObject({ status: "queued", startedAt: null });
      expect(calls).toEqual([]);

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = { type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true };
        next();
      });
      app.use("/api", instanceSettingsRoutes(db, pluginWorkers));
      app.use(errorHandler);
      await request(app).delete("/api/instance/task-drain").expect(200);
      await heartbeat.drainActiveRunExecutions();
      const runs = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, error: heartbeatRuns.error })
        .from(heartbeatRuns);
      // Fork contract: a setup_failed run keeps the fork's bounded immediate recovery
      // (issue_continuation_needed) and the stranded sweep's source-scoped owner wake, so
      // the released run can be followed by further attempts. Each attempt must still
      // acquire its lease through the preserved plugin worker manager.
      expect.soft(runs.find(run => run.id === queued!.id)).toMatchObject({ status: "failed", error: expect.stringContaining(acquisitionFailure) });
      expect.soft(calls[0]).toEqual({
        pluginId, method: "environmentAcquireLease",
        params: expect.objectContaining({ driverKey: provider, companyId, environmentId,
          issueId, agentId, runId: queued!.id, adapterType: "process" }),
      });
      const attemptedRunIds = calls.map(({ params }) =>
        params && typeof params === "object" && "runId" in params ? params.runId : null);
      expect.soft(attemptedRunIds.sort()).toEqual(runs.map(run => run.id).sort());
      expect.soft(calls.every(call => call.pluginId === pluginId && call.method === "environmentAcquireLease")).toBe(true);
    } finally {
      await heartbeat.drainActiveRunExecutions();
      await db.update(agents).set({ defaultEnvironmentId: null }).where(eq(agents.id, agentId));
      await db.delete(environments).where(eq(environments.id, environmentId));
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  }, 20_000);

  it("dispatches existing queued work at the drain deadline", async () => {
    const { agentId, issueId } = await seedAgentAndIssue();
    const heartbeat = heartbeatService(db);
    startTaskDrain({});
    await heartbeat.wakeup(agentId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      requestedByActorType: "system", requestedByActorId: "issue_assignment",
    });
    await heartbeat.drainActiveRunExecutions();
    const [queued] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns);
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true,
      onError: error => { throw error; } });
    let worker: ReturnType<typeof registerTaskDrainExpiryWork> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        worker = registerTaskDrainExpiryWork(coordinator, () => {
          void heartbeat.resumeQueuedRunsAfterDrain().then(resolve, reject);
        });
        startTaskDrain({ ttlMs: 5 });
      });
      await heartbeat.drainActiveRunExecutions();
      const [run] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
      expect(run?.status).toBe("succeeded");
    } finally { await worker?.stop(); await coordinator.stop(); }
  }, 20_000);

  it("keeps a wake that arrives during a task drain queued and runs it once the drain lifts", async () => {
    const { agentId, issueId } = await seedAgentAndIssue();
    const heartbeat = heartbeatService(db);

    // The drain holds ADMISSION, not the request. The wake lands in the
    // durable queue, so the restart that clears the process-local drain
    // resumes it instead of losing it. (Before this, the wake was written
    // as `skipped` and the issue sat in `todo` with no run and no path.)
    startTaskDrain({});
    await heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      requestedByActorType: "system",
      requestedByActorId: "issue_assignment",
    });
    await heartbeat.drainActiveRunExecutions();

    const wakeup = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .then((rows) => rows[0] ?? null);
    expect(wakeup).toMatchObject({ status: "queued", reason: "issue_assigned" });
    expect(wakeup?.payload).not.toHaveProperty("heartbeatSkip");
    const queuedRuns = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns);
    expect(queuedRuns).toHaveLength(1);
    expect(queuedRuns[0]).toMatchObject({ status: "queued" });
    const runId = queuedRuns[0]!.id;

    // Admission stays held for as long as the drain is active, and the
    // queued row does not count against quiescence: the restart may proceed.
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    const held = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(held?.status).toBe("queued");
    expect(getTaskDrainStatus()).toMatchObject({
      draining: true,
      activeRuns: 0,
      pendingWakes: 0,
      quiescent: true,
    });

    // The drain lifts (a restart clears it the same way): the queued wake
    // runs to completion through the normal admission path.
    stopTaskDrain();
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    const finished = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(finished?.status).toBe("succeeded");
    const completedWakeup = await db
      .select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .then((rows) => rows[0] ?? null);
    expect(completedWakeup?.status).toBe("completed");
  }, 20_000);

  // Wraps db.transaction so the callback's tx object throws on the issue-lock
  // write of the atomic release: tx.update(issues) clearing executionRunId in a
  // transaction that already put its run back to "queued" (the un-claim). The
  // admission claim stamps a non-null executionRunId, and the orphan reaper
  // clears the lock after setting its run to "failed", so both run for real.
  // The fault is chosen by what the write does, not by which db.transaction()
  // call it lands in, so a new transaction ahead of the claim cannot shift it.
  function withFailingAtomicRelease(realDb: typeof db) {
    return new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(target, prop, receiver);
        return (fn: (tx: unknown) => Promise<unknown>) =>
          target.transaction((tx) => {
            let runUnclaimed = false;
            const txProxy = new Proxy(tx as object, {
              get(txTarget, txProp, txReceiver) {
                if (txProp !== "update") return Reflect.get(txTarget, txProp, txReceiver);
                return (table: unknown) => {
                  const builder = (txTarget as any).update(table);
                  if (table !== heartbeatRuns && table !== issues) return builder;
                  return new Proxy(builder, {
                    get(builderTarget, builderProp, builderReceiver) {
                      if (builderProp !== "set") return Reflect.get(builderTarget, builderProp, builderReceiver);
                      return (values: { status?: unknown; executionRunId?: unknown }) => {
                        if (table === heartbeatRuns && values.status === "queued") runUnclaimed = true;
                        if (table === issues && runUnclaimed && values.executionRunId === null) {
                          throw new Error("simulated transactional write failure");
                        }
                        return builderTarget.set(values);
                      };
                    },
                  });
                };
              },
            });
            return fn(txProxy);
          });
      },
    }) as typeof db;
  }

  it("leaves the run row running for the orphan reaper when the atomic release fails", async () => {
    const { companyId, issueId, runId, wakeupRequestId } = await seedQueuedRun();
    // Fault the release transaction on the issue-lock write, so executeRun's
    // suppression branch catches the failure, logs it, and returns instead
    // of throwing. There is no in-process fallback or retry for this path.
    // The admission claim's own transaction and issue-lock stamp run for real.
    const failingDb = withFailingAtomicRelease(db);
    const heartbeat = heartbeatService(failingDb);

    const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
      const payload = event.payload as { runId?: string; status?: string };
      if (event.type === "heartbeat.run.status" && payload.runId === runId && payload.status === "running") {
        startTaskDrain({});
      }
    });

    try {
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
    } finally {
      unsubscribe();
    }

    // The release transaction rolled back, so the run, wakeup, and issue
    // lock stay exactly as the admission claim left them.
    const run = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(run?.status).toBe("running");

    const wakeup = await db
      .select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup?.status).toBe("claimed");

    const issue = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.executionRunId).toBe(runId);

    // executeRun did not throw, so the dispatch site removed this run's
    // execution promise from active tracking like it does for any other
    // completed run. Task-drain now reads quiescent even though the
    // database still holds the run claimed: this reading counts in-process
    // work only.
    const status = getTaskDrainStatus();
    expect(status.activeRuns).toBe(0);
    expect(status.quiescent).toBe(true);

    // Missing local tracking cannot override the durable controller lease.
    // Once that unrenewed lease expires, the reaper finalizes the orphan and
    // releases the issue lock on its own cycle.
    const beforeExpiry = await heartbeat.reapOrphanedRuns();
    expect(beforeExpiry.runIds).not.toContain(runId);
    await db.update(heartbeatRuns).set({
      controllerLeaseExpiresAt: sql`clock_timestamp() - interval '1 second'`,
    }).where(eq(heartbeatRuns.id, runId));
    const reapResult = await heartbeat.reapOrphanedRuns();
    expect(reapResult.runIds).toContain(runId);

    const reapedRun = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    expect(reapedRun?.status).toBe("failed");
    expect(reapedRun?.errorCode).toBe("process_lost");

    // The issue is still "todo" and assigned to the same agent, so the
    // reaper's normal self-heal path queues a fresh recovery run for it
    // instead of leaving the lock pointed at the failed run.
    const reapedIssue = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(reapedIssue?.executionRunId).not.toBe(runId);
  }, 20_000);
});
