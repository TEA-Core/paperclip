import { randomUUID } from "node:crypto";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  companies,
  applyPendingMigrations,
  createDb,
  activityLog,
  executionWorkspaces,
  externalObjectMentions,
  externalObjects,
  issueComments,
  issues,
  plugins,
  projects,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  createExternalObjectDetectorRegistry,
  createExternalObjectResolverRegistry,
  EXTERNAL_OBJECT_STUCK_THRESHOLD_SECONDS,
  externalObjectService,
  isExternalObjectStuck,
  type ExternalObjectResolver,
} from "../services/external-objects.js";
import { canonicalizeExternalObjectUrl, extractExternalObjectCanonicalUrls } from "@paperclipai/shared/external-objects-server";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createGitHubExternalObjectProvider } from "../services/github-external-object-provider.js";
import { resolveApprovalDecisionHead, resolveCardPullRequest, resolveLinkedPullRequests } from "../services/merge-arming.js";
import { GITHUB_TOKEN_SECRET_NAMES } from "../services/github-credential.js";
import { logger } from "../middleware/logger.js";

// SUP-16283 (round 1): the delivery-identity gate (resolveApprovalDecisionHead) reads a
// GitHub token via secretService and the PR head via ghFetch. Mock both so the gate test
// can drive the real gate end to end. The external-object service tests inject their own
// `fetch`/`tokenProvider`, so only the gate path reaches these mocks.
const mockGhFetch = vi.hoisted(() => vi.fn());
const mockGetByName = vi.hoisted(() => vi.fn());
const mockResolveSecretValue = vi.hoisted(() => vi.fn());

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({
    getByName: mockGetByName,
    resolveSecretValue: mockResolveSecretValue,
  }),
}));

vi.mock("../services/github-fetch.js", () => ({
  ghFetch: mockGhFetch,
  gitHubApiBase: (hostname: string) =>
    hostname === "github.com" ? "https://api.github.com" : `https://${hostname}/api/v3`,
  gitHubGraphqlUrl: (hostname: string) =>
    hostname === "github.com" ? "https://api.github.com/graphql" : `https://${hostname}/api/graphql`,
}));

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_EXTERNAL_OBJECTS_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres external object tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// SUP-16283: a GitHub API 404 (transient or genuinely absent). The provider turns
// this into a `not_found` snapshot written isTerminal:true.
function notFoundPullRequestResponse() {
  return new Response("", { status: 404, headers: { etag: '"nf"' } });
}

// The provider only writes a terminal `not_found` after a repository probe
// confirms the repo is visible (upstream probe); a hidden repo is auth_required.
function notFoundOnVisibleRepoFetch() {
  return vi.fn(async (url: string) =>
    url.endsWith("/repos/acme/app")
      ? new Response(JSON.stringify({ full_name: "acme/app" }), { status: 200, headers: { "content-type": "application/json" } })
      : notFoundPullRequestResponse());
}

// A healthy open PR whose head ref carries the delivery branch. This is the body
// the provider writes to `data.headRef` once a not_found row hydrates.
function openPullRequestResponse() {
  return new Response(
    JSON.stringify({
      state: "open",
      draft: false,
      merged: false,
      title: "SUP-16041 delivery branch",
      updated_at: "2026-09-14T01:00:00Z",
      user: { login: "octocat" },
      head: { ref: "SUP-16041-delivery", sha: "abc123def456" },
      base: { ref: "main" },
    }),
    { status: 200, headers: { "content-type": "application/json", etag: '"open-1"' } },
  );
}

describe("external object registries", () => {
  it("lets provider detectors claim urls before the generic fallback", async () => {
    const canonical = canonicalizeExternalObjectUrl("https://github.com/acme/app/pull/42");
    if (!canonical) throw new Error("expected canonical url");
    const registry = createExternalObjectDetectorRegistry([
      {
        key: "github",
        detect: ({ urls }) =>
          urls.map((url) => ({
            canonical: url,
            detectorKey: "github",
            providerKey: "github",
            objectType: "pull_request",
            externalId: "acme/app#42",
            confidence: "exact",
          })),
      },
    ]);

    const detections = await registry.detect({
      companyId: "company-1",
      urls: [canonical],
      sourceContext: {
        companyId: "company-1",
        sourceIssueId: "issue-1",
        sourceKind: "description",
        sourceRecordId: null,
        documentKey: null,
        propertyKey: null,
      },
    });

    expect(detections).toHaveLength(1);
    expect(detections[0]).toMatchObject({
      providerKey: "github",
      objectType: "pull_request",
      externalId: "acme/app#42",
    });
  });

  it("falls back to generic url objects when no provider detector claims a url", async () => {
    const canonical = canonicalizeExternalObjectUrl("https://example.com/path?token=secret#frag");
    if (!canonical) throw new Error("expected canonical url");
    const registry = createExternalObjectDetectorRegistry([]);

    const detections = await registry.detect({
      companyId: "company-1",
      urls: [canonical],
      sourceContext: {
        companyId: "company-1",
        sourceIssueId: "issue-1",
        sourceKind: "description",
        sourceRecordId: null,
        documentKey: null,
        propertyKey: null,
      },
    });

    expect(detections[0]).toMatchObject({
      providerKey: "url",
      objectType: "link",
      externalId: canonical.canonicalIdentityHash,
      displayTitle: "https://example.com/path",
    });
  });

  it("classifies a bold-wrapped github PR url as a pull_request, not a generic link", async () => {
    // A url wrapped in markdown emphasis (`**…**`) must extract to a clean
    // canonical url that the GitHub detector still recognises as a PR; before
    // the fix the trailing `**` leaked into the path and it degraded to
    // `url`/`link`, which merge-arming then reports as "no linked PR".
    const urls = extractExternalObjectCanonicalUrls(
      "Delivered as **https://github.com/acme/app/pull/375** this morning.",
    );
    expect(urls).toHaveLength(1);

    const { detector: githubDetector } = createGitHubExternalObjectProvider({} as Db, {});
    const registry = createExternalObjectDetectorRegistry([githubDetector]);
    const detections = await registry.detect({
      companyId: "company-1",
      urls,
      sourceContext: {
        companyId: "company-1",
        sourceIssueId: "issue-1",
        sourceKind: "comment",
        sourceRecordId: null,
        documentKey: null,
        propertyKey: null,
      },
    });

    expect(detections).toHaveLength(1);
    expect(detections[0]).toMatchObject({
      providerKey: "github",
      objectType: "pull_request",
      externalId: "acme/app#pull/375",
    });
  });

  it("matches resolvers by provider and optional object type", () => {
    const fallbackResolver: ExternalObjectResolver = {
      providerKey: "github",
      resolve: async () => ({
        ok: true,
        snapshot: { statusCategory: "unknown", statusTone: "neutral" },
      }),
    };
    const pullRequestResolver: ExternalObjectResolver = {
      providerKey: "github",
      objectType: "pull_request",
      resolve: async () => ({
        ok: true,
        snapshot: { statusCategory: "open", statusTone: "info" },
      }),
    };
    const registry = createExternalObjectResolverRegistry([pullRequestResolver, fallbackResolver]);

    expect(registry.find({ providerKey: "github", objectType: "pull_request" })).toBe(pullRequestResolver);
    expect(registry.find({ providerKey: "github", objectType: "issue" })).toBe(fallbackResolver);
    expect(registry.find({ providerKey: "linear", objectType: "issue" })).toBeNull();
  });
});

describe("isExternalObjectStuck", () => {
  const base = new Date("2026-09-12T00:00:00Z");
  const HOUR = 60 * 60 * 1000;

  it("exposes the threshold as a positive named constant", () => {
    expect(EXTERNAL_OBJECT_STUCK_THRESHOLD_SECONDS).toBeGreaterThan(0);
  });

  it("is not stuck when there is no current error", () => {
    expect(isExternalObjectStuck({ lastErrorAt: null, lastResolvedAt: null }, base)).toBe(false);
    expect(isExternalObjectStuck({ lastErrorAt: null, lastResolvedAt: base }, base)).toBe(false);
  });

  it("is not stuck when the last resolve is inside the threshold", () => {
    expect(
      isExternalObjectStuck({ lastErrorAt: base, lastResolvedAt: new Date(base.getTime() - 30 * 60 * 1000) }, base),
    ).toBe(false);
  });

  it("is stuck when it never resolved but is erroring", () => {
    expect(isExternalObjectStuck({ lastErrorAt: base, lastResolvedAt: null }, base)).toBe(true);
  });

  it("is stuck when the last resolve is older than the threshold", () => {
    expect(isExternalObjectStuck({ lastErrorAt: base, lastResolvedAt: new Date(base.getTime() - 25 * HOUR) }, base)).toBe(true);
  });

  it("stays stuck just past the threshold boundary", () => {
    expect(isExternalObjectStuck({ lastErrorAt: base, lastResolvedAt: new Date(base.getTime() - (EXTERNAL_OBJECT_STUCK_THRESHOLD_SECONDS + 1) * 1000) }, base)).toBe(true);
  });
});

