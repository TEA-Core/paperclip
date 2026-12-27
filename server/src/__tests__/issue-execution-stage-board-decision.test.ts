import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  authUsers,
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueComments,
  issueExecutionDecisions,
  issueWorkProducts,
  issues,
  projectWorkspaces,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import type * as GitHubExternalObjectProvider from "../services/github-external-object-provider.js";
import type { CrossIssueInfluenceKind } from "../services/cross-issue-influence-limit.js";
import {
  BOARD_STAGE_OVERRIDE_ECHO_WINDOW_SECONDS,
  findBoardStageOverrideEchoComment,
  issueRoutes,
} from "../routes/issues.js";

// The final delivery preflight resolves the live PR head over the network. Tests
// that set `finalDeliveryPreflight.headSha` get a resolved verdict for that head;
// every other test keeps the real resolver (a card with no repo context never
// calls it).
const finalDeliveryPreflight = vi.hoisted(() => ({ headSha: null as string | null, calls: 0 }));

vi.mock("../services/merge-arming.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/merge-arming.js")>();
  return {
    ...actual,
    preflightFinalDelivery: async (...args: Parameters<typeof actual.preflightFinalDelivery>) => {
      if (finalDeliveryPreflight.headSha === null) return actual.preflightFinalDelivery(...args);
      finalDeliveryPreflight.calls += 1;
      return {
        kind: "resolved" as const,
        headSha: finalDeliveryPreflight.headSha,
        displayName: "TEA-Core/paperclip#42",
        pr: { owner: "TEA-Core", repo: "paperclip", number: 42 },
      };
    },
  };
});

// The superseded-close proof reads the declared pull request through the
// server's own GitHub read path. Only the network and the credential are
// faked: the real resolver maps the responses below to a merge state.
const githubPullRequests = vi.hoisted(() => ({
  bodies: new Map<string, Record<string, unknown>>(),
  unreadable: false as false | "error" | "hang",
  reads: [] as string[],
  /** The company each GitHub read asked a credential for. */
  credentialCompanies: [] as string[],
}));

