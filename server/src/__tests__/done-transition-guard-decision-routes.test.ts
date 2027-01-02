import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  executionWorkspaces,
  externalObjectMentions,
  externalObjects,
  heartbeatRuns,
  issueComments,
  issueDeliveryReceiptLinks,
  issueDeliveryReceipts,
  issueLabels,
  issueExecutionDecisions,
  issueRecoveryActions,
  issueQuestionResponseDeliveries,
  issueThreadInteractions,
  issueWorkProducts,
  issues,
  labels,
  projectWorkspaces,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { collectDispositionRepairSourceState } from "../services/recovery/disposition-repair.js";
import { activityService } from "../services/activity.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { activeIssueInteractionCondition } from "../services/issue-question-context.js";
import { approveOnIssue, rejectOnIssue } from "../services/headless-events-schedules-interactions.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createAuthorityGuard, ladderIsTerminallyApproved } from "../services/merge-arming.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { prDeliveryServerProvenance } from "../services/pr-delivery-provenance.js";

const mockResolveSecretValue = vi.hoisted(() => vi.fn());
const mockGetByName = vi.hoisted(() => vi.fn());
const mockGhFetch = vi.hoisted(() => vi.fn());
// These fixtures exercise the done-transition guards on decision-carrying doors.
// The final-stage delivery preflight (SUP-19860) is covered by the route suite
// in issue-execution-decisions-routes.test.ts, so here it certifies the card's
// controlled carrier PR and the guard outcomes stay the subject under test.
const certifiedDelivery = vi.hoisted(() => ({ headSha: "a".repeat(40), number: 42, useRealPreflight: false }));

vi.mock("../services/merge-arming.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/merge-arming.js")>();
  return {
    ...actual,
    preflightFinalDelivery: async (...args: Parameters<typeof actual.preflightFinalDelivery>) =>
      certifiedDelivery.useRealPreflight
        ? actual.preflightFinalDelivery(...args)
        : {
            kind: "resolved" as const,
            headSha: certifiedDelivery.headSha,
            displayName: `TEA-Core/paperclip#${certifiedDelivery.number}`,
            pr: { owner: "TEA-Core", repo: "paperclip", number: certifiedDelivery.number },
          },
  };
});

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({
    getByName: mockGetByName,
    resolveSecretValue: mockResolveSecretValue,
  }),
}));