describe("GitHub external object provider", () => {
  function githubObject(path: string, objectType: "pull_request" | "issue") {
    const canonical = canonicalizeExternalObjectUrl(`https://github.com/acme/app/${path}`);
    if (!canonical) throw new Error("expected canonical url");
    return {
      id: randomUUID(),
      companyId: "company-1",
      providerKey: "github",
      objectType,
      externalId: `acme/app#${path}`,
      sanitizedCanonicalUrl: canonical.sanitizedCanonicalUrl,
      canonicalIdentityHash: canonical.canonicalIdentityHash,
      displayTitle: "acme/app#42",
      statusKey: null,
      statusLabel: null,
      statusCategory: "unknown",
      statusTone: "neutral",
      liveness: "unknown",
      isTerminal: false,
      data: {},
      remoteVersion: null,
      etag: null,
    } as any;
  }

  function response(body: Record<string, unknown>, init: ResponseInit = {}) {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json", etag: '"etag-1"', ...(init.headers ?? {}) },
      ...init,
    });
  }

  it("detects GitHub pull request and issue URLs before the generic fallback", async () => {
    const provider = createGitHubExternalObjectProvider({} as any, { tokenProvider: () => null });
    const pr = canonicalizeExternalObjectUrl("https://github.com/Acme/App/pull/42?token=secret#discussion");
    const issue = canonicalizeExternalObjectUrl("https://github.com/Acme/App/issues/7");
    const other = canonicalizeExternalObjectUrl("https://example.com/Acme/App/pull/42");
    if (!pr || !issue || !other) throw new Error("expected canonical urls");

    const detections = await provider.detector.detect({
      companyId: "company-1",
      urls: [pr, issue, other],
      sourceContext: {
        companyId: "company-1",
        sourceIssueId: "issue-1",
        sourceKind: "description",
        sourceRecordId: null,
        documentKey: null,
        propertyKey: null,
      },
    });

    expect(detections).toEqual([
      expect.objectContaining({
        providerKey: "github",
        objectType: "pull_request",
        externalId: "acme/app#pull/42",
        displayKey: "GitHub Pull Request",
        iconKey: "github",
        displayTitle: "Acme/App#42",
      }),
      expect.objectContaining({
        providerKey: "github",
        objectType: "issue",
        externalId: "acme/app#issues/7",
        displayKey: "GitHub Issue",
        iconKey: "github",
        displayTitle: "Acme/App#7",
      }),
    ]);
    expect(JSON.stringify(detections)).not.toContain("secret");
  });

  it.each([
    [
      "open",
      { state: "open", draft: false, merged: false, title: "Ship it", updated_at: "2026-04-24T01:02:03Z" },
      { statusKey: "open", statusLabel: "Open", statusIconKey: "git-pull-request", statusCategory: "open", statusTone: "info", isTerminal: false },
    ],
    [
      "draft",
      { state: "open", draft: true, merged: false, title: "WIP", updated_at: "2026-04-24T01:02:03Z" },
      { statusKey: "draft", statusLabel: "Draft", statusIconKey: "clock", statusCategory: "waiting", statusTone: "warning", isTerminal: false },
    ],
    [
      "closed",
      { state: "closed", draft: false, merged: false, title: "Closed PR", updated_at: "2026-04-24T01:02:03Z" },
      { statusKey: "closed", statusLabel: "Closed", statusIconKey: "x-circle", statusCategory: "closed", statusTone: "muted", isTerminal: true },
    ],
    [
      "merged",
      { state: "closed", draft: false, merged: true, title: "Merged PR", updated_at: "2026-04-24T01:02:03Z" },
      { statusKey: "merged", statusLabel: "Merged", statusIconKey: "git-merge", statusCategory: "succeeded", statusTone: "success", isTerminal: true },
    ],
  ])("resolves a %s pull request snapshot", async (_name, body, expected) => {
    const fetch = vi.fn(async () => response(body));
    const provider = createGitHubExternalObjectProvider({} as any, { fetch, tokenProvider: () => null });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/acme/app/pulls/42",
      expect.objectContaining({
        headers: expect.not.objectContaining({ authorization: expect.any(String) }),
      }),
    );
    expect(result).toEqual({
      ok: true,
      snapshot: expect.objectContaining({
        ...expected,
        displayKey: "GitHub Pull Request",
        iconKey: "github",
        displayTitle: expect.stringContaining(String(body.title)),
        remoteVersion: "2026-04-24T01:02:03Z",
        etag: '"etag-1"',
        data: expect.objectContaining({
          provider: "github",
          owner: "acme",
          repo: "app",
          number: 42,
        }),
      }),
    });
    expect(JSON.stringify(result)).not.toContain("authorization");
  });

  it("resolves a queued pull request snapshot when GraphQL reports a merge queue entry", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url === "https://api.github.com/graphql") {
        return response({ data: { repository: { pullRequest: { mergeQueueEntry: { state: "AWAITING_CHECKS" } } } } });
      }
      return response({ state: "open", draft: false, merged: false, title: "Queued PR", updated_at: "2026-04-24T01:02:03Z" });
    });
    const provider = createGitHubExternalObjectProvider({} as any, { fetch, tokenProvider: () => "ghp_secret" });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result).toEqual({
      ok: true,
      snapshot: expect.objectContaining({
        statusKey: "queued",
        statusLabel: "Queued",
        statusIconKey: "git-merge-queue",
        statusCategory: "waiting",
        statusTone: "warning",
        isTerminal: false,
        data: expect.objectContaining({
          inMergeQueue: true,
          mergeQueueState: "AWAITING_CHECKS",
        }),
      }),
    });
  });

  it.each([
    [
      "open",
      { state: "open", title: "Issue", state_reason: null, updated_at: "2026-04-24T01:02:03Z" },
      { statusKey: "open", statusLabel: "Open", statusIconKey: "circle-dot", statusCategory: "open", statusTone: "info", isTerminal: false },
    ],
    [
      "closed",
      { state: "closed", title: "Issue", state_reason: "completed", updated_at: "2026-04-24T01:02:03Z" },
      { statusKey: "closed_completed", statusLabel: "Closed: completed", statusIconKey: "circle", statusCategory: "closed", statusTone: "muted", isTerminal: true },
    ],
  ])("resolves a %s issue snapshot", async (_name, body, expected) => {
    const fetch = vi.fn(async () => response(body));
    const provider = createGitHubExternalObjectProvider({} as any, { fetch, tokenProvider: () => null });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "issue")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("issues/42", "issue"),
    });

    expect(fetch).toHaveBeenCalledWith("https://api.github.com/repos/acme/app/issues/42", expect.any(Object));
    expect(result).toEqual({
      ok: true,
      snapshot: expect.objectContaining({
        ...expected,
        displayKey: "GitHub Issue",
        iconKey: "github",
        data: expect.objectContaining({
          provider: "github",
          owner: "acme",
          repo: "app",
          number: 42,
        }),
      }),
    });
  });

  it("uses a configured token without storing it in the resolved snapshot", async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.headers).toEqual(expect.objectContaining({ authorization: "Bearer ghp_secret" }));
      return response({ state: "open", draft: false, merged: false, title: "Private PR" });
    });
    const provider = createGitHubExternalObjectProvider({} as any, {
      fetch,
      tokenProvider: async () => "ghp_secret",
    });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain("ghp_secret");
  });

  it("does not retry anonymously when no token was configured", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 401, headers: { "content-type": "application/json" } }));
    const provider = createGitHubExternalObjectProvider({} as any, { fetch, tokenProvider: () => null });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, errorCode: "github_auth_required" });
  });

  it("keeps the auth failure when the anonymous retry is also unauthorized", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 401, headers: { "content-type": "application/json" } }));
    const provider = createGitHubExternalObjectProvider({} as any, {
      fetch,
      tokenProvider: async () => "ghp_stale",
    });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ ok: false, liveness: "auth_required", errorCode: "github_auth_required" });
    expect(JSON.stringify(result)).not.toContain("ghp_stale");
  });

  it("does not mask a rejected token as not-found when the anonymous retry returns 404", async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.authorization) {
        return new Response(JSON.stringify({ message: "Bad credentials" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("", { status: 404, headers: { etag: '"missing"' } });
    });
    const provider = createGitHubExternalObjectProvider({} as any, {
      fetch,
      tokenProvider: async () => "ghp_stale",
    });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ ok: false, liveness: "auth_required", errorCode: "github_auth_required" });
  });

  it.each([
    [
      "auth-required",
      new Response("", { status: 401 }),
      { ok: false, liveness: "auth_required", errorCode: "github_auth_required" },
    ],
    [
      "rate-limit",
      new Response("", {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 120) },
      }),
      { ok: false, liveness: "rate_limited", errorCode: "github_rate_limited" },
    ],
  ])("maps %s responses to provider-safe results", async (_name, githubResponse, expected) => {
    const provider = createGitHubExternalObjectProvider({} as any, {
      fetch: async () => githubResponse,
      tokenProvider: () => null,
    });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result).toEqual(expect.objectContaining(expected));
    expect(JSON.stringify(result)).not.toContain("http");
  });

  it("classifies a 404 as not-found when the repository is visible to the credentials", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/repos/acme/app")) {
        return new Response(JSON.stringify({ full_name: "acme/app" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("", { status: 404, headers: { etag: '"missing"' } });
    });
    const provider = createGitHubExternalObjectProvider({} as any, { fetch, tokenProvider: () => null });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/acme/app",
      expect.objectContaining({ headers: expect.not.objectContaining({ authorization: expect.any(String) }) }),
    );
    expect(result).toEqual({
      ok: true,
      snapshot: expect.objectContaining({
        displayKey: "GitHub Pull Request",
        iconKey: "github",
        statusKey: "not_found",
        statusIconKey: "archive",
        statusCategory: "archived",
        statusTone: "muted",
        isTerminal: true,
        data: expect.objectContaining({ provider: "github", notFound: true, probeVerified: true }),
      }),
    });
    expect(JSON.stringify(result)).not.toContain("http");
  });

  it("caches repository-visibility probes per company and repo", async () => {
    let probeCalls = 0;
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/repos/acme/app")) {
        probeCalls += 1;
        return new Response(JSON.stringify({ full_name: "acme/app" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("", { status: 404, headers: { etag: '"missing"' } });
    });
    const provider = createGitHubExternalObjectProvider({} as any, { fetch, tokenProvider: () => null });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    await resolver.resolve({ companyId: "company-1", object: githubObject("pull/42", "pull_request") });
    await resolver.resolve({ companyId: "company-1", object: githubObject("pull/99", "pull_request") });

    expect(probeCalls).toBe(1);
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/repos/acme/app"))).toHaveLength(1);
  });

  it("does not reuse a cached probe verdict across credential changes", async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/repos/acme/app")) {
        const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
        if (auth === "Bearer token-A" || auth === "Bearer token-B") {
          return new Response(JSON.stringify({ full_name: "acme/app" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("", { status: 404 });
      }
      return new Response("", { status: 404, headers: { etag: '"missing"' } });
    });
    let token: string | null = "token-A";
    const provider = createGitHubExternalObjectProvider({} as any, {
      fetch,
      tokenProvider: async () => token,
    });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const visibleVerdict = await resolver.resolve({ companyId: "company-1", object: githubObject("pull/42", "pull_request") });

    // Same repo, same credentials: probe result is reused.
    await resolver.resolve({ companyId: "company-1", object: githubObject("pull/99", "pull_request") });
    const probesUnderTokenA = fetch.mock.calls.filter(([url]) => String(url).endsWith("/repos/acme/app"));
    expect(probesUnderTokenA).toHaveLength(1);

    // Credential now only has access to a different repo — cache must not
    // serve the stale "visible" verdict, or this object would be frozen as a
    // probe-verified not-found forever.
    token = "other-token";
    const hiddenVerdict = await resolver.resolve({ companyId: "company-1", object: githubObject("pull/10", "pull_request") });

    expect(visibleVerdict).toEqual(
      expect.objectContaining({ ok: true, snapshot: expect.objectContaining({ isTerminal: true }) }),
    );
    expect(hiddenVerdict).toEqual(
      expect.objectContaining({ ok: false, liveness: "auth_required", errorCode: "github_repo_not_accessible" }),
    );
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/repos/acme/app"))).toHaveLength(2);
  });

  it("classifies a 404 as auth-required when the repository itself is hidden", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/repos/acme/app")) {
        return new Response("", { status: 404 });
      }
      return new Response("", { status: 404, headers: { etag: '"missing"' } });
    });
    const provider = createGitHubExternalObjectProvider({} as any, { fetch, tokenProvider: () => null });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        liveness: "auth_required",
        errorCode: "github_repo_not_accessible",
        errorMessage: expect.stringContaining("acme/app"),
      }),
    );
    expect(JSON.stringify(result)).not.toContain("http");
  });

  it("classifies a 404 as unreachable when the repository probe itself fails", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/repos/acme/app")) {
        throw new Error("network down");
      }
      return new Response("", { status: 404, headers: { etag: '"missing"' } });
    });
    const provider = createGitHubExternalObjectProvider({} as any, { fetch, tokenProvider: () => null });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        liveness: "unreachable",
        errorCode: "github_repo_probe_failed",
      }),
    );
    expect(JSON.stringify(result)).not.toContain("http");
  });

  it("classifies a 404 as rate-limited when the repository probe is rate-limited", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/repos/acme/app")) {
        return new Response("", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 120) },
        });
      }
      return new Response("", { status: 404, headers: { etag: '"missing"' } });
    });
    const provider = createGitHubExternalObjectProvider({} as any, { fetch, tokenProvider: () => null });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        liveness: "rate_limited",
        errorCode: "github_rate_limited",
      }),
    );
    expect(result).not.toEqual(
      expect.objectContaining({ ok: false, liveness: "auth_required", errorCode: "github_repo_not_accessible" }),
    );
    expect(JSON.stringify(result)).not.toContain("http");
  });

  it("classifies an authenticated rate limit as rate-limited rather than unreachable", async () => {
    const fetch = vi.fn(async () => new Response("", {
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 120) },
    }));
    const provider = createGitHubExternalObjectProvider({} as any, {
      fetch,
      tokenProvider: async () => "ghp_secret",
    });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result).toEqual(
      expect.objectContaining({ ok: false, liveness: "rate_limited", errorCode: "github_rate_limited" }),
    );
    expect(JSON.stringify(result)).not.toContain("ghp_secret");
  });

  it("classifies a 429 as rate-limited", async () => {
    const fetch = vi.fn(async () => new Response("", {
      status: 429,
      headers: { "retry-after": "60" },
    }));
    const provider = createGitHubExternalObjectProvider({} as any, { fetch, tokenProvider: () => null });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result).toEqual(
      expect.objectContaining({ ok: false, liveness: "rate_limited", errorCode: "github_rate_limited" }),
    );
  });

  it("limits a server-environment token to public repositories and never fetches a private object", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/repos/acme/app")) return response({ private: true, full_name: "acme/app" });
      return response({ state: "open", draft: false, merged: false, title: "Private PR" });
    });
    const provider = createGitHubExternalObjectProvider({} as any, {
      fetch,
      credentialProvider: async () => ({ token: "env-token", source: "server_env", secretName: null }),
    });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        liveness: "auth_required",
        errorCode: "github_repo_requires_company_token",
      }),
    );
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("/pulls/42"), expect.anything());
    expect(JSON.stringify(result)).not.toContain("env-token");
  });

  it("fails closed when a server-environment token probe does not confirm the repository is public", async () => {
    const fetch = vi.fn(async (url: string) => {
      // No `private` flag: public visibility is not positively confirmed.
      if (url.endsWith("/repos/acme/app")) return response({ full_name: "acme/app" });
      return response({ state: "open", draft: false, merged: false, title: "Unconfirmed PR" });
    });
    const provider = createGitHubExternalObjectProvider({} as any, {
      fetch,
      credentialProvider: async () => ({ token: "env-token", source: "server_env", secretName: null }),
    });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        liveness: "auth_required",
        errorCode: "github_repo_requires_company_token",
      }),
    );
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("/pulls/42"), expect.anything());
    expect(JSON.stringify(result)).not.toContain("env-token");
  });

  it("uses a server-environment token to resolve a public repository", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/repos/acme/app")) return response({ private: false });
      return response({ state: "open", draft: false, merged: false, title: "Public PR" });
    });
    const provider = createGitHubExternalObjectProvider({} as any, {
      fetch,
      credentialProvider: async () => ({ token: "env-token", source: "server_env", secretName: null }),
    });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result.ok).toBe(true);
    expect(fetch).toHaveBeenCalledWith("https://api.github.com/repos/acme/app/pulls/42", expect.anything());
  });

  it("re-verifies public access for a server-environment token instead of reusing a cached verdict", async () => {
    let repoPrivate = false;
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/repos/acme/app")) return response({ private: repoPrivate });
      return response({ state: "open", draft: false, merged: false, title: "acme/app PR" });
    });
    const provider = createGitHubExternalObjectProvider({} as any, {
      fetch,
      credentialProvider: async () => ({ token: "env-token", source: "server_env", secretName: null }),
    });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    // First refresh while the repository is public: the object resolves.
    const publicResult = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });
    expect(publicResult.ok).toBe(true);

    // The repository becomes private inside the probe-cache TTL. The server token
    // still has access, but this company did not authorize it, so the second object
    // must not reuse the cached "public" verdict to read private details.
    repoPrivate = true;
    const privateResult = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/43", "pull_request"),
    });

    expect(privateResult).toEqual(
      expect.objectContaining({
        ok: false,
        liveness: "auth_required",
        errorCode: "github_repo_requires_company_token",
      }),
    );
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("/pulls/43"), expect.anything());
    expect(JSON.stringify(privateResult)).not.toContain("env-token");
  });

  it("lets a company-scoped token resolve a private repository", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/repos/acme/app")) return response({ private: true });
      return response({ state: "open", draft: false, merged: false, title: "Private PR" });
    });
    const provider = createGitHubExternalObjectProvider({} as any, {
      fetch,
      credentialProvider: async () => ({ token: "company-token", source: "company_secret", secretName: "GITHUB_TOKEN" }),
    });
    const resolver = provider.resolvers.find((entry) => entry.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: githubObject("pull/42", "pull_request"),
    });

    expect(result.ok).toBe(true);
    expect(fetch).toHaveBeenCalledWith("https://api.github.com/repos/acme/app/pulls/42", expect.anything());
  });
});

