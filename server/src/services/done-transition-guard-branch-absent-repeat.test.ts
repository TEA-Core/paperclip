import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  executionWorkspaces,
  issues,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";

// Only the network, credential and git boundaries are stubbed. The database,
// the guard, the stranded-summary reaper and the repeat cap are real.
vi.mock("./github-fetch.js", () => ({
  ghFetch: vi.fn(),
  gitHubApiBase: () => "https://api.github.com",
}));

const mockResolveGitHubToken = vi.hoisted(() => vi.fn());
vi.mock("./github-credential.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./github-credential.js")>()),
  resolveGitHubToken: mockResolveGitHubToken,
}));

const mockExecFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { spawnFromExecFile } = await import("../__tests__/helpers/spawn-from-exec-file.js");
  // Only git is stubbed. Every other process (the embedded test database's template build and
  // teardown, e.g. execFile("/bin/rm")) must reach the real one, or those calls never settle.
  const isGit = (file: unknown) => typeof file === "string" && /(^|\/)git$/.test(file);
  const stubSpawn = spawnFromExecFile(mockExecFile);
  const execFile = ((file: string, ...rest: unknown[]) => isGit(file)
    ? (mockExecFile as (...args: unknown[]) => unknown)(file, ...rest)
    : (actual.execFile as (...args: unknown[]) => unknown)(file, ...rest)) as typeof actual.execFile;
  const spawn = ((file: string, ...rest: unknown[]) => isGit(file)
    ? (stubSpawn as (...args: unknown[]) => unknown)(file, ...rest)
    : (actual.spawn as (...args: unknown[]) => unknown)(file, ...rest)) as typeof actual.spawn;
  return { ...actual, execFile, spawn };
});
// Upstream's agent-runner-platform probes `getconf` through execFile at import
// (top-level await); the bare execFile stub above never calls back, so the
// import would never settle. Pin the local target as upstream's route tests do.
vi.mock("../lib/agent-runner-platform.js", () => ({
  localAgentRunnerTarget: () => ({ driver: "local", platform: "linux", architecture: "x64", libc: "glibc", glibcVersion: "2.39" }),
  localPaperclipRunnerSupported: () => true,
}));

import { ghFetch } from "./github-fetch.js";
import {
  checkBranchAbsentLandedAtTipAncestry,
  evaluateDoneTransitionGuard,
  evaluateDoneTransitionGuardForBackstopClose,
  writeGuardSkippedAuditLog,
} from "./done-transition-guard.js";
import {
  reapStrandedSummaryGenerationIssues,
  SUMMARIZER_AGENT_ID,
} from "./execution-control-reconciliation.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const SKIPPED = "issue.done_transition_guard_skipped";
const SKIP_REPEATED = "issue.done_transition_guard_skip_repeated";
const ANCESTRY_UNMEASURED = "issue.done_transition_guard_ancestry_unmeasured";
const BRANCH_A = "SUP-9001-first-absent-branch";
const BRANCH_B = "SUP-9001-second-absent-branch";

