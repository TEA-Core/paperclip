import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueDeliveryReceipts,
  issueExecutionDecisions,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";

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
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(issueExecutionDecisions);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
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
      adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {},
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

  it.each([false, true])("PATCH route: the original recorder cannot approve (refreshed: %s)", async (refreshed) => {
    const g = await seedPending();
    const state = g.issue.executionState as Record<string, unknown>;
    const delivery = state.delivery as Record<string, unknown>;
    await db.update(issues).set({
      executionState: {
        ...state,
        deliveryAuthor: { type: "agent", agentId: g.coder.id, userId: null },
        delivery: {
          ...delivery,
          ...(refreshed
            ? { firstRecordedByRunId: g.reviewerRun.id }
            : { recordedByRunId: g.reviewerRun.id }),
        },
      },
    }).where(eq(issues.id, g.issue.id));
    const res = await request(createApp(db, agentActor(g.company.id, g.reviewer.id, g.reviewerRun.id)))
      .patch(`/api/issues/${g.issue.id}`)
      .send({ status: "done", comment: "kind: review\ndecision: approved\nShip it." });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(await decisions(g.issue.id)).toEqual([]);
  });

  it("PATCH route: an uppercase recorded delivery head still identifies the delivery author via its receipt (mutant M12)", async () => {
    const g = await seedPending();
    const state = g.issue.executionState as Record<string, unknown>;
    const delivery = state.delivery as Record<string, unknown>;
    // The delivery was recorded by the coder's run; only the board receipt
    // (stored with the lowercase head) names the reviewer's run as its source.
    await db.update(issues).set({
      executionState: {
        ...state,
        deliveryAuthor: { type: "agent", agentId: g.coder.id, userId: null },
        delivery: { ...delivery, headSha: HEAD.toUpperCase() },
      },
    }).where(eq(issues.id, g.issue.id));
    await db.insert(issueDeliveryReceipts).values({
      companyId: g.company.id, sourceIssueId: g.issue.id, provider: "github",
      owner: "tea-core", repo: "paperclip", pullRequestNumber: 7,
      headSha: HEAD, branchName: "G-1-delivery", sourceRunId: g.reviewerRun.id,
      recoveryReason: "authorized test publication", authorizedByActorType: "user",
      authorizedByActorId: "board-user", idempotencyKey: `guard-${g.issue.id}`, state: "ready",
    });
    const res = await request(createApp(db, agentActor(g.company.id, g.reviewer.id, g.reviewerRun.id)))
      .patch(`/api/issues/${g.issue.id}`)
      .send({ status: "done", comment: "kind: review\ndecision: approved\nShip it." });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(await decisions(g.issue.id)).toEqual([]);
  });

  it("PATCH route: with no recorded delivery head, the record guard does not block the recording run's approval (mutant M22)", async () => {
    const f = await seedPending();
    const state = { ...(f.issue.executionState as Record<string, unknown>) };
    await db.update(issues).set({
      executionState: {
        ...state,
        deliveryAuthor: { type: "agent", agentId: f.coder.id, userId: null },
        delivery: {
          branch: "G-1-delivery", recordedByRunId: f.reviewerRun.id,
          recordedAt: new Date().toISOString(),
        },
      },
    }).where(eq(issues.id, f.issue.id));
    const res = await request(createApp(db, agentActor(f.company.id, f.reviewer.id, f.reviewerRun.id)))
      .patch(`/api/issues/${f.issue.id}`)
      .send({ status: "done", comment: "kind: review\ndecision: approved\nShip it." });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await decisions(f.issue.id)).map((r) => r.outcome)).toEqual(["approved"]);
  });

  it.each(["author", "first recorder"] as const)("board-decision route: a verdict by the delivery %s is replaced with a board approval", async (principal) => {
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
            : { delivery: { ...(state.delivery as Record<string, unknown>), firstRecordedByRunId: f.reviewerRun.id } }),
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
  });

});
