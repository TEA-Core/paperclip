import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  companies,
  createDb,
  executionWorkspaces,
  externalObjectMentions,
  externalObjects,
  issueDeliveryReceipts,
  issueWorkProducts,
  issues,
  projectWorkspaces,
  projects,
  type Db,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { armMergeOnApproval as armMergeOnApprovalReal, closingHeadTiming, enableAutoMerge, isGitHubTokenResolution, publishApprovalStatus, readCardClosingHead, resolveLinkedPullRequests, shouldPublishApprovalStatus, type MergeArmingDecision } from "../services/merge-arming.js";
import { disarmTiming, retryPendingAutoMergeDisarms } from "../services/auto-merge-disarm.js";
import { GITHUB_APP_PRIVATE_KEY_SECRET_NAME } from "../services/github-credential.js";
// The arm gate names the head it is written to. These cases do not model a head read, so an arm that names none is given one;
// the case about an unbound arm passes `{}` itself and models the read.
const armMergeOnApproval: typeof armMergeOnApprovalReal = (db, companyId, issueId, decision, pr, options) =>
  armMergeOnApprovalReal(db, companyId, issueId, decision, pr, options ?? { expectedHeadOid: "d".repeat(40) });

const mockResolveSecretValue = vi.hoisted(() => vi.fn());
const mockGetByName = vi.hoisted(() => vi.fn());
const mockGhFetch = vi.hoisted(() => vi.fn());

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({
    getByName: mockGetByName,
    resolveSecretValue: mockResolveSecretValue,
  }),
}));

