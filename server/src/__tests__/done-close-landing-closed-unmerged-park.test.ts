import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, companies, createDb, issueComments, issues, projects, projectWorkspaces } from "@paperclipai/db";
import { createDoneCloseLandingBackstopService } from "../services/done-close-landing-backstop.js";
import type { ExternalObjectResolveResult } from "../services/external-objects.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// SUP-26042: the closed-unmerged park and its rediscovery against a real
// database and the real issue service, so the compare-and-set under the row
// lock is the production one. Only GitHub (linked PRs, the live PR
// snapshot, tokens and the compare API) is scripted.

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = "/tmp/paperclip-test-home";
  process.env.PAPERCLIP_INSTANCE_ID = "vitest";
  process.env.PAPERCLIP_LOG_DIR = "/tmp/paperclip-test-home/logs";
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

vi.mock("../services/issue-assignment-wakeup.js", () => ({
  queueIssueAssignmentWakeup: vi.fn(),
}));

const mockResolveLinkedPullRequestsWithState = vi.hoisted(() => vi.fn());
vi.mock("../services/merge-arming.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/merge-arming.js")>()),
  resolveLinkedPullRequestsWithState: mockResolveLinkedPullRequestsWithState,
  resolveGitHubTokenCandidatesForRepo: vi.fn().mockResolvedValue([{ token: "token" }]),
}));

const mockGhFetch = vi.hoisted(() => vi.fn());
vi.mock("../services/github-fetch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/github-fetch.js")>()),
  ghFetch: mockGhFetch,
}));