vi.mock("../services/github-external-object-provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubExternalObjectProvider>();
  const createProvider = actual.createGitHubExternalObjectProvider;
  return {
    ...actual,
    createGitHubExternalObjectProvider: (
      db: Parameters<typeof createProvider>[0],
      opts?: Parameters<typeof createProvider>[1],
    ) => createProvider(db, opts ?? {
      credentialProvider: (companyId: string) => {
        githubPullRequests.credentialCompanies.push(companyId);
        return { token: "gho_test", source: "company_secret", secretName: null };
      },
      fetch: async (url: string) => {
        if (url === "https://api.github.com/graphql") {
          return Response.json({ data: { repository: { pullRequest: { mergeQueueEntry: null } } } });
        }
        githubPullRequests.reads.push(url);
        if (githubPullRequests.unreadable === "error") throw new Error("GitHub could not be reached");
        if (githubPullRequests.unreadable === "hang") return new Promise<Response>(() => {});
        const body = githubPullRequests.bodies.get(url);
        return body ? Response.json(body) : Response.json({ message: "Not Found" }, { status: 404 });
      },
    }),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping board stage-decision route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

/**
 * SUP-15805: POST /issues/:id/execution-stage/board-decision — a board user
 * decides an execution stage on behalf of an unresponsive/absent agent
 * participant. The route is flag-gated (off by default), board-only, and
 * owner/admin-only; it advances (never closes) the card.
 */

const STAGE_ID = "11111111-1111-4111-8111-111111111111";
const SECOND_STAGE_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "cloud-user-1";
// SUP-25518: delivered heads and review-round arm times for decision binding.
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const ROUND_ONE = "2026-11-27T09:00:00.000Z";
const ROUND_TWO = "2026-11-27T10:01:06.208Z";
/**
 * SUP-24612: overriding a stage whose participant is still pending on it needs
 * the board's stated reason; the default seed is such a stage.
 */
const PENDING_REVIEWER_REASON = "board: the pending reviewer has been unresponsive";

describeEmbeddedPostgres("POST /issues/:id/execution-stage/board-decision (SUP-15805)", () => {
  let db: Db;
  let app: express.Express;
  let currentActor: Express.Request["actor"];
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let previousOverrideFlag: string | undefined;

  beforeAll(async () => {
    previousOverrideFlag = process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-board-stage-decision-");
    db = createDb(tempDb.connectionString);
    app = createApp();
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
    if (previousOverrideFlag === undefined) {
      delete process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
    } else {
      process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = previousOverrideFlag;
    }
  });

  beforeEach(async () => {
    process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "true";
    await db.delete(issueExecutionDecisions);
    await db.delete(issueComments);
    // activity_log.run_id references heartbeat_runs WITHOUT a delete rule, so the
    // activity must go before any seeded run (the provenance test seeds one).
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueWorkProducts);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    finalDeliveryPreflight.headSha = null;
    finalDeliveryPreflight.calls = 0;
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  function createApp(routeOpts: Record<string, unknown> = {}) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = currentActor;
      next();
    });
    app.use(
      "/api",
      issueRoutes(
        db,
        {} as any,
        {
          // Keep the real heartbeat service out of these route tests: a live wake
          // would create heartbeat_runs tied to the seeded agents and make per-test
          // cleanup FK-hostile. Tests that assert the wake inject a recording spy.
          executionStageWakeupEnqueue: async () => ({ id: "wakeup-stub" }),
          ...routeOpts,
        } as any,
      ),
    );
    app.use(errorHandler);
    return app;
  }

  function boardActor(companyId: string, overrides: Record<string, unknown> = {}): Express.Request["actor"] {
    return {
      type: "board",
      userId: USER_ID,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      ...overrides,
    } as unknown as Express.Request["actor"];
  }

  function agentActor(companyId: string, agentId: string): Express.Request["actor"] {
    return {
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: "00000000-0000-4000-8000-000000000000",
    } as unknown as Express.Request["actor"];
  }

  interface SeedOptions {
    membershipRole?: string;
    /** Stage ids that are already decided (completed) in the seeded state. */
    completedStageIds?: string[];
    /** Seed a second, still-undecided stage on the policy. */
    twoStages?: boolean;
    /** Seed an executionState with no active pending stage (completed ladder). */
    terminalState?: boolean;
    /** Issue status to seed (defaults to in_review); use done/cancelled for terminal cases. */
    issueStatus?: string;
    /** Seed executionState as null (a ladder that never ran). */
    noExecutionState?: boolean;
    /** Seed the return assignee as this board user instead of an agent. */
    returnAssigneeUserId?: string;
    /** Seed no return assignee at all (a ladder with no recorded owner). */
    nullReturnAssignee?: boolean;
    /** Seed a delivery-author user, distinct from the return assignee. */
    deliveryAuthorUserId?: string;
    /** Seed a changes_requested card parked on this current stage (A2: current-stage precedence). */
    changesRequestedStageId?: string;
    /** Seed the pending round's delivered head and arm time (SUP-25518 decision binding). */
    binding?: { headSha: string; round: string };
    /** Seed the review-stage participant as this board user (a pending user participant). */
    reviewerUserId?: string;
    /** Seed a review stage whose only participant is the return assignee (no eligible participant to displace). */
    noEligibleParticipant?: boolean;
    /** Back the card with a GitHub repo so the final delivery preflight runs. */
    repoBacked?: boolean;
    /** Give the review card this parent card, inserted first in the same company. */
    parentId?: string;
    deliveryRequirement?: "repository_delivery" | "record_only";
    pullRequestStatus?: "open" | "merged";
    publishedHeadSha?: string;
  }

  async function seedIssue(opts: SeedOptions = {}) {
    const companyId = currentSeedCompanyId();
    const reviewerAgentId = "33333333-3333-4333-8333-333333333333";
    const returnAssigneeAgentId = "44444444-4444-4444-8444-444444444444";
    const secondStageAgentId = "66666666-6666-4666-8666-666666666666";
    const issueId = "55555555-5555-4555-8555-555555555555";
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Board Decision Co",
      issuePrefix: "SUP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: USER_ID,
      status: "active",
      membershipRole: opts.membershipRole ?? "owner",
      updatedAt: now,
    });
    for (const id of [reviewerAgentId, returnAssigneeAgentId, secondStageAgentId]) {
      await db.insert(agents).values({
        id,
        companyId,
        name:
          id === reviewerAgentId
            ? "Reviewer"
            : id === returnAssigneeAgentId
              ? "Return Assignee"
              : "Second Stage Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
    }

    const stages: Array<{
      id: string;
      type: "review" | "approval";
      approvalsNeeded: 1;
      participants: Array<{ type: "agent" | "user"; agentId?: string; userId?: string }>;
    }> = [
      {
        id: STAGE_ID,
        type: "review" as const,
        approvalsNeeded: 1,
        participants: opts.reviewerUserId
          ? [{ type: "user" as const, userId: opts.reviewerUserId }]
          : opts.noEligibleParticipant
            ? [{ type: "agent" as const, agentId: returnAssigneeAgentId }]
            : [{ type: "agent" as const, agentId: reviewerAgentId }],
      },
      ...(opts.twoStages
        ? [
            {
              id: SECOND_STAGE_ID,
              type: "approval" as const,
              approvalsNeeded: 1 as const,
              // Distinct from the return assignee: the selector excludes the
              // return assignee from participant selection (SUP-15805).
              participants: [{ type: "agent" as const, agentId: secondStageAgentId }],
            },
          ]
        : []),
    ];

    const returnAssigneePrincipal = opts.nullReturnAssignee
      ? null
      : opts.returnAssigneeUserId
        ? { type: "user" as const, agentId: null, userId: opts.returnAssigneeUserId }
        : { type: "agent" as const, agentId: returnAssigneeAgentId, userId: null };

    const changesRequestedStage = opts.changesRequestedStageId
      ? stages.find((s) => s.id === opts.changesRequestedStageId) ?? null
      : null;
    const changesRequestedParticipant = changesRequestedStage?.participants[0] ?? null;

    const executionState = opts.noExecutionState
      ? null
      : opts.terminalState
        ? {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: returnAssigneePrincipal,
            deliveryAuthor: null,
            completedStageIds: opts.completedStageIds ?? stages.map((s) => s.id),
            skippedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
            changesRequestedCount: 0,
          }
        : changesRequestedStage
          ? {
            status: "changes_requested",
            currentStageId: changesRequestedStage.id,
            currentStageIndex: stages.indexOf(changesRequestedStage),
            currentStageType: changesRequestedStage.type,
            currentParticipant: {
              type: changesRequestedParticipant?.userId ? "user" : "agent",
              agentId: changesRequestedParticipant?.agentId ?? null,
              userId: changesRequestedParticipant?.userId ?? null,
            },
            returnAssignee: returnAssigneePrincipal,
            deliveryAuthor: null,
            completedStageIds: opts.completedStageIds ?? [],
            skippedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
            changesRequestedCount: 1,
          }
          : {
            status: "pending",
            currentStageId: STAGE_ID,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: opts.reviewerUserId
              ? { type: "user", agentId: null, userId: opts.reviewerUserId }
              : { type: "agent", agentId: reviewerAgentId, userId: null },
            returnAssignee: returnAssigneePrincipal,
            deliveryAuthor: opts.deliveryAuthorUserId
              ? { type: "user", agentId: null, userId: opts.deliveryAuthorUserId }
              : null,
            completedStageIds: opts.completedStageIds ?? [],
            skippedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            changesRequestedCount: 0,
            ...(opts.publishedHeadSha ? { approvalStatus: { publishedHeadSha: opts.publishedHeadSha } } : {}),
            ...(opts.binding ? { deliveredHeadSha: opts.binding.headSha, pendingSince: opts.binding.round } : {}),
          };

    const executionWorkspaceId = opts.repoBacked ? "77777777-7777-4777-8777-777777777777" : null;
    if (executionWorkspaceId) {
      const projectId = "88888888-8888-4888-8888-888888888888";
      const projectWorkspaceId = "99999999-9999-4999-8999-999999999999";
      await db.insert(projects).values({ id: projectId, companyId, name: "Repo Project", status: "active" });
      await db.insert(projectWorkspaces).values({
        id: projectWorkspaceId,
        companyId,
        projectId,
        name: "Primary",
        cwd: "/tmp/test",
        isPrimary: true,
      });
      await db.insert(executionWorkspaces).values({
        id: executionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        sourceIssueId: null,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "SUP-15805-1-test-branch",
        status: "active",
        cwd: "/tmp/test",
        repoUrl: "https://github.com/TEA-Core/paperclip",
        baseRef: "main",
        branchName: "SUP-15805-1-test-branch",
        providerType: "git_worktree",
        providerRef: "/tmp/test",
      });
    }
    if (opts.parentId) {
      await db.insert(issues).values({
        id: opts.parentId,
        companyId,
        identifier: "SUP-15805-2",
        title: "Parent card",
        status: "todo",
        priority: "medium",
      });
    }
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: "SUP-15805-1",
      issueNumber: 1,
      title: "Board stage decision target",
      ...(executionWorkspaceId ? { executionWorkspaceId } : {}),
      ...(opts.parentId ? { parentId: opts.parentId } : {}),
      status: opts.issueStatus ?? "in_review",
      priority: "medium",
      deliveryRequirement: opts.deliveryRequirement ?? "repository_delivery",
      assigneeAgentId: opts.reviewerUserId ? null : reviewerAgentId,
      assigneeUserId: opts.reviewerUserId ?? null,
      createdByUserId: USER_ID,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        // A user return assignee lives on the execution state; the policy's
        // agent id wins resolution, so omit it for the user case (and when no
        // return assignee is seeded at all).
        ...(opts.returnAssigneeUserId || opts.nullReturnAssignee ? {} : { returnAssigneeAgentId }),
        stages,
      },
      executionState,
    });

    if (opts.pullRequestStatus) {
      await db.insert(issueWorkProducts).values({
        companyId,
        issueId,
        type: "pull_request",
        provider: "github",
        externalId: "TEA-Core/paperclip#42",
        title: "Candidate delivery",
        status: opts.pullRequestStatus,
      });
    }

    return { companyId, issueId, reviewerAgentId, returnAssigneeAgentId };
  }

  function currentSeedCompanyId(): string {
    // Stable per-call company id so a caller can build a boardActor(companyId).
    return `00000000-0000-4000-8000-${(seedCounter++).toString().padStart(12, "0")}`;
  }
  let seedCounter = 0;

  describe("PATCH superseded close eligibility", () => {
    const reviewerRunId = "77777777-7777-4777-8777-777777777777";
    const parentIssueId = "a0000000-0000-4000-8000-000000000000";
    const siblingIssueId = "a0000000-0000-4000-8000-000000000001";
    const unrelatedIssueId = "a0000000-0000-4000-8000-000000000002";
    const otherCompanyId = "b0000000-0000-4000-8000-000000000000";
    const deliveringPullRequest = { owner: "TEA-Core", repo: "paperclip", pullRequestNumber: 1488 };
    const deliveringPullRequestRead = "https://api.github.com/repos/TEA-Core/paperclip/pulls/1488";
    const closeComment = "Superseded by delivery on the default branch.";

    /** The finding the refusal names for each reason, as the engine words it. */
    const proofFindings: Record<string, string> = {
      declaration_missing: "No delivering pull request was declared.",
      card_repository_unresolvable: "This card has no github.com delivery repository",
      other_repository: "The declared pull request is in another repository.",
      not_linked_to_sibling_or_parent:
        "Neither the parent nor any sibling card of this company records the declared pull request",
      not_merged: "GitHub reports the declared pull request as open or closed without a merge.",
      github_unreadable: "GitHub gave no readable answer for the declared pull request.",
    };

    beforeEach(() => {
      githubPullRequests.bodies.clear();
      githubPullRequests.reads.length = 0;
      githubPullRequests.credentialCompanies.length = 0;
      githubPullRequests.unreadable = false;
    });

    function closeRequest(
      issueId: string,
      comment = closeComment,
      patch: Record<string, unknown> = {},
    ) {
      return request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "cancelled", comment, ...patch });
    }

    function supersededCloseRequest(issueId: string, patch: Record<string, unknown> = {}) {
      return closeRequest(issueId, closeComment, { supersededByPullRequest: deliveringPullRequest, ...patch });
    }

    async function seatReviewer(companyId: string, reviewerAgentId: string) {
      await db.insert(heartbeatRuns).values({
        id: reviewerRunId,
        companyId,
        agentId: reviewerAgentId,
        status: "running",
      });
      currentActor = {
        type: "agent",
        agentId: reviewerAgentId,
        companyId,
        source: "agent_key",
        runId: reviewerRunId,
      } as Express.Request["actor"];
    }

    function stubPullRequest(
      body: Record<string, unknown>,
      pullRequest: { owner: string; repo: string; pullRequestNumber: number } = deliveringPullRequest,
    ) {
      githubPullRequests.bodies.set(
        `https://api.github.com/repos/${pullRequest.owner}/${pullRequest.repo}/pulls/${pullRequest.pullRequestNumber}`,
        body,
      );
    }

    function mergedPullRequest() {
      return {
        title: "Deliver the superseded work",
        state: "closed",
        merged: true,
        merged_at: "2026-12-23T10:00:00Z",
        merge_commit_sha: "c".repeat(40),
        draft: false,
        head: { ref: "SUP-2-branch", sha: "d".repeat(40), repo: { full_name: "TEA-Core/paperclip" } },
        base: { ref: "main" },
      };
    }

    async function seedCard(issueId: string, companyId: string, identifier: string, fields: { parentId?: string } = {}) {
      await db.insert(issues).values({
        id: issueId,
        companyId,
        identifier,
        title: "Delivering card",
        status: "done",
        priority: "medium",
        ...fields,
      });
    }

    /** Record `pullRequest` as a `pull_request` work product of an existing card. */
    async function linkPullRequest(
      companyId: string,
      issueId: string,
      pullRequest: { owner: string; repo: string; pullRequestNumber: number } = deliveringPullRequest,
    ) {
      const url = `https://github.com/${pullRequest.owner}/${pullRequest.repo}/pull/${pullRequest.pullRequestNumber}`;
      await db.insert(issueWorkProducts).values({
        companyId,
        issueId,
        type: "pull_request",
        provider: "github",
        externalId: `${pullRequest.owner}/${pullRequest.repo}#${pullRequest.pullRequestNumber}`,
        title: "Delivering pull request",
        url,
        status: "merged",
      });
    }

    function readDecisions(issueId: string) {
      return db
        .select()
        .from(issueExecutionDecisions)
        .where(eq(issueExecutionDecisions.issueId, issueId));
    }

    async function expectRefused(response: { status: number; body: Record<string, unknown> }, reason: string) {
      expect(response.status, JSON.stringify(response.body)).toBe(422);
      expect(response.body.code).toBe("superseded_delivery_proof_unverified");
      expect(response.body.details).toMatchObject({ reason });
      expect(response.body.error).toContain(proofFindings[reason]!);
      expect(response.body.error).toContain("Send supersededByPullRequest with the owner, repo and pullRequestNumber");
      expect(response.body.error).toContain("merged on GitHub");
      expect(response.body.error).toContain("sibling or the parent card of this company");
    }

    /**
     * Nothing moved off the pending stage and nobody was woken for the card.
     * The update route observes a write by a run that is not checked out on
     * the card before it can refuse: `kinds` are the cross-issue influence
     * observations it wrote, and they are the only activity rows the request
     * leaves. The reviewer run these rows seat has no card in its context.
     */
    async function expectNothingRecorded(
      issueId: string,
      kinds: readonly CrossIssueInfluenceKind[] = ["update", "comment"],
    ) {
      expect(await readDecisions(issueId)).toHaveLength(0);
      const [issue] = await db
        .select({ status: issues.status, companyId: issues.companyId, identifier: issues.identifier })
        .from(issues)
        .where(eq(issues.id, issueId));
      expect(issue?.status).toBe("in_review");
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toHaveLength(0);
      expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);

      const [run] = await db
        .select({ agentId: heartbeatRuns.agentId })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, reviewerRunId));
      const activity = await db
        .select({
          companyId: activityLog.companyId,
          actorType: activityLog.actorType,
          actorId: activityLog.actorId,
          agentId: activityLog.agentId,
          runId: activityLog.runId,
          responsibleUserId: activityLog.responsibleUserId,
          action: activityLog.action,
          entityType: activityLog.entityType,
          entityId: activityLog.entityId,
          details: activityLog.details,
        })
        .from(activityLog)
        .where(eq(activityLog.entityId, issueId))
        .orderBy(activityLog.createdAt);
      expect(activity).toEqual(
        kinds.map((kind, index) => ({
          companyId: issue?.companyId,
          actorType: "agent",
          actorId: run?.agentId,
          agentId: run?.agentId,
          runId: reviewerRunId,
          responsibleUserId: null,
          action: "issue.cross_issue_influence_observed",
          entityType: "issue",
          entityId: issueId,
          details: {
            kind,
            sourceIssueId: null,
            targetIssueId: issueId,
            targetIssueIdentifier: issue?.identifier ?? null,
            count: index + 1,
            cap: 20,
            mode: "enforce",
            enforceAt: "2026-08-11T00:00:00.000Z",
            allowed: true,
          },
        })),
      );
    }

    type LockTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
    /** A repo-backed review card under a parent, whose sibling delivered through the merged pull request. */
    const seededSupersededClose = async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      await linkPullRequest(companyId, siblingIssueId);
      stubPullRequest(mergedPullRequest());
      await seatReviewer(companyId, reviewerAgentId);
      return { companyId, issueId };
    };

    async function closeAndReadDecision(opts: SeedOptions = {}) {
      // These assertions concern the decision encoding, not agent wake
      // delivery. A board-user return seat keeps the ineligible
      // changes_requested cases valid without launching asynchronous agent
      // wake work past the request/test boundary.
      const { companyId, issueId, reviewerAgentId } = await seedIssue({
        ...opts,
        returnAssigneeUserId: USER_ID,
      });
      await seatReviewer(companyId, reviewerAgentId);

      const response = await closeRequest(issueId);
      const [decision] = await readDecisions(issueId);
      return { response, decision };
    }

    it.each<[string, string, boolean]>([
      ["sibling", siblingIssueId, true],
      ["parent", parentIssueId, false],
    ])("accepts a merged pull request that GitHub confirms on the %s card", async (_label, deliveringIssueId, seedDeliveringCard) => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      if (seedDeliveringCard) await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      await linkPullRequest(companyId, deliveringIssueId);
      stubPullRequest(mergedPullRequest());
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId);
      const [decision] = await readDecisions(issueId);

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.status).toBe("cancelled");
      expect(decision?.outcome).toBe("cancelled");
      expect(githubPullRequests.reads).toContain(deliveringPullRequestRead);
      expect(githubPullRequests.credentialCompanies).toContain(companyId);
    });

    it("matches the declaration and the link to the card's repository in any letter case", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      await linkPullRequest(companyId, siblingIssueId);
      stubPullRequest(mergedPullRequest());
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId, {
        supersededByPullRequest: { owner: "tea-core", repo: "PAPERCLIP", pullRequestNumber: 1488 },
      });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await readDecisions(issueId))[0]?.outcome).toBe("cancelled");
      expect(githubPullRequests.reads).toContain(deliveringPullRequestRead);
    });

    it.each([
      // Capitals on the card's repository name; the link row is lower case.
      ["capitals on the card, a url", "PaperClip", { url: "https://github.com/tea-core/paperclip/pull/1488" }],
      ["capitals on the card, an externalId", "PaperClip", { url: null as string | null, externalId: "TEA-Core/paperclip#1488" }],
      [
        "capitals on the card, metadata",
        "PaperClip",
        { url: null as string | null, externalId: null as string | null, metadata: { repository: "tea-core/paperclip", prNumber: 1488 } },
      ],
      // Capitals on the link row; the card's repository name is lower case.
      ["capitals on the link, a url", "paperclip", { url: "https://github.com/TEA-Core/PaperClip/pull/1488", externalId: null as string | null }],
      ["capitals on the link, an externalId", "paperclip", { url: null as string | null, externalId: "TEA-Core/PaperClip#1488" }],
      [
        "capitals on the link, metadata",
        "paperclip",
        { url: null as string | null, externalId: null as string | null, metadata: { repo: "TEA-Core/PaperClip", number: 1488 } },
      ],
    ])("matches the card's repository name and the sibling link across letter case: %s", async (_label, cardRepo, columns) => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await db.update(executionWorkspaces).set({ repoUrl: `https://github.com/TEA-Core/${cardRepo}` });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      await linkPullRequest(companyId, siblingIssueId);
      await db.update(issueWorkProducts).set(columns).where(eq(issueWorkProducts.issueId, siblingIssueId));
      stubPullRequest(mergedPullRequest(), { owner: "TEA-Core", repo: cardRepo, pullRequestNumber: 1488 });
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId);

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await readDecisions(issueId))[0]?.outcome).toBe("cancelled");
      expect(githubPullRequests.reads).toContain(`https://api.github.com/repos/TEA-Core/${cardRepo}/pulls/1488`);
    });

    it("trims the declared owner and repo before matching them", async () => {
      const { issueId } = await seededSupersededClose();

      const response = await supersededCloseRequest(issueId, {
        supersededByPullRequest: { owner: "  TEA-Core ", repo: "\tpaperclip\n", pullRequestNumber: 1488 },
      });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await readDecisions(issueId))[0]?.outcome).toBe("cancelled");
    });

    it("accepts a one-character owner and repository", async () => {
      const short = { owner: "a", repo: "r", pullRequestNumber: 73 };
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await db.update(executionWorkspaces).set({ repoUrl: "https://github.com/a/r" });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      await linkPullRequest(companyId, siblingIssueId, short);
      stubPullRequest(mergedPullRequest(), short);
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId, { supersededByPullRequest: short });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await readDecisions(issueId))[0]?.outcome).toBe("cancelled");
      expect(githubPullRequests.reads).toEqual(["https://api.github.com/repos/a/r/pulls/73"]);
    });

    it("accepts the first pull request of a repository", async () => {
      const first = { owner: "TEA-Core", repo: "paperclip", pullRequestNumber: 1 };
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      await linkPullRequest(companyId, siblingIssueId, first);
      stubPullRequest(mergedPullRequest(), first);
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId, { supersededByPullRequest: first });

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.status).toBe("cancelled");
      expect((await readDecisions(issueId))[0]?.outcome).toBe("cancelled");
      expect(githubPullRequests.reads).toEqual(["https://api.github.com/repos/TEA-Core/paperclip/pulls/1"]);
    });

    it.each([
      ["zero", { owner: "TEA-Core", repo: "paperclip", pullRequestNumber: 0 }],
      ["a negative number", { owner: "TEA-Core", repo: "paperclip", pullRequestNumber: -1 }],
      ["a fraction", { owner: "TEA-Core", repo: "paperclip", pullRequestNumber: 1.5 }],
      ["a string", { owner: "TEA-Core", repo: "paperclip", pullRequestNumber: "1488" }],
      ["a blank owner", { owner: " ", repo: "paperclip", pullRequestNumber: 1488 }],
      ["a blank repo", { owner: "TEA-Core", repo: " ", pullRequestNumber: 1488 }],
      ["an owner that is a number", { owner: 7, repo: "paperclip", pullRequestNumber: 1488 }],
      ["an owner that is false", { owner: false, repo: "paperclip", pullRequestNumber: 1488 }],
      ["an owner that is null", { owner: null, repo: "paperclip", pullRequestNumber: 1488 }],
      ["a repo that is a number", { owner: "TEA-Core", repo: 7, pullRequestNumber: 1488 }],
      ["a repo that is false", { owner: "TEA-Core", repo: false, pullRequestNumber: 1488 }],
      ["a repo that is null", { owner: "TEA-Core", repo: null, pullRequestNumber: 1488 }],
      ["no repo", { owner: "TEA-Core", pullRequestNumber: 1488 }],
      ["no owner", { repo: "paperclip", pullRequestNumber: 1488 }],
      ["no pull request number", { owner: "TEA-Core", repo: "paperclip" }],
      ["an unknown key", { owner: "TEA-Core", repo: "paperclip", pullRequestNumber: 1488, merged: true }],
    ])("refuses a declaration with %s before any verification", async (_label, declaration) => {
      const { issueId } = await seededSupersededClose();

      const response = await supersededCloseRequest(issueId, { supersededByPullRequest: declaration });

      expect(response.status, JSON.stringify(response.body)).toBe(400);
      // The schema refuses the body before the route observes the write.
      await expectNothingRecorded(issueId, []);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("refuses a close that names no delivering pull request and leaves only the influence observations", async () => {
      const wakeups: string[] = [];
      const localApp = createApp({
        executionStageWakeupEnqueue: async (agentId: string) => {
          wakeups.push(agentId);
          return { id: "wakeup-test" } as never;
        },
      });
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      await linkPullRequest(companyId, siblingIssueId);
      stubPullRequest(mergedPullRequest());
      await seatReviewer(companyId, reviewerAgentId);

      const response = await request(localApp)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "cancelled", comment: closeComment });
      await expectRefused(response, "declaration_missing");

      await expectNothingRecorded(issueId);
      expect(wakeups).toEqual([]);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("requires the stage holder to explain the superseding delivery", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await linkPullRequest(companyId, parentIssueId);
      stubPullRequest(mergedPullRequest());
      await seatReviewer(companyId, reviewerAgentId);

      const response = await closeRequest(issueId, "   ", { supersededByPullRequest: deliveringPullRequest });

      expect(response.status, JSON.stringify(response.body)).toBe(422);
      expect(response.body.error).toContain("requires a comment naming the superseding delivery");
      expect(await readDecisions(issueId)).toHaveLength(0);
    });

    it.each<[string, Record<string, unknown> | null, string]>([
      ["open", { state: "open", merged: false, merged_at: null }, "not_merged"],
      ["closed without a merge", { state: "closed", merged: false, merged_at: null }, "not_merged"],
      ["unknown to GitHub", null, "github_unreadable"],
    ])("refuses a pull request GitHub reports %s", async (_label, body, reason) => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      await linkPullRequest(companyId, siblingIssueId);
      if (body) stubPullRequest({ ...mergedPullRequest(), ...body });
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId);

      await expectRefused(response, reason);
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toContain(deliveringPullRequestRead);
    });

    it("refuses when the GitHub read fails", async () => {
      const { issueId } = await seededSupersededClose();
      githubPullRequests.unreadable = "error";

      const response = await supersededCloseRequest(issueId);

      await expectRefused(response, "github_unreadable");
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toContain(deliveringPullRequestRead);
    });

    it("refuses a GitHub read that never answers instead of holding the update open", async () => {
      const { issueId } = await seededSupersededClose();
      githubPullRequests.unreadable = "hang";
      const startedAt = Date.now();

      const response = await supersededCloseRequest(issueId);

      expect(Date.now() - startedAt).toBeLessThan(15_000);
      await expectRefused(response, "github_unreadable");
      await expectNothingRecorded(issueId);
    }, 20_000);

    it("refuses a pull request in another repository before any GitHub read", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      const elsewhere = { owner: "TEA-Core", repo: "paperclip-fork", pullRequestNumber: 7 };
      await linkPullRequest(companyId, siblingIssueId, elsewhere);
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId, { supersededByPullRequest: elsewhere });

      await expectRefused(response, "other_repository");
      expect(response.body.details).toMatchObject({ cardRepository: "TEA-Core/paperclip" });
      expect(response.body.error).toContain("is in this card's repository (TEA-Core/paperclip)");
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("refuses a card whose delivery repository is not on github.com before any GitHub read", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await db.update(executionWorkspaces).set({ repoUrl: "https://github.acme.test/TEA-Core/paperclip" });
      await linkPullRequest(companyId, parentIssueId);
      stubPullRequest(mergedPullRequest());
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId);

      await expectRefused(response, "card_repository_unresolvable");
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("refuses a declaration from another owner even when the repository name matches", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      const elsewhere = { owner: "Other-Owner", repo: "paperclip", pullRequestNumber: 1488 };
      await linkPullRequest(companyId, siblingIssueId, elsewhere);
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId, { supersededByPullRequest: elsewhere });

      await expectRefused(response, "other_repository");
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("refuses a sibling link from another owner when the declaration names the card repository", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      await linkPullRequest(companyId, siblingIssueId, { ...deliveringPullRequest, owner: "Other-Owner" });
      stubPullRequest(mergedPullRequest());
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId);

      await expectRefused(response, "not_linked_to_sibling_or_parent");
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("refuses a sibling link from another repository when the declaration names the card repository", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3", { parentId: parentIssueId });
      await linkPullRequest(companyId, siblingIssueId, { ...deliveringPullRequest, repo: "paperclip-fork" });
      stubPullRequest(mergedPullRequest());
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId);

      await expectRefused(response, "not_linked_to_sibling_or_parent");
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("refuses a sibling link to another pull request number", async () => {
      const { companyId, issueId } = await seededSupersededClose();
      await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, siblingIssueId));
      await linkPullRequest(companyId, siblingIssueId, { ...deliveringPullRequest, pullRequestNumber: 7 });

      const response = await supersededCloseRequest(issueId);

      await expectRefused(response, "not_linked_to_sibling_or_parent");
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("refuses a merged pull request linked to an unrelated card before any GitHub read", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await seedCard(unrelatedIssueId, companyId, "SUP-15805-4");
      await linkPullRequest(companyId, unrelatedIssueId);
      stubPullRequest(mergedPullRequest());
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId);

      await expectRefused(response, "not_linked_to_sibling_or_parent");
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("accepts a sibling link that names the pull request beside links to other pull requests", async () => {
      const { companyId, issueId } = await seededSupersededClose();
      await linkPullRequest(companyId, siblingIssueId, { owner: "TEA-Core", repo: "paperclip", pullRequestNumber: 7 });

      const response = await supersededCloseRequest(issueId);

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await readDecisions(issueId))[0]?.outcome).toBe("cancelled");
    });

    it.each([
      ["a url", { externalId: null as string | null }],
      ["an externalId", { url: null as string | null }],
      ["an externalId in another letter case", { url: null as string | null, externalId: "tea-core/PAPERCLIP#1488" }],
      ["metadata repository and prNumber", { url: null as string | null, externalId: null as string | null, metadata: { repository: "TEA-Core/paperclip", prNumber: 1488 } }],
      ["metadata repo and number", { url: null as string | null, externalId: null as string | null, metadata: { repo: "TEA-Core/paperclip", number: 1488 } }],
      ["a metadata url", { url: null as string | null, externalId: null as string | null, metadata: { url: "https://github.com/TEA-Core/paperclip/pull/1488" } }],
    ])("accepts a sibling link recorded only as %s", async (_label, columns) => {
      const { issueId } = await seededSupersededClose();
      await db.update(issueWorkProducts).set(columns).where(eq(issueWorkProducts.issueId, siblingIssueId));

      const response = await supersededCloseRequest(issueId);

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await readDecisions(issueId))[0]?.outcome).toBe("cancelled");
    });

    it("refuses a link row recorded under another company before any GitHub read", async () => {
      const { issueId } = await seededSupersededClose();
      await db.insert(companies).values({ id: otherCompanyId, name: "Other Co", issuePrefix: "OTH" });
      await db.update(issueWorkProducts).set({ companyId: otherCompanyId }).where(eq(issueWorkProducts.issueId, siblingIssueId));

      const response = await supersededCloseRequest(issueId);

      await expectRefused(response, "not_linked_to_sibling_or_parent");
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("refuses a card with no parent and no sibling before any GitHub read", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true });
      await seedCard(siblingIssueId, companyId, "SUP-15805-3");
      await linkPullRequest(companyId, siblingIssueId);
      stubPullRequest(mergedPullRequest());
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId);

      await expectRefused(response, "not_linked_to_sibling_or_parent");
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("refuses a merged pull request linked to another company's card before any GitHub read", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ repoBacked: true, parentId: parentIssueId });
      await db.insert(companies).values({ id: otherCompanyId, name: "Other Co", issuePrefix: "OTH" });
      await db.update(issues).set({ companyId: otherCompanyId }).where(eq(issues.id, parentIssueId));
      await linkPullRequest(companyId, parentIssueId);
      stubPullRequest(mergedPullRequest());
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId);

      await expectRefused(response, "not_linked_to_sibling_or_parent");
      await expectNothingRecorded(issueId);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it("leaves an ordinary cancellation of an eligible card untouched", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ noExecutionState: true });
      await seatReviewer(companyId, reviewerAgentId);

      const response = await closeRequest(issueId);

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.status).toBe("cancelled");
      expect(await readDecisions(issueId)).toHaveLength(0);
      expect(githubPullRequests.reads).toEqual([]);
    });

    it.each([
      ["record_only", { deliveryRequirement: "record_only" as const }],
      ["open pull request", { pullRequestStatus: "open" as const }],
      ["merged pull request", { pullRequestStatus: "merged" as const }],
      ["published stamp", { publishedHeadSha: HEAD_A }],
    ])("keeps the changes_requested coercion for %s", async (_label, options) => {
      const { response, decision } = await closeAndReadDecision(options);

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(decision?.outcome).toBe("changes_requested");
      expect(githubPullRequests.reads).toEqual([]);
    });

    it.each([
      ["a record_only card claiming repository_delivery", { deliveryRequirement: "record_only" as const }],
      ["a repository_delivery restatement", { deliveryRequirement: "repository_delivery" as const }],
    ])("refuses %s in the cancellation payload", async (_label, seedOptions) => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({
        ...seedOptions,
        returnAssigneeUserId: USER_ID,
      });
      await seatReviewer(companyId, reviewerAgentId);

      const response = await supersededCloseRequest(issueId, { deliveryRequirement: "repository_delivery" });
      const [decision] = await readDecisions(issueId);

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(decision?.outcome).toBe("changes_requested");
    });

    it("refuses the superseded encoding for a board actor with source mcp_oauth who is also the seated reviewer", async () => {
      const { companyId, issueId } = await seedIssue({
        reviewerUserId: USER_ID,
        returnAssigneeUserId: USER_ID,
      });
      currentActor = boardActor(companyId, { source: "mcp_oauth" });

      const response = await supersededCloseRequest(issueId);

      expect(response.status, JSON.stringify(response.body)).toBe(403);
      expect(response.body.code).toBe("MCP_REVIEW_REQUIRED");
      expect(await readDecisions(issueId)).toHaveLength(0);
    });

    it.each([
      ["delivery requirement", async (tx: LockTx, issueId: string) => {
        await tx.update(issues).set({ deliveryRequirement: "record_only" }).where(eq(issues.id, issueId));
      }],
      ["pull request", async (tx: LockTx, issueId: string, companyId: string) => {
        await tx.insert(issueWorkProducts).values({
          companyId,
          issueId,
          type: "pull_request",
          provider: "github",
          externalId: "TEA-Core/paperclip#race",
          title: "Concurrent delivery",
          status: "open",
        });
      }],
      ["delivering link", async (tx: LockTx) => {
        await tx.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, siblingIssueId));
      }],
      ["delivery repository", async (tx: LockTx) => {
        await tx.update(executionWorkspaces).set({ repoUrl: "https://github.com/TEA-Core/paperclip-fork" });
      }],
    ])("refuses a concurrent %s change after preflight", async (_label, mutate) => {
      const { companyId, issueId } = await seededSupersededClose();
      let responsePromise: Promise<{ status: number; body: Record<string, unknown> }> | null = null;

      await db.transaction(async (tx) => {
        const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid()::int as pid`);
        await tx.execute(sql`select id from issues where id = ${issueId} for update`);
        responsePromise = supersededCloseRequest(issueId).then((response) => response);
        await vi.waitFor(async () => {
          const [activity] = await db.execute<{ blocked: boolean }>(sql`
            select exists (
              select 1 from pg_stat_activity
              where ${backend!.pid} = any(pg_blocking_pids(pid))
            ) as blocked
          `);
          expect(activity?.blocked).toBe(true);
        });
        await mutate(tx, issueId, companyId);
      });

      const response = await responsePromise!;
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.code).toBe("superseded_close_eligibility_conflict");
      await expectNothingRecorded(issueId);
    });
  });

  it("404s when the override flag is off, before any read", async () => {
    const { companyId, issueId } = await seedIssue();
    process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "0";
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "lgtm" });

    expect(res.status).toBe(404);
    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(0);
  });

  it("rejects an agent caller with 403", async () => {
    const { companyId, issueId, reviewerAgentId } = await seedIssue();
    currentActor = agentActor(companyId, reviewerAgentId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "lgtm" });

    // Pin Gate 1 specifically: an agent is refused by assertBoard ("Board access
    // required"), not by the owner/admin membership gate (a different message).
    // Asserting the message keeps this red if the board-only check is removed.
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("User access required");
  });

  it("rejects a board caller without owner/admin membership with 403", async () => {
    const { companyId, issueId } = await seedIssue({ membershipRole: "operator" });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "lgtm" });

    expect(res.status).toBe(403);
  });

  it("rejects a malformed body with 400", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);

    const missingComment = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved" });
    expect(missingComment.status).toBe(400);

    const blankComment = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "   " });
    expect(blankComment.status).toBe(400);

    const unknownDecision = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "maybe", comment: "lgtm" });
    expect(unknownDecision.status).toBe(400);
  });

  it("409s with no_undecided_stage when every stage is already decided", async () => {
    const { companyId, issueId } = await seedIssue({ terminalState: true });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "lgtm" });

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("no_undecided_stage");
  });

  it("404s for an unknown issue id", async () => {
    const { companyId } = await seedIssue();
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/99999999-9999-4999-8999-999999999999/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "lgtm" });

    expect(res.status).toBe(404);
  });

  it("approves the active stage, records a board decision, and never closes the card", async () => {
    const { companyId, issueId, reviewerAgentId } = await seedIssue({ twoStages: true });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approving on the reviewer's behalf", displacementReason: PENDING_REVIEWER_REASON });

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("approved");
    expect(res.body.stageId).toBe(STAGE_ID);
    expect(res.body.stageType).toBe("review");

    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    // Advanced, not closed.
    expect(row!.status).toBe("in_review");
    expect((row!.executionState as Record<string, unknown>).completedStageIds).toContain(STAGE_ID);

    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.outcome).toBe("approved");
    expect(decisions[0]!.actorUserId).toBe(USER_ID);
    expect(decisions[0]!.actorAgentId).toBeNull();
    expect(decisions[0]!.stageId).toBe(STAGE_ID);

    const activity = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.entityId, issueId),
          eq(activityLog.action, "issue.board_stage_override"),
        ),
      );
    expect(activity).toHaveLength(1);
    expect(activity[0]!.actorId).toBe(USER_ID);

    void reviewerAgentId;
  });

  it("requests changes back to the return assignee and resets the round counter", async () => {
    const { companyId, issueId, returnAssigneeAgentId } = await seedIssue();
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "changes_requested", comment: "board: needs more error handling", displacementReason: PENDING_REVIEWER_REASON });

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("changes_requested");

    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    // A board hand-back lands in todo, not in_progress: the live stuck cards
    // return to an external-pull agent (wakeOnDemand false), so the card must be
    // queued rather than stranded mid-flight.
    expect(row!.status).toBe("todo");
    expect(row!.assigneeAgentId).toBe(returnAssigneeAgentId);
    const state = row!.executionState as Record<string, unknown>;
    expect(state.status).toBe("changes_requested");
    expect(state.changesRequestedCount).toBe(0);

    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.outcome).toBe("changes_requested");
    expect(decisions[0]!.actorUserId).toBe(USER_ID);
  });

  it("A1: prunes a completed-stage id that no longer maps to a policy stage on a board decision", async () => {
    // A policy revision can drop a stage that a live card still carries in
    // completedStageIds. Board-decision must not re-persist that orphan id.
    const orphanStageId = "aaaa0000-0000-4000-8000-0000000000a1";
    const { companyId, issueId } = await seedIssue({ completedStageIds: [orphanStageId] });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approving the active stage", displacementReason: PENDING_REVIEWER_REASON });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    const persisted = (row!.executionState as Record<string, unknown>).completedStageIds as string[];
    expect(persisted).toContain(STAGE_ID);
    expect(persisted).not.toContain(orphanStageId);
  });

  it("A2: targets the changes_requested current stage, not an earlier still-undecided stage", async () => {
    // A policy revision inserted a stage ahead of the bounced card's current
    // stage. currentStageId is the LATER stage; the earlier stage is still
    // undecided. The board decision must write to the CURRENT stage, not the
    // first undecided one.
    const { companyId, issueId } = await seedIssue({
      twoStages: true,
      changesRequestedStageId: SECOND_STAGE_ID,
    });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approve the current stage" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.stageId).toBe(SECOND_STAGE_ID);
    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.stageId).toBe(SECOND_STAGE_ID);
  });

  it("after a board approval, a board PATCH to done is no longer refused by the stage guard", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    const override = {
      doneTransitionOverride: {
        disposition: "upstream-equivalent-fix-no-deliverable-head",
        reason: "Tier 1",
      },
    };

    // Control: with the stage still undecided, mechanism C refuses the close.
    const refused = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "done",
        ...override,
        comment: "Closed at Tier 2 (live): before the stage decision, the patched path is live.",
      });
    expect(refused.status, JSON.stringify(refused.body)).not.toBe(200);

    const approved = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approving on the reviewer's behalf", displacementReason: PENDING_REVIEWER_REASON });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);

    const closed = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "done",
        ...override,
        comment: "Closed at Tier 2 (live): after the stage decision, the patched path is live.",
      });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);

    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(row!.status).toBe("done");
  });

  describe("board force-close note lands once (SUP-24193)", () => {
    const override = {
      doneTransitionOverride: {
        disposition: "upstream-equivalent-fix-no-deliverable-head",
        reason: "Tier 1",
      },
    };
    const note = "Closed as done: the work this card asks for has landed (PR merged).";

    async function userComments(issueId: string) {
      return db
        .select()
        .from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorType, "user")));
    }

    it("a stage decision and the closing PATCH carrying the same note write one comment", async () => {
      const { companyId, issueId } = await seedIssue();
      currentActor = boardActor(companyId);

      const approved = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: note, displacementReason: PENDING_REVIEWER_REASON });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);

      const closed = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", ...override, comment: note });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect(closed.body.commentDeduplicated).toBe(true);
      expect(closed.body.deduplicatedFromCommentId).toBe(approved.body.commentId);
      expect(closed.body.comment).toBeNull();

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(row!.status).toBe("done");
      const rows = await userComments(issueId);
      expect(rows.map((r) => r.body)).toEqual([note]);
      expect(rows[0]!.id).toBe(approved.body.commentId);
    });

    it("a reconciled stage approval and the closing PATCH carrying the same note write one comment", async () => {
      const { companyId, issueId } = await seedIssue({ binding: { headSha: HEAD_A, round: ROUND_ONE } });
      currentActor = boardActor(companyId);
      await db.insert(issueExecutionDecisions).values({
        id: "c2000000-0000-4000-8000-000000000001",
        companyId,
        issueId,
        stageId: STAGE_ID,
        stageType: "review",
        actorAgentId: null,
        actorUserId: USER_ID,
        outcome: "approved",
        body: "prior board approval",
        createdByRunId: null,
        deliveredHeadSha: HEAD_A,
        reviewRoundStartedAt: new Date(ROUND_ONE),
      });

      const approved = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: note });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      expect(approved.body.reconciled).toBe(true);

      const closed = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", ...override, comment: note });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect(closed.body.commentDeduplicated).toBe(true);
      expect(closed.body.deduplicatedFromCommentId).toBe(approved.body.commentId);
      expect(closed.body.comment).toBeNull();

      const rows = await userComments(issueId);
      expect(rows.map((r) => r.body)).toEqual([note]);
    });

    it("a closing PATCH with a different note still appends beside the stage decision note", async () => {
      const { companyId, issueId } = await seedIssue();
      currentActor = boardActor(companyId);

      const approved = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: note, displacementReason: PENDING_REVIEWER_REASON });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);

      const closed = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", ...override, comment: "Closed as done: a different, second close note." });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect(closed.body.commentDeduplicated).toBe(false);
      expect(closed.body.comment).not.toBeNull();

      const rows = await userComments(issueId);
      expect(rows.map((r) => r.body).sort()).toEqual(
        [note, "Closed as done: a different, second close note."].sort(),
      );
    });

    it("a comment posted between the stage decision and the close keeps the repeated note visible", async () => {
      const { companyId, issueId } = await seedIssue();
      currentActor = boardActor(companyId);

      const approved = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: note, displacementReason: PENDING_REVIEWER_REASON });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      // Seeded directly: the comments route wakes the return assignee, and the real
      // heartbeat service would leave agent_runtime_state rows behind for cleanup.
      // The timestamp is explicit and later than the decision comment, so the
      // newest-comment order never depends on a createdAt tie broken by a random id.
      const [decisionComment] = await db
        .select({ createdAt: issueComments.createdAt })
        .from(issueComments)
        .where(eq(issueComments.id, approved.body.commentId as string));
      await db.insert(issueComments).values({
        companyId,
        issueId,
        authorUserId: USER_ID,
        authorType: "user",
        body: "an intervening board remark",
        createdAt: new Date(decisionComment!.createdAt.getTime() + 1_000),
      });

      const closed = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", ...override, comment: note });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect(closed.body.commentDeduplicated).toBe(false);

      const rows = await userComments(issueId);
      expect(rows.filter((r) => r.body === note)).toHaveLength(2);
    });

    it("an old stage decision note does not suppress a later identical close note", async () => {
      const { companyId, issueId } = await seedIssue();
      currentActor = boardActor(companyId);

      const approved = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: note, displacementReason: PENDING_REVIEWER_REASON });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      await db
        .update(issueComments)
        .set({ createdAt: sevenDaysAgo })
        .where(eq(issueComments.id, approved.body.commentId as string));
      await db
        .update(activityLog)
        .set({ createdAt: sevenDaysAgo })
        .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_stage_override")));

      const closed = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "done", ...override, comment: note });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect(closed.body.commentDeduplicated).toBe(false);
      expect(closed.body.comment).not.toBeNull();

      const rows = await userComments(issueId);
      expect(rows.filter((r) => r.body === note)).toHaveLength(2);
    });

    describe("skip conditions of findBoardStageOverrideEchoComment", () => {
      type EchoSeed = {
        body?: string;
        authorUserId?: string;
        commentAgeSeconds?: number;
        activityAgeSeconds?: number;
        action?: string;
        activityIssueId?: string;
        entityType?: string;
      };

      async function seedOverrideNote(companyId: string, issueId: string, opts: EchoSeed = {}) {
        const [comment] = await db
          .insert(issueComments)
          .values({
            companyId,
            issueId,
            authorUserId: opts.authorUserId ?? USER_ID,
            authorType: "user",
            body: opts.body ?? note,
            createdAt: new Date(Date.now() - (opts.commentAgeSeconds ?? 10) * 1000),
          })
          .returning();
        await db.insert(activityLog).values({
          companyId,
          actorType: "user",
          actorId: USER_ID,
          action: opts.action ?? "issue.board_stage_override",
          entityType: opts.entityType ?? "issue",
          entityId: opts.activityIssueId ?? issueId,
          details: { commentId: comment!.id },
          createdAt: new Date(Date.now() - (opts.activityAgeSeconds ?? 10) * 1000),
        });
        return comment!;
      }

      async function seedOtherIssue(companyId: string) {
        const otherIssueId = "77777777-7777-4777-8777-777777777777";
        await db.insert(issues).values({
          id: otherIssueId,
          companyId,
          identifier: "SUP-15805-2",
          issueNumber: 2,
          title: "Another issue in the same company",
          status: "in_review",
          priority: "medium",
        });
        return otherIssueId;
      }

      const echoInput = (issueId: string, over: Record<string, unknown> = {}) => ({
        issueId,
        wasClosed: false,
        nextStatus: "done" as string | null | undefined,
        actorType: "user",
        actorId: USER_ID,
        commentBody: note,
        ...over,
      });

      it("returns the stage decision comment for a closing user request that repeats it", async () => {
        const { companyId, issueId } = await seedIssue();
        const comment = await seedOverrideNote(companyId, issueId);
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toEqual({ id: comment.id });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId, { nextStatus: "cancelled" }))).toEqual({
          id: comment.id,
        });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId, { commentBody: `  ${note}\n` }))).toEqual({
          id: comment.id,
        });
      });

      it("skips nothing when the issue was already closed before this request", async () => {
        const { companyId, issueId } = await seedIssue();
        await seedOverrideNote(companyId, issueId);
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId, { wasClosed: true }))).toBeNull();
      });

      it("skips nothing when the request does not close the issue", async () => {
        const { companyId, issueId } = await seedIssue();
        await seedOverrideNote(companyId, issueId);
        for (const nextStatus of ["in_progress", "in_review", "blocked", "todo", null, undefined]) {
          expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId, { nextStatus }))).toBeNull();
        }
      });

      it("skips nothing for an agent caller", async () => {
        const { companyId, issueId } = await seedIssue();
        await seedOverrideNote(companyId, issueId);
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId, { actorType: "agent" }))).toBeNull();
      });

      it("skips nothing when another user wrote the stage decision comment", async () => {
        const { companyId, issueId } = await seedIssue();
        await seedOverrideNote(companyId, issueId, { authorUserId: "someone-else" });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toBeNull();
      });

      it("skips nothing when the close note differs from the stage decision note", async () => {
        const { companyId, issueId } = await seedIssue();
        await seedOverrideNote(companyId, issueId);
        expect(
          await findBoardStageOverrideEchoComment(db, echoInput(issueId, { commentBody: `${note} Extra.` })),
        ).toBeNull();
      });

      it("skips nothing when no override row records the newest comment", async () => {
        const { companyId, issueId } = await seedIssue();
        await db.insert(issueComments).values({
          companyId,
          issueId,
          authorUserId: USER_ID,
          authorType: "user",
          body: note,
        });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toBeNull();
      });

      it("skips nothing when the override row records an older comment, not the newest one", async () => {
        const { companyId, issueId } = await seedIssue();
        await seedOverrideNote(companyId, issueId, { commentAgeSeconds: 20 });
        await db.insert(issueComments).values({
          companyId,
          issueId,
          authorUserId: USER_ID,
          authorType: "user",
          body: note,
          createdAt: new Date(Date.now() - 5_000),
        });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toBeNull();
      });

      it("skips nothing when the override row is for another entity type with the same id", async () => {
        const { companyId, issueId } = await seedIssue();
        await seedOverrideNote(companyId, issueId, { entityType: "agent" });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toBeNull();
      });

      it("skips nothing when the activity row is not a board stage override", async () => {
        const { companyId, issueId } = await seedIssue();
        await seedOverrideNote(companyId, issueId, { action: "issue.comment_added" });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toBeNull();
      });

      it("skips nothing when the override row belongs to another issue", async () => {
        const { companyId, issueId } = await seedIssue();
        const otherIssueId = await seedOtherIssue(companyId);
        await seedOverrideNote(companyId, issueId, { activityIssueId: otherIssueId });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toBeNull();
      });

      it("reads only the comments of the closing issue", async () => {
        const { companyId, issueId } = await seedIssue();
        const otherIssueId = await seedOtherIssue(companyId);
        const comment = await seedOverrideNote(companyId, issueId, { commentAgeSeconds: 20 });
        await db.insert(issueComments).values({
          companyId,
          issueId: otherIssueId,
          authorUserId: USER_ID,
          authorType: "user",
          body: "a newer comment on another issue",
          createdAt: new Date(Date.now() - 1_000),
        });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toEqual({ id: comment.id });
      });

      it("skips nothing when a user comment is newer than the stage decision comment", async () => {
        const { companyId, issueId } = await seedIssue();
        await seedOverrideNote(companyId, issueId, { commentAgeSeconds: 20 });
        await db.insert(issueComments).values({
          companyId,
          issueId,
          authorUserId: USER_ID,
          authorType: "user",
          body: "an intervening board remark",
          createdAt: new Date(Date.now() - 5_000),
        });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toBeNull();
      });

      it("ignores newer system comments and newer deleted comments", async () => {
        const { companyId, issueId } = await seedIssue();
        const comment = await seedOverrideNote(companyId, issueId, { commentAgeSeconds: 20 });
        await db.insert(issueComments).values([
          {
            companyId,
            issueId,
            authorType: "system",
            body: "[Merge-arming] a system note",
            createdAt: new Date(Date.now() - 5_000),
          },
          {
            companyId,
            issueId,
            authorUserId: USER_ID,
            authorType: "user",
            body: "a removed remark",
            deletedAt: new Date(),
            createdAt: new Date(Date.now() - 4_000),
          },
        ]);
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toEqual({ id: comment.id });
      });

      it("matches only a stage decision recorded inside the echo window", async () => {
        const { companyId, issueId } = await seedIssue();
        const comment = await seedOverrideNote(companyId, issueId, {
          activityAgeSeconds: BOARD_STAGE_OVERRIDE_ECHO_WINDOW_SECONDS - 30,
        });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toEqual({ id: comment.id });
        await db.delete(activityLog);
        await db.insert(activityLog).values({
          companyId,
          actorType: "user",
          actorId: USER_ID,
          action: "issue.board_stage_override",
          entityType: "issue",
          entityId: issueId,
          details: { commentId: comment.id },
          createdAt: new Date(Date.now() - (BOARD_STAGE_OVERRIDE_ECHO_WINDOW_SECONDS + 30) * 1000),
        });
        expect(await findBoardStageOverrideEchoComment(db, echoInput(issueId))).toBeNull();
      });
    });
  });

  it("does not bypass the approval-status publish guard when the decision head is unresolvable", async () => {
    // No linked PR: the delivery identity cannot resolve, so the shared
    // post-decision hook must refuse to stamp publication. Existing
    // merge-arming coverage pins that refusal; this asserts the new route
    // reuses the hook rather than writing an approval status of its own.
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approving on the reviewer's behalf", displacementReason: PENDING_REVIEWER_REASON });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const [decisionRow] = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisionRow!.outcome).toBe("approved");

    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    const approvalStatus = ((row!.executionState as Record<string, unknown>).approvalStatus ??
      {}) as Record<string, unknown>;
    expect(approvalStatus.publishedHeadSha).toBeUndefined();

    // Distinguishing (SUP-15805 addendum 7): the shared hook ALWAYS writes a
    // `[Merge-arming]` system comment when it runs — armed or refused. Its
    // presence proves the route invoked the hook; `publishedHeadSha` alone is
    // also undefined when the hook never runs at all.
    const armComments = await db
      .select()
      .from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorType, "system")));
    expect(armComments.some((c) => c.body.startsWith("[Merge-arming]"))).toBe(true);

    // A board decision is NOT a closing transition. The shared hook's CLOSE
    // refusal signal (keyed by the done-close-landing backstop) must not be
    // written: flipping `closingTransition: false` to true in the route would
    // record `issue.merge_arming_refused_on_close` here and go red.
    const refusalActivity = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.entityId, issueId),
          eq(activityLog.action, "issue.merge_arming_refused_on_close"),
        ),
      );
    expect(refusalActivity).toHaveLength(0);
  });

  it("409s with terminal_status on a done issue", async () => {
    const { companyId, issueId } = await seedIssue({ issueStatus: "done" });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approving a closed card" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.reason).toBe("terminal_status");
  });

  it("409s with terminal_status on a cancelled issue", async () => {
    const { companyId, issueId } = await seedIssue({ issueStatus: "cancelled" });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "changes_requested", comment: "board: changes on a cancelled card" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.reason).toBe("terminal_status");
  });

  it("409s with not_in_review when approving an issue with no execution state", async () => {
    const { companyId, issueId } = await seedIssue({ noExecutionState: true });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approving a ladder that never ran" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.reason).toBe("not_in_review");
  });

  it("409s with self_approval when the board user is the return assignee", async () => {
    const { companyId, issueId } = await seedIssue({ returnAssigneeUserId: USER_ID });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approving own delivery" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.reason).toBe("self_approval");

    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(0);
  });

  it("rejects a board actor with no concrete user id with 403", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = {
      type: "board",
      companyIds: [companyId],
      source: "cloud_tenant",
    } as unknown as Express.Request["actor"];

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approving" });

    expect(res.status).toBe(403);
    // B1: a concrete-user 403 must commit ZERO decision/comment/activity rows.
    // This pins "no committed write after the 403" (the guard sits before the
    // commit boundary); it does not — and cannot — assert the read phase is empty.
    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(0);
    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
    const activity = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.entityId, issueId),
          eq(activityLog.action, "issue.board_stage_override"),
        ),
      );
    expect(activity).toHaveLength(0);
  });

  it("enqueues the next-stage wake when a board approval advances the ladder", async () => {
    const { companyId, issueId } = await seedIssue({ twoStages: true });
    currentActor = boardActor(companyId);
    const secondStageAgentId = "66666666-6666-4666-8666-666666666666";
    const calls: Array<{ agentId: string; reason: string | null; issueId: unknown }> = [];
    const localApp = createApp({
      executionStageWakeupEnqueue: async (agentId: string, options: any) => {
        calls.push({
          agentId,
          reason: options?.reason ?? null,
          issueId: options?.payload?.issueId ?? null,
        });
        return { id: "wakeup-test" } as any;
      },
    });

    const res = await request(localApp)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approving on the reviewer's behalf", displacementReason: PENDING_REVIEWER_REASON });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.agentId).toBe(secondStageAgentId);
    expect(calls[0]!.reason).toBe("execution_approval_requested");
    expect(calls[0]!.issueId).toBe(issueId);
  });

  it("reconciles a drifted first stage from its durable approved row and re-pends the second stage", async () => {
    const { companyId, issueId } = await seedIssue({ twoStages: true, binding: { headSha: HEAD_A, round: ROUND_ONE } });
    currentActor = boardActor(companyId);
    const secondStageAgentId = "66666666-6666-4666-8666-666666666666";
    // The drift shape: stage 1 carries a durable approved row bound to the
    // current head and round while the projection is still pending on it
    // (lastDecisionId null). The board approval applies that recorded approval
    // to stage 1 only and hands stage 2 to its own participant.
    const durableDecisionId = "77777777-7777-4777-8777-777777777777";
    await db.insert(issueExecutionDecisions).values({
      id: durableDecisionId,
      companyId,
      issueId,
      stageId: STAGE_ID,
      stageType: "review",
      actorAgentId: null,
      actorUserId: USER_ID,
      outcome: "approved",
      body: "prior board approval",
      createdByRunId: null,
      deliveredHeadSha: HEAD_A,
      reviewRoundStartedAt: new Date(ROUND_ONE),
    });

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: reconcile the recorded approval" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.stageId).toBe(STAGE_ID);
    expect(res.body.decisionId).toBe(durableDecisionId);
    expect(res.body.reconciled).toBe(true);

    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_review");
    expect(row!.assigneeAgentId).toBe(secondStageAgentId);
    expect(row!.executionState).toMatchObject({
      status: "pending",
      currentStageId: SECOND_STAGE_ID,
      currentParticipant: { type: "agent", agentId: secondStageAgentId },
      completedStageIds: [STAGE_ID],
      lastDecisionId: durableDecisionId,
    });

    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions.map((decision) => decision.id)).toEqual([durableDecisionId]);
  });

  it("completes a pending stage from its durable approved row instead of refusing no_undecided_stage", async () => {
    const { companyId, issueId, returnAssigneeAgentId } = await seedIssue({ binding: { headSha: HEAD_A, round: ROUND_ONE } });
    currentActor = boardActor(companyId);
    // The drift shape: the stage's latest durable verdict is `approved` and
    // bound to the current head and round, but a later write re-pended it
    // (pending, lastDecisionId null). A board approval reconciles the
    // projection from that row and writes no second row.
    const durableDecisionId = "c1000000-0000-4000-8000-000000000001";
    await db.insert(issueExecutionDecisions).values({
      id: durableDecisionId,
      companyId,
      issueId,
      stageId: STAGE_ID,
      stageType: "review",
      actorAgentId: null,
      actorUserId: USER_ID,
      outcome: "approved",
      body: "prior board approval",
      createdByRunId: null,
      createdAt: new Date("2026-09-01T00:00:00Z"),
      deliveredHeadSha: HEAD_A,
      reviewRoundStartedAt: new Date(ROUND_ONE),
    });

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: reconcile the recorded approval" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.stageId).toBe(STAGE_ID);
    expect(res.body.decisionId).toBe(durableDecisionId);
    expect(res.body.reconciled).toBe(true);

    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_progress");
    expect(row!.assigneeAgentId).toBe(returnAssigneeAgentId);
    expect(row!.executionState).toMatchObject({
      status: "completed",
      currentStageId: null,
      completedStageIds: [STAGE_ID],
      lastDecisionId: durableDecisionId,
      lastDecisionOutcome: "approved",
    });

    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions.map((decision) => decision.id)).toEqual([durableDecisionId]);

    const reconciledActivity = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_stage_reconciled")));
    expect(reconciledActivity).toHaveLength(1);
    expect(reconciledActivity[0]!.details).toMatchObject({
      stageId: STAGE_ID,
      reconciledDecisionId: durableDecisionId,
    });
  });

  it.each([
    {
      name: "the head moved after the approval",
      row: { deliveredHeadSha: HEAD_A, reviewRoundStartedAt: new Date(ROUND_ONE) },
    },
    {
      name: "the approval is an unbound (legacy) row",
      row: { deliveredHeadSha: null, reviewRoundStartedAt: null },
    },
  ])("records a fresh head-bound board approval, never the old id, when $name", async ({ row: binding }) => {
    // The stage re-armed for a new round on a new head after the old approval.
    const { companyId, issueId, returnAssigneeAgentId } = await seedIssue({ binding: { headSha: HEAD_B, round: ROUND_TWO } });
    currentActor = boardActor(companyId);
    const staleDecisionId = "c1000000-0000-4000-8000-000000000002";
    await db.insert(issueExecutionDecisions).values({
      id: staleDecisionId,
      companyId,
      issueId,
      stageId: STAGE_ID,
      stageType: "review",
      actorAgentId: "33333333-3333-4333-8333-333333333333",
      actorUserId: null,
      outcome: "approved",
      body: "reviewer approval of the old head",
      createdByRunId: null,
      createdAt: new Date("2026-09-01T00:00:00Z"),
      ...binding,
    });

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approve the current head", displacementReason: PENDING_REVIEWER_REASON });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.stageId).toBe(STAGE_ID);
    expect(res.body.decisionId).not.toBe(staleDecisionId);
    expect(res.body.reconciled).not.toBe(true);

    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(2);
    const fresh = decisions.find((decision) => decision.id !== staleDecisionId)!;
    expect(fresh).toMatchObject({
      id: res.body.decisionId,
      stageId: STAGE_ID,
      outcome: "approved",
      actorAgentId: null,
      actorUserId: USER_ID,
      deliveredHeadSha: HEAD_B,
      reviewRoundStartedAt: new Date(ROUND_TWO),
    });

    const [issueRow] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issueRow!.status).toBe("in_progress");
    expect(issueRow!.assigneeAgentId).toBe(returnAssigneeAgentId);
    expect(issueRow!.executionState).toMatchObject({
      status: "completed",
      completedStageIds: [STAGE_ID],
      lastDecisionId: fresh.id,
    });

    const reconciledActivity = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_stage_reconciled")));
    expect(reconciledActivity).toHaveLength(0);
  });

  it("binds the fresh approval to the head the final delivery preflight certifies when the head moved", async () => {
    // The state records head A, but the live PR head was force-pushed to B (same
    // tree) before the board decided. The head is read once, by the preflight,
    // and both the recorded decision and the certification carry that value.
    const { companyId, issueId } = await seedIssue({
      binding: { headSha: HEAD_A, round: ROUND_ONE },
      repoBacked: true,
    });
    currentActor = boardActor(companyId);
    finalDeliveryPreflight.headSha = HEAD_B;

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approve the force-pushed head", displacementReason: PENDING_REVIEWER_REASON });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(finalDeliveryPreflight.calls).toBe(1);

    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      id: res.body.decisionId,
      deliveredHeadSha: HEAD_B,
      reviewRoundStartedAt: new Date(ROUND_ONE),
    });

    const [issueRow] = await db.select().from(issues).where(eq(issues.id, issueId));
    const approvalStatus = (issueRow!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
    expect(approvalStatus.approvedHeadSha).toBe(HEAD_B);
    expect(approvalStatus.finalDelivery).toMatchObject({ headSha: HEAD_B, decisionId: decisions[0]!.id });
  });

  it("binds a non-final board approval to the state head, not the live head, when the head moved", async () => {
    // The approval advances to a later stage, so it certifies no head: the
    // decision keeps the head the state recorded for the round.
    const { companyId, issueId } = await seedIssue({
      twoStages: true,
      binding: { headSha: HEAD_A, round: ROUND_ONE },
      repoBacked: true,
    });
    currentActor = boardActor(companyId);
    finalDeliveryPreflight.headSha = HEAD_B;

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approve the first stage", displacementReason: PENDING_REVIEWER_REASON });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      id: res.body.decisionId,
      deliveredHeadSha: HEAD_A,
      reviewRoundStartedAt: new Date(ROUND_ONE),
    });

    const [issueRow] = await db.select().from(issues).where(eq(issues.id, issueId));
    const approvalStatus = (issueRow!.executionState as Record<string, unknown>).approvalStatus as
      | Record<string, unknown>
      | undefined;
    expect(approvalStatus?.finalDelivery).toBeUndefined();
  });

  it("wakes the return assignee when a board decision requests changes", async () => {
    const { companyId, issueId, returnAssigneeAgentId } = await seedIssue();
    currentActor = boardActor(companyId);
    const calls: Array<{ agentId: string; reason: string | null }> = [];
    const localApp = createApp({
      executionStageWakeupEnqueue: async (agentId: string, options: any) => {
        calls.push({ agentId, reason: options?.reason ?? null });
        return { id: "wakeup-test" } as any;
      },
    });

    const res = await request(localApp)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "changes_requested", comment: "board: needs more error handling", displacementReason: PENDING_REVIEWER_REASON });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.agentId).toBe(returnAssigneeAgentId);
    expect(calls[0]!.reason).toBe("execution_changes_requested");
  });

  it("wakes the resolved return assignee when a board approval completes the final stage", async () => {
    const { companyId, issueId, returnAssigneeAgentId, reviewerAgentId } = await seedIssue();
    currentActor = boardActor(companyId);
    const calls: Array<{ agentId: string; reason: string | null; payload: any; contextSnapshot: any }> = [];
    const localApp = createApp({
      executionStageWakeupEnqueue: async (agentId: string, options: any) => {
        calls.push({
          agentId,
          reason: options?.reason ?? null,
          payload: options?.payload ?? {},
          contextSnapshot: options?.contextSnapshot ?? {},
        });
        return { id: "wakeup-test" } as any;
      },
    });

    const res = await request(localApp)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: final stage approved", displacementReason: PENDING_REVIEWER_REASON });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    // The ladder completed, so no execution-stage wake exists. The handback must
    // still tell the resolved return assignee the card is theirs again — not the
    // displaced reviewer the board decided against.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.agentId).toBe(returnAssigneeAgentId);
    expect(calls[0]!.agentId).not.toBe(reviewerAgentId);
    expect(calls[0]!.reason).toBe("issue_assigned");
    expect(calls[0]!.payload.commentId).toBe(res.body.commentId);
    expect(calls[0]!.contextSnapshot.commentId).toBe(res.body.commentId);
  });

  it("clears the assignee and enqueues no wake when the final stage has no return assignee", async () => {
    const { companyId, issueId } = await seedIssue({ nullReturnAssignee: true });
    currentActor = boardActor(companyId);
    const calls: unknown[] = [];
    const localApp = createApp({
      executionStageWakeupEnqueue: async (agentId: string, options: any) => {
        calls.push({ agentId, options });
        return { id: "wakeup-test" } as any;
      },
    });

    const res = await request(localApp)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: final stage approved, no owner", displacementReason: PENDING_REVIEWER_REASON });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    // No return assignee: the card is queued (`todo`) with the assignee cleared
    // rather than left `in_progress` on the displaced reviewer the board decided
    // against (and cannot be `in_progress` with no assignee).
    expect(row!.status).toBe("todo");
    expect(row!.assigneeAgentId).toBeNull();
    expect(row!.assigneeUserId).toBeNull();
    // No assignee to wake: the route must not enqueue a wake for a null agent.
    expect(calls).toHaveLength(0);
  });

  it("rolls back the decision and the transition when the audit comment write fails", async () => {
    const { companyId, issueId, reviewerAgentId } = await seedIssue();
    currentActor = boardActor(companyId);
    await db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION paperclip_test_fail_board_comment()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      BEGIN
        RAISE EXCEPTION 'forced board-decision comment failure';
      END
      $function$;
      CREATE TRIGGER paperclip_test_fail_board_comment
      BEFORE INSERT ON issue_comments
      FOR EACH ROW EXECUTE FUNCTION paperclip_test_fail_board_comment();
    `));
    try {
      const res = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: "board: approving on the reviewer's behalf", displacementReason: PENDING_REVIEWER_REASON });
      expect(res.status).toBe(500);
    } finally {
      await db.execute(sql.raw(`
        DROP TRIGGER IF EXISTS paperclip_test_fail_board_comment ON issue_comments;
        DROP FUNCTION IF EXISTS paperclip_test_fail_board_comment();
      `));
    }

    // The comment shares the decision's transaction: a failed comment must leave
    // neither the decision row nor the transition committed (no half-written audit).
    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(0);

    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_review");
    expect(row!.assigneeAgentId).toBe(reviewerAgentId);
    expect((row!.executionState as Record<string, unknown>).completedStageIds).not.toContain(STAGE_ID);
  });

  it("records the concrete board user and run on the decision, comment, activity, and wake", async () => {
    const { companyId, issueId, reviewerAgentId, returnAssigneeAgentId } = await seedIssue();
    const runId = "88888888-8888-4888-8888-888888888888";
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: reviewerAgentId });
    currentActor = boardActor(companyId, { runId });
    const calls: Array<{ agentId: string; options: any }> = [];
    const localApp = createApp({
      executionStageWakeupEnqueue: async (agentId: string, options: any) => {
        calls.push({ agentId, options });
        return { id: "wakeup-test" } as any;
      },
    });

    const res = await request(localApp)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "changes_requested", comment: "board: needs more error handling", displacementReason: PENDING_REVIEWER_REASON });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const commentId = res.body.commentId as string;

    const [decisionRow] = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisionRow!.actorUserId).toBe(USER_ID);
    expect(decisionRow!.actorAgentId).toBeNull();
    expect(decisionRow!.createdByRunId).toBe(runId);

    const [commentRow] = await db.select().from(issueComments).where(eq(issueComments.id, commentId));
    expect(commentRow!.authorUserId).toBe(USER_ID);
    expect(commentRow!.authorAgentId).toBeNull();
    expect(commentRow!.createdByRunId).toBe(runId);

    const [activityRow] = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_stage_override")));
    expect(activityRow!.actorId).toBe(USER_ID);
    expect(activityRow!.runId).toBe(runId);
    expect((activityRow!.details as Record<string, unknown>).commentId).toBe(commentId);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.agentId).toBe(returnAssigneeAgentId);
    expect(calls[0]!.options.requestedByActorType).toBe("user");
    expect(calls[0]!.options.requestedByActorId).toBe(USER_ID);
    expect(calls[0]!.options.payload.runId).toBe(runId);
    expect(calls[0]!.options.contextSnapshot.runId).toBe(runId);
  });

  it("serializes concurrent board decisions so each targets a distinct stage", async () => {
    const { companyId, issueId } = await seedIssue({ twoStages: true });
    currentActor = boardActor(companyId);
    const wakes: string[] = [];
    const localApp = createApp({
      executionStageWakeupEnqueue: async (agentId: string) => {
        wakes.push(agentId);
        return { id: "race-wakeup" } as any;
      },
    });
    const [initial] = await db.select().from(issues).where(eq(issues.id, issueId));
    const controlIssueId = "77777777-7777-4777-8777-777777777777";
    await db.insert(issues).values({
      id: controlIssueId, companyId, identifier: "SUP-15805-2", issueNumber: 2,
      title: initial!.title, status: initial!.status, priority: initial!.priority,
      assigneeAgentId: initial!.assigneeAgentId, assigneeUserId: initial!.assigneeUserId,
      createdByUserId: initial!.createdByUserId,
      executionPolicy: initial!.executionPolicy, executionState: initial!.executionState,
    });
    async function readOutcome(targetIssueId: string) {
      const [row] = await db.select().from(issues).where(eq(issues.id, targetIssueId));
      const decisions = await db.select().from(issueExecutionDecisions)
        .where(eq(issueExecutionDecisions.issueId, targetIssueId));
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, targetIssueId));
      const activities = await db.select().from(activityLog).where(and(
        eq(activityLog.entityId, targetIssueId), eq(activityLog.action, "issue.board_stage_override"),
      ));
      expect(decisions.map((decision) => decision.stageId).sort()).toEqual([STAGE_ID, SECOND_STAGE_ID]);
      expect(decisions.map((decision) => decision.outcome)).toEqual(["approved", "approved"]);
      // Each successful decision writes its board comment and one existing
      // merge-arming diagnostic, even on this repository-free fixture.
      expect(comments).toHaveLength(4);
      expect(activities).toHaveLength(2);
      const auditCommentIds = new Set(activities.map((activity) =>
        (activity.details as Record<string, unknown>).commentId));
      const boardComments = comments.filter((comment) => auditCommentIds.has(comment.id));
      expect(boardComments).toHaveLength(2);
      expect(new Set(boardComments.map((comment) => comment.body)))
        .toEqual(new Set(decisions.map((decision) => decision.body)));
      expect(auditCommentIds).toEqual(new Set(boardComments.map((comment) => comment.id)));
      const diagnostics = comments.filter((comment) => !auditCommentIds.has(comment.id));
      expect(diagnostics).toHaveLength(2);
      expect(diagnostics.map((comment) => comment.authorUserId)).toEqual([null, null]);
      expect(diagnostics.map((comment) => comment.authorAgentId)).toEqual([null, null]);
      const state = row!.executionState as Record<string, unknown>;
      expect(state.lastDecisionId).toBe(decisions.find((decision) => decision.stageId === SECOND_STAGE_ID)!.id);
      return {
        status: row!.status, assigneeAgentId: row!.assigneeAgentId, assigneeUserId: row!.assigneeUserId,
        commentCount: comments.length,
        executionState: {
          status: state.status, currentStageId: state.currentStageId, currentStageIndex: state.currentStageIndex,
          currentStageType: state.currentStageType, currentParticipant: state.currentParticipant,
          returnAssignee: state.returnAssignee, completedStageIds: state.completedStageIds,
          skippedStageIds: state.skippedStageIds, lastDecisionOutcome: state.lastDecisionOutcome,
        },
      };
    }
    for (const stageId of [STAGE_ID, SECOND_STAGE_ID]) {
      const response = await request(localApp).post(`/api/issues/${controlIssueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: `board: sequential ${stageId}`, displacementReason: PENDING_REVIEWER_REASON });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.stageId).toBe(stageId);
    }
    const sequentialOutcome = await readOutcome(controlIssueId);
    expect(wakes).toHaveLength(2);
    const sequentialWakes = wakes.splice(0);
    const advisoryLockKey = 917460186;
    await db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION paperclip_test_pause_board_decision()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      BEGIN
        PERFORM pg_advisory_xact_lock(${advisoryLockKey});
        PERFORM pg_sleep(1);
        RETURN NEW;
      END
      $function$;
      CREATE TRIGGER paperclip_test_pause_board_decision
      BEFORE INSERT ON issue_execution_decisions
      FOR EACH ROW EXECUTE FUNCTION paperclip_test_pause_board_decision();
    `));
    try {
      const [first, second] = await Promise.all([
        request(localApp)
          .post(`/api/issues/${issueId}/execution-stage/board-decision`)
          .send({ decision: "approved", comment: "board: concurrent A", displacementReason: PENDING_REVIEWER_REASON }),
        request(localApp)
          .post(`/api/issues/${issueId}/execution-stage/board-decision`)
          .send({ decision: "approved", comment: "board: concurrent B", displacementReason: PENDING_REVIEWER_REASON }),
      ]);
      expect([first, second].filter((response) => response.status === 200 && response.body.stageId === STAGE_ID))
        .toHaveLength(1);
      const successes = [first, second].filter((response) => response.status === 200);
      // The loser waits on the row lock and re-reads the winner's committed
      // state. Its terminal-approval delivery preflight began against the
      // pre-commit card, so it may instead be told to retry the final verdict
      // (SUP-19860); the retry must then land on the NEXT undecided stage.
      for (const response of [first, second]) {
        if (response.status === 409) {
          expect(response.body.code, JSON.stringify(response.body)).toBe("approval_final_delivery_preflight_stale");
          // The losing request must not add a decision, comment, audit, or wake.
          expect(await db.select().from(issueExecutionDecisions)
            .where(eq(issueExecutionDecisions.issueId, issueId))).toHaveLength(1);
          expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toHaveLength(2);
          expect(await db.select().from(activityLog).where(and(
            eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_stage_override"),
          ))).toHaveLength(1);
          expect(wakes).toHaveLength(1);
          const retry = await request(localApp)
            .post(`/api/issues/${issueId}/execution-stage/board-decision`)
            .send({ decision: "approved", comment: "board: concurrent retry", displacementReason: PENDING_REVIEWER_REASON });
          expect(retry.status, JSON.stringify(retry.body)).toBe(200);
          successes.push(retry);
        } else {
          expect(response.status, JSON.stringify(response.body)).toBe(200);
        }
      }
      expect(successes.map((response) => response.body.stageId).sort()).toEqual([STAGE_ID, SECOND_STAGE_ID]);
    } finally {
      await db.execute(sql.raw(`
        DROP TRIGGER IF EXISTS paperclip_test_pause_board_decision ON issue_execution_decisions;
        DROP FUNCTION IF EXISTS paperclip_test_pause_board_decision();
      `));
    }

    // The row lock (`.for("update")`) forces the losing decision to re-read the
    // committed state; it must therefore resolve the NEXT undecided stage instead
    // of double-deciding the first. Removing the lock lets both target STAGE_ID
    // and this collapses to a single distinct stage.
    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(2);
    expect(new Set(decisions.map((decision) => decision.stageId)).size).toBe(2);
    expect(await readOutcome(issueId)).toEqual(sequentialOutcome);
    expect(wakes).toEqual(sequentialWakes);
  });

  it("409s with self_approval when the return assignee is an agent but the board user is the delivery author", async () => {
    const { companyId, issueId } = await seedIssue({ deliveryAuthorUserId: USER_ID });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approving own delivery via the delivery author" });

    // `returnAssignee` is an agent, so Guard B's first-match cascade would stop
    // there and never consult the delivery-author user. The union guard the board
    // path calls must still refuse the board user who is the delivery author.
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.reason).toBe("self_approval");

    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(0);
  });

  it("targets a stage whose latest verdict is changes_requested (not its stale approved row)", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    // STAGE_ID was approved then bounced: two durable rows with the LATEST being
    // changes_requested, and the projection cleared. Before the fix the stale
    // approved row marked the stage decided, so the board was refused with 409
    // no_undecided_stage; the latest verdict must win.
    await db.insert(issueExecutionDecisions).values([
      {
        id: "b1000000-0000-4000-8000-000000000001",
        companyId,
        issueId,
        stageId: STAGE_ID,
        stageType: "review",
        actorAgentId: null,
        actorUserId: USER_ID,
        outcome: "approved",
        body: "prior approval",
        createdByRunId: null,
        createdAt: new Date("2026-09-01T00:00:00Z"),
      },
      {
        id: "b1000000-0000-4000-8000-000000000002",
        companyId,
        issueId,
        stageId: STAGE_ID,
        stageType: "review",
        actorAgentId: null,
        actorUserId: USER_ID,
        outcome: "changes_requested",
        body: "later bounce",
        createdByRunId: null,
        createdAt: new Date("2026-09-01T01:00:00Z"),
      },
    ]);

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: re-decide the bounced stage", displacementReason: PENDING_REVIEWER_REASON });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.stageId).toBe(STAGE_ID);
  });

  it("does not restore a bounced stage into completedStageIds when the board approves the next stage", async () => {
    const { companyId, issueId } = await seedIssue({ twoStages: true });
    currentActor = boardActor(companyId);
    // STAGE_ID's latest verdict is changes_requested (approved then bounced) and
    // the card sits at the later approval stage. Approving that stage must not
    // restore the bounced STAGE_ID into completedStageIds.
    await db.insert(issueExecutionDecisions).values([
      {
        id: "b2000000-0000-4000-8000-000000000001",
        companyId,
        issueId,
        stageId: STAGE_ID,
        stageType: "review",
        actorAgentId: null,
        actorUserId: USER_ID,
        outcome: "approved",
        body: "prior approval",
        createdByRunId: null,
        createdAt: new Date("2026-09-01T00:00:00Z"),
      },
      {
        id: "b2000000-0000-4000-8000-000000000002",
        companyId,
        issueId,
        stageId: STAGE_ID,
        stageType: "review",
        actorAgentId: null,
        actorUserId: USER_ID,
        outcome: "changes_requested",
        body: "later bounce",
        createdByRunId: null,
        createdAt: new Date("2026-09-01T01:00:00Z"),
      },
    ]);
    await db
      .update(issues)
      .set({
        executionState: {
          status: "pending",
          currentStageId: SECOND_STAGE_ID,
          currentStageIndex: 1,
          currentStageType: "approval",
          currentParticipant: { type: "agent", agentId: "66666666-6666-4666-8666-666666666666", userId: null },
          returnAssignee: { type: "agent", agentId: "44444444-4444-4444-8444-444444444444", userId: null },
          deliveryAuthor: null,
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: "changes_requested",
          changesRequestedCount: 0,
        },
      })
      .where(eq(issues.id, issueId));

    const res = await request(app)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: approve the approval stage", displacementReason: PENDING_REVIEWER_REASON });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.stageId).toBe(SECOND_STAGE_ID);

    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    const completed = (row!.executionState as Record<string, unknown>).completedStageIds as string[];
    expect(completed).toContain(SECOND_STAGE_ID);
    expect(completed).not.toContain(STAGE_ID);
  });

  it("wakes the return assignee on a status-only handback (blocked -> in_progress, assignee unchanged)", async () => {
    const { companyId, issueId, returnAssigneeAgentId } = await seedIssue({ issueStatus: "blocked" });
    currentActor = boardActor(companyId);
    // The card is blocked and already assigned to the return assignee, so the
    // final-stage handback changes the status (blocked -> in_progress) without
    // changing the assignee. The wake gate must fire on the status change.
    await db
      .update(issues)
      .set({ assigneeAgentId: returnAssigneeAgentId })
      .where(eq(issues.id, issueId));
    const calls: Array<{ agentId: string; reason: string | null }> = [];
    const localApp = createApp({
      executionStageWakeupEnqueue: async (agentId: string, options: any) => {
        calls.push({ agentId, reason: options?.reason ?? null });
        return { id: "wakeup-test" } as any;
      },
    });

    const res = await request(localApp)
      .post(`/api/issues/${issueId}/execution-stage/board-decision`)
      .send({ decision: "approved", comment: "board: final stage approved on a blocked card", displacementReason: PENDING_REVIEWER_REASON });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_progress");
    expect(row!.assigneeAgentId).toBe(returnAssigneeAgentId);

    // Exactly one wake, fired on the status transition despite the unchanged
    // assignee (SUP-15547).
    expect(calls).toHaveLength(1);
    expect(calls[0]!.agentId).toBe(returnAssigneeAgentId);
    expect(calls[0]!.reason).toBe("issue_assigned");
  });

  it("rolls back the decision and the transition when the override activity write fails", async () => {
    const { companyId, issueId, reviewerAgentId } = await seedIssue();
    currentActor = boardActor(companyId);
    const calls: unknown[] = [];
    const localApp = createApp({
      executionStageWakeupEnqueue: async (agentId: string, options: any) => {
        calls.push({ agentId, options });
        return { id: "wakeup-test" } as any;
      },
    });
    await db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION paperclip_test_fail_board_override_activity()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      BEGIN
        RAISE EXCEPTION 'forced board-decision override activity failure';
      END
      $function$;
      CREATE TRIGGER paperclip_test_fail_board_override_activity
      BEFORE INSERT ON activity_log
      FOR EACH ROW WHEN (NEW.action = 'issue.board_stage_override')
      EXECUTE FUNCTION paperclip_test_fail_board_override_activity();
    `));
    try {
      const res = await request(localApp)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: "board: approving on the reviewer's behalf", displacementReason: PENDING_REVIEWER_REASON });
      // The override audit write shares the decision's transaction. Failing it
      // must roll the whole mutation back. This is what pins the post-commit
      // relocation mutant: moving the override audit write AFTER commit would let
      // the decision and its comment commit while the audit row never lands (a
      // committed mutation with no audit trail), which is the regression this
      // test exists to catch. It pins the write's transaction placement, NOT the
      // choice of helper, so refactoring the helper is free.
      expect(res.status).toBe(500);
    } finally {
      await db.execute(sql.raw(`
        DROP TRIGGER IF EXISTS paperclip_test_fail_board_override_activity ON activity_log;
        DROP FUNCTION IF EXISTS paperclip_test_fail_board_override_activity();
      `));
    }

    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(0);

    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_review");
    expect(row!.assigneeAgentId).toBe(reviewerAgentId);
    expect((row!.executionState as Record<string, unknown>).completedStageIds).not.toContain(STAGE_ID);

    const activity = await db.select().from(activityLog);
    expect(activity).toHaveLength(0);

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);

    expect(calls).toHaveLength(0);
  });

  describe("displacing a mid-flight review participant needs a board reason (SUP-24612)", () => {
    const REVIEWER_RUN_ID = "00000000-0000-4000-8000-000000000000";
    const REVIEWER_USER_ID = "cloud-reviewer-user";

    async function overrideRows(issueId: string) {
      const decisions = await db
        .select()
        .from(issueExecutionDecisions)
        .where(eq(issueExecutionDecisions.issueId, issueId));
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      const activity = await db
        .select()
        .from(activityLog)
        .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_stage_override")));
      return { decisions, comments, activity };
    }

    async function expectRefusedUntouched(
      res: request.Response,
      issueId: string,
      before: typeof issues.$inferSelect,
    ) {
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.outcome).toBe("rejected");
      expect(res.body.reason).toBe("displacement_reason_required");
      const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(after!.status).toBe(before.status);
      expect(after!.assigneeAgentId).toBe(before.assigneeAgentId);
      expect(after!.assigneeUserId).toBe(before.assigneeUserId);
      expect(after!.executionState).toEqual(before.executionState);
      const rows = await overrideRows(issueId);
      expect(rows.decisions).toHaveLength(0);
      expect(rows.comments).toHaveLength(0);
      expect(rows.activity).toHaveLength(0);
    }

    // The return assignee is a user in the tests where the displaced reviewer
    // writes: its verdict hands the card back to the return assignee, and a user
    // assignee keeps the real heartbeat service from waking a seeded agent.
    const AUTHOR_USER_ID = "cloud-author-user";

    async function seedWithUserReturnAssignee() {
      const seeded = await seedIssue({ returnAssigneeUserId: AUTHOR_USER_ID });
      await db.insert(companyMemberships).values({
        companyId: seeded.companyId,
        principalType: "user",
        principalId: AUTHOR_USER_ID,
        status: "active",
        membershipRole: "member",
        updatedAt: new Date(),
      });
      return seeded;
    }

    it("refuses an override without a reason while the agent reviewer is pending, so its verdict still lands", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedWithUserReturnAssignee();
      const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
      currentActor = boardActor(companyId);

      const res = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: "board: approving on the reviewer's behalf" });
      await expectRefusedUntouched(res, issueId, before!);

      // The lockout shape: at base the override closed the stage, so the
      // displaced reviewer's verdict arriving afterwards was refused and the stage
      // closed with no reviewer decision on the record. With the override refused,
      // the reviewer is still the pending participant and its own verdict lands.
      await db.insert(heartbeatRuns).values({ id: REVIEWER_RUN_ID, companyId, agentId: reviewerAgentId, status: "running" });
      currentActor = agentActor(companyId, reviewerAgentId);
      const verdict = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress", comment: "Request changes: the guard misses the empty-head case." });
      expect(verdict.status, JSON.stringify(verdict.body)).toBe(200);
      const { decisions } = await overrideRows(issueId);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]!.actorAgentId).toBe(reviewerAgentId);
      expect(decisions[0]!.outcome).toBe("changes_requested");
    });

    it("treats a whitespace-only reason as missing", async () => {
      const { companyId, issueId } = await seedIssue();
      const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
      currentActor = boardActor(companyId);

      const res = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "changes_requested", comment: "board: needs work", displacementReason: " \n\t " });
      await expectRefusedUntouched(res, issueId, before!);
    });

    it("refuses an override without a reason while a board-user reviewer is pending", async () => {
      const { companyId, issueId } = await seedIssue({ reviewerUserId: REVIEWER_USER_ID });
      const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
      currentActor = boardActor(companyId);

      const res = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: "board: approving on the reviewer's behalf" });
      await expectRefusedUntouched(res, issueId, before!);
    });

    // SUP-25769: the seated user participant deciding its own pending stage is
    // its own verdict, not a displacement: no reason is asked and none recorded.
    it.each(["approved", "changes_requested"] as const)(
      "records the seated user participant's own %s verdict without a reason and records no displacement",
      async (decision) => {
        const { companyId, issueId, returnAssigneeAgentId } = await seedIssue({ reviewerUserId: USER_ID });
        currentActor = boardActor(companyId);

        const res = await request(app)
          .post(`/api/issues/${issueId}/execution-stage/board-decision`)
          .send({ decision, comment: "reviewer: my own verdict on this stage" });
        expect(res.status, JSON.stringify(res.body)).toBe(200);

        const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(row!.status).toBe(decision === "approved" ? "in_progress" : "todo");
        expect(row!.assigneeAgentId).toBe(returnAssigneeAgentId);
        const rows = await overrideRows(issueId);
        expect(rows.decisions).toHaveLength(1);
        expect(rows.decisions[0]!.actorUserId).toBe(USER_ID);
        expect(rows.decisions[0]!.outcome).toBe(decision);
        expect(rows.activity).toHaveLength(1);
        expect(rows.activity[0]!.details).toEqual({
          stageId: STAGE_ID,
          stageType: "review",
          decision,
          displacedParticipant: { type: "user", agentId: null, userId: USER_ID },
          commentId: res.body.commentId,
        });
      },
    );

    it("still needs a reason from a different board user deciding a seated user's pending stage, and records it", async () => {
      const { companyId, issueId } = await seedIssue({ reviewerUserId: REVIEWER_USER_ID });
      const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
      currentActor = boardActor(companyId);

      const refused = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "changes_requested", comment: "board: needs work" });
      await expectRefusedUntouched(refused, issueId, before!);

      const res = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({
          decision: "changes_requested",
          comment: "board: needs work",
          displacementReason: "Reviewer is away; owner requests the changes.",
        });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const rows = await overrideRows(issueId);
      expect(rows.decisions).toHaveLength(1);
      expect(rows.decisions[0]!.actorUserId).toBe(USER_ID);
      expect(rows.activity).toHaveLength(1);
      const reviewer = { type: "user", agentId: null, userId: REVIEWER_USER_ID };
      expect(rows.activity[0]!.details).toEqual({
        stageId: STAGE_ID,
        stageType: "review",
        decision: "changes_requested",
        displacedParticipant: reviewer,
        commentId: res.body.commentId,
        pendingState: {
          status: "pending",
          stageId: STAGE_ID,
          stageIndex: 0,
          stageType: "review",
          participant: reviewer,
          pendingSince: ((before!.executionState as Record<string, unknown>).pendingSince as string | undefined) ?? null,
        },
        reason: "Reviewer is away; owner requests the changes.",
      });
    });

    // A seat is matched by principal type and exact id, never by who the user looks like:
    // a different user with the same display name (or an id that differs only in case) is
    // still another participant, so the board decision displaces them and needs a reason.
    it.each([
      { label: "the same display name", lookalikeUserId: "cloud-user-2" },
      { label: "an id that differs only in case", lookalikeUserId: USER_ID.toUpperCase() },
    ])(
      "still needs a reason when the seated user only looks like the board user ($label), and records the displacement",
      async ({ lookalikeUserId }) => {
        const { companyId, issueId } = await seedIssue({ reviewerUserId: lookalikeUserId });
        const now = new Date();
        await db.insert(authUsers).values([
          { id: USER_ID, name: "Pat Reviewer", email: "pat@example.test", createdAt: now, updatedAt: now },
          { id: lookalikeUserId, name: "Pat Reviewer", email: "pat.lookalike@example.test", createdAt: now, updatedAt: now },
        ]);
        const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
        currentActor = boardActor(companyId);

        const refused = await request(app)
          .post(`/api/issues/${issueId}/execution-stage/board-decision`)
          .send({ decision: "approved", comment: "board: approving the lookalike's stage" });
        await expectRefusedUntouched(refused, issueId, before!);

        const res = await request(app)
          .post(`/api/issues/${issueId}/execution-stage/board-decision`)
          .send({
            decision: "approved",
            comment: "board: approving the lookalike's stage",
            displacementReason: "Lookalike reviewer is unreachable.",
          });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const rows = await overrideRows(issueId);
        expect(rows.decisions).toHaveLength(1);
        expect(rows.decisions[0]!.actorUserId).toBe(USER_ID);
        expect(rows.activity).toHaveLength(1);
        const details = rows.activity[0]!.details as Record<string, unknown>;
        expect(details.displacedParticipant).toEqual({ type: "user", agentId: null, userId: lookalikeUserId });
        expect(details.reason).toBe("Lookalike reviewer is unreachable.");
      },
    );

    // The seat the stage opened with is not the seat that decides: when the pending participant
    // is reassigned after the stage opened, the board user who opened it is no longer seated, so
    // deciding the stage displaces the new participant and needs a reason.
    it("still needs a reason when the seat was reassigned away from the board user after the stage opened", async () => {
      const { companyId, issueId } = await seedIssue({ reviewerUserId: USER_ID });
      const [opened] = await db.select().from(issues).where(eq(issues.id, issueId));
      const reassigned = { type: "user", agentId: null, userId: REVIEWER_USER_ID };
      await db
        .update(issues)
        .set({
          assigneeUserId: REVIEWER_USER_ID,
          executionState: { ...(opened!.executionState as Record<string, unknown>), currentParticipant: reassigned },
        })
        .where(eq(issues.id, issueId));
      const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
      currentActor = boardActor(companyId);

      const refused = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: "board: approving after the reassignment" });
      await expectRefusedUntouched(refused, issueId, before!);

      const res = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({
          decision: "approved",
          comment: "board: approving after the reassignment",
          displacementReason: "Seat moved to the new reviewer, who is out.",
        });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const rows = await overrideRows(issueId);
      expect(rows.decisions).toHaveLength(1);
      expect(rows.activity).toHaveLength(1);
      const details = rows.activity[0]!.details as Record<string, unknown>;
      expect(details.displacedParticipant).toEqual(reassigned);
      expect((details.pendingState as Record<string, unknown>).participant).toEqual(reassigned);
      expect(details.reason).toBe("Seat moved to the new reviewer, who is out.");
    });

    it("accepts an override with a reason and records the pending state and reason on the one audit row", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue();
      const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
      currentActor = boardActor(companyId);

      const res = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({
          decision: "approved",
          comment: "board: approving on the reviewer's behalf",
          displacementReason: "  Reviewer run has been silent for two days; owner accepts the delivery.  ",
        });
      expect(res.status, JSON.stringify(res.body)).toBe(200);

      const rows = await overrideRows(issueId);
      expect(rows.decisions).toHaveLength(1);
      expect(rows.activity).toHaveLength(1);
      const beforeState = before!.executionState as Record<string, unknown>;
      expect(rows.activity[0]!.details).toEqual({
        stageId: STAGE_ID,
        stageType: "review",
        decision: "approved",
        displacedParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
        commentId: res.body.commentId,
        pendingState: {
          status: "pending",
          stageId: STAGE_ID,
          stageIndex: 0,
          stageType: "review",
          participant: { type: "agent", agentId: reviewerAgentId, userId: null },
          pendingSince: (beforeState.pendingSince as string | undefined) ?? null,
        },
        reason: "Reviewer run has been silent for two days; owner accepts the delivery.",
      });
    });

    it("leaves an override that displaces nobody unchanged", async () => {
      const { companyId, issueId, returnAssigneeAgentId } = await seedIssue({
        noEligibleParticipant: true,
        noExecutionState: true,
      });
      currentActor = boardActor(companyId);

      const res = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "changes_requested", comment: "board: needs work" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(["commentId", "decisionId", "executionState", "outcome", "reconciled", "stageId", "stageType"]);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(row!.status).toBe("todo");
      expect(row!.assigneeAgentId).toBe(returnAssigneeAgentId);
      const rows = await overrideRows(issueId);
      expect(rows.decisions).toHaveLength(1);
      expect(rows.activity).toHaveLength(1);
      expect(rows.activity[0]!.details).toEqual({
        stageId: STAGE_ID,
        stageType: "review",
        decision: "changes_requested",
        displacedParticipant: null,
        commentId: res.body.commentId,
      });
    });

    it("leaves an override of a participant who already decided unchanged", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue({ changesRequestedStageId: STAGE_ID });
      currentActor = boardActor(companyId);

      const res = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: "board: the requested changes landed" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(["commentId", "decisionId", "executionState", "outcome", "reconciled", "stageId", "stageType"]);

      const rows = await overrideRows(issueId);
      expect(rows.decisions).toHaveLength(1);
      expect(rows.activity).toHaveLength(1);
      expect(rows.activity[0]!.details).toEqual({
        stageId: STAGE_ID,
        stageType: "review",
        decision: "approved",
        displacedParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
        commentId: res.body.commentId,
      });
    });

    it("still refuses an agent caller at the board-only gate even with a reason", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedIssue();
      const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId);

      const res = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: "lgtm", displacementReason: "I am the reviewer" });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("User access required");
      const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(after!.executionState).toEqual(before!.executionState);
      const rows = await overrideRows(issueId);
      expect(rows.decisions).toHaveLength(0);
      expect(rows.activity).toHaveLength(0);
    });

    it("still refuses a non-owner/admin board caller and an unopted route even with a reason", async () => {
      const { companyId, issueId } = await seedIssue({ membershipRole: "operator" });
      currentActor = boardActor(companyId);
      const body = { decision: "approved", comment: "lgtm", displacementReason: "board reason" };

      const notAdmin = await request(app).post(`/api/issues/${issueId}/execution-stage/board-decision`).send(body);
      expect(notAdmin.status).toBe(403);
      expect(notAdmin.body.error).toBe("Company owner or admin required to decide an execution stage");

      process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "0";
      const flagOff = await request(app).post(`/api/issues/${issueId}/execution-stage/board-decision`).send(body);
      expect(flagOff.status).toBe(404);

      const rows = await overrideRows(issueId);
      expect(rows.decisions).toHaveLength(0);
      expect(rows.comments).toHaveLength(0);
      expect(rows.activity).toHaveLength(0);
    });

    it("does not accept displacementReason on the PATCH path from a board user or the reviewer agent", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedWithUserReturnAssignee();
      const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
      currentActor = boardActor(companyId);
      // The PATCH body schema rejects the field outright, so it can neither
      // satisfy nor bypass any PATCH-path guard.
      const boardClose = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({
          status: "done",
          doneTransitionOverride: { disposition: "upstream-equivalent-fix-no-deliverable-head", reason: "Tier 1" },
          comment: "Closed at Tier 2 (live): board close attempt on a pending stage.",
          displacementReason: "board reason",
        });
      expect(boardClose.status, JSON.stringify(boardClose.body)).toBe(400);

      await db.insert(heartbeatRuns).values({ id: REVIEWER_RUN_ID, companyId, agentId: reviewerAgentId, status: "running" });
      currentActor = agentActor(companyId, reviewerAgentId);
      const agentVerdict = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress", comment: "Request changes: missing test.", displacementReason: "agent reason" });
      expect(agentVerdict.status, JSON.stringify(agentVerdict.body)).toBe(400);

      const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(after!.status).toBe(before!.status);
      expect(after!.executionState).toEqual(before!.executionState);
      const rows = await overrideRows(issueId);
      expect(rows.decisions).toHaveLength(0);
      expect(rows.comments).toHaveLength(0);
      expect(rows.activity).toHaveLength(0);
    });

    it("keeps the displaced reviewer's late verdict refused and its later comment on the closed card a plain comment", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedWithUserReturnAssignee();
      // The reviewer filed the card, so it keeps the creator's comment grant after
      // the board hands the card back and closes it.
      await db.update(issues).set({ createdByAgentId: reviewerAgentId }).where(eq(issues.id, issueId));
      currentActor = boardActor(companyId);
      const approved = await request(app)
        .post(`/api/issues/${issueId}/execution-stage/board-decision`)
        .send({
          decision: "approved",
          comment: "board: approving on the reviewer's behalf",
          displacementReason: "Owner accepts the delivery without the pending review.",
        });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);

      await db.insert(heartbeatRuns).values({ id: REVIEWER_RUN_ID, companyId, agentId: reviewerAgentId, status: "running" });
      // Unchanged: once the board decided the stage, the displaced reviewer's own
      // request-changes verdict has no machine consequence: no decision row, and
      // the completed ladder is not re-opened.
      currentActor = agentActor(companyId, reviewerAgentId);
      await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress", comment: "Request changes: the guard misses the empty-head case." });
      expect((await overrideRows(issueId)).decisions).toHaveLength(1);
      const [afterVerdict] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect((afterVerdict!.executionState as Record<string, unknown>).status).toBe("completed");

      currentActor = boardActor(companyId);
      const closed = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({
          status: "done",
          doneTransitionOverride: { disposition: "upstream-equivalent-fix-no-deliverable-head", reason: "Tier 1" },
          comment: "Closed at Tier 2 (live): board accepted the delivery.",
        });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      const issueCountBefore = (await db.select().from(issues).where(eq(issues.companyId, companyId))).length;

      // Unchanged: the displaced reviewer's later comment is a plain comment. It
      // neither reopens the card nor writes a decision row nor spawns a redo child.
      currentActor = agentActor(companyId, reviewerAgentId);
      const comment = await request(app)
        .post(`/api/issues/${issueId}/comments`)
        .send({ body: "Request changes: the guard misses the empty-head case in server/src/x.ts." });
      expect(comment.status, JSON.stringify(comment.body)).toBe(201);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(row!.status).toBe("done");
      const { decisions } = await overrideRows(issueId);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]!.actorUserId).toBe(USER_ID);
      expect((await db.select().from(issues).where(eq(issues.companyId, companyId))).length).toBe(issueCountBefore);
    });
  });
});