vi.mock("../services/github-fetch.js", () => ({
  ghFetch: (url: string, init?: RequestInit) => {
    // These legacy actuator cases exercise their named GitHub operation, not
    // release-assurance markers. Give the shared gate an observable empty
    // comment list without consuming or reordering that operation's fake.
    if (typeof url === "string" && /\/issues\/\d+\/comments\?per_page=100&page=\d+$/.test(url)) {
      return Promise.resolve({ ok: true, status: 200, json: async () => [] } as unknown as Response);
    }
    // The arming actuator writes a `paperclip/arm-gate` status around every enable; GitHub accepts it here, apart from each test's own fake.
    if (typeof url === "string" && /\/statuses\//.test(url) && init?.method === "POST" && String(init.body ?? "").includes('"paperclip/arm-gate"')) {
      return Promise.resolve({ ok: true, status: 201, json: async () => ({ id: 9000 }) } as unknown as Response);
    }
    // An arm that names no head reads the PR's live head for the gate; a fake that does not model that read gets one.
    return Promise.resolve(mockGhFetch(url, init)).catch((error: unknown) => {
      if (typeof url === "string" && /\/pulls\/\d+$/.test(url) && /unmocked|unexpected/i.test(String((error as Error)?.message))) {
        return { ok: true, status: 200, json: async () => ({ head: { sha: "c".repeat(40), ref: "live-head" }, state: "open", draft: false, merged: false }) } as unknown as Response;
      }
      throw error;
    });
  },
  gitHubApiBase: (hostname: string) =>
    hostname === "github.com" ? "https://api.github.com" : `https://${hostname}/api/v3`,
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres merge-arming tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const DECISION: MergeArmingDecision = {
  stageId: "stage-1",
  stageType: "approval",
  outcome: "approved",
  body: "Approved",
};

const REJECTED_DECISION: MergeArmingDecision = {
  stageId: "stage-1",
  stageType: "approval",
  outcome: "rejected",
  body: "Rejected",
};

const CHANGES_REQUESTED_DECISION: MergeArmingDecision = {
  stageId: "stage-1",
  stageType: "approval",
  outcome: "changes_requested",
  body: "Please fix",
};

const GITHUB_TOKEN = "ghp_test_token_value";
const NODE_ID = "PR_node_id_12345";

const APPROVAL_STAGE = { id: "approval-stage-1", type: "approval" as const, approvalsNeeded: 1 };

const APPROVED_STATE = {
  status: "completed",
  completedStageIds: ["approval-stage-1"],
  lastDecisionOutcome: "approved",
  currentStageId: null,
  currentParticipant: null,
  returnAssignee: null,
};

const EXECUTION_POLICY = {
  mode: "normal" as const,
  commentRequired: true,
  stages: [APPROVAL_STAGE],
};

function createMockResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as unknown as Response;
}

function createPRExternalObject(
  companyId: string,
  owner: string,
  repo: string,
  number: number,
  overrides: Partial<{
    state: string;
    draft: boolean;
    node_id: string | null;
    externalId: string;
    headRefName: string | null;
    title: string | null;
  }> = {},
) {
  const externalId = overrides.externalId ?? `${owner}/${repo}#pull/${number}`;
  const data: Record<string, unknown> = {
    state: overrides.state ?? "open",
    draft: overrides.draft ?? false,
  };
  if ("node_id" in overrides) {
    data.node_id = overrides.node_id;
  } else {
    data.node_id = NODE_ID;
  }
  if ("headRefName" in overrides) {
    if (overrides.headRefName !== null) {
      data.headRef = overrides.headRefName;
    }
  } else {
    data.headRef = "some-branch-name";
  }
  if ("title" in overrides) {
    if (overrides.title !== null) {
      data.title = overrides.title;
    }
  }
  return {
    companyId,
    providerKey: "github",
    objectType: "pull_request" as const,
    externalId,
    data,
  };
}

describeEmbeddedPostgres("armMergeOnApproval", () => {
  let db: Db;
  let companyId: string;
  let issueId: string;
  let issueIdentifier: string;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const promptDelays = disarmTiming.promptDelaysMs;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-merge-arming-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    // These cases inspect durable recovery targets, not background prompt timers.
    disarmTiming.promptDelaysMs = [];
    vi.resetAllMocks();

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue(GITHUB_TOKEN);
    mockGhFetch.mockResolvedValue(createMockResponse({}));

    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);

    const companyRows = await db
      .insert(companies)
      .values({
        name: "Test Company",
        issuePrefix: "SUP",
        mergeArmingEnabled: true,
      })
      .returning();
    companyId = companyRows[0]!.id;

    issueId = randomUUID();
    issueIdentifier = `SUP-${Math.floor(Math.random() * 900000) + 100000}`;
    await db
      .insert(issues)
      .values({
        id: issueId,
        companyId,
        title: "Test Issue",
        status: "done",
        identifier: issueIdentifier,
        executionPolicy: EXECUTION_POLICY,
        executionState: APPROVED_STATE,
      });
  });

  afterEach(async () => {
    disarmTiming.promptDelaysMs = promptDelays;
    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  async function insertOwnerIssue(
    overrides: {
      identifier?: string;
      executionPolicy?: Record<string, unknown>;
      executionState?: Record<string, unknown>;
    } = {},
  ) {
    const [ownerIssue] = await db
      .insert(issues)
      .values({
        id: randomUUID(),
        companyId,
        title: "Owner Issue",
        status: "done",
        identifier: overrides.identifier ?? "SUP-12360",
        executionPolicy: overrides.executionPolicy ?? EXECUTION_POLICY,
        executionState: overrides.executionState ?? APPROVED_STATE,
      })
      .returning();
    return ownerIssue!;
  }

  async function insertMention(
    obj: {
      companyId: string;
      providerKey: string;
      objectType: "pull_request";
      externalId: string;
      data: Record<string, unknown>;
      sourceIssueId?: string;
    },
  ) {
    const [externalObj] = await db
      .insert(externalObjects)
      .values(obj)
      .returning();
    await db.insert(externalObjectMentions).values({
      companyId: obj.companyId,
      sourceIssueId: obj.sourceIssueId ?? issueId,
      sourceKind: "comment",
      objectId: externalObj!.id,
      objectType: obj.objectType,
      providerKey: obj.providerKey,
    });
    return externalObj;
  }

  async function insertProjectWithGitHubToken(
    owner: string,
    repo: string,
    projectSecretId: string,
  ) {
    const [projectRow] = await db
      .insert(projects)
      .values({
        id: randomUUID(),
        companyId,
        name: `${owner}/${repo}`,
        status: "in_progress",
        env: {
          GITHUB_TOKEN: { type: "secret_ref", secretId: projectSecretId, version: "latest" },
        },
      })
      .returning();

    await db.insert(projectWorkspaces).values({
      id: randomUUID(),
      companyId,
      projectId: projectRow!.id,
      name: repo,
      repoUrl: `https://github.com/${owner}/${repo}`,
      isPrimary: true,
    });
  }

  describe("guard: only approved decisions arm", () => {
    it("returns skipped:not-approved for rejected outcome", async () => {
      const result = await armMergeOnApproval(db, companyId, issueId, REJECTED_DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("not-approved");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns skipped:not-approved for changes_requested outcome", async () => {
      const result = await armMergeOnApproval(db, companyId, issueId, CHANGES_REQUESTED_DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("not-approved");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });
  });

  describe("skipped:no-pr", () => {
    it("returns skipped:no-pr when no linked external objects exist", async () => {
      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toBe("skipped:no-pr: No linked pull request found");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });
  });

  describe("skipped:ambiguous", () => {
    it("returns skipped:ambiguous when multiple linked open PRs exist", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 1),
      );
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 2),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("skipped:ambiguous");
      expect(result.message).toContain("Multiple linked PRs (2)");
      expect(result.message).toContain("TEA-Core/paperclip#1");
      expect(result.message).toContain("TEA-Core/paperclip#2");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });
  });

  describe("branch-ownership gate", () => {
    it("returns skipped:unowned-branch when PR headRefName does not match SUP-\\d+", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: "main",
        }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("skipped:unowned-branch");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns skipped:unowned-branch when PR headRefName is null", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: null,
        }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("skipped:unowned-branch");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns skipped:not-pr-owner when PR is owned by a different issue", async () => {
      await insertOwnerIssue({
        identifier: "SUP-99999",
        executionState: APPROVED_STATE,
      });

      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: "SUP-99999-some-branch",
        }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("skipped:not-pr-owner");
      expect(result.message).toContain("SUP-99999");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns skipped:owner-not-approved when owning issue has incomplete stages", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      await db
        .update(issues)
        .set({
          executionState: {
            status: "completed",
            completedStageIds: [],
            lastDecisionOutcome: "approved",
            currentStageId: null,
            currentParticipant: null,
            returnAssignee: null,
          },
        })
        .where(eq(issues.id, issueId));

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("skipped:owner-not-approved");
      expect(result.message).toContain("incomplete review/approval stages");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns skipped:owner-not-approved when owning issue has lastDecisionOutcome changes_requested", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      await db
        .update(issues)
        .set({
          executionState: {
            status: "completed",
            completedStageIds: ["approval-stage-1"],
            lastDecisionOutcome: "changes_requested",
            currentStageId: null,
            currentParticipant: null,
            returnAssignee: null,
          },
        })
        .where(eq(issues.id, issueId));

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("skipped:owner-not-approved");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("regression: SUP-12360/SUP-12399 shape — transitioning issue SUP-12399, PR owned by SUP-12360 with incomplete stages", async () => {
      await insertOwnerIssue({
        identifier: "SUP-12360",
        executionState: {
          status: "completed",
          completedStageIds: [],
          lastDecisionOutcome: "changes_requested",
          currentStageId: null,
          currentParticipant: null,
          returnAssignee: null,
        },
      });

      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: "SUP-12360-emit-a-pipeline-event-something",
        }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("skipped:not-pr-owner");
      expect(result.message).toContain("SUP-12360");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });
  });

  describe("title-OR-branch ownership (SUP-13361)", () => {
    it("arms when the PR title names the transitioning issue but the branch names a different card (six live misses)", async () => {
      await insertOwnerIssue({
        identifier: "SUP-13251",
        executionState: APPROVED_STATE,
      });

      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 3157, {
          title: `Publish sources and metrics on the manifest payload (${issueIdentifier})`,
          headRefName: "SUP-13251-plan-parent-branch",
        }),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("armed");
      expect(result.message).toBe("armed: Auto-merge enabled for TEA-Core/paperclip#3157");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });

    it("SUP-20772: the enable mutation carries the expected head when given one, and refuses a malformed one without any call", async () => {
      const head = "a".repeat(40);
      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }),
      );
      expect(await enableAutoMerge("tok", "PR_node", { expectedHeadOid: head })).toMatchObject({ success: true });
      const body = JSON.parse(String(mockGhFetch.mock.calls[0]![1].body));
      expect(body.query).toContain(`expectedHeadOid: "${head}"`);

      mockGhFetch.mockClear();
      const bad = await enableAutoMerge("tok", "PR_node", { expectedHeadOid: 'x"}) { evil' });
      expect(bad).toMatchObject({ success: false });
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("arms when the branch names the transitioning issue and the title names no card (SUP-12421 behaviour)", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          title: "chore: no card named anywhere in this title",
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("armed");
      expect(result.message).toBe("armed: Auto-merge enabled for TEA-Core/paperclip#42");
    });

    it("skips with not-pr-owner when both title and branch name only a different approved card (SUP-12417 stays fixed)", async () => {
      await insertOwnerIssue({
        identifier: "SUP-99999",
        executionState: APPROVED_STATE,
      });

      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          title: "Redo: SUP-99999 — discuss PR ownership",
          headRefName: "SUP-99999-some-branch",
        }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("skipped:not-pr-owner");
      expect(result.message).toContain("SUP-99999");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("arms for the first co-owning card named in a fix(SUP-A,SUP-B) title", async () => {
      await insertOwnerIssue({
        identifier: "SUP-88888",
        executionState: APPROVED_STATE,
      });

      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 3145, {
          title: `fix(${issueIdentifier},SUP-88888): co-owned plan work`,
          headRefName: "SUP-88888-shared-plan-branch",
        }),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("armed");
      expect(result.message).toBe("armed: Auto-merge enabled for TEA-Core/paperclip#3145");
    });

    it("arms for the second co-owning card when the transitioning issue is the one named in the title", async () => {
      const cardB = await insertOwnerIssue({
        identifier: "SUP-88888",
        executionState: APPROVED_STATE,
      });

      await insertMention(
        {
          ...createPRExternalObject(companyId, "TEA-Core", "paperclip", 3145, {
            title: `fix(${issueIdentifier},SUP-88888): co-owned plan work`,
            headRefName: "SUP-88888-shared-plan-branch",
          }),
          sourceIssueId: cardB.id,
        },
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }),
      );

      const result = await armMergeOnApproval(db, companyId, cardB.id, DECISION);
      expect(result.kind).toBe("armed");
      expect(result.message).toBe("armed: Auto-merge enabled for TEA-Core/paperclip#3145");
    });

    it("arms when the title names a card with no issue row and the branch names the transitioning issue", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          title: `fix(SUP-00001): ${issueIdentifier} follow-up`,
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("armed");
      expect(result.message).toBe("armed: Auto-merge enabled for TEA-Core/paperclip#42");
    });
  });

  describe("armed", () => {
    it("arms a single linked open non-draft PR owned by the transitioning issue and returns armed:success", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("armed");
      expect(result.message).toBe("armed: Auto-merge enabled for TEA-Core/paperclip#42");

      expect(mockGetByName).toHaveBeenCalledWith(companyId, "GITHUB_TOKEN");
      expect(mockResolveSecretValue).toHaveBeenCalledWith(companyId, "secret-1", "latest", undefined);

      const graphqlCall = mockGhFetch.mock.calls[0]!;
      expect(graphqlCall[0]).toBe("https://api.github.com/graphql");
      expect(graphqlCall[1]).toMatchObject({
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${GITHUB_TOKEN}`,
        },
      });
      const body = JSON.parse(graphqlCall[1]!.body as string);
      expect(body.query).toContain("enablePullRequestAutoMerge");
      expect(body.query).toContain(NODE_ID);
    });

    it("binds the arm to the head the caller authorized, and leaves it unbound when none is given", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );
      const head = "c".repeat(40);
      mockGhFetch.mockImplementation(async (url: string) => url.endsWith("/pulls/42")
        ? createMockResponse({ head: { sha: head, ref: "live" }, state: "open", draft: false, merged: false })
        : createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }));

      expect((await armMergeOnApproval(db, companyId, issueId, DECISION, undefined, { expectedHeadOid: head })).kind).toBe("armed");
      expect((await armMergeOnApproval(db, companyId, issueId, DECISION, undefined, {})).kind).toBe("armed");

      const queries = mockGhFetch.mock.calls.filter((call) => call[0] === "https://api.github.com/graphql").map((call) => String(JSON.parse(call[1]!.body as string).query));
      expect(queries[0]).toContain(`expectedHeadOid: "${head}"`);
      expect(queries[1]).not.toContain("expectedHeadOid");
    });

    it("resolves node_id via REST API when not present in external object data", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 7, {
          node_id: undefined,
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ node_id: NODE_ID, html_url: "https://github.com/TEA-Core/paperclip/pull/7" }),
        )
        .mockResolvedValueOnce(
          createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }),
        );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("armed");
      expect(result.message).toBe("armed: Auto-merge enabled for TEA-Core/paperclip#7");

      expect(mockGhFetch).toHaveBeenCalledTimes(2);
      expect(mockGhFetch.mock.calls[0]![0]).toBe(
        "https://api.github.com/repos/TEA-Core/paperclip/pulls/7",
      );
      expect(mockGhFetch.mock.calls[1]![0]).toBe("https://api.github.com/graphql");
    });

    it("returns failed:auth_required when no GitHub token is available", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGetByName.mockResolvedValue(null);

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("failed");
      expect(result.message).toBe(
        "failed:auth_required: No GitHub token resolvable for TEA-Core/paperclip (repo not found at company or project scope) (scope=null, secretName=null)",
      );
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns failed:auth_required when token is empty", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockResolveSecretValue.mockResolvedValue("   ");

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("failed");
      expect(result.message).toBe(
        "failed:auth_required: No GitHub token resolvable for TEA-Core/paperclip (repo not found at company or project scope) (scope=null, secretName=null)",
      );
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns failed:node_id_missing when REST fallback fails to resolve node_id", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 7, {
          node_id: undefined,
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGhFetch.mockResolvedValueOnce(createMockResponse({}, false, 404));

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("failed");
      expect(result.message).toBe("failed:node_id_missing: Could not resolve GitHub node ID for linked PR (HTTP 404)");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("skipped:already-queued", () => {
    it("treats 'already queued' GraphQL error as success with already-queued message", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse(
          { errors: [{ message: "Pull Request is already queued to merge" }] },
          false,
          200,
        ),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toBe("skipped:already-queued: TEA-Core/paperclip#42 already queued to merge");
    });

    it("treats 'already enabled' GraphQL error as success with already-queued message", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse(
          { errors: [{ message: "Pull Request auto-merge is already enabled" }] },
          false,
          200,
        ),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toBe("skipped:already-queued: TEA-Core/paperclip#42 already queued to merge");
    });
  });

  describe("failed", () => {
    it("returns failed when GraphQL mutation fails with a non-already error", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse(
          { errors: [{ message: "Resource not accessible by integration" }] },
          false,
          200,
        ),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("failed");
      expect(result.message).toContain("failed:");
      expect(result.message).toContain("Resource not accessible by integration");
    });

    it("keeps an uncertain arm recoverable when the enable response is lost", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGhFetch.mockRejectedValueOnce(new Error("ECONNREFUSED"));

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("failed");
      const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
      const state = row?.executionState;
      const approval = state && typeof state === "object" && "approvalStatus" in state ? state.approvalStatus : null;
      if (approval && typeof approval === "object" && "autoMergeDisarm" in approval && approval.autoMergeDisarm) {
        expect(approval.autoMergeDisarm).toMatchObject({ owner: "TEA-Core", repo: "paperclip", number: 42, nodeId: NODE_ID, headSha: "d".repeat(40) });
      } else {
        expect(mockGhFetch.mock.calls.some(([, init]) => String(init?.body).includes("disablePullRequestAutoMerge"))).toBe(true);
      }
    });

    it("retains the exact uncertain arm target until a failed disable is later confirmed", async () => {
      await insertMention(createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
        headRefName: `${issueIdentifier}-some-branch`,
      }));
      const grace = disarmTiming.inFlightGraceMs;
      vi.useFakeTimers({ toFake: ["Date"] });
      disarmTiming.inFlightGraceMs = 0;
      let providerEnabled = false;
      let allowDisable = false;
      mockGhFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
        const query = String(JSON.parse(String(init?.body ?? "{}")).query ?? "");
        if (query.includes("enablePullRequestAutoMerge")) {
          providerEnabled = true;
          throw new Error("enable response lost after acceptance");
        }
        if (query.includes("disablePullRequestAutoMerge")) {
          if (!allowDisable) return createMockResponse({ errors: [{ message: "disable forbidden" }] }, false, 403);
          providerEnabled = false;
          return createMockResponse({ data: { disablePullRequestAutoMerge: { clientMutationId: "m" } } });
        }
        if (query.includes("dequeuePullRequest")) {
          return createMockResponse({ data: { dequeuePullRequest: { clientMutationId: "d" } } });
        }
        return createMockResponse({ data: {} });
      });
      try {
        expect((await armMergeOnApproval(db, companyId, issueId, DECISION)).kind).toBe("failed");
        expect(await retryPendingAutoMergeDisarms(db)).toMatchObject({ checked: 1, stillArmed: 1 });
        const [pending] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
        expect(pending?.executionState).toMatchObject({ approvalStatus: { autoMergeDisarm: {
          owner: "TEA-Core", repo: "paperclip", number: 42, nodeId: NODE_ID, headSha: "d".repeat(40),
        } } });
        expect(providerEnabled).toBe(true);
        allowDisable = true;
        expect(await retryPendingAutoMergeDisarms(db)).toMatchObject({ checked: 1, disabled: 1 });
        const [settled] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
        expect(settled?.executionState).not.toHaveProperty("approvalStatus.autoMergeDisarm");
        expect(providerEnabled).toBe(false);
      } finally {
        await db.delete(activityLog).where(eq(activityLog.companyId, companyId));
        disarmTiming.inFlightGraceMs = grace;
        vi.useRealTimers();
      }
    });

    it("truncation: error message is truncated to 200 chars", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      const longError = "x".repeat(300);
      mockGhFetch.mockResolvedValueOnce(
        createMockResponse(
          { errors: [{ message: longError }] },
          false,
          200,
        ),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("failed");
      expect(result.message).toContain("...");
      expect(result.message.length).toBeLessThan(250);
    });
  });

  describe("draft and closed PR filtering", () => {
    it("skips draft PRs and returns skipped:no-pr", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          draft: true,
        }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toBe("skipped:no-pr: No linked pull request found");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("skips closed PRs and returns skipped:no-pr", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          state: "closed",
        }),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toBe("skipped:no-pr: No linked pull request found");
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("skips non-github provider PRs", async () => {
      const [externalObj] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "gitlab",
          objectType: "pull_request",
          externalId: "TEA-Core/paperclip!1",
          data: { state: "open", draft: false, node_id: NODE_ID },
        })
        .returning();
      await db.insert(externalObjectMentions).values({
        companyId,
        sourceIssueId: issueId,
        sourceKind: "comment",
        objectId: externalObj!.id,
        objectType: "pull_request",
        providerKey: "gitlab",
      });

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("skipped");
      expect(result.message).toBe("skipped:no-pr: No linked pull request found");
    });
  });

  describe("no secret value appears in messages", () => {
    it("does not include the token in any failure message", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse(
          { errors: [{ message: "Bad credentials" }] },
          false,
          200,
        ),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.message).not.toContain(GITHUB_TOKEN);
      expect(result.message).not.toContain("ghp_");
    });
  });

  describe("token fall-through on 401/403 (SUP-13184)", () => {
    it("falls through to second candidate on 401 and arms", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );
      await insertProjectWithGitHubToken("TEA-Core", "paperclip", "secret-tsp");

      mockGetByName.mockImplementation((_companyId: string, name: string) => {
        if (name === "GITHUB_TOKEN") {
          return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
        }
        return Promise.resolve(null);
      });
      mockResolveSecretValue.mockImplementation((_companyId: string, secretId: string) => {
        if (secretId === "secret-company") return Promise.resolve("ghp_company_token");
        return Promise.resolve("ghp_tsp_token_value");
      });

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse(
            { errors: [{ message: "Bad credentials" }] },
            false,
            401,
          ),
        )
        .mockResolvedValueOnce(
          createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }),
        );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("armed");
      expect(result.message).toBe("armed: Auto-merge enabled for TEA-Core/paperclip#42");

      expect(mockGhFetch).toHaveBeenCalledTimes(2);
      expect(mockGhFetch.mock.calls[0]![1]).toMatchObject({
        headers: { authorization: `Bearer ghp_tsp_token_value` },
      });
      expect(mockGhFetch.mock.calls[1]![1]).toMatchObject({
        headers: { authorization: `Bearer ghp_company_token` },
      });
    });

    it("falls through to second candidate on 403 and arms", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );
      await insertProjectWithGitHubToken("TEA-Core", "paperclip", "secret-tsp");

      mockGetByName.mockImplementation((_companyId: string, name: string) => {
        if (name === "GITHUB_TOKEN") {
          return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
        }
        return Promise.resolve(null);
      });
      mockResolveSecretValue.mockImplementation((_companyId: string, secretId: string) => {
        if (secretId === "secret-company") return Promise.resolve("ghp_company_token");
        return Promise.resolve("ghp_tsp_token_value");
      });

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse(
            { errors: [{ message: "Forbidden" }] },
            false,
            403,
          ),
        )
        .mockResolvedValueOnce(
          createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }),
        );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("armed");
      expect(result.message).toBe("armed: Auto-merge enabled for TEA-Core/paperclip#42");
    });

    it("falls through on 401 from node_id REST call and arms", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 7, {
          node_id: undefined,
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );
      await insertProjectWithGitHubToken("TEA-Core", "paperclip", "secret-tsp");

      mockGetByName.mockImplementation((_companyId: string, name: string) => {
        if (name === "GITHUB_TOKEN") {
          return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
        }
        return Promise.resolve(null);
      });
      mockResolveSecretValue.mockImplementation((_companyId: string, secretId: string) => {
        if (secretId === "secret-company") return Promise.resolve("ghp_company_token");
        return Promise.resolve("ghp_tsp_token_value");
      });

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ message: "Bad credentials" }, false, 401),
        )
        .mockResolvedValueOnce(
          createMockResponse({ node_id: NODE_ID, html_url: "https://github.com/TEA-Core/paperclip/pull/7" }),
        )
        .mockResolvedValueOnce(
          createMockResponse({ data: { enablePullRequestAutoMerge: { clientMutationId: "abc" } } }),
        );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("armed");
      expect(result.message).toBe("armed: Auto-merge enabled for TEA-Core/paperclip#7");

      expect(mockGhFetch).toHaveBeenCalledTimes(3);
      expect(mockGhFetch.mock.calls[0]![1]).toMatchObject({
        headers: { authorization: `Bearer ghp_tsp_token_value` },
      });
      expect(mockGhFetch.mock.calls[1]![1]).toMatchObject({
        headers: { authorization: `Bearer ghp_company_token` },
      });
    });

    it("returns multi-candidate pr_auth message when all candidates return 401", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );
      await insertProjectWithGitHubToken("TEA-Core", "paperclip", "secret-tsp");

      mockGetByName.mockImplementation((_companyId: string, name: string) => {
        if (name === "GITHUB_TOKEN") {
          return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
        }
        return Promise.resolve(null);
      });
      mockResolveSecretValue.mockImplementation((_companyId: string, secretId: string) => {
        if (secretId === "secret-company") return Promise.resolve("ghp_company_token");
        return Promise.resolve("ghp_tsp_token_value");
      });

      mockGhFetch.mockResolvedValue(
        createMockResponse(
          { errors: [{ message: "Bad credentials" }] },
          false,
          401,
        ),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("failed");
      expect(result.message).toBe(
        "failed:pr_auth: HTTP 401 Bad credentials (tried: project_env/GITHUB_TOKEN, company/GITHUB_TOKEN)",
      );
    });

    it("returns single-candidate pr_auth message when only one candidate returns 401", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );

      mockGetByName.mockImplementation((_companyId: string, name: string) => {
        if (name === "GITHUB_TOKEN") {
          return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
        }
        return Promise.resolve(null);
      });
      mockResolveSecretValue.mockResolvedValue("ghp_company_token");

      mockGhFetch.mockResolvedValue(
        createMockResponse(
          { errors: [{ message: "Bad credentials" }] },
          false,
          401,
        ),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("failed");
      expect(result.message).toBe(
        "failed:pr_auth: HTTP 401 Bad credentials (scope=company, secretName=GITHUB_TOKEN)",
      );
    });

    it("does not fall through on 404 — stops with node_id_missing", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 7, {
          node_id: undefined,
          headRefName: `${issueIdentifier}-some-branch`,
        }),
      );
      await insertProjectWithGitHubToken("TEA-Core", "paperclip", "secret-tsp");

      mockGetByName.mockImplementation((_companyId: string, name: string) => {
        if (name === "GITHUB_TOKEN") {
          return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
        }
        return Promise.resolve(null);
      });
      mockResolveSecretValue.mockImplementation((_companyId: string, secretId: string) => {
        if (secretId === "secret-company") return Promise.resolve("ghp_company_token");
        return Promise.resolve("ghp_tsp_token_value");
      });

      mockGhFetch.mockResolvedValue(
        createMockResponse({}, false, 404),
      );

      const result = await armMergeOnApproval(db, companyId, issueId, DECISION);
      expect(result.kind).toBe("failed");
      expect(result.message).toBe("failed:node_id_missing: Could not resolve GitHub node ID for linked PR (HTTP 404)");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });
  });
});

describeEmbeddedPostgres("publishApprovalStatus", () => {
  let db: Db;
  let companyId: string;
  let issueId: string;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  const HEAD_SHA = "abc123def456789012345678901234567890abcd";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-merge-arming-status-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    vi.resetAllMocks();

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue(GITHUB_TOKEN);
    mockGhFetch.mockResolvedValue(createMockResponse({}));

    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);

    const companyRows = await db
      .insert(companies)
      .values({
        name: "Test Company",
        issuePrefix: "TST",
        mergeArmingEnabled: true,
      })
      .returning();
    companyId = companyRows[0]!.id;

    issueId = randomUUID();
    await db
      .insert(issues)
      .values({
        id: issueId,
        companyId,
        title: "Test Issue",
        status: "in_progress",
      });
  });

  afterEach(async () => {
    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  async function insertMention(
    obj: {
      companyId: string;
      providerKey: string;
      objectType: "pull_request";
      externalId: string;
      data: Record<string, unknown>;
    },
  ) {
    const [externalObj] = await db
      .insert(externalObjects)
      .values(obj)
      .returning();
    await db.insert(externalObjectMentions).values({
      companyId: obj.companyId,
      sourceIssueId: issueId,
      sourceKind: "comment",
      objectId: externalObj!.id,
      objectType: obj.objectType,
      providerKey: obj.providerKey,
    });
    return externalObj;
  }

  async function insertProjectWithGitHubToken(
    owner: string,
    repo: string,
    projectSecretId: string,
  ) {
    const [projectRow] = await db
      .insert(projects)
      .values({
        id: randomUUID(),
        companyId,
        name: `${owner}/${repo}`,
        status: "in_progress",
        env: {
          GITHUB_TOKEN: { type: "secret_ref", secretId: projectSecretId, version: "latest" },
        },
      })
      .returning();

    await db.insert(projectWorkspaces).values({
      id: randomUUID(),
      companyId,
      projectId: projectRow!.id,
      name: repo,
      repoUrl: `https://github.com/${owner}/${repo}`,
      isPrimary: true,
    });
  }

  describe("status:published", () => {
    it("returns status:published when PR is resolved and status write succeeds", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("armed");
      expect(result.message).toContain("status:published");
      expect(result.message).toContain("paperclip/approved");

      expect(mockGhFetch).toHaveBeenCalledTimes(2);
      expect(mockGhFetch.mock.calls[0]![0]).toBe(
        "https://api.github.com/repos/TEA-Core/paperclip/pulls/42",
      );
      expect(mockGhFetch.mock.calls[1]![0]).toBe(
        `https://api.github.com/repos/TEA-Core/paperclip/statuses/${HEAD_SHA}`,
      );

      const statusCall = mockGhFetch.mock.calls[1]!;
      expect(statusCall[1]).toMatchObject({
        method: "POST",
        headers: {
          authorization: `Bearer ${GITHUB_TOKEN}`,
        },
      });
      const body = JSON.parse(statusCall[1]!.body as string);
      expect(body.state).toBe("success");
      expect(body.context).toBe("paperclip/approved");
      expect(body.description).toBe("SUP-12345 approved via Paperclip");
      expect(body.target_url).toBe("https://paperclip.example.com/issues/SUP-12345");
    });

    it("reports the head SHA it stamped on armed (SUP-13714 persistence)", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("armed");
      expect(result.headSha).toBe(HEAD_SHA);
    });
  });

  describe("status:skipped:head_moved (TOCTOU pin)", () => {
    it("refuses to write when expectedHeadSha does not match the live head", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345", {
        expectedHeadSha: "different0000000000000000000000000000000000000000",
      });

      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("status:skipped:head_moved");
      expect(result.headSha).toBe(HEAD_SHA);

      const posts = mockGhFetch.mock.calls.filter(
        (call) => (call[1] as RequestInit | undefined)?.method === "POST",
      );
      expect(posts).toHaveLength(0);
    });

    it("writes when expectedHeadSha matches the live head", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345", {
        expectedHeadSha: HEAD_SHA,
      });
      expect(result.kind).toBe("armed");
      expect(result.headSha).toBe(HEAD_SHA);
      expect(mockGhFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe("status:skipped:no-pr", () => {
    it("returns status:skipped:no-pr when no linked external objects exist", async () => {
      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("skipped");
      expect(result.message).toBe(
        "status:skipped:no-pr: no OPEN linked PR (cached mentions filtered: none; live re-resolve found 0)",
      );
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns status:skipped:no-pr when only draft PRs are linked", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          draft: true,
        }),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("skipped");
      expect(result.message).toBe(
        "status:skipped:no-pr: no OPEN linked PR (cached mentions filtered: none; live re-resolve found 0)",
      );
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns status:skipped:no-pr naming the filtered closed mention when live re-resolve finds 0", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42, {
          state: "closed",
        }),
      );

      mockGhFetch.mockResolvedValueOnce(createMockResponse([]));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("skipped");
      expect(result.message).toBe(
        "status:skipped:no-pr: no OPEN linked PR (cached mentions filtered: TEA-Core/paperclip#42 state=closed; live re-resolve found 0)",
      );
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
      expect(mockGhFetch.mock.calls[0]![0]).toBe(
        "https://api.github.com/repos/TEA-Core/paperclip/pulls?state=open&per_page=100",
      );
    });
  });

  describe("live re-resolve fallback (SUP-13313)", () => {
    it("publishes to the live head when the only cached mention is closed and exactly one open PR matches", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 3139, {
          state: "closed",
        }),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse([
            {
              number: 3154,
              draft: false,
              head: { ref: "SUP-13302-apply-migration" },
              title: "Apply migration 20260831000253 (SUP-13302)",
              body: "Delivers SUP-13302",
            },
          ]),
        )
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/3154" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-13302");
      expect(result.kind).toBe("armed");
      expect(result.message).toBe(
        `status:published (live re-resolve): paperclip/approved status written to TEA-Core/paperclip#3154 head ${HEAD_SHA.slice(0, 7)}`,
      );

      expect(mockGhFetch).toHaveBeenCalledTimes(3);
      expect(mockGhFetch.mock.calls[0]![0]).toBe(
        "https://api.github.com/repos/TEA-Core/paperclip/pulls?state=open&per_page=100",
      );
      expect(mockGhFetch.mock.calls[1]![0]).toBe(
        "https://api.github.com/repos/TEA-Core/paperclip/pulls/3154",
      );
      expect(mockGhFetch.mock.calls[2]![0]).toBe(
        `https://api.github.com/repos/TEA-Core/paperclip/statuses/${HEAD_SHA}`,
      );

      const statusCall = mockGhFetch.mock.calls[2]!;
      expect(statusCall[1]).toMatchObject({
        method: "POST",
        headers: {
          authorization: `Bearer ${GITHUB_TOKEN}`,
        },
      });
      const body = JSON.parse(statusCall[1]!.body as string);
      expect(body).toEqual({
        state: "success",
        context: "paperclip/approved",
        description: "SUP-13302 approved via Paperclip",
        target_url: "https://paperclip.example.com/issues/SUP-13302",
      });
    });

    it("skips with a diagnostic no-pr naming the filtered closed mention when GitHub has no matching open PR", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 3139, {
          state: "closed",
        }),
      );

      mockGhFetch.mockResolvedValueOnce(createMockResponse([]));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-13302");
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("status:skipped:no-pr");
      expect(result.message).toContain("TEA-Core/paperclip#3139 state=closed");
      expect(result.message).not.toContain("No linked pull request found");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });

    it("skips with ambiguous listing both live PRs when two open PRs match the issue identifier", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 3139, {
          state: "closed",
        }),
      );

      const LIVE_HEAD_A = "c0ffee0000000000000000000000000000000000000000000000";
      const LIVE_HEAD_B = "cafebeef00000000000000000000000000000000000000000000";
      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse([
            {
              number: 3154,
              draft: false,
              head: { ref: "SUP-13302-a" },
              title: "SUP-13302 part 1",
              body: "SUP-13302",
            },
            {
              number: 3155,
              draft: false,
              head: { ref: "SUP-13302-b" },
              title: "SUP-13302 part 2",
              body: "SUP-13302",
            },
          ]),
        )
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: LIVE_HEAD_A }, html_url: "https://github.com/TEA-Core/paperclip/pull/3154" }),
        )
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: LIVE_HEAD_B }, html_url: "https://github.com/TEA-Core/paperclip/pull/3155" }),
        );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-13302");
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("status:skipped:ambiguous");
      expect(result.message).toContain("Multiple linked PRs (2)");
      expect(result.message).toContain("TEA-Core/paperclip#3154");
      expect(result.message).toContain("TEA-Core/paperclip#3155");
      // 1 list query + 1 head fetch per matched candidate (SUP-14602).
      expect(mockGhFetch).toHaveBeenCalledTimes(3);

      // SUP-14602: the live re-resolve skip must carry the approval-time head
      // of every candidate so the reconciler can recover the card.
      expect(result.skipCandidates).toEqual([
        { owner: "TEA-Core", repo: "paperclip", number: 3154, headShaAtApproval: LIVE_HEAD_A },
        { owner: "TEA-Core", repo: "paperclip", number: 3155, headShaAtApproval: LIVE_HEAD_B },
      ]);
    });

    it("excludes draft PRs from live matches and publishes the single non-draft match", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 3139, {
          state: "closed",
        }),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse([
            {
              number: 3154,
              draft: true,
              head: { ref: "SUP-13302-draft" },
              title: "SUP-13302 draft",
              body: "SUP-13302",
            },
            {
              number: 3156,
              draft: false,
              head: { ref: "SUP-13302-final" },
              title: "SUP-13302 final",
              body: "SUP-13302",
            },
          ]),
        )
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/3156" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-13302");
      expect(result.kind).toBe("armed");
      expect(result.message).toContain("live re-resolve");
      expect(result.message).toContain("TEA-Core/paperclip#3156");
      expect(mockGhFetch).toHaveBeenCalledTimes(3);
      expect(mockGhFetch.mock.calls[1]![0]).toBe(
        "https://api.github.com/repos/TEA-Core/paperclip/pulls/3156",
      );
    });

    it("matches the issue identifier case-insensitively in head.ref, title, and body", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 3139, {
          state: "closed",
        }),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse([
            {
              number: 3154,
              draft: false,
              head: { ref: "SUP-13302-x" },
              title: "Unrelated",
              body: "see sup-13302",
            },
          ]),
        )
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/3154" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-13302");
      expect(result.kind).toBe("armed");
      expect(result.message).toContain("TEA-Core/paperclip#3154");
    });

    it("returns status:failed:auth_required in the fallback when no token is resolvable for the repo", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 3139, {
          state: "closed",
        }),
      );

      mockGetByName.mockResolvedValue(null);

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-13302");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe(
        "status:failed:auth_required: No GitHub token resolvable for TEA-Core/paperclip (repo not found at company or project scope) (scope=null, secretName=null)",
      );
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns status:failed:pr_auth when the open PR list call 401s", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 3139, {
          state: "closed",
        }),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ message: "Bad credentials" }, false, 401),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-13302");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe(
        "status:failed:pr_auth: HTTP 401 Bad credentials (scope=company, secretName=GITHUB_TOKEN)",
      );
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("repo-context fallback when zero mention rows are cached (SUP-13831)", () => {
    it("arms the merge by live-resolving the repo from the issue's project workspace when no PR was ever mentioned", async () => {
      const [projectRow] = await db
        .insert(projects)
        .values({
          id: randomUUID(),
          companyId,
          name: "TEA-Core/paperclip",
          status: "in_progress",
        })
        .returning();
      await db.insert(projectWorkspaces).values({
        id: randomUUID(),
        companyId,
        projectId: projectRow!.id,
        name: "paperclip",
        repoUrl: "https://github.com/TEA-Core/paperclip",
        isPrimary: true,
      });
      await db.update(issues).set({ projectId: projectRow!.id }).where(eq(issues.id, issueId));

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse([
            {
              number: 3264,
              draft: false,
              head: { ref: "TST-12345-work" },
              title: "deliver TST-12345",
              body: null,
            },
          ]),
        )
        .mockResolvedValueOnce(
          createMockResponse({
            head: { sha: HEAD_SHA },
            html_url: "https://github.com/TEA-Core/paperclip/pull/3264",
          }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "TST-12345");
      expect(result.kind).toBe("armed");
      expect(result.message).toContain("live re-resolve");
      expect(result.message).toContain("TEA-Core/paperclip#3264");
      expect(mockGhFetch).toHaveBeenCalledTimes(3);
      expect(mockGhFetch.mock.calls[0]![0]).toBe(
        "https://api.github.com/repos/TEA-Core/paperclip/pulls?state=open&per_page=100",
      );
    });
  });

  describe("D1: fail-open on un-hydrated data (draft-hoist fix)", () => {
    it("returns status:published when PR data is empty {} (un-hydrated) — head SHA resolved live", async () => {
      await insertMention({
        companyId,
        providerKey: "github",
        objectType: "pull_request",
        externalId: "TEA-Core/paperclip#pull/42",
        data: {},
      });

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("armed");
      expect(result.message).toContain("status:published");
      expect(result.message).toContain("paperclip/approved");

      expect(mockGhFetch).toHaveBeenCalledTimes(2);
      expect(mockGhFetch.mock.calls[0]![0]).toBe(
        "https://api.github.com/repos/TEA-Core/paperclip/pulls/42",
      );
      expect(mockGhFetch.mock.calls[1]![0]).toBe(
        `https://api.github.com/repos/TEA-Core/paperclip/statuses/${HEAD_SHA}`,
      );
    });

    it("drops a PR with { data: { draft: true } } (draft present, state absent) — draft-hoist", async () => {
      await insertMention({
        companyId,
        providerKey: "github",
        objectType: "pull_request",
        externalId: "TEA-Core/paperclip#pull/42",
        data: { draft: true },
      });

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("skipped");
      expect(result.message).toBe(
        "status:skipped:no-pr: no OPEN linked PR (cached mentions filtered: none; live re-resolve found 0)",
      );
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns status:skipped:no-pr only when there is genuinely no pull_request mention row", async () => {
      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("skipped");
      expect(result.message).toBe(
        "status:skipped:no-pr: no OPEN linked PR (cached mentions filtered: none; live re-resolve found 0)",
      );
      expect(mockGhFetch).not.toHaveBeenCalled();
    });
  });

  describe("status:failed:auth_required", () => {
    it("returns status:failed:auth_required when no GitHub token is available", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGetByName.mockResolvedValue(null);

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe(
        "status:failed:auth_required: No GitHub token resolvable for TEA-Core/paperclip (repo not found at company or project scope) (scope=null, secretName=null)",
      );
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("returns status:failed:auth_required when token is empty", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockResolveSecretValue.mockResolvedValue("   ");

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe(
        "status:failed:auth_required: No GitHub token resolvable for TEA-Core/paperclip (repo not found at company or project scope) (scope=null, secretName=null)",
      );
      expect(mockGhFetch).not.toHaveBeenCalled();
    });
  });

  describe("status:failed:scope_missing", () => {
    it("returns status:failed:scope_missing when status write fails with 403", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
        )
        .mockResolvedValueOnce(
          createMockResponse(
            { message: "Resource not accessible by integration" },
            false,
            403,
          ),
        );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toContain("status:failed:scope_missing");
      expect(result.message).toContain("HTTP 403");
      expect(result.message).toContain("Resource not accessible by integration");
    });

    it("returns status:failed:scope_missing when status write fails with 422", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
        )
        .mockResolvedValueOnce(
          createMockResponse(
            { message: "Validation Failed" },
            false,
            422,
          ),
        );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toContain("status:failed:scope_missing");
      expect(result.message).toContain("HTTP 422");
      expect(result.message).toContain("Validation Failed");
    });
  });

  describe("head SHA resolution", () => {
    it("correctly resolves head SHA from the REST API", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 7),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/7" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("armed");
      expect(result.message).toContain(HEAD_SHA.slice(0, 7));

      expect(mockGhFetch.mock.calls[0]![0]).toBe(
        "https://api.github.com/repos/TEA-Core/paperclip/pulls/7",
      );
      expect(mockGhFetch.mock.calls[1]![0]).toBe(
        `https://api.github.com/repos/TEA-Core/paperclip/statuses/${HEAD_SHA}`,
      );
    });

    it("returns status:failed:pr_not_found with HTTP 404 when REST API returns 404", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ message: "Not Found" }, false, 404),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe("status:failed:pr_not_found: HTTP 404 Not Found");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });

    it("returns status:failed:pr_auth with HTTP 401 when REST API returns 401", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ message: "Bad credentials" }, false, 401),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe("status:failed:pr_auth: HTTP 401 Bad credentials (scope=company, secretName=GITHUB_TOKEN)");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });

    it("returns status:failed:pr_auth with HTTP 403 when REST API returns 403", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ message: "Forbidden" }, false, 403),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe("status:failed:pr_auth: HTTP 403 Forbidden (scope=company, secretName=GITHUB_TOKEN)");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });

    it("returns status:failed:pr_rate_limited with HTTP 429 when REST API returns 429", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ message: "API rate limit exceeded" }, false, 429),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe("status:failed:pr_rate_limited: HTTP 429 API rate limit exceeded");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });

    it("returns status:failed:pr_network when ghFetch throws", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      // SUP-17273: a transient network failure is retried on the same token with a
      // bounded backoff; a PERSISTENT outage exhausts the retry budget (3 attempts
      // by default) and still yields the terminal pr_network outcome.
      mockGhFetch.mockRejectedValue(new Error("ECONNREFUSED"));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe("status:failed:pr_network: network_error");
      expect(mockGhFetch).toHaveBeenCalledTimes(3);
    });

    it("returns status:failed:pr_error when REST API does not return head.sha", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({ html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toContain("status:failed:pr_error");
      expect(result.message).toContain("head.sha missing from response");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });

    it("returns status:failed:pr_not_found with HTTP 404 and no message when REST API returns 404 without message body", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch.mockResolvedValueOnce(
        createMockResponse({}, false, 404),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe("status:failed:pr_not_found: HTTP 404 ");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("no secret value appears in messages", () => {
    it("does not include the token in any failure message", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
        )
        .mockResolvedValueOnce(
          createMockResponse(
            { message: "Bad credentials" },
            false,
            403,
          ),
        );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.message).not.toContain(GITHUB_TOKEN);
      expect(result.message).not.toContain("ghp_");
    });

    it("does not include the token in the success message", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.message).not.toContain(GITHUB_TOKEN);
      expect(result.message).not.toContain("ghp_");
    });
  });

  describe("ambiguous PR handling", () => {
    it("returns status:skipped:ambiguous when multiple linked open PRs exist", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 1),
      );
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 2),
      );

      const HEAD_1 = "aaaa11111111111111111111111111111111111111aa";
      const HEAD_2 = "bbbb22222222222222222222222222222222222222bb";
      mockGhFetch.mockImplementation(async (url: string) => {
        const u = String(url);
        if (u.includes("/pulls/1")) {
          return createMockResponse({ head: { sha: HEAD_1 }, html_url: "https://github.com/TEA-Core/paperclip/pull/1" });
        }
        if (u.includes("/pulls/2")) {
          return createMockResponse({ head: { sha: HEAD_2 }, html_url: "https://github.com/TEA-Core/paperclip/pull/2" });
        }
        throw new Error(`unexpected fetch: ${u}`);
      });

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("status:skipped:ambiguous");
      expect(result.message).toContain("Multiple linked PRs (2)");
      expect(result.message).toContain("TEA-Core/paperclip#1");
      expect(result.message).toContain("TEA-Core/paperclip#2");
      expect(mockGhFetch).toHaveBeenCalledTimes(2);

      // SUP-14602: the skip must carry the certification — one approval-time
      // head per candidate — so the persist site can record pendingCandidates
      // and the reconciler can recover the card once ambiguity resolves.
      expect(result.skipCandidates).toEqual(
        expect.arrayContaining([
          { owner: "TEA-Core", repo: "paperclip", number: 1, headShaAtApproval: HEAD_1 },
          { owner: "TEA-Core", repo: "paperclip", number: 2, headShaAtApproval: HEAD_2 },
        ]),
      );
    });

    it("still skips ambiguous when a candidate head cannot be fetched (anchor stays null)", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 1),
      );
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 2),
      );

      const HEAD_1 = "aaaa11111111111111111111111111111111111111aa";
      mockGhFetch.mockImplementation(async (url: string) => {
        const u = String(url);
        if (u.includes("/pulls/1")) {
          return createMockResponse({ head: { sha: HEAD_1 }, html_url: "https://github.com/TEA-Core/paperclip/pull/1" });
        }
        if (u.includes("/pulls/2")) {
          return createMockResponse({ message: "server error" }, false, 500);
        }
        throw new Error(`unexpected fetch: ${u}`);
      });

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("skipped");
      expect(result.message).toContain("status:skipped:ambiguous");
      // The unfetchable candidate is still persisted, with a null anchor —
      // the reconciler must fail closed on it, never infer a head.
      expect(result.skipCandidates).toEqual(
        expect.arrayContaining([
          { owner: "TEA-Core", repo: "paperclip", number: 1, headShaAtApproval: HEAD_1 },
          { owner: "TEA-Core", repo: "paperclip", number: 2, headShaAtApproval: null },
        ]),
      );
    });

    it("publishes when the same PR is linked twice", async () => {
      const externalObj = await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 268),
      );
      await db.insert(externalObjectMentions).values({
        companyId,
        sourceIssueId: issueId,
        sourceKind: "comment",
        objectId: externalObj.id,
        objectType: "pull_request",
        providerKey: "github",
      });

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/268" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("armed");
      expect(result.message).toContain("status:published");
      expect(result.message).toContain("TEA-Core/paperclip#268");
      expect(mockGhFetch).toHaveBeenCalledTimes(2);
    });

    it("publishes when duplicate mentions differ only by owner/repo casing", async () => {
      await insertMention(
        createPRExternalObject(companyId, "tea-core", "paperclip", 268),
      );
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 268),
      );

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/268" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("armed");
      expect(result.message).toContain("status:published");
      expect(result.message).toContain("paperclip#268");
      expect(mockGhFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe("token fall-through on 401/403 (SUP-13184)", () => {
    it("falls through to second candidate on 401 and succeeds", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );
      await insertProjectWithGitHubToken("TEA-Core", "paperclip", "secret-tsp");

      mockGetByName.mockImplementation((_companyId: string, name: string) => {
        if (name === "GITHUB_TOKEN") {
          return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
        }
        return Promise.resolve(null);
      });
      mockResolveSecretValue.mockImplementation((_companyId: string, secretId: string) => {
        if (secretId === "secret-company") return Promise.resolve("ghp_company_token");
        return Promise.resolve("ghp_tsp_token_value");
      });

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ message: "Bad credentials" }, false, 401),
        )
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("armed");
      expect(result.message).toContain("status:published");

      expect(mockGhFetch).toHaveBeenCalledTimes(3);
      expect(mockGhFetch.mock.calls[0]![1]).toMatchObject({
        headers: { authorization: `Bearer ghp_tsp_token_value` },
      });
      expect(mockGhFetch.mock.calls[1]![1]).toMatchObject({
        headers: { authorization: `Bearer ghp_company_token` },
      });
    });

    it("falls through to second candidate on 403 and succeeds", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );
      await insertProjectWithGitHubToken("TEA-Core", "paperclip", "secret-tsp");

      mockGetByName.mockImplementation((_companyId: string, name: string) => {
        if (name === "GITHUB_TOKEN") {
          return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
        }
        return Promise.resolve(null);
      });
      mockResolveSecretValue.mockImplementation((_companyId: string, secretId: string) => {
        if (secretId === "secret-company") return Promise.resolve("ghp_company_token");
        return Promise.resolve("ghp_tsp_token_value");
      });

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({ message: "Forbidden" }, false, 403),
        )
        .mockResolvedValueOnce(
          createMockResponse({ head: { sha: HEAD_SHA }, html_url: "https://github.com/TEA-Core/paperclip/pull/42" }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("armed");
      expect(result.message).toContain("status:published");
    });

    it("returns multi-candidate pr_auth message when all candidates return 401", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );
      await insertProjectWithGitHubToken("TEA-Core", "paperclip", "secret-tsp");

      mockGetByName.mockImplementation((_companyId: string, name: string) => {
        if (name === "GITHUB_TOKEN") {
          return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
        }
        return Promise.resolve(null);
      });
      mockResolveSecretValue.mockImplementation((_companyId: string, secretId: string) => {
        if (secretId === "secret-company") return Promise.resolve("ghp_company_token");
        return Promise.resolve("ghp_tsp_token_value");
      });

      mockGhFetch.mockResolvedValue(
        createMockResponse({ message: "Bad credentials" }, false, 401),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe(
        "status:failed:pr_auth: HTTP 401 Bad credentials (tried: project_env/GITHUB_TOKEN, company/GITHUB_TOKEN)",
      );
    });

    it("returns single-candidate pr_auth message when only one candidate returns 401", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );

      mockGetByName.mockImplementation((_companyId: string, name: string) => {
        if (name === "GITHUB_TOKEN") {
          return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
        }
        return Promise.resolve(null);
      });
      mockResolveSecretValue.mockResolvedValue("ghp_company_token");

      mockGhFetch.mockResolvedValue(
        createMockResponse({ message: "Bad credentials" }, false, 401),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe(
        "status:failed:pr_auth: HTTP 401 Bad credentials (scope=company, secretName=GITHUB_TOKEN)",
      );
    });

    it("does not fall through on 404 — stops with pr_not_found", async () => {
      await insertMention(
        createPRExternalObject(companyId, "TEA-Core", "paperclip", 42),
      );
      await insertProjectWithGitHubToken("TEA-Core", "paperclip", "secret-tsp");

      mockGetByName.mockImplementation((_companyId: string, name: string) => {
        if (name === "GITHUB_TOKEN") {
          return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
        }
        return Promise.resolve(null);
      });
      mockResolveSecretValue.mockImplementation((_companyId: string, secretId: string) => {
        if (secretId === "secret-company") return Promise.resolve("ghp_company_token");
        return Promise.resolve("ghp_tsp_token_value");
      });

      mockGhFetch.mockResolvedValue(
        createMockResponse({ message: "Not Found" }, false, 404),
      );

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-12345");
      expect(result.kind).toBe("failed");
      expect(result.message).toBe("status:failed:pr_not_found: HTTP 404 Not Found");
      expect(mockGhFetch).toHaveBeenCalledTimes(1);
    });
  });
});

