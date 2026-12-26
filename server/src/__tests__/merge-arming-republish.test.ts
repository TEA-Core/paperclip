import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  createRequestScopedDb,
  ensurePostgresDatabase,
  executionWorkspaces,
  externalObjectMentions,
  externalObjects,
  heartbeatRuns,
  issueChildCarrierAttributions,
  issueDeliveryReceiptLinks,
  issueDeliveryReceipts,
  issueExecutionDecisions,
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
import { clearAutoMergeDisarmRecord, publishHeadBoundRelease, recordPendingAutoMergeDisarm, releaseLockKey } from "../services/merge-arming.js";
import { releaseRequestClock } from "../middleware/release-request-clock.js";
import { RELEASE_AUTH_SCOPE_LIMIT, releaseScopedActor } from "../middleware/release-scoped-actor.js";
import { actorMiddleware } from "../middleware/auth.js";
import { boardAuthService } from "../services/board-auth.js";
import { instanceSettingsService } from "../services/instance-settings.js";

const mockResolveSecretValue = vi.hoisted(() => vi.fn());
const mockGetByName = vi.hoisted(() => vi.fn());
const mockGhFetch = vi.hoisted(() => vi.fn());
const mockResolveControlPlaneToken = vi.hoisted(() => vi.fn());

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({
    getByName: mockGetByName,
    resolveSecretValue: mockResolveSecretValue,
  }),
}));

vi.mock("../services/github-credential.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/github-credential.js")>()),
  resolveControlPlaneGitHubToken: mockResolveControlPlaneToken,
}));

