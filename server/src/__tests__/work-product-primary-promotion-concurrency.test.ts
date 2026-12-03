import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, issueWorkProducts, issues, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { workProductService } from "../services/work-products.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

// SUP-25804 release assurance F1: two valid concurrent primary promotions of
// different work products deadlocked (PostgreSQL 40P01) when each transaction
// locked its own target row first and then tried to demote the sibling. The
// service must take the promotion domain's row locks in one deterministic
// order so concurrent promotions serialize. This suite drives the REAL service
// against a private embedded PostgreSQL database over two pool connections and
// fails on any 40P01 rejection.
describeDatabase("work product primary promotion concurrency (SUP-25804 F1)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const issueId = randomUUID();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-work-product-promotion-race-");
    db = createDb(database.connectionString);
    const projectId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Race company", issuePrefix: "SUP" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Race project" });
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Race issue" });
  }, 30_000);

  afterAll(async () => { await database?.cleanup(); });

  const board = { authorType: "user" as const, authorUserId: "board-user", authorAgentId: null };
  const prLink = (suffix: string) => ({
    type: "pull_request",
    provider: "github",
    title: `PR ${suffix}`,
    status: "ready_for_review",
    externalId: `TEA-Core/paperclip#${suffix}`,
    url: `https://github.com/TEA-Core/paperclip/pull/${suffix}`,
    metadata: { repository: "TEA-Core/paperclip", prNumber: Number(suffix) },
  });

  it("fulfills both concurrent primary promotions instead of deadlocking one with 40P01", async () => {
    const svc = workProductService(db);
    // A handful of rounds: each round recreates the two-row promotion domain so
    // the suite cannot pass by luck of a single interleaving.
    for (let round = 0; round < 5; round += 1) {
      const first = await svc.createForIssue(issueId, companyId, { ...prLink(String(100 + round)), ...board, isPrimary: false });
      const second = await svc.createForIssue(issueId, companyId, { ...prLink(String(200 + round)), ...board, isPrimary: false });
      expect(first).not.toBeNull();
      expect(second).not.toBeNull();

      const settled = await Promise.allSettled([
        svc.update(first!.id, { isPrimary: true }, board),
        svc.update(second!.id, { isPrimary: true }, board),
      ]);
      const rejected = settled.filter((result) => result.status === "rejected");
      // Any rejection — above all PostgreSQL 40P01 — fails the round.
      expect(rejected.map((result) => (result as PromiseRejectedResult).reason)).toEqual([]);

      // Exactly one primary survives per (issue, type), whichever promotion won.
      const primaries = await db
        .select({ id: issueWorkProducts.id })
        .from(issueWorkProducts)
        .where(and(
          eq(issueWorkProducts.companyId, companyId),
          eq(issueWorkProducts.issueId, issueId),
          eq(issueWorkProducts.type, "pull_request"),
          eq(issueWorkProducts.isPrimary, true),
        ));
      expect(primaries).toHaveLength(1);
    }
  }, 60_000);

  it("fulfills a concurrent promotion racing a plain metadata update of another row", async () => {
    const svc = workProductService(db);
    const first = await svc.createForIssue(issueId, companyId, { ...prLink("301"), ...board, isPrimary: false });
    const second = await svc.createForIssue(issueId, companyId, { ...prLink("302"), ...board, isPrimary: false });

    const settled = await Promise.allSettled([
      svc.update(first!.id, { isPrimary: true }, board),
      svc.update(second!.id, { title: "Retitled while a sibling is promoted" }, board),
    ]);
    const rejected = settled.filter((result) => result.status === "rejected");
    expect(rejected.map((result) => (result as PromiseRejectedResult).reason)).toEqual([]);
  }, 60_000);
});