describeEmbeddedPostgres("resolveGitHubTokenForRepo — project env secret_ref binding", () => {
  let db: Db;
  let companyId: string;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-merge-arming-token-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);

    const companyRows = await db
      .insert(companies)
      .values({
        name: "Test Company",
        issuePrefix: "TST",
        mergeArmingEnabled: true,
      })
      .returning();
    companyId = companyRows[0]!.id;
  });

  afterEach(async () => {
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  it("resolves project-scoped GitHub token via env secret_ref binding", async () => {
    const [projectRow] = await db
      .insert(projects)
      .values({
        id: randomUUID(),
        companyId,
        name: "Trading Signal Platform v2",
        status: "in_progress",
        env: {
          GITHUB_TOKEN: {
            type: "secret_ref",
            secretId: "secret-tsp",
            version: "latest",
          },
        },
      })
      .returning();

    await db.insert(projectWorkspaces).values({
      id: randomUUID(),
      companyId,
      projectId: projectRow!.id,
      name: "paperclip",
      repoUrl: "https://github.com/TEA-Core/Trading-Signal-Platform",
      isPrimary: true,
    });

    mockResolveSecretValue.mockResolvedValue("ghp_tsp_token_value");

    const { resolveGitHubTokenForRepo } = await import("../services/merge-arming.js");
    const result = await resolveGitHubTokenForRepo(db, companyId, "TEA-Core", "Trading-Signal-Platform");

    expect(isGitHubTokenResolution(result)).toBe(true);
    if (isGitHubTokenResolution(result)) {
      expect(result.token).toBe("ghp_tsp_token_value");
      expect(result.scope).toBe("project_env");
      expect(result.secretName).toBe("GITHUB_TOKEN");
    }
    expect(mockResolveSecretValue).toHaveBeenCalledWith(companyId, "secret-tsp", "latest", undefined);
  });

  it("prefers project env secret_ref binding over company-scoped token", async () => {
    const [projectRow] = await db
      .insert(projects)
      .values({
        id: randomUUID(),
        companyId,
        name: "Trading Signal Platform v2",
        status: "in_progress",
        env: {
          GITHUB_TOKEN: {
            type: "secret_ref",
            secretId: "secret-tsp",
            version: "latest",
          },
        },
      })
      .returning();

    await db.insert(projectWorkspaces).values({
      id: randomUUID(),
      companyId,
      projectId: projectRow!.id,
      name: "paperclip",
      repoUrl: "https://github.com/TEA-Core/Trading-Signal-Platform",
      isPrimary: true,
    });

    mockGetByName.mockImplementation((_companyId: string, name: string) => {
      if (name === "GITHUB_TOKEN") {
        return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
      }
      return Promise.resolve(null);
    });
    mockResolveSecretValue.mockImplementation((_companyId: string, secretId: string) => {
      if (secretId === "secret-company") return Promise.resolve("ghp_company_token");
      return Promise.resolve("ghp_tsp_token_value");
    });

    const { resolveGitHubTokenForRepo } = await import("../services/merge-arming.js");
    const result = await resolveGitHubTokenForRepo(db, companyId, "TEA-Core", "Trading-Signal-Platform");

    expect(isGitHubTokenResolution(result)).toBe(true);
    if (isGitHubTokenResolution(result)) {
      expect(result.token).toBe("ghp_tsp_token_value");
      expect(result.scope).toBe("project_env");
      expect(result.secretName).toBe("GITHUB_TOKEN");
    }
  });

  it("falls back to company-scoped token when project env has no GitHub token binding", async () => {
    const [projectRow] = await db
      .insert(projects)
      .values({
        id: randomUUID(),
        companyId,
        name: "Trading Signal Platform v2",
        status: "in_progress",
        env: {},
      })
      .returning();

    await db.insert(projectWorkspaces).values({
      id: randomUUID(),
      companyId,
      projectId: projectRow!.id,
      name: "paperclip",
      repoUrl: "https://github.com/TEA-Core/Trading-Signal-Platform",
      isPrimary: true,
    });

    mockGetByName.mockImplementation((_companyId: string, name: string) => {
      if (name === "GITHUB_TOKEN") {
        return Promise.resolve({ id: "secret-company", name: "GITHUB_TOKEN" });
      }
      return Promise.resolve(null);
    });
    mockResolveSecretValue.mockResolvedValue("ghp_company_token");

    const { resolveGitHubTokenForRepo } = await import("../services/merge-arming.js");
    const result = await resolveGitHubTokenForRepo(db, companyId, "TEA-Core", "Trading-Signal-Platform");

    expect(isGitHubTokenResolution(result)).toBe(true);
    if (isGitHubTokenResolution(result)) {
      expect(result.token).toBe("ghp_company_token");
      expect(result.scope).toBe("company");
      expect(result.secretName).toBe("GITHUB_TOKEN");
    }
  });

  it("returns failure naming the project when no binding and no company token", async () => {
    const [projectRow] = await db
      .insert(projects)
      .values({
        id: randomUUID(),
        companyId,
        name: "Trading Signal Platform v2",
        status: "in_progress",
        env: {},
      })
      .returning();

    await db.insert(projectWorkspaces).values({
      id: randomUUID(),
      companyId,
      projectId: projectRow!.id,
      name: "paperclip",
      repoUrl: "https://github.com/TEA-Core/Trading-Signal-Platform",
      isPrimary: true,
    });

    mockGetByName.mockResolvedValue(null);

    const { resolveGitHubTokenForRepo } = await import("../services/merge-arming.js");
    const result = await resolveGitHubTokenForRepo(db, companyId, "TEA-Core", "Trading-Signal-Platform");

    expect(isGitHubTokenResolution(result)).toBe(false);
    if (!isGitHubTokenResolution(result)) {
      expect(result.token).toBeNull();
      expect(result.reason).toBe("No GitHub token bound to project for TEA-Core/Trading-Signal-Platform");
    }
  });

  it("returns failure when repo is not found at company or project scope", async () => {
    mockGetByName.mockResolvedValue(null);

    const { resolveGitHubTokenForRepo } = await import("../services/merge-arming.js");
    const result = await resolveGitHubTokenForRepo(db, companyId, "TEA-Core", "Some-Unknown-Repo");

    expect(isGitHubTokenResolution(result)).toBe(false);
    if (!isGitHubTokenResolution(result)) {
      expect(result.token).toBeNull();
      expect(result.reason).toBe("No GitHub token resolvable for TEA-Core/Some-Unknown-Repo (repo not found at company or project scope)");
    }
  });
});

