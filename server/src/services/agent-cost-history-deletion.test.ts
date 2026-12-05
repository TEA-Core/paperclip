import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, companies, costEvents, createDb, financeEvents, heartbeatRuns } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { createAgentLifecycle } from "./agent-lifecycle.js";

// Fork contract: purge tombstones the agent (row kept with `status: "deleted"`)
// and keeps its runs and every accounting row, so cost/finance history that
// references the agent never blocks the purge (upstream refuses it with
// `agent_cost_history_retained` because its purge hard-deletes the runs).
describe("agent purge with retained cost history", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("agent-cost-deletion-");
    db = createDb(temporary.connectionString);
  });
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Cost deletion", issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Billed worker", status: "terminated", lifecycleState: "terminated" });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded" }).returning();
    return { companyId, agentId, run: run! };
  }
  const cost = (companyId: string, values: Partial<typeof costEvents.$inferInsert>) => db.insert(costEvents).values({
    companyId, usageKind: "decision", provider: "anthropic", model: "claude", costCents: 1, occurredAt: new Date(), ...values,
  }).returning();

  async function expectTombstonedWithRuns(f: Awaited<ReturnType<typeof fixture>>) {
    expect(await createAgentLifecycle(db).purgeAgent(f.agentId)).toMatchObject({ id: f.agentId, status: "deleted" });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id))).toHaveLength(1);
    expect(await db.select().from(agents).where(eq(agents.id, f.agentId))).toMatchObject([{
      status: "deleted", name: "Deleted agent", lifecycleState: "terminated", metadata: { tombstone: true },
    }]);
  }

  it("tombstones and keeps a cost event that references one of the agent's runs", async () => {
    const f = await fixture();
    const [event] = await cost(f.companyId, { heartbeatRunId: f.run.id });
    await expectTombstonedWithRuns(f);
    expect(await db.select().from(costEvents).where(eq(costEvents.id, event!.id))).toEqual([event]);
  });

  it("tombstones and keeps a cost event attributed to the agent", async () => {
    const f = await fixture();
    const [event] = await cost(f.companyId, { usageKind: "agent", agentId: f.agentId });
    await expectTombstonedWithRuns(f);
    expect(await db.select().from(costEvents).where(eq(costEvents.id, event!.id))).toEqual([event]);
  });

  it("tombstones and keeps a finance event that references one of the agent's runs", async () => {
    const f = await fixture();
    const [event] = await db.insert(financeEvents).values({ companyId: f.companyId, heartbeatRunId: f.run.id,
      eventKind: "usage", biller: "anthropic", amountCents: 1, occurredAt: new Date() }).returning();
    await expectTombstonedWithRuns(f);
    expect(await db.select().from(financeEvents).where(eq(financeEvents.id, event!.id))).toEqual([event]);
  });

  it("tombstones an agent whose runs have no cost history and keeps the runs", async () => {
    const f = await fixture();
    await expectTombstonedWithRuns(f);
  });
});
