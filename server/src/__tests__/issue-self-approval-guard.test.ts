import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueExecutionDecisions,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";

vi.mock("../services/github-fetch.js", async (original) => ({
  ...await original(),
  ghFetch: vi.fn(async () => { throw new Error("no GitHub in self-approval guard tests"); }),
}));
vi.mock("../services/github-credential.js", async (original) => {
  const actual = await original();
  const credential = { token: "sandbox-token", scope: "company", secretName: "sandbox" };
  return {
    ...(actual as Record<string, unknown>),
    resolveGitHubToken: async () => credential,
    resolveGitHubTokenForRepo: async () => credential,
    resolveGitHubTokenCandidatesForRepo: async () => [credential],
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;
const HEAD = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";
const OTHER_HEAD = "a".repeat(40);

function createApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", issueRoutes(db, {} as never));
  app.use(errorHandler);
  return app;
}

function boardActor(companyId: string, userId = "board-user"): Express.Request["actor"] {
  return {
    type: "board", userId, companyIds: [companyId],
    memberships: [{ companyId, membershipRole: "owner", status: "active" }],
    isInstanceAdmin: true, source: "local_implicit",
  } as Express.Request["actor"];
}

function agentActor(companyId: string, agentId: string, runId: string): Express.Request["actor"] {
  return { type: "agent", agentId, companyId, runId, source: "agent_jwt" } as Express.Request["actor"];
}

describeEmbeddedPostgres("self-approval guard on every approval route (SUP-28683)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-self-approval-guard-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    // The PATCH and comment routes merge their wakes in a fire-and-forget
    // `void (async () => { ... })()` after the response: its read prologue
    // (dependency readiness, terminal-issue cleanup, wake merging) runs
    // before `heartbeat.wakeup` registers anything `drainActiveRunExecutions`
    // can await, so a drain alone can return while that work still holds or
    // waits on table locks, and the TRUNCATE below then deadlocks with it or
    // leaves its later queries writing into truncated tables (unhandled
    // rejection after every test passed). Wait until the drain is empty and
    // no other backend on this database has an active query, twice in a row,
    // before truncating.
    const activeQueries = async () => {
      const rows = await db.execute(sql`SELECT count(*)::int AS active FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND pid <> pg_backend_pid()`);
      return (rows as unknown as Array<{ active: number }>)[0]?.active ?? 0;
    };
    const deadline = Date.now() + 15_000;
    for (;;) {
      await heartbeatService(db).drainActiveRunExecutions();
      if (await activeQueries() === 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await heartbeatService(db).drainActiveRunExecutions();
        if (await activeQueries() === 0) break;
      }
      if (Date.now() > deadline) throw new Error("background route work did not settle before cleanup");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  async function seedPending() {
    const [company] = await db.insert(companies).values({
      name: `Guard ${randomUUID().slice(0, 8)}`, issuePrefix: `G${randomUUID().slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "board-user",
    }).returning();
    await db.insert(companyMemberships).values({
      companyId: company!.id, principalType: "user", principalId: "board-user", status: "active", membershipRole: "owner",
    });
    const mkAgent = async () => (await db.insert(agents).values({
      companyId: company!.id, name: `A${randomUUID().slice(0, 6)}`, role: "engineer",
      adapterType: "process", adapterConfig: {},
      // Isolate the guard assertions from assignment wakes: a wake the route
      // fires after its response would otherwise dispatch a real run whose
      // writes race the next test's seed and the afterEach cleanup.
      runtimeConfig: { heartbeat: { wakeOnDemand: false } }, permissions: {},
    }).returning())[0]!;
    const coder = await mkAgent();
    const reviewer = await mkAgent();
    const mkRun = async (agentId: string) => (await db.insert(heartbeatRuns).values({
      companyId: company!.id, agentId, status: "running", contextSnapshot: {},
    }).returning())[0]!;
    const reviewerRun = await mkRun(reviewer.id);
    const recordedByRun = await mkRun(coder.id);
    const stageId = randomUUID();
    const [issue] = await db.insert(issues).values({
      companyId: company!.id, title: "Guarded delivery", status: "in_review", priority: "medium",
      assigneeAgentId: reviewer.id, responsibleUserId: "board-user", deliveryRequirement: "record_only",
      createdByAgentId: coder.id,
      executionPolicy: {
        mode: "normal",
        stages: [{ id: stageId, type: "review", participants: [{ type: "agent", agentId: reviewer.id }] }],
      },
      executionState: {
        status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewer.id, userId: null },
        returnAssignee: { type: "agent", agentId: coder.id, userId: null },
        deliveryAuthor: null,
        delivery: {
          branch: "G-1-delivery", headSha: HEAD,
          recordedByRunId: recordedByRun.id, recordedAt: new Date().toISOString(),
        },
        completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
      },
    }).returning();
    return { company: company!, coder, reviewer, reviewerRun, issue: issue!, stageId };
  }

  const decisions = (issueId: string) =>
    db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));

  it("PATCH route: reviewer who is the delivery author is refused and records nothing", async () => {
    const company0 = await seedPending();
    await db.update(issues).set({
      executionState: {
        ...(company0.issue.executionState as Record<string, unknown>),
        deliveryAuthor: { type: "agent", agentId: company0.reviewer.id, userId: null },
      },
    }).where(eq(issues.id, company0.issue.id));
    const res = await request(createApp(db, agentActor(company0.company.id, company0.reviewer.id, company0.reviewerRun.id)))
      .patch(`/api/issues/${company0.issue.id}`)
      .send({ status: "done", comment: "kind: review\ndecision: approved\nShip it." });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(/own delivery|another reviewer/i);
    expect(await decisions(company0.issue.id)).toEqual([]);
    const [stored] = await db.select().from(issues).where(eq(issues.id, company0.issue.id));
    expect(stored!.status).toBe("in_review");
  });

  it("PATCH route: the same reviewer approves another agent's delivery (control)", async () => {
    const f = await seedPending();
    await db.update(issues).set({
      executionState: {
        ...(f.issue.executionState as Record<string, unknown>),
        deliveryAuthor: { type: "agent", agentId: f.coder.id, userId: null },
      },
    }).where(eq(issues.id, f.issue.id));
    const res = await request(createApp(db, agentActor(f.company.id, f.reviewer.id, f.reviewerRun.id)))
      .patch(`/api/issues/${f.issue.id}`)
      .send({ status: "done", comment: "kind: review\ndecision: approved\nShip it." });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rows = await decisions(f.issue.id);
    expect(rows.map((r) => r.outcome)).toEqual(["approved"]);
  });

  it.each(["author", "earlier author"] as const)("board-decision route: a verdict by the delivery %s is replaced with a board approval", async (principal) => {
    const prev = process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
    process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "true";
    try {
      const f = await seedPending();
      const roundStartedAt = new Date();
      const state = f.issue.executionState as Record<string, unknown>;
      await db.update(issues).set({
        executionState: {
          ...state,
          pendingSince: roundStartedAt.toISOString(),
          ...(principal === "author"
            ? { deliveryAuthor: { type: "agent", agentId: f.reviewer.id, userId: null } }
            : { deliveredByAgentIds: [f.reviewer.id] }),
        },
      }).where(eq(issues.id, f.issue.id));
      await db.insert(issueExecutionDecisions).values({
        companyId: f.company.id, issueId: f.issue.id, stageId: f.stageId, stageType: "review",
        actorAgentId: f.reviewer.id, actorUserId: null, outcome: "approved", body: "Self approved.",
        deliveredHeadSha: HEAD, reviewRoundStartedAt: roundStartedAt,
      });
      const res = await request(createApp(db, boardActor(f.company.id)))
        .post(`/api/issues/${f.issue.id}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: "Board approves.", displacementReason: "reviewer unavailable" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const rows = await decisions(f.issue.id);
      expect(rows).toHaveLength(2);
      expect(rows.some((r) => r.actorUserId === "board-user" && r.outcome === "approved")).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
      else process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = prev;
    }
  });

  it("comment route: an approval comment by the delivery author records no verdict", async () => {
    const f = await seedPending();
    await db.update(issues).set({
      executionState: {
        ...(f.issue.executionState as Record<string, unknown>),
        deliveryAuthor: { type: "agent", agentId: f.reviewer.id, userId: null },
      },
    }).where(eq(issues.id, f.issue.id));
    const res = await request(createApp(db, agentActor(f.company.id, f.reviewer.id, f.reviewerRun.id)))
      .post(`/api/issues/${f.issue.id}/comments`)
      .send({ body: "kind: review\ndecision: approved\nShip it." });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(500);
    expect(await decisions(f.issue.id)).toEqual([]);
    const [stored] = await db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(stored!.status).not.toBe("done");
  });

  async function seedDoneSelfApproved() {
    const f = await seedPending();
    const state = f.issue.executionState as Record<string, unknown>;
    await db.update(issues).set({
      status: "done",
      executionState: {
        ...state,
        status: "completed", currentStageId: null, currentParticipant: null,
        deliveryAuthor: { type: "agent", agentId: f.reviewer.id, userId: null },
        completedStageIds: [f.stageId], lastDecisionOutcome: "approved",
      },
    }).where(eq(issues.id, f.issue.id));
    await db.insert(issueExecutionDecisions).values({
      companyId: f.company.id, issueId: f.issue.id, stageId: f.stageId, stageType: "review",
      actorAgentId: f.reviewer.id, actorUserId: null, outcome: "approved", body: "Self approved.",
      deliveredHeadSha: HEAD,
    });
    return f;
  }

  it("republish route: no paperclip/approved is published from an already-recorded self verdict", async () => {
    const f = await seedDoneSelfApproved();
    const res = await request(createApp(db, boardActor(f.company.id)))
      .post(`/api/issues/${f.issue.id}/merge-arming/republish`)
      .send({});
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(JSON.stringify(res.body)).toMatch(/self-approval principal|delivery author/i);
  });

  it("board reset keeps only the delivery history, and the deliverer is still refused after re-delivery to review", async () => {
    const f = await seedPending();
    // Keep assignment wakes from racing the board updates for run ownership.
    await db.update(agents).set({
      runtimeConfig: { heartbeat: { wakeOnDemand: false } },
    }).where(eq(agents.companyId, f.company.id));
    await db.update(issues).set({
      executionState: {
        ...(f.issue.executionState as Record<string, unknown>),
        deliveredByAgentIds: [f.reviewer.id],
      },
    }).where(eq(issues.id, f.issue.id));
    const board = createApp(db, boardActor(f.company.id));

    // Board pulls the card out of review: the stored state must collapse to
    // the delivery history alone (the reset shape the background readers
    // treat as empty), with the history itself preserved.
    const reset = await request(board).patch(`/api/issues/${f.issue.id}`).send({ status: "in_progress" });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    const [resetRow] = await db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(resetRow!.executionState).toEqual({ deliveredByAgentIds: [f.reviewer.id] });

    // Board hands the card back to the implementer, then returns it to
    // review; the same reviewer is seated again and the preserved history
    // still refuses their approval.
    const reassign = await request(board).patch(`/api/issues/${f.issue.id}`).send({ assigneeAgentId: f.coder.id });
    expect(reassign.status, JSON.stringify(reassign.body)).toBe(200);
    const back = await request(board).patch(`/api/issues/${f.issue.id}`).send({ status: "in_review" });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    const res = await request(createApp(db, agentActor(f.company.id, f.reviewer.id, f.reviewerRun.id)))
      .patch(`/api/issues/${f.issue.id}`)
      .send({ status: "done", comment: "kind: review\ndecision: approved\nShip it." });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(/own delivery|another reviewer/i);
    expect(await decisions(f.issue.id)).toEqual([]);
  });

  it("approve-head route: an already-recorded self verdict cannot publish a new head approval", async () => {
    const f = await seedDoneSelfApproved();
    await db.update(issues).set({
      executionState: {
        ...((await db.select().from(issues).where(eq(issues.id, f.issue.id)))[0]!.executionState as Record<string, unknown>),
        approvalStatus: { publishedHeadSha: HEAD },
      },
    }).where(eq(issues.id, f.issue.id));
    const res = await request(createApp(db, boardActor(f.company.id)))
      .post(`/api/issues/${f.issue.id}/merge-arming/approve-head`)
      .send({ approvedHeadSha: HEAD, headSha: OTHER_HEAD, reason: "delta reviewed" });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(JSON.stringify(res.body)).toMatch(/self-approval principal|delivery author/i);
  });

});