describe("guard: shouldPublishApprovalStatus (SUP-12558)", () => {
  it("approved decision on a review stage returns true", () => {
    expect(
      shouldPublishApprovalStatus({ stageId: "s", stageType: "review", outcome: "approved", body: "" }),
    ).toBe(true);
  });

  it("approved decision on an approval stage returns true (pre-existing path)", () => {
    expect(
      shouldPublishApprovalStatus({ stageId: "s", stageType: "approval", outcome: "approved", body: "" }),
    ).toBe(true);
  });

  it("changes_requested decision on a review stage returns false", () => {
    expect(
      shouldPublishApprovalStatus({ stageId: "s", stageType: "review", outcome: "changes_requested", body: "" }),
    ).toBe(false);
  });

  it("rejected decision on a review stage returns false", () => {
    expect(
      shouldPublishApprovalStatus({ stageId: "s", stageType: "review", outcome: "rejected", body: "" }),
    ).toBe(false);
  });

  it("null decision returns false", () => {
    expect(shouldPublishApprovalStatus(null)).toBe(false);
  });

  it("undefined decision returns false", () => {
    expect(shouldPublishApprovalStatus(undefined)).toBe(false);
  });
});

describeEmbeddedPostgres(
  "publishApprovalStatus delivery-identity gate (ADR-091 D1, SUP-14676)",
  () => {
    let db: Db;
    let companyId: string;
    let issueId: string;
    let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

    const HEAD_SHA = "abc123def456789012345678901234567890abcd";
    const DELIVERY_BRANCH = "SUP-14676-own-delivery-branch";
    const DELIVERY_REPO_URL = "https://github.com/TEA-Core/paperclip";

    beforeAll(async () => {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-merge-arming-gate-");
      db = createDb(tempDb.connectionString);
    }, 20_000);

    afterAll(async () => {
      await tempDb?.cleanup();
    });

    beforeEach(async () => {
      vi.resetAllMocks();
      mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
      mockResolveSecretValue.mockResolvedValue(GITHUB_TOKEN);

      await db.delete(externalObjectMentions);
      await db.delete(externalObjects);
      await db.delete(issues);
      await db.delete(executionWorkspaces);
      await db.delete(projectWorkspaces);
      await db.delete(projects);
      await db.delete(companies);

      const companyRows = await db
        .insert(companies)
        .values({ name: "Gate Company", issuePrefix: "SUP", mergeArmingEnabled: true })
        .returning();
      companyId = companyRows[0]!.id;

      issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Gate Issue",
        status: "in_progress",
      });
    });

    afterEach(async () => {
      await db.delete(externalObjectMentions);
      await db.delete(externalObjects);
      await db.delete(issues);
      await db.delete(executionWorkspaces);
      await db.delete(projectWorkspaces);
      await db.delete(projects);
      await db.delete(companies);
    });

    async function seedDeliveryIdentity(branch: string | null, repoUrl: string | null) {
      const [projectRow] = await db
        .insert(projects)
        .values({
          id: randomUUID(),
          companyId,
          name: "TEA-Core/paperclip",
          status: "in_progress",
        })
        .returning();
      const [ewRow] = await db
        .insert(executionWorkspaces)
        .values({
          id: randomUUID(),
          companyId,
          projectId: projectRow!.id,
          mode: "isolated",
          strategyType: "git_worktree",
          name: "card-workspace",
          status: "active",
          branchName: branch,
          repoUrl,
        })
        .returning();
      await db
        .update(issues)
        .set({ projectId: projectRow!.id, executionWorkspaceId: ewRow!.id })
        .where(eq(issues.id, issueId));
    }

    async function seedMention(owner: string, repo: string, number: number, headRefName: string | null) {
      const obj = createPRExternalObject(companyId, owner, repo, number, { headRefName });
      const [externalObj] = await db.insert(externalObjects).values(obj).returning();
      await db.insert(externalObjectMentions).values({
        companyId,
        sourceIssueId: issueId,
        sourceKind: "comment",
        objectId: externalObj!.id,
        objectType: "pull_request",
        providerKey: "github",
      });
    }

    it(
      "refuses to stamp a PR the card merely cited (same repo, different branch) — not_delivered, zero writes",
      async () => {
        await seedDeliveryIdentity(DELIVERY_BRANCH, DELIVERY_REPO_URL);
        // The card cited another card's PR: same repo, but the head ref is that card's branch.
        await seedMention("TEA-Core", "paperclip", 42, "SUP-14671-other-card-branch");

        const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
          enforceDeliveryIdentity: true,
        });

        expect(result.kind).toBe("skipped");
        expect(result.message).toBe(
          "status:skipped:not_delivered: TEA-Core/paperclip#42 head TEA-Core/paperclip:SUP-14671-other-card-branch is not this card's delivery branch SUP-14676-own-delivery-branch",
        );
        expect(result.headSha).toBeUndefined();
        expect(mockGhFetch).not.toHaveBeenCalled();
      },
    );

    it(
      "publishes as today when the sole candidate matches the card's delivery repo AND branch",
      async () => {
        await seedDeliveryIdentity(DELIVERY_BRANCH, DELIVERY_REPO_URL);
        await seedMention("TEA-Core", "paperclip", 42, DELIVERY_BRANCH);

        mockGhFetch
          .mockResolvedValueOnce(
            createMockResponse({
              head: { sha: HEAD_SHA },
              html_url: "https://github.com/TEA-Core/paperclip/pull/42",
            }),
          )
          .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

        const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
          enforceDeliveryIdentity: true,
        });

        expect(result.kind).toBe("armed");
        expect(result.headSha).toBe(HEAD_SHA);
        expect(mockGhFetch).toHaveBeenCalledTimes(2);
        const statusCall = mockGhFetch.mock.calls[1]!;
        expect(statusCall[0]).toBe(
          `https://api.github.com/repos/TEA-Core/paperclip/statuses/${HEAD_SHA}`,
        );
        expect(statusCall[1]).toMatchObject({
          method: "POST",
          headers: { authorization: `Bearer ${GITHUB_TOKEN}` },
        });
        const body = JSON.parse(statusCall[1]!.body as string);
        expect(body.state).toBe("success");
        expect(body.context).toBe("paperclip/approved");
      },
    );

    it(
      "refuses a coordinating card that cited an external (different-repo) PR — not_delivered, zero writes (SUP-14671 shape)",
      async () => {
        await seedDeliveryIdentity(DELIVERY_BRANCH, DELIVERY_REPO_URL);
        // A coordinating card cited a PR in a dependency repo it did not deliver.
        await seedMention("some-org", "upstream-lib", 7, "some-org/release-branch");

        const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
          enforceDeliveryIdentity: true,
        });

        expect(result.kind).toBe("skipped");
        expect(result.message).toBe(
          "status:skipped:not_delivered: some-org/upstream-lib#7 head repo some-org/upstream-lib is not this card's delivery repo TEA-Core/paperclip; a deliverable in some-org/upstream-lib must be filed under a project bound to that repo (ADR-091 D5)",
        );
        expect(mockGhFetch).not.toHaveBeenCalled();
      },
    );

    it(
      "fails closed when the card's delivery identity cannot be resolved (no branch recorded)",
      async () => {
        await seedDeliveryIdentity(null, DELIVERY_REPO_URL);
        await seedMention("TEA-Core", "paperclip", 42, "whatever-branch");

        const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
          enforceDeliveryIdentity: true,
        });

        expect(result.kind).toBe("skipped");
        expect(result.message).toBe(
          "status:skipped:delivery_identity_unresolved: no delivery branch recorded on this card's execution workspace; refusing to stamp a PR this card cannot be proven to have delivered (ADR-091 D4, fail closed)",
        );
        expect(mockGhFetch).not.toHaveBeenCalled();
      },
    );

    // The live-discovery path (SUP-13313/SUP-13831) is reached with ZERO cached
    // mentions and resolves a PR only via the anchored card-pull-request
    // predicate (SUP-17162): a body-only citation is not an anchor and is not
    // resolved. It is a second stamp path and takes the same gate.
    it(
      "does NOT resolve a zero-mention card whose live-discovered PR only CITES its identifier — no-pr, zero status writes (SUP-17162)",
      async () => {
        await seedDeliveryIdentity(DELIVERY_BRANCH, DELIVERY_REPO_URL);
        // No cached mentions at all: a coordination card. The open PR in the
        // project repo carries this card's identifier in its body only — it was
        // delivered from another card's branch.
        mockGhFetch.mockResolvedValueOnce(
          createMockResponse([
            {
              number: 99,
              draft: false,
              head: { ref: "SUP-14671-other-card-branch" },
              title: "coordination follow-up",
              body: "Rolls up SUP-14676 and its siblings.",
            },
          ]),
        );

        const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
          enforceDeliveryIdentity: true,
        });

        expect(result.kind).toBe("skipped");
        expect(result.message).toBe(
          "status:skipped:no-pr: no OPEN linked PR (cached mentions filtered: none; live re-resolve found 0)",
        );
        // Only the open-PR listing; no head-SHA read and no status POST.
        expect(mockGhFetch).toHaveBeenCalledTimes(1);
        expect(mockGhFetch.mock.calls[0]![0]).toBe(
          "https://api.github.com/repos/TEA-Core/paperclip/pulls?state=open&per_page=100",
        );
      },
    );

    it(
      "fails closed on the live path when no delivery branch is recorded — never falls back to identifier-substring authorization",
      async () => {
        await seedDeliveryIdentity(null, DELIVERY_REPO_URL);
        mockGhFetch.mockResolvedValueOnce(
          createMockResponse([
            {
              number: 99,
              draft: false,
              head: { ref: "SUP-14676-looks-like-ours" },
              title: "SUP-14676 deliver",
              body: null,
            },
          ]),
        );

        const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
          enforceDeliveryIdentity: true,
        });

        expect(result.kind).toBe("skipped");
        expect(result.message).toBe(
          "status:skipped:delivery_identity_unresolved: no delivery branch recorded on this card's execution workspace; refusing to stamp a PR this card cannot be proven to have delivered (ADR-091 D4, fail closed)",
        );
        expect(mockGhFetch).toHaveBeenCalledTimes(1);
      },
    );

    it(
      "still publishes on the live path when the discovered PR head ref IS the card's delivery branch (SUP-13313 happy path preserved)",
      async () => {
        await seedDeliveryIdentity(DELIVERY_BRANCH, DELIVERY_REPO_URL);
        mockGhFetch
          .mockResolvedValueOnce(
            createMockResponse([
              {
                number: 99,
                draft: false,
                head: { ref: DELIVERY_BRANCH },
                title: "deliver SUP-14676",
                body: null,
              },
            ]),
          )
          .mockResolvedValueOnce(
            createMockResponse({
              head: { sha: HEAD_SHA },
              html_url: "https://github.com/TEA-Core/paperclip/pull/99",
            }),
          )
          .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

        const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
          enforceDeliveryIdentity: true,
        });

        expect(result.kind).toBe("armed");
        expect(result.message).toContain("live re-resolve");
        expect(result.headSha).toBe(HEAD_SHA);
        expect(mockGhFetch).toHaveBeenCalledTimes(3);
        expect(mockGhFetch.mock.calls[2]![0]).toBe(
          `https://api.github.com/repos/TEA-Core/paperclip/statuses/${HEAD_SHA}`,
        );
      },
    );

    // SUP-14715 D-A: the cached-mention D1 gate previously read nested head.ref
    // / flat headRefName — neither of which the GitHub external-object provider
    // writes. It now reads the canonical flat headRef key (with nested head.ref
    // and flat headRefName tolerated for legacy cached rows). This is the
    // cached-mention stamp path that had zero coverage under the real provider
    // shape.
    async function seedMentionWithData(
      owner: string,
      repo: string,
      number: number,
      data: Record<string, unknown>,
    ) {
      const [externalObj] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "github",
          objectType: "pull_request",
          externalId: `${owner}/${repo}#pull/${number}`,
          data: { state: "open", draft: false, node_id: NODE_ID, ...data },
        })
        .returning();
      await db.insert(externalObjectMentions).values({
        companyId,
        sourceIssueId: issueId,
        sourceKind: "comment",
        objectId: externalObj!.id,
        objectType: "pull_request",
        providerKey: "github",
      });
    }

    it("resolveLinkedPullRequests populates headRefName from a data.headRef-only row (the provider shape)", async () => {
      await seedMentionWithData("TEA-Core", "paperclip", 42, { headRef: "SUP-14715-canonical" });

      const prs = await resolveLinkedPullRequests(db, companyId, issueId);

      expect(prs).toHaveLength(1);
      expect(prs[0]!.headRefName).toBe("SUP-14715-canonical");
    });

    it("arms the cached-mention card whose delivery branch equals a headRef-only row's branch (canonical provider shape)", async () => {
      await seedDeliveryIdentity(DELIVERY_BRANCH, DELIVERY_REPO_URL);
      await seedMentionWithData("TEA-Core", "paperclip", 42, { headRef: DELIVERY_BRANCH });

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({
            head: { sha: HEAD_SHA },
            html_url: "https://github.com/TEA-Core/paperclip/pull/42",
          }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
        enforceDeliveryIdentity: true,
      });

      expect(result.kind).toBe("armed");
      expect(result.headSha).toBe(HEAD_SHA);
      expect(mockGhFetch).toHaveBeenCalledTimes(2);
      expect(mockGhFetch.mock.calls[1]![0]).toBe(
        `https://api.github.com/repos/TEA-Core/paperclip/statuses/${HEAD_SHA}`,
      );
    });

    it("refuses not_delivered when the card's branch differs from a headRef-only row's branch (canonical provider shape)", async () => {
      await seedDeliveryIdentity(DELIVERY_BRANCH, DELIVERY_REPO_URL);
      await seedMentionWithData("TEA-Core", "paperclip", 42, {
        headRef: "SUP-14714-other-card-branch",
      });

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
        enforceDeliveryIdentity: true,
      });

      expect(result.kind).toBe("skipped");
      expect(result.message).toBe(
        "status:skipped:not_delivered: TEA-Core/paperclip#42 head TEA-Core/paperclip:SUP-14714-other-card-branch is not this card's delivery branch SUP-14676-own-delivery-branch",
      );
      expect(result.headSha).toBeUndefined();
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("still arms a legacy cached row that stores the head ref under nested head.ref", async () => {
      await seedDeliveryIdentity(DELIVERY_BRANCH, DELIVERY_REPO_URL);
      await seedMentionWithData("TEA-Core", "paperclip", 42, { head: { ref: DELIVERY_BRANCH } });

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({
            head: { sha: HEAD_SHA },
            html_url: "https://github.com/TEA-Core/paperclip/pull/42",
          }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
        enforceDeliveryIdentity: true,
      });

      expect(result.kind).toBe("armed");
      expect(result.headSha).toBe(HEAD_SHA);
    });

    it("still arms a legacy cached row that stores the head ref under flat headRefName", async () => {
      await seedDeliveryIdentity(DELIVERY_BRANCH, DELIVERY_REPO_URL);
      await seedMentionWithData("TEA-Core", "paperclip", 42, { headRefName: DELIVERY_BRANCH });

      mockGhFetch
        .mockResolvedValueOnce(
          createMockResponse({
            head: { sha: HEAD_SHA },
            html_url: "https://github.com/TEA-Core/paperclip/pull/42",
          }),
        )
        .mockResolvedValueOnce(createMockResponse({ id: 12345 }));

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
        enforceDeliveryIdentity: true,
      });

      expect(result.kind).toBe("armed");
      expect(result.headSha).toBe(HEAD_SHA);
    });

    it("fails closed with the unchanged not_delivered message when the row has none of headRef / head.ref / headRefName", async () => {
      await seedDeliveryIdentity(DELIVERY_BRANCH, DELIVERY_REPO_URL);
      await seedMentionWithData("TEA-Core", "paperclip", 42, {});

      const result = await publishApprovalStatus(db, companyId, issueId, "SUP-14676", {
        enforceDeliveryIdentity: true,
      });

      expect(result.kind).toBe("skipped");
      expect(result.message).toBe(
        "status:skipped:not_delivered: TEA-Core/paperclip#42 head TEA-Core/paperclip:(unreadable) is not this card's delivery branch SUP-14676-own-delivery-branch",
      );
      expect(result.headSha).toBeUndefined();
      expect(mockGhFetch).not.toHaveBeenCalled();
    });
  },
);

