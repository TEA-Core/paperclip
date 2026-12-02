import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueExecutionDecisions,
  executionWorkspaces,
  issues,
  pluginManagedResources,
  plugins,
  projects,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import type { StorageService } from "../storage/types.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres Wiki handoff board-decision route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

const HANDOFF_TITLE = "[PPC ER] Weekly Report — handoff to Wiki Maintainer";
const STAGE_ID = "11111111-1111-4111-8111-111111111111";
const NON_CANONICAL_REFUSAL =
  "Refusing assigneeAgentId write on a Wiki handoff: the resulting assignee is not the canonical Wiki Maintainer managed by plugin paperclipai.plugin-llm-wiki (resourceKey wiki-maintainer)";

const COMPLETED_STATE = {
  status: "completed",
  currentStageId: null,
  currentStageIndex: null,
  currentStageType: null,
  currentParticipant: null,
  returnAssignee: null,
  deliveryAuthor: null,
  completedStageIds: [STAGE_ID],
  skippedStageIds: [],
  lastDecisionId: null,
  lastDecisionOutcome: "approved",
  changesRequestedCount: 0,
};

// SUP-24632: an accepted weekly-report Wiki handoff with NO assignee must close
// through the board stage decision without the decision writing an assignee. Every
// other assignee write on a Wiki handoff stays refused.
describeEmbeddedPostgres("Wiki handoff board stage decision on an unassigned card (SUP-24632)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let previousOverrideFlag: string | undefined;
  let wakeups: Array<{ agentId: string }> = [];

  beforeAll(async () => {
    previousOverrideFlag = process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-wiki-handoff-board-decision-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  beforeEach(() => {
    process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "true";
    wakeups = [];
  });

  afterEach(async () => {
    await db.delete(issueExecutionDecisions);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(pluginManagedResources);
    await db.delete(plugins);
    await db.delete(companyMemberships);
    await db.delete(agentWakeupRequests);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
  });

  afterAll(async () => {
    if (previousOverrideFlag === undefined) {
      delete process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
    } else {
      process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = previousOverrideFlag;
    }
    await tempDb?.cleanup();
  });

  function createApp(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use(
      "/api",
      issueRoutes(db, {} as StorageService, {
        executionStageWakeupEnqueue: async (agentId: string) => {
          wakeups.push({ agentId });
          return { id: "wakeup-stub" };
        },
      } as never),
    );
    app.use(errorHandler);
    return app;
  }

  function boardActor(companyId: string): Express.Request["actor"] {
    return {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      isInstanceAdmin: true,
      source: "local_implicit",
    };
  }

  async function seedWikiCompany() {
    const nonce = randomUUID().slice(0, 8);
    const [company] = await db.insert(companies).values({
      name: `Wiki ${nonce}`,
      issuePrefix: `WB${nonce.slice(0, 4).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    }).returning();
    const agentBase = {
      companyId: company!.id,
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    };
    const [maintainer, reviewer, intruder] = await db.insert(agents).values([
      {
        ...agentBase,
        name: "Wiki Maintainer",
        metadata: {
          pluginManagedAgent: {
            pluginKey: "paperclipai.plugin-llm-wiki",
            agentKey: "wiki-maintainer",
          },
        },
      },
      { ...agentBase, name: "Reviewer" },
      { ...agentBase, name: "coder-LE" },
    ]).returning();
    const pluginId = randomUUID();
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: "paperclipai.plugin-llm-wiki",
      packageName: "@paperclipai/plugin-llm-wiki",
      version: "0.1.0",
      apiVersion: 1,
      categories: [],
      manifestJson: {} as never,
      status: "ready",
      installOrder: 1,
    });
    await db.insert(pluginManagedResources).values({
      companyId: company!.id,
      pluginId,
      pluginKey: "paperclipai.plugin-llm-wiki",
      resourceKind: "agent",
      resourceKey: "wiki-maintainer",
      resourceId: maintainer!.id,
      defaultsJson: {},
    });
    return { company: company!, maintainer: maintainer!, reviewer: reviewer!, intruder: intruder! };
  }

  let issueCounter = 0;
  /**
   * An accepted weekly-report handoff parked in_review on its single review stage.
   * `returnAssigneeAgentId` is the ladder's return-to: null reproduces the stuck
   * cards (the ladder was entered while nobody owned the card).
   */
  async function seedInReviewHandoff(input: {
    companyId: string;
    reviewerId: string;
    assigneeAgentId: string | null;
    returnAssigneeAgentId: string | null;
    title?: string;
    assigneeUserId?: string | null;
    reviewerUserId?: string;
    deliveryAuthorUserId?: string;
  }) {
    issueCounter += 1;
    const participant = input.reviewerUserId
      ? { type: "user" as const, agentId: null, userId: input.reviewerUserId }
      : { type: "agent" as const, agentId: input.reviewerId, userId: null };
    const [issue] = await db.insert(issues).values({
      companyId: input.companyId,
      title: input.title ?? HANDOFF_TITLE,
      status: "in_review",
      priority: "medium",
      assigneeAgentId: input.assigneeAgentId,
      assigneeUserId: input.assigneeUserId ?? null,
      issueNumber: issueCounter,
      identifier: `WB-${issueCounter}`,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        ...(input.returnAssigneeAgentId ? { returnAssigneeAgentId: input.returnAssigneeAgentId } : {}),
        stages: [{
          id: STAGE_ID,
          type: "review",
          approvalsNeeded: 1,
          participants: [input.reviewerUserId
            ? { type: "user", userId: input.reviewerUserId }
            : { type: "agent", agentId: input.reviewerId }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: STAGE_ID,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: participant,
        returnAssignee: input.returnAssigneeAgentId
          ? { type: "agent", agentId: input.returnAssigneeAgentId, userId: null }
          : null,
        deliveryAuthor: input.deliveryAuthorUserId
          ? { type: "user", agentId: null, userId: input.deliveryAuthorUserId }
          : null,
        completedStageIds: [],
        skippedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        changesRequestedCount: 0,
      },
    }).returning();
    return issue!;
  }

  /**
   * A handoff assigned to the canonical Maintainer (not checked out), carrying a
   * leftover `idle` execution state (returnAssignee null) under a single agent
   * review stage.
   */
  async function seedIdleHandoff(input: { companyId: string; maintainerId: string; reviewerId: string }) {
    issueCounter += 1;
    const [issue] = await db.insert(issues).values({
      companyId: input.companyId,
      title: HANDOFF_TITLE,
      status: "todo",
      priority: "medium",
      assigneeAgentId: input.maintainerId,
      assigneeUserId: null,
      issueNumber: issueCounter,
      identifier: `WB-${issueCounter}`,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: STAGE_ID,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ type: "agent", agentId: input.reviewerId }],
        }],
      },
      executionState: {
        status: "idle",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: null,
        deliveryAuthor: null,
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: null,
      },
    }).returning();
    return issue!;
  }

  function agentActor(agentId: string, companyId: string, runId: string = randomUUID()): Express.Request["actor"] {
    return {
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId,
    } as unknown as Express.Request["actor"];
  }

  async function readBack(issueId: string) {
    const [row] = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        executionState: issues.executionState,
      })
      .from(issues)
      .where(eq(issues.id, issueId));
    return row!;
  }

  async function decisionCount(issueId: string) {
    return (await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).length;
  }

  // The seeded stage is still pending on its reviewer, so the board override must
  // carry the displacement reason that the board stage decision rule requires.
  function approve(app: express.Express, issueId: string) {
    return request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({
        decision: "approved",
        comment: "Accepted weekly report.",
        displacementReason: "Board closes the accepted weekly report for the pending reviewer.",
      });
  }

  it("approves the unassigned handoff, records the decision, and leaves it unassigned with no wake", async () => {
    const { company, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: null,
      returnAssigneeAgentId: null,
    });

    const res = await approve(createApp(boardActor(company.id)), card.id);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await readBack(card.id);
    expect(after).toMatchObject({ status: "todo", assigneeAgentId: null, assigneeUserId: null });
    expect(after.executionState).toMatchObject({ status: "completed", completedStageIds: [STAGE_ID] });
    await expect(decisionCount(card.id)).resolves.toBe(1);
    expect(wakeups).toEqual([]);
  });

  it("still hands a handoff whose return-to is the canonical Maintainer back to it (sibling unchanged)", async () => {
    const { company, maintainer, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: reviewer.id,
      returnAssigneeAgentId: maintainer.id,
    });

    const res = await approve(createApp(boardActor(company.id)), card.id);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await expect(readBack(card.id)).resolves.toMatchObject({
      status: "in_progress",
      assigneeAgentId: maintainer.id,
      assigneeUserId: null,
    });
  });

  it("still refuses a stage decision that would hand the unassigned handoff to a non-canonical agent", async () => {
    const { company, reviewer, intruder } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: null,
      returnAssigneeAgentId: intruder.id,
    });

    const res = await approve(createApp(boardActor(company.id)), card.id);

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toBe(NON_CANONICAL_REFUSAL);
    expect(res.body.details).toMatchObject({
      guard: "assignee_review_gate",
      subGuard: "wiki_handoff",
      reason: "wiki_handoff_non_canonical_assignee",
      assigneeAgentId: intruder.id,
    });
    await expect(readBack(card.id)).resolves.toMatchObject({
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: null,
    });
    await expect(decisionCount(card.id)).resolves.toBe(0);
  });

  it("hands an agent-reviewer-held handoff with no return-to to the canonical Maintainer (SUP-25892 class)", async () => {
    const { company, maintainer, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: reviewer.id,
      returnAssigneeAgentId: null,
    });

    const res = await approve(createApp(boardActor(company.id)), card.id);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await readBack(card.id);
    expect(after).toMatchObject({ status: "in_progress", assigneeAgentId: maintainer.id, assigneeUserId: null });
    expect(after.executionState).toMatchObject({ status: "completed", completedStageIds: [STAGE_ID] });
    await expect(decisionCount(card.id)).resolves.toBe(1);
    expect(wakeups).toEqual([{ agentId: maintainer.id }]);
  });

  it("hands a non-canonical-agent-held handoff with no return-to to the canonical Maintainer, never to the holder", async () => {
    const { company, maintainer, reviewer, intruder } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: intruder.id,
      returnAssigneeAgentId: null,
    });

    const res = await approve(createApp(boardActor(company.id)), card.id);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await expect(readBack(card.id)).resolves.toMatchObject({
      status: "in_progress",
      assigneeAgentId: maintainer.id,
      assigneeUserId: null,
    });
    expect(wakeups).toEqual([{ agentId: maintainer.id }]);
  });

  it("hands a user-assigned in_review handoff with no return-to to the canonical Maintainer in_progress", async () => {
    const { company, maintainer, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: null,
      assigneeUserId: "human-reviewer",
      reviewerUserId: "human-reviewer",
      returnAssigneeAgentId: null,
    });

    const res = await approve(createApp(boardActor(company.id)), card.id);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await readBack(card.id);
    expect(after).toMatchObject({ status: "in_progress", assigneeAgentId: maintainer.id, assigneeUserId: null });
    expect(after.executionState).toMatchObject({ status: "completed", completedStageIds: [STAGE_ID] });
    await expect(decisionCount(card.id)).resolves.toBe(1);
    expect(wakeups).toEqual([{ agentId: maintainer.id }]);
  });

  it("still refuses the user-assigned handoff when no live canonical Maintainer resolves, and reassigns nobody", async () => {
    const { company, maintainer, reviewer } = await seedWikiCompany();
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, maintainer.id));
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: null,
      assigneeUserId: "human-reviewer",
      reviewerUserId: "human-reviewer",
      returnAssigneeAgentId: null,
    });

    const res = await approve(createApp(boardActor(company.id)), card.id);

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ subGuard: "wiki_handoff", reason: "wiki_handoff_unassigned" });
    await expect(readBack(card.id)).resolves.toMatchObject({
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: "human-reviewer",
    });
    await expect(decisionCount(card.id)).resolves.toBe(0);
    expect(wakeups).toEqual([]);
  });

  it("keeps refusing a board user's self-approval of a handoff with no return-to", async () => {
    const { company, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: reviewer.id,
      returnAssigneeAgentId: null,
      deliveryAuthorUserId: "board-user",
    });

    const res = await approve(createApp(boardActor(company.id)), card.id);

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ outcome: "rejected", reason: "self_approval" });
    await expect(readBack(card.id)).resolves.toMatchObject({ status: "in_review", assigneeAgentId: reviewer.id });
    await expect(decisionCount(card.id)).resolves.toBe(0);
  });

  it("stamps the Maintainer as return-to when its done re-enters review from a leftover idle state", async () => {
    const { company, maintainer, reviewer } = await seedWikiCompany();
    const card = await seedIdleHandoff({ companyId: company.id, maintainerId: maintainer.id, reviewerId: reviewer.id });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: company.id,
      agentId: maintainer.id,
      status: "running",
      startedAt: new Date(),
      contextSnapshot: { issueId: card.id },
    });

    const res = await request(createApp(agentActor(maintainer.id, company.id, runId)))
      .patch(`/api/issues/${card.id}`)
      .set("X-Paperclip-Run-Id", runId)
      .send({ status: "done", comment: "Weekly report published; ready for review." });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const armed = await readBack(card.id);
    expect(armed).toMatchObject({ status: "in_review", assigneeAgentId: reviewer.id, assigneeUserId: null });
    expect(armed.executionState).toMatchObject({
      status: "pending",
      currentStageId: STAGE_ID,
      currentParticipant: { type: "agent", agentId: reviewer.id },
      returnAssignee: { type: "agent", agentId: maintainer.id, userId: null },
    });
    // The route enqueues the reviewer's assignment wake after it responds.
    // Wait for that row so afterEach does not race its insert (a late row
    // blocks the agents delete with a foreign-key violation).
    await vi.waitFor(async () => {
      const wakes = await db
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.agentId, reviewer.id));
      expect(wakes).toHaveLength(1);
    }, { timeout: 10_000 });
  });

  async function reviewerDone(input: {
    companyId: string;
    reviewerId: string;
    cardId: string;
    extra?: Record<string, unknown>;
  }) {
    // A wiki report has no repository deliverable.
    await db.update(issues).set({ deliveryRequirement: "record_only" }).where(eq(issues.id, input.cardId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.reviewerId,
      status: "running",
      startedAt: new Date(Date.now() - 60_000),
      contextSnapshot: { issueId: input.cardId },
    });
    return request(createApp(agentActor(input.reviewerId, input.companyId, runId)))
      .patch(`/api/issues/${input.cardId}`)
      .set("X-Paperclip-Run-Id", runId)
      .send({
        status: "done",
        comment: "Approved: weekly report reads correctly.",
        doneTier: {
          tier: "tier2",
          probeEvidence:
            `record-only probe \`curl -sf https://wiki.example/weekly\` target https://wiki.example/weekly observed ${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")} result: pass exit 0 report page renders`,
        },
        ...input.extra,
      });
  }

  it("closes an agent reviewer's final-stage done on the canonical Maintainer", async () => {
    const { company, maintainer, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: reviewer.id,
      returnAssigneeAgentId: maintainer.id,
    });

    const res = await reviewerDone({ companyId: company.id, reviewerId: reviewer.id, cardId: card.id });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await readBack(card.id);
    expect(after).toMatchObject({ status: "done", assigneeAgentId: maintainer.id, assigneeUserId: null });
    expect(after.executionState).toMatchObject({ status: "completed", completedStageIds: [STAGE_ID] });
    await expect(decisionCount(card.id)).resolves.toBe(1);
    expect(wakeups).toEqual([]);
  });

  it("closes an agent reviewer's final-stage done with no return-to on the canonical Maintainer", async () => {
    const { company, maintainer, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: reviewer.id,
      returnAssigneeAgentId: null,
    });

    const res = await reviewerDone({ companyId: company.id, reviewerId: reviewer.id, cardId: card.id });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await readBack(card.id);
    expect(after).toMatchObject({ status: "done", assigneeAgentId: maintainer.id, assigneeUserId: null });
    expect(after.executionState).toMatchObject({ status: "completed", completedStageIds: [STAGE_ID] });
    await expect(decisionCount(card.id)).resolves.toBe(1);
  });

  it("still refuses an agent reviewer's final-stage done when no live canonical Maintainer resolves", async () => {
    const { company, maintainer, reviewer } = await seedWikiCompany();
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, maintainer.id));
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: reviewer.id,
      returnAssigneeAgentId: null,
    });

    const res = await reviewerDone({ companyId: company.id, reviewerId: reviewer.id, cardId: card.id });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ subGuard: "wiki_handoff" });
    const after = await readBack(card.id);
    expect(after).toMatchObject({ status: "in_review", assigneeAgentId: reviewer.id, assigneeUserId: null });
    expect(after.executionState).toMatchObject({ status: "pending", currentStageId: STAGE_ID });
    await expect(decisionCount(card.id)).resolves.toBe(0);
  });

  it("does not reroute an agent reviewer's final-stage done that names an explicit assignee", async () => {
    const { company, maintainer, reviewer, intruder } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: reviewer.id,
      returnAssigneeAgentId: maintainer.id,
    });

    const res = await reviewerDone({
      companyId: company.id,
      reviewerId: reviewer.id,
      cardId: card.id,
      extra: { assigneeAgentId: intruder.id },
    });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ subGuard: "wiki_handoff", reason: "wiki_handoff_non_canonical_assignee" });
    const after = await readBack(card.id);
    expect(after).toMatchObject({ status: "in_review", assigneeAgentId: reviewer.id, assigneeUserId: null });
    await expect(decisionCount(card.id)).resolves.toBe(0);
  });

  it("leaves a non-Wiki card's agent reviewer done on its reviewer", async () => {
    const { company, maintainer, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: reviewer.id,
      returnAssigneeAgentId: maintainer.id,
      title: "Weekly report — plain card",
    });

    const res = await reviewerDone({ companyId: company.id, reviewerId: reviewer.id, cardId: card.id });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await readBack(card.id);
    expect(after).toMatchObject({ status: "done", assigneeAgentId: reviewer.id, assigneeUserId: null });
    await expect(decisionCount(card.id)).resolves.toBe(1);
  });

  it("does not reassign a plain card that a reviewer's done PATCH renames to a Wiki handoff title", async () => {
    const { company, maintainer, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: reviewer.id,
      returnAssigneeAgentId: null,
      title: "Weekly report — plain card",
    });

    const res = await reviewerDone({
      companyId: company.id,
      reviewerId: reviewer.id,
      cardId: card.id,
      extra: { title: HANDOFF_TITLE },
    });

    const [after] = await db
      .select({ assigneeAgentId: issues.assigneeAgentId, title: issues.title })
      .from(issues)
      .where(eq(issues.id, card.id));
    expect(after!.assigneeAgentId, JSON.stringify(res.body)).not.toBe(maintainer.id);
    expect(after).toEqual({ assigneeAgentId: reviewer.id, title: "Weekly report — plain card" });
  });

  it("leaves a non-Wiki user-assigned card with no return-to queued unassigned", async () => {
    const { company, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: null,
      assigneeUserId: "human-reviewer",
      reviewerUserId: "human-reviewer",
      returnAssigneeAgentId: null,
      title: "Weekly report — plain card",
    });

    const res = await approve(createApp(boardActor(company.id)), card.id);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await expect(readBack(card.id)).resolves.toMatchObject({ status: "todo", assigneeAgentId: null, assigneeUserId: null });
    expect(wakeups).toEqual([]);
  });

  it("does not open any other assignee write on the unassigned handoff", async () => {
    const { company, reviewer, intruder } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: null,
      returnAssigneeAgentId: null,
    });
    const app = createApp(boardActor(company.id));

    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["PATCH assigneeAgentId to a non-canonical agent", { assigneeAgentId: intruder.id }, "wiki_handoff_non_canonical_assignee"],
      ["PATCH assigneeAgentId null", { assigneeAgentId: null }, "wiki_handoff_unassigned"],
      ["PATCH status todo", { status: "todo" }, "wiki_handoff_unassigned"],
    ];
    for (const [name, body, reason] of cases) {
      const res = await request(app).patch(`/api/issues/${card.id}`).send(body);
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(422);
      expect(res.body.error, name).toBe(NON_CANONICAL_REFUSAL);
      expect(res.body.details, name).toMatchObject({ subGuard: "wiki_handoff", reason });
    }
    // The marker is internal: the PATCH schema rejects a body that carries it.
    const smuggled = await request(app).patch(`/api/issues/${card.id}`).send({ status: "todo", boardStageDecision: true });
    expect(smuggled.status, JSON.stringify(smuggled.body)).toBe(400);
    await expect(readBack(card.id)).resolves.toMatchObject({
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: null,
    });
  });

  it("rejects the internal marker (flat or nested) on PATCH for board and agent callers and changes nothing", async () => {
    const { company, reviewer, intruder } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: null,
      returnAssigneeAgentId: null,
    });
    const agentActorForIntruder = agentActor(intruder.id, company.id);
    const nested = { assigneeFieldWritten: false, currentAssigneeUserId: null };
    const markers = [{ boardStageDecision: true }, { boardStageDecision: nested }];
    const writes = [{ assigneeAgentId: intruder.id }, { assigneeAgentId: null }, { status: "todo" }];

    for (const actor of [boardActor(company.id), agentActorForIntruder]) {
      const app = createApp(actor);
      for (const marker of markers) {
        for (const write of writes) {
          const res = await request(app).patch(`/api/issues/${card.id}`).send({ ...write, ...marker });
          expect(res.status, JSON.stringify({ actor: actor.type, marker, write, body: res.body })).toBe(400);
        }
      }
    }
    await expect(readBack(card.id)).resolves.toMatchObject({
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: null,
    });
  });

  it("keeps refusing a service-level stage-shaped write without the board decision marker", async () => {
    const { company, reviewer, intruder } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: null,
      returnAssigneeAgentId: null,
    });
    const svc = issueService(db);
    const completedState = COMPLETED_STATE;

    for (const write of [
      { status: "todo", executionState: completedState, workflowControlledAssignment: true, actorAgentId: null, actorUserId: "board-user" },
      { status: "todo", executionState: completedState, actorAgentId: intruder.id },
      { status: "todo", executionState: completedState, assigneeAgentId: null, assigneeUserId: null, workflowControlledAssignment: true },
    ]) {
      await expect(svc.update(card.id, write as never)).rejects.toMatchObject({
        status: 422,
        details: expect.objectContaining({ subGuard: "wiki_handoff" }),
      });
    }
    await expect(readBack(card.id)).resolves.toMatchObject({ status: "in_review", assigneeAgentId: null });
  });

  it("admits the board decision marker only for a write that leaves an unassigned row unassigned", async () => {
    const { company, reviewer, intruder } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: null,
      returnAssigneeAgentId: null,
    });
    const svc = issueService(db);
    const base = { status: "todo", executionState: COMPLETED_STATE, workflowControlledAssignment: true, boardStageDecision: true, actorAgentId: null, actorUserId: "board-user" };

    // Marker plus an assignee field (even null/null or a non-canonical agent) is not the skipped no-op write.
    for (const assignee of [{ assigneeAgentId: null }, { assigneeUserId: null }, { assigneeAgentId: intruder.id }]) {
      await expect(svc.update(card.id, { ...base, ...assignee } as never)).rejects.toMatchObject({
        status: 422,
        details: expect.objectContaining({ subGuard: "wiki_handoff" }),
      });
    }
    // Marker on a user-owned row: the decision would clear that owner, so it stays refused.
    await db.update(issues).set({ assigneeUserId: "board-owner" }).where(eq(issues.id, card.id));
    await expect(svc.update(card.id, base as never)).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ subGuard: "wiki_handoff" }),
    });
    // Marker on an agent-owned (non-canonical) row stays refused.
    await db.update(issues).set({ assigneeUserId: null, assigneeAgentId: intruder.id }).where(eq(issues.id, card.id));
    await expect(svc.update(card.id, base as never)).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ subGuard: "wiki_handoff" }),
    });
    await expect(readBack(card.id)).resolves.toMatchObject({ status: "in_review", assigneeAgentId: intruder.id });
  });

  it("leaves a non-Wiki unassigned card's board decision unchanged", async () => {
    const { company, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: null,
      returnAssigneeAgentId: null,
      title: "Weekly report — plain card",
    });

    const res = await approve(createApp(boardActor(company.id)), card.id);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await expect(readBack(card.id)).resolves.toMatchObject({ status: "todo", assigneeAgentId: null, assigneeUserId: null });
  });

  /**
   * The execution workspace a review run's provisioning binds the card to.
   * Isolated workspaces are on, as in production; otherwise the update drops
   * the binding keys before the guard.
   */
  async function seedExecutionWorkspace(companyId: string, issueId: string) {
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    const projectId = randomUUID();
    const workspaceId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "Wiki workspace project", status: "active" });
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      projectWorkspaceId: null,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "wiki-review-ws",
      status: "active",
    });
    return workspaceId;
  }

  // The binding provisionIssueExecutionWorkspace writes when a run starts.
  function workspaceBinding(companyId: string, workspaceId: string) {
    return {
      executionWorkspaceId: workspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "isolated_workspace" },
      systemWorkspaceBinding: true,
      companyGuard: companyId,
    };
  }

  it("lets a review run on a handoff with a seated agent reviewer bind its execution workspace", async () => {
    const { company, reviewer } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: reviewer.id,
      returnAssigneeAgentId: null,
    });
    const workspaceId = await seedExecutionWorkspace(company.id, card.id);

    await issueService(db).update(card.id, workspaceBinding(company.id, workspaceId) as never);

    const [row] = await db
      .select({ executionWorkspaceId: issues.executionWorkspaceId, assigneeAgentId: issues.assigneeAgentId, status: issues.status })
      .from(issues)
      .where(eq(issues.id, card.id));
    expect(row).toEqual({ executionWorkspaceId: workspaceId, assigneeAgentId: reviewer.id, status: "in_review" });
  });

  it("still guards a workspace-binding write that carries an assignee, and a non-system write of the binding keys", async () => {
    const { company, reviewer, intruder } = await seedWikiCompany();
    const card = await seedInReviewHandoff({
      companyId: company.id,
      reviewerId: reviewer.id,
      assigneeAgentId: reviewer.id,
      returnAssigneeAgentId: null,
    });
    const workspaceId = await seedExecutionWorkspace(company.id, card.id);
    const svc = issueService(db);
    const { systemWorkspaceBinding: _system, ...nonSystemBinding } = workspaceBinding(company.id, workspaceId);

    for (const write of [
      { ...workspaceBinding(company.id, workspaceId), assigneeAgentId: intruder.id },
      { ...workspaceBinding(company.id, workspaceId), assigneeAgentId: null },
      nonSystemBinding,
    ]) {
      await expect(svc.update(card.id, write as never), JSON.stringify(write)).rejects.toMatchObject({
        status: 422,
        details: expect.objectContaining({ subGuard: "wiki_handoff" }),
      });
    }
    const [row] = await db
      .select({ executionWorkspaceId: issues.executionWorkspaceId, assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.id, card.id));
    expect(row).toEqual({ executionWorkspaceId: null, assigneeAgentId: reviewer.id });
  });
});