const mockResolve = vi.hoisted(() => vi.fn());
vi.mock("../services/github-external-object-provider.js", () => ({
  createGitHubExternalObjectProvider: () => ({
    detector: {},
    resolvers: [{ providerKey: "github", objectType: "pull_request", resolve: mockResolve }],
  }),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

const PR_KEY = "paperclipai/paperclip#3158";
const DAY_MS = 24 * 60 * 60 * 1000;

function snapshot(state: "closed" | "merged" | "open"): ExternalObjectResolveResult {
  const lifecycle =
    state === "merged"
      ? { state: "closed", merged: true, merged_at: "2026-08-18T20:34:57Z" }
      : state === "closed"
        ? { state: "closed", merged: false, closed_at: "2026-08-18T20:34:57Z" }
        : { state: "open", merged: false, draft: false };
  const data = {
    ...lifecycle,
    headRef: "LANDING-1-branch",
    headRepoFullName: "paperclipai/paperclip",
    merge_commit_sha: "a".repeat(40),
  };
  return { ok: true, snapshot: { statusKey: state, data } } as unknown as ExternalObjectResolveResult;
}

describeEmbeddedPostgres("SUP-26042 closed-unmerged park races (real database)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-done-close-park-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  beforeEach(() => {
    mockGhFetch.mockReset();
    compareAheadBy(0);
    mockResolve.mockReset();
    mockResolveLinkedPullRequestsWithState.mockReset();
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([{
      id: "eo-3158",
      owner: "paperclipai",
      repo: "paperclip",
      number: 3158,
      nodeId: null,
      headRefName: "SUP-branch",
      displayName: PR_KEY,
      title: null,
      cachedState: "closed",
      lastErrorCode: null,
      reviewDecision: null,
    }]);
  });

  function compareAheadBy(aheadBy: number) {
    mockGhFetch.mockImplementation(async (url: string) => new Response(JSON.stringify(
      url.includes("/compare/")
        ? { ahead_by: aheadBy, status: aheadBy === 0 ? "behind" : "diverged" }
        : { object: { sha: "b".repeat(40) } },
    ), { status: 200 }));
  }

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => tempDb?.cleanup());

  async function seedDoneCard() {
    const company = await db.insert(companies).values({
      name: "Landing Company",
      issuePrefix: `L${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`,
    }).returning().then((rows) => rows[0]!);
    const project = await db.insert(projects).values({ companyId: company.id, name: "Landing" })
      .returning().then((rows) => rows[0]!);
    await db.insert(projectWorkspaces).values({
      companyId: company.id,
      projectId: project.id,
      name: "primary",
      repoUrl: "https://github.com/paperclipai/paperclip",
      defaultRef: "main",
      isPrimary: true,
    });
    const issue = await db.insert(issues).values({
      companyId: company.id,
      projectId: project.id,
      identifier: "LANDING-1",
      title: "Delivered card",
      status: "done",
      priority: "medium",
      deliveryRequirement: "repository_delivery",
    }).returning().then((rows) => rows[0]!);
    await db.insert(activityLog).values({
      companyId: company.id,
      actorType: "system",
      actorId: "system:done-transition-guard",
      action: "issue.done_transition_guard_skipped",
      entityType: "issue",
      entityId: issue.id,
      details: { reason: "open_linked_prs_decision_carried:1", skipReason: "open_linked_prs_decision_carried:1" },
      createdAt: new Date(Date.now() - 3 * DAY_MS),
    });
    return issue;
  }

  const sweep = () => createDoneCloseLandingBackstopService(db, { sweepIntervalMs: 0 }).sweep();

  async function readCard(id: string) {
    return db.select().from(issues).where(eq(issues.id, id)).then((rows) => rows[0]!);
  }

  async function actions(id: string, action: string) {
    return db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, id), eq(activityLog.action, action)));
  }

  async function backstopComments(id: string) {
    const rows = await db.select().from(issueComments).where(eq(issueComments.issueId, id));
    return rows.filter((row) => row.body.startsWith("[Done-close landing]"));
  }

  it("negative control: an unchanged done card is parked with a board descriptor, then audited", async () => {
    const issue = await seedDoneCard();
    mockResolve.mockResolvedValue(snapshot("closed"));

    const result = await sweep();

    expect(result.failed).toBe(1);
    const card = await readCard(issue.id);
    expect(card.status).toBe("blocked");
    expect(card.unblockDescriptor).toMatchObject({ owner: "board" });
    expect(card.unblockDescriptor?.action).toContain(`Re-open and merge ${PR_KEY}`);
    expect(await actions(issue.id, "issue.done_close_landing_failed")).toHaveLength(1);
    expect(await backstopComments(issue.id)).toHaveLength(1);
  });

  it("F1: a card reopened after discovery is not overwritten by the stale sweep", async () => {
    const issue = await seedDoneCard();
    let calls = 0;
    mockResolve.mockImplementation(async () => {
      calls += 1;
      // The second read is the pre-park re-measure. The board reopens the card
      // first, so the park's compare-and-set token is stale.
      if (calls === 2) {
        await db.update(issues)
          .set({ status: "in_progress", updatedAt: new Date(Date.now() + 1000) })
          .where(eq(issues.id, issue.id));
      }
      return snapshot("closed");
    });

    const result = await sweep();

    expect(result.failed).toBe(0);
    expect(result.deferred).toBe(1);
    const card = await readCard(issue.id);
    expect(card.status).toBe("in_progress");
    expect(card.unblockDescriptor).toBeNull();
    expect(await actions(issue.id, "issue.done_close_landing_failed")).toHaveLength(0);
    expect(await backstopComments(issue.id)).toHaveLength(0);
  });

  it("F2: a merge between the measurement and the park leaves the card done and unaudited", async () => {
    const issue = await seedDoneCard();
    mockResolve
      .mockResolvedValueOnce(snapshot("closed"))
      .mockResolvedValue(snapshot("merged"));

    const result = await sweep();

    expect(result.deferred).toBe(1);
    const card = await readCard(issue.id);
    expect(card.status).toBe("done");
    expect(await actions(issue.id, "issue.done_close_landing_failed")).toHaveLength(0);
    expect(await backstopComments(issue.id)).toHaveLength(0);
  });

  it("F2: a PR reopened between the measurement and the park leaves the card done", async () => {
    const issue = await seedDoneCard();
    mockResolve
      .mockResolvedValueOnce(snapshot("closed"))
      .mockResolvedValue(snapshot("open"));

    await sweep();

    expect((await readCard(issue.id)).status).toBe("done");
    expect(await actions(issue.id, "issue.done_close_landing_failed")).toHaveLength(0);
  });

  it("F2: the next sweep rediscovers the park and clears it once the PR merged", async () => {
    const issue = await seedDoneCard();
    mockResolve.mockResolvedValue(snapshot("closed"));
    await sweep();
    expect((await readCard(issue.id)).status).toBe("blocked");

    // A merge that lands after the park commit.
    mockResolve.mockResolvedValue(snapshot("merged"));
    const result = await sweep();

    expect(result.candidates).toBe(1);
    expect(result.confirmed).toBe(1);
    const card = await readCard(issue.id);
    expect(card.status).toBe("done");
    expect(card.unblockDescriptor).toBeNull();
    const confirmed = await actions(issue.id, "issue.done_close_landing_confirmed");
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]!.details).toMatchObject({ pr: PR_KEY, parkCleared: true });
    expect(await backstopComments(issue.id)).toHaveLength(2);

    // The cleared card is done again; a further sweep writes nothing new.
    await sweep();
    expect((await readCard(issue.id)).status).toBe("done");
    expect(await actions(issue.id, "issue.done_close_landing_confirmed")).toHaveLength(1);
    expect(await backstopComments(issue.id)).toHaveLength(2);
  });

  it("negative control: a rediscovered park whose PR is still closed stays parked with no new rows", async () => {
    const issue = await seedDoneCard();
    mockResolve.mockResolvedValue(snapshot("closed"));
    await sweep();

    const result = await sweep();

    expect(result.candidates).toBe(1);
    expect(result.confirmed).toBe(0);
    expect((await readCard(issue.id)).status).toBe("blocked");
    expect(await actions(issue.id, "issue.done_close_landing_failed")).toHaveLength(1);
    expect(await actions(issue.id, "issue.done_close_landing_confirmed")).toHaveLength(0);
    expect(await backstopComments(issue.id)).toHaveLength(1);
  });

  it("negative control: a merge that is not on the delivery base keeps the park", async () => {
    const issue = await seedDoneCard();
    mockResolve.mockResolvedValue(snapshot("closed"));
    await sweep();

    compareAheadBy(3);
    mockResolve.mockResolvedValue(snapshot("merged"));
    await sweep();

    expect((await readCard(issue.id)).status).toBe("blocked");
    expect(await actions(issue.id, "issue.done_close_landing_confirmed")).toHaveLength(0);
  });

  it("discovery rediscovers an escalation park past the lookback window", async () => {
    const issue = await seedDoneCard();
    await db.update(activityLog).set({ createdAt: new Date(Date.now() - 30 * DAY_MS) });
    await db.update(issues)
      .set({
        status: "blocked",
        unblockDescriptor: { owner: "board", action: `Manually merge ${PR_KEY} [done-close landing escalation]` },
      })
      .where(eq(issues.id, issue.id));
    mockResolve.mockResolvedValue(snapshot("open"));

    expect((await sweep()).candidates).toBe(1);
  });

  it("a rediscovered park the board changed after discovery is not cleared by the stale sweep", async () => {
    const issue = await seedDoneCard();
    mockResolve.mockResolvedValue(snapshot("closed"));
    await sweep();

    mockResolve.mockImplementation(async () => {
      // The board edits the parked card after discovery read its token.
      await db.update(issues)
        .set({ status: "todo", unblockDescriptor: null, updatedAt: new Date(Date.now() + 1000) })
        .where(eq(issues.id, issue.id));
      return snapshot("merged");
    });
    await sweep();

    expect((await readCard(issue.id)).status).toBe("todo");
    expect(await actions(issue.id, "issue.done_close_landing_confirmed")).toHaveLength(0);
  });
});
