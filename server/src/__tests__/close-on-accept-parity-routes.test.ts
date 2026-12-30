import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  documents,
  executionWorkspaces,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issueExecutionDecisions,
  issueRelations,
  issueThreadInteractions,
  issues,
  pluginManagedResources,
  plugins,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import type { StorageService } from "../storage/types.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const wakeupSpy = vi.hoisted(() => vi.fn());
vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat.js")>();
  return {
    ...actual,
    heartbeatService: (...args: Parameters<typeof actual.heartbeatService>) => {
      const service = actual.heartbeatService(...args);
      return { ...service, wakeup: (...call: Parameters<typeof service.wakeup>) =>
        wakeupSpy(...call) ?? service.wakeup(...call) };
    },
  };
});

// SUP-24788 (RA F5): close-on-accept must be at least as strict as every other
// close route. Each route below runs on its own copy of one state: the canonical
// weekly-report publication card in `todo`, owned by the plugin-managed Wiki
// Maintainer, with its only (final) review stage PENDING on the addressed human.
//
// | Route                                         | Result on that state                         |
// | --------------------------------------------- | -------------------------------------------- |
// | PATCH done, the addressed reviewer (board)    | 200, approved stage decision, issue done     |
// | PATCH done, the Maintainer (assignee agent)   | 200, routed to in_review, no decision        |
// | Native completion review accept (reviewer)    | 200, accepted, issue stays todo (no close)   |
// | Chat accept (resolve-from-comment, agent)     | 403 interaction_human_only                   |
// | Agent accept (POST accept, agent)             | 403 interaction_human_only                   |
// | Close-on-accept (addressed reviewer)          | 200, approved stage decision, issue done     |
//
// No route refuses this state, and close-on-accept closes it exactly as the
// same human's PATCH done does. With repository landing debt on the same card,
// PATCH done and close-on-accept both refuse and leave it unchanged.
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping close-on-accept parity route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const REPORT_DATE = "2026-11-16";
const CANONICAL_TITLE = `[PPC ER] Weekly Report — ${REPORT_DATE} — handoff to Wiki Maintainer`;
const PUBLICATION_TARGET = { type: "custom" as const, key: `wiki-report-${REPORT_DATE}-publication` };
const NATIVE_REVIEW_TARGET = { type: "custom" as const, key: "native_completion_review" };
const WIKI_PLUGIN_KEY = "paperclipai.plugin-llm-wiki";

