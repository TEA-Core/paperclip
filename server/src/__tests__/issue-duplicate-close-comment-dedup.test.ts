import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, sql, eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  activityLog,
  agents,
  closeRegisteredClients,
  companies,
  companyMemberships,
  createDb,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

const externalTestDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const embeddedPostgresSupport = externalTestDatabaseUrl
  ? { supported: true }
  : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres duplicate close-comment dedup tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

/**
 * SUP-17808 (exec-CTO ruling Q2, approved by support-CR 2026-09-28T03:54:48Z):
 * a done-close `PATCH /issues/:id` against an already-terminal issue used to append a
 * second, byte-identical close comment — the status transition and the
 * `issue_execution_decisions` row were already idempotent, only the inline comment was
 * not. That asymmetry is the whole defect.
 *
 * The ruled predicate (do not widen): suppress the comment only when BOTH hold —
 *   1. the issue is already terminal (done/cancelled) at PATCH time, AND
 *   2. the incoming body is byte-identical to the most recent agent comment on the
 *      thread.
 * Everything else appends. The response must explicitly distinguish deduplicated from
 * appended, and suppression must be atomic under concurrent identical PATCHes.
 */
describeEmbeddedPostgres("duplicate close-comment dedup on terminal issues (SUP-17808)", () => {
  let db!: Db;
  let tempDb: Awaited<
    ReturnType<typeof startEmbeddedPostgresTestDatabase>
  > | null = null;
  let app!: express.Express;
  let currentActor!: Express.Request["actor"];
  let previousSchedulingSuppression: string | undefined;

  beforeAll(async () => {
    previousSchedulingSuppression =
      process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = "true";
    if (externalTestDatabaseUrl) {
      db = createDb(externalTestDatabaseUrl);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase(
        "paperclip-dup-close-dedup-",
      );
      db = createDb(tempDb.connectionString);
    }
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS pg_trgm"));
    app = createApp();
  }, 60_000);

  afterAll(async () => {
    // A terminal PATCH expires pending thread interactions after the response is
    // sent, so that query can still be in flight when the embedded database goes
    // away — surfacing as a CONNECTION_ENDED unhandled rejection. Drain first.
    if (db) await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    if (externalTestDatabaseUrl) {
      await closeRegisteredClients(externalTestDatabaseUrl);
    }
    await tempDb?.cleanup();
    if (previousSchedulingSuppression === undefined) {
      delete process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    } else {
      process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS =
        previousSchedulingSuppression;
    }
  });

  function createApp() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = currentActor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return app;
  }

  function boardActor(companyId: string): Express.Request["actor"] {
    return {
      type: "board",
      userId: "board-user-1",
      companyIds: [companyId],
      memberships: [
        { companyId, membershipRole: "owner", status: "active" },
      ],
      source: "cloud_tenant",
      isInstanceAdmin: false,
    } as unknown as Express.Request["actor"];
  }

  async function seedIssue(prefix: string, status: string) {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();
    const identifier = `${prefix}-1`;
    await db.insert(companies).values({
      id: companyId,
      name: `${prefix} Co`,
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "board-user-1",
      status: "active",
      membershipRole: "owner",
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Closer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier,
      title: "Duplicate close dedup",
      status,
      priority: "medium",
    });
    return { companyId, issueId, agentId, identifier };
  }

  async function seedAgentCloseComment(
    companyId: string,
    issueId: string,
    agentId: string,
    body: string,
  ) {
    const [row] = await db
      .insert(issueComments)
      .values({
        companyId,
        issueId,
        authorAgentId: agentId,
        authorType: "agent",
        body,
      })
      .returning();
    return row;
  }

  async function commentRowsFor(issueId: string) {
    return db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
  }

  async function statusOf(issueId: string) {
    const rows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    return rows[0]?.status;
  }

  it("already-done close + byte-identical comment => 409 without a duplicate caller comment", async () => {
    const { companyId, issueId, agentId, identifier } = await seedIssue(
      "SUP17808A",
      "done",
    );
    const target = await seedAgentCloseComment(
      companyId,
      issueId,
      agentId,
      "Closed at Tier 1 (landed): SUP-17808 dedup literal.",
    );
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Closed at Tier 1 (landed): SUP-17808 dedup literal.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("done_transition_already_done");
    const rows = await commentRowsFor(issueId);
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.id === target.id)).toHaveLength(1);
    const refusal = rows.find((row) => row.id !== target.id);
    expect(refusal?.authorType).toBe("system");
    expect(refusal?.body).toContain("done_transition_already_done");
    expect(refusal?.body).toContain("Reopen the issue before closing it again");
    expect((await statusOf(issueId))).toBe("done");
  });

  it("already-done close + non-identical body => 409 without appending the caller comment", async () => {
    const { companyId, issueId, agentId, identifier } = await seedIssue(
      "SUP17808B",
      "done",
    );
    await seedAgentCloseComment(companyId, issueId, agentId, "CLOSE-LITERAL-ONE");
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "A genuinely different second opinion on the close.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("done_transition_already_done");
    const rows = await commentRowsFor(issueId);
    expect(rows).toHaveLength(2);
    expect(
      rows.some((row) => row.body === "A genuinely different second opinion on the close."),
    ).toBe(false);
    expect(rows.some((row) => row.body.includes("done_transition_already_done"))).toBe(true);
  });

  it("non-terminal issue + byte-identical body => comment appends, response says not deduped", async () => {
    const { companyId, issueId, agentId, identifier } = await seedIssue(
      "SUP17808C",
      "todo",
    );
    await seedAgentCloseComment(companyId, issueId, agentId, "CLOSE-LITERAL-ONE");
    currentActor = boardActor(companyId);

    // No status change: a plain comment on a non-terminal card. The dedup must
    // key on "already terminal" AND byte-identity, not identity alone.
    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ comment: "CLOSE-LITERAL-ONE" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.commentDeduplicated).toBe(false);
    expect(res.body.deduplicatedFromCommentId).toBeNull();
    expect(res.body.comment).not.toBeNull();

    const rows = await commentRowsFor(issueId);
    expect(rows).toHaveLength(2);
  });

  it("implicit reopen + byte-identical body => comment appends instead of deduping", async () => {
    const { companyId, issueId, agentId, identifier } = await seedIssue(
      "SUP17808G",
      "done",
    );
    await db
      .update(issues)
      .set({ assigneeAgentId: agentId })
      .where(eq(issues.id, issueId));
    await seedAgentCloseComment(companyId, issueId, agentId, "FOLLOW-UP-LITERAL");
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ comment: "FOLLOW-UP-LITERAL" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe("todo");
    expect(res.body.commentDeduplicated).toBe(false);
    expect(res.body.comment).not.toBeNull();
    expect(await commentRowsFor(issueId)).toHaveLength(2);
  });

  it("cancelled terminal issue + byte-identical body => deduped too (terminal includes cancelled)", async () => {
    const { companyId, issueId, agentId, identifier } = await seedIssue(
      "SUP17808D",
      "cancelled",
    );
    const target = await seedAgentCloseComment(
      companyId,
      issueId,
      agentId,
      "CLOSE-LITERAL-CANCEL",
    );
    currentActor = boardActor(companyId);

    // Comment-only PATCH so the done-guard (which keys on resolving to `done`) is
    // not involved; the predicate still sees the card as terminal.
    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ comment: "CLOSE-LITERAL-CANCEL" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.commentDeduplicated).toBe(true);
    expect(res.body.deduplicatedFromCommentId).toBe(target.id);
    expect(res.body.comment).toBeNull();
    const rows = await commentRowsFor(issueId);
    expect(rows).toHaveLength(1);
  });

  async function waitingLocks() {
    const [row] = await db.execute<{ waiting: number }>(
      sql`select count(*)::int as waiting from pg_locks where not granted`,
    );
    return row?.waiting ?? 0;
  }

  it("two simultaneous done-close PATCHes refuse with one thread record and no duplicated caller comment", async () => {
    const { companyId, issueId, agentId, identifier } = await seedIssue(
      "SUP17808E",
      "done",
    );
    const target = await seedAgentCloseComment(
      companyId,
      issueId,
      agentId,
      "Closed at Tier 1 (landed): SUP-15882 twin literal.",
    );
    currentActor = boardActor(companyId);

    // Hold comment inserts until both refusals are in flight, so each one has
    // read the thread before either record could land.
    let releaseInserts!: () => void;
    const insertsReleased = new Promise<void>((resolve) => {
      releaseInserts = resolve;
    });
    let insertsHeld!: () => void;
    const holding = new Promise<void>((resolve) => {
      insertsHeld = resolve;
    });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`lock table issue_comments in share mode`);
      insertsHeld();
      await insertsReleased;
    });
    await holding;
    const pending = Promise.all(
      [0, 1].map(() =>
        request(app)
          .patch(`/api/issues/${identifier}`)
          .send({
            status: "done",
            comment: "Closed at Tier 1 (landed): SUP-15882 twin literal.",
          })
          .then((res) => res),
      ),
    );
    try {
      await vi.waitFor(async () => {
        if ((await waitingLocks()) < 2) throw new Error("both refusals are not yet waiting");
      }, { timeout: 20_000, interval: 25 });
    } finally {
      releaseInserts();
      await holder;
    }
    const [first, second] = await pending;

    expect(first.status, JSON.stringify(first.body)).toBe(409);
    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect(first.body.code).toBe("done_transition_already_done");
    expect(second.body.code).toBe("done_transition_already_done");

    // A retry of the same refused close adds an activity row, not a comment.
    const third = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done" });
    expect(third.status, JSON.stringify(third.body)).toBe(409);

    const rows = await commentRowsFor(issueId);
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.id === target.id)).toHaveLength(1);
    expect(rows.filter((row) => row.body.includes("done_transition_already_done"))).toHaveLength(1);
    const refusals = await db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.done_transition_refused")));
    expect(refusals).toHaveLength(3);
    expect(await statusOf(issueId)).toBe("done");
  });

  it("a repeated done transition is refused without changing terminal state", async () => {
    const { companyId, issueId, agentId, identifier } = await seedIssue(
      "SUP17808F",
      "done",
    );
    const target = await seedAgentCloseComment(
      companyId,
      issueId,
      agentId,
      "Closed at Tier 1 (landed): idempotent close literal.",
    );
    currentActor = boardActor(companyId);

    expect(await statusOf(issueId)).toBe("done");
    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Closed at Tier 1 (landed): idempotent close literal.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("done_transition_already_done");
    expect(await statusOf(issueId)).toBe("done");
    const rows = await commentRowsFor(issueId);
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.id === target.id)).toHaveLength(1);
    expect(rows.some((row) => row.body.includes("done_transition_already_done"))).toBe(true);
  });
});