vi.mock("../services/github-fetch.js", () => ({
  ghFetch: async (url: string, init?: RequestInit) => {
    // The arming actuator writes a `paperclip/arm-gate` status around every enable; GitHub accepts it here, apart from each test's own fake.
    if (typeof url === "string" && /\/statuses\//.test(url) && init?.method === "POST" && String(init.body ?? "").includes('"paperclip/arm-gate"')) {
      return { ok: true, status: 201, json: async () => ({ id: 9000 }) } as unknown as Response;
    }
    let mocked: unknown;
    try {
      mocked = await mockGhFetch(url, init);
    } catch (error: unknown) {
      if (typeof url === "string" && /\/pulls\/\d+$/.test(url) && /unmocked|unexpected/i.test(String((error as Error)?.message))) {
        return { ok: true, status: 200, json: async () => ({ head: { sha: "c".repeat(40), ref: "live-head" }, state: "open", draft: false, merged: false }) } as unknown as Response;
      }
      throw error;
    }
    if (mocked !== undefined) {
      return mocked as Response;
    }
    if (typeof url === "string" && /\/commits\//.test(url)) {
      return { ok: true, status: 200, json: async () => ({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }) } as unknown as Response;
    }
    if (typeof url === "string" && /\/pulls\/\d+$/.test(url)) {
      return { ok: true, status: 200, json: async () => ({ head: { sha: "c".repeat(40), ref: "live-head" }, state: "open", draft: false, merged: false }) } as unknown as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
  },
  gitHubApiBase: (hostname: string) =>
    hostname === "github.com" || hostname === "www.github.com"
      ? "https://api.github.com"
      : `https://${hostname}/api/v3`,
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping done-transition decision route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

/**
 * SUP-13185: a `done` transition that carried an execution-policy decision (a board
 * review approval) used to skip BOTH done-guards and every activity_log row, because
 * the predicate was `requestedStatus === "done" && ... && !transition.decision`.
 *
 * Net effect: approval-closed cards went `done` regardless of whether their PR merged
 * (SUP-13176/PR #285, SUP-13181/PR #286) and, because the path wrote nothing at all,
 * they were invisible to the ghost-PASS census by construction — making the SUP-13140
 * figure a floor rather than the population.
 */
describeEmbeddedPostgres("done-transition guards on decision-carrying transitions (SUP-13185)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let app!: express.Express;
  let currentActor!: Express.Request["actor"];
  let previousSchedulingSuppression: string | undefined;

  beforeAll(async () => {
    previousSchedulingSuppression = process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = "true";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-done-transition-decision-");
    db = createDb(tempDb.connectionString);
    app = createApp();
  }, 60_000);

  afterAll(async () => {
    // SUP-14359 class: a terminal PATCH expires pending thread interactions
    // after the response is sent, so that query can still be in flight when the
    // embedded database goes away -- surfacing as a CONNECTION_ENDED unhandled
    // rejection that fails the file while every test passes. Drain first.
    if (db) await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await tempDb?.cleanup();
    if (previousSchedulingSuppression === undefined) {
      delete process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    } else {
      process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = previousSchedulingSuppression;
    }
  });

  beforeEach(() => {
    mockGhFetch.mockReset();
    certifiedDelivery.headSha = "a".repeat(40);
    certifiedDelivery.useRealPreflight = false;
    mockGetByName.mockReset();
    mockResolveSecretValue.mockReset();
  });

  afterEach(async () => {
    await db.execute(sql.raw(
      "alter table activity_log drop constraint if exists activity_log_reject_record_only_disposition",
    ));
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

  /**
   * Seeds an issue parked on a pending review stage, exactly as a card awaiting board
   * review sits: status `in_review`, assignee = the reviewer, returnAssignee = the
   * implementer. `stageCount: 2` leaves a second stage pending so an approval of the
   * first stage advances to `in_review` instead of resolving to `done`.
   */
  async function seedAuthorizedDeliveryReceipt(
    companyId: string,
    issueId: string,
    headSha: string,
    branchName: string,
    pullRequestNumber: number,
  ) {
    for (const [index, owner] of ["TEA-Core", "tea-core"].entries()) {
      const [externalObject] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "github",
          objectType: "pull_request",
          externalId: `${owner}/paperclip#pull/${pullRequestNumber}`,
          data: {
            state: "open",
            draft: false,
            node_id: `fixture-pr-${pullRequestNumber}-${index}`,
            head: { ref: branchName },
            title: "Fix the thing",
          },
        })
        .returning({ id: externalObjects.id });
      await db.insert(externalObjectMentions).values({
        companyId,
        sourceIssueId: issueId,
        sourceKind: "comment",
        objectId: externalObject!.id,
        objectType: "pull_request",
        providerKey: "github",
      });
      const receiptId = randomUUID();
      await db.insert(issueDeliveryReceipts).values({
        id: receiptId,
        companyId,
        sourceIssueId: issueId,
        provider: "github",
        owner,
        repo: "paperclip",
        pullRequestNumber,
        headSha,
        branchName,
        sourceDeliveryRecord: { fixture: true },
        recoveryReason: "authorized test publication",
        authorizedByActorType: "user",
        authorizedByActorId: "cloud-user-1",
        idempotencyKey: `fixture-${issueId}-${headSha}-${index}`,
        state: "ready",
      });
      await db.insert(issueDeliveryReceiptLinks).values({
        companyId,
        receiptId,
        sourceIssueId: issueId,
        externalObjectId: externalObject!.id,
        provider: "github",
        owner,
        repo: "paperclip",
        pullRequestNumber,
        headSha,
      });
    }
  }

  async function seedIssueAwaitingReview(issuePrefix: string, opts: { stageCount?: 1 | 2; deliveryRequirement?: "repository_delivery" | "record_only"; userParticipantId?: string } = {}) {
    const stageCount = opts.stageCount ?? 1;
    const companyId = randomUUID();
    const reviewerAgentId = randomUUID();
    const implementerAgentId = randomUUID();
    const secondReviewerAgentId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const firstStageId = randomUUID();
    const secondStageId = randomUUID();
    const identifier = `${issuePrefix}-1`;
    const branchName = `${identifier}-test-branch`;
    const repoUrl = "https://github.com/TEA-Core/paperclip";
    const defaultRef = "fold/tea-patches-v2026.722.0";
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "cloud-user-1",
      status: "active",
      membershipRole: "owner",
      updatedAt: now,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Test Project",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: "/tmp/test",
      isPrimary: true,
      createdAt: now,
      updatedAt: now,
    });
    for (const [agentId, name] of [
      [reviewerAgentId, "Reviewer"],
      [implementerAgentId, "Implementer"],
      [secondReviewerAgentId, "SecondReviewer"],
    ] as const) {
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name,
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
    }
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: null,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: branchName,
      status: "active",
      cwd: "/tmp/test",
      repoUrl,
      baseRef: defaultRef,
      branchName,
      providerType: "git_worktree",
      providerRef: "/tmp/test",
      lastUsedAt: now,
      openedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    const firstParticipant = opts.userParticipantId
      ? { type: "user" as const, agentId: null, userId: opts.userParticipantId }
      : { type: "agent" as const, agentId: reviewerAgentId, userId: null };
    const stages = [
      {
        id: firstStageId,
        type: "review" as const,
        approvalsNeeded: 1 as const,
        participants: [firstParticipant],
      },
      ...(stageCount === 2
        ? [
            {
              id: secondStageId,
              type: "review" as const,
              approvalsNeeded: 1 as const,
              participants: [{ type: "agent" as const, agentId: secondReviewerAgentId, userId: null }],
            },
          ]
        : []),
    ];

    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier,
      issueNumber: 1,
      title: "Approval-closed card must still clear the delivery guard",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: reviewerAgentId,
      createdByUserId: "cloud-user-1",
      executionWorkspaceId,
      deliveryRequirement: opts.deliveryRequirement ?? "repository_delivery",
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages,
        returnAssigneeAgentId: implementerAgentId,
      },
      executionState: {
        status: "pending",
        currentStageId: firstStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: opts.userParticipantId
          ? { type: "user", agentId: null, userId: opts.userParticipantId }
          : { type: "agent", agentId: reviewerAgentId, userId: null },
        returnAssignee: { type: "agent", agentId: implementerAgentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: null,
        changesRequestedCount: 0,
      },
    });
    await db
      .update(executionWorkspaces)
      .set({ sourceIssueId: issueId })
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    // SUP-21902: recorded delivery merge commit for the Tier 2 origin guard.
    const metadata = { prNumber: 404, repository: "TEA-Core/paperclip", headRef: branchName, mergedAt: "2026-08-29T00:11:06Z", mergeCommitSha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" };
    await db.insert(issueWorkProducts).values({
      companyId, issueId, type: "pull_request", provider: "github",
      externalId: "TEA-Core/paperclip#404", title: "PR #404 TEA-Core/paperclip",
      url: "https://github.com/TEA-Core/paperclip/pull/404", status: "merged",
      reviewState: "none", isPrimary: true, healthStatus: "unknown",
      metadata: { ...metadata, serverProvenance: prDeliveryServerProvenance({ ...metadata, companyId, issueId, host: "github.com" }) },
      authorType: "user", authorUserId: "board-user-1",
    });

    return { companyId, reviewerAgentId, implementerAgentId, secondReviewerAgentId, issueId, identifier, firstStageId, secondStageId };
  }

  /**
   * ADR-103 M3 seed: a decomposed parent sitting on an ADR-072 close ladder whose
   * shape is incomplete (missing review:coder-LE, approval:exec-CTO out of order),
   * parked pending on the approval stage, over N laddered children plus an
   * optional `work-type:delivery` excluded child. The approval stage exists so
   * the SUP-15878 missing-approval-stage route probe does NOT preempt the guard
   * (it only preempts when the policy lacks an approval stage AND the laddered
   * count is >= 2). With the pointer on the approval stage a decision-carrying
   * close satisfies the review ladder and reaches mechanism D.
   */
  async function seedDecomposedCloseLadder(
    issuePrefix: string,
    opts: { ladderedChildren: number; excludedChildren: number; completedWorkflow?: boolean },
  ) {
    const companyId = randomUUID();
    const supportQaeAgentId = randomUUID();
    const coderLeAgentId = randomUUID();
    const execCtoAgentId = randomUUID();
    const implementerAgentId = randomUUID();
    const childReviewerAgentId = randomUUID();
    const parentIssueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const reviewStageId = randomUUID();
    const approvalStageId = randomUUID();
    const identifier = `${issuePrefix}-1`;
    const branchName = `${identifier}-test-branch`;
    const repoUrl = "https://github.com/TEA-Core/paperclip";
    const defaultRef = "fold/tea-patches-v2026.722.0";
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "cloud-user-1",
      status: "active",
      membershipRole: "owner",
      updatedAt: now,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Test Project",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: "/tmp/test",
      isPrimary: true,
      createdAt: now,
      updatedAt: now,
    });
    for (const [agentId, name] of [
      [supportQaeAgentId, "Support-QAE"],
      [coderLeAgentId, "coder-LE"],
      [execCtoAgentId, "exec-CTO"],
      [implementerAgentId, "Implementer"],
      [childReviewerAgentId, "ChildReviewer"],
    ] as const) {
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name,
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
    }
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: null,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: branchName,
      status: "active",
      cwd: "/tmp/test",
      repoUrl,
      baseRef: defaultRef,
      branchName,
      providerType: "git_worktree",
      providerRef: "/tmp/test",
      lastUsedAt: now,
      openedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(issues).values({
      id: parentIssueId,
      companyId,
      identifier,
      issueNumber: 1,
      title: "Decomposed parent with a shape-incomplete ADR-072 close ladder",
      status: opts.completedWorkflow ? "in_progress" : "in_review",
      priority: "medium",
      // completedWorkflow: every stage decided and the card back with its
      // implementer, so the implementer is the assignee holding no live stage.
      assigneeAgentId: opts.completedWorkflow ? implementerAgentId : execCtoAgentId,
      createdByUserId: "cloud-user-1",
      executionWorkspaceId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [
          {
            id: reviewStageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ type: "agent", agentId: supportQaeAgentId, userId: null }],
          },
          {
            id: approvalStageId,
            type: "approval",
            approvalsNeeded: 1,
            participants: [{ type: "agent", agentId: execCtoAgentId, userId: null }],
          },
        ],
        returnAssigneeAgentId: implementerAgentId,
      },
      executionState: opts.completedWorkflow ? {
        status: "completed",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: { type: "agent", agentId: implementerAgentId, userId: null },
        reviewRequest: null,
        completedStageIds: [reviewStageId, approvalStageId],
        skippedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: "approved",
        monitor: null,
        changesRequestedCount: 0,
      } : {
        status: "pending",
        currentStageId: approvalStageId,
        currentStageIndex: 1,
        currentStageType: "approval",
        currentParticipant: { type: "agent", agentId: execCtoAgentId, userId: null },
        returnAssignee: { type: "agent", agentId: implementerAgentId, userId: null },
        reviewRequest: null,
        completedStageIds: [reviewStageId],
        skippedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: null,
        changesRequestedCount: 0,
      },
    });
    await db
      .update(executionWorkspaces)
      .set({ sourceIssueId: parentIssueId })
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    // SUP-21902: recorded delivery merge commit for the Tier 2 origin guard.
    const metadata = { prNumber: 404, repository: "TEA-Core/paperclip", headRef: branchName, mergedAt: "2026-08-29T00:11:06Z", mergeCommitSha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" };
    await db.insert(issueWorkProducts).values({
      companyId, issueId: parentIssueId, type: "pull_request", provider: "github",
      externalId: "TEA-Core/paperclip#404", title: "PR #404 TEA-Core/paperclip",
      url: "https://github.com/TEA-Core/paperclip/pull/404", status: "merged",
      reviewState: "none", isPrimary: true, healthStatus: "unknown",
      metadata: { ...metadata, serverProvenance: prDeliveryServerProvenance({ ...metadata, companyId, issueId: parentIssueId, host: "github.com" }) },
      authorType: "user", authorUserId: "board-user-1",
    });

    const childIdentifiers: { id: string; identifier: string; excluded: boolean }[] = [];
    const totalChildren = opts.ladderedChildren + opts.excludedChildren;
    for (let i = 0; i < totalChildren; i += 1) {
      const excluded = i >= opts.ladderedChildren;
      const childId = randomUUID();
      const childStageId = randomUUID();
      const childIdentifier = `${issuePrefix}-${i + 2}`;
      await db.insert(issues).values({
        id: childId,
        companyId,
        identifier: childIdentifier,
        issueNumber: i + 2,
        parentId: parentIssueId,
        title: excluded ? "Delivery carrier child" : "Decomposed work child",
        status: "done",
        priority: "medium",
        originKind: "manual",
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            {
              id: childStageId,
              type: "review",
              approvalsNeeded: 1,
              participants: [{ type: "agent", agentId: childReviewerAgentId, userId: null }],
            },
          ],
          returnAssigneeAgentId: implementerAgentId,
        },
        executionState: {
          status: "completed",
          currentStageId: null,
          currentStageIndex: null,
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: null,
          reviewRequest: null,
          completedStageIds: [childStageId],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: "approved",
          monitor: null,
          changesRequestedCount: 0,
        },
      });
      childIdentifiers.push({ id: childId, identifier: childIdentifier, excluded });
    }

    if (opts.excludedChildren > 0) {
      const labelId = randomUUID();
      await db.insert(labels).values({
        id: labelId,
        companyId,
        name: "work-type:delivery",
        color: "#888888",
      });
      for (const child of childIdentifiers.filter((c) => c.excluded)) {
        await db.insert(issueLabels).values({ issueId: child.id, labelId, companyId });
      }
    }

    const ladderedChildIdentifiers = childIdentifiers.filter((c) => !c.excluded).map((c) => c.identifier);
    const excludedChildIdentifiers = childIdentifiers.filter((c) => c.excluded).map((c) => c.identifier);

    return {
      companyId,
      execCtoAgentId,
      implementerAgentId,
      parentIssueId,
      identifier,
      branchName,
      ladderedChildIdentifiers,
      excludedChildIdentifiers,
    };
  }

  /** A live open linked PR whose undismissed review is CHANGES_REQUESTED. */
  function mockChangesRequestedPr(identifier: string, branchName: string) {
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/graphql")) {
        return new Response(
          JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: "CHANGES_REQUESTED" } } } }),
          { status: 200 },
        );
      }
      if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
      if (url.includes("/pulls?")) {
        return new Response(
          JSON.stringify([
            {
              number: 42,
              draft: false,
              merged: false,
              merged_at: null,
              head: { ref: branchName },
              title: `${identifier}: the carrier PR`,
              body: null,
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes("/pulls/42")) {
        return new Response(JSON.stringify({ state: "open", head: { sha: "a".repeat(40) } }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });
  }

  function agentActor(companyId: string, agentId: string, runId: string): Express.Request["actor"] {
    return { type: "agent", agentId, companyId, source: "agent_key", runId };
  }

  async function seedRun(companyId: string, agentId: string, issueId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      // SUP-23490: the done-tier gate places a record-only observation inside
      // the closing run's lifetime (startedAt ?? createdAt); a run that closes
      // its own card has always started, so seed the start before the suites'
      // fixed probe instants (2026-11-04T09:15:00Z).
      startedAt: new Date("2026-11-04T09:00:00Z"),
      contextSnapshot: { issueId },
    });
    return runId;
  }

  async function statusOf(issueId: string) {
    const rows = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
    return rows[0]?.status;
  }

  async function auditRows(companyId: string, issueId: string, action: string) {
    return db
      .select({ action: activityLog.action, details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityId, issueId), eq(activityLog.action, action)));
  }

  const RECORD_ONLY_REVIEW_REASON =
    "Record-only participant review decision carried the close without consumer probe evidence";
  const RECORD_ONLY_DELIVERY_REASON =
    "Record-only delivery requirement: repository/PR delivery is not required; transition allowed";

  async function fullAuditRows(companyId: string, issueId: string) {
    return db
      .select({
        companyId: activityLog.companyId,
        actorType: activityLog.actorType,
        actorId: activityLog.actorId,
        action: activityLog.action,
        entityType: activityLog.entityType,
        entityId: activityLog.entityId,
        agentId: activityLog.agentId,
        runId: activityLog.runId,
        boardApiKeyId: activityLog.boardApiKeyId,
        responsibleUserId: activityLog.responsibleUserId,
        details: activityLog.details,
        createdAt: activityLog.createdAt,
      })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityId, issueId)))
      .orderBy(activityLog.createdAt, activityLog.action);
  }

  /** Branch is ahead of the default ref with no merged PR: nothing landed. */
  function mockUnmergedBranch() {
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
      if (url.includes("/pulls?")) return new Response(JSON.stringify([{ merged: false, merged_at: null }]), { status: 200 });
      if (url.includes("/commits/")) return new Response(JSON.stringify({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 404 });
    });
  }

  /** Nothing left to land. */
  function mockMergedBranch() {
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
      if (url.includes("/commits/")) return new Response(JSON.stringify({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 404 });
    });
  }

  it("a native reviewer is refused the approval PATCH and can still decide through the comment door", async () => {
    // Stated fold residual: upstream #20373's deferred native stage approval
    // is not adopted, so the native run that owns the task gets the finish
    // refusal on PATCH — and the sanctioned decision path that works on this
    // fork is the comment door, which decides the stage and closes with the
    // done-transition guards. No PATCH/finish ping-pong is required.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("NATLOOP");
    const runId = await seedRun(companyId, reviewerAgentId, issueId);
    await db.update(heartbeatRuns).set({ runtimeMode: "native" }).where(eq(heartbeatRuns.id, runId));
    await db.update(issues).set({ executionRunId: runId, checkoutRunId: runId }).where(eq(issues.id, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, runId);
    mockUnmergedBranch();

    const refused = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Approved: verified the heading and signup action." });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.details).toMatchObject({ code: "native_run_status_reported_by_finish", requestedStatus: "done" });
    expect(await statusOf(issueId)).toBe("in_review");
    expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);

    const branchName = `${identifier}-test-branch`;
    const headSha = "0123456701234567012345670123456701234567";
    await seedAuthorizedDeliveryReceipt(companyId, issueId, headSha, branchName, 42);
    certifiedDelivery.headSha = headSha;
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
      if (url.includes("/pulls?")) {
        return new Response(
          JSON.stringify([{ number: 42, draft: false, merged: false, merged_at: null, head: { ref: branchName }, title: `${identifier}: fix the thing`, body: null }]),
          { status: 200 },
        );
      }
      if (url.includes(`/pulls/42`)) return new Response(JSON.stringify({ head: { sha: headSha } }), { status: 200 });
      if (url.includes("/commits/")) return new Response(JSON.stringify({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }), { status: 200 });
      if (url.includes("/statuses/")) return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const decided = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({
        body: "## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the patched path on the PR head.",
      });
    expect(decided.status, JSON.stringify(decided.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");
    const decisions = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ outcome: "approved" });
  });

  it("PATCH: a final-stage approval on an UNMERGED branch now goes through (decision-carrying carve-out, SUP-13290)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D13185A");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockUnmergedBranch();

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Looks good.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint and it no longer regresses.",
      });

    // The approval arms the merge (armMergeOnApproval); blocking it on the
    // unmerged branch it is approving deadlocked the circuit (SUP-13207). The
    // delivery carve-out is intact (SUP-14367 kept it); the tier line above is
    // what now carries the close evidence.
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");

    const stateRows = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
    expect((stateRows[0]?.executionState as { lastDecisionOutcome?: string } | null)?.lastDecisionOutcome).toBe("approved");

    // The carve-out must be auditable: a skip row naming the exemption.
    const rows = await vi.waitFor(
      async () => {
        const found = await auditRows(companyId, issueId, "issue.done_transition_guard_skipped");
        if (found.length === 0) throw new Error("waiting for audit row");
        return found;
      },
      { timeout: 5000 },
    );
    expect(
      rows.some((r) => (r.details as Record<string, unknown>).skipReason === "ahead_by_no_merged_pr_decision_carried:3"),
    ).toBe(true);
  });

  it("PATCH: an already-done close cannot reuse its decision-carried skip to re-stamp completion", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D25669A");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockUnmergedBranch();

    const firstClose = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Looks good.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint and it no longer regresses.",
      });
    expect(firstClose.status, JSON.stringify(firstClose.body)).toBe(200);
    const firstSkips = await vi.waitFor(async () => {
      const found = await auditRows(companyId, issueId, "issue.done_transition_guard_skipped");
      if (found.length === 0) throw new Error("waiting for audit row");
      return found;
    });
    const [before] = await db
      .select({ completedAt: issues.completedAt })
      .from(issues)
      .where(eq(issues.id, issueId));

    const activeRunId = await seedRun(companyId, reviewerAgentId, issueId);
    await db.update(issues).set({ executionRunId: activeRunId }).where(eq(issues.id, issueId));
    currentActor = {
      type: "board",
      userId: "cloud-user-1",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
      runId: randomUUID(),
    };
    const repeatedClose = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Close the already-done card again.", interrupt: true });

    expect(repeatedClose.status, JSON.stringify(repeatedClose.body)).toBe(409);
    expect(repeatedClose.body.code).toBe("done_transition_already_done");
    const [after] = await db
      .select({ completedAt: issues.completedAt })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(after?.completedAt).toEqual(before?.completedAt);
    const [activeRun] = await db
      .select({ status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, activeRunId));
    expect(activeRun?.status).toBe("running");
    const comments = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comments.some((row) => row.body === "Close the already-done card again.")).toBe(false);
    const refusalComment = comments.find((row) => row.body.includes("done_transition_already_done"));
    expect(refusalComment?.body).toContain("Reopen the issue before closing it again");
    expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toEqual(firstSkips);
    const refusals = await auditRows(companyId, issueId, "issue.done_transition_refused");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.details).toMatchObject({
      code: "done_transition_already_done",
      actorId: "cloud-user-1",
      completedAt: before?.completedAt?.toISOString(),
    });

    const reopen = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "todo", comment: "Reopen for another delivery attempt." });
    expect(reopen.status, JSON.stringify(reopen.body)).toBe(200);
    await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
    const reclose = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Close again without a fresh approval or landed delivery." });

    expect(reclose.status, JSON.stringify(reclose.body)).toBe(409);
    expect(reclose.body.code).toBe("done_transition_missing_delivery");
    expect(reclose.body.details.decisionCarried).toBe(false);
    expect(await statusOf(issueId)).toBe("todo");
    expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toEqual(firstSkips);
  });

  it("PATCH: a final-stage PLAIN close (no decision) on an UNMERGED branch is still blocked (SUP-13290)", async () => {
    const { companyId, issueId, identifier } = await seedIssueAwaitingReview("D13185G");
    // SUP-14446 mechanism C: the seeded ladder (parked pending, no decisions) would
    // now be refused by the review-ladder guard before the delivery check. Null the
    // policy so this test keeps exercising the delivery guard in isolation.
    await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
    // A board close carries no execution-policy decision, so the carve-out must
    // not apply: the plain close still must land the branch first.
    currentActor = {
      type: "board",
      userId: "cloud-user-1",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
      runId: randomUUID(),
    };
    mockUnmergedBranch();

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Closed by the board, no decision attached." });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("done_transition_missing_delivery");
    expect(res.body.details.decisionCarried).toBe(false);
    expect(res.body.details.aheadBy).toBe(3);
    expect(await statusOf(issueId)).toBe("in_review");
  });

  it("PATCH: a final-stage approval that skips the guard still writes an activity_log row (census visibility)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D13185B");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    // A credential resolves so the SUP-21902 Tier 2 origin predicate can verify the
    // named probe head, but no remote is modeled beyond the commits API, so the
    // landed-branch probe stays unverifiable and the guard skips rather than
    // blocks. Before this fix the decision path wrote nothing here, which is
    // precisely why approval-closed cards never appeared in the SUP-13140 census.
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Looks good.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint and it no longer regresses.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");

    const rows = await vi.waitFor(
      async () => {
        const found = await auditRows(companyId, issueId, "issue.done_transition_guard_skipped");
        if (found.length === 0) throw new Error("waiting for audit row");
        return found;
      },
      { timeout: 5000 },
    );
    expect(rows).toHaveLength(1);
    expect((rows[0]?.details as Record<string, unknown>).decisionCarried).toBe(true);
    expect((rows[0]?.details as Record<string, unknown>).skipReason).toBeTruthy();
  });

  it("PATCH: a decision-carrying close without a tier declaration is rejected with 422 (SUP-14367)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D14367A");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockMergedBranch();

    // SUP-14367: the SUP-13290 carve-out scoped to the delivery guard only. A missing
    // tier declaration is a 422 on the decision-carrying path exactly as on the direct
    // path — and the waiver audit row must no longer exist.
    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Looks good.\n\nkind: review\ndecision: approved" });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("done_transition_missing_tier_declaration");
    expect(res.body.details.remedy).toContain('"Closed at Tier 2 (live): probe `<probe command>` head <probe head sha> post-merge: <post-merge predicate>"');
    // SUP-22801: the repository-delivery remedy stays merge-head-only — the
    // record-only grammar must not leak into it.
    expect(String(res.body.details.remedy)).not.toContain("record-only probe");
    expect(await statusOf(issueId)).toBe("in_review");

    const rows = await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped");
    expect(rows).toHaveLength(0);
  });

  it("PATCH: record_only participant close without probe evidence records its decision and audited skip (SUP-23347)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D23347A", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Reviewed the host repair and its verification record; no consumer probe exists.\n\nkind: review\ndecision: approved",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");
    const stateRows = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
    const state = stateRows[0]?.executionState as { completedStageIds?: string[]; lastDecisionOutcome?: string } | null;
    expect(state?.lastDecisionOutcome).toBe("approved");
    expect(state?.completedStageIds).toHaveLength(1);
    const decisions = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.stageId).toBe(state?.completedStageIds?.[0]);
    expect(decisions[0]?.actorAgentId).toBe(reviewerAgentId);
    expect(decisions[0]?.outcome).toBe("approved");
    expect(await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId))).toHaveLength(0);
    const rows = await vi.waitFor(async () => {
      const found = await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped");
      if (found.length === 0) throw new Error("waiting for audit row");
      return found;
    });
    expect(rows).toHaveLength(1);
    expect((rows[0]?.details as Record<string, unknown>).skipReason).toBe("record_only_review_decision");
    expect((rows[0]?.details as Record<string, unknown>).decisionCarried).toBe(true);
  });

  it("POST comment: record_only auto-approval without probe evidence records its decision and audited skip (SUP-23347)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D23347C", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({ body: "## Review: APPROVED\n\nReviewed the host repair and its verification record; no consumer probe exists." });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");
    const decisions = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.actorAgentId).toBe(reviewerAgentId);
    expect(decisions[0]?.outcome).toBe("approved");
    const rows = await vi.waitFor(async () => {
      const found = await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped");
      if (found.length === 0) throw new Error("waiting for audit row");
      return found;
    });
    expect(rows).toHaveLength(1);
    expect((rows[0]?.details as Record<string, unknown>).skipReason).toBe("record_only_review_decision");
    expect((rows[0]?.details as Record<string, unknown>).decisionCarried).toBe(true);
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(1);
    expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(1);
  });

  async function expectRecordOnlyReviewCloseEvidence(companyId: string, issueId: string, identifier: string) {
    const [stored] = await db
      .select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, issueId));
    const dispositionDetails = {
      disposition: "close_record_only",
      reason: RECORD_ONLY_REVIEW_REASON,
      actorUserId: null,
      executionWorkspaceId: stored?.executionWorkspaceId,
      beforeStatus: "in_review",
      afterStatus: "done",
      beforeStatusVersion: 0,
      afterStatusVersion: 1,
      commentId: null,
    };
    const closeRows = await fullAuditRows(companyId, issueId);
    const closeByAction = (action: string) =>
      closeRows.filter((row) => row.action === action).map(({ createdAt: _createdAt, ...rest }) => rest);
    expect(closeByAction("issue.record_only_disposition")).toEqual([{
      companyId,
      actorType: "system",
      actorId: "done-transition-guard",
      action: "issue.record_only_disposition",
      entityType: "issue",
      entityId: issueId,
      agentId: null,
      runId: null,
      boardApiKeyId: null,
      responsibleUserId: "cloud-user-1",
      details: dispositionDetails,
    }]);
    expect(closeByAction("issue.done_tier_declaration_skipped")).toEqual([{
      companyId,
      actorType: "system",
      actorId: "done-transition-guard",
      action: "issue.done_tier_declaration_skipped",
      entityType: "issue",
      entityId: issueId,
      agentId: null,
      runId: null,
      boardApiKeyId: null,
      responsibleUserId: "cloud-user-1",
      details: {
        identifier,
        reason: RECORD_ONLY_REVIEW_REASON,
        skipReason: "record_only_review_decision",
        decisionCarried: true,
      },
    }]);
    const guardSkips = closeByAction("issue.done_transition_guard_skipped");
    expect(guardSkips).toHaveLength(1);
    expect(guardSkips[0]).toEqual({
      companyId,
      actorType: "system",
      actorId: "done-transition-guard",
      action: "issue.done_transition_guard_skipped",
      entityType: "issue",
      entityId: issueId,
      agentId: null,
      runId: null,
      boardApiKeyId: null,
      responsibleUserId: "cloud-user-1",
      details: {
        identifier,
        reason: RECORD_ONLY_DELIVERY_REASON,
        skipReason: "record_only_delivery_skipped",
        branch: null,
        defaultRef: null,
        owner: null,
        repo: null,
        decisionCarried: true,
        source: "done_transition_guard",
      },
    });
    expect(closeRows
      .filter((row) => [
        "issue.done_tier_declaration_skipped",
        "issue.record_only_disposition",
        "issue.done_transition_guard_skipped",
      ].includes(row.action))
      .map((row) => row.action)).toEqual([
      "issue.done_tier_declaration_skipped",
      "issue.record_only_disposition",
      "issue.done_transition_guard_skipped",
    ]);
    const rowTs = (action: string) => closeRows.find((row) => row.action === action)?.createdAt;
    expect(new Date(String(rowTs("issue.done_transition_guard_skipped"))).getTime())
      .toBeGreaterThanOrEqual(new Date(String(rowTs("issue.done_tier_declaration_skipped"))).getTime());
    const feed = await activityService(db).forIssue(issueId, undefined, companyId);
    const feedDispositions = feed.filter((row) => row.action === "issue.record_only_disposition");
    expect(feedDispositions).toHaveLength(1);
    expect(feedDispositions[0]?.entityType).toBe("issue");
    expect(feedDispositions[0]?.details).toEqual(dispositionDetails);
  }

  it("PATCH: record_only review-decision close emits a record_only_disposition row with afterStatus done (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D27723A", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Reviewed the host repair and its verification record; no consumer probe exists.\n\nkind: review\ndecision: approved",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");
    await expectRecordOnlyReviewCloseEvidence(companyId, issueId, identifier);
  });

  it("PATCH: record_only disposition failure rolls back the review-decision close (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D27723D", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    const commentsBefore = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    await db.execute(sql.raw(
      "alter table activity_log add constraint activity_log_reject_record_only_disposition check (action <> 'issue.record_only_disposition') not valid",
    ));

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Reviewed the host repair and its verification record; no consumer probe exists.\n\nkind: review\ndecision: approved",
      });

    expect(res.status).toBe(500);
    expect(await statusOf(issueId)).toBe("in_review");
    expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toEqual(commentsBefore);
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped")).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(0);
    const checkFeed = await activityService(db).forIssue(issueId, undefined, companyId);
    expect(checkFeed.map((row) => row.action)).toEqual(["issue.patch_unhandled_error"]);
    expect(checkFeed[0]?.details).toEqual({
      identifier,
      errorClass: "Error",
      method: "PATCH",
      path: `/api/issues/${identifier}`,
    });
  });

  it("POST comment: record_only disposition failure rolls back the approval-comment close (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D27723E", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    await db.execute(sql.raw(
      "alter table activity_log add constraint activity_log_reject_record_only_disposition check (action <> 'issue.record_only_disposition') not valid",
    ));

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({ body: "## Review: APPROVED\n\nReviewed the host repair and its verification record; no consumer probe exists." });

    expect(res.status).toBe(500);
    expect(await statusOf(issueId)).toBe("in_review");
    expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped")).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(0);
    expect(await activityService(db).forIssue(issueId, undefined, companyId)).toEqual([]);
  });

  it("POST recovery resolve: record_only disposition failure rolls back the recovery close (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("D27723F", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    const runId = await seedRun(companyId, reviewerAgentId, issueId);
    const now = new Date();
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(),
      companyId,
      sourceIssueId: issueId,
      recoveryIssueId: null,
      kind: "missing_disposition",
      status: "active",
      ownerType: "agent",
      ownerAgentId: reviewerAgentId,
      ownerUserId: null,
      previousOwnerAgentId: null,
      returnOwnerAgentId: null,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: `missing-disposition:${issueId}`,
      evidence: { runId },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: null,
      monitorPolicy: null,
      attemptCount: 1,
      maxAttempts: null,
      timeoutAt: null,
      lastAttemptAt: now,
      outcome: null,
      resolutionNote: null,
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    currentActor = agentActor(companyId, reviewerAgentId, runId);
    await db.execute(sql.raw(
      "alter table activity_log add constraint activity_log_reject_record_only_disposition check (action <> 'issue.record_only_disposition') not valid",
    ));

    const res = await request(app)
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Reviewed the host repair and its verification record; no consumer probe exists.\n\nkind: review\ndecision: approved",
      });

    expect(res.status).toBe(500);
    expect(await statusOf(issueId)).toBe("in_review");
    expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped")).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(0);
    expect(await activityService(db).forIssue(issueId, undefined, companyId)).toEqual([]);
  });

  it("POST recovery resolve: record_only review-decision close emits disposition and skip rows (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D27723H", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    const runId = await seedRun(companyId, reviewerAgentId, issueId);
    const now = new Date();
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(),
      companyId,
      sourceIssueId: issueId,
      recoveryIssueId: null,
      kind: "missing_disposition",
      status: "active",
      ownerType: "agent",
      ownerAgentId: reviewerAgentId,
      ownerUserId: null,
      previousOwnerAgentId: null,
      returnOwnerAgentId: null,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: `missing-disposition:${issueId}`,
      evidence: { runId },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: null,
      monitorPolicy: null,
      attemptCount: 1,
      maxAttempts: null,
      timeoutAt: null,
      lastAttemptAt: now,
      outcome: null,
      resolutionNote: null,
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    currentActor = agentActor(companyId, reviewerAgentId, runId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Reviewed the host repair and its verification record; no consumer probe exists.\n\nkind: review\ndecision: approved",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");
    await expectRecordOnlyReviewCloseEvidence(companyId, issueId, identifier);
  });

  it("PATCH: board-declared record_only close writes exactly one guard-skip row (SUP-27723)", async () => {
    const { companyId, issueId, identifier } = await seedIssueAwaitingReview("D27723I", { deliveryRequirement: "record_only", userParticipantId: "cloud-user-1" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = {
      type: "board",
      userId: "cloud-user-1",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
    };
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Board verified the sweep evidence; closing on the live probe record.\n\nkind: review\ndecision: approved",
        doneTier: {
          tier: "tier2",
          probeEvidence: "record-only probe `curl -fsS https://ops.example.com/api/sweep/healthz` target https://ops.example.com observed 2026-11-04T09:15:00Z result: pass exit 0 the sweep consumption point served 42 fresh records",
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");
    expect(await auditRows(companyId, issueId, "issue.done_transition_tier2_close")).toHaveLength(1);
    const guardSkips = await auditRows(companyId, issueId, "issue.done_transition_guard_skipped");
    expect(guardSkips).toHaveLength(1);
    expect(guardSkips[0]?.details).toMatchObject({ decisionCarried: true });
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
  });

  it("POST comment: record_only review-decision close emits disposition and skip rows (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D27723R", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({ body: "## Review: APPROVED\n\nReviewed the host repair and its verification record; no consumer probe exists.\n\nkind: review\ndecision: approved" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");
    await expectRecordOnlyReviewCloseEvidence(companyId, issueId, identifier);
  });

  it("POST comment: board-declared record_only close writes exactly one guard-skip row (SUP-27723)", async () => {
    const { companyId, issueId, identifier } = await seedIssueAwaitingReview("D27723J", { deliveryRequirement: "record_only", userParticipantId: "cloud-user-1" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = {
      type: "board",
      userId: "cloud-user-1",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
    };
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({
        body: "## Review: APPROVED\n\nBoard verified the sweep evidence.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): record-only probe `curl -fsS https://ops.example.com/api/sweep/healthz` target https://ops.example.com observed 2026-11-04T09:15:00Z result: pass exit 0 the sweep consumption point served 42 fresh records",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");
    expect(await auditRows(companyId, issueId, "issue.done_transition_tier2_close")).toHaveLength(1);
    expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(1);
    expect(await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped")).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
  });

  it("POST recovery resolve: board-declared record_only close writes exactly one guard-skip row (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("D27723K", { deliveryRequirement: "record_only", userParticipantId: "cloud-user-1" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    const runId = await seedRun(companyId, reviewerAgentId, issueId);
    const now = new Date();
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(),
      companyId,
      sourceIssueId: issueId,
      recoveryIssueId: null,
      kind: "missing_disposition",
      status: "active",
      ownerType: "agent",
      ownerAgentId: reviewerAgentId,
      ownerUserId: null,
      previousOwnerAgentId: null,
      returnOwnerAgentId: null,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: `missing-disposition:${issueId}`,
      evidence: { runId },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: null,
      monitorPolicy: null,
      attemptCount: 1,
      maxAttempts: null,
      timeoutAt: null,
      lastAttemptAt: now,
      outcome: null,
      resolutionNote: null,
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    currentActor = {
      type: "board",
      userId: "cloud-user-1",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
    };
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");

    const res = await request(app)
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Board verified the sweep evidence; closing on the live probe record.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): record-only probe `curl -fsS https://ops.example.com/api/sweep/healthz` target https://ops.example.com observed 2026-11-04T09:15:00Z result: pass exit 0 the sweep consumption point served 42 fresh records",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");
    expect(await auditRows(companyId, issueId, "issue.done_transition_tier2_close")).toHaveLength(1);
    expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(1);
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
  });

  it("PATCH: ordinary board close writes exactly one guard-skip row and one bypass tier-skip row (SUP-27723)", async () => {
    const { companyId, issueId, identifier } = await seedIssueAwaitingReview("D27723L", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
    currentActor = {
      type: "board",
      userId: "cloud-user-1",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
    };

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Board closing; no declaration recorded." });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");
    const guardSkips = await auditRows(companyId, issueId, "issue.done_transition_guard_skipped");
    expect(guardSkips).toHaveLength(1);
    expect(guardSkips[0]?.details).toMatchObject({ decisionCarried: false, source: "done_transition_guard" });
    const tierSkips = await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped");
    expect(tierSkips).toHaveLength(1);
    expect(tierSkips[0]?.details).toMatchObject({ skipReason: "board_actor_bypass" });
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
  });

  it("POST comment: board seat approval without declaration writes exactly one guard-skip row (SUP-27723)", async () => {
    const { companyId, issueId, identifier } = await seedIssueAwaitingReview("D27723M", { deliveryRequirement: "record_only", userParticipantId: "cloud-user-1" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = {
      type: "board",
      userId: "cloud-user-1",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
    };

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({ body: "## Review: APPROVED\n\nBoard approves its own final review stage; no tier declaration recorded.\n\nkind: review\ndecision: approved" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");
    const guardSkips = await auditRows(companyId, issueId, "issue.done_transition_guard_skipped");
    expect(guardSkips).toHaveLength(1);
    expect(guardSkips[0]?.details).toMatchObject({ decisionCarried: true });
    const tierSkips = await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped");
    expect(tierSkips).toHaveLength(1);
    expect(tierSkips[0]?.details).toMatchObject({ skipReason: "board_actor_bypass" });
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
  });

  it("POST recovery resolve: ordinary board close writes exactly one guard-skip row (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("D27723N", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
    const runId = await seedRun(companyId, reviewerAgentId, issueId);
    const now = new Date();
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(),
      companyId,
      sourceIssueId: issueId,
      recoveryIssueId: null,
      kind: "missing_disposition",
      status: "active",
      ownerType: "agent",
      ownerAgentId: reviewerAgentId,
      ownerUserId: null,
      previousOwnerAgentId: null,
      returnOwnerAgentId: null,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: `missing-disposition:${issueId}`,
      evidence: { runId },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: null,
      monitorPolicy: null,
      attemptCount: 1,
      maxAttempts: null,
      timeoutAt: null,
      lastAttemptAt: now,
      outcome: null,
      resolutionNote: null,
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    currentActor = {
      type: "board",
      userId: "cloud-user-1",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
    };

    const res = await request(app)
      .post(`/api/issues/${issueId}/recovery-actions/resolve`)
      .send({
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Board closing; no declaration recorded.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");
    expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(1);
    const recoveryBypassTierSkips = await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped");
    expect(recoveryBypassTierSkips).toHaveLength(1);
    expect(recoveryBypassTierSkips[0]?.details).toMatchObject({ skipReason: "board_actor_bypass" });
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
  });

  async function rejectIssueUpdateAtCommit() {
    await db.execute(sql.raw(
      "create or replace function reject_issue_update_for_test() returns trigger as $$ begin raise exception 'forced commit failure for test'; end; $$ language plpgsql",
    ));
    await db.execute(sql.raw(
      "create constraint trigger issue_update_reject_for_test after update on issues deferrable initially deferred for each row execute function reject_issue_update_for_test()",
    ));
  }

  async function dropRejectIssueUpdate() {
    await db.execute(sql.raw("drop trigger if exists issue_update_reject_for_test on issues"));
    await db.execute(sql.raw("drop function if exists reject_issue_update_for_test()"));
  }

  async function issueStateOf(issueId: string) {
    const [row] = await db
      .select({ status: issues.status, statusVersion: issues.statusVersion, completedAt: issues.completedAt })
      .from(issues)
      .where(eq(issues.id, issueId));
    return row;
  }

  it("PATCH: commit failure after disposition insert rolls back the whole close (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D27723O", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    await rejectIssueUpdateAtCommit();
    try {
      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: "Reviewed the host repair and its verification record; no consumer probe exists.\n\nkind: review\ndecision: approved",
        });

      expect(res.status).toBe(500);
      expect(await issueStateOf(issueId)).toMatchObject({ status: "in_review", statusVersion: 0, completedAt: null });
      expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toHaveLength(0);
      expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
      expect(await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped")).toHaveLength(0);
      expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(0);
      const patchFeed = await activityService(db).forIssue(issueId, undefined, companyId);
      expect(patchFeed.map((row) => row.action)).toEqual(["issue.patch_unhandled_error"]);
      expect(patchFeed[0]).toMatchObject({
        companyId,
        actorType: "system",
        actorId: "issue-patch-error-recorder",
        entityType: "issue",
        entityId: issueId,
      });
      expect(patchFeed[0]?.details).toEqual({
        identifier,
        errorClass: "PostgresError",
        method: "PATCH",
        path: `/api/issues/${identifier}`,
      });
    } finally {
      await dropRejectIssueUpdate();
    }
  });

  it("POST comment: commit failure after disposition insert rolls back the approval-comment close (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D27723P", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    await rejectIssueUpdateAtCommit();
    try {
      const res = await request(app)
        .post(`/api/issues/${identifier}/comments`)
        .send({ body: "## Review: APPROVED\n\nReviewed the host repair and its verification record; no consumer probe exists." });

      expect(res.status).toBe(500);
      expect(await issueStateOf(issueId)).toMatchObject({ status: "in_review", statusVersion: 0, completedAt: null });
      expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toHaveLength(0);
      expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
      expect(await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped")).toHaveLength(0);
      expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(0);
      expect(await activityService(db).forIssue(issueId, undefined, companyId)).toEqual([]);
    } finally {
      await dropRejectIssueUpdate();
    }
  });

  it("POST recovery resolve: commit failure after disposition insert rolls back the recovery close (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("D27723Q", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    const runId = await seedRun(companyId, reviewerAgentId, issueId);
    const now = new Date();
    const actionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId,
      sourceIssueId: issueId,
      recoveryIssueId: null,
      kind: "missing_disposition",
      status: "active",
      ownerType: "agent",
      ownerAgentId: reviewerAgentId,
      ownerUserId: null,
      previousOwnerAgentId: null,
      returnOwnerAgentId: null,
      cause: "successful_run_missing_issue_disposition",
      fingerprint: `missing-disposition:${issueId}`,
      evidence: { runId },
      nextAction: "Choose a valid issue disposition.",
      wakePolicy: null,
      monitorPolicy: null,
      attemptCount: 1,
      maxAttempts: null,
      timeoutAt: null,
      lastAttemptAt: now,
      outcome: null,
      resolutionNote: null,
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    currentActor = agentActor(companyId, reviewerAgentId, runId);
    await rejectIssueUpdateAtCommit();
    try {
      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({
          outcome: "restored",
          sourceIssueStatus: "done",
          resolutionNote: "Reviewed the host repair and its verification record; no consumer probe exists.\n\nkind: review\ndecision: approved",
        });

      expect(res.status).toBe(500);
      expect(await issueStateOf(issueId)).toMatchObject({ status: "in_review", statusVersion: 0, completedAt: null });
      expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toHaveLength(0);
      expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
      expect(await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped")).toHaveLength(0);
      expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(0);
      expect(await activityService(db).forIssue(issueId, undefined, companyId)).toEqual([]);
      const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
      expect(action?.status).toBe("active");
    } finally {
      await dropRejectIssueUpdate();
    }
  });

  it("POST create: a deduplicated board done-create replay writes no additional close rows (SUP-27723)", async () => {
    const companyId = randomUUID();
    const now = new Date();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "D27723S" });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "cloud-user-1",
      status: "active",
      membershipRole: "owner",
      updatedAt: now,
    });
    const [project] = await db.insert(projects).values({
      id: randomUUID(),
      companyId,
      name: "Dedup",
      status: "active",
      createdAt: now,
      updatedAt: now,
    }).returning({ id: projects.id });
    currentActor = {
      type: "board",
      userId: "cloud-user-1",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
    };
    const key = randomUUID();
    const first = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Dedup close", status: "done", projectId: project!.id, deliveryRequirement: "record_only", idempotencyKey: key });

    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const createdId = (first.body as { id: string }).id;
    const replay = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Dedup retry", status: "done", projectId: project!.id, deliveryRequirement: "record_only", idempotencyKey: key });

    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body).toMatchObject({ id: createdId, deduplicated: true, deduplicationReason: "idempotency_key" });
    const tierSkips = await auditRows(companyId, createdId, "issue.done_tier_declaration_skipped");
    expect(tierSkips).toHaveLength(1);
    expect(tierSkips[0]?.details).toMatchObject({ skipReason: "board_actor_bypass" });
    expect(await auditRows(companyId, createdId, "issue.done_transition_guard_skipped")).toHaveLength(1);
    expect(await auditRows(companyId, createdId, "issue.record_only_disposition")).toHaveLength(0);
  });

  it("PATCH: repeating the close on an already done record_only card writes no extra disposition row (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D27723C", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    const first = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Reviewed the host repair and its verification record; no consumer probe exists.\n\nkind: review\ndecision: approved",
      });

    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(1);

    const second = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Close the already-done card again." });

    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect(second.body.code).toBe("done_transition_already_done");
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(1);
  });

  it("PATCH: repository_delivery decision close writes no record_only_disposition row (SUP-27723)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D27723B");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Looks good.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint and it no longer regresses.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");
    expect(await auditRows(companyId, issueId, "issue.record_only_disposition")).toHaveLength(0);
  });

  it("PATCH: record_only participant close without any comment still refuses (SUP-23347)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D23347D", { deliveryRequirement: "record_only" });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    const res = await request(app).patch(`/api/issues/${identifier}`).send({ status: "done" });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(await statusOf(issueId)).toBe("in_review");
    expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped")).toHaveLength(0);
  });

  it("PATCH: record_only participant close does not convert an unrelated landed-at-tip sha into a skip (SUP-23347)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D23347E", { deliveryRequirement: "record_only" });
    await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockMergedBranch();
    const unrelatedSha = "deadbeef".repeat(5);

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: `Looks good.\n\nkind: review\ndecision: approved\n\nClosed at Tier 1 (landed, not liveness-probed): landed-at-tip merge commit ${unrelatedSha}. Liveness unverified.`,
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("done_transition_missing_tier_declaration");
    expect(res.body.error).toContain("does not belong to this issue");
    expect(await statusOf(issueId)).toBe("in_review");
    expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped")).toHaveLength(0);
  });

  it.each(["agent", "system"] as const)("PATCH: resolved final preflight cannot authorize a legacy landing tainted by %s", async (taint) => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview(`F3${taint.toUpperCase()}`);
    const [product] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
    const metadata = { ...product!.metadata };
    delete metadata.serverProvenance;
    await db.update(issueWorkProducts).set({ metadata }).where(eq(issueWorkProducts.id, product!.id));
    await db.insert(activityLog).values([
      {
        companyId, actorType: "user", actorId: "board-user-1",
        action: "issue.work_product_created", entityType: "issue", entityId: issueId,
        details: { workProductId: product!.id },
      },
      {
        companyId, actorType: taint, actorId: taint === "agent" ? reviewerAgentId : "fixture-system",
        action: "issue.work_product_updated", entityType: "issue", entityId: issueId,
        details: { workProductId: product!.id, status: "merged" },
      },
    ]);
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockMergedBranch();
    const before = await db.select().from(issues).where(eq(issues.id, issueId));

    const res = await request(app).patch(`/api/issues/${identifier}`).send({
      status: "done",
      comment: "Final review.\n\nkind: review\ndecision: approved",
      doneTier: {
        tier: "tier1", reason: "Landing recorded; no consumer probe.",
        landing: { mode: "landedAtTip", mergeCommit: metadata.mergeCommitSha },
      },
    });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toContain("does not belong to this issue");
    const after = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after.map(({ updatedAt: _clock, ...row }) => row))
      .toEqual(before.map(({ updatedAt: _clock, ...row }) => row));
    expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toEqual([]);
  });

  it("PATCH: record_only board close without a participant decision still refuses mechanism C (SUP-23347)", async () => {
    const { companyId, issueId, identifier } = await seedIssueAwaitingReview("D23347B", { deliveryRequirement: "record_only" });
    currentActor = {
      type: "board",
      userId: "cloud-user-1",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
      runId: randomUUID(),
    };

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Board close without participant concurrence." });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("done_transition_missing_delivery");
    expect(res.body.details.mechanism).toBe("C");
    expect(res.body.details.decisionCarried).toBe(false);
    expect(await statusOf(issueId)).toBe("in_review");
    expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);
    expect(await auditRows(companyId, issueId, "issue.done_tier_declaration_skipped")).toHaveLength(0);
  });

  it("PATCH: a decision-carrying close carrying a verbatim tier line goes through (SUP-14367)", async () => {
    for (const [suffix, tierLine] of [
      [
        "T2",
        "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint and it no longer regresses.",
      ],
      [
        "T1",
        "Closed at Tier 1 (landed, not liveness-probed): landed-at-tip merge commit 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19. Liveness unverified.",
      ],
    ] as const) {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview(`D14367${suffix}`);
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockMergedBranch();

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: `Looks good.\n\nkind: review\ndecision: approved\n\n${tierLine}` });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
    }
  });

  it("PATCH: an approval that advances to a LATER stage resolves to in_review and is not delivery-guarded", async () => {
    // Guards key on the status the transition RESOLVES to. A requested `done` that the
    // policy redirects to `in_review` is not a close and must not be blocked by an
    // unmerged branch — otherwise the fix would wedge every multi-stage review.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D13185D", {
      stageCount: 2,
    });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockUnmergedBranch();

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Stage 1 approved.\n\nkind: review\ndecision: approved" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("in_review");
    // No delivery probe should have been made at all for a non-closing transition.
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("POST comment: auto-approval onto done on an UNMERGED branch now goes through (decision-carrying carve-out, SUP-13290)", async () => {
    // The comment auto-approval path is a second door onto `done` that runs the same
    // guards with the same decision: it is the same decision-carrying approval as the
    // PATCH door, so it gets the same carve-out (SUP-13207 direction B).
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D13185E");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockUnmergedBranch();

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({
        body: "## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the patched path on the PR head.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");
  });

  it("POST comment: record_only auto-approval closes without repository delivery (SUP-21258)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D21258A", { deliveryRequirement: "record_only" });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({
        body: "## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: wiki read-back verified.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");
    // SUP-22541: a record_only close makes exactly two read-only GETs — the
    // Tier-2 probe-head commits resolution and the live open-PR discovery —
    // so the strict form is the exact (method, URL) call list in order, not
    // not-called: any extra call, any non-GET method, any delivery endpoint,
    // or a missing read fails this assertion.
    const fetchCalls = mockGhFetch.mock.calls.map(([url, init]) => [
      String((init as RequestInit | undefined)?.method ?? "GET"),
      String(url),
    ]);
    expect(fetchCalls).toEqual([
      ["GET", "https://api.github.com/repos/TEA-Core/paperclip/commits/7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19"],
      ["GET", "https://api.github.com/repos/TEA-Core/paperclip/pulls?state=open&per_page=100"],
    ]);
  });

  it("PATCH: record_only close skips repository delivery; repository_delivery keeps it (SUP-21258)", async () => {
    for (const [prefix, deliveryRequirement, expectedStatus] of [
      ["D21258B", "record_only", 200],
      ["D21258C", "repository_delivery", 409],
    ] as const) {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview(prefix, { deliveryRequirement });
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockUnmergedBranch();

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe verified." });

      expect(res.status, JSON.stringify(res.body)).toBe(expectedStatus);
      expect(await statusOf(issueId)).toBe(expectedStatus === 200 ? "done" : "in_review");
      if (expectedStatus === 409) expect(res.body.code).toBe("done_transition_missing_delivery");
    }
  });

  // SUP-22801: record-only Tier 2 live evidence. A record_only card closes
  // through the shared done-tier evaluator with a machine-checkable
  // record-only probe declaration and no merge head, on both terminal doors
  // (PATCH and review auto-approval comment). Prose-only evidence is refused
  // naming the accepted form, and a repository_delivery card submitting the
  // record-only grammar is refused by name.
  const RECORD_ONLY_EVIDENCE =
    "record-only probe `curl -fsS https://ops.example.com/api/sweep/healthz` target https://ops.example.com observed 2026-11-04T09:15:00Z result: pass exit 0 the sweep consumption point served 42 fresh records";

  function mockNoOpenPulls() {
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/pulls?")) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify({}), { status: 404 });
    });
  }

  it("PATCH: record_only close with structured record-only Tier 2 evidence needs no merge head (SUP-22801)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D22801A", { deliveryRequirement: "record_only" });
    await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
    const runId = await seedRun(companyId, reviewerAgentId, issueId);
    currentActor = agentActor(companyId, reviewerAgentId, runId);
    mockNoOpenPulls();

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Sweep consumed; closing on live probe evidence.",
        doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");
    // A record-only close resolves no merge head: any GitHub call this door
    // makes stays a read-only GET and none touches a delivery commits
    // endpoint (observed: zero calls on this door).
    for (const [url, init] of mockGhFetch.mock.calls) {
      expect(String((init as RequestInit | undefined)?.method ?? "GET")).toBe("GET");
      expect(String(url)).not.toContain("/commits/");
    }
    // SUP-23490: the accepted close emits the machine record (SUP-23366) with
    // the cited observation AND the closing run identity beside it, so a
    // restated observation is detectable after the fact from the row alone.
    const tier2Rows = await vi.waitFor(
      async () => {
        const found = await auditRows(companyId, issueId, "issue.done_transition_tier2_close");
        if (found.length === 0) throw new Error("waiting for tier2 close audit row");
        return found;
      },
      { timeout: 5000 },
    );
    expect(tier2Rows).toHaveLength(1);
    expect(tier2Rows[0]?.details).toMatchObject({
      observed: "2026-11-04T09:15:00Z",
      tierForm: "record-only",
      closingRunId: runId,
      closingRunStartedAt: "2026-11-04T09:00:00.000Z",
    });
  });

  // SUP-25336: one canonical done-tier source per close. These reproduce the
  // SUP-23944 second request shape (a valid canonical record-only comment plus
  // prose-only structured probeEvidence) on every structured door. Before the
  // resolver, the structured input replaced the valid comment declaration and
  // the close 422'd as done_transition_missing_tier_declaration.
  describe("done-tier dual-source resolution (SUP-25336)", () => {
    const RECORD_ONLY_LINE = `Closed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}`;
    const PROSE_ONLY_EVIDENCE = "Re-ran the sweep probe and it passed; the consumption point is healthy.";

    async function seedRecordOnlyClose(prefix: string) {
      const seeded = await seedIssueAwaitingReview(prefix, { deliveryRequirement: "record_only" });
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, seeded.issueId));
      const runId = await seedRun(seeded.companyId, seeded.reviewerAgentId, seeded.issueId);
      currentActor = agentActor(seeded.companyId, seeded.reviewerAgentId, runId);
      mockNoOpenPulls();
      return { ...seeded, runId };
    }

    async function commentBodies(issueId: string) {
      const rows = await db
        .select({ body: issueComments.body })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      return rows.map((row) => row.body ?? "");
    }

    function expectNoDeliveryCommitLookup() {
      for (const [url, init] of mockGhFetch.mock.calls) {
        expect(String((init as RequestInit | undefined)?.method ?? "GET")).toBe("GET");
        expect(String(url)).not.toContain("/commits/");
      }
    }

    function expectDualSourceConflict(res: request.Response) {
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_tier_dual_source_conflict");
      expect(res.body.details).toMatchObject({
        conflicts: expect.arrayContaining(["sources_not_equivalent"]),
        sources: {
          comment: { status: "valid", declarationCount: 1 },
          structured: { tier: "tier2" },
        },
        remedy: expect.stringContaining("Send exactly one done-tier source"),
      });
      // The conflict never echoes the probe command.
      expect(JSON.stringify(res.body)).not.toContain("curl -fsS");
    }

    it("PATCH: the SUP-23944 shape is refused with the typed conflict and nothing is written", async () => {
      const { companyId, issueId, identifier } = await seedRecordOnlyClose("D25336A");
      const before = await statusOf(issueId);

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: `Sweep consumed; closing on live probe evidence.\n\n${RECORD_ONLY_LINE}`,
          doneTier: { tier: "tier2", probeEvidence: PROSE_ONLY_EVIDENCE },
        });

      expectDualSourceConflict(res);
      expect(res.body.details.sources.structured.status).toBe("malformed");
      expect(await statusOf(issueId)).toBe(before);
      expect(await statusOf(issueId)).not.toBe("done");
      expect((await commentBodies(issueId)).filter((body) => body.includes("Sweep consumed"))).toHaveLength(0);
      expect(await auditRows(companyId, issueId, "issue.done_transition_tier2_close")).toHaveLength(0);
      const refused = await auditRows(companyId, issueId, "issue.done_transition_refused");
      expect(refused.map((row) => row.details)).toEqual([
        expect.objectContaining({
          code: "done_tier_dual_source_conflict",
          httpStatus: 422,
          door: "patch",
          conflicts: ["structured_declaration_malformed", "sources_not_equivalent"],
        }),
      ]);
    });

    it("PATCH: a conflict never echoes free-text declaration fields in the response or the refusal audit", async () => {
      const { companyId, issueId, identifier } = await seedRecordOnlyClose("D25336L");
      const leakyLine =
        "Closed at Tier 2 (live): record-only probe `probe-cmd` target svc-sk-live-LEAK-target observed 2026-11-04T09:15:00Z result: pass ran curl -H Authorization: Bearer sk-live-LEAK-predicate";

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: `Sweep consumed.\n\n${leakyLine}`,
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });

      expectDualSourceConflict(res);
      const refused = await auditRows(companyId, issueId, "issue.done_transition_refused");
      expect(refused).toHaveLength(1);
      for (const serialized of [JSON.stringify(res.body), JSON.stringify(refused)]) {
        expect(serialized).not.toContain("sk-live-LEAK");
        expect(serialized).not.toContain("Authorization");
      }
      expect((await commentBodies(issueId)).filter((body) => body.includes("Sweep consumed"))).toHaveLength(0);
    });

    it("PATCH: a different record-only observation time is refused, never silently replaced", async () => {
      const { issueId, identifier } = await seedRecordOnlyClose("D25336B");
      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: `Sweep consumed.\n\n${RECORD_ONLY_LINE}`,
          doneTier: {
            tier: "tier2",
            probeEvidence: RECORD_ONLY_EVIDENCE.replace("2026-11-04T09:15:00Z", "2026-11-04T09:16:00Z"),
          },
        });
      expectDualSourceConflict(res);
      expect(res.body.details.differingFields).toEqual(["observedStart"]);
      expect(await statusOf(issueId)).not.toBe("done");
    });

    it("PATCH: Tier 2 with a reason is still a schema 400", async () => {
      const { issueId, identifier } = await seedRecordOnlyClose("D25336C");
      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: `Sweep consumed.\n\n${RECORD_ONLY_LINE}`,
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE, reason: "probe passed" },
        });
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(await statusOf(issueId)).not.toBe("done");
    });

    it("PATCH: an exactly equivalent dual source closes with the original comment and one declaration", async () => {
      const { companyId, issueId, identifier, runId } = await seedRecordOnlyClose("D25336D");
      const comment = `Sweep consumed; closing on live probe evidence.\n\n${RECORD_ONLY_LINE}`;

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment,
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
      const persisted = (await commentBodies(issueId)).filter((body) => body.includes("Sweep consumed"));
      expect(persisted).toEqual([comment]);
      expect(persisted[0]!.split("\n").filter((line) => line.startsWith("Closed at Tier"))).toHaveLength(1);
      expectNoDeliveryCommitLookup();
      const tier2Rows = await vi.waitFor(
        async () => {
          const found = await auditRows(companyId, issueId, "issue.done_transition_tier2_close");
          if (found.length === 0) throw new Error("waiting for tier2 close audit row");
          return found;
        },
        { timeout: 5000 },
      );
      expect(tier2Rows).toHaveLength(1);
      expect(tier2Rows[0]?.details).toMatchObject({
        observed: "2026-11-04T09:15:00Z",
        tierForm: "record-only",
        closingRunId: runId,
      });
    });

    it("PATCH: a comment-only canonical record-only close still closes with no merge head", async () => {
      const { companyId, issueId, identifier, runId } = await seedRecordOnlyClose("D25336E");
      const comment = `Sweep consumed.\n\n${RECORD_ONLY_LINE}`;

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
      expect((await commentBodies(issueId)).filter((body) => body.includes("Sweep consumed"))).toEqual([comment]);
      expectNoDeliveryCommitLookup();
      const tier2Rows = await vi.waitFor(
        async () => {
          const found = await auditRows(companyId, issueId, "issue.done_transition_tier2_close");
          if (found.length === 0) throw new Error("waiting for tier2 close audit row");
          return found;
        },
        { timeout: 5000 },
      );
      expect(tier2Rows[0]?.details).toMatchObject({ tierForm: "record-only", closingRunId: runId, observed: "2026-11-04T09:15:00Z" });
    });

    it("POST comment: auto-approval with the SUP-23944 shape is refused with the typed conflict and nothing is written", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview("D25336F", { deliveryRequirement: "record_only" });
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockNoOpenPulls();

      const res = await request(app)
        .post(`/api/issues/${identifier}/comments`)
        .send({
          body: `## Review: APPROVED\n\nShip it.\n\n${RECORD_ONLY_LINE}`,
          doneTier: { tier: "tier2", probeEvidence: PROSE_ONLY_EVIDENCE },
        });

      expectDualSourceConflict(res);
      expect(await statusOf(issueId)).toBe("in_review");
      expect((await commentBodies(issueId)).filter((body) => body.startsWith("## Review: APPROVED"))).toHaveLength(0);
      const decisions = await db
        .select({ body: issueExecutionDecisions.body })
        .from(issueExecutionDecisions)
        .where(eq(issueExecutionDecisions.issueId, issueId));
      expect(decisions).toHaveLength(0);
      const refused = await auditRows(companyId, issueId, "issue.done_transition_refused");
      expect(refused.map((row) => row.details)).toEqual([
        expect.objectContaining({ code: "done_tier_dual_source_conflict", door: "comment_auto_approval" }),
      ]);
    });

    it("POST comment: a conflicting interrupt+approval comment cancels no run and writes nothing", async () => {
      const { companyId, reviewerAgentId, issueId, identifier, firstStageId, implementerAgentId } =
        await seedIssueAwaitingReview("D25336I", { deliveryRequirement: "record_only" });
      const boardParticipant = { type: "user" as const, agentId: null, userId: "cloud-user-1" };
      const liveRunId = await seedRun(companyId, reviewerAgentId, issueId);
      await db
        .update(issues)
        .set({
          executionRunId: liveRunId,
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            stages: [{ id: firstStageId, type: "review", approvalsNeeded: 1, participants: [boardParticipant] }],
            returnAssigneeAgentId: implementerAgentId,
          },
          executionState: {
            status: "pending",
            currentStageId: firstStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: boardParticipant,
            returnAssignee: { type: "agent", agentId: implementerAgentId, userId: null },
            reviewRequest: null,
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            monitor: null,
            changesRequestedCount: 0,
          },
        })
        .where(eq(issues.id, issueId));
      currentActor = {
        type: "board",
        userId: "cloud-user-1",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
        runId: randomUUID(),
      };
      mockNoOpenPulls();

      const res = await request(app)
        .post(`/api/issues/${identifier}/comments`)
        .send({
          body: `## Review: APPROVED\n\nShip it.\n\n${RECORD_ONLY_LINE}`,
          interrupt: true,
          doneTier: { tier: "tier2", probeEvidence: PROSE_ONLY_EVIDENCE },
        });

      expectDualSourceConflict(res);
      const runRows = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, liveRunId));
      expect(runRows[0]?.status).toBe("running");
      expect(await auditRows(companyId, liveRunId, "heartbeat.cancelled")).toHaveLength(0);
      expect(await statusOf(issueId)).toBe("in_review");
      expect((await commentBodies(issueId)).filter((body) => body.startsWith("## Review: APPROVED"))).toHaveLength(0);
      expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(0);
      const refused = await auditRows(companyId, issueId, "issue.done_transition_refused");
      expect(refused.map((row) => row.details)).toEqual([
        expect.objectContaining({ code: "done_tier_dual_source_conflict", door: "comment_auto_approval" }),
      ]);
    });

    it("POST comment: auto-approval with an exactly equivalent dual source closes and keeps one declaration", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview("D25336G", { deliveryRequirement: "record_only" });
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockNoOpenPulls();
      const body = `## Review: APPROVED\n\nShip it.\n\n${RECORD_ONLY_LINE}`;

      const res = await request(app)
        .post(`/api/issues/${identifier}/comments`)
        .send({ body, doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE } });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await statusOf(issueId)).toBe("done");
      expect((await commentBodies(issueId)).filter((entry) => entry.startsWith("## Review: APPROVED"))).toEqual([body]);
      expectNoDeliveryCommitLookup();
      const tier2Rows = await vi.waitFor(
        async () => {
          const found = await auditRows(companyId, issueId, "issue.done_transition_tier2_close");
          if (found.length === 0) throw new Error("waiting for tier2 close audit row");
          return found;
        },
        { timeout: 5000 },
      );
      expect(tier2Rows[0]?.details).toMatchObject({ tierForm: "record-only", closingRunId: runId, observed: "2026-11-04T09:15:00Z" });
    });
  });

  describe("record-only pass contradictions", () => {
    it("PATCH refuses a pass with only decision counters and records a missing-counter refusal", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview("DPROBECOUNTERS", { deliveryRequirement: "record_only" });
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockNoOpenPulls();
      const probeEvidence = RECORD_ONLY_EVIDENCE.replace(
        /result: pass .+$/, "result: pass overrides=0 armed=0",
      );

      const res = await request(app).patch(`/api/issues/${identifier}`).send({
        status: "done", doneTier: { tier: "tier2", probeEvidence },
      });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_record_only_probe_missing_counter");
      expect(res.body.details?.remedy).toContain("exit 0");
      const refusals = await auditRows(companyId, issueId, "issue.done_transition_refused");
      expect(refusals).toHaveLength(1);
      expect(refusals[0]?.details).toMatchObject({
        code: "done_transition_record_only_probe_missing_counter", httpStatus: 422,
      });
      expect(await statusOf(issueId)).toBe("in_review");
      expect(await auditRows(companyId, issueId, "issue.done_transition_tier2_close")).toHaveLength(0);
    });

    it.each([
      ["exit_nonzero", "exit 2"],
      ["exit_nonzero", "exited 2"],
      ["failed_positive", "failed=1"],
      ["failed_invalid_count", "failed=1e-400"],
      ["scanned_zero", "scanned=0"],
    ])("PATCH refuses %s without a terminal write or green audit", async (marker, prose) => {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview(`D25007R${marker.replaceAll("_", "").toUpperCase()}${prose.length}`, { deliveryRequirement: "record_only" });
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockNoOpenPulls();

      const res = await request(app).patch(`/api/issues/${identifier}`).send({
        status: "done",
        comment: `Closed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}; ${prose}`,
      });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_record_only_probe_contradiction");
      expect(res.body.error).toContain(marker);
      expect(res.body.error).toContain("record-only probe `<probe command>`");
      const refusals = await auditRows(companyId, issueId, "issue.done_transition_refused");
      expect(refusals).toHaveLength(1);
      expect(refusals[0]?.details).toMatchObject({
        code: "done_transition_record_only_probe_contradiction",
        httpStatus: 422,
      });
      expect(res.body.details?.remedy).toContain("Close with result: fail and the observed nonzero exit");
      expect(await statusOf(issueId)).toBe("in_review");
      expect(await auditRows(companyId, issueId, "issue.done_transition_tier2_close")).toHaveLength(0);
    });

    it.each(["clean probe", "exit criteria met; exit 0; exited 0; failed=0; scanned=42", "anon request refused 401; failed closed on anon request", "armed=0; --vet=1 --repo=acme/app REFUSED missing approval status; --vet=2 --repo=acme/web REFUSED missing approval status"])(
      "PATCH closes honest evidence at Tier 2 and records its class: %s",
      async (prose) => {
        const { companyId, reviewerAgentId, issueId, identifier } =
          await seedIssueAwaitingReview(`D25007C${prose.length}`, { deliveryRequirement: "record_only" });
        await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
        const runId = await seedRun(companyId, reviewerAgentId, issueId);
        currentActor = agentActor(companyId, reviewerAgentId, runId);
        mockNoOpenPulls();
        const probeEvidence = `${RECORD_ONLY_EVIDENCE}; ${prose}`;

        const res = await request(app).patch(`/api/issues/${identifier}`).send({
          status: "done", doneTier: { tier: "tier2", probeEvidence },
        });

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(await statusOf(issueId)).toBe("done");
        const rows = await auditRows(companyId, issueId, "issue.done_transition_tier2_close");
        expect(rows).toHaveLength(1);
        expect(rows[0]?.details).toMatchObject({
          tierForm: "record-only", probeEvidence, closingRunId: runId,
        });
      },
    );

    it.each([
      ["approve", approveOnIssue, "answered"],
      ["reject", rejectOnIssue, "rejected"],
    ] as const)("headless %s resumes a started issue with a pending failed-probe notice", async (decision, resolve, resolution) => {
      const companyPrefix = `D25007${decision.toUpperCase()}`;
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview(companyPrefix, { deliveryRequirement: "record_only" });
      await db.update(issues).set({
        executionPolicy: null,
        executionState: null,
        startedAt: new Date("2026-11-04T09:00:00Z"),
      }).where(eq(issues.id, issueId));
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockNoOpenPulls();
      const probeEvidence = RECORD_ONLY_EVIDENCE.replace(
        /result: pass .+$/,
        "result: fail scan exit 2 scanned=0 failed=4 token unavailable",
      );
      const close = await request(app).patch(`/api/issues/${identifier}`).send({
        status: "done", doneTier: { tier: "tier2", probeEvidence },
      });
      expect(close.status, JSON.stringify(close.body)).toBe(200);

      await db.update(issues).set({ status: "blocked", completedAt: null }).where(eq(issues.id, issueId));
      const [question] = await db.insert(issueThreadInteractions).values({
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy: "wake_assignee",
        createdByAgentId: reviewerAgentId,
        payload: { version: 1, questions: [{ id: "input", prompt: "Continue?", selectionMode: "single",
          required: true, options: [{ id: "yes", label: "Yes" }] }] },
      }).returning({ id: issueThreadInteractions.id });
      let statusAtWake: string | undefined;
      const onWakeAssignee = vi.fn(async (wake: { issueId: string }) => {
        statusAtWake = await statusOf(wake.issueId);
      });
      const result = await resolve(db, issueId, {
        companyId,
        companyName: "Test",
        companyPrefix,
        agentIdentityPolicy: "open_local_profiles",
        principalType: "local_trusted",
        userId: null,
        agentId: null,
        agentName: null,
        agentRole: null,
        actorProfile: null,
        scopes: null,
        isInstanceAdmin: true,
        responsibleUserId: null,
      }, { interactionId: question!.id }, { onWakeAssignee });

      expect(result.status).toBe(resolution);
      expect(onWakeAssignee).toHaveBeenCalledWith(expect.objectContaining({
        issueId,
        assigneeAgentId: reviewerAgentId,
        interactionStatus: resolution,
      }));
      expect(statusAtWake).toBe("in_progress");
      const pending = await db.select({
        continuationPolicy: issueThreadInteractions.continuationPolicy,
      }).from(issueThreadInteractions).where(and(
        eq(issueThreadInteractions.issueId, issueId), eq(issueThreadInteractions.status, "pending"),
      ));
      expect(pending).toEqual([{ continuationPolicy: "none" }]);
    });

    it("PATCH accepts result: fail with a nonzero exit and writes a board acknowledge card", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview("D25007F", { deliveryRequirement: "record_only" });
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockNoOpenPulls();
      const probeEvidence = RECORD_ONLY_EVIDENCE.replace(
        /result: pass .+$/,
        "result: fail scan exit 2 scanned=0 failed=4 token unavailable",
      );

      const res = await request(app).patch(`/api/issues/${identifier}`).send({
        status: "done", doneTier: { tier: "tier2", probeEvidence },
      });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
      const rows = await auditRows(companyId, issueId, "issue.done_transition_tier2_close");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.details).toMatchObject({
        tierForm: "record-only",
        probeOutcome: "fail",
        failureMarker: "exit_nonzero",
        closingRunId: runId,
      });
      const notices = await db.select({
        id: issueThreadInteractions.id,
        kind: issueThreadInteractions.kind,
        status: issueThreadInteractions.status,
        continuationPolicy: issueThreadInteractions.continuationPolicy,
        summary: issueThreadInteractions.summary,
      }).from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issueId));
      expect(notices).toEqual([expect.objectContaining({
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy: "none",
        summary: expect.stringContaining("exit_nonzero"),
      })]);
      const [doneIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
      const interactionService = issueThreadInteractionService(db);
      const noticeId = notices[0]!.id;
      const [singleIssue, multiIssue, byId] = await Promise.all([
        interactionService.listForIssue(issueId),
        interactionService.listForIssues(companyId, [doneIssue!]),
        interactionService.listByIds(companyId, [noticeId]),
      ]);
      for (const notice of [
        singleIssue.find((interaction) => interaction.id === noticeId),
        multiIssue.get(issueId)?.find((interaction) => interaction.id === noticeId),
        byId.get(noticeId),
      ]) {
        expect(notice).toMatchObject({
          status: "pending",
          payload: { submitLabel: "Acknowledge" },
        });
      }
      await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
      const executionInputs = await db.select({ id: issueThreadInteractions.id })
        .from(issueThreadInteractions).where(and(
          eq(issueThreadInteractions.issueId, issueId),
          eq(issueThreadInteractions.status, "pending"),
          activeIssueInteractionCondition(),
        ));
      expect(executionInputs).toEqual([]);
      const [reopenedIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
      const repairBeforeAnswer = await collectDispositionRepairSourceState(db, { issue: reopenedIssue! });
      expect(repairBeforeAnswer.hasDurableWaitingPath).toBe(false);

      currentActor = {
        type: "board",
        userId: "cloud-user-1",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
      };
      const heldPayload = { issueId, executionWait: { reason: "decision_pending" } };
      const [heldWake] = await db.insert(agentWakeupRequests).values({
        companyId,
        agentId: reviewerAgentId,
        source: "test",
        status: "deferred_issue_execution",
        payload: heldPayload,
      }).returning({ id: agentWakeupRequests.id });
      const acknowledgement = await request(app)
        .post(`/api/issues/${identifier}/interactions/${notices[0]!.id}/respond`)
        .send({ answers: [{ questionId: "acknowledge", optionIds: ["acknowledge"] }] });
      expect(acknowledgement.status, JSON.stringify(acknowledgement.body)).toBe(200);
      expect(acknowledgement.body.status).toBe("answered");
      const repairAfterAnswer = await collectDispositionRepairSourceState(db, { issue: reopenedIssue! });
      expect(repairAfterAnswer.fingerprint).toBe(repairBeforeAnswer.fingerprint);
      await db.insert(issueThreadInteractions).values({
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        createdByAgentId: reviewerAgentId,
        idempotencyKey: "record-only-probe-fail:caller-key",
        payload: { version: 1, questions: [{ id: "input", prompt: "What should I use?", selectionMode: "single",
          required: true, options: [{ id: "first", label: "First" }] }] },
      });
      const repairWithCallerQuestion = await collectDispositionRepairSourceState(db, { issue: reopenedIssue! });
      expect(repairWithCallerQuestion.hasDurableWaitingPath).toBe(true);
      expect(repairWithCallerQuestion.fingerprint).not.toBe(repairBeforeAnswer.fingerprint);
      expect(await statusOf(issueId)).toBe("in_progress");
      const [wakeAfterAnswer] = await db.select({
        status: agentWakeupRequests.status,
        payload: agentWakeupRequests.payload,
      }).from(agentWakeupRequests).where(eq(agentWakeupRequests.id, heldWake!.id));
      expect(wakeAfterAnswer).toEqual({ status: "deferred_issue_execution", payload: heldPayload });
      expect(await db.select().from(issueQuestionResponseDeliveries)
        .where(eq(issueQuestionResponseDeliveries.interactionId, notices[0]!.id))).toEqual([]);
    });

    it("PATCH refuses result: fail that keeps a passing exit", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview("D25007G", { deliveryRequirement: "record_only" });
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockNoOpenPulls();

      const res = await request(app).patch(`/api/issues/${identifier}`).send({
        status: "done", doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE.replace("result: pass", "result: fail") },
      });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_record_only_probe_contradiction");
      expect(await statusOf(issueId)).toBe("in_review");
      expect(await auditRows(companyId, issueId, "issue.done_transition_tier2_close")).toHaveLength(0);
      expect(await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.issueId, issueId))).toHaveLength(0);
    });

    it.each([
      [1, "scanned=0, failed=4 because required check-run App token was unavailable"],
      [2, "scan failed closed with exit 2 in all four repos due unavailable GH_CI_ONLY_TOKEN/GH_TOKEN"],
      [4, "scan failed with exit 2 due to missing check-run App token"],
      [5, "all four scans exited 2 because the CheckRun App token is unavailable"],
      [6, "scan executed but failed closed (exit 2; scanned=0, failed=4, check-run App token unavailable)"],
      [7, "exited 2 with check-run App token unavailable for all four repositories (scan failure recorded, not a clean scan)"],
    ])("PATCH refuses recurrence case %s: %s", async (index, prose) => {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview(`D25007N${index}`, { deliveryRequirement: "record_only" });
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockNoOpenPulls();

      const res = await request(app).patch(`/api/issues/${identifier}`).send({
        status: "done",
        comment: `Closed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}; ${prose}`,
      });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_record_only_probe_contradiction");
      expect(await statusOf(issueId)).toBe("in_review");
      expect(await auditRows(companyId, issueId, "issue.done_transition_tier2_close")).toHaveLength(0);
    });

    it("PATCH accepts a clean recurrence scan with separate REFUSED-vet lines", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview("D25007NC", { deliveryRequirement: "record_only" });
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockNoOpenPulls();
      const probeEvidence = RECORD_ONLY_EVIDENCE.replace(
        "the sweep consumption point served 42 fresh records",
        "scanned=4 failed=0 matched=29 armed=0 exit 0",
      );

      const res = await request(app).patch(`/api/issues/${identifier}`).send({
        status: "done",
        comment: `Closed at Tier 2 (live): ${probeEvidence}\n\nVet: REFUSED missing paperclip/approved; exit 1`,
      });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
      const rows = await auditRows(companyId, issueId, "issue.done_transition_tier2_close");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.details).toMatchObject({ tierForm: "record-only", probeEvidence, closingRunId: runId });
    });
  });

  it("PATCH: record_only close citing an observation predating the closing run is refused as a restatement (SUP-23490)", async () => {
    // The SUP-22817 shape: the closing run started AFTER the cited observation
    // (here 5 minutes after, matching the real restatement), so the cited
    // liveness cannot belong to the run that is closing. Negative control for
    // the lifetime gate: the guard refuses with the restatement reason.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D23490A", { deliveryRequirement: "record_only" });
    await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: reviewerAgentId,
      status: "running",
      startedAt: new Date("2026-11-04T09:20:00Z"),
      contextSnapshot: { issueId },
    });
    currentActor = agentActor(companyId, reviewerAgentId, runId);
    mockNoOpenPulls();

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Closing.",
        doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("done_transition_missing_tier_declaration");
    expect(String(res.body.error)).toContain("predates the closing run");
    expect(String(res.body.error)).toContain(runId);
    expect(await statusOf(issueId)).toBe("in_review");
  });

  it("PATCH: without a run id header the issue's own checkout run attributes the close and its lifetime gate fires (SUP-23490)", async () => {
    // The run id header is optional on agent requests. The cross-issue run
    // context gate resolves the same fallback (header, else the issue's
    // checkout run) and would let the write through, while the tier guard used
    // to receive only the header value — so a header-less close escaped the
    // lifetime gate entirely. The door now passes the resolved closing run, and
    // here that checkout run started AFTER the cited observation: refused as a
    // restatement.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D23490C", { deliveryRequirement: "record_only" });
    const checkoutRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: checkoutRunId,
      companyId,
      agentId: reviewerAgentId,
      status: "running",
      invocationSource: "self_declared",
      startedAt: new Date("2026-11-04T09:20:00Z"),
      contextSnapshot: { issueId },
    });
    await db.update(issues).set({ executionPolicy: null, executionState: null, checkoutRunId }).where(eq(issues.id, issueId));
    currentActor = { type: "agent", agentId: reviewerAgentId, companyId, source: "agent_key", runId: undefined };
    mockNoOpenPulls();

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Closing.",
        doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("done_transition_missing_tier_declaration");
    expect(String(res.body.error)).toContain("predates the closing run");
    expect(String(res.body.error)).toContain(checkoutRunId);
    expect(await statusOf(issueId)).toBe("in_review");
  });

  it("POST comment: without a run id header the issue's checkout run attributes the approval close and its lifetime gate fires (SUP-23490)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D23490E", { deliveryRequirement: "record_only" });
    const checkoutRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: checkoutRunId,
      companyId,
      agentId: reviewerAgentId,
      status: "running",
      invocationSource: "self_declared",
      startedAt: new Date("2026-11-04T09:20:00Z"),
      contextSnapshot: { issueId },
    });
    await db.update(issues).set({ checkoutRunId }).where(eq(issues.id, issueId));
    currentActor = { type: "agent", agentId: reviewerAgentId, companyId, source: "agent_key", runId: undefined };
    mockNoOpenPulls();

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({ body: `## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}` });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("done_transition_missing_tier_declaration");
    expect(String(res.body.error)).toContain("predates the closing run");
    expect(String(res.body.error)).toContain(checkoutRunId);
    expect(await statusOf(issueId)).toBe("in_review");
  });

  it("POST comment: an accepted header-less approval stamps the checkout run into the tier2 audit record (SUP-23490)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D23490F", { deliveryRequirement: "record_only" });
    const checkoutRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: checkoutRunId,
      companyId,
      agentId: reviewerAgentId,
      status: "running",
      invocationSource: "self_declared",
      startedAt: new Date("2026-11-04T09:00:00Z"),
      contextSnapshot: { issueId },
    });
    await db.update(issues).set({ checkoutRunId }).where(eq(issues.id, issueId));
    currentActor = { type: "agent", agentId: reviewerAgentId, companyId, source: "agent_key", runId: undefined };
    mockNoOpenPulls();

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({ body: `## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}` });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");
    const tier2Rows = await vi.waitFor(
      async () => {
        const found = await auditRows(companyId, issueId, "issue.done_transition_tier2_close");
        if (found.length === 0) throw new Error("waiting for tier2 close audit row");
        return found;
      },
      { timeout: 5000 },
    );
    expect(tier2Rows).toHaveLength(1);
    expect(tier2Rows[0]?.details).toMatchObject({
      observed: "2026-11-04T09:15:00Z",
      tierForm: "record-only",
      closingRunId: checkoutRunId,
      closingRunStartedAt: "2026-11-04T09:00:00.000Z",
    });
  });

  it("PATCH: record_only close with prose-only Tier 2 evidence is refused naming the record-only form (SUP-22801)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D22801B", { deliveryRequirement: "record_only" });
    await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockNoOpenPulls();

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Closed at Tier 2 (live): the sweep consumed everything on schedule." });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("done_transition_missing_tier_declaration");
    expect(String(res.body.error)).toContain("record-only probe `<probe command>` target <observed target> observed <UTC ISO-8601 timestamp>-<UTC ISO-8601 timestamp> result: pass exit <exit code> <pass predicate and observed result>");
    expect(await statusOf(issueId)).toBe("in_review");
  });

  it("PATCH: record_only close whose Tier 2 evidence ends in the Tier 1 marker is refused with done_transition_tier_conflict, structured and comment forms (SUP-24299)", async () => {
    // Same card and evidence as the accepted close in the SUP-22801 test above;
    // only the trailing Tier 1 marker differs, so only the conflict refusal can stop it.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D24299A", { deliveryRequirement: "record_only" });
    await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockNoOpenPulls();
    const conflicted = `${RECORD_ONLY_EVIDENCE}. Liveness unverified.`;

    for (const body of [
      { status: "done", comment: "Closing.", doneTier: { tier: "tier2", probeEvidence: conflicted } },
      { status: "done", comment: `Closing.\n\nClosed at Tier 2 (live): ${conflicted}` },
    ]) {
      const res = await request(app).patch(`/api/issues/${identifier}`).send(body);

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_tier_conflict");
      expect(String(res.body.error)).toContain("mutually exclusive");
      expect(String(res.body.details?.remedy)).toContain('remove "Liveness unverified." from the Tier 2 line');
      expect(await statusOf(issueId)).toBe("in_review");
    }
    expect(await auditRows(companyId, issueId, "issue.done_transition_tier2_close")).toHaveLength(0);
  });

  it("PATCH: the record_only missing-tier 422 remedy names both record-only forms and no merge head (SUP-22801)", async () => {
    // Round-1 repair (record-only-remedy-omits-structured-form): the 422
    // remedy is classification-aware. A record_only card is steered to the
    // structured record-only doneTier form AND the record-only comment form —
    // never toward fabricating a merge head it cannot lawfully produce.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D22801E", { deliveryRequirement: "record_only" });
    await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockNoOpenPulls();

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "The sweep consumed everything on schedule." });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("done_transition_missing_tier_declaration");
    const remedy = String(res.body.details.remedy);
    // The structured record-only form, verbatim.
    expect(remedy).toContain(
      '"doneTier": { "tier": "tier2", "probeEvidence": "record-only probe `<probe command>` target <observed target> observed <UTC ISO-8601 timestamp>-<UTC ISO-8601 timestamp> result: pass exit <exit code> <pass predicate and observed result>" }',
    );
    // The comment form for a record_only card is the record-only grammar...
    expect(remedy).toContain(
      'record-only probe `<probe command>` target <observed target> observed <UTC ISO-8601 timestamp>-<UTC ISO-8601 timestamp> result: pass exit <exit code> <pass predicate and observed result>',
    );
    // ...and the remedy demands no merge head anywhere.
    expect(remedy).not.toContain("post-merge");
    expect(remedy).not.toContain("probe head sha");
    // SUP-22570 re-lands the record_only no-repository Tier 1 form (#1098 was
    // reverted by #1101), so the record_only remedy names it as a writable form.
    expect(remedy).toContain('"landing": { "mode": "noRepositoryLanding" }');
    expect(await statusOf(issueId)).toBe("in_review");
  });

  it("PATCH: repository_delivery close submitting record-only evidence is refused by name (SUP-22801)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D22801C", { deliveryRequirement: "repository_delivery" });
    await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockMergedBranch();

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Landed; closing on live probe evidence.",
        doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
      });

    // Delivery landed, so the refusal is the tier gate refusing the
    // record-only grammar on a repository card, naming the merge-head form.
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("done_transition_missing_tier_declaration");
    expect(String(res.body.error)).toContain("deliveryRequirement=record_only");
    expect(String(res.body.error)).toContain("probe `<probe command>` head <probe head sha> post-merge:");
    expect(await statusOf(issueId)).toBe("in_review");
  });

  it("POST comment: record_only auto-approval closes on record-only Tier 2 evidence with no commits resolution (SUP-22801)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D22801D", { deliveryRequirement: "record_only" });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockNoOpenPulls();

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({
        body: `## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}`,
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");
    // Unlike the merge-head close in D21258A (commits + pulls GETs), the
    // record-only close resolves no merge head: any call this door makes is a
    // read-only GET and none touches a delivery commits endpoint.
    for (const [url, init] of mockGhFetch.mock.calls) {
      expect(String((init as RequestInit | undefined)?.method ?? "GET")).toBe("GET");
      expect(String(url)).not.toContain("/commits/");
    }
  });

  it("POST comment: auto-approval still closes the card when the branch has landed", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D13185F");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockMergedBranch();

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({
        body: "## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the patched path on the PR head.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");
  });

  it("POST comment: auto-approval persists a structured done tier in the comment and decision audit", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D20574A");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockMergedBranch();

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({
        body: "## Review: APPROVED\n\nShip it.",
        doneTier: { tier: "tier2", probeEvidence: "probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the patched path on the PR head." },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");

    const expectedBody =
      "## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the patched path on the PR head.";
    const comments = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    const comment = comments.find((entry) => entry.body?.startsWith("## Review: APPROVED"));
    const decisions = await db
      .select({ body: issueExecutionDecisions.body })
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    const decision = decisions.find((entry) => entry.body?.startsWith("## Review: APPROVED"));

    expect(comment?.body).toBe(expectedBody);
    expect(decision?.body).toBe(expectedBody);
  });

  it("POST comment: a non-final-stage approval with a structured tier does not persist a close line", async () => {
    // The render must key on the status the transition RESOLVES to. A stage-1
    // approval on a two-stage ladder resolves to `in_review`; stamping a Tier
    // line there would be a ghost close in both the comment and the decision audit.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D20574B", {
      stageCount: 2,
    });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockMergedBranch();

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({
        body: "## Review: APPROVED\n\nShip it.",
        doneTier: { tier: "tier2", probeEvidence: "reviewer probe verified the patched path on the PR head." },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("in_review");

    const comments = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    const comment = comments.find((entry) => entry.body?.startsWith("## Review: APPROVED"));
    const decisions = await db
      .select({ body: issueExecutionDecisions.body })
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    const decision = decisions.find((entry) => entry.body?.startsWith("## Review: APPROVED"));

    const expectedBody = "## Review: APPROVED\n\nShip it.";
    expect(comment?.body).toBe(expectedBody);
    expect(comment?.body).not.toContain("Closed at Tier");
    expect(decision).toBeDefined();
    expect(decision?.body).toBe(expectedBody);
    expect(decision?.body).not.toContain("Closed at Tier");
  });

    it("POST comment: a decision-carrying approval without a tier declaration 422s with nothing written (SUP-14367)", async () => {
      // The guard runs BEFORE the comment+status transaction (the pre-transaction
      // contract): a 422 must leave both the comment and the status change unwritten,
      // so the close is retryable as-is.
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D14367B");
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockMergedBranch();

      const res = await request(app)
        .post(`/api/issues/${identifier}/comments`)
        .send({ body: "## Review: APPROVED\n\nShip it." });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_missing_tier_declaration");
      expect(await statusOf(issueId)).toBe("in_review");
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      // The reviewer's own approval comment stays unwritten (the pre-transaction
      // contract, SUP-14367); SUP-17125 adds exactly one system refusal record.
      expect(comments.filter((c) => c.authorType !== "system")).toHaveLength(0);
      const records = comments.filter((c) => c.authorType === "system");
      expect(records).toHaveLength(1);
      expect(records[0]?.body).toContain("[Terminal status refused] done_transition_missing_tier_declaration");
      expect(records[0]?.body).toContain("HTTP 422");
    });

    // SUP-17125 (the SUP-16420 incident): 27 runs each re-derived the same close
    // and each died without a thread-readable refusal record, so no run could see
    // why the close was refused. A rejected terminal status write must now leave
    // exactly one system record in the thread, and a retry must not stack a second.
    it("PATCH: a plain close refused 422 leaves a readable system refusal record (SUP-17125)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D17125A");
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockMergedBranch();

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "All tests pass. Shipping it." });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_missing_tier_declaration");
      expect(await statusOf(issueId)).toBe("in_review");

      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      // The agent's own close comment is not written (pre-transaction contract);
      // the refusal record is the only thread content.
      expect(comments.filter((c) => c.authorType !== "system")).toHaveLength(0);
      const records = comments.filter((c) => c.authorType === "system");
      expect(records).toHaveLength(1);
      const body = records[0]!.body ?? "";
      expect(body).toContain("[Terminal status refused] done_transition_missing_tier_declaration");
      expect(body).toContain("HTTP 422");
      expect(body).toContain('"Closed at Tier 2 (live): probe `<probe command>` head <probe head sha> post-merge: <post-merge predicate>"');
      expect(body).toContain(`Refusing run: ${runId}`);
    });

    it("PATCH: a plain close refused 409 leaves a readable system refusal record (SUP-17125)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D17125B");
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockUnmergedBranch();

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment:
            "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probed the endpoint after deploy and it holds.",
        });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("done_transition_missing_delivery");
      expect(res.body.details.decisionCarried).toBe(false);
      expect(await statusOf(issueId)).toBe("in_review");

      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      const records = comments.filter((c) => c.authorType === "system");
      expect(records).toHaveLength(1);
      const body = records[0]!.body ?? "";
      expect(body).toContain("[Terminal status refused] done_transition_missing_delivery");
      expect(body).toContain("HTTP 409");
      expect(body).toContain("deliver.sh");
    });

    it("PATCH: retrying a refused close does not stack a second refusal record (SUP-17125 dedupe)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D17125C");
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockMergedBranch();

      const first = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "All tests pass. Shipping it." });
      expect(first.status, JSON.stringify(first.body)).toBe(422);

      const second = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "All tests pass. Shipping it." });
      expect(second.status, JSON.stringify(second.body)).toBe(422);

      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      expect(comments.filter((c) => c.authorType === "system")).toHaveLength(1);
      expect(await statusOf(issueId)).toBe("in_review");
    });

    // SUP-14429 (mechanism B): an open linked PR held by an undismissed external
    // CHANGES_REQUESTED review must NOT be waived by the decision-carrying
    // carve-out. The refusal leaves both the comment and the status change
    // unwritten on both doors (pre-transaction contract), and the audit row
    // carries the stable refusal token the retroactive audit keys on.
    function mockOpenPrHeldByChangesRequested(branchName: string, identifier: string) {
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        if (url.includes("/pulls?")) {
          return new Response(
            JSON.stringify([
              { number: 42, draft: false, head: { ref: branchName }, title: `${identifier}: the carrier PR`, body: null },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/pulls/42")) return new Response(JSON.stringify({ state: "open" }), { status: 200 });
        if (url === "https://api.github.com/graphql") {
          return new Response(
            JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: "CHANGES_REQUESTED" } } } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
    }

    it("PATCH: a final-stage approval over an open PR held by CHANGES_REQUESTED is refused 409 with nothing written (SUP-14429 AC2/AC5)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D14429A");
      const branchName = `${identifier}-test-branch`;
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockOpenPrHeldByChangesRequested(branchName, identifier);

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment:
            "Looks good.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint.",
        });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("done_transition_missing_delivery");
      expect(res.body.details.decisionCarried).toBe(true);
      expect(await statusOf(issueId)).toBe("in_review");
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      // The reviewer's own approval comment stays unwritten; SUP-17125 adds
      // exactly one system refusal record.
      expect(comments.filter((c) => c.authorType !== "system")).toHaveLength(0);
      const records = comments.filter((c) => c.authorType === "system");
      expect(records).toHaveLength(1);
      expect(records[0]?.body).toContain("[Terminal status refused] done_transition_missing_delivery");
      expect(records[0]?.body).toContain("HTTP 409");

      // The retroactive-audit consume-contract: the stable refusal token on both
      // reason and skipReason, with the held PR display name.
      const rows = await vi.waitFor(
        async () => {
          const found = await auditRows(companyId, issueId, "issue.done_transition_guard_skipped");
          const hit = found.filter(
            (r) => (r.details as Record<string, unknown>).reason === "open_linked_prs_changes_requested:1",
          );
          if (hit.length === 0) throw new Error("waiting for refusal audit row");
          return hit;
        },
        { timeout: 5000 },
      );
      expect((rows[0]!.details as Record<string, unknown>).skipReason).toBe("open_linked_prs_changes_requested:1");
      expect(String((rows[0]!.details as Record<string, unknown>).prs)).toContain("TEA-Core/paperclip#42");
    });

    it("POST comment: auto-approval over an open PR held by CHANGES_REQUESTED is refused 409 with nothing written (SUP-14429 AC5)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D14429B");
      const branchName = `${identifier}-test-branch`;
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockOpenPrHeldByChangesRequested(branchName, identifier);

      const res = await request(app)
        .post(`/api/issues/${identifier}/comments`)
        .send({
          body: "## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the patched path on the PR head.",
        });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("done_transition_missing_delivery");
      expect(await statusOf(issueId)).toBe("in_review");
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      // The reviewer's own approval comment stays unwritten; SUP-17125 adds
      // exactly one system refusal record.
      expect(comments.filter((c) => c.authorType !== "system")).toHaveLength(0);
      const records = comments.filter((c) => c.authorType === "system");
      expect(records).toHaveLength(1);
      expect(records[0]?.body).toContain("[Terminal status refused] done_transition_missing_delivery");
      expect(records[0]?.body).toContain("HTTP 409");

      const rows = await vi.waitFor(
        async () => {
          const found = await auditRows(companyId, issueId, "issue.done_transition_guard_skipped");
          const hit = found.filter(
            (r) => (r.details as Record<string, unknown>).reason === "open_linked_prs_changes_requested:1",
          );
          if (hit.length === 0) throw new Error("waiting for refusal audit row");
          return hit;
        },
        { timeout: 5000 },
      );
      expect((rows[0]!.details as Record<string, unknown>).skipReason).toBe("open_linked_prs_changes_requested:1");
    });

    it("PATCH: a final-stage approval over an open PR whose review decision is APPROVED keeps the D6 waiver (SUP-14429 AC3, SUP-13207 regression)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D14429C");
      const branchName = `${identifier}-test-branch`;
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url.includes("/pulls?")) {
          return new Response(
            JSON.stringify([
              { number: 42, draft: false, head: { ref: branchName }, title: `${identifier}: the carrier PR`, body: null },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/pulls/42")) return new Response(JSON.stringify({ state: "open" }), { status: 200 });
        if (url === "https://api.github.com/graphql") {
          return new Response(
            JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: "APPROVED" } } } }),
            { status: 200 },
          );
        }
        if (url.includes("/commits/")) {
          return new Response(JSON.stringify({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment:
            "Looks good.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint.",
        });

      // The open mergeable PR stays open until the merge lands (ADR-074 D6):
      // the waiver fires and the close goes through.
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
      const rows = await vi.waitFor(
        async () => {
          const found = await auditRows(companyId, issueId, "issue.done_transition_guard_skipped");
          const hits = found.filter(
            (r) => (r.details as Record<string, unknown>).reason === "open_linked_prs_decision_carried:1",
          );
          if (hits.length === 0) throw new Error("waiting for waiver audit row");
          return hits;
        },
        { timeout: 5000 },
      );
      expect(rows).toHaveLength(1);
      expect((rows[0]?.details as Record<string, unknown>).skipReason).toBe(
        "open_linked_prs_decision_carried:1",
      );
    });

  it("POST comment: auto-approval publishes paperclip/approved and persists the Guard A head (SUP-13904)", async () => {
    // The comment door is a second door onto an approved review decision. Before
    // the shared post-hook it closed the card WITHOUT publishing
    // paperclip/approved and WITHOUT persisting executionState.approvalStatus —
    // the PR stranded open at the fail-closed merge enforcer and the
    // approval-status reconciler's Guard A had no certified head to re-publish
    // from (guard-a:no-approved-head on every tick).
    // Prefix "SUP" mirrors the issueIdentifier the hook builds (`SUP-<number>`),
    // so the live PR head ref (`SUP-1-test-branch`) carries the match needle.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("SUP");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    const branchName = `${identifier}-test-branch`;
    const headSha = "0123456701234567012345670123456701234567";
    await seedAuthorizedDeliveryReceipt(companyId, issueId, headSha, branchName, 42);
    certifiedDelivery.headSha = headSha;
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      // done-guard delivery probe: branch ahead of the default ref, PR open and unmerged.
      if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
      if (url.includes("/pulls?")) {
        return new Response(
          JSON.stringify([
            {
              number: 42,
              draft: false,
              merged: false,
              merged_at: null,
              head: { ref: branchName },
              title: `${identifier}: fix the thing`,
              body: null,
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes(`/pulls/42`)) return new Response(JSON.stringify({ head: { sha: headSha } }), { status: 200 });
      if (url.includes("/commits/")) return new Response(JSON.stringify({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }), { status: 200 });
      if (url.includes("/statuses/")) return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      return new Response(JSON.stringify({}), { status: 404 });
    });

    // Exercise the merge-arming gate as well (armMergeOnApproval is called for
    // 0 linked PRs in the DB and reports skipped:no-pr without touching GitHub).
    await db.update(companies).set({ mergeArmingEnabled: true }).where(eq(companies.id, companyId));

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({
        body: "## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the patched path on the PR head.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await statusOf(issueId)).toBe("done");

    // The paperclip/approved commit status was written to the live PR head.
    const statusCalls = mockGhFetch.mock.calls.filter(
      ([url, init]) => String(url).includes("/statuses/") && (init as RequestInit | undefined)?.method === "POST",
    );
    expect(statusCalls.length).toBe(1);
    expect(String(statusCalls[0]![0])).toContain(headSha);

    // Guard A persistence: the approval certified a head, so the reconciler can
    // verify content identity before any later re-publish.
    const stateRows = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    const approvalStatus = (stateRows[0]?.executionState as Record<string, any> | null)?.approvalStatus;
    expect(approvalStatus?.publishedHeadSha).toBe(headSha);
    expect(typeof approvalStatus?.publishedAt).toBe("string");
  });

  const MOVED_HEAD_A = "a1".repeat(20);
  const MOVED_HEAD_B = "b2".repeat(20);
  const MOVED_ROUND = "2026-11-20T10:00:00.000Z";

  async function recordStateHead(issueId: string, headSha: string) {
    const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
    await db
      .update(issues)
      .set({
        executionState: {
          ...(row!.executionState as Record<string, unknown>),
          deliveredHeadSha: headSha,
          pendingSince: MOVED_ROUND,
        },
      })
      .where(eq(issues.id, issueId));
  }

  async function expectDecisionAndCertificationShareHead(issueId: string, headSha: string) {
    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      outcome: "approved",
      deliveredHeadSha: headSha,
      reviewRoundStartedAt: new Date(MOVED_ROUND),
    });
    const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
    const approvalStatus = (row!.executionState as Record<string, any>).approvalStatus;
    expect(approvalStatus?.approvedHeadSha).toBe(headSha);
    expect(approvalStatus?.finalDelivery).toMatchObject({ headSha, decisionId: decisions[0]!.id });
  }

  it("PATCH: binds the agent's final approval to the head the preflight certifies when the head moved", async () => {
    // The state records head A; the live PR head was force-pushed to B (same
    // tree) before the reviewer approved. The preflight reads the head once and
    // both the decision row and the certification carry that value.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D25518P");
    await recordStateHead(issueId, MOVED_HEAD_A);
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockUnmergedBranch();
    certifiedDelivery.headSha = MOVED_HEAD_B;

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Looks good.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint and it no longer regresses.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await expectDecisionAndCertificationShareHead(issueId, MOVED_HEAD_B);
  });

  it("POST comment: binds the auto-approval to the head the preflight certifies when the head moved", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D25518C");
    await recordStateHead(issueId, MOVED_HEAD_A);
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockUnmergedBranch();
    certifiedDelivery.headSha = MOVED_HEAD_B;

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({
        body: "## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the patched path on the PR head.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await expectDecisionAndCertificationShareHead(issueId, MOVED_HEAD_B);
  });

  it("POST comment: an ambiguous two-PR approval is refused before the decision lands (SUP-14602, SUP-19860)", async () => {
    // The card is approved while two linked PRs are open. A terminal approval
    // owes one unambiguous owner delivery, so the real final-delivery preflight
    // refuses: the card stays pending and nothing is stamped. Before the
    // preflight the transition closed and persisted pendingCandidates for the
    // reconciler instead.
    // Prefix "S14602A": the identifier (`S14602A-1`) is the match needle the
    // producer searches in the live PR list; companies.issue_prefix is unique
    // per test database, so the prefix must not collide with "SUP" (used by
    // the armed-branch test above).
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("S14602A");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    const branchName = `${identifier}-test-branch`;
    const headSha42 = "89abcdef0123456789abcdef0123456789abcdef";
    const headSha43 = "fedcba9876543210fedcba9876543210fedcba98";
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      // done-guard delivery probe: branch ahead of the default ref, nothing merged.
      if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
      if (url.includes("/pulls?")) {
        // Two linked open PRs -> producer's ambiguous skip.
        return new Response(
          JSON.stringify([
            {
              number: 42,
              draft: false,
              merged: false,
              merged_at: null,
              head: { ref: branchName },
              title: `${identifier}: the carrier PR`,
              body: null,
            },
            {
              number: 43,
              draft: false,
              merged: false,
              merged_at: null,
              head: { ref: branchName },
              title: `${identifier}: the duplicate PR`,
              body: null,
            },
          ]),
          { status: 200 },
        );
      }
      // Per-candidate head fetches certify each candidate at approval time.
      if (url.includes(`/pulls/42`)) {
        return new Response(JSON.stringify({ state: "open", head: { sha: headSha42 } }), { status: 200 });
      }
      if (url.includes(`/pulls/43`)) {
        return new Response(JSON.stringify({ state: "open", head: { sha: headSha43 } }), { status: 200 });
      }
      if (url.includes("/commits/")) {
        return new Response(JSON.stringify({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    certifiedDelivery.useRealPreflight = true;
    const beforeIssue = await db.select().from(issues).where(eq(issues.id, issueId));
    const beforeDecisions = await db.select().from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));

    const res = await request(app)
      .post(`/api/issues/${identifier}/comments`)
      .send({
        body: "## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe verified the patched path on the PR head.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("approval_final_delivery_preflight");
    // Candidate certification is now a refusal diagnostic, not an approved
    // pendingCandidates record. No decision/certification timestamp may land.
    expect(res.body.details.reason).toMatch(/^ambiguous:/);
    expect(res.body.details.reason).toContain("TEA-Core/paperclip#42");
    expect(res.body.details.reason).toContain("TEA-Core/paperclip#43");
    expect(res.body.details.deliveryOwnerIssueId).toBe(issueId);
    expect(res.body.details.remedy).toContain(issueId);
    expect(await statusOf(issueId)).toBe("in_review");

    const statusCalls = mockGhFetch.mock.calls.filter(
      ([url, init]) => String(url).includes("/statuses/") && (init as RequestInit | undefined)?.method === "POST",
    );
    expect(statusCalls.length).toBe(0);
    const stateRows = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect((stateRows[0]?.executionState as Record<string, any> | null)?.approvalStatus).toBeUndefined();
    expect(stateRows[0]?.executionState).toMatchObject({
      status: "pending", completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
    });
    expect(await db.select().from(issues).where(eq(issues.id, issueId))).toEqual(beforeIssue);
    expect(await db.select().from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId))).toEqual(beforeDecisions);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toEqual([]);
  });

  describe("recovery-resolution done door final delivery preflight (SUP-21598)", () => {
    async function seedRecoveryActionFor(companyId: string, issueId: string, agentId: string, runId: string) {
      const now = new Date();
      await db.insert(issueRecoveryActions).values({
        id: randomUUID(),
        companyId,
        sourceIssueId: issueId,
        recoveryIssueId: null,
        kind: "missing_disposition",
        status: "active",
        ownerType: "agent",
        ownerAgentId: agentId,
        ownerUserId: null,
        previousOwnerAgentId: null,
        returnOwnerAgentId: null,
        cause: "successful_run_missing_issue_disposition",
        fingerprint: `missing-disposition:${issueId}`,
        evidence: { runId },
        nextAction: "Choose a valid issue disposition.",
        wakePolicy: null,
        monitorPolicy: null,
        attemptCount: 1,
        maxAttempts: null,
        timeoutAt: null,
        lastAttemptAt: now,
        outcome: null,
        resolutionNote: null,
        resolvedAt: null,
        createdAt: now,
        updatedAt: now,
      });
    }

    const closeBody = {
      outcome: "restored",
      sourceIssueStatus: "done",
      resolutionNote: "Delivered on a sibling card's PR; closing this card.",
      doneTier: {
        tier: "tier2",
        probeEvidence: "probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: GET /api/health returned 200 after the sibling PR landed.",
      },
    };

    it("refuses the terminal approval with no delivery verdict when no override is supplied", async () => {
      const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("R21598A");
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      await seedRecoveryActionFor(companyId, issueId, reviewerAgentId, runId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockUnmergedBranch();
      certifiedDelivery.useRealPreflight = true;

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send(closeBody);

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("approval_final_delivery_preflight");
      expect(await statusOf(issueId)).toBe("in_review");
    });

    it("refuses the recovery close when the provider answer is contradictory (state open, merged true)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("R21598C");
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      await seedRecoveryActionFor(companyId, issueId, reviewerAgentId, runId);
      // Make the card a merged-only terminal-carrier delivery: its workspace
      // row is a shared row sourced by a done ancestor, carrying the
      // ancestor's branch, so the recorded identity is accepted only as a
      // merged delivery. A contradictory PR answer must not close it.
      const [seededIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
      const carrierOwnerId = randomUUID();
      await db.insert(issues).values({
        id: carrierOwnerId,
        companyId,
        identifier: "R21598P-1",
        issueNumber: 99,
        title: "Terminal carrier owner",
        status: "done",
        priority: "medium",
        createdByUserId: "cloud-user-1",
      });
      await db
        .update(executionWorkspaces)
        .set({ sourceIssueId: carrierOwnerId, mode: "shared_workspace", branchName: "R21598P-1-carrier-branch" })
        .where(eq(executionWorkspaces.id, seededIssue!.executionWorkspaceId!));
      await db
        .update(issues)
        .set({
          parentId: carrierOwnerId,
          executionState: {
            ...(seededIssue!.executionState as Record<string, unknown>),
            delivery: {
              repo: { owner: "TEA-Core", repo: "paperclip" },
              branch: "R21598P-1-carrier-branch",
              headSha: certifiedDelivery.headSha,
              prNumber: 404,
              prUrl: "https://github.com/TEA-Core/paperclip/pull/404",
            },
          },
        })
        .where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 0, status: "identical" }), { status: 200 });
        if (url.includes("/git/refs/heads/")) return new Response(JSON.stringify({ object: { sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" } }), { status: 200 });
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([{
            number: 404, draft: false, merged: true, merged_at: "2026-08-29T00:11:06Z",
            head: { ref: "R21598P-1-carrier-branch", sha: certifiedDelivery.headSha },
            title: "Contradictory PR", body: null,
          }]), { status: 200 });
        }
        if (url.includes("/pulls/")) {
          return new Response(JSON.stringify({
            state: "open", merged: true, draft: false, title: "Contradictory PR",
            merge_commit_sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19",
            head: { sha: certifiedDelivery.headSha, ref: "R21598P-1-carrier-branch", repo: { full_name: "TEA-Core/paperclip" } },
            base: { ref: "main" },
          }), { status: 200 });
        }
        if (url.includes("/commits/")) return new Response(JSON.stringify({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }), { status: 200 });
        return new Response(JSON.stringify({}), { status: 404 });
      });
      certifiedDelivery.useRealPreflight = true;

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
.send(closeBody);

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("approval_final_delivery_preflight");
      expect(await statusOf(issueId)).toBe("in_review");
    });

    it("refuses the recovery close for a legacy record whose branch is git-invalid, even with a proven merged PR (read-side validation)", async () => {
      const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("R21598D");
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      await seedRecoveryActionFor(companyId, issueId, reviewerAgentId, runId);
      // A legacy record seeded before the write boundary existed: its branch
      // is a percent-encoded traversal git itself refuses, and the carrier
      // row carries the same string, so every other gate (branch equality,
      // carrier ownership, merged-and-proven PR) would pass. Only the
      // read-side branch validation in the resolver refuses it; dropping
      // that check closes the card with 200.
      const invalidBranch = "R21598Q-1-%2F..";
      const [seededIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
      const carrierOwnerId = randomUUID();
      await db.insert(issues).values({
        id: carrierOwnerId,
        companyId,
        identifier: "R21598Q-1",
        issueNumber: 98,
        title: "Terminal carrier owner (legacy invalid branch)",
        status: "done",
        priority: "medium",
        createdByUserId: "cloud-user-1",
      });
      await db
        .update(executionWorkspaces)
        .set({ sourceIssueId: carrierOwnerId, mode: "shared_workspace", branchName: invalidBranch })
        .where(eq(executionWorkspaces.id, seededIssue!.executionWorkspaceId!));
      await db
        .update(issues)
        .set({
          parentId: carrierOwnerId,
          executionState: {
            ...(seededIssue!.executionState as Record<string, unknown>),
            delivery: {
              repo: { owner: "TEA-Core", repo: "paperclip" },
              branch: invalidBranch,
              headSha: certifiedDelivery.headSha,
              prNumber: 404,
              prUrl: "https://github.com/TEA-Core/paperclip/pull/404",
            },
          },
        })
        .where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 0, status: "identical" }), { status: 200 });
        if (url.includes("/git/refs/heads/")) return new Response(JSON.stringify({ object: { sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" } }), { status: 200 });
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([{
            number: 404, draft: false, merged: true, merged_at: "2026-08-29T00:11:06Z",
            head: { ref: invalidBranch, sha: certifiedDelivery.headSha },
            title: "Legacy invalid-branch PR", body: null,
          }]), { status: 200 });
        }
        if (url.includes("/pulls/")) {
          return new Response(JSON.stringify({
            state: "closed", merged: true, draft: false, title: "Legacy invalid-branch PR",
            merge_commit_sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19",
            head: { sha: certifiedDelivery.headSha, ref: invalidBranch, repo: { full_name: "TEA-Core/paperclip" } },
            base: { ref: "main" },
          }), { status: 200 });
        }
        if (url.includes("/commits/")) return new Response(JSON.stringify({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }), { status: 200 });
        return new Response(JSON.stringify({}), { status: 404 });
      });
      certifiedDelivery.useRealPreflight = true;

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send(closeBody);

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("approval_final_delivery_preflight");
      expect(await statusOf(issueId)).toBe("in_review");
    });

    it("lets an accepted merged-elsewhere doneTransitionOverride clear the preflight and close the card", async () => {
      const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("R21598B");
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      await seedRecoveryActionFor(companyId, issueId, reviewerAgentId, runId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockUnmergedBranch();
      certifiedDelivery.useRealPreflight = true;

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({
          ...closeBody,
          doneTransitionOverride: {
            disposition: "merged-elsewhere",
            reason: "The change landed on a sibling card's PR; nothing is left on this branch.",
          },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
    });

    it("recovery-action close: the resolved closing run binds the observation lifetime on this door too (SUP-23490)", async () => {
      const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("D23490R", { deliveryRequirement: "record_only" });
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId: reviewerAgentId,
        status: "running",
        invocationSource: "self_declared",
        startedAt: new Date("2026-11-04T09:20:00Z"),
        contextSnapshot: { issueId },
      });
      await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, issueId));
      await seedRecoveryActionFor(companyId, issueId, reviewerAgentId, runId);
      currentActor = { type: "agent", agentId: reviewerAgentId, companyId, source: "agent_key", runId: undefined };
      mockNoOpenPulls();

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({
          ...closeBody,
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_missing_tier_declaration");
      expect(String(res.body.error)).toContain("predates the closing run");
      expect(String(res.body.error)).toContain(runId);
      expect(await statusOf(issueId)).toBe("in_review");
    });

    it.each(["pass", "fail"])("recovery-action close: result %s records evidence and puts failures before the board", async (result) => {
      const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview(result === "fail" ? "D23490F" : "D23490S", { deliveryRequirement: "record_only" });
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId: reviewerAgentId,
        status: "running",
        invocationSource: "self_declared",
        startedAt: new Date("2026-11-04T09:00:00Z"),
        contextSnapshot: { issueId },
      });
      await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, issueId));
      await seedRecoveryActionFor(companyId, issueId, reviewerAgentId, runId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockNoOpenPulls();

      const probeEvidence = result === "fail"
        ? RECORD_ONLY_EVIDENCE.replace(/result: pass .+$/, "result: fail scan exit 2 scanned=0 failed=4")
        : RECORD_ONLY_EVIDENCE;
      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({
          ...closeBody,
          doneTier: { tier: "tier2", probeEvidence },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
      const tier2Rows = await vi.waitFor(
        async () => {
          const found = await auditRows(companyId, issueId, "issue.done_transition_tier2_close");
          if (found.length === 0) throw new Error("waiting for tier2 close audit row");
          return found;
        },
        { timeout: 5000 },
      );
      expect(tier2Rows).toHaveLength(1);
      expect(tier2Rows[0]?.details).toMatchObject({
        observed: "2026-11-04T09:15:00Z",
        tierForm: "record-only",
        closingRunId: runId,
        closingRunStartedAt: "2026-11-04T09:00:00.000Z",
      });
      const notices = await db.select({
        status: issueThreadInteractions.status,
        title: issueThreadInteractions.title,
      }).from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issueId));
      if (result === "fail") {
        expect(tier2Rows[0]?.details).toMatchObject({ probeOutcome: "fail" });
        expect(notices).toContainEqual({ status: "pending", title: "Record-only probe failed" });
      } else {
        expect(tier2Rows[0]?.details).not.toHaveProperty("probeOutcome");
        expect(notices).not.toContainEqual({ status: "pending", title: "Record-only probe failed" });
      }
    });

    it("recovery-action close: the SUP-23944 dual-source shape is refused with the typed conflict before any write (SUP-25336)", async () => {
      const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("D25336R", { deliveryRequirement: "record_only" });
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, issueId));
      await seedRecoveryActionFor(companyId, issueId, reviewerAgentId, runId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockNoOpenPulls();

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({
          ...closeBody,
          resolutionNote: `Sweep consumed.\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}`,
          doneTier: { tier: "tier2", probeEvidence: "Re-ran the sweep probe and it passed." },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_tier_dual_source_conflict");
      expect(await statusOf(issueId)).toBe("in_review");
      const [action] = await db
        .select({ status: issueRecoveryActions.status })
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, issueId));
      expect(action?.status).toBe("active");
      const refused = await auditRows(companyId, issueId, "issue.done_transition_refused");
      expect(refused.map((row) => row.details)).toEqual([
        expect.objectContaining({ code: "done_tier_dual_source_conflict", door: "recovery_action_resolution" }),
      ]);
    });

    it("recovery-action close: a repository-delivery dual-source conflict refuses before any GitHub read (SUP-25336 RA F1)", async () => {
      const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("D25336T");
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, issueId));
      await seedRecoveryActionFor(companyId, issueId, reviewerAgentId, runId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockMergedBranch();
      // Drive the real final-delivery preflight: it resolves the GitHub token
      // and reads the provider, so a door that prefetched before resolving the
      // done-tier sources would show those calls here.
      certifiedDelivery.useRealPreflight = true;
      mockGhFetch.mockClear();
      mockResolveSecretValue.mockClear();

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({
          ...closeBody,
          resolutionNote: `Delivered.\n\nClosed at Tier 2 (live): ${closeBody.doneTier.probeEvidence}`,
          doneTier: { tier: "tier2", probeEvidence: "GET /api/health returned 200 after the sibling PR landed." },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_tier_dual_source_conflict");
      // The conflict refuses before the authenticated final-delivery prefetch:
      // no GitHub request and no credential resolution on this door.
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect(mockResolveSecretValue).not.toHaveBeenCalled();
      expect(await statusOf(issueId)).toBe("in_review");
    });

    it("recovery-action close: an exactly equivalent dual source closes with the original note (SUP-25336)", async () => {
      const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("D25336S", { deliveryRequirement: "record_only" });
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, issueId));
      await seedRecoveryActionFor(companyId, issueId, reviewerAgentId, runId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockNoOpenPulls();

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({
          ...closeBody,
          resolutionNote: `Sweep consumed.\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}`,
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
      for (const [url] of mockGhFetch.mock.calls) {
        expect(String(url)).not.toContain("/commits/");
      }
      const tier2Rows = await vi.waitFor(
        async () => {
          const found = await auditRows(companyId, issueId, "issue.done_transition_tier2_close");
          if (found.length === 0) throw new Error("waiting for tier2 close audit row");
          return found;
        },
        { timeout: 5000 },
      );
      expect(tier2Rows[0]?.details).toMatchObject({ tierForm: "record-only", closingRunId: runId, observed: "2026-11-04T09:15:00Z" });
    });

    it("recovery-action close: binds the agent's final approval to the head the preflight certifies when the head moved", async () => {
      const { companyId, reviewerAgentId, issueId } = await seedIssueAwaitingReview("R21598H");
      await recordStateHead(issueId, MOVED_HEAD_A);
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      await seedRecoveryActionFor(companyId, issueId, reviewerAgentId, runId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockUnmergedBranch();
      certifiedDelivery.headSha = MOVED_HEAD_B;

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send(closeBody);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      await expectDecisionAndCertificationShareHead(issueId, MOVED_HEAD_B);
    });
  });

  it("PATCH: a decision-carrying close refused by mechanism D carries the mechanism's own remedy, not merge-first (ADR-103 M3)", async () => {
    const {
      companyId,
      execCtoAgentId,
      parentIssueId,
      identifier,
      ladderedChildIdentifiers,
      excludedChildIdentifiers,
    } = await seedDecomposedCloseLadder("MD3D", { ladderedChildren: 2, excludedChildren: 1 });
    currentActor = agentActor(companyId, execCtoAgentId, await seedRun(companyId, execCtoAgentId, parentIssueId));

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Approved.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint and it no longer regresses.",
      });

    // Before M3 the route selected the remedy from `ladderUnsatisfied`/`decisionCarried`,
    // so a mechanism D refusal on a decision-carrying close emitted the circular
    // merge-first instruction ("Merge the issue's pull request") even though the
    // approval being refused is the only thing that publishes paperclip/approved
    // (ADR-103 §3.2). The remedy must now be D's own.
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("done_transition_missing_delivery");
    expect(res.body.details.remedy).not.toContain("Merge the issue's pull request");
    expect(res.body.details.mechanism).toBe("D");
    expect(res.body.details.missingStageLabels).toEqual(["review:coder-LE"]);
    expect(res.body.details.outOfOrderStageLabels).toEqual(["approval:exec-CTO"]);
    expect(res.body.details.outOfOrderMatches).toEqual([
      { label: "approval:exec-CTO", stageIndex: 1, stageId: expect.any(String), reseated: false },
    ]);
    expect(res.body.details.ladderedChildCount).toBe(2);
    // Board ruling 2026-10-02 (F1 server half): the approver holding the live
    // stage is also the assignee in in_review, but its seat is
    // currentParticipant. The ADR-103 re-parent/declare-process remedy is
    // replaced by the seat label plus a pointer to the owning doctrine section
    // (pointer principle), in the message tail and in details.remedy. The
    // message prefix is byte-identical.
    const pointer =
      "Your seat: currentParticipant. This is a seat-authority refusal: see control-plane-403.md §7 for the next step.";
    expect(res.body.details.callerSeat).toBe("currentParticipant");
    expect(res.body.error.startsWith("Mechanism D (ADR-072 close-ladder shape) refused:")).toBe(true);
    expect(res.body.error).not.toMatch(/Add (any|the) missing/);
    expect(res.body.error.endsWith(` ${pointer}`)).toBe(true);
    expect(res.body.details.remedy).toBe(pointer);
    expect(res.body.details.nextAction).toBe(pointer);
    // M3.5: the counted identifiers and the carve-out-excluded set both travel in details.
    expect(res.body.details.ladderedChildIdentifiers).toEqual(
      expect.arrayContaining(ladderedChildIdentifiers),
    );
    expect(res.body.details.excludedChildIdentifiers).toEqual(excludedChildIdentifiers);
    expect(await statusOf(parentIssueId)).toBe("in_review");
  });

  it("PATCH: an agent assignee holding no live stage gets its seat and the §7 pointer, not the ADR-103 repair remedy (board ruling 2026-10-02 F1)", async () => {
    const { companyId, implementerAgentId, parentIssueId, identifier } = await seedDecomposedCloseLadder("MD3A", {
      ladderedChildren: 2,
      excludedChildren: 0,
      completedWorkflow: true,
    });
    currentActor = agentActor(
      companyId,
      implementerAgentId,
      await seedRun(companyId, implementerAgentId, parentIssueId),
    );

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint and it no longer regresses.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details.mechanism).toBe("D");
    expect(res.body.details.callerSeat).toBe("assignee");
    expect(res.body.error.startsWith("Mechanism D (ADR-072 close-ladder shape) refused:")).toBe(true);
    // Close-ladder repair is the board's (control-plane-403.md §7: "not the
    // approver and not the assignee"), so the ADR-103 re-parent / declare-process
    // / add-stages remedy is a board lever. An agent assignee gets the same seat
    // label plus pointer as every other agent seat, in the message tail, in
    // details.remedy / nextAction and on the thread record.
    const pointer =
      "Your seat: assignee. This is a seat-authority refusal: see control-plane-403.md §7 for the next step.";
    expect(res.body.error).not.toMatch(/Add (any|the) missing/);
    expect(res.body.error.endsWith(` ${pointer}`)).toBe(true);
    expect(res.body.details.remedy).toBe(pointer);
    expect(res.body.details.nextAction).toBe(pointer);
    expect(res.body.details.remedy).not.toContain("Re-parent");

    // The thread record names the refusing caller's seat beside the remedy it was given.
    const records = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, parentIssueId));
    const record = records.find((r) => r.body.includes("done_transition_missing_delivery"));
    expect(record?.body).toContain("Caller seat: assignee");
    expect(record?.body).toContain(`Remedy: ${pointer}`);
    expect(record?.body).not.toContain("Re-parent");
    expect(await statusOf(parentIssueId)).toBe("in_progress");
  });

  it("PATCH: a true delivery/head refusal on the same decision-carrying door still carries merge-first (ADR-103 M3)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("MD3B");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    mockChangesRequestedPr(identifier, `${identifier}-test-branch`);

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Looks good.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint and it no longer regresses.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("done_transition_missing_delivery");
    expect(res.body.details.mechanism).toBe("delivery");
    expect(res.body.details.missingStageLabels).toBeNull();
    expect(res.body.details.outOfOrderStageLabels).toBeNull();
    expect(res.body.details.outOfOrderMatches).toBeNull();
    expect(res.body.details.ladderedChildCount).toBeNull();
    expect(res.body.details.remedy).toContain("Merge the issue's pull request");
    expect(await statusOf(issueId)).toBe("in_review");
  });

  it("PATCH: a close that succeeds with count 1 after exclusions writes the below-threshold audit row (ADR-103 M3.6)", async () => {
    const { companyId, execCtoAgentId, parentIssueId, identifier, excludedChildIdentifiers } =
      await seedDecomposedCloseLadder("MD3S", { ladderedChildren: 1, excludedChildren: 1 });
    currentActor = agentActor(companyId, execCtoAgentId, await seedRun(companyId, execCtoAgentId, parentIssueId));
    mockMergedBranch();

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Approved.\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint and it no longer regresses.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(parentIssueId)).toBe("done");

    // One laddered child + one excluded carrier = beneath the >= 2 threshold, so the
    // parent does not owe the close ladder — but the carve-out that let it close must
    // be recorded naming every excluded identifier (ADR-103 §3.1 / M3.6).
    const rows = await vi.waitFor(
      async () => {
        const found = await auditRows(
          companyId,
          parentIssueId,
          "issue.done_transition_exclusion_below_threshold",
        );
        if (found.length === 0) throw new Error("waiting for exclusion audit row");
        return found;
      },
      { timeout: 5000 },
    );
    const details = rows[0]?.details as Record<string, unknown>;
    expect(details.ladderedChildCount).toBe(1);
    expect(details.excludedChildIdentifiers).toEqual(excludedChildIdentifiers);
  });

  // ───────────────────────────────────────────────────────────────────────
  // SUP-20525 (SUP-18110 ask 1): cited-commit-SHA resolver on the done close.
  // A close comment citing a commit GitHub provably does not have (explicit
  // not-found + a resolving default-branch control) is refused 422; resolvable
  // or unverifiable citations never block, and board closes never reach the
  // resolver at all.
  // ───────────────────────────────────────────────────────────────────────

  /** Merged branch + commit-ref probes for the cited-SHA resolver. */
  function mockMergedBranchWithCommitProbes(
    shas: Record<string, "present" | "absent">,
    controlStatus = 200,
  ) {
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    let defaultRefProbeCount = 0;
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
      if (url.includes("/commits/") && !url.includes("/statuses/")) {
        const ref = decodeURIComponent(url.split("/commits/")[1]?.split("?")[0] ?? "");
        if (ref === "fold/tea-patches-v2026.722.0") {
          defaultRefProbeCount += 1;
          if (controlStatus !== 200) {
            return new Response(JSON.stringify({ message: "default branch unavailable" }), { status: controlStatus });
          }
          return new Response(
            JSON.stringify({ ref, sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }),
            { status: 200 },
          );
        }
        if (shas[ref] === "absent") {
          return new Response(JSON.stringify({ message: `No commit found for sha ${ref}` }), { status: 422 });
        }
        return new Response(JSON.stringify({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });
  }

  function commitProbeCalls(): string[] {
    return mockGhFetch.mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.includes("/commits/") && !url.includes("/statuses/"));
  }

  describe("cited-SHA resolver (SUP-20525)", () => {
    it("PATCH: a plain close citing a nonexistent commit SHA is refused 422 and records why", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D20525A");
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      const runId = await seedRun(companyId, reviewerAgentId, issueId);
      currentActor = agentActor(companyId, reviewerAgentId, runId);
      mockMergedBranchWithCommitProbes({ afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60: "absent" });

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment:
            "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe re-hit the endpoint; cited commit TEA-Core/paperclip@afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60.",
        });

      // The tier line passed; the provably nonexistent cited SHA is the refusal.
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_cited_sha_unresolvable");
      expect(res.body.details.shas).toEqual(["afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60"]);
      expect(res.body.details.remedy).toContain("afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60");
      expect(await statusOf(issueId)).toBe("in_review");

      // Thread-readable refusal record per the SUP-17125 contract.
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      expect(comments.filter((c) => c.authorType !== "system")).toHaveLength(0);
      const records = comments.filter((c) => c.authorType === "system");
      expect(records).toHaveLength(1);
      const body = records[0]?.body ?? "";
      expect(body).toContain("[Terminal status refused] done_transition_cited_sha_unresolvable");
      expect(body).toContain("HTTP 422");
      expect(body).toContain("afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60");
      expect(body).toContain(`Refusing run: ${runId}`);

      // The resolution itself is audited with the per-SHA verdict.
      const rows = await vi.waitFor(
        async () => {
          const found = await auditRows(companyId, issueId, "issue.done_transition_cited_sha_resolved");
          if (found.length === 0) throw new Error("waiting for cited-sha audit row");
          return found;
        },
        { timeout: 5000 },
      );
      expect(rows[0]?.details).toMatchObject({
        decisionCarried: false,
        results: [{
          sha: "afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60",
          status: "nonexistent",
          probedRepos: [{ hostname: "github.com", owner: "TEA-Core", repo: "paperclip" }],
        }],
      });
    });

    it("PATCH: a record_only close refused for a nonexistent cited SHA leaves no allowed guard disposition (SUP-24298)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D24298A");
      await db
        .update(issues)
        .set({ executionPolicy: null, executionState: null, deliveryRequirement: "record_only" })
        .where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockMergedBranchWithCommitProbes({ afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60: "absent" });

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment:
            "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe re-hit the endpoint; cited commit TEA-Core/paperclip@afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60.",
        });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_cited_sha_unresolvable");
      // The refused write is not an allowed transition. Wait for the resolver's own
      // fire-and-forget row so a late guard row would have landed before this check.
      await vi.waitFor(
        async () => {
          if ((await auditRows(companyId, issueId, "issue.done_transition_cited_sha_resolved")).length === 0) {
            throw new Error("waiting for cited-sha audit row");
          }
        },
        { timeout: 5000 },
      );
      expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(0);
    });

    it("PATCH: a close citing only resolvable SHAs still closes (no regression)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D20525B");
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockMergedBranchWithCommitProbes({ "674fef15d2a83c19e74b602df591a38c44be7096": "present" });

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 674fef15d2a83c19e74b602df591a38c44be7096 post-merge: probe re-hit the endpoint; cited commit 674fef15d2a83c19e74b602df591a38c44be7096.",
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
      // An allowed close the guard did not skip writes no skipped disposition (SUP-24298).
      await vi.waitFor(
        async () => {
          if ((await auditRows(companyId, issueId, "issue.done_transition_cited_sha_resolved")).length === 0) {
            throw new Error("waiting for cited-sha audit row");
          }
        },
        { timeout: 5000 },
      );
      expect(await auditRows(companyId, issueId, "issue.done_transition_guard_skipped")).toHaveLength(0);
      // Exact probe list, restored: two calls, both for the same ref — the
      // Tier 2 origin predicate resolves the named probe head, and the
      // cited-SHA resolver probes the cited commit. A single call cannot
      // hold because both predicates now resolve heads; the old singleton
      // only held while Tier 2 accepted the sentence on its face, which the
      // re-slice deliberately removed (verified by running this test: the
      // observed call list is exactly these two).
      expect(commitProbeCalls()).toEqual([
        "https://api.github.com/repos/TEA-Core/paperclip/commits/674fef15d2a83c19e74b602df591a38c44be7096",
        "https://api.github.com/repos/TEA-Core/paperclip/commits/674fef15d2a83c19e74b602df591a38c44be7096",
      ]);
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      expect(comments.filter((c) => c.authorType === "system")).toHaveLength(0);
    });

    it("PATCH: a close whose citations cannot be verified still closes (fail open)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D20525C");
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      // The bare SHA probe says absent, but its repository scope is ambiguous,
      // so absence is unproven: the citation is unverifiable and the close holds.
      mockMergedBranchWithCommitProbes({ afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60: "absent" }, 404);

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe re-hit the endpoint; cited commit afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60.",
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
      const rows = await vi.waitFor(
        async () => {
          const found = await auditRows(companyId, issueId, "issue.done_transition_cited_sha_resolved");
          if (found.length === 0) throw new Error("waiting for cited-sha audit row");
          return found;
        },
        { timeout: 5000 },
      );
      expect(rows[0]?.details).toMatchObject({
        results: [{
          sha: "afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60",
          status: "unverifiable",
          reason: "ambiguous_repository_scope",
          probedRepos: [{ hostname: "github.com", owner: "TEA-Core", repo: "paperclip" }],
        }],
      });
    });

    // SUP-25050: SUP-25026 cited a mangled form of the real PR head and closed.
    it("PATCH: a record_only close citing a SHA that cannot be verified is refused and records why", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview("D25050A", { deliveryRequirement: "record_only" });
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockNoOpenPulls();
      const mangled = "00827af5f55a66b98939aa77f2d1111111111111";

      const res = await request(app).patch(`/api/issues/${identifier}`).send({
        status: "done",
        comment: `Landed as \`${mangled}\`.\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}`,
      });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_cited_sha_unresolvable");
      expect(res.body.error).toContain(mangled);
      expect(res.body.error).toContain("could not be verified");
      expect(res.body.details).toMatchObject({ shas: [mangled] });
      expect(await statusOf(issueId)).toBe("in_review");
      expect(await auditRows(companyId, issueId, "issue.done_transition_tier2_close")).toHaveLength(0);
    });

    it("PATCH: a record_only close that cites no SHA is unchanged", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedIssueAwaitingReview("D25050B", { deliveryRequirement: "record_only" });
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockNoOpenPulls();

      const res = await request(app).patch(`/api/issues/${identifier}`).send({
        status: "done",
        comment: `Closed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}`,
      });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
    });

    it.each([
      { name: "without a declaration", prefix: "D20525D", tier2: null },
      {
        name: "with a canonical Tier 2 declaration",
        prefix: "D20525DT",
        tier2: "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe re-hit the endpoint and it no longer regresses.",
      },
    ])("PATCH: a board close $name is not refused for a nonexistent cited SHA", async ({ prefix, tier2 }) => {
      const { companyId, issueId, identifier } = await seedIssueAwaitingReview(prefix);
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = {
        type: "board",
        userId: "cloud-user-1",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
        runId: randomUUID(),
      };
      const missingSha = "afc6278bea3c9d2f41e6b7805ca94d17f2e8ab60";
      mockMergedBranchWithCommitProbes({ [missingSha]: "absent" });
      const citation = `Board close cites TEA-Core/paperclip@${missingSha}.`;
      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: tier2 ? `${citation}\n\n${tier2}` : citation });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
      expect(await auditRows(companyId, issueId, "issue.done_transition_tier2_close")).toHaveLength(tier2 ? 1 : 0);
      if (!tier2) expect(commitProbeCalls()).toHaveLength(0);
    });

    it("PATCH: a close with no cited SHAs makes no commit probes (unchanged behavior)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("D20525E");
      await db.update(issues).set({ executionPolicy: null, executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      mockMergedBranchWithCommitProbes({});

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: reviewer probe re-hit the changed endpoint and it no longer regresses; no cited commit.",
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");
      // One commits probe only: the Tier 2 probe-head resolution. The guard
      // compares against the recorded merge commit, so it no longer resolves
      // the live default-branch tip, and the cited-SHA resolver probes nothing.
      expect(commitProbeCalls()).toHaveLength(1);
      expect(await auditRows(companyId, issueId, "issue.done_transition_cited_sha_resolved")).toHaveLength(0);
    });
  });

  describe("durable approvals survive a reopen (SUP-24054)", () => {
    // Replays SUP-24036. The board approved the only stage: a decision row plus
    // the completed projection, back to the return assignee in_progress (the
    // shape the board stage-decision route writes). The board closed the card.
    // A deferred comment wake reopened it with a null executionState, and the
    // return assignee took it back in_progress and closed it with a Tier 2 done.
    const TIER2_DONE = {
      tier: "tier2",
      probeEvidence:
        "probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: the changed page reads back live.",
    } as const;
    const APPROVAL_STATUS = {
      finalDelivery: { owner: "TEA-Core", repo: "paperclip", number: 404, headSha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" },
    };
    // SUP-24233: the head a durable-approval close delivers is the live head of
    // the card's delivery branch. Approvals in this block are made on it unless
    // a test says otherwise; it is also the head the Tier 2 declaration names.
    const DELIVERY_HEAD = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";

    /** Answer the delivery-branch ref read (`/git/ref/heads/<branch>`) with `head`; null answers 404, a number answers that failure status. */
    function serveDeliveryBranchHead(head: string | number | null) {
      const answer = mockGhFetch.getMockImplementation();
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes("/git/ref/heads/")) {
          if (typeof head === "number") return new Response(JSON.stringify({ message: "unavailable" }), { status: head });
          return head
            ? new Response(JSON.stringify({ object: { sha: head } }), { status: 200 })
            : new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return answer!(url, init);
      });
    }

    /**
     * Answer the delivery branch's closed-pull-request list and that pull
     * request: one pull request from that branch into TEA-Core/paperclip,
     * merged on `head`. A close never reads it (captain decision, option B).
     */
    function serveMergedBranchPullRequest(head: string) {
      const answer = mockGhFetch.getMockImplementation();
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes("/pulls")) {
          const pullRequest = { number: 404, merged: true, merged_at: "2026-11-12T20:00:00Z", head: { sha: head, repo: { full_name: "TEA-Core/paperclip" } } };
          return new Response(JSON.stringify(url.includes("/pulls?") ? [pullRequest] : pullRequest), { status: 200 });
        }
        return answer!(url, init);
      });
    }

    /** How many closed-pull-request list reads the close made. */
    const pullRequestListReads = () =>
      mockGhFetch.mock.calls.filter(([url]) => String(url).includes("/pulls?") && String(url).includes("state=closed")).length;

    function boardOwner(companyId: string): Express.Request["actor"] {
      return {
        type: "board",
        userId: "cloud-user-1",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
        runId: randomUUID(),
      };
    }

    // The board stage-decision route writes the decision row and its
    // `issue.board_stage_override` activity row in one transaction, so both carry
    // the same `created_at`; the activity row names the participant decided for.
    // Decision rows are written first, then the activity rows in the given order.
    async function recordBoardDecisions(
      seeded: { companyId: string; issueId: string },
      outcome: "approved" | "changes_requested",
      createdAt: Date,
      entries: Array<{ stageId: string; decidedForAgentId: string }>,
    ) {
      await db.transaction(async (tx) => {
        for (const entry of entries) {
          await tx.insert(issueExecutionDecisions).values({
            companyId: seeded.companyId,
            issueId: seeded.issueId,
            stageId: entry.stageId,
            stageType: "review",
            actorUserId: "cloud-user-1",
            outcome,
            body: `board: ${outcome}`,
            createdAt,
            deliveredHeadSha: DELIVERY_HEAD,
          });
        }
        for (const entry of entries) {
          await tx.insert(activityLog).values({
            companyId: seeded.companyId,
            actorType: "user",
            actorId: "cloud-user-1",
            action: "issue.board_stage_override",
            entityType: "issue",
            entityId: seeded.issueId,
            details: {
              stageId: entry.stageId,
              stageType: "review",
              decision: outcome,
              displacedParticipant: { type: "agent", agentId: entry.decidedForAgentId, userId: null },
              commentId: null,
            },
            createdAt,
          });
        }
      });
    }

    async function recordBoardDecision(
      seeded: { companyId: string; issueId: string; firstStageId: string; reviewerAgentId: string },
      outcome: "approved" | "changes_requested",
      createdAt: Date,
    ) {
      await recordBoardDecisions(seeded, outcome, createdAt, [
        { stageId: seeded.firstStageId, decidedForAgentId: seeded.reviewerAgentId },
      ]);
    }

    async function seedBoardApprovedCard(
      issuePrefix: string,
      opts: { deliveryRequirement?: "repository_delivery" | "record_only" } = {},
    ) {
      const seeded = await seedIssueAwaitingReview(issuePrefix, opts);
      await recordBoardDecision(seeded, "approved", new Date("2026-11-12T19:09:34Z"));
      await db
        .update(issues)
        .set({
          status: "in_progress",
          assigneeAgentId: seeded.implementerAgentId,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: seeded.implementerAgentId, userId: null },
            reviewRequest: null,
            completedStageIds: [seeded.firstStageId],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
            monitor: null,
            changesRequestedCount: 0,
            approvalStatus: APPROVAL_STATUS,
          },
        })
        .where(eq(issues.id, seeded.issueId));
      return seeded;
    }

    async function issueRow(issueId: string) {
      const rows = await db
        .select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId, executionState: issues.executionState })
        .from(issues)
        .where(eq(issues.id, issueId));
      return rows[0];
    }

    it("PATCH: the board still closes a stuck completed card, and the close keeps the completed ladder record", async () => {
      const { companyId, issueId, identifier, firstStageId } = await seedBoardApprovedCard("S24054A");
      // The SUP-15305 stuck shape: a blocked card whose workflow already completed.
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
      currentActor = boardOwner(companyId);
      mockMergedBranch();
      serveDeliveryBranchHead(DELIVERY_HEAD);

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "Board close of the approved card." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const row = await issueRow(issueId);
      expect(row?.status).toBe("done");
      expect(row?.executionState).toMatchObject({
        status: "completed",
        completedStageIds: [firstStageId],
        approvalStatus: APPROVAL_STATUS,
      });
    });

    it("PATCH: the return assignee's Tier 2 done after a reopen closes on the durable approval, never in_review", async () => {
      const { companyId, implementerAgentId, issueId, identifier } = await seedBoardApprovedCard("S24054B");
      mockMergedBranch();
      serveDeliveryBranchHead(DELIVERY_HEAD);

      currentActor = boardOwner(companyId);
      const boardClose = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "Approved and merged; closing." });
      expect(boardClose.status, JSON.stringify(boardClose.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("done");

      // The deferred comment wake reopens the card with a null projection
      // (the heartbeat reopen writer), then the assignee checks it out.
      await db.update(issues).set({ status: "in_progress", executionState: null }).where(eq(issues.id, issueId));

      currentActor = agentActor(companyId, implementerAgentId, await seedRun(companyId, implementerAgentId, issueId));
      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "Closing after the approved delivery.", doneTier: TIER2_DONE });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const row = await issueRow(issueId);
      expect(row?.status).toBe("done");
      expect(row?.assigneeAgentId).toBe(implementerAgentId);
      const recovered = await vi.waitFor(
        async () => {
          const found = await auditRows(companyId, issueId, "issue.done_transition_ladder_recovered_from_decisions");
          if (found.length === 0) throw new Error("waiting for audit row");
          return found;
        },
        { timeout: 5000 },
      );
      expect(recovered).toHaveLength(1);
    });

    // A head the approvers reviewed before a reopen, and a later one.
    const APPROVED_HEAD = "b".repeat(40);
    const LATER_HEAD = "c".repeat(40);

    /** Bind every decision row of the card to `headSha` (null: a legacy row with no head). */
    async function bindDecisionRowsToHead(issueId: string, headSha: string | null) {
      await db.update(issueExecutionDecisions).set({ deliveredHeadSha: headSha }).where(eq(issueExecutionDecisions.issueId, issueId));
    }

    function receiptRecoveryBody(headSha: string, idempotencyKey: string) {
      return {
        owner: "tea-core",
        repo: "paperclip",
        pullRequestNumber: 404,
        headSha,
        reason: "restore approved publication",
        idempotencyKey,
      };
    }

    /**
     * The board closes the approved card on the delivery head, a wake reopens it
     * with a null projection, and the return assignee closes it again. After the
     * reopen the approvals can name `approvalHead` and the branch can move to
     * `branchHead` (null: the branch head cannot be read).
     */
    async function closeReopenAndCloseAgain(
      card: { companyId: string; implementerAgentId: string; issueId: string; identifier: string },
      { branchHead = DELIVERY_HEAD, approvalHead, mergedPullRequestHead }: {
        branchHead?: string | number | null;
        approvalHead?: string | null;
        mergedPullRequestHead?: string;
      } = {},
    ) {
      mockMergedBranch();
      serveDeliveryBranchHead(DELIVERY_HEAD);
      currentActor = boardOwner(card.companyId);
      const boardClose = await request(app)
        .patch(`/api/issues/${card.identifier}`)
        .send({ status: "done", comment: "Approved and merged; closing." });
      expect(boardClose.status, JSON.stringify(boardClose.body)).toBe(200);
      await db.update(issues).set({ status: "in_progress", executionState: null }).where(eq(issues.id, card.issueId));
      if (approvalHead !== undefined) await bindDecisionRowsToHead(card.issueId, approvalHead);
      if (branchHead !== DELIVERY_HEAD) serveDeliveryBranchHead(branchHead);
      if (mergedPullRequestHead) serveMergedBranchPullRequest(mergedPullRequestHead);

      currentActor = agentActor(card.companyId, card.implementerAgentId, await seedRun(card.companyId, card.implementerAgentId, card.issueId));
      return request(app)
        .patch(`/api/issues/${card.identifier}`)
        .send({ status: "done", comment: "Closing after the approved delivery.", doneTier: TIER2_DONE });
    }

    /** RA round 2: the close is refused, the card stays open and no completed ladder is written. */
    async function expectCloseRefused(card: { companyId: string; issueId: string }, res: request.Response, details: Record<string, unknown>) {
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toEqual(details);
      const row = await issueRow(card.issueId);
      expect(row?.status).toBe("in_progress");
      expect(row?.executionState).toBeNull();
      expect(await auditRows(card.companyId, card.issueId, "issue.done_transition_ladder_recovered_from_decisions")).toHaveLength(0);
    }

    const expectHeadMismatchRefusal = (
      card: { companyId: string; issueId: string },
      res: request.Response,
      expected: { closingHeadSha: string; unboundStages: Array<{ stageId: string; deliveredHeadSha: string | null }> },
    ) => expectCloseRefused(card, res, { code: "durable_approval_head_mismatch", ...expected });

    const expectHeadUnprovenRefusal = (
      card: { companyId: string; issueId: string },
      res: request.Response,
      reason: "no_recorded_delivery_branch" | "delivery_head_unreadable",
    ) => expectCloseRefused(card, res, { code: "durable_approval_head_unproven", reason });

    it("PATCH: the done after a reopen persists the completed ladder its consumers read (SUP-24233)", async () => {
      const card = await seedBoardApprovedCard("S24233A");
      const { companyId, issueId, firstStageId } = card;

      const res = await closeReopenAndCloseAgain(card);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const [closed] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(closed?.status).toBe("done");
      expect(closed?.executionState).toMatchObject({
        status: "completed",
        completedStageIds: [firstStageId],
        lastDecisionOutcome: "approved",
      });

      // Merge arming: the ladder check and the authority guard its actuator re-reads.
      expect(ladderIsTerminallyApproved(
        closed!.executionPolicy as Parameters<typeof ladderIsTerminallyApproved>[0],
        closed!.executionState as Parameters<typeof ladderIsTerminallyApproved>[1],
      )).toBe(true);
      const authority = await createAuthorityGuard(db, companyId, issueId, { requireApprovedLadder: true });
      expect(await authority.stillHolds()).toBeNull();

      currentActor = boardOwner(companyId);
      // Delivery-receipt recovery passes its approved-ladder gates and reaches its input validation.
      const receipt = await request(app).post(`/api/issues/${issueId}/delivery-receipt-recovery`).send({});
      expect(receipt.status, JSON.stringify(receipt.body)).toBe(400);
      // Head review passes the ladder and stage-integrity gates. It still needs the
      // certified approval head, which the reopen cleared and no decision row records.
      const headReview = await request(app).get(`/api/issues/${issueId}/merge-arming/head-review`);
      expect(headReview.status).toBe(409);
      expect(headReview.body.error).toBe("No certified approval head is recorded");

      // The approvals are bound to DELIVERY_HEAD. A receipt for a head they never
      // saw is refused before any GitHub read.
      mockGhFetch.mockClear();
      const wrongHead = await request(app)
        .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
        .send(receiptRecoveryBody(LATER_HEAD, "recover-later-head"));
      expect(wrongHead.status, JSON.stringify(wrongHead.body)).toBe(409);
      expect(wrongHead.body.details).toEqual({
        code: "approval_head_mismatch",
        requestedHeadSha: LATER_HEAD,
        unboundStages: [{ stageId: firstStageId, deliveredHeadSha: DELIVERY_HEAD }],
      });
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect(await db.select().from(issueDeliveryReceipts).where(eq(issueDeliveryReceipts.sourceIssueId, issueId))).toHaveLength(0);
    });

    it("PATCH: a done after a reopen is refused when the approvals were made on another head than the one it closes (SUP-24233)", async () => {
      const card = await seedBoardApprovedCard("S24233F");

      const res = await closeReopenAndCloseAgain(card, { approvalHead: APPROVED_HEAD });

      await expectHeadMismatchRefusal(card, res, {
        closingHeadSha: DELIVERY_HEAD,
        unboundStages: [{ stageId: card.firstStageId, deliveredHeadSha: APPROVED_HEAD }],
      });
      currentActor = boardOwner(card.companyId);
      const receipt = await request(app)
        .post(`/api/issues/${card.issueId}/delivery-receipt-recovery`)
        .send(receiptRecoveryBody(APPROVED_HEAD, "recover-approved-head"));
      expect(receipt.status, JSON.stringify(receipt.body)).toBe(409);
      expect(receipt.body.error).toBe("Delivery receipt recovery requires an approved decision");
    });

    it("PATCH: a done after a reopen on approvals bound to no head is refused (SUP-24233)", async () => {
      const card = await seedBoardApprovedCard("S24233B");

      const res = await closeReopenAndCloseAgain(card, { approvalHead: null });

      await expectHeadMismatchRefusal(card, res, {
        closingHeadSha: DELIVERY_HEAD,
        unboundStages: [{ stageId: card.firstStageId, deliveredHeadSha: null }],
      });
    });

    it("PATCH: a done after a reopen on an abbreviated approval head is refused (SUP-24233)", async () => {
      const card = await seedBoardApprovedCard("S24233G");

      const res = await closeReopenAndCloseAgain(card, { approvalHead: DELIVERY_HEAD.slice(0, 12) });

      await expectHeadMismatchRefusal(card, res, {
        closingHeadSha: DELIVERY_HEAD,
        unboundStages: [{ stageId: card.firstStageId, deliveredHeadSha: DELIVERY_HEAD.slice(0, 12) }],
      });
    });

    it.each([
      ["deleted, even with a pull request from it merged on the approved head", "S24233H", null],
      ["unreadable with a refused credential", "S24233Z", 403],
      ["unreadable with a transient server error", "S24233V", 503],
    ])("PATCH: a done after a reopen is refused when the delivery branch is %s (SUP-24233)", async (_label, prefix, branchHead) => {
      const card = await seedBoardApprovedCard(prefix);

      const res = await closeReopenAndCloseAgain(card, { branchHead, mergedPullRequestHead: DELIVERY_HEAD });

      await expectHeadUnprovenRefusal(card, res, "delivery_head_unreadable");
      // Captain decision, option B: no GitHub-derived inference of the head.
      expect(pullRequestListReads()).toBe(0);
    });

    it("POST comment: a non-final stage's approval comment cannot close the card on later stages' durable approvals made on another head (SUP-24233)", async () => {
      const seeded = await seedIssueAwaitingReview("S24233CA", { stageCount: 2 });
      const { companyId, reviewerAgentId, secondReviewerAgentId, issueId, identifier, firstStageId, secondStageId } = seeded;
      await db.insert(issueExecutionDecisions).values({
        companyId,
        issueId,
        stageId: secondStageId,
        stageType: "review",
        actorAgentId: secondReviewerAgentId,
        outcome: "approved",
        body: "Approved on an earlier head.",
        createdAt: new Date("2026-11-12T19:09:34Z"),
        deliveredHeadSha: APPROVED_HEAD,
      });
      mockMergedBranch();
      serveDeliveryBranchHead(DELIVERY_HEAD);

      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      const res = await request(app)
        .post(`/api/issues/${identifier}/comments`)
        .send({ body: "## Review: APPROVED\n\nShip it." });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const row = await issueRow(issueId);
      expect(row?.status).toBe("in_review");
      expect(row?.executionState).toMatchObject({
        status: "pending",
        currentStageId: secondStageId,
        completedStageIds: [firstStageId],
        currentParticipant: { type: "agent", agentId: secondReviewerAgentId },
      });
      const firstStageDecisions = await db
        .select({ actorAgentId: issueExecutionDecisions.actorAgentId, outcome: issueExecutionDecisions.outcome })
        .from(issueExecutionDecisions)
        .where(and(eq(issueExecutionDecisions.issueId, issueId), eq(issueExecutionDecisions.stageId, firstStageId)));
      expect(firstStageDecisions).toEqual([{ actorAgentId: reviewerAgentId, outcome: "approved" }]);
      expect(await auditRows(companyId, issueId, "issue.done_transition_ladder_recovered_from_decisions")).toHaveLength(0);
    });

    // Release assurance round 5: a final-stage approval that completes the
    // ladder rests on the earlier stages' recorded approvals, so each of them
    // must name the proven delivery head on the PATCH and comment doors too.
    const TIER2_APPROVAL_LINE =
      "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: the reviewer probe verified the changed path.";
    async function approveFinalStage(door: "patch" | "comment", firstStageHead: string) {
      const seeded = await seedIssueAwaitingReview(door === "patch" ? `S24237${firstStageHead[0]!.toUpperCase()}P` : `S24237${firstStageHead[0]!.toUpperCase()}C`, { stageCount: 2 });
      const { companyId, reviewerAgentId, secondReviewerAgentId, issueId, identifier } = seeded;
      mockMergedBranch();
      serveDeliveryBranchHead(DELIVERY_HEAD);
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      const first = await request(app).post(`/api/issues/${identifier}/comments`).send({ body: "## Review: APPROVED\n\nStage one." });
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(await statusOf(issueId)).toBe("in_review");
      await bindDecisionRowsToHead(issueId, firstStageHead);
      currentActor = agentActor(companyId, secondReviewerAgentId, await seedRun(companyId, secondReviewerAgentId, issueId));
      const res = door === "patch"
        ? await request(app).patch(`/api/issues/${identifier}`)
          .send({ status: "done", comment: `Approved.\n\nkind: review\ndecision: approved\n\n${TIER2_APPROVAL_LINE}` })
        : await request(app).post(`/api/issues/${identifier}/comments`)
          .send({ body: `## Review: APPROVED\n\nShip it.\n\n${TIER2_APPROVAL_LINE}` });
      return { seeded, res };
    }

    it.each(["patch", "comment"] as const)(
      "%s: a final-stage approval is refused when an earlier stage's approval names another head (SUP-24233)",
      async (door) => {
        const { seeded, res } = await approveFinalStage(door, APPROVED_HEAD);

        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.details).toEqual({
          code: "durable_approval_head_mismatch",
          closingHeadSha: DELIVERY_HEAD,
          unboundStages: [{ stageId: seeded.firstStageId, deliveredHeadSha: APPROVED_HEAD }],
        });
        expect(await statusOf(seeded.issueId)).toBe("in_review");
        const secondStageDecisions = await db.select().from(issueExecutionDecisions)
          .where(and(eq(issueExecutionDecisions.issueId, seeded.issueId), eq(issueExecutionDecisions.stageId, seeded.secondStageId)));
        expect(secondStageDecisions).toHaveLength(0);
      },
    );

    it.each(["patch", "comment"] as const)(
      "%s: a final-stage approval closes when every earlier stage's approval names the delivery head (SUP-24233)",
      async (door) => {
        const { seeded, res } = await approveFinalStage(door, DELIVERY_HEAD);

        expect(res.status, JSON.stringify(res.body)).toBe(door === "patch" ? 200 : 201);
        expect(await statusOf(seeded.issueId)).toBe("done");
      },
    );

    it.each(["patch", "comment"] as const)(
      "%s: a final-stage approval closes a two-stage record_only card that records no delivery (SUP-24233)",
      async (door) => {
        const seeded = await seedIssueAwaitingReview(door === "patch" ? "S24239P" : "S24239C", { stageCount: 2, deliveryRequirement: "record_only" });
        const { companyId, reviewerAgentId, secondReviewerAgentId, issueId, identifier } = seeded;
        await clearWorkspacePointer(issueId);
        await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
        mockNoOpenPulls();
        currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
        const first = await request(app).post(`/api/issues/${identifier}/comments`).send({ body: "## Review: APPROVED\n\nStage one." });
        expect(first.status, JSON.stringify(first.body)).toBe(201);
        expect(await statusOf(issueId)).toBe("in_review");
        currentActor = agentActor(companyId, secondReviewerAgentId, await seedRun(companyId, secondReviewerAgentId, issueId));

        const res = door === "patch"
          ? await request(app).patch(`/api/issues/${identifier}`)
            .send({ status: "done", comment: `Approved.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}` })
          : await request(app).post(`/api/issues/${identifier}/comments`)
            .send({ body: `## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}` });

        expect(res.status, JSON.stringify(res.body)).toBe(door === "patch" ? 200 : 201);
        expect(await statusOf(issueId)).toBe("done");
        const secondStageDecisions = await db.select().from(issueExecutionDecisions)
          .where(and(eq(issueExecutionDecisions.issueId, issueId), eq(issueExecutionDecisions.stageId, seeded.secondStageId)));
        expect(secondStageDecisions.map((row) => row.outcome)).toEqual(["approved"]);
      },
    );

    // Release assurance round 6: a card whose execution-workspace pointer is
    // cleared still records its delivery identity in `executionState.delivery`.
    // That identity makes it a delivery card, so a close that rests on recorded
    // approvals needs a proven head; the identity itself proves none.
    async function recordDeliveryIdentity(issueId: string, identifier: string) {
      const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
      await db.update(issues).set({
        executionState: {
          ...(row?.executionState as Record<string, unknown>),
          delivery: {
            branch: `${identifier}-test-branch`,
            headSha: DELIVERY_HEAD,
            prNumber: 404,
            prUrl: "https://github.com/TEA-Core/paperclip/pull/404",
          },
        },
      }).where(eq(issues.id, issueId));
    }

    it.each(["patch", "comment"] as const)(
      "%s: a final-stage approval is refused when the pointer is cleared but the card records its delivery identity (SUP-24233)",
      async (door) => {
        const seeded = await seedIssueAwaitingReview(door === "patch" ? "S24241P" : "S24241C", { stageCount: 2, deliveryRequirement: "record_only" });
        const { companyId, reviewerAgentId, secondReviewerAgentId, issueId, identifier } = seeded;
        await clearWorkspacePointer(issueId);
        await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
        mockNoOpenPulls();
        currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
        const first = await request(app).post(`/api/issues/${identifier}/comments`).send({ body: "## Review: APPROVED\n\nStage one." });
        expect(first.status, JSON.stringify(first.body)).toBe(201);
        await recordDeliveryIdentity(issueId, identifier);
        currentActor = agentActor(companyId, secondReviewerAgentId, await seedRun(companyId, secondReviewerAgentId, issueId));

        const res = door === "patch"
          ? await request(app).patch(`/api/issues/${identifier}`)
            .send({ status: "done", comment: `Approved.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}` })
          : await request(app).post(`/api/issues/${identifier}/comments`)
            .send({ body: `## Review: APPROVED\n\nShip it.\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}` });

        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.details).toEqual({ code: "durable_approval_head_unproven", reason: "no_recorded_delivery_branch" });
        expect(await statusOf(issueId)).toBe("in_review");
        const secondStageDecisions = await db.select().from(issueExecutionDecisions)
          .where(and(eq(issueExecutionDecisions.issueId, issueId), eq(issueExecutionDecisions.stageId, seeded.secondStageId)));
        expect(secondStageDecisions).toHaveLength(0);
      },
    );

    // Release assurance round 6 (captain scope): a review ladder that records
    // no delivery of any kind keeps its earlier close, also for a board done
    // that rests on its recorded approvals. The same card with a recorded
    // delivery identity is held to the head rule.
    async function seedNoDeliveryApprovedCard(issuePrefix: string) {
      const card = await seedBoardApprovedCard(issuePrefix, { deliveryRequirement: "record_only" });
      await clearWorkspacePointer(card.issueId);
      await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, card.issueId));
      mockNoOpenPulls();
      currentActor = boardOwner(card.companyId);
      return card;
    }

    it("PATCH: a board done closes a record_only card with review history that records no delivery (SUP-24233)", async () => {
      const card = await seedNoDeliveryApprovedCard("S24242A");

      const res = await request(app)
        .patch(`/api/issues/${card.identifier}`)
        .send({ status: "done", comment: `Board close.\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}` });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(card.issueId)).toBe("done");
    });

    it("PATCH: a board done on the same card is refused once it records a delivery identity (SUP-24233)", async () => {
      const card = await seedNoDeliveryApprovedCard("S24242B");
      await recordDeliveryIdentity(card.issueId, card.identifier);

      const res = await request(app)
        .patch(`/api/issues/${card.identifier}`)
        .send({ status: "done", comment: `Board close.\n\nClosed at Tier 2 (live): ${RECORD_ONLY_EVIDENCE}` });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toEqual({ code: "durable_approval_head_unproven", reason: "no_recorded_delivery_branch" });
      expect(await statusOf(card.issueId)).toBe("in_progress");
    });

    it("PATCH: a board done is refused when the delivery-branch head moves before the locked write (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24237T");
      currentActor = boardOwner(seeded.companyId);
      let liveHead = DELIVERY_HEAD;
      mockMergedBranchWithConcurrentWrite(async () => {
        liveHead = LATER_HEAD;
      });
      const answer = mockGhFetch.getMockImplementation();
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) =>
        url.includes("/git/ref/heads/")
          ? new Response(JSON.stringify({ object: { sha: liveHead } }), { status: 200 })
          : answer!(url, init));

      const res = await request(app).patch(`/api/issues/${seeded.identifier}`).send({ status: "done", comment: "Board close." });

      expect(liveHead).toBe(LATER_HEAD);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toEqual({ code: "durable_approval_close_conflict", issueId: seeded.issueId });
      expect(await statusOf(seeded.issueId)).toBe("in_review");
    });

    it("PATCH: a record_only card with review history is held to the same head proof (SUP-24233)", async () => {
      const card = await seedBoardApprovedCard("S24233R", { deliveryRequirement: "record_only" });

      const res = await closeReopenAndCloseAgain(card, { approvalHead: APPROVED_HEAD });

      await expectHeadMismatchRefusal(card, res, {
        closingHeadSha: DELIVERY_HEAD,
        unboundStages: [{ stageId: card.firstStageId, deliveredHeadSha: APPROVED_HEAD }],
      });
    });

    it("PATCH: a board done on a completed ladder is refused when the delivery branch is gone (SUP-24233)", async () => {
      const { companyId, issueId, identifier } = await seedBoardApprovedCard("S24233Y");
      currentActor = boardOwner(companyId);
      mockMergedBranch();
      serveDeliveryBranchHead(null);
      serveMergedBranchPullRequest(DELIVERY_HEAD);

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "Approved and merged; closing." });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toEqual({ code: "durable_approval_head_unproven", reason: "delivery_head_unreadable" });
      expect(await statusOf(issueId)).toBe("in_progress");
      expect(pullRequestListReads()).toBe(0);
    });

    it("receipt recovery: a ladder with an auto-skipped stage is refused by stage integrity before the head check (SUP-24233)", async () => {
      const seeded = await seedIssueAwaitingReview("S24233K", { stageCount: 2 });
      await recordBoardDecisions(seeded, "approved", new Date("2026-11-12T19:09:34Z"), [
        { stageId: seeded.secondStageId, decidedForAgentId: seeded.secondReviewerAgentId },
      ]);
      await db
        .update(issues)
        .set({
          status: "in_progress",
          assigneeAgentId: seeded.implementerAgentId,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: seeded.implementerAgentId, userId: null },
            reviewRequest: null,
            completedStageIds: [seeded.firstStageId, seeded.secondStageId],
            skippedStageIds: [seeded.firstStageId],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
            monitor: null,
            changesRequestedCount: 0,
          },
        })
        .where(eq(issues.id, seeded.issueId));
      currentActor = boardOwner(seeded.companyId);
      mockGhFetch.mockClear();

      const receipt = await request(app)
        .post(`/api/issues/${seeded.issueId}/delivery-receipt-recovery`)
        .send(receiptRecoveryBody(DELIVERY_HEAD, "recover-skipped-ladder"));

      expect(receipt.status, JSON.stringify(receipt.body)).toBe(409);
      expect(receipt.body.reason).toBe("guard-b:skipped-stage");
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect(await db.select().from(issueDeliveryReceipts).where(eq(issueDeliveryReceipts.sourceIssueId, seeded.issueId))).toHaveLength(0);
    });

    it("PATCH: a done is refused when one stage's approval names another head (SUP-24233)", async () => {
      const seeded = await seedIssueAwaitingReview("S24233C", { stageCount: 2 });
      await recordBoardDecisions(seeded, "approved", APPROVED_AT, [
        { stageId: seeded.firstStageId, decidedForAgentId: seeded.reviewerAgentId },
        { stageId: seeded.secondStageId, decidedForAgentId: seeded.secondReviewerAgentId },
      ]);
      await db.update(issueExecutionDecisions).set({ deliveredHeadSha: LATER_HEAD })
        .where(and(eq(issueExecutionDecisions.issueId, seeded.issueId), eq(issueExecutionDecisions.stageId, seeded.secondStageId)));

      const res = await reopenAndClose(seeded);

      await expectHeadMismatchRefusal(seeded, res, {
        closingHeadSha: DELIVERY_HEAD,
        unboundStages: [{ stageId: seeded.secondStageId, deliveredHeadSha: LATER_HEAD }],
      });
    });

    it("recovery resolve: a done on approvals made on another head than the delivery-branch head is refused (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24233I");
      await bindDecisionRowsToHead(seeded.issueId, APPROVED_HEAD);
      await reopenWithNullState(seeded, seeded.implementerAgentId);
      const runId = await seedRun(seeded.companyId, seeded.implementerAgentId, seeded.issueId);
      await seedRecoveryAction(seeded, seeded.implementerAgentId, runId);
      currentActor = agentActor(seeded.companyId, seeded.implementerAgentId, runId);
      mockMergedBranch();
      serveDeliveryBranchHead(DELIVERY_HEAD);

      const res = await resolveRecoveryAsDone(seeded);

      await expectHeadMismatchRefusal(seeded, res, {
        closingHeadSha: DELIVERY_HEAD,
        unboundStages: [{ stageId: seeded.firstStageId, deliveredHeadSha: APPROVED_HEAD }],
      });
    });

    // Release assurance round 2: a `done` that records no decision of its own
    // (a board close of a pending or completed ladder) closes on approvals that
    // are already recorded, so each one that names a head is bound to the
    // delivery-branch head as well.
    async function boardDone(card: { companyId: string; identifier: string }, body: Record<string, unknown> = {}) {
      mockMergedBranch();
      serveDeliveryBranchHead(DELIVERY_HEAD);
      currentActor = boardOwner(card.companyId);
      return request(app).patch(`/api/issues/${card.identifier}`).send({ status: "done", comment: "Board close.", ...body });
    }

    async function cardRow(issueId: string) {
      const [row] = await db
        .select({ status: issues.status, deliveryRequirement: issues.deliveryRequirement, executionState: issues.executionState })
        .from(issues)
        .where(eq(issues.id, issueId));
      return row;
    }

    function expectStaleApprovalRefused(res: request.Response, stageId: string, recordedHead: string | null) {
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toEqual({
        code: "durable_approval_head_mismatch",
        closingHeadSha: DELIVERY_HEAD,
        unboundStages: [{ stageId, deliveredHeadSha: recordedHead }],
      });
    }

    it("PATCH: a board done on a pending ladder is refused when its recorded approval names another head (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24233P");
      await bindDecisionRowsToHead(seeded.issueId, APPROVED_HEAD);

      const res = await boardDone(seeded);

      expectStaleApprovalRefused(res, seeded.firstStageId, APPROVED_HEAD);
      expect((await cardRow(seeded.issueId))?.status).toBe("in_review");
    });

    it("PATCH: a board done on a pending ladder closes when its recorded approval names the delivery head (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24233Q");

      const res = await boardDone(seeded);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await cardRow(seeded.issueId))?.status).toBe("done");
    });

    it("PATCH: a board done on a pending ladder is refused when its recorded approval names no head (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24234A");
      await bindDecisionRowsToHead(seeded.issueId, null);

      const res = await boardDone(seeded);

      expectStaleApprovalRefused(res, seeded.firstStageId, null);
      expect((await cardRow(seeded.issueId))?.status).toBe("in_review");
    });

    it("PATCH: a board done on a completed ladder is refused when its recorded approval names another head (SUP-24233)", async () => {
      const card = await seedBoardApprovedCard("S24233T");
      await bindDecisionRowsToHead(card.issueId, APPROVED_HEAD);

      const res = await boardDone(card);

      expectStaleApprovalRefused(res, card.firstStageId, APPROVED_HEAD);
      const row = await cardRow(card.issueId);
      expect(row?.status).toBe("in_progress");
      expect(row?.executionState).toMatchObject({ status: "completed" });
    });

    // Release assurance round 4 (captain decision, option B): a card with review
    // history closes on recorded approvals only on a proven delivery head. The
    // head comes from the card's recorded delivery branch; when workspace
    // cleanup clears the issue's execution-workspace pointer, nothing proves it.
    async function clearWorkspacePointer(issueId: string) {
      await db.update(issues).set({ executionWorkspaceId: null }).where(eq(issues.id, issueId));
    }

    it.each([
      ["no head (a legacy row)", "S24235A", null],
      ["the delivery head", "S24235B", DELIVERY_HEAD],
    ])("PATCH: a board done on a pending ladder whose approval names %s is refused once the workspace pointer is cleared (SUP-24233)", async (_label, prefix, head) => {
      const seeded = await seedParticipantApprovedCard(prefix);
      await bindDecisionRowsToHead(seeded.issueId, head);
      await clearWorkspacePointer(seeded.issueId);

      const res = await boardDone(seeded);

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toEqual({ code: "durable_approval_head_unproven", reason: "no_recorded_delivery_branch" });
      expect((await cardRow(seeded.issueId))?.status).toBe("in_review");
      expect(await auditRows(seeded.companyId, seeded.issueId, "issue.durable_approval_close_override")).toHaveLength(0);
    });

    it("PATCH: the board override with a written reason closes an unproven card and records the reason on it (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24235C");
      await bindDecisionRowsToHead(seeded.issueId, null);
      await clearWorkspacePointer(seeded.issueId);
      const reason = "The approval predates head recording; the merged delivery was checked by hand.";

      const res = await boardDone(seeded, { durableApprovalCloseOverride: { reason, issueId: seeded.issueId, headSha: null } });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await cardRow(seeded.issueId))?.status).toBe("done");
      const overrides = await auditRows(seeded.companyId, seeded.issueId, "issue.durable_approval_close_override");
      expect(overrides).toHaveLength(1);
      expect(overrides[0]?.details).toEqual({
        reason,
        headSha: null,
        refusal: { code: "durable_approval_head_unproven", reason: "no_recorded_delivery_branch" },
      });
    });

    it.each([
      ["no reason", "S24235D", {}],
      ["a blank reason", "S24235G", { reason: "   " }],
      ["a reason too short to explain the close", "S24235H", { reason: "ok" }],
    ])("PATCH: a board override with %s is refused and the card stays open (SUP-24233)", async (_label, prefix, override) => {
      const seeded = await seedParticipantApprovedCard(prefix);
      await clearWorkspacePointer(seeded.issueId);

      const res = await boardDone(seeded, { durableApprovalCloseOverride: { issueId: seeded.issueId, headSha: null, ...override } });

      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect((await cardRow(seeded.issueId))?.status).toBe("in_review");
      expect(await auditRows(seeded.companyId, seeded.issueId, "issue.durable_approval_close_override")).toHaveLength(0);
    });

    it("PATCH: an agent cannot use the board override (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24235E");
      await clearWorkspacePointer(seeded.issueId);
      await reopenWithNullState(seeded, seeded.implementerAgentId);
      mockMergedBranch();
      currentActor = agentActor(seeded.companyId, seeded.implementerAgentId, await seedRun(seeded.companyId, seeded.implementerAgentId, seeded.issueId));

      const res = await request(app).patch(`/api/issues/${seeded.identifier}`).send({
        status: "done",
        comment: "Closing after the approved delivery.",
        doneTier: TIER2_DONE,
        durableApprovalCloseOverride: { reason: "An agent tries to waive the head proof.", issueId: seeded.issueId, headSha: null },
      });

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.details).toEqual({ code: "durable_approval_close_override_board_only" });
      expect((await cardRow(seeded.issueId))?.status).toBe("in_progress");
      expect(await auditRows(seeded.companyId, seeded.issueId, "issue.durable_approval_close_override")).toHaveLength(0);
    });

    // Release assurance round 5: an override is bound to one card and one head,
    // and is single use.
    it("PATCH: a board override cannot be replayed on the card it closed (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24238A");
      await clearWorkspacePointer(seeded.issueId);
      const override = { reason: "Replay check: the delivery was verified by hand.", issueId: seeded.issueId, headSha: null };
      expect((await boardDone(seeded, { durableApprovalCloseOverride: override })).status).toBe(200);

      const replay = await boardDone(seeded, { durableApprovalCloseOverride: override });

      expect(replay.status, JSON.stringify(replay.body)).toBe(409);
      expect(replay.body.details).toEqual({ code: "durable_approval_close_override_not_applicable", issueId: seeded.issueId });
      expect(await auditRows(seeded.companyId, seeded.issueId, "issue.durable_approval_close_override")).toHaveLength(1);
    });

    it("PATCH: a board override names one card, and a used reason cannot close another card (SUP-24233)", async () => {
      const first = await seedParticipantApprovedCard("S24238B");
      const second = await seedParticipantApprovedCard("S24238C");
      await clearWorkspacePointer(first.issueId);
      await clearWorkspacePointer(second.issueId);
      const reason = "Cross-card check: the delivery was verified by hand.";
      expect((await boardDone(first, { durableApprovalCloseOverride: { reason, issueId: first.issueId, headSha: null } })).status).toBe(200);

      const otherCard = await boardDone(second, { durableApprovalCloseOverride: { reason, issueId: first.issueId, headSha: null } });
      expect(otherCard.status, JSON.stringify(otherCard.body)).toBe(409);
      expect(otherCard.body.details).toEqual({ code: "durable_approval_close_override_not_applicable", issueId: second.issueId });

      // The same reason was already used on another card of this company.
      await db.insert(activityLog).values({
        companyId: second.companyId,
        actorType: "user",
        actorId: "cloud-user-1",
        action: "issue.durable_approval_close_override",
        entityType: "issue",
        entityId: randomUUID(),
        details: { reason, headSha: null, refusal: { code: "durable_approval_head_unproven", reason: "no_recorded_delivery_branch" } },
      });
      const reused = await boardDone(second, { durableApprovalCloseOverride: { reason, issueId: second.issueId, headSha: null } });
      expect(reused.status, JSON.stringify(reused.body)).toBe(409);
      expect(reused.body.details).toEqual({ code: "durable_approval_close_override_consumed", issueId: second.issueId });
      expect((await cardRow(second.issueId))?.status).toBe("in_review");
      expect(await auditRows(second.companyId, second.issueId, "issue.durable_approval_close_override")).toHaveLength(0);
    });

    it("PATCH: a board override applies only to the head the close was refused on (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24238D");
      await bindDecisionRowsToHead(seeded.issueId, APPROVED_HEAD);
      const reason = "Head check: the stale approval was re-checked by hand.";

      const wrongHead = await boardDone(seeded, { durableApprovalCloseOverride: { reason, issueId: seeded.issueId, headSha: null } });
      expect(wrongHead.status, JSON.stringify(wrongHead.body)).toBe(409);
      expect(wrongHead.body.details).toMatchObject({
        code: "durable_approval_close_override_head_mismatch", overrideHeadSha: null, closingHeadSha: DELIVERY_HEAD,
      });
      expect((await cardRow(seeded.issueId))?.status).toBe("in_review");

      const closed = await boardDone(seeded, { durableApprovalCloseOverride: { reason, issueId: seeded.issueId, headSha: DELIVERY_HEAD } });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      const overrides = await auditRows(seeded.companyId, seeded.issueId, "issue.durable_approval_close_override");
      expect(overrides.map((row) => (row.details as Record<string, unknown>).headSha)).toEqual([DELIVERY_HEAD]);
    });

    it("PATCH: a board override on a close the head rule admits is refused, not ignored (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24238E");

      const res = await boardDone(seeded, {
        durableApprovalCloseOverride: { reason: "Not needed: the head is proven.", issueId: seeded.issueId, headSha: DELIVERY_HEAD },
      });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toEqual({ code: "durable_approval_close_override_not_applicable", issueId: seeded.issueId });
      expect((await cardRow(seeded.issueId))?.status).toBe("in_review");
    });

    it("PATCH: a board done is refused when the workspace pointer is cleared while it is in flight (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24235F");
      currentActor = boardOwner(seeded.companyId);
      mockMergedBranchWithConcurrentWrite(() => clearWorkspacePointer(seeded.issueId));
      serveDeliveryBranchHead(DELIVERY_HEAD);

      const res = await request(app).patch(`/api/issues/${seeded.identifier}`).send({ status: "done", comment: "Board close." });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toEqual({ code: "durable_approval_close_conflict", issueId: seeded.issueId });
      expect((await cardRow(seeded.issueId))?.status).toBe("in_review");
    });

    it("PATCH: a board done is refused when an approval on another head is recorded while it is in flight (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24233N");
      currentActor = boardOwner(seeded.companyId);
      mockMergedBranchWithConcurrentWrite(async () => {
        await db.insert(issueExecutionDecisions).values({
          companyId: seeded.companyId,
          issueId: seeded.issueId,
          stageId: seeded.firstStageId,
          stageType: "review",
          actorAgentId: seeded.reviewerAgentId,
          outcome: "approved",
          body: "approved again on a later head",
          createdAt: new Date(),
          deliveredHeadSha: LATER_HEAD,
        });
      });
      serveDeliveryBranchHead(DELIVERY_HEAD);

      const res = await request(app).patch(`/api/issues/${seeded.identifier}`).send({ status: "done", comment: "Board close." });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details).toEqual({ code: "durable_approval_close_conflict", issueId: seeded.issueId });
      expect((await cardRow(seeded.issueId))?.status).toBe("in_review");
    });

    it("PATCH: an attached board landing proof does not stand in for a deleted delivery branch; only the board override closes the card (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24236A");
      await db.insert(activityLog).values({
        companyId: seeded.companyId,
        actorType: "user",
        actorId: "cloud-user-1",
        action: "issue.landing_proof_attached",
        entityType: "issue",
        entityId: seeded.issueId,
        details: { owner: "TEA-Core", repo: "paperclip", pullRequestNumber: 404, mergeCommitSha: LATER_HEAD, headSha: DELIVERY_HEAD },
      });
      await reopenWithNullState(seeded, seeded.implementerAgentId);
      mockMergedBranch();
      serveDeliveryBranchHead(null);

      currentActor = boardOwner(seeded.companyId);
      const refused = await request(app).patch(`/api/issues/${seeded.identifier}`).send({ status: "done", comment: "Board close." });
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.details).toEqual({ code: "durable_approval_head_unproven", reason: "delivery_head_unreadable" });
      expect((await cardRow(seeded.issueId))?.status).toBe("in_progress");

      currentActor = agentActor(seeded.companyId, seeded.implementerAgentId, await seedRun(seeded.companyId, seeded.implementerAgentId, seeded.issueId));
      const agentAttempt = await request(app).patch(`/api/issues/${seeded.identifier}`).send({
        status: "done",
        comment: "Closing on the landing proof.",
        doneTier: TIER2_DONE,
        durableApprovalCloseOverride: { reason: "An agent tries to waive the head proof.", issueId: seeded.issueId, headSha: null },
      });
      expect(agentAttempt.status, JSON.stringify(agentAttempt.body)).toBe(403);
      expect(agentAttempt.body.details).toEqual({ code: "durable_approval_close_override_board_only" });
      expect((await cardRow(seeded.issueId))?.status).toBe("in_progress");

      const reason = "The branch was deleted at merge; the merged pull request was checked by hand.";
      currentActor = boardOwner(seeded.companyId);
      const overridden = await request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({ status: "done", comment: "Board close.", durableApprovalCloseOverride: { reason, issueId: seeded.issueId, headSha: null } });
      expect(overridden.status, JSON.stringify(overridden.body)).toBe(200);
      expect((await cardRow(seeded.issueId))?.status).toBe("done");
      const overrides = await auditRows(seeded.companyId, seeded.issueId, "issue.durable_approval_close_override");
      expect(overrides).toHaveLength(1);
      expect(overrides[0]?.details).toEqual({
        reason,
        headSha: null,
        refusal: { code: "durable_approval_head_unproven", reason: "delivery_head_unreadable" },
      });
    });

    // A done re-asserted on an already closed card is refused as already done
    // at the request, before any delivered-head proof could refuse it.
    it("PATCH: a done re-asserted on an already closed card with headless approvals and a deleted branch is refused only as already done (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24236B");
      await bindDecisionRowsToHead(seeded.issueId, null);
      await db
        .update(issues)
        .set({ status: "done", assigneeAgentId: seeded.implementerAgentId, executionState: null })
        .where(eq(issues.id, seeded.issueId));
      mockMergedBranch();
      serveDeliveryBranchHead(null);
      currentActor = boardOwner(seeded.companyId);

      const res = await request(app).patch(`/api/issues/${seeded.identifier}`).send({ status: "done", comment: "Still done." });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("done_transition_already_done");
      expect(res.body.details).toMatchObject({ stage: "request" });
      expect((await cardRow(seeded.issueId))?.status).toBe("done");
    });

    it("recovery resolve: a done that would re-arm review is not refused for an unproven delivery head (SUP-24233)", async () => {
      const seeded = await seedParticipantApprovedCard("S24236C");
      await recordAgentDecision(seeded, {
        stageId: seeded.firstStageId, stageType: "review", actorAgentId: seeded.reviewerAgentId, outcome: "changes_requested",
        createdAt: new Date("2026-11-12T19:30:00Z"),
      });
      await reopenWithNullState(seeded, seeded.implementerAgentId);
      await clearWorkspacePointer(seeded.issueId);
      const runId = await seedRun(seeded.companyId, seeded.implementerAgentId, seeded.issueId);
      await seedRecoveryAction(seeded, seeded.implementerAgentId, runId);
      currentActor = agentActor(seeded.companyId, seeded.implementerAgentId, runId);
      mockMergedBranch();

      const res = await resolveRecoveryAsDone(seeded);

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("done_transition_missing_delivery");
      expect((await cardRow(seeded.issueId))?.status).toBe("in_progress");
    });

    it("PATCH: an approval superseded by a later changes_requested still re-arms the stage (fail closed)", async () => {
      const seeded = await seedBoardApprovedCard("S24054C");
      const { companyId, reviewerAgentId, implementerAgentId, issueId, identifier, firstStageId } = seeded;
      await recordBoardDecision(seeded, "changes_requested", new Date("2026-11-12T19:30:00Z"));
      await db.update(issues).set({ executionState: null }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, implementerAgentId, await seedRun(companyId, implementerAgentId, issueId));
      mockMergedBranch();

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "Addressed the requested changes." });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const row = await issueRow(issueId);
      expect(row?.status).toBe("in_review");
      expect(row?.assigneeAgentId).toBe(reviewerAgentId);
      expect(row?.executionState).toMatchObject({ status: "pending", currentStageId: firstStageId });
      expect(await auditRows(companyId, issueId, "issue.done_transition_ladder_recovered_from_decisions")).toHaveLength(0);
    });

    // Release-assurance B1/B2: an approval recorded under a policy that was edited
    // afterwards, or a self-approval, is not a durable approval. The `done` then
    // re-arms review exactly as it does without durable approvals.
    type SeededCard = {
      companyId: string;
      reviewerAgentId: string;
      implementerAgentId: string;
      secondReviewerAgentId: string;
      issueId: string;
      identifier: string;
      firstStageId: string;
      secondStageId: string;
    };
    type PolicyStage = { id: string; type: "review" | "approval"; participants: Array<string | { userId: string }> };

    async function writePolicy(seeded: SeededCard, stages: PolicyStage[]) {
      await db
        .update(issues)
        .set({
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            returnAssigneeAgentId: seeded.implementerAgentId,
            stages: stages.map((stage) => ({
              id: stage.id,
              type: stage.type,
              approvalsNeeded: 1,
              participants: stage.participants.map((participant) =>
                typeof participant === "string"
                  ? { type: "agent", agentId: participant, userId: null }
                  : { type: "user", agentId: null, userId: participant.userId },
              ),
            })),
          },
        })
        .where(eq(issues.id, seeded.issueId));
    }

    async function recordAgentDecision(
      seeded: SeededCard,
      decision: { stageId: string; stageType: "review" | "approval"; actorAgentId: string; outcome: "approved" | "changes_requested"; createdAt: Date },
    ) {
      await db.insert(issueExecutionDecisions).values({
        companyId: seeded.companyId,
        issueId: seeded.issueId,
        stageId: decision.stageId,
        stageType: decision.stageType,
        actorAgentId: decision.actorAgentId,
        outcome: decision.outcome,
        body: `${decision.outcome}`,
        createdAt: decision.createdAt,
        deliveredHeadSha: DELIVERY_HEAD,
      });
    }

    /** Reopen with a null projection, back in_progress to `assigneeAgentId` (null: unassigned). */
    async function reopenWithNullState(seeded: SeededCard, assigneeAgentId: string | null) {
      await db
        .update(issues)
        .set({ status: "in_progress", assigneeAgentId, executionState: null })
        .where(eq(issues.id, seeded.issueId));
    }

    /** Reopen with a null projection, back to the return assignee in_progress, then its Tier 2 `done` on the delivery head. */
    async function reopenAndClose(seeded: SeededCard, mockGitHub: () => void = mockMergedBranch) {
      await reopenWithNullState(seeded, seeded.implementerAgentId);
      currentActor = agentActor(
        seeded.companyId,
        seeded.implementerAgentId,
        await seedRun(seeded.companyId, seeded.implementerAgentId, seeded.issueId),
      );
      mockGitHub();
      serveDeliveryBranchHead(DELIVERY_HEAD);
      return request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({ status: "done", comment: "Closing after the approved delivery.", doneTier: TIER2_DONE });
    }

    /**
     * `mockMergedBranch`, plus one write that lands on the first GitHub call. The
     * done guard makes that call after the transition was computed from the
     * unlocked read and before the write transaction takes the row lock, so the
     * write models a concurrent change that commits in that window.
     */
    function mockMergedBranchWithConcurrentWrite(write: () => Promise<void>) {
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      let written = false;
      mockGhFetch.mockImplementation(async (url: string) => {
        if (!written) {
          written = true;
          await write();
        }
        if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        if (url.includes("/commits/")) return new Response(JSON.stringify({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }), { status: 200 });
        return new Response(JSON.stringify({}), { status: 404 });
      });
    }

    async function seedRecoveryAction(seeded: SeededCard, ownerAgentId: string, runId: string) {
      const now = new Date();
      await db.insert(issueRecoveryActions).values({
        companyId: seeded.companyId,
        sourceIssueId: seeded.issueId,
        recoveryIssueId: null,
        kind: "missing_disposition",
        status: "active",
        ownerType: "agent",
        ownerAgentId,
        ownerUserId: null,
        previousOwnerAgentId: null,
        returnOwnerAgentId: null,
        cause: "successful_run_missing_issue_disposition",
        fingerprint: `missing-disposition:${seeded.issueId}`,
        evidence: { runId },
        nextAction: "Choose a valid issue disposition.",
        attemptCount: 1,
        lastAttemptAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }

    function resolveRecoveryAsDone(seeded: SeededCard) {
      return request(app)
        .post(`/api/issues/${seeded.issueId}/recovery-actions/resolve`)
        .send({
          outcome: "restored",
          sourceIssueStatus: "done",
          resolutionNote: "Closing after the approved delivery.",
          doneTier: TIER2_DONE,
        });
    }

    async function expectReviewReArmed(
      seeded: SeededCard,
      res: request.Response,
      expected: { stageId: string; assigneeAgentId: string },
    ) {
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const row = await issueRow(seeded.issueId);
      expect(row?.status).toBe("in_review");
      expect(row?.assigneeAgentId).toBe(expected.assigneeAgentId);
      expect(row?.executionState).toMatchObject({ status: "pending", currentStageId: expected.stageId });
      expect(
        await auditRows(seeded.companyId, seeded.issueId, "issue.done_transition_ladder_recovered_from_decisions"),
      ).toHaveLength(0);
    }

    const APPROVED_AT = new Date("2026-11-12T19:09:34Z");

    it("PATCH: a current participant's approval under the unchanged policy still closes on the durable approval", async () => {
      const seeded = await seedIssueAwaitingReview("S24054D");
      await recordAgentDecision(seeded, {
        stageId: seeded.firstStageId, stageType: "review", actorAgentId: seeded.reviewerAgentId, outcome: "approved", createdAt: APPROVED_AT,
      });

      const res = await reopenAndClose(seeded);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(seeded.issueId)).toBe("done");
      await vi.waitFor(
        async () => {
          const found = await auditRows(seeded.companyId, seeded.issueId, "issue.done_transition_ladder_recovered_from_decisions");
          if (found.length === 0) throw new Error("waiting for audit row");
        },
        { timeout: 5000 },
      );
    });

    it("PATCH: a participant approval does not count after that participant was replaced on the stage", async () => {
      const seeded = await seedIssueAwaitingReview("S24054E");
      await recordAgentDecision(seeded, {
        stageId: seeded.firstStageId, stageType: "review", actorAgentId: seeded.reviewerAgentId, outcome: "approved", createdAt: APPROVED_AT,
      });
      await writePolicy(seeded, [{ id: seeded.firstStageId, type: "review", participants: [seeded.secondReviewerAgentId] }]);

      const res = await reopenAndClose(seeded);

      await expectReviewReArmed(seeded, res, { stageId: seeded.firstStageId, assigneeAgentId: seeded.secondReviewerAgentId });
    });

    it("PATCH: a board stage approval does not count after the participant it decided for was replaced", async () => {
      const seeded = await seedIssueAwaitingReview("S24054F");
      await recordBoardDecision(seeded, "approved", APPROVED_AT);
      await writePolicy(seeded, [{ id: seeded.firstStageId, type: "review", participants: [seeded.secondReviewerAgentId] }]);

      const res = await reopenAndClose(seeded);

      await expectReviewReArmed(seeded, res, { stageId: seeded.firstStageId, assigneeAgentId: seeded.secondReviewerAgentId });
    });

    it("PATCH: an approval does not count after the stage type was flipped", async () => {
      const seeded = await seedIssueAwaitingReview("S24054G");
      await recordAgentDecision(seeded, {
        stageId: seeded.firstStageId, stageType: "review", actorAgentId: seeded.reviewerAgentId, outcome: "approved", createdAt: APPROVED_AT,
      });
      await writePolicy(seeded, [{ id: seeded.firstStageId, type: "approval", participants: [seeded.reviewerAgentId] }]);

      const res = await reopenAndClose(seeded);

      await expectReviewReArmed(seeded, res, { stageId: seeded.firstStageId, assigneeAgentId: seeded.reviewerAgentId });
    });

    it("PATCH: an approval does not count after the policy dropped a stage that holds a decision", async () => {
      const seeded = await seedIssueAwaitingReview("S24054H", { stageCount: 2 });
      await recordAgentDecision(seeded, {
        stageId: seeded.firstStageId, stageType: "review", actorAgentId: seeded.reviewerAgentId, outcome: "approved", createdAt: APPROVED_AT,
      });
      await recordAgentDecision(seeded, {
        stageId: seeded.secondStageId, stageType: "review", actorAgentId: seeded.secondReviewerAgentId, outcome: "changes_requested",
        createdAt: new Date("2026-11-12T19:20:00Z"),
      });
      await writePolicy(seeded, [{ id: seeded.firstStageId, type: "review", participants: [seeded.reviewerAgentId] }]);

      const res = await reopenAndClose(seeded);

      await expectReviewReArmed(seeded, res, { stageId: seeded.firstStageId, assigneeAgentId: seeded.reviewerAgentId });
    });

    it("PATCH: a self-approval by the return assignee does not count, even when it is a stage participant", async () => {
      const seeded = await seedIssueAwaitingReview("S24054I");
      await writePolicy(seeded, [
        { id: seeded.firstStageId, type: "review", participants: [seeded.reviewerAgentId, seeded.implementerAgentId] },
      ]);
      await recordAgentDecision(seeded, {
        stageId: seeded.firstStageId, stageType: "review", actorAgentId: seeded.implementerAgentId, outcome: "approved", createdAt: APPROVED_AT,
      });

      const res = await reopenAndClose(seeded);

      await expectReviewReArmed(seeded, res, { stageId: seeded.firstStageId, assigneeAgentId: seeded.reviewerAgentId });
    });

    it("PATCH: a later board approval is checked against its own override row, not an earlier one", async () => {
      const seeded = await seedIssueAwaitingReview("S24054J");
      await recordBoardDecisions(seeded, "approved", APPROVED_AT, [
        { stageId: seeded.firstStageId, decidedForAgentId: seeded.secondReviewerAgentId },
      ]);
      await recordBoardDecisions(seeded, "approved", new Date("2026-11-12T19:40:00Z"), [
        { stageId: seeded.firstStageId, decidedForAgentId: seeded.reviewerAgentId },
      ]);
      await writePolicy(seeded, [{ id: seeded.firstStageId, type: "review", participants: [seeded.secondReviewerAgentId] }]);

      const res = await reopenAndClose(seeded);

      await expectReviewReArmed(seeded, res, { stageId: seeded.firstStageId, assigneeAgentId: seeded.secondReviewerAgentId });
    });

    it("PATCH: board approvals on two stages in one instant are each checked against their own stage's override row", async () => {
      const seeded = await seedIssueAwaitingReview("S24054K", { stageCount: 2 });
      await recordBoardDecisions(seeded, "approved", APPROVED_AT, [
        { stageId: seeded.secondStageId, decidedForAgentId: seeded.secondReviewerAgentId },
        { stageId: seeded.firstStageId, decidedForAgentId: seeded.reviewerAgentId },
      ]);

      const res = await reopenAndClose(seeded);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(seeded.issueId)).toBe("done");
    });

    // Release-assurance B3: a durable-approval close re-reads the decision rows
    // and the execution state under the issue row lock, so a change that commits
    // between the unlocked read and the write is never overwritten by the close.
    async function seedParticipantApprovedCard(issuePrefix: string) {
      const seeded = await seedIssueAwaitingReview(issuePrefix);
      await recordAgentDecision(seeded, {
        stageId: seeded.firstStageId, stageType: "review", actorAgentId: seeded.reviewerAgentId, outcome: "approved", createdAt: APPROVED_AT,
      });
      return seeded;
    }

    async function expectCloseRefusedAsStale(seeded: SeededCard, res: request.Response, expectedStatus: string) {
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details?.code ?? res.body.code).toBe("durable_approval_close_conflict");
      expect(await statusOf(seeded.issueId)).toBe(expectedStatus);
    }

    it("PATCH: a durable-approval close does not overwrite a board re-arm that commits first", async () => {
      const seeded = await seedParticipantApprovedCard("S24054L");

      const res = await reopenAndClose(seeded, () =>
        mockMergedBranchWithConcurrentWrite(async () => {
          await db
            .update(issues)
            .set({
              status: "in_review",
              assigneeAgentId: seeded.reviewerAgentId,
              executionState: {
                status: "pending",
                currentStageId: seeded.firstStageId,
                currentStageIndex: 0,
                currentStageType: "review",
                currentParticipant: { type: "agent", agentId: seeded.reviewerAgentId, userId: null },
                returnAssignee: { type: "agent", agentId: seeded.implementerAgentId, userId: null },
                reviewRequest: null,
                completedStageIds: [],
                lastDecisionId: null,
                lastDecisionOutcome: null,
                monitor: null,
                changesRequestedCount: 0,
              },
            })
            .where(eq(issues.id, seeded.issueId));
        }),
      );

      await expectCloseRefusedAsStale(seeded, res, "in_review");
    });

    it("PATCH: a durable-approval close does not overwrite a reviewer changes_requested that commits first", async () => {
      const seeded = await seedParticipantApprovedCard("S24054M");

      const res = await reopenAndClose(seeded, () =>
        mockMergedBranchWithConcurrentWrite(() =>
          recordAgentDecision(seeded, {
            stageId: seeded.firstStageId, stageType: "review", actorAgentId: seeded.reviewerAgentId, outcome: "changes_requested",
            createdAt: new Date(),
          }),
        ),
      );

      await expectCloseRefusedAsStale(seeded, res, "in_progress");
    });

    it("PATCH: a durable-approval close does not overwrite a policy edit that commits first", async () => {
      const seeded = await seedParticipantApprovedCard("S24054N");

      const res = await reopenAndClose(seeded, () =>
        mockMergedBranchWithConcurrentWrite(() =>
          writePolicy(seeded, [{ id: seeded.firstStageId, type: "review", participants: [seeded.reviewerAgentId, seeded.secondReviewerAgentId] }]),
        ),
      );

      await expectCloseRefusedAsStale(seeded, res, "in_progress");
    });

    // Release assurance (SUP-24233 B2): a reopen that commits while a `done`
    // close is in flight wins. The close re-reads the issue under the row lock
    // and refuses, so it never lands its done/completed write after the reopen.
    async function expectCloseRefusedAfterReopen(seeded: SeededCard, res: request.Response, reopenedStatus: string) {
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      const row = await issueRow(seeded.issueId);
      expect(row?.status).toBe(reopenedStatus);
      expect((row?.executionState as { status?: string } | null)?.status).not.toBe("completed");
    }

    it("PATCH: a reopen to todo that commits first makes the in-flight durable-approval close refuse", async () => {
      const seeded = await seedParticipantApprovedCard("S24233D");
      let reopen: request.Response | undefined;

      const res = await reopenAndClose(seeded, () =>
        mockMergedBranchWithConcurrentWrite(async () => {
          const closer = currentActor;
          currentActor = boardOwner(seeded.companyId);
          reopen = await request(app)
            .patch(`/api/issues/${seeded.identifier}`)
            .send({ status: "todo", comment: "Reopening: the delivery needs another change." });
          currentActor = closer;
        }),
      );

      expect(reopen?.status, JSON.stringify(reopen?.body)).toBe(200);
      await expectCloseRefusedAfterReopen(seeded, res, "todo");
    });

    it("PATCH: a reassignment with a new blocker decision on a blocked card makes the in-flight close refuse", async () => {
      const seeded = await seedIssueAwaitingReview("S24233BR");
      await db
        .update(issues)
        .set({ status: "blocked", assigneeAgentId: seeded.implementerAgentId, executionPolicy: null, executionState: null })
        .where(eq(issues.id, seeded.issueId));
      currentActor = boardOwner(seeded.companyId);
      mockMergedBranchWithConcurrentWrite(async () => {
        await db
          .update(issues)
          .set({
            assigneeAgentId: seeded.secondReviewerAgentId,
            unblockDescriptor: { owner: "board", action: "Decide on the new blocker." },
          })
          .where(eq(issues.id, seeded.issueId));
      });
      serveDeliveryBranchHead(DELIVERY_HEAD);

      const res = await request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({ status: "done", comment: "Board close.", doneTier: TIER2_DONE });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details?.code ?? res.body.code).toBe("done_close_status_conflict");
      expect(await statusOf(seeded.issueId)).toBe("blocked");
    });

    it("PATCH: a close and a reopen that both commit first make the in-flight durable-approval close refuse", async () => {
      const seeded = await seedParticipantApprovedCard("S24233E");
      let winner: request.Response | undefined;

      const res = await reopenAndClose(seeded, () =>
        mockMergedBranchWithConcurrentWrite(async () => {
          winner = await request(app)
            .patch(`/api/issues/${seeded.identifier}`)
            .send({ status: "done", comment: "Concurrent close.", doneTier: TIER2_DONE });
          // The reopen writer moves the card back in_progress with a null
          // projection: the same status and projection the stale close read.
          await db
            .update(issues)
            .set({ status: "in_progress", executionState: null, updatedAt: new Date() })
            .where(eq(issues.id, seeded.issueId));
        }),
      );

      expect(winner?.status, JSON.stringify(winner?.body)).toBe(200);
      await expectCloseRefusedAfterReopen(seeded, res, "in_progress");
    });

    // SUP-24240: two concurrent `done` closes from the same unlocked read
    // cannot both succeed. The one that reaches the issue row lock second meets
    // the committed close and is refused as already done before any snapshot
    // compare, so the first close's completion stands.
    async function expectStaleCloseRefusedAsAlreadyDone(
      seeded: SeededCard,
      stale: request.Response,
      winner: request.Response,
    ) {
      expect(winner.status, JSON.stringify(winner.body)).toBe(200);
      expect(stale.status, JSON.stringify(stale.body)).toBe(409);
      expect(stale.body.code).toBe("done_transition_already_done");
      expect(stale.body.details).toMatchObject({ stage: "locked_recheck", completedAt: winner.body.completedAt });
      expect(await statusOf(seeded.issueId)).toBe("done");
    }

    it("PATCH: of two concurrent durable-approval closes, the one with the stale snapshot is refused as already done", async () => {
      const seeded = await seedParticipantApprovedCard("S24240A");
      let winner: request.Response | undefined;

      const stale = await reopenAndClose(seeded, () =>
        mockMergedBranchWithConcurrentWrite(async () => {
          winner = await request(app)
            .patch(`/api/issues/${seeded.identifier}`)
            .send({ status: "done", comment: "Concurrent close.", doneTier: TIER2_DONE });
        }),
      );

      await expectStaleCloseRefusedAsAlreadyDone(seeded, stale, winner!);
    });

    it("PATCH: of two concurrent closes on a card with no review ladder, the one with the stale snapshot is refused as already done", async () => {
      const seeded = await seedIssueAwaitingReview("S24240B");
      await db.update(issues).set({ executionPolicy: null }).where(eq(issues.id, seeded.issueId));
      let winner: request.Response | undefined;

      const stale = await reopenAndClose(seeded, () =>
        mockMergedBranchWithConcurrentWrite(async () => {
          winner = await request(app)
            .patch(`/api/issues/${seeded.identifier}`)
            .send({ status: "done", comment: "Concurrent close.", doneTier: TIER2_DONE });
        }),
      );

      await expectStaleCloseRefusedAsAlreadyDone(seeded, stale, winner!);
    });

    // Release-assurance B2: the closer of the `done` is a self-approval
    // principal too, and a board stage decision recorded for the return
    // assignee's seat is the return assignee's own approval.
    async function closeAsBoard(seeded: SeededCard) {
      await reopenWithNullState(seeded, seeded.implementerAgentId);
      currentActor = boardOwner(seeded.companyId);
      mockMergedBranch();
      return request(app).patch(`/api/issues/${seeded.identifier}`).send({ status: "done", comment: "Board close." });
    }

    it("PATCH: a board user's done does not count its own board stage decision", async () => {
      const seeded = await seedIssueAwaitingReview("S24054O");
      await recordBoardDecision(seeded, "approved", APPROVED_AT);

      const res = await closeAsBoard(seeded);

      await expectReviewReArmed(seeded, res, { stageId: seeded.firstStageId, assigneeAgentId: seeded.reviewerAgentId });
    });

    it("PATCH: a board user's done does not count its own approval as a user participant", async () => {
      const seeded = await seedIssueAwaitingReview("S24054P");
      await writePolicy(seeded, [{ id: seeded.firstStageId, type: "review", participants: [{ userId: "cloud-user-1" }] }]);
      await db.insert(issueExecutionDecisions).values({
        companyId: seeded.companyId,
        issueId: seeded.issueId,
        stageId: seeded.firstStageId,
        stageType: "review",
        actorUserId: "cloud-user-1",
        outcome: "approved",
        body: "approved",
        createdAt: APPROVED_AT,
      });

      const res = await closeAsBoard(seeded);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const row = await issueRow(seeded.issueId);
      expect(row?.status).toBe("in_review");
      expect(row?.executionState).toMatchObject({ status: "pending", currentStageId: seeded.firstStageId });
    });

    it("recovery resolve: a board user's done does not count its own board stage decision", async () => {
      const seeded = await seedIssueAwaitingReview("S24054Q");
      await recordBoardDecision(seeded, "approved", APPROVED_AT);
      await reopenWithNullState(seeded, seeded.implementerAgentId);
      await seedRecoveryAction(
        seeded,
        seeded.implementerAgentId,
        await seedRun(seeded.companyId, seeded.implementerAgentId, seeded.issueId),
      );
      currentActor = boardOwner(seeded.companyId);
      mockMergedBranch();

      const res = await resolveRecoveryAsDone(seeded);

      expect(await statusOf(seeded.issueId), JSON.stringify(res.body)).not.toBe("done");
    });

    it("recovery resolve: the owner of an unassigned card's recovery action does not close on its own approval", async () => {
      const seeded = await seedIssueAwaitingReview("S24054R");
      await writePolicy(seeded, [
        { id: seeded.firstStageId, type: "review", participants: [seeded.reviewerAgentId, seeded.secondReviewerAgentId] },
      ]);
      await recordAgentDecision(seeded, {
        stageId: seeded.firstStageId, stageType: "review", actorAgentId: seeded.secondReviewerAgentId, outcome: "approved", createdAt: APPROVED_AT,
      });
      await reopenWithNullState(seeded, null);
      const runId = await seedRun(seeded.companyId, seeded.secondReviewerAgentId, seeded.issueId);
      await seedRecoveryAction(seeded, seeded.secondReviewerAgentId, runId);
      currentActor = agentActor(seeded.companyId, seeded.secondReviewerAgentId, runId);
      mockMergedBranch();

      const res = await resolveRecoveryAsDone(seeded);

      expect(await statusOf(seeded.issueId), JSON.stringify(res.body)).not.toBe("done");
    });

    it("PATCH: a board stage decision recorded for the return assignee's seat does not count", async () => {
      const seeded = await seedIssueAwaitingReview("S24054S");
      await writePolicy(seeded, [
        { id: seeded.firstStageId, type: "review", participants: [seeded.reviewerAgentId, seeded.implementerAgentId] },
      ]);
      await recordBoardDecisions(seeded, "approved", APPROVED_AT, [
        { stageId: seeded.firstStageId, decidedForAgentId: seeded.implementerAgentId },
      ]);

      const res = await reopenAndClose(seeded);

      await expectReviewReArmed(seeded, res, { stageId: seeded.firstStageId, assigneeAgentId: seeded.reviewerAgentId });
    });
  });
});
