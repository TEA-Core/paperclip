import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, companies, createDb, issueComments, issues, projects, projectWorkspaces } from "@paperclipai/db";
import type { Db, EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import type * as MergeArming from "../services/merge-arming.js";
import { createDoneCloseLandingBackstopService } from "../services/done-close-landing-backstop.js";
import type { ExternalObjectResolveResult } from "../services/external-objects.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({ queueIssueAssignmentWakeup: vi.fn() }));
const linked = vi.hoisted(() => vi.fn());
vi.mock("../services/merge-arming.js", async (original) => ({
  ...await original<typeof MergeArming>(),
  resolveLinkedPullRequestsWithState: linked,
}));
const resolve = vi.hoisted(() => vi.fn());
vi.mock("../services/github-external-object-provider.js", () => ({
  createGitHubExternalObjectProvider: () => ({
    resolvers: [{ objectType: "pull_request", resolve }],
  }),
}));

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;
const PR = "paperclipai/paperclip#3158";
function snapshot(state: "closed" | "merged" | "open", draft = false): ExternalObjectResolveResult {
  return { ok: true, snapshot: {
    statusKey: state,
    statusCategory: "closed",
    statusTone: "muted",
    data: {
      state: state === "open" ? "open" : "closed", merged: state === "merged", draft,
      headRef: "LANDING-1-branch", headRepoFullName: "paperclipai/paperclip",
    },
  } } as ExternalObjectResolveResult;
}

describeDatabase("closed-unmerged park with real issue CAS", () => {
  let db: Db;
  let temp: EmbeddedPostgresTestDatabase;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("landing-park-");
    db = createDb(temp.connectionString);
  }, 30000);
  afterAll(async () => { await temp?.cleanup(); });
  beforeEach(() => {
    resolve.mockReset().mockResolvedValue(snapshot("closed"));
    linked.mockReset().mockResolvedValue([{
      id: "eo", owner: "paperclipai", repo: "paperclip", number: 3158,
      nodeId: null, headRefName: "LANDING-1-branch", displayName: PR,
      title: null, cachedState: "closed", lastErrorCode: null, reviewDecision: null,
    }]);
  });
  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });
  async function seed() {
    const [company] = await db.insert(companies).values({ name: "Landing", issuePrefix: `L${randomUUID().slice(0, 6)}` }).returning();
    const [project] = await db.insert(projects).values({ companyId: company!.id, name: "Landing" }).returning();
    await db.insert(projectWorkspaces).values({ companyId: company!.id, projectId: project!.id, name: "primary", repoUrl: "https://github.com/paperclipai/paperclip", defaultRef: "main", isPrimary: true });
    const [issue] = await db.insert(issues).values({ companyId: company!.id, projectId: project!.id, identifier: "LANDING-1", title: "Deliverable", status: "done", priority: "medium", deliveryRequirement: "repository_delivery" }).returning();
    await db.insert(activityLog).values({ companyId: company!.id, actorType: "system", actorId: "system:done-transition-guard", action: "issue.done_transition_guard_skipped", entityType: "issue", entityId: issue!.id, details: { reason: "open_linked_prs_decision_carried:1" }, createdAt: new Date(Date.now() - 3 * 86400000) });
    return issue!;
  }
  const sweep = () => createDoneCloseLandingBackstopService(db, { sweepIntervalMs: 0 }).sweep();
  async function read(id: string) {
    const [issue] = await db.select().from(issues).where(eq(issues.id, id));
    return issue!;
  }
  async function reports(id: string) {
    const audits = await db.select().from(activityLog).where(and(eq(activityLog.entityId, id), eq(activityLog.action, "issue.done_close_landing_failed")));
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, id));
    return { audits: audits.length, comments: comments.filter((comment) => comment.body.startsWith("[Done-close landing]")).length };
  }
  it("parks an unchanged own card and does not rediscover or clear the closed park", async () => {
    const issue = await seed();
    expect((await sweep()).failed).toBe(1);
    const card = await read(issue.id);
    expect(card.status).toBe("blocked");
    expect(card.unblockDescriptor).toMatchObject({ owner: "board" });
    expect(card.unblockDescriptor?.action).toContain(`Re-open and merge ${PR}`);
    expect(await reports(issue.id)).toEqual({ audits: 1, comments: 1 });
    resolve.mockResolvedValue(snapshot("merged"));
    expect((await sweep()).candidates).toBe(0);
    expect((await read(issue.id)).unblockDescriptor).toEqual(card.unblockDescriptor);
  });
  it("preserves a board reopen made after discovery", async () => {
    const issue = await seed();
    let calls = 0;
    resolve.mockImplementation(async () => {
      if (++calls === 2) await db.update(issues).set({ status: "in_progress", updatedAt: new Date(Date.now() + 1000) }).where(eq(issues.id, issue.id));
      return snapshot("closed");
    });
    expect(await sweep()).toMatchObject({ deferred: 1, failed: 0 });
    expect((await read(issue.id)).status).toBe("in_progress");
    expect(await reports(issue.id)).toEqual({ audits: 0, comments: 0 });
  });
  it("preserves a board reopen made while parking a draft", async () => {
    const issue = await seed();
    linked.mockResolvedValue([{
      id: "eo", owner: "paperclipai", repo: "paperclip", number: 3158,
      nodeId: null, headRefName: "LANDING-1-branch", displayName: PR,
      title: null, cachedState: "open", draft: true, lastErrorCode: null, reviewDecision: null,
    }]);
    let calls = 0;
    resolve.mockImplementation(async () => {
      if (++calls === 2) await db.update(issues).set({ status: "in_progress", updatedAt: new Date(Date.now() + 1000) }).where(eq(issues.id, issue.id));
      return snapshot("open", true);
    });
    expect(await sweep()).toMatchObject({ deferred: 1, draftStranded: 0 });
    expect((await read(issue.id)).status).toBe("in_progress");
    expect(await reports(issue.id)).toEqual({ audits: 0, comments: 0 });
  });
  it.each(["merged", "open"] as const)("defers a provider transition to %s before the write", async (state) => {
    const issue = await seed();
    resolve.mockResolvedValueOnce(snapshot("closed")).mockResolvedValue(snapshot(state));
    expect(await sweep()).toMatchObject({ deferred: 1, failed: 0 });
    expect((await read(issue.id)).status).toBe("done");
    expect(await reports(issue.id)).toEqual({ audits: 0, comments: 0 });
  });
});
