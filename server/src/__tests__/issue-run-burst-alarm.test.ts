import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  ISSUE_RUN_BURST_ALARM_ACTION,
  ISSUE_RUN_BURST_ALARM_THRESHOLD,
  countRecentIssueRuns,
  raiseIssueRunBurstAlarmOnce,
} from "../services/issue-run-burst-alarm.js";
import type * as ActivityLog from "../services/activity-log.js";

// Holds each alarm insert until a second finalization reaches the same point
// (or `waitMs` passes). Without a per-card lock both finalizations reach it
// having read "no alarm yet"; with the lock the second one is still queued
// behind the first and the wait just times out.
const gate = vi.hoisted(() => ({
  waitMs: 0,
  arrivals: 0,
  release: null as null | (() => void),
  released: null as null | Promise<void>,
}));

vi.mock("../services/activity-log.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ActivityLog>();
  return {
    ...actual,
    logActivityInTransaction: async (...args: Parameters<typeof actual.logActivityInTransaction>) => {
      if (gate.waitMs > 0) {
        gate.arrivals += 1;
        if (gate.arrivals >= 2) gate.release?.();
        await Promise.race([gate.released, new Promise((resolve) => setTimeout(resolve, gate.waitMs))]);
      }
      return actual.logActivityInTransaction(...args);
    },
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping issue run burst alarm tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue run burst alarm", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-run-burst-alarm-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    gate.waitMs = 0;
    gate.arrivals = 0;
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCard(runCount: number) {
    const nonce = randomUUID().slice(0, 8);
    const [company] = await db
      .insert(companies)
      .values({ name: `Burst Co ${nonce}`, issuePrefix: `BC${nonce.slice(0, 4).toUpperCase()}` })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({
        companyId: company!.id,
        name: "Worker",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })
      .returning();
    const issueId = randomUUID();
    const recent = new Date(Date.now() - 5 * 60_000);
    const runIds = Array.from({ length: runCount }, () => randomUUID());
    await db.insert(heartbeatRuns).values(
      runIds.map((id) => ({
        id,
        companyId: company!.id,
        agentId: agent!.id,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "succeeded",
        contextSnapshot: { issueId, taskId: issueId },
        startedAt: recent,
        finishedAt: recent,
        createdAt: recent,
        updatedAt: recent,
      })),
    );
    const run = { id: runIds[0]!, companyId: company!.id, agentId: agent!.id };
    return { companyId: company!.id, agentId: agent!.id, issueId, run };
  }

  async function alarmsFor(issueId: string) {
    return db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, ISSUE_RUN_BURST_ALARM_ACTION)));
  }

  it("raises no alarm at the threshold and one past it", async () => {
    const atThreshold = await seedCard(ISSUE_RUN_BURST_ALARM_THRESHOLD);
    expect(await raiseIssueRunBurstAlarmOnce(db, atThreshold.run, atThreshold.issueId)).toBe(false);
    expect(await alarmsFor(atThreshold.issueId)).toHaveLength(0);

    const pastThreshold = await seedCard(ISSUE_RUN_BURST_ALARM_THRESHOLD + 1);
    expect(await raiseIssueRunBurstAlarmOnce(db, pastThreshold.run, pastThreshold.issueId)).toBe(true);
    expect(await raiseIssueRunBurstAlarmOnce(db, pastThreshold.run, pastThreshold.issueId)).toBe(false);
    expect(await alarmsFor(pastThreshold.issueId)).toHaveLength(1);
  });

  it("raises one alarm when two finalizations both read no alarm before either writes", async () => {
    const { run, issueId } = await seedCard(ISSUE_RUN_BURST_ALARM_THRESHOLD + 1);
    gate.waitMs = 1_000;
    gate.released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });

    const results = await Promise.all([
      raiseIssueRunBurstAlarmOnce(db, run, issueId),
      raiseIssueRunBurstAlarmOnce(db, run, issueId),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await alarmsFor(issueId)).toHaveLength(1);
  });

  it("raises one alarm when many finalizations race across the threshold", async () => {
    const { run, issueId } = await seedCard(ISSUE_RUN_BURST_ALARM_THRESHOLD + 1);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => raiseIssueRunBurstAlarmOnce(db, run, issueId)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await alarmsFor(issueId)).toHaveLength(1);
  });

  it("serves the per-card run count from the issueId expression index", async () => {
    const { companyId, issueId } = await seedCard(ISSUE_RUN_BURST_ALARM_THRESHOLD + 1);
    const since = new Date(Date.now() - 60 * 60_000);
    expect(await countRecentIssueRuns(db, { companyId, issueId, since })).toBe(
      ISSUE_RUN_BURST_ALARM_THRESHOLD + 1,
    );
    // The same predicate shape the count uses, planned with sequential scans
    // disabled so a small table cannot hide a predicate the index cannot serve.
    const plan = await db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      const rows = await tx.execute(sql`
        explain select count(*)::int from heartbeat_runs
        where company_id = ${companyId}
          and context_snapshot ->> 'issueId' = ${issueId}
          and created_at >= ${since.toISOString()}
      `);
      return (rows as unknown as Array<Record<string, string>>).map((row) => row["QUERY PLAN"]).join("\n");
    });
    expect(plan).toContain("heartbeat_runs_company_ctx_issue_created_idx");
  });
});
