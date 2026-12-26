import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, approvals, companies, createDb, decisionQueueItems, decisionRetention, inboxDismissals, issueThreadInteractions, issues, type Db,
} from "@paperclipai/db";
import { ATTENTION_SOURCE_KINDS, type AttentionFeed, type AttentionItem, type AttentionSummary } from "@paperclipai/shared";
import {
  ATTENTION_SUMMARY_BOARD_ACTORS, seedAttentionSummaryFixture, seedAttentionSummaryVolume, type AttentionSummaryFixture,
} from "./helpers/attention-summary-fixture.js";
import { meterDatabaseStatements, type MeteredStatement } from "./helpers/database-statement-meter.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { REVIEW_ATTENTION_FIXTURE_USER, seedReviewAttentionFixture, type ReviewAttentionFixture } from "./helpers/review-attention-fixture.js";
import { errorHandler } from "../middleware/index.js";
import { attentionRoutes } from "../routes/attention.js";
import { attentionService, listBlockedAttentionAgentRoster } from "../services/attention.js";
import { issueReadSqlCondition, type AuthorizationActor } from "../services/authorization.js";
import { issueService } from "../services/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres attention summary tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type Counts = Pick<AttentionSummary, "totalCount" | "deskBadgeCount" | "viewCounts" | "countsBySourceKind">;
const VIEWS = ["mine", "unassigned", "company", "archived", "all"] as const;
const counts = (value: Counts): Counts => ({
  totalCount: value.totalCount, deskBadgeCount: value.deskBadgeCount, viewCounts: value.viewCounts,
  countsBySourceKind: value.countsBySourceKind,
});
const taskIdsOf = (items: AttentionItem[]) => [...new Set(items.flatMap((item) =>
  item.relatedIssue ? [item.relatedIssue.id] : item.subject.kind === "issue" ? [item.subject.id] : []))].sort();
// A card that is evidence of another card counts with that card.
const leads = (items: AttentionItem[]) => items.filter((item) => !item.obligationLeadId || item.obligationLeadId === item.id);

/**
 * The numbers the full feed implies, counted from its cards: the cards of the
 * unfiltered feed, and the leading cards of each view.
 */
async function countsFromFeed(db: Db, companyId: string, options: { userId: string; actor: AuthorizationActor }) {
  const service = attentionService(db);
  const everything = { ...options, all: true, allowUnscopedAll: true } as const;
  const feed = await service.list(companyId, everything);
  const viewCounts = { mine: 0, unassigned: 0, company: 0, archived: 0, all: 0 };
  for (const view of VIEWS) viewCounts[view] = leads((await service.list(companyId, { ...everything, view })).items).length;
  const countsBySourceKind = Object.fromEntries(ATTENTION_SOURCE_KINDS.map((kind) => [kind, 0])) as Counts["countsBySourceKind"];
  for (const item of feed.items) countsBySourceKind[item.sourceKind] += 1;
  const counted: Counts = { totalCount: feed.items.length, deskBadgeCount: viewCounts.mine, viewCounts, countsBySourceKind };
  return { feed, counted };
}

