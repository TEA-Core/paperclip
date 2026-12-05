// Load the done-transition guard before anything that reaches the mocked
// github-credential module first: github-credential -> secrets -> adapters ->
// ... -> done-transition-guard is a cycle, and a guard first evaluated inside
// the mock factory's importOriginal() binds the real resolveGitHubToken.
import "../services/done-transition-guard.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  executionWorkspaces,
  goals,
  issueComments,
  issueRelations,
  issueWorkProducts,
  issues,
  projects,
} from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { buildIssueBlockersResolvedWakeStateKey, ISSUE_BLOCKERS_RESOLVED_WAKE_REASON, type IssueBlockersResolvedWakeup } from "../services/issue-dependency-wakeups.js";
import {
  createMergedOperatorMergeCardPullRequestResolver,
  createMergedOperatorMergeCardSweepService,
  MERGED_OPERATOR_MERGE_CARDS_ACTOR_ID,
  MERGED_OPERATOR_MERGE_CARDS_CLOSED_ACTION,
  MERGED_OPERATOR_MERGE_CARDS_WAKE_SOURCE,
  type MergedOperatorMergeCardPullRequestEvidence,
} from "../services/merged-operator-merge-cards.js";
import {
  DEPENDENCY_WAKE_WITHHELD_ACTION,
  SHARED_CARRIER_REFUSAL_MARKER,
} from "../services/blocker-closure.js";
import { issueService } from "../services/issues.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const credentialMock = vi.hoisted(() => ({
  tokenForTest: null as string | null,
}));
vi.mock("../services/github-credential.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/github-credential.js")>();
  return {
    ...actual,
    // SUP-21902: the done-transition guard resolves a company GitHub token to
    // verify the Tier 2 probe head; the fixture always has one.
    resolveGitHubToken: async () => ({
      token: "test-token",
      scope: "company",
      secretName: "GITHUB_TOKEN",
    }),
    resolveGitHubTokenForRepo: async () =>
      credentialMock.tokenForTest
        ? { token: credentialMock.tokenForTest, scope: "company", secretName: "GITHUB_TOKEN" }
        : { token: null, reason: "no GitHub token bound in fixture" },
  };
});

// SUP-21902: the guard resolves the declared probe head through the commits
// API; the mocked card repo knows exactly one commit (this delivery's recorded
// merge commit), so a SHA-shaped head that does not exist in the card's repo
// gets GitHub's real answer: 422 "No commit found for SHA: <sha>".
vi.mock("../services/github-fetch.js", () => ({
  ghFetch: (url: string) => {
    if (typeof url !== "string" || !/\/commits\//.test(url)) {
      return Promise.resolve(new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }));
    }
    return /\/commits\/c0cd56e43f9a81f360532f7b92fbf176798016ad$/.test(url)
      ? Promise.resolve({ ok: true, status: 200, json: async () => ({ sha: "c0cd56e43f9a81f360532f7b92fbf176798016ad" }) } as unknown as Response)
      : Promise.resolve(new Response(JSON.stringify({ message: `No commit found for SHA: ${url.split("/commits/")[1]}` }), { status: 422 }));
  },
  gitHubApiBase: (hostname: string) =>
    hostname === "github.com" || hostname === "www.github.com"
      ? "https://api.github.com"
      : `https://${hostname}/api/v3`,
}));

// Durability seam: when set, logActivityInTransaction rejects for exactly one
// action (the withhold audit row) so a test can prove that an audit failure
// aborts the whole close transaction instead of leaving a terminal card with
// zero audit rows.
const activityLogMock = vi.hoisted(() => ({
  failingAction: null as string | null,
}));
vi.mock("../services/activity-log.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/activity-log.js")>();
  return {
    ...actual,
    logActivityInTransaction: async (tx: unknown, input: { action: string }) => {
      if (activityLogMock.failingAction !== null && input.action === activityLogMock.failingAction) {
        throw new Error(`simulated audit insert failure for ${input.action}`);
      }
      return actual.logActivityInTransaction(tx as never, input as never);
    },
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type SweepFixture = {
  companyId: string;
  goalId: string;
  agentId: string;
  cardId: string;
  dependentId: string;
};

async function seedCompany(db: ReturnType<typeof createDb>) {
  const companyId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: "Paperclip",
    issuePrefix: "MOC",
    requireBoardApprovalForNewAgents: false,
  });
  const goalId = randomUUID();
  await db.insert(goals).values({
    id: goalId,
    companyId,
    title: "Ship safely",
    level: "task",
    status: "active",
  });
  const agentId = randomUUID();
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Coder",
    role: "engineer",
    status: "active",
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
  });
  return { companyId, goalId, agentId };
}

async function seedOperatorCard(
  db: ReturnType<typeof createDb>,
  fixture: { companyId: string; goalId: string; agentId: string },
  opts: {
    cardTitle: string;
    cardDescription?: string | null;
    cardStatus?: string;
    cardAssigneeAgentId?: string | null;
    dependentStatus?: string;
    dependentAssigneeAgentId?: string | null;
    withBlockingRelation?: boolean;
    withRecordedMergeCommit?: boolean;
  },
): Promise<SweepFixture> {
  const cardId = randomUUID();
  const dependentId = randomUUID();
  await db.insert(issues).values([
    {
      id: cardId,
      companyId: fixture.companyId,
      goalId: fixture.goalId,
      title: opts.cardTitle,
      description: opts.cardDescription ?? null,
      status: opts.cardStatus ?? "todo",
      priority: "high",
      assigneeAgentId: opts.cardAssigneeAgentId ?? null,
      assigneeUserId: opts.cardAssigneeAgentId ? null : "operator-1",
    },
    {
      id: dependentId,
      companyId: fixture.companyId,
      goalId: fixture.goalId,
      title: "Dependent control-plane work",
      status: opts.dependentStatus ?? "blocked",
      priority: "medium",
      assigneeAgentId: opts.dependentAssigneeAgentId ?? fixture.agentId,
    },
  ]);
  if (opts.withBlockingRelation ?? true) {
    await db.insert(issueRelations).values({
      companyId: fixture.companyId,
      issueId: cardId,
      relatedIssueId: dependentId,
      type: "blocks",
    });
  }
  // SUP-21902: bind the card to a synthetic repo-backed execution workspace and
  // record this delivery's merge commit on a merged pull_request work product,
  // so the Tier 2 origin guard can resolve the sweep's probe head and compare
  // it with the recorded merge commit (no live branch-tip fallback).
  const tier2ProjectId = randomUUID();
  const tier2WorkspaceId = randomUUID();
  const tier2Now = new Date();
  await db.insert(projects).values({
    id: tier2ProjectId,
    companyId: fixture.companyId,
    name: "Tier 2 Fixture Project",
    status: "active",
    createdAt: tier2Now,
    updatedAt: tier2Now,
  });
  await db.insert(executionWorkspaces).values({
    id: tier2WorkspaceId,
    companyId: fixture.companyId,
    projectId: tier2ProjectId,
    projectWorkspaceId: null,
    sourceIssueId: cardId,
    mode: "isolated_workspace",
    strategyType: "git_worktree",
    name: "tier2-fixture-ws",
    status: "active",
    cwd: "/tmp/test",
    repoUrl: "https://github.com/TEA-Core/paperclip",
    baseRef: "fold/tea-patches-v2026.722.0",
    branchName: "tier2-fixture-ws",
    providerType: "git_worktree",
    providerRef: "/tmp/test",
    lastUsedAt: tier2Now,
    openedAt: tier2Now,
    createdAt: tier2Now,
    updatedAt: tier2Now,
  });
  if (opts.withRecordedMergeCommit ?? true) await db.insert(issueWorkProducts).values({
    companyId: fixture.companyId,
    issueId: cardId,
    type: "pull_request",
    provider: "github",
    externalId: "TEA-Core/paperclip#404",
    title: "PR #404 TEA-Core/paperclip",
    url: "https://github.com/TEA-Core/paperclip/pull/404",
    status: "merged",
    reviewState: "none",
    isPrimary: true,
    healthStatus: "unknown",
    metadata: {
      prNumber: 404,
      repository: "TEA-Core/paperclip",
      mergedAt: "2026-08-29T00:11:06Z",
      mergeCommitSha: "c0cd56e43f9a81f360532f7b92fbf176798016ad",
    },
  });
  await db
    .update(issues)
    .set({ projectId: tier2ProjectId, executionWorkspaceId: tier2WorkspaceId })
    .where(eq(issues.id, cardId));
  return { ...fixture, cardId, dependentId };
}

