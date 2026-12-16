import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, executionWorkspaces, issueComments, issues, projects, projectWorkspaces } from "@paperclipai/db";
import type { Db, EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import type * as GitHubCredential from "../services/github-credential.js";
import type * as MergeArming from "../services/merge-arming.js";
import { evaluateDoneTierDeclaration } from "../services/done-transition-guard.js";
import { createDoneCloseLandingBackstopService } from "../services/done-close-landing-backstop.js";
import { narrowToDelivered } from "../services/merge-arming.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({ queueIssueAssignmentWakeup: vi.fn() }));
const linked = vi.hoisted(() => vi.fn());
vi.mock("../services/merge-arming.js", async (original) => ({
  ...await original<typeof MergeArming>(),
  resolveLinkedPullRequestsWithState: linked,
}));
vi.mock("../services/github-credential.js", async (original) => ({
  ...await original<typeof GitHubCredential>(),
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
    await db.delete(executionWorkspaces);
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

  it.each([
    { kind: "current typed", versionDifference: 0, eligible: 1 },
    { kind: "stale typed", versionDifference: -1, eligible: 0 },
    { kind: "legacy", versionDifference: 0, eligible: 1 },
  ])("$kind delegation respects grace and close version", async ({ kind, versionDifference, eligible }) => {
    const issue = await seed();
    const details = kind === "legacy"
      ? { reason: `Tier 1 declaration found: ${DELEGATED}` }
      : {
          landingDelegated: true,
          closeStatusVersion: issue.statusVersion + versionDifference,
          reason: "Tier 1 declaration found: no consumer yet.",
        };
    await closeAudit(issue, details);
    const [receipt] = await db.select({ createdAt: activityLog.createdAt, details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issue.id), eq(activityLog.action, "issue.done_transition_tier1_close")));
    expect(receipt).toEqual({ createdAt: now, details });

    const sweep = service();
    now = new Date(now.getTime() + 86_399_999);
    expect((await sweep.sweep()).candidates).toBe(0);
    expect(resolve).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
    expect((await stored(issue.id)).status).toBe("done");
    now = new Date(now.getTime() + 1);
    expect(await sweep.sweep()).toMatchObject({ candidates: eligible, escalated: eligible });
    expect(wakeup).toHaveBeenCalledTimes(eligible);
    if (eligible) {
      expect(wakeup).toHaveBeenCalledWith(issue.assigneeAgentId, expect.objectContaining({ payload: { issueId: issue.id, mutation: "comment" } }));
      expect(await stored(issue.id)).toMatchObject({ status: "blocked", unblockDescriptor: { owner: "board" } });
    } else {
      expect(resolve).not.toHaveBeenCalled();
      expect((await stored(issue.id)).status).toBe("done");
    }
    expect((await sweep.sweep()).escalated).toBe(0);
    expect(wakeup).toHaveBeenCalledTimes(eligible);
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

  it.each(["typed", "legacy"] as const)("makes a newer %s delegated close wait its own grace without falling back", async (kind) => {
    const issue = await seed();
    await closeAudit(issue, kind === "typed"
      ? { landingDelegated: true, closeStatusVersion: issue.statusVersion }
      : { reason: DELEGATED });
    now = new Date(now.getTime() + 25 * 3600000);
    await db.update(issues).set({ status: "todo", statusVersion: issue.statusVersion + 1 }).where(eq(issues.id, issue.id));
    const [reclosed] = await db.update(issues).set({ status: "done", statusVersion: issue.statusVersion + 2 }).where(eq(issues.id, issue.id)).returning();
    await closeAudit(reclosed!, kind === "typed"
      ? { landingDelegated: true, closeStatusVersion: reclosed!.statusVersion }
      : { reason: DELEGATED });
    const sweep = service();
    expect((await sweep.sweep()).candidates).toBe(0);
    expect(resolve).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
    now = new Date(now.getTime() + 24 * 3600000 - 1);
    expect((await sweep.sweep()).candidates).toBe(0);
    expect(resolve).not.toHaveBeenCalled();
    now = new Date(now.getTime() + 1);
    expect((await sweep.sweep()).escalated).toBe(1);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect((await stored(issue.id)).status).toBe("blocked");
  });

  it("does not revive typed debt after a board reopen and reclose without a new tier audit", async () => {
    const issue = await seed();
    await closeAudit(issue, { landingDelegated: true, closeStatusVersion: issue.statusVersion });
    await db.update(issues).set({ status: "todo", statusVersion: issue.statusVersion + 1 }).where(eq(issues.id, issue.id));
    await db.update(issues).set({ status: "done", statusVersion: issue.statusVersion + 2 }).where(eq(issues.id, issue.id));
    now = new Date(now.getTime() + 25 * 3600000);
    expect((await service().sweep()).candidates).toBe(0);
    expect(resolve).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
    expect((await stored(issue.id)).status).toBe("done");
  });

  it.each([{}, { closeStatusVersion: -1 }])("rejects a typed close without matching version provenance: %j", async (details) => {
    const issue = await seed();
    await closeAudit(issue, { landingDelegated: true, ...details });
    now = new Date(now.getTime() + 25 * 3600000);
    expect((await service().sweep()).candidates).toBe(0);
    expect(resolve).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
    expect((await stored(issue.id)).status).toBe("done");
  });

  it.each(["issue.done_transition_tier1_close", "issue.done_transition_tier2_close"])("lets a fresh nondelegated %s supersede aged legacy debt", async (action) => {
    const issue = await seed();
    await closeAudit(issue, { reason: DELEGATED });
    now = new Date(now.getTime() + 25 * 3600000);
    await closeAudit(issue, { reason: "Landed and verified." }, action);
    const sweep = service();
    expect((await sweep.sweep()).candidates).toBe(0);
    expect(resolve).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
    expect((await stored(issue.id)).status).toBe("done");
    now = new Date(now.getTime() + 25 * 3600000);
    expect((await sweep.sweep()).candidates).toBe(0);
    expect(wakeup).not.toHaveBeenCalled();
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

  it("bounds each shared PR across multi-PR done cards and repeat sweeps", async () => {
    const issue = await seed();
    const carrier = (await linked())[0]!;
    linked.mockResolvedValue([carrier, { ...carrier, id: "eo-second", number: 3159, displayName: "paperclipai/paperclip#3159" }]);
    await closeAudit(issue, { landingDelegated: true, closeStatusVersion: issue.statusVersion });
    now = new Date(now.getTime() + 25 * 3600000);
    const sweep = service();
    expect((await sweep.sweep()).escalated).toBe(2);
    expect(wakeup).toHaveBeenCalledTimes(2);
    const [sibling] = await db.insert(issues).values({ companyId: issue.companyId, projectId: issue.projectId, assigneeAgentId: issue.assigneeAgentId, identifier: "LANDING-2", title: "Same carriers", status: "done", priority: "medium", deliveryRequirement: "repository_delivery" }).returning();
    now = new Date(now.getTime() - 25 * 3600000);
    await closeAudit(sibling!, { landingDelegated: true, closeStatusVersion: sibling!.statusVersion });
    now = new Date(now.getTime() + 25 * 3600000);
    expect((await sweep.sweep()).escalated).toBe(0);
    expect((await sweep.sweep()).escalated).toBe(0);
    expect(wakeup).toHaveBeenCalledTimes(2);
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

  it.each(["issue.done_transition_tier1_close", "issue.done_transition_tier2_close"])("does not let a nondelegated %s mask decision-carried eligibility", async (action) => {
    const issue = await seed();
    await closeAudit(issue, { reason: "open_linked_prs_decision_carried:1" }, "issue.done_transition_guard_skipped");
    now = new Date(now.getTime() + 1000);
    await closeAudit(issue, { reason: "Landed and verified." }, action);
    now = new Date(now.getTime() + 2 * 3600000);
    expect((await service().sweep()).candidates).toBe(1);
    expect(resolve).toHaveBeenCalledOnce();
    expect(wakeup).not.toHaveBeenCalled();
    expect((await stored(issue.id)).status).toBe("done");
  });

  it("accepts a legacy word boundary after a hyphen", async () => {
    const issue = await seed();
    await closeAudit(issue, { reason: "my-landing-delegated" });
    now = new Date(now.getTime() + 25 * 3600000);
    expect((await service().sweep()).escalated).toBe(1);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect((await stored(issue.id)).status).toBe("blocked");
  });

  it("does not match a wrong-case legacy marker", async () => {
    const issue = await seed();
    await closeAudit(issue, { reason: "LANDING-DELEGATED" });
    now = new Date(now.getTime() + 25 * 3600000);
    expect((await service().sweep()).candidates).toBe(0);
    expect(resolve).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("confirms a merged carrier without a wake or blocked park", async () => {
    const issue = await seed();
    await closeAudit(issue, { landingDelegated: true, closeStatusVersion: issue.statusVersion });
    resolve.mockResolvedValue({ ok: true, snapshot: {
      statusKey: "merged", statusCategory: "closed", statusTone: "success",
      data: { state: "closed", merged: true, merged_at: "2026-12-13T13:00:00Z", merge_commit_sha: HEAD },
    } });
    now = new Date(now.getTime() + 25 * 3600000);
    expect((await service().sweep()).confirmed).toBe(1);
    expect(wakeup).not.toHaveBeenCalled();
    expect((await stored(issue.id)).status).toBe("done");
  });

  describe("open linked PR disposition", () => {
    const reportAction = "issue.done_close_landing_cross_repo_reported";
    const branch = "LANDING-1-branch";
    const deliveryRepo = "paperclipai/paperclip";

    beforeEach(() => {
      vi.stubEnv("DONE_CLOSE_LANDING_GRACE_MS", undefined);
      vi.stubEnv("DONE_CLOSE_LANDING_REENQUEUE_GRACE_MS", undefined);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    async function reportsFor(companyId: string, issueId: string) {
      return db.select({ details: activityLog.details }).from(activityLog).where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityId, issueId),
        eq(activityLog.action, reportAction),
      ));
    }

    function snapshot(state: "open" | "merged", headRef: string) {
      return { ok: true, snapshot: {
        statusKey: state, statusCategory: state === "merged" ? "closed" : "open", statusTone: "muted",
        data: { state: state === "merged" ? "closed" : "open", merged: state === "merged", draft: false, headRef },
      } };
    }

    async function bindWorkspace(issue: typeof issues.$inferSelect) {
      const [workspace] = await db.insert(executionWorkspaces).values({
        companyId: issue.companyId,
        projectId: issue.projectId,
        sourceIssueId: issue.id,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: branch,
        branchName: branch,
        repoUrl: `https://github.com/${deliveryRepo}`,
      }).returning();
      await db.update(issues).set({ executionWorkspaceId: workspace!.id }).where(eq(issues.id, issue.id));
    }

    function link(repository: string, number: number, headRefName: string) {
      const [owner, repo] = repository.split("/");
      return {
        id: `eo-${number}`, owner, repo, number, headRefName, displayName: `${repository}#${number}`,
        title: null, nodeId: null, cachedState: "open", lastErrorCode: null, reviewDecision: null,
      };
    }

    const cases = [
      { name: "different repository plus merged delivery", repository: "paperclipai/other", merged: true, foreign: true, prior: null },
      { name: "different owner alone", repository: "other/paperclip", merged: false, foreign: true, prior: null },
      { name: "same repository with different case and wrong branch", repository: "PaperclipAI/Paperclip", merged: false, foreign: false, prior: null },
      { name: "same link reported for a sibling card", repository: "paperclipai/other", merged: false, foreign: true, prior: "sibling" },
      { name: "same link reported under another company", repository: "paperclipai/other", merged: false, foreign: true, prior: "other company" },
    ] as const;

    it.each(cases)("$name", async ({ repository, merged, foreign, prior }) => {
      const issue = await seed();
      await bindWorkspace(issue);
      await closeAudit(issue, { reason: "open_linked_prs_decision_carried:1" }, "issue.done_transition_guard_skipped");
      const pr = link(repository, 3159, foreign ? branch : "LANDING-2-branch");
      const sibling = merged ? [link(deliveryRepo, 3158, branch)] : [];
      const duplicate = prior === null && foreign && !merged ? [link(repository.toUpperCase(), 3159, branch)] : [];
      linked.mockResolvedValue([pr, ...duplicate, ...sibling]);
      resolve.mockImplementation(async ({ object }: { object: { externalId: string } }) =>
        object.externalId.endsWith("#pull/3158") ? snapshot("merged", branch) : snapshot("open", pr.headRefName),
      );
      if (prior) {
        const [sibling] = prior === "sibling"
          ? await db.insert(issues).values({ companyId: issue.companyId, title: "Sibling" }).returning({ id: issues.id })
          : [];
        const [otherCompany] = prior === "other company"
          ? await db.insert(companies).values({ name: "Other company", issuePrefix: "OTHER" }).returning({ id: companies.id })
          : [];
        const receiptCompanyId = otherCompany?.id ?? issue.companyId;
        const receiptIssueId = sibling?.id ?? issue.id;
        await db.insert(activityLog).values({
          companyId: receiptCompanyId,
          actorType: "system", actorId: "system:done-close-landing-backstop",
          action: reportAction, entityType: "issue",
          entityId: receiptIssueId,
          details: { pr: pr.displayName },
        });
        expect(await reportsFor(receiptCompanyId, receiptIssueId)).toEqual([{ details: { pr: pr.displayName } }]);
        expect(await reportsFor(issue.companyId, issue.id)).toEqual([]);
      }

      now = new Date(now.getTime() + 25 * 3600000);
      const sweep = service();
      expect(await sweep.sweep()).toMatchObject({
        confirmed: Number(merged), escalated: Number(!foreign), reenqueued: 0, failed: 0,
        unarmable: foreign ? [] : [{ pr: pr.displayName, reason: expect.stringContaining("is not this card's delivery branch") }],
      });
      const card = await stored(issue.id);
      expect(card.status).toBe(foreign ? "done" : "blocked");
      if (foreign) expect(card.unblockDescriptor).toEqual(issue.unblockDescriptor);
      else expect(card.unblockDescriptor).toMatchObject({ owner: "board", action: expect.stringContaining(branch) });
      expect(wakeup).toHaveBeenCalledTimes(Number(!foreign));
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id));
      expect(comments).toHaveLength(Number(!foreign));

      if (foreign) {
        linked.mockResolvedValue([link(repository.toUpperCase(), 3159, branch), ...sibling]);
        expect(await sweep.sweep()).toMatchObject({ confirmed: 0, escalated: 0, reenqueued: 0, unarmable: [] });
      }
      const reports = (await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id)))
        .filter((row) => row.companyId === issue.companyId && row.action === reportAction);
      expect(reports.map(({ entityId, details }) => ({ entityId, details }))).toEqual(foreign ? [{
        entityId: issue.id,
        details: expect.objectContaining({
          pr: pr.displayName, headRepo: repository, deliveryRepo, disposition: "cross_repo_report_only",
        }),
      }] : []);
    });

    it.each([
      { age: 86_399_999, confirmed: 0, deferred: 2, reports: [] },
      { age: 86_400_000, confirmed: 1, deferred: 0, reports: ["other/paperclip#3159"] },
      { age: 86_400_001, confirmed: 1, deferred: 0, reports: ["other/paperclip#3159"] },
    ])("dispositions own and foreign merged PRs at close age $age ms", async ({ age, confirmed, deferred, reports }) => {
      const issue = await seed();
      await bindWorkspace(issue);
      await closeAudit(issue, { reason: "open_linked_prs_decision_carried:1" }, "issue.done_transition_guard_skipped");
      linked.mockResolvedValue([link("other/paperclip", 3159, branch), link(deliveryRepo, 3158, branch)]);
      resolve.mockResolvedValue(snapshot("merged", branch));

      now = new Date(now.getTime() + age);
      expect(await service().sweep()).toMatchObject({
        candidates: 1, confirmed, deferred, escalated: 0, reenqueued: 0, failed: 0, unarmable: [],
      });
      expect((await reportsFor(issue.companyId, issue.id)).map((row) => row.details?.pr)).toEqual(reports);
      expect((await stored(issue.id)).status).toBe("done");
      expect(wakeup).not.toHaveBeenCalled();
    });

    it.each([
      { liveHead: "", reason: "merge arming lane is closed for this company" },
      { liveHead: "LANDING-2-branch", reason: "is not this card's delivery branch" },
    ])("uses only a nonempty live branch identity: $reason", async ({ liveHead, reason }) => {
      const issue = await seed();
      await bindWorkspace(issue);
      await closeAudit(issue, { reason: "open_linked_prs_decision_carried:1" }, "issue.done_transition_guard_skipped");
      linked.mockResolvedValue([link(deliveryRepo, 3158, branch)]);
      resolve.mockResolvedValue(snapshot("open", liveHead));

      now = new Date(now.getTime() + 86_400_000);
      const result = await service().sweep();
      expect(result).toMatchObject({ escalated: 1, reenqueued: 0 });
      expect(result.unarmable).toEqual([{
        identifier: "LANDING-1", pr: "paperclipai/paperclip#3158", reason: expect.stringContaining(reason),
      }]);
      expect(await reportsFor(issue.companyId, issue.id)).toEqual([]);
      expect(await stored(issue.id)).toMatchObject({ status: "blocked", unblockDescriptor: { owner: "board" } });
      expect(wakeup).toHaveBeenCalledTimes(1);
    });

    it.each([
      { name: "two new PRs in one foreign repository", history: null, reports: ["other/paperclip#3159", "other/paperclip#3160"] },
      { name: "uppercase historical PR and new PR in one foreign repository", history: "OTHER/PAPERCLIP#3159", reports: ["OTHER/PAPERCLIP#3159", "other/paperclip#3160"] },
    ])("keeps each foreign PR number distinct: $name", async ({ history, reports }) => {
      const issue = await seed();
      await bindWorkspace(issue);
      await closeAudit(issue, { reason: "open_linked_prs_decision_carried:1" }, "issue.done_transition_guard_skipped");
      if (history) {
        await db.insert(activityLog).values({
          companyId: issue.companyId,
          actorType: "system", actorId: "system:done-close-landing-backstop",
          action: reportAction, entityType: "issue", entityId: issue.id, details: { pr: history },
        });
        expect(await reportsFor(issue.companyId, issue.id)).toEqual([{ details: { pr: history } }]);
      }
      linked.mockResolvedValue([link("other/paperclip", 3159, branch), link("other/paperclip", 3160, branch)]);
      resolve.mockResolvedValue(snapshot("open", branch));

      now = new Date(now.getTime() + 86_400_000);
      expect(await service().sweep()).toMatchObject({ confirmed: 0, escalated: 0, reenqueued: 0, unarmable: [] });
      expect((await reportsFor(issue.companyId, issue.id)).map((row) => row.details?.pr).sort()).toEqual(reports);
      expect(wakeup).not.toHaveBeenCalled();
    });

    it.each([
      { name: "open foreign citation", repository: "other/paperclip", number: 3159, state: "open", escalated: 0, reports: ["other/paperclip#3159"] },
      { name: "merged foreign citation", repository: "other/paperclip", number: 3159, state: "merged", escalated: 0, reports: ["other/paperclip#3159"] },
      { name: "own exact PR", repository: "paperclipai/paperclip", number: 3158, state: "open", escalated: 1, reports: [] },
    ] as const)("uses the bound PR repository for the $name", async ({ repository, number, state, escalated, reports }) => {
      const issue = await seed();
      await bindWorkspace(issue);
      await db.update(issues).set({ executionState: { delivery: {
        branch,
        headSha: HEAD,
        repo: { owner: "paperclipai", repo: "paperclip" },
        prNumber: 3158,
        prUrl: "https://github.com/paperclipai/paperclip/pull/3158",
        sourceIssueId: issue.id,
      } } }).where(eq(issues.id, issue.id));
      await closeAudit(issue, { reason: "open_linked_prs_decision_carried:1" }, "issue.done_transition_guard_skipped");
      const cited = link(repository, number, branch);
      linked.mockResolvedValue([cited]);
      resolve.mockResolvedValue(snapshot(state, branch));

      expect(await narrowToDelivered(db, issue.companyId, issue.id, [cited])).toMatchObject({
        outcome: "narrowed",
        delivered: [{ owner: "paperclipai", repo: "paperclip", number: 3158 }],
      });
      now = new Date(now.getTime() + 86_400_000);
      expect(await service().sweep()).toMatchObject({
        confirmed: 0, escalated, reenqueued: 0,
        unarmable: escalated ? [{ pr: "paperclipai/paperclip#3158" }] : [],
      });
      expect((await reportsFor(issue.companyId, issue.id)).map((row) => row.details?.pr)).toEqual(reports);
      expect((await stored(issue.id)).status).toBe(escalated ? "blocked" : "done");
      expect(wakeup).toHaveBeenCalledTimes(escalated);
    });

    it("does not confirm a reported foreign PR after it merges", async () => {
      const issue = await seed();
      await bindWorkspace(issue);
      await closeAudit(issue, { reason: "open_linked_prs_decision_carried:1" }, "issue.done_transition_guard_skipped");
      const foreign = link("paperclipai/other", 3159, branch);
      const own = link(deliveryRepo, 3158, branch);
      linked.mockResolvedValue([foreign, own]);
      let foreignMerged = false;
      resolve.mockImplementation(async ({ object }: { object: { externalId: string } }) => {
        const merged = object.externalId.endsWith("#pull/3158") ||
          (foreignMerged && object.externalId.endsWith("#pull/3159"));
        return { ok: true, snapshot: {
          statusKey: merged ? "merged" : "open", statusCategory: merged ? "closed" : "open", statusTone: "muted",
          data: { state: merged ? "closed" : "open", merged, draft: false, headRef: branch },
        } };
      });

      now = new Date(now.getTime() + 25 * 3600000);
      const sweep = service();
      expect(await sweep.sweep()).toMatchObject({ confirmed: 1, escalated: 0, reenqueued: 0, unarmable: [] });

      foreignMerged = true;
      expect(await sweep.sweep()).toMatchObject({ confirmed: 0, escalated: 0, reenqueued: 0, unarmable: [] });
      const confirmations = (await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id)))
        .filter((row) => row.action === "issue.done_close_landing_confirmed");
      expect(confirmations.map((row) => (row.details as { pr?: string }).pr)).toEqual([`${deliveryRepo}#3158`]);
      const reports = (await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id)))
        .filter((row) => row.action === reportAction);
      expect(reports).toHaveLength(1);
    });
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