describeEmbeddedPostgres("externalObjectService", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    if (!externalDatabaseUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-external-objects-");
    db = createDb(externalDatabaseUrl ?? tempDb!.connectionString, { maxConnections: 6 });
  }, 90_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(plugins);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function runRefreshWork(service: ReturnType<typeof externalObjectService>) {
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true,
      onError: error => errors.push(error) });
    try {
      await service.registerRefreshWork(coordinator, () => true).ready;
      expect(errors).toEqual([]);
    } finally {
      await coordinator.stop();
    }
  }

  // Upstream retired the `refreshDueObjects*` sweep for coordinator-driven refresh work, which
  // reads the wall clock. This runs one refresh pass as of `now` (Date only is faked) and returns
  // the rows the pass changed; errors the work reports fail the test unless `allowErrors`.
  async function refreshDueAt(service: ReturnType<typeof externalObjectService>, now = new Date(), allowErrors = false) {
    const snapshot = async () => new Map((await db.select().from(externalObjects)).map((row) => [row.id, row]));
    const before = await snapshot();
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true,
      onError: error => errors.push(error) });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      await service.registerRefreshWork(coordinator, () => true).ready;
    } finally {
      vi.useRealTimers();
      await coordinator.stop();
    }
    const changed = [...(await snapshot()).values()].filter((row) => JSON.stringify(row) !== JSON.stringify(before.get(row.id)));
    if (!allowErrors) expect(errors).toEqual([]);
    return changed;
  }

  async function createIssue(companyId = randomUUID()) {
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `E${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: `PAP-${companyId.replace(/-/g, "").slice(0, 12).toUpperCase()}`,
      title: "External refs",
      description: "Track https://github.com/acme/app/pull/42?token=secret#discussion twice https://github.com/acme/app/pull/42.",
      status: "todo",
      priority: "medium",
    });
    return { companyId, issueId };
  }

  it("syncs sanitized, deduped mentions without storing secret-bearing urls", async () => {
    const { companyId, issueId } = await createIssue();
    const svc = externalObjectService(db);

    await svc.syncIssue(issueId);

    const [objectRows, mentionRows] = await Promise.all([
      db.select().from(externalObjects),
      db.select().from(externalObjectMentions),
    ]);
    expect(objectRows).toHaveLength(1);
    expect(objectRows[0]).toMatchObject({
      companyId,
      providerKey: "github",
      objectType: "pull_request",
      externalId: "acme/app#pull/42",
      sanitizedCanonicalUrl: "https://github.com/acme/app/pull/42",
      liveness: "unknown",
      statusCategory: "unknown",
    });
    expect(JSON.stringify(objectRows[0])).not.toContain("secret");
    expect(mentionRows).toHaveLength(1);
    expect(mentionRows[0]).toMatchObject({
      companyId,
      sourceIssueId: issueId,
      sourceKind: "description",
      sanitizedDisplayUrl: "https://github.com/acme/app/pull/42",
      matchedTextRedacted: "https://github.com/acme/app/pull/42",
    });
  });

  it("no-ops detection and summaries when external objects are disabled", async () => {
    const { issueId } = await createIssue();
    const svc = externalObjectService(db, { enabled: false });

    await svc.syncIssue(issueId);

    const [objectRows, mentionRows, summary] = await Promise.all([
      db.select().from(externalObjects),
      db.select().from(externalObjectMentions),
      svc.getIssueSummary(issueId),
    ]);
    expect(objectRows).toHaveLength(0);
    expect(mentionRows).toHaveLength(0);
    expect(summary).toMatchObject({
      total: 0,
      byStatusCategory: {},
      byLiveness: {},
      highestSeverity: "neutral",
      objects: [],
    });
  });

  it("preserves last-known status when resolver reports auth and unreachable failures", async () => {
    const { companyId, issueId } = await createIssue();
    const resolver: ExternalObjectResolver = {
      providerKey: "url",
      objectType: "link",
      resolve: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          snapshot: {
            statusCategory: "open",
            statusTone: "info",
            statusKey: "open",
            statusLabel: "Open",
            ttlSeconds: 1,
          },
        })
        .mockResolvedValueOnce({
          ok: false,
          liveness: "auth_required",
          errorCode: "auth_required",
          errorMessage: "token=secret failed for https://github.com/acme/app/pull/42?token=secret",
          retryAfterSeconds: 60,
        })
        .mockResolvedValueOnce({
          ok: false,
          liveness: "unreachable",
          errorCode: "network",
          errorMessage: "GET https://github.com/acme/app/pull/42 failed",
          retryAfterSeconds: 60,
        }),
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    await svc.refreshObject(object.id, { companyId, force: true });
    await svc.refreshObject(object.id, { companyId, force: true });

    const authFailure = await db.select().from(externalObjects).then((rows) => rows[0]!);
    expect(authFailure.lastErrorMessage).toContain("token=[redacted]");
    expect(authFailure.lastErrorMessage).not.toContain("secret");

    await svc.refreshObject(object.id, { companyId, force: true });

    const updated = await db.select().from(externalObjects).then((rows) => rows[0]!);
    expect(updated.statusCategory).toBe("open");
    expect(updated.statusLabel).toBe("Open");
    expect(updated.liveness).toBe("unreachable");
    expect(updated.lastErrorMessage).toContain("[redacted-url]");
    expect(updated.lastErrorMessage).not.toContain("secret");
  });

  it("schedules newly detected objects for automatic refresh", async () => {
    const { companyId, issueId } = await createIssue();
    const resolve = vi.fn(async () => ({
      ok: true as const,
      snapshot: {
        statusCategory: "open" as const,
        statusTone: "info" as const,
        statusKey: "open",
        statusLabel: "Open",
        ttlSeconds: 300,
      },
    }));
    const resolver: ExternalObjectResolver = {
      providerKey: "url",
      objectType: "link",
      resolve,
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    expect(object.nextRefreshAt).toBeInstanceOf(Date);

    await runRefreshWork(svc);

    expect((await db.select().from(externalObjects))[0]?.lastResolvedAt).toBeInstanceOf(Date);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("coalesces automatic and manual refreshes for the same object", async () => {
    const { companyId, issueId } = await createIssue();
    let markResolverStarted!: () => void;
    const resolverStarted = new Promise<void>((resolve) => {
      markResolverStarted = resolve;
    });
    let finishResolver!: () => void;
    const resolverCanFinish = new Promise<void>((resolve) => {
      finishResolver = resolve;
    });
    const resolve = vi.fn(async () => {
      markResolverStarted();
      await resolverCanFinish;
      return {
        ok: true as const,
        snapshot: {
          statusCategory: "open" as const,
          statusTone: "info" as const,
          statusKey: "open",
          statusLabel: "Open",
          ttlSeconds: 300,
        },
      };
    });
    const resolver: ExternalObjectResolver = {
      providerKey: "url",
      objectType: "link",
      resolve,
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    const dueRefresh = runRefreshWork(svc);
    await resolverStarted;
    const manualRefresh = svc.refreshObject(object.id, { companyId, force: true });
    finishResolver();

    const [, manualResult] = await Promise.all([dueRefresh, manualRefresh]);

    expect(manualResult.refreshed).toBe(true);
    expect(manualResult.object.statusLabel).toBe("Open");
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("prevents duplicate refreshes across service instances", async () => {
    const { companyId, issueId } = await createIssue();
    let markResolverStarted!: () => void;
    const resolverStarted = new Promise<void>((resolve) => {
      markResolverStarted = resolve;
    });
    let finishResolver!: () => void;
    const resolverCanFinish = new Promise<void>((resolve) => {
      finishResolver = resolve;
    });
    const resolve = vi.fn(async () => {
      markResolverStarted();
      await resolverCanFinish;
      return {
        ok: true as const,
        snapshot: {
          statusCategory: "open" as const,
          statusTone: "info" as const,
          statusKey: "open",
          statusLabel: "Open",
          ttlSeconds: 300,
        },
      };
    });
    const resolver: ExternalObjectResolver = {
      providerKey: "url",
      objectType: "link",
      resolve,
    };
    const scheduledService = externalObjectService(db, { resolvers: [resolver], github: false });
    const manualService = externalObjectService(db, { resolvers: [resolver], github: false });
    await scheduledService.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    const dueRefresh = runRefreshWork(scheduledService);
    await resolverStarted;
    const manualRefresh = await manualService.refreshObject(object.id, { companyId, force: true });
    finishResolver();
    await dueRefresh;

    expect(manualRefresh.refreshed).toBe(false);
    expect(manualRefresh.reason).toBe("refresh_in_progress");
    expect(manualRefresh.object).not.toHaveProperty("refreshToken");
    expect(resolve).toHaveBeenCalledTimes(1);
    await expect(
      db.select().from(externalObjects).then((rows) => rows[0]?.refreshStartedAt ?? null),
    ).resolves.toBeNull();
  });

  it("does not let a stale refresh overwrite a replacement claimant", async () => {
    const { companyId, issueId } = await createIssue();
    let markResolverStarted!: () => void;
    const resolverStarted = new Promise<void>((resolve) => {
      markResolverStarted = resolve;
    });
    let finishResolver!: () => void;
    const resolverCanFinish = new Promise<void>((resolve) => {
      finishResolver = resolve;
    });
    const slowResolve = vi.fn(async () => {
      markResolverStarted();
      await resolverCanFinish;
      return {
        ok: true as const,
        snapshot: {
          statusCategory: "open" as const,
          statusTone: "info" as const,
          statusKey: "open",
          statusLabel: "Open",
          ttlSeconds: 300,
        },
      };
    });
    const replacementResolve = vi.fn(async () => ({
      ok: true as const,
      snapshot: {
        statusCategory: "closed" as const,
        statusTone: "muted" as const,
        statusKey: "closed",
        statusLabel: "Closed",
        ttlSeconds: 300,
      },
    }));
    const scheduledService = externalObjectService(db, {
      resolvers: [{ providerKey: "url", objectType: "link", resolve: slowResolve }],
      github: false,
    });
    const replacementService = externalObjectService(db, {
      resolvers: [{ providerKey: "url", objectType: "link", resolve: replacementResolve }],
      github: false,
    });
    await scheduledService.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);
    const claimedAt = new Date(Date.now() + 1_000);

    const dueRefresh = runRefreshWork(scheduledService);
    await resolverStarted;
    const replacementResult = await replacementService.refreshObject(object.id, {
      companyId,
      force: true,
      now: new Date(claimedAt.getTime() + 301_000),
    });
    finishResolver();
    await dueRefresh;
    const finalObject = await db.select().from(externalObjects).then((rows) => rows[0]!);

    expect(replacementResult.refreshed).toBe(true);
    expect(finalObject.statusLabel).toBe("Closed");
    expect(finalObject.refreshStartedAt).toBeNull();
    expect(finalObject.refreshToken).toBeNull();
    expect(slowResolve).toHaveBeenCalledTimes(1);
    expect(replacementResolve).toHaveBeenCalledTimes(1);
  });

  it("refreshes due objects for active companies only", async () => {
    const active = await createIssue();
    const paused = await createIssue();
    await db
      .update(companies)
      .set({ status: "paused" })
      .where(eq(companies.id, paused.companyId));
    const resolve = vi.fn(async () => ({
      ok: true as const,
      snapshot: {
        statusCategory: "open" as const,
        statusTone: "info" as const,
        statusKey: "open",
        statusLabel: "Open",
        ttlSeconds: 300,
      },
    }));
    const resolver: ExternalObjectResolver = {
      providerKey: "url",
      objectType: "link",
      resolve,
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });
    await svc.syncIssue(active.issueId);
    await svc.syncIssue(paused.issueId);

    await runRefreshWork(svc);
    expect(resolve).toHaveBeenCalledTimes(1);
    const rows = await db.select().from(externalObjects);
    const activeObject = rows.find((row) => row.companyId === active.companyId);
    const pausedObject = rows.find((row) => row.companyId === paused.companyId);
    expect(activeObject?.statusLabel).toBe("Open");
    expect(pausedObject?.statusLabel).toBeNull();
  });

  it("removes comment mentions when a synced comment is hard-deleted", async () => {
    const { companyId, issueId } = await createIssue();
    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorType: "user",
      authorUserId: "local-board",
      body: "See https://github.com/acme/app/issues/88",
    });
    const svc = externalObjectService(db, { github: false });

    await svc.syncComment(commentId);
    expect(await db.select().from(externalObjectMentions)).toHaveLength(1);

    await db.delete(issueComments).where(eq(issueComments.id, commentId));
    await svc.syncComment(commentId);

    expect(await db.select().from(externalObjectMentions)).toHaveLength(0);
  });

  it("skips terminal objects when refreshing due objects", async () => {
    const { companyId, issueId } = await createIssue();
    const resolve = vi.fn(async () => ({
      ok: true as const,
      snapshot: {
        statusCategory: "closed" as const,
        statusTone: "muted" as const,
        statusKey: "closed",
        statusLabel: "Closed",
        isTerminal: true,
        ttlSeconds: 1,
      },
    }));
    const resolver: ExternalObjectResolver = {
      providerKey: "url",
      objectType: "link",
      resolve,
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    await svc.refreshObject(object.id, { companyId, force: true });
    await db
      .update(externalObjects)
      .set({ nextRefreshAt: new Date(0) })
      .where(eq(externalObjects.id, object.id));

    await runRefreshWork(svc);

    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("re-resolves a not_found external object on a backoff instead of leaving it terminal forever (SUP-16283)", async () => {
    const { companyId, issueId } = await createIssue();
    const fetch = notFoundOnVisibleRepoFetch();
    const svc = externalObjectService(db, { github: { fetch, tokenProvider: () => null } });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    // First resolve 404s (transient) → the provider writes a not_found row, isTerminal:true.
    await svc.refreshObject(object.id, { companyId, force: true });
    const poisoned = await db.select().from(externalObjects).then((rows) => rows[0]!);
    expect(poisoned.statusKey).toBe("not_found");
    expect(poisoned.isTerminal).toBe(true);
    expect(poisoned.data.notFoundRetries).toBe(1);
    expect(poisoned.data.headRef).toBeUndefined();

    // A later sweep must re-resolve it even though isTerminal is true.
    fetch.mockImplementation(async () => openPullRequestResponse());
    const refreshed = await refreshDueAt(svc, new Date(Date.now() + 400_000));
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]!.statusKey).toBe("open");

    // Hydrate fully and clear the terminal flag; the transient-404 counter is dropped.
    const hydrated = await db.select().from(externalObjects).then((rows) => rows[0]!);
    expect(hydrated.statusKey).toBe("open");
    expect(hydrated.isTerminal).toBe(false);
    expect(hydrated.data.state).toBe("open");
    expect(hydrated.data.headRef).toBe("SUP-16041-delivery");
    expect(hydrated.data.headSha).toBe("abc123def456");
    expect(hydrated.data.notFoundRetries).toBeUndefined();
  });

  it("stops re-reading a genuinely-absent GitHub object after the bounded not_found cap (SUP-16283)", async () => {
    const { companyId, issueId } = await createIssue();
    const fetch = notFoundOnVisibleRepoFetch();
    const svc = externalObjectService(db, { github: { fetch, tokenProvider: () => null } });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    // First resolve (force) → not_found, counter 1.
    await svc.refreshObject(object.id, { companyId, force: true });
    // Drive the sweep past the 300s backoff until it stops re-resolving.
    let clock = Date.now();
    for (let i = 0; i < 12; i++) {
      clock += 400_000;
      const results = await refreshDueAt(svc, new Date(clock));
      if (results.length === 0) break;
    }

    // The object was re-resolved exactly NOT_FOUND_MAX_RETRIES times in total.
    expect(fetch.mock.calls.filter(([url]) => !url.endsWith("/repos/acme/app"))).toHaveLength(5);
    const row = await db.select().from(externalObjects).then((rows) => rows[0]!);
    expect(row.data.notFoundRetries).toBe(5);
    expect(row.isTerminal).toBe(true);
    // Past its budget, the sweep leaves the row alone.
    clock += 400_000;
    expect(await refreshDueAt(svc, new Date(clock))).toEqual([]);
  });

  it("clears the not_found poison so the delivery-identity gate recovers once the row hydrates (SUP-16283)", async () => {
    const { companyId, issueId } = await createIssue();
    // Delivery-identity fixture (ADR-091 D1): the card's own execution-workspace
    // branch + project repo. The gate narrows the cached linked PR to the one
    // delivered on THIS branch in THIS repo, so the delivery branch/repo must
    // match the hydrated PR head (SUP-16041-delivery @ acme/app).
    const [projectRow] = await db
      .insert(projects)
      .values({ id: randomUUID(), companyId, name: "acme/app", status: "in_progress" })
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
        branchName: "SUP-16041-delivery",
        repoUrl: "https://github.com/acme/app",
      })
      .returning();
    await db.update(issues).set({ executionWorkspaceId: ewRow!.id }).where(eq(issues.id, issueId));

    const fetch = notFoundOnVisibleRepoFetch();
    const svc = externalObjectService(db, { github: { fetch, tokenProvider: () => null } });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    // Transient 404 → not_found row with no headRef.
    await svc.refreshObject(object.id, { companyId, force: true });

    // SUP-16041 shape: the not_found row still surfaces as a linked PR but with a
    // null headRef. That null is exactly what merge-arming.isDeliveredByCard
    // requires to be non-null, so the ADR-091 D1 delivery-identity gate refuses
    // the card with not_delivered while the row is poisoned.
    const poisonedLinked = await resolveLinkedPullRequests(db, companyId, issueId);
    expect(poisonedLinked).toHaveLength(1);
    expect(poisonedLinked[0]!.headRefName).toBeNull();
    expect(poisonedLinked[0]!.cachedState).toBeNull();
    const poisonedCard = await resolveCardPullRequest(db, companyId, issueId, "SUP-16041");
    expect(poisonedCard).toMatchObject({ kind: "single", headRefName: null });

    // Acceptance 4: the gate itself refuses not_delivered while headRef is null.
    const poisonedGate = await resolveApprovalDecisionHead(db, companyId, issueId, "SUP-16041", true);
    expect(poisonedGate.kind).toBe("unresolvable");
    if (poisonedGate.kind === "unresolvable") {
      expect(poisonedGate.reason).toMatch(/^not_delivered:/);
    }

    // A later sweep re-resolves and hydrates the row (head.ref carries the branch).
    fetch.mockImplementation(async () => openPullRequestResponse());
    const refreshed = await refreshDueAt(svc, new Date(Date.now() + 400_000));
    expect(refreshed[0]!.statusKey).toBe("open");

    // The same sequence now resolves to the delivery branch: the gate can arm.
    const hydratedLinked = await resolveLinkedPullRequests(db, companyId, issueId);
    expect(hydratedLinked).toHaveLength(1);
    expect(hydratedLinked[0]!.headRefName).toBe("SUP-16041-delivery");
    expect(hydratedLinked[0]!.cachedState).toBe("open");
    const hydratedCard = await resolveCardPullRequest(db, companyId, issueId, "SUP-16041");
    expect(hydratedCard).toMatchObject({ kind: "single", headRefName: "SUP-16041-delivery" });

    // Acceptance 4: the same gate now RESOLVES the single delivered PR head.
    mockGetByName.mockImplementation(async (_cid: string, name: string) =>
      (GITHUB_TOKEN_SECRET_NAMES as readonly string[]).includes(name) ? { id: "secret-1", name } : null,
    );
    mockResolveSecretValue.mockResolvedValue("ghp_test_token_value");
    mockGhFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ head: { ref: "SUP-16041-delivery", sha: "approved-head-sha" } }),
    } as unknown as Response);
    const hydratedGate = await resolveApprovalDecisionHead(db, companyId, issueId, "SUP-16041", true);
    expect(hydratedGate.kind).toBe("resolved");
    if (hydratedGate.kind === "resolved") {
      expect(hydratedGate.headSha).toBe("approved-head-sha");
      expect(hydratedGate.displayName).toBe("acme/app#42");
    }
  });

  it("recovers a capped terminal not_found GitHub pull request on a slow cadence instead of disarming it forever (SUP-22042)", async () => {
    const { companyId, issueId } = await createIssue();
    const fetch = notFoundOnVisibleRepoFetch();
    // `tokenProvider: null` is the runtime spelling of "anonymous" (the
    // provider's hasOwnProperty check treats null and undefined differently);
    // the declared option type omits null, so assert to keep the runtime value.
    const svc = externalObjectService(db, { github: { fetch, tokenProvider: null as unknown as undefined } });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    // Burn the whole SUP-16283 fast budget: the SUP-20766 shape — a real,
    // delivered PR whose 404 window outlasted 5 × 300s of re-resolves.
    await svc.refreshObject(object.id, { companyId, force: true });
    let clock = Date.now();
    for (let i = 0; i < 12; i++) {
      clock += 400_000;
      if ((await refreshDueAt(svc, new Date(clock))).length === 0) break;
    }
    const capped = await db.select().from(externalObjects).then((rows) => rows[0]!);
    expect(capped.statusKey).toBe("not_found");
    expect(capped.isTerminal).toBe(true);
    expect(capped.data.notFoundRetries).toBe(5);

    // Inside the recovery interval the sweep leaves the capped row alone.
    clock += 60 * 60 * 1000;
    expect(await refreshDueAt(svc, new Date(clock))).toEqual([]);

    // Past the interval the row is selected again: still 404, so it re-probes
    // exactly once and re-arms the slow cadence (no probe storm).
    clock += 6 * 60 * 60 * 1000;
    const probed = await refreshDueAt(svc, new Date(clock));
    expect(probed).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => !url.endsWith("/repos/acme/app"))).toHaveLength(6);
    const stillCapped = await db.select().from(externalObjects).then((rows) => rows[0]!);
    expect(stillCapped.isTerminal).toBe(true);
    expect(stillCapped.data.notFoundRetries).toBe(6);
    expect(stillCapped.nextRefreshAt!.getTime()).toBeGreaterThan(clock);
    expect(stillCapped.nextRefreshAt!.getTime() - clock).toBeGreaterThanOrEqual(5 * 60 * 60 * 1000);
    expect(stillCapped.nextRefreshAt!.getTime() - clock).toBeLessThanOrEqual(7 * 60 * 60 * 1000);

    // The PR reappears: the next probe hydrates the row and restores the
    // delivery identity merge-arming consumes.
    fetch.mockImplementation(async () => openPullRequestResponse());
    clock = stillCapped.nextRefreshAt!.getTime() + 1_000;
    const refreshed = await refreshDueAt(svc, new Date(clock));
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]!.statusKey).toBe("open");
    expect(refreshed[0]!.isTerminal).toBe(false);

    const hydrated = await db.select().from(externalObjects).then((rows) => rows[0]!);
    expect(hydrated.statusKey).toBe("open");
    expect(hydrated.isTerminal).toBe(false);
    expect(hydrated.data.headRef).toBe("SUP-16041-delivery");
    expect(hydrated.data.headSha).toBe("abc123def456");
    expect(hydrated.data.notFoundRetries).toBeUndefined();

    // The restored head is readable by the delivery-identity surface again.
    const linked = await resolveLinkedPullRequests(db, companyId, issueId);
    expect(linked).toHaveLength(1);
    expect(linked[0]!.headRefName).toBe("SUP-16041-delivery");
    expect(linked[0]!.cachedState).toBe("open");
  });

  it("keeps genuine terminal states and capped non-PR not_found rows out of the recovery path (SUP-22042)", async () => {
    const { companyId, issueId } = await createIssue();
    const fetch = notFoundOnVisibleRepoFetch();
    const svc = externalObjectService(db, { github: { fetch, tokenProvider: null as unknown as undefined } });
    await svc.syncIssue(issueId);
    const base = await db.select().from(externalObjects).then((rows) => rows[0]!);

    // The freshly synced base row is non-terminal and due; park it outside this
    // test's sweep window so only the seeded rows below can be selected.
    await db
      .update(externalObjects)
      .set({ nextRefreshAt: new Date(Date.now() + 100 * 24 * 60 * 60 * 1000) })
      .where(eq(externalObjects.id, base.id));

    const due = new Date(0);
    await db.insert(externalObjects).values([
      // Merged PR: genuinely final.
      {
        ...base,
        id: randomUUID(),
        externalId: "acme/app#pull/51",
        sanitizedCanonicalUrl: "https://github.com/acme/app/pull/51",
        canonicalIdentityHash: "hash51",
        statusKey: "merged",
        statusLabel: "Merged",
        statusCategory: "succeeded",
        statusTone: "success",
        isTerminal: true,
        data: { provider: "github", state: "closed", merged: true },
        nextRefreshAt: due,
      },
      // Closed PR: genuinely final.
      {
        ...base,
        id: randomUUID(),
        externalId: "acme/app#pull/52",
        sanitizedCanonicalUrl: "https://github.com/acme/app/pull/52",
        canonicalIdentityHash: "hash52",
        statusKey: "closed",
        statusLabel: "Closed",
        statusCategory: "closed",
        statusTone: "muted",
        isTerminal: true,
        data: { provider: "github", state: "closed" },
        nextRefreshAt: due,
      },
      // Capped not_found GitHub ISSUE: no delivery identity, keeps the
      // SUP-16283 cap.
      {
        ...base,
        id: randomUUID(),
        externalId: "acme/app#issues/53",
        objectType: "issue",
        sanitizedCanonicalUrl: "https://github.com/acme/app/issues/53",
        canonicalIdentityHash: "hash53",
        statusKey: "not_found",
        isTerminal: true,
        data: { provider: "github", notFound: true, notFoundRetries: 9, probeVerified: true },
        nextRefreshAt: due,
      },
    ]);

    const refreshed = await refreshDueAt(svc, new Date(Date.now() + 1_000));

    expect(refreshed).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    const rows = await db.select().from(externalObjects);
    expect(rows.find((row) => row.externalId === "acme/app#pull/51")?.isTerminal).toBe(true);
    expect(rows.find((row) => row.externalId === "acme/app#issues/53")?.data.notFoundRetries).toBe(9);
  });

  it("keeps the restored head identity readable across every headRefFromData-tolerated shape (SUP-22042)", async () => {
    const { companyId, issueId } = await createIssue();
    const fetch = notFoundOnVisibleRepoFetch();
    const svc = externalObjectService(db, { github: { fetch, tokenProvider: null as unknown as undefined } });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);
    await svc.refreshObject(object.id, { companyId, force: true });

    fetch.mockImplementation(async () => openPullRequestResponse());
    await refreshDueAt(svc, new Date(Date.now() + 400_000));
    const hydrated = await db.select().from(externalObjects).then((rows) => rows[0]!);

    // Canonical flat shape the provider restores on recovery.
    expect(hydrated.data.headRef).toBe("SUP-16041-delivery");
    expect((await resolveLinkedPullRequests(db, companyId, issueId))[0]!.headRefName).toBe("SUP-16041-delivery");

    // Legacy nested `data.head.ref` rows stay readable to delivery arming.
    await db
      .update(externalObjects)
      .set({
        data: {
          provider: "github",
          state: "open",
          draft: false,
          head: { ref: "SUP-16041-delivery", sha: "abc123def456" },
          base: { ref: "main" },
        },
      })
      .where(eq(externalObjects.id, object.id));
    expect((await resolveLinkedPullRequests(db, companyId, issueId))[0]!.headRefName).toBe("SUP-16041-delivery");

    // Legacy flat `data.headRefName` rows stay readable too.
    await db
      .update(externalObjects)
      .set({
        data: { provider: "github", state: "open", draft: false, headRefName: "SUP-16041-delivery" },
      })
      .where(eq(externalObjects.id, object.id));
    expect((await resolveLinkedPullRequests(db, companyId, issueId))[0]!.headRefName).toBe("SUP-16041-delivery");
  });

  it("keeps terminal objects fresh-for-display after their refresh window passes", async () => {
    const { companyId, issueId } = await createIssue();
    const resolve = vi.fn(async () => ({
      ok: true as const,
      snapshot: {
        statusCategory: "closed" as const,
        statusTone: "muted" as const,
        statusKey: "closed",
        statusLabel: "Closed",
        isTerminal: true,
        ttlSeconds: 1,
      },
    }));
    const svc = externalObjectService(db, {
      resolvers: [{ providerKey: "url", objectType: "link", resolve }],
      github: false,
    });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);
    await svc.refreshObject(object.id, { companyId, force: true });
    // Expire the refresh window so the display path computes liveness from
    // scratch. Terminal objects must still show as fresh, never as stale.
    await db
      .update(externalObjects)
      .set({ nextRefreshAt: new Date(0) })
      .where(eq(externalObjects.id, object.id));

    const summary = await svc.getIssueSummary(issueId);
    const displayed = summary.objects[0];
    expect(displayed?.liveness).toBe("fresh");
    expect(displayed?.isTerminal).toBe(true);

    const summaryLater = await svc.getIssueSummaries(companyId, [issueId]).then((map) => map.get(issueId));
    expect(summaryLater?.objects[0]?.liveness).toBe("fresh");
    expect(summaryLater?.staleCount).toBe(0);
    expect(summaryLater?.byLiveness?.stale ?? 0).toBe(0);
  });

  it("re-checks previously frozen GitHub not-found objects so they can self-heal", async () => {
    const { companyId, issueId } = await createIssue();
    const canonical = canonicalizeExternalObjectUrl("https://github.com/acme/app/pull/42");
    if (!canonical) throw new Error("expected canonical url");
    const inserted = await db.insert(externalObjects).values({
      companyId,
      providerKey: "github",
      objectType: "pull_request",
      externalId: "acme/app#pull/42",
      sanitizedCanonicalUrl: canonical.sanitizedCanonicalUrl,
      canonicalIdentityHash: canonical.canonicalIdentityHash,
      displayTitle: "acme/app#42",
      statusKey: "not_found",
      statusLabel: "Not found",
      statusCategory: "archived",
      statusTone: "muted",
      liveness: "fresh",
      isTerminal: true,
      nextRefreshAt: new Date(0),
      data: { provider: "github", notFound: true },
    }).returning();
    const object = inserted[0]!;

    const snapshot = {
      statusKey: "open" as const,
      statusLabel: "Open" as const,
      statusCategory: "open" as const,
      statusTone: "info" as const,
      statusIconKey: "git-pull-request" as const,
      displayTitle: "acme/app#42",
      isTerminal: false,
      ttlSeconds: 300,
      data: { provider: "github", owner: "acme", repo: "app", number: 42 },
    };
    const resolver: ExternalObjectResolver = {
      providerKey: "github",
      objectType: "pull_request",
      resolve: vi.fn(async () => ({ ok: true as const, snapshot })),
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });
    expect(object.isTerminal).toBe(true);

    const [linked] = await db.select().from(externalObjects).where(eq(externalObjects.companyId, companyId));
    await db.insert(externalObjectMentions).values({ companyId, sourceIssueId: issueId,
      sourceKind: "description", objectId: linked!.id });
    await runRefreshWork(svc);

    const updated = await db.select().from(externalObjects).then((rows) => rows[0]!);
    expect(updated.statusLabel).toBe("Open");
    expect(updated.isTerminal).toBe(false);
    expect(updated.liveness).toBe("fresh");
  });

  it("does not re-check probe-verified GitHub not-found objects past the fork retry budget (deleted references are terminal)", async () => {
    const { companyId, issueId } = await createIssue();
    const canonical = canonicalizeExternalObjectUrl("https://github.com/acme/app/issues/42");
    if (!canonical) throw new Error("expected canonical url");
    await db.insert(externalObjects).values({
      companyId,
      providerKey: "github",
      objectType: "issue",
      externalId: "acme/app#issues/42",
      sanitizedCanonicalUrl: canonical.sanitizedCanonicalUrl,
      canonicalIdentityHash: canonical.canonicalIdentityHash,
      displayTitle: "acme/app#42",
      statusKey: "not_found",
      statusLabel: "Not found",
      statusCategory: "archived",
      statusTone: "muted",
      liveness: "fresh",
      isTerminal: true,
      nextRefreshAt: new Date(0),
      data: { provider: "github", notFound: true, probeVerified: true, notFoundRetries: 5 },
    });
    const resolver: ExternalObjectResolver = {
      providerKey: "github",
      objectType: "issue",
      resolve: vi.fn(async () => ({
        ok: true as const,
        snapshot: {
          statusKey: "open",
          statusLabel: "Open",
          statusCategory: "open" as const,
          statusTone: "info" as const,
          isTerminal: false,
          ttlSeconds: 300,
        },
      })),
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });

    const [linked] = await db.select().from(externalObjects).where(eq(externalObjects.companyId, companyId));
    await db.insert(externalObjectMentions).values({ companyId, sourceIssueId: issueId,
      sourceKind: "description", objectId: linked!.id });
    await runRefreshWork(svc);

    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it("does not re-check terminal objects that are not GitHub not-found verdicts", async () => {
    const { companyId, issueId } = await createIssue();
    const canonical = canonicalizeExternalObjectUrl("https://github.com/acme/app/pull/42");
    if (!canonical) throw new Error("expected canonical url");
    await db.insert(externalObjects).values({
      companyId,
      providerKey: "github",
      objectType: "pull_request",
      externalId: "acme/app#pull/42",
      sanitizedCanonicalUrl: canonical.sanitizedCanonicalUrl,
      canonicalIdentityHash: canonical.canonicalIdentityHash,
      displayTitle: "acme/app#42",
      statusKey: "merged",
      statusLabel: "Merged",
      statusCategory: "succeeded",
      statusTone: "success",
      liveness: "fresh",
      isTerminal: true,
      nextRefreshAt: new Date(0),
    });
    const resolver: ExternalObjectResolver = {
      providerKey: "github",
      objectType: "pull_request",
      resolve: vi.fn(async () => ({
        ok: true as const,
        snapshot: {
          statusKey: "open",
          statusLabel: "Open",
          statusCategory: "open" as const,
          statusTone: "info" as const,
          isTerminal: false,
          ttlSeconds: 300,
        },
      })),
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });

    const [linked] = await db.select().from(externalObjects).where(eq(externalObjects.companyId, companyId));
    await db.insert(externalObjectMentions).values({ companyId, sourceIssueId: issueId,
      sourceKind: "description", objectId: linked!.id });
    await runRefreshWork(svc);

    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it("keeps external object identities company-scoped for duplicate urls", async () => {
    const first = await createIssue();
    const second = await createIssue();
    const svc = externalObjectService(db);

    await svc.syncIssue(first.issueId);
    await svc.syncIssue(second.issueId);

    const objectRows = await db.select().from(externalObjects);
    expect(objectRows).toHaveLength(2);
    expect(new Set(objectRows.map((row) => row.companyId))).toEqual(new Set([first.companyId, second.companyId]));
    expect(new Set(objectRows.map((row) => row.canonicalIdentityHash)).size).toBe(1);
  });

  it("uses a mock plugin provider to detect and resolve non-GitHub objects", async () => {
    const { companyId, issueId } = await createIssue();
    await db
      .update(issues)
      .set({
        description: "Track https://mock.example/tickets/123?secret=drop",
      })
      .where(eq(issues.id, issueId));

    const manifest: PaperclipPluginManifestV1 = {
      id: "paperclip.mock-object-provider",
      apiVersion: 1,
      version: "1.0.0",
      displayName: "Mock Object Provider",
      description: "Detects mock tracker tickets",
      author: "Paperclip",
      categories: ["connector"],
      capabilities: ["external.objects.detect", "external.objects.read"],
      entrypoints: { worker: "dist/worker.js" },
      objectReferences: [
        {
          providerKey: "mocktracker",
          displayName: "Mock Tracker",
          objectTypes: ["ticket"],
          urlPatterns: ["https://mock.example/tickets/:id"],
        },
      ],
    };
    const [plugin] = await db.insert(plugins).values({
      pluginKey: manifest.id,
      packageName: "@paperclip/mock-object-provider",
      version: manifest.version,
      apiVersion: 1,
      categories: manifest.categories,
      manifestJson: manifest,
      status: "ready",
      installOrder: 1,
    }).returning();

    const workerManager = {
      call: vi.fn(async (pluginId: string, method: string, params: any) => {
        expect(pluginId).toBe(plugin!.id);
        if (method === "detectExternalObjects") {
          return {
            detections: params.urls.map((url: any) => ({
              urlIdentityHash: url.canonicalIdentityHash,
              providerKey: "mocktracker",
              objectType: "ticket",
              externalId: "MOCK-123",
              displayKey: "Mock Ticket",
              iconKey: "circle-dot",
              displayTitle: "Mock ticket 123",
              confidence: "exact",
            })),
          };
        }
        if (method === "resolveExternalObject") {
          return {
            ok: true,
            snapshot: {
              displayKey: "Mock Ticket",
              iconKey: "circle-dot",
              displayTitle: `Resolved ${params.externalId}`,
              statusKey: "ready",
              statusLabel: "Ready",
              statusIconKey: "check-circle",
              statusCategory: "succeeded",
              statusTone: "success",
              ttlSeconds: 300,
            },
          };
        }
        throw new Error(`unexpected method ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    const svc = externalObjectService(db, { pluginWorkerManager: workerManager });
    await svc.syncIssue(issueId);

    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);
    expect(object).toMatchObject({
      companyId,
      providerKey: "mocktracker",
      objectType: "ticket",
      externalId: "MOCK-123",
      displayKey: "Mock Ticket",
      iconKey: "circle-dot",
      pluginId: plugin!.id,
      sanitizedCanonicalUrl: "https://mock.example/tickets/123",
    });
    expect(JSON.stringify(object)).not.toContain("secret");

    const refreshed = await svc.refreshObject(object.id, { companyId, force: true });
    expect(refreshed.object).toMatchObject({
      displayKey: "Mock Ticket",
      iconKey: "circle-dot",
      displayTitle: "Resolved MOCK-123",
      statusIconKey: "check-circle",
      statusCategory: "succeeded",
      statusTone: "success",
      liveness: "fresh",
    });
  });

  it("refreshes due objects across companies in one pass", async () => {
    const first = await createIssue();
    const second = await createIssue();
    const resolve = vi.fn(async () => ({
      ok: true as const,
      snapshot: {
        statusCategory: "open" as const,
        statusTone: "info" as const,
        statusKey: "open",
        statusLabel: "Open",
        ttlSeconds: 300,
      },
    }));
    const resolver: ExternalObjectResolver = {
      providerKey: "url",
      objectType: "link",
      resolve,
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });
    await svc.syncIssue(first.issueId);
    await svc.syncIssue(second.issueId);

    const result = await refreshDueAt(svc, new Date(Date.now() + 1_000));
    expect(result).toHaveLength(2);
    expect(new Set(result.map((row) => row.companyId))).toEqual(new Set([first.companyId, second.companyId]));
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("refreshes nothing when external objects are disabled", async () => {
    const { issueId } = await createIssue();
    const svc = externalObjectService(db, { enabled: false });
    await svc.syncIssue(issueId);

    const result = await refreshDueAt(svc, new Date(Date.now() + 1_000));
    expect(result).toEqual([]);
  });

  it("survives a throwing resolver without aborting the refresh pass", async () => {
    const { companyId, issueId } = await createIssue();
    const resolve = vi.fn(async () => ({
      ok: true as const,
      snapshot: {
        statusCategory: "open" as const,
        statusTone: "info" as const,
        statusKey: "open",
        statusLabel: "Open",
        ttlSeconds: 300,
      },
    }));
    const resolver: ExternalObjectResolver = {
      providerKey: "url",
      objectType: "link",
      resolve,
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });
    await svc.syncIssue(issueId);

    resolve.mockImplementationOnce(async () => {
      throw new Error("resolver exploded");
    });

    const results = await refreshDueAt(svc, new Date(Date.now() + 1_000), true);
    expect(results.every((row) => row.statusKey !== "open")).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("isolates per-company: a throwing company does not abort the refresh pass", async () => {
    const first = await createIssue();
    const second = await createIssue();
    const resolve = vi.fn(async () => ({
      ok: true as const,
      snapshot: {
        statusCategory: "open" as const,
        statusTone: "info" as const,
        statusKey: "open",
        statusLabel: "Open",
        ttlSeconds: 300,
      },
    }));
    const resolver: ExternalObjectResolver = {
      providerKey: "url",
      objectType: "link",
      resolve,
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });
    await svc.syncIssue(first.issueId);
    await svc.syncIssue(second.issueId);

    const result = await refreshDueAt(svc, new Date(Date.now() + 1_000));
    expect(result).toHaveLength(2);
    expect(resolve).toHaveBeenCalledTimes(2);

    await db.update(externalObjects).set({ nextRefreshAt: new Date() });

    resolve.mockClear();
    resolve.mockImplementationOnce(async () => {
      throw new Error("company A threw");
    });

    const now2 = new Date(Date.now() + 1_000);
    await refreshDueAt(svc, now2, true);
    expect(resolve).toHaveBeenCalledTimes(2);
    const rows2 = await db.select().from(externalObjects);
    expect(rows2.filter((row) => row.lastResolvedAt?.getTime() === now2.getTime())).toHaveLength(1);
  });

  it("does not schedule objects without a resolver", async () => {
    const first = await createIssue();
    const second = await createIssue();
    const svc = externalObjectService(db, { github: false });
    await svc.syncIssue(first.issueId);
    await svc.syncIssue(second.issueId);

    const result = await refreshDueAt(svc, new Date(Date.now() + 1_000));

    expect(result).toEqual([]);
  });

  it("surfaces a no_resolver warning and backs off far into the future", async () => {
    const { companyId, issueId } = await createIssue();
    const svc = externalObjectService(db, { github: false });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);

    const refreshed = await svc.refreshObject(object.id, { companyId, force: true });

    expect(refreshed.reason).toBe("no_resolver");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        objectId: object.id,
        providerKey: "url",
        objectType: "link",
      }),
      expect.any(String),
    );

    const updated = await db.select().from(externalObjects).then((rows) => rows[0]!);
    const expectedBackoff = 30 * 24 * 60 * 60 * 1000;
    expect(updated.nextRefreshAt!.getTime() - Date.now()).toBeGreaterThanOrEqual(expectedBackoff * 0.9);
  });

  it("does not re-sweep a no_resolver object on the next due pass", async () => {
    const { companyId, issueId } = await createIssue();
    const svc = externalObjectService(db, { github: false });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    await svc.refreshObject(object.id, { companyId, force: true });

    const refreshed = await refreshDueAt(svc, new Date(Date.now() + 1_000));
    expect(refreshed).toEqual([]);
  });

  it("hydrates a public object anonymously when the configured token is rejected", async () => {
    const { companyId, issueId } = await createIssue();
    const seen: Array<Record<string, string>> = [];
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push(headers);
      if (headers.authorization) {
        return new Response(JSON.stringify({ message: "Bad credentials" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ state: "open", draft: false, merged: false, title: "Public PR" }), {
        status: 200,
        headers: { "content-type": "application/json", etag: '"etag-1"' },
      });
    });
    const svc = externalObjectService(db, {
      github: { fetch, tokenProvider: async () => "ghp_stale" },
    });

    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    const refreshed = await svc.refreshObject(object.id, { companyId, force: true });

    // First attempt carries the stale credential, second drops it.
    expect(seen).toHaveLength(2);
    expect(seen[0]).toHaveProperty("authorization", "Bearer ghp_stale");
    expect(seen[1]).not.toHaveProperty("authorization");
    expect(refreshed.object).toMatchObject({
      liveness: "fresh",
      statusKey: "open",
      statusCategory: "open",
      lastErrorCode: null,
    });
    expect(JSON.stringify(refreshed)).not.toContain("ghp_stale");
  });

  it("logs a stuck external object once per crossing and again after a successful resolve clears it", async () => {
    const { companyId, issueId } = await createIssue();
    const resolver: ExternalObjectResolver = {
      providerKey: "url",
      objectType: "link",
      resolve: vi
        .fn()
        .mockResolvedValueOnce({ ok: false, liveness: "auth_required", errorCode: "github_auth_required", retryAfterSeconds: 60 })
        .mockResolvedValueOnce({ ok: false, liveness: "auth_required", errorCode: "github_auth_required", retryAfterSeconds: 60 })
        .mockResolvedValueOnce({ ok: true, snapshot: { statusCategory: "open", statusTone: "info", statusKey: "open", statusLabel: "Open", ttlSeconds: 60 } })
        .mockResolvedValueOnce({ ok: false, liveness: "auth_required", errorCode: "github_auth_required", retryAfterSeconds: 60 }),
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    const stuckMessage = "external object stuck in persistent failure; surfacing once";
    const stuckLogCount = () => warnSpy.mock.calls.filter((call) => call[1] === stuckMessage).length;

    const crossAt = new Date("2026-09-12T00:00:00Z");
    // Never resolved recently: last success is far outside the threshold.
    await db.update(externalObjects).set({ lastResolvedAt: new Date(crossAt.getTime() - 30 * 60 * 60 * 1000), lastErrorAt: null }).where(eq(externalObjects.id, object.id));

    await svc.refreshObject(object.id, { companyId, force: true, now: crossAt });
    expect(stuckLogCount()).toBe(1);
    await svc.refreshObject(object.id, { companyId, force: true, now: new Date(crossAt.getTime() + 300 * 1000) });
    expect(stuckLogCount()).toBe(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId,
        objectId: object.id,
        providerKey: "url",
        lastErrorCode: "github_auth_required",
        url: object.sanitizedCanonicalUrl,
      }),
      stuckMessage,
    );

    // A successful resolve clears the stuck state, so a later crossing logs again.
    const resolvedAt = new Date(crossAt.getTime() + 60 * 60 * 1000);
    await svc.refreshObject(object.id, { companyId, force: true, now: resolvedAt });
    expect(stuckLogCount()).toBe(1);
    await svc.refreshObject(object.id, { companyId, force: true, now: new Date(resolvedAt.getTime() + 25 * 60 * 60 * 1000) });
    expect(stuckLogCount()).toBe(2);
  });

  it("does not log or surface external objects that fail below the stuck threshold", async () => {
    const { companyId, issueId } = await createIssue();
    const resolver: ExternalObjectResolver = {
      providerKey: "url",
      objectType: "link",
      resolve: vi.fn(async () => ({ ok: false as const, liveness: "unreachable" as const, errorCode: "network", retryAfterSeconds: 60 })),
    };
    const svc = externalObjectService(db, { resolvers: [resolver], github: false });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    const now = new Date("2026-09-12T00:00:00Z");
    // Resolved recently: the current error is a transient, not a persistent failure.
    await db.update(externalObjects).set({ lastResolvedAt: new Date(now.getTime() - 30 * 60 * 1000), lastErrorAt: null }).where(eq(externalObjects.id, object.id));

    await svc.refreshObject(object.id, { companyId, force: true, now });

    const stuckMessages = warnSpy.mock.calls.filter((call) => call[1] === "external object stuck in persistent failure; surfacing once").length;
    expect(stuckMessages).toBe(0);
    expect(await svc.getStuckObjects(companyId, now)).toEqual([]);
  });

  it("surfaces stuck objects company-scoped even when mentioned only by closed cards", async () => {
    const { companyId, issueId } = await createIssue();
    const svc = externalObjectService(db, { github: false });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    // The only card mentioning this object is already closed.
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
    const stuckAt = new Date("2026-09-01T00:00:00Z");
    await db
      .update(externalObjects)
      .set({ lastErrorAt: stuckAt, lastErrorCode: "github_auth_required", lastResolvedAt: null, liveness: "auth_required" })
      .where(eq(externalObjects.id, object.id));

    const stuck = await svc.getStuckObjects(companyId, new Date("2026-09-12T00:00:00Z"));

    expect(stuck.map((entry) => entry.id)).toContain(object.id);
    expect(stuck.find((entry) => entry.id === object.id)).toMatchObject({
      liveness: "auth_required",
      lastErrorCode: "github_auth_required",
      lastResolvedAt: null,
    });
  });

  it("never exposes raw provider error bodies or token-like values on the company stuck read", async () => {
    const { companyId, issueId } = await createIssue();
    const svc = externalObjectService(db, { github: false });
    await svc.syncIssue(issueId);
    const object = await db.select().from(externalObjects).then((rows) => rows[0]!);

    // Persist a raw provider error body the write-path sanitizer did not
    // fully redact, to prove the read boundary is independent of it.
    await db
      .update(externalObjects)
      .set({
        lastErrorAt: new Date("2026-09-01T00:00:00Z"),
        lastErrorCode: "github_provider_error",
        lastErrorMessage: '{"message":"provider body token=secret-value"}',
        lastResolvedAt: null,
        liveness: "auth_required",
      })
      .where(eq(externalObjects.id, object.id));

    const stuck = await svc.getStuckObjects(companyId, new Date("2026-09-12T00:00:00Z"));
    const entry = stuck.find((found) => found.id === object.id)!;

    // Identity/status fields are retained ...
    expect(entry).toMatchObject({
      id: object.id,
      liveness: "auth_required",
      lastErrorCode: "github_provider_error",
      lastResolvedAt: null,
    });
    // ... but the persisted raw provider body and token-like value never reach the response.
    const serialized = JSON.stringify(stuck);
    expect(serialized).not.toContain("provider body");
    expect(serialized).not.toContain("secret-value");
    expect("lastErrorMessage" in entry).toBe(false);
    expect("data" in entry).toBe(false);
    expect("refreshToken" in entry).toBe(false);
  });
});