const MERGED_EVIDENCE: MergedOperatorMergeCardPullRequestEvidence = {
  state: "merged",
  mergeCommitSha: "c0cd56e43f9a81f360532f7b92fbf176798016ad",
  mergedAt: "2026-08-29T00:11:06Z",
};

function pullRequestBody(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Builds the opt-in `Merge-gate:` marker line naming the gating pull request(s).
 * The sweep only closes cards that carry this marker; a PR cited anywhere else
 * in the body is prose and must not make the card a candidate (SUP-14588).
 */
function mergeGateMarker(numbers: number[]): string {
  return `Merge-gate: ${numbers.map((number) => `TEA-Core/paperclip#${number}`).join(", ")}\n`;
}

describeEmbeddedPostgres("merged operator merge-card sweep", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-merged-operator-cards-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    activityLogMock.failingAction = null;
    await db.delete(activityLog);
    await db.delete(agentWakeupRequests);
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueWorkProducts);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(agents);
    // Guard audit rows can land after the first activity_log delete (async
    // post-commit writes from the close under test); clear again before the
    // company delete they reference.
    await db.delete(activityLog);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it.each([false, true])("enforces durable landing debt on a record-only merge card (owed=%s)", async (owed) => {
    const company = await seedCompany(db);
    const fixture = await seedOperatorCard(db, company, {
      cardTitle: "Record the completed operator merge",
      cardDescription: mergeGateMarker([404]),
    });
    await db.update(issues).set({ deliveryRequirement: "record_only" }).where(eq(issues.id, fixture.cardId));
    if (owed) await db.insert(activityLog).values({
      companyId: fixture.companyId, actorType: "system", actorId: "test",
      action: "issue.delivery_requirement_reclassified", entityType: "issue", entityId: fixture.cardId,
      details: { landingCheckOwed: true, landingDebtDisposition: "outstanding" },
    });
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest: async () => ({ ...MERGED_EVIDENCE }),
    });
    const result = await service.sweepMergedOperatorMergeCards();
    expect(result.closed).toBe(owed ? 0 : 1);
    const [stored] = await db.select().from(issues).where(eq(issues.id, fixture.cardId));
    expect(stored?.status).toBe(owed ? "todo" : "done");
    if (owed) {
      const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, fixture.cardId));
      expect(rows.find((row) => row.action === "issue.delivery_requirement_reclassified")?.details?.landingDebtDisposition).toBe("outstanding");
    }
  });

  it("closes a card whose named pull request merged, records evidence, and wakes the dependent", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge approved PR TEA-Core/paperclip#404 into fold/tea-patches-v2026.722.0",
      cardDescription:
        "**Operator card — merge an approved PR. No agent executes this.**\n\nMerge https://github.com/TEA-Core/paperclip/pull/404 into `fold/tea-patches-v2026.722.0`.\n\n" +
        mergeGateMarker([404]),
    });

    const resolvePullRequest = vi.fn(async () => ({ ...MERGED_EVIDENCE }));
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 1,
      woken: 1,
    });

    const card = await db
      .select({ id: issues.id, status: issues.status, completedAt: issues.completedAt })
      .from(issues)
      .where(eq(issues.id, fixture.cardId))
      .then((rows) => rows[0] ?? null);
    expect(card?.status).toBe("done");
    expect(card?.completedAt).toBeInstanceOf(Date);

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, fixture.cardId));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.authorType).toBe("system");
    expect(comments[0]!.body).toContain("TEA-Core/paperclip#404");
    expect(comments[0]!.body).toContain("c0cd56e43f9a81f360532f7b92fbf176798016ad");
    expect(comments[0]!.body).toContain("2026-08-29T00:11:06Z");
    expect(comments[0]!.body).toContain(MERGED_OPERATOR_MERGE_CARDS_ACTOR_ID);

    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(enqueueWakeup).toHaveBeenCalledWith(agentId, expect.objectContaining({
      reason: "issue_blockers_resolved",
      // Upstream re-keyed this wake as level-triggered
      // `issue_blockers_resolved:state:<dependent>:<cycle>:<digest>`
      // (`buildIssueBlockersResolvedWakeStateKey`). The dependent id is the
      // stable part; the digest depends on the full blocker set.
      idempotencyKey: expect.stringContaining(
        `issue_blockers_resolved:state:${fixture.dependentId}:`,
      ),
      requestedByActorType: "system",
      requestedByActorId: MERGED_OPERATOR_MERGE_CARDS_ACTOR_ID,
      contextSnapshot: expect.objectContaining({
        issueId: fixture.dependentId,
        resolvedBlockerIssueId: fixture.cardId,
      }),
    }));

    const audit = await db.select().from(activityLog);
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({
        actorType: "system",
        actorId: MERGED_OPERATOR_MERGE_CARDS_ACTOR_ID,
        action: MERGED_OPERATOR_MERGE_CARDS_CLOSED_ACTION,
        entityId: fixture.cardId,
        details: expect.objectContaining({
          pullRequests: ["TEA-Core/paperclip#404"],
          mergeCommits: {
            "TEA-Core/paperclip#404": {
              mergeCommitSha: MERGED_EVIDENCE.mergeCommitSha,
              mergedAt: MERGED_EVIDENCE.mergedAt,
            },
          },
          dependentsWoken: 1,
        }),
      }),
      expect.objectContaining({
        action: "issue.blockers_resolved_wake_emitted",
        entityId: fixture.dependentId,
      }),
    ]));
  });

  it("is idempotent: a second pass over the closed card produces no writes", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
      cardDescription: mergeGateMarker([404]),
    });

    const resolvePullRequest = vi.fn(async () => ({ ...MERGED_EVIDENCE }));
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await service.sweepMergedOperatorMergeCards();
    const secondPass = await service.sweepMergedOperatorMergeCards();
    expect(secondPass).toEqual({ checked: 0, candidates: 0, closed: 0, woken: 0 });

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, fixture.cardId));
    expect(comments).toHaveLength(1);
    expect(resolvePullRequest).toHaveBeenCalledTimes(1);
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
  });

  it("leaves cards naming open or closed-unmerged pull requests untouched", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const openCard = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/41",
      cardDescription: mergeGateMarker([41]),
    });
    const closedCard = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/42",
      cardDescription: mergeGateMarker([42]),
    });

    const resolvePullRequest = vi.fn(async (_companyId: string, reference: { number: number }) =>
      reference.number === 41
        ? { state: "open" as const, mergeCommitSha: null, mergedAt: null }
        : { state: "closed" as const, mergeCommitSha: null, mergedAt: null }
    );
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 2,
      candidates: 2,
      closed: 0,
      woken: 0,
    });

    const statuses = await db
      .select({ id: issues.id, status: issues.status })
      .from(issues)
      .where(eq(issues.companyId, companyId));
    expect(new Map(statuses.map((row) => [row.id, row.status]))).toEqual(
      new Map([
        [openCard.cardId, "todo"],
        [closedCard.cardId, "todo"],
        [openCard.dependentId, "blocked"],
        [closedCard.dependentId, "blocked"],
      ]),
    );

    const comments = await db.select().from(issueComments);
    expect(comments).toEqual([]);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("leaves agent-assigned cards untouched", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
      cardAssigneeAgentId: agentId,
    });

    const resolvePullRequest = vi.fn(async () => ({ ...MERGED_EVIDENCE }));
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 0,
      candidates: 0,
      closed: 0,
      woken: 0,
    });
    expect(resolvePullRequest).not.toHaveBeenCalled();
    expect(enqueueWakeup).not.toHaveBeenCalled();

    const card = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, fixture.cardId))
      .then((rows) => rows[0] ?? null);
    expect(card?.status).toBe("todo");
  });

  it("leaves cards that block nothing untouched", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
      withBlockingRelation: false,
    });

    const resolvePullRequest = vi.fn(async () => ({ ...MERGED_EVIDENCE }));
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 0,
      closed: 0,
      woken: 0,
    });
    expect(resolvePullRequest).not.toHaveBeenCalled();

    const card = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, fixture.cardId))
      .then((rows) => rows[0] ?? null);
    expect(card?.status).toBe("todo");
  });

  it("leaves cards naming two pull requests when only one has merged", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge both pull requests",
      cardDescription:
        "Merge both once CI is green.\n\n" + mergeGateMarker([40, 41]),
    });

    const resolvePullRequest = vi.fn(async (_companyId: string, reference: { number: number }) =>
      reference.number === 40
        ? { ...MERGED_EVIDENCE }
        : { state: "open" as const, mergeCommitSha: null, mergedAt: null }
    );
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 0,
      woken: 0,
    });
    expect(resolvePullRequest).toHaveBeenCalledTimes(2);
    expect(enqueueWakeup).not.toHaveBeenCalled();

    const card = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, fixture.cardId))
      .then((rows) => rows[0] ?? null);
    expect(card?.status).toBe("todo");
  });

  it("replays the SUP-14337 shape: operator prose around one deduplicated pull-request reference", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge approved PR TEA-Core/paperclip#404 (SUP-14301) into fold/tea-patches-v2026.722.0",
      cardDescription: [
        "**Operator card — merge an approved PR. No agent executes this; the merge is a platform-repo operator action (company merge-arming did not arm auto-merge on this PR).**",
        "",
        "## Action",
        "",
        "Merge https://github.com/TEA-Core/paperclip/pull/404 into `fold/tea-patches-v2026.722.0`.",
        "",
        "Merge-gate: TEA-Core/paperclip#404",
        "",
        "## State at filing (2026-08-28 ~23:45 UTC, fresh)",
        "",
        "- Card: **SUP-14301** — status `done`, review stage completed, verdict `approved`.",
        "- PR #404: `state: OPEN`, head `4e9dfb632c0a95a8b07992101c39eab63014755f`, `mergeStateStatus: CLEAN`, `mergeable: MERGEABLE`, `mergedAt: null`.",
        "- `autoMergeRequest: null` — GitHub auto-merge is NOT enabled.",
        "",
        "## Why this matters",
        "",
        "Two in-progress control-plane cards are consume-blocked on this merge:",
        "",
        "- **SUP-14302** (inbox-lite execution-lease surface) — now `blocked` on this card.",
        "- **SUP-14303** (write-path duplicate-run refusal) — same gate.",
        "",
        "Once #404 is merged, the `issue_blockers_resolved` wake fires for SUP-14302 and work resumes.",
        "",
        "## Verify after merging",
        "",
        "```bash",
        "gh pr view 404 --repo TEA-Core/paperclip --json state,mergedAt",
        "```",
      ].join("\n"),
    });

    const resolvePullRequest = vi.fn(async () => ({ ...MERGED_EVIDENCE }));
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 1,
      woken: 1,
    });

    // The URL and the owner/repo#N shorthand in the title must dedupe to one reference.
    expect(resolvePullRequest).toHaveBeenCalledTimes(1);
    expect(resolvePullRequest).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({ owner: "TEA-Core", repo: "paperclip", number: 404 }),
    );
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
  });

  it("SUP-14580: a card citing a merged PR only in Out-of-scope prose is not a candidate and survives", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    // Mirrors the shape of the card that was wrongly closed in 111s: a merged
    // PR cited purely as background context, with no opt-in marker.
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "OPERATOR: enable data_checksums on paperclip-db-1",
      cardDescription: [
        "**Operator card — enable data_checksums on paperclip-db-1. No agent executes this.**",
        "",
        "## Action",
        "",
        "Enable `data_checksums` on paperclip-db-1.",
        "",
        "## Out of scope",
        "",
        "- This card is **not** about the TEA-Core/paperclip#399 checksum migration; that PR is cited only as background.",
      ].join("\n"),
    });

    // Even though the cited PR is merged, the card must NOT be treated as a
    // merge-card candidate because it carries no Merge-gate marker.
    const resolvePullRequest = vi.fn(async () => ({ ...MERGED_EVIDENCE }));
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 0,
      closed: 0,
      woken: 0,
    });

    const card = await db
      .select({ id: issues.id, status: issues.status })
      .from(issues)
      .where(eq(issues.id, fixture.cardId))
      .then((rows) => rows[0] ?? null);
    expect(card?.status).toBe("todo");

    expect(resolvePullRequest).not.toHaveBeenCalled();
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, fixture.cardId));
    expect(comments).toEqual([]);
  });

  it("closes only on the marker PRs and ignores a merged PR cited elsewhere in prose", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    // The card opts in on #450 via the marker. A *different*, still-open PR
    // (#399) is cited in the body prose. A whole-body scan would see #399 open
    // and defer; the marker-scoped scan must resolve only #450 and close.
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "OPERATOR: merge approved PR TEA-Core/paperclip#450",
      cardDescription: [
        "Merge the approved PR into `fold/tea-patches-v2026.722.0`.",
        "",
        mergeGateMarker([450]).trim(),
        "",
        "Prior art (unrelated gate): TEA-Core/paperclip#399 was a different card.",
      ].join("\n"),
    });

    const resolvePullRequest = vi.fn(async (_cid: string, reference: { number: number }) =>
      reference.number === 450
        ? { ...MERGED_EVIDENCE }
        : { state: "open" as const, mergeCommitSha: null, mergedAt: null }
    );
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 1,
      woken: 1,
    });

    // Only the marker-named PR is consulted; the prose-cited open PR is not.
    expect(resolvePullRequest).toHaveBeenCalledTimes(1);
    expect(resolvePullRequest).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({ owner: "TEA-Core", repo: "paperclip", number: 450 }),
    );
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);

    const card = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, fixture.cardId))
      .then((rows) => rows[0] ?? null);
    expect(card?.status).toBe("done");
  });

  it("does not re-enqueue a wake that already exists in an idempotent status", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
      cardDescription: mergeGateMarker([404]),
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      status: "completed",
      // Must be the exact key the sweep computes, not a matcher: this row is the
      // pre-existing wake whose presence the sweep is supposed to detect.
      // Upstream re-keyed the wake as level-triggered, so the legacy
      // resolved-blocker-edge key no longer collides and the sweep would wake
      // again.
      idempotencyKey: buildIssueBlockersResolvedWakeStateKey({
        dependentIssueId: fixture.dependentId,
        blockerIssueIds: [fixture.cardId],
        blockedTransitionAt: null,
      }),
    });

    const resolvePullRequest = vi.fn(async () => ({ ...MERGED_EVIDENCE }));
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 1,
      woken: 0,
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();

    const card = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, fixture.cardId))
      .then((rows) => rows[0] ?? null);
    expect(card?.status).toBe("done");
  });

  it("wakes a dependent re-blocked after a completed wake requested in its earlier blocked generation", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
      cardDescription: mergeGateMarker([404]),
    });
    // Generation 2 began an hour ago; the completed canonical wake was
    // requested in generation 1 and only finished after the re-block.
    const generationTwoAt = new Date(Date.now() - 60 * 60 * 1000);
    await db
      .update(issues)
      .set({ blockedTransitionAt: generationTwoAt })
      .where(eq(issues.id, fixture.dependentId));
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      status: "completed",
      idempotencyKey: buildIssueBlockersResolvedWakeStateKey({
        dependentIssueId: fixture.dependentId,
        blockerIssueIds: [fixture.cardId],
      }),
      requestedAt: new Date(generationTwoAt.getTime() - 60 * 60 * 1000),
      updatedAt: new Date(generationTwoAt.getTime() + 30 * 60 * 1000),
    });

    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest: vi.fn(async () => ({ ...MERGED_EVIDENCE })),
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 1,
      woken: 1,
    });
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
  });

  it("defers a card whose pull-request evidence is unmeasurable instead of closing it", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
      cardDescription: mergeGateMarker([404]),
    });

    const resolvePullRequest = vi.fn(async () => ({
      state: "unknown" as const,
      mergeCommitSha: null,
      mergedAt: null,
    }));
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 0,
      woken: 0,
    });

    const card = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, fixture.cardId))
      .then((rows) => rows[0] ?? null);
    expect(card?.status).toBe("todo");
  });

  it("SUP-21910: the close carries a structured Tier-2 declaration rendered into the persisted system comment", async () => {
    // The sweep live-probed every gate pull request as merged, so the close
    // declares that measurement in the structured doneTier form PATCH uses —
    // rendered into the persisted close comment, evaluated by the shared
    // gate, and never a landed-at-tip (Tier-1) claim.
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge approved PR TEA-Core/paperclip#404 into fold/tea-patches-v2026.722.0",
      cardDescription: mergeGateMarker([404]),
    });

    const resolvePullRequest = vi.fn(async () => ({ ...MERGED_EVIDENCE }));
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 1,
      woken: 1,
    });
    expect(
      await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, fixture.cardId))
        .then((rows) => rows[0]?.status),
    ).toBe("done");

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, fixture.cardId));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.authorType).toBe("system");
    expect(comments[0]!.body).toContain("Closed at Tier 2 (live): ");
    expect(comments[0]!.body).toContain(
      "all gate pull requests verified merged by the merged-operator merge-card sweep:",
    );
    expect(comments[0]!.body).toContain(
      "TEA-Core/paperclip#404 merged at 2026-08-29T00:11:06Z, merge commit c0cd56e43f9a81f360532f7b92fbf176798016ad",
    );
    // The sweep measured merges, not a landed-at-tip probe: the declaration
    // must never claim Tier 1.
    expect(comments[0]!.body).not.toContain("Closed at Tier 1");
  });

  it("SUP-21902: defers by design a standalone card with no recorded merge commit (merge_commit_unrecorded)", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge approved PR TEA-Core/paperclip#404 into fold/tea-patches-v2026.722.0",
      cardDescription: mergeGateMarker([404]),
      withRecordedMergeCommit: false,
    });

    const warn = vi.spyOn(logger, "warn");
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest: vi.fn(async () => ({ ...MERGED_EVIDENCE })),
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 0,
      woken: 0,
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(
      await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, fixture.cardId))
        .then((rows) => rows[0]?.status),
    ).toBe("todo");
    expect(
      await db.select().from(issueComments).where(eq(issueComments.issueId, fixture.cardId)),
    ).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        issueId: fixture.cardId,
        reason: expect.stringContaining("merge_commit_unrecorded"),
      }),
      expect.stringContaining("done-transition guard refused the close"),
    );
  });

  it("SUP-21902: a multi-PR gate names the most recently merged gate PR's merge commit as the probe head, not the first listed", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge approved PRs TEA-Core/paperclip#404 and #405",
      cardDescription: mergeGateMarker([404, 405]),
    });

    const earlierMerge = {
      state: "merged" as const,
      mergeCommitSha: "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
      mergedAt: "2026-08-28T00:00:00Z",
    };
    const latestMerge = { ...MERGED_EVIDENCE, mergedAt: "2026-08-30T00:00:00Z" };
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest: vi.fn(async (_companyId: string, reference: { number: number }) =>
        reference.number === 404 ? { ...earlierMerge } : { ...latestMerge },
      ),
      enqueueWakeup: vi.fn(async () => ({ id: "wake-1" })),
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 1,
      woken: 1,
    });
    expect(
      await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, fixture.cardId))
        .then((rows) => rows[0]?.status),
    ).toBe("done");
    const [comment] = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, fixture.cardId));
    expect(comment!.body).toContain(`head ${latestMerge.mergeCommitSha} post-merge:`);
    expect(comment!.body).not.toContain(`head ${earlierMerge.mergeCommitSha} post-merge:`);
  });

  it("SUP-21902: defers a card whose gate PR is in another repository (its merge commit is unresolvable in the card's repo)", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge approved PR OtherOrg/other-repo#7",
      cardDescription: "Merge-gate: OtherOrg/other-repo#7\n",
    });

    const warn = vi.spyOn(logger, "warn");
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest: vi.fn(async () => ({
        state: "merged" as const,
        mergeCommitSha: "d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1",
        mergedAt: "2026-08-29T00:11:06Z",
      })),
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 0,
      woken: 0,
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(
      await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, fixture.cardId))
        .then((rows) => rows[0]?.status),
    ).toBe("todo");
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        issueId: fixture.cardId,
        reason: expect.stringContaining("head_unresolvable"),
      }),
      expect.stringContaining("done-transition guard refused the close"),
    );
  });

  it("SUP-21902: defers and logs when the most recently merged gate PR carries no merge commit to name as the probe head", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge approved PR TEA-Core/paperclip#404 into fold/tea-patches-v2026.722.0",
      cardDescription: mergeGateMarker([404]),
    });

    const warn = vi.spyOn(logger, "warn");
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest: vi.fn(async () => ({
        state: "merged" as const,
        mergeCommitSha: null,
        mergedAt: MERGED_EVIDENCE.mergedAt,
      })),
      enqueueWakeup: vi.fn(async () => ({ id: "wake-1" })),
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 0,
      woken: 0,
    });
    expect(
      await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, fixture.cardId))
        .then((rows) => rows[0]?.status),
    ).toBe("todo");
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ issueId: fixture.cardId }),
      expect.stringContaining("most recently merged gate pull request has no merge commit"),
    );
  });

  it("SUP-21910: a done-transition guard refusal defers the card instead of closing around the ladder", async () => {
    // Mechanism C: a card with an unsatisfied review ladder must not be
    // closed by the sweep even though its pull-request evidence is fully
    // measurable — the sweep now routes through the same shared guard the
    // PATCH door runs, and a refusal defers the card (guard audit row + warn,
    // no thread spam) instead of silently bypassing it.
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge approved PR TEA-Core/paperclip#404 into fold/tea-patches-v2026.722.0",
      cardDescription: mergeGateMarker([404]),
    });
    const stage1Id = randomUUID();
    const stage2Id = randomUUID();
    await db
      .update(issues)
      .set({
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            { id: stage1Id, type: "review", participants: [{ type: "agent", agentId }] },
            { id: stage2Id, type: "review", participants: [{ type: "agent", agentId }] },
          ],
        },
        executionState: {
          status: "pending",
          currentStageId: stage2Id,
          currentStageIndex: 1,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId, userId: null },
          returnAssignee: { type: "agent", agentId, userId: null },
          completedStageIds: [stage1Id],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          pendingSince: new Date(Date.now() - 60_000).toISOString(),
        },
      })
      .where(eq(issues.id, fixture.cardId));

    const resolvePullRequest = vi.fn(async () => ({ ...MERGED_EVIDENCE }));
    const enqueueWakeup = vi.fn(async () => ({ id: "wake-1" }));
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      enqueueWakeup,
    });

    await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
      checked: 1,
      candidates: 1,
      closed: 0,
      woken: 0,
    });
    expect(enqueueWakeup).not.toHaveBeenCalled();

    const card = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, fixture.cardId))
      .then((rows) => rows[0] ?? null);
    expect(card?.status).toBe("todo");
    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, fixture.cardId));
    expect(comments).toHaveLength(0);

    // The guard writes its refusal audit fire-and-forget (`void writeAuditLog`);
    // with the commits API mocked the sweep now returns before that insert
    // necessarily lands, so poll for the row instead of racing it.
    let refusalAudits = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, fixture.cardId));
    for (let attempt = 0; attempt < 50 && refusalAudits.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      refusalAudits = await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.entityId, fixture.cardId));
    }
    expect(refusalAudits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "issue.done_transition_ladder_refused",
          actorId: "done-transition-guard",
          runId: null,
          details: expect.objectContaining({
            callingActor: "system:merged-operator-merge-cards",
          }),
        }),
      ]),
    );
  });

  it("caches merged evidence within the TTL and re-checks after it expires", async () => {
    const { companyId, goalId, agentId } = await seedCompany(db);
    const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
      cardTitle: "Merge both pull requests",
      cardDescription:
        "Merge both once CI is green.\n\n" + mergeGateMarker([40, 41]),
    });

    let nowMs = Date.parse("2026-08-29T00:00:00Z");
    const resolvePullRequest = vi.fn(async (_companyId: string, reference: { number: number }) =>
      reference.number === 40
        ? { ...MERGED_EVIDENCE }
        : { state: "unknown" as const, mergeCommitSha: null, mergedAt: null }
    );
    const service = createMergedOperatorMergeCardSweepService(db, {
      resolvePullRequest,
      now: () => new Date(nowMs),
      pullRequestCacheTtlMs: 60_000,
    });

    // Pass 1 resolves both references; #41 is unmeasurable so the card defers.
    await service.sweepMergedOperatorMergeCards();
    // Pass 2 (30s later): #40 comes from the cache, #41 is re-checked.
    nowMs += 30_000;
    await service.sweepMergedOperatorMergeCards();
    expect(resolvePullRequest).toHaveBeenCalledTimes(3);
    expect(resolvePullRequest).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({ number: 40 }),
    );

    // Pass 3 (past the TTL): #40 is re-checked; #41 was never cached because
    // unmeasurable evidence is deliberately not cached.
    nowMs += 5 * 60_000;
    await service.sweepMergedOperatorMergeCards();
    expect(resolvePullRequest).toHaveBeenCalledTimes(5);

    const card = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, fixture.cardId))
      .then((rows) => rows[0] ?? null);
    expect(card?.status).toBe("todo");
  });

  describe("SUP-17092/A attributed-landing withhold (fifth issue_blockers_resolved producer)", () => {
    // The ADR-091 D1 shared-carrier refusal reason. It carries the verbatim
    // SHARED_CARRIER_REFUSAL_MARKER so clause 2 of readAttributedLandingDischarge
    // recognises it; it is what the withhold audit row must carry back verbatim.
    const sharedCarrierReason =
      `status:skipped:head_unresolvable: not_delivered: shared branch head abc123 ` +
      `${SHARED_CARRIER_REFUSAL_MARKER} SUP-9999; this card shares execution workspace branch (ADR-091 D1)`;

    /**
     * Seed a merged-operator card + wakeable dependent, with the card's landing
     * attributed away. Clause 1 = a durable issue.done_close_landing_attributed
     * activity row; clause 2 = the live executionState.approvalStatus.publishSkipped
     * marker. The card is a merge-card candidate (non-terminal, agent-unassigned,
     * Merge-gate marker, merged PR) so the sweep closes it and would fire the
     * dependent wake — unless the attribution withholds it.
     */
    async function seedAttributedCard(opts: {
      cardTitle: string;
      cardDescription?: string | null;
      executionState?: Record<string, unknown> | null;
      attributionRow?: boolean;
    }): Promise<SweepFixture> {
      const { companyId, goalId, agentId } = await seedCompany(db);
      const fixture = await seedOperatorCard(db, { companyId, goalId, agentId }, {
        cardTitle: opts.cardTitle,
        cardDescription: opts.cardDescription,
      });
      if (opts.executionState !== undefined) {
        await db
          .update(issues)
          .set({ executionState: opts.executionState })
          .where(eq(issues.id, fixture.cardId));
      }
      if (opts.attributionRow) {
        await db.insert(activityLog).values({
          companyId: fixture.companyId,
          actorType: "system",
          actorId: "done_close_landing_backstop",
          action: "issue.done_close_landing_attributed",
          entityType: "issue",
          entityId: fixture.cardId,
          details: {
            skipReason: "shared-carrier deferral",
            carrierIdentifier: "SUP-8888",
            pr: "corp/repo#42",
            deadlocked: true,
          },
        });
      }
      return fixture;
    }

    // The sweep receives `enqueueWakeup` as an injected dependency; production
    // wires the real heartbeat wakeup, but a bare `vi.fn()` records the call
    // without writing the observable `agent_wakeup_requests` row. To assert the
    // acceptance "zero agent_wakeup_requests rows ... by row count", the mock
    // persists the row it was handed, so the DB row count IS the wake count.
    function makeService(companyId: string) {
      const resolvePullRequest = vi.fn(async () => ({ ...MERGED_EVIDENCE }));
      const enqueueWakeup = vi.fn(
        async (
          agentId: string,
          wakeup: IssueBlockersResolvedWakeup,
        ): Promise<{ id: string }> => {
          await db.insert(agentWakeupRequests).values({
            companyId,
            agentId,
            source: wakeup.source,
            reason: wakeup.reason,
            status: "queued",
            idempotencyKey: wakeup.idempotencyKey,
          });
          return { id: "wake-1" };
        },
      );
      const service = createMergedOperatorMergeCardSweepService(db, {
        resolvePullRequest,
        enqueueWakeup,
      });
      return { enqueueWakeup, service };
    }

    // Asserted by row count against a fresh company, per the acceptance bullet.
    async function countWakes(companyId: string) {
      return db
        .select({
          id: agentWakeupRequests.id,
          reason: agentWakeupRequests.reason,
          idempotencyKey: agentWakeupRequests.idempotencyKey,
        })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.reason, ISSUE_BLOCKERS_RESOLVED_WAKE_REASON),
          ),
        );
    }

    async function countWithheld(companyId: string, dependentId: string) {
      return db
        .select({
          action: activityLog.action,
          entityId: activityLog.entityId,
          details: activityLog.details,
        })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, companyId),
            eq(activityLog.action, DEPENDENCY_WAKE_WITHHELD_ACTION),
            eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, dependentId),
          ),
        );
    }

    it("withholds the dependent wake when the resolved card is attributed away (clause 2, live publishSkipped): 0 wake rows + 1 withheld row", async () => {
      const fixture = await seedAttributedCard({
        cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
        cardDescription: mergeGateMarker([404]),
        executionState: { approvalStatus: { publishSkipped: { reason: sharedCarrierReason } } },
      });
      const { enqueueWakeup, service } = makeService(fixture.companyId);

      await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
        checked: 1,
        candidates: 1,
        closed: 1,
        woken: 0,
      });
      expect(enqueueWakeup).not.toHaveBeenCalled();

      const wakes = await countWakes(fixture.companyId);
      expect(wakes, "no issue_blockers_resolved wake may be enqueued").toHaveLength(0);

      const withheld = await countWithheld(fixture.companyId, fixture.dependentId);
      expect(withheld, "exactly one dependency_wake_withheld audit row").toHaveLength(1);
      expect(withheld[0]!.details).toMatchObject({
        wakeReason: "issue_blockers_resolved",
        dependentIssueId: fixture.dependentId,
        resolvedBlockerIssueId: fixture.cardId,
        producer: MERGED_OPERATOR_MERGE_CARDS_WAKE_SOURCE,
        attributionSource: "publish_skipped",
        refusalReason: sharedCarrierReason,
        carrierIdentifier: null,
      });

      const card = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, fixture.cardId))
        .then((rows) => rows[0] ?? null);
      expect(card?.status, "the operator merge card is still closed").toBe("done");
    });

    it("withholds the dependent wake when the resolved card is attributed away (clause 1, attribution row): 0 wake rows + 1 withheld row", async () => {
      const fixture = await seedAttributedCard({
        cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
        cardDescription: mergeGateMarker([404]),
        attributionRow: true,
        executionState: { approvalStatus: { publishedHeadSha: "deadbeef" } },
      });
      const { enqueueWakeup, service } = makeService(fixture.companyId);

      await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
        checked: 1,
        candidates: 1,
        closed: 1,
        woken: 0,
      });
      expect(enqueueWakeup).not.toHaveBeenCalled();
      expect(await countWakes(fixture.companyId), "no wake row").toHaveLength(0);

      const withheld = await countWithheld(fixture.companyId, fixture.dependentId);
      expect(withheld).toHaveLength(1);
      expect(withheld[0]!.details).toMatchObject({
        producer: MERGED_OPERATOR_MERGE_CARDS_WAKE_SOURCE,
        attributionSource: "attribution_row",
        refusalReason: "shared-carrier deferral",
        carrierIdentifier: "SUP-8888",
        resolvedBlockerIssueId: fixture.cardId,
        dependentIssueId: fixture.dependentId,
      });
    });

    it("emits the dependent wake with the same idempotency key when the landing is NOT attributed (positive)", async () => {
      const fixture = await seedAttributedCard({
        cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
        cardDescription: mergeGateMarker([404]),
        executionState: { approvalStatus: { publishedHeadSha: "publishedHead123" } },
      });
      const { enqueueWakeup, service } = makeService(fixture.companyId);

      await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
        checked: 1,
        candidates: 1,
        closed: 1,
        woken: 1,
      });
      expect(enqueueWakeup).toHaveBeenCalledTimes(1);

      const wakes = await countWakes(fixture.companyId);
      expect(wakes, "the dependent wake must be enqueued").toHaveLength(1);
      expect(wakes[0]!.reason).toBe(ISSUE_BLOCKERS_RESOLVED_WAKE_REASON);
      // The level-triggered state key the sweep computes today; unchanged by the guard.
      expect(wakes[0]!.idempotencyKey).toBe(
        buildIssueBlockersResolvedWakeStateKey({
          dependentIssueId: fixture.dependentId,
          blockerIssueIds: [fixture.cardId],
          blockedTransitionAt: null,
        }),
      );
      expect(await countWithheld(fixture.companyId, fixture.dependentId), "no withhold row when the wake is emitted").toHaveLength(0);
    });

    it("is level-triggered: pass 1 (attributed) withholds; a cleared marker re-emits the wake once the card is re-opened through the production status path", async () => {
      const fixture = await seedAttributedCard({
        cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
        cardDescription: mergeGateMarker([404]),
        executionState: { approvalStatus: { publishSkipped: { reason: sharedCarrierReason } } },
      });
      const { enqueueWakeup, service } = makeService(fixture.companyId);

      // Pass 1: live shared-carrier marker -> withhold.
      await service.sweepMergedOperatorMergeCards();
      expect(enqueueWakeup, "pass 1 must not enqueue a wake").not.toHaveBeenCalled();
      expect(await countWakes(fixture.companyId), "pass 1: zero wake rows").toHaveLength(0);
      expect(await countWithheld(fixture.companyId, fixture.dependentId), "pass 1: one withhold row").toHaveLength(1);

      // Pass 2 (negative): clear the live marker (re-published -> publishedHeadSha,
      // no publishSkipped) but leave the card terminal. The sweep's candidate scan
      // is status-gated on non-terminal rows, so a done card is never re-scanned:
      // no re-close, no new audit row, no wake. This documents the terminal-set
      // boundary — the level trigger re-fires only when the card is back in a
      // scannable status.
      await db
        .update(issues)
        .set({ executionState: { approvalStatus: { publishedHeadSha: "republished456" } } })
        .where(eq(issues.id, fixture.cardId));
      await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
        checked: 0,
        candidates: 0,
        closed: 0,
        woken: 0,
      });
      expect(enqueueWakeup, "terminal card: still no wake").not.toHaveBeenCalled();
      expect(await countWithheld(fixture.companyId, fixture.dependentId), "terminal card: no second withhold row").toHaveLength(1);

      // Pass 3: re-open the card through the production status path (the same
      // issueService.update call the operator API routes use) so the sweep
      // re-evaluates the SAME resolved blocker on a subsequent pass. The
      // withhold is a live predicate, not a permanent drop: cleared marker ->
      // the wake re-emits.
      const reopened = await issueService(db).update(fixture.cardId, { status: "todo" });
      expect(reopened?.status, "the production status path re-opens the card").toBe("todo");
      await service.sweepMergedOperatorMergeCards();
      expect(enqueueWakeup, "pass 3 must re-emit the wake").toHaveBeenCalledTimes(1);
      const emitted = await countWakes(fixture.companyId);
      expect(emitted, "pass 3: the dependent wake re-emits on the cleared pass").toHaveLength(1);
      expect(emitted[0]!.idempotencyKey).toBe(
        buildIssueBlockersResolvedWakeStateKey({
          dependentIssueId: fixture.dependentId,
          blockerIssueIds: [fixture.cardId],
          blockedTransitionAt: null,
        }),
      );
      expect(await countWithheld(fixture.companyId, fixture.dependentId), "no second withhold row").toHaveLength(1);
    });

    it("writes at most one withhold row across repeated sweeps of the still-attributed card (dedup)", async () => {
      const fixture = await seedAttributedCard({
        cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
        cardDescription: mergeGateMarker([404]),
        executionState: { approvalStatus: { publishSkipped: { reason: sharedCarrierReason } } },
      });
      const { enqueueWakeup, service } = makeService(fixture.companyId);

      await service.sweepMergedOperatorMergeCards();
      // Re-open the still-attributed card through the production status path
      // and sweep again; attribution unchanged.
      await issueService(db).update(fixture.cardId, { status: "todo" });
      await service.sweepMergedOperatorMergeCards();

      expect(enqueueWakeup, "no wake across either pass").not.toHaveBeenCalled();
      expect(await countWakes(fixture.companyId)).toHaveLength(0);
      expect(await countWithheld(fixture.companyId, fixture.dependentId), "deduped to a single row across passes").toHaveLength(1);
    });

    it("serializes concurrent sweeps of the same attributed card: one close, one withhold audit, zero wakes", async () => {
      const fixture = await seedAttributedCard({
        cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
        cardDescription: mergeGateMarker([404]),
        executionState: { approvalStatus: { publishSkipped: { reason: sharedCarrierReason } } },
      });
      const { enqueueWakeup, service } = makeService(fixture.companyId);

      // Two sweeps race the same card. The per-card advisory lock held for the
      // whole close transaction serializes them at the database write boundary;
      // the loser re-reads the status inside its own transaction and finds the
      // card already terminal.
      const [first, second] = await Promise.all([
        service.sweepMergedOperatorMergeCards(),
        service.sweepMergedOperatorMergeCards(),
      ]);
      const closed = first.closed + second.closed;
      const woken = first.woken + second.woken;
      expect(closed, "exactly one sweep closes the card").toBe(1);
      expect(woken, "no dependent wake across either sweep").toBe(0);
      expect(enqueueWakeup).not.toHaveBeenCalled();

      const card = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, fixture.cardId))
        .then((rows) => rows[0] ?? null);
      expect(card?.status).toBe("done");
      expect(await countWakes(fixture.companyId), "no wake rows").toHaveLength(0);
      expect(await countWithheld(fixture.companyId, fixture.dependentId), "exactly one withhold row despite the race").toHaveLength(1);
      const closeAudits = await db
        .select({ action: activityLog.action })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, fixture.companyId),
            eq(activityLog.action, MERGED_OPERATOR_MERGE_CARDS_CLOSED_ACTION),
          ),
        );
      expect(closeAudits, "exactly one close audit row").toHaveLength(1);
    });

    it("rolls back the whole close when the withhold audit insert fails; the next sweep retries cleanly", async () => {
      const fixture = await seedAttributedCard({
        cardTitle: "Merge https://github.com/TEA-Core/paperclip/pull/404",
        cardDescription: mergeGateMarker([404]),
        executionState: { approvalStatus: { publishSkipped: { reason: sharedCarrierReason } } },
      });
      const { enqueueWakeup, service } = makeService(fixture.companyId);

      // Simulate the audit insert failing: the close and the audit share one
      // transaction, so the failure must roll back the terminal write too —
      // the card must never become done without its withhold row.
      activityLogMock.failingAction = DEPENDENCY_WAKE_WITHHELD_ACTION;
      try {
        await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
          checked: 1,
          candidates: 1,
          closed: 0,
          woken: 0,
        });
      } finally {
        activityLogMock.failingAction = null;
      }
      expect(enqueueWakeup, "no wake when the close transaction aborted").not.toHaveBeenCalled();

      const card = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, fixture.cardId))
        .then((rows) => rows[0] ?? null);
      expect(card?.status, "the card stays open after the rolled-back close").toBe("todo");
      expect(await countWakes(fixture.companyId), "no wake rows").toHaveLength(0);
      expect(await countWithheld(fixture.companyId, fixture.dependentId), "no orphaned withhold row").toHaveLength(0);
      const failedCloseAudits = await db
        .select({ action: activityLog.action })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, fixture.companyId),
            eq(activityLog.action, MERGED_OPERATOR_MERGE_CARDS_CLOSED_ACTION),
          ),
        );
      expect(failedCloseAudits, "no close audit for the rolled-back close").toHaveLength(0);

      // Retry with the audit insert healthy: the sweep re-derives the whole
      // decision from live state and lands it atomically.
      await expect(service.sweepMergedOperatorMergeCards()).resolves.toEqual({
        checked: 1,
        candidates: 1,
        closed: 1,
        woken: 0,
      });
      const reopenedCard = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, fixture.cardId))
        .then((rows) => rows[0] ?? null);
      expect(reopenedCard?.status).toBe("done");
      expect(await countWithheld(fixture.companyId, fixture.dependentId), "the retry writes exactly one withhold row").toHaveLength(1);
    });
  });

  describe("default pull-request evidence resolver", () => {
    it("resolves merged evidence from a live GitHub pull-request payload", async () => {
      const { companyId } = await seedCompany(db);
      const seenUrls: string[] = [];
      const fetchImpl = async (url: string) => {
        seenUrls.push(url);
        return pullRequestBody({
          state: "closed",
          merged: true,
          merged_at: "2026-08-29T00:11:06Z",
          merge_commit_sha: MERGED_EVIDENCE.mergeCommitSha,
        });
      };
      const resolver = createMergedOperatorMergeCardPullRequestResolver(db, fetchImpl);

      await expect(
        resolver(companyId, { host: "github.com", owner: "TEA-Core", repo: "paperclip", number: 404 }),
      ).resolves.toEqual(MERGED_EVIDENCE);
      expect(seenUrls).toEqual([
        "https://api.github.com/repos/TEA-Core/paperclip/pulls/404",
      ]);
    });

    it("classifies open and closed-unmerged pull requests without merge evidence", async () => {
      const { companyId } = await seedCompany(db);
      const fetchImpl = async (url: string) =>
        url.endsWith("/pulls/41")
          ? pullRequestBody({ state: "open", merged: false })
          : pullRequestBody({ state: "closed", merged: false });
      const resolver = createMergedOperatorMergeCardPullRequestResolver(db, fetchImpl);

      await expect(
        resolver(companyId, { host: "github.com", owner: "TEA-Core", repo: "paperclip", number: 41 }),
      ).resolves.toEqual({ state: "open", mergeCommitSha: null, mergedAt: null });
      await expect(
        resolver(companyId, { host: "github.com", owner: "TEA-Core", repo: "paperclip", number: 42 }),
      ).resolves.toEqual({ state: "closed", mergeCommitSha: null, mergedAt: null });
    });

    it("treats a merged_at timestamp as merged evidence even when the merged flag is absent", async () => {
      const { companyId } = await seedCompany(db);
      const fetchImpl = async () =>
        pullRequestBody({ state: "closed", merged_at: "2026-08-29T00:11:06Z" });
      const resolver = createMergedOperatorMergeCardPullRequestResolver(db, fetchImpl);

      await expect(
        resolver(companyId, { host: "github.com", owner: "TEA-Core", repo: "paperclip", number: 404 }),
      ).resolves.toEqual({
        state: "merged",
        mergeCommitSha: null,
        mergedAt: "2026-08-29T00:11:06Z",
      });
    });

    it("defers (unknown) on 404, non-JSON bodies, and network failures", async () => {
      const { companyId } = await seedCompany(db);
      const reference = { host: "github.com" as const, owner: "TEA-Core", repo: "paperclip", number: 404 };

      const notFound = createMergedOperatorMergeCardPullRequestResolver(
        db,
        async () => pullRequestBody({}, 404),
      );
      await expect(notFound(companyId, reference)).resolves.toEqual({
        state: "unknown",
        mergeCommitSha: null,
        mergedAt: null,
      });

      const badBody = createMergedOperatorMergeCardPullRequestResolver(
        db,
        async () => new Response("not json", { status: 200 }),
      );
      await expect(badBody(companyId, reference)).resolves.toEqual({
        state: "unknown",
        mergeCommitSha: null,
        mergedAt: null,
      });

      const networkDown = createMergedOperatorMergeCardPullRequestResolver(
        db,
        async () => {
          throw new Error("network unreachable");
        },
      );
      await expect(networkDown(companyId, reference)).resolves.toEqual({
        state: "unknown",
        mergeCommitSha: null,
        mergedAt: null,
      });
    });

    it("retries anonymously when a bound token is rejected with 401", async () => {
      const { companyId } = await seedCompany(db);
      credentialMock.tokenForTest = "gh-test-token";
      try {
        const calls: Array<{ url: string; auth: string | null }> = [];
        const fetchImpl = async (url: string, init?: RequestInit) => {
          const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? null;
          calls.push({ url, auth });
          if (auth) return pullRequestBody({}, 401);
          return pullRequestBody({
            state: "closed",
            merged: true,
            merged_at: MERGED_EVIDENCE.mergedAt,
            merge_commit_sha: MERGED_EVIDENCE.mergeCommitSha,
          });
        };
        const resolver = createMergedOperatorMergeCardPullRequestResolver(db, fetchImpl);

        await expect(
          resolver(companyId, { host: "github.com", owner: "TEA-Core", repo: "paperclip", number: 404 }),
        ).resolves.toEqual(MERGED_EVIDENCE);
        expect(calls).toEqual([
          { url: "https://api.github.com/repos/TEA-Core/paperclip/pulls/404", auth: "Bearer gh-test-token" },
          { url: "https://api.github.com/repos/TEA-Core/paperclip/pulls/404", auth: null },
        ]);
      } finally {
        credentialMock.tokenForTest = null;
      }
    });
  });
});
