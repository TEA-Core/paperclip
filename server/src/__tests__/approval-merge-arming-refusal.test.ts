import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueComments,
  issueDeliveryReceipts,
  issueExecutionDecisions,
  issueRecoveryActions,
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
import { issueRoutes } from "../routes/issues.js";

// SUP-24233: the head the fixture's merged delivery records and its earlier approval names.
const DELIVERED_HEAD_SHA = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c";

// SUP-14722 (ADR-091 D-D): the merge-arming post-hook in the issues route
// (`runApprovalMergeArming`) must NOT reach `armMergeOnApproval` when the
// approval publish was refused (a non-`armed` statusOutcome). These tests drive
// the REAL route hook through the PATCH decision door and assert on the
// `armMergeOnApproval` spy plus the `[Merge-arming]` comments the hook posts.
//
// The service layer is mocked at the module boundary so each test pins a
// specific resolver/publisher outcome and the assertion is purely about the
// hook's control flow (the defect under test). `shouldPublishApprovalStatus`
// is left real so the hook's approved-decision gate behaves as in production.
//
// A dedicated file (rather than a module-level vi.mock inside
// `__tests__/merge-arming.test.ts`) keeps the file-wide mock from retargeting
// the top-level imports the ~50 existing service tests in that file rely on.
const mockArmMergeOnApproval = vi.hoisted(() => vi.fn());
const mockResolveApprovalDecisionHead = vi.hoisted(() => vi.fn());
const mockPublishApprovalStatus = vi.hoisted(() => vi.fn());

const mockGetByName = vi.hoisted(() => vi.fn());
const mockResolveSecretValue = vi.hoisted(() => vi.fn());
vi.mock("../services/secrets.js", () => ({
  secretService: () => ({ getByName: mockGetByName, resolveSecretValue: mockResolveSecretValue }),
}));
// SUP-21902: the done-transition guard resolves the declared probe head and the
// delivery default branch tip through the commits API; the mocked remote serves
// the same head for both, so the fixtures' named probe heads match the merge head.
vi.mock("../services/github-fetch.js", () => ({
  ghFetch: (url: string) =>
    typeof url === "string" && /\/commits\//.test(url)
      ? Promise.resolve({ ok: true, status: 200, json: async () => ({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }) } as unknown as Response)
      : Promise.resolve(new Response(JSON.stringify({}), { status: 404 })),
  gitHubApiBase: (hostname: string) =>
    hostname === "github.com" || hostname === "www.github.com"
      ? "https://api.github.com"
      : `https://${hostname}/api/v3`,
}));

vi.mock("../services/merge-arming.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../services/merge-arming.js")>();
  return {
    ...orig,
    armMergeOnApproval: mockArmMergeOnApproval,
    resolveApprovalDecisionHead: mockResolveApprovalDecisionHead,
    // The final-stage preflight certifies the same controlled delivery the
    // resolver fixture pins; an unresolvable fixture is a preflight refusal.
    preflightFinalDelivery: async () => {
      const resolved = await mockResolveApprovalDecisionHead();
      if (resolved?.kind !== "resolved") return resolved;
      return {
        ...resolved,
        pr: { owner: "TEA-Core", repo: "paperclip", number: Number(/#(\d+)$/.exec(resolved.displayName)?.[1]) },
      };
    },
    publishApprovalStatus: mockPublishApprovalStatus,
  };
});

// ADR-092 D4 fail-closed (SUP-14792 round-2, adr-092-d4-enforcement-fails-open):
// the D4 enforcement site must refuse to stamp/arm when `evaluateStageIntegrity`
// THROWS (Path A). That function is otherwise the real predicate, so we mock it
// at the module boundary with a default that DELEGATES to the real
// implementation — keeping the stage-integrity refusal test below exercising the
// production predicate — while letting a specific test force it to reject.
// Path B (a real finding whose [Merge-arming] comment write throws) is covered
// by the same `return`: in the hook the refusal `return` sits OUTSIDE the inner
// addComment try/catch, so a comment-write failure reaches the identical refusal.
const realEvaluateStageIntegrity = vi.hoisted(() => ({
  fn: null as null | typeof import("../services/approval-status-reconciler.js").evaluateStageIntegrity,
}));
const mockEvaluateStageIntegrity = vi.hoisted(() => vi.fn());