describeEmbeddedPostgres("close-on-accept parity on a canonical todo card with a pending review stage", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let previousSchedulingSuppression: string | undefined;
  let wikiPluginId!: string;
  let seedSequence = 0;

  beforeAll(async () => {
    previousSchedulingSuppression = process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = "true";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-close-on-accept-parity-");
    db = createDb(tempDb.connectionString);
    wikiPluginId = randomUUID();
    await db.insert(plugins).values({
      id: wikiPluginId,
      pluginKey: WIKI_PLUGIN_KEY,
      packageName: "@paperclipai/plugin-llm-wiki",
      version: "0.1.0",
      apiVersion: 1,
      categories: [],
      manifestJson: {} as never,
      status: "ready",
      installOrder: 1,
    });
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
    if (previousSchedulingSuppression === undefined) {
      delete process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    } else {
      process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = previousSchedulingSuppression;
    }
  });

  function app(actor: Express.Request["actor"]) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    // The close routes never touch attachment storage.
    const unusedStorage = {} as unknown as StorageService;
    testApp.use("/api", issueRoutes(db, unusedStorage));
    testApp.use(errorHandler);
    return testApp;
  }

  function boardActor(companyId: string, userId: string): Express.Request["actor"] {
    return {
      type: "board",
      source: "session",
      userId,
      companyIds: [companyId],
      memberships: [{ companyId, status: "active", membershipRole: "operator" }],
      isInstanceAdmin: false,
    };
  }

  function agentActor(companyId: string, agentId: string, runId: string): Express.Request["actor"] {
    return { type: "agent", agentId, companyId, source: "agent_key", runId };
  }

  async function seedCanonicalTodoCard(issueId = randomUUID()) {
    seedSequence += 1;
    const companyId = randomUUID();
    const maintainerAgentId = randomUUID();
    const reviewerUserId = `parity-reviewer-${seedSequence}`;
    const stageId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `PAR${seedSequence}`,
      issueCounter: 1,
      requireBoardApprovalForNewAgents: false,
    });
    // The canonical Wiki Maintainer: the live agent with the plugin-managed marker.
    await db.insert(agents).values({
      id: maintainerAgentId,
      companyId,
      name: "Wiki Maintainer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      metadata: {
        paperclipManagedResource: {
          pluginKey: WIKI_PLUGIN_KEY,
          resourceKind: "agent",
          resourceKey: "wiki-maintainer",
        },
      },
    });
    await db.insert(pluginManagedResources).values({
      companyId,
      pluginId: wikiPluginId,
      pluginKey: WIKI_PLUGIN_KEY,
      resourceKind: "agent",
      resourceKey: "wiki-maintainer",
      resourceId: maintainerAgentId,
      defaultsJson: {},
    });
    await db.insert(authUsers).values({
      id: reviewerUserId,
      name: "Publication reviewer",
      email: `${reviewerUserId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: reviewerUserId,
      status: "active",
      membershipRole: "operator",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: `PAR${seedSequence}-1`,
      title: CANONICAL_TITLE,
      status: "todo",
      priority: "medium",
      assigneeAgentId: maintainerAgentId,
      deliveryRequirement: "record_only",
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "user", userId: reviewerUserId }],
        }],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "user", userId: reviewerUserId },
        returnAssignee: { type: "agent", agentId: maintainerAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    const documentId = randomUUID();
    await db.insert(documents).values({
      id: documentId,
      companyId,
      title: "Weekly report",
      format: "markdown",
      latestBody: "# Weekly report",
    });
    await db.insert(issueDocuments).values({ companyId, issueId, documentId, key: REPORT_DATE });
    return { companyId, maintainerAgentId, reviewerUserId, issueId, stageId };
  }

  type Seeded = Awaited<ReturnType<typeof seedCanonicalTodoCard>>;

  // A human_only confirmation the Maintainer addressed to the reviewer.
  async function seedConfirmation(
    seeded: Seeded,
    target: { type: "custom"; key: string },
    closeIssueOnAccept: boolean,
  ) {
    const [interaction] = await db.insert(issueThreadInteractions).values({
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      kind: "request_confirmation",
      status: "pending",
      createdByAgentId: seeded.maintainerAgentId,
      addresseeUserId: seeded.reviewerUserId,
      continuationPolicy: "wake_assignee_on_accept",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      payload: {
        version: 1,
        prompt: "Publish the weekly report?",
        target,
        ...(closeIssueOnAccept ? { closeIssueOnAccept: true } : {}),
      },
    }).returning();
    return interaction!;
  }

  async function seedMaintainerRun(seeded: Seeded) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: seeded.companyId,
      agentId: seeded.maintainerAgentId,
      status: "running",
      contextSnapshot: { issueId: seeded.issueId },
    });
    return runId;
  }

  async function recordLandingDebt(seeded: Seeded) {
    await db.insert(activityLog).values({
      companyId: seeded.companyId,
      actorType: "system",
      actorId: "repository-landing-debt",
      action: "issue.repository_landing_debt",
      entityType: "issue",
      entityId: seeded.issueId,
      details: { landingCheckOwed: true, landingDebtDisposition: "outstanding" },
    });
  }

  async function readIssue(seeded: Seeded) {
    const [row] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    return row!;
  }

  async function readInteractionStatus(interactionId: string) {
    const [row] = await db.select({ status: issueThreadInteractions.status })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId));
    return row?.status;
  }

  async function readDecisions(seeded: Seeded) {
    return db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, seeded.issueId));
  }

  function patchDoneAsReviewer(seeded: Seeded) {
    return request(app(boardActor(seeded.companyId, seeded.reviewerUserId)))
      .patch(`/api/issues/${seeded.issueId}`)
      .send({ status: "done", comment: "Publication approved." });
  }

  function acceptAsReviewer(seeded: Seeded, interactionId: string) {
    return request(app(boardActor(seeded.companyId, seeded.reviewerUserId)))
      .post(`/api/issues/${seeded.issueId}/interactions/${interactionId}/accept`)
      .send({});
  }

  it("PATCH done by the addressed reviewer approves the pending stage and closes the card", async () => {
    const seeded = await seedCanonicalTodoCard();

    const res = await patchDoneAsReviewer(seeded);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await readIssue(seeded)).status).toBe("done");
    expect(await readDecisions(seeded)).toEqual([
      expect.objectContaining({ stageId: seeded.stageId, actorUserId: seeded.reviewerUserId, outcome: "approved" }),
    ]);
  });

  it("PATCH done by the assignee Maintainer routes the card to its pending review instead of closing", async () => {
    const seeded = await seedCanonicalTodoCard();
    const runId = await seedMaintainerRun(seeded);

    const res = await request(app(agentActor(seeded.companyId, seeded.maintainerAgentId, runId)))
      .patch(`/api/issues/${seeded.issueId}`)
      .set("X-Paperclip-Run-Id", runId)
      .send({ status: "done", comment: "Publication ready." });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await readIssue(seeded)).status).toBe("in_review");
    expect(await readDecisions(seeded)).toEqual([]);
  });

  it("a native completion review accept records the answer but does not close a todo card", async () => {
    const seeded = await seedCanonicalTodoCard();
    const review = await seedConfirmation(seeded, NATIVE_REVIEW_TARGET, false);

    const res = await acceptAsReviewer(seeded, review.id);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await readInteractionStatus(review.id)).toBe("accepted");
    expect((await readIssue(seeded)).status).toBe("todo");
    expect(await readDecisions(seeded)).toEqual([]);
  });

  it("a chat accept by the Maintainer agent is refused on the human-only publication confirmation", async () => {
    const seeded = await seedCanonicalTodoCard();
    const confirmation = await seedConfirmation(seeded, PUBLICATION_TARGET, true);
    const runId = await seedMaintainerRun(seeded);
    const [comment] = await db.insert(issueComments).values({
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      authorUserId: seeded.reviewerUserId,
      body: "Yes, publish it.",
    }).returning();

    const res = await request(app(agentActor(seeded.companyId, seeded.maintainerAgentId, runId)))
      .post(`/api/issues/${seeded.issueId}/interactions/${confirmation.id}/resolve-from-comment`)
      .set("X-Paperclip-Run-Id", runId)
      .send({ commentId: comment!.id, decision: "accept" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body).toMatchObject({ details: { code: "interaction_human_only" } });
    expect(await readInteractionStatus(confirmation.id)).toBe("pending");
    expect((await readIssue(seeded)).status).toBe("todo");
    expect(await readDecisions(seeded)).toEqual([]);
  });

  it("an accept by the Maintainer agent is refused on the human-only publication confirmation", async () => {
    const seeded = await seedCanonicalTodoCard();
    const confirmation = await seedConfirmation(seeded, PUBLICATION_TARGET, true);
    const runId = await seedMaintainerRun(seeded);

    const res = await request(app(agentActor(seeded.companyId, seeded.maintainerAgentId, runId)))
      .post(`/api/issues/${seeded.issueId}/interactions/${confirmation.id}/accept`)
      .set("X-Paperclip-Run-Id", runId)
      .send({});

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body).toMatchObject({ details: { code: "interaction_human_only" } });
    expect(await readInteractionStatus(confirmation.id)).toBe("pending");
    expect((await readIssue(seeded)).status).toBe("todo");
    expect(await readDecisions(seeded)).toEqual([]);
  });

  it("accepts an ordinary confirmation when closing would approve the reviewer's own delivery", async () => {
    const seeded = await seedCanonicalTodoCard();
    const issue = await readIssue(seeded);
    await db.update(issues).set({
      executionState: {
        ...issue.executionState,
        deliveryAuthor: { type: "user", userId: seeded.reviewerUserId },
      },
    }).where(eq(issues.id, seeded.issueId));
    const confirmation = await seedConfirmation(seeded, PUBLICATION_TARGET, true);

    const response = await acceptAsReviewer(seeded, confirmation.id);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(await readInteractionStatus(confirmation.id)).toBe("accepted");
    expect((await readIssue(seeded)).status).toBe(issue.status);
    expect(await readDecisions(seeded)).toEqual([]);
  });

  it("close-on-accept by the addressed reviewer closes the card as the reviewer's PATCH done does", async () => {
    const seeded = await seedCanonicalTodoCard();
    const confirmation = await seedConfirmation(seeded, PUBLICATION_TARGET, true);

    const res = await acceptAsReviewer(seeded, confirmation.id);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await readInteractionStatus(confirmation.id)).toBe("accepted");
    expect((await readIssue(seeded)).status).toBe("done");
    expect(await readDecisions(seeded)).toEqual([
      expect.objectContaining({ stageId: seeded.stageId, actorUserId: seeded.reviewerUserId, outcome: "approved" }),
    ]);
    const shadows = await db.select({ details: activityLog.details }).from(activityLog).where(and(
      eq(activityLog.entityId, seeded.issueId), eq(activityLog.action, "issue.board_close_shadow"),
    ));
    expect(shadows).toHaveLength(1);
    expect(shadows[0]?.details).toMatchObject({
      outcome: "wouldRefuse",
      refusalCode: "done_transition_missing_tier_declaration",
      deliveryRequirement: "record_only",
    });
    await vi.waitFor(async () => {
      expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
        eq(activityLog.entityId, seeded.issueId),
        eq(activityLog.action, "issue.done_tier_declaration_skipped"),
        sql`${activityLog.details}->>'skipReason' = 'board_actor_bypass'`,
      ))).toHaveLength(1);
    });
  });

  it.each([
    ["accept", "issue_close_on_accept"],
    ["reconcile", "issue_close_on_accept"],
    ["record-only-disposition", "issue_record_only_disposition"],
  ] as const)("audits a real suppressed terminal dependent wake from %s", async (door, actorId) => {
    const seeded = await seedCanonicalTodoCard(
      door === "reconcile" ? "4cddd194-cc27-4869-9402-7c44cc200518" : undefined,
    );
    const [dependent] = await db.insert(issues).values({
      companyId: seeded.companyId,
      identifier: `PAR${seedSequence}-2`,
      title: "Blocked dependent",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: seeded.maintainerAgentId,
    }).returning({ id: issues.id });
    await db.insert(issueRelations).values({
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      relatedIssueId: dependent!.id,
      type: "blocks",
    });
    const api = request(app(boardActor(seeded.companyId, seeded.reviewerUserId)));
    let response;
    if (door === "accept") {
      const confirmation = await seedConfirmation(seeded, PUBLICATION_TARGET, true);
      response = await acceptAsReviewer(seeded, confirmation.id);
    } else if (door === "reconcile") {
      const interactionId = "7be1fdaf-beb6-4d8f-8acf-fd03dbc781a0";
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, seeded.issueId));
      await db.insert(issueThreadInteractions).values({
        id: interactionId,
        companyId: seeded.companyId,
        issueId: seeded.issueId,
        kind: "request_confirmation",
        status: "accepted",
        createdByAgentId: seeded.maintainerAgentId,
        addresseeUserId: seeded.reviewerUserId,
        continuationPolicy: "wake_assignee_on_accept",
        requestedResolverPolicy: "human_only",
        effectiveResolverPolicy: "human_only",
        payload: { version: 1, prompt: "Publish the weekly report?", target: PUBLICATION_TARGET },
        result: { version: 1, outcome: "accepted" },
        resolvedByUserId: seeded.reviewerUserId,
        resolvedAt: new Date(),
      });
      response = await api.post(`/api/issues/${seeded.issueId}/interactions/${interactionId}/reconcile-close-on-accept`).send({});
      expect(response.body).toMatchObject({ outcome: "applied", status: "done" });
    } else {
      const [workspace] = await db.insert(executionWorkspaces).values({
        companyId: seeded.companyId,
        sourceIssueId: seeded.issueId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Local record fixture",
      }).returning({ id: executionWorkspaces.id });
      const [issue] = await db.update(issues).set({
        title: "Record local report",
        executionWorkspaceId: workspace!.id,
        executionPolicy: null,
        executionState: null,
      }).where(eq(issues.id, seeded.issueId)).returning({ statusVersion: issues.statusVersion });
      response = await api.post(`/api/issues/${seeded.issueId}/record-only-disposition`).send({
        disposition: "close_record_only",
        expectedStatusVersion: issue!.statusVersion,
        reason: "The report was recorded and needs no repository delivery.",
      });
    }
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect((await readIssue(seeded)).status).toBe("done");
    // The suite's existing restore suppression persists the real wake attempt but
    // never starts a run. Match the audit to the same persisted wake identity.
    const receipts = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, seeded.companyId),
      eq(agentWakeupRequests.agentId, seeded.maintainerAgentId),
      sql`${agentWakeupRequests.payload}->>'issueId' = ${dependent!.id}`,
    ));
    expect(receipts).toMatchObject([{
      status: "skipped",
      reason: "heartbeat.scheduling_suppressed",
      idempotencyKey: expect.any(String),
      runId: null,
    }]);
    const audits = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, seeded.companyId),
      eq(activityLog.entityId, dependent!.id),
      eq(activityLog.action, "issue.blockers_resolved_wake_emitted"),
    ));
    expect(audits).toMatchObject([{
      actorId,
      agentId: seeded.maintainerAgentId,
      details: { idempotencyKey: receipts[0]!.idempotencyKey, wakeupRunId: null },
    }]);
  });

  it("close-on-accept keeps waking later dependents and the parent when one wake is refused", async () => {
    const seeded = await seedCanonicalTodoCard();
    const confirmation = await seedConfirmation(seeded, PUBLICATION_TARGET, true);
    const [parent, first, second] = await db.insert(issues).values(["Parent", "First", "Second"].map((title, index) => ({
      companyId: seeded.companyId, identifier: `PAR${seedSequence}-${index + 2}`, title,
      status: index === 0 ? "in_progress" : "blocked", priority: "medium", assigneeAgentId: seeded.maintainerAgentId,
    }))).returning();
    await db.update(issues).set({ parentId: parent!.id }).where(eq(issues.id, seeded.issueId));
    await db.insert(issueRelations).values([first!, second!].map((dependent) => ({
      companyId: seeded.companyId, issueId: seeded.issueId, relatedIssueId: dependent.id, type: "blocks" as const,
    })));
    wakeupSpy.mockReset();
    wakeupSpy.mockImplementationOnce(() => Promise.reject(new Error("Agent is paused")));

    const res = await acceptAsReviewer(seeded, confirmation.id);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(wakeupSpy.mock.calls.map(([, wake]) => wake.payload.issueId)).toEqual(
      expect.arrayContaining([parent!.id, first!.id, second!.id]),
    );
  });

  it("with repository landing debt, PATCH done and close-on-accept both refuse and leave the card unchanged", async () => {
    const patched = await seedCanonicalTodoCard();
    await recordLandingDebt(patched);
    const patchBefore = await readIssue(patched);

    const patchRes = await patchDoneAsReviewer(patched);

    expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(409);
    expect(patchRes.body).toMatchObject({ code: "done_transition_missing_delivery", details: { mechanism: "delivery" } });
    // The PATCH refusal posts its reason as a comment, which touches updatedAt;
    // the fields a close would change stay as they were.
    const { updatedAt: _patchedAt, ...patchAfter } = await readIssue(patched);
    const { updatedAt: _seededAt, ...patchSeeded } = patchBefore;
    expect(patchAfter).toEqual(patchSeeded);
    expect(await readDecisions(patched)).toEqual([]);

    const accepted = await seedCanonicalTodoCard();
    await recordLandingDebt(accepted);
    const confirmation = await seedConfirmation(accepted, PUBLICATION_TARGET, true);
    const acceptBefore = await readIssue(accepted);

    const acceptRes = await acceptAsReviewer(accepted, confirmation.id);

    expect(acceptRes.status, JSON.stringify(acceptRes.body)).toBe(409);
    expect(acceptRes.body).toMatchObject({ code: "done_transition_missing_delivery", details: { mechanism: "delivery" } });
    expect(await readIssue(accepted)).toEqual(acceptBefore);
    expect(await readInteractionStatus(confirmation.id)).toBe("pending");
    expect(await readDecisions(accepted)).toEqual([]);
  });
});