vi.mock("../services/github-fetch.js", () => ({
  ghFetch: mockGhFetch,
  gitHubApiBase: (hostname: string) =>
    hostname === "github.com" || hostname === "www.github.com"
      ? "https://api.github.com"
      : `https://${hostname}/api/v3`,
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping merge-arming republish route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

/**
 * SUP-14748: POST /issues/:id/merge-arming/republish — an operator-invocable
 * first-publish re-arm for a card whose `paperclip/approved` stamp was skipped.
 *
 * The first publish can skip for reasons only a human understands (a hand-merged
 * PR, a closed PR, a coordinating card that merely cited a PR, a head that moved
 * between approval and publish). This mechanical first-publish recovery
 * re-runs publishApprovalStatus verbatim — pinned to the decision-time head,
 * delivery-identity enforced — instead of a human hand-writing the status, which
 * would manufacture a fake approval. Board owner/admin only; an agent caller is
 * refused before any GitHub read or write.
 */

const GITHUB_TOKEN = "ghp_test_token_value";
const CONTROL_PLANE_TOKEN = "ghs_control_plane_app_token";
const HEAD_SHA = "cc64bd51f6f9de495f82dad7e34a056e61209312";
const OTHER_HEAD_SHA = "def456abc789012345678901234567890abc1234";
const DELIVERY_BRANCH = "SUP-14748-delivery";
const FOREIGN_BRANCH = "SUP-99999-other-card-branch";
const REPO_URL = "https://github.com/TEA-Core/paperclip";
const OWNER = "TEA-Core";
const REPO = "paperclip";
const PR_NUMBER = 42;
// issue_execution_decisions.stage_id is a uuid column, so the stage id must be a
// valid UUID (it is also the JSONB key shared with executionPolicy.stages and
// executionState.completedStageIds).
const STAGE_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "cloud-user-1";

function createMockResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as unknown as Response;
}

/** SUP-24233: receipt recovery reads the delivery-branch head again under the issue row lock; it answers the approved head. */
function branchHeadResponse(): Response {
  return createMockResponse({ object: { sha: HEAD_SHA } });
}

describeEmbeddedPostgres("POST /issues/:id/merge-arming/republish (SUP-14748)", () => {
  let db: Db;
  let app: express.Express;
  let currentActor: Express.Request["actor"];
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let previousSchedulingSuppression: string | undefined;

  beforeAll(async () => {
    previousSchedulingSuppression = process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = "true";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-merge-arming-republish-");
    db = createDb(tempDb.connectionString);
    app = createApp();
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
    if (previousSchedulingSuppression === undefined) {
      delete process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    } else {
      process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = previousSchedulingSuppression;
    }
  });

  beforeEach(async () => {
    mockGhFetch.mockReset();
    mockGetByName.mockReset();
    mockResolveSecretValue.mockReset();
    mockResolveControlPlaneToken.mockReset();
    mockResolveControlPlaneToken.mockResolvedValue({ token: CONTROL_PLANE_TOKEN, scope: "app_installation", secretName: "GITHUB_APP_PRIVATE_KEY" });
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue(GITHUB_TOKEN);

    await db.delete(issueDeliveryReceiptLinks);
    await db.delete(issueDeliveryReceipts);
    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issueExecutionDecisions);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(activityLog);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(boardApiKeys);
    await db.delete(authUsers);
    await db.delete(companies);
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
      userId: USER_ID,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
    } as unknown as Express.Request["actor"];
  }

  async function rejectActivityLogInserts() {
    await db.execute(sql.raw(
      "alter table activity_log add constraint merge_arming_republish_force_audit_failure check (false) not valid",
    ));
  }

  async function allowActivityLogInserts() {
    await db.execute(sql.raw(
      "alter table activity_log drop constraint if exists merge_arming_republish_force_audit_failure",
    ));
  }

  async function rejectRecoveredExternalObjectUpserts() {
    await db.execute(sql.raw(
      "alter table external_objects add constraint merge_arming_republish_force_external_object_failure check (false) not valid",
    ));
  }

  async function allowRecoveredExternalObjectUpserts() {
    await db.execute(sql.raw(
      "alter table external_objects drop constraint if exists merge_arming_republish_force_external_object_failure",
    ));
  }

  function agentActor(companyId: string, agentId: string): Express.Request["actor"] {
    return {
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId: randomUUID(),
    } as unknown as Express.Request["actor"];
  }

  interface SeedOptions {
    membershipRole?: string;
    lastDecisionOutcome?: string | null;
    skippedStageIds?: string[];
    completedStageIds?: string[];
    seedDecision?: boolean;
    /**
     * ADR-092: cast the approving decision row from the resolved return assignee
     * (the guard-b illegal shape) instead of the default reviewer. With the seed's
     * declared `returnAssigneeAgentId`, this makes the return assignee decide its
     * own completed stage — the shape guard-b refuses.
     */
    returnAssigneeDecides?: boolean;
    /** Omit returnAssigneeAgentId from the execution policy (unresolvable guard-b path). */
    noReturnAssignee?: boolean;
    /** Seed a linked PR external object + mention. */
    pr?: { owner: string; repo: string; number: number; headRefName: string | null } | null;
    deliveryBranch?: string | null;
    deliveryRepoUrl?: string | null;
    /**
     * SUP-14783: make the execution-workspace row a real `shared_workspace`
     * row OWNED BY A DIFFERENT issue (a parent card is seeded to own it), which
     * is the shape every card in a shared-workspace project carries.
     */
    sharedWorkspaceOwnedByParent?: boolean;
    /** Pre-seed executionState.approvalStatus.publishedHeadSha (idempotent path). */
    prePublishedHeadSha?: string | null;
    deliveryReceipt?: boolean;
    certifiedDelivery?: boolean;

    /**
     * SUP-15459: append extra stages to the execution policy that are NOT in
     * completedStageIds — the mid-ladder shape (the ladder is still running, the
     * card merely has one approved stage behind it).
     */
    pendingStageIds?: string[];
  }

  async function seedIssue(opts: SeedOptions = {}) {
    const companyId = randomUUID();
    const reviewerAgentId = randomUUID();
    const returnAssigneeAgentId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const identifier = "SUP-14748-1";
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Republish Co",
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
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "TEA-Core/paperclip",
      status: "in_progress",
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
    // ADR-092: the card carries a declared return assignee distinct from the
    // reviewer/assignee that casts the approving decision, so the seed is a
    // guard-b-legal card by default and the happy-path tests reach their intended
    // head-resolution / publish behaviors instead of tripping the D3 fallback.
    await db.insert(agents).values({
      id: returnAssigneeAgentId,
      companyId,
      name: "Return Assignee",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const deliveryBranch = opts.deliveryBranch === undefined ? DELIVERY_BRANCH : opts.deliveryBranch;
    const deliveryRepoUrl =
      opts.deliveryRepoUrl === undefined ? REPO_URL : opts.deliveryRepoUrl;
    // SUP-14783: the owning parent card must exist before the shared workspace
    // row can point at it (execution_workspaces.source_issue_id is a real FK).
    let parentOwnerIssueId: string | null = null;
    if (opts.sharedWorkspaceOwnedByParent) {
      parentOwnerIssueId = randomUUID();
      await db.insert(issues).values({
        id: parentOwnerIssueId,
        companyId,
        projectId,
        title: "Parent card owning the shared workspace",
        status: "in_progress",
        identifier: "SUP-14668",
      });
    }
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      ...(parentOwnerIssueId
        ? { mode: "shared_workspace", sourceIssueId: parentOwnerIssueId }
        : { mode: "isolated" }),
      strategyType: "git_worktree",
      name: "card-workspace",
      status: "active",
      branchName: deliveryBranch,
      repoUrl: deliveryRepoUrl,
      createdAt: now,
      updatedAt: now,
    });

    const executionState: Record<string, unknown> = {
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      completedStageIds: opts.completedStageIds ?? [STAGE_ID],
      skippedStageIds: opts.skippedStageIds ?? [],
      lastDecisionId: opts.certifiedDelivery ? "decision-42" : null,
      lastDecisionOutcome:
        opts.lastDecisionOutcome === undefined ? "approved" : opts.lastDecisionOutcome,
      monitor: null,
      changesRequestedCount: 0,
    };
    if (opts.prePublishedHeadSha) {
      executionState.approvalStatus = {
        publishedHeadSha: opts.prePublishedHeadSha,
        publishedAt: now.toISOString(),
      };
    }
    if (opts.certifiedDelivery && opts.pr) {
      executionState.approvalStatus = {
        finalDelivery: {
          owner: opts.pr.owner, repo: opts.pr.repo, number: opts.pr.number,
          headSha: HEAD_SHA, displayName: `${opts.pr.owner}/${opts.pr.repo}#${opts.pr.number}`,
          decisionId: "decision-42",
        },
      };
    }

    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier,
      issueNumber: 1,
      title: "Republish target card",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: reviewerAgentId,
      createdByUserId: USER_ID,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId,
      // ADR-091 D1 (SUP-15909): the shared-workspace owner is the card's genuine
      // ADR-083 carrier ancestor, so wire it as the card's parent.
      ...(parentOwnerIssueId ? { parentId: parentOwnerIssueId } : {}),
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        // ADR-092 D3: declare a return assignee distinct from the assignee/decision
        // actor so the resolved gated principal does not collide with the reviewer
        // that cast the approval (keeps the happy-path card guard-b-legal).
        ...(opts.noReturnAssignee ? {} : { returnAssigneeAgentId }),
        stages: [
          { id: STAGE_ID, type: "approval", approvalsNeeded: 1 },
          ...(opts.pendingStageIds ?? []).map((id) => ({
            id,
            type: "review",
            approvalsNeeded: 1,
          })),
        ],
      },
      executionState,
    });

    if (opts.seedDecision !== false) {
      // One decision row per COMPLETED stage: guard-b:stage-without-decision
      // refuses any completed stage that has none, so a multi-stage terminal
      // fixture has to carry a real verdict for every stage it claims completed.
      const completedForDecisions = (executionState.completedStageIds as string[]) ?? [STAGE_ID];
      const decisionRows = await db.insert(issueExecutionDecisions).values(
        completedForDecisions.map((stageId) => ({
          companyId,
          issueId,
          stageId,
          stageType: stageId === STAGE_ID ? "approval" : "review",
          actorAgentId: opts.returnAssigneeDecides ? returnAssigneeAgentId : reviewerAgentId,
          actorUserId: null,
          outcome: "approved",
          body: "Approved",
          // SUP-24233: approved on the head a receipt recovery names.
          deliveredHeadSha: HEAD_SHA,
          createdAt: now,
          updatedAt: now,
        })),
      ).returning({ id: issueExecutionDecisions.id });
      if (opts.certifiedDelivery && opts.pr && decisionRows[0]) {
        // The certificate names a real decision of this card, as a certified card's does.
        const state = executionState as { approvalStatus: { finalDelivery: Record<string, unknown> } };
        state.approvalStatus.finalDelivery.decisionId = decisionRows[0].id;
        await db.update(issues).set({ executionState: { ...executionState, lastDecisionId: decisionRows[0].id } }).where(eq(issues.id, issueId));
      }
    }

    if (opts.pr) {
      const obj = {
        companyId,
        providerKey: "github",
        objectType: "pull_request" as const,
        externalId: `${opts.pr.owner}/${opts.pr.repo}#pull/${opts.pr.number}`,
        data: {
          state: "open",
          draft: false,
          node_id: "PR_node_id_12345",
          ...(opts.pr.headRefName !== null ? { headRef: opts.pr.headRefName } : {}),
        },
      };
      const [externalObj] = await db.insert(externalObjects).values(obj).returning();
      const mention: typeof externalObjectMentions.$inferInsert = {
        companyId,
        sourceIssueId: issueId,
        sourceKind: "comment",
        objectId: externalObj!.id,
        objectType: "pull_request",
        providerKey: "github",
      };
      await db.insert(externalObjectMentions).values(mention);
      if (opts.deliveryReceipt) {
        const receiptId = randomUUID();
        await db.insert(issueDeliveryReceipts).values({
          id: receiptId,
          companyId,
          sourceIssueId: issueId,
          provider: "github",
          owner: opts.pr.owner.toLowerCase(),
          repo: opts.pr.repo.toLowerCase(),
          pullRequestNumber: opts.pr.number,
          headSha: HEAD_SHA,
          branchName: opts.pr.headRefName ?? DELIVERY_BRANCH,
          sourceDeliveryRecord: { fixture: true },
          recoveryReason: "authorized test publication",
          authorizedByActorType: "user",
          authorizedByActorId: USER_ID,
          idempotencyKey: `fixture-${issueId}-${HEAD_SHA}`,
          state: "ready",
        });
        await db.insert(issueDeliveryReceiptLinks).values({
          companyId,
          receiptId,
          sourceIssueId: issueId,
          externalObjectId: externalObj!.id,
          provider: "github",
          owner: opts.pr.owner.toLowerCase(),
          repo: opts.pr.repo.toLowerCase(),
          pullRequestNumber: opts.pr.number,
          headSha: HEAD_SHA,
        });
      }
    }

    return { companyId, issueId, identifier, reviewerAgentId };
  }

  const REVIEWED_HEAD = "a".repeat(40);
  const REVIEW_HEAD = "b".repeat(40);
  const REVIEW_BASE = "d".repeat(40);

  async function seedHeadReview() {
    const fixture = await seedIssue({
      prePublishedHeadSha: REVIEWED_HEAD,
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
    });
    const [issue] = await db.select().from(issues).where(eq(issues.id, fixture.issueId));
    await db.update(issues).set({
      status: "done",
      executionState: {
        ...issue!.executionState,
        lastDecisionId: "decision-42",
        approvalStatus: {
          publishedHeadSha: REVIEWED_HEAD, publishedAt: new Date().toISOString(),
          finalDelivery: {
            owner: OWNER, repo: REPO, number: PR_NUMBER, headSha: REVIEWED_HEAD,
            displayName: `${OWNER}/${REPO}#${PR_NUMBER}`, decisionId: "decision-42",
          },
        },
        delivery: {
          branch: DELIVERY_BRANCH, headSha: REVIEWED_HEAD,
          repo: { owner: OWNER, repo: REPO }, prNumber: PR_NUMBER,
          prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
          sourceIssueId: fixture.issueId,
        },
      },
    }).where(eq(issues.id, fixture.issueId));
    return fixture;
  }

  async function seedHeadReviewReceipt(companyId: string, issueId: string, headSha: string) {
    const [mention] = await db.select().from(externalObjectMentions).where(eq(externalObjectMentions.sourceIssueId, issueId));
    const receiptId = randomUUID();
    await db.insert(issueDeliveryReceipts).values({
      id: receiptId, companyId, sourceIssueId: issueId, provider: "github",
      owner: OWNER.toLowerCase(), repo: REPO.toLowerCase(), pullRequestNumber: PR_NUMBER, headSha,
      branchName: DELIVERY_BRANCH, sourceDeliveryRecord: { fixture: true },
      recoveryReason: "authorized test publication", authorizedByActorType: "user", authorizedByActorId: USER_ID,
      idempotencyKey: `fixture-${issueId}-${headSha}`, state: "ready",
    });
    await db.insert(issueDeliveryReceiptLinks).values({
      companyId, receiptId, sourceIssueId: issueId, externalObjectId: mention!.objectId!, provider: "github",
      owner: OWNER.toLowerCase(), repo: REPO.toLowerCase(), pullRequestNumber: PR_NUMBER, headSha,
    });
  }

  function installHeadReviewTransport(options: { moveAtPublish?: boolean; branch?: string } = {}) {
    let reads = 0;
    mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
        reads++;
        return createMockResponse({
          state: "open", merged: false, draft: false,
          html_url: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
          head: { sha: options.moveAtPublish && reads > 1 ? "c".repeat(40) : REVIEW_HEAD, ref: options.branch ?? DELIVERY_BRANCH },
          base: { sha: REVIEW_BASE },
        });
      }
      if (url.includes("/compare/")) {
        return createMockResponse({ files: [{
          filename: "config.txt", status: "modified",
          sha: url.endsWith(REVIEWED_HEAD) ? "reviewed-blob" : "revised-blob",
          additions: 1, deletions: 1,
          patch: `@@ -1 +1 @@\n-original\n+${url.endsWith(REVIEWED_HEAD) ? "reviewed" : "revised"}`,
        }] });
      }
      if (url.includes("/git/commits/")) {
        const sha = url.split("/").at(-1)!;
        return createMockResponse({ sha, tree: { sha: `tree-${sha}` } });
      }
      if (url.endsWith(`/statuses/${REVIEW_HEAD}`) && init?.method === "POST") return createMockResponse({ id: 991 });
      throw new Error(`Unexpected head-review request: ${url}`);
    });
  }

  it("approves exactly the board-reviewed new head without reopening a completed ladder (SUP-20624, SUP-20667)", async () => {
    const { companyId, issueId } = await seedHeadReview();
    currentActor = boardActor(companyId);
    installHeadReviewTransport();
    const [before] = await db.select().from(issues).where(eq(issues.id, issueId));
    const decisionsBefore = await db.select().from(issueExecutionDecisions);

    const preview = await request(app).get(`/api/issues/${issueId}/merge-arming/head-review`);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      approvedHeadSha: REVIEWED_HEAD, headSha: REVIEW_HEAD,
      delta: { equivalence: null, files: [{ filename: "config.txt", approved: { sha: "reviewed-blob" }, live: { sha: "revised-blob" } }] },
    });
    expect(mockGhFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);

    const response = await request(app).post(`/api/issues/${issueId}/merge-arming/approve-head`).send({
      approvedHeadSha: preview.body.approvedHeadSha, headSha: preview.body.headSha,
      reason: "Reviewed the post-ladder config correction",
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ outcome: "armed", headSha: REVIEW_HEAD });
    const writes = mockGhFetch.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(writes.map(([url]) => url)).toEqual([`https://api.github.com/repos/${OWNER}/${REPO}/statuses/${REVIEW_HEAD}`]);
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after!.status).toBe("done");
    expect(after!.executionPolicy).toEqual(before!.executionPolicy);
    const { approvalStatus: beforeApproval, ...beforeLadder } = before!.executionState!;
    const { approvalStatus: afterApproval, ...afterLadder } = after!.executionState!;
    expect(afterLadder).toEqual(beforeLadder);
    expect(afterApproval).toMatchObject({ publishedHeadSha: REVIEW_HEAD, approvedHeadSha: REVIEW_HEAD });
    expect(await db.select().from(issueExecutionDecisions)).toEqual(decisionsBefore);
    const events = await db.select().from(activityLog);
    expect(events.find((event) => event.action === "issue.approval_head_decision")).toMatchObject({
      actorType: "user",
      actorId: USER_ID,
      details: { headSha: REVIEW_HEAD, approvedHeadSha: REVIEWED_HEAD, reason: "Reviewed the post-ladder config correction" },
    });
  });

  it("reviews a new head from a certified but never-published approval (SUP-20624)", async () => {
    const { companyId, issueId } = await seedHeadReview();
    currentActor = boardActor(companyId);
    await db.execute(sql`update ${issues} set execution_state = jsonb_set(execution_state, '{approvalStatus}',
      execution_state -> 'approvalStatus' || ${JSON.stringify({ approvedHeadSha: REVIEWED_HEAD, publishedHeadSha: null })}::jsonb) where id = ${issueId}`);
    installHeadReviewTransport();
    const response = await request(app).post(`/api/issues/${issueId}/merge-arming/approve-head`).send({
      approvedHeadSha: REVIEWED_HEAD, headSha: REVIEW_HEAD, reason: "Reviewed the newly delivered head",
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ outcome: "armed", headSha: REVIEW_HEAD });
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after!.executionState!.approvalStatus).toMatchObject({ publishedHeadSha: REVIEW_HEAD });
  });

  it("approves an unbound delivery without authorizing another cited repository (SUP-20624)", async () => {
    const { companyId, issueId } = await seedHeadReview();
    currentActor = boardActor(companyId);
    await db.execute(sql`update ${issues} set execution_state = jsonb_set(execution_state, '{delivery}',
      (execution_state -> 'delivery') - 'prNumber' - 'prUrl' - 'sourceIssueId') where id = ${issueId}`);
    const [citation] = await db.insert(externalObjects).values({
      companyId, providerKey: "github", objectType: "pull_request",
      externalId: "TEA-Core/another-repo#pull/99",
      data: { state: "open", draft: false, headRef: "SUP-99999-other-card-branch" },
    }).returning();
    await db.insert(externalObjectMentions).values({
      companyId, sourceIssueId: issueId, sourceKind: "comment", objectId: citation!.id,
      objectType: "pull_request", providerKey: "github",
    });
    installHeadReviewTransport();
    const response = await request(app).post(`/api/issues/${issueId}/merge-arming/approve-head`).send({
      approvedHeadSha: REVIEWED_HEAD, headSha: REVIEW_HEAD, reason: "Reviewed this card's delivery only",
    });
    expect(response.status).toBe(200);
    expect(mockGhFetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => url))
      .toEqual([`https://api.github.com/repos/${OWNER}/${REPO}/statuses/${REVIEW_HEAD}`]);
  });

  async function makeHeadReviewUncertified(issueId: string) {
    await db.execute(sql`update ${issues} set execution_state = jsonb_set(execution_state, '{approvalStatus}',
      (execution_state -> 'approvalStatus') - 'finalDelivery') where id = ${issueId}`);
  }

  it.each([
    { receipt: "none", reason: "delivery-receipt-missing" },
    { receipt: "prior-head", reason: "delivery-receipt-head_mismatch" },
  ])("refuses head approval of an uncertified card with $receipt receipt without a status write (SUP-20624)", async ({ receipt, reason }) => {
    const { companyId, issueId } = await seedHeadReview();
    currentActor = boardActor(companyId);
    await makeHeadReviewUncertified(issueId);
    if (receipt === "prior-head") await seedHeadReviewReceipt(companyId, issueId, REVIEWED_HEAD);
    installHeadReviewTransport();
    const response = await request(app).post(`/api/issues/${issueId}/merge-arming/approve-head`).send({
      approvedHeadSha: REVIEWED_HEAD, headSha: REVIEW_HEAD, reason: "Reviewed delta",
    });
    expect(response.status).toBe(409);
    expect(JSON.stringify(response.body)).toContain(reason);
    expect(mockGhFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after!.executionState!.approvalStatus).toMatchObject({ publishedHeadSha: REVIEWED_HEAD });
  });

  it("refuses head approval when the certified final delivery names a different PR (SUP-20624)", async () => {
    const { companyId, issueId } = await seedHeadReview();
    currentActor = boardActor(companyId);
    await db.execute(sql`update ${issues} set execution_state = jsonb_set(execution_state,
      '{approvalStatus,finalDelivery,number}', ${PR_NUMBER + 1}::int::text::jsonb) where id = ${issueId}`);
    installHeadReviewTransport();
    const response = await request(app).post(`/api/issues/${issueId}/merge-arming/approve-head`).send({
      approvedHeadSha: REVIEWED_HEAD, headSha: REVIEW_HEAD, reason: "Reviewed delta",
    });
    expect(response.status).toBe(409);
    expect(mockGhFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after!.executionState!.approvalStatus).toMatchObject({ publishedHeadSha: REVIEWED_HEAD });
  });

  it("does not hold the issue row lock while the head-review preview reads GitHub (SUP-20624)", async () => {
    const { companyId, issueId } = await seedHeadReview();
    currentActor = boardActor(companyId);
    installHeadReviewTransport();
    const transport = mockGhFetch.getMockImplementation()!;
    let entered!: () => void;
    const providerEntered = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const providerHeld = new Promise<void>((resolve) => { release = resolve; });
    mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      entered();
      await providerHeld;
      return transport(url, init);
    });
    const preview = request(app).get(`/api/issues/${issueId}/merge-arming/head-review`).then((res) => res);
    try {
      await providerEntered;
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '3s'`);
        await tx.update(issues).set({ title: "Concurrent writer" }).where(eq(issues.id, issueId));
      });
    } finally {
      release();
    }
    const response = await preview;
    expect(response.status).toBe(200);
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after!.title).toBe("Concurrent writer");
  });

  it("approves an uncertified card head with a board receipt for exactly that head (SUP-20624)", async () => {
    const { companyId, issueId } = await seedHeadReview();
    currentActor = boardActor(companyId);
    await makeHeadReviewUncertified(issueId);
    await seedHeadReviewReceipt(companyId, issueId, REVIEW_HEAD);
    installHeadReviewTransport();
    const response = await request(app).post(`/api/issues/${issueId}/merge-arming/approve-head`).send({
      approvedHeadSha: REVIEWED_HEAD, headSha: REVIEW_HEAD, reason: "Reviewed delta",
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ outcome: "armed", headSha: REVIEW_HEAD });
    expect(mockGhFetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => url))
      .toEqual([`https://api.github.com/repos/${OWNER}/${REPO}/statuses/${REVIEW_HEAD}`]);
  });

  it.each(["unrelated-agent", "author", "cross-company", "board-member", "original-reviewer", "original-user-reviewer"])("refuses %s head approval before GitHub access (SUP-20624, SUP-20667)", async (principal) => {
    const { companyId, issueId, reviewerAgentId } = await seedHeadReview();
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const returnAssignee = issue!.executionPolicy!.returnAssigneeAgentId as string;
    const boardMember = principal === "board-member" || principal === "original-user-reviewer";
    currentActor = boardMember
      ? boardActor(companyId)
      : agentActor(principal === "cross-company" ? randomUUID() : companyId,
        principal === "author" ? returnAssignee : principal === "original-reviewer" ? reviewerAgentId : randomUUID());
    if (boardMember) {
      await db.update(companyMemberships).set({ membershipRole: "member" }).where(eq(companyMemberships.companyId, companyId));
    }
    if (principal === "original-user-reviewer") {
      await db.update(issueExecutionDecisions).set({ actorAgentId: null, actorUserId: USER_ID }).where(eq(issueExecutionDecisions.issueId, issueId));
    }
    const response = await request(app).post(`/api/issues/${issueId}/merge-arming/approve-head`).send({
      approvedHeadSha: REVIEWED_HEAD, headSha: REVIEW_HEAD, reason: "Not an authorized board actor",
    });
    expect(response.status).toBe(403);
    expect(mockGhFetch).not.toHaveBeenCalled();
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after!.executionState).toEqual(issue!.executionState);
  });

  it.each(["not-done", "incomplete-ladder", "stale-anchor", "stale-head", "moved-at-publish", "foreign-branch"])("refuses unsafe %s head approval without a status write (SUP-20624)", async (scenario) => {
    const { companyId, issueId } = await seedHeadReview();
    currentActor = boardActor(companyId);
    if (scenario === "not-done") await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));
    if (scenario === "incomplete-ladder") await db.execute(sql`update ${issues} set execution_state = jsonb_set(execution_state, '{completedStageIds}', '[]'::jsonb) where id = ${issueId}`);
    installHeadReviewTransport({ moveAtPublish: scenario === "moved-at-publish", branch: scenario === "foreign-branch" ? FOREIGN_BRANCH : undefined });
    const response = await request(app).post(`/api/issues/${issueId}/merge-arming/approve-head`).send({
      approvedHeadSha: scenario === "stale-anchor" ? "e".repeat(40) : REVIEWED_HEAD,
      headSha: scenario === "stale-head" ? "c".repeat(40) : REVIEW_HEAD,
      reason: "Reviewed delta",
    });
    expect(response.status).toBe(409);
    expect(mockGhFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(after!.executionState!.approvalStatus).toMatchObject({ publishedHeadSha: REVIEWED_HEAD });
  });

  it("does not stamp a new head if its approval decision cannot be audited (SUP-20624)", async () => {
    const { companyId, issueId } = await seedHeadReview();
    currentActor = boardActor(companyId);
    installHeadReviewTransport();
    await rejectActivityLogInserts();
    try {
      const response = await request(app).post(`/api/issues/${issueId}/merge-arming/approve-head`).send({
        approvedHeadSha: REVIEWED_HEAD, headSha: REVIEW_HEAD, reason: "Reviewed delta",
      });
      expect(response.status).toBe(500);
      expect(mockGhFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
    } finally {
      await allowActivityLogInserts();
    }
  });

  it("keeps the head-review audit if storing the published head fails after the external write (SUP-20624)", async () => {
    const { companyId, issueId } = await seedHeadReview();
    currentActor = boardActor(companyId);
    installHeadReviewTransport();
    await db.execute(sql`alter table ${issues} add constraint head_review_force_publish_record_failure
      check (execution_state #>> '{approvalStatus,publishedHeadSha}' <> repeat('b', 40)) not valid`);
    try {
      const response = await request(app).post(`/api/issues/${issueId}/merge-arming/approve-head`).send({
        approvedHeadSha: REVIEWED_HEAD, headSha: REVIEW_HEAD, reason: "Reviewed exact delta before publication",
      });
      expect(response.status).toBe(500);
      expect(mockGhFetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => url))
        .toEqual([`https://api.github.com/repos/${OWNER}/${REPO}/statuses/${REVIEW_HEAD}`]);
      const events = await db.select().from(activityLog);
      expect(events.find((event) => event.action === "issue.approval_head_decision")).toMatchObject({
        actorType: "user", actorId: USER_ID,
        details: { headSha: REVIEW_HEAD, approvedHeadSha: REVIEWED_HEAD, reason: "Reviewed exact delta before publication" },
      });
    } finally {
      await db.execute(sql`alter table ${issues} drop constraint if exists head_review_force_publish_record_failure`);
    }
  });

  it("rejects an agent caller with 403 before any GitHub read or write", async () => {
    const { companyId, issueId, reviewerAgentId } = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
    });
    currentActor = agentActor(companyId, reviewerAgentId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(403);
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("rejects an agent caller on governed receipt recovery before any GitHub read or persistence", async () => {
    const { companyId, issueId, reviewerAgentId } = await seedIssue();
    currentActor = agentActor(companyId, reviewerAgentId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-agent-refused",
      });

    expect(res.status).toBe(403);
    expect(mockGhFetch).not.toHaveBeenCalled();
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(0);
  });

  it("rejects a non-owner board caller on governed receipt recovery before any GitHub read", async () => {
    const { companyId, issueId } = await seedIssue({ membershipRole: "operator" });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-operator-refused",
      });

    expect(res.status).toBe(403);
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("rejects a recovery request for a different repository before any GitHub read", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: "other-owner",
        repo: "other-repo",
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-wrong-repo",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toEqual({ code: "receipt_repository_mismatch" });
    expect(mockGhFetch).not.toHaveBeenCalled();
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(0);
  });

  it("recovers an unchanged exact head and replays the same idempotency key without a second GitHub read", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    mockGhFetch.mockResolvedValueOnce(createMockResponse({
      state: "open",
      merged: false,
      draft: false,
      head: {
        sha: HEAD_SHA,
        ref: DELIVERY_BRANCH,
        repo: { name: REPO, owner: { login: OWNER } },
      },
    }));
    mockGhFetch.mockResolvedValueOnce(branchHeadResponse());
    const body = {
      owner: OWNER,
      repo: REPO,
      pullRequestNumber: 579,
      headSha: HEAD_SHA,
      reason: "restore approved publication",
      idempotencyKey: "recover-exact-head",
    };

    const first = await request(app).post(`/api/issues/${issueId}/delivery-receipt-recovery`).send(body);
    expect(first.status).toBe(201);
    expect(first.body.replayed).toBe(false);
    expect(first.body.receipt.state).toBe("ready");
    expect(first.body.receipt.headSha).toBe(HEAD_SHA);
    expect(mockGhFetch).toHaveBeenCalledTimes(2);
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(1);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(1);

    const second = await request(app).post(`/api/issues/${issueId}/delivery-receipt-recovery`).send(body);
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.receipt.id).toBe(first.body.receipt.id);
    expect(mockGhFetch).toHaveBeenCalledTimes(2);
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(1);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(1);
    const receiptRows = await db.select().from(issueDeliveryReceipts);
    expect(receiptRows[0]?.state).toBe("ready");
  });

  it.each([404, 503])("answers a typed 502 receipt_pr_read_failed when the GitHub PR read returns %s", async (upstreamStatus) => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    mockGhFetch.mockResolvedValue(createMockResponse({ message: "Not Found" }, false, upstreamStatus));

    const res = await request(app).post(`/api/issues/${issueId}/delivery-receipt-recovery`).send({
      owner: OWNER,
      repo: REPO,
      pullRequestNumber: 579,
      headSha: HEAD_SHA,
      reason: "restore approved publication",
      idempotencyKey: `recover-pr-read-${upstreamStatus}`,
    });

    expect(res.status, JSON.stringify(res.body)).toBe(502);
    expect(res.body.details).toMatchObject({ code: "receipt_pr_read_failed", upstreamStatus });
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(0);
  });

  it("recovers a receipt for a done card with an approved ladder and an open exact-head PR", async () => {
    const { companyId, issueId } = await seedIssue();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
    currentActor = boardActor(companyId);
    mockGhFetch.mockResolvedValueOnce(createMockResponse({
      state: "open",
      merged: false,
      draft: false,
      head: {
        sha: HEAD_SHA,
        ref: DELIVERY_BRANCH,
        repo: { name: REPO, owner: { login: OWNER } },
      },
    }));
    mockGhFetch.mockResolvedValueOnce(branchHeadResponse());

    const res = await request(app).post(`/api/issues/${issueId}/delivery-receipt-recovery`).send({
      owner: OWNER,
      repo: REPO,
      pullRequestNumber: 579,
      headSha: HEAD_SHA,
      reason: "restore approved publication on done card",
      idempotencyKey: "recover-done-card",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.receipt.headSha).toBe(HEAD_SHA);
    expect(mockGhFetch).toHaveBeenCalledTimes(2);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(1);
  });

  it.each([
    ["39 hex characters", "a".repeat(39)],
    ["41 hex characters", "a".repeat(41)],
    ["64 hex characters", "a".repeat(64)],
    ["65 hex characters", "a".repeat(65)],
    ["40 uppercase hex characters", "A".repeat(40)],
    ["a trailing newline", `${"a".repeat(40)}\n`],
    ["an empty string", ""],
    ["null", null],
    ["an array", ["a".repeat(40)]],
  ])("rejects a recovery head SHA with %s as 400 before any GitHub read or persistence", async (_label, headSha) => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    // The live PR head equals the requested head, so only validation can refuse it.
    mockGhFetch.mockResolvedValue(createMockResponse({
      state: "open",
      merged: false,
      draft: false,
      head: {
        sha: headSha,
        ref: DELIVERY_BRANCH,
        repo: { name: REPO, owner: { login: OWNER } },
      },
    }));

    const res = await request(app).post(`/api/issues/${issueId}/delivery-receipt-recovery`).send({
      owner: OWNER,
      repo: REPO,
      pullRequestNumber: 579,
      headSha,
      reason: "restore approved publication",
      idempotencyKey: "recover-invalid-head",
    });

    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.error).toMatch(/headSha/);
    expect(mockGhFetch).not.toHaveBeenCalled();
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(0);
  });

  it("publishes the recovered target head once and consumes its receipt exactly once", async () => {
    const { companyId, issueId } = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: 579, headRefName: DELIVERY_BRANCH },
    });
    currentActor = boardActor(companyId);
    mockGhFetch
      .mockResolvedValueOnce(createMockResponse({
        state: "open",
        merged: false,
        draft: false,
        head: {
          sha: HEAD_SHA,
          ref: DELIVERY_BRANCH,
          repo: { name: REPO, owner: { login: OWNER } },
        },
      }))
      .mockResolvedValueOnce(branchHeadResponse())
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA }, html_url: `https://github.com/${OWNER}/${REPO}/pull/579` }))
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockImplementationOnce(async () => {
        const [claimedReceipt] = await db.select().from(issueDeliveryReceipts);
        expect(claimedReceipt?.state).toBe("claimed");
        return createMockResponse({ id: 579 });
      });

    const recovered = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-then-publish",
      });
    expect(recovered.status).toBe(201);
    expect(recovered.body.receipt.state).toBe("ready");

    const published = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);
    expect(published.status).toBe(200);
    expect(published.body.outcome).toBe("armed");
    expect(published.body.headSha).toBe(HEAD_SHA);
    const statusWrites = mockGhFetch.mock.calls.filter(
      (call) => typeof call[0] === "string" && (call[0] as string).includes("/statuses/"),
    );
    expect(statusWrites).toHaveLength(1);
    expect(statusWrites[0]![0]).toBe(`https://api.github.com/repos/${OWNER}/${REPO}/statuses/${HEAD_SHA}`);
    expect(statusWrites[0]![1]?.method).toBe("POST");
    expect(JSON.parse(statusWrites[0]![1]!.body as string)).toMatchObject({
      context: "paperclip/approved",
      state: "success",
    });
    const [receipt] = await db.select().from(issueDeliveryReceipts);
    expect(receipt?.headSha).toBe(HEAD_SHA);
    expect(receipt?.state).toBe("consumed");

    const replay = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);
    expect(replay.status).toBe(200);
    expect(replay.body.outcome).toBe("already_published");
    expect(mockGhFetch).toHaveBeenCalledTimes(5);
    const [replayedReceipt] = await db.select().from(issueDeliveryReceipts);
    expect(replayedReceipt?.state).toBe("consumed");
  });

  // SUP-24085 F1-later: the current decision was admitted over a card with no
  // open PR and certified no head (finalDeliveryUncertified tag). A PR linked
  // later, even with a ready receipt, must not be stamped by this route.
  async function seedUncertifiedDecision(opts: { staleTag?: boolean; malformedReason?: boolean } = {}) {
    const seeded = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
      deliveryReceipt: true,
    });
    const [decision] = await db.select().from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, seeded.issueId));
    const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    const tagDecisionId = opts.staleTag ? randomUUID() : decision!.id;
    await db.update(issues).set({
      executionState: {
        ...(issue!.executionState as Record<string, unknown>),
        lastDecisionId: decision!.id,
        approvalStatus: {
          finalDeliveryUncertified: {
            decisionId: tagDecisionId,
            reason: opts.malformedReason ? 42 : "no-pr: no open linked PR resolvable at decision time",
          },
        },
      },
    }).where(eq(issues.id, seeded.issueId));
    return seeded;
  }

  it("refuses to stamp a later-linked PR for an uncertified no-pr decision (SUP-24085 F1-later)", async () => {
    const { companyId, issueId } = await seedUncertifiedDecision();
    currentActor = boardActor(companyId);
    mockGhFetch.mockImplementation(async (url: string) => {
      if (String(url).includes("/statuses/")) return createMockResponse({ id: 579 });
      return createMockResponse({ head: { sha: HEAD_SHA }, html_url: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}` });
    });

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ outcome: "rejected", reason: "head_uncertified" });
    expect(mockGhFetch).not.toHaveBeenCalled();
    const [receipt] = await db.select().from(issueDeliveryReceipts);
    expect(receipt?.state).toBe("ready");
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect((after!.executionState as { approvalStatus?: Record<string, unknown> }).approvalStatus?.publishedHeadSha).toBeUndefined();
  });

  it("refuses an uncertified decision whose tag reason is malformed (SUP-24085 F1-later)", async () => {
    const { companyId, issueId } = await seedUncertifiedDecision({ malformedReason: true });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ outcome: "rejected", reason: "head_uncertified" });
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  // SUP-24556 W6: the republish tag guard must fire even when a verified
  // recorded delivery binding was written after the tagged decision. The
  // binding path of resolveApprovalDecisionHead would otherwise resolve the
  // later-linked head and stamp it (the round-2 F1-later path). The committed
  // SUP-24085 tests seed no binding, so narrowing the guard to binding-less
  // cards passes them and reopens that path.
  it("refuses a tagged decision that later recorded a delivery binding without stamping (SUP-24556 W6)", async () => {
    const { companyId, issueId } = await seedUncertifiedDecision();
    const [seeded] = await db.select().from(issues).where(eq(issues.id, issueId));
    await db.update(issues).set({
      executionState: {
        ...((seeded!.executionState as Record<string, unknown>) ?? {}),
        delivery: {
          branch: DELIVERY_BRANCH,
          prNumber: PR_NUMBER,
          prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
          headSha: HEAD_SHA,
          repo: { owner: OWNER, repo: REPO },
          sourceIssueId: issueId,
        },
      },
    }).where(eq(issues.id, issueId));
    currentActor = boardActor(companyId);
    mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/statuses/") && init?.method === "POST") return createMockResponse({ id: 579 });
      if (String(url).includes("/commits/") && String(url).includes("/status")) {
        return createMockResponse({ state: "pending", statuses: [] });
      }
      return createMockResponse({
        state: "open",
        merged: false,
        draft: false,
        head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH, repo: { full_name: `${OWNER}/${REPO}` } },
        base: { ref: "main" },
        html_url: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
      });
    });

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ outcome: "rejected", reason: "head_uncertified" });
    expect(mockGhFetch).not.toHaveBeenCalled();
    const [receipt] = await db.select().from(issueDeliveryReceipts);
    expect(receipt?.state).toBe("ready");
    const [after] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect((after!.executionState as { approvalStatus?: Record<string, unknown> }).approvalStatus?.publishedHeadSha).toBeUndefined();
  });

  it("still republishes when the uncertified tag belongs to an earlier decision (SUP-24085)", async () => {
    const { companyId, issueId } = await seedUncertifiedDecision({ staleTag: true });
    currentActor = boardActor(companyId);
    mockGhFetch
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA }, html_url: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}` }))
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockImplementationOnce(async () => createMockResponse({ id: 579 }));

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.outcome).toBe("armed");
    const statusWrites = mockGhFetch.mock.calls.filter(
      (call) => typeof call[0] === "string" && (call[0] as string).includes("/statuses/"),
    );
    expect(statusWrites).toHaveLength(1);
  });

  it("invalidates a recovered receipt when the exact-head status write fails", async () => {
    const { companyId, issueId } = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
    });
    currentActor = boardActor(companyId);
    mockGhFetch.mockResolvedValueOnce(createMockResponse({
      state: "open",
      merged: false,
      draft: false,
      head: {
        sha: HEAD_SHA,
        ref: DELIVERY_BRANCH,
        repo: { name: REPO, owner: { login: OWNER } },
      },
    }));
    mockGhFetch.mockResolvedValueOnce(branchHeadResponse());

    const recovered = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: PR_NUMBER,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-then-fail-status",
      });
    expect(recovered.status).toBe(201);
    expect(recovered.body.receipt.state).toBe("ready");

    mockGhFetch
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockResolvedValueOnce(createMockResponse({ message: "forbidden" }, false, 403));

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.outcome).toBe("failed");
    expect(res.body.message).toContain("status:failed");
    const statusWrites = mockGhFetch.mock.calls.filter(
      (call) => typeof call[0] === "string" && (call[0] as string).includes("/statuses/"),
    );
    expect(statusWrites).toHaveLength(1);
    expect(statusWrites[0]![0]).toBe(`https://api.github.com/repos/${OWNER}/${REPO}/statuses/${HEAD_SHA}`);
    expect(statusWrites[0]![1]?.method).toBe("POST");
    const [receipt] = await db.select().from(issueDeliveryReceipts);
    expect(receipt?.state).toBe("invalidated");
    const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
    expect((row?.executionState as Record<string, unknown> | undefined)?.approvalStatus).toBeUndefined();
  });

  it.each([
    ["closed", { state: "closed", merged: false, draft: false }],
    ["merged", { state: "closed", merged: true, draft: false }],
    ["draft", { state: "open", merged: false, draft: true }],
  ])("refuses a %s PR recovery without writing a receipt", async (_label, pullRequest) => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    mockGhFetch.mockResolvedValueOnce(createMockResponse({
      ...pullRequest,
      head: {
        sha: HEAD_SHA,
        ref: DELIVERY_BRANCH,
        repo: { name: REPO, owner: { login: OWNER } },
      },
    }));

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: `recover-${_label}`,
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toEqual({ code: "receipt_pr_not_open" });
    expect(mockGhFetch).toHaveBeenCalledTimes(1);
    expect(mockGhFetch.mock.calls.some(([url]) => typeof url === "string" && url.includes("/statuses/"))).toBe(false);
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(0);
  });

  it.each([
    ["head repository", { owner: "other-owner", repo: REPO, ref: DELIVERY_BRANCH }, "receipt_head_repository_mismatch"],
    ["delivery branch", { owner: OWNER, repo: REPO, ref: FOREIGN_BRANCH }, "receipt_delivery_branch_mismatch"],
  ])("refuses a recovery with a mismatched %s without persistence", async (_label, mismatch, code) => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    mockGhFetch.mockResolvedValueOnce(createMockResponse({
      state: "open",
      merged: false,
      draft: false,
      head: {
        sha: HEAD_SHA,
        ref: mismatch.ref ?? DELIVERY_BRANCH,
        repo: { name: mismatch.repo, owner: { login: mismatch.owner } },
      },
    }));

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: `recover-mismatch-${_label}`,
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toEqual({ code });
    expect(mockGhFetch).toHaveBeenCalledTimes(1);
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(0);
  });

  it("refuses a moved exact-head request with zero status writes and no receipt persistence", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    mockGhFetch.mockResolvedValueOnce(createMockResponse({
      state: "open",
      merged: false,
      draft: false,
      head: {
        sha: OTHER_HEAD_SHA,
        ref: DELIVERY_BRANCH,
        repo: { name: REPO, owner: { login: OWNER } },
      },
    }));

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-moved-head",
      });

    // SUP-24233: a typed 409 naming both heads, not the generic 500 the plain
    // service Error used to reach.
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toEqual({ code: "receipt_head_mismatch", requestedHeadSha: HEAD_SHA, liveHeadSha: OTHER_HEAD_SHA });
    expect(mockGhFetch).toHaveBeenCalledTimes(1);
    expect(mockGhFetch.mock.calls.some(([url]) => typeof url === "string" && url.includes("/statuses/"))).toBe(false);
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(0);
  });

  it.each([
    ["another head", OTHER_HEAD_SHA],
    // RA round 2: a legacy row that records no head is not a match.
    ["no head", null],
    // RA round 2: an abbreviated head is not the requested full head.
    ["an abbreviated head", HEAD_SHA.slice(0, 12)],
  ])("refuses a recovery head when the stage approval records %s, before any GitHub read (SUP-24233)", async (_label, recordedHead) => {
    const { companyId, issueId } = await seedIssue();
    await db.update(issueExecutionDecisions).set({ deliveredHeadSha: recordedHead }).where(eq(issueExecutionDecisions.issueId, issueId));
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-unapproved-head",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toEqual({
      code: "approval_head_mismatch",
      requestedHeadSha: HEAD_SHA,
      unboundStages: [{ stageId: STAGE_ID, deliveredHeadSha: recordedHead }],
    });
    expect(mockGhFetch).not.toHaveBeenCalled();
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
  });

  // Captain decision, option B: the receipt names a head on the card's recorded
  // delivery branch. A card whose workspace pointer was cleared records none.
  it("refuses a recovery when the card records no delivery branch, before any GitHub read (SUP-24233)", async () => {
    const { companyId, issueId } = await seedIssue();
    await db.update(issues).set({ executionWorkspaceId: null }).where(eq(issues.id, issueId));
    currentActor = boardActor(companyId);

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-no-branch",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toEqual({ code: "receipt_delivery_head_unproven", reason: "no_recorded_delivery_branch" });
    expect(mockGhFetch).not.toHaveBeenCalled();
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
  });

  it("refuses the receipt when the workspace pointer is cleared during the GitHub reads (SUP-24233)", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    mockGhFetch.mockImplementationOnce(async () => {
      await db.update(issues).set({ executionWorkspaceId: null }).where(eq(issues.id, issueId));
      return createMockResponse({
        state: "open",
        merged: false,
        draft: false,
        head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH, repo: { name: REPO, owner: { login: OWNER } } },
      });
    });

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-branch-cleared",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toEqual({ code: "receipt_delivery_head_unproven", reason: "no_recorded_delivery_branch" });
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(0);
  });

  it("recovers a receipt for the head the stage approvals were made on (SUP-24233)", async () => {
    const { companyId, issueId } = await seedIssue();
    await db.update(issueExecutionDecisions).set({ deliveredHeadSha: HEAD_SHA }).where(eq(issueExecutionDecisions.issueId, issueId));
    currentActor = boardActor(companyId);
    mockGhFetch.mockResolvedValueOnce(createMockResponse({
      state: "open",
      merged: false,
      draft: false,
      head: {
        sha: HEAD_SHA,
        ref: DELIVERY_BRANCH,
        repo: { name: REPO, owner: { login: OWNER } },
      },
    }));
    mockGhFetch.mockResolvedValueOnce(branchHeadResponse());

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-approved-head",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.receipt.headSha).toBe(HEAD_SHA);
  });

  it("refuses the receipt when the delivery-branch head moves off the requested head during the GitHub reads (SUP-24233)", async () => {
    const { companyId, issueId } = await seedIssue();
    await db.update(issueExecutionDecisions).set({ deliveredHeadSha: HEAD_SHA }).where(eq(issueExecutionDecisions.issueId, issueId));
    currentActor = boardActor(companyId);
    // Release assurance round 5: the PR still names the approved head, but the
    // branch was pushed to another head before the receipt is written.
    mockGhFetch.mockImplementation(async (url: string) => url.includes("/git/ref/heads/")
      ? createMockResponse({ object: { sha: OTHER_HEAD_SHA } })
      : createMockResponse({
        state: "open",
        merged: false,
        draft: false,
        head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH, repo: { name: REPO, owner: { login: OWNER } } },
      }));

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-branch-moved",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toEqual({ code: "receipt_delivery_head_unproven", reason: "delivery_head_changed" });
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
  });

  it("refuses the receipt when a stage decision on another head is recorded during the GitHub reads (SUP-24233)", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    // Release assurance round 2: the head check ran before the PR read. A
    // re-review on another head commits while that read is in flight.
    mockGhFetch.mockImplementationOnce(async () => {
      await db.insert(issueExecutionDecisions).values({
        companyId,
        issueId,
        stageId: STAGE_ID,
        stageType: "approval",
        actorUserId: USER_ID,
        outcome: "approved",
        body: "Approved on a later head",
        deliveredHeadSha: OTHER_HEAD_SHA,
        createdAt: new Date(Date.now() + 1000),
      });
      return createMockResponse({
        state: "open",
        merged: false,
        draft: false,
        head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH, repo: { name: REPO, owner: { login: OWNER } } },
      });
    });

    const res = await request(app)
      .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
      .send({
        owner: OWNER,
        repo: REPO,
        pullRequestNumber: 579,
        headSha: HEAD_SHA,
        reason: "restore approved publication",
        idempotencyKey: "recover-raced-head",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toEqual({
      code: "approval_head_mismatch",
      requestedHeadSha: HEAD_SHA,
      unboundStages: [{ stageId: STAGE_ID, deliveredHeadSha: OTHER_HEAD_SHA }],
    });
    expect(mockGhFetch).toHaveBeenCalledTimes(1);
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(0);
  });

  it("rejects an external-object persistence failure before creating a receipt or link", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    await rejectRecoveredExternalObjectUpserts();
    mockGhFetch.mockResolvedValueOnce(createMockResponse({
      state: "open",
      merged: false,
      draft: false,
      head: {
        sha: HEAD_SHA,
        ref: DELIVERY_BRANCH,
        repo: { name: REPO, owner: { login: OWNER } },
      },
    }));
    mockGhFetch.mockResolvedValueOnce(branchHeadResponse());

    try {
      const res = await request(app)
        .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
        .send({
          owner: OWNER,
          repo: REPO,
          pullRequestNumber: 579,
          headSha: HEAD_SHA,
          reason: "restore approved publication",
          idempotencyKey: "recover-external-object-rollback",
        });

      expect(res.status).toBe(500);
      expect(mockGhFetch.mock.calls.some(([url]) => typeof url === "string" && url.includes("/statuses/"))).toBe(false);
      expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
      expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(0);
      expect(await db.select().from(externalObjects)).toHaveLength(0);
      expect(await db.select().from(activityLog)).toHaveLength(0);
    } finally {
      await allowRecoveredExternalObjectUpserts();
    }
  });

  it("rolls back the recovered receipt and link when its audit insert fails", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    await rejectActivityLogInserts();
    mockGhFetch.mockResolvedValueOnce(createMockResponse({
      state: "open",
      merged: false,
      draft: false,
      head: {
        sha: HEAD_SHA,
        ref: DELIVERY_BRANCH,
        repo: { name: REPO, owner: { login: OWNER } },
      },
    }));
    mockGhFetch.mockResolvedValueOnce(branchHeadResponse());

    try {
      const res = await request(app)
        .post(`/api/issues/${issueId}/delivery-receipt-recovery`)
        .send({
          owner: OWNER,
          repo: REPO,
          pullRequestNumber: 579,
          headSha: HEAD_SHA,
          reason: "restore approved publication",
          idempotencyKey: "recover-audit-rollback",
        });

      expect(res.status).toBe(500);
      expect(mockGhFetch.mock.calls.some(([url]) => typeof url === "string" && url.includes("/statuses/"))).toBe(false);
      expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
      expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(0);
      expect(await db.select().from(externalObjects)).toHaveLength(0);
      expect(await db.select().from(activityLog)).toHaveLength(0);
    } finally {
      await allowActivityLogInserts();
    }
  });

  it("rejects a duplicate idempotency key with conflicting coordinates and performs no write", async () => {
    const { companyId, issueId } = await seedIssue();
    currentActor = boardActor(companyId);
    mockGhFetch.mockResolvedValueOnce(createMockResponse({
      state: "open",
      merged: false,
      draft: false,
      head: {
        sha: HEAD_SHA,
        ref: DELIVERY_BRANCH,
        repo: { name: REPO, owner: { login: OWNER } },
      },
    }));
    mockGhFetch.mockResolvedValueOnce(branchHeadResponse());
    const idempotencyKey = "recover-conflict";
    const first = await request(app).post(`/api/issues/${issueId}/delivery-receipt-recovery`).send({
      owner: OWNER,
      repo: REPO,
      pullRequestNumber: 579,
      headSha: HEAD_SHA,
      reason: "restore approved publication",
      idempotencyKey,
    });
    expect(first.status).toBe(201);

    const second = await request(app).post(`/api/issues/${issueId}/delivery-receipt-recovery`).send({
      owner: OWNER,
      repo: REPO,
      pullRequestNumber: 580,
      headSha: HEAD_SHA,
      reason: "different recovery",
      idempotencyKey,
    });
    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect(second.body.details).toEqual({ code: "receipt_idempotency_conflict" });
    expect(mockGhFetch).toHaveBeenCalledTimes(2);
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(1);
    expect(await db.select().from(issueDeliveryReceiptLinks)).toHaveLength(1);
  });

  it("rejects a board caller without owner/admin membership with 403", async () => {
    const { companyId, issueId } = await seedIssue({
      membershipRole: "operator",
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
    });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(403);
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("refuses with 409 when the card has no recorded approved decision", async () => {
    const { companyId, issueId } = await seedIssue({
      lastDecisionOutcome: "changes_requested",
    });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("no_approved_decision");
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("refuses with 409 when the approval record fails ADR-073 stage-integrity (skipped stage)", async () => {
    const { companyId, issueId } = await seedIssue({
      lastDecisionOutcome: "approved",
      skippedStageIds: [STAGE_ID],
    });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("guard-b:skipped-stage");
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("refuses with 409 when a completed stage has no recorded decision row", async () => {
    // lastDecisionOutcome is approved (Guard A passes) but the completed stage has
    // no issue_execution_decisions row: the "approval" is not backed by a real
    // decision, so stage-integrity (Guard B) refuses before any GitHub read.
    const { companyId, issueId } = await seedIssue({
      lastDecisionOutcome: "approved",
      seedDecision: false,
    });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("guard-b:stage-without-decision");
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("refuses with 409 when the resolved return assignee decided its own completed stage", async () => {
    // ADR-092: guard-b gates on the resolved return assignee
    // (policy.returnAssigneeAgentId ?? state.returnAssignee ?? state.deliveryAuthor ??
    //  createdByAgentId ?? unresolved). The card's declared return assignee
    // cast the completed stage's decision, so stage-integrity (Guard B) refuses it.
    const { companyId, issueId } = await seedIssue({
      lastDecisionOutcome: "approved",
      returnAssigneeDecides: true,
    });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("guard-b:decision-by-return-assignee");
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("refuses with 409 guard-b:return-assignee-unresolved when no return assignee, delivery author, or creator agent is recorded", async () => {
    // SUP-14826: when policy.returnAssigneeAgentId is absent, executionState
    // has no returnAssignee and no deliveryAuthor, and the issue has no
    // createdByAgentId, Guard B cannot resolve the gated principal and
    // refuses under the distinct "unresolved" reason.
    const { companyId, issueId } = await seedIssue({
      lastDecisionOutcome: "approved",
      noReturnAssignee: true,
    });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("guard-b:return-assignee-unresolved");
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("refuses with 409 non_terminal_ladder on a mid-ladder card, with zero GitHub I/O (SUP-15459)", async () => {
    // SUP-15163 shape on the recovery surface: a 4-stage ladder whose FIRST stage
    // was legitimately approved. Guard A passes (a real "approved" decision) and
    // Guard B passes (that one completed stage has a decision row cast by a
    // non-return-assignee) — so before the terminality gate this route would
    // re-stamp paperclip/approved and authorize a merge with three stages never
    // executed. It must refuse before resolving the decision head.
    const { companyId, issueId } = await seedIssue({
      lastDecisionOutcome: "approved",
      pendingStageIds: [
        "22222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333",
        "44444444-4444-4444-8444-444444444444",
      ],
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
    });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("non_terminal_ladder");
    expect(res.body.message).toContain("status:skipped:non-terminal-ladder");
    expect(res.body.message).toContain("22222222-2222-4222-8222-222222222222");
    expect(res.body.message).toContain("33333333-3333-4333-8333-333333333333");
    expect(res.body.message).toContain("44444444-4444-4444-8444-444444444444");
    expect(mockGhFetch).not.toHaveBeenCalled();

    // Nothing was recorded as published, so a later sweep cannot read this card
    // as stamped either.
    const [row] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    const approvalStatus = (row?.executionState ?? {})?.approvalStatus as
      | Record<string, unknown>
      | undefined;
    expect(approvalStatus?.publishedHeadSha).toBeUndefined();
  });

  it("re-publishes on the SAME multi-stage card once every stage is completed (SUP-15459 positive control)", async () => {
    // The over-tight failure mode (SUP-11580 class) is a terminally-approved card
    // that never re-stamps. Same 4-stage policy as the refusal above, with all
    // four ids in completedStageIds: the route must stamp exactly once.
    const pendingStageIds = [
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
      "44444444-4444-4444-8444-444444444444",
    ];
    const { companyId, issueId } = await seedIssue({
      lastDecisionOutcome: "approved",
      pendingStageIds,
      completedStageIds: [STAGE_ID, ...pendingStageIds],
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
      deliveryReceipt: true,
    });
    currentActor = boardActor(companyId);

    mockGhFetch
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA }, html_url: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}` }))
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("armed");
    expect(res.body.headSha).toBe(HEAD_SHA);
    const statusWrites = mockGhFetch.mock.calls.filter(
      (call) => typeof call[0] === "string" && (call[0] as string).includes("/statuses/"),
    );
    expect(statusWrites).toHaveLength(1);
    expect(statusWrites[0]![0]).toBe(`https://api.github.com/repos/${OWNER}/${REPO}/statuses/${HEAD_SHA}`);
    expect(statusWrites[0]![1]?.method).toBe("POST");
    expect(JSON.parse(statusWrites[0]![1]!.body as string)).toMatchObject({
      context: "paperclip/approved",
      state: "success",
    });
    const [receipt] = await db.select().from(issueDeliveryReceipts);
    expect(receipt?.headSha).toBe(HEAD_SHA);
    expect(receipt?.state).toBe("consumed");
  });

  it("answers 200 already_published when the stamp is already published, with no GitHub writes", async () => {
    const { companyId, issueId } = await seedIssue({
      lastDecisionOutcome: "approved",
      prePublishedHeadSha: HEAD_SHA,
    });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("already_published");
    expect(res.body.headSha).toBe(HEAD_SHA);
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("refuses with 409 head_unresolvable when no open linked PR can be resolved", async () => {
    // No linked PR and no delivery repo to probe: the decision head cannot be
    // positively resolved, so the route fails closed without touching GitHub.
    const { companyId, issueId } = await seedIssue({
      pr: null,
      deliveryBranch: null,
      deliveryRepoUrl: null,
    });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("head_unresolvable");
    expect(res.body.message).toContain("no-pr");
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("refuses with 409 when the linked PR is not this card's delivery branch", async () => {
    // The card cited a PR on a different branch: the delivery-identity gate
    // refuses before any GitHub read (narrowing is DB-only).
    const { companyId, issueId } = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: FOREIGN_BRANCH },
    });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("head_unresolvable");
    expect(res.body.message).toContain("not_delivered");
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["absent", false, 409],
    ["absent", true, 200],
    ["mismatched", false, 409],
    ["mismatched", true, 200],
  ] as const)("requires a board receipt for an %s decision binding (receipt=%s)", async (binding, deliveryReceipt, status) => {
    const { companyId, issueId } = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
      deliveryReceipt,
    });
    currentActor = boardActor(companyId);
    if (binding === "mismatched") {
      const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
      await db.update(issues).set({
        executionState: {
          ...row!.executionState,
          lastDecisionId: "decision-new",
          approvalStatus: {
            finalDelivery: {
              owner: OWNER, repo: REPO, number: PR_NUMBER, headSha: HEAD_SHA,
              decisionId: "decision-old",
            },
          },
        },
      }).where(eq(issues.id, issueId));
    }
    mockGhFetch
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }));
    if (deliveryReceipt) mockGhFetch.mockResolvedValueOnce(createMockResponse({ id: 12345 }));

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);
    expect(res.status).toBe(status);
    if (!deliveryReceipt) {
      expect(res.body.message).toContain("delivery-receipt-missing");
    } else {
      expect(res.body.outcome).toBe("armed");
    }
    expect(mockGhFetch.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(deliveryReceipt ? 1 : 0);
  });

  it("publishes a deliver-branch approval with no receipt row and persists the certified head", async () => {
    const { companyId, issueId } = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
      certifiedDelivery: true,
    });
    currentActor = boardActor(companyId);

    mockGhFetch
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("armed");
    expect(res.body.headSha).toBe(HEAD_SHA);
    expect(res.body.message).toContain("paperclip/approved");
    // Certified preflight pins PR/head, so publication needs one head read
    // and one status write, but no receipt.
    expect(mockGhFetch).toHaveBeenCalledTimes(2);
    const statusCall = mockGhFetch.mock.calls[1]!;
    expect(statusCall[0]).toBe(`https://api.github.com/repos/${OWNER}/${REPO}/statuses/${HEAD_SHA}`);
    expect(statusCall[1]).toMatchObject({ method: "POST" });
    const body = JSON.parse(statusCall[1]!.body as string);
    expect(body.context).toBe("paperclip/approved");
    expect(body.state).toBe("success");
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);

    // The certified head is persisted so Guard A / the enforcer can verify it.
    const [row] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    const approvalStatus = (row?.executionState ?? {})?.approvalStatus as Record<string, unknown> | undefined;
    expect(approvalStatus?.publishedHeadSha).toBe(HEAD_SHA);
  });

  it.each([false, true])("refuses a retargeted failed first publish without status writes (receipt=%s)", async (deliveryReceipt) => {
    const { companyId, issueId } = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: 99, headRefName: DELIVERY_BRANCH },
      deliveryReceipt,
    });
    currentActor = boardActor(companyId);
    const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
    await db.update(issues).set({
      executionState: {
        ...row!.executionState,
        lastDecisionId: "decision-42",
        approvalStatus: {
          approvedHeadSha: OTHER_HEAD_SHA,
          publishFailure: { reason: "status:failed:scope_missing", headSha: OTHER_HEAD_SHA },
          finalDelivery: {
            owner: OWNER, repo: REPO, number: 42, headSha: OTHER_HEAD_SHA,
            displayName: `${OWNER}/${REPO}#42`, decisionId: "decision-42",
          },
        },
      },
    }).where(eq(issues.id, issueId));

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.message).toContain("delivery_moved");
    expect(mockGhFetch.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(0);
    const [after] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
    expect((after?.executionState?.approvalStatus as Record<string, unknown>).publishedHeadSha).toBeUndefined();
  });

  it("recovers a failed first publish on its certified PR/head without a receipt row", async () => {
    const { companyId, issueId } = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
    });
    currentActor = boardActor(companyId);
    const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
    await db.update(issues).set({
      executionState: {
        ...row!.executionState,
        lastDecisionId: "decision-42",
        approvalStatus: {
          approvedHeadSha: HEAD_SHA,
          publishFailure: { reason: "status:failed:scope_missing", headSha: HEAD_SHA },
          finalDelivery: {
            owner: OWNER, repo: REPO, number: PR_NUMBER, headSha: HEAD_SHA,
            displayName: `${OWNER}/${REPO}#${PR_NUMBER}`, decisionId: "decision-42",
          },
        },
      },
    }).where(eq(issues.id, issueId));
    mockGhFetch
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("armed");
    expect(mockGhFetch.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
    expect(await db.select().from(issueDeliveryReceipts)).toHaveLength(0);
  });

  it("refuses publication when a receipt exists for the PR but its head differs", async () => {
    const { companyId, issueId } = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
      deliveryReceipt: true,
    });
    currentActor = boardActor(companyId);
    mockGhFetch
      .mockResolvedValueOnce(createMockResponse({ head: { sha: OTHER_HEAD_SHA } }))
      .mockResolvedValueOnce(createMockResponse({ head: { sha: OTHER_HEAD_SHA } }));

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.message).toContain("delivery-receipt-head_mismatch");
    expect(mockGhFetch).toHaveBeenCalledTimes(2);
    const [receipt] = await db.select().from(issueDeliveryReceipts);
    expect(receipt?.state).toBe("invalidated");
  });

  it("refuses with 409 head_moved when the head moves between resolve and publish, zero status writes", async () => {
    const { companyId, issueId } = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
    });
    currentActor = boardActor(companyId);

    // The decision-time head resolves to HEAD_SHA, but by publish time the PR head
    // has moved to OTHER_HEAD_SHA — the publish must refuse (head_moved), no status
    // written.
    mockGhFetch
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockResolvedValueOnce(createMockResponse({ head: { sha: OTHER_HEAD_SHA } }));

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.outcome).toBe("skipped");
    expect(res.body.message).toContain("head_moved");
    // Only the two head reads; the status write is never reached.
    expect(mockGhFetch).toHaveBeenCalledTimes(2);
    const [row] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    const approvalStatus = (row?.executionState ?? {})?.approvalStatus as Record<string, unknown> | undefined;
    expect(approvalStatus?.publishedHeadSha).toBeUndefined();
  });

  it("is idempotent: a second invocation after arming answers already_published", async () => {
    const { companyId, issueId } = await seedIssue({
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
      deliveryReceipt: true,
    });
    currentActor = boardActor(companyId);

    mockGhFetch
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

    const first = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);
    expect(first.status).toBe(200);
    expect(first.body.outcome).toBe("armed");

    mockGhFetch.mockClear();
    const second = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);
    expect(second.status).toBe(200);
    expect(second.body.outcome).toBe("already_published");
    expect(second.body.headSha).toBe(HEAD_SHA);
    // The second call short-circuits before touching GitHub.
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  // SUP-14783: the shape every TSP card has — an execution-workspace row shared
  // with (and owned by) a parent issue, whose single branch_name is the
  // parent's. Before this, the route refused 409 on every such card and the
  // ADR-091 first-publish dead-end had no recovery at all in that project.
  it("arms a shared_workspace card whose PR carries its own identifier prefix", async () => {
    const { companyId, issueId } = await seedIssue({
      sharedWorkspaceOwnedByParent: true,
      deliveryBranch: "SUP-14668-parent-architecture-review",
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: "SUP-14748-1-real-delivery" },
      deliveryReceipt: true,
    });
    currentActor = boardActor(companyId);

    mockGhFetch
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA }, html_url: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}` }))
      .mockResolvedValueOnce(createMockResponse({ head: { sha: HEAD_SHA } }))
      .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("armed");
    expect(res.body.headSha).toBe(HEAD_SHA);
  });

  it("still refuses 409 on a shared_workspace card when the PR carries ANOTHER card's prefix", async () => {
    const { companyId, issueId } = await seedIssue({
      sharedWorkspaceOwnedByParent: true,
      deliveryBranch: "SUP-14668-parent-architecture-review",
      pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: FOREIGN_BRANCH },
    });
    currentActor = boardActor(companyId);

    const res = await request(app).post(`/api/issues/${issueId}/merge-arming/republish`);

    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("head_unresolvable");
    expect(res.body.message).toContain("does not carry this card's identifier prefix");
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  describe("POST /issues/:id/merge-arming/release (SUP-20772)", () => {
    const RELEASE_REASON = "stamp cannot be published for this card";

    function installReleaseTransport(opts: {
      liveHead?: string;
      liveBranch?: string;
      state?: string;
      merged?: boolean;
      /** Read on every PR GET, so a test can move the head mid-call. */
      liveHeadNow?: () => string;
      statuses?: Array<Record<string, unknown>>;
      draft?: boolean;
      /** Read on every PR GET, so a test can draft the PR mid-call. */
      draftNow?: () => boolean;
      /** Runs when the status list is read. */
      onStatusRead?: () => void | Promise<void>;
      /** Response for the Nth (1-based) status POST; default is a 201. */
      postStatus?: (call: number) => { ok: boolean; status: number };
      /** Every PR GET after the first status POST fails with a 502. */
      prReadFailsAfterWrite?: boolean;
      /** Replaces the PR as read after the first status POST. */
      afterWrite?: { state?: string; merged?: boolean; sha?: string; ref?: string };
      /** Body of an accepted status POST (default `{ id: 1 }`, as GitHub answers). */
      postBody?: unknown;
    } = {}) {
      let posts = 0;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
          if (opts.prReadFailsAfterWrite && posts > 0) return createMockResponse({ message: "bad gateway" }, false, 502);
          const after = posts > 0 ? opts.afterWrite : undefined;
          return createMockResponse({
            state: after?.state ?? opts.state ?? "open", merged: after?.merged ?? opts.merged ?? false, draft: opts.draftNow?.() ?? opts.draft ?? false,
            head: { sha: after?.sha ?? opts.liveHeadNow?.() ?? opts.liveHead ?? HEAD_SHA, ref: after?.ref ?? opts.liveBranch ?? DELIVERY_BRANCH },
          });
        }
        if (url.includes("/statuses/") && init?.method === "POST") {
          posts += 1;
          const response = opts.postStatus?.(posts) ?? { ok: true, status: 201 };
          return createMockResponse(opts.postBody ?? { id: 1 }, response.ok, response.status);
        }
        if (url.includes("/statuses/")) {
          await opts.onStatusRead?.();
          return createMockResponse(opts.statuses ?? []);
        }
        throw new Error(`Unexpected release request: ${url}`);
      });
    }

    const postedContext = (init: RequestInit | undefined) => JSON.parse(String(init?.body)).context as string;
    // The paperclip/approved writes; the CI confirmation marker has its own helper.
    const statusWrites = () => mockGhFetch.mock.calls.filter(([, init]) => init?.method === "POST" && postedContext(init) === "paperclip/approved");
    const markerWrites = () => mockGhFetch.mock.calls.filter(([, init]) => init?.method === "POST" && postedContext(init) === "paperclip/release-confirmed");

    const RECORDED_HEAD = "a".repeat(40);

    // The card's verified delivery identity: the recorded branch + PR binding the release is bound to.
    async function bindDelivery(issueId: string, overrides: Record<string, unknown> = {}) {
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      await db.update(issues).set({
        executionState: {
          ...issue!.executionState,
          delivery: {
            branch: DELIVERY_BRANCH, headSha: RECORDED_HEAD,
            repo: { owner: OWNER, repo: REPO }, prNumber: PR_NUMBER,
            prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
            sourceIssueId: issueId,
            ...overrides,
          },
        },
      }).where(eq(issues.id, issueId));
    }

    // "certified": the card's review certified this PR at this head (finalDelivery).
    // "ladder": a completed approving ladder whose approved head is this head, no certification.
    // "none": never approved, so only the explicit override can release it.
    async function seedReleasable(basis: "certified" | "ladder" | "none" = "certified", seedOpts: Record<string, unknown> = {}) {
      const seeded = await seedIssue({
        ...(basis === "certified" ? { certifiedDelivery: true } : {}),
        ...(basis === "ladder" ? { prePublishedHeadSha: HEAD_SHA } : {}),
        ...(basis === "none" ? { lastDecisionOutcome: null } : {}),
        ...seedOpts,
        pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
      });
      if (basis === "ladder") await db.update(issues).set({ status: "done" }).where(eq(issues.id, seeded.issueId));
      await bindDelivery(seeded.issueId);
      currentActor = boardActor(seeded.companyId);
      return seeded;
    }

    const requestRows = async () => (await db.select().from(activityLog)).filter((event) => event.action === "issue.merge_release_requested");
    const outcomeRows = async () => (await db.select().from(activityLog)).filter((event) => event.action === "issue.merge_release_outcome");

    it.each([
      ["release", "current", "child-carrier-attribution"],
      ["release-override", "current", "child-carrier-attribution"],
      ["release", "invalidated", "child-carrier-owner-gate"],
    ] as const)("refuses %s before a status write when %s child-carrier attribution already exists", async (route, state, gate) => {
      const { issueId, companyId } = await seedReleasable();
      const ancestorId = randomUUID();
      await db.insert(issues).values({
        id: ancestorId, companyId, identifier: "SUP-900", issueNumber: 900,
        title: "Carrier", status: "in_progress", priority: "medium",
      });
      const [proof] = await db.insert(issueChildCarrierAttributions).values({
        companyId, childIssueId: issueId, ancestorIssueId: ancestorId, provider: "github",
        owner: OWNER.toLowerCase(), repo: REPO.toLowerCase(), pullRequestNumber: PR_NUMBER,
        branchName: DELIVERY_BRANCH, headSha: HEAD_SHA, commitShas: [HEAD_SHA], state,
        writtenByActorType: "system", writtenByActorId: "system:child-carrier-attribution",
      }).returning();
      const body = route === "release" ? { headSha: HEAD_SHA, reason: RELEASE_REASON }
        : { headSha: HEAD_SHA, overrideReason: RELEASE_REASON };
      installReleaseTransport({ onStatusRead: () => { throw new Error("provider status is unavailable"); } });
      const unavailable = await request(app).post(`/api/issues/${issueId}/merge-arming/${route}`).send(body);
      expect(unavailable.status).toBe(409);
      expect(unavailable.body.message).toContain(gate);

      installReleaseTransport();
      const refused = await request(app).post(`/api/issues/${issueId}/merge-arming/${route}`).send(body);
      expect(refused.status).toBe(409);
      expect(refused.body.message).toContain(gate);
      expect(statusWrites()).toEqual([]);
      expect(markerWrites()).toEqual([]);
      expect(await releaseConfirmationOf(issueId)).toBeUndefined();

      await db.delete(issueChildCarrierAttributions).where(eq(issueChildCarrierAttributions.id, proof!.id));
      const released = await request(app).post(`/api/issues/${issueId}/merge-arming/${route}`).send(body);
      expect(released.status).toBe(200);
      expect(released.body.outcome).toBe("released");
    });

    it.each([201, 502])("voids a possible success instead of confirming release when child-only authority appears during the write (HTTP %s)", async (firstStatus) => {
      const { issueId, companyId } = await seedReleasable();
      const ancestorId = randomUUID();
      await db.insert(issues).values({
        id: ancestorId, companyId, identifier: "SUP-24619-carrier", issueNumber: 24619,
        title: "Carrier", status: "in_progress", priority: "medium",
      });
      installReleaseTransport({ postStatus: (call) => ({ ok: call !== 1 || firstStatus === 201, status: call === 1 ? firstStatus : 201 }) });
      const transport = mockGhFetch.getMockImplementation()!;
      let proofInserted = false;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (!proofInserted && url.includes("/statuses/") && init?.method === "POST") {
          proofInserted = true;
          await db.insert(issueChildCarrierAttributions).values({
            companyId, childIssueId: issueId, ancestorIssueId: ancestorId, provider: "github",
            owner: OWNER.toLowerCase(), repo: REPO.toLowerCase(), pullRequestNumber: PR_NUMBER,
            branchName: DELIVERY_BRANCH, headSha: HEAD_SHA, commitShas: [HEAD_SHA], state: "current",
            writtenByActorType: "system", writtenByActorId: "system:child-carrier-attribution",
          });
        }
        return transport(url, init);
      });
      const response = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      expect(response.body.outcome).toBe("stale");
      expect(statusWrites().map(([, init]) => JSON.parse(String(init?.body)).state)).toEqual(["success", "failure"]);
      expect(await releaseConfirmationOf(issueId)).toBeUndefined();
      expect((await outcomeRows())[0]).toMatchObject({ details: { outcome: "stale" } });
    });

    it("publishes paperclip/approved for exactly the live head with the release description, and logs it", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: "released", headSha: HEAD_SHA });
      const writes = statusWrites();
      expect(writes.map(([url]) => url)).toEqual([`https://api.github.com/repos/${OWNER}/${REPO}/statuses/${HEAD_SHA}`]);
      expect(JSON.parse(writes[0]![1].body as string)).toMatchObject({
        state: "success",
        context: "paperclip/approved",
        description: `released by user:${USER_ID} for ${HEAD_SHA}: ${RELEASE_REASON}`,
      });
      const events = await db.select().from(activityLog);
      expect(events.find((event) => event.action === "issue.merge_release")).toMatchObject({
        actorType: "user", actorId: USER_ID, entityId: issueId,
        details: { headSha: HEAD_SHA, reason: RELEASE_REASON },
      });
    });

    it("keeps a long reason inside GitHub's 140-character description limit", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: "x".repeat(900) });

      expect(res.status).toBe(200);
      const { description } = JSON.parse(statusWrites()[0]![1].body as string);
      expect(description.length).toBeLessThanOrEqual(140);
      expect(description.startsWith(`released by user:${USER_ID} for ${HEAD_SHA}: `)).toBe(true);
    });

    const CONTROL_PLANE_CREATOR = { id: 317012809, login: "tea-core[bot]" };
    const FLEET_CREATOR = { id: 555, login: "fleet-agent[bot]" };
    const approvedRow = (state: string, creator: { id: number; login: string }) => ({ context: "paperclip/approved", state, creator });
    const releaseLogRows = async () => (await db.select().from(activityLog)).filter((event) => event.action === "issue.merge_release");

    // Round 16: the card is blocked while an auto-merge arm of it is unsettled. A release writes a control-plane success on the head,
    // and it must not land on top of the fence or the arm gate; both routes refuse, and the card releases again once the record is gone.
    for (const [label, route, body] of [
      ["standard", "release", { headSha: HEAD_SHA, reason: RELEASE_REASON }],
      ["override", "release-override", { headSha: HEAD_SHA, overrideReason: RELEASE_REASON }],
    ] as const) {
      it(`${label} release: refused with 409 while an auto-merge take-back is unconfirmed on the card, and published once it is cleared`, async () => {
        const { issueId, companyId } = await seedReleasable();
        installReleaseTransport({ postBody: { id: 100 } });
        await recordPendingAutoMergeDisarm(db, companyId, issueId, {
          owner: OWNER, repo: REPO, number: PR_NUMBER, nodeId: "PR_node", headSha: HEAD_SHA, reason: "authority revoked",
          since: new Date().toISOString(), attempts: 1, lastError: "x", state: "pending",
        });

        const refused = await request(app).post(`/api/issues/${issueId}/merge-arming/${route}`).send(body);

        expect(refused.status).toBe(409);
        expect(JSON.stringify(refused.body)).toContain("take-back is unconfirmed");
        expect(statusWrites()).toEqual([]);

        await clearAutoMergeDisarmRecord(db, companyId, issueId);
        const released = await request(app).post(`/api/issues/${issueId}/merge-arming/${route}`).send(body);

        expect(released.status).toBe(200);
        expect(released.body.outcome).toBe("released");
      });
    }

    it("is idempotent: a head whose newest paperclip/approved is a control-plane success gets no second write or log row", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ statuses: [approvedRow("success", CONTROL_PLANE_CREATOR)] });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe("already_approved");
      expect(statusWrites()).toEqual([]);
      expect(await releaseLogRows()).toEqual([]);
    });

    it("does not short-circuit on a success forged by a non-control-plane creator: it publishes and logs", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ statuses: [approvedRow("success", FLEET_CREATOR)] });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe("released");
      expect(statusWrites()).toHaveLength(1);
      expect(await releaseLogRows()).toHaveLength(1);
    });

    it("does not short-circuit when a newer non-success follows a control-plane success", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({
        statuses: [approvedRow("failure", CONTROL_PLANE_CREATOR), approvedRow("success", CONTROL_PLANE_CREATOR)],
      });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe("released");
      expect(statusWrites()).toHaveLength(1);
      expect(await releaseLogRows()).toHaveLength(1);
    });

    it("refuses a head that is not the PR's live head, with zero writes", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ liveHead: OTHER_HEAD_SHA });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("refused");
      expect(res.body.message).toContain("head-mismatch");
      expect(statusWrites()).toEqual([]);
      expect((await db.select().from(activityLog)).filter((event) => event.action === "issue.merge_release")).toEqual([]);
    });

    it("refuses a stale head after the PR head moved on; the new head is not covered by the old certification, so only the override releases it", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();
      expect((await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON })).status).toBe(200);

      mockGhFetch.mockReset();
      installReleaseTransport({ liveHead: OTHER_HEAD_SHA });
      const stale = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      expect(stale.status).toBe(409);
      expect(statusWrites()).toEqual([]);

      const notCovered = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: OTHER_HEAD_SHA, reason: RELEASE_REASON });
      expect(notCovered.status).toBe(409);
      expect(statusWrites()).toEqual([]);

      const fresh = await request(app)
        .post(`/api/issues/${issueId}/merge-arming/release-override`)
        .send({ headSha: OTHER_HEAD_SHA, overrideReason: "new head pushed after the certification; board accepts it" });
      expect(fresh.status).toBe(200);
      expect(statusWrites().map(([url]) => url)).toEqual([`https://api.github.com/repos/${OWNER}/${REPO}/statuses/${OTHER_HEAD_SHA}`]);
    });

    it("refuses a draft PR", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ draft: true });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(statusWrites()).toEqual([]);
    });

    it("refuses an agent caller before any GitHub I/O", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedReleasable();
      currentActor = agentActor(companyId, reviewerAgentId);

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(403);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("refuses a board member who is not owner or admin before any GitHub I/O", async () => {
      const { companyId, issueId } = await seedIssue({
        membershipRole: "operator",
        pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
      });
      currentActor = {
        type: "board", userId: USER_ID, companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "operator", status: "active" }], source: "cloud_tenant",
      } as unknown as Express.Request["actor"];

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(403);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("reads and writes GitHub only with the control-plane App token, never a PAT candidate", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(mockGhFetch.mock.calls.length).toBeGreaterThanOrEqual(3);
      for (const [, init] of mockGhFetch.mock.calls) {
        expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${CONTROL_PLANE_TOKEN}`);
      }
    });

    it("fails closed with no GitHub call when the control-plane credential is unavailable, even though a PAT resolves", async () => {
      const { issueId } = await seedReleasable();
      mockResolveControlPlaneToken.mockResolvedValue(null);
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("failed");
      expect(res.body.message).toContain("auth_required");
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect((await outcomeRows())[0]).toMatchObject({ details: { outcome: "failed" } });
    });

    it("does not retry a rejected control-plane token with another credential", async () => {
      const { issueId } = await seedReleasable();
      mockGhFetch.mockImplementation(async () => createMockResponse({ message: "Bad credentials" }, false, 401));

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("failed");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
      expect(statusWrites()).toEqual([]);
    });

    it("records the release intent before the GitHub write and the outcome after it", async () => {
      const { issueId } = await seedReleasable();
      let intentRowsAtWrite = -1;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
          return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
        }
        if (url.includes("/statuses/") && init?.method === "POST") {
          intentRowsAtWrite = (await requestRows()).length;
          return createMockResponse({ id: 1 }, true, 201);
        }
        return createMockResponse([]);
      });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(intentRowsAtWrite).toBe(1);
      expect((await requestRows())[0]).toMatchObject({
        actorId: USER_ID, entityId: issueId, details: { headSha: HEAD_SHA, reason: RELEASE_REASON, branch: DELIVERY_BRANCH },
      });
      expect(await releaseLogRows()).toHaveLength(1);
    });

    it("publishes nothing when the intent cannot be recorded", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();
      await rejectActivityLogInserts();
      try {
        const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
        expect(res.status).toBe(500);
      } finally {
        await allowActivityLogInserts();
      }
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect(await requestRows()).toEqual([]);
    });

    it("keeps the intent row and still reports the release when only the outcome row cannot be recorded", async () => {
      const { issueId } = await seedReleasable();
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
          return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
        }
        if (url.includes("/statuses/") && init?.method === "POST") {
          await rejectActivityLogInserts();
          return createMockResponse({ id: 1 }, true, 201);
        }
        return createMockResponse([]);
      });
      try {
        const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
        expect(res.status).toBe(200);
        expect(res.body.outcome).toBe("released");
      } finally {
        await allowActivityLogInserts();
      }
      expect(statusWrites()).toHaveLength(1);
      expect(await requestRows()).toHaveLength(1);
      expect(await releaseLogRows()).toEqual([]);
    });

    it("records a refused release as an outcome row next to its intent", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ liveHead: OTHER_HEAD_SHA });

      await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(await requestRows()).toHaveLength(1);
      expect((await outcomeRows())[0]).toMatchObject({ details: { outcome: "refused", headSha: HEAD_SHA } });
    });

    it("refuses a card whose PR is only cited, with no verified delivery binding, before any GitHub I/O", async () => {
      const { companyId, issueId } = await seedIssue({
        lastDecisionOutcome: null,
        pr: { owner: OWNER, repo: REPO, number: PR_NUMBER, headRefName: DELIVERY_BRANCH },
      });
      currentActor = boardActor(companyId);
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.error).toContain("verified delivery PR");
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect(await requestRows()).toEqual([]);
    });

    it("targets the bound PR, not another PR cited on the card", async () => {
      const { issueId } = await seedReleasable("ladder");
      await bindDelivery(issueId, {
        prNumber: PR_NUMBER + 1,
        prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER + 1}`,
      });
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/pulls/${PR_NUMBER + 1}`)) {
          return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
        }
        if (url.includes("/statuses/") && init?.method === "POST") return createMockResponse({ id: 1 }, true, 201);
        if (url.includes("/statuses/")) return createMockResponse([]);
        throw new Error(`Unexpected release request: ${url}`);
      });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(mockGhFetch.mock.calls.some(([url]) => String(url).endsWith(`/pulls/${PR_NUMBER}`))).toBe(false);
      expect((await requestRows())[0]).toMatchObject({ details: { pr: `${OWNER}/${REPO}#${PR_NUMBER + 1}` } });
    });

    it("refuses a recorded delivery identity whose branch is not the card's control-plane branch", async () => {
      const { issueId } = await seedReleasable();
      await bindDelivery(issueId, { branch: FOREIGN_BRANCH });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("refuses when the bound PR's live branch is no longer the card's delivery branch, with zero writes", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ liveBranch: FOREIGN_BRANCH });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.message).toContain("branch-mismatch");
      expect(statusWrites()).toEqual([]);
    });

    const OTHER_HEAD = "c".repeat(40);

    it("writes nothing when the head moves while the existing statuses are being read", async () => {
      const { issueId } = await seedReleasable();
      let head = HEAD_SHA;
      installReleaseTransport({ liveHeadNow: () => head, onStatusRead: () => { head = OTHER_HEAD; } });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.message).toContain("head-mismatch");
      expect(statusWrites()).toEqual([]);
    });

    it("does not retry a transient write failure onto a head that has since moved", async () => {
      const { issueId } = await seedReleasable();
      let head = HEAD_SHA;
      installReleaseTransport({
        liveHeadNow: () => head,
        postStatus: (call) => { if (call === 1) { head = OTHER_HEAD; return { ok: false, status: 502 }; } return { ok: true, status: 201 }; },
      });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.message).toContain("head-mismatch");
      expect(statusWrites().map(([, init]) => JSON.parse(String(init?.body)).state)).toEqual(["success", "failure"]);
      expect(await releaseConfirmationOf(issueId)).toBeUndefined();
    });

    it("retries a transient write failure while the head is unchanged", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ postStatus: (call) => (call === 1 ? { ok: false, status: 502 } : { ok: true, status: 201 }) });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe("released");
      expect(statusWrites()).toHaveLength(2);
    });

    it.each([false, true])("voids a possibly accepted terminal release failure (void rejected %s)", async (voidRejected) => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ postStatus: (call) => call <= 3
        ? { ok: false, status: 502 }
        : { ok: !voidRejected, status: voidRejected ? 403 : 201 } });
      const response = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      expect(response.body.outcome).toBe("failed");
      expect(statusWrites().map(([, init]) => JSON.parse(String(init?.body)).state).at(-1)).toBe("failure");
      expect(await releaseConfirmationOf(issueId)).toBeUndefined();
      if (voidRejected) expect(response.body.message).toMatch(/could NOT|unconfirmed/i);
    });

    // The card's review certified one PR for delivery (executionState.approvalStatus.finalDelivery).
    async function certifyDelivery(issueId: string, number: number) {
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      const state = issue!.executionState as Record<string, unknown>;
      // The certificate names a real decision of the card, as a certified card's does.
      const [decision] = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
      await db.update(issues).set({
        executionState: {
          ...state,
          lastDecisionId: decision!.id,
          approvalStatus: {
            ...((state.approvalStatus as Record<string, unknown> | undefined) ?? {}),
            finalDelivery: { decisionId: decision!.id, owner: OWNER, repo: REPO, number, headSha: HEAD_SHA },
          },
        },
      }).where(eq(issues.id, issueId));
    }

    it("refuses a release whose bound PR is not the PR the card's review certified", async () => {
      const { issueId } = await seedReleasable();
      await certifyDelivery(issueId, PR_NUMBER + 50);

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.message ?? res.body.error).toContain("certified final delivery");
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect(await requestRows()).toEqual([]);
    });

    it("releases the PR the card's review certified", async () => {
      const { issueId } = await seedReleasable();
      await certifyDelivery(issueId, PR_NUMBER);
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe("released");
    });


    // ---- What may be released by the default route (captain's decision on PR 974, 2026-10-24) ----

    async function expectRefusedBeforeAnyGitHubIo(issueId: string, text: RegExp) {
      installReleaseTransport();
      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      expect(res.status).toBe(409);
      expect(JSON.stringify(res.body)).toMatch(text);
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect(statusWrites()).toEqual([]);
      expect(await requestRows()).toEqual([]);
    }

    it("refuses a card that was never approved: no completed approving ladder and no certified delivery", async () => {
      const { issueId } = await seedReleasable("none");
      await expectRefusedBeforeAnyGitHubIo(issueId, /no completed approving ladder or certified delivery/);
    });

    it("refuses a card whose ladder is incomplete", async () => {
      const { issueId } = await seedReleasable("ladder", { pendingStageIds: ["stage-review-pending"] });
      await expectRefusedBeforeAnyGitHubIo(issueId, /no completed approving ladder or certified delivery/);
    });

    it("refuses a cancelled card even when it is certified", async () => {
      const { issueId } = await seedReleasable("certified");
      await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, issueId));
      await expectRefusedBeforeAnyGitHubIo(issueId, /cancelled/);
    });

    it("refuses a stale certification: the certified head is not the head being released", async () => {
      const { issueId } = await seedReleasable("certified");
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      const state = issue!.executionState as Record<string, any>;
      await db.update(issues).set({
        executionState: { ...state, approvalStatus: { ...state.approvalStatus, finalDelivery: { ...state.approvalStatus.finalDelivery, headSha: OTHER_HEAD } } },
      }).where(eq(issues.id, issueId));
      await expectRefusedBeforeAnyGitHubIo(issueId, /no completed approving ladder or certified delivery/);
    });

    it("refuses a completed ladder whose approved head is not the head being released", async () => {
      const { issueId } = await seedReleasable("ladder", { prePublishedHeadSha: OTHER_HEAD });
      await expectRefusedBeforeAnyGitHubIo(issueId, /no completed approving ladder or certified delivery/);
    });

    it("releases a card with a completed approving ladder on the approved head", async () => {
      const { issueId } = await seedReleasable("ladder");
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe("released");
      expect((await requestRows())[0]).toMatchObject({ details: { basis: "approved_ladder" } });
    });

    describe("a card re-approved on a new head whose publish was dropped (published A, approved B)", () => {
      async function seedPublishedAApprovedB() {
        const seeded = await seedReleasable("ladder", { prePublishedHeadSha: OTHER_HEAD });
        await db.execute(sql`update issues set execution_state = jsonb_set(execution_state, '{approvalStatus,approvedHeadSha}', to_jsonb(${HEAD_SHA}::text)) where id = ${seeded.issueId}`);
        return seeded;
      }
      const release = (issueId: string, headSha: string) =>
        request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha, reason: RELEASE_REASON });

      it("releases the re-approved head B on the default route", async () => {
        const { issueId } = await seedPublishedAApprovedB();
        installReleaseTransport();

        const res = await release(issueId, HEAD_SHA);

        expect(res.status).toBe(200);
        expect(res.body.outcome).toBe("released");
        expect((await requestRows())[0]).toMatchObject({ details: { basis: "approved_ladder" } });
      });

      it("still releases the published head A", async () => {
        const { issueId } = await seedPublishedAApprovedB();
        installReleaseTransport({ liveHead: OTHER_HEAD });

        const res = await release(issueId, OTHER_HEAD);

        expect(res.status).toBe(200);
        expect(res.body.outcome).toBe("released");
        expect((await requestRows())[0]).toMatchObject({ details: { basis: "approved_ladder" } });
      });

      it("refuses a third head with no GitHub call", async () => {
        const { issueId } = await seedPublishedAApprovedB();
        installReleaseTransport();

        const res = await release(issueId, "d".repeat(40));

        expect(res.status).toBe(409);
        expect(JSON.stringify(res.body)).toMatch(/no completed approving ladder or certified delivery/);
        expect(mockGhFetch).not.toHaveBeenCalled();
        expect(await requestRows()).toEqual([]);
      });
    });

    it("releases a certified delivery bound to that head", async () => {
      const { issueId } = await seedReleasable("certified");
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect((await requestRows())[0]).toMatchObject({ details: { basis: "certified_delivery" } });
    });

    it("does not accept the override field: the default call cannot reach the override", async () => {
      const { issueId } = await seedReleasable("none");
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({
        headSha: HEAD_SHA, reason: RELEASE_REASON, overrideReason: "needed because the ladder cannot be completed",
      });

      expect(res.status).toBe(400);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    // ---- The separate, explicitly audited override ----

    const OVERRIDE_REASON = "ladder cannot complete: card was cancelled when the work shipped; board accepts the head";
    const overridePath = (issueId: string) => `/api/issues/${issueId}/merge-arming/release-override`;
    const overrideRows = async (action: string) => (await db.select().from(activityLog)).filter((event) => event.action === action);

    it("override: releases a never-approved card, with its own audit kinds and the same head-bound status", async () => {
      const { issueId } = await seedReleasable("none");
      installReleaseTransport();

      const res = await request(app).post(overridePath(issueId)).send({ headSha: HEAD_SHA, overrideReason: OVERRIDE_REASON });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: "released", headSha: HEAD_SHA });
      const writes = statusWrites();
      expect(writes).toHaveLength(1);
      expect(JSON.parse(writes[0]![1].body as string)).toMatchObject({ state: "success", context: "paperclip/approved" });
      expect(JSON.parse(writes[0]![1].body as string).description).toContain("override");
      expect(await overrideRows("issue.merge_release_override_requested")).toHaveLength(1);
      expect(await overrideRows("issue.merge_release_override")).toHaveLength(1);
      expect(await requestRows()).toEqual([]);
      expect(await releaseLogRows()).toEqual([]);
      expect((await overrideRows("issue.merge_release_override"))[0]).toMatchObject({
        actorType: "user", actorId: USER_ID, details: { headSha: HEAD_SHA, overrideReason: OVERRIDE_REASON, basis: "override" },
      });
    });

    it("override: also releases a cancelled card, still bound to the live PR and its head", async () => {
      const { issueId } = await seedReleasable("none");
      await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, issueId));
      installReleaseTransport({ liveHead: OTHER_HEAD });

      const res = await request(app).post(overridePath(issueId)).send({ headSha: HEAD_SHA, overrideReason: OVERRIDE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.message).toContain("head-mismatch");
      expect(statusWrites()).toEqual([]);
      expect((await overrideRows("issue.merge_release_override_outcome"))[0]).toMatchObject({ details: { outcome: "refused" } });
    });

    it("override: writes its intent row before the GitHub write", async () => {
      const { issueId } = await seedReleasable("none");
      let intentRowsAtWrite = -1;
      installReleaseTransport();
      const original = mockGhFetch.getMockImplementation()!;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes("/statuses/") && init?.method === "POST") {
          intentRowsAtWrite = (await overrideRows("issue.merge_release_override_requested")).length;
        }
        return original(url, init);
      });

      const res = await request(app).post(overridePath(issueId)).send({ headSha: HEAD_SHA, overrideReason: OVERRIDE_REASON });

      expect(res.status).toBe(200);
      expect(intentRowsAtWrite).toBe(1);
    });

    it("override: requires a written reason in its own field, and refuses the default route's field", async () => {
      const { issueId } = await seedReleasable("none");
      for (const body of [
        { headSha: HEAD_SHA },
        { headSha: HEAD_SHA, overrideReason: "" },
        { headSha: HEAD_SHA, overrideReason: "ok" },
        { headSha: HEAD_SHA, reason: OVERRIDE_REASON },
        { headSha: HEAD_SHA, reason: RELEASE_REASON, overrideReason: OVERRIDE_REASON },
      ]) {
        const res = await request(app).post(overridePath(issueId)).send(body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect(await overrideRows("issue.merge_release_override_requested")).toEqual([]);
    });

    it("override: refused for a member who is not an owner or admin, and for an agent, with no GitHub call", async () => {
      const { companyId, issueId, reviewerAgentId } = await seedReleasable("none", { membershipRole: "operator" });
      currentActor = {
        type: "board", userId: USER_ID, companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "operator", status: "active" }], source: "cloud_tenant",
      } as unknown as Express.Request["actor"];
      expect((await request(app).post(overridePath(issueId)).send({ headSha: HEAD_SHA, overrideReason: OVERRIDE_REASON })).status).toBe(403);

      currentActor = { type: "agent", agentId: reviewerAgentId, companyId, source: "agent_key" } as unknown as Express.Request["actor"];
      expect((await request(app).post(overridePath(issueId)).send({ headSha: HEAD_SHA, overrideReason: OVERRIDE_REASON })).status).toBe(403);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("override: keeps the certified-delivery pin", async () => {
      const { issueId } = await seedReleasable("certified");
      await certifyDelivery(issueId, PR_NUMBER + 50);

      const res = await request(app).post(overridePath(issueId)).send({ headSha: HEAD_SHA, overrideReason: OVERRIDE_REASON });

      expect(res.status).toBe(409);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    // ---- Live PR checks before any already-approved answer; head moved after the write; at-most-once; thrown prerequisites ----

    it.each([
      ["a stale head", { liveHead: OTHER_HEAD }],
      ["a draft PR", { draft: true }],
      ["a closed PR", { state: "closed" }],
      ["a merged PR", { merged: true, state: "closed" }],
      ["a PR that left the bound branch", { liveBranch: FOREIGN_BRANCH }],
    ])("does not answer already_approved for %s: the live PR is checked first", async (_name, transport) => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ ...transport, statuses: [approvedRow("success", CONTROL_PLANE_CREATOR)] });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("refused");
      expect(statusWrites()).toEqual([]);
    });

    it("reports a head that moved after the write as stale, not as a release", async () => {
      const { issueId } = await seedReleasable();
      let head = HEAD_SHA;
      installReleaseTransport({ liveHeadNow: () => head, postStatus: () => { head = OTHER_HEAD; return { ok: true, status: 201 }; } });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("stale");
      expect(res.body.message).toContain("head-moved-after-write");
      // The success written to the old head is superseded by a failure, so no success remains on it.
      const writes = statusWrites();
      expect(writes).toHaveLength(2);
      expect(writes.map(([url]) => url)).toEqual([
        `https://api.github.com/repos/${OWNER}/${REPO}/statuses/${HEAD_SHA}`,
        `https://api.github.com/repos/${OWNER}/${REPO}/statuses/${HEAD_SHA}`,
      ]);
      expect(JSON.parse(writes[0]![1].body as string)).toMatchObject({ state: "success", context: "paperclip/approved" });
      expect(JSON.parse(writes[1]![1].body as string)).toMatchObject({ state: "failure", context: "paperclip/approved" });
      expect(await releaseLogRows()).toEqual([]);
      expect((await outcomeRows())[0]).toMatchObject({ details: { outcome: "stale" } });
    });

    it("answers released when the PR merged at the released head right after the write: confirmed, no failure status", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ afterWrite: { state: "closed", merged: true } });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: "released", headSha: HEAD_SHA });
      const writes = statusWrites();
      expect(writes).toHaveLength(1);
      expect(JSON.parse(writes[0]![1].body as string)).toMatchObject({ state: "success", context: "paperclip/approved" });
      expect(await releaseLogRows()).toHaveLength(1);
      expect(await releaseConfirmationOf(issueId)).toMatchObject({ headSha: HEAD_SHA, statusId: "1" });
    });

    it.each([
      ["a different head", { state: "closed", merged: true, sha: OTHER_HEAD }],
      ["a different branch", { state: "closed", merged: true, ref: FOREIGN_BRANCH }],
    ])("still reports stale when the PR merged right after the write at %s", async (_name, afterWrite) => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ afterWrite });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("stale");
      const writes = statusWrites();
      expect(writes).toHaveLength(2);
      expect(JSON.parse(writes[1]![1].body as string)).toMatchObject({ state: "failure", context: "paperclip/approved" });
      expect(await releaseLogRows()).toEqual([]);
      expect(await releaseConfirmationOf(issueId)).toBeUndefined();
    });

    it("fails closed when the head cannot be re-read after the write: failed outcome, no release row", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ prReadFailsAfterWrite: true });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("failed");
      expect(res.body.message).toContain("post_write_pr_read");
      // The success that could not be confirmed is voided, so nothing can consume it.
      const writes = statusWrites();
      expect(writes).toHaveLength(2);
      expect(JSON.parse(writes[0]![1].body as string)).toMatchObject({ state: "success" });
      expect(JSON.parse(writes[1]![1].body as string)).toMatchObject({ state: "failure", context: "paperclip/approved" });
      expect(res.body.message).toContain("voided");
      expect(await releaseLogRows()).toEqual([]);
      expect((await outcomeRows())[0]).toMatchObject({ details: { outcome: "failed" } });
    });

    it("serializes concurrent releases of one head: one status write, the other answers already_approved", async () => {
      const { issueId } = await seedReleasable();
      let written = false;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
          return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
        }
        if (url.includes("/statuses/") && init?.method === "POST") {
          await new Promise((resolve) => setTimeout(resolve, 200));
          written = true;
          return createMockResponse({ id: 1 }, true, 201);
        }
        if (url.includes("/statuses/")) return createMockResponse(written ? [approvedRow("success", CONTROL_PLANE_CREATOR)] : []);
        throw new Error(`Unexpected release request: ${url}`);
      });

      const send = () => request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      const [a, b] = await Promise.all([send(), send()]);

      expect([a.body.outcome, b.body.outcome].sort()).toEqual(["already_approved", "released"]);
      expect(statusWrites()).toHaveLength(1);
      expect(await releaseLogRows()).toHaveLength(1);
    });

    it("records a failed outcome row, tied to the intent row, when a publish prerequisite throws", async () => {
      const { issueId } = await seedReleasable();
      mockResolveControlPlaneToken.mockRejectedValue(new Error("secret store unreachable"));

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("failed");
      expect(res.body.message).toContain("status:failed:internal");
      const [intent] = await requestRows();
      expect((await outcomeRows())[0]).toMatchObject({ details: { outcome: "failed", intentId: intent!.id } });
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("writes the status without a placeholder target_url", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();

      await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(JSON.parse(statusWrites()[0]![1].body as string)).not.toHaveProperty("target_url");
    });


    // ---- G1: the default route must establish a real completed ladder ----

    async function expectLadderRefused(issueId: string) {
      installReleaseTransport();
      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      expect(res.status).toBe(409);
      expect(JSON.stringify(res.body)).toMatch(/no completed approving ladder or certified delivery/);
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect(statusWrites()).toEqual([]);
      expect(await requestRows()).toEqual([]);
    }

    it("refuses a ladder with no stages: an empty policy is not a completed ladder", async () => {
      const { issueId } = await seedReleasable("ladder");
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      await db.update(issues).set({
        executionPolicy: { ...(issue!.executionPolicy as Record<string, unknown>), stages: [] },
        executionState: { ...(issue!.executionState as Record<string, unknown>), completedStageIds: [] },
      }).where(eq(issues.id, issueId));
      await expectLadderRefused(issueId);
    });

    it("refuses a card with no execution policy", async () => {
      const { issueId } = await seedReleasable("ladder");
      await db.update(issues).set({ executionPolicy: null }).where(eq(issues.id, issueId));
      await expectLadderRefused(issueId);
    });

    it("refuses a completed stage that has no decision row", async () => {
      const { issueId } = await seedReleasable("ladder", { seedDecision: false });
      await expectLadderRefused(issueId);
    });

    it("refuses a stage decided by the return assignee (self-approval)", async () => {
      const { issueId } = await seedReleasable("ladder", { returnAssigneeDecides: true });
      await expectLadderRefused(issueId);
    });

    it("refuses a ladder that records a skipped stage as completed", async () => {
      const { issueId } = await seedReleasable("ladder", { skippedStageIds: [STAGE_ID] });
      await expectLadderRefused(issueId);
    });

    it("refuses a ladder whose card is not done", async () => {
      const { issueId } = await seedReleasable("ladder");
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));
      await expectLadderRefused(issueId);
    });

    // ---- Eligibility and target are re-checked inside the publication lock ----

    it.each([
      ["the card is cancelled", async (issueId: string) => { await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, issueId)); }],
      ["the approving decision is reversed", async (issueId: string) => {
        const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
        await db.update(issues).set({ executionState: { ...(issue!.executionState as Record<string, unknown>), lastDecisionOutcome: "changes_requested" } }).where(eq(issues.id, issueId));
      }],
      ["the delivery binding is retargeted", async (issueId: string) => {
        await bindDelivery(issueId, { prNumber: PR_NUMBER + 1, prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER + 1}` });
      }],
    ])("refuses with no write when, after the first read, %s", async (_name, mutate) => {
      const { issueId } = await seedReleasable("ladder");
      installReleaseTransport({ onStatusRead: () => mutate(issueId) });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("refused");
      expect(res.body.message).toContain("eligibility-changed");
      expect(statusWrites()).toEqual([]);
    });

    it("does not answer already_approved when the head moves during the status lookup", async () => {
      const { issueId } = await seedReleasable();
      let head = HEAD_SHA;
      installReleaseTransport({
        liveHeadNow: () => head,
        statuses: [approvedRow("success", CONTROL_PLANE_CREATOR)],
        onStatusRead: () => { head = OTHER_HEAD; },
      });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("refused");
      expect(res.body.message).toContain("head-mismatch");
      expect(statusWrites()).toEqual([]);
    });


    // ---- Round 4: every required stage's LATEST decision must be an attributed approval by a non-author ----

    const stageDecisionRows = async (issueId: string) =>
      db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));

    it("refuses a ladder whose only stage decision was overwritten with a rejection", async () => {
      const { issueId } = await seedReleasable("ladder");
      await db.update(issueExecutionDecisions).set({ outcome: "changes_requested" }).where(eq(issueExecutionDecisions.issueId, issueId));
      await expectLadderRefused(issueId);
    });

    it("refuses a ladder whose latest stage decision is a newer rejection", async () => {
      const { issueId, companyId, reviewerAgentId } = await seedReleasable("ladder");
      await db.insert(issueExecutionDecisions).values({
        companyId, issueId, stageId: STAGE_ID, stageType: "approval", actorAgentId: reviewerAgentId, actorUserId: null,
        outcome: "changes_requested", body: "Rejected", createdAt: new Date(Date.now() + 60_000), updatedAt: new Date(Date.now() + 60_000),
      });
      await expectLadderRefused(issueId);
    });

    it("refuses a ladder whose latest stage decision is unattributed", async () => {
      const { issueId } = await seedReleasable("ladder");
      await db.update(issueExecutionDecisions).set({ actorAgentId: null, actorUserId: null }).where(eq(issueExecutionDecisions.issueId, issueId));
      await expectLadderRefused(issueId);
    });

    it("refuses a self-approval that the single resolved principal would miss (the return user, shadowed by a policy return agent)", async () => {
      const { issueId } = await seedReleasable("ladder");
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      await db.update(issues).set({
        executionState: { ...(issue!.executionState as Record<string, unknown>), returnAssignee: { type: "user", userId: USER_ID } },
      }).where(eq(issues.id, issueId));
      await db.update(issueExecutionDecisions).set({ actorAgentId: null, actorUserId: USER_ID }).where(eq(issueExecutionDecisions.issueId, issueId));
      await expectLadderRefused(issueId);
    });

    it("answers 409, not 500, for a malformed null stage in the policy", async () => {
      const { issueId } = await seedReleasable("ladder");
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      await db.update(issues).set({
        executionPolicy: { ...(issue!.executionPolicy as Record<string, unknown>), stages: [null] },
      }).where(eq(issues.id, issueId));
      await expectLadderRefused(issueId);
    });

    it("refuses with no write when, after the first read, the approving stage decision is reversed", async () => {
      const { issueId } = await seedReleasable("ladder");
      installReleaseTransport({
        onStatusRead: async () => { await db.update(issueExecutionDecisions).set({ outcome: "changes_requested" }).where(eq(issueExecutionDecisions.issueId, issueId)); },
      });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.message).toContain("eligibility-changed");
      expect(statusWrites()).toEqual([]);
      expect((await stageDecisionRows(issueId)).length).toBe(1);
    });

    // ---- Round 4: revalidation must not need a second root-pool connection while it holds the lock connection ----

    it.each([1, 2])("completes concurrent releases on a pool of %i connection(s) without deadlocking", async (poolSize) => {
      const { issueId } = await seedReleasable("ladder");
      const smallDb = createDb(tempDb!.connectionString, { maxConnections: poolSize });
      const smallApp = express();
      smallApp.use(express.json());
      smallApp.use((req, _res, next) => { req.actor = currentActor; next(); });
      smallApp.use("/api", issueRoutes(smallDb, {} as any));
      smallApp.use(errorHandler);
      let written = false;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
          return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
        }
        if (url.includes("/statuses/") && init?.method === "POST") {
          await new Promise((resolve) => setTimeout(resolve, 100));
          written = true;
          return createMockResponse({ id: 1 }, true, 201);
        }
        if (url.includes("/statuses/")) return createMockResponse(written ? [approvedRow("success", CONTROL_PLANE_CREATOR)] : []);
        throw new Error(`Unexpected release request: ${url}`);
      });

      const send = () => request(smallApp).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`releases deadlocked on a pool of ${poolSize}`)), 12_000));
      const responses = await Promise.race([Promise.all([send(), send(), send()]), timeout]);

      expect(responses.map((res) => res.body.outcome).sort()).toEqual(["already_approved", "already_approved", "released"]);
      expect(statusWrites()).toHaveLength(1);
    }, 20_000);

    // ---- Round 4: a head that stops being the live, open, non-draft head right after the write is not a release ----

    it("answers stale and marks the status failed when the PR is turned into a draft right after the write", async () => {
      const { issueId } = await seedReleasable();
      let draft = false;
      installReleaseTransport({ draftNow: () => draft, postStatus: (call) => { if (call === 1) draft = true; return { ok: true, status: 201 }; } });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("stale");
      expect(statusWrites()).toHaveLength(2);
      expect(JSON.parse(statusWrites()[1]![1].body as string)).toMatchObject({ state: "failure" });
      expect(await releaseLogRows()).toEqual([]);
    });

    // ---- Round 4: a failed outcome insert is reported, not hidden ----

    it("tells the caller the outcome audit row was recorded", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.auditRecorded).toBe(true);
    });

    it("tells the caller when the outcome audit row could not be recorded", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();
      await db.execute(sql.raw(
        "alter table activity_log add constraint merge_release_round4_outcome_audit_failure check (action <> 'issue.merge_release') not valid",
      ));
      try {
        const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
        expect(res.status).toBe(200);
        expect(res.body.outcome).toBe("released");
        expect(res.body.auditRecorded).toBe(false);
      } finally {
        await db.execute(sql.raw("alter table activity_log drop constraint merge_release_round4_outcome_audit_failure"));
      }
    });


    // ---- Round 5: decision provenance ----

    const stageDecisionOf = async (issueId: string) => (await stageDecisionRows(issueId))[0]!;
    async function addUser(userId: string) {
      const now = new Date();
      await db.insert(authUsers).values({ id: userId, name: userId, email: `${userId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now }).onConflictDoNothing();
    }
    async function addMember(companyId: string, userId: string, status = "active", opts: { withUser?: boolean } = {}) {
      if (opts.withUser !== false) await addUser(userId);
      await db.insert(companyMemberships).values({
        companyId, principalType: "user", principalId: userId, status, membershipRole: "member", updatedAt: new Date(),
      });
    }
    async function decideBy(issueId: string, actor: { actorAgentId?: string | null; actorUserId?: string | null }) {
      await db.update(issueExecutionDecisions)
        .set({ actorAgentId: actor.actorAgentId ?? null, actorUserId: actor.actorUserId ?? null })
        .where(eq(issueExecutionDecisions.issueId, issueId));
    }

    it("refuses an approval by a user who is not a member of the card's company", async () => {
      const { issueId } = await seedReleasable("ladder");
      await decideBy(issueId, { actorUserId: "ghost-user" });
      await expectLadderRefused(issueId);
    });

    it("refuses an approval by a user whose membership was removed", async () => {
      const { issueId, companyId } = await seedReleasable("ladder");
      await addMember(companyId, "former-reviewer", "removed");
      await decideBy(issueId, { actorUserId: "former-reviewer" });
      await expectLadderRefused(issueId);
    });

    it("refuses an approval by a user who is only a member of another company", async () => {
      const { issueId } = await seedReleasable("ladder");
      const otherCompanyId = randomUUID();
      await db.insert(companies).values({ id: otherCompanyId, name: "Other Co", issuePrefix: "OTH", requireBoardApprovalForNewAgents: false });
      await addMember(otherCompanyId, "foreign-reviewer");
      await decideBy(issueId, { actorUserId: "foreign-reviewer" });
      await expectLadderRefused(issueId);
    });

    it("refuses an approval by an agent of another company, and by a terminated agent", async () => {
      const { issueId, companyId } = await seedReleasable("ladder");
      const otherCompanyId = randomUUID();
      await db.insert(companies).values({ id: otherCompanyId, name: "Other Co", issuePrefix: "OTH", requireBoardApprovalForNewAgents: false });
      const agentRow = (id: string, forCompany: string, status: string) => ({
        id, companyId: forCompany, name: `Agent ${status}`, role: "engineer", status, adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
      const foreignAgent = randomUUID();
      const terminatedAgent = randomUUID();
      await db.insert(agents).values([agentRow(foreignAgent, otherCompanyId, "active"), agentRow(terminatedAgent, companyId, "terminated")]);

      await decideBy(issueId, { actorAgentId: foreignAgent });
      await expectLadderRefused(issueId);
      mockGhFetch.mockReset();
      await decideBy(issueId, { actorAgentId: terminatedAgent });
      await expectLadderRefused(issueId);
    });

    // Round 11: a paused agent keeps its ordinary approval, but inside the head-bound release it lapses.
    it("refuses a release whose approving agent is paused", async () => {
      const { issueId, companyId } = await seedReleasable("ladder");
      const pausedAgent = randomUUID();
      await db.insert(agents).values({
        id: pausedAgent, companyId, name: "Agent paused", role: "engineer", status: "paused", adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
      await decideBy(issueId, { actorAgentId: pausedAgent });
      await expectLadderRefused(issueId);
    });

    it("refuses an approval by the card's creator, even when that user is an active member", async () => {
      const { issueId } = await seedReleasable("ladder");
      await decideBy(issueId, { actorUserId: USER_ID });
      await expectLadderRefused(issueId);
    });

    it("releases a ladder approved by a current member who did not author the work", async () => {
      const { issueId, companyId } = await seedReleasable("ladder");
      await addMember(companyId, "second-reviewer");
      await decideBy(issueId, { actorUserId: "second-reviewer" });
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe("released");
    });

    it("refuses when a rejection and an approval of a stage share a timestamp, whatever their ids", async () => {
      const { issueId, companyId, reviewerAgentId } = await seedReleasable("ladder");
      const seeded = await stageDecisionOf(issueId);
      await db.delete(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
      const at = new Date(seeded.createdAt);
      const base = { companyId, issueId, stageId: STAGE_ID, stageType: "approval", actorAgentId: reviewerAgentId, actorUserId: null, createdAt: at, updatedAt: at };
      await db.insert(issueExecutionDecisions).values([
        { ...base, id: "ffffffff-ffff-4fff-8fff-ffffffffffff", outcome: "approved", body: "Approved" },
        { ...base, id: "00000000-0000-4000-8000-000000000001", outcome: "changes_requested", body: "Rejected" },
      ]);
      await expectLadderRefused(issueId);
    });

    // Round 9: decisions of a stage that share the newest instant are never ordered by id or by a card-wide
    // pointer: unless every one of them is an eligible approval, the stage is refused in either id order.
    describe.each([
      ["the approval has the larger id", "ffffffff-ffff-4fff-8fff-ffffffffffff", "00000000-0000-4000-8000-000000000001"],
      ["the approval has the smaller id", "00000000-0000-4000-8000-000000000001", "ffffffff-ffff-4fff-8fff-ffffffffffff"],
    ])("a rejection and an approval of a stage at the same instant (%s)", (_name, approvalId, rejectionId) => {
      const seedTie = async (lastDecisionId: string | null) => {
        const { issueId, companyId, reviewerAgentId } = await seedReleasable("ladder");
        const seeded = await stageDecisionOf(issueId);
        await db.delete(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
        const at = new Date(seeded.createdAt);
        const base = { companyId, issueId, stageId: STAGE_ID, stageType: "approval", actorAgentId: reviewerAgentId, actorUserId: null, createdAt: at, updatedAt: at };
        await db.insert(issueExecutionDecisions).values([
          { ...base, id: approvalId, outcome: "approved", body: "Approved" },
          { ...base, id: rejectionId, outcome: "changes_requested", body: "Rejected" },
        ]);
        const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
        await db.update(issues).set({ executionState: { ...row!.executionState, lastDecisionId } }).where(eq(issues.id, issueId));
        return issueId;
      };

      it.each([["names the approval", approvalId], ["names the rejection", rejectionId], ["is absent", null]])(
        "is refused when the card's last-decision pointer %s", async (_label, pointer) => {
          await expectLadderRefused(await seedTie(pointer));
        },
      );
    });

    // The shared integrity helper picks a representative of a tie by id; the release answer must not follow it.
    it.each([
      ["the author's approval has the larger id", "ffffffff-ffff-4fff-8fff-ffffffffffff", "00000000-0000-4000-8000-000000000001"],
      ["the author's approval has the smaller id", "00000000-0000-4000-8000-000000000001", "ffffffff-ffff-4fff-8fff-ffffffffffff"],
    ])("refuses an author's approval and an eligible approval at the same instant in either id order (%s)", async (_name, authorDecisionId, reviewerDecisionId) => {
      const { issueId, companyId, reviewerAgentId } = await seedReleasable("ladder");
      const seeded = await stageDecisionOf(issueId);
      await db.delete(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
      const at = new Date(seeded.createdAt);
      const base = { companyId, issueId, stageId: STAGE_ID, stageType: "approval", outcome: "approved", body: "Approved", createdAt: at, updatedAt: at };
      await db.insert(issueExecutionDecisions).values([
        { ...base, id: authorDecisionId, actorAgentId: null, actorUserId: USER_ID },
        { ...base, id: reviewerDecisionId, actorAgentId: reviewerAgentId, actorUserId: null },
      ]);
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      await db.update(issues).set({ executionState: { ...row!.executionState, lastDecisionId: reviewerDecisionId } }).where(eq(issues.id, issueId));
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(statusWrites()).toEqual([]);
    });

    // ---- Round 5: bounded deadlines on the release path ----

    let lateChecks = new AbortController();
    beforeEach(() => { lateChecks = new AbortController(); });
    afterEach(() => { lateChecks.abort(); });
    const directRelease = async (companyId: string, { dbOverride, ...extra }: Record<string, unknown> = {}) =>
      publishHeadBoundRelease((dbOverride as Db | undefined) ?? db, companyId, { owner: OWNER, repo: REPO, number: PR_NUMBER }, {
        headSha: HEAD_SHA, description: "released by user:u for x: reason", expectedBranch: DELIVERY_BRANCH,
        revalidate: async () => ({ ok: true, target: { owner: OWNER, repo: REPO, number: PR_NUMBER, branch: DELIVERY_BRANCH } }),
        confirmedStatusId: async () => null,
        recordConfirmation: async () => undefined,
        afterAnswerSignal: lateChecks.signal,
        ...extra,
      } as never);

    // Round 8 (R7-AUTH): the card's authority is checked again after the status is written.
    it("voids the status and records nothing when the card stops being eligible while the write is in flight", async () => {
      const { companyId } = await seedReleasable();
      installReleaseTransport();
      let checks = 0;
      let confirmed = 0;
      const outcome = await directRelease(companyId, {
        // Eligible at the two pre-write checks, revoked at the one after the write.
        revalidate: async () => (++checks <= 2
          ? { ok: true, target: { owner: OWNER, repo: REPO, number: PR_NUMBER, branch: DELIVERY_BRANCH } }
          : { ok: false, reason: "the review decision was reversed" }),
        recordConfirmation: async () => { confirmed += 1; },
      });

      expect(outcome.kind).toBe("stale");
      expect(outcome.message).toContain("eligibility-changed-after-write");
      expect(outcome.message).toContain("voided by a failure status");
      expect(confirmed).toBe(0);
      const bodies = statusWrites().map(([, init]) => JSON.parse(String(init?.body)).state);
      expect(bodies).toEqual(["success", "failure"]);
    });

    // Round 11: a commit status has no compare-and-set, so a status write that GitHub accepts after the release
    // gave up on it can land on top of its void. When it does, it is voided again.
    describe("a status write that lands after the release gave up on it", () => {
      const CONTROL_PLANE = { id: 317012809, login: "tea-core[bot]" };
      type Landed = { id: number; context: string; state: string; description: string; creator: typeof CONTROL_PLANE };
      function heldFirstSuccess() {
        const landed: Landed[] = [];
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        let counter = 100;
        let heldOnce = false;
        mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
            return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
          }
          if (url.includes("/statuses/") && init?.method === "POST") {
            const body = JSON.parse(String(init.body));
            if (body.context !== "paperclip/approved") return createMockResponse({ id: 99 }, true, 201);
            counter += 1;
            const id = counter;
            if (body.state === "success" && !heldOnce) { heldOnce = true; await held; } // accepted by GitHub, answered late
            landed.unshift({ id, context: body.context, state: body.state, description: body.description, creator: CONTROL_PLANE });
            return createMockResponse({ id }, true, 201);
          }
          if (url.includes("/statuses/")) return createMockResponse(landed);
          throw new Error(`Unexpected release request: ${url}`);
        });
        return { landed, release };
      }

      it("writes a compensating failure when the abandoned success lands on top of the void", async () => {
        const { companyId } = await seedReleasable();
        const { landed, release } = heldFirstSuccess();

        const outcome = await directRelease(companyId, { deadlines: { totalMs: 5000, fetchMs: 150, compensationMs: 2000 }, retryDelayMs: 10 });
        expect(outcome.kind).toBe("failed");
        expect(landed[0]?.state).toBe("failure");

        release();
        expect(await eventually(async () => landed.length === 3 && landed[0]?.state === "failure")).toBe(true);
        expect(landed.map((status) => status.state)).toEqual(["failure", "success", "failure"]);
        expect(markerWrites()).toEqual([]);
      }, 20_000);

      it("leaves a newer status alone when something newer than the late success is already on the head", async () => {
        const { companyId } = await seedReleasable();
        const { landed, release } = heldFirstSuccess();

        await directRelease(companyId, { deadlines: { totalMs: 5000, fetchMs: 150, compensationMs: 2000 }, retryDelayMs: 10 });
        // A newer status from another release lands before the abandoned one answers, and GitHub lists it first.
        const newer = { id: 500, context: "paperclip/approved", state: "success", description: "released by user:other", creator: CONTROL_PLANE };
        const originalGet = mockGhFetch.getMockImplementation()!;
        mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url.includes("/statuses/") && init?.method !== "POST") return createMockResponse([newer, ...landed]);
          return originalGet(url, init);
        });
        release();
        await new Promise((resolve) => setTimeout(resolve, 600));

        expect(landed.map((status) => status.state)).toEqual(["success", "failure"]);
      }, 20_000);
    });

    describe("a status write aborted locally that GitHub accepts later", () => {
      const CONTROL_PLANE = { id: 317012809, login: "tea-core[bot]" };
      type Landed = { id: number; context: string; state: string; description: string; creator: typeof CONTROL_PLANE };
      function abortedFirstSuccess() {
        const landed: Landed[] = [];
        let counter = 100;
        let aborted: { description: string } | null = null;
        let abortedOnce = false;
        mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
            return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
          }
          if (url.includes("/statuses/") && init?.method === "POST") {
            const body = JSON.parse(String(init.body));
            if (body.context !== "paperclip/approved") return createMockResponse({ id: 99 }, true, 201);
            if (body.state === "success" && !abortedOnce) {
              abortedOnce = true;
              aborted = { description: body.description };
              await new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
            }
            counter += 1;
            landed.unshift({ id: counter, context: body.context, state: body.state, description: body.description, creator: CONTROL_PLANE });
            return createMockResponse({ id: counter }, true, 201);
          }
          if (url.includes("/statuses/")) return createMockResponse(landed);
          throw new Error(`Unexpected release request: ${url}`);
        });
        const land = (description?: string) => {
          counter += 1;
          landed.unshift({ id: counter, context: "paperclip/approved", state: "success", description: description ?? aborted!.description, creator: CONTROL_PLANE });
        };
        return { landed, land };
      }

      it("voids the release's own success that lands on top of the void after the abort", async () => {
        const { companyId } = await seedReleasable();
        const { landed, land } = abortedFirstSuccess();

        const outcome = await directRelease(companyId, { deadlines: { totalMs: 5000, fetchMs: 150, compensationMs: 1000 }, retryDelayMs: 10 });
        expect(outcome.kind).toBe("failed");
        expect(landed[0]?.state).toBe("failure");

        land();
        expect(landed[0]?.state).toBe("success");
        expect(await eventually(async () => landed[0]?.state === "failure")).toBe(true);
        expect(markerWrites()).toEqual([]);
      }, 20_000);

      it("never voids the success of a slow second attempt that goes on to confirm", async () => {
        const { companyId } = await seedReleasable();
        const landed: Landed[] = [];
        let counter = 100;
        let approvalPosts = 0;
        mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
            return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
          }
          if (url.includes("/statuses/") && init?.method === "POST") {
            const body = JSON.parse(String(init.body));
            if (body.context !== "paperclip/approved") return createMockResponse({ id: 99 }, true, 201);
            approvalPosts += 1;
            if (approvalPosts === 1) throw new TypeError("fetch failed: ECONNRESET");
            counter += 1;
            landed.unshift({ id: counter, context: body.context, state: body.state, description: body.description, creator: CONTROL_PLANE });
            return createMockResponse({ id: counter }, true, 201);
          }
          if (url.includes("/statuses/")) return createMockResponse(landed);
          throw new Error(`Unexpected release request: ${url}`);
        });

        const outcome = await directRelease(companyId, {
          deadlines: { totalMs: 5000, fetchMs: 150, compensationMs: 300 },
          retryDelayMs: 10,
          // Confirmation is slow: the 150 ms and 300 ms re-checks of a retried write would run before it.
          recordConfirmation: async () => { await new Promise((resolve) => setTimeout(resolve, 600)); },
        });
        await new Promise((resolve) => setTimeout(resolve, 700));

        expect(outcome.kind).toBe("released");
        expect(landed.map((status) => status.state)).toEqual(["success"]);
      }, 20_000);

      it("leaves a landed status with another description alone", async () => {
        const { companyId } = await seedReleasable();
        const { landed, land } = abortedFirstSuccess();

        await directRelease(companyId, { deadlines: { totalMs: 5000, fetchMs: 150, compensationMs: 600 }, retryDelayMs: 10 });
        land("released by user:other");
        await new Promise((resolve) => setTimeout(resolve, 1200));

        expect(landed.map((status) => status.state)).toEqual(["success", "failure"]);
      }, 20_000);
    });

    // Round 13 (R10-DEADLINE-POST): the late-success cells, crossing the layers. The statuses the head carries at each
    // moment (newest first) are given to the REAL consumer, scripts/ci/check-paperclip-approved.sh, in both modes
    // (PAPERCLIP_CARD_WAIVER_RETIRED unset = OFF, 1 = ON). A success the release did not confirm must be refused at every
    // moment, however late it lands; a confirmed release must be accepted. SUP_20772_CONTROL_SCRIPT (a script path, e.g.
    // the previous head's) is run on the same snapshots and its exit codes recorded, to show the cells tell the two apart.
    describe("a late provider success, judged by the real CI consumer", () => {
      const CONTROL_PLANE = { id: 317012809, login: "tea-core[bot]", type: "Bot" };
      const scriptPath = fileURLToPath(new URL("../../../scripts/ci/check-paperclip-approved.sh", import.meta.url));
      const repoRoot = path.resolve(path.dirname(scriptPath), "..", "..");
      const GH_SHIM = [
        "#!/usr/bin/env bash", "set -euo pipefail", 'url=""', 'jqfilter=""',
        'while [ "$#" -gt 0 ]; do', '  case "$1" in', "    api|--slurp|--paginate) ;;", "    -H) shift ;;", '    --jq|-q) shift; jqfilter="$1" ;;', '    *) [ -n "$url" ] || url="$1" ;;', "  esac", "  shift", "done",
        'case "$url" in', '  */statuses*) jq -r "$jqfilter" "$GH_SHIM_DIR/statuses.json" ;;', "  */pulls/*/reviews*) echo '[]' ;;", '  */pulls/*) cat "$GH_SHIM_DIR/pull.json" ;;', '  *) echo "gh shim: unexpected call: $url" >&2; exit 1 ;;', "esac", "",
      ].join("\n");
      const consume = (statuses: unknown[], on: boolean, script = scriptPath) => {
        const dir = mkdtempSync(path.join(tmpdir(), "pc-late-"));
        try {
          writeFileSync(path.join(dir, "pull.json"), JSON.stringify({ head: { sha: HEAD_SHA, ref: "SUP-20772-late" }, title: "", body: "", labels: [], user: { login: "operator", type: "User" } }));
          writeFileSync(path.join(dir, "statuses.json"), JSON.stringify(statuses));
          mkdirSync(path.join(dir, "bin"));
          writeFileSync(path.join(dir, "bin", "gh"), GH_SHIM);
          chmodSync(path.join(dir, "bin", "gh"), 0o755);
          const queueRef = "refs/heads/gh-readonly-queue/fold/tea-patches-v2026.722.0/pr-4242-0123456789abcdef";
          const result = spawnSync("bash", [script, "merge_group"], {
            cwd: repoRoot, encoding: "utf8",
            env: {
              ...process.env, PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, GH_SHIM_DIR: dir, GH_REPO: `${OWNER}/${REPO}`,
              PAPERCLIP_APPROVED_STATUS_CREATOR_ID: String(CONTROL_PLANE.id), PAPERCLIP_APPROVED_STATUS_CREATOR_LOGIN: CONTROL_PLANE.login,
              PAPERCLIP_CARD_WAIVER_RETIRED: on ? "1" : "", GITHUB_REF: queueRef, GITHUB_REF_NAME: queueRef.replace("refs/heads/", ""),
            },
          });
          return result.status;
        } finally { rmSync(dir, { recursive: true, force: true }); }
      };
      const evidence: Array<Record<string, unknown>> = [];
      const verdicts = (cell: string, statuses: unknown[], extra: Record<string, unknown> = {}) => {
        const control = process.env.SUP_20772_CONTROL_SCRIPT;
        const row = {
          cell, ...extra, newest: (statuses[0] as { state?: string } | undefined)?.state ?? null,
          switchOffExit: consume(statuses, false), switchOnExit: consume(statuses, true),
          ...(control ? { controlSwitchOffExit: consume(statuses, false, control), controlSwitchOnExit: consume(statuses, true, control) } : {}),
        };
        evidence.push(row);
        return row;
      };
      afterAll(async () => {
        const dir = process.env.SUP_20772_EVIDENCE_DIR;
        if (!dir || evidence.length === 0) return;
        const { mkdir, writeFile } = await import("node:fs/promises");
        await mkdir(dir, { recursive: true });
        await writeFile(`${dir}/late-success-cells.json`, `${JSON.stringify({ measuredAt: new Date().toISOString(), cells: evidence }, null, 2)}\n`);
      });
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const asStatus = (landed: Array<Record<string, unknown>>) => landed.map((status) => ({ ...status, creator: CONTROL_PLANE }));

      type Landed = Record<string, unknown> & { id: number; context: string; state: string; description: string };
      function provider(opts: { holdFirstSuccess?: "held" | "aborted"; unreadableStatusReads?: () => boolean } = {}) {
        const landed: Landed[] = [];
        const snapshots: Landed[][] = [];
        let counter = 100;
        let firstSuccess = true;
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        let abortedDescription = "";
        mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url.endsWith(`/pulls/${PR_NUMBER}`)) return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
          if (url.includes("/statuses/") && init?.method === "POST") {
            const body = JSON.parse(String(init.body));
            counter += 1;
            const id = counter;
            if (body.context === "paperclip/approved" && body.state === "success" && firstSuccess && opts.holdFirstSuccess) {
              firstSuccess = false;
              abortedDescription = body.description;
              if (opts.holdFirstSuccess === "held") await held;
              else { await new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))); }
              if (opts.holdFirstSuccess === "held") {
                landed.unshift({ id, context: body.context, state: body.state, description: body.description, creator: CONTROL_PLANE });
                snapshots.push(landed.map((status) => ({ ...status })));
              }
              return createMockResponse({ id }, true, 201);
            }
            landed.unshift({ id, context: body.context, state: body.state, description: body.description, creator: CONTROL_PLANE });
            return createMockResponse({ id }, true, 201);
          }
          if (url.includes("/statuses/")) {
            if (opts.unreadableStatusReads?.()) throw new TypeError("fetch failed: ECONNRESET");
            return createMockResponse(landed);
          }
          throw new Error(`Unexpected release request: ${url}`);
        });
        const land = () => {
          counter += 1;
          landed.unshift({ id: counter, context: "paperclip/approved", state: "success", description: abortedDescription, creator: CONTROL_PLANE });
          snapshots.push(landed.map((status) => ({ ...status })));
        };
        return { landed, snapshots, release, land };
      }

      for (const delayMs of [0, 100, 1000, 2000, 5000]) {
        it(`a success GitHub accepted lands ${delayMs} ms after the 409: refused while newest and after the void`, async () => {
          const { companyId } = await seedReleasable();
          const { landed, snapshots, release } = provider({ holdFirstSuccess: "held" });

          const outcome = await directRelease(companyId, { deadlines: { totalMs: 5000, fetchMs: 150, compensationMs: 2000 }, retryDelayMs: 10 });
          expect(outcome.kind).toBe("failed");
          await sleep(delayMs);
          release();
          expect(await eventually(async () => landed.length === 3 && landed[0]?.state === "failure", 4000)).toBe(true);

          const atLanding = verdicts(`late success, ${delayMs} ms after the answer, at landing`, asStatus(snapshots[0]!), { delayMs });
          const afterVoid = verdicts(`late success, ${delayMs} ms after the answer, after the void`, asStatus(landed), { delayMs });
          expect(markerWrites()).toEqual([]);
          for (const row of [atLanding, afterVoid]) {
            expect(row.switchOffExit).not.toBe(0);
            expect(row.switchOnExit).not.toBe(0);
          }
        }, 30_000);
      }

      it("a success that lands after BOTH re-checks saw the void stays the newest status and is still refused (unknown state beyond the re-checks)", async () => {
        const { companyId } = await seedReleasable();
        const { landed, snapshots, land } = provider({ holdFirstSuccess: "aborted" });

        const outcome = await directRelease(companyId, { deadlines: { totalMs: 5000, fetchMs: 150, compensationMs: 600 }, retryDelayMs: 10 });
        expect(outcome.kind).toBe("failed");
        await sleep(1500); // the 150 ms and 600 ms re-checks have both run and found the void
        land();
        await sleep(1200);

        // Nothing re-voids it (the re-checks are over): this is the stated residual, closed by the consumer, not the producer.
        expect(landed[0]?.state).toBe("success");
        const row = verdicts("unknown beyond the re-checks: success lands after both re-checks", asStatus(snapshots[0]!));
        expect(row.switchOffExit).not.toBe(0);
        expect(row.switchOnExit).not.toBe(0);
        expect(markerWrites()).toEqual([]);
      }, 30_000);

      it("a re-check that cannot read the head's statuses fails closed, and a success landing later is still refused", async () => {
        const { companyId } = await seedReleasable();
        let unreadable = false;
        const { landed, snapshots, land } = provider({ holdFirstSuccess: "aborted", unreadableStatusReads: () => unreadable });

        const outcome = await directRelease(companyId, { deadlines: { totalMs: 5000, fetchMs: 150, compensationMs: 600 }, retryDelayMs: 10 });
        expect(outcome.kind).toBe("failed");
        unreadable = true;
        await sleep(1200);
        unreadable = false;
        land();
        await sleep(300);

        const row = verdicts("unreadable re-check, then a late success", asStatus(snapshots[0]!));
        expect(row.switchOffExit).not.toBe(0);
        expect(row.switchOnExit).not.toBe(0);
        expect(landed.some((status) => status.context === "paperclip/release-confirmed")).toBe(false);
      }, 30_000);

      it("a release the control plane confirmed is accepted in both modes", async () => {
        const { companyId } = await seedReleasable();
        const { landed } = provider();

        const outcome = await directRelease(companyId, { deadlines: { totalMs: 5000, fetchMs: 150, compensationMs: 600 }, retryDelayMs: 10 });
        expect(outcome.kind).toBe("released");
        expect(markerWrites()).toHaveLength(1);

        const row = verdicts("legitimate confirmed release", asStatus(landed));
        expect(landed[0]).toMatchObject({ context: "paperclip/release-confirmed", state: "success" });
        expect(row.switchOffExit).toBe(0);
        expect(row.switchOnExit).toBe(0);
      }, 30_000);
    });

    it("applies statement, lock and idle-in-transaction timeouts to the lock connection", async () => {
      const { companyId } = await seedReleasable();
      installReleaseTransport();
      let seen: Record<string, string> | null = null;

      await directRelease(companyId, {
        revalidate: async (conn: Db) => {
          const rows = await conn.execute(sql`select current_setting('lock_timeout') as lock_timeout, current_setting('statement_timeout') as statement_timeout, current_setting('idle_in_transaction_session_timeout') as idle_in_transaction_session_timeout`);
          seen = (rows as unknown as Array<Record<string, string>>)[0] ?? null;
          return { ok: true, target: { owner: OWNER, repo: REPO, number: PR_NUMBER, branch: DELIVERY_BRANCH } };
        },
      });

      expect(seen).toEqual({ lock_timeout: "20s", statement_timeout: "30s", idle_in_transaction_session_timeout: "3min" });
    });

    it("gives up with a failed outcome, and no GitHub call, when the publication lock cannot be had in time", async () => {
      const { companyId } = await seedReleasable();
      installReleaseTransport();
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let holding!: () => void;
      const isHolding = new Promise<void>((resolve) => { holding = resolve; });
      const holder = db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${releaseLockKey(companyId, OWNER, REPO, HEAD_SHA)}, 0))`);
        holding();
        await held;
      });
      await isHolding;
      try {
        const outcome = await directRelease(companyId, { deadlines: { lockMs: 300 } });
        expect(outcome.kind).toBe("failed");
        expect(outcome.message).toContain("lock_timeout");
        expect(mockGhFetch).not.toHaveBeenCalled();
      } finally {
        release();
        await holder;
      }
    }, 20_000);

    it("gives up on a GitHub read that never answers", async () => {
      const { companyId } = await seedReleasable();
      mockGhFetch.mockImplementation(() => new Promise(() => {}));

      const outcome = await directRelease(companyId, { deadlines: { fetchMs: 200 } });

      expect(outcome.kind).toBe("failed");
      expect(outcome.message).toContain("timeout");
      expect(statusWrites()).toEqual([]);
    }, 20_000);

    it("reports a status write that never answers as failed with an unknown outcome, and does not retry it", async () => {
      const { companyId } = await seedReleasable();
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
          return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
        }
        if (url.includes("/statuses/") && init?.method === "POST") return new Promise(() => {});
        if (url.includes("/statuses/")) return createMockResponse([]);
        throw new Error(`Unexpected release request: ${url}`);
      });

      const outcome = await directRelease(companyId, { deadlines: { fetchMs: 200 } });

      expect(outcome.kind).toBe("failed");
      expect(outcome.message).toContain("status_write");
      expect(outcome.message).toContain("may have been written");
      // The success is never retried, but because it may have been accepted it is voided (here the void
      // does not answer either, which the outcome says).
      const writes = statusWrites();
      expect(writes).toHaveLength(2);
      expect(JSON.parse(String((writes[0]![1] as RequestInit).body)).state).toBe("success");
      expect(JSON.parse(String((writes[1]![1] as RequestInit).body)).state).toBe("failure");
      expect(outcome.message).toContain("could NOT be voided");
    }, 20_000);

    it("answers stale within the deadline when the superseding failure status never answers", async () => {
      const { companyId } = await seedReleasable();
      let posts = 0;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
          return createMockResponse({
            state: "open", merged: false, draft: false,
            head: { sha: posts > 0 ? OTHER_HEAD_SHA : HEAD_SHA, ref: DELIVERY_BRANCH },
          });
        }
        if (url.includes("/statuses/") && init?.method === "POST") {
          posts += 1;
          return posts === 1 ? createMockResponse({ id: 1 }, true, 201) : new Promise(() => {});
        }
        if (url.includes("/statuses/")) return createMockResponse([]);
        throw new Error(`Unexpected release request: ${url}`);
      });

      const outcome = await directRelease(companyId, { deadlines: { fetchMs: 200 } });

      expect(outcome.kind).toBe("stale");
      expect(outcome.message).toContain("could NOT");
      expect(statusWrites()).toHaveLength(2);
    }, 20_000);

    it("answers failed within the deadline when the voiding failure status never answers", async () => {
      const { companyId } = await seedReleasable();
      let posts = 0;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
          if (posts > 0) return createMockResponse({ message: "bad gateway" }, false, 502);
          return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
        }
        if (url.includes("/statuses/") && init?.method === "POST") {
          posts += 1;
          return posts === 1 ? createMockResponse({ id: 1 }, true, 201) : new Promise(() => {});
        }
        if (url.includes("/statuses/")) return createMockResponse([]);
        throw new Error(`Unexpected release request: ${url}`);
      });

      const outcome = await directRelease(companyId, { deadlines: { fetchMs: 200 } });

      expect(outcome.kind).toBe("failed");
      expect(outcome.message).toContain("post_write_pr_read");
      expect(outcome.message).toContain("could NOT be voided");
      expect(statusWrites()).toHaveLength(2);
    }, 20_000);

    // ---- Round 6: decider provenance (active user, no id tie-break, certificate not exempt) ----

    it("refuses an approval by a user with an active membership but no user row", async () => {
      const { issueId, companyId } = await seedReleasable("ladder");
      await addMember(companyId, "ghost-member", "active", { withUser: false });
      await decideBy(issueId, { actorUserId: "ghost-member" });
      await expectLadderRefused(issueId);
    });

    it.each([
      ["the ineligible approval has the larger id", "ffffffff-ffff-4fff-8fff-ffffffffffff", "00000000-0000-4000-8000-000000000001"],
      ["the ineligible approval has the smaller id", "00000000-0000-4000-8000-000000000001", "ffffffff-ffff-4fff-8fff-ffffffffffff"],
    ])("refuses two approvals of a stage at the same instant when one decider is ineligible, whatever the ids (%s)", async (_name, ineligibleId, eligibleId) => {
      const { issueId, companyId, reviewerAgentId } = await seedReleasable("ladder");
      const seeded = await stageDecisionOf(issueId);
      await db.delete(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
      const at = new Date(seeded.createdAt);
      const terminatedAgent = randomUUID();
      await db.insert(agents).values({
        id: terminatedAgent, companyId, name: "Gone", role: "engineer", status: "terminated", adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
      const base = { companyId, issueId, stageId: STAGE_ID, stageType: "approval", actorUserId: null, outcome: "approved", body: "Approved", createdAt: at, updatedAt: at };
      await db.insert(issueExecutionDecisions).values([
        { ...base, id: ineligibleId, actorAgentId: terminatedAgent },
        { ...base, id: eligibleId, actorAgentId: reviewerAgentId },
      ]);
      await expectLadderRefused(issueId);
    });

    it("releases when every approval of a stage at the same instant is eligible", async () => {
      const { issueId, companyId, reviewerAgentId } = await seedReleasable("ladder");
      const seeded = await stageDecisionOf(issueId);
      await db.delete(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
      const at = new Date(seeded.createdAt);
      await addMember(companyId, "second-reviewer");
      const base = { companyId, issueId, stageId: STAGE_ID, stageType: "approval", outcome: "approved", body: "Approved", createdAt: at, updatedAt: at };
      await db.insert(issueExecutionDecisions).values([
        { ...base, actorAgentId: reviewerAgentId, actorUserId: null },
        { ...base, actorAgentId: null, actorUserId: "second-reviewer" },
      ]);
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe("released");
    });

    describe("a certified delivery is not exempt from who decided", () => {
      const certifiedRefused = async (issueId: string) => {
        installReleaseTransport();
        const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
        expect(res.status).toBe(409);
        expect(JSON.stringify(res.body)).toMatch(/certified delivery's decision/);
        expect(mockGhFetch).not.toHaveBeenCalled();
        expect(await requestRows()).toEqual([]);
      };

      it("releases when the certifying decision was an eligible approval", async () => {
        const { issueId } = await seedReleasable();
        installReleaseTransport();
        const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
        expect(res.status).toBe(200);
        expect(res.body.outcome).toBe("released");
      });

      it("refuses when the decider has no user row, has been removed, or belongs to another company", async () => {
        const { issueId, companyId } = await seedReleasable();
        await addMember(companyId, "ghost-member", "active", { withUser: false });
        await decideBy(issueId, { actorUserId: "ghost-member" });
        await certifiedRefused(issueId);
        await addMember(companyId, "former-reviewer", "removed");
        await decideBy(issueId, { actorUserId: "former-reviewer" });
        await certifiedRefused(issueId);
        const otherCompanyId = randomUUID();
        await db.insert(companies).values({ id: otherCompanyId, name: "Other Co", issuePrefix: "OTH", requireBoardApprovalForNewAgents: false });
        await addMember(otherCompanyId, "foreign-reviewer");
        await decideBy(issueId, { actorUserId: "foreign-reviewer" });
        await certifiedRefused(issueId);
      });

      it("refuses when the decider is the card's creator, a terminated agent, or no one", async () => {
        const { issueId, companyId } = await seedReleasable();
        await decideBy(issueId, { actorUserId: USER_ID });
        await certifiedRefused(issueId);
        const terminatedAgent = randomUUID();
        await db.insert(agents).values({
          id: terminatedAgent, companyId, name: "Gone", role: "engineer", status: "terminated", adapterType: "codex_local",
          adapterConfig: {}, runtimeConfig: {}, permissions: {},
        });
        await decideBy(issueId, { actorAgentId: terminatedAgent });
        await certifiedRefused(issueId);
        await decideBy(issueId, {});
        await certifiedRefused(issueId);
      });

      it("refuses when the decision the certificate names does not exist or did not approve", async () => {
        const { issueId } = await seedReleasable();
        await db.update(issueExecutionDecisions).set({ outcome: "changes_requested" }).where(eq(issueExecutionDecisions.issueId, issueId));
        await certifiedRefused(issueId);
      });
    });

    // ---- Round 6: only a confirmed release is consumable ----

    const releaseConfirmationOf = async (issueId: string) => {
      const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
      return ((row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown> | undefined)?.releaseConfirmation;
    };

    it("records the confirmed status id, PR and head on the card once the release is confirmed", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ postBody: { id: 4242 } });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.outcome).toBe("released");
      expect(await releaseConfirmationOf(issueId)).toMatchObject({ owner: OWNER, repo: REPO, number: PR_NUMBER, headSha: HEAD_SHA, statusId: "4242" });
    });

    it("records no confirmation, and voids the status, when the head cannot be re-read after the write", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ prReadFailsAfterWrite: true });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.outcome).toBe("failed");
      expect(await releaseConfirmationOf(issueId)).toBeUndefined();
      expect(JSON.parse(statusWrites()[1]![1].body as string)).toMatchObject({ state: "failure" });
    });

    it("records no confirmation when the void itself fails, so the success is not consumable", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ prReadFailsAfterWrite: true, postStatus: (call) => (call === 1 ? { ok: true, status: 201 } : { ok: false, status: 403 }) });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.outcome).toBe("failed");
      expect(res.body.message).toContain("could NOT be voided");
      expect(await releaseConfirmationOf(issueId)).toBeUndefined();
    });

    it("voids a status whose id GitHub did not return, and records no confirmation", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ postBody: {} });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.outcome).toBe("failed");
      expect(res.body.message).toContain("unconfirmed");
      expect(await releaseConfirmationOf(issueId)).toBeUndefined();
      expect(JSON.parse(statusWrites()[1]![1].body as string)).toMatchObject({ state: "failure" });
    });

    it("does not call an existing release status published, when this card never confirmed it: it writes a confirmed one", async () => {
      const { issueId } = await seedReleasable();
      const unconfirmed = { ...approvedRow("success", CONTROL_PLANE_CREATOR), id: 99, description: `released by user:u for ${HEAD_SHA}: earlier` };
      installReleaseTransport({ statuses: [unconfirmed], postBody: { id: 100 } });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.outcome).toBe("released");
      expect(statusWrites()).toHaveLength(1);
      expect(await releaseConfirmationOf(issueId)).toMatchObject({ statusId: "100" });
    });

    it("answers already_approved, with no second write, for the release status this card confirmed", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ postBody: { id: 100 } });
      await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      mockGhFetch.mockReset();
      const confirmed = { ...approvedRow("success", CONTROL_PLANE_CREATOR), id: 100, description: `released by user:u for ${HEAD_SHA}: earlier` };
      installReleaseTransport({ statuses: [confirmed] });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.outcome).toBe("already_approved");
      expect(statusWrites()).toEqual([]);
    });

    // ---- Round 6: one end-to-end deadline, with real cancellation ----

    const deadlineApp = (mergeReleaseDeadlines: Record<string, number>) => {
      const timed = express();
      timed.use(express.json());
      timed.use((req, _res, next) => { req.actor = currentActor; next(); });
      timed.use("/api", issueRoutes(db, {} as any, { mergeReleaseDeadlines }));
      timed.use(errorHandler);
      return timed;
    };

    it("answers within the deadline when the credential lookup never answers, with a failed outcome row and no GitHub call", async () => {
      const { issueId } = await seedReleasable();
      mockResolveControlPlaneToken.mockImplementation(() => new Promise(() => {}));
      const started = Date.now();

      // compensationMs is the separate clock for writing the outcome row on
      // a fresh scoped connection. The CI failure was auditRecorded being
      // false, not elapsed time: under shard load that write could not finish
      // within 200ms.
      const res = await request(deadlineApp({ totalMs: 300, compensationMs: 2000, fetchMs: 100 }))
        .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(Date.now() - started).toBeLessThan(3000);
      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("failed");
      expect(res.body.message).toContain("deadline");
      expect(res.body.auditRecorded).toBe(true);
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect((await outcomeRows())).toHaveLength(1);
    }, 20_000);

    it("cancels the GitHub request in flight when the deadline passes", async () => {
      const { issueId } = await seedReleasable();
      const signals: AbortSignal[] = [];
      mockGhFetch.mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
        signals.push(init!.signal!);
        init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }));

      const res = await request(deadlineApp({ totalMs: 300, compensationMs: 200, fetchMs: 5000 }))
        .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.outcome).toBe("failed");
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(true);
    }, 20_000);

    it("does not retry a read after the release has given up on it", async () => {
      const { companyId } = await seedReleasable();
      let prReads = 0;
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url.endsWith(`/pulls/${PR_NUMBER}`)) { prReads += 1; return createMockResponse({ message: "bad gateway" }, false, 502); }
        throw new Error(`Unexpected release request: ${url}`);
      });

      const outcome = await directRelease(companyId, { deadlines: { fetchMs: 150 } });
      await new Promise((resolve) => setTimeout(resolve, 1600));

      expect(outcome.kind).toBe("failed");
      expect(prReads).toBe(1);
    }, 20_000);

    it("answers within the deadline, and publishes nothing, when the intent row cannot be written in time", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();
      let unlock!: () => void;
      const unlocked = new Promise<void>((resolve) => { unlock = resolve; });
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => { locked = resolve; });
      const holder = db.transaction(async (tx) => {
        await tx.execute(sql`lock table activity_log in access exclusive mode`);
        locked();
        await unlocked;
      });
      await isLocked;
      try {
        const started = Date.now();
        const res = await request(deadlineApp({ totalMs: 400, compensationMs: 200, fetchMs: 100 }))
          .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

        expect(Date.now() - started).toBeLessThan(3000);
        expect(res.status).toBe(409);
        expect(res.body.message).toContain("nothing was published");
        expect(res.body.auditRecorded).toBe(false);
        expect(mockGhFetch).not.toHaveBeenCalled();
      } finally {
        unlock();
        await holder;
      }
    }, 20_000);

    // ---- Round 8: the deadline cancels database work on the server, and a failed release never commits ----

    // Shared by the inspection sites below and by the database-scope control,
    // so the control exercises the same SQL as the route tests. Every count is
    // scoped to this suite's own database: pg_stat_activity by datname, pg_locks
    // by database oid.
    const countRows = async (query: ReturnType<typeof sql>) => Number(
      ((await db.execute(query)) as unknown as Array<{ n: number }>)[0]?.n ?? 0);
    const countRequestBackends = () => countRows(sql`select count(*)::int as n from pg_stat_activity
      where datname = current_database()
        and application_name like 'paperclip-request-%' and application_name <> 'paperclip-request-cancel'`);
    const countSleepers = () => countRows(sql`select count(*)::int as n from pg_stat_activity
      where datname = current_database() and query like '%pg_sleep(30)%' and state = 'active' and pid <> pg_backend_pid()`);
    const countWaitingAdvisory = () => countRows(sql`select count(*)::int as n from pg_locks
      where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`);
    const countWaitingOnLocks = () => countRows(sql`select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`);
    const countAdvisoryLocks = () => countRows(sql`select count(*)::int as n from pg_locks
      where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())`);
    // Sessions this request opened (they carry a name of their own) that are still alive.
    const requestBackends = countRequestBackends;
    const eventually = async (check: () => Promise<boolean>, ms = 3000) => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (await check()) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return check();
    };
    // Holds `statement` (a lock) in another session until released.
    async function holdLock(statement: ReturnType<typeof sql>) {
      let unlock!: () => void;
      const unlocked = new Promise<void>((resolve) => { unlock = resolve; });
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => { locked = resolve; });
      const holder = db.transaction(async (tx) => {
        await tx.execute(statement);
        locked();
        await unlocked;
      });
      await isLocked;
      return async () => { unlock(); await holder; };
    }

    it("cancels a database wait before the access check on the server, and answers within the deadline", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();
      const release = await holdLock(sql`lock table issues in access exclusive mode`);
      try {
        const started = Date.now();
        const res = await request(deadlineApp({ totalMs: 400, compensationMs: 200, fetchMs: 100 }))
          .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

        expect(Date.now() - started).toBeLessThan(3000);
        expect(res.status).toBe(409);
        expect(res.body.message).toContain("nothing was published");
        expect(mockGhFetch).not.toHaveBeenCalled();
        // The blocked session is ended while the lock is still held: the wait was cancelled, not abandoned.
        expect(await eventually(async () => (await requestBackends()) === 0)).toBe(true);
      } finally {
        await release();
      }
    }, 20_000);

    it("has no late effect when a stuck secret provider answers after the deadline", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();
      // The provider call cannot be cancelled: it answers long after the request was answered.
      mockResolveControlPlaneToken.mockImplementation(() => new Promise((resolve) => {
        setTimeout(() => resolve({ token: CONTROL_PLANE_TOKEN, scope: "app_installation", secretName: "GITHUB_APP_PRIVATE_KEY" }), 900);
      }));

      const res = await request(deadlineApp({ totalMs: 300, compensationMs: 200, fetchMs: 100 }))
        .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      await new Promise((resolve) => setTimeout(resolve, 1400));

      expect(res.body.outcome).toBe("failed");
      expect(res.body.message).toContain("deadline");
      expect(mockGhFetch).not.toHaveBeenCalled();
      expect(statusWrites()).toEqual([]);
      expect(markerWrites()).toEqual([]);
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect((row!.executionState as { approvalStatus?: Record<string, unknown> } | null)?.approvalStatus?.releaseConfirmation).toBeUndefined();
    }, 20_000);

    it("cancels a credential lookup that is waiting on the database", async () => {
      const { issueId } = await seedReleasable();
      mockResolveControlPlaneToken.mockImplementation((conn: Db) => conn.execute(sql`select pg_sleep(30)`));
      const started = Date.now();

      const res = await request(deadlineApp({ totalMs: 400, compensationMs: 200, fetchMs: 100 }))
        .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(Date.now() - started).toBeLessThan(3000);
      expect(res.body.outcome).toBe("failed");
      expect(res.body.message).toContain("deadline");
      expect(await eventually(async () => (await requestBackends()) === 0)).toBe(true);
      expect(await countSleepers()).toBe(0);
    }, 20_000);

    it("cancels the wait for the publication lock on the server, and frees the lock", async () => {
      const { issueId, companyId } = await seedReleasable();
      installReleaseTransport();
      const release = await holdLock(sql`select pg_advisory_xact_lock(hashtextextended(${releaseLockKey(companyId, OWNER, REPO, HEAD_SHA)}, 0))`);
      try {
        const started = Date.now();
        const res = await request(deadlineApp({ totalMs: 500, compensationMs: 200, fetchMs: 100 }))
          .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

        expect(Date.now() - started).toBeLessThan(3000);
        expect(res.body.outcome).toBe("failed");
        expect(res.body.message).toContain("deadline");
        expect(statusWrites()).toEqual([]);
        expect(await eventually(async () => (await countWaitingAdvisory()) === 0)).toBe(true);
      } finally {
        await release();
      }
    }, 20_000);

    it("cancels the outcome audit write on its own short clock, leaving no session behind", async () => {
      const { issueId } = await seedReleasable();
      const held: { release?: () => Promise<void> } = {};
      installReleaseTransport({
        // The intent row is already written: from the first status read on, the audit table is locked.
        onStatusRead: async () => { held.release ??= await holdLock(sql`lock table activity_log in access exclusive mode`); },
      });
      try {
        const started = Date.now();
        const res = await request(deadlineApp({ totalMs: 5000, compensationMs: 300, fetchMs: 1000 }))
          .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

        expect(Date.now() - started).toBeLessThan(4000);
        expect(res.body.outcome).toBe("released");
        expect(res.body.auditRecorded).toBe(false);
        expect(await eventually(async () => (await requestBackends()) === 0)).toBe(true);
      } finally {
        await held.release?.();
      }
    }, 20_000);

    // R14-B-TIMEOUT-STATUS: the database's own timeout can fire before the request's clock. Before anything is published
    // that is the same 409 as the deadline, not a 500.
    for (const [label, deadlines, expected] of [
      ["a statement timeout", { totalMs: 5000, compensationMs: 300, fetchMs: 1000, statementMs: 300 }, "statement_timeout"],
      ["a lock timeout", { totalMs: 5000, compensationMs: 300, fetchMs: 1000, lockMs: 300 }, "lock_timeout"],
    ] as const) {
      it(`answers 409, not 500, when ${label} cuts off the request's first write before its own deadline`, async () => {
        const { issueId } = await seedReleasable();
        installReleaseTransport();
        // The intent row is the first write: with the audit table locked it waits for the database's own limit.
        const release = await holdLock(sql`lock table activity_log in access exclusive mode`);
        try {
          const started = Date.now();
          const res = await request(deadlineApp({ ...deadlines }))
            .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

          expect(Date.now() - started).toBeLessThan(4000);
          expect(res.status).toBe(409);
          expect(res.body.outcome).toBe("failed");
          expect(res.body.auditRecorded).toBe(false);
          expect(res.body.message).toContain(expected);
          expect(res.body.message).toContain("nothing was published");
          expect(statusWrites()).toEqual([]);
        } finally {
          await release();
        }
        expect(await eventually(async () => (await requestBackends()) === 0)).toBe(true);
      }, 20_000);
    }

    it("leaves no database session behind after an ordinary release", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.outcome).toBe("released");
      expect(await eventually(async () => (await requestBackends()) === 0)).toBe(true);
    });

    // A release that is answered failed must never commit a confirmation afterwards.
    it("never commits a confirmation after answering failed when the confirmation write is stuck", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();
      // Another writer holds the card's row, so the confirmation UPDATE has to wait for it.
      const release = await holdLock(sql`select 1 from issues where id = ${issueId} for update`);
      let res: request.Response;
      try {
        res = await request(deadlineApp({ totalMs: 300, compensationMs: 300, fetchMs: 100 }))
          .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      } finally {
        await release();
      }
      // Let anything that was merely abandoned run to its end.
      await new Promise((resolve) => setTimeout(resolve, 1500));

      expect(res.status).toBe(409);
      expect(res.body.outcome).toBe("failed");
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as { approvalStatus?: Record<string, unknown> } | null)?.approvalStatus ?? {};
      expect(approvalStatus.releaseConfirmation).toBeUndefined();
      // The unconfirmed success is voided, and CI is never told it was confirmed.
      expect(statusWrites().map(([, init]) => JSON.parse(String(init?.body)).state)).toEqual(["success", "failure"]);
      expect(markerWrites()).toEqual([]);
    }, 20_000);

    it("never commits a confirmation when the deadline passes before the confirmation write begins", async () => {
      const { companyId } = await seedReleasable();
      installReleaseTransport();
      const abort = new AbortController();
      let confirmed = 0;
      const outcome = await directRelease(companyId, {
        signal: abort.signal,
        // The deadline passes while the card is re-checked after the status write.
        revalidate: (() => {
          let calls = 0;
          return async () => {
            if (++calls === 3) abort.abort();
            return { ok: true, target: { owner: OWNER, repo: REPO, number: PR_NUMBER, branch: DELIVERY_BRANCH } };
          };
        })(),
        recordConfirmation: async () => { confirmed += 1; },
      });

      expect(outcome.kind).toBe("failed");
      expect(confirmed).toBe(0);
      expect(statusWrites().map(([, init]) => JSON.parse(String(init?.body)).state)).toEqual(["success", "failure"]);
      expect(markerWrites()).toEqual([]);
    }, 20_000);

    // Behind a transaction-mode pooler (prepare: false) the request runs on a tracked connection: its queries are
    // cancelled one by one (no startup parameters, no session found by name).
    const pooledApp = (mergeReleaseDeadlines: Record<string, number> = {}) => {
      const pooled = express();
      pooled.use(express.json());
      pooled.use((req, _res, next) => { req.actor = currentActor; next(); });
      pooled.use("/api", issueRoutes(createDb(tempDb!.connectionString, { prepare: false }), {} as any, { mergeReleaseDeadlines }));
      pooled.use(errorHandler);
      return pooled;
    };
    const waitingOnLocks = countWaitingOnLocks;

    it("releases on a pooled (prepare: false) client", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();

      const res = await request(pooledApp()).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.outcome).toBe("released");
    });

    it("pooled: cancels a database wait before the access check and answers within the deadline", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();
      const release = await holdLock(sql`lock table issues in access exclusive mode`);
      try {
        const started = Date.now();
        const res = await request(pooledApp({ totalMs: 400, compensationMs: 200, fetchMs: 100 }))
          .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

        expect(Date.now() - started).toBeLessThan(3000);
        expect(res.status).toBe(409);
        expect(res.body.message).toContain("nothing was published");
        expect(mockGhFetch).not.toHaveBeenCalled();
        // The blocked statement is cancelled while the lock is still held, not left waiting.
        expect(await eventually(async () => (await waitingOnLocks()) === 0)).toBe(true);
      } finally {
        await release();
      }
    }, 20_000);

    it("pooled: a cancelled intent audit write never commits after the answer", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport();
      const release = await holdLock(sql`lock table activity_log in access exclusive mode`);
      try {
        const res = await request(pooledApp({ totalMs: 400, compensationMs: 200, fetchMs: 100 }))
          .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
        expect(res.status).toBe(409);
        expect(res.body.message).toContain("nothing was published");
        expect(await eventually(async () => (await waitingOnLocks()) === 0)).toBe(true);
      } finally {
        await release();
      }
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(await requestRows()).toEqual([]);
    }, 20_000);

    // Round 10: the answer waits (briefly) for the cancellation it ordered, so no database wait of the request
    // is still alive when the caller reads the 409.
    for (const [label, makeApp] of [["direct", () => deadlineApp({ totalMs: 400, compensationMs: 200, fetchMs: 100 })], ["pooled", () => pooledApp({ totalMs: 400, compensationMs: 200, fetchMs: 100 })]] as const) {
      it(`${label}: no database wait of the request is alive when the deadline answer arrives (intent write)`, async () => {
        const { issueId } = await seedReleasable();
        installReleaseTransport();
        const release = await holdLock(sql`lock table activity_log in access exclusive mode`);
        try {
          const res = await request(makeApp()).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
          expect(res.status).toBe(409);
          expect(await waitingOnLocks()).toBe(0);
        } finally {
          await release();
        }
      }, 20_000);

      it(`${label}: no database wait of the request is alive when the answer follows an outcome audit timeout`, async () => {
        const { issueId } = await seedReleasable();
        const held: { release?: () => Promise<void> } = {};
        installReleaseTransport({
          onStatusRead: async () => { held.release ??= await holdLock(sql`lock table activity_log in access exclusive mode`); },
        });
        try {
          const res = await request(label === "direct" ? deadlineApp({ totalMs: 5000, compensationMs: 300, fetchMs: 1000 }) : pooledApp({ totalMs: 5000, compensationMs: 300, fetchMs: 1000 }))
            .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
          expect(res.body.auditRecorded).toBe(false);
          expect(await waitingOnLocks()).toBe(0);
        } finally {
          await held.release?.();
        }
      }, 20_000);
    }

    it("pooled: a cancelled outcome audit write never commits after the answer", async () => {
      const { issueId } = await seedReleasable();
      const held: { release?: () => Promise<void> } = {};
      installReleaseTransport({
        onStatusRead: async () => { held.release ??= await holdLock(sql`lock table activity_log in access exclusive mode`); },
      });
      try {
        const res = await request(pooledApp({ totalMs: 5000, compensationMs: 300, fetchMs: 1000 }))
          .post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
        expect(res.body.outcome).toBe("released");
        expect(res.body.auditRecorded).toBe(false);
        expect(await eventually(async () => (await waitingOnLocks()) === 0)).toBe(true);
      } finally {
        await held.release?.();
      }
      await new Promise((resolve) => setTimeout(resolve, 600));
      const released = (await db.select().from(activityLog)).filter((event) => event.action === "issue.merge_release");
      expect(released).toEqual([]);
    }, 20_000);

    // Round 12: a pooled cancel returns only when the server has stopped the statements (the driver gives nothing else to wait on).
    it("pooled: the cancel does not return while a running statement is still alive on the server", async () => {
      for (let round = 0; round < 5; round += 1) {
        const parent = createDb(tempDb!.connectionString, { prepare: false });
        const scope = createRequestScopedDb(parent, { statementTimeoutMs: 60_000, lockTimeoutMs: 60_000, idleInTransactionMs: 60_000, connectTimeoutMs: 2000 })!;
        const sleeper = (async () => await scope.db.execute(sql`select pg_sleep(30)`))().catch(() => "cancelled");
        await new Promise((resolve) => setTimeout(resolve, 100));
        await scope.cancel();
        expect(await countSleepers()).toBe(0);
        expect(await sleeper).toBe("cancelled");
      }
    }, 30_000);

    // Round 13: a cancel that lands while the driver is still starting the connection (its type lookup is the first
    // statement) must not leave an unhandled rejection behind (`write CONNECTION_DESTROYED`), on every pool size.
    for (const [mode, poolMax] of [["pooled", 1], ["pooled", 2], ["pooled", 3], ["pooled", 10], ["direct", 1], ["direct", 3]] as const) {
      it(`${mode} (pool ${poolMax}): a cancel during connection startup leaves no unhandled rejection`, async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
        process.on("unhandledRejection", onUnhandled);
        try {
          for (const delayMs of [0, 1, 2, 5, 10, 20, 40]) {
            for (let round = 0; round < 4; round += 1) {
              const parent = createDb(tempDb!.connectionString, mode === "pooled" ? { prepare: false, maxConnections: poolMax } : { maxConnections: poolMax });
              const scope = createRequestScopedDb(parent, { statementTimeoutMs: 60_000, lockTimeoutMs: 60_000, idleInTransactionMs: 60_000, connectTimeoutMs: 2000 })!;
              const work = (async () => await scope.db.execute(sql`select 1`))().catch(() => "cancelled");
              if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
              await scope.cancel();
              await work;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
        } finally {
          process.off("unhandledRejection", onUnhandled);
        }
        expect(unhandled.map((reason) => String((reason as Error)?.message ?? reason))).toEqual([]);
      }, 60_000);
    }

    // Round 12: the abandoned-operation matrix (operation held past the deadline x direct or pooled connection) release
    // assurance applies, executed here against a real database and a fake provider. Whatever is held, the route answers in
    // time, and nothing happens afterwards: no waiting statement, no late provider write, no late confirmation, no late audit row.
    describe("the abandoned-operation matrix", () => {
      type Held = { release: () => Promise<void>; expect?: "failed" | "released" };
      const operations: Array<{ name: string; hold: (ctx: { companyId: string }) => Promise<Held>; outcome: "failed" | "released"; ghCalls: boolean }> = [
        { name: "the access check's database wait", outcome: "failed", ghCalls: false, hold: async () => ({ release: await holdLock(sql`lock table issues in access exclusive mode`) }) },
        { name: "the publication lock wait", outcome: "failed", ghCalls: false, hold: async ({ companyId }) => ({ release: await holdLock(sql`select pg_advisory_xact_lock(hashtextextended(${releaseLockKey(companyId, OWNER, REPO, HEAD_SHA)}, 0))`) }) },
        { name: "a credential lookup waiting on the database", outcome: "failed", ghCalls: false, hold: async () => {
          // An awaited statement, as a real lookup issues it (a bare query builder would run once per `then`).
          mockResolveControlPlaneToken.mockImplementation(async (conn: Db) => await conn.execute(sql`select pg_sleep(30)`));
          return { release: async () => {} };
        } },
        { name: "a stuck secret provider", outcome: "failed", ghCalls: false, hold: async () => {
          mockResolveControlPlaneToken.mockImplementation(() => new Promise((resolve) => {
            setTimeout(() => resolve({ token: CONTROL_PLANE_TOKEN, scope: "app_installation", secretName: "GITHUB_APP_PRIVATE_KEY" }), 900);
          }));
          return { release: async () => {} };
        } },
        { name: "the provider's status read", outcome: "failed", ghCalls: true, hold: async () => ({ release: async () => {} }) },
        { name: "the outcome audit insert", outcome: "released", ghCalls: true, hold: async () => ({ release: async () => {} }) },
      ];
      const modes: Array<[string, (deadlines: Record<string, number>) => express.Express]> = [["direct", deadlineApp], ["pooled", pooledApp]];
      const cells = modes.flatMap(([mode, app]) => operations.map((operation) => ({ mode, app, ...operation })));

      it.each(cells)("$mode: $name held past the deadline", async ({ mode, app, name, hold, outcome, ghCalls }) => {
        const { issueId, companyId } = await seedReleasable();
        const held: { release?: () => Promise<void> } = {};
        installReleaseTransport({
          onStatusRead: async () => {
            if (name === "the provider's status read") await new Promise((resolve) => setTimeout(resolve, 1200));
            if (name === "the outcome audit insert") held.release ??= await holdLock(sql`lock table activity_log in access exclusive mode`);
          },
        });
        const operation = await hold({ companyId });
        try {
          const started = performance.now();
          const res = await request(app({ totalMs: 500, compensationMs: 300, fetchMs: 1000 })).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

          expect(performance.now() - started).toBeLessThan(5000);
          expect(res.body.outcome).toBe(outcome);
          if (outcome === "failed") expect(res.body.message).toMatch(/deadline|nothing was published|status_read: HTTP 0 timeout/);
          if (name === "the outcome audit insert") expect(res.body.auditRecorded).toBe(false);
          if (!ghCalls) expect(mockGhFetch).not.toHaveBeenCalled();
          // Nothing of the request is still waiting on the server while the lock is still held.
          expect(await eventually(async () => (await waitingOnLocks()) === 0)).toBe(true);
          expect(await eventually(async () => (await countSleepers()) === 0)).toBe(true);
          if (mode === "direct") expect(await eventually(async () => (await requestBackends()) === 0)).toBe(true);
        } finally {
          await operation.release();
          await held.release?.();
        }
        // Whatever was held finally answers: it starts nothing.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (outcome === "failed") {
          expect(statusWrites().filter(([, init]) => JSON.parse(String(init?.body)).state === "success")).toEqual([]);
          expect(markerWrites()).toEqual([]);
          const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
          expect((row!.executionState as { approvalStatus?: Record<string, unknown> } | null)?.approvalStatus?.releaseConfirmation).toBeUndefined();
        }
        // The outcome row whose write was held never commits afterwards.
        if (name === "the outcome audit insert") expect((await db.select().from(activityLog)).filter((event) => event.action === "issue.merge_release_outcome")).toEqual([]);
      }, 30_000);
    });

    // Exercise every inspection shape through the same helpers as the route
    // tests. Foreign rows must be invisible; matching own rows must be visible.
    it("counts own-database rows only and never rows from another database on the shared server", async () => {
      const { companyId } = await seedReleasable();
      const keyExpr = `hashtextextended('${releaseLockKey(companyId, OWNER, REPO, HEAD_SHA)}', 0)`;
      const adminUrl = tempDb!.connectionString.replace(/\/[^/?]*(\?|$)/, "/postgres$1");
      const foreignName = `paperclip_scope_foreign_${randomUUID().replaceAll("-", "")}`;
      const fixtureApplicationPrefix = `paperclip-scope-${foreignName.slice(-32)}`;
      const foreignUrl = tempDb!.connectionString.replace(/\/[^/?]*(\?|$)/, `/${foreignName}$1`);
      await ensurePostgresDatabase(adminUrl, foreignName);
      const [ownRow] = await db.$client<Array<{ name: string }>>`select current_database() as name`;
      const ownName = ownRow!.name;

      const foreignRequest = createDb(foreignUrl, { maxConnections: 1, applicationName: "paperclip-request-scope-control" });
      const foreignHolder = createDb(foreignUrl, { maxConnections: 1, applicationName: `${fixtureApplicationPrefix}-foreign-holder` });
      const foreignWaiter = createDb(foreignUrl, { maxConnections: 1, applicationName: `${fixtureApplicationPrefix}-foreign-waiter` });
      const foreignSleeper = createDb(foreignUrl, { maxConnections: 1, applicationName: `${fixtureApplicationPrefix}-foreign-sleep` });
      const ownCancelRequest = createDb(tempDb!.connectionString, { maxConnections: 1, applicationName: "paperclip-request-cancel" });
      const ownRequest = createDb(tempDb!.connectionString, { maxConnections: 1, applicationName: "paperclip-request-scope-control" });
      const ownHolder = createDb(tempDb!.connectionString, { maxConnections: 1, applicationName: `${fixtureApplicationPrefix}-own-holder` });
      const ownWaiter = createDb(tempDb!.connectionString, { maxConnections: 1, applicationName: `${fixtureApplicationPrefix}-own-waiter` });
      const ownSleeper = createDb(tempDb!.connectionString, { maxConnections: 1, applicationName: `${fixtureApplicationPrefix}-own-sleeper` });
      const clients = [foreignRequest, foreignHolder, foreignWaiter, foreignSleeper, ownCancelRequest, ownRequest, ownHolder, ownWaiter, ownSleeper];
      const foreignHold = Promise.withResolvers<void>();
      const ownHold = Promise.withResolvers<void>();

      const readActivity = async (databaseName: string) => {
        const [row] = await db.$client<Array<{
          requests: number;
          sleepers: number;
          waiters: number;
        }>>`select
          count(*) filter (where application_name = 'paperclip-request-scope-control')::int as requests,
          count(*) filter (where query like '%pg_sleep(30)%' and state = 'active' and pid <> pg_backend_pid())::int as sleepers,
          count(*) filter (where wait_event_type = 'Lock')::int as waiters
          from pg_stat_activity where datname = ${databaseName}`;
        return row!;
      };
      const readAdvisoryLocks = async (databaseName: string) => {
        const [row] = await db.$client<Array<{ granted: number; waiting: number }>>`select
          count(*) filter (where granted)::int as granted,
          count(*) filter (where not granted)::int as waiting
          from pg_locks where locktype = 'advisory'
            and database = (select oid from pg_database where datname = ${databaseName})`;
        return row!;
      };
      const holdAdvisoryLock = async (client: Db, held: Promise<void>) => {
        await client.$client.unsafe("begin");
        await client.$client.unsafe(`select pg_advisory_xact_lock(${keyExpr})`);
        await held;
        await client.$client.unsafe("rollback");
      };

      const holderDone = holdAdvisoryLock(foreignHolder, foreignHold.promise);
      let waiterDone: Promise<void> | undefined;
      const sleeperDone = (async () => await foreignSleeper.execute(sql`select pg_sleep(30)`))().catch(() => "cancelled");
      const requestDone = (async () => await foreignRequest.execute(sql`select 1`))();
      let ownHolderDone: Promise<void> | undefined;
      let ownWaiterDone: Promise<void> | undefined;
      let ownSleeperDone: Promise<unknown> | undefined;

      try {
        await requestDone;
        expect(await eventually(async () => (await readAdvisoryLocks(foreignName)).granted === 1, 15_000)).toBe(true);
        waiterDone = holdAdvisoryLock(foreignWaiter, Promise.resolve());
        let foreignSnapshot = "";
        const foreignReady = await eventually(async () => {
          const [activity, locks] = await Promise.all([readActivity(foreignName), readAdvisoryLocks(foreignName)]);
          foreignSnapshot = JSON.stringify({ activity, locks });
          return activity.requests === 1 && activity.sleepers === 1 && activity.waiters === 1
            && locks.granted === 1 && locks.waiting === 1;
        }, 15_000);
        expect(foreignReady, foreignSnapshot).toBe(true);
        expect(JSON.parse(foreignSnapshot)).toEqual({
          activity: { requests: 1, sleepers: 1, waiters: 1 },
          locks: { granted: 1, waiting: 1 },
        });

        expect(await countRequestBackends()).toBe(0);
        expect(await countSleepers()).toBe(0);
        expect(await countWaitingOnLocks()).toBe(0);
        expect(await countWaitingAdvisory()).toBe(0);
        expect(await countAdvisoryLocks()).toBe(0);

        await ownCancelRequest.execute(sql`select 1`);
        expect(await countRequestBackends()).toBe(0);
        await ownRequest.execute(sql`select 1`);
        ownHolderDone = holdAdvisoryLock(ownHolder, ownHold.promise);
        expect(await eventually(async () => (await readAdvisoryLocks(ownName)).granted === 1, 15_000)).toBe(true);
        ownSleeperDone = (async () => await ownSleeper.execute(sql`select pg_sleep(30)`))().catch(() => "cancelled");
        expect(await eventually(async () => {
          const activity = await readActivity(ownName);
          return activity.sleepers === 1 && activity.waiters === 0;
        }, 15_000)).toBe(true);
        // A granted holder is not a waiter; a sleeping backend is not lock-waiting.
        expect(await countSleepers()).toBe(1);
        expect(await countWaitingAdvisory()).toBe(0);
        expect(await countWaitingOnLocks()).toBe(0);
        ownWaiterDone = holdAdvisoryLock(ownWaiter, Promise.resolve());
        let ownSnapshot = "";
        const ownReady = await eventually(async () => {
          const [activity, locks] = await Promise.all([readActivity(ownName), readAdvisoryLocks(ownName)]);
          ownSnapshot = JSON.stringify({ activity, locks });
          return activity.requests === 1 && activity.sleepers === 1 && activity.waiters === 1
            && locks.granted === 1 && locks.waiting === 1;
        }, 15_000);
        expect(ownReady, ownSnapshot).toBe(true);

        expect(await countRequestBackends()).toBe(1);
        expect(await countSleepers()).toBe(1);
        expect(await countWaitingOnLocks()).toBe(1);
        expect(await countWaitingAdvisory()).toBe(1);
        expect(await countAdvisoryLocks()).toBe(2);
      } finally {
        // Cancel active sleeps before closing their clients; postgres.js otherwise
        // waits for the thirty-second statements during teardown.
        await db.$client`select pg_cancel_backend(pid) from pg_stat_activity
          where datname in (${foreignName}, ${ownName})
            and query like '%pg_sleep(30)%' and state = 'active' and pid <> pg_backend_pid()`;
        foreignHold.resolve();
        ownHold.resolve();
        await Promise.allSettled([holderDone, waiterDone, sleeperDone, ownHolderDone, ownWaiterDone, ownSleeperDone]);
        await Promise.allSettled(clients.map((client) => client.$client.end({ timeout: 2 })));
        const admin = createDb(adminUrl, { maxConnections: 1, applicationName: `${fixtureApplicationPrefix}-admin` });
        try {
          await admin.execute(sql`drop database if exists ${sql.identifier(foreignName)}`);
          const [remaining] = await admin.$client<Array<{ count: number }>>`select count(*)::int as count from pg_database where datname = ${foreignName}`;
          expect(remaining?.count).toBe(0);
        } finally {
          await admin.$client.end({ timeout: 2 });
        }
      }
      const [remainingFixtureSessions] = await db.$client<Array<{ count: number }>>`select count(*)::int as count from pg_stat_activity
        where application_name like ${`${fixtureApplicationPrefix}-%`}
          or (datname = current_database() and application_name in ('paperclip-request-cancel', 'paperclip-request-scope-control'))`;
      expect(remainingFixtureSessions?.count).toBe(0);
    }, 60_000);

    // Round 9: one clock from the moment the request arrives, before authentication.
    describe("the request clock that starts before authentication", () => {
      const slowAuthApp = (authMs: number, totalMs: number) => {
        const slow = express();
        slow.use(express.json());
        slow.use(releaseRequestClock({ totalMs }));
        // A stuck actor lookup: it resolves the board actor only after `authMs`.
        slow.use((req, _res, next) => { setTimeout(() => { req.actor = currentActor; next(); }, authMs); });
        slow.use("/api", issueRoutes(db, {} as any));
        slow.use(errorHandler);
        return slow;
      };

      it("answers 409 by the deadline while authentication is stuck, and the handler then does nothing", async () => {
        const { issueId } = await seedReleasable();
        installReleaseTransport();
        const started = Date.now();

        const res = await request(slowAuthApp(900, 300)).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

        expect(Date.now() - started).toBeLessThan(800);
        expect(res.status).toBe(409);
        expect(res.body.outcome).toBe("failed");
        expect(res.body.message).toContain("nothing was published");
        // Authentication finally completes: no GitHub call, no audit row, no status.
        await new Promise((resolve) => setTimeout(resolve, 1400));
        expect(mockGhFetch).not.toHaveBeenCalled();
        expect(await requestRows()).toEqual([]);
        expect(await outcomeRows()).toEqual([]);
      }, 20_000);

      it("gives the handler only the time that is left, and does not interfere with a request that is on time", async () => {
        const { issueId } = await seedReleasable();
        installReleaseTransport();

        const res = await request(slowAuthApp(100, 5000)).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

        expect(res.status).toBe(200);
        expect(res.body.outcome).toBe("released");
      }, 20_000);

      it("starts the clock for any spelling of the route Express serves", async () => {
        const { issueId } = await seedReleasable();
        installReleaseTransport();
        const started = Date.now();

        const res = await request(slowAuthApp(900, 300)).post(`/API/ISSUES/${issueId}/MERGE-ARMING/RELEASE-OVERRIDE`).send({ headSha: HEAD_SHA, overrideReason: RELEASE_REASON });

        expect(Date.now() - started).toBeLessThan(800);
        expect(res.status).toBe(409);
        expect(res.body.message).toContain("nothing was published");
      }, 20_000);

      // Round 16: the route-shape matrix, 4 pool sizes x 2 driver modes x 21 request shapes x authentication held or not = 336 cells,
      // through the real request clock, the real board-key authentication and the real routes. A shape the router sends to a release
      // handler must be answered inside the release deadline (409, nothing published) when authentication is stuck, and by the handler
      // (400, the body is empty) when it is not; a shape the router does not send there is an ordinary 404 (200 for OPTIONS), and
      // never a release answer. Nothing may leave a database session or an advisory lock behind. The 21 shapes and their expected answers
      // are the ones release assurance's round-13 harness (not on disk) recorded; the cells here are defined by this table.
      describe("the 336-cell route-shape matrix", () => {
        const shapes: Array<{ name: string; expected: [number, number] }> = [
          { name: "lower", expected: [400, 409] }, { name: "upper", expected: [400, 409] }, { name: "upper-override", expected: [400, 409] },
          { name: "trailing-slash", expected: [400, 409] }, { name: "double-trailing", expected: [404, 404] }, { name: "double-api", expected: [404, 404] },
          { name: "double-before-merge", expected: [404, 404] }, { name: "encoded-api", expected: [404, 404] }, { name: "encoded-id", expected: [400, 409] },
          { name: "encoded-release", expected: [404, 404] }, { name: "encoded-slash", expected: [404, 404] }, { name: "charset", expected: [400, 409] },
          { name: "form", expected: [400, 409] }, { name: "text", expected: [400, 409] }, { name: "vendor", expected: [400, 409] },
          { name: "malformed-gzip", expected: [500, 500] }, { name: "head", expected: [404, 404] }, { name: "options", expected: [200, 200] },
          { name: "get-method-override", expected: [404, 404] }, { name: "post-method-override", expected: [400, 409] }, { name: "post-method-query", expected: [400, 409] },
        ];
        expect(shapes).toHaveLength(21);
        const userId = "shape-board-user";
        const evidence: Array<Record<string, unknown>> = [];
        afterAll(async () => {
          const dir = process.env.SUP_20772_EVIDENCE_DIR;
          if (!dir || evidence.length === 0) return;
          const { mkdir, writeFile } = await import("node:fs/promises");
          await mkdir(dir, { recursive: true });
          await writeFile(`${dir}/route-shapes.json`, `${JSON.stringify({ measuredAt: new Date().toISOString(), cells: evidence }, null, 2)}\n`);
        });

        function send(app: express.Express, shape: string, issueId: string, token: string) {
          const base = `/api/issues/${issueId}/merge-arming/release`;
          const auth = (r: request.Test) => r.set("authorization", `Bearer ${token}`);
          const json = (r: request.Test) => auth(r).set("content-type", "application/json").send("{}");
          switch (shape) {
            case "lower": return json(request(app).post(base));
            case "upper": return json(request(app).post(base.toUpperCase().replace(issueId.toUpperCase(), issueId)));
            case "upper-override": return json(request(app).post(`${base}-override`.toUpperCase().replace(issueId.toUpperCase(), issueId)));
            case "trailing-slash": return json(request(app).post(`${base}/`));
            case "double-trailing": return json(request(app).post(`${base}//`));
            case "double-api": return json(request(app).post(`/api/api/issues/${issueId}/merge-arming/release`));
            case "double-before-merge": return json(request(app).post(`/api/issues/${issueId}//merge-arming/release`));
            case "encoded-api": return json(request(app).post(`/%61pi/issues/${issueId}/merge-arming/release`));
            case "encoded-id": return json(request(app).post(`/api/issues/%${issueId.charCodeAt(0).toString(16)}${issueId.slice(1)}/merge-arming/release`));
            case "encoded-release": return json(request(app).post(`/api/issues/${issueId}/merge-arming/%72elease`));
            case "encoded-slash": return json(request(app).post(`/api/issues/${issueId}%2Fmerge-arming/release`));
            case "charset": return auth(request(app).post(base)).set("content-type", "application/json; charset=utf-8").send("{}");
            case "form": return auth(request(app).post(base)).set("content-type", "application/x-www-form-urlencoded").send("headSha=x");
            case "text": return auth(request(app).post(base)).set("content-type", "text/plain").send("{}");
            case "vendor": return auth(request(app).post(base)).set("content-type", "application/vnd.paperclip+json").send("{}");
            case "malformed-gzip": return auth(request(app).post(base)).set("content-type", "application/json").set("content-encoding", "gzip").send(Buffer.from("not gzip"));
            case "head": return auth(request(app).head(base));
            case "options": return auth(request(app).options(base));
            case "get-method-override": return auth(request(app).get(base)).set("x-http-method-override", "POST");
            case "post-method-override": return json(request(app).post(base)).set("x-http-method-override", "GET");
            case "post-method-query": return json(request(app).post(`${base}?_method=GET`));
            default: throw new Error(`unknown shape ${shape}`);
          }
        }

        it("answers every cell as the table says and leaves no session or lock behind", async () => {
          const { issueId, companyId } = await seedReleasable();
          const now = new Date();
          await db.insert(authUsers).values({ id: userId, name: userId, email: `${userId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now }).onConflictDoNothing();
          await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner", updatedAt: now });
          const key = await boardAuthService(db).createNamedBoardApiKey({ userId, name: "shape matrix" });
          installReleaseTransport();
          const mismatches: string[] = [];
          let cells = 0;
          for (const poolMax of [1, 2, 3, 10]) {
            for (const mode of ["direct", "prepare:false"] as const) {
              const parent = createDb(tempDb!.connectionString, mode === "direct" ? { maxConnections: poolMax } : { prepare: false, maxConnections: poolMax });
              // Only the held cells race the clock, so only they get the 150 ms one. An auth-free cell opens a fresh authentication
              // connection and must be answered by the handler, whatever the host speed: it gets a clock too long to fire.
              const makeApp = (totalMs: number) => {
                const app = express();
                app.use(releaseRequestClock({ totalMs }));
                app.use(express.json());
                app.use(releaseScopedActor(parent, { deploymentMode: "authenticated" }, totalMs));
                app.use("/api", issueRoutes(parent, {} as any, { mergeReleaseDeadlines: { totalMs, compensationMs: 150, fetchMs: 100 } }));
                app.use(errorHandler);
                return app;
              };
              const apps = { held: makeApp(150), free: makeApp(30_000) };
              try {
                for (const held of [false, true]) {
                  for (const shape of shapes) {
                    const release = held ? await holdLock(sql`lock table board_api_keys in access exclusive mode`) : undefined;
                    const unlock = held ? setTimeout(() => { void release!(); }, 700) : undefined;
                    const started = performance.now();
                    let status: number;
                    try { status = (await send(held ? apps.held : apps.free, shape.name, issueId, key.token)).status; } finally { if (unlock) { clearTimeout(unlock); await release!(); } }
                    const ms = Math.round((performance.now() - started) * 10) / 10;
                    cells += 1;
                    evidence.push({ pool: poolMax, mode, variant: shape.name, authHeld: held, status, ms });
                    const want = shape.expected[held ? 1 : 0];
                    if (status !== want) mismatches.push(`pool ${poolMax} ${mode} ${shape.name} auth ${held ? "held" : "free"}: ${status}, expected ${want}`);
                    // A release shape answered by the clock answers at the release deadline, not at the end of the hold.
                    if (held && want === 409 && ms > 1500) mismatches.push(`pool ${poolMax} ${mode} ${shape.name}: the 409 took ${ms} ms`);
                  }
                }
              } finally {
                expect(await eventually(async () => (await requestBackends()) === 0)).toBe(true);
                await parent.$client?.end?.({ timeout: 2 }).catch?.(() => undefined);
              }
            }
          }
          expect(cells).toBe(336);
          expect(mismatches).toEqual([]);
          expect(await countAdvisoryLocks()).toBe(0);
          expect(statusWrites()).toEqual([]);
        }, 600_000);
      });

      // Round 11: authentication of a release request runs on a connection the clock can cancel.
      describe("authentication of a release request", () => {
        const userId = "release-board-user";
        async function boardKeyFor(companyId: string) {
          const now = new Date();
          await db.insert(authUsers).values({ id: userId, name: userId, email: `${userId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now }).onConflictDoNothing();
          await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner", updatedAt: now });
          return boardAuthService(db).createNamedBoardApiKey({ userId, name: "release test" });
        }
        const lastUsed = async (id: string) => (await db.select().from(boardApiKeys).where(eq(boardApiKeys.id, id)))[0]?.lastUsedAt ?? null;
        const realAuthApp = (totalMs: number) => {
          const real = express();
          real.use(releaseRequestClock({ totalMs }));
          real.use(express.json());
          real.use(releaseScopedActor(db, { deploymentMode: "authenticated" }, totalMs));
          real.use("/api", issueRoutes(db, {} as any));
          real.use(errorHandler);
          return real;
        };

        it("cancels the board-key lookup when the clock runs out, so no query is alive at the answer and no usage stamp follows", async () => {
          const { issueId, companyId } = await seedReleasable();
          const key = await boardKeyFor(companyId);
          installReleaseTransport();
          const release = await holdLock(sql`lock table board_api_keys in access exclusive mode`);
          try {
            const res = await request(realAuthApp(300)).post(`/api/issues/${issueId}/merge-arming/release`)
              .set("authorization", `Bearer ${key.token}`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

            expect(res.status).toBe(409);
            expect(res.body.message).toContain("nothing was published");
            expect(await waitingOnLocks()).toBe(0);
          } finally {
            await release();
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
          expect(await lastUsed(key.id)).toBeNull();
          expect(mockGhFetch).not.toHaveBeenCalled();
        }, 20_000);

        it("authenticates an on-time release on its own connection and leaves no session behind", async () => {
          const { issueId, companyId } = await seedReleasable();
          const key = await boardKeyFor(companyId);
          installReleaseTransport();

          const res = await request(realAuthApp(5000)).post(`/api/issues/${issueId}/merge-arming/release`)
            .set("authorization", `Bearer ${key.token}`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

          expect(res.status).toBe(200);
          expect(res.body.outcome).toBe("released");
          expect(await eventually(async () => (await requestBackends()) === 0)).toBe(true);
          expect(await lastUsed(key.id)).not.toBeNull();
        }, 20_000);

        // Round 12 (R11-AUTH-LATE-BODY): a request the clock already answered authenticates nothing when its body finally arrives.
        it("opens no connection and writes no stamp for a slow-body request the clock already answered", async () => {
          const { issueId, companyId } = await seedReleasable();
          const key = await boardKeyFor(companyId);
          installReleaseTransport();
          const server = http.createServer(realAuthApp(200));
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const port = (server.address() as AddressInfo).port;
          const body = JSON.stringify({ headSha: HEAD_SHA, reason: RELEASE_REASON });
          try {
            const clientReq = http.request({
              host: "127.0.0.1", port, method: "POST", path: `/api/issues/${issueId}/merge-arming/release`,
              headers: { authorization: `Bearer ${key.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
            });
            const status = new Promise<number>((resolve, reject) => {
              clientReq.on("response", (response) => { response.resume(); resolve(response.statusCode ?? 0); });
              clientReq.on("error", reject);
            });
            clientReq.flushHeaders();
            expect(await status).toBe(409);
            // The body only arrives after the answer.
            clientReq.end(body);
            await new Promise((resolve) => setTimeout(resolve, 1200));

            expect(await requestBackends()).toBe(0);
            expect(await lastUsed(key.id)).toBeNull();
            expect(mockGhFetch).not.toHaveBeenCalled();
          } finally {
            await new Promise((resolve) => server.close(resolve));
          }
        }, 20_000);

        it("keeps dedicated authentication connections to a fixed number and refuses the rest, fail closed", async () => {
          const { issueId, companyId } = await seedReleasable();
          const key = await boardKeyFor(companyId);
          installReleaseTransport();
          const release = await holdLock(sql`lock table board_api_keys in access exclusive mode`);
          try {
            const app = realAuthApp(2500);
            const results = await Promise.all(Array.from({ length: RELEASE_AUTH_SCOPE_LIMIT + 3 }, (_, i) =>
              request(app).post(`/api/issues/${issueId}/merge-arming/release`).set("authorization", `Bearer ${key.token}`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON })
                .then((res) => res.status)));
            expect(results.filter((status) => status === 503)).toHaveLength(3);
            expect(results.filter((status) => status === 409)).toHaveLength(RELEASE_AUTH_SCOPE_LIMIT);
            expect(await requestBackends()).toBeLessThanOrEqual(RELEASE_AUTH_SCOPE_LIMIT);
          } finally {
            await release();
          }
          expect(await eventually(async () => (await requestBackends()) === 0)).toBe(true);
          expect(mockGhFetch).not.toHaveBeenCalled();
        }, 30_000);

        it("writes no usage stamp and hands nothing on once the request's clock has expired", async () => {
          const { companyId } = await seedReleasable();
          const key = await boardKeyFor(companyId);
          const middleware = actorMiddleware(db, { deploymentMode: "authenticated" });
          const next = vi.fn();
          const req = { header: (name: string) => (name.toLowerCase() === "authorization" ? `Bearer ${key.token}` : undefined), method: "POST", path: "/api/issues/x/merge-arming/release" } as any;
          const res = { locals: { releaseClock: { expired: true } } } as any;

          await middleware(req, res, next);

          expect(next).not.toHaveBeenCalled();
          expect(await lastUsed(key.id)).toBeNull();
        });
      });

      it("leaves other routes alone", async () => {
        const other = express();
        other.use(releaseRequestClock({ totalMs: 50 }));
        other.get("/api/issues/x/merge-arming/release", async (_req, res) => { await new Promise((r) => setTimeout(r, 200)); res.json({ ok: true }); });
        const res = await request(other).get("/api/issues/x/merge-arming/release");
        expect(res.body).toEqual({ ok: true });
      });
    });

    // The abandoned release voids its success while it still holds the publication lock.
    it("keeps the publication lock until an abandoned release has written its void, so a concurrent release's success stays newest", async () => {
      const { companyId } = await seedReleasable();
      const scope = createRequestScopedDb(db, { statementTimeoutMs: 5000, lockTimeoutMs: 5000, idleInTransactionMs: 5000, connectTimeoutMs: 2000 })!;
      const landed: string[] = [];
      let arrived = 0;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
          return createMockResponse({ state: "open", merged: false, draft: false, head: { sha: HEAD_SHA, ref: DELIVERY_BRANCH } });
        }
        if (url.includes("/statuses/") && init?.method === "POST") {
          const body = JSON.parse(String(init?.body));
          if (body.context !== "paperclip/approved") return createMockResponse({ id: 99 }, true, 201);
          arrived += 1;
          // A's success never answers; A's void takes a while to land.
          if (body.description === "released by A") return new Promise(() => {});
          if (String(body.description).startsWith("voided:")) await new Promise((resolve) => setTimeout(resolve, 300));
          landed.push(String(body.description).startsWith("voided:") ? "A-void" : String(body.description));
          return createMockResponse({ id: 2 }, true, 201);
        }
        if (url.includes("/statuses/")) return createMockResponse([]);
        throw new Error(`Unexpected release request: ${url}`);
      });
      let confirmedB = 0;
      try {
        const a = directRelease(companyId, {
          description: "released by A",
          deadlines: { totalMs: 400, fetchMs: 2000, compensationMs: 3000 },
          abandon: () => scope.cancel(),
          // A runs on its own dedicated session, as the route does.
          dbOverride: scope.db,
        });
        expect(await eventually(async () => arrived === 1)).toBe(true);
        const b = directRelease(companyId, {
          description: "released by B",
          recordConfirmation: async () => { confirmedB += 1; },
        });
        const [outA, outB] = await Promise.all([a, b]);

        expect(outA.kind).toBe("failed");
        expect(outA.message).toContain("voided by a failure status");
        expect(outB.kind).toBe("released");
        expect("confirmationMarker" in outB && outB.confirmationMarker).toBe("written");
        expect(confirmedB).toBe(1);
        expect(landed).toEqual(["A-void", "released by B"]);
      } finally {
        await scope.close();
      }
    }, 20_000);

    // ---- Round 8: the CI confirmation marker (paperclip/release-confirmed) ----

    it("writes the CI marker only after the confirmation is committed, naming the status it confirms", async () => {
      const { issueId } = await seedReleasable();
      let confirmationAtMarkerTime: unknown = "unread";
      installReleaseTransport({ postBody: { id: 7 } });
      const base = mockGhFetch.getMockImplementation()!;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && postedContext(init) === "paperclip/release-confirmed") {
          const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
          confirmationAtMarkerTime = (row!.executionState as { approvalStatus?: { releaseConfirmation?: unknown } } | null)?.approvalStatus?.releaseConfirmation;
        }
        return base(url, init);
      });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.outcome).toBe("released");
      expect(markerWrites()).toHaveLength(1);
      const marker = JSON.parse(String(markerWrites()[0]![1]!.body));
      expect(marker).toMatchObject({ state: "success", context: "paperclip/release-confirmed", description: "confirms status 7" });
      expect(markerWrites()[0]![0]).toContain(`/statuses/${HEAD_SHA}`);
      expect(confirmationAtMarkerTime).toMatchObject({ statusId: "7", headSha: HEAD_SHA });
    });

    it("answers released, says CI is not yet told, and re-writes the marker on the next release", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ postBody: { id: 7 } });
      const base = mockGhFetch.getMockImplementation()!;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && postedContext(init) === "paperclip/release-confirmed") return createMockResponse({ message: "boom" }, false, 500);
        return base(url, init);
      });

      const first = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      expect(first.status).toBe(200);
      expect(first.body.outcome).toBe("released");
      expect(first.body.message).toContain("CI confirmation marker could NOT be written");

      // The success is on the head, confirmed in the database, but the marker never landed.
      const confirmed = { ...approvedRow("success", CONTROL_PLANE_CREATOR), id: 7, description: `released by user:u for ${HEAD_SHA}: earlier` };
      mockGhFetch.mockClear();
      installReleaseTransport({ statuses: [confirmed], postBody: { id: 8 } });
      const second = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(second.body.outcome).toBe("already_approved");
      expect(second.body.message).toContain("marker was re-written");
      expect(statusWrites()).toEqual([]);
      expect(JSON.parse(String(markerWrites()[0]![1]!.body)).description).toBe("confirms status 7");
    });

    it("does not re-write the marker when it is already on the head", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ postBody: { id: 7 } });
      await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });
      const confirmed = { ...approvedRow("success", CONTROL_PLANE_CREATOR), id: 7, description: `released by user:u for ${HEAD_SHA}: earlier` };
      const marker = { ...approvedRow("success", CONTROL_PLANE_CREATOR), id: 8, context: "paperclip/release-confirmed", description: "confirms status 7" };
      mockGhFetch.mockClear();
      installReleaseTransport({ statuses: [marker, confirmed] });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.body.outcome).toBe("already_approved");
      expect(markerWrites()).toEqual([]);
    });

    it("writes no marker when the release is not confirmed", async () => {
      const { issueId } = await seedReleasable();
      installReleaseTransport({ prReadFailsAfterWrite: true });

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: HEAD_SHA, reason: RELEASE_REASON });

      expect(res.status).toBe(409);
      expect(markerWrites()).toEqual([]);
    }, 20_000);

    it("rejects a malformed body with 400 before any GitHub I/O", async () => {
      const { issueId } = await seedReleasable();

      const res = await request(app).post(`/api/issues/${issueId}/merge-arming/release`).send({ headSha: "abc", reason: "" });

      expect(res.status).toBe(400);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });
  });

});

describeEmbeddedPostgres("PATCH /issues/:id delivery identity (ADR-091 D1 SUP-14824)", () => {
  let db: Db;
  let app: express.Express;
  let currentActor: Express.Request["actor"];
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let previousSchedulingSuppression: string | undefined;

  beforeAll(async () => {
    previousSchedulingSuppression = process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = "true";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-delivery-identity-write-");
    db = createDb(tempDb.connectionString);
    app = createApp();
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
    if (previousSchedulingSuppression === undefined) {
      delete process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    } else {
      process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = previousSchedulingSuppression;
    }
  });

  beforeEach(async () => {
    await db.delete(issueDeliveryReceiptLinks);
    await db.delete(issueDeliveryReceipts);
    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issueExecutionDecisions);
    await db.delete(issues);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(authUsers);
    await db.delete(companies);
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
    return {
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId,
    } as unknown as Express.Request["actor"];
  }

  function boardActor(companyId: string): Express.Request["actor"] {
    return {
      type: "board",
      userId: USER_ID,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
    } as unknown as Express.Request["actor"];
  }

  interface SeedOpts {
    executionRunId?: string | null;
    status?: string;
    strategyType?: "project_primary" | "git_worktree";
    deliveryBranch?: string | null;
    /** Seed the card with no execution workspace at all (execution_workspace_id NULL). */
    noWorkspace?: boolean;
    /**
     * SUP-15909: make the execution-workspace row a real `shared_workspace` row
     * OWNED BY ANOTHER issue, carrying the given carrier branch — the ADR-083
     * carrier-child shape. Default undefined leaves the row isolated.
     */
    sharedWorkspaceOwnerBranch?: string;
    /**
     * ADR-091 D1 (SUP-15909): when true together with sharedWorkspaceOwnerBranch,
     * the owner issue is NOT wired as the card's parent, so it is an UNRELATED
     * (non-ancestor) owner — the laundering shape D1 must refuse.
     */
    unrelatedOwner?: boolean;
    /** R20: give the card a review stage plus a stallEscalation arbiter. */
    stallPolicy?: boolean;
  }

  async function seedIssue(opts: SeedOpts = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Delivery Identity Co",
      issuePrefix: "SUP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: USER_ID,
      status: "active",
      membershipRole: "owner",
      updatedAt: now,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "TEA-Core/paperclip",
      status: "in_progress",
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
      repoUrl: REPO_URL,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    // R20 stall policy: a human reviewer (so the in_review hand-off wakes no
    // agent run this suite would have to drain) and an agent stall arbiter.
    const reviewerUserId = "stall-reviewer-user";
    const arbiterAgentId = randomUUID();
    if (opts.stallPolicy) {
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: reviewerUserId,
        status: "active",
        membershipRole: "operator",
        updatedAt: now,
      });
      await db.insert(agents).values({
        id: arbiterAgentId,
        companyId,
        name: "Arbiter",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
    }
    if (opts.executionRunId) {
      await db.insert(heartbeatRuns).values({
        id: opts.executionRunId,
        companyId,
        agentId,
        status: "running",
      });
    }
    // SUP-15909: a carrier child's workspace row is the OWNER's shared row, so
    // the owner card must exist before the FK-bearing row can point at it.
    let carrierOwnerIssueId: string | null = null;
    if (opts.sharedWorkspaceOwnerBranch) {
      carrierOwnerIssueId = randomUUID();
      await db.insert(issues).values({
        id: carrierOwnerIssueId,
        companyId,
        identifier: "SUP-14823-1",
        issueNumber: 2,
        title: "Carrier owner card",
        status: "in_progress",
        priority: "medium",
        assigneeUserId: USER_ID,
        createdByUserId: USER_ID,
        projectId,
        projectWorkspaceId,
      });
    }
    if (!opts.noWorkspace) {
      await db.insert(executionWorkspaces).values({
        id: executionWorkspaceId,
        companyId,
        projectId,
        ...(carrierOwnerIssueId
          ? { mode: "shared_workspace", sourceIssueId: carrierOwnerIssueId }
          : { mode: "isolated" }),
        strategyType: opts.strategyType ?? "git_worktree",
        name: "card-ws",
        status: "active",
        branchName: opts.strategyType === "project_primary"
          ? opts.deliveryBranch ?? null
          : opts.sharedWorkspaceOwnerBranch ?? (opts.deliveryBranch === null ? null : "SUP-14824-branch"),
        repoUrl: REPO_URL,
        createdAt: now,
        updatedAt: now,
      });
    }
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: "SUP-14824-1",
      issueNumber: 1,
      title: "Delivery identity test card",
      status: opts.status ?? "in_progress",
      priority: "medium",
      assigneeUserId: USER_ID,
      createdByUserId: USER_ID,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId: opts.noWorkspace ? null : executionWorkspaceId,
      executionRunId: opts.executionRunId ?? null,
      // ADR-091 D1 (SUP-15909): wire the carrier owner as a genuine strict ancestor
      // (the card's parent) so the shared-workspace carrier row passes the ADR-083
      // gate — UNLESS the test explicitly asks for an unrelated (non-ancestor) owner.
      ...(carrierOwnerIssueId && !opts.unrelatedOwner ? { parentId: carrierOwnerIssueId } : {}),
      ...(opts.stallPolicy
        ? {
            executionPolicy: {
              mode: "normal",
              commentRequired: true,
              stages: [{
                id: randomUUID(),
                type: "review",
                approvalsNeeded: 1,
                participants: [{ id: randomUUID(), type: "user", userId: reviewerUserId }],
              }],
              stallEscalation: { afterRounds: 2, toAgentId: arbiterAgentId },
            },
          }
        : {}),
    });

    return { companyId, issueId, agentId };
  }

  it("persists deliveryIdentity on in_review transition from lease holder (AC4)", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({ executionRunId: runId });
    currentActor = agentActor(companyId, agentId, runId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-branch",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(200);
    const [row] = await db
      .select({ executionState: issues.executionState, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_review");
    const delivery = (row!.executionState ?? {})?.delivery as Record<string, unknown> | undefined;
    expect(delivery).toBeDefined();
    expect(delivery!.repo).toEqual({ owner: OWNER, repo: REPO });
    expect(delivery!.branch).toBe("SUP-14824-branch");
    expect(delivery!.headSha).toBe(HEAD_SHA);
    expect(delivery!.recordedByRunId).toBe(runId);
    expect(typeof delivery!.recordedAt).toBe("string");
    // R20: a card whose policy names no stall arbiter keeps its execution state
    // unchanged: no structured head is stamped.
    expect(row!.executionState).not.toHaveProperty("deliveredHeadSha");
  });

  it("stamps the structured delivered head on in_review only for a policy with stallEscalation (R20)", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({ executionRunId: runId, stallPolicy: true });
    currentActor = agentActor(companyId, agentId, runId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-branch",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [row] = await db
      .select({ executionState: issues.executionState, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_review");
    expect(row!.executionState).toMatchObject({ status: "pending", deliveredHeadSha: HEAD_SHA });
  });

  it("records deliveryIdentity for a project_primary workspace with no persisted branch (SUP-18325)", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({
      executionRunId: runId,
      strategyType: "project_primary",
      deliveryBranch: null,
    });
    currentActor = agentActor(companyId, agentId, runId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-project-primary",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [workspace] = await db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, (await db.select({ executionWorkspaceId: issues.executionWorkspaceId }).from(issues).where(eq(issues.id, issueId)))[0]!.executionWorkspaceId!));
    expect(workspace!.branchName).toBe("SUP-14824-project-primary");
  });

  it("stamps a re-delivery on a new branch after a bounce left a stale recorded delivery and a branchless workspace row", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({
      executionRunId: runId,
      strategyType: "project_primary",
      deliveryBranch: null,
    });
    await db
      .update(issues)
      .set({
        executionState: {
          delivery: {
            repo: { owner: OWNER, repo: REPO },
            branch: "SUP-14824-first-delivery",
            headSha: HEAD_SHA,
          },
        },
      })
      .where(eq(issues.id, issueId));
    currentActor = agentActor(companyId, agentId, runId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-redo",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [row] = await db
      .select({ executionState: issues.executionState, workspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, issueId));
    const delivery = (row!.executionState ?? {})?.delivery as Record<string, unknown> | undefined;
    expect(delivery!.branch).toBe("SUP-14824-redo");
    const [workspace] = await db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, row!.workspaceId!));
    expect(workspace!.branchName).toBe("SUP-14824-redo");
  });

  it("records a carrier child delivery identity on its owner's carrier branch (SUP-15909)", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({
      executionRunId: runId,
      sharedWorkspaceOwnerBranch: "SUP-14823-carrier-branch",
    });
    currentActor = agentActor(companyId, agentId, runId);

    // ADR-083 carrier child: the card's execution-workspace row is the owner's
    // shared row, so its control-plane delivery branch IS the owner's carrier
    // branch. Recording it must still succeed — no carrier-mode regression.
    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14823-carrier-branch",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(200);
    const [row] = await db
      .select({ executionState: issues.executionState, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_review");
    const delivery = (row!.executionState ?? {})?.delivery as Record<string, unknown> | undefined;
    expect(delivery).toBeDefined();
    expect(delivery!.branch).toBe("SUP-14823-carrier-branch");
  });

  it.each([[true, false, false], [false, false, false], [true, true, false], [false, false, true]])("preserves delivery state and heads (stall %s, self-owned refresh %s, stale binding %s)", async (stallPolicy, withReviewRequest, withStaleDelivery) => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({ executionRunId: runId, stallPolicy });
    const [child] = await db.select().from(issues).where(eq(issues.id, issueId));
    const ownerId = randomUUID();
    const workspaceId = randomUUID();
    const branch = "SUP-14823-carrier-branch";
    await db.insert(issues).values({
      id: ownerId, companyId, identifier: "SUP-14823-carrier", issueNumber: 2, title: "Carrier",
      status: "in_progress", priority: "medium", projectId: child!.projectId,
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId, companyId, projectId: child!.projectId!, sourceIssueId: ownerId, mode: "isolated",
      strategyType: "git_worktree", name: "carrier", status: "active", branchName: branch, repoUrl: REPO_URL,
    });
    await db.update(issues).set({ executionWorkspaceId: workspaceId }).where(eq(issues.id, ownerId));
    await db.update(issues).set({ parentId: ownerId }).where(eq(issues.id, issueId));
    await db.update(executionWorkspaces).set({ sourceIssueId: issueId }).where(eq(executionWorkspaces.id, child!.executionWorkspaceId!));
    if (withStaleDelivery) {
      await db.update(issues).set({ executionPolicy: null, executionState: { ...child!.executionState, delivery: {
        kind: "as05_bound_pr", branch: "previous-carrier", headSha: "a".repeat(40),
        repo: { owner: OWNER, repo: REPO }, prNumber: PR_NUMBER + 1,
        prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER + 1}`,
        cardBranch: "SUP-14824-branch", sourceIssueId: issueId,
      } } }).where(eq(issues.id, issueId));
    }
    if (withReviewRequest) {
      const policy = child!.executionPolicy as { stages: Array<{ id: string }> };
      await db.update(issues).set({
        status: "in_review", assigneeUserId: "stall-reviewer-user",
        executionState: {
          status: "pending", currentStageId: policy.stages[0]!.id, currentStageIndex: 0, currentStageType: "review",
          currentParticipant: { type: "user", userId: "stall-reviewer-user" },
          returnAssignee: { type: "agent", agentId }, completedStageIds: [],
          lastDecisionId: null, lastDecisionOutcome: null, reviewRequest: null,
        },
      }).where(eq(issues.id, issueId));
    }
    const deliveryBranch = withReviewRequest
      ? (await db.select({ branch: executionWorkspaces.branchName }).from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, child!.executionWorkspaceId!)))[0]!.branch!
      : branch;
    currentActor = withReviewRequest ? boardActor(companyId) : agentActor(companyId, agentId, runId);
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue(GITHUB_TOKEN);
    mockGhFetch.mockImplementation(async () => createMockResponse({
      state: "open", draft: false, merged: false,
      head: { ref: deliveryBranch, sha: HEAD_SHA, repo: { full_name: `${OWNER}/${REPO}` } }, base: { ref: "main" },
    }));
    const response = await request(app).patch(`/api/issues/${issueId}`).send({
      ...(withReviewRequest ? { reviewRequest: { instructions: "Review the exact delivery." } } : { status: "in_review" }),
      deliveryIdentity: {
        repo: { owner: OWNER, repo: REPO }, branch: deliveryBranch, headSha: HEAD_SHA,
        prNumber: PR_NUMBER, prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
      },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    if (withReviewRequest) {
      expect(row!.executionState).toMatchObject({
        delivery: { branch: deliveryBranch, headSha: HEAD_SHA, prNumber: PR_NUMBER },
        reviewRequest: { instructions: "Review the exact delivery." },
      });
      expect(row!.executionState?.childCarrierClaim).toBeUndefined();
    } else {
      expect(row!.executionState).toMatchObject({ childCarrierClaim: { prNumber: PR_NUMBER, headSha: HEAD_SHA } });
      expect(row!.executionState?.delivery).toBeUndefined();
    }
    expect(row!.executionState?.deliveredHeadSha).toBe(stallPolicy ? HEAD_SHA : undefined);
    expect(row!.executionWorkspaceId).toBe(child!.executionWorkspaceId);
  });

  it("board refresh on an in_review child records a carrier claim for its ancestor carrier PR", async () => {
    const runId = randomUUID();
    const { companyId, issueId } = await seedIssue({ executionRunId: runId });
    const [child] = await db.select().from(issues).where(eq(issues.id, issueId));
    const ownerId = randomUUID();
    const workspaceId = randomUUID();
    const carrierBranch = "SUP-14823-carrier-branch";
    await db.insert(issues).values({
      id: ownerId, companyId, identifier: "SUP-14823-carrier", issueNumber: 2, title: "Carrier",
      status: "in_progress", priority: "medium", projectId: child!.projectId,
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId, companyId, projectId: child!.projectId!, sourceIssueId: ownerId, mode: "isolated",
      strategyType: "git_worktree", name: "carrier", status: "active", branchName: carrierBranch, repoUrl: REPO_URL,
    });
    await db.update(issues).set({ executionWorkspaceId: workspaceId }).where(eq(issues.id, ownerId));
    await db.update(issues).set({ parentId: ownerId, status: "in_review" }).where(eq(issues.id, issueId));
    await db.update(executionWorkspaces).set({ sourceIssueId: issueId }).where(eq(executionWorkspaces.id, child!.executionWorkspaceId!));
    currentActor = boardActor(companyId);
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue(GITHUB_TOKEN);
    mockGhFetch.mockImplementation(async () => createMockResponse({
      state: "open", draft: false, merged: false,
      head: { ref: carrierBranch, sha: HEAD_SHA, repo: { full_name: `${OWNER}/${REPO}` } }, base: { ref: "main" },
    }));

    const response = await request(app).patch(`/api/issues/${issueId}`).send({
      deliveryIdentity: {
        repo: { owner: OWNER, repo: REPO }, branch: carrierBranch, headSha: HEAD_SHA,
        prNumber: PR_NUMBER, prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
      },
    });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(row!.executionState).toMatchObject({ childCarrierClaim: { prNumber: PR_NUMBER, headSha: HEAD_SHA } });
    expect(row!.executionState?.delivery).toBeUndefined();
  });

  it("still writes as05_bound_pr for a shared-workspace child binding its ancestor carrier's PR, with no carrier claim (SUP-24619)", async () => {
    const runId = randomUUID();
    const carrierBranch = "SUP-14823-carrier-branch";
    const { companyId, issueId, agentId } = await seedIssue({
      executionRunId: runId,
      sharedWorkspaceOwnerBranch: carrierBranch,
    });
    currentActor = agentActor(companyId, agentId, runId);
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue(GITHUB_TOKEN);
    mockGhFetch.mockImplementation(async () =>
      createMockResponse({
        state: "open",
        draft: false,
        merged: false,
        head: { ref: carrierBranch, sha: HEAD_SHA, repo: { full_name: `${OWNER}/${REPO}` } },
        base: { ref: "main" },
      }),
    );

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: carrierBranch,
          headSha: HEAD_SHA,
          prNumber: PR_NUMBER,
          prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [row] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    const state = (row!.executionState ?? {}) as Record<string, unknown>;
    expect(state.childCarrierClaim).toBeUndefined();
    const delivery = state.delivery as Record<string, unknown> | undefined;
    expect(delivery?.kind).toBe("as05_bound_pr");
    expect(delivery?.prNumber).toBe(PR_NUMBER);
    expect(delivery?.cardBranch).toBe(carrierBranch);
  });

  it("rejects deliveryIdentity when the recorded branch is not the card's execution-workspace branch (SUP-15909)", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({ executionRunId: runId });
    currentActor = agentActor(companyId, agentId, runId);

    // The card's execution-workspace row names "SUP-14824-branch". Recording a
    // foreign same-repo branch must be rejected BEFORE any write lands — the
    // card-boundary half D1 exists to close.
    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-999-foreign-branch",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    expect(res.body.details.recordedBranch).toBe("SUP-999-foreign-branch");
    expect(res.body.details.controlPlaneBranch).toBe("SUP-14824-branch");
    // No partial write: status stays in_progress and no delivery recorded.
    const [row] = await db
      .select({ executionState: issues.executionState, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_progress");
    expect((row!.executionState ?? {})?.delivery).toBeUndefined();
  });

  it("rejects deliveryIdentity whose branch differs from the card's workspace branch only by case (SUP-20771)", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({ executionRunId: runId });
    currentActor = agentActor(companyId, agentId, runId);

    // Git refs are case-sensitive: "sup-14824-branch" is not the workspace's "SUP-14824-branch".
    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "sup-14824-branch",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    const [row] = await db
      .select({ executionState: issues.executionState, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_progress");
    expect((row!.executionState ?? {})?.delivery).toBeUndefined();
  });

  it("rejects deliveryIdentity when the recorded branch is owned by an unrelated (non-ancestor) issue (SUP-15909)", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({
      executionRunId: runId,
      sharedWorkspaceOwnerBranch: "SUP-14823-carrier-branch",
      unrelatedOwner: true,
    });
    currentActor = agentActor(companyId, agentId, runId);

    // The card's execution-workspace row is a shared row sourced to an UNRELATED
    // issue (not its ancestor). Even though the recorded branch EXACTLY equals the
    // row's branch_name, the gate must refuse: the card cannot be proven to have
    // delivered on a branch it neither owns nor lawfully inherits. This is the
    // write-time half of the ancestor check (CR: recorded-delivery-branch-ancestor-
    // unvalidated).
    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14823-carrier-branch",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    expect(res.body.details.recordedBranch).toBe("SUP-14823-carrier-branch");
    expect(res.body.details.controlPlaneBranch).toBe("SUP-14823-carrier-branch");
    expect(res.body.details.ownerIssueId).toBeTruthy();
    expect(res.body.details.reason).toMatch(/not its ADR-083 carrier owner/);
    // No partial write: status stays in_progress and no delivery recorded.
    const [row] = await db
      .select({ executionState: issues.executionState, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_progress");
    expect((row!.executionState ?? {})?.delivery).toBeUndefined();
  });

  it("rejects deliveryIdentity when actor does not hold the lease (AC4)", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({ executionRunId: runId });
    // Use a DIFFERENT run ID — this actor does not hold the lease.
    const otherRunId = randomUUID();
    // Create a heartbeat run for the other runId so the route can resolve it.
    await db.insert(heartbeatRuns).values({
      id: otherRunId,
      companyId,
      agentId,
      status: "running",
    });
    currentActor = agentActor(companyId, agentId, otherRunId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-delivery",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("delivery_identity_write_rejected");
    expect(res.body.details.holdsLease).toBe(false);
    // No partial write: status stays in_progress and no delivery recorded.
    const [row] = await db
      .select({ executionState: issues.executionState, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_progress");
    expect((row!.executionState ?? {})?.delivery).toBeUndefined();
  });

  it("rejects deliveryIdentity on a non-in_review transition (AC4)", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({
      executionRunId: runId,
      status: "in_progress",
    });
    currentActor = agentActor(companyId, agentId, runId);

    // Transition to done, NOT in_review — deliveryIdentity must be rejected.
    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "done",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-delivery",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_write_rejected");
    expect(res.body.details.enteringReview).toBe(false);
  });

  it("rejects deliveryIdentity when the recorded repo is not the card's project repo (F1)", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({ executionRunId: runId });
    currentActor = agentActor(companyId, agentId, runId);

    // The card's project repo is TEA-Core/paperclip (REPO_URL). Naming a sibling
    // repo in deliveryIdentity must be rejected BEFORE any write lands.
    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: "OTHER", repo: "other-repo" },
          branch: "SUP-14824-delivery",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_write_rejected");
    expect(res.body.details.holdsLease).toBe(true);
    expect(res.body.details.enteringReview).toBe(true);
    expect(res.body.details.recordedRepo).toBe("OTHER/other-repo");
    expect(res.body.details.projectRepo).toBe("TEA-Core/paperclip");
    // No partial write: status stays in_progress and no delivery recorded.
    const [row] = await db
      .select({ executionState: issues.executionState, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_progress");
    expect((row!.executionState ?? {})?.delivery).toBeUndefined();
  });

  it("allows the board to refresh deliveryIdentity on a card already in_review", async () => {
    const { companyId, issueId } = await seedIssue({ status: "in_review" });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-branch",
          headSha: OTHER_HEAD_SHA,
          prNumber: PR_NUMBER,
          prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [row] = await db
      .select({ executionState: issues.executionState, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_review");
    const delivery = (row!.executionState ?? {})?.delivery as Record<string, unknown> | undefined;
    expect(delivery).toBeDefined();
    expect(delivery!.branch).toBe("SUP-14824-branch");
    expect(delivery!.headSha).toBe(OTHER_HEAD_SHA);
    expect(delivery!.prNumber).toBe(PR_NUMBER);
  });

  it("still rejects an agent refreshing deliveryIdentity on a card already in_review", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({
      executionRunId: runId,
      status: "in_review",
    });
    currentActor = agentActor(companyId, agentId, runId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-branch",
          headSha: OTHER_HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_write_rejected");
    const [row] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect((row!.executionState ?? {})?.delivery).toBeUndefined();
  });

  it("allows the board to record deliveryIdentity on an in_review card with no execution workspace", async () => {
    const { companyId, issueId } = await seedIssue({ status: "in_review", noWorkspace: true });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-1-delivered",
          headSha: HEAD_SHA,
          prNumber: PR_NUMBER,
          prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [row] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    const delivery = (row!.executionState ?? {})?.delivery as Record<string, unknown> | undefined;
    expect(delivery).toBeDefined();
    expect(delivery!.branch).toBe("SUP-14824-1-delivered");
  });

  it("rejects a board record on a no-workspace card that binds no PR", async () => {
    const { companyId, issueId } = await seedIssue({ status: "in_review", noWorkspace: true });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-1-delivered",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    const [row] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect((row!.executionState ?? {})?.delivery).toBeUndefined();
  });

  it("rejects a board record on a no-workspace card whose branch is not anchored to the card (ADR-091 D1)", async () => {
    const { companyId, issueId } = await seedIssue({ status: "in_review", noWorkspace: true });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-999-foreign-branch",
          headSha: HEAD_SHA,
          prNumber: PR_NUMBER,
          prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    const [row] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect((row!.executionState ?? {})?.delivery).toBeUndefined();
  });

  it("rejects a board delivery record while moving a card into in_review without the lease", async () => {
    const { companyId, issueId } = await seedIssue({ status: "in_progress" });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-branch",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_write_rejected");
    const [row] = await db
      .select({ executionState: issues.executionState, status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_progress");
    expect((row!.executionState ?? {})?.delivery).toBeUndefined();
  });

  async function workspaceBranchOf(issueId: string) {
    const [issueRow] = await db
      .select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, issueId));
    const [workspace] = await db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, issueRow!.executionWorkspaceId!));
    return workspace!.branchName;
  }

  async function recordedDeliveryOf(issueId: string) {
    const [row] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    return (row!.executionState ?? {})?.delivery;
  }

  it("refuses a board deliveryIdentity write on a card that is not in review, and accepts it on a card in review (mutant D3)", async () => {
    // Pins the board-refresh guard in the deliveryIdentity write gate: a
    // board actor may refresh the record only while the card is already
    // in_review. Dropping or inverting that status condition lets a board
    // write persist a delivery record on a card in any other state.
    const write = () => ({
      deliveryIdentity: {
        repo: { owner: OWNER, repo: REPO },
        branch: "SUP-14824-branch",
        headSha: HEAD_SHA,
      },
    });
    // One card throughout: the company issue prefix is globally unique, so
    // the card's status is flipped directly between attempts. A refused
    // write persists nothing, so each attempt starts from the same record.
    const { companyId, issueId } = await seedIssue({ status: "todo" });
    currentActor = boardActor(companyId);
    for (const status of ["todo", "blocked", "done", "in_progress"]) {
      await db.update(issues).set({ status }).where(eq(issues.id, issueId));

      const res = await request(app).patch(`/api/issues/${issueId}`).send(write());

      expect(res.status, `${status}: ${JSON.stringify(res.body)}`).toBe(422);
      expect(res.body.code).toBe("delivery_identity_write_rejected");
      expect(await recordedDeliveryOf(issueId)).toBeUndefined();
    }

    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));

    const res = await request(app).patch(`/api/issues/${issueId}`).send(write());

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await recordedDeliveryOf(issueId) as Record<string, unknown>).branch).toBe("SUP-14824-branch");
  });

  it("persists a card-anchored board-stamped branch onto the card's own project_primary row that lost its branch", async () => {
    const { companyId, issueId } = await seedIssue({
      status: "in_review",
      strategyType: "project_primary",
      deliveryBranch: null,
    });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-1-restored",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await workspaceBranchOf(issueId)).toBe("SUP-14824-1-restored");
  });

  it("rejects a board stamp of a foreign branch onto the card's own null-branch project_primary row (ADR-091 D1)", async () => {
    const { companyId, issueId } = await seedIssue({
      status: "in_review",
      strategyType: "project_primary",
      deliveryBranch: null,
    });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-999-foreign-branch",
          headSha: HEAD_SHA,
          prNumber: 999,
          prUrl: `https://github.com/${OWNER}/${REPO}/pull/999`,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    expect(await workspaceBranchOf(issueId)).toBeNull();
    expect(await recordedDeliveryOf(issueId)).toBeUndefined();
  });

  it("rejects a board stamp onto a null-branch git_worktree row the transaction could not persist", async () => {
    const { companyId, issueId } = await seedIssue({
      status: "in_review",
      strategyType: "git_worktree",
      deliveryBranch: null,
    });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-1-restored",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    expect(await workspaceBranchOf(issueId)).toBeNull();
    expect(await recordedDeliveryOf(issueId)).toBeUndefined();
  });

  it("rejects a board stamp onto an ancestor-owned shared row with no branch", async () => {
    const { companyId, issueId } = await seedIssue({
      status: "in_review",
      strategyType: "project_primary",
      deliveryBranch: null,
      sharedWorkspaceOwnerBranch: "SUP-14823-carrier-branch",
    });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-1-restored",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    expect(await workspaceBranchOf(issueId)).toBeNull();
    expect(await recordedDeliveryOf(issueId)).toBeUndefined();
  });

  async function insertReboundWorkspace(issueId: string, branchName: string) {
    const [seeded] = await db
      .select({ companyId: issues.companyId, projectId: issues.projectId })
      .from(issues)
      .where(eq(issues.id, issueId));
    const reboundWorkspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: reboundWorkspaceId,
      companyId: seeded!.companyId,
      projectId: seeded!.projectId!,
      mode: "isolated",
      strategyType: "git_worktree",
      name: "rebound-ws",
      status: "active",
      branchName,
      repoUrl: REPO_URL,
    });
    return reboundWorkspaceId;
  }

  async function boundWorkspaceOf(issueId: string) {
    const [row] = await db
      .select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, issueId));
    return row!.executionWorkspaceId;
  }

  it.each([
    ["path traversal", "SUP-14824-1-../x"],
    ["percent-encoded traversal", "SUP-14824-1-%2F.."],
    ["a lower-case percent-encoded dot pair", "SUP-14824-1-%2e%2e/x"],
    ["a newline", "SUP-14824-1-line\nbreak"],
    ["a NUL character", "SUP-14824-1-nul\u0000byte"],
    ["a lone surrogate", "SUP-14824-1-\uD800x"],
  ])("refuses a board delivery record whose branch is git-invalid (%s) with 422, persisting nothing", async (_label, branch) => {
    const { companyId, issueId } = await seedIssue({ status: "in_review" });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch,
          headSha: HEAD_SHA,
          prNumber: PR_NUMBER,
          prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    expect(await recordedDeliveryOf(issueId)).toBeUndefined();
  });

  it.each(["SUP-14824-1-100%", "SUP-14824-1-fix-50%-cpu"])(
    "accepts a board delivery record whose branch has a lone percent sign (%s)",
    async (branch) => {
      const { companyId, issueId } = await seedIssue({ status: "in_review", deliveryBranch: branch });
      const [seededIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
      await db
        .update(executionWorkspaces)
        .set({ branchName: branch })
        .where(eq(executionWorkspaces.id, seededIssue!.executionWorkspaceId!));
      currentActor = boardActor(companyId);

      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({
          deliveryIdentity: {
            repo: { owner: OWNER, repo: REPO },
            branch,
            headSha: HEAD_SHA,
          },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await recordedDeliveryOf(issueId) as Record<string, unknown>).branch).toBe(branch);
    },
  );

  it("refuses a board delivery record whose branch equals the workspace branch but is git-invalid (write-validation mutant)", async () => {
    const branch = "SUP-14824-1-../x";
    const { companyId, issueId } = await seedIssue({ status: "in_review", deliveryBranch: branch });
    const [seededIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    await db
      .update(executionWorkspaces)
      .set({ branchName: branch })
      .where(eq(executionWorkspaces.id, seededIssue!.executionWorkspaceId!));
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch,
          headSha: HEAD_SHA,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    expect(await recordedDeliveryOf(issueId)).toBeUndefined();
  });

  it("accepts a board delivery record with a valid Unicode branch name", async () => {
    const branch = "SUP-14824-1-café-修正";
    const { companyId, issueId } = await seedIssue({ status: "in_review", deliveryBranch: branch });
    const [seededIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    await db
      .update(executionWorkspaces)
      .set({ branchName: branch })
      .where(eq(executionWorkspaces.id, seededIssue!.executionWorkspaceId!));
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch,
          headSha: HEAD_SHA,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await recordedDeliveryOf(issueId) as Record<string, unknown>).branch).toBe(branch);
  });

  describe("a board delivery refresh in the same PATCH as a status change", () => {
    const branch = "SUP-14824-1-refresh";

    async function seedInReviewOnBranch() {
      const seeded = await seedIssue({ status: "in_review" });
      const [seededIssue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
      await db
        .update(executionWorkspaces)
        .set({ branchName: branch })
        .where(eq(executionWorkspaces.id, seededIssue!.executionWorkspaceId!));
      currentActor = boardActor(seeded.companyId);
      return seeded;
    }

    const deliveryIdentity = () => ({
      repo: { owner: OWNER, repo: REPO },
      branch,
      headSha: HEAD_SHA,
      prNumber: PR_NUMBER,
      prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
    });

    async function statusOf(issueId: string) {
      const [row] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
      return row!.status;
    }

    it.each(["done", "in_progress"])(
      "refuses a record that rides with status %s, persisting neither the record nor the status",
      async (status) => {
        const { issueId } = await seedInReviewOnBranch();

        const res = await request(app)
          .patch(`/api/issues/${issueId}`)
          .send({ status, deliveryIdentity: deliveryIdentity() });

        expect(res.status, JSON.stringify(res.body)).toBe(422);
        expect(res.body.code).toBe("delivery_identity_write_rejected");
        expect(await statusOf(issueId)).toBe("in_review");
        expect(await recordedDeliveryOf(issueId)).toBeUndefined();
      },
    );

    it("accepts the refresh alone, then the status change alone, keeping the refreshed record", async () => {
      const { issueId } = await seedInReviewOnBranch();

      const refresh = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ deliveryIdentity: deliveryIdentity() });
      expect(refresh.status, JSON.stringify(refresh.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("in_review");
      expect((await recordedDeliveryOf(issueId) as Record<string, unknown>).branch).toBe(branch);

      const verdict = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_progress" });
      expect(verdict.status, JSON.stringify(verdict.body)).toBe(200);
      expect(await statusOf(issueId)).toBe("in_progress");
      expect((await recordedDeliveryOf(issueId) as Record<string, unknown>).branch).toBe(branch);
    });

    it("accepts a refresh that restates the unchanged in_review status", async () => {
      const { issueId } = await seedInReviewOnBranch();

      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_review", deliveryIdentity: deliveryIdentity() });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await recordedDeliveryOf(issueId) as Record<string, unknown>).branch).toBe(branch);
    });
  });

  it("refuses a board delivery record that also rebinds the card's workspace, then accepts the two separate PATCHes (orphan card)", async () => {
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    try {
      const { companyId, issueId } = await seedIssue({ status: "in_review", noWorkspace: true });
      const reboundWorkspaceId = await insertReboundWorkspace(issueId, "SUP-14824-branch");
      currentActor = boardActor(companyId);
      const deliveryIdentity = {
        repo: { owner: OWNER, repo: REPO },
        branch: "SUP-14824-branch",
        headSha: HEAD_SHA,
        prNumber: PR_NUMBER,
        prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
      };

      const combined = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ executionWorkspaceId: reboundWorkspaceId, deliveryIdentity });
      expect(combined.status).toBe(422);
      expect(combined.body.code).toBe("delivery_identity_branch_write_rejected");
      expect(await boundWorkspaceOf(issueId)).toBeNull();
      expect(await recordedDeliveryOf(issueId)).toBeUndefined();

      const rebind = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ executionWorkspaceId: reboundWorkspaceId });
      expect(rebind.status, JSON.stringify(rebind.body)).toBe(200);
      expect(await boundWorkspaceOf(issueId)).toBe(reboundWorkspaceId);

      const record = await request(app).patch(`/api/issues/${issueId}`).send({ deliveryIdentity });
      expect(record.status, JSON.stringify(record.body)).toBe(200);
      expect((await recordedDeliveryOf(issueId) as Record<string, unknown>).branch).toBe("SUP-14824-branch");
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    }
  });

  it("refuses a board record that also rebinds a null-branch project_primary row, and leaves the old row unstamped", async () => {
    const { companyId, issueId } = await seedIssue({
      status: "in_review",
      strategyType: "project_primary",
      deliveryBranch: null,
    });
    const oldWorkspaceId = await boundWorkspaceOf(issueId);
    const reboundWorkspaceId = await insertReboundWorkspace(issueId, "SUP-14824-other-branch");
    currentActor = boardActor(companyId);

    const combined = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        executionWorkspaceId: reboundWorkspaceId,
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-1-restored",
          headSha: HEAD_SHA,
        },
      });

    expect(combined.status).toBe(422);
    expect(combined.body.code).toBe("delivery_identity_branch_write_rejected");
    expect(await boundWorkspaceOf(issueId)).toBe(oldWorkspaceId);
    expect(await workspaceBranchOf(issueId)).toBeNull();
    expect(await recordedDeliveryOf(issueId)).toBeUndefined();

    const record = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-1-restored",
          headSha: HEAD_SHA,
        },
      });
    expect(record.status, JSON.stringify(record.body)).toBe(200);
    expect(await workspaceBranchOf(issueId)).toBe("SUP-14824-1-restored");
  });

  describe("a project_primary stamp with enableIsolatedWorkspaces on and a project override policy (SUP-24798)", () => {
    async function setProjectPolicy(issueId: string, policy: Record<string, unknown> | null) {
      const [row] = await db.select({ projectId: issues.projectId }).from(issues).where(eq(issues.id, issueId));
      await db.update(projects).set({ executionWorkspacePolicy: policy }).where(eq(projects.id, row!.projectId!));
    }

    function stampIdentity(branch: string) {
      return { repo: { owner: OWNER, repo: REPO }, branch, headSha: HEAD_SHA };
    }

    beforeEach(async () => {
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    });

    afterEach(async () => {
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    });

    it("accepts the board stamp onto the card's own null-branch row when allowIssueOverride is false", async () => {
      const { companyId, issueId } = await seedIssue({
        status: "in_review",
        strategyType: "project_primary",
        deliveryBranch: null,
      });
      await setProjectPolicy(issueId, { enabled: true, allowIssueOverride: false });
      const boundWorkspaceId = await boundWorkspaceOf(issueId);
      currentActor = boardActor(companyId);

      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ deliveryIdentity: stampIdentity("SUP-14824-1-restored") });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await boundWorkspaceOf(issueId)).toBe(boundWorkspaceId);
      expect(await workspaceBranchOf(issueId)).toBe("SUP-14824-1-restored");
      expect((await recordedDeliveryOf(issueId) as Record<string, unknown>).branch).toBe("SUP-14824-1-restored");
    });

    it("accepts the board stamp that names the card's stored executionWorkspaceId when allowIssueOverride is false", async () => {
      const { companyId, issueId } = await seedIssue({
        status: "in_review",
        strategyType: "project_primary",
        deliveryBranch: null,
      });
      await setProjectPolicy(issueId, { enabled: true, allowIssueOverride: false });
      const boundWorkspaceId = await boundWorkspaceOf(issueId);
      currentActor = boardActor(companyId);

      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ executionWorkspaceId: boundWorkspaceId, deliveryIdentity: stampIdentity("SUP-14824-1-restored") });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await boundWorkspaceOf(issueId)).toBe(boundWorkspaceId);
      expect(await workspaceBranchOf(issueId)).toBe("SUP-14824-1-restored");
    });

    it("accepts the agent's entry-into-review stamp onto the card's own null-branch row when allowIssueOverride is false", async () => {
      const runId = randomUUID();
      const { companyId, issueId, agentId } = await seedIssue({
        executionRunId: runId,
        strategyType: "project_primary",
        deliveryBranch: null,
      });
      await setProjectPolicy(issueId, { enabled: true, allowIssueOverride: false });
      const boundWorkspaceId = await boundWorkspaceOf(issueId);
      currentActor = agentActor(companyId, agentId, runId);

      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ status: "in_review", deliveryIdentity: stampIdentity("SUP-14824-project-primary") });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await boundWorkspaceOf(issueId)).toBe(boundWorkspaceId);
      expect(await workspaceBranchOf(issueId)).toBe("SUP-14824-project-primary");
      const [row] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
      expect(row!.status).toBe("in_review");
    });

    it("still refuses a different executionWorkspaceId with 422 workspace_issue_override_disallowed when allowIssueOverride is false", async () => {
      const { companyId, issueId } = await seedIssue({
        status: "in_review",
        strategyType: "project_primary",
        deliveryBranch: null,
      });
      await setProjectPolicy(issueId, { enabled: true, allowIssueOverride: false });
      const boundWorkspaceId = await boundWorkspaceOf(issueId);
      const otherWorkspaceId = await insertReboundWorkspace(issueId, "SUP-14824-other-branch");
      currentActor = boardActor(companyId);

      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ executionWorkspaceId: otherWorkspaceId });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details?.code).toBe("workspace_issue_override_disallowed");
      expect(await boundWorkspaceOf(issueId)).toBe(boundWorkspaceId);
    });

    it("still refuses an executionWorkspacePreference that rides with the stored executionWorkspaceId when allowIssueOverride is false", async () => {
      const { companyId, issueId } = await seedIssue({
        status: "in_review",
        strategyType: "project_primary",
        deliveryBranch: null,
      });
      await setProjectPolicy(issueId, { enabled: true, allowIssueOverride: false });
      const boundWorkspaceId = await boundWorkspaceOf(issueId);
      currentActor = boardActor(companyId);

      const res = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ executionWorkspaceId: boundWorkspaceId, executionWorkspacePreference: "reuse_existing" });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details?.code).toBe("workspace_issue_override_disallowed");
    });

    for (const [label, policy] of [
      ["allowIssueOverride true", { enabled: true, allowIssueOverride: true }],
      ["allowIssueOverride unset", { enabled: true }],
    ] as const) {
      it(`keeps the board stamp and a different-row rebind accepted when ${label}`, async () => {
        const { companyId, issueId } = await seedIssue({
          status: "in_review",
          strategyType: "project_primary",
          deliveryBranch: null,
        });
        await setProjectPolicy(issueId, { ...policy });
        currentActor = boardActor(companyId);

        const stamp = await request(app)
          .patch(`/api/issues/${issueId}`)
          .send({ deliveryIdentity: stampIdentity("SUP-14824-1-restored") });
        expect(stamp.status, JSON.stringify(stamp.body)).toBe(200);
        expect(await workspaceBranchOf(issueId)).toBe("SUP-14824-1-restored");

        const otherWorkspaceId = await insertReboundWorkspace(issueId, "SUP-14824-other-branch");
        const rebind = await request(app)
          .patch(`/api/issues/${issueId}`)
          .send({ executionWorkspaceId: otherWorkspaceId });
        expect(rebind.status, JSON.stringify(rebind.body)).toBe(200);
        expect(await boundWorkspaceOf(issueId)).toBe(otherWorkspaceId);
      });
    }
  });

  it("refuses a board terminal-carrier record that also rebinds the card, then accepts the record alone", async () => {
    const { companyId, issueId } = await seedIssue({
      status: "in_review",
      sharedWorkspaceOwnerBranch: "SUP-14823-carrier-branch",
    });
    await db.update(issues).set({ status: "done" }).where(eq(issues.identifier, "SUP-14823-1"));
    const carrierWorkspaceId = await boundWorkspaceOf(issueId);
    const reboundWorkspaceId = await insertReboundWorkspace(issueId, "SUP-14824-other-branch");
    currentActor = boardActor(companyId);
    const deliveryIdentity = {
      repo: { owner: OWNER, repo: REPO },
      branch: "SUP-14823-carrier-branch",
      headSha: HEAD_SHA,
      prNumber: PR_NUMBER,
      prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
    };

    const combined = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ executionWorkspaceId: reboundWorkspaceId, deliveryIdentity });

    expect(combined.status).toBe(422);
    expect(combined.body.code).toBe("delivery_identity_branch_write_rejected");
    expect(await boundWorkspaceOf(issueId)).toBe(carrierWorkspaceId);
    expect(await recordedDeliveryOf(issueId)).toBeUndefined();

    const record = await request(app).patch(`/api/issues/${issueId}`).send({ deliveryIdentity });
    expect(record.status, JSON.stringify(record.body)).toBe(200);
    expect((await recordedDeliveryOf(issueId) as Record<string, unknown>).branch).toBe("SUP-14823-carrier-branch");
  });

  it("refuses a lease-holding agent's delivery record that also rebinds the card, on its own branch", async () => {
    const runId = randomUUID();
    const { companyId, issueId, agentId } = await seedIssue({ executionRunId: runId });
    await db.update(heartbeatRuns).set({ status: "queued" }).where(eq(heartbeatRuns.id, runId));
    const reboundWorkspaceId = await insertReboundWorkspace(issueId, "SUP-14824-branch");
    const oldWorkspaceId = await boundWorkspaceOf(issueId);
    currentActor = agentActor(companyId, agentId, runId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "in_review",
        executionWorkspaceId: reboundWorkspaceId,
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14824-branch",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    const [row] = await db
      .select({ status: issues.status, executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(row!.status).toBe("in_progress");
    expect(row!.executionWorkspaceId).toBe(oldWorkspaceId);
    expect(await recordedDeliveryOf(issueId)).toBeUndefined();
  });

  it("allows the board to bind a terminal carrier PR on an in_review carrier child", async () => {
    const { companyId, issueId } = await seedIssue({
      status: "in_review",
      sharedWorkspaceOwnerBranch: "SUP-14823-carrier-branch",
    });
    await db
      .update(issues)
      .set({ status: "done" })
      .where(eq(issues.identifier, "SUP-14823-1"));
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-14823-carrier-branch",
          headSha: HEAD_SHA,
          prNumber: PR_NUMBER,
          prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [row] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    const delivery = (row!.executionState ?? {})?.delivery as Record<string, unknown> | undefined;
    expect(delivery).toBeDefined();
    expect(delivery!.branch).toBe("SUP-14823-carrier-branch");
    expect(delivery!.prNumber).toBe(PR_NUMBER);
  });

  const terminalCarrierDelivery = {
    repo: { owner: OWNER, repo: REPO },
    branch: "SUP-14823-carrier-branch",
    headSha: HEAD_SHA,
    prNumber: PR_NUMBER,
    prUrl: `https://github.com/${OWNER}/${REPO}/pull/${PR_NUMBER}`,
  };

  async function seedTerminalCarrierChild() {
    const { companyId, issueId } = await seedIssue({
      status: "in_review",
      sharedWorkspaceOwnerBranch: "SUP-14823-carrier-branch",
    });
    await db.update(issues).set({ status: "done" }).where(eq(issues.identifier, "SUP-14823-1"));
    const carrierWorkspaceId = await boundWorkspaceOf(issueId);
    const awayWorkspaceId = await insertReboundWorkspace(issueId, "SUP-14824-own-branch");
    currentActor = boardActor(companyId);
    return { issueId, carrierWorkspaceId, awayWorkspaceId };
  }

  it("pins the shared_workspace terminal-carrier order (enableIsolatedWorkspaces on): a record sent off the carrier row is refused, a record after rebinding onto it is accepted", async () => {
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    try {
      const { issueId, carrierWorkspaceId, awayWorkspaceId } = await seedTerminalCarrierChild();

      const away = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ executionWorkspaceId: awayWorkspaceId });
      expect(away.status, JSON.stringify(away.body)).toBe(200);
      expect(await boundWorkspaceOf(issueId)).toBe(awayWorkspaceId);

      const early = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ deliveryIdentity: terminalCarrierDelivery });
      expect(early.status, JSON.stringify(early.body)).toBe(422);
      expect(early.body.code).toBe("delivery_identity_branch_write_rejected");
      expect(await recordedDeliveryOf(issueId)).toBeUndefined();

      const back = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ executionWorkspaceId: carrierWorkspaceId });
      expect(back.status, JSON.stringify(back.body)).toBe(200);
      expect(await boundWorkspaceOf(issueId)).toBe(carrierWorkspaceId);

      const record = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ deliveryIdentity: terminalCarrierDelivery });
      expect(record.status, JSON.stringify(record.body)).toBe(200);
      expect((await recordedDeliveryOf(issueId) as Record<string, unknown>).branch).toBe("SUP-14823-carrier-branch");
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    }
  });

  it("pins the shared_workspace terminal-carrier reverse order (enableIsolatedWorkspaces on): recording first, then rebinding away, leaves the record in place", async () => {
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    try {
      const { issueId, awayWorkspaceId } = await seedTerminalCarrierChild();

      const record = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ deliveryIdentity: terminalCarrierDelivery });
      expect(record.status, JSON.stringify(record.body)).toBe(200);

      const away = await request(app)
        .patch(`/api/issues/${issueId}`)
        .send({ executionWorkspaceId: awayWorkspaceId });
      expect(away.status, JSON.stringify(away.body)).toBe(200);
      expect(await boundWorkspaceOf(issueId)).toBe(awayWorkspaceId);
      expect((await recordedDeliveryOf(issueId) as Record<string, unknown>).branch).toBe("SUP-14823-carrier-branch");
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    }
  });

  it("pins the shared_workspace terminal-carrier rebind with enableIsolatedWorkspaces off: the rebind is dropped (200, pointer cleared) and the record after it is refused", async () => {
    const { issueId, carrierWorkspaceId, awayWorkspaceId } = await seedTerminalCarrierChild();

    const away = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ executionWorkspaceId: awayWorkspaceId });
    expect(away.status, JSON.stringify(away.body)).toBe(200);
    expect(await boundWorkspaceOf(issueId)).toBeNull();

    const back = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ executionWorkspaceId: carrierWorkspaceId });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(await boundWorkspaceOf(issueId)).toBeNull();

    const record = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({ deliveryIdentity: terminalCarrierDelivery });
    expect(record.status, JSON.stringify(record.body)).toBe(422);
    expect(record.body.code).toBe("delivery_identity_branch_write_rejected");
    expect(await recordedDeliveryOf(issueId)).toBeUndefined();
  });

  it("still rejects the board refreshing deliveryIdentity with a foreign branch", async () => {
    const { companyId, issueId } = await seedIssue({ status: "in_review" });
    currentActor = boardActor(companyId);

    const res = await request(app)
      .patch(`/api/issues/${issueId}`)
      .send({
        deliveryIdentity: {
          repo: { owner: OWNER, repo: REPO },
          branch: "SUP-999-foreign-branch",
          headSha: HEAD_SHA,
        },
      });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("delivery_identity_branch_write_rejected");
    const [row] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect((row!.executionState ?? {})?.delivery).toBeUndefined();
  });
});