vi.mock("../services/approval-status-reconciler.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../services/approval-status-reconciler.js")>();
  realEvaluateStageIntegrity.fn = orig.evaluateStageIntegrity;
  return {
    ...orig,
    evaluateStageIntegrity: mockEvaluateStageIntegrity,
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping approval-arming refusal route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("approval-arming refusal suppresses merge arming (SUP-14722 D-D)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let app!: express.Express;
  let currentActor!: Express.Request["actor"];

  beforeAll(async () => {
    process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = "true";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-approval-arming-refusal-");
    db = createDb(tempDb.connectionString);
    app = createApp();
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
    delete process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
  });

  beforeEach(() => {
    mockArmMergeOnApproval.mockReset();
    mockResolveApprovalDecisionHead.mockReset();
    mockPublishApprovalStatus.mockReset();
    // Default: delegate to the real stage-integrity predicate so the existing
    // stage-integrity refusal test exercises production behavior.
    mockEvaluateStageIntegrity.mockReset();
    mockEvaluateStageIntegrity.mockImplementation(
      async (...args: Parameters<typeof import("../services/approval-status-reconciler.js").evaluateStageIntegrity>) =>
        realEvaluateStageIntegrity.fn!(...args),
    );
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

  function agentActor(companyId: string, agentId: string, runId: string): Express.Request["actor"] {
    return { type: "agent", agentId, companyId, source: "agent_key", runId };
  }

  /**
   * Seeds an issue on a two-stage review ladder with the company's
   * `mergeArmingEnabled` flag TRUE (the only flag seeded in the fixture, per the
   * card's out-of-scope rule: never enable the flag on a real company).
   *
   * `preCompleted` controls how far up the ladder the card sits:
   *   - 0 (default): parked on the PENDING first stage. Approving it resolves to
   *     `in_review` (a NON-closing transition) and leaves the ladder MID-LADDER
   *     (completedStageIds=[stage1], stage2 pending) — the SUP-15459 shape that
   *     must refuse to stamp/arm.
   *   - 1: stage 1 is pre-completed (a decision row is seeded for it) and the
   *     card is parked on the PENDING final stage. Approving it resolves to
   *     `done` (a CLOSING transition) and completes the ladder — the terminal
   *     shape that stamps exactly once and arms.
   */
  async function seedIssueAwaitingReview(
    issuePrefix: string,
    { preCompleted = 0 }: { preCompleted?: number } = {},
  ) {
    const companyId = randomUUID();
    const reviewerAgentId = randomUUID();
    const implementerAgentId = randomUUID();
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
      mergeArmingEnabled: true,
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

    const stages = [
      {
        id: firstStageId,
        type: "review" as const,
        approvalsNeeded: 1 as const,
        participants: [{ type: "agent" as const, agentId: reviewerAgentId, userId: null }],
      },
      {
        id: secondStageId,
        type: "review" as const,
        approvalsNeeded: 1 as const,
        participants: [{ type: "agent" as const, agentId: reviewerAgentId, userId: null }],
      },
    ];

    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier,
      issueNumber: 1,
      title: "Approval-arming refusal must suppress merge arming",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: reviewerAgentId,
      createdByUserId: "cloud-user-1",
      executionWorkspaceId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages,
        returnAssigneeAgentId: implementerAgentId,
      },
      executionState: {
        status: "pending",
        currentStageId: preCompleted >= 1 ? secondStageId : firstStageId,
        currentStageIndex: preCompleted >= 1 ? 1 : 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
        returnAssignee: { type: "agent", agentId: implementerAgentId, userId: null },
        reviewRequest: null,
        completedStageIds: preCompleted >= 1 ? [firstStageId] : [],
        lastDecisionId: null,
        lastDecisionOutcome: preCompleted >= 1 ? "approved" : null,
        monitor: null,
        changesRequestedCount: 0,
      },
    });
    await db
      .update(executionWorkspaces)
      .set({ sourceIssueId: issueId })
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    // SUP-21902: recorded delivery merge commit for the Tier 2 origin guard.
    // SUP-24233 (option C): the merge sweep recorded it (pr-delivery activity)
    // and the board's delivery receipt records the delivered head. The branch
    // ref reads 404 (deleted after the merge), so that recorded head is the
    // one the earlier approval must name.
    const [mergeRecord] = await db.insert(issueWorkProducts).values({
      companyId, issueId, type: "pull_request", provider: "github",
      externalId: "TEA-Core/paperclip#404", title: "PR #404 TEA-Core/paperclip",
      url: "https://github.com/TEA-Core/paperclip/pull/404", status: "merged",
      reviewState: "none", isPrimary: true, healthStatus: "unknown",
      metadata: { prNumber: 404, repository: "TEA-Core/paperclip", mergedAt: "2026-08-29T00:11:06Z", mergeCommitSha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" },
    }).returning();
    for (const status of ["ready_for_review", "merged"]) {
      await db.insert(activityLog).values({
        companyId, actorType: "system", actorId: "pr-delivery",
        action: status === "merged" ? "issue.work_product_updated" : "issue.work_product_created",
        entityType: "issue", entityId: issueId,
        details: { workProductId: mergeRecord!.id, type: "pull_request", status },
      });
    }
    await db.insert(issueDeliveryReceipts).values({
      companyId: companyId, sourceIssueId: issueId, provider: "github", owner: "TEA-Core", repo: "paperclip",
      pullRequestNumber: 404, headSha: DELIVERED_HEAD_SHA, branchName: "delivery-branch", sourceDeliveryRecord: { fixture: true },
      recoveryReason: "authorized test delivery", authorizedByActorType: "user", authorizedByActorId: "board-user",
      idempotencyKey: `fixture-${issueId}-404`, state: "consumed", consumedAt: new Date(),
    });

    // A pre-completed stage must be backed by a decision row or guard-b
    // (stage-without-decision) refuses the card before the merge-arming hook.
    if (preCompleted >= 1) {
      await db.insert(issueExecutionDecisions).values({
        companyId,
        issueId,
        stageId: firstStageId,
        stageType: "review",
        actorAgentId: reviewerAgentId,
        actorUserId: null,
        outcome: "approved",
        body: "Stage 1 approved",
        deliveredHeadSha: DELIVERED_HEAD_SHA,
        createdAt: now,
        updatedAt: now,
      });
    }

    return { companyId, reviewerAgentId, issueId, identifier };
  }

  async function seedRun(companyId: string, agentId: string, issueId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { issueId },
    });
    return runId;
  }

  async function statusOf(issueId: string) {
    const rows = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
    return rows[0]?.status;
  }

   /** All `[Merge-arming]` comments the hook posted for the issue. */
   async function mergeArmingComments(issueId: string) {
     const rows = await db
       .select({ body: issueComments.body })
       .from(issueComments)
       .where(eq(issueComments.issueId, issueId));
     return rows.filter((r) => typeof r.body === "string" && r.body.startsWith("[Merge-arming]"));
   }

   /** The `armOutcome` the hook persisted onto executionState.approvalStatus, if any. */
   async function armOutcomeOf(issueId: string): Promise<{ kind: string; message: string; at: string } | undefined> {
     const rows = await db
       .select({ executionState: issues.executionState })
       .from(issues)
       .where(eq(issues.id, issueId));
     const state = (rows[0]?.executionState ?? {}) as Record<string, unknown>;
     const approvalStatus = (state.approvalStatus ?? {}) as Record<string, unknown>;
     return approvalStatus.armOutcome as { kind: string; message: string; at: string } | undefined;
   }

   async function closeArmRecoveryActions(issueId: string) {
     return db
       .select({
         kind: issueRecoveryActions.kind,
         ownerType: issueRecoveryActions.ownerType,
         fingerprint: issueRecoveryActions.fingerprint,
         cause: issueRecoveryActions.cause,
         evidence: issueRecoveryActions.evidence,
         nextAction: issueRecoveryActions.nextAction,
         status: issueRecoveryActions.status,
       })
       .from(issueRecoveryActions)
       .where(eq(issueRecoveryActions.sourceIssueId, issueId));
   }

   /** Approves the card's current pending stage through the PATCH decision door. */
   async function approveCurrentStage(identifier: string) {
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");

    // The Tier-1 done declaration (SUP-12693) is only enforced on closing
    // (-> done) transitions; a mid-ladder approval (-> in_review) ignores it, so
    // it is safe to always include it here.
    return request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Stage approved.\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: review stage approved and the patched path is live.\n\nkind: review\ndecision: approved",
      });
  }

  it("unresolvable delivery at the final stage is refused before the decision lands (SUP-19860)", async () => {
    // Terminal ladder (final stage pending, prior stage pre-completed): the
    // final-delivery preflight runs before the decision commits.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("DREF1", {
      preCompleted: 1,
    });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    const beforeIssue = await db.select().from(issues).where(eq(issues.id, issueId));
    const beforeDecisions = await db.select().from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId));

    mockResolveApprovalDecisionHead.mockResolvedValue({
      kind: "unresolvable",
      reason: "no-pr: no open linked PR resolvable at decision time",
    });
    mockArmMergeOnApproval.mockResolvedValue({ kind: "skipped", message: "skipped: must-not-run" });

    const res = await approveCurrentStage(identifier);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("approval_final_delivery_preflight");
    expect(await statusOf(issueId)).toBe("in_review");
    expect(await db.select().from(issues).where(eq(issues.id, issueId))).toEqual(beforeIssue);
    expect(await db.select().from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issueId))).toEqual(beforeDecisions);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toEqual([]);

    expect(mockPublishApprovalStatus).not.toHaveBeenCalled();
    expect(mockArmMergeOnApproval).toHaveBeenCalledTimes(0);
    expect(await mergeArmingComments(issueId)).toHaveLength(0);
  });

  it("publishApprovalStatus skipped:not_delivered: armMergeOnApproval is never reached; exactly one [Merge-arming] comment", async () => {
    // Terminal ladder so the SUP-15459 terminality gate passes and the hook
    // reaches the delegated publish.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("DREF2", {
      preCompleted: 1,
    });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    // The head IS resolved, but the delegated publish refuses (the card did not
    // deliver that PR) -> a skipped outcome, still a refusal for merge arming.
    mockResolveApprovalDecisionHead.mockResolvedValue({
      kind: "resolved",
      headSha: "deadbeefcafe",
      displayName: "TEA-Core/paperclip#437",
    });
    mockPublishApprovalStatus.mockResolvedValue({
      kind: "skipped",
      message:
        "status:skipped:not_delivered: TEA-Core/paperclip#437 head is not this card's delivery branch; refusing to stamp",
    });
    mockArmMergeOnApproval.mockResolvedValue({ kind: "skipped", message: "skipped: must-not-run" });

    const res = await approveCurrentStage(identifier);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");

    expect(mockArmMergeOnApproval).toHaveBeenCalledTimes(0);
    const comments = await mergeArmingComments(issueId);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("status:skipped:not_delivered:");
  });

  it("SUP-15163 terminal card: ladder completes -> publishApprovalStatus and armMergeOnApproval run exactly once, both comments posted", async () => {
    // Terminal ladder (final stage pending, prior stage pre-completed): the
    // SUP-15459 gate passes and the hook reaches the happy path exactly as
    // before — the same fixture with all stages complete arms the card.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("DREF3", {
      preCompleted: 1,
    });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    // The happy path: head resolves, the publish arms, and merge arming runs.
    mockResolveApprovalDecisionHead.mockResolvedValue({
      kind: "resolved",
      headSha: "deadbeefcafe",
      displayName: "TEA-Core/paperclip#437",
    });
    mockPublishApprovalStatus.mockResolvedValue({
      kind: "armed",
      message: "status:published: paperclip/approved status written to TEA-Core/paperclip#437 head deadbee",
      headSha: "deadbeefcafe",
    });
    mockArmMergeOnApproval.mockResolvedValue({
      kind: "armed",
      message: "armed: Auto-merge enabled for TEA-Core/paperclip#437",
    });

    const res = await approveCurrentStage(identifier);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");

    expect(mockPublishApprovalStatus).toHaveBeenCalledTimes(1);
    expect(mockArmMergeOnApproval).toHaveBeenCalledTimes(1);
    const comments = await mergeArmingComments(issueId);
    expect(comments).toHaveLength(2);
    expect(comments[0]!.body).toContain("status:published:");
    expect(comments[1]!.body).toContain("armed:");
  });

  it("SUP-20772: the decision-time arm is bound to the head the stamp was published on", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("DREF3B", { preCompleted: 1 });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    const head = "d".repeat(40);
    mockResolveApprovalDecisionHead.mockResolvedValue({ kind: "resolved", headSha: head, displayName: "TEA-Core/paperclip#437" });
    mockPublishApprovalStatus.mockResolvedValue({ kind: "armed", message: "status:published: written", headSha: head });
    mockArmMergeOnApproval.mockResolvedValue({ kind: "armed", message: "armed: Auto-merge enabled for TEA-Core/paperclip#437" });

    const res = await approveCurrentStage(identifier);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockArmMergeOnApproval).toHaveBeenCalledTimes(1);
    expect(mockArmMergeOnApproval.mock.calls[0]![5]).toEqual({ expectedHeadOid: head });
  });

  it("SUP-16088 route regression (final-stage done, fold base): the hook persists armOutcome kind=armed on the card", async () => {
    // The SUP-16050 shape driven end-to-end through the REAL route hook: a terminal
    // card on a fold base whose final review stage is approved resolves to `done`,
    // stamps, and arms. Round-1 findings 1+2 ask for the route-level assertion that
    // the persisted per-approval armOutcome is present (the service test in
    // services/merge-arming.test.ts only calls armMergeOnApproval directly, which
    // never reaches the persist block in this hook).
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("DARM1", {
      preCompleted: 1,
    });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    mockResolveApprovalDecisionHead.mockResolvedValue({
      kind: "resolved",
      headSha: "deadbeefcafe",
      displayName: "TEA-Core/paperclip#676",
    });
    mockPublishApprovalStatus.mockResolvedValue({
      kind: "armed",
      message: "status:published: paperclip/approved status written to TEA-Core/paperclip#676 head deadbee",
      headSha: "deadbeefcafe",
    });
    mockArmMergeOnApproval.mockResolvedValue({
      kind: "armed",
      message: "armed: Auto-merge enabled for TEA-Core/paperclip#676",
    });

    const res = await approveCurrentStage(identifier);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");

    expect(mockArmMergeOnApproval).toHaveBeenCalledTimes(1);
    const armOutcome = await armOutcomeOf(issueId);
    expect(armOutcome?.kind).toBe("armed");
    expect(armOutcome?.message).toContain("armed:");
    expect(typeof armOutcome?.at).toBe("string");
  });

  it("SUP-16088 route regression (armMergeOnApproval throws): a thrown arming persists armOutcome kind=errored and does not break the done transition", async () => {
    // Round-1 finding 1 (arm-outcome-misses-thrown-errors): a residual arming throw
    // (token-candidate resolution / a rejecting db.select / resolveLinkedPullRequests)
    // must still leave a durable trace on the card instead of being swallowed by the
    // outer "merge-arming hook failed" catch. The closing transition must survive.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("DARM2", {
      preCompleted: 1,
    });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    mockResolveApprovalDecisionHead.mockResolvedValue({
      kind: "resolved",
      headSha: "deadbeefcafe",
      displayName: "TEA-Core/paperclip#676",
    });
    mockPublishApprovalStatus.mockResolvedValue({
      kind: "armed",
      message: "status:published: paperclip/approved status written to TEA-Core/paperclip#676 head deadbee",
      headSha: "deadbeefcafe",
    });
    mockArmMergeOnApproval.mockRejectedValueOnce(new Error("simulated token-candidate resolution failure"));

    const res = await approveCurrentStage(identifier);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // The arming miss must not break the closing transition.
    expect(await statusOf(issueId)).toBe("done");

    const armOutcome = await armOutcomeOf(issueId);
    expect(armOutcome?.kind).toBe("errored");
    expect(armOutcome?.message).toContain("arming threw:");
    expect(typeof armOutcome?.at).toBe("string");
  });

  it("SUP-21651: failed close-time arming creates one board-owned recovery action", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("DARM3", {
      preCompleted: 1,
    });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    const headSha = "a".repeat(40);
    mockResolveApprovalDecisionHead.mockResolvedValue({
      kind: "resolved",
      headSha,
      displayName: "TEA-Core/paperclip#677",
    });
    mockPublishApprovalStatus.mockResolvedValue({ kind: "armed", message: "status:published", headSha });
    mockArmMergeOnApproval.mockResolvedValue({ kind: "failed", message: "failed: GitHub returned 502" });

    const res = await approveCurrentStage(identifier);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("done");
    const actions = await closeArmRecoveryActions(issueId);
    expect(actions).toEqual([
      expect.objectContaining({
        kind: "close_arm_failed",
        ownerType: "board",
        fingerprint: `close_arm_failed:${companyId}:${issueId}:${headSha}`,
        cause: "failed: GitHub returned 502",
        status: "active",
      }),
    ]);
  });

  it("SUP-21651: thrown close-time arming creates one idempotent board-owned recovery action", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("DARM4", {
      preCompleted: 1,
    });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    const headSha = "b".repeat(40);
    mockResolveApprovalDecisionHead.mockResolvedValue({
      kind: "resolved",
      headSha,
      displayName: "TEA-Core/paperclip#678",
    });
    mockPublishApprovalStatus.mockResolvedValue({ kind: "armed", message: "status:published", headSha });
    mockArmMergeOnApproval.mockRejectedValue(new Error("simulated arm failure"));

    const first = await approveCurrentStage(identifier);
    const second = await approveCurrentStage(identifier);

    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect(second.body.code).toBe("done_transition_already_done");
    const actions = await closeArmRecoveryActions(issueId);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toEqual(
      expect.objectContaining({
        kind: "close_arm_failed",
        ownerType: "board",
        fingerprint: `close_arm_failed:${companyId}:${issueId}:${headSha}`,
        cause: "arming threw: simulated arm failure",
        status: "active",
      }),
    );
  });

  it("SUP-21651: a new head failure supersedes the prior close_arm_failed action instead of overwriting it (service)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("DARM6", {
      preCompleted: 1,
    });
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
    const firstHeadSha = "d".repeat(40);
    mockResolveApprovalDecisionHead.mockResolvedValue({
      kind: "resolved",
      headSha: firstHeadSha,
      displayName: "TEA-Core/paperclip#679",
    });
    mockPublishApprovalStatus.mockResolvedValue({ kind: "armed", message: "status:published", headSha: firstHeadSha });
    mockArmMergeOnApproval.mockResolvedValue({ kind: "failed", message: "failed: first head 502" });

    expect((await approveCurrentStage(identifier)).status).toBe(200);
    expect(await closeArmRecoveryActions(issueId)).toEqual([
      expect.objectContaining({ status: "active", cause: "failed: first head 502" }),
    ]);

    const svc = (await import("../services/issue-recovery-actions.js")).issueRecoveryActionService(db as never);
    const secondHeadSha = "e".repeat(40);
    await svc.upsertSourceScoped({
      companyId,
      sourceIssueId: issueId,
      kind: "close_arm_failed",
      ownerType: "board",
      ownerAgentId: null,
      ownerUserId: null,
      supersedeOnIdentityChange: true,
      cause: "failed: second head 502",
      fingerprint: `close_arm_failed:${companyId}:${issueId}:${secondHeadSha}`,
      evidence: { outcomeKind: "failed", outcomeMessage: "failed: second head 502" },
      nextAction: "Inspect the merge-arming failure.",
      wakePolicy: null,
      maxAttempts: 5,
    });
    await svc.upsertSourceScoped({
      companyId,
      sourceIssueId: issueId,
      kind: "close_arm_failed",
      ownerType: "board",
      ownerAgentId: null,
      ownerUserId: null,
      supersedeOnIdentityChange: true,
      cause: "failed: second head 502",
      fingerprint: `close_arm_failed:${companyId}:${issueId}:${secondHeadSha}`,
      evidence: { outcomeKind: "failed", outcomeMessage: "failed: second head 502" },
      nextAction: "Inspect the merge-arming failure.",
      wakePolicy: null,
      maxAttempts: 5,
    });

    const all = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(all.filter((row) => row.kind === "close_arm_failed" && row.status === "active")).toEqual([
      expect.objectContaining({
        fingerprint: `close_arm_failed:${companyId}:${issueId}:${secondHeadSha}`,
        cause: "failed: second head 502",
      }),
    ]);
    expect(all.filter((row) => row.kind === "close_arm_failed" && row.status === "cancelled")).toEqual([
      expect.objectContaining({
        cause: "failed: first head 502",
        outcome: "cancelled",
        resolutionNote: expect.stringContaining("different identity superseded"),
      }),
    ]);
  });

  // Note: a second route-level re-approval on an already-done card does not
  // re-enter the closing-transition hook with a new head identity (verified by
  // the idempotency test above), so the route-to-supersede chain is covered by
  // the service test above, which exercises the same input the route passes.

  it("SUP-15163 mid-ladder card: approving stage 1 of 2 refuses -> no stamp, no arm, exactly one non-terminal-ladder comment, card stays in_review", async () => {
    // The exact SUP-15163 shape that the bug allowed through: a two-stage card
    // whose first stage is approved but whose second stage is still pending.
    // The terminality gate must refuse before any GitHub write.
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("DREF4");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    mockResolveApprovalDecisionHead.mockResolvedValue({
      kind: "resolved",
      headSha: "deadbeefcafe",
      displayName: "TEA-Core/paperclip#437",
    });
    mockPublishApprovalStatus.mockResolvedValue({
      kind: "skipped",
      message: "status:skipped: must-not-run",
    });
    mockArmMergeOnApproval.mockResolvedValue({ kind: "skipped", message: "skipped: must-not-run" });

    const res = await approveCurrentStage(identifier);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("in_review");

    expect(mockPublishApprovalStatus).toHaveBeenCalledTimes(0);
    expect(mockArmMergeOnApproval).toHaveBeenCalledTimes(0);
    const comments = await mergeArmingComments(issueId);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("status:skipped:non-terminal-ladder:");
  });

  it("stage-integrity refusal at the route (ADR-092 D4): guard-b finding suppresses merge arming, status transition is untouched", async () => {
    const companyId = randomUUID();
    const reviewerAgentId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const firstStageId = randomUUID();
    const secondStageId = randomUUID();
    const identifier = "DINT1-1";
    const branchName = `${identifier}-test-branch`;
    const repoUrl = "https://github.com/TEA-Core/paperclip";
    const defaultRef = "fold/tea-patches-v2026.722.0";
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "DINT1",
      requireBoardApprovalForNewAgents: false,
      mergeArmingEnabled: true,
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
    await db.insert(agents).values({
      id: reviewerAgentId,
      companyId,
      name: "Reviewer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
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

    // ADR-092 D3: no declared return assignee in the policy, no stored
    // returnAssignee in the state. The assignee IS the participant and will
    // decide their own stage — the D3 coverage gap.
    const stages = [
      {
        id: firstStageId,
        type: "review" as const,
        approvalsNeeded: 1 as const,
        participants: [{ type: "agent" as const, agentId: reviewerAgentId, userId: null }],
      },
      {
        id: secondStageId,
        type: "approval" as const,
        approvalsNeeded: 1 as const,
        participants: [{ type: "user" as const, agentId: null, userId: "cloud-user-1" }],
      },
    ];

    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier,
      issueNumber: 1,
      title: "Stage-integrity refusal must suppress merge arming at the route",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: reviewerAgentId,
      createdByUserId: "cloud-user-1",
      executionWorkspaceId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages,
      },
      executionState: {
        status: "pending",
        currentStageId: firstStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
        returnAssignee: null,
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
    await db.insert(issueWorkProducts).values({
      companyId, issueId, type: "pull_request", provider: "github",
      externalId: "TEA-Core/paperclip#404", title: "PR #404 TEA-Core/paperclip",
      url: "https://github.com/TEA-Core/paperclip/pull/404", status: "merged",
      reviewState: "none", isPrimary: true, healthStatus: "unknown",
      metadata: { prNumber: 404, repository: "TEA-Core/paperclip", mergedAt: "2026-08-29T00:11:06Z", mergeCommitSha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" },
    });

    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: reviewerAgentId,
      status: "running",
      contextSnapshot: { issueId },
    });
    currentActor = { type: "agent", agentId: reviewerAgentId, companyId, source: "agent_key", runId };

    mockResolveApprovalDecisionHead.mockResolvedValue({
      kind: "resolved",
      headSha: "deadbeefcafe",
      displayName: "TEA-Core/paperclip#999",
    });
    mockPublishApprovalStatus.mockResolvedValue({
      kind: "armed",
      message: "status:published: would-arm-if-reached",
      headSha: "deadbeefcafe",
    });
    mockArmMergeOnApproval.mockResolvedValue({ kind: "armed", message: "armed: must-not-run" });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Stage 1 approved.\n\nkind: review\ndecision: approved" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statusOf(issueId)).toBe("in_review");

    expect(mockArmMergeOnApproval).toHaveBeenCalledTimes(0);
    expect(mockPublishApprovalStatus).toHaveBeenCalledTimes(0);
    const comments = await mergeArmingComments(issueId);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("status:skipped:stage_integrity:");
    expect(comments[0]!.body).toContain("guard-b:decision-by-return-assignee");
  });

  it("fail-closed Path A: an evaluateStageIntegrity throw refuses to stamp/arm without touching the transition (adr-092-d4-enforcement-fails-open)", async () => {
    const { companyId, reviewerAgentId, issueId, identifier } = await seedIssueAwaitingReview("DINT3");
    currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

    // Seed the head/publisher/arming to ARM, so a fall-through past the guard
    // would be detectable (publish + arm called, published/armed comment posted).
    mockResolveApprovalDecisionHead.mockResolvedValue({
      kind: "resolved",
      headSha: "deadbeefcafe",
      displayName: "TEA-Core/paperclip#467",
    });
    mockPublishApprovalStatus.mockResolvedValue({
      kind: "armed",
      message: "status:published: would-stamp-if-reached",
      headSha: "deadbeefcafe",
    });
    mockArmMergeOnApproval.mockResolvedValue({ kind: "armed", message: "armed: must-not-run" });

    // Path A: the guard itself throws before it can positively verify the
    // decision (e.g. a transient DB error). Fail-closed: refuse to stamp/arm
    // instead of falling through to publish/arm.
    mockEvaluateStageIntegrity.mockImplementationOnce(
      async () => Promise.reject(new Error("simulated transient DB error in stage-integrity check")),
    );

    const res = await approveCurrentStage(identifier);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    // D5: never refuse to close — approving stage 1 still resolves to in_review.
    expect(await statusOf(issueId)).toBe("in_review");

    // The guard threw, so the hook must not have reached stamp/arm.
    expect(mockPublishApprovalStatus).toHaveBeenCalledTimes(0);
    expect(mockArmMergeOnApproval).toHaveBeenCalledTimes(0);
    const comments = await mergeArmingComments(issueId);
    expect(
      comments.filter((c) => c.body.includes("status:published:") || c.body.includes("armed:")),
    ).toHaveLength(0);
  });
});