describeEmbeddedPostgres("attention summary: the counts of the full feed", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let fixture!: AttentionSummaryFixture;
  const reader = (name: (typeof ATTENTION_SUMMARY_BOARD_ACTORS)[number]) => {
    const actor = fixture.actors[name];
    return { userId: actor.userId!, actor };
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-attention-summary-counts-");
    db = createDb(tempDb.connectionString);
    fixture = await seedAttentionSummaryFixture(db);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("counts what the feed shows without materializing feed state", async () => {
    const owner = reader("board owner");
    const stored = async () => ({
      retention: (await db.select({ id: decisionRetention.id }).from(decisionRetention)
        .where(eq(decisionRetention.companyId, fixture.companyId))).length,
      queueItems: (await db.select({ id: decisionQueueItems.id }).from(decisionQueueItems)
        .where(eq(decisionQueueItems.companyId, fixture.companyId))).length,
    });
    const beforeSummary = await stored();
    const summary = await attentionService(db).summary(fixture.companyId, owner);
    expect(await stored()).toEqual(beforeSummary);
    const { feed, counted } = await countsFromFeed(db, fixture.companyId, owner);
    expect(counts(summary)).toEqual(counted);
    expect(counts(feed)).toEqual(counted);
    const afterFeed = await stored();
    expect(afterFeed.retention).toBeGreaterThanOrEqual(feed.items.length);
    expect(afterFeed.queueItems).toBeGreaterThan(0);

    // The fixture reaches every source, every view and cards that join into one obligation.
    for (const kind of ATTENTION_SOURCE_KINDS) {
      if (kind !== "productivity_review") expect(summary.countsBySourceKind[kind], kind).toBeGreaterThan(0);
    }
    expect(summary.viewCounts.mine).toBeGreaterThan(0);
    expect(summary.viewCounts.unassigned).toBeGreaterThan(0);
    expect(summary.viewCounts.company).toBeGreaterThan(0);
    expect(feed.items.filter((item) => item.obligationLeadId && item.obligationLeadId !== item.id).length).toBeGreaterThan(2);
    expect(summary.viewCounts.all).toBeLessThan(summary.totalCount);
    const cardIds = new Set(feed.items.map((item) => item.subject.id));
    for (const [name, id] of Object.entries(fixture.named)) expect(cardIds.has(id), name).toBe(name !== "forViewer");
    for (const [name, id] of Object.entries(fixture.notCards)) expect(cardIds.has(id), name).toBe(false);
    for (const id of [...Object.values(fixture.cards.unreadablePrivate), ...Object.values(fixture.cards.hidden),
      ...Object.values(fixture.foreign)]) expect(cardIds.has(id)).toBe(false);
  }, 120_000);

  it("gives every board actor the counts and the tasks of their own feed", async () => {
    const totals = new Map<string, number>();
    for (const name of ATTENTION_SUMMARY_BOARD_ACTORS) {
      const options = reader(name);
      const { feed, counted } = await countsFromFeed(db, fixture.companyId, options);
      const summary = await attentionService(db).summary(fixture.companyId, options);
      expect(counts(summary), name).toEqual(counted);
      expect(counts(feed), name).toEqual(counted);
      const index = await attentionService(db).taskIndex(fixture.companyId, options);
      expect(counts(index), name).toEqual(counted);
      expect([...index.taskIds].sort(), name).toEqual(taskIdsOf(feed.items));
      totals.set(name, summary.totalCount);
    }
    // Read access changes the numbers: a reader of every task, an owner, a
    // member without a private task and a user of another company.
    expect(totals.get("instance admin")!).toBeGreaterThan(totals.get("board owner")!);
    expect(totals.get("board owner")!).toBeGreaterThan(totals.get("board member")!);
    expect(totals.get("board operator")!).toBeGreaterThan(totals.get("board member")!);
    expect(totals.get("board viewer")!).toBeGreaterThan(totals.get("board member")!);
    expect(totals.get("local implicit board")).toBe(totals.get("instance admin"));
    expect(totals.get("board without membership")!).toBeLessThanOrEqual(totals.get("board member")!);
  }, 240_000);

  it("leaves out what a person archived or snoozed, and counts a card again when its content changed", async () => {
    const service = attentionService(db);
    for (const name of ["board owner", "board operator"] as const) {
      const options = reader(name);
      const before = await service.summary(fixture.companyId, options);
      const feed = await service.list(fixture.companyId, { ...options, all: true, allowUnscopedAll: true });
      const first = (kind: AttentionItem["sourceKind"], accept: (item: AttentionItem) => boolean = () => true) => {
        const item = feed.items.find((candidate) => candidate.sourceKind === kind && accept(candidate));
        expect(item, `${name}: ${kind}`).toBeTruthy();
        return item!;
      };
      const isLead = (item: AttentionItem) => !item.obligationLeadId || item.obligationLeadId === item.id;
      const changed = first("approval", (item) => isLead(item) && item.subject.id !== fixture.overrideApprovalId);
      const hidden = [
        changed, first("review", isLead), first("blocker_attention", isLead), first("decision"), first("join_request"),
        // Evidence of an obligation: hiding it hides the obligation.
        first("blocker_attention", (item) => !isLead(item)),
      ];
      for (const item of hidden) {
        await service.hideForUser(fixture.companyId, { ...options, sourceKind: item.sourceKind, sourceId: item.subject.id,
          mode: "archive", fingerprint: item.changeFingerprint });
      }
      const snoozed = first("issue_thread_interaction", isLead);
      await service.hideForUser(fixture.companyId, { ...options, sourceKind: snoozed.sourceKind, sourceId: snoozed.subject.id,
        mode: "snooze", until: new Date(Date.now() + 86_400_000).toISOString(), fingerprint: snoozed.changeFingerprint });
      // Dismissals saved before cards had a fingerprint: one after the last
      // activity of its card (still hidden) and one before it (shown again).
      const hiddenLeadIds = new Set(hidden.map((item) => item.obligationLeadId ?? item.id));
      const legacy = feed.items
        .filter((item) => item.sourceKind === "failed_run" && isLead(item) && !hiddenLeadIds.has(item.id)).slice(0, 2);
      expect(legacy).toHaveLength(2);
      await db.insert(inboxDismissals).values([
        { companyId: fixture.companyId, userId: options.userId, itemKey: legacy[0]!.dismissalKey, dismissedAt: new Date() },
        { companyId: fixture.companyId, userId: options.userId, itemKey: legacy[1]!.dismissalKey, dismissedAt: new Date(0) },
        // A snooze that ended, and a dismissal of a card of another company.
        { companyId: fixture.companyId, userId: options.userId, itemKey: first("agent_error_alert").dismissalKey,
          kind: "snooze", dismissedAt: new Date(), snoozedUntil: new Date(Date.now() - 60_000) },
        { companyId: fixture.foreignCompanyId, userId: options.userId, itemKey: first("recovery_action").dismissalKey,
          dismissedAt: new Date() },
      ]);

      const { counted } = await countsFromFeed(db, fixture.companyId, options);
      const hiddenSummary = await service.summary(fixture.companyId, options);
      expect(counts(hiddenSummary), name).toEqual(counted);
      expect(hiddenSummary.viewCounts.archived, name).toBeGreaterThanOrEqual(7);
      expect(hiddenSummary.viewCounts.all, name).toBeLessThanOrEqual(before.viewCounts.all - 7);

      // A new proposal on an archived approval is a new card for the person.
      await db.update(approvals).set({ payload: { title: `A new proposal for ${name}` } }).where(eq(approvals.id, changed.subject.id));
      const returned = await countsFromFeed(db, fixture.companyId, options);
      const returnedSummary = await service.summary(fixture.companyId, options);
      expect(counts(returnedSummary), name).toEqual(returned.counted);
      expect(returnedSummary.viewCounts.archived, name).toBe(hiddenSummary.viewCounts.archived - 1);
      expect(returnedSummary.viewCounts.all, name).toBe(hiddenSummary.viewCounts.all + 1);
    }
    // What one person hid stays in the count of every other person.
    for (const name of ["board admin", "board viewer"] as const) {
      const options = reader(name);
      const { counted } = await countsFromFeed(db, fixture.companyId, options);
      const summary = await service.summary(fixture.companyId, options);
      expect(counts(summary), name).toEqual(counted);
      expect(summary.viewCounts.archived, name).toBe(0);
    }
  }, 240_000);

  it("moves the cards without an owner to the default decision owner of the company", async () => {
    const service = attentionService(db);
    const before = await service.summary(fixture.companyId, reader("board admin"));
    expect(before.viewCounts.unassigned).toBeGreaterThan(0);
    await db.update(companies).set({ defaultDecisionOwnerUserId: fixture.users.admin }).where(eq(companies.id, fixture.companyId));
    try {
      for (const name of ["board admin", "board owner", "board member", "instance admin"] as const) {
        const options = reader(name);
        const { counted } = await countsFromFeed(db, fixture.companyId, options);
        const summary = await service.summary(fixture.companyId, options);
        expect(counts(summary), name).toEqual(counted);
        expect(summary.viewCounts.unassigned, name).toBe(0);
      }
      const after = await service.summary(fixture.companyId, reader("board admin"));
      expect(after.viewCounts.mine).toBeGreaterThanOrEqual(before.viewCounts.mine + before.viewCounts.unassigned);
    } finally {
      await db.update(companies).set({ defaultDecisionOwnerUserId: null }).where(eq(companies.id, fixture.companyId));
    }
  }, 120_000);

  it("reads one company, and returns zeros for a company without cards", async () => {
    const service = attentionService(db);
    const foreign = fixture.actors["board without membership"];
    const foreignOptions = { userId: foreign.userId!, actor: foreign };
    const { feed, counted } = await countsFromFeed(db, fixture.foreignCompanyId, foreignOptions);
    expect(counts(await service.summary(fixture.foreignCompanyId, foreignOptions))).toEqual(counted);
    // The approval, the question, the decision, the failed run, the review
    // and the agent in error of the other company, and nothing of this one.
    expect(new Set(feed.items.map((item) => item.companyId))).toEqual(new Set([fixture.foreignCompanyId]));
    expect(counted.totalCount).toBe(6);

    const empty = await service.summary(fixture.emptyCompanyId, reader("board owner"));
    const emptyFeed = await countsFromFeed(db, fixture.emptyCompanyId, reader("board owner"));
    expect(counts(empty)).toEqual(emptyFeed.counted);
    expect(counts(empty)).toEqual({
      totalCount: 0, deskBadgeCount: 0, viewCounts: { mine: 0, unassigned: 0, company: 0, archived: 0, all: 0 },
      countsBySourceKind: Object.fromEntries(ATTENTION_SOURCE_KINDS.map((kind) => [kind, 0])),
    });
  }, 120_000);

  it("serves the same counts on the route, to board users of the company only", async () => {
    const app = (actor: unknown) => {
      const testApp = express();
      testApp.use((req, _res, next) => {
        (req as unknown as { actor: unknown }).actor = actor;
        next();
      });
      testApp.use("/api", attentionRoutes(db));
      testApp.use(errorHandler);
      return testApp;
    };
    const route = `/api/companies/${fixture.companyId}/attention/summary`;
    for (const name of ["board owner", "board member", "cloud tenant viewer"] as const) {
      const options = reader(name);
      const response = await request(app(options.actor)).get(route).expect(200);
      expect(response.body, name).not.toHaveProperty("items");
      expect(counts(response.body as AttentionSummary), name)
        .toEqual(counts(await attentionService(db).summary(fixture.companyId, options)));
      const page = await request(app(options.actor)).get(`/api/companies/${fixture.companyId}/attention?limit=5`).expect(200);
      expect(counts(response.body as AttentionSummary), name).toEqual(counts(page.body as AttentionFeed));
    }
    await request(app(fixture.actors["board without membership"])).get(route).expect(403);
    await request(app(fixture.actors["agent key"])).get(route).expect(403);
    await request(app(fixture.actors.unauthenticated)).get(route).expect(401);
  }, 120_000);

  it("reads the blocked tasks of the task list, in the order of the task list", async () => {
    const tasks = issueService(db);
    // Blocked tasks that the task list leaves out: a plugin operation and a harness task.
    await db.insert(issues).values([
      { companyId: fixture.companyId, title: "Plugin operation", status: "blocked", originKind: "plugin:example:operation" },
      { companyId: fixture.companyId, title: "Harness task", status: "blocked", harnessKind: "review" },
    ]);
    for (const name of ["board owner", "board member", "instance admin"] as const) {
      const { actor } = reader(name);
      const readCondition = await issueReadSqlCondition(db, actor);
      const listed = await tasks.list(fixture.companyId, { status: "blocked", includeBlockedBy: true, readCondition });
      const roots = await tasks.listBlockerAttentionRoots(fixture.companyId, { status: "blocked", readCondition });
      expect(roots.map((root) => root.id), name).toEqual(listed.map((row) => row.id));
      expect(roots.length, name).toBeGreaterThan(8);
      const attention = await tasks.listBlockerAttention(fixture.companyId, roots);
      for (const row of listed as Array<(typeof listed)[number] & { blockerAttention?: unknown }>) {
        expect(attention.get(row.id), `${name}: ${row.title}`).toEqual(row.blockerAttention);
      }
    }
    const everyBlocked = await db.select({ id: issues.id }).from(issues)
      .where(and(eq(issues.companyId, fixture.companyId), eq(issues.status, "blocked")));
    const readable = await tasks.listBlockerAttentionRoots(fixture.companyId, { status: "blocked", readCondition: sql<boolean>`true` });
    expect(everyBlocked.length - readable.length).toBe(2);
  }, 120_000);
});

