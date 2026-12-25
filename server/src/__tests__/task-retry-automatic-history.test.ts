import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issues, type Db, type EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { requestTaskRetry, retireSupersededTaskRetry } from "../services/task-retry.js";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";

describe("task Retry automatic history and coalescing", () => {
  let postgres: EmbeddedPostgresTestDatabase;
  let db: Db;
  beforeAll(async () => {
    postgres = await startEmbeddedPostgresTestDatabase("task-retry-history-");
    db = createDb(postgres.connectionString);
  }, 45_000);
  afterAll(async () => { await db?.$client.end(); await postgres?.cleanup(); });

  async function seed(automatic: boolean, status = "succeeded") {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const sourceRunId = randomUUID(), successorId = randomUUID(), requestId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Retry history fixture", issuePrefix: `Q${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture worker", adapterType: "process", status: "idle",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Saved Retry input", status: "blocked", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId, issueId, status: "failed",
      contextSnapshot: { issueId }, createdAt: new Date("2026-01-01T00:00:00Z"), finishedAt: new Date("2026-01-01T00:01:00Z") });
    await db.insert(agentWakeupRequests).values({ id: requestId, companyId, agentId, source: "on_demand", reason: "task_retry",
      status: "deferred_issue_execution", requestedByActorType: "user", requestedByActorId: "local-board",
      payload: { issueId, taskRetry: { schema: "paperclip.task-retry.v1", generationId: requestId,
        sourceRunId, actorId: "local-board", actorSource: "local_implicit", strategy: "evaluate" } } });
    await db.insert(heartbeatRuns).values({ id: successorId, companyId, agentId, issueId, status,
      contextSnapshot: { issueId, previousRunId: sourceRunId,
        ...(automatic ? { recoveryActionId: randomUUID() } : { taskRetryRequestId: randomUUID() }) },
      createdAt: new Date("2026-01-01T00:02:00Z"), finishedAt: new Date("2026-01-01T00:03:00Z") });
    // Unrelated running work occupies the only execution slot, so no provider process starts.
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", startedAt: new Date() });
    return { companyId, issueId, sourceRunId, successorId, requestId };
  }

  for (const automaticIntent of [false, true]) {
    it(`coalescing preserves ${automaticIntent ? "automatic" : "person-authored"} source attribution`, async () => {
      const f = await seed(false);
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, f.successorId));
      const [old] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, f.requestId));
      if (automaticIntent) await db.update(agentWakeupRequests).set({ payload: {
        ...old.payload,
        taskRetry: { ...(old.payload!.taskRetry as Record<string, unknown>), initiatedBy: "restart_recovery" },
      } }).where(eq(agentWakeupRequests.id, f.requestId));
      const idempotencyKey = randomUUID();
      const result = await requestTaskRetry({ db, ...f, actorId: "local-board",
        actorSource: "local_implicit", observedRunId: f.sourceRunId, idempotencyKey,
        initiatedBy: "restart_recovery" });
      const [joined] = await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.idempotencyKey, `task-retry:${idempotencyKey}`));
      const intent = joined.payload!.taskRetry as Record<string, unknown>;
      expect(result.requestId).toBe(f.requestId);
      expect(intent.initiatedBy).toBe(automaticIntent ? "restart_recovery" : undefined);
    });
  }

  for (const automatic of [false, true]) {
    it(`${automatic ? "automatic recovery" : "deliberate Retry"} completed successor: real PostgreSQL retirement`, async () => {
      const f = await seed(automatic);
      const retired = await db.transaction(async tx => {
        await tx.select().from(issues).where(eq(issues.id, f.issueId)).for("update");
        return retireSupersededTaskRetry(tx as unknown as typeof db, f);
      });
      const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, f.requestId));
      expect(retired).toBe(!automatic);
      expect(wake.status).toBe(automatic ? "deferred_issue_execution" : "skipped");
      expect(wake.error).toBe(automatic ? null : "task_retry_superseded");
      expect(wake.payload?.taskRetry).toMatchObject({ sourceRunId: f.sourceRunId });
    });

    it(`${automatic ? "automatic recovery" : "deliberate Retry"} completed successor: running loopback Retry endpoint`, async () => {
      const f = await seed(automatic);
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.actor = { type: "board", source: "local_implicit" }; next(); });
      // Retry does not read storage; retain the production route's unused fixture boundary.
      const unusedStorage = {} as unknown as Parameters<typeof issueRoutes>[1];
      app.use("/api", issueRoutes(db, unusedStorage));
      app.use(errorHandler);
      const server = app.listen(0, "127.0.0.1");
      const listening = Promise.withResolvers<void>();
      server.once("listening", listening.resolve);
      await listening.promise;
      try {
        const { port } = server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${port}/api/issues/${f.issueId}/retry`, { method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ idempotencyKey: randomUUID(), observedRunId: f.successorId }) });
        const body = await response.json();
        const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, f.requestId));
        expect(response.status).toBe(202);
        expect(body.accepted).toBe(true);
        expect(body.stale).toBe(false);
        expect(wake.error).toBe(automatic ? null : "task_retry_superseded");
        if (automatic) expect(body.requestId).toBe(f.requestId);
        else expect(body.requestId).not.toBe(f.requestId);
      } finally {
        const closed = Promise.withResolvers<void>();
        server.close(() => closed.resolve());
        await closed.promise;
      }
    }, 30_000);
  }
});