// SUP-24409: PR 1214 no longer adds an arm-time fallback. A PR on the card's own execution-workspace
// branch whose title and head ref do not name the card (the SUP-24405 / TEA-Core/paperclip#1210 shape)
// is refused exactly as on base; the support sweep or a hand arm handles it.
describeEmbeddedPostgres("armMergeOnApproval own-branch PR without a textual owner (SUP-24409, base behaviour)", () => {
  let db: Db;
  let companyId: string;
  let issueId: string;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const OWN_BRANCH = "fm/paperclip-1067-residuals-followup";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-merge-arming-own-branch-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue(GITHUB_TOKEN);
    mockGhFetch.mockResolvedValue(createMockResponse({}));
    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);

    const [company] = await db.insert(companies)
      .values({ name: "Own Branch Company", issuePrefix: "SUP", mergeArmingEnabled: true }).returning();
    companyId = company!.id;
    const [project] = await db.insert(projects)
      .values({ id: randomUUID(), companyId, name: "TEA-Core/paperclip", status: "in_progress" }).returning();
    await db.insert(projectWorkspaces).values({
      id: randomUUID(), companyId, projectId: project!.id, name: "paperclip", repoUrl: "https://github.com/TEA-Core/paperclip", isPrimary: true,
    });
    const [workspace] = await db.insert(executionWorkspaces).values({
      id: randomUUID(), companyId, projectId: project!.id, mode: "isolated_workspace", strategyType: "git_worktree",
      name: "card-workspace", status: "active", branchName: OWN_BRANCH, repoUrl: "https://github.com/TEA-Core/paperclip",
    }).returning();
    issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, projectId: project!.id, title: "Stamp card", status: "done", identifier: "SUP-24405",
      executionWorkspaceId: workspace!.id, executionPolicy: EXECUTION_POLICY, executionState: APPROVED_STATE,
    });
    await db.insert(issues).values({
      id: randomUUID(), companyId, title: "Named card", status: "done", identifier: "SUP-24000",
      executionPolicy: EXECUTION_POLICY, executionState: APPROVED_STATE,
    });
  });

  async function mentionPr(title: string) {
    const obj = createPRExternalObject(companyId, "TEA-Core", "paperclip", 1210, { headRefName: OWN_BRANCH, title });
    obj.data.headRepoFullName = "TEA-Core/paperclip";
    const [externalObj] = await db.insert(externalObjects).values(obj).returning();
    await db.insert(externalObjectMentions).values({
      companyId, sourceIssueId: issueId, sourceKind: "comment", objectId: externalObj!.id, objectType: "pull_request", providerKey: "github",
    });
  }

  it("refuses the PR 1210 shape (title names another card, head is the card's own branch) as not-pr-owner", async () => {
    await mentionPr("fix(SUP-24000): close PR 1067 executionPolicy PATCH residuals");

    const result = await armMergeOnApproval(db, companyId, issueId, DECISION);

    expect(result).toEqual({
      kind: "skipped",
      message: "skipped:not-pr-owner: PR 1210 title=[SUP-24000] branch=(none) — none is the transitioning issue",
    });
    expect(mockGhFetch).not.toHaveBeenCalled();
  });

  it("refuses a PR on the card's own branch whose title names no card as unowned-branch", async () => {
    await mentionPr("chore: residuals follow-up");

    const result = await armMergeOnApproval(db, companyId, issueId, DECISION);

    expect(result).toEqual({
      kind: "skipped",
      message: "skipped:unowned-branch: PR title and headRefName do not name a SUP-\\d+ owner",
    });
    expect(mockGhFetch).not.toHaveBeenCalled();
  });
});