describeEmbeddedPostgres("attention summary: what one request reads", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let meter!: ReturnType<typeof meterDatabaseStatements>;
  const companies: Record<string, ReviewAttentionFixture> = {};
  const previousSummaryCacheTtl = process.env.PAPERCLIP_ATTENTION_SUMMARY_CACHE_TTL_MS;

  beforeAll(async () => {
    // These are statement-cost tests, not cache-hit tests. Measure the warm
    // read itself rather than the new summary cache's zero-query hit.
    process.env.PAPERCLIP_ATTENTION_SUMMARY_CACHE_TTL_MS = "0";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-attention-summary-cost-");
    db = createDb(tempDb.connectionString);
    meter = meterDatabaseStatements(db, tempDb.connectionString);
    // Two sizes on the two sides of the batch size of the related-row reads
    // (500), and three small companies that differ in one property each.
    companies.small = await seedReviewAttentionFixture(db, { tasks: 2_000, agents: 24, prefix: "SML", descriptionBytes: 200 });
    companies.large = await seedReviewAttentionFixture(db, { tasks: 6_000, agents: 24, prefix: "LRG", descriptionBytes: 200 });
    companies.plain = await seedReviewAttentionFixture(db, { tasks: 600, agents: 24, prefix: "PLN", descriptionBytes: 200 });
    companies.longText = await seedReviewAttentionFixture(db, { tasks: 600, agents: 24, prefix: "TXT", descriptionBytes: 20_000 });
    companies.budgets = await seedReviewAttentionFixture(db, { tasks: 600, agents: 24, prefix: "BDG", descriptionBytes: 200 });
    for (const name of ["plain", "longText"]) await seedAttentionSummaryVolume(db, companies[name]!, { budgetPolicies: 0 });
    await seedAttentionSummaryVolume(db, companies.budgets!, { budgetPolicies: 20 });
    await db.$client.unsafe("analyze");
  }, 240_000);

  afterAll(async () => {
    if (previousSummaryCacheTtl === undefined) delete process.env.PAPERCLIP_ATTENTION_SUMMARY_CACHE_TTL_MS;
    else process.env.PAPERCLIP_ATTENTION_SUMMARY_CACHE_TTL_MS = previousSummaryCacheTtl;
    meter?.uninstall();
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  const actorOf = (company: ReviewAttentionFixture): AuthorizationActor => ({
    type: "board", source: "session", userId: company.userId, companyIds: [company.companyId], isInstanceAdmin: false,
  });
  async function metered<Result>(read: () => Promise<Result>) {
    const before = meter.read();
    const result = await read();
    const after = meter.read();
    return {
      result, statements: after.statements - before.statements, transactions: after.transactions - before.transactions,
      rows: after.rows - before.rows, bytes: after.bytesReceived - before.bytesReceived,
    };
  }
  /** Measure a warm summary read without relying on feed materialization. */
  async function summaryCost(company: ReviewAttentionFixture) {
    const options = { userId: company.userId, actor: actorOf(company) };
    await attentionService(db).summary(company.companyId, options);
    return metered(() => attentionService(db).summary(company.companyId, options));
  }
  /** What the two classifications that a count depends on read for the same tasks. */
  async function classificationCost(company: ReviewAttentionFixture) {
    const rowsOf = (status: string) => db.select().from(issues)
      .where(and(eq(issues.companyId, company.companyId), eq(issues.status, status)));
    const [blocked, reviews] = [await rowsOf("blocked"), await rowsOf("in_review")];
    const blocker = await metered(() => issueService(db).listBlockerAttention(company.companyId, blocked));
    // The summary lane already has the review rows. Counting a second
    // 500-row fetch here would subtract a batch the summary never issued.
    const reviewIssues = reviews.map(row => ({ ...row, conversationState: null, externalConversationState: null }));
    const review = await metered(() => issueService(db).listReviewAttention(company.companyId, reviews, db, {
      preloaded: { reviewIssues },
    }));
    return { statements: blocker.statements + review.statements, rows: blocker.rows + review.rows };
  }

  it("pins the blocker-attention root read to one statement, its monitor projection, and an index plan", async () => {
    const company = companies.plain!;
    const projectedRoot = (await db.select({
      id: issues.id,
      monitorNextCheckAt: issues.monitorNextCheckAt,
      monitorAttemptCount: issues.monitorAttemptCount,
      executionPolicy: issues.executionPolicy,
    }).from(issues).where(and(eq(issues.companyId, company.companyId), eq(issues.status, "blocked"))).limit(1))[0]!;
    const projectedId = projectedRoot.id;
    const projectedMonitorAt = new Date("2027-01-02T03:04:05.000Z");
    const projectedPolicy = { monitor: { nextCheckAt: projectedMonitorAt.toISOString(), maxAttempts: 7 } };
    await db.update(issues).set({
      monitorNextCheckAt: projectedMonitorAt,
      monitorAttemptCount: 3,
      executionPolicy: projectedPolicy,
    }).where(eq(issues.id, projectedId));
    await db.$client.unsafe("ANALYZE issues");
    meter.startLog();
    const roots = await issueService(db).listBlockerAttentionRoots(company.companyId, {
      status: "blocked", readCondition: sql<boolean>`true`,
    });
    const recorded = meter.stopLog();
    await db.update(issues).set({
      monitorNextCheckAt: projectedRoot.monitorNextCheckAt,
      monitorAttemptCount: projectedRoot.monitorAttemptCount,
      executionPolicy: projectedRoot.executionPolicy,
    }).where(eq(issues.id, projectedId));
    // Exact operation count for the new root read: one set-based statement,
    // however many blocked tasks the company holds.
    expect(roots.length).toBeGreaterThan(0);
    expect(recorded).toHaveLength(1);
    expect(roots.find((root) => root.id === projectedId)).toMatchObject({
      monitorNextCheckAt: projectedMonitorAt,
      monitorAttemptCount: 3,
      executionPolicy: projectedPolicy,
    });

    const rootSql = recorded[0]!.sql;
    const plan = await db.$client.begin(async (tx) => {
      await tx.unsafe(`PREPARE attention_roots_pin AS ${rootSql}`);
      const explained = await tx.unsafe(
        `EXPLAIN (FORMAT JSON) EXECUTE attention_roots_pin('${company.companyId}'::uuid, 'chat', 'channel', 'blocked', 'plugin:paperclipai.content-machine:case', 'plugin:paperclipai.content-machine:evaluation', 'plugin:paperclipai.content-machine:source-sync')`,
      );
      await tx.unsafe("DEALLOCATE attention_roots_pin");
      return explained;
    });
    // Plan pin: the root read must reach the company issues through an
    // index, never a sequential scan of the issues table.
    const planNodes: Array<Record<string, unknown>> = [];
    const collect = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      planNodes.push(record);
      for (const value of Object.values(record)) {
        if (Array.isArray(value)) value.forEach(collect);
        else collect(value);
      }
    };
    collect((plan as unknown as Array<{ "QUERY PLAN": unknown }>)[0]?.["QUERY PLAN"]);
    const rootIndexNames = [...new Set(planNodes.map((node) => node["Index Name"]).filter(Boolean))];
    expect(rootIndexNames).toContain("issues_company_status_idx");
    expect(planNodes.some((node) => node["Relation Name"] === "issues" && node["Node Type"] === "Seq Scan")).toBe(false);
  }, 120_000);

  it("pins the exact statement counts of the public list and the summary", async () => {
    const company = companies.plain!;
    const options = { userId: company.userId, actor: actorOf(company) };
    // The fork keeps summary reads free of queue writes. Warm the list once
    // to materialize seeded queue items before pinning steady-state reads.
    await attentionService(db).summary(company.companyId, options);
    await attentionService(db).list(company.companyId, options);
    const list = await metered(() => attentionService(db).list(company.companyId, options));
    const summary = await metered(() => attentionService(db).summary(company.companyId, options));
    // The merged set-based queue/enrichment plan uses 47 list and 32 summary
    // statements. The large-history buffer test pins work performed, not just
    // statement count, after restoring reached-only blocker evaluation.
    expect(list.statements).toBe(47);
    expect(summary.statements).toBe(32);

    meter.startLog();
    const roster = await listBlockedAttentionAgentRoster(db, company.companyId);
    const rosterStatements = meter.stopLog();
    expect(rosterStatements).toHaveLength(1);
    expect(roster.length).toBeGreaterThan(0);
    expect(roster.every((agent) => agent.companyId === company.companyId)).toBe(true);
    const expectedRoster = await db.select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      role: agents.role,
      reportsTo: agents.reportsTo,
      status: agents.status,
    }).from(agents).where(eq(agents.companyId, company.companyId));
    expect(roster.sort((left, right) => left.id.localeCompare(right.id)))
      .toEqual(expectedRoster.sort((left, right) => left.id.localeCompare(right.id)));
    const rosterSql = rosterStatements[0]!.sql;
    // Prove the plan on a populated agents table inside a transaction that
    // rolls back, so the shared fixture keeps its size for the other pins.
    let rosterPlan: unknown;
    await db.$client.begin(async (tx) => {
      await tx.unsafe(`
        insert into agents (id, company_id, name, role, status, adapter_type, adapter_config, runtime_config, permissions, created_at, updated_at)
        select gen_random_uuid(), company_id, name || '-' || g, role, status, adapter_type, adapter_config, runtime_config, permissions, now(), now()
        from agents, generate_series(1, 2000) as g
        where company_id <> '${company.companyId}'::uuid
        limit 2000`);
      await tx.unsafe("ANALYZE agents");
      await tx.unsafe(`PREPARE attention_roster_pin AS ${rosterSql}`);
      rosterPlan = await tx.unsafe(`EXPLAIN (FORMAT JSON) EXECUTE attention_roster_pin('${company.companyId}'::uuid)`);
      await tx.unsafe("DEALLOCATE attention_roster_pin");
      throw new Error("rollback roster plan fixture");
    }).catch((error: unknown) => {
      if (!(error instanceof Error) || error.message !== "rollback roster plan fixture") throw error;
    });
    expect(rosterPlan, "roster plan captured before rollback").toBeTruthy();
    const rosterNodes: Array<Record<string, unknown>> = [];
    const collectRoster = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      rosterNodes.push(record);
      for (const value of Object.values(record)) {
        if (Array.isArray(value)) value.forEach(collectRoster);
        else collectRoster(value);
      }
    };
    collectRoster((rosterPlan as unknown as Array<{ "QUERY PLAN": unknown }>)[0]?.["QUERY PLAN"]);
    expect(rosterNodes.map((node) => node["Index Name"])).toContain("agents_company_id_uq");
    expect(rosterNodes.some((node) => node["Relation Name"] === "agents" && node["Node Type"] === "Seq Scan")).toBe(false);
  }, 120_000);

  it("loads the company roster once when interaction and monitor consumers both need it", async () => {
    const companyId = randomUUID();
    await db.$client.unsafe(
      "insert into companies (id, name, issue_prefix, require_board_approval_for_new_agents) values ($1, $2, $3, false)",
      [companyId, "RST roster reuse", "RST"],
    );
    const workerId = randomUUID();
    const reviewerId = randomUUID();
    await db.insert(agents).values([
      { id: workerId, companyId, name: "RST Worker", role: "engineer", status: "idle", adapterType: "process" },
      { id: reviewerId, companyId, name: "RST Reviewer", role: "qa", status: "paused", adapterType: "process" },
    ]);
    const chatId = randomUUID();
    await db.insert(issues).values({
      id: chatId, companyId, title: "Chat with worker", status: "in_progress", priority: "medium",
      assigneeAgentId: workerId,
    });
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId, companyId, issueId: chatId, kind: "ask_user_questions", status: "pending",
      title: "Choose the screen", createdByAgentId: workerId, addresseeAgentId: reviewerId,
      payload: { version: 1, questions: [{ id: "screen", prompt: "Which screen?", options: [], selectionMode: "single", required: true, allowOther: true }] },
    });

    const userId = REVIEW_ATTENTION_FIXTURE_USER;
    const actor: AuthorizationActor = { type: "board", source: "session", userId, companyIds: [companyId], isInstanceAdmin: false };
    const service = attentionService(db);
    const compactRoster = /^select "id", "company_id", "name", "role", "reports_to", "status" from "agents" where /;
    const read = async () => {
      let feed: AttentionFeed;
      let statements: MeteredStatement[];
      meter.startLog();
      try {
        feed = await service.list(companyId, { userId, actor });
      } finally {
        statements = meter.stopLog();
      }
      return { feed, rosterReads: statements.filter((statement) => compactRoster.test(statement.sql)) };
    };
    const onlyInteraction = await read();
    expect(onlyInteraction.feed.items.some((item) => item.dedupKey === `interaction:${interactionId}`)).toBe(true);
    expect(onlyInteraction.rosterReads, "interaction only").toHaveLength(1);

    const nextCheckAt = new Date(Date.now() + 60 * 60 * 1000);
    const transitionAt = new Date("2026-07-23T18:30:00.000Z");
    const blockedId = randomUUID();
    await db.insert(issues).values({
      id: blockedId, companyId, title: "Monitor-armed parked card", status: "blocked", priority: "medium",
      assigneeAgentId: workerId,
      unblockDescriptor: { owner: "board", action: "Approve the exception" },
      blockedTransitionAt: transitionAt,
      monitorNextCheckAt: nextCheckAt,
      executionPolicy: { monitor: { nextCheckAt: nextCheckAt.toISOString() } },
    });

    const both = await read();
    expect(both.feed.items.some((item) => item.dedupKey === `interaction:${interactionId}`)).toBe(true);
    expect(both.feed.items.some((item) => item.dedupKey === `blocked-owner:${blockedId}:${transitionAt.toISOString()}`)).toBe(false);
    expect(both.rosterReads, "interaction and monitor").toHaveLength(1);
  }, 120_000);

  it("keeps the feed statement count constant across card counts and a five-deep manager chain", async () => {
    const counts: number[] = [];
    for (const [index, cards] of [1, 10, 100].entries()) {
      const prefix = `CF${index}`;
      const companyId = randomUUID();
      await db.$client.unsafe(
        "insert into companies (id, name, issue_prefix, require_board_approval_for_new_agents) values ($1, $2, $3, false)",
        [companyId, `${prefix} cold feed`, prefix],
      );
      // A five-deep reporting chain; the deepest agent owns the parked cards.
      let parentId: string | null = null;
      let deepestId = "";
      for (let depth = 0; depth < 6; depth += 1) {
        deepestId = randomUUID();
        await db.insert(agents).values({
          id: deepestId, companyId, name: `${prefix} agent ${depth}`, role: "engineer", status: "idle",
          reportsTo: parentId, adapterType: "process",
        });
        parentId = deepestId;
      }
      for (let card = 0; card < cards; card += 1) {
        await db.insert(issues).values({
          companyId, title: `${prefix} parked card ${card}`, status: "blocked", priority: "medium",
          assigneeAgentId: deepestId,
          unblockDescriptor: { owner: "board", action: "Approve the exception" },
          blockedTransitionAt: new Date("2026-07-23T18:30:00.000Z"),
        });
      }
      const options = { userId: REVIEW_ATTENTION_FIXTURE_USER, actor: actorOf({ companyId, userId: REVIEW_ATTENTION_FIXTURE_USER } as ReviewAttentionFixture) };
      // Measured cold: the first feed build this company ever sees, through
      // a fresh database client and meter, retention and queue writes
      // included.
      const coldDb = createDb(tempDb!.connectionString);
      const coldMeter = meterDatabaseStatements(coldDb, tempDb!.connectionString);
      const coldBefore = coldMeter.read();
      await attentionService(coldDb).list(companyId, options);
      counts.push(coldMeter.read().statements - coldBefore.statements);
      await coldDb.$client.end({ timeout: 1 });
    }
    // Cold-feed bound: one roster load and set-based reads make the build
    // constant in the number of parked cards and in chain depth.
    expect(counts[1]).toBe(counts[0]);
    expect(counts[2]).toBe(counts[0]);
  }, 120_000);

  it("issues a fixed number of statements of its own, whatever the number of cards", async () => {
    const [small, large] = [await summaryCost(companies.small!), await summaryCost(companies.large!)];
    const [smallClassification, largeClassification] = [
      await classificationCost(companies.small!), await classificationCost(companies.large!),
    ];
    expect(large.result.totalCount).toBeGreaterThan(small.result.totalCount * 2.5);
    // Only monitor-armed seat-parked cards drop out of this total; cards
    // parked behind live blockers without a monitor stay visible.
    expect(large.result.countsBySourceKind.blocker_attention).toBeGreaterThan(100);
    expect(large.result.countsBySourceKind.review).toBeGreaterThan(250);
    // The classifications read their related rows in batches, so their
    // statements grow with the tasks. Nothing else in the request does.
    expect(largeClassification.statements).toBeGreaterThan(smallClassification.statements);
    const ownStatements = { small: small.statements - smallClassification.statements, large: large.statements - largeClassification.statements };
    // Larger batches may share more work, but must never add statements as
    // card count grows. The cold-feed test separately requires exact constancy.
    expect(ownStatements.large).toBeLessThanOrEqual(ownStatements.small);
    // Rows: each blocked task and each review one time, each card's task for
    // its audience, its retention state, and the rows of the classifications.
    const ownRows = large.rows - largeClassification.rows;
    expect(ownRows).toBeLessThanOrEqual(companies.large!.counts.blocked + companies.large!.counts.reviews + 4 * large.result.totalCount);
  }, 240_000);

  it("reads no task description", async () => {
    const [plain, longText] = [await summaryCost(companies.plain!), await summaryCost(companies.longText!)];
    expect(counts(longText.result)).toEqual(counts(plain.result));
    expect(longText.statements).toBe(plain.statements);
    expect(longText.rows).toBe(plain.rows);
    // 600 tasks with 20,000 bytes of description each against 200 bytes each.
    expect(longText.bytes).toBeLessThan(plain.bytes * 1.05);
  }, 120_000);

  it("does not sum the spend of the budget policies", async () => {
    const [plain, budgets] = [await summaryCost(companies.plain!), await summaryCost(companies.budgets!)];
    expect(counts(budgets.result)).toEqual(counts(plain.result));
    expect(budgets.statements).toBe(plain.statements);
    // Even when enough cards exist to seed a queue, only the feed writes it.
    expect(budgets.result.countsBySourceKind.issue_thread_interaction).toBeGreaterThanOrEqual(30);
    const seeded = await db.select({ id: decisionQueueItems.id }).from(decisionQueueItems)
      .where(eq(decisionQueueItems.companyId, companies.budgets!.companyId));
    expect(seeded).toEqual([]);
    await attentionService(db).list(companies.budgets!.companyId, {
      all: true, allowUnscopedAll: true, userId: companies.budgets!.userId, actor: actorOf(companies.budgets!),
    });
    const afterFeed = await db.select({ id: decisionQueueItems.id }).from(decisionQueueItems)
      .where(eq(decisionQueueItems.companyId, companies.budgets!.companyId));
    expect(afterFeed.length).toBeGreaterThanOrEqual(30);
  }, 120_000);
});
