import { generateKeyPairSync, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { eq, and, asc, inArray, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  executionWorkspaces,
  externalObjectMentions,
  externalObjects,
  heartbeatRuns,
  issueComments,
  issueExecutionDecisions,
  issueRecoveryActions,
  issueWorkProducts,
  issueRelations,
  issues,
  issueThreadInteractions,
  plugins,
  projectWorkspaces,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { headlessQueuesEventsRoutes } from "../routes/headless-queues-events.js";
import { issueRoutes } from "../routes/issues.js";
import { agentRoutes } from "../routes/agents.js";
import { projectRoutes } from "../routes/projects.js";
import { companyService } from "../services/companies.js";
import { prunePluginLogs } from "../services/plugin-log-retention.js";
import { detachIssuesFromClosedExecutionWorkspace } from "../services/execution-workspaces.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import * as hardenedGit from "../services/hardened-git-probe.js";
import * as githubFetch from "../services/github-fetch.js";
import {
  DONE_TIER_STRUCTURED_FORMS,
  TIER1_FORM,
  type evaluateDoneTransitionGuard as evaluateDoneTransitionGuardType,
} from "../services/done-transition-guard.js";
import { prDeliveryServerProvenance } from "../services/pr-delivery-provenance.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { issueService } from "../services/issues.js";
import { buildDiscoveryQuery, selectLandingCandidates } from "../services/done-close-landing-backstop.js";
import { reapStrandedSummaryGenerationIssues, SUMMARIZER_AGENT_ID } from "../services/execution-control-reconciliation.js";
import { createMergedOperatorMergeCardSweepService } from "../services/merged-operator-merge-cards.js";
import { normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { logger } from "../middleware/logger.js";

const mockResolveSecretValue = vi.hoisted(() => vi.fn());
const mockGetByName = vi.hoisted(() => vi.fn());
const mockGhFetch = vi.hoisted(() => vi.fn());
const mockAddComment = vi.hoisted(() => vi.fn());
const realAddCommentRef = vi.hoisted(() => ({ current: null as ((...args: any[]) => any) | null }));
const pauseNextIssueLock = vi.hoisted(() => ({ current: null as null | (() => Promise<void>) }));
const closeLockOrder = vi.hoisted(() => ({
  ancestrySeen: false,
  events: [] as string[],
  activeTransactions: 0,
  guardHandles: [] as unknown[],
  forgeBoundaryStates: [] as Array<{ activeTransactions: number; poolGuardHandle: boolean }>,
}));
const mockEvaluateDoneTransitionGuard = vi.hoisted(() => vi.fn());
const realEvaluateGuardRef = vi.hoisted(() => ({ current: null as ((...args: any[]) => any) | null }));
const beforeTierEvaluation = vi.hoisted(() => vi.fn<(handle: Db) => void | Promise<void>>());

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({
    getByName: mockGetByName,
    resolveSecretValue: mockResolveSecretValue,
  }),
}));

vi.mock("../services/github-fetch.js", () => ({
  // SUP-21902: the done-transition guard resolves the declared probe head and the
  // delivery default branch tip through the commits API; the mocked remote serves
  // the same head for both, so the fixtures' named probe heads match the merge head.
  ghFetch: (url: string, init?: RequestInit) =>
    typeof url === "string" && /\/commits\//.test(url)
      ? Promise.resolve({ ok: true, status: 200, json: async () => ({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }) } as unknown as Response)
      : mockGhFetch(url, init),
  gitHubApiBase: (hostname: string) =>
    hostname === "github.com" || hostname === "www.github.com"
      ? "https://api.github.com"
      : `https://${hostname}/api/v3`,
}));

vi.mock("../services/issues.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/issues.js")>();
  // Dynamic: vi.mock factories are hoisted above this file's static imports.
  const { isTransactionHandle } = await import("../services/db-handle.js");
  return {
    ...actual,
    issueService: (db: Db) => {
      const real = actual.issueService(db);
      // Only a pool-scoped service may back the shared seam: a transaction-
      // scoped one (e.g. the review-escalation decision) outlives its
      // transaction once installed, and its addComment would then reuse it.
      if (!isTransactionHandle(db)) {
        realAddCommentRef.current = real.addComment;
        mockAddComment.mockImplementation(real.addComment);
      }
      return {
        ...real,
        addComment: mockAddComment,
        getByIdForUpdate: async (...args: Parameters<typeof real.getByIdForUpdate>) => {
          if (closeLockOrder.ancestrySeen) closeLockOrder.events.push("lock");
          const pause = pauseNextIssueLock.current;
          if (pause) {
            pauseNextIssueLock.current = null;
            await pause();
          }
          return real.getByIdForUpdate(...args);
        },
      };
    },
  };
});