// SUP-28587: an approved stamp card is delivered through the review-approval
// flow, so it has no pr-delivery work product or consumed receipt for
// readCardRecordedMergeHeads. When GitHub deleted its delivery branch at
// merge, readCardClosingHead may instead accept the card's recorded
// approvalStatus.finalDelivery when GitHub reports that exact pull request
// merged at the recorded head. Every other shape keeps refusing.
describeEmbeddedPostgres("readCardClosingHead finalDelivery fallback", () => {
  const OWNER = "TEA-Core";
  const REPO = "paperclip";
  const BRANCH = "SUP-28587-delivery";
  const PR_NUMBER = 404;
  const APPROVED_HEAD = "a".repeat(40);
  const OTHER_HEAD = "b".repeat(40);
  const DECISION_ID = "decision-28587";

  let db: Db;
  let companyId: string;
  let issueId: string;
  let workspaceId: string | null;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-closing-head-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue(GITHUB_TOKEN);
    mockGhFetch.mockResolvedValue(createMockResponse({}));
    await db.delete(issueDeliveryReceipts);
    await db.delete(issueWorkProducts);
    await db.delete(activityLog);
    await db.delete(executionWorkspaces);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);

    const [company] = await db.insert(companies)
      .values({ name: "Closing Head Company", issuePrefix: "SUP", mergeArmingEnabled: true }).returning();
    companyId = company!.id;
    const [project] = await db.insert(projects)
      .values({ id: randomUUID(), companyId, name: `${OWNER}/${REPO}`, status: "in_progress" }).returning();
    await db.insert(projectWorkspaces).values({
      id: randomUUID(), companyId, projectId: project!.id, name: REPO,
      repoUrl: `https://github.com/${OWNER}/${REPO}`, isPrimary: true,
    });
    const [workspace] = await db.insert(executionWorkspaces).values({
      id: randomUUID(), companyId, projectId: project!.id, mode: "isolated_workspace", strategyType: "git_worktree",
      name: "stamp-workspace", status: "active", branchName: BRANCH, repoUrl: `https://github.com/${OWNER}/${REPO}`,
    }).returning();
    workspaceId = workspace!.id;
    issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, projectId: project!.id, title: "Stamp card", status: "in_progress",
      identifier: "SUP-28587", executionWorkspaceId: workspaceId,
      executionState: {
        lastDecisionId: DECISION_ID,
        approvalStatus: { finalDelivery: { owner: OWNER, repo: REPO, number: PR_NUMBER, headSha: APPROVED_HEAD, decisionId: DECISION_ID } },
      },
    });
  });

  afterEach(async () => {
    await db.delete(issueDeliveryReceipts);
    await db.delete(issueWorkProducts);
    await db.delete(activityLog);
    await db.delete(executionWorkspaces);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  const issueArg = () => ({
    id: issueId,
    companyId,
    projectId: null,
    projectWorkspaceId: null,
    executionWorkspaceId: workspaceId,
  });

  async function setFinalDelivery(finalDelivery: Record<string, unknown> | null) {
    await db.update(issues).set({
      executionState: finalDelivery === null ? {} : { lastDecisionId: DECISION_ID, approvalStatus: { finalDelivery } },
    }).where(eq(issues.id, issueId));
  }

  type GhPlan = {
    branchStatus?: number;
    /** Status for branch reads after the first one (the deletion confirmation read). Defaults to branchStatus. */
    confirmationStatus?: number;
    /** When true, branch reads after the first one fail with a network error. */
    confirmationThrows?: boolean;
    branchSha?: string;
    prStatus?: number;
    prMerged?: boolean;
    prMergedAt?: string;
    prState?: string;
    prHeadSha?: string;
    prHeadRef?: string;
    prHeadRepo?: string;
    prThrows?: boolean;
    /** When set, only this PR number is served merged; any other number 404s. */
    prServedNumber?: number;
    prBaseRef?: string;
    branchListStatus?: number;
    branchListLink?: string;
    /** Other closed PRs of the delivery branch served by the pulls list. */
    otherPullRequests?: Array<{ number: number; headSha: string; merged: boolean; headRef?: string; mergedAt?: string }>;
  };

  function serveGitHub(plan: GhPlan) {
    let branchReads = 0;
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/pulls?")) {
        const status = plan.branchListStatus ?? 200;
        if (status !== 200) return createMockResponse({ message: "pull request list failed" }, false, status);
        const query = new URL(url).searchParams;
        if (query.get("state") !== "closed" || query.get("head") !== `${OWNER}:${BRANCH}`) {
          return Response.json([]);
        }
        return Response.json((plan.otherPullRequests ?? []).map((pr) => ({
          number: pr.number,
          state: "closed",
          merged_at: pr.merged ? pr.mergedAt ?? "2026-01-03T00:00:00Z" : null,
          head: { sha: pr.headSha, ref: pr.headRef ?? BRANCH, repo: { full_name: `${OWNER}/${REPO}` } },
          base: { ref: plan.prBaseRef ?? "main" },
        })), { headers: plan.branchListLink === undefined ? undefined : { link: plan.branchListLink } });
      }
      if (url.includes("/git/ref/heads/")) {
        branchReads += 1;
        if (branchReads > 1 && plan.confirmationThrows) throw new Error("socket hang up");
        const status = branchReads > 1 && plan.confirmationStatus !== undefined
          ? plan.confirmationStatus
          : plan.branchStatus ?? 404;
        if (status !== 200) return createMockResponse({ message: "branch read failed" }, false, status);
        return createMockResponse({ object: { sha: plan.branchSha ?? OTHER_HEAD } }, true, 200);
      }
      const prMatch = /\/pulls\/([^/]+)$/.test(url);
      if (prMatch) {
        if (plan.prThrows) throw new Error("socket hang up");
        const status = plan.prStatus ?? 200;
        if (status !== 200) return createMockResponse({ message: "pull request read failed" }, false, status);
        const requested = Number(/\/pulls\/([^/]+)$/.exec(url)![1]);
        if (plan.prServedNumber !== undefined && requested !== plan.prServedNumber) {
          return createMockResponse({ message: "Not Found" }, false, 404);
        }
        const merged = plan.prMerged ?? true;
        return createMockResponse({
          state: plan.prState ?? (merged ? "closed" : "open"),
          draft: false,
          merged,
          merged_at: merged ? plan.prMergedAt ?? "2026-01-02T00:00:00Z" : null,
          head: {
            sha: plan.prHeadSha ?? APPROVED_HEAD,
            ref: plan.prHeadRef ?? BRANCH,
            repo: { full_name: plan.prHeadRepo ?? `${OWNER}/${REPO}` },
          },
          merge_commit_sha: "c".repeat(40),
          base: { ref: plan.prBaseRef ?? "main" },
        }, true, 200);
      }
      throw new Error(`unmodelled GitHub read: ${url}`);
    });
  }

  const pullRequestReads = () =>
    mockGhFetch.mock.calls.filter(([url]) => /\/pulls\//.test(String(url))).length;

  it("accepts the recorded finalDelivery head when the branch is deleted and GitHub reports that PR merged at that head", async () => {
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: true, source: "final_delivery", headSha: APPROVED_HEAD,
      owner: OWNER, repo: REPO, branch: BRANCH, pullRequestNumber: PR_NUMBER,
    });
    expect(mockGhFetch.mock.calls.some(([url]) => String(url).endsWith(`/repos/${OWNER}/${REPO}/pulls/${PR_NUMBER}`))).toBe(true);
    // Every credential read for the proof is scoped to the card's own company.
    expect(mockGetByName.mock.calls.length).toBeGreaterThan(0);
    expect(mockGetByName.mock.calls.every(([company]) => company === companyId)).toBe(true);
  });

  it("accepts the recorded finalDelivery head when the recorded repository differs from the branch repository only by letter case", async () => {
    await setFinalDelivery({ owner: OWNER.toLowerCase(), repo: REPO.toUpperCase(), number: PR_NUMBER, headSha: APPROVED_HEAD, decisionId: DECISION_ID });
    mockGetByName.mockImplementation(async (_companyId: string, name: string) =>
      name === "GITHUB_TOKEN" ? { id: name, name } : null,
    );
    mockResolveSecretValue.mockResolvedValueOnce("branch-spelling-token");
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: true, source: "final_delivery", headSha: APPROVED_HEAD,
      owner: OWNER, repo: REPO, branch: BRANCH, pullRequestNumber: PR_NUMBER,
    });

    expect(mockGhFetch.mock.calls.map(([url, options]) => [
      new URL(url).pathname,
      options.headers.authorization,
    ])).toEqual([
      [`/repos/${OWNER}/${REPO}/git/ref/heads/${BRANCH}`, "Bearer branch-spelling-token"],
      [`/repos/${OWNER.toLowerCase()}/${REPO.toUpperCase()}/pulls/${PR_NUMBER}`, `Bearer ${GITHUB_TOKEN}`],
      [`/repos/${OWNER}/${REPO}/git/ref/heads/${BRANCH}`, `Bearer ${GITHUB_TOKEN}`],
      [`/repos/${OWNER}/${REPO}/pulls`, `Bearer ${GITHUB_TOKEN}`],
      [`/repos/${OWNER}/${REPO}/git/ref/heads/${BRANCH}`, `Bearer ${GITHUB_TOKEN}`],
    ]);
  });

  it("accepts the recorded finalDelivery head when the branch repository is recorded in upper case and the record is in lower case", async () => {
    await db.update(executionWorkspaces)
      .set({ repoUrl: `https://github.com/${OWNER}/${REPO.toUpperCase()}` })
      .where(eq(executionWorkspaces.id, workspaceId!));
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: true, source: "final_delivery", headSha: APPROVED_HEAD,
      owner: OWNER, repo: REPO.toUpperCase(), branch: BRANCH, pullRequestNumber: PR_NUMBER,
    });
  });

  it("refuses when the credential that reads the merged PR can see the delivery branch", async () => {
    mockGetByName.mockImplementation(async (_companyId: string, name: string) =>
      name === "GITHUB_TOKEN" || name === "GH_TOKEN" ? { id: name, name } : null,
    );
    mockResolveSecretValue.mockImplementation(async (_companyId: string, secretId: string) =>
      secretId === "GITHUB_TOKEN" ? "stale-token" : GITHUB_TOKEN,
    );
    serveGitHub({ prMerged: true });
    const serveRead = mockGhFetch.getMockImplementation()!;
    mockGhFetch.mockImplementation(async (url: string, options: { headers: Record<string, string> }) => {
      const isBranchRead = url.includes("/git/ref/heads/");
      if (options.headers.authorization === "Bearer stale-token") {
        return createMockResponse({}, false, isBranchRead ? 404 : 403);
      }
      if (isBranchRead) return createMockResponse({ object: { sha: OTHER_HEAD } }, true, 200);
      return serveRead(url, options);
    });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("keeps the live branch head and makes no PR read when the delivery branch is still present", async () => {
    serveGitHub({ branchStatus: 200, branchSha: OTHER_HEAD, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: true, headSha: OTHER_HEAD, owner: OWNER, repo: REPO, branch: BRANCH,
    });
    expect(pullRequestReads()).toBe(0);
  });

  it.each([403, 503])("refuses without a PR read when the branch head is unreadable with HTTP %s (not deleted)", async (branchStatus) => {
    serveGitHub({ branchStatus, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
    expect(pullRequestReads()).toBe(0);
  });

  it.each([
    ["a different head branch", { prHeadRef: BRANCH.toLowerCase() }],
    ["a different head repository", { prHeadRepo: `fork/${REPO}` }],
  ] as const)("refuses when the merged PR has %s", async (_label, plan) => {
    serveGitHub(plan);

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("refuses when GitHub reports the recorded PR merged at another head", async () => {
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: OTHER_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it.each([
    ["open and unmerged", { prMerged: false, prState: "open" }],
    ["closed and unmerged", { prMerged: false, prState: "closed" }],
  ])("refuses when the recorded PR is %s at the recorded head", async (_label, plan) => {
    serveGitHub({ branchStatus: 404, prHeadSha: APPROVED_HEAD, ...plan });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("refuses when the recorded PR cannot be found on GitHub", async () => {
    serveGitHub({ branchStatus: 404, prStatus: 404 });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("refuses when the GitHub PR read fails with a server error", async () => {
    serveGitHub({ branchStatus: 404, prStatus: 500 });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("refuses when the GitHub PR read fails with a network error", async () => {
    serveGitHub({ branchStatus: 404, prThrows: true });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it.each([
    ["no approvalStatus at all", null],
    ["an empty finalDelivery record", {}],
  ])("refuses when the card holds %s, even though GitHub would report a merged PR at the head", async (_label, finalDelivery) => {
    await setFinalDelivery(finalDelivery as Record<string, unknown> | null);
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it.each([
    ["owner", "owner"],
    ["repo", "repo"],
    ["number", "number"],
    ["headSha", "headSha"],
    ["decisionId", "decisionId"],
  ])("refuses when the finalDelivery record is missing its %s field, even though GitHub would report a merged PR at the head", async (_label, field) => {
    const record: Record<string, unknown> = { owner: OWNER, repo: REPO, number: PR_NUMBER, headSha: APPROVED_HEAD, decisionId: DECISION_ID };
    delete record[field];
    await setFinalDelivery(record);
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("refuses when the finalDelivery record belongs to an earlier decision, even though GitHub would report a merged PR at the head", async () => {
    await setFinalDelivery({ owner: OWNER, repo: REPO, number: PR_NUMBER, headSha: APPROVED_HEAD, decisionId: "decision-earlier" });
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("refuses when the finalDelivery number is not a number, even though GitHub would report a merged PR at the head", async () => {
    await setFinalDelivery({ owner: OWNER, repo: REPO, number: String(PR_NUMBER), headSha: APPROVED_HEAD, decisionId: DECISION_ID });
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it.each([
    ["another owner with the same repo name", { owner: "Other", repo: REPO }],
    ["another repo under the same owner", { owner: OWNER, repo: "elsewhere" }],
  ])("refuses when the finalDelivery record names %s, even though GitHub would report its PR merged at the head", async (_label, fields) => {
    await setFinalDelivery({ ...fields, number: PR_NUMBER, headSha: APPROVED_HEAD, decisionId: DECISION_ID });
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("refuses when the finalDelivery record names another pull request number than the merged approved one", async () => {
    await setFinalDelivery({ owner: OWNER, repo: REPO, number: PR_NUMBER + 1, headSha: APPROVED_HEAD, decisionId: DECISION_ID });
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD, prServedNumber: PR_NUMBER });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it.each([
    { heads: [OTHER_HEAD], expected: { ok: true, source: "recorded_merge", headSha: OTHER_HEAD } },
    { heads: [OTHER_HEAD, APPROVED_HEAD], expected: { ok: false, reason: "recorded_merge_heads_conflict" } },
  ])("preserves the recorded merge result with $heads and a valid certificate", async ({ heads, expected }) => {
    const [product] = await db.insert(issueWorkProducts).values({
      companyId, issueId, type: "pull_request", provider: "github", title: "Delivery PR", status: "merged",
      metadata: { repository: `${OWNER}/${REPO}`.toLowerCase(), prNumber: PR_NUMBER },
    }).returning();
    await db.insert(activityLog).values({
      companyId, actorType: "system", actorId: "pr-delivery", action: "issue.work_product_updated",
      entityType: "issue", entityId: issueId, details: { workProductId: product!.id, status: "merged" },
    });
    await db.insert(issueDeliveryReceipts).values(heads.map<typeof issueDeliveryReceipts.$inferInsert>((headSha) => ({
      companyId, sourceIssueId: issueId, provider: "github", owner: OWNER, repo: REPO,
      pullRequestNumber: PR_NUMBER, headSha, branchName: BRANCH,
      recoveryReason: "recorded merge precedence", authorizedByActorType: "user",
      authorizedByActorId: "cloud-user-1", idempotencyKey: `closing-head-${headSha}`, state: "consumed",
    })));
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual(expected);
  });

  it.each([403, 503])("refuses when the first branch read is 404 and the PR merged at the certified head, but the confirmation read answers HTTP %s", async (confirmationStatus) => {
    serveGitHub({ branchStatus: 404, confirmationStatus, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("refuses when the first branch read is 404 and the PR merged at the certified head, but the confirmation read fails with a network error", async () => {
    serveGitHub({ branchStatus: 404, confirmationThrows: true, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("refuses when the certified PR merged into another base branch than the card's recorded delivery base", async () => {
    await db.update(executionWorkspaces).set({ baseRef: "main" }).where(eq(executionWorkspaces.id, workspaceId!));
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD, prBaseRef: "release-2026" });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("accepts when the certified PR merged into the card's recorded delivery base", async () => {
    await db.update(executionWorkspaces).set({ baseRef: "origin/main" }).where(eq(executionWorkspaces.id, workspaceId!));
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD, prBaseRef: "main" });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: true, source: "final_delivery", headSha: APPROVED_HEAD,
      owner: OWNER, repo: REPO, branch: BRANCH, pullRequestNumber: PR_NUMBER,
    });
  });

  it.each([
    ["earlier", "2026-01-01T00:00:00Z", true],
    ["at the same time", "2026-01-02T00:00:00Z", false],
    ["later", "2026-01-03T00:00:00Z", false],
  ])("checks whether a sibling merge at another head was %s", async (_order, mergedAt, ok) => {
    serveGitHub({
      prMergedAt: "2026-01-02T00:00:00Z",
      otherPullRequests: [{ number: PR_NUMBER + 1, headSha: OTHER_HEAD, merged: true, mergedAt }],
    });

    await expect(readCardClosingHead(db, issueArg())).resolves.toMatchObject(
      ok ? { ok: true, source: "final_delivery", headSha: APPROVED_HEAD } : { ok: false, reason: "delivery_head_unreadable" },
    );
  });

  it("refuses when the branch is recreated during the closed PR history read", async () => {
    serveGitHub({});
    const serveRead = mockGhFetch.getMockImplementation()!;
    let recreated = false;
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/pulls?")) recreated = true;
      if (recreated && url.includes("/git/ref/heads/")) {
        return Response.json({ object: { sha: OTHER_HEAD } });
      }
      return serveRead(url);
    });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("refuses a later merge that deletes the branch before its absence is confirmed", async () => {
    const otherPullRequests: NonNullable<GhPlan["otherPullRequests"]> = [];
    serveGitHub({ otherPullRequests });
    const serveRead = mockGhFetch.getMockImplementation()!;
    let branchReads = 0;
    mockGhFetch.mockImplementation(async (url: string) => {
      if (url.includes("/git/ref/heads/") && ++branchReads === 2) {
        otherPullRequests.push({ number: PR_NUMBER + 1, headSha: OTHER_HEAD, merged: true });
      }
      return serveRead(url);
    });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it.each([
    { merged_at: "2026-01-03T00:00:00Z" },
    { head: { ref: "" }, merged_at: null },
    { head: { ref: BRANCH } },
    { head: { ref: BRANCH }, merged_at: "invalid" },
  ])("refuses malformed sibling history (%j)", async (sibling) => {
    serveGitHub({});
    const serveRead = mockGhFetch.getMockImplementation()!;
    mockGhFetch.mockImplementation(async (url: string) =>
      url.includes("/pulls?") ? Response.json([{ number: PR_NUMBER + 1, ...sibling }]) : serveRead(url),
    );

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("accepts when another PR from the same branch merged only at the certified head", async () => {
    serveGitHub({
      branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD,
      otherPullRequests: [{ number: PR_NUMBER + 1, headSha: APPROVED_HEAD, merged: true }],
    });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: true, source: "final_delivery", headSha: APPROVED_HEAD,
      owner: OWNER, repo: REPO, branch: BRANCH, pullRequestNumber: PR_NUMBER,
    });
  });

  it("accepts when another PR from the same branch closed unmerged at another head", async () => {
    serveGitHub({
      branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD,
      otherPullRequests: [{ number: PR_NUMBER + 1, headSha: OTHER_HEAD, merged: false }],
    });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: true, source: "final_delivery", headSha: APPROVED_HEAD,
      owner: OWNER, repo: REPO, branch: BRANCH, pullRequestNumber: PR_NUMBER,
    });
  });

  it("refuses when the list of other PRs from the same branch cannot be read", async () => {
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD, branchListStatus: 503 });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("accepts when another PR from a different branch merged at another head", async () => {
    serveGitHub({
      branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD,
      otherPullRequests: [{ number: PR_NUMBER + 1, headSha: OTHER_HEAD, merged: true, headRef: "other-branch" }],
    });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: true, source: "final_delivery", headSha: APPROVED_HEAD,
      owner: OWNER, repo: REPO, branch: BRANCH, pullRequestNumber: PR_NUMBER,
    });
  });

  it.each([
    ["has no pagination header", undefined, true],
    ["links to a next page", '<https://api.github.com/repositories/1/pulls?page=2>; rel="next"', false],
    ["has unreadable pagination metadata", "invalid", false],
  ])("checks completeness when a full history page %s", async (_label, branchListLink, ok) => {
    serveGitHub({
      branchListLink,
      otherPullRequests: Array.from({ length: 100 }, (_, i) => ({ number: 500 + i, headSha: OTHER_HEAD, merged: false })),
    });

    await expect(readCardClosingHead(db, issueArg())).resolves.toMatchObject(
      ok ? { ok: true, source: "final_delivery", headSha: APPROVED_HEAD } : { ok: false, reason: "delivery_head_unreadable" },
    );
  });

  it.each(["installation lookup", "token mint"])("bounds a cold GitHub App %s by the closing-head deadline", async (stage) => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    mockGetByName.mockImplementation(async (_company: string, name: string) => ({ id: name, name }));
    mockResolveSecretValue.mockResolvedValue(privateKey.export({ type: "pkcs1", format: "pem" }));
    const fetchApp = vi.fn(async (url: string, init: RequestInit) => {
      if (stage === "token mint" && url.endsWith("/installation")) return Response.json({ id: 123 });
      init.signal?.throwIfAborted();
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    });
    vi.stubGlobal("fetch", fetchApp);
    const previous = closingHeadTiming.timeoutMs;
    closingHeadTiming.timeoutMs = 100;
    try {
      await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
        ok: false, reason: "delivery_head_unreadable",
      });
      expect(fetchApp).toHaveBeenCalledTimes(stage === "token mint" ? 2 : 1);
      expect(fetchApp.mock.lastCall?.[1].signal?.aborted).toBe(true);
      expect(mockGetByName.mock.calls.map(([, name]) => name)).toEqual([GITHUB_APP_PRIVATE_KEY_SECRET_NAME]);
    } finally {
      closingHeadTiming.timeoutMs = previous;
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["the delivery branch read", "branch", 1],
    ["the other pull requests list read", "list", 4],
    ["the certified pull request read", "pr", 2],
    ["the branch deletion confirmation read", "confirmation", 3],
    ["the final branch ref read", "final", 5],
  ])("bounds %s by the closing-head deadline", async (_label, stage, expectedReads) => {
    const previous = closingHeadTiming.timeoutMs;
    closingHeadTiming.timeoutMs = 500;
    try {
      if (stage === "final") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
          const controller = new AbortController();
          setTimeout(() => controller.abort(new DOMException("Deadline expired", "TimeoutError")), ms);
          return controller.signal;
        });
      }
      let abortedBeforeDeadline: boolean | undefined;
      let abortedAtDeadline: boolean | undefined;
      let branchReads = 0;
      const readSignals: Array<AbortSignal | undefined> = [];
      let pendingSignal: AbortSignal | undefined;
      mockGhFetch.mockImplementation(async (url: string, init?: { signal?: AbortSignal }) => {
        readSignals.push(init?.signal);
        const hang = async () => {
          const signal = init?.signal;
          if (!signal || signal.aborted) throw new Error("expected a live fetch signal");
          pendingSignal = signal;
          const pending = new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
          if (stage === "final") {
            vi.advanceTimersByTime(199);
            abortedBeforeDeadline = signal.aborted;
            vi.advanceTimersByTime(1);
            abortedAtDeadline = signal.aborted;
            vi.advanceTimersByTime(500);
          }
          return pending;
        };
        if (url.includes("/git/ref/heads/")) {
          branchReads += 1;
          if (stage === "final" && branchReads === 1) vi.advanceTimersByTime(300);
          if (
            (stage === "branch" && branchReads === 1) ||
            (stage === "confirmation" && branchReads === 2) ||
            (stage === "final" && branchReads === 3)
          ) return hang();
          return createMockResponse({ message: "Not Found" }, false, 404);
        }
        if (url.includes("/pulls?")) {
          if (stage === "list") return hang();
          return Response.json([]);
        }
        if (stage === "pr" && url.endsWith(`/pulls/${PR_NUMBER}`)) return hang();
        return createMockResponse({
          state: "closed", draft: false, merged: true, merged_at: "2026-01-02T00:00:00Z",
          head: { sha: APPROVED_HEAD, ref: BRANCH, repo: { full_name: `${OWNER}/${REPO}` } },
          merge_commit_sha: "c".repeat(40), base: { ref: "main" },
        }, true, 200);
      });

      await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
        ok: false, reason: "delivery_head_unreadable",
      });
      expect(pendingSignal?.aborted).toBe(true);
      expect(readSignals).toHaveLength(expectedReads);
      for (const signal of readSignals) expect(signal).toBe(pendingSignal);
      if (stage === "final") {
        expect(abortedBeforeDeadline).toBe(false);
        expect(abortedAtDeadline).toBe(true);
      }
    } finally {
      if (stage === "final") {
        vi.mocked(AbortSignal.timeout).mockRestore();
        vi.useRealTimers();
      }
      closingHeadTiming.timeoutMs = previous;
    }
  });

  async function insertCompanyCard(executionState: Record<string, unknown>, identifier: string) {
    const id = randomUUID();
    await db.insert(issues).values({
      id, companyId, title: `Company card ${identifier}`, status: "in_progress",
      identifier, executionWorkspaceId: workspaceId, executionState,
    });
    return id;
  }

  const certifiedState = (headSha: string, decisionId: string): Record<string, unknown> => ({
    lastDecisionId: decisionId,
    approvalStatus: { finalDelivery: { owner: OWNER, repo: REPO, number: PR_NUMBER, headSha, decisionId } },
  });

  it("reads the certificate of the card being closed when other cards in the company hold none", async () => {
    await setFinalDelivery(null);
    for (let i = 0; i < 12; i += 1) {
      await insertCompanyCard({}, `SUP-90${10 + i}`);
    }
    const targetHead = "d".repeat(40);
    const targetId = await insertCompanyCard(certifiedState(targetHead, "decision-other-card"), "SUP-9099");
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: targetHead });

    await expect(readCardClosingHead(db, { ...issueArg(), id: targetId })).resolves.toEqual({
      ok: true, source: "final_delivery", headSha: targetHead,
      owner: OWNER, repo: REPO, branch: BRANCH, pullRequestNumber: PR_NUMBER,
    });
  });

  it("refuses an uncertified card when other cards in the company hold certificates", async () => {
    for (let i = 0; i < 12; i += 1) {
      await insertCompanyCard(certifiedState(APPROVED_HEAD, DECISION_ID), `SUP-91${10 + i}`);
    }
    const targetId = await insertCompanyCard({}, "SUP-9199");
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, { ...issueArg(), id: targetId })).resolves.toEqual({
      ok: false, reason: "delivery_head_unreadable",
    });
  });

  it("refuses with no_recorded_delivery_branch when the card records no delivery branch, even with a merged recorded PR", async () => {
    workspaceId = null;
    serveGitHub({ branchStatus: 404, prMerged: true, prHeadSha: APPROVED_HEAD });

    await expect(readCardClosingHead(db, issueArg())).resolves.toEqual({
      ok: false, reason: "no_recorded_delivery_branch",
    });
    expect(mockGhFetch).not.toHaveBeenCalled();
  });
});