// SUP-24557 (SUP-24216): a card whose execution branch is absent from the
// remote, and whose worktree still carries issue-attributable commits, is
// refused by the done-transition guard on every 15 s stranded-summary tick,
// and each refusal wrote one `issue.done_transition_guard_skipped` row.
describeEmbeddedPostgres("SUP-24557 repeated branch_absent_on_remote guard-skip rows", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let projectId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("branch-absent-repeat-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    projectId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Branch Absent Repeat",
      issuePrefix: `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: SUMMARIZER_AGENT_ID,
      companyId,
      name: "Summarizer",
      adapterType: "claude_local",
      status: "idle",
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Branch Absent Repeat" });
  }, 30_000);

  beforeEach(() => {
    mockResolveGitHubToken.mockReset();
    mockResolveGitHubToken.mockResolvedValue({ token: "test-token", scope: "company", secretName: "GITHUB_TOKEN" });
    // The worktree carries one issue-attributable commit, five ahead of base.
    mockExecFile.mockReset();
    mockExecFile.mockImplementation(
      (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
        cb(null, args.includes("--grep") ? "1" : "5");
      },
    );
    vi.mocked(ghFetch).mockReset();
    vi.mocked(ghFetch).mockImplementation(async (url: string) => {
      if (url.includes("/compare/") || url.includes("/git/ref/heads/")) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      if (url.includes("/search/issues")) {
        return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });
  });

  afterEach(async () => {
    await db.delete(activityLog).where(eq(activityLog.companyId, companyId));
    await db.delete(issues).where(eq(issues.companyId, companyId));
    await db.delete(executionWorkspaces).where(eq(executionWorkspaces.companyId, companyId));
  });

  afterAll(async () => {
    // The file-wide node:child_process stub also captures the embedded database
    // teardown (upstream removes the data directory through execFile "/bin/rm").
    const { execFile: realExecFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    mockExecFile.mockImplementation(realExecFile);
    await tempDb?.cleanup();
  });

  /** A Summarizer-assigned card, outside the settle window, whose workspace names `branch`. */
  async function seedStrandedCard(branch: string) {
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      sourceIssueId: null,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "branch-absent",
      status: "active",
      cwd: "/tmp/branch-absent",
      providerType: "git_worktree",
      providerRef: "/tmp/branch-absent",
      repoUrl: "https://github.com/TEA-Core/paperclip",
      baseRef: "fold/base",
      branchName: branch,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      executionWorkspaceId: workspaceId,
      identifier: "SUP-9001",
      title: "Absent branch card",
      status: "in_progress",
      assigneeAgentId: SUMMARIZER_AGENT_ID,
      updatedAt: new Date(Date.now() - 10 * 60_000),
    });
    return { issueId, workspaceId };
  }

  const setBranch = (workspaceId: string, branch: string) =>
    db.update(executionWorkspaces).set({ branchName: branch }).where(eq(executionWorkspaces.id, workspaceId));

  const rows = (issueId: string, action: string) =>
    db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, action)));

  const bySignature = (found: Array<{ details: unknown }>, signature: string) =>
    found.filter((row) => (row.details as { repeatSignature?: string }).repeatSignature === signature);

  const statusOf = (issueId: string) =>
    db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((found) => found[0]?.status);

  const readIssue = async (issueId: string) => {
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId)).limit(1);
    expect(issue).toBeDefined();
    return issue!;
  };

  const tickReaper = async () => {
    expect(await reapStrandedSummaryGenerationIssues(db)).toEqual({ scanned: 1, terminalized: 0 });
  };

  it("caps ten sweep ticks on one absent branch at three skip rows and one escalation row, and refuses on every tick", async () => {
    const { issueId } = await seedStrandedCard(BRANCH_A);

    for (let tick = 0; tick < 10; tick++) {
      // SUP-24644 M13: the reaper swallows the guard verdict and the 5-minute
      // settle window defers an allowed close while the capped rows stay fresh,
      // so `{ scanned: 1, terminalized: 0 }` alone cannot tell allow from
      // refuse. Assert the refusal itself on every tick, through the same
      // backstop door the reaper uses. The extra evaluation writes through the
      // same cap, so the totals below are unchanged.
      const verdict = await evaluateDoneTransitionGuardForBackstopClose({
        db,
        issue: await readIssue(issueId),
        actorId: "system:execution-control-reconciliation",
        closeComment: null,
      });
      expect(verdict.allowed).toBe(false);
      if (!verdict.allowed) {
        expect(verdict.code).toBe("done_transition_missing_delivery");
        expect(verdict.reason).toContain(`Branch ${BRANCH_A} does not exist on the remote`);
      }
      await tickReaper();
    }

    expect(await statusOf(issueId)).toBe("in_progress");
    const skipped = await rows(issueId, SKIPPED);
    expect(skipped).toHaveLength(3);
    for (const row of skipped) {
      expect(row.details).toMatchObject({ reason: "branch_absent_on_remote", branch: BRANCH_A });
    }
    const escalations = await rows(issueId, SKIP_REPEATED);
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({
      actorType: "system",
      actorId: "system:execution-control-reconciliation",
      runId: null,
      details: expect.objectContaining({
        reason: "branch_absent_on_remote",
        branch: BRANCH_A,
        repeatSignature: `refused:branch_absent_on_remote:${BRANCH_A}`,
        refusalCount: 4,
        repeatLimit: 3,
        windowSeconds: 3600,
      }),
    });
  });

  it("keeps two absent branches on one issue in separate signatures, replayed interleaved", async () => {
    const { issueId, workspaceId } = await seedStrandedCard(BRANCH_A);

    for (let round = 0; round < 6; round++) {
      await setBranch(workspaceId, BRANCH_A);
      await tickReaper();
      await setBranch(workspaceId, BRANCH_B);
      await tickReaper();
    }

    const skipped = await rows(issueId, SKIPPED);
    const escalations = await rows(issueId, SKIP_REPEATED);
    for (const branch of [BRANCH_A, BRANCH_B]) {
      const signature = `refused:branch_absent_on_remote:${branch}`;
      expect(bySignature(skipped, signature)).toHaveLength(3);
      const own = bySignature(escalations, signature);
      expect(own).toHaveLength(1);
      expect(own[0]!.details).toMatchObject({ branch });
    }
    expect(skipped).toHaveLength(6);
    expect(escalations).toHaveLength(2);
  });

  // The fail-open `skipReason: branch_absent_on_remote:<branch>` row is written
  // by the close route (`recordGuardSkipDisposition`) with these details.
  const failOpenDetails = (branch: string, tail?: string) => ({
    reason: `Branch ${branch} is absent from the remote; transition allowed`,
    skipReason: tail ? `branch_absent_on_remote:${branch}; ${tail}` : `branch_absent_on_remote:${branch}`,
    branch: null,
    defaultRef: null,
    owner: null,
    repo: null,
    decisionCarried: false,
    source: "done_transition_guard",
  });
  const issueRef = (issueId: string) => ({ id: issueId, companyId, identifier: "SUP-9001" });

  it("caps the fail-open skipReason row per branch, ignoring the per-tick pr-skip tail", async () => {
    const { issueId } = await seedStrandedCard(BRANCH_A);
    const issue = issueRef(issueId);

    for (let tick = 0; tick < 12; tick++) {
      const branch = tick % 2 === 0 ? BRANCH_A : BRANCH_B;
      await writeGuardSkippedAuditLog(db, issue, failOpenDetails(branch, tick % 4 < 2 ? `live_pr_discovery_failed:${tick}` : undefined));
    }

    const skipped = await rows(issueId, SKIPPED);
    const escalations = await rows(issueId, SKIP_REPEATED);
    for (const branch of [BRANCH_A, BRANCH_B]) {
      const signature = `branch_absent_on_remote:${branch}`;
      expect(bySignature(skipped, signature)).toHaveLength(3);
      expect(bySignature(escalations, signature)).toHaveLength(1);
    }
    expect(skipped).toHaveLength(6);
    expect(escalations).toHaveLength(2);
    expect(escalations[0]!.details).toMatchObject({ refusalCount: 4, repeatLimit: 3, windowSeconds: 3600 });
  });

  it("does not let the fail-open row and the refusal row of one branch share a count", async () => {
    const { issueId } = await seedStrandedCard(BRANCH_A);
    for (let tick = 0; tick < 3; tick++) await tickReaper();
    expect(await rows(issueId, SKIPPED)).toHaveLength(3);

    await writeGuardSkippedAuditLog(db, issueRef(issueId), failOpenDetails(BRANCH_A));

    expect(await rows(issueId, SKIPPED)).toHaveLength(4);
    expect(await rows(issueId, SKIP_REPEATED)).toHaveLength(0);
  });

  it("writes every other skip reason unchanged, with no signature and no cap", async () => {
    const { issueId } = await seedStrandedCard(BRANCH_A);
    const issue = issueRef(issueId);
    const unchanged = [
      "token_missing",
      `compare_404_base_ref_unresolvable:${BRANCH_A}`,
      "branch_absent_landed_via_merged_pr:SUP-9001:2",
      `branch_absent_merged_pr_probe_failed:${BRANCH_A}`,
    ];

    for (const skipReason of unchanged) {
      for (let tick = 0; tick < 10; tick++) {
        await writeGuardSkippedAuditLog(db, issue, { reason: skipReason, skipReason, source: "done_transition_guard" });
      }
    }

    const skipped = await rows(issueId, SKIPPED);
    expect(skipped).toHaveLength(unchanged.length * 10);
    for (const row of skipped) {
      expect(Object.keys(row.details as object).sort()).toEqual(["identifier", "reason", "skipReason", "source"]);
    }
    expect(await rows(issueId, SKIP_REPEATED)).toHaveLength(0);
  });

  it("reopens the count once the window has passed, on the database clock", async () => {
    const { issueId } = await seedStrandedCard(BRANCH_A);
    const issue = issueRef(issueId);
    for (let tick = 0; tick < 5; tick++) await writeGuardSkippedAuditLog(db, issue, failOpenDetails(BRANCH_A));
    expect(await rows(issueId, SKIPPED)).toHaveLength(3);

    await db
      .update(activityLog)
      .set({ createdAt: sql`${activityLog.createdAt} - make_interval(mins => 61)` })
      .where(eq(activityLog.entityId, issueId));
    await writeGuardSkippedAuditLog(db, issue, failOpenDetails(BRANCH_A));

    expect(await rows(issueId, SKIPPED)).toHaveLength(4);
  });

  it("reopens the count at exactly the window edge, on the database clock (SUP-24644 M3b)", async () => {
    const { issueId } = await seedStrandedCard(BRANCH_A);
    const issue = issueRef(issueId);
    for (let tick = 0; tick < 5; tick++) await writeGuardSkippedAuditLog(db, issue, failOpenDetails(BRANCH_A));
    expect(await rows(issueId, SKIPPED)).toHaveLength(3);
    expect(await rows(issueId, SKIP_REPEATED)).toHaveLength(1);

    // The window compares activity_log.created_at against the database now()
    // in the same statement (one clock). Age the rows and run the capped
    // write inside one transaction so both see the same now(): a row aged to
    // exactly the window is outside (`>`), which a `>=` mutant would count.
    await db.transaction(async (tx) => {
      const tdb = tx as unknown as Db;
      await tdb
        .update(activityLog)
        .set({ createdAt: sql`now() - make_interval(secs => 3600)` })
        .where(eq(activityLog.entityId, issueId));
      await writeGuardSkippedAuditLog(tdb, issue, failOpenDetails(BRANCH_A));
    });

    expect(await rows(issueId, SKIPPED)).toHaveLength(4);
    expect(await rows(issueId, SKIP_REPEATED)).toHaveLength(1);
  });

  it("keeps rows just inside the window capped, on the database clock (SUP-24644 M3b)", async () => {
    const { issueId } = await seedStrandedCard(BRANCH_A);
    const issue = issueRef(issueId);
    for (let tick = 0; tick < 5; tick++) await writeGuardSkippedAuditLog(db, issue, failOpenDetails(BRANCH_A));
    expect(await rows(issueId, SKIPPED)).toHaveLength(3);
    expect(await rows(issueId, SKIP_REPEATED)).toHaveLength(1);

    await db.transaction(async (tx) => {
      const tdb = tx as unknown as Db;
      await tdb
        .update(activityLog)
        .set({ createdAt: sql`now() - make_interval(secs => 3599)` })
        .where(eq(activityLog.entityId, issueId));
      await writeGuardSkippedAuditLog(tdb, issue, failOpenDetails(BRANCH_A));
    });

    expect(await rows(issueId, SKIPPED)).toHaveLength(3);
    expect(await rows(issueId, SKIP_REPEATED)).toHaveLength(1);
  });

  describe("branch-absent landed-at-tip ancestry", () => {
    const landingComment = (sha: string) =>
      `Closed at Tier 1 (landed, not liveness-probed): landed-at-tip ${sha} — already delivered. Liveness unverified.`;

    async function evaluateCitation(comment: string | null) {
      const { issueId } = await seedStrandedCard(BRANCH_A);
      mockExecFile.mockImplementation(
        (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
          cb(null, args.includes("--grep") ? "0" : "5");
        },
      );
      const result = await evaluateDoneTransitionGuard(
        db,
        await readIssue(issueId),
        null,
        false,
        undefined,
        false,
        { closeComment: comment },
      );
      return { issueId, result };
    }

    function answerAncestry(sha: string, answer: () => Promise<Response>) {
      vi.mocked(ghFetch).mockImplementation(async (url: string) => {
        if (url.includes("/compare/") && url.endsWith(`...${sha}`)) return answer();
        if (url.includes("/compare/") || url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      });
    }

    it.each([
      { status: "identical", allowed: true },
      { status: "behind", allowed: true },
      { status: "ahead", allowed: false },
      { status: "diverged", allowed: false },
    ])("maps GitHub compare status $status to allowed=$allowed", async ({ status, allowed }) => {
      const sha = "abcdef1234567890abcdef1234567890abcdef12";
      answerAncestry(sha, async () => new Response(JSON.stringify({ status, ahead_by: allowed ? 0 : 1 }), { status: 200 }));

      const { issueId, result } = await evaluateCitation(landingComment(sha));

      expect(result.allowed).toBe(allowed);
      if (allowed) {
        expect(result.skipReason).toBe(`branch_absent_on_remote:${BRANCH_A}`);
        expect(result.citedShas).toBeUndefined();
        expect(await rows(issueId, ANCESTRY_UNMEASURED)).toHaveLength(0);
      } else {
        expect(result).toMatchObject({
          allowed: false,
          branch: BRANCH_A,
          defaultRef: "fold/base",
          owner: "TEA-Core",
          repo: "paperclip",
          mechanism: "delivery",
          citedShas: [sha],
        });
        expect(result.reason).toContain(`${sha} is not an ancestor`);
        expect(result.reason).toContain("TEA-Core/paperclip");
      }
    });

    it("passes the backstop close comment through the same non-ancestor refusal", async () => {
      const sha = "abcdef1234567890abcdef1234567890abcdef12";
      answerAncestry(sha, async () => new Response(JSON.stringify({ status: "diverged", ahead_by: 1 }), { status: 200 }));
      const { issueId } = await seedStrandedCard(BRANCH_A);
      mockExecFile.mockImplementation(
        (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
          cb(null, args.includes("--grep") ? "0" : "5");
        },
      );

      const verdict = await evaluateDoneTransitionGuardForBackstopClose({
        db,
        issue: await readIssue(issueId),
        actorId: "system:test-backstop",
        closeComment: landingComment(sha),
      });

      expect(verdict).toMatchObject({ allowed: false, code: "done_transition_missing_delivery" });
      if (!verdict.allowed) expect(verdict.reason).toContain(`${sha} is not an ancestor`);
    });

    it.each([
      { name: "transport error", reasonClass: "transport_error", answer: async () => { throw new Error("socket reset"); } },
      { name: "timeout", reasonClass: "timeout", answer: async () => { throw new Error("GitHub read timed out after 5000ms"); } },
      { name: "5xx", reasonClass: "http_502", answer: async () => new Response("bad gateway", { status: 502 }) },
      { name: "403 rate limit", reasonClass: "http_403", answer: async () => new Response("rate limited", { status: 403 }) },
      { name: "unknown SHA compare 404", reasonClass: "compare_404", answer: async () => new Response("not found", { status: 404 }) },
      { name: "malformed success", reasonClass: "malformed_compare_response", answer: async () => new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 }) },
    ])("keeps the close fail-open and audits $name", async ({ reasonClass, answer }) => {
      const sha = "abcdef1234567890abcdef1234567890abcdef12";
      answerAncestry(sha, answer);

      const { issueId, result } = await evaluateCitation(landingComment(sha));

      expect(result.allowed).toBe(true);
      expect(result.skipReason).toBe(`branch_absent_on_remote:${BRANCH_A}`);
      const audits = await rows(issueId, ANCESTRY_UNMEASURED);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.details).toMatchObject({
        reason: "branch_absent_on_remote",
        branch: BRANCH_A,
        defaultRef: "fold/base",
        repository: "TEA-Core/paperclip",
        shas: [sha],
        results: [{ sha, reasonClass }],
      });
      expect(JSON.stringify(audits[0]!.details)).not.toMatch(/test-token|Bearer|authorization/i);
    });

    it("keeps the close fail-open and audits a missing ancestry credential", async () => {
      const sha = "abcdef1234567890abcdef1234567890abcdef12";
      let branchAbsenceConfirmed = false;
      vi.mocked(ghFetch).mockImplementation(async (url: string) => {
        if (url.includes("/git/ref/heads/")) branchAbsenceConfirmed = true;
        if (url.includes("/compare/") || url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      });
      mockResolveGitHubToken.mockReset();
      mockResolveGitHubToken.mockImplementation(async () => branchAbsenceConfirmed
        ? { token: null, scope: null, secretName: null }
        : { token: "test-token", scope: "company", secretName: "GITHUB_TOKEN" });

      const { issueId, result } = await evaluateCitation(landingComment(sha));

      expect(result.allowed).toBe(true);
      expect(result.skipReason).toBe(`branch_absent_on_remote:${BRANCH_A}`);
      const audits = await rows(issueId, ANCESTRY_UNMEASURED);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.details).toMatchObject({ results: [{ sha, reasonClass: "credential_missing" }] });
      expect(JSON.stringify(audits[0]!.details)).not.toContain("test-token");
    });

    it.each([11, 12, 50])("refuses a non-ancestor citation in position %i", async (position) => {
      const shas = Array.from({ length: position }, (_, index) => `abcdef${String(index).padStart(4, "0")}1234567890abcdef1234567890`);
      const refusedSha = shas[position - 1]!;
      vi.mocked(ghFetch).mockImplementation(async (url: string) => {
        if (url.includes("/compare/") && shas.some((sha) => url.endsWith(`...${sha}`))) {
          return new Response(JSON.stringify({
            status: url.endsWith(`...${refusedSha}`) ? "ahead" : "behind",
            ahead_by: url.endsWith(`...${refusedSha}`) ? 1 : 0,
          }), { status: 200 });
        }
        if (url.includes("/compare/") || url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      });
      const comment = shas.map(landingComment).join("\n");

      const { result } = await evaluateCitation(comment);

      expect(result).toMatchObject({ allowed: false, citedShas: [refusedSha] });
      const ancestryCalls = vi.mocked(ghFetch).mock.calls.filter(([url]) =>
        String(url).includes("/compare/") && shas.some((sha) => String(url).endsWith(`...${sha}`)));
      expect(ancestryCalls).toHaveLength(position);
    });

    it("checks each distinct applicable SHA once after repository filtering", async () => {
      const sha = "abcdef1234567890abcdef1234567890abcdef12";
      answerAncestry(sha, async () => new Response(JSON.stringify({ status: "ahead", ahead_by: 1 }), { status: 200 }));
      const comment = [
        `landed-at-tip another/repository@${sha}`,
        `landed-at-tip ${sha}`,
        `landed-at-tip ${sha.toUpperCase()}`,
      ].join("\n");

      const { issueId, result } = await evaluateCitation(comment);

      expect(result).toMatchObject({ allowed: false, citedShas: [sha] });
      expect(vi.mocked(ghFetch).mock.calls.filter(([url]) => {
        const value = String(url).toLowerCase();
        return value.includes("/compare/") && value.endsWith(`...${sha}`);
      })).toHaveLength(1);
      expect(await rows(issueId, ANCESTRY_UNMEASURED)).toHaveLength(0);
    });

    it("audits citations beyond the 200-SHA sanity ceiling as unmeasured", async () => {
      const shas = Array.from({ length: 201 }, (_, index) => `abcdef${String(index).padStart(4, "0")}1234567890abcdef1234567890`);
      vi.mocked(ghFetch).mockImplementation(async (url: string) => {
        if (url.includes("/compare/") && shas.some((sha) => url.endsWith(`...${sha}`))) {
          return new Response(JSON.stringify({ status: "behind", ahead_by: 0 }), { status: 200 });
        }
        if (url.includes("/compare/") || url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      });

      const { issueId, result } = await evaluateCitation(shas.map(landingComment).join("\n"));

      expect(result.allowed).toBe(true);
      const ancestryCalls = vi.mocked(ghFetch).mock.calls.filter(([url]) =>
        String(url).includes("/compare/") && shas.some((sha) => String(url).endsWith(`...${sha}`)));
      expect(ancestryCalls).toHaveLength(200);
      expect(await rows(issueId, ANCESTRY_UNMEASURED)).toEqual([
        expect.objectContaining({
          details: expect.objectContaining({
            shas: [shas[200]],
            results: [{ sha: shas[200], reasonClass: "sanity_ceiling_exceeded" }],
          }),
        }),
      ]);
    });

    it("bounds ancestry concurrency and audits every SHA unfinished at the total deadline", async () => {
      const shas = Array.from({ length: 12 }, (_, index) => `abcdef${String(index).padStart(4, "0")}1234567890abcdef1234567890`);
      const { issueId } = await seedStrandedCard(BRANCH_A);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        vi.mocked(ghFetch).mockImplementation(async (url: string) => {
          if (url.includes("/compare/") && shas.some((sha) => url.endsWith(`...${sha}`))) {
            return new Promise<Response>((resolve) => {
              setTimeout(() => resolve(new Response(JSON.stringify({ status: "behind", ahead_by: 0 }), { status: 200 })), 4_500);
            });
          }
          if (url.includes("/compare/") || url.includes("/git/ref/heads/")) {
            return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
          }
          return new Response(JSON.stringify([]), { status: 200 });
        });
        const evaluation = checkBranchAbsentLandedAtTipAncestry(
          db,
          issueRef(issueId),
          shas.map(landingComment).join("\n"),
          { hostname: "github.com", owner: "TEA-Core", repo: "paperclip" },
          "fold/base",
          BRANCH_A,
        );
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const calls = vi.mocked(ghFetch).mock.calls.filter(([url]) =>
            shas.some((sha) => String(url).endsWith(`...${sha}`))).length;
          if (calls === 4) break;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(vi.mocked(ghFetch).mock.calls.filter(([url]) =>
          shas.some((sha) => String(url).endsWith(`...${sha}`)))).toHaveLength(4);
        await vi.advanceTimersByTimeAsync(4_500);
        expect(vi.mocked(ghFetch).mock.calls.filter(([url]) =>
          shas.some((sha) => String(url).endsWith(`...${sha}`)))).toHaveLength(8);
        await vi.advanceTimersByTimeAsync(3_500);

        const result = await evaluation;

        expect(result.nonAncestorShas).toEqual([]);
        const audits = await rows(issueId, ANCESTRY_UNMEASURED);
        expect(audits).toHaveLength(1);
        expect(audits[0]!.details).toMatchObject({
          shas: shas.slice(4),
          results: shas.slice(4).map((sha) => ({ sha, reasonClass: "deadline_expired" })),
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("aborts an unfinished forge read at the five-second per-call deadline", async () => {
      const sha = "abcdef1234567890abcdef1234567890abcdef12";
      const { issueId } = await seedStrandedCard(BRANCH_A);
      let forgeAborted = false;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        vi.mocked(ghFetch).mockImplementation(async (url: string, init?: RequestInit) => {
          if (url.includes("/compare/") && url.endsWith(`...${sha}`)) {
            return new Promise<Response>((resolve, reject) => {
              const timer = setTimeout(() => resolve(new Response(
                JSON.stringify({ status: "behind", ahead_by: 0 }), { status: 200 },
              )), 6_000);
              init?.signal?.addEventListener("abort", () => {
                forgeAborted = true;
                clearTimeout(timer);
                reject(init.signal!.reason);
              }, { once: true });
            });
          }
          if (url.includes("/compare/") || url.includes("/git/ref/heads/")) {
            return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
          }
          return new Response(JSON.stringify([]), { status: 200 });
        });
        const evaluation = checkBranchAbsentLandedAtTipAncestry(
          db,
          issueRef(issueId),
          landingComment(sha),
          { hostname: "github.com", owner: "TEA-Core", repo: "paperclip" },
          "fold/base",
          BRANCH_A,
        );
        for (let attempt = 0; attempt < 100; attempt += 1) {
          if (vi.mocked(ghFetch).mock.calls.some(([url]) => String(url).endsWith(`...${sha}`))) break;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await vi.advanceTimersByTimeAsync(5_000);
        const abortedAtPerCallDeadline = forgeAborted;
        await vi.advanceTimersByTimeAsync(1_000);

        const result = await evaluation;

        expect(abortedAtPerCallDeadline).toBe(true);
        expect(result.nonAncestorShas).toEqual([]);
        expect(await rows(issueId, ANCESTRY_UNMEASURED)).toEqual([
          expect.objectContaining({
            details: expect.objectContaining({ results: [{ sha, reasonClass: "timeout" }] }),
          }),
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves a close with no cited SHA unchanged and writes no ancestry audit", async () => {
      const { issueId, result } = await evaluateCitation(null);

      expect(result.allowed).toBe(true);
      expect(result.skipReason).toBe(`branch_absent_on_remote:${BRANCH_A}`);
      expect(vi.mocked(ghFetch).mock.calls.filter(([url]) => String(url).includes("/compare/"))).toHaveLength(1);
      expect(await rows(issueId, ANCESTRY_UNMEASURED)).toHaveLength(0);
    });

    it("leaves a SHA explicitly cited for another repository out of the check", async () => {
      const sha = "abcdef1234567890abcdef1234567890abcdef12";
      const comment = `Closed at Tier 1 (landed, not liveness-probed): landed-at-tip another/repository@${sha} — external. Liveness unverified.`;

      const { issueId, result } = await evaluateCitation(comment);

      expect(result.allowed).toBe(true);
      expect(vi.mocked(ghFetch).mock.calls.filter(([url]) => String(url).includes("/compare/"))).toHaveLength(1);
      expect(await rows(issueId, ANCESTRY_UNMEASURED)).toHaveLength(0);
    });
  });
});