vi.mock("../services/done-transition-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/done-transition-guard.js")>();
  realEvaluateGuardRef.current = actual.evaluateDoneTransitionGuard;
  mockEvaluateDoneTransitionGuard.mockImplementation(actual.evaluateDoneTransitionGuard);
  return {
    ...actual,
    evaluateDoneTransitionGuard: mockEvaluateDoneTransitionGuard,
    evaluateDoneTierDeclaration: async (...args: Parameters<typeof actual.evaluateDoneTierDeclaration>) => {
      await beforeTierEvaluation(args[0]);
      return actual.evaluateDoneTierDeclaration(...args);
    },
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping done-transition ordering route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("done-transition guard ordering (SUP-12686 before tier declaration)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let app!: express.Express;
  let currentActor!: Express.Request["actor"];
  let seedSequence = 0;
  let previousSchedulingSuppression: string | undefined;

  beforeAll(async () => {
    previousSchedulingSuppression = process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = "true";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-done-transition-ordering-");
    const pool = createDb(tempDb.connectionString);
    const originalTransaction = pool.transaction;
    pool.transaction = (async (...args: unknown[]) => {
      closeLockOrder.activeTransactions += 1;
      try {
        return await (originalTransaction as unknown as (...args: unknown[]) => Promise<unknown>).apply(pool, args);
      } finally {
        closeLockOrder.activeTransactions -= 1;
      }
    }) as typeof pool.transaction;
    db = pool;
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

  beforeEach(() => {
    pauseNextIssueLock.current = null;
    closeLockOrder.ancestrySeen = false;
    closeLockOrder.events.length = 0;
    closeLockOrder.activeTransactions = 0;
    closeLockOrder.guardHandles.length = 0;
    closeLockOrder.forgeBoundaryStates.length = 0;
    mockGhFetch.mockReset();
    mockGetByName.mockReset();
    mockResolveSecretValue.mockReset();
    mockAddComment.mockImplementation(realAddCommentRef.current!);
    mockEvaluateDoneTransitionGuard.mockReset();
    mockEvaluateDoneTransitionGuard.mockImplementation((
      ...args: Parameters<typeof evaluateDoneTransitionGuardType>
    ) => {
      closeLockOrder.guardHandles.push(args[0]);
      return realEvaluateGuardRef.current!(...args);
    });
    beforeTierEvaluation.mockReset();
  });

  function createApp() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = currentActor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use("/api", headlessQueuesEventsRoutes(db));
    app.use("/api", agentRoutes(db));
    app.use("/api", projectRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seedIssue(issuePrefix: string) {
    seedSequence += 1;
    const uniquePrefix = `${issuePrefix}Q${seedSequence}`;
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const identifier = `${uniquePrefix}-1`;
    const branchName = `${identifier}-test-branch`;
    const repoUrl = "https://github.com/TEA-Core/paperclip";
    const defaultRef = "fold/tea-patches-v2026.722.0";
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: uniquePrefix,
      issueCounter: 1,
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
      executionWorkspacePolicy: {
        enabled: true,
        defaultMode: "isolated_workspace",
        workspaceStrategy: {
          type: "git_worktree",
          baseRef: "HEAD",
          branchTemplate: "{{issue.identifier}}-recorded",
        },
      },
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
      id: agentId,
      companyId,
      name: "CodexCoder",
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
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier,
      title: "Tier-0 guard must fire before tier declaration check",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      createdByUserId: "cloud-user-1",
      executionWorkspaceId,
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
      authorType: "user", authorUserId: "board-user-1",
      metadata: { ...metadata, serverProvenance: prDeliveryServerProvenance({ ...metadata, companyId, issueId, host: "github.com" }) },
    });

    return {
      companyId,
      agentId,
      issueId,
      identifier,
      branchName,
      repoUrl,
      defaultRef,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId,
    };
  }

  async function seedLinkedPrs(
    companyId: string,
    issueId: string,
    prs: Array<{ owner: string; repo: string; number: number; state?: string; draft?: boolean; unhydrated?: boolean }>,
  ) {
    for (const pr of prs) {
      const externalId = `${pr.owner}/${pr.repo}#pull/${pr.number}`;
      const [obj] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "github",
          objectType: "pull_request",
          externalId,
          sanitizedCanonicalUrl: `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`,
          canonicalIdentityHash: `gh-pr-${pr.owner}/${pr.repo}/${pr.number}`,
          displayKey: externalId,
          displayTitle: `PR #${pr.number}`,
          // `unhydrated` reproduces the row shape upsertObjectFromDetection actually
          // writes for a bare URL mention: it omits `data`, so the column takes its
          // `{}` default until a provider refresh fills it in.
          data: pr.unhydrated
            ? {}
            : {
                state: pr.state,
                draft: pr.draft,
                node_id: `PR_${pr.owner}_${pr.repo}_${pr.number}`,
                head: { ref: `SUP-${pr.number}-branch` },
                headRefName: `SUP-${pr.number}-branch`,
              },
        })
        .returning();
      await db.insert(externalObjectMentions).values({
        companyId,
        sourceIssueId: issueId,
        sourceKind: "description",
        matchedTextRedacted: externalId,
        sanitizedDisplayUrl: `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`,
        canonicalIdentityHash: `gh-pr-${pr.owner}/${pr.repo}/${pr.number}`,
        canonicalIdentity: { url: `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}` },
        objectId: obj!.id,
        providerKey: "github",
        detectorKey: "github_pr",
        objectType: "pull_request",
      });
    }
  }

  function agentActor(companyId: string, agentId: string, runId: string): Express.Request["actor"] {
    return {
      type: "agent",
      agentId,
      companyId,
      source: "agent_key",
      runId,
    };
  }

  /**
   * A run this instance can resolve, anchored on the issue under test.
   *
   * Agent writes are contained per heartbeat run, and that guard runs ahead of
   * the done-transition guards this test is about — an unresolvable run gets a
   * 403 before either of them is reached. Anchoring the run on the same issue
   * also keeps the write off the cross-issue path entirely.
   */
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

  async function guardAuditRows(issueId: string) {
    return db
      .select({ action: activityLog.action, details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId)))
      .then((rows) =>
        rows.filter(
          (r) =>
            r.action === "issue.done_transition_guard_note" ||
            r.action === "issue.done_transition_guard_skipped",
        ),
      );
  }

  it("does not post auth-failure comments for a rejected create before the issue exists", async () => {
    const { companyId, agentId, issueId } = await seedIssue("AUC");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));
    mockEvaluateDoneTransitionGuard.mockResolvedValue({
      allowed: false,
      reason: "Delivery verification failed",
      skipped: true,
      skipReason: "auth_failed:compare:401:scope=repo:secretName=***REDACTED***",
      branch: null,
      defaultRef: null,
      owner: null,
      repo: null,
      aheadBy: null,
      ladderUnsatisfied: false,
      mechanism: "delivery",
      remedy: "Refresh the GitHub credential",
    });

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Create done after auth failure", status: "done" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  it("Tier-0 409 (done_transition_missing_delivery) fires before tier declaration check on a branch-ahead/no-merged-PR issue with no declaration", async () => {
    const { companyId, agentId, issueId, identifier } = await seedIssue("ORD");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) {
        return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
      }
      if (url.includes("/pulls?")) {
        return new Response(JSON.stringify([{ merged: false, merged_at: null }]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("done_transition_missing_delivery");
    expect(res.body.code).not.toBe("done_transition_missing_tier_declaration");
    expect(typeof res.body.details.aheadBy).toBe("number");
    expect(res.body.details.aheadBy).toBe(3);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("todo");
  });

  it("auth_failed:compare:401 skip posts exactly one system comment with HTTP status and operator remedy, no token leak", async () => {
    const { companyId, agentId, issueId, identifier } = await seedIssue("AU1");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) {
        return new Response("", { status: 401 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms the changed path is live.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");

    const comments = await vi.waitFor(
      async () => {
        const rows = await db
          .select({
            body: issueComments.body,
            authorType: issueComments.authorType,
          })
          .from(issueComments)
          .where(eq(issueComments.issueId, issueId));
        const systemComments = rows.filter((r) => r.authorType === "system");
        if (systemComments.length === 0) throw new Error("waiting for system comment");
        return systemComments;
      },
      { timeout: 5000 },
    );

    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("401");
    expect(comments[0]?.body).toContain("SUP-13038");
    expect(comments[0]?.body).not.toContain("test-token");
  });

  it("non-auth skip (502 from compare) posts zero system comments", async () => {
    const { companyId, agentId, issueId, identifier } = await seedIssue("AU2");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) {
        return new Response(JSON.stringify({}), { status: 502 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms the changed path is live.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");

    const comments = await db
      .select({ body: issueComments.body, authorType: issueComments.authorType })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    const systemComments = comments.filter((r) => r.authorType === "system");
    expect(systemComments).toHaveLength(0);
  });

  it("rejecting addComment does not prevent the done transition (fail-open)", async () => {
    const { companyId, agentId, issueId, identifier } = await seedIssue("AU3");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) {
        return new Response("", { status: 401 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    mockAddComment.mockImplementation((...args: any[]) => {
      const options = args[3] as { authorType?: string | null } | undefined;
      if (options?.authorType === "system") {
        throw new Error("boom");
      }
      // Forward every arg (incl. the transaction handle at args[4]) to the real
      // service. Dropping the tx made the real addComment re-enter the pool and
      // `SELECT ... FOR UPDATE` the same issue row the route's open transaction
      // already holds, deadlocking the single-connection embedded PG pool.
      return realAddCommentRef.current!(...args);
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms the changed path is live. Agent comment marker: Tier 1.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");

    const comments = await db
      .select({ body: issueComments.body, authorType: issueComments.authorType })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    const systemComments = comments.filter((r) => r.authorType === "system");
    expect(systemComments).toHaveLength(0);
    expect(comments.some((r) => r.body.includes("Tier 1"))).toBe(true);
  });

  it("returns the draft promotion remedy in both the 409 and thread refusal", async () => {
    const { companyId, agentId, issueId, identifier, branchName } = await seedIssue("DRAFTREM");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));
    await seedLinkedPrs(companyId, issueId, [
      { owner: "TEA-Core", repo: "paperclip", number: 4161, state: "open", draft: true },
    ]);
    await db.update(externalObjects)
      .set({ data: { state: "open", draft: true, headRef: branchName, title: `${identifier}: fix` } })
      .where(and(eq(externalObjects.companyId, companyId), eq(externalObjects.externalId, "TEA-Core/paperclip#pull/4161")));
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) =>
      new Response(JSON.stringify(url.includes("/pulls/4161")
        ? { state: "open", draft: true, title: `${identifier}: fix`, head: { ref: branchName, repo: { full_name: "TEA-Core/paperclip" } } }
        : {}), { status: 200 }),
    );

    const response = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: endpoint responds." });
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.error).toContain("head_draft");
    expect(response.body.details.remedy).toContain("out of draft");
    expect(response.body.details.remedy).not.toContain("deliver.sh");
    const comments = await db.select({ body: issueComments.body })
      .from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.some((row) => row.body.includes("out of draft") && !row.body.includes("deliver.sh"))).toBe(true);
  });

  it("SUP-13152 fixture: 5 open linked PRs block done with 409 even when GitHub token is 401 (token_missing path)", async () => {
    const { companyId, agentId, issueId, identifier } = await seedIssue("SUP13152");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    await seedLinkedPrs(companyId, issueId, [
      { owner: "TEA-Core", repo: "paperclip", number: 274, state: "open", draft: false },
      { owner: "TEA-Core", repo: "paperclip", number: 275, state: "open", draft: false },
      { owner: "TEA-Core", repo: "Trading-Signal-Platform", number: 3124, state: "open", draft: false },
      { owner: "TEA-Core", repo: "Trading-Signal-Platform", number: 3125, state: "open", draft: false },
      { owner: "TEA-Core", repo: "Trading-Signal-Platform", number: 3126, state: "open", draft: false },
    ]);

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) {
        return new Response("", { status: 401 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms the changed path is live.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("done_transition_missing_delivery");
    expect(res.body.error).toContain("5 open linked PRs");
    // SUP-13234: with a resolvable token the guard re-verifies the 5 cached-"open"
    // PRs against the live API before blocking. Each re-hydration 404s in the mock,
    // so the cached state stands and the block is preserved; compare is never reached.
    expect(mockGhFetch).toHaveBeenCalledTimes(5);
    for (const [url] of mockGhFetch.mock.calls) {
      expect(String(url)).toContain("/pulls/");
    }

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("todo");
  });

  it("SUP-13152 fixture: 5 open linked PRs block done on auth_failed:compare:401 path (not skipped)", async () => {
    const { companyId, agentId, issueId, identifier } = await seedIssue("SUP13152B");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    await seedLinkedPrs(companyId, issueId, [
      { owner: "TEA-Core", repo: "paperclip", number: 274, state: "open", draft: false },
      { owner: "TEA-Core", repo: "paperclip", number: 275, state: "open", draft: false },
      { owner: "TEA-Core", repo: "Trading-Signal-Platform", number: 3124, state: "open", draft: false },
      { owner: "TEA-Core", repo: "Trading-Signal-Platform", number: 3125, state: "open", draft: false },
      { owner: "TEA-Core", repo: "Trading-Signal-Platform", number: 3126, state: "open", draft: false },
    ]);

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) {
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms the changed path is live.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("done_transition_missing_delivery");
    expect(res.body.error).toContain("5 open linked PRs");

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("todo");
  });

  it("an unhydrated linked-PR mention (data {}) does NOT block done — no company-wide freeze under the 401", async () => {
    // Regression for the fail-closed hole: externalObjects rows are created from a
    // bare URL mention with `data` defaulting to `{}` and hydrated later by a GitHub
    // API refresh, which is exactly what 401s under SUP-13038. If `{}` counted as
    // open (state === undefined), merely
    // linking any PR — including an already-merged or unrelated one — would block
    // `done` forever, and the Tier 1 declaration cannot clear this guard.
    const { companyId, agentId, issueId, identifier } = await seedIssue("SUP13155U");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    await seedLinkedPrs(companyId, issueId, [
      { owner: "TEA-Core", repo: "paperclip", number: 279, unhydrated: true },
    ]);

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) {
        return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms the changed path is live.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");
  });

  it("no-deliverable-head doneTransitionOverride allows done with open linked PRs present", async () => {
    const { companyId, agentId, issueId, identifier } = await seedIssue("TIER1PR");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    await seedLinkedPrs(companyId, issueId, [
      { owner: "TEA-Core", repo: "paperclip", number: 274, state: "open", draft: false },
    ]);
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        doneTransitionOverride: { disposition: "upstream-equivalent-fix-no-deliverable-head", reason: "Tier 1" },
        comment:
          "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms the changed path is live.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");
  });

  it("decision-only override allows a Tier 0 close with open linked PRs", async () => {
    const { companyId, agentId, issueId, identifier } = await seedIssue("DECISIONONLY");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    await seedLinkedPrs(companyId, issueId, [
      { owner: "TEA-Core", repo: "paperclip", number: 275, state: "open", draft: false },
    ]);

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        doneTransitionOverride: {
          disposition: "decision-only-no-repository-deliverable",
          reason: "The recorded decision has no repository deliverable.",
        },
        comment: "Closed at Tier 0 (decision-only): The recorded decision has no repository deliverable.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");
  });

  it("no linked PRs allows done transition to proceed to tier declaration check (green path)", async () => {
    const { companyId, agentId, issueId, identifier } = await seedIssue("NOPR");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) {
        return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms fix.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");
  });

  it("allowed not-skipped done with unhydrated linked PR records issue.done_transition_guard_note carrying unhydrated_linked_prs:<n>", async () => {
    // SUP-13197: the common `done` allow (branch not ahead / merged) previously
    // computed `unhydrated_linked_prs:<n>` and then discarded it, because the audit
    // write was gated on `skipped` only. The not-skipped path now records a distinct
    // `issue.done_transition_guard_note` action instead of the skipped one.
    const { companyId, agentId, issueId, identifier } = await seedIssue("SUP13197N");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    mockAddComment.mockClear();

    await seedLinkedPrs(companyId, issueId, [
      { owner: "TEA-Core", repo: "paperclip", number: 283, unhydrated: true },
    ]);

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) {
        return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
      }
      // PR fetch 404s, so the unhydrated row stays unhydrated.
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms the changed path is live.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");

    const allRows = await vi.waitFor(async () => {
      const rows = await guardAuditRows(issueId);
      if (!rows.some((r) => r.action === "issue.done_transition_guard_note")) {
        throw new Error("waiting for issue.done_transition_guard_note row");
      }
      return rows;
    }, { timeout: 5000 });

    const notes = allRows.filter((r) => r.action === "issue.done_transition_guard_note");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.details?.skipReason).toBe("unhydrated_linked_prs:1");
    expect(notes[0]!.details?.decisionCarried).toBe(false);
    expect(allRows.every((r) => r.action !== "issue.done_transition_guard_skipped")).toBe(true);

    // SUP-13197 acceptance #4: a not-skipped path with a non-auth skipReason must NOT
    // post the auth-failure comment.
    const comments = await db
      .select({ body: issueComments.body, authorType: issueComments.authorType })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comments.filter((r) => r.authorType === "system")).toHaveLength(0);
    for (const call of mockAddComment.mock.calls) {
      const body = typeof call[1] === "string" ? call[1] : null;
      expect(body?.includes("Delivery verification was SKIPPED") ?? false).toBe(false);
    }
  });

  it("allowed done with hydrated linked PR rows and skipReason null writes no guard audit row", async () => {
    const { companyId, agentId, issueId, identifier } = await seedIssue("SUP13197C");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    await seedLinkedPrs(companyId, issueId, [
      { owner: "TEA-Core", repo: "paperclip", number: 283, state: "closed", draft: false },
    ]);

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/")) {
        return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms the changed path is live.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");

    // The audit write is fire-and-forget; poll so a late (incorrect) write is caught.
    for (let i = 0; i < 5; i++) {
      const rows = await guardAuditRows(issueId);
      expect(rows, `poll ${i}: expected no guard audit row on the ordinary path`).toHaveLength(0);
      await new Promise((r) => setTimeout(r, 150));
    }
  });

  it("skipped: true (token_missing) still writes exactly one issue.done_transition_guard_skipped row, unchanged", async () => {
    const { companyId, agentId, issueId, identifier } = await seedIssue("SUP13197T");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    mockGetByName.mockResolvedValue(null);
    mockResolveSecretValue.mockResolvedValue(null);
    mockGhFetch.mockImplementation(async () => new Response(JSON.stringify({}), { status: 404 }));
    // SUP-21902: a Tier 2 (live) declaration can no longer verify without a
    // credential, and the landed-branch token_missing skip is the subject of this
    // test — so the tier declaration takes the credential-free fail-open form:
    // landing-delegated onto a merged linked PR, whose auto-merge capability is
    // unverifiable with no token and therefore not refused.
    await seedLinkedPrs(companyId, issueId, [
      { owner: "TEA-Core", repo: "paperclip", number: 275, state: "merged", draft: false },
    ]);

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Closed at Tier 1 (landed, not liveness-probed): landing-delegated PR #275; landing obligation transferred to done-close-landing-backstop, not yet discharged; no credential is configured to probe. Liveness unverified.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");

    const skippedRows = await vi.waitFor(async () => {
      const rows = await guardAuditRows(issueId).then((rs) =>
        rs.filter((r) => r.action === "issue.done_transition_guard_skipped"),
      );
      if (rows.length === 0) throw new Error("waiting for issue.done_transition_guard_skipped row");
      return rows;
    }, { timeout: 5000 });

    expect(skippedRows).toHaveLength(1);
    expect(skippedRows[0]!.details?.skipReason).toBe("token_missing");
    expect(skippedRows[0]!.details?.reason).toContain("GitHub token not configured");
    expect(skippedRows[0]!.details?.decisionCarried).toBe(false);

    const allRows = await guardAuditRows(issueId);
    expect(allRows.every((r) => r.action !== "issue.done_transition_guard_note")).toBe(true);
  });

  it("branch_absent_on_remote fail-open skip records the capped signature row through the route (SUP-24644 M12 wiring detector)", async () => {
    // SUP-24644 M12: recordGuardSkipDisposition must route branch_absent skip
    // rows through writeGuardSkippedAuditLog, not writeAuditLog. Only the
    // capped writer stamps details.repeatSignature, so a rewiring mutant that
    // calls writeAuditLog directly leaves a row without it and this test goes
    // red. The guard itself is mocked; the tier declaration is real.
    const { companyId, agentId, issueId, identifier, branchName, defaultRef } = await seedIssue("SUP24644M12");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");

    mockEvaluateDoneTransitionGuard.mockResolvedValue({
      allowed: true,
      reason: `Branch ${branchName} is absent from the remote; transition allowed`,
      aheadBy: null,
      branch: branchName,
      defaultRef,
      owner: "TEA-Core",
      repo: "paperclip",
      skipped: true,
      skipReason: `branch_absent_on_remote:${branchName}`,
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms the changed path is live.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");

    const skippedRows = await vi.waitFor(async () => {
      const rows = await guardAuditRows(issueId).then((rs) =>
        rs.filter((r) => r.action === "issue.done_transition_guard_skipped"),
      );
      if (rows.length === 0) throw new Error("waiting for issue.done_transition_guard_skipped row");
      return rows;
    }, { timeout: 5000 });

    expect(skippedRows).toHaveLength(1);
    expect(skippedRows[0]!.details?.skipReason).toBe(`branch_absent_on_remote:${branchName}`);
    expect(skippedRows[0]!.details?.repeatSignature).toBe(`branch_absent_on_remote:${branchName}`);
  });

  it("refuses a branch-absent close when GitHub reports its landed-at-tip SHA ahead of the default branch", async () => {
    const { companyId, agentId, issueId, identifier, branchName, executionWorkspaceId } = await seedIssue("SUP26698REF");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));
    const sha = "abcdef1234567890abcdef1234567890abcdef12";
    await db.update(executionWorkspaces).set({ cwd: null, providerRef: null }).where(eq(executionWorkspaces.id, executionWorkspaceId));
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/compare/") && url.endsWith(`...${sha}`)) {
        return new Response(JSON.stringify({ status: "ahead", ahead_by: 1 }), { status: 200 });
      }
      if (url.includes("/compare/") || url.includes("/git/ref/heads/")) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment: `Closed at Tier 1 (landed, not liveness-probed): landed-at-tip ${sha} — delivered. Liveness unverified.`,
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({
      code: "done_transition_missing_delivery",
      details: {
        issueId,
        branch: branchName,
        owner: "TEA-Core",
        repo: "paperclip",
        citedShas: [sha],
        remedy: "Run deliver.sh to deliver the branch (open or merge a pull request) before marking the issue done. Alternatively, set doneTransitionOverride to a sanctioned no-deliverable-head disposition.",
      },
    });
    expect(res.body.error).toContain(`${sha} is not an ancestor`);
  });

  it("allowed not-skipped done carrying an auth_failed skipReason records the note row and does NOT post the auth-failure comment (M3 detector)", async () => {
    // SUP-13204 (redo of SUP-13197 F2): the real guard only ever emits
    // `auth_failed:*` on `skipped:true` fallbacks, so no end-to-end test can make
    // the removal of the `guardResult.skipped &&` conjunct on the
    // postAuthFailureComment gate (issues.ts) detectable. This test drives the
    // combination the real guard never produces — an allowed, NOT-skipped result
    // that still carries an `auth_failed:` skipReason. With the conjunct intact,
    // the widened `skipped || skipReason` gate records the not-skipped `note`
    // audit row and the auth-failure comment must NOT be posted; if
    // `guardResult.skipped &&` is dropped (mutation M3), the comment fires and
    // this test goes red.
    const { companyId, agentId, issueId, identifier } = await seedIssue("SUP13204M3");
    currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

    mockAddComment.mockClear();
    // The delivery guard is mocked below, but the tier-declaration evaluation is
    // real (SUP-21902), so the credential must resolve for the shaped Tier 2 line.
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue("test-token");

    mockEvaluateDoneTransitionGuard.mockResolvedValue({
      allowed: true,
      reason: "Branch SUP-12686-test-branch has a merged PR; transition allowed",
      aheadBy: 0,
      branch: "SUP-12686-test-branch",
      defaultRef: "fold/tea-patches-v2026.722.0",
      owner: "TEA-Core",
      repo: "paperclip",
      skipped: false,
      skipReason: "auth_failed:compare:401:scope=repo:secretName=GITHUB_TOKEN",
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        status: "done",
        comment:
          "Closed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: probe confirms the changed path is live.",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const statusRows = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(statusRows[0]?.status).toBe("done");

    const allRows = await vi.waitFor(async () => {
      const rows = await guardAuditRows(issueId);
      if (!rows.some((r) => r.action === "issue.done_transition_guard_note")) {
        throw new Error("waiting for issue.done_transition_guard_note row");
      }
      return rows;
    }, { timeout: 5000 });

    const notes = allRows.filter((r) => r.action === "issue.done_transition_guard_note");
    expect(notes).toHaveLength(1);
    // Upstream's activity redaction (folded in slice 2b) text-redacts secret-named fields. Upstream
    // #14937 narrowed the field pattern to the secret value names, so `secretName=` (the NAME of a
    // secret, not its value) is no longer masked and the stored note keeps it, like the guard's
    // own skipReason (done-transition-guard.test.ts).
    expect(notes[0]!.details?.skipReason).toBe("auth_failed:compare:401:scope=repo:secretName=GITHUB_TOKEN");
    expect(notes[0]!.details?.decisionCarried).toBe(false);
    expect(allRows.every((r) => r.action !== "issue.done_transition_guard_skipped")).toBe(true);

    // Contract: postAuthFailureComment is reachable only when guardResult.skipped
    // is true. A not-skipped result with an auth_failed skipReason must post zero
    // system comments.
    const comments = await db
      .select({ body: issueComments.body, authorType: issueComments.authorType })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comments.filter((r) => r.authorType === "system")).toHaveLength(0);
    for (const call of mockAddComment.mock.calls) {
      const body = typeof call[1] === "string" ? call[1] : null;
      expect(body?.includes("Delivery verification was SKIPPED") ?? false).toBe(false);
    }
  });

  describe("SUP-16525 §4/§5 close path after re-arm (INV-LADDER-1 recovery)", () => {
    // The ratified ADR-072 order. The coder-LE review is the rung the bypassed
    // policy change skipped, so it is the stage the authorized §4 re-arm rewinds
    // onto. The projection below is the shape `applyExecutionPolicyReArm`
    // persists (asserted in issue-execution-policy-stage-insert-behind-pointer
    // .test.ts): the pointer sits on the coder-LE rung and that rung is in
    // NEITHER resolved set — a non-completion, not a verdict.
    const stage1Id = "aaaaaaaa-0000-4000-8000-000000000001";
    const stage2Id = "aaaaaaaa-0000-4000-8000-000000000002";
    const stage3Id = "aaaaaaaa-0000-4000-8000-000000000003";

    async function seedRearmedLadderIssue(prefix: string) {
      const { companyId, agentId, issueId, identifier } = await seedIssue(prefix);
      const executionPolicy = {
        mode: "normal",
        commentRequired: true,
        stages: [
          { id: stage1Id, type: "review", participants: [{ type: "agent", agentId }] },
          { id: stage2Id, type: "review", participants: [{ type: "agent", agentId }] },
          { id: stage3Id, type: "approval", participants: [{ type: "user", userId: "cloud-user-1" }] },
        ],
      };
      const executionState = {
        status: "pending",
        currentStageId: stage2Id,
        currentStageIndex: 1,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId },
        returnAssignee: null,
        completedStageIds: [stage1Id],
        skippedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      };
      await db
        .update(issues)
        .set({ executionPolicy, executionState })
        .where(eq(issues.id, issueId));
      return { companyId, agentId, issueId, identifier };
    }

    const rearmPolicyBody = (reviewerAgentId: string) => ({
      mode: "normal",
      commentRequired: true,
      stages: [
        { id: stage1Id, type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] },
        { id: stage2Id, type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] },
        { id: stage3Id, type: "approval", participants: [{ type: "user", userId: "cloud-user-1" }] },
      ],
    });

    /**
     * The pre-repair shape a policy rewrite can leave behind: the pointer already
     * sits on the terminal approval while the coder-LE rung (stage2) never landed.
     * That is exactly what INV-LADDER-1 refuses and what the §4 re-arm repairs.
     *
     * A second agent is seeded as the reviewer because the route's satisfiability
     * check rejects a review stage gated solely by the issue's own return
     * assignee (the assignee is excluded from its own participant selection).
     */
    async function seedBypassedLadderIssue(prefix: string) {
      const { companyId, agentId, issueId, identifier } = await seedIssue(prefix);
      const reviewerAgentId = randomUUID();
      const now = new Date();
      await db.insert(agents).values({
        id: reviewerAgentId,
        companyId,
        name: "CodeReviewer",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      const executionPolicy = rearmPolicyBody(reviewerAgentId);
      const executionState = {
        status: "pending",
        currentStageId: stage3Id,
        currentStageIndex: 2,
        currentStageType: "approval",
        currentParticipant: { type: "user", userId: "cloud-user-1" },
        returnAssignee: null,
        completedStageIds: [stage1Id],
        skippedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      };
      await db
        .update(issues)
        .set({ executionPolicy, executionState })
        .where(eq(issues.id, issueId));
      return { companyId, agentId, reviewerAgentId, issueId, identifier };
    }

    // SUP-24233: a durable approval binds to the delivery head it approved, and
    // the card's delivery branch is read for that head at close. These fixtures
    // record that head on every approval and serve it as the branch head.
    const APPROVED_HEAD = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";

    function deliveryBranchRefAnswer(url: string): Response | null {
      return url.includes("/git/ref/heads/")
        ? new Response(JSON.stringify({ object: { sha: APPROVED_HEAD } }), { status: 200 })
        : null;
    }

    /** Answer the delivery-branch ref read with the approved head; every other GitHub read is 404. */
    function serveApprovedDeliveryHead() {
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) =>
        deliveryBranchRefAnswer(url) ?? new Response(JSON.stringify({}), { status: 404 }));
    }

    async function recordApprovedDecision(
      companyId: string,
      issueId: string,
      agentId: string,
      stageId: string,
      stageType: string,
    ) {
      await db.insert(issueExecutionDecisions).values({
        companyId,
        issueId,
        stageId,
        stageType,
        actorAgentId: agentId,
        actorUserId: null,
        outcome: "approved",
        body: `stage ${stageId} approved`,
        deliveredHeadSha: APPROVED_HEAD,
      });
    }

    it("refuses done until the re-armed rung earns a durable decision row, then advances past the ladder gate (AC4/AC5)", async () => {
      const { companyId, agentId, issueId, identifier } = await seedRearmedLadderIssue("RARM");
      // A board plain close carries no stage decision, so it reaches the
      // done-transition guard directly. (An agent PATCH would instead be read as
      // a stage approval and demand a decision comment before the guard runs.)
      currentActor = {
        type: "board",
        userId: "cloud-user-1",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
        runId: randomUUID(),
      };

      // Leg 1 — the projection is unchanged and no decision row exists, so the
      // re-armed rung (stage2) is unsatisfied: the close fails closed in the
      // pre-network zone and the remedy is the ladder remedy, not the delivery one.
      const refused = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "Attempt the close before the re-armed rung is decided." });
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.code).toBe("done_transition_missing_delivery");
      expect(refused.body.error).toContain("Review ladder unsatisfied");
      expect(refused.body.error).toContain(stage2Id);
      expect(refused.body.error).toContain("stage 2 of 3");
      expect(refused.body.details.remedy).toContain(
        "Record the unsatisfied review stage's approval",
      );

      // Fail-closed: the refusal happens before any write, so the card never left
      // its pre-PATCH status.
      const afterRefusal = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId));
      expect(afterRefusal[0]?.status).toBe("todo");

      // Leg 2 — the ONLY change is a durable approved row for the re-armed rung.
      // The refusal now moves on to the next unsatisfied rung (stage3): the row,
      // not the projection, is what opens the re-armed gate.
      serveApprovedDeliveryHead();
      await recordApprovedDecision(companyId, issueId, agentId, stage2Id, "review");
      const advanced = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "Attempt the close after the re-armed rung is decided." });
      expect(advanced.status, JSON.stringify(advanced.body)).toBe(409);
      expect(advanced.body.error).toContain("Review ladder unsatisfied");
      expect(advanced.body.error).not.toContain(stage2Id);
      expect(advanced.body.error).toContain(stage3Id);
      expect(advanced.body.error).toContain("stage 3 of 3");

      // Leg 3 — the terminal rung also earns a durable approved row, so the
      // ladder gate clears and the close advances to the next (delivery) gate.
      // GitHub is stubbed to a branch-ahead/no-merged-PR shape so the post-ladder
      // refusal is deterministic and names the DELIVERY remedy, proving the
      // ladder refusal is gone.
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => {
        const ref = deliveryBranchRefAnswer(url);
        if (ref) return ref;
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([{ merged: false, merged_at: null }]), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      await recordApprovedDecision(companyId, issueId, agentId, stage3Id, "approval");
      const cleared = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "Close once every rung carries a durable decision." });
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(409);
      expect(cleared.body.code).toBe("done_transition_missing_delivery");
      expect(cleared.body.error).not.toContain("Review ladder unsatisfied");
      expect(cleared.body.details.remedy).toContain("deliver.sh");
    });

    it("performs the authorized re-arm PATCH, then advances the close only once the re-armed rung earns a durable decision row (AC4/AC5 route-level)", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } =
        await seedBypassedLadderIssue("RARM2");
      currentActor = {
        type: "board",
        userId: "cloud-user-1",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
        runId: randomUUID(),
      };

      // Leg 1 — the authorized §4 re-arm PATCH runs through the real route and
      // rewrites BOTH halves of the pointer onto the skipped coder-LE rung
      // (stage2), landing it in NEITHER resolved set. This is the projection the
      // close-path test above seeds by hand; here it is produced by the route.
      const rearmResponse = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          executionPolicy: rearmPolicyBody(reviewerAgentId),
          rearmExecutionPolicy: true,
          comment: "Re-arm the pointer onto the skipped coder-LE rung.",
        });
      expect(rearmResponse.status, JSON.stringify(rearmResponse.body)).toBe(200);

      const afterRearm = await db
        .select({ executionState: issues.executionState })
        .from(issues)
        .where(eq(issues.id, issueId));
      const rearmedState = afterRearm[0]!.executionState as any;
      expect(rearmedState.currentStageId).toBe(stage2Id);
      expect(rearmedState.currentStageIndex).toBe(1);
      expect(rearmedState.completedStageIds).toEqual([stage1Id]);
      expect(rearmedState.skippedStageIds).toEqual([]);

      // Leg 2 — `done` is refused by the ladder gate naming the re-armed rung,
      // and the refusal happens before any write or network probe.
      const refused = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "Attempt the close before the re-armed rung is decided." });
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.code).toBe("done_transition_missing_delivery");
      expect(refused.body.error).toContain("Review ladder unsatisfied");
      expect(refused.body.error).toContain(stage2Id);
      expect(refused.body.error).toContain("stage 2 of 3");

      // Leg 3 — the durable decision row is the ONLY change. The refusal now
      // advances to the terminal rung (stage3), proving the re-armed gate opened
      // only once the row existed.
      serveApprovedDeliveryHead();
      await recordApprovedDecision(companyId, issueId, reviewerAgentId, stage2Id, "review");
      const advanced = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "Attempt the close after the re-armed rung is decided." });
      expect(advanced.status, JSON.stringify(advanced.body)).toBe(409);
      expect(advanced.body.error).toContain("Review ladder unsatisfied");
      expect(advanced.body.error).not.toContain(stage2Id);
      expect(advanced.body.error).toContain(stage3Id);
      expect(advanced.body.error).toContain("stage 3 of 3");
    });
  });

  describe("SUP-13939: tier-2 close-evidence gate on the control-plane done entry", () => {
    function deliveryAllowed(branch: string) {
      return {
        allowed: true,
        reason: `Branch ${branch} delivered; transition allowed`,
        aheadBy: 0,
        branch,
        defaultRef: "fold/tea-patches-v2026.722.0",
        owner: "TEA-Core",
        repo: "paperclip",
        skipped: false,
      };
    }

    function boardActor(): Express.Request["actor"] {
      return {
        type: "board",
        userId: "local-board",
        userName: "Local Board",
        userEmail: null,
        isInstanceAdmin: true,
        source: "local_implicit",
      };
    }

    it("performs the branch-absent ancestry read before the terminal issue-row lock", async () => {
      const { companyId, agentId, issueId, identifier, executionWorkspaceId } = await seedIssue("SUP26698LOCK");
      currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));
      const sha = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";
      await db.update(executionWorkspaces).set({ cwd: null, providerRef: null }).where(eq(executionWorkspaces.id, executionWorkspaceId));
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url.includes("/compare/") && url.endsWith(`...${sha}`)) {
          closeLockOrder.forgeBoundaryStates.push({
            activeTransactions: closeLockOrder.activeTransactions,
            poolGuardHandle: closeLockOrder.guardHandles.at(-1) === db,
          });
          closeLockOrder.ancestrySeen = true;
          closeLockOrder.events.push("ancestry");
          return new Response(JSON.stringify({ status: "behind", ahead_by: 0 }), { status: 200 });
        }
        if (url.includes("/compare/") || url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      });

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: `Closed at Tier 1 (landed, not liveness-probed): landed-at-tip ${sha} — delivered. Liveness unverified.`,
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(closeLockOrder.events[0]).toBe("ancestry");
      expect(closeLockOrder.events).toContain("lock");
      expect(closeLockOrder.forgeBoundaryStates.length).toBeGreaterThan(0);
      expect(closeLockOrder.forgeBoundaryStates).toEqual(
        closeLockOrder.forgeBoundaryStates.map(() => ({ activeTransactions: 0, poolGuardHandle: true })),
      );
    });

    it("AC1: agent done PATCH without Tier 2 probe output and without the Tier 1 line is 422, status unchanged, comment not written", async () => {
      const { companyId, agentId, issueId, identifier } = await seedIssue("SUP13939A");
      currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));

      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: "All tests pass. Shipping it." });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_missing_tier_declaration");
      expect(res.body.error).toContain("missing a done-tier declaration");
      expect(res.body.details.issueId).toBe(issueId);
      expect(res.body.details.identifier).toBe(identifier);
      // The rejection must name both accepted forms.
      expect(res.body.details.remedy).toContain('"Closed at Tier 2 (live): probe `<probe command>` head <probe head sha> post-merge: <post-merge predicate>"');
      expect(res.body.details.remedy).toContain(TIER1_FORM);
      expect(res.body.details.remedy).toContain(
        '"Closed at Tier 1 (landed, not liveness-probed): landed-at-tip <sha> — <why Tier 2 was not probed>. Liveness unverified."',
      );
      expect(res.body.details.remedy).toContain(
        '"Closed at Tier 1 (landed, not liveness-probed): landing-delegated PR #<N>; landing obligation transferred to done-close-landing-backstop, not yet discharged; <why Tier 2 was not probed>. Liveness unverified."',
      );
      // SUP-21339 review: the PATCH door response itself carries the structured forms.
      expect(res.body.details.remedy).toContain(DONE_TIER_STRUCTURED_FORMS);
      expect(res.body.details.remedy).toContain('"doneTier":');

      const statusRows = await db
        .select({ status: issues.status, statusVersion: issues.statusVersion })
        .from(issues)
        .where(eq(issues.id, issueId));
      expect(statusRows[0]?.status).toBe("todo");

      const comments = await db
        .select({ body: issueComments.body, authorType: issueComments.authorType })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      // The agent's own close comment is not written; SUP-17125 leaves exactly
      // one readable system refusal record in the thread.
      expect(comments.filter((c) => c.authorType !== "system")).toHaveLength(0);
      const records = comments.filter((c) => c.authorType === "system");
      expect(records).toHaveLength(1);
      expect(records[0]?.body).toContain("[Terminal status refused] done_transition_missing_tier_declaration");
      expect(records[0]?.body).toContain("HTTP 422");

      await new Promise((resolve) => setTimeout(resolve, 100));
      const tier2Audits = await db
        .select({ action: activityLog.action })
        .from(activityLog)
        .where(and(eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId)))
        .then((rows) => rows.filter((r) => r.action === "issue.done_transition_tier2_close"));
      expect(tier2Audits).toHaveLength(0);
    });

    it("AC2: a verified landed-at-tip Tier 1 line closes the card", async () => {
      const { companyId, agentId, issueId, identifier, branchName } = await seedIssue("SUP13939B");
      currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));
      mockEvaluateDoneTransitionGuard.mockResolvedValue(deliveryAllowed(branchName));
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment:
            "Closed at Tier 1 (landed, not liveness-probed): landed-at-tip merge commit 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19. Liveness unverified.",
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);

      const statusRows = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId));
      expect(statusRows[0]?.status).toBe("done");

      const audit = await vi.waitFor(
        async () => {
          const found = await db
            .select({ action: activityLog.action })
            .from(activityLog)
            .where(and(eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId)))
            .then((rows) => rows.filter((r) => r.action === "issue.done_transition_tier1_close"));
          if (found.length === 0) throw new Error("waiting for tier1 close audit row");
          return found;
        },
        { timeout: 5000 },
      );
      expect(audit).toHaveLength(1);
    });

    it("retains delegated landing debt when the accepted close reason exceeds the audit cap", async () => {
      const { companyId, agentId, issueId, identifier, branchName } = await seedIssue("AGING");
      currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));
      mockEvaluateDoneTransitionGuard.mockResolvedValue(deliveryAllowed(branchName));
      mockGetByName.mockResolvedValue(null);
      mockResolveSecretValue.mockResolvedValue(null);
      await seedLinkedPrs(companyId, issueId, [
        { owner: "TEA-Core", repo: "paperclip", number: 3158, state: "open", draft: false },
      ]);
      const res = await request(app).patch(`/api/issues/${identifier}`).send({
        status: "done",
        comment: `Closed at Tier 1 (landed, not liveness-probed): ${"No live consumer yet. ".repeat(20)}landing-delegated PR #3158; done-close-landing-backstop. Liveness unverified.`,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const [audit] = await db.select().from(activityLog).where(and(
        eq(activityLog.entityId, issueId),
        eq(activityLog.action, "issue.done_transition_tier1_close"),
      ));
      const [closedIssue] = await db.select({ statusVersion: issues.statusVersion }).from(issues).where(eq(issues.id, issueId));
      expect(audit?.details?.reason).not.toContain("landing-delegated");
      expect(audit?.details).toMatchObject({ landingDelegated: true, closeStatusVersion: closedIssue?.statusVersion });
      const afterGrace = new Date(Date.now() + 25 * 3600000);
      const rows = await buildDiscoveryQuery(db, new Date(Date.now() - 86400000), afterGrace);
      const selected = selectLandingCandidates(rows, new Date(Date.now() - 86400000), afterGrace);
      expect(selected.map((row) => row.issue.id)).toContain(issueId);
    });

    it("AC3: Tier 2 acceptance-probe output closes the card and records its evidence", async () => {
      const { companyId, agentId, issueId, identifier, branchName } = await seedIssue("SUP13939C");
      currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));
      mockEvaluateDoneTransitionGuard.mockResolvedValue(deliveryAllowed(branchName));
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      const probeEvidence =
        "probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: acceptance probe — GET /api/health returned 200 and the patched path executed without the regression.";

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: `Closed at Tier 2 (live): ${probeEvidence}`,
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);

      const statusRows = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId));
      expect(statusRows[0]?.status).toBe("done");

      const tier1Audits = await db
        .select({ action: activityLog.action })
        .from(activityLog)
        .where(and(eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId)))
        .then((rows) => rows.filter((r) => r.action === "issue.done_transition_tier1_close"));
      expect(tier1Audits).toHaveLength(0);

      const tier2Audits = await vi.waitFor(
        async () => {
          const found = await db
            .select({ action: activityLog.action, details: activityLog.details })
            .from(activityLog)
            .where(and(eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId)))
            .then((rows) => rows.filter((r) => r.action === "issue.done_transition_tier2_close"));
          if (found.length === 0) throw new Error("waiting for tier2 close audit row");
          return found;
        },
        { timeout: 5000 },
      );
      expect(tier2Audits).toHaveLength(1);
      expect(tier2Audits[0]?.details).toMatchObject({
        probeEvidence,
        probeCommand: "curl -sf https://tea-core.example/healthz",
        probeTarget: "https://tea-core.example/healthz",
        observed: null,
        observedRangeEnd: null,
        tierForm: "live",
        probeHead: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19",
        mergeCommit: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19",
      });
    });

    describe("board close tier census", () => {
      const mergeHead = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";
      const tier1 = {
        tier: "tier1",
        reason: "No live consumer to probe",
        landing: { mode: "landedAtTip", mergeCommit: mergeHead },
      };
      const probeCommand = "curl -sf https://tea-core.example/healthz";
      const tier2Evidence = `probe \`${probeCommand}\` head ${mergeHead} post-merge: acceptance probe returned HTTP 200 and exercised the patched path.`;
      const tier2Comment = `Board review complete.\r\n\r\n  Closed at Tier 2 (live):\r\n\r\n${tier2Evidence}`;
      const tier1Action = "issue.done_transition_tier1_close";
      const tier2Action = "issue.done_transition_tier2_close";
      const bypassAction = "issue.done_tier_declaration_skipped";
      const patch = (id: string, fields: object) =>
        request(app).patch(`/api/issues/${id}`).send({ status: "done", ...fields });

      async function terminalState(issueId: string) {
        const [row] = await db.select({
          status: issues.status,
          statusVersion: issues.statusVersion,
          completedAt: issues.completedAt,
        }).from(issues).where(eq(issues.id, issueId));
        return row!;
      }

      async function census(issueId: string) {
        const rows = await db.select().from(activityLog).where(and(
          eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
        ));
        return rows.filter(({ action }) => action === tier1Action || action === tier2Action || action === bypassAction);
      }

      beforeEach(() => {
        currentActor = boardActor();
        mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
        mockResolveSecretValue.mockResolvedValue("test-token");
        mockGhFetch.mockImplementation(async (url: string) => new Response(
          JSON.stringify(url.includes("/compare/") ? { ahead_by: 0 } : []), { status: 200 },
        ));
      });

      it.each([
        { name: "no comment", fields: {}, action: bypassAction, rejected: false },
        { name: "prose", fields: { comment: "Closing on board judgment." }, action: bypassAction, rejected: false },
        {
          name: "noncanonical quoted declaration",
          fields: { comment: `> Closed at Tier 2 (live): ${tier2Evidence}` },
          action: bypassAction,
          rejected: false,
        },
        {
          name: "malformed canonical claim",
          fields: { comment: "Closed at Tier 1 (landed, not liveness-probed): missing the required suffix." },
          action: bypassAction,
          rejected: true,
        },
        {
          name: "disproven canonical claim",
          fields: { doneTier: { ...tier1, landing: { ...tier1.landing, mergeCommit: "a1".repeat(20) } } },
          action: bypassAction,
          rejected: true,
        },
        { name: "structured Tier 1", fields: { doneTier: tier1 }, action: tier1Action, rejected: false },
        { name: "multiline Tier 2", fields: { comment: tier2Comment }, action: tier2Action, rejected: false },
        {
          name: "decision-only override with a canonical tier claim",
          fields: {
            doneTransitionOverride: {
              disposition: "decision-only-no-repository-deliverable",
              reason: "The recorded decision has no repository deliverable.",
            },
            comment: `Closed at Tier 0 (decision-only): The recorded decision has no repository deliverable.\n\n${tier2Comment}`,
          },
          action: bypassAction,
          rejected: true,
        },
      ])("records only the matching census row for $name", async ({ fields, action, rejected }) => {
        const { companyId, issueId, identifier } = await seedIssue("BOARDCENSUS");
        const before = await terminalState(issueId);
        const res = await patch(identifier, fields);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(await terminalState(issueId)).toEqual({
          status: "done", statusVersion: before.statusVersion + 1, completedAt: expect.any(Date),
        });

        const rows = await census(issueId);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          action, companyId, entityId: issueId, actorType: "system", actorId: "done-transition-guard",
          details: { identifier, decisionCarried: false },
        });
        if (action === bypassAction) {
          expect(rows[0]?.details?.skipReason).toBe("board_actor_bypass");
          expect(rows[0]?.details?.tierClaimRejected).toBe(rejected ? true : undefined);
        }
        if (action === tier2Action) {
          expect(rows[0]?.details).toMatchObject({
            probeCommand, probeHead: mergeHead, mergeCommit: mergeHead, tierForm: "live",
          });
        }
      });

      it("leaves the issue and census unchanged when delivery refuses a declaration-bearing board close", async () => {
        const { issueId, identifier } = await seedIssue("BOARDDELIVERY");
        await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
        mockGhFetch.mockImplementation(async (url: string) => new Response(
          JSON.stringify(url.includes("/compare/") ? { ahead_by: 3 } : []), { status: 200 },
        ));
        const before = await terminalState(issueId);
        const res = await patch(identifier, { doneTier: tier1 });
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body).toMatchObject({ code: "done_transition_missing_delivery", details: { aheadBy: 3 } });
        expect(await terminalState(issueId)).toEqual(before);
        expect(await census(issueId)).toEqual([]);
        const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
        expect(comments.map(({ authorType }) => authorType)).toEqual(["system"]);
      });

      it.each(["board", "agent"] as const)("preserves the open issue when tier evaluation throws for a %s close", async (actor) => {
        const { companyId, agentId, issueId, identifier } = await seedIssue("TIERTHROW");
        if (actor === "agent") {
          currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));
        }
        beforeTierEvaluation.mockImplementationOnce(() => {
          throw new Error("injected tier evaluation failure");
        });

        const before = await terminalState(issueId);
        const res = await patch(identifier, { doneTier: tier1 });
        expect(res.status, JSON.stringify(res.body)).toBe(500);
        expect(res.body).toEqual({ error: "Internal server error" });
        expect(await terminalState(issueId)).toEqual(before);
        expect(await census(issueId)).toEqual([]);
        expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toEqual([]);
      });

      it("rolls back the board tier row when the terminal transaction fails at commit", async () => {
        const { issueId, identifier } = await seedIssue("BOARDROLLBACK");
        await db.execute(sql`create sequence test_board_tier_close_attempt`);
        await db.execute(sql`create function test_fail_board_tier_close() returns trigger language plpgsql as $$
          begin
            if exists (select 1 from activity_log where entity_id = NEW.id::text
              and action = 'issue.done_transition_tier1_close') then
              perform nextval('test_board_tier_close_attempt');
            end if;
            raise exception 'injected late board close failure';
          end $$`);
        await db.execute(sql`${sql.raw(`create constraint trigger test_fail_board_tier_close
          after update on issues deferrable initially deferred
          for each row when (NEW.id = '${issueId}'::uuid and NEW.status = 'done')
          execute function test_fail_board_tier_close()`)}`);
        try {
          const before = await terminalState(issueId);
          const res = await patch(identifier, { doneTier: tier1 });
          expect(res.status, JSON.stringify(res.body)).toBe(500);
          expect(await terminalState(issueId)).toEqual(before);
          expect(await census(issueId)).toEqual([]);
          expect(await db.execute(sql`select is_called from test_board_tier_close_attempt`))
            .toMatchObject([{ is_called: true }]);
        } finally {
          await db.execute(sql`drop trigger test_fail_board_tier_close on issues`);
          await db.execute(sql`drop function test_fail_board_tier_close()`);
          await db.execute(sql`drop sequence test_board_tier_close_attempt`);
        }
      });

      const shadowAction = "issue.board_close_shadow";

      async function shadowRows(issueId: string) {
        return db.select({ action: activityLog.action, details: activityLog.details }).from(activityLog).where(and(
          eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId), eq(activityLog.action, shadowAction),
        ));
      }

      it("board PATCH with no comment still closes and the shadow row wouldRefuse missing tier evidence", async () => {
        const { issueId, identifier } = await seedIssue("SHADOWNONE");
        const before = await terminalState(issueId);
        const res = await patch(identifier, {});
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body).toMatchObject({ status: "done" });
        expect(res.body).not.toHaveProperty("wouldRefuse");
        expect(res.body).not.toHaveProperty("refusalCode");
        expect(await terminalState(issueId)).toEqual({
          status: "done", statusVersion: before.statusVersion + 1, completedAt: expect.any(Date),
        });
        const bypass = await census(issueId);
        expect(bypass).toHaveLength(1);
        expect(bypass[0]?.details).toMatchObject({ skipReason: "board_actor_bypass" });
        expect(bypass[0]?.details?.tierClaimRejected).toBeUndefined();
        const shadows = await shadowRows(issueId);
        expect(shadows).toHaveLength(1);
        expect(shadows[0]?.details).toEqual({
          identifier,
          outcome: "wouldRefuse",
          refusalCode: "done_transition_missing_tier_declaration",
          deliveryRequirement: "repository_delivery",
        });
      });

      it("board PATCH with a suffix-less Tier 1 line still closes, shadow wouldRefuse, and tierClaimRejected is unchanged", async () => {
        const { issueId, identifier } = await seedIssue("SHADOWSUFFIX");
        const res = await patch(identifier, {
          comment: "Closed at Tier 1 (landed, not liveness-probed): missing the required suffix.",
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body).toMatchObject({ status: "done" });
        const bypass = await census(issueId);
        expect(bypass).toHaveLength(1);
        expect(bypass[0]?.details).toMatchObject({ skipReason: "board_actor_bypass", tierClaimRejected: true });
        const shadows = await shadowRows(issueId);
        expect(shadows).toHaveLength(1);
        expect(shadows[0]?.details).toMatchObject({
          outcome: "wouldRefuse",
          refusalCode: "done_transition_missing_tier_declaration",
          deliveryRequirement: "repository_delivery",
        });
      });

      it("board PATCH with a verified Tier 1 line still closes, shadow wouldAccept, and writes exactly one tier-close row", async () => {
        const { issueId, identifier } = await seedIssue("SHADOWTIER1");
        const res = await patch(identifier, { doneTier: tier1 });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body).toMatchObject({ status: "done" });
        const rows = await census(issueId);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.action).toBe(tier1Action);
        const shadows = await shadowRows(issueId);
        expect(shadows).toHaveLength(1);
        expect(shadows[0]?.details).toMatchObject({
          outcome: "wouldAccept",
          refusalCode: null,
          deliveryRequirement: "repository_delivery",
        });
      });

      it("board PATCH with a valid decision-only Tier 0 override records shadow wouldAccept", async () => {
        const { issueId, identifier } = await seedIssue("SHADOWTIER0");
        const res = await patch(identifier, {
          doneTransitionOverride: {
            disposition: "decision-only-no-repository-deliverable",
            reason: "The recorded decision has no repository deliverable.",
          },
          comment: "Closed at Tier 0 (decision-only): The recorded decision has no repository deliverable.",
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body).toMatchObject({ status: "done" });
        const rows = await census(issueId);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.action).toBe(bypassAction);
        const shadows = await shadowRows(issueId);
        expect(shadows).toHaveLength(1);
        expect(shadows[0]?.details).toMatchObject({
          outcome: "wouldAccept",
          refusalCode: null,
          deliveryRequirement: "repository_delivery",
        });
      });

      it("does not write a shadow row when delivery refuses a board close", async () => {
        const { issueId, identifier } = await seedIssue("SHADOWDELIV");
        mockGhFetch.mockImplementation(async (url: string) => new Response(
          JSON.stringify(url.includes("/compare/") ? { ahead_by: 3 } : []), { status: 200 },
        ));
        const before = await terminalState(issueId);
        const res = await patch(identifier, {});
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body).toMatchObject({ code: "done_transition_missing_delivery" });
        expect(await terminalState(issueId)).toEqual(before);
        expect(await shadowRows(issueId)).toEqual([]);
        expect(await census(issueId)).toEqual([]);
      });

      it.each(["evaluator", "database"] as const)("keeps the board close after a shadow %s failure and leaks nothing into the response", async (failure) => {
        const { issueId, identifier } = await seedIssue("SHADOWTHROW");
        const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        beforeTierEvaluation.mockImplementation(async (handle) => {
          if (failure === "database") {
            await handle.execute(sql`select 1 / 0`);
          } else {
            throw new Error("injected shadow observation failure");
          }
        });
        try {
          const res = await patch(identifier, {});
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          expect(JSON.stringify(res.body)).not.toContain("injected shadow observation failure");
          expect(JSON.stringify(res.body)).not.toContain("division by zero");
          expect(res.body).toMatchObject({ status: "done" });
          const bypass = await vi.waitFor(async () => {
            const rows = await census(issueId);
            expect(rows).toHaveLength(1);
            return rows;
          });
          expect(bypass).toHaveLength(1);
          expect(bypass[0]?.details?.skipReason).toBe("board_actor_bypass");
          expect(await shadowRows(issueId)).toEqual([]);
          expect(logged).toHaveBeenCalledWith(
            expect.objectContaining({ issueId, err: expect.any(Error) }),
            "board close shadow observation failed; close proceeds unchanged",
          );
        } finally {
          logged.mockRestore();
        }
      });

      it("leaves no shadow row when the board close transaction rolls back", async () => {
        const { issueId, identifier } = await seedIssue("SHADOWROLLBACK");
        await db.execute(sql`create sequence test_board_shadow_close_attempt`);
        await db.execute(sql`create function test_fail_board_shadow_close() returns trigger language plpgsql as $$
          begin
            if exists (select 1 from activity_log where entity_id = NEW.id::text
              and action = 'issue.board_close_shadow') then
              perform nextval('test_board_shadow_close_attempt');
            end if;
            raise exception 'injected late board close failure';
          end $$`);
        await db.execute(sql`${sql.raw(`create constraint trigger test_fail_board_shadow_close
          after update on issues deferrable initially deferred
          for each row when (NEW.id = '${issueId}'::uuid and NEW.status = 'done')
          execute function test_fail_board_shadow_close()`)}`);
        try {
          const before = await terminalState(issueId);
          const res = await patch(identifier, {});
          expect(res.status, JSON.stringify(res.body)).toBe(500);
          expect(await terminalState(issueId)).toEqual(before);
          expect(await shadowRows(issueId)).toEqual([]);
          const bypass = await census(issueId);
          expect(bypass).toHaveLength(1);
          expect(bypass[0]?.details?.skipReason).toBe("board_actor_bypass");
          expect(await db.execute(sql`select is_called from test_board_shadow_close_attempt`))
            .toMatchObject([{ is_called: true }]);
        } finally {
          await db.execute(sql`drop trigger test_fail_board_shadow_close on issues`);
          await db.execute(sql`drop function test_fail_board_shadow_close()`);
          await db.execute(sql`drop sequence test_board_shadow_close_attempt`);
        }
      });

      it("records one tier row when two board close requests contend", async () => {
        const { issueId, identifier } = await seedIssue("BOARDRACE");
        const before = await terminalState(issueId);
        const enteredGuard = Promise.withResolvers<void>();
        const releaseGuard = Promise.withResolvers<void>();
        mockEvaluateDoneTransitionGuard.mockImplementationOnce(async (...args: unknown[]) => {
          enteredGuard.resolve();
          await releaseGuard.promise;
          return realEvaluateGuardRef.current!(...args);
        });
        const first = patch(identifier, { doneTier: tier1 }).then((response) => response);
        try {
          await enteredGuard.promise;
          const winner = await patch(identifier, { comment: tier2Comment });
          expect(winner.status, JSON.stringify(winner.body)).toBe(200);
        } finally {
          releaseGuard.resolve();
        }
        const loser = await first;
        expect(loser.status, JSON.stringify(loser.body)).toBe(409);
        expect(loser.body.details).toMatchObject({ code: "done_transition_already_done", stage: "locked_recheck" });
        expect(await terminalState(issueId)).toEqual({
          status: "done", statusVersion: before.statusVersion + 1, completedAt: expect.any(Date),
        });
        expect((await census(issueId)).map(({ action }) => action)).toEqual([tier2Action]);
      });
    });

    it("writes no shadow row for an agent close, whether refused or accepted", async () => {
      const refused = await seedIssue("SHADOWAGENTREFUSE");
      currentActor = agentActor(refused.companyId, refused.agentId, await seedRun(refused.companyId, refused.agentId, refused.issueId));
      const refusedRes = await request(app).patch(`/api/issues/${refused.identifier}`).send({ status: "done" });
      expect(refusedRes.status, JSON.stringify(refusedRes.body)).toBe(422);
      expect(refusedRes.body.code).toBe("done_transition_missing_tier_declaration");
      expect(await db.select({ action: activityLog.action }).from(activityLog).where(and(
        eq(activityLog.entityType, "issue"), eq(activityLog.entityId, refused.issueId),
        eq(activityLog.action, "issue.board_close_shadow"),
      ))).toEqual([]);

      const accepted = await seedIssue("SHADOWAGENTACCEPT");
      currentActor = agentActor(accepted.companyId, accepted.agentId, await seedRun(accepted.companyId, accepted.agentId, accepted.issueId));
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => new Response(
        JSON.stringify(url.includes("/compare/") ? { ahead_by: 0 } : []), { status: 200 },
      ));
      const acceptedRes = await request(app).patch(`/api/issues/${accepted.identifier}`).send({
        status: "done",
        doneTier: {
          tier: "tier1",
          reason: "No live consumer to probe",
          landing: { mode: "landedAtTip", mergeCommit: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" },
        },
      });
      expect(acceptedRes.status, JSON.stringify(acceptedRes.body)).toBe(200);
      const actions = await db.select({ action: activityLog.action }).from(activityLog).where(and(
        eq(activityLog.entityType, "issue"), eq(activityLog.entityId, accepted.issueId),
      ));
      expect(actions.filter((row) => row.action === "issue.done_transition_tier1_close")).toHaveLength(1);
      expect(actions.filter((row) => row.action === "issue.board_close_shadow")).toEqual([]);
    });

    it("writes no shadow row when a system backstop closes an issue", async () => {
      const { issueId } = await seedIssue("SHADOWSYSTEM");
      const updated = await issueService(db).update(issueId, {
        status: "done",
        actorUserId: null,
        actorAgentId: null,
      });
      expect(updated).toMatchObject({ id: issueId, status: "done" });
      expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
        eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
        eq(activityLog.action, "issue.board_close_shadow"),
      ))).toEqual([]);
    });

    it("writes a shadow row when a board actor completes through the headless claim route", async () => {
      const { issueId } = await seedIssue("SHADOWHEADLESS");
      currentActor = boardActor();
      const res = await request(app).post(`/api/issues/${issueId}/claim/complete`).send({
        message: "Independent board completion.",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("done");
      expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
        eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_close_shadow"),
      ))).toHaveLength(1);
    });

    async function seedBoardRecovery(prefix: string) {
      const fixture = await seedIssue(prefix);
      await db.insert(issueRecoveryActions).values({
        companyId: fixture.companyId,
        sourceIssueId: fixture.issueId,
        kind: "missing_disposition",
        status: "active",
        ownerType: "agent",
        ownerAgentId: fixture.agentId,
        cause: "successful_run_missing_issue_disposition",
        fingerprint: `board-recovery:${fixture.issueId}`,
        evidence: {},
        nextAction: "Close after board review.",
      });
      currentActor = boardActor();
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => new Response(
        JSON.stringify(url.includes("/compare/") ? { ahead_by: 0 } : []),
        { status: 200 },
      ));
      return fixture;
    }

    it("board recovery with a verified Tier 1 declaration still closes and the shadow says wouldAccept", async () => {
      const { issueId } = await seedBoardRecovery("SHADOWRECOVERYACCEPT");
      const res = await request(app).post(`/api/issues/${issueId}/recovery-actions/resolve`).send({
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Independent landed recovery.",
        doneTier: {
          tier: "tier1",
          reason: "No live consumer to probe",
          landing: { mode: "landedAtTip", mergeCommit: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" },
        },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("done");
      const actions = await db.select({ action: activityLog.action, details: activityLog.details }).from(activityLog).where(and(
        eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
      ));
      expect(actions.filter((row) => row.action === "issue.done_transition_tier1_close")).toHaveLength(1);
      const shadows = actions.filter((row) => row.action === "issue.board_close_shadow");
      expect(shadows).toHaveLength(1);
      expect(shadows[0]?.details).toMatchObject({ outcome: "wouldAccept", refusalCode: null });
    });

    it("board recovery with no tier declaration still closes and the shadow says wouldRefuse", async () => {
      const { issueId } = await seedBoardRecovery("SHADOWRECOVERYREFUSE");
      const res = await request(app).post(`/api/issues/${issueId}/recovery-actions/resolve`).send({
        outcome: "restored",
        sourceIssueStatus: "done",
        resolutionNote: "Closed without a tier line.",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("done");
      const shadows = await db.select({ details: activityLog.details }).from(activityLog).where(and(
        eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_close_shadow"),
      ));
      expect(shadows).toHaveLength(1);
      expect(shadows[0]?.details).toMatchObject({
        outcome: "wouldRefuse",
        refusalCode: "done_transition_missing_tier_declaration",
      });
    });

    it("writes a shadow row in the create transaction when a board actor creates an issue already done", async () => {
      const { companyId } = await seedIssue("SHADOWCREATE");
      currentActor = boardActor();
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => new Response(
        JSON.stringify(url.includes("/compare/") ? { ahead_by: 0 } : []), { status: 200 },
      ));
      const res = await request(app).post(`/api/companies/${companyId}/issues`).send({
        title: "Created already done",
        status: "done",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body).toMatchObject({ status: "done" });
      const shadows = await db.select({ details: activityLog.details }).from(activityLog).where(and(
        eq(activityLog.entityId, res.body.id), eq(activityLog.action, "issue.board_close_shadow"),
      ));
      expect(shadows).toHaveLength(1);
      expect(shadows[0]?.details).toMatchObject({
        outcome: "wouldRefuse",
        refusalCode: "done_transition_missing_tier_declaration",
        deliveryRequirement: "repository_delivery",
      });
      expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
        eq(activityLog.entityId, res.body.id),
        eq(activityLog.action, "issue.done_tier_declaration_skipped"),
        sql`${activityLog.details}->>'skipReason' = 'board_actor_bypass'`,
      ))).toHaveLength(1);
    });
    it("leaves no shadow row when a board create-as-done transaction rolls back", async () => {
      const { companyId } = await seedIssue("SHADOWCREATEROLL");
      currentActor = boardActor();
      await db.execute(sql`create sequence test_board_shadow_create_attempt`);
      await db.execute(sql`create function test_fail_board_shadow_create() returns trigger language plpgsql as $$
        begin
          if exists (select 1 from activity_log where entity_id = NEW.id::text
            and action = 'issue.board_close_shadow') then
            perform nextval('test_board_shadow_create_attempt');
          end if;
          raise exception 'injected late board create failure';
        end $$`);
      await db.execute(sql`create constraint trigger test_fail_board_shadow_create
        after insert on issues deferrable initially deferred
        for each row when (NEW.status = 'done')
        execute function test_fail_board_shadow_create()`);
      try {
        const before = await db.select({ id: activityLog.id }).from(activityLog).where(
          eq(activityLog.action, "issue.board_close_shadow"),
        );
        const res = await request(app).post(`/api/companies/${companyId}/issues`).send({
          title: "Created already done",
          status: "done",
        });
        expect(res.status, JSON.stringify(res.body)).toBe(500);
        expect(await db.select({ id: activityLog.id }).from(activityLog).where(
          eq(activityLog.action, "issue.board_close_shadow"),
        )).toEqual(before);
        expect(await db.execute(sql`select is_called from test_board_shadow_create_attempt`))
          .toMatchObject([{ is_called: true }]);
      } finally {
        await db.execute(sql`drop trigger test_fail_board_shadow_create on issues`);
        await db.execute(sql`drop function test_fail_board_shadow_create()`);
        await db.execute(sql`drop sequence test_board_shadow_create_attempt`);
      }
    });

    it("writes no shadow row when a board actor cancels instead of closing", async () => {
      const { issueId, identifier } = await seedIssue("SHADOWCANCEL");
      currentActor = boardActor();
      const res = await request(app).patch(`/api/issues/${identifier}`).send({ status: "cancelled" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ status: "cancelled" });
      expect(await db.select({ action: activityLog.action }).from(activityLog).where(and(
        eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
        eq(activityLog.action, "issue.board_close_shadow"),
      ))).toEqual([]);
    });
    it("AC5: statuses other than done are not subject to the tier gate", async () => {
      // `in_review` carries its own pre-existing review-path disposition rule
      // (SUP-10525), so it is exercised by the broader issue-route suites; here
      // the point is that no tier-evidence 422 fires for non-done statuses.
      const cases: Array<{ suffix: string; to: string; preStatus?: string }> = [
        { suffix: "F", to: "in_progress" },
        { suffix: "G", to: "cancelled" },
        { suffix: "H", to: "backlog" },
        { suffix: "I", to: "todo", preStatus: "in_progress" },
      ];
      for (const { suffix, to, preStatus } of cases) {
        const { companyId, agentId, issueId, identifier } = await seedIssue(`SUP13939${suffix}`);
        if (preStatus) {
          await db.update(issues).set({ status: preStatus }).where(eq(issues.id, issueId));
        }
        currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));
        mockEvaluateDoneTransitionGuard.mockResolvedValue(deliveryAllowed(identifier));

        const res = await request(app).patch(`/api/issues/${identifier}`).send({ status: to });
        expect(res.status, JSON.stringify(res.body, null, 2)).toBe(200);

        const statusRows = await db
          .select({ status: issues.status })
          .from(issues)
          .where(eq(issues.id, issueId));
        expect(statusRows[0]?.status).toBe(to);
      }
    });
  });

  describe("SUP-20671 shared evaluator on both done-entry doors", () => {
    const ARBITRARY_TIER1 =
      "Closed at Tier 1 (landed, not liveness-probed): production probe unavailable. Liveness unverified.";

    async function seedDecisionClose(prefix: string) {
      const seeded = await seedIssue(prefix);
      const reviewerAgentId = randomUUID();
      const stageId = randomUUID();
      const now = new Date();
      await db.insert(agents).values({
        id: reviewerAgentId,
        companyId: seeded.companyId,
        name: "Reviewer",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      await db
        .update(issues)
        .set({
          status: "in_review",
          assigneeAgentId: reviewerAgentId,
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            stages: [
              {
                id: stageId,
                type: "review",
                approvalsNeeded: 1,
                participants: [{ type: "agent", agentId: reviewerAgentId, userId: null }],
              },
            ],
            returnAssigneeAgentId: seeded.agentId,
          },
          executionState: {
            status: "pending",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
            returnAssignee: { type: "agent", agentId: seeded.agentId, userId: null },
            reviewRequest: null,
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            monitor: null,
            changesRequestedCount: 0,
          },
        })
        .where(eq(issues.id, seeded.issueId));
      return { ...seeded, reviewerAgentId };
    }

    it("direct close with only arbitrary Tier 1 prose is refused 422 by the shared evaluator", async () => {
      const { companyId, agentId, issueId, identifier } = await seedIssue("T1DIR");
      currentActor = agentActor(companyId, agentId, await seedRun(companyId, agentId, issueId));
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ status: "done", comment: ARBITRARY_TIER1 });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_missing_tier_declaration");
      expect(res.body.details.issueId).toBe(issueId);
      const statusRows = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
      expect(statusRows[0]?.status).toBe("todo");
    });

    it("decision-carrying close with an open linked PR and only arbitrary Tier 1 prose is refused 422", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedDecisionClose("T1DEC");
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));
      await seedLinkedPrs(companyId, issueId, [
        { owner: "TEA-Core", repo: "paperclip", number: 4103, state: "open" },
      ]);

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: `Looks good.\n\nkind: review\ndecision: approved\n\n${ARBITRARY_TIER1}`,
        });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_missing_tier_declaration");
      expect(res.body.code).not.toBe("done_transition_missing_delivery");
      const statusRows = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
      expect(statusRows[0]?.status).toBe("in_review");
    });

    it("decision-carrying record-only agent close with a review comment records the merge-base skip", async () => {
      const { companyId, reviewerAgentId, issueId, identifier } = await seedDecisionClose("RODEC");
      await db.update(issues).set({ deliveryRequirement: "record_only" }).where(eq(issues.id, issueId));
      currentActor = agentActor(companyId, reviewerAgentId, await seedRun(companyId, reviewerAgentId, issueId));

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: "kind: review\ndecision: approved\nLooks good.",
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId)))[0]?.status)
        .toBe("done");
      await vi.waitFor(async () => {
        const skips = await db.select({ details: activityLog.details }).from(activityLog).where(and(
          eq(activityLog.entityId, issueId),
          eq(activityLog.action, "issue.done_tier_declaration_skipped"),
        ));
        expect(skips).toHaveLength(1);
        expect(skips[0]?.details).toMatchObject({
          skipReason: "record_only_review_decision",
          decisionCarried: true,
        });
      });
      expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
        eq(activityLog.entityId, issueId),
        eq(activityLog.action, "issue.board_close_shadow"),
      ))).toEqual([]);
    });

    it("create-with-done threads record_only into the shared guard; repository_delivery stays refused (SUP-21258)", async () => {
      for (const [prefix, deliveryRequirement, expected] of [
        ["C21258A", "record_only", 201],
        ["C21258B", "repository_delivery", 409],
      ] as const) {
        const { companyId, identifier, projectId, projectWorkspaceId, executionWorkspaceId } = await seedIssue(prefix);
        currentActor = { type: "board", userId: "local-board", userName: "Local Board", userEmail: null, isInstanceAdmin: true, source: "local_implicit" } as Express.Request["actor"];
        mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
        mockResolveSecretValue.mockResolvedValue("test-token");
        mockGhFetch.mockImplementation(async (url: string) => {
          if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
          if (url.includes("/pulls?")) return new Response(JSON.stringify([{ merged: false, merged_at: null }]), { status: 200 });
          return new Response(JSON.stringify({}), { status: 404 });
        });
        const res = await request(app)
          .post(`/api/companies/${companyId}/issues`)
          .send({
            title: `Create ${prefix} done`,
            status: "done",
            deliveryRequirement,
            projectId,
            projectWorkspaceId,
            executionWorkspaceId,
          });

        expect(res.status, JSON.stringify(res.body)).toBe(expected);
        if (expected === 201) {
          expect(mockEvaluateDoneTransitionGuard.mock.calls.at(-1)?.[1]).toMatchObject({
            identifier: null,
            projectId,
            projectWorkspaceId,
            executionWorkspaceId,
            deliveryRequirement,
          });
          expect((await mockEvaluateDoneTransitionGuard.mock.results.at(-1)?.value).skipReason, identifier).toBe("record_only_delivery_skipped");
        }
        if (expected === 409) expect(res.body.code).toBe("done_transition_missing_delivery");
      }
    });
  });

  describe("SUP-21910 recovery-resolution done door (merge-arming close tier gate)", () => {
    function recoveryDeliveryAllowed(branch: string) {
      return {
        allowed: true,
        reason: `Branch ${branch} delivered; transition allowed`,
        aheadBy: 0,
        branch,
        defaultRef: "fold/tea-patches-v2026.722.0",
        owner: "TEA-Core",
        repo: "paperclip",
        skipped: false,
      };
    }

    async function seedRecoveryAction(
      companyId: string,
      issueId: string,
      agentId: string,
      runId: string,
    ) {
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

    async function recoveryActionRow(issueId: string) {
      const [row] = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, issueId));
      return row;
    }

    async function issueStatusRow(issueId: string) {
      return db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId));
    }

    it("restore-to-done without a tier declaration is 422 done_transition_missing_tier_declaration, status unchanged", async () => {
      const { companyId, agentId, issueId, branchName } = await seedIssue("SUP21910A");
      const runId = await seedRun(companyId, agentId, issueId);
      await seedRecoveryAction(companyId, issueId, agentId, runId);
      currentActor = agentActor(companyId, agentId, runId);
      mockEvaluateDoneTransitionGuard.mockResolvedValue(recoveryDeliveryAllowed(branchName));

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({ outcome: "restored", sourceIssueStatus: "done" });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_missing_tier_declaration");
      expect(res.body.error).toContain("No done-tier declaration found");

      const statusRows = await issueStatusRow(issueId);
      expect(statusRows[0]?.status).toBe("todo");
      const action = await recoveryActionRow(issueId);
      expect(action?.status).toBe("active");

      const records = await vi.waitFor(async () => {
        const rows = await db
          .select({ body: issueComments.body, authorType: issueComments.authorType })
          .from(issueComments)
          .where(eq(issueComments.issueId, issueId));
        const system = rows.filter((r) => r.authorType === "system");
        if (system.length === 0) throw new Error("waiting for refusal record");
        return system;
      }, { timeout: 5000 });
      expect(records).toHaveLength(1);
      expect(records[0]?.body).toContain("[Terminal status refused] done_transition_missing_tier_declaration");
    });

    it("structured doneTier renders into the note, persists as an issue comment, and closes the card", async () => {
      const { companyId, agentId, issueId, branchName } = await seedIssue("SUP21910B");
      const runId = await seedRun(companyId, agentId, issueId);
      await seedRecoveryAction(companyId, issueId, agentId, runId);
      currentActor = agentActor(companyId, agentId, runId);
      mockEvaluateDoneTransitionGuard.mockResolvedValue(recoveryDeliveryAllowed(branchName));
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({
          outcome: "restored",
          sourceIssueStatus: "done",
          resolutionNote: "Owner landed the recovery; closing the card.",
          doneTier: {
            tier: "tier2",
            probeEvidence:
              "probe `acceptance probe GET /api/health` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: GET /api/health returned 200 after the manual landing",
          },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);

      const statusRows = await issueStatusRow(issueId);
      expect(statusRows[0]?.status).toBe("done");

      const comments = await db
        .select({ body: issueComments.body, authorType: issueComments.authorType })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      const declaration = comments.filter(
        (c) => c.authorType !== "system" && c.body.includes("Closed at Tier 2 (live):"),
      );
      expect(declaration).toHaveLength(1);
      expect(declaration[0]?.body).toContain("GET /api/health returned 200 after the manual landing");
      expect(declaration[0]?.body).toContain("Owner landed the recovery; closing the card.");

      const action = await recoveryActionRow(issueId);
      expect(action?.status).toBe("resolved");
      expect(action?.outcome).toBe("owner_completed");
      expect(action?.resolutionNote).toContain("Closed at Tier 2 (live):");
    });

    it("Tier 1 landed-at-tip claim whose merge commit is not on the default branch is rejected", async () => {
      const { companyId, agentId, issueId, branchName } = await seedIssue("SUP21910C");
      const runId = await seedRun(companyId, agentId, issueId);
      await seedRecoveryAction(companyId, issueId, agentId, runId);
      currentActor = agentActor(companyId, agentId, runId);
      mockEvaluateDoneTransitionGuard.mockResolvedValue(recoveryDeliveryAllowed(branchName));
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({
          outcome: "restored",
          sourceIssueStatus: "done",
          resolutionNote:
            "Closed at Tier 1 (landed, not liveness-probed): landed-at-tip merge commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa. Liveness unverified.",
        });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("done_transition_missing_tier_declaration");
      expect(res.body.error).toContain("not an ancestor of the default branch");

      const statusRows = await issueStatusRow(issueId);
      expect(statusRows[0]?.status).toBe("todo");
      const action = await recoveryActionRow(issueId);
      expect(action?.status).toBe("active");
    });

    it("Tier 1 landed-at-tip claim verified against the merged default branch closes the card", async () => {
      const { companyId, agentId, issueId, branchName } = await seedIssue("SUP21910D");
      const runId = await seedRun(companyId, agentId, issueId);
      await seedRecoveryAction(companyId, issueId, agentId, runId);
      currentActor = agentActor(companyId, agentId, runId);
      mockEvaluateDoneTransitionGuard.mockResolvedValue(recoveryDeliveryAllowed(branchName));
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });

      const res = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({
          outcome: "restored",
          sourceIssueStatus: "done",
          resolutionNote:
            "Closed at Tier 1 (landed, not liveness-probed): landed-at-tip merge commit 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19. Liveness unverified.",
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);

      const statusRows = await issueStatusRow(issueId);
      expect(statusRows[0]?.status).toBe("done");
      const action = await recoveryActionRow(issueId);
      expect(action?.status).toBe("resolved");
      expect(action?.outcome).toBe("owner_completed");

      const audit = await db
        .select({ action: activityLog.action })
        .from(activityLog)
        .where(and(eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId)))
        .then((rows) => rows.filter((r) => r.action === "issue.done_transition_tier1_close"));
      expect(audit).toHaveLength(1);
    });
  });

  describe("TEMPORARY legacy-compatibility board ancestry exemption on citation-capable close doors", () => {
    // TEMPORARY legacy-compatibility cases: temporary until board closes go through the guard, SUP-27583.
    const sha = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";
    const tier1Comment = `Closed at Tier 1 (landed, not liveness-probed): landed-at-tip ${sha} — board delivery review. Liveness unverified.`;
    const statuses = [
      { status: "ahead", claimAccepted: false },
      { status: "diverged", claimAccepted: false },
      { status: "behind", claimAccepted: true },
      { status: "identical", claimAccepted: true },
    ] as const;

    for (const door of ["patch", "recovery", "approval-comment"] as const) {
      it.each(statuses)(`TEMPORARY legacy-compatibility ${door} board close for $status`, async ({ status, claimAccepted }) => {
        const fixture = await seedIssue(`BOARD${door.toUpperCase()}`);
        const { companyId, agentId, issueId, identifier, executionWorkspaceId } = fixture;
        currentActor = {
          type: "board",
          userId: "local-board",
          userName: "Local Board",
          userEmail: null,
          isInstanceAdmin: true,
          source: "local_implicit",
        };
        await db.update(executionWorkspaces)
          .set({ cwd: null, providerRef: null })
          .where(eq(executionWorkspaces.id, executionWorkspaceId));
        if (door === "recovery") {
          await db.insert(issueRecoveryActions).values({
            companyId,
            sourceIssueId: issueId,
            kind: "missing_disposition",
            status: "active",
            ownerType: "agent",
            ownerAgentId: agentId,
            cause: "successful_run_missing_issue_disposition",
            fingerprint: `board-ancestry:${issueId}`,
            evidence: {},
            nextAction: "Close after board review.",
          });
        }
        if (door === "approval-comment") {
          await seedLinkedPrs(companyId, issueId, [
            { owner: "TEA-Core", repo: "paperclip", number: 404, state: "merged" },
          ]);
          const stageId = randomUUID();
          const participant = { type: "user" as const, userId: "local-board", agentId: null };
          await db.update(issues).set({
            status: "in_review",
            assigneeAgentId: null,
            assigneeUserId: "local-board",
            executionPolicy: {
              stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [participant] }],
            },
            executionState: {
              status: "pending",
              currentStageId: stageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: participant,
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
              returnAssignee: { type: "agent", agentId, userId: null },
            },
          }).where(eq(issues.id, issueId));
        }
        mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
        mockResolveSecretValue.mockResolvedValue("test-token");
        const citedCompares: string[] = [];
        mockGhFetch.mockImplementation(async (url: string) => {
          if (url.includes("/compare/") && url.endsWith(`...${sha}`)) {
            const claimRead = citedCompares.length === 0;
            citedCompares.push(url);
            const responseStatus = door === "approval-comment" && !claimRead ? "behind" : status;
            return new Response(JSON.stringify({
              status: responseStatus,
              ahead_by: responseStatus === "ahead" || responseStatus === "diverged" ? 1 : 0,
            }), { status: 200 });
          }
          if (door === "approval-comment" && citedCompares.length > 0 && url.endsWith("/pulls/404")) {
            return new Response(JSON.stringify({
              state: "closed",
              draft: false,
              title: `Deliver ${identifier}`,
              merged: true,
              merged_at: "2026-08-29T00:11:06Z",
              merge_commit_sha: sha,
              base: {
                ref: fixture.defaultRef,
                repo: { id: 1, node_id: "R_1", full_name: "TEA-Core/paperclip" },
              },
              head: {
                sha,
                ref: fixture.branchName,
                repo: { full_name: "TEA-Core/paperclip" },
              },
            }), { status: 200 });
          }
          if (door === "approval-comment" && citedCompares.length > 0 && url.includes("/git/ref/heads/")) {
            return new Response(JSON.stringify({ object: { sha } }), { status: 200 });
          }
          if (door === "approval-comment" && citedCompares.length > 0 &&
              /\/repos\/TEA-Core\/paperclip$/.test(url)) {
            return new Response(JSON.stringify({
              id: 1,
              node_id: "R_1",
              full_name: "TEA-Core/paperclip",
              default_branch: fixture.defaultRef,
            }), { status: 200 });
          }
          if (url.includes("/compare/") || url.includes("/git/ref/heads/")) {
            return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
          }
          return new Response(JSON.stringify([]), { status: 200 });
        });

        const response = door === "patch"
          ? await request(app).patch(`/api/issues/${identifier}`).send({ status: "done", comment: tier1Comment })
          : door === "recovery"
            ? await request(app).post(`/api/issues/${issueId}/recovery-actions/resolve`).send({
                outcome: "restored",
                sourceIssueStatus: "done",
                resolutionNote: tier1Comment,
              })
            : await request(app).post(`/api/issues/${issueId}/comments`).send({
                body: `kind: review\ndecision: approved\n${tier1Comment}`,
              });

        expect(response.status, JSON.stringify(response.body)).toBe(door === "approval-comment" ? 201 : 200);
        const [closed] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
        expect(closed?.status).toBe("done");
        if (door === "approval-comment") expect(citedCompares.length).toBeGreaterThan(0);
        else expect(citedCompares).toHaveLength(1);
        const audits = await vi.waitFor(async () => {
          const found = await db.select({ action: activityLog.action, details: activityLog.details })
            .from(activityLog)
            .where(and(eq(activityLog.entityId, issueId), inArray(activityLog.action, [
              "issue.done_transition_tier1_close",
              "issue.done_tier_declaration_skipped",
              "issue.done_transition_guard_ancestry_unmeasured",
            ])));
          if (!claimAccepted && !found.some(({ action }) => action === "issue.done_tier_declaration_skipped")) {
            throw new Error("waiting for rejected board claim audit");
          }
          if (claimAccepted && !found.some(({ action }) => action === "issue.done_transition_tier1_close")) {
            throw new Error("waiting for accepted board tier1 close audit");
          }
          return found;
        });
        expect(audits.filter(({ action }) => action === "issue.done_transition_guard_ancestry_unmeasured")).toHaveLength(0);
        expect(audits.filter(({ action }) => action === "issue.done_transition_tier1_close")).toHaveLength(claimAccepted ? 1 : 0);
        const bypasses = audits.filter(({ action }) => action === "issue.done_tier_declaration_skipped");
        expect(bypasses).toHaveLength(claimAccepted ? 0 : 1);
        if (!claimAccepted) {
          expect(bypasses[0]?.details).toMatchObject({
            skipReason: "board_actor_bypass",
            tierClaimRejected: true,
          });
        }
      });
    }
  });

  describe("durable repository landing debt", () => {
    const board = () => {
      currentActor = { type: "board", userId: "local-board", isInstanceAdmin: true, source: "local_implicit" } as Express.Request["actor"];
    };
    const landing = (aheadBy = 0) => {
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) => new Response(
        JSON.stringify(url.includes("/compare/") ? { ahead_by: aheadBy } : []), { status: 200 },
      ));
    };
    const debtRows = (id: string) => db.select().from(activityLog).where(and(
      eq(activityLog.entityId, id), eq(activityLog.action, "issue.delivery_requirement_reclassified"),
    )).orderBy(asc(activityLog.createdAt));
    const patch = (id: string, body: object) => request(app).patch(`/api/issues/${id}`).send(body);
    async function flip(id: string) {
      const response = await patch(id, { deliveryRequirement: "record_only" });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    }

    async function rejectTerminalUpdate(issueId: string, mode: "throw" | "refuse" | "commit") {
      // Sequence increments survive rollback, proving the failure happened
      // AFTER a real discharge, not at an earlier guard refusal.
      await db.execute(sql`create sequence test_debt_close_attempt`);
      await db.execute(sql`create function test_refuse_terminal_update() returns trigger language plpgsql as $$
        begin
          if not exists (select 1 from activity_log where entity_id = NEW.id::text
            and details->>'landingDebtDisposition' = 'discharged') then
            raise exception 'close did not reach the discharge';
          end if;
          perform nextval('test_debt_close_attempt');
          ${sql.raw(mode === "refuse" ? "return null;" : "raise exception 'injected terminal update failure';")}
        end $$`);
      const trigger = mode === "commit"
        ? "create constraint trigger test_refuse_terminal_update after update on issues deferrable initially deferred"
        : "create trigger test_refuse_terminal_update before update on issues";
      await db.execute(sql`${sql.raw(trigger)}
        for each row when (NEW.id = ${sql.raw(`'${issueId}'::uuid`)} and NEW.status = 'done')
        execute function test_refuse_terminal_update()`);
      return async () => {
        await db.execute(sql`drop trigger test_refuse_terminal_update on issues`);
        await db.execute(sql`drop function test_refuse_terminal_update()`);
        await db.execute(sql`drop sequence test_debt_close_attempt`);
      };
    }

    async function expectAttemptedDischargeRolledBack(issueId: string) {
      expect(await db.execute(sql`select is_called from test_debt_close_attempt`)).toMatchObject([{ is_called: true }]);
      const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
      expect(rows.filter((row) => row.details?.landingDebtDisposition === "discharged")).toEqual([]);
      expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).not.toBe("done");
    }

    it.each(["summary", "operator"] as const)(
      "rolls landing debt back when the %s sweep terminal update throws or refuses",
      async (door) => {
        // The operator sweep constructs a transaction-scoped issue service.
        // Restore this file's shared seam before later routes reuse it.
        const poolAddComment = realAddCommentRef.current!;
        onTestFinished(() => {
          realAddCommentRef.current = poolAddComment;
          mockAddComment.mockImplementation(poolAddComment);
        });
        const { issueId, companyId } = await seedIssue("SWEEPROLLBACK");
        board();
        await flip(issueId);
        if (door === "summary") {
          await db.insert(agents).values({
            id: SUMMARIZER_AGENT_ID, companyId, name: "Summarizer", adapterType: "claude_local", status: "idle",
          });
          await db.update(issues).set({ assigneeAgentId: SUMMARIZER_AGENT_ID, status: "in_progress" })
            .where(eq(issues.id, issueId));
        } else {
          await db.update(issues).set({
            assigneeAgentId: null, assigneeUserId: "local-board",
            description: "Merge-gate: TEA-Core/paperclip#404\n",
          }).where(eq(issues.id, issueId));
          const dependentId = randomUUID();
          await db.insert(issues).values({
            id: dependentId, companyId, title: "Waiting on operator merge",
            status: "blocked", assigneeUserId: "local-board",
          });
          await db.insert(issueRelations).values({
            companyId, issueId, relatedIssueId: dependentId, type: "blocks",
          });
        }
        const sweep = door === "summary"
          ? () => reapStrandedSummaryGenerationIssues(db).then((result) => result.terminalized)
          : () => createMergedOperatorMergeCardSweepService(db, {
            resolvePullRequest: async () => ({
              state: "merged", mergeCommitSha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19",
              mergedAt: "2026-08-29T00:11:06Z",
            }),
          }).sweepMergedOperatorMergeCards().then((result) => result.closed);
        landing();
        for (const mode of ["throw", "refuse"] as const) {
          // The summary settle window reads both issue and audit timestamps.
          const past = new Date(Date.now() - 20 * 60_000);
          await db.update(issues).set({ updatedAt: past }).where(eq(issues.id, issueId));
          await db.update(activityLog).set({ createdAt: past }).where(eq(activityLog.entityId, issueId));
          await db.update(issueComments).set({ createdAt: past }).where(eq(issueComments.issueId, issueId));
          const removeFailure = await rejectTerminalUpdate(issueId, mode);
          try {
            expect(await sweep()).toBe(0);
            await expectAttemptedDischargeRolledBack(issueId);
          } finally {
            await removeFailure();
          }
        }
        expect(await sweep()).toBe(1);
        expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("discharged");
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("done");
        expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
          eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_close_shadow"),
        ))).toEqual([]);
      },
    );

    it.each(["agentId", "runId"] as const)("preserves unassigned issue debt through the agent-delete route (%s linkage)", async (link) => {
      const { companyId, issueId, agentId } = await seedIssue("DELETE");
      board();
      await flip(issueId);
      // Existing pre-marker debt must survive without the newer redundant marker.
      await db.delete(activityLog).where(and(
        eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.repository_landing_debt"),
      ));
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "completed" });
      await db.update(activityLog).set({
        actorType: "agent", actorId: agentId,
        agentId: link === "agentId" ? agentId : null, runId: link === "runId" ? runId : null,
      }).where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.delivery_requirement_reclassified")));
      await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, issueId));
      // Upstream purges only an agent whose termination completed.
      await db.update(agents).set({ lifecycleState: "terminated", status: "terminated" }).where(eq(agents.id, agentId));
      const deleted = await request(app).delete(`/api/agents/${agentId}`);
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
      const closed = await patch(issueId, { status: "done" });
      expect(closed.status, JSON.stringify(closed.body)).toBe(409);
      expect(closed.body.code).toBe("done_transition_missing_delivery");
      const debt = await debtRows(issueId);
      expect(debt).toHaveLength(1);
      expect(debt[0]).toMatchObject({ actorType: "agent", actorId: agentId, agentId: link === "agentId" ? agentId : null, runId: link === "runId" ? runId : null });
      expect(debt[0]?.details?.landingDebtDisposition).toBe("outstanding");
    });

    it("refuses a missing reclassification audit until verified landing discharges its independent marker", async () => {
      const { issueId } = await seedIssue("MISSING");
      board();
      await flip(issueId);
      await db.delete(activityLog).where(and(
        eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.delivery_requirement_reclassified"),
      ));
      const refused = await patch(issueId, { status: "done" });
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.code).toBe("done_transition_missing_delivery");
      landing();
      expect((await patch(issueId, { status: "done" })).status).toBe(200);
      mockGetByName.mockResolvedValue(null);
      expect((await patch(issueId, { status: "todo" })).status).toBe(200);
      expect((await patch(issueId, { status: "done" })).status).toBe(200);
    });

    it.each(["project", "project workspace", "workspace detach", "work product", "description", "comment", "document", "retention"] as const)(
      "retains debt after %s cleanup", async (cleanup) => {
        const { companyId, issueId, projectId, projectWorkspaceId, executionWorkspaceId } = await seedIssue("CLEANUP");
        board();
        await flip(issueId);
        if (cleanup === "description" || cleanup === "comment" || cleanup === "document") {
          const settings = instanceSettingsService(db);
          const { enableExternalObjects } = await settings.getExperimental();
          onTestFinished(async () => { await settings.updateExperimental({ enableExternalObjects }); });
          await settings.updateExperimental({ enableExternalObjects: true });
        }
        let response: request.Response | undefined;
        const mentions = (kind: "description" | "comment" | "document") => db.select().from(externalObjectMentions).where(and(
          eq(externalObjectMentions.sourceIssueId, issueId), eq(externalObjectMentions.sourceKind, kind),
        ));
        const note = "Delivery: https://github.com/TEA-Core/paperclip/pull/404";
        if (cleanup === "workspace detach") {
          await db.update(executionWorkspaces).set({ status: "archived" }).where(eq(executionWorkspaces.id, executionWorkspaceId));
          await detachIssuesFromClosedExecutionWorkspace(db, { companyId, executionWorkspaceId, detachOpenIssues: true });
          expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.executionWorkspaceId).toBeNull();
        }
        if (cleanup === "project") {
          // A linked issue's project FK restricts deletion, and upstream (0369)
          // also refuses while an execution workspace still names the project.
          await db.update(issues).set({ projectId: null }).where(eq(issues.id, issueId));
          response = await request(app).delete(`/api/projects/${projectId}`);
        }
        if (cleanup === "project workspace") response = await request(app).delete(`/api/projects/${projectId}/workspaces/${projectWorkspaceId}`);
        if (cleanup === "work product") {
          const [product] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
          response = await request(app).delete(`/api/work-products/${product!.id}`);
        }
        if (cleanup === "description") {
          expect((await patch(issueId, { description: note })).status).toBe(200);
          await vi.waitFor(async () => expect(await mentions("description")).toHaveLength(1));
          response = await patch(issueId, { description: "" });
        }
        if (cleanup === "comment") {
          const comment = await request(app).post(`/api/issues/${issueId}/comments`).send({ body: note });
          expect(comment.status).toBe(201);
          await vi.waitFor(async () => expect(await mentions("comment")).toHaveLength(1));
          response = await request(app).delete(`/api/issues/${issueId}/comments/${comment.body.id}`);
        }
        if (cleanup === "document") {
          const document = await request(app).put(`/api/issues/${issueId}/documents/cleanup-note`)
            .send({ format: "markdown", body: note });
          expect(document.status, JSON.stringify(document.body)).toBe(201);
          await vi.waitFor(async () => expect(await mentions("document")).toHaveLength(1));
          response = await request(app).delete(`/api/issues/${issueId}/documents/cleanup-note`);
        }
        if (cleanup === "retention") await prunePluginLogs(db, 0);
        else if (cleanup === "project") expect(response?.status, JSON.stringify(response?.body)).toBe(409);
        else if (cleanup !== "workspace detach") expect(response?.status, JSON.stringify(response?.body)).toBe(200);
        if (cleanup === "description" || cleanup === "comment" || cleanup === "document") {
          await vi.waitFor(async () => expect(await mentions(cleanup)).toEqual([]));
        }
        expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
        const closed = await patch(issueId, { status: "done" });
        expect(closed.status, JSON.stringify(closed.body)).toBe(409);
        expect(closed.body.code).toBe("done_transition_missing_delivery");
      },
    );

    it.each(["issue", "company"] as const)("allows %s removal only with the owing issue gone", async (scope) => {
      const { companyId, issueId } = await seedIssue("GONE");
      board();
      await flip(issueId);
      if (scope === "company") {
        // Upstream deletes a company only after its agents' termination completed.
        await db.update(agents).set({ lifecycleState: "terminated", status: "terminated" }).where(eq(agents.companyId, companyId));
        expect((await companyService(db).remove(companyId))?.id).toBe(companyId);
      }
      else {
        const removed = await request(app).delete(`/api/issues/${issueId}`);
        expect(removed.status, JSON.stringify(removed.body)).toBe(200);
      }
      expect(await db.select().from(issues).where(eq(issues.id, issueId))).toEqual([]);
      expect((await patch(issueId, { status: "done" })).status).toBe(404);
    });

    it.each(["recovery", "approval-comment", "escalation"] as const)(
      "%s refuses unpaid debt before board bypass and preserves its pending state",
      async (door) => {
        const fixture = await seedIssue("DOOR");
        const { companyId, issueId, agentId } = fixture;
        board();
        await flip(issueId);
        let close: () => PromiseLike<request.Response>;
        if (door === "recovery") {
          await db.insert(issueRecoveryActions).values({
            companyId, sourceIssueId: issueId, kind: "missing_disposition", status: "active",
            ownerType: "agent", ownerAgentId: agentId, cause: "successful_run_missing_issue_disposition",
            fingerprint: `debt:${issueId}`, evidence: {}, nextAction: "Close after landing.",
          });
          close = () => request(app).post(`/api/issues/${issueId}/recovery-actions/resolve`)
            .send({ outcome: "restored", sourceIssueStatus: "done" });
        } else {
          const stageId = randomUUID();
          const participant = { type: "user" as const, userId: "local-board", agentId: null };
          await db.update(issues).set({
            status: "in_review", assigneeAgentId: null, assigneeUserId: "local-board",
            executionPolicy: { stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [participant] }] },
            executionState: {
              status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "review",
              currentParticipant: participant, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
              returnAssignee: { type: "agent", agentId, userId: null },
            },
          }).where(eq(issues.id, issueId));
          if (door === "approval-comment") {
            close = () => request(app).post(`/api/issues/${issueId}/comments`).send({ body: "kind: review\ndecision: approved\nLooks good." });
          } else {
            const interaction = await issueThreadInteractionService(db).create(
              { id: issueId, companyId },
              {
                kind: "request_confirmation", title: "Review round cap", resolverPolicy: "human_only", addresseeUserId: "local-board",
                continuationPolicy: "wake_assignee", idempotencyKey: `review-escalation:${issueId}:${stageId}:1`,
                payload: { version: 1, prompt: "Approve review?", acceptLabel: "Approve", rejectLabel: "Reject" },
              },
              { userId: "local-board" },
            );
            close = () => request(app).post(`/api/issues/${issueId}/interactions/${interaction.id}/accept`).send({});
          }
        }
        const refused = await close();
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(refused.body.code).toBe("done_transition_missing_delivery");
        expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
        // These doors finalize after the status write. Refuse COMMIT after
        // their discharge, proving that neither change survives independently.
        landing();
        const removeFailure = await rejectTerminalUpdate(issueId, "commit");
        try {
          const failed = await close();
          expect(failed.status, JSON.stringify(failed.body)).toBe(500);
          await expectAttemptedDischargeRolledBack(issueId);
          expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
            eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_close_shadow"),
          ))).toEqual([]);
        } finally {
          await removeFailure();
        }
        const [stored] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(stored?.status).not.toBe("done");
        // The same door succeeds once real repository compare evidence exists.
        landing();
        const accepted = await close();
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(door === "approval-comment" ? 201 : 200);
        expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("discharged");
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("done");
        const shadows = await db.select({ details: activityLog.details }).from(activityLog).where(and(
          eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_close_shadow"),
        ));
        expect(shadows).toHaveLength(1);
        expect(shadows[0]?.details).toMatchObject({
          outcome: "wouldRefuse",
          refusalCode: "done_transition_missing_tier_declaration",
          deliveryRequirement: "record_only",
        });
      },
    );

    describe("native completion review accept", () => {
      async function seedNativeReview(prefix: string, debt: "legacy" | "explicit") {
        const fixture = await seedIssue(prefix);
        const { companyId, issueId } = fixture;
        board();
        await flip(issueId);
        if (debt === "legacy") {
          await db.delete(activityLog).where(and(
            eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.repository_landing_debt"),
          ));
          await db.update(activityLog).set({
            createdAt: new Date("2020-01-01"),
            details: sql`${activityLog.details} - 'landingDebtDisposition'`,
          }).where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.delivery_requirement_reclassified")));
        }
        await db.update(issues).set({ status: "in_review", assigneeAgentId: null, assigneeUserId: "local-board" })
          .where(eq(issues.id, issueId));
        const interaction = await issueThreadInteractionService(db).create(
          { id: issueId, companyId },
          {
            kind: "request_confirmation", title: "Completion review", resolverPolicy: "human_only", addresseeUserId: "local-board",
            continuationPolicy: "wake_assignee", idempotencyKey: `native-review:${issueId}`,
            payload: {
              version: 1, prompt: "Approve completion?", acceptLabel: "Approve", rejectLabel: "Reject",
              target: { type: "custom", key: "native_completion_review", revisionId: "decision-1" },
            },
          },
          { userId: "local-board" },
        );
        const accept = (body: object = {}) =>
          request(app).post(`/api/issues/${issueId}/interactions/${interaction.id}/accept`).send(body);
        const state = async () => ({
          issue: (await db.select().from(issues).where(eq(issues.id, issueId)))[0],
          interaction: (await issueThreadInteractionService(db).getById(interaction.id))?.status,
          debt: (await debtRows(issueId))[0]?.details,
        });
        return { ...fixture, accept, state };
      }

      it("writes a shadow row when native acceptance is invoked on the service, outside the router", async () => {
        const fixture = await seedNativeReview("NATSHADOWSVC", "legacy");
        const [interaction] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.issueId, fixture.issueId));
        const [stored] = await db.select().from(issues).where(eq(issues.id, fixture.issueId));
        await issueThreadInteractionService(db).acceptInteraction(
          stored!,
          interaction!.id,
          { landingDebtCloseNote: "Landed out of band." },
          { userId: "local-board" },
          { landingProofUnavailable: true },
        );
        expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0]?.status).toBe("done");
        expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
          eq(activityLog.entityId, fixture.issueId), eq(activityLog.action, "issue.board_close_shadow"),
        ))).toHaveLength(1);
      });

      it("writes a shadow row when a board actor accepts a native completion review that closes the issue", async () => {
        const { issueId, accept } = await seedNativeReview("NATSHADOW", "legacy");
        const accepted = await accept({ landingDebtCloseNote: "Landed out of band." });
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        const shadows = await db.select({ details: activityLog.details }).from(activityLog).where(and(
          eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_close_shadow"),
        ));
        expect(shadows).toHaveLength(1);
        expect(shadows[0]?.details).toMatchObject({
          outcome: "wouldAccept",
          refusalCode: null,
          deliveryRequirement: "record_only",
        });
      });

      it("observes the locked classification when it changes before native acceptance", async () => {
        const { issueId, accept } = await seedNativeReview("NATSHADOWLOCK", "legacy");
        mockEvaluateDoneTransitionGuard.mockImplementationOnce(async (
          ...args: Parameters<typeof evaluateDoneTransitionGuardType>
        ) => {
          await db.update(issues).set({ deliveryRequirement: "repository_delivery" }).where(eq(issues.id, issueId));
          return realEvaluateGuardRef.current!(...args);
        });
        const accepted = await accept({ landingDebtCloseNote: "Landed out of band." });
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        const shadows = await db.select({ details: activityLog.details }).from(activityLog).where(and(
          eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_close_shadow"),
        ));
        expect(shadows).toHaveLength(1);
        expect(shadows[0]?.details).toMatchObject({
          outcome: "wouldRefuse",
          refusalCode: "done_transition_missing_tier_declaration",
          deliveryRequirement: "repository_delivery",
        });
      });

      it("keeps the native close when locked shadow observation throws", async () => {
        const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        const { issueId, accept } = await seedNativeReview("NATSHADOWTHROW", "legacy");
        beforeTierEvaluation.mockImplementationOnce(() => {
          throw new Error("injected native shadow observation failure");
        });
        const accepted = await accept({ landingDebtCloseNote: "Landed out of band." });
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("done");
        expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
          eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_close_shadow"),
        ))).toEqual([]);
        expect(logged).toHaveBeenCalledWith(
          expect.objectContaining({ issueId }),
          "board close shadow observation failed; close proceeds unchanged",
        );
      });

      it("leaves no shadow row when the native completion close rolls back", async () => {
        const { issueId, accept } = await seedNativeReview("NATSHADROLL", "legacy");
        const removeFailure = await rejectTerminalUpdate(issueId, "commit");
        try {
          const failed = await accept({ landingDebtCloseNote: "Landed out of band." });
          expect(failed.status, JSON.stringify(failed.body)).toBe(500);
          expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
            eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.board_close_shadow"),
          ))).toEqual([]);
        } finally {
          await removeFailure();
        }
        const [stored] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(stored?.status).not.toBe("done");
      });

      it("writes no shadow row when an agent accepts a native completion review", async () => {
        const fixture = await seedNativeReview("NATSHADAGENT", "legacy");
        const runId = await seedRun(fixture.companyId, fixture.agentId, fixture.issueId);
        currentActor = agentActor(fixture.companyId, fixture.agentId, runId);
        const res = await fixture.accept({ landingDebtCloseNote: "Landed out of band." });
        expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
          eq(activityLog.entityId, fixture.issueId), eq(activityLog.action, "issue.board_close_shadow"),
        ))).toEqual([]);
        expect(res.status === 200 && (await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0]?.status === "done").toBe(false);
      });

      it("refuses a legacy-debt accept with neither landing proof nor a documented-close note", async () => {
        const { accept, state } = await seedNativeReview("NATREFUSE", "legacy");
        const refused = await accept();
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(refused.body.code).toBe("done_transition_missing_delivery");
        expect(refused.body.error).toBe(
          "Issue has unpaid landing debt; accept with landing proof or a documented-close note.",
        );
        const after = await state();
        expect(after.issue?.status).toBe("in_review");
        expect(after.interaction).toBe("pending");
        expect(after.debt?.landingCheckOwed).toBe(true);
        expect(after.debt?.landingDebtDisposition).toBeUndefined();

        const followed = await accept({ landingDebtCloseNote: "Landing completed out of band." });
        expect(followed.status, JSON.stringify(followed.body)).toBe(200);
        const closed = await state();
        expect(closed.issue?.status).toBe("done");
        expect(closed.interaction).toBe("accepted");
        expect(closed.debt).toMatchObject({
          landingDebtDisposition: "discharged",
          documentedClose: { note: "Landing completed out of band.", actorUserId: "local-board" },
        });
      });

      it("accepts at the native door with server-verified landing proof and discharges debt atomically", async () => {
        const { accept, state } = await seedNativeReview("NATPROOF", "legacy");
        landing();
        const accepted = await accept();
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        const after = await state();
        expect(after.issue?.status).toBe("done");
        expect(after.interaction).toBe("accepted");
        expect(after.debt?.landingDebtDisposition).toBe("discharged");
        expect(after.debt?.landingProof).toBeDefined();
      });

      it("accepts at the native door with a documented-close note and no landing proof, discharging only legacy debt", async () => {
        const { accept, state } = await seedNativeReview("NATNOTE", "legacy");
        const accepted = await accept({ landingDebtCloseNote: "  Landed out of band via release train 42.  " });
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        const after = await state();
        expect(after.issue?.status).toBe("done");
        expect(after.interaction).toBe("accepted");
        expect(after.debt).toMatchObject({
          landingDebtDisposition: "discharged",
          documentedClose: { note: "Landed out of band via release train 42.", actorUserId: "local-board" },
        });
        expect(after.debt?.landingProof).toBeUndefined();
      });

      it("rejects a blank documented-close note", async () => {
        const { accept, state } = await seedNativeReview("NATBLANK", "legacy");
        expect((await accept({ landingDebtCloseNote: "   " })).status).toBe(400);
        expect((await state()).interaction).toBe("pending");
      });

      it("keeps explicit disposition-bearing debt proof-only: a note does not waive it", async () => {
        const { accept, state } = await seedNativeReview("NATEXPLICIT", "explicit");
        const refused = await accept({ landingDebtCloseNote: "Landed out of band." });
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(refused.body.code).toBe("done_transition_missing_delivery");
        expect(refused.body.error).toBe("Issue has unpaid landing debt; accept with landing proof.");
        const after = await state();
        expect(after.issue?.status).toBe("in_review");
        expect(after.interaction).toBe("pending");
        expect(after.debt?.landingDebtDisposition).toBe("outstanding");
        expect(after.debt?.documentedClose).toBeUndefined();
        landing();
        const followed = await accept();
        expect(followed.status, JSON.stringify(followed.body)).toBe(200);
        const closed = await state();
        expect(closed.issue?.status).toBe("done");
        expect(closed.interaction).toBe("accepted");
        expect(closed.debt?.landingDebtDisposition).toBe("discharged");
        expect(closed.debt?.landingProof).toBeDefined();
      });

      it("leaves debt untouched on a non-closing accept and makes the closing follow-up pay", async () => {
        const { companyId, issueId, accept, state } = await seedNativeReview("NATTWO", "legacy");
        const second = await issueThreadInteractionService(db).create(
          { id: issueId, companyId },
          {
            kind: "request_confirmation", title: "Second completion review", resolverPolicy: "human_only", addresseeUserId: "local-board",
            continuationPolicy: "wake_assignee", idempotencyKey: `native-review-2:${issueId}`,
            payload: {
              version: 1, prompt: "Approve completion?", acceptLabel: "Approve", rejectLabel: "Reject",
              target: { type: "custom", key: "native_completion_review", revisionId: "decision-2" },
            },
          },
          { userId: "local-board" },
        );
        const acceptSecond = (body: object = {}) =>
          request(app).post(`/api/issues/${issueId}/interactions/${second.id}/accept`).send(body);
        // Another reviewer is still pending: this accept does not close, so it owes nothing.
        const first = await accept();
        expect(first.status, JSON.stringify(first.body)).toBe(200);
        const mid = await state();
        expect(mid.issue?.status).toBe("in_review");
        expect(mid.interaction).toBe("accepted");
        expect(mid.debt?.landingDebtDisposition).toBeUndefined();
        expect(mid.debt?.documentedClose).toBeUndefined();
        // The closing accept is the one that pays.
        const refused = await acceptSecond();
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(refused.body.code).toBe("done_transition_missing_delivery");
        expect((await state()).issue?.status).toBe("in_review");
        const closed = await acceptSecond({ landingDebtCloseNote: "Landed out of band." });
        expect(closed.status, JSON.stringify(closed.body)).toBe(200);
        const after = await state();
        expect(after.issue?.status).toBe("done");
        expect(after.debt).toMatchObject({ landingDebtDisposition: "discharged", documentedClose: { actorUserId: "local-board" } });
      });

      it("discharges only the unpaid debt rows, not other activity on the card", async () => {
        const { companyId, issueId, accept } = await seedNativeReview("NATSCOPE", "legacy");
        await db.insert(activityLog).values({
          companyId, actorType: "system", actorId: "test", action: "issue.unrelated_marker",
          entityType: "issue", entityId: issueId, details: { keep: true },
        });
        const accepted = await accept({ landingDebtCloseNote: "Landed out of band." });
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        const touched = (await db.select().from(activityLog).where(eq(activityLog.entityId, issueId)))
          .filter((row) => row.details?.landingDebtDisposition !== undefined || row.details?.documentedClose !== undefined);
        expect(touched.map((row) => row.action)).toEqual(["issue.delivery_requirement_reclassified"]);
        const [marker] = await db.select().from(activityLog).where(and(
          eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.unrelated_marker"),
        ));
        expect(marker?.details).toEqual({ keep: true });
      });

      it("refuses to discharge when the done write does not leave the card done", async () => {
        const { issueId, accept, state } = await seedNativeReview("NATNOTDONE", "legacy");
        await db.execute(sql`create function test_unfinish_done() returns trigger language plpgsql as $$
          begin NEW.status := 'in_review'; return NEW; end $$`);
        await db.execute(sql`${sql.raw(`create trigger test_unfinish_done before update on issues
          for each row when (NEW.id = '${issueId}'::uuid and NEW.status = 'done')
          execute function test_unfinish_done()`)}`);
        try {
          const refused = await accept({ landingDebtCloseNote: "Landed out of band." });
          expect(refused.status, JSON.stringify(refused.body)).toBe(409);
          expect(refused.body.error).toBe("Issue did not close; landing debt left unpaid.");
          const after = await state();
          expect(after.issue?.status).toBe("in_review");
          expect(after.interaction).toBe("pending");
          expect(after.debt?.landingDebtDisposition).toBeUndefined();
        } finally {
          await db.execute(sql`drop trigger test_unfinish_done on issues`);
          await db.execute(sql`drop function test_unfinish_done()`);
        }
      });

      it.each(["proof", "note"] as const)(
        "rolls the %s acceptance and discharge back together when the commit fails",
        async (basis) => {
          const { issueId, accept, state } = await seedNativeReview(`NATROLL${basis.toUpperCase()}`, "legacy");
          const body = basis === "note" ? { landingDebtCloseNote: "Landed out of band." } : {};
          if (basis === "proof") landing();
          const removeFailure = await rejectTerminalUpdate(issueId, "commit");
          try {
            expect((await accept(body)).status).toBe(500);
            expect(await db.execute(sql`select is_called from test_debt_close_attempt`)).toMatchObject([{ is_called: true }]);
            const after = await state();
            expect(after.issue?.status).toBe("in_review");
            expect(after.interaction).toBe("pending");
            expect(after.debt?.landingDebtDisposition).toBeUndefined();
          } finally {
            await removeFailure();
          }
          expect((await accept(body)).status).toBe(200);
          expect((await state()).debt?.landingDebtDisposition).toBe("discharged");
        },
      );
    });

    it.each(["flip-first", "close-first"] as const)("serializes %s on the issue row", async (order) => {
      const { issueId } = await seedIssue("RACE");
      board();
      landing();
      // This package targets pre-ES2024 Promise typings.
      let entered!: () => void;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { entered = resolve; });
      const released = new Promise<void>((resolve) => { release = resolve; });
      mockAddComment.mockImplementationOnce(async (...args: unknown[]) => {
        entered();
        await released;
        return realAddCommentRef.current!(...args);
      });
      const flipBody = { deliveryRequirement: "record_only" };
      const closeBody = { status: "done", comment: "Close with verified landing." };
      const first = patch(issueId, order === "flip-first" ? flipBody : closeBody).then((response) => response);
      await held;
      const second = patch(issueId, order === "flip-first" ? closeBody : flipBody).then((response) => response);
      try {
        await vi.waitFor(async () => {
          const waiting = await db.execute(sql`select 1 from pg_stat_activity
            where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`);
          expect(waiting.length).toBeGreaterThan(0);
        });
      } finally { release(); }
      const [a, b] = await Promise.all([first, second]);
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      expect(b.status, JSON.stringify(b.body)).toBe(order === "flip-first" ? 409 : 200);
      const [stored] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(stored?.status).toBe(order === "flip-first" ? "todo" : "done");
      expect((await debtRows(issueId))[0]?.details?.landingCheckOwed).toBe(order === "flip-first");
    });

    it("retains old unpaid debt across reopen and status-version changes, including backstop discovery", async () => {
      const { issueId } = await seedIssue("REOPEN");
      board();
      await flip(issueId);
      await db.update(activityLog).set({
        createdAt: new Date("2020-01-01"),
        details: sql`${activityLog.details} || '{"closeStatusVersion":1}'::jsonb`,
      })
        .where(eq(activityLog.entityId, issueId));
      // Legacy done state with unpaid debt is fixture data, not a lawful close.
      await db.update(issues).set({ status: "done", statusVersion: 41 }).where(eq(issues.id, issueId));
      const now = new Date();
      const rows = await buildDiscoveryQuery(db, new Date(now.getTime() - 86_400_000), now);
      expect(selectLandingCandidates(rows, now, now).map((row) => row.issue.id)).toContain(issueId);
      expect((await patch(issueId, { status: "todo" })).status).toBe(200);
      expect((await patch(issueId, { status: "done" })).status).toBe(409);
      expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
    });

    it("does not settle legacy debt through a repeated done PATCH", async () => {
      const { issueId, companyId } = await seedIssue("LEGACYREPEAT");
      board();
      // Pre-marker legacy state: done without a recorded verified close.
      await db.update(issues).set({ status: "done", deliveryRequirement: "record_only" })
        .where(eq(issues.id, issueId));
      await db.insert(activityLog).values({
        companyId, actorType: "user", actorId: "cloud-user-1",
        action: "issue.delivery_requirement_reclassified", entityType: "issue", entityId: issueId,
        details: { landingCheckOwed: true }, createdAt: new Date("2020-01-01"),
      });
      const repeated = await patch(issueId, { status: "done" });
      expect(repeated.status).toBe(409);
      expect(repeated.body.code).toBe("done_transition_already_done");
      const now = new Date();
      const candidates = selectLandingCandidates(await buildDiscoveryQuery(db, new Date(0), now), new Date(0), now);
      expect((await patch(issueId, { status: "todo" })).status).toBe(200);
      const close = await patch(issueId, { status: "done" });
      expect(close.status, JSON.stringify(close.body)).toBe(409);
      expect(close.body.code).toBe("done_transition_missing_delivery");
      expect(candidates.map((row) => row.issue.id)).toContain(issueId);
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("todo");
    });

    it("keeps a legacy flip-back settled after verified landing, backstop discovery, and reopen/reclose", async () => {
      const { issueId } = await seedIssue("LEGACY");
      board();
      await flip(issueId);
      // Pre-deploy debt has no disposition. Flip back before a real verified close.
      await db.update(activityLog).set({
        createdAt: new Date("2020-01-01"),
        details: sql`${activityLog.details} - 'landingDebtDisposition'`,
      }).where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.delivery_requirement_reclassified")));
      expect((await patch(issueId, { deliveryRequirement: "repository_delivery" })).status).toBe(200);
      landing();
      expect((await patch(issueId, { status: "done" })).status).toBe(200);
      expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("discharged");
      // Preserve a settled historical row in its pre-deploy shape.
      await db.update(activityLog).set({ details: sql`${activityLog.details} - 'landingDebtDisposition'` })
        .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.delivery_requirement_reclassified")));
      expect((await patch(issueId, { deliveryRequirement: "record_only" })).status).toBe(200);
      const now = new Date();
      const rows = await buildDiscoveryQuery(db, new Date(now.getTime() - 86_400_000), now);
      expect(selectLandingCandidates(rows, now, now).map((row) => row.issue.id)).not.toContain(issueId);
      expect((await patch(issueId, { status: "todo" })).status).toBe(200);
      mockGetByName.mockResolvedValue(null);
      expect((await patch(issueId, { status: "done" })).status).toBe(200);
      expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBeUndefined();
      const afterClose = new Date();
      const afterRows = await buildDiscoveryQuery(db, new Date(0), afterClose);
      expect(selectLandingCandidates(afterRows, new Date(0), afterClose).map((row) => row.issue.id)).not.toContain(issueId);
    });

    it.each(["repoUrl", "baseRef"] as const)("refuses debt discharge when the bound workspace %s changes during the probe", async (field) => {
      const { issueId, executionWorkspaceId } = await seedIssue("BINDING");
      board();
      await flip(issueId);
      landing();
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          await db.update(executionWorkspaces).set({
            [field]: field === "repoUrl" ? "https://github.com/TEA-Core/other" : "other-base",
          }).where(eq(executionWorkspaces.id, executionWorkspaceId));
        }
        return new Response(JSON.stringify(url.includes("/compare/") ? { ahead_by: 0 } : []), { status: 200 });
      });
      expect((await patch(issueId, { status: "done" })).status).toBe(409);
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("todo");
      expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
    });

    it.each([false, true])("requires merged-PR evidence for the current branch head (matches=%s)", async (matches) => {
      const { issueId, defaultRef } = await seedIssue("HEAD");
      board();
      await flip(issueId);
      landing(2);
      mockGhFetch.mockImplementation(async (url: string) => new Response(JSON.stringify(
        url.includes("/compare/") ? { ahead_by: 2 } :
          url.includes("state=closed") ? [{
            merged: true, number: 404, base: { ref: defaultRef },
            head: { sha: matches ? "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" : "1".repeat(40) },
          }] : [],
      ), { status: 200 }));
      expect((await patch(issueId, { status: "done" })).status).toBe(matches ? 200 : 409);
      expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe(matches ? "discharged" : "outstanding");
    });

    it("does not substitute a project default for an unmeasured null execution base", async () => {
      const { issueId, executionWorkspaceId, projectWorkspaceId, projectId, repoUrl, defaultRef } = await seedIssue("NULLBASE");
      await db.update(issues).set({ projectId, projectWorkspaceId }).where(eq(issues.id, issueId));
      await db.update(projectWorkspaces).set({ repoUrl, defaultRef }).where(eq(projectWorkspaces.id, projectWorkspaceId));
      await db.update(executionWorkspaces).set({ baseRef: null }).where(eq(executionWorkspaces.id, executionWorkspaceId));
      board();
      await flip(issueId);
      landing();
      const refused = await patch(issueId, { status: "done" });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe("done_transition_missing_delivery");
      expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
      await db.update(executionWorkspaces).set({ baseRef: defaultRef }).where(eq(executionWorkspaces.id, executionWorkspaceId));
      expect((await patch(issueId, { status: "done" })).status).toBe(200);
      expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("discharged");
    });

    it("does not certify a later head using an earlier moving-branch compare", async () => {
      const { issueId } = await seedIssue("PINNED");
      const head = "b".repeat(40);
      board();
      await flip(issueId);
      landing();
      const fetch = vi.spyOn(githubFetch, "ghFetch").mockImplementation(async (url) => new Response(JSON.stringify(
        url.includes("/commits/") ? { sha: head } :
          url.includes("/compare/") ? { ahead_by: url.endsWith(`...${head}`) ? 1 : 0 } : [],
      ), { status: 200 }));
      try {
        const response = await patch(issueId, { status: "done" });
        expect(response.status).toBe(409);
        expect(response.body.code).toBe("done_transition_missing_delivery");
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("todo");
        expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
      } finally {
        fetch.mockRestore();
      }
    });

    it.each(
      (["ahead-zero", "merged-pr"] as const).flatMap((mode) =>
        (["unchanged", "moved", "unavailable", "expired"] as const).map((change) => [mode, change] as const)),
    )("rechecks the verified remote delivery head at close (%s, %s)", async (mode, change) => {
      const { issueId, branchName, defaultRef, repoUrl } = await seedIssue("HEADRACE");
      const head = "a".repeat(40);
      let measured = false;
      let lockedLookups = 0;
      board();
      await flip(issueId);
      landing();
      const deadline = new AbortController();
      const timeout = change === "expired" ? vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal) : null;
      const fetch = vi.spyOn(githubFetch, "ghFetch").mockImplementation(async (url) => {
        if (url.includes("/commits/")) {
          if (measured) lockedLookups++;
          if (measured && change === "unavailable") throw new Error("head lookup unavailable");
          // A response completing at expiry must not leave an accepted head behind.
          if (measured && change === "expired") deadline.abort(new Error("head deadline expired"));
          return new Response(JSON.stringify({ sha: measured && change === "moved" ? "b".repeat(40) : head }), { status: 200 });
        }
        return new Response(JSON.stringify(
          url.includes("/compare/") ? { ahead_by: mode === "ahead-zero" ? 0 : 1 } :
            url.includes("state=closed") ? [{ merged: true, number: 404, base: { ref: defaultRef }, head: { sha: head } }] : [],
        ), { status: 200 });
      });
      mockEvaluateDoneTransitionGuard.mockImplementation(async (...args) => {
        const result = await realEvaluateGuardRef.current!(...args);
        measured = result.landingVerified === true;
        return result;
      });
      try {
        const response = await patch(issueId, { status: "done" });
        const accepted = change === "unchanged";
        expect(response.status, JSON.stringify(response.body)).toBe(accepted ? 200 : 409);
        expect(lockedLookups).toBeGreaterThan(0);
        const [stored] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(stored?.status).toBe(accepted ? "done" : "todo");
        const debt = (await debtRows(issueId))[0]?.details;
        expect(debt?.landingDebtDisposition).toBe(accepted ? "discharged" : "outstanding");
        if (accepted) expect(debt?.landingProof).toEqual({
          head, source: "remote", repoUrl, baseRef: defaultRef, branch: branchName,
        });
        else expect(response.body.code).toBe("done_transition_missing_delivery");
      } finally {
        fetch.mockRestore();
        timeout?.mockRestore();
      }
    });

    it("refuses close when the shared deadline expires during App credential resolution", async () => {
      const { issueId } = await seedIssue("AUTHDEADLINE");
      board();
      await flip(issueId);
      landing();
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      let measured = false;
      let reached = false;
      let rejectPending: ((reason: Error) => void) | undefined;
      let response: { status: number; body: { code?: string } } | undefined;
      mockEvaluateDoneTransitionGuard.mockImplementation(async (...args) => {
        const result = await realEvaluateGuardRef.current!(...args);
        measured = result.landingVerified === true;
        return result;
      });
      mockGetByName.mockImplementation(async (_company, name) =>
        name === "GITHUB_APP_PRIVATE_KEY" ? (measured ? { id: "app-key" } : null) : { id: "pat" });
      mockResolveSecretValue.mockImplementation(async (_company, id) => id === "app-key" ? pem : "test-token");
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (!String(url).endsWith("/app/installations")) throw new Error(`Unexpected App request: ${url}`);
        reached = true;
        return new Promise<Response>((_resolve, reject) => {
          rejectPending = reject;
          if (init?.signal?.aborted) reject(init.signal.reason);
          else init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      });
      const closing = patch(issueId, { status: "done" }).then((value) => { response = value; });
      try {
        await vi.waitFor(() => expect(reached).toBe(true));
        deadline.abort(new Error("close deadline expired"));
        await vi.waitFor(() => expect(response?.status).toBe(409));
        expect(response?.body.code).toBe("done_transition_missing_delivery");
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("todo");
        expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
      } finally {
        rejectPending?.(new Error("test cleanup"));
        await closing;
        fetch.mockRestore();
        timeout.mockRestore();
      }
    });

    it.each(["search", "detail", "compare"] as const)("refuses close when the carrier deadline expires during %s", async (stage) => {
      const { issueId, identifier, executionWorkspaceId, defaultRef } = await seedIssue("CARRIERDEADLINE");
      await db.update(executionWorkspaces).set({ branchName: "shared-carrier" })
        .where(eq(executionWorkspaces.id, executionWorkspaceId));
      board();
      await flip(issueId);
      landing(1);
      const carrierHead = "c".repeat(40);
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      let reached = false;
      let rejectPending: ((reason: Error) => void) | undefined;
      let response: { status: number; body: { code?: string } } | undefined;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        const search = url.includes("/search/issues");
        const detail = url.endsWith("/pulls/404");
        const compare = url.includes(`/compare/${carrierHead}...`);
        if ((stage === "search" && search) || (stage === "detail" && detail) || (stage === "compare" && compare)) {
          reached = true;
          return new Promise<Response>((_resolve, reject) => {
            rejectPending = reject;
            if (init?.signal?.aborted) reject(init.signal.reason);
            else init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          });
        }
        return new Response(JSON.stringify(
          search ? { total_count: 1, items: [{ number: 404, title: `Deliver ${identifier}` }] } :
            detail ? { merged: true, base: { ref: defaultRef }, head: { sha: carrierHead } } :
              /\/repos\/[^/]+\/[^/]+$/.test(url) ? { default_branch: defaultRef.replace(/^origin\//, "") } :
                url.includes("/compare/") ? { ahead_by: compare ? 0 : 1 } : [],
        ), { status: 200 });
      });
      const closing = patch(issueId, { status: "done" }).then((value) => { response = value; });
      try {
        await vi.waitFor(() => expect(reached).toBe(true));
        deadline.abort(new Error("carrier deadline expired"));
        await vi.waitFor(() => expect(response?.status).toBe(409));
        expect(response?.body.code).toBe("done_transition_missing_delivery");
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("todo");
        expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
      } finally {
        rejectPending?.(new Error("test cleanup"));
        await closing;
        timeout.mockRestore();
      }
    });

    it.each(["unchanged", "moved", "unavailable", "detached-before", "detached-after", "detached-matching"] as const)("rechecks the verified local carrier head at close (%s)", async (change) => {
      const { issueId, identifier, executionWorkspaceId, repoUrl } = await seedIssue("LOCALRACE");
      const cwd = mkdtempSync(join(tmpdir(), "landing-head-race-"));
      const git = (...args: string[]) => execFileSync("git", args, {
        cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      }).trim();
      try {
        git("init", "-q", "--initial-branch=main");
        git("config", "user.email", "test@example.invalid");
        git("config", "user.name", "Landing test");
        git("commit", "--allow-empty", "-qm", "base");
        git("checkout", "-qb", "shared-carrier");
        git("commit", "--allow-empty", "-qm", `Implement ${identifier}`);
        const head = git("rev-parse", "HEAD");
        const advanceBranchBehindDetachedHead = () => {
          git("commit", "--allow-empty", "-qm", `Undelivered later work for ${identifier}`);
          git("checkout", "--detach", head);
        };
        if (change === "detached-before") advanceBranchBehindDetachedHead();
        if (change === "detached-matching") git("checkout", "--detach", head);
        await db.update(executionWorkspaces).set({
          cwd, providerRef: cwd, branchName: "shared-carrier", baseRef: "main",
        }).where(eq(executionWorkspaces.id, executionWorkspaceId));
        board();
        await flip(issueId);
        landing(1);
        mockGhFetch.mockImplementation(async (url: string) => new Response(JSON.stringify(
          url.includes("/compare/") ? { ahead_by: url.endsWith(`...${head}`) ? 0 : 1 } :
            url.includes("/search/issues") ? { total_count: 1, items: [{ number: 404, title: `Deliver ${identifier}` }] } :
              url.endsWith("/pulls/404") ? { merged: true, base: { ref: "main" }, head: { sha: head } } :
                /\/repos\/[^/]+\/[^/]+$/.test(url) ? { default_branch: "main" } : [],
        ), { status: 200 }));
        mockEvaluateDoneTransitionGuard.mockImplementation(async (...args) => {
          const result = await realEvaluateGuardRef.current!(...args);
          if (result.landingVerified && change === "moved") git("commit", "--allow-empty", "-qm", "Undelivered later work");
          if (result.landingVerified && change === "detached-after") advanceBranchBehindDetachedHead();
          if (result.landingVerified && change === "unavailable") rmSync(cwd, { recursive: true, force: true });
          return result;
        });
        const response = await patch(issueId, { status: "done" });
        const accepted = change === "unchanged" || change === "detached-matching";
        expect(response.status, JSON.stringify(response.body)).toBe(accepted ? 200 : 409);
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe(accepted ? "done" : "todo");
        const debt = (await debtRows(issueId))[0]?.details;
        expect(debt?.landingDebtDisposition).toBe(accepted ? "discharged" : "outstanding");
        if (accepted) expect(debt?.landingProof).toEqual({
          head, source: "worktree", repoUrl, baseRef: "main", branch: "shared-carrier",
        });
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    it.each(
      (["shared", "absent", "own"] as const).flatMap((path) =>
        ([401, 403, 500, 502, "network", "non-Error", "malformed JSON", "missing SHA"] as const)
          .map((failure) => [path, failure] as const)),
    )("refuses %s carrier-head lookup failure (%s) without closing or discharging debt", async (path, failure) => {
      const { issueId, identifier, branchName, executionWorkspaceId } = await seedIssue("LOOKUP");
      const cwd = mkdtempSync(join(tmpdir(), "landing-head-failure-"));
      const git = (...args: string[]) => execFileSync("git", args, {
        cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      }).trim();
      const branch = path === "shared" ? "shared-carrier" : branchName;
      const runGit = hardenedGit.runHardenedGit;
      const localHead = vi.spyOn(hardenedGit, "runHardenedGit").mockImplementation((args, options) => {
        // Attribution still uses real Git. A later local-head failure forces the
        // remote fallback at both carrier call sites, including the compare-404 catch.
        if (args[1] === cwd && args[2] === "show-ref" && args[5] === `refs/heads/${branch}`) {
          return Promise.reject(new Error("local head unavailable"));
        }
        return runGit(args, options);
      });
      const remote = vi.spyOn(githubFetch, "ghFetch");
      try {
        git("init", "-q", "--initial-branch=main");
        git("config", "user.email", "test@example.invalid");
        git("config", "user.name", "Landing test");
        git("commit", "--allow-empty", "-qm", "base");
        git("checkout", "-qb", branch);
        git("commit", "--allow-empty", "-qm", `Implement ${identifier}`);
        await db.update(executionWorkspaces).set({
          cwd, providerRef: cwd, branchName: branch, baseRef: "main",
        }).where(eq(executionWorkspaces.id, executionWorkspaceId));
        board();
        await flip(issueId);
        landing(1);
        let headLookups = 0;
        remote.mockImplementation((url: string) => {
          if (url.endsWith(`/commits/${encodeURIComponent(branch)}`)) {
            headLookups++;
            if (failure === "network") return Promise.reject(new Error("network unavailable"));
            if (failure === "non-Error") throw "non-Error transport failure";
            return Promise.resolve(new Response(
              failure === "malformed JSON" ? "not JSON" : "{}",
              { status: typeof failure === "number" ? failure : 200 },
            ));
          }
          return Promise.resolve(new Response(JSON.stringify(url.includes("/compare/") ? { ahead_by: 1 } : []), {
            status: path === "absent" && (url.includes("/compare/") || url.includes("/git/ref/heads/")) ? 404 : 200,
          }));
        });
        const refused = await patch(issueId, { status: "done" });
        // A wrong mock URL must not silently turn every variant into missing-SHA coverage.
        expect(headLookups).toBeGreaterThan(0);
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(refused.body.code).toBe("done_transition_missing_delivery");
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("todo");
        expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
      } finally {
        localHead.mockRestore();
        remote.mockRestore();
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    it.each([false, true])("checks attributable shared-branch work against carrier contents (landed=%s)", async (landed) => {
      const { issueId, identifier, executionWorkspaceId } = await seedIssue("CARRIER");
      const cwd = mkdtempSync(join(tmpdir(), "landing-debt-carrier-"));
      const git = (...args: string[]) => execFileSync("git", args, {
        cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      }).trim();
      try {
        git("init", "-q", "--initial-branch=main");
        git("config", "user.email", "test@example.invalid");
        git("config", "user.name", "Landing test");
        writeFileSync(join(cwd, "delivery.txt"), "base\n");
        git("add", "delivery.txt");
        git("commit", "-qm", "base");
        const base = git("rev-parse", "HEAD");
        git("checkout", "-qb", "shared-carrier");
        writeFileSync(join(cwd, "delivery.txt"), "delivered content\n");
        git("commit", "-qam", `Implement ${identifier}`);
        const head = git("rev-parse", "HEAD");
        await db.update(executionWorkspaces).set({
          cwd, providerRef: cwd, branchName: "shared-carrier", baseRef: "main",
        }).where(eq(executionWorkspaces.id, executionWorkspaceId));
        board();
        await flip(issueId);
        landing(1);
        mockGhFetch.mockImplementation(async (url: string) => new Response(JSON.stringify(
          url.includes("/compare/") ? { ahead_by: url.endsWith(`...${head}`) && landed ? 0 : 1 } :
            url.includes("/search/issues") ? { total_count: 1, items: [{ number: 404, title: `Deliver ${identifier}` }] } :
              url.endsWith("/pulls/404") ? { merged: true, base: { ref: "main" }, head: { sha: landed ? head : base } } :
                /\/repos\/[^/]+\/[^/]+$/.test(url) ? { default_branch: "main" } : [],
        ), { status: 200 }));
        expect((await patch(issueId, { status: "done" })).status).toBe(landed ? 200 : 409);
        expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe(landed ? "discharged" : "outstanding");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    // SUP-25804 (release assurance M5): the mention reader excludes
    // plugin-created PR mentions in SQL (`createdByPluginId is null`), and no
    // committed test exercised that filter. These two run the real guard over
    // the real mention rows: a plugin-created mention must not count as a
    // board link even when its source comment is board-authored.
    async function seedBoardMentionedPr(
      companyId: string,
      issueId: string,
      options: { pluginCreated: boolean },
    ): Promise<void> {
      // The seed's own #404 work product would link the PR on its own.
      await db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, issueId));
      const commentId = randomUUID();
      await db.insert(issueComments).values({
        id: commentId,
        companyId,
        issueId,
        authorUserId: "board-user-1",
        authorType: "user",
        body: "Delivery landed: https://github.com/TEA-Core/paperclip/pull/404",
      });
      const [object] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "github",
          objectType: "pull_request",
          externalId: "TEA-Core/paperclip#pull/404",
          sanitizedCanonicalUrl: "https://github.com/TEA-Core/paperclip/pull/404",
          canonicalIdentityHash: "gh-pr-TEA-Core/paperclip/404",
          displayKey: "TEA-Core/paperclip#pull/404",
          displayTitle: "PR #404",
          data: {},
        })
        .returning();
      const pluginId = options.pluginCreated
        ? (await db
            .insert(plugins)
            .values({
              pluginKey: `mention-source-${commentId}`,
              packageName: `mention-source-${commentId}`,
              version: "0.1.0",
              manifestJson: {
                id: `mention-source-${commentId}`,
                apiVersion: 1,
                version: "0.1.0",
                displayName: "Mention source fixture",
                description: "Fixture",
                author: "Tests",
                categories: [],
                capabilities: [],
                entrypoints: { worker: "worker.js" },
              },
              status: "installed",
            })
            .returning({ id: plugins.id }))[0]!.id
        : null;
      await db.insert(externalObjectMentions).values({
        companyId,
        sourceIssueId: issueId,
        sourceKind: "comment",
        sourceRecordId: commentId,
        matchedTextRedacted: "https://github.com/TEA-Core/paperclip/pull/404",
        sanitizedDisplayUrl: "https://github.com/TEA-Core/paperclip/pull/404",
        canonicalIdentityHash: "gh-pr-TEA-Core/paperclip/404",
        canonicalIdentity: { url: "https://github.com/TEA-Core/paperclip/pull/404" },
        objectId: object!.id,
        providerKey: "github",
        detectorKey: "github_pr",
        objectType: "pull_request",
        ...(pluginId ? { createdByPluginId: pluginId } : {}),
      });
    }

    it.each([
      ["refuses a plugin-created PR mention whose source comment the board wrote", true, 409, "outstanding"],
      ["counts a board comment's PR mention when no plugin created it", false, 200, "discharged"],
    ])("SUP-25804 mention provenance: %s", async (_label, pluginCreated, expectedStatus, expectedDisposition) => {
      const { issueId, companyId, identifier, executionWorkspaceId } = await seedIssue("MENTION");
      await seedBoardMentionedPr(companyId, issueId, { pluginCreated });
      const cwd = mkdtempSync(join(tmpdir(), "landing-debt-mention-"));
      const git = (...args: string[]) => execFileSync("git", args, {
        cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      }).trim();
      try {
        git("init", "-q", "--initial-branch=main");
        git("config", "user.email", "test@example.invalid");
        git("config", "user.name", "Landing test");
        writeFileSync(join(cwd, "delivery.txt"), "base\n");
        git("add", "delivery.txt");
        git("commit", "-qm", "base");
        git("rev-parse", "HEAD");
        git("checkout", "-qb", "shared-carrier");
        writeFileSync(join(cwd, "delivery.txt"), "delivered content\n");
        git("commit", "-qam", `Implement ${identifier}`);
        const head = git("rev-parse", "HEAD");
        await db.update(executionWorkspaces).set({
          cwd, providerRef: cwd, branchName: "shared-carrier", baseRef: "main",
        }).where(eq(executionWorkspaces.id, executionWorkspaceId));
        board();
        await flip(issueId);
        landing(1);
        mockGhFetch.mockImplementation(async (url: string) => new Response(JSON.stringify(
          url.includes("/compare/") ? { ahead_by: url.endsWith(`...${head}`) ? 0 : 1 } :
            url.includes("/search/issues") ? { total_count: 1, items: [{ number: 404, title: `Deliver ${identifier}` }] } :
              url.endsWith("/pulls/404") ? { merged: true, base: { ref: "main" }, head: { sha: head } } :
                /\/repos\/[^/]+\/[^/]+$/.test(url) ? { default_branch: "main" } : [],
        ), { status: 200 }));
        const response = await patch(issueId, { status: "done" });
        expect(response.status, JSON.stringify(response.body)).toBe(expectedStatus);
        expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe(expectedDisposition);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 60_000);

    it("keeps a fresh post-deploy flip on an open card owed even after a delayed older-close audit", async () => {
      const { issueId, companyId } = await seedIssue("FRESH");
      board();
      expect((await patch(issueId, { deliveryRequirement: "repository_delivery" })).status).toBe(200);
      await flip(issueId);
      // A real status transition qualifies for the legacy cutoff, but cannot settle explicit debt.
      await db.insert(activityLog).values({
        companyId, actorType: "user", actorId: "local-board", action: "issue.updated", entityType: "issue",
        entityId: issueId, details: { status: "done", _previous: { status: "todo" } }, createdAt: new Date(Date.now() + 1_000),
      });
      mockGetByName.mockResolvedValue(null);
      const refused = await patch(issueId, { status: "done" });
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.code).toBe("done_transition_missing_delivery");
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("todo");
      expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
      landing();
      const accepted = await patch(issueId, { status: "done" });
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      expect((await debtRows(issueId))[0]?.details).toMatchObject({
        landingDebtDisposition: "discharged",
        landingProof: {
          head: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19",
          source: "remote",
        },
      });
    });

    it("names the exit when landing cannot be verified", async () => {
      const { issueId } = await seedIssue("EXIT");
      board();
      await flip(issueId);
      mockGetByName.mockResolvedValue(null);
      const refused = await patch(issueId, { status: "done" });
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(JSON.stringify(refused.body)).toMatch(/probe-able repository[\s\S]*cancel/);
    });

    it("rolls debt discharge back with a failed close and discharges only on verified commit", async () => {
      const { issueId } = await seedIssue("ATOMIC");
      board();
      await flip(issueId);
      landing();
      // Refuse at COMMIT, after the discharge UPDATE actually ran.
      await db.execute(sql`create function test_reject_debt_close() returns trigger language plpgsql as $$
        begin
          if exists (select 1 from activity_log where entity_id = NEW.id::text
            and action = 'issue.delivery_requirement_reclassified'
            and details->>'landingDebtDisposition' = 'discharged') then
            raise exception 'injected post-discharge rollback';
          end if;
          return NEW;
        end $$`);
      await db.execute(sql`create constraint trigger test_reject_debt_close after update on issues
        deferrable initially deferred for each row when (NEW.status = 'done')
        execute function test_reject_debt_close()`);
      try {
        const failed = await patch(issueId, { status: "done" });
        expect(failed.status, JSON.stringify(failed.body)).toBe(500);
        expect((await debtRows(issueId))[0]?.details?.landingDebtDisposition).toBe("outstanding");
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe("todo");
      } finally {
        await db.execute(sql`drop trigger test_reject_debt_close on issues`);
        await db.execute(sql`drop function test_reject_debt_close()`);
      }
      expect((await patch(issueId, { status: "done" })).status).toBe(200);
      expect((await debtRows(issueId))[0]?.details).toMatchObject({
        landingCheckOwed: true, landingDebtDisposition: "discharged", closeStatusVersion: 1,
      });
      expect((await patch(issueId, { status: "todo" })).status).toBe(200);
      expect((await patch(issueId, { deliveryRequirement: "repository_delivery" })).status).toBe(200);
      await flip(issueId);
      mockGetByName.mockResolvedValue(null);
      expect((await patch(issueId, { status: "done" })).status).toBe(409);
      expect((await debtRows(issueId)).filter((row) => row.details?.landingDebtDisposition === "outstanding")).toHaveLength(1);
    });

    it("preserves genuine record-only board close and its audited tier bypass", async () => {
      const { issueId } = await seedIssue("RECORD");
      await db.update(issues).set({ deliveryRequirement: "record_only" }).where(eq(issues.id, issueId));
      board();
      expect((await patch(issueId, { status: "done" })).status).toBe(200);
      expect(await debtRows(issueId)).toEqual([]);
      await vi.waitFor(async () => {
        const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
        expect(rows.some((row) => row.details?.skipReason === "board_actor_bypass")).toBe(true);
        expect(rows.some((row) => row.details?.skipReason === "record_only_delivery_skipped")).toBe(true);
      });
    });
    it("refuses a board close after a separate record-only reclassification", async () => {
      const { issueId } = await seedIssue("DEBT");
      currentActor = { type: "board", userId: "local-board", isInstanceAdmin: true, source: "local_implicit" } as Express.Request["actor"];
      const flip = await request(app).patch(`/api/issues/${issueId}`).send({ deliveryRequirement: "record_only" });
      expect(flip.status, JSON.stringify(flip.body)).toBe(200);
      const close = await request(app).patch(`/api/issues/${issueId}`).send({ status: "done" });
      expect(close.status, JSON.stringify(close.body)).toBe(409);
      expect(close.body.code).toBe("done_transition_missing_delivery");
      const [stored] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(stored?.status).toBe("todo");
      const audit = await db.select().from(activityLog).where(and(
        eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.delivery_requirement_reclassified"),
      ));
      expect(audit[0]?.details).toMatchObject({ landingCheckOwed: true });
      expect(audit[0]?.details?.landingDebtDisposition).not.toBe("discharged");
    });
  });

  describe("same-request review auto-skip is a satisfied ladder (SUP-22800/SUP-23202)", () => {
    const RECORD_ONLY_EVIDENCE =
      "record-only probe `curl -fsS https://ops.example.com/api/sweep/healthz` target https://ops.example.com observed 2026-11-04T09:15:00Z result: pass exit 0 the sweep consumption point served 42 fresh records";

    async function seedReopenedSelfReviewCard(prefix: string) {
      const seeded = await seedIssue(prefix);
      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          type: "review",
          participants: [{ type: "agent", agentId: seeded.agentId }],
        }],
      });
      if (!policy || policy.stages.length !== 1) {
        throw new Error("expected a one-stage self-review policy");
      }
      await db.update(issues).set({
        status: "in_progress",
        deliveryRequirement: "record_only",
        executionPolicy: policy as unknown as Record<string, unknown>,
        executionState: null,
      }).where(eq(issues.id, seeded.issueId));
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: seeded.companyId,
        agentId: seeded.agentId,
        status: "running",
        startedAt: new Date("2026-11-04T09:00:00Z"),
        contextSnapshot: { issueId: seeded.issueId },
      });
      return { ...seeded, runId, stageId: policy.stages[0]!.id };
    }

    it("accepts an agent done PATCH that auto-skips the assignee-only review stage", async () => {
      const { companyId, agentId, issueId, identifier, runId, stageId } =
        await seedReopenedSelfReviewCard("ASKIP");
      currentActor = agentActor(companyId, agentId, runId);

      const res = await request(app)
        .patch(`/api/issues/${identifier}`)
        .send({
          status: "done",
          comment: "Record-only close; the only review seat is the return assignee.",
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.code).not.toBe("done_transition_missing_delivery");

      const rows = await db
        .select({ status: issues.status, executionState: issues.executionState })
        .from(issues)
        .where(eq(issues.id, issueId));
      expect(rows[0]?.status).toBe("done");
      expect(rows[0]?.executionState).toMatchObject({
        status: "completed",
        completedStageIds: [stageId],
        skippedStageIds: [stageId],
      });

      const decisions = await db
        .select({ id: issueExecutionDecisions.id })
        .from(issueExecutionDecisions)
        .where(eq(issueExecutionDecisions.issueId, issueId));
      expect(decisions).toHaveLength(0);
    });

    it("still refuses a done close when the same request did not skip the unsatisfied stage", async () => {
      const seeded = await seedIssue("UNMET");
      const reviewerId = randomUUID();
      await db.insert(agents).values({
        id: reviewerId,
        companyId: seeded.companyId,
        name: "OtherReviewer",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          type: "review",
          participants: [{ type: "agent", agentId: reviewerId }],
        }],
      });
      if (!policy || policy.stages.length !== 1) {
        throw new Error("expected a one-stage review policy");
      }
      const stageId = policy.stages[0]!.id;
      const uncoveredState = {
        status: "completed",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: null,
        completedStageIds: [] as string[],
        skippedStageIds: [] as string[],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      };
      await db.update(issues).set({
        status: "in_progress",
        deliveryRequirement: "record_only",
        executionPolicy: policy as unknown as Record<string, unknown>,
        executionState: uncoveredState,
      }).where(eq(issues.id, seeded.issueId));
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: seeded.companyId,
        agentId: seeded.agentId,
        status: "running",
        startedAt: new Date("2026-11-04T09:00:00Z"),
        contextSnapshot: { issueId: seeded.issueId },
      });
      currentActor = agentActor(seeded.companyId, seeded.agentId, runId);

      const res = await request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({
          status: "done",
          comment: "Close without a recorded review decision.",
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("done_transition_missing_delivery");
      expect(res.body.details.mechanism).toBe("C");
      expect(res.body.details.decisionCarried).toBe(false);

      const rows = await db
        .select({ status: issues.status, executionState: issues.executionState })
        .from(issues)
        .where(eq(issues.id, seeded.issueId));
      expect(rows[0]?.status).toBe("in_progress");
      expect(rows[0]?.executionState).toMatchObject({
        status: "completed",
        completedStageIds: [],
        skippedStageIds: [],
      });
      expect(JSON.stringify(rows[0]?.executionState)).not.toContain(stageId);
    });

    async function insertAgent(companyId: string, name: string) {
      const id = randomUUID();
      await db.insert(agents).values({
        id,
        companyId,
        name,
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      return id;
    }

    function localBoard(): Express.Request["actor"] {
      return {
        type: "board",
        userId: "local-board",
        userName: "Local Board",
        userEmail: null,
        isInstanceAdmin: true,
        source: "local_implicit",
      };
    }

    it("refuses an approval stage whose only participant is the assignee (M4)", async () => {
      const seeded = await seedReopenedSelfReviewCard("APPR");
      const [row] = await db
        .select({ executionPolicy: issues.executionPolicy })
        .from(issues)
        .where(eq(issues.id, seeded.issueId));
      const policy = row?.executionPolicy as { stages: Array<{ type: string }> };
      policy.stages[0]!.type = "approval";
      await db.update(issues).set({
        executionPolicy: policy as unknown as Record<string, unknown>,
      }).where(eq(issues.id, seeded.issueId));
      currentActor = agentActor(seeded.companyId, seeded.agentId, seeded.runId);

      const res = await request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({
          status: "done",
          comment: "Approval cannot auto-skip.",
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      const [stored] = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, seeded.issueId));
      expect(stored?.status).toBe("in_progress");
    });

    it("refuses a stale done close after a board policy write seats a distinct reviewer", async () => {
      const seeded = await seedReopenedSelfReviewCard("RACE");
      // The re-arm must be valid under the seat rules: the reviewer differs
      // from the issue's creator and its assignee.
      const reviewerId = await insertAgent(seeded.companyId, "IndependentReviewer");
      const [row] = await db
        .select({ executionPolicy: issues.executionPolicy })
        .from(issues)
        .where(eq(issues.id, seeded.issueId));
      const storedPolicy = row?.executionPolicy as { stages: Array<Record<string, unknown>> };
      const policy = {
        ...storedPolicy,
        stages: storedPolicy.stages.map((stage) => ({
          id: stage.id,
          type: stage.type,
          participants: [{ type: "agent", agentId: reviewerId }],
        })),
      };
      let releaseLock: () => void = () => {};
      const enteredLock = new Promise<void>((resolve) => {
        pauseNextIssueLock.current = () => new Promise<void>((resume) => {
          releaseLock = resume;
          resolve();
        });
      });
      currentActor = agentActor(seeded.companyId, seeded.agentId, seeded.runId);
      const pendingClose = request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({
          status: "done",
          comment: "Stale close.",
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });
      const first = await Promise.race([
        enteredLock.then(() => "entered" as const),
        pendingClose.then((response) => response),
      ]);
      if (typeof first !== "string") {
        throw new Error(`close returned before lock: ${first.status} ${JSON.stringify(first.body)}`);
      }
      // The board seats an independent reviewer on the stage while the close
      // is in flight. The assignee and its run stay, so only the lock-time
      // revalidation can refuse the stale same-request skip.
      try {
        currentActor = localBoard();
        const armed = await request(app)
          .patch(`/api/issues/${seeded.identifier}`)
          .send({ executionPolicy: policy });
        expect(armed.status, JSON.stringify(armed.body)).toBe(200);
      } finally {
        // An unexpected board response must not leave the close parked at the lock.
        releaseLock();
      }
      const res = await pendingClose;
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("execution_skip_close_conflict");
      const [stored] = await db
        .select({
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          executionPolicy: issues.executionPolicy,
          executionState: issues.executionState,
        })
        .from(issues)
        .where(eq(issues.id, seeded.issueId));
      expect(stored?.status).toBe("in_progress");
      expect(stored?.assigneeAgentId).toBe(seeded.agentId);
      expect(JSON.stringify(stored?.executionPolicy)).toContain(reviewerId);
      expect(JSON.stringify(stored?.executionState ?? null)).not.toContain(seeded.stageId);
      const decisions = await db
        .select({ id: issueExecutionDecisions.id })
        .from(issueExecutionDecisions)
        .where(eq(issueExecutionDecisions.issueId, seeded.issueId));
      expect(decisions).toHaveLength(0);
    });

    // A persisted ladder that is pending on no stage cannot say which stage
    // still needs a decision. A done close that auto-skips a stage on it in the
    // same request must be refused instead of closing.
    it("refuses an agent done close that auto-skips a stage on a pending ladder with a null stage pointer", async () => {
      const seeded = await seedReopenedSelfReviewCard("LADA");
      await db.update(issues).set({
        executionState: {
          status: "pending",
          currentStageId: null,
          currentStageIndex: null,
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: { type: "agent", agentId: seeded.agentId, userId: null },
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      }).where(eq(issues.id, seeded.issueId));
      currentActor = agentActor(seeded.companyId, seeded.agentId, seeded.runId);

      const res = await request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({
          status: "done",
          comment: "Close on a ladder without a resolvable pending stage.",
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("execution_ladder_unresolvable");
      const [stored] = await db
        .select({ status: issues.status, executionState: issues.executionState })
        .from(issues)
        .where(eq(issues.id, seeded.issueId));
      expect(stored?.status).toBe("in_progress");
      expect(stored?.executionState).toMatchObject({ status: "pending", currentStageId: null, skippedStageIds: [] });
      const decisions = await db
        .select({ id: issueExecutionDecisions.id })
        .from(issueExecutionDecisions)
        .where(eq(issueExecutionDecisions.issueId, seeded.issueId));
      expect(decisions).toHaveLength(0);
    });

    it("refuses a board done close that auto-skips a stage on a pending ladder with a null stage pointer", async () => {
      const seeded = await seedReopenedSelfReviewCard("LADN");
      await db.update(issues).set({
        executionState: {
          status: "pending",
          currentStageId: null,
          currentStageIndex: null,
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: { type: "agent", agentId: seeded.agentId, userId: null },
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      }).where(eq(issues.id, seeded.issueId));
      currentActor = localBoard();

      const res = await request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({
          status: "done",
          comment: "Board close on a ladder without a resolvable pending stage.",
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("execution_ladder_unresolvable");
      expect(res.body.error).toContain("/api/issues/:id/execution-stage/board-decision");
      const [stored] = await db
        .select({ status: issues.status, executionState: issues.executionState })
        .from(issues)
        .where(eq(issues.id, seeded.issueId));
      expect(stored?.status).toBe("in_progress");
      expect(stored?.executionState).toMatchObject({ status: "pending", currentStageId: null, skippedStageIds: [] });
      const decisions = await db
        .select({ id: issueExecutionDecisions.id })
        .from(issueExecutionDecisions)
        .where(eq(issueExecutionDecisions.issueId, seeded.issueId));
      expect(decisions).toHaveLength(0);
    });

    it("lets a board done that skips no stage on an unresolvable ladder close through the decision-row recovery", async () => {
      const seeded = await seedReopenedSelfReviewCard("LADB");
      const reviewerId = await insertAgent(seeded.companyId, "IndependentApprover");
      const approvalId = randomUUID();
      const policy = normalizeIssueExecutionPolicy({
        stages: [
          { id: seeded.stageId, type: "review", participants: [{ type: "agent", agentId: seeded.agentId }] },
          { id: approvalId, type: "approval", participants: [{ type: "agent", agentId: reviewerId }] },
        ],
      });
      if (!policy || policy.stages.length !== 2) throw new Error("expected a two-stage policy");
      await db.update(issues).set({
        executionPolicy: policy as unknown as Record<string, unknown>,
        executionState: {
          status: "pending",
          currentStageId: randomUUID(),
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: null,
          returnAssignee: { type: "agent", agentId: seeded.agentId, userId: null },
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      }).where(eq(issues.id, seeded.issueId));
      // SUP-24233: the card has review history, so its board close rests on
      // approvals made on the live head of its recorded delivery branch.
      const deliveredHeadSha = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";
      for (const stage of policy.stages) {
        await db.insert(issueExecutionDecisions).values({
          companyId: seeded.companyId,
          issueId: seeded.issueId,
          stageId: stage.id,
          stageType: stage.type,
          actorAgentId: reviewerId,
          actorUserId: null,
          outcome: "approved",
          body: `stage ${stage.id} approved`,
          deliveredHeadSha,
        });
      }
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue("test-token");
      mockGhFetch.mockImplementation(async (url: string) =>
        url.includes("/git/ref/heads/")
          ? new Response(JSON.stringify({ object: { sha: deliveredHeadSha } }), { status: 200 })
          : new Response(JSON.stringify({}), { status: 404 }));
      currentActor = localBoard();

      const res = await request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({
          status: "done",
          comment: "Board close on a drifted ladder whose stages hold approvals.",
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const [stored] = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, seeded.issueId));
      expect(stored?.status).toBe("done");
      const recovered = await db
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(and(
          eq(activityLog.entityId, seeded.issueId),
          eq(activityLog.action, "issue.done_transition_ladder_recovered_from_decisions"),
        ));
      expect(recovered).toHaveLength(1);
    });

    it("refuses a done close that rewrites the stored reviewer to the assignee and reassigns", async () => {
      const seeded = await seedIssue("REWR");
      const reviewerId = await insertAgent(seeded.companyId, "IndependentReviewer");
      const strangerId = await insertAgent(seeded.companyId, "Stranger");
      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          type: "review",
          participants: [{ type: "agent", agentId: reviewerId }],
        }],
      })!;
      await db.update(issues).set({
        status: "in_progress",
        deliveryRequirement: "record_only",
        assigneeAgentId: seeded.agentId,
        executionPolicy: policy as unknown as Record<string, unknown>,
        executionState: null,
      }).where(eq(issues.id, seeded.issueId));
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: seeded.companyId,
        agentId: seeded.agentId,
        status: "running",
        startedAt: new Date("2026-11-04T09:00:00Z"),
        contextSnapshot: { issueId: seeded.issueId },
      });
      currentActor = agentActor(seeded.companyId, seeded.agentId, runId);
      const res = await request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({
          status: "done",
          assigneeAgentId: strangerId,
          executionPolicy: {
            stages: [{
              id: policy.stages[0]!.id,
              type: "review",
              participants: [{ type: "agent", agentId: seeded.agentId }],
            }],
          },
          comment: "Manufactured skip.",
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.code).toBe("done_transition_missing_delivery");
      const [stored] = await db
        .select({ status: issues.status, executionPolicy: issues.executionPolicy })
        .from(issues)
        .where(eq(issues.id, seeded.issueId));
      expect(stored?.status).toBe("in_progress");
      expect(JSON.stringify(stored?.executionPolicy)).toContain(reviewerId);
    });

    it.each(["delivery-only reset", "empty state", "live ladder"])("checks a record-only close that rewrites a required review on a %s", async (stateKind) => {
      const seeded = await seedReopenedSelfReviewCard("PARTSKIP");
      const reviewerId = await insertAgent(seeded.companyId, "RequiredReviewer");
      const reassignedAgentId = await insertAgent(seeded.companyId, "ReassignedWorker");
      const trustedStage = {
        id: seeded.stageId,
        type: "review" as const,
        participants: [{ type: "agent" as const, agentId: seeded.agentId }],
      };
      const requiredStage = {
        id: randomUUID(),
        type: "review" as const,
        participants: [{ type: "agent" as const, agentId: reviewerId }],
      };
      const policy = normalizeIssueExecutionPolicy({ stages: [trustedStage, requiredStage] });
      const executionState = stateKind === "delivery-only reset"
        ? { deliveredByAgentIds: [seeded.agentId] }
        : stateKind === "empty state"
          ? null
          : {
              status: "idle",
              currentStageId: null,
              currentStageIndex: null,
              currentStageType: null,
              currentParticipant: null,
              returnAssignee: { type: "agent", agentId: seeded.agentId, userId: null },
              completedStageIds: [],
              skippedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            };
      await db.update(issues).set({
        executionPolicy: policy as unknown as Record<string, unknown>,
        executionState,
      }).where(eq(issues.id, seeded.issueId));
      if (stateKind === "live ladder") {
        await db.insert(issueExecutionDecisions).values({
          companyId: seeded.companyId,
          issueId: seeded.issueId,
          stageId: requiredStage.id,
          stageType: requiredStage.type,
          actorAgentId: reviewerId,
          actorUserId: null,
          outcome: "approved",
          body: "Approved the previous delivery head.",
          deliveredHeadSha: "a".repeat(40),
        });
        mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
        mockResolveSecretValue.mockResolvedValue("test-token");
        mockGhFetch.mockImplementation(async (url: string) =>
          url.includes("/git/ref/heads/")
            ? new Response(JSON.stringify({ object: { sha: "b".repeat(40) } }), { status: 200 })
            : new Response(JSON.stringify({}), { status: 404 }));
      }
      currentActor = agentActor(seeded.companyId, seeded.agentId, seeded.runId);

      const res = await request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({
          status: "done",
          assigneeAgentId: reassignedAgentId,
          executionPolicy: {
            stages: [trustedStage, { ...requiredStage, participants: trustedStage.participants }],
          },
          comment: "Record-only close after reset.",
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });

      if (stateKind === "live ladder") {
        expect(res.status, JSON.stringify(res.body)).toBe(200);
      } else {
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.code).toBe("done_transition_missing_delivery");
        expect(res.body.details.mechanism).toBe("C");
      }
      const [stored] = await db
        .select({ status: issues.status, executionState: issues.executionState })
        .from(issues)
        .where(eq(issues.id, seeded.issueId));
      if (stateKind === "live ladder") {
        expect(stored?.status).toBe("done");
      } else {
        expect(stored).toEqual({ status: "in_progress", executionState });
      }
    });

    it("refuses a done close that rewrites an approval stage to a self-review", async () => {
      const seeded = await seedIssue("RTYP");
      const approverId = await insertAgent(seeded.companyId, "Approver");
      const strangerId = await insertAgent(seeded.companyId, "StrangerTwo");
      const policy = normalizeIssueExecutionPolicy({
        stages: [{
          type: "approval",
          participants: [{ type: "agent", agentId: approverId }],
        }],
      })!;
      await db.update(issues).set({
        status: "in_progress",
        deliveryRequirement: "record_only",
        assigneeAgentId: seeded.agentId,
        executionPolicy: policy as unknown as Record<string, unknown>,
        executionState: null,
      }).where(eq(issues.id, seeded.issueId));
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: seeded.companyId,
        agentId: seeded.agentId,
        status: "running",
        startedAt: new Date("2026-11-04T09:00:00Z"),
        contextSnapshot: { issueId: seeded.issueId },
      });
      currentActor = agentActor(seeded.companyId, seeded.agentId, runId);
      const res = await request(app)
        .patch(`/api/issues/${seeded.identifier}`)
        .send({
          status: "done",
          assigneeAgentId: strangerId,
          executionPolicy: {
            stages: [{
              id: policy.stages[0]!.id,
              type: "review",
              participants: [{ type: "agent", agentId: seeded.agentId }],
            }],
          },
          comment: "Approval rewritten to review.",
          doneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
        });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      const [stored] = await db
        .select({ status: issues.status, executionPolicy: issues.executionPolicy })
        .from(issues)
        .where(eq(issues.id, seeded.issueId));
      expect(stored?.status).toBe("in_progress");
      expect(JSON.stringify(stored?.executionPolicy)).toContain('"type":"approval"');
    });
  });
});
