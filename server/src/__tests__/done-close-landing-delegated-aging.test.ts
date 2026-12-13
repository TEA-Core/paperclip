import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, issueComments, issues, projects, projectWorkspaces } from "@paperclipai/db";
import type { Db, EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import type * as MergeArming from "../services/merge-arming.js";
import { evaluateDoneTierDeclaration } from "../services/done-transition-guard.js";
import { createDoneCloseLandingBackstopService } from "../services/done-close-landing-backstop.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({ queueIssueAssignmentWakeup: vi.fn() }));
const linked = vi.hoisted(() => vi.fn());
vi.mock("../services/merge-arming.js", async (original) => ({
  ...await original<typeof MergeArming>(),
  resolveLinkedPullRequestsWithState: linked,
  resolveGitHubTokenCandidatesForRepo: async () => [{ token: "fixture-token", scope: "company", secretName: "GITHUB_TOKEN" }],
}));
const resolve = vi.hoisted(() => vi.fn());
vi.mock("../services/github-external-object-provider.js", () => ({
  createGitHubExternalObjectProvider: () => ({ resolvers: [{ objectType: "pull_request", resolve }] }),
}));
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("../services/github-fetch.js", () => ({
  ghFetch: fetchMock,
  gitHubApiBase: () => "https://api.github.com",
}));
const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;
const HEAD = "c".repeat(40);
const DELEGATED = "landing-delegated PR #3158; landing obligation transferred to done-close-landing-backstop, not yet discharged; no consumer.";
const declaration = (reason: string) => `Closed at Tier 1 (landed, not liveness-probed): ${reason} Liveness unverified.`;

describeDatabase("standalone delegated carrier aging", () => {
  let db: Db;
  let temp: EmbeddedPostgresTestDatabase;
  const wakeup = vi.fn(async () => undefined);
  let now: Date;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("carrier-aging-");
    db = createDb(temp.connectionString);
  }, 60000);
  afterAll(async () => { await temp?.cleanup(); });
  beforeEach(() => {
    now = new Date("2026-12-13T12:00:00Z");
    wakeup.mockClear();
    linked.mockReset().mockResolvedValue([{
      id: "eo", owner: "paperclipai", repo: "paperclip", number: 3158,
      nodeId: null, headRefName: "LANDING-1-branch", displayName: "paperclipai/paperclip#3158",
      title: null, cachedState: "open", draft: false, lastErrorCode: null, reviewDecision: null,
    }]);
    resolve.mockReset().mockResolvedValue({ ok: true, snapshot: {
      statusKey: "open", statusCategory: "open", statusTone: "muted",
      data: { state: "open", merged: false, draft: false, headRef: "LANDING-1-branch", headRepoFullName: "paperclipai/paperclip", headSha: HEAD },
    } });
    fetchMock.mockReset().mockImplementation(async (url: string) => {
      if (url.endsWith("/pulls/3158")) return Response.json({
        state: "open", merged: false, draft: false, auto_merge: null,
        head: { ref: "LANDING-1-branch", sha: HEAD, repo: { full_name: "paperclipai/paperclip" } }, base: { ref: "main" },
      });
      if (url.endsWith("/repos/paperclipai/paperclip")) return Response.json({ allow_auto_merge: true });
      if (url.includes("graphql")) return Response.json({ data: { repository: {
        pullRequest: { state: "OPEN", reviewDecision: null, mergeStateStatus: "CLEAN", autoMergeRequest: null, mergeQueueEntry: null,
          commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasNextPage: false } } } } }] },
        },
      } } });
      throw new Error(`Unexpected provider fixture URL ${url}`);
    });
  });
  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });
  async function seed() {
    const [company] = await db.insert(companies).values({ name: "Landing", issuePrefix: `L${randomUUID().slice(0, 6)}`, mergeArmingEnabled: false }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company!.id, name: "Implementer", role: "engineer", adapterType: "codex_local", status: "idle" }).returning();
    const [project] = await db.insert(projects).values({ companyId: company!.id, name: "Landing" }).returning();
    await db.insert(projectWorkspaces).values({ companyId: company!.id, projectId: project!.id, name: "primary", repoUrl: "https://github.com/paperclipai/paperclip", defaultRef: "main", isPrimary: true });
    const [issue] = await db.insert(issues).values({ companyId: company!.id, projectId: project!.id, assigneeAgentId: agent!.id, identifier: "LANDING-1", title: "Deliverable", status: "done", priority: "medium", deliveryRequirement: "repository_delivery" }).returning();
    return issue!;
  }
  async function closeAudit(issue: typeof issues.$inferSelect, details: Record<string, unknown>, action = "issue.done_transition_tier1_close") {
    await db.insert(activityLog).values({ companyId: issue.companyId, actorType: "system", actorId: "done-transition-guard", action, entityType: "issue", entityId: issue.id, details, createdAt: now });
  }
  const service = () => createDoneCloseLandingBackstopService(db, { sweepIntervalMs: 0, now: () => now, wakeup });
  async function stored(id: string) {
    const [issue] = await db.select().from(issues).where(eq(issues.id, id));
    return issue!;
  }

  it("allows a healthy unarmed close and retains the proven mode beyond the reason cap", async () => {
    const issue = await seed();
    const result = await evaluateDoneTierDeclaration(db, issue, declaration(`${"No consumer yet. ".repeat(20)}${DELEGATED}`), null, async () => []);
    expect(result).toMatchObject({ allowed: true, tier: "tier1", landing: "landingDelegated" });
    expect(result.reason).not.toContain("landing-delegated");
  });

  it.each(["typed", "legacy"] as const)("%s close wakes only after grace, then stays deduped", async (kind) => {
    const issue = await seed();
    await closeAudit(issue, kind === "typed"
      ? { landingDelegated: true, closeStatusVersion: issue.statusVersion, reason: `Tier 1 declaration found: ${"No consumer yet. ".repeat(20)}`.slice(0, 225) }
      : { reason: `Tier 1 declaration found: ${DELEGATED}` });
    const sweep = service();
    now = new Date(now.getTime() + 2 * 3600000);
    expect((await sweep.sweep()).candidates).toBe(0);
    expect(resolve).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
    expect((await stored(issue.id)).status).toBe("done");
    now = new Date(now.getTime() + 22 * 3600000);
    expect((await sweep.sweep()).escalated).toBe(1);
    expect(wakeup).toHaveBeenCalledExactlyOnceWith(issue.assigneeAgentId, expect.objectContaining({ payload: { issueId: issue.id, mutation: "comment" } }));
    expect(await stored(issue.id)).toMatchObject({ status: "blocked", unblockDescriptor: { owner: "board" } });
    expect((await sweep.sweep()).escalated).toBe(0);
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it.each([
    { action: "issue.done_transition_tier1_close", details: { reason: "Tier 1 declaration found: landed-at-tip merge commit abcdef1234567." } },
    { action: "issue.done_transition_tier2_close", details: { reason: "Tier 2 declaration found", tierForm: "live" } },
  ])("does not revive a delegated close after a later $action", async ({ action, details }) => {
    const issue = await seed();
    await closeAudit(issue, { reason: `Tier 1 declaration found: ${DELEGATED}` });
    now = new Date(now.getTime() + 1000);
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issue.id));
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, issue.id));
    await closeAudit(issue, details, action);
    now = new Date(now.getTime() + 25 * 3600000);
    expect((await service().sweep()).candidates).toBe(0);
    expect(wakeup).not.toHaveBeenCalled();
    expect((await stored(issue.id)).status).toBe("done");
  });

  it("makes a newer delegated close wait its own grace without falling back", async () => {
    const issue = await seed();
    await closeAudit(issue, { landingDelegated: true, closeStatusVersion: issue.statusVersion });
    now = new Date(now.getTime() + 25 * 3600000);
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issue.id));
    const [reclosed] = await db.update(issues).set({ status: "done" }).where(eq(issues.id, issue.id)).returning();
    await closeAudit(issue, { landingDelegated: true, closeStatusVersion: reclosed!.statusVersion });
    expect((await service().sweep()).candidates).toBe(0);
    expect(wakeup).not.toHaveBeenCalled();
    now = new Date(now.getTime() + 25 * 3600000);
    expect((await service().sweep()).escalated).toBe(1);
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it.each([
    { reason: "Tier 1 declaration found: landed-at-tip merge commit abcdef1234567." },
    { reason: `Tier 1 declaration found: ${"No consumer yet. ".repeat(20)}`.slice(0, 225) },
    { reason: "Tier 1 declaration found: no-repository-landing; decision only." },
    { landingDelegated: "true", reason: "Tier 1 declaration found: no consumer yet." },
  ])("does not reinterpret another or ambiguous Tier-1 close: %j", async (details) => {
    const issue = await seed();
    await closeAudit(issue, details);
    now = new Date(now.getTime() + 25 * 3600000);
    expect((await service().sweep()).candidates).toBe(0);
    expect(wakeup).not.toHaveBeenCalled();
    expect((await stored(issue.id)).status).toBe("done");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("bounds escalation per PR across later done cards and repeat sweeps", async () => {
    const issue = await seed();
    await closeAudit(issue, { landingDelegated: true, closeStatusVersion: issue.statusVersion });
    now = new Date(now.getTime() + 25 * 3600000);
    const sweep = service();
    expect((await sweep.sweep()).escalated).toBe(1);
    const [sibling] = await db.insert(issues).values({ companyId: issue.companyId, projectId: issue.projectId, assigneeAgentId: issue.assigneeAgentId, identifier: "LANDING-2", title: "Same carrier", status: "done", priority: "medium", deliveryRequirement: "repository_delivery" }).returning();
    now = new Date(now.getTime() - 25 * 3600000);
    await closeAudit(sibling!, { landingDelegated: true, closeStatusVersion: sibling!.statusVersion });
    now = new Date(now.getTime() + 25 * 3600000);
    expect((await sweep.sweep()).escalated).toBe(0);
    expect((await sweep.sweep()).escalated).toBe(0);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect((await stored(sibling!.id)).status).toBe("done");
  });

  it("does not mask the earlier decision-carried eligibility window", async () => {
    const issue = await seed();
    await closeAudit(issue, { reason: "open_linked_prs_decision_carried:1" }, "issue.done_transition_guard_skipped");
    now = new Date(now.getTime() + 1000);
    await closeAudit(issue, { landingDelegated: true, closeStatusVersion: issue.statusVersion });
    now = new Date(now.getTime() + 2 * 3600000);
    expect((await service().sweep()).candidates).toBe(1);
    expect(resolve).toHaveBeenCalledOnce();
    expect(wakeup).not.toHaveBeenCalled();
    expect((await stored(issue.id)).status).toBe("done");
  });

  it("keeps the decision-carried aging control unchanged", async () => {
    const issue = await seed();
    await closeAudit(issue, { reason: "open_linked_prs_decision_carried:1" }, "issue.done_transition_guard_skipped");
    now = new Date(now.getTime() + 25 * 3600000);
    const sweep = service();
    expect((await sweep.sweep()).escalated).toBe(1);
    expect((await sweep.sweep()).escalated).toBe(0);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect((await stored(issue.id)).status).toBe("blocked");
  });
});
