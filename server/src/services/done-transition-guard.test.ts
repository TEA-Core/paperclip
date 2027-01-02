import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, beforeEach } from "vitest";
import {
  activityLog as activityLogTable,
  agents as agentsTable,
  companies as companiesTable,
  companyMemberships as companyMembershipsTable,
  createDb,
  getEmbeddedPostgresTestSupport,
  heartbeatRuns as heartbeatRunsTable,
  documentRevisions as documentRevisionsTable,
  externalObjectMentions as externalObjectMentionsTable,
  issueComments as issueCommentsTable,
  issueExecutionDecisions as issueExecutionDecisionsTable,
  issueLabels as issueLabelsTable,
  issueRelations as issueRelationsTable,
  issues as issuesTable,
  issueWorkProducts as issueWorkProductsTable,
  labels as labelsTable,
  projectWorkspaces as projectWorkspacesTable,
  startEmbeddedPostgresTestDatabase,
  type Db,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import {
  countLadderedChildren,
  evaluateDoneTransitionGuard,
  evaluateDoneTransitionGuardForBackstopClose,
  evaluateDoneTierDeclaration,
  extractCitedCommitShas,
  resolveCitedCommits,
  readPullRequestWorkProductLinks,
  DONE_TIER_RECORD_ONLY_STRUCTURED_FORMS,
  DONE_TIER_STRUCTURED_FORMS,
  DONE_TIER_TIER1_DELEGATED_JSON,
  DONE_TIER_TIER1_LANDED_JSON,
  DONE_TIER_TIER2_JSON,
  DONE_TIER_RECORD_ONLY_PROBE_EVIDENCE_NOTE,
  DONE_TIER_TIER2_RECORD_ONLY_JSON,
  resolveDoneTierDeclarationSources,
  DONE_TIER_DUAL_SOURCE_CONFLICT_CODE,
  TIER1_FORM,
  TIER2_FORM,
  TIER2_RECORD_ONLY_FORM,
  DONE_TRANSITION_TIER_CONFLICT_CODE,
  GitHubAuthError,
  textReferencesIssueIdentifier,
  type DoneTransitionOverride,
} from "./done-transition-guard.js";
import { logActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";
import { mechanismACorpus } from "./done-transition-guard-mechanism-a-fixtures.js";
import { createDoneCloseLandingBackstopService } from "./done-close-landing-backstop.js";
import type { StorageService } from "../storage/types.js";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";

const mockDb = {
  select: vi.fn(),
} as unknown as Parameters<typeof evaluateDoneTransitionGuard>[0];

const issue = {
  id: "issue-1",
  companyId: "company-1",
  identifier: "SUP-12345",
  projectId: "project-1",
  projectWorkspaceId: "pw-1",
  executionWorkspaceId: "ew-1",
};

// SUP-25804 rule 3: a work-product link counts for merged-PR attribution only
// with board/reviewer provenance, so every fixture that means "this link
// counts" stamps a board user as its author.
const BOARD_LINK_AUTHOR = { authorType: "user", authorUserId: "board-user-1", authorAgentId: null };

function mockExecutionWorkspaceRow(row: Partial<Record<string, unknown>> = {}) {
  return {
    id: "ew-1",
    companyId: "company-1",
    projectId: "project-1",
    projectWorkspaceId: "pw-1",
    sourceIssueId: "issue-1",
    mode: "isolated_workspace",
    strategyType: "git_worktree",
    name: "test",
    status: "open",
    cwd: "/tmp/test",
    repoUrl: "https://github.com/TEA-Core/paperclip",
    baseRef: "fold/tea-patches-v2026.722.0",
    branchName: "SUP-12686-test-branch",
    providerType: "git_worktree",
    providerRef: "/tmp/test",
    derivedFromExecutionWorkspaceId: null,
    lastUsedAt: new Date(),
    openedAt: new Date(),
    closedAt: null,
    cleanupEligibleAt: null,
    cleanupReason: null,
    metadata: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...row,
  };
}

function mockProjectWorkspaceRow(row: Partial<Record<string, unknown>> = {}) {
  return {
    id: "pw-1",
    companyId: "company-1",
    projectId: "project-1",
    name: "paperclip",
    cwd: "/tmp/paperclip",
    repoUrl: "https://github.com/TEA-Core/paperclip",
    repoRef: "fold/tea-patches-v2026.722.0",
    defaultRef: "fold/tea-patches-v2026.722.0",
    isPrimary: true,
    cleanupCommand: null,
    ...row,
  };
}

function mockProjectRow(row: Partial<Record<string, unknown>> = {}) {
  return {
    id: "project-1",
    companyId: "company-1",
    name: "Paperclip",
    repoUrl: "https://github.com/TEA-Core/paperclip",
    repoRef: "fold/tea-patches-v2026.722.0",
    defaultRef: "fold/tea-patches-v2026.722.0",
    ...row,
  };
}

// SUP-16586: `countLadderedChildren` resolves the carve-out label names through
// `inArray(labels.name, [...])`. A plain mock that returns every seeded label
// row regardless of that predicate would make the new carve-out look honored
// BEFORE the change and let a regression pass while pinning nothing. Emulate the
// name filter instead: keep only the seeded label rows whose `name` is among the
// string params the guard actually requested, so the mock discriminates on the
// guard's own query (drizzle stores `inArray` values as `Param` chunks under
// `queryChunks`).
function requestedLabelNames(condition: unknown): Set<string> {
  const values = new Set<string>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const anyNode = node as { queryChunks?: unknown[]; value?: unknown };
    if (Array.isArray(anyNode.queryChunks)) {
      for (const chunk of anyNode.queryChunks) visit(chunk);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (anyNode.constructor?.name === "Param" && typeof anyNode.value === "string") {
      values.add(anyNode.value);
    }
  };
  visit(condition);
  return values;
}

// SUP-17180: record each company-scoped labels read countLadderedChildren
// issues, so a test can assert the four carve-out names resolve in ONE single
// inArray read (not a second query for the process name). filterLabelRowsByName
// is invoked exactly once per labels read, so this sequence is the read sequence.
// The SUP-17177 carve-out (already merged) implemented the single-read behavior
// but did not pin it; this probe asserts the query count, not just the outcome.
const labelReadProbe: { conditions: unknown[] } = { conditions: [] };

function filterLabelRowsByName(
  rows: Record<string, unknown>[],
  condition: unknown,
): Record<string, unknown>[] {
  labelReadProbe.conditions.push(condition);
  const requested = requestedLabelNames(condition);
  return rows.filter((row) => typeof row.name === "string" && requested.has(row.name));
}

/**
 * Build the shared `db` mock. Selects are dispatched by table identity when the
 * matching `rows.<table>` is seeded; otherwise every
 * `select().from().where()` resolves to the `executionWorkspaces` rows exactly
 * as the legacy positional chain did, so pre-existing tests are untouched.
 */
function setupDbMock(rows: { prMentions?: Record<string, unknown>[]; mentionSourceComments?: Record<string, unknown>[]; mentionSourceRevisions?: Record<string, unknown>[]; executionWorkspaces?: Record<string, unknown>[]; projectWorkspaces?: Record<string, unknown>[]; projects?: Record<string, unknown>[]; issues?: Record<string, unknown>[]; blockedByIssues?: Record<string, unknown>[]; issueRelations?: Record<string, unknown>[]; agents?: Record<string, unknown>[]; issueExecutionDecisions?: Record<string, unknown>[]; labels?: Record<string, unknown>[]; issueLabels?: Record<string, unknown>[]; issueWorkProducts?: Record<string, unknown>[]; heartbeatRuns?: Record<string, unknown>[]; activityLogs?: Record<string, unknown>[]; issueWorkProductsError?: Error; authorizedProjectWorkspaces?: Record<string, unknown>[]; authorizedProjectWorkspacesError?: Error }) {
  // SUP-15233: the guard reads the issues table twice inside
  // countLadderedChildren: read 1 is the parent_id edge (decomposition
  // children), read 2 is the inArray re-read (blockedBy edge, only present in
  // the buggy 3ed1372d shape). The two-chain dispatch returns rows.issues for
  // read 1 and rows.blockedByIssues for read 2, so the buggy guard's inArray
  // re-read gets the seeded parentless laddered rows and count ≥ 2 → the
  // mechanism fires → the suite discriminates.
  const issuesChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(rows.issues ?? []),
    then: vi.fn().mockResolvedValue(rows.issues ?? []),
  };
  const blockedByIssuesChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(rows.blockedByIssues ?? []),
    then: vi.fn().mockResolvedValue(rows.blockedByIssues ?? []),
  };
  const relationsChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(rows.issueRelations ?? []),
    then: vi.fn().mockResolvedValue(rows.issueRelations ?? []),
  };
  // SUP-14579: the guard now also reads the agents table (close-ladder shape
  // check resolves participant agent ids to urlKeys). Dispatched by table
  // identity when `rows.agents` is seeded.
  const agentsChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(rows.agents ?? []),
    then: vi.fn().mockResolvedValue(rows.agents ?? []),
  };
  // SUP-14912: the guard reads issue_execution_decisions (approved-decision
  // recovery for a nulled projection). Dispatch by table identity. The guard
  // fetches every decision row for the issue and resolves the LATEST decision
  // per stage in JS (a later changes_requested supersedes an earlier approved),
  // so the mock returns the seeded rows unfiltered and in seed order.
  const decisionsChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(rows.issueExecutionDecisions ?? []),
    then: vi.fn().mockResolvedValue(rows.issueExecutionDecisions ?? []),
  };
  // SUP-15464: the guard resolves the `work-type:redo` label by name (labels)
  // and reads the issue_labels join for that label id (issueLabels). Dispatch by
  // table identity; unseeded tests return [] so the redo exclusion is a no-op.
  const labelsChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn((condition: unknown) =>
      Promise.resolve(filterLabelRowsByName(rows.labels ?? [], condition)),
    ),
    then: vi.fn().mockResolvedValue(rows.labels ?? []),
  };
  const issueLabelsChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(rows.issueLabels ?? []),
    then: vi.fn().mockResolvedValue(rows.issueLabels ?? []),
  };
  const workProductsChain = {
    from: vi.fn().mockReturnThis(),
    where: rows.issueWorkProductsError ? vi.fn().mockRejectedValue(rows.issueWorkProductsError) : vi.fn().mockResolvedValue(rows.issueWorkProducts ?? []),
    then: vi.fn().mockResolvedValue(rows.issueWorkProducts ?? []),
  };
  // SUP-23490: the tier evaluator reads the closing run's heartbeat row
  // (startedAt/createdAt) to place a record-only observation inside the
  // closing run's lifetime. Dispatch by table identity; unseeded tests
  // return [] so a run id that no test seeds resolves to no row (the
  // lifetime gate then refuses record-only evidence that carries one).
  const heartbeatRunsChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(rows.heartbeatRuns ?? []),
    then: vi.fn().mockResolvedValue(rows.heartbeatRuns ?? []),
  };
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(rows.executionWorkspaces ?? []),
    then: vi.fn().mockResolvedValue(rows.executionWorkspaces ?? []),
  };
  const selectChain2 = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    then: vi.fn().mockResolvedValue(rows.projectWorkspaces ?? []),
  };
  const selectChain3 = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    then: vi.fn().mockResolvedValue(rows.projects ?? []),
  };
  const selectChain4 = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    then: vi.fn().mockResolvedValue(rows.projectWorkspaces ?? []),
  };
  const authorizedWorkspacesChain = {
    where: rows.authorizedProjectWorkspacesError
      ? vi.fn().mockRejectedValue(rows.authorizedProjectWorkspacesError)
      : vi.fn(async (condition: unknown) => {
          const params = requestedLabelNames(condition);
          return (rows.authorizedProjectWorkspaces ?? []).filter((row) =>
            !(params.has("project-1") && row.projectId && row.projectId !== "project-1") &&
            !(params.has("company-1") && row.companyId && row.companyId !== "company-1"));
        }),
  };
  const activityLogChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn(async (condition: unknown) => {
      const params = requestedLabelNames(condition);
      const actions = [...params].filter((value) => value.startsWith("issue."));
      return (rows.activityLogs ?? []).filter((row) =>
        [["id", "verified-board-proof"], ["companyId", "company-1"], ["entityType", "issue"], ["entityId", "issue-1"]]
          .every(([field, value]) => !params.has(value!) || typeof row[field!] !== "string" || row[field!] === value) &&
        (actions.length === 0 || typeof row.action !== "string" || params.has(row.action)) &&
        (!params.has("user") || row.actorType === "user"));
    }),
    then: vi.fn().mockResolvedValue(rows.activityLogs ?? []),
  };
  const prMentionsJoin = { where: vi.fn().mockResolvedValue(rows.prMentions ?? []) };
  const seededChain = (seeded: Record<string, unknown>[]) => ({
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(seeded),
    then: vi.fn().mockResolvedValue(seeded),
  });
  let issuesCallCount = 0;
  (mockDb.select as any).mockImplementation((_cols?: any) => {
    let callCount = 0;
    const chains = [selectChain, selectChain2, selectChain3, selectChain4];
    return {
      from: function (table: unknown) {
        if (table === issueRelationsTable) return relationsChain;
        if (table === issuesTable && (rows.issues !== undefined || rows.blockedByIssues !== undefined)) {
          issuesCallCount++;
          return issuesCallCount === 1 ? issuesChain : blockedByIssuesChain;
        }
        if (table === agentsTable && rows.agents !== undefined) return agentsChain;
        if (table === issueExecutionDecisionsTable) return decisionsChain;
        if (table === labelsTable) return labelsChain;
        if (table === issueLabelsTable) return issueLabelsChain;
        if (table === issueWorkProductsTable) return workProductsChain;
        if (table === projectWorkspacesTable && (rows.authorizedProjectWorkspaces !== undefined || rows.authorizedProjectWorkspacesError !== undefined)) return authorizedWorkspacesChain;
        // Landing-debt probe (prepareLandingDebtClose): an unseeded card owes none.
        if (table === activityLogTable) return activityLogChain;
        if (table === heartbeatRunsTable) return heartbeatRunsChain;
        if (table === issueCommentsTable && rows.mentionSourceComments) return seededChain(rows.mentionSourceComments);
        if (table === documentRevisionsTable && rows.mentionSourceRevisions) return seededChain(rows.mentionSourceRevisions);
        const chain = chains[callCount] ?? selectChain;
        callCount++;
        if (table === externalObjectMentionsTable) return { ...chain, innerJoin: () => prMentionsJoin };
        return chain;
      },
      where: function() {
        const chain = chains[callCount] ?? selectChain;
        callCount++;
        return chain;
      },
      then: function() {
        const chain = chains[callCount] ?? selectChain;
        callCount++;
        return chain;
      },
    };
  });
  return { workProductsChain, authorizedWorkspacesChain };
}

// Makes the card's PR work-product read fail, keeping every other seeded read.
function failWorkProductReads() {
  const seeded = vi.mocked(mockDb.select).getMockImplementation()!;
  vi.mocked(mockDb.select).mockImplementation(((cols?: unknown) => {
    const query = (seeded as (cols?: unknown) => { from: (table: unknown) => unknown })(cols);
    return {
      ...query,
      from: (table: unknown) =>
        table === issueWorkProductsTable ? { where: () => Promise.reject(new Error("db down")) } : query.from(table),
    };
  }) as never);
}

vi.mock("./github-fetch.js", () => ({
  ghFetch: vi.fn(),
  gitHubApiBase: (hostname: string) =>
    hostname === "github.com" || hostname === "www.github.com"
      ? "https://api.github.com"
      : `https://${hostname}/api/v3`,
}));

vi.mock("./secrets.js", () => ({
  secretService: () => ({
    getByName: vi.fn().mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" }),
    resolveSecretValue: vi.fn().mockResolvedValue("test-token"),
  }),
}));

const mockResolveGitHubToken = vi.hoisted(() => vi.fn());
const mockResolveGitHubTokenCandidatesForRepo = vi.hoisted(() => vi.fn());
vi.mock("./github-credential.js", () => ({
  resolveGitHubToken: mockResolveGitHubToken,
  resolveGitHubTokenCandidatesForRepo: mockResolveGitHubTokenCandidatesForRepo,
}));

const mockReadBuildCommit = vi.hoisted(() => vi.fn());
vi.mock("../build-commit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../build-commit.js")>();
  return { ...actual, readBuildCommit: mockReadBuildCommit };
});

vi.mock("./activity-log.js", async (importOriginal) => ({
  // The SUP-24429 route tests reach other activity-log exports through the
  // issue service; only logActivity is captured.
  ...(await importOriginal<typeof import("./activity-log.js")>()),
  logActivity: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../middleware/logger.js", () => ({
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

const mockResolveLinkedPullRequestsWithState = vi.hoisted(() => vi.fn());
const mockFetchOpenPullRequests = vi.hoisted(() => vi.fn());
vi.mock("./merge-arming.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./merge-arming.js")>();
  return {
    ...actual,
    resolveLinkedPullRequestsWithState: mockResolveLinkedPullRequestsWithState,
    fetchOpenPullRequests: mockFetchOpenPullRequests,
    resolveCardDeliveryBranchOwnership: vi.fn(actual.resolveCardDeliveryBranchOwnership),
  };
});

const mockVerifyBoardLandingProof = vi.hoisted(() => vi.fn());
vi.mock("./board-landing-proof.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./board-landing-proof.js")>();
  mockVerifyBoardLandingProof.mockImplementation(actual.verifyBoardLandingProof);
  return { ...actual, verifyBoardLandingProof: mockVerifyBoardLandingProof };
});

// SUP-24429 test seam: route tests inject a failure into one issue-service
// addComment call. The default delegates to the real implementation.
type AddCommentFn = (...args: unknown[]) => Promise<unknown>;
const passThroughAddComment = (realAddComment: AddCommentFn, ...args: unknown[]) => realAddComment(...args);
const mockIssueServiceAddComment = vi.hoisted(() => vi.fn());
vi.mock("./issues.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./issues.js")>();
  return {
    ...actual,
    issueService: (...serviceArgs: Parameters<typeof actual.issueService>) => {
      const real = actual.issueService(...serviceArgs);
      const realAddComment = real.addComment as unknown as AddCommentFn;
      return {
        ...real,
        addComment: (...args: unknown[]) => mockIssueServiceAddComment(realAddComment, ...args),
      };
    },
  };
});

const mockExecFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { spawnFromExecFile } = await import("../__tests__/helpers/spawn-from-exec-file.js");
  // The SUP-24429 route tests load modules that read other child_process
  // exports (ChildProcess); only execFile and spawn are stubbed.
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
import { resolveGitHubToken } from "./github-credential.js";
import { resolveCardDeliveryBranchOwnership } from "./merge-arming.js";

const ownDeliveryBranch = (branch: string) => ({
  branch, branchIsOwn: true, carrier: false, legitimate: true, ownerIssueId: null, refusalReason: null,
});

const ghFetchMock = vi.mocked(ghFetch);

// The legacy status probe reads the worktree through a snapshot git dir
// (hardened-git-probe.ts `legacyWorktreeIsDirty`, SUP-23163): its identity,
// HEAD and index-listing calls are answered with an empty real directory, so
// the stubbed `status` output decides.
const snapshotProbeGitDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-guard-probe-gitdir-"));
function answerSnapshotStatusCall(args: string[], cb: (err: Error | null, stdout: string) => void): boolean {
  if (args.includes("--show-object-format")) {
    cb(null, `${snapshotProbeGitDir}\n${snapshotProbeGitDir}\n${snapshotProbeGitDir}\nsha1\n`);
    return true;
  }
  if (args.includes("HEAD^{commit}")) {
    cb(null, `${"a".repeat(40)}\n`);
    return true;
  }
  if (args.includes("ls-files")) {
    cb(null, "");
    return true;
  }
  return false;
}

function mockGitProbe(aheadCount: string, attributableCount: string, statusOutput = " M server/src/x.ts") {
  mockExecFile.mockImplementation(
    (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      if (answerSnapshotStatusCall(args, cb)) return;
      if (args.includes("status")) {
        cb(null, statusOutput);
        return;
      }
      cb(null, args.includes("--grep") ? attributableCount : aheadCount);
    },
  );
}

// A legacy probe refuses to run while the server inherits GIT_OBJECT_DIRECTORY
// (SUP-23163), so it reports unverified without spawning git.
async function withInheritedObjectDirectory<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.GIT_OBJECT_DIRECTORY;
  process.env.GIT_OBJECT_DIRECTORY = "/elsewhere/objects";
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.GIT_OBJECT_DIRECTORY;
    else process.env.GIT_OBJECT_DIRECTORY = saved;
  }
}

function mockGitProbeUnavailable() {
  mockExecFile.mockImplementation(
    (_file: string, _args: string[], _opts: unknown, cb: (err: Error) => void) => {
      cb(new Error("git not available"));
    },
  );
}

describe("evaluateDoneTransitionGuard", () => {
  beforeEach(() => {
    ghFetchMock.mockReset();
    mockResolveLinkedPullRequestsWithState.mockReset();
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([]);
    mockFetchOpenPullRequests.mockReset();
    mockFetchOpenPullRequests.mockResolvedValue({ ok: true, status: 200, message: null, items: [] });
    mockResolveGitHubToken.mockReset();
    mockResolveGitHubToken.mockResolvedValue({ token: "test-token", scope: "company", secretName: "GITHUB_TOKEN" });
    mockResolveGitHubTokenCandidatesForRepo.mockReset();
    mockResolveGitHubTokenCandidatesForRepo.mockResolvedValue([
      { token: "test-token", scope: "company", secretName: "GITHUB_TOKEN" },
    ]);
    vi.mocked(logActivity).mockClear();
    mockExecFile.mockReset();
    mockGitProbe("0", "0");
    setupDbMock({});
  });

  describe("override path", () => {
    it("allows transition with upstream-equivalent-fix-no-deliverable-head override and writes audit log", async () => {
      const override: DoneTransitionOverride = {
        disposition: "upstream-equivalent-fix-no-deliverable-head",
        reason: "Fix was applied upstream",
      };
      const result = await evaluateDoneTransitionGuard(mockDb, issue, override);
      expect(result.allowed).toBe(true);
      expect(result.reason).toContain("upstream-equivalent-fix-no-deliverable-head");
    });

    it("allows transition with child-delivery-parent-close override", async () => {
      const override: DoneTransitionOverride = { disposition: "child-delivery-parent-close" };
      const result = await evaluateDoneTransitionGuard(mockDb, issue, override);
      expect(result.allowed).toBe(true);
    });

    it("allows transition with merged-elsewhere override", async () => {
      const override: DoneTransitionOverride = { disposition: "merged-elsewhere" };
      const result = await evaluateDoneTransitionGuard(mockDb, issue, override);
      expect(result.allowed).toBe(true);
    });

    it("allows control-plane-operation-no-deliverable only without a legitimate delivery branch", async () => {
      const override: DoneTransitionOverride = { disposition: "control-plane-operation-no-deliverable" };
      const result = await evaluateDoneTransitionGuard(mockDb, issue, override);
      expect(result.allowed).toBe(true);
      expect(result.reason).toContain("control-plane-operation-no-deliverable");
    });

    it("refuses control-plane-operation-no-deliverable when the issue owns a delivery branch", async () => {
      vi.mocked(resolveCardDeliveryBranchOwnership).mockResolvedValueOnce(ownDeliveryBranch("SUP-12345-work"));
      const override: DoneTransitionOverride = { disposition: "control-plane-operation-no-deliverable" };
      const result = await evaluateDoneTransitionGuard(mockDb, issue, override);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("legitimate delivery branch");
    });

    it("allows control-plane-operation-no-deliverable for an issue-owned workspace with no delivery branch", async () => {
      vi.mocked(resolveCardDeliveryBranchOwnership).mockResolvedValueOnce({
        branch: null,
        branchIsOwn: true,
        carrier: false,
        legitimate: true,
        ownerIssueId: null,
        refusalReason: null,
      });
      const override: DoneTransitionOverride = { disposition: "control-plane-operation-no-deliverable" };
      const result = await evaluateDoneTransitionGuard(mockDb, issue, override);
      expect(result.allowed).toBe(true);
      expect(result.reason).toContain("control-plane-operation-no-deliverable");
    });

    it("allows transition with decision-only-no-repository-deliverable override", async () => {
      const override: DoneTransitionOverride = {
        disposition: "decision-only-no-repository-deliverable",
        reason: "The recorded decision has no repository deliverable.",
      };
      const result = await evaluateDoneTransitionGuard(mockDb, issue, override);
      expect(result.allowed).toBe(true);
    });

    it("does not treat unknown disposition as override", async () => {
      const override: DoneTransitionOverride = { disposition: "some-unknown-disposition" };
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ ahead_by: 1 }), { status: 200 }));
      const result = await evaluateDoneTransitionGuard(mockDb, issue, override);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("deliver.sh");
    });
  });

  describe("refusal text does not advertise the unreachable override (SUP-14914)", () => {
    // SUP-14878 moved the no-deliverable-head override to consume AFTER the
    // mechanism C / A / D refusals, so a disposition can no longer reach — and
    // waive — any of those three gates. Their refusal reasons must stop
    // advertising the override (unreachable by construction) and instead name
    // the action that actually clears each gate. Each test below fails against
    // the pre-SUP-14914 text, which ended with the dead override clause.

    it("mechanism C: the ladder refusal stops advertising doneTransitionOverride and names the real remedy", async () => {
      const stageId = "c-stage-00000000000000000001";
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: { stages: [{ id: stageId, type: "review" }] },
          executionState: {},
        },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Review ladder unsatisfied");
      expect(result.reason).not.toContain("doneTransitionOverride");
      // SUP-14912 (#505) landed first and rewrote this same message. Its wording
      // supersedes the one SUP-14914 proposed and already satisfies this card's
      // requirement: it drops the override advertisement and, going further,
      // states outright that an override does not clear a ladder refusal.
      expect(result.reason).toContain("Record the stage's approval (or skip it) before marking the issue done.");
      expect(result.reason).toContain(
        "A no-deliverable-head override does not clear a review-ladder refusal.",
      );
    });

    it("mechanism A: the ungated-decomposed-parent refusal stops advertising doneTransitionOverride and names the real remedy", async () => {
      const f = mechanismACorpus.find((x) => x.identifier === "SUP-14306");
      expect(f).toBeDefined();
      setupDbMock({ issues: f!.children });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, identifier: f!.identifier, executionPolicy: f!.executionPolicy, executionState: f!.executionState },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Mechanism A");
      expect(result.reason).not.toContain("doneTransitionOverride");
      expect(result.reason).toContain("Attach an execution policy with a review ladder to this issue.");
    });

    it("mechanism D: the close-ladder-shape refusal stops advertising doneTransitionOverride and names the real remedy", async () => {
      // Stage ids must be UUIDs: `parseIssueExecutionState` validates the
      // state schema, so a malformed id silently drops the whole state and the
      // ladder would read as unsatisfied (mechanism C) instead of shape-incomplete.
      const supportQaeId = "aaaaaaa1-0000-4000-8000-000000000001";
      const parentStageId = "30000000-0000-4000-8000-000000000003";
      const child1StageId = "40000000-0000-4000-8000-000000000001";
      const child2StageId = "50000000-0000-4000-8000-000000000002";
      const ladderedState = (stageId: string) => ({
        status: "completed",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: null,
        completedStageIds: [stageId],
        skippedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      });
      setupDbMock({
        issues: [
          { identifier: "SUP-9001", executionPolicy: { stages: [{ id: child1StageId, type: "review" }] }, executionState: ladderedState(child1StageId) },
          { identifier: "SUP-9002", executionPolicy: { stages: [{ id: child2StageId, type: "review" }] }, executionState: ladderedState(child2StageId) },
        ],
        agents: [{ id: supportQaeId, name: "support-QAE", role: "support" }],
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          parentId: null,
          executionPolicy: {
            stages: [
              { id: parentStageId, type: "review", participants: [{ type: "agent", agentId: supportQaeId }] },
            ],
          },
          executionState: ladderedState(parentStageId),
        },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Mechanism D");
      expect(result.reason).toContain("review:coder-LE");
      expect(result.reason).toContain("approval:exec-CTO");
      expect(result.reason).not.toContain("doneTransitionOverride");
      expect(result.reason).toContain("Add the missing review/approval stages to this issue's execution policy.");
    });
  });

  describe("review ladder refusal (SUP-14446 mechanism C)", () => {
    const stageA = "11111111-1111-4111-8111-111111111111";
    const stageB = "22222222-2222-4222-8222-222222222222";
    const stageC = "33333333-3333-4333-8333-333333333333";
    const agentId = "44444444-4444-4444-8444-444444444444";
    const ladderPolicy = {
      stages: [
        { id: stageA, type: "review" },
        { id: stageB, type: "review" },
        { id: stageC, type: "approval" },
      ],
    };

    // Schema-valid state (uuid stage ids / principal) for the satisfied-paths tests.
    const validExecutionState = (overrides: Record<string, unknown> = {}) => ({
      status: "pending",
      currentStageId: stageC,
      currentStageIndex: 2,
      currentStageType: "approval",
      currentParticipant: { type: "agent", agentId },
      returnAssignee: null,
      reviewRequest: null,
      completedStageIds: [stageA, stageB],
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      ...overrides,
    });

    it("refuses done for the literal SUP-13253 shape: 3-stage ladder with executionState {} (AC1)", async () => {
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: ladderPolicy, executionState: {} },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("stage 1 of 3");
      expect(result.reason).toContain(stageA);
      expect(result.reason).toContain("neither completedStageIds nor skippedStageIds");
      // Fail closed BEFORE any external probe: no GitHub call, no PR resolution.
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_refused",
          details: expect.objectContaining({
            reason: `review_ladder_unsatisfied:${stageA}`,
            stageIndex: 0,
            stageType: "review",
            unsatisfiedStageIds: [stageA, stageB, stageC],
            completedStageIds: [],
            skippedStageIds: [],
          }),
        }),
      );
    });

    it("keeps refusal identity stable and records the calling reaper as provenance", async () => {
      const result = await evaluateDoneTransitionGuardForBackstopClose({
        db: mockDb,
        issue: { ...issue, executionPolicy: ladderPolicy, executionState: {} },
        actorId: "system:execution-control-reconciliation",
        closeComment: null,
      });

      expect(result.allowed).toBe(false);
      expect(logActivity).toHaveBeenCalledWith(
        mockDb,
        expect.objectContaining({
          action: "issue.done_transition_ladder_refused",
          actorType: "system",
          actorId: "done-transition-guard",
          runId: null,
          details: expect.objectContaining({
            callingActor: "system:execution-control-reconciliation",
          }),
        }),
      );
    });

    it("refuses done for the literal SUP-8098 shape: parked pending on stage 1 with zero decisions (AC2)", async () => {
      // The state as it landed on SUP-8098: pending at stage index 0, no
      // completedStageIds. It does not round-trip the state schema (the
      // persisted row predates returnAssignee), so it parses to the empty case —
      // which is exactly why the ladder had to be checked on the close path.
      const sup8098State = {
        status: "pending",
        currentStageIndex: 0,
        currentStageType: "review",
        currentStageId: "62250a6c-b08f-47da-8222-bafbb9f4f5c8",
        currentParticipant: { type: "agent", agentId: "<support-QAE>" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      };
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: {
            stages: [
              { id: "62250a6c-b08f-47da-8222-bafbb9f4f5c8", type: "review" },
              { id: stageC, type: "approval" },
            ],
          },
          executionState: sup8098State,
        },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("stage 1 of 2");
      expect(result.reason).toContain("62250a6c-b08f-47da-8222-bafbb9f4f5c8");
    });

    it("allows done when every stage id is in completedStageIds or skippedStageIds (AC3)", async () => {
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: ladderPolicy,
          executionState: validExecutionState({
            status: "completed",
            completedStageIds: [stageA, stageC],
            skippedStageIds: [stageB],
          }),
        },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_refused" }),
      );
    });

    it("allows done when every stage id is in completedStageIds (no skipped stages)", async () => {
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: ladderPolicy,
          executionState: validExecutionState({
            status: "completed",
            completedStageIds: [stageA, stageB, stageC],
          }),
        },
        null,
      );
      expect(result.allowed).toBe(true);
    });

    it("does not change behaviour for an issue with no executionPolicy (AC4)", async () => {
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: null, executionState: null },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_refused" }),
      );
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_override" }),
      );
    });

    it("refuses the override against an unsatisfied review ladder: the disposition cannot waive mechanism C (AC5 / SUP-14878)", async () => {
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: ladderPolicy, executionState: {} },
        { disposition: "merged-elsewhere", reason: "PR merged on main by ops" },
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Review ladder unsatisfied");
      expect(result.reason).toContain("stage 1 of 3");
      // Fail closed BEFORE any external probe: no GitHub call, no PR resolution.
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
      // The refusal is mechanism C's — not an override.
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_refused",
          details: expect.objectContaining({
            reason: `review_ladder_unsatisfied:${stageA}`,
            unsatisfiedStageIds: [stageA, stageB, stageC],
          }),
        }),
      );
      // The head-check waiver receipt must NOT be written — the disposition
      // never reached the head zone (SUP-13724 §1).
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_override" }),
      );
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_override" }),
      );
    });

    it("does not deadlock the in-flight final-stage approval: decisionCarried=true satisfies the pending current stage", async () => {
      // The review approval IS what records the last stage's decision; the guard
      // runs before that write lands, so state.currentStageId (stageC) must be
      // treated as satisfied or the approval circuit deadlocks.
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: ladderPolicy,
          executionState: validExecutionState({
            status: "pending",
            currentStageId: stageC,
            currentStageIndex: 2,
            completedStageIds: [stageA, stageB],
          }),
        },
        null,
        true,
      );
      expect(result.allowed).toBe(true);
    });

    it("refuses a plain close while the final stage is still pending (same state, no decision carried)", async () => {
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: ladderPolicy,
          executionState: validExecutionState({
            status: "pending",
            currentStageId: stageC,
            currentStageIndex: 2,
            completedStageIds: [stageA, stageB],
          }),
        },
        null,
        false,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("stage 3 of 3");
      expect(result.reason).toContain(stageC);
    });

    it("names the first unsatisfied stage when an earlier stage is missing its decision", async () => {
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: ladderPolicy,
          executionState: validExecutionState({
            currentStageId: stageC,
            currentStageIndex: 2,
            completedStageIds: [stageA],
          }),
        },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("stage 2 of 3");
      expect(result.reason).toContain(stageB);
    });

    it("refuses the ladder before the open-linked-PR block, so the ladder reason wins", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: "open", lastErrorCode: null },
      ]);
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: ladderPolicy, executionState: {} },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Review ladder unsatisfied");
      expect(result.reason).not.toContain("open linked PR");
    });
  });

  describe("review ladder recovered from issue_execution_decisions (SUP-14912)", () => {
    const stageA = "aaaaaaaa-0000-4000-8000-0000000000aa";
    const stageB = "bbbbbbbb-0000-4000-8000-0000000000bb";

    const decisionRow = (stageId: string, outcome: string, createdAt?: Date, suffix = "") => ({
      id: suffix ? `dec-${stageId}-${suffix}` : `dec-${stageId}`,
      companyId: "company-1",
      issueId: "issue-1",
      stageId,
      stageType: "review",
      outcome,
      body: null,
      createdByRunId: null,
      createdAt: createdAt ?? new Date(),
      updatedAt: createdAt ?? new Date(),
    });

    it("satisfies a nulled-projection stage backed by an approved decision (AC2 / main regression)", async () => {
      setupDbMock({ issueExecutionDecisions: [decisionRow(stageA, "approved")] });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: { stages: [{ id: stageA, type: "review" }] },
          executionState: null,
        },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(result.ladderUnsatisfied).toBeUndefined();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_recovered_from_decisions",
          details: expect.objectContaining({
            reason: "review_ladder_recovered_from_decisions",
          }),
        }),
      );
    });

    it("does NOT satisfy a stage whose only recorded decision is changes_requested (AC3 — no bypass)", async () => {
      // The stage's latest (and only) decision is changes_requested, so it is
      // not in the recovered set: the stage stays unsatisfied and the close
      // fails closed.
      setupDbMock({ issueExecutionDecisions: [decisionRow(stageA, "changes_requested")] });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: { stages: [{ id: stageA, type: "review" }] },
          executionState: null,
        },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.ladderUnsatisfied).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_recovered_from_decisions",
        }),
      );
    });

    it("does NOT satisfy a stage whose LATEST decision is changes_requested, even though an earlier approved row survives (finding ladder-recovery-matches-any-approved-row-not-latest-decision)", async () => {
      // Repro of the finding: approve stage A (card closes), reopen, re-pend,
      // reviewer requests changes. The earlier approved row still exists, but
      // the LATER changes_requested row supersedes it. Recovering from "any
      // approved row" would resurrect the stage and let the card close despite
      // the open changes_requested — a bypass. Keying on the latest decision
      // keeps the stage unsatisfied.
      const approvedAt = new Date("2026-09-03T19:00:40.775Z");
      const changesRequestedAt = new Date("2026-09-03T19:56:23.986Z");
      setupDbMock({
        issueExecutionDecisions: [
          decisionRow(stageA, "approved", approvedAt, "approved"),
          decisionRow(stageA, "changes_requested", changesRequestedAt, "changes_requested"),
        ],
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: { stages: [{ id: stageA, type: "review" }] },
          executionState: null,
        },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.ladderUnsatisfied).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_recovered_from_decisions",
        }),
      );
    });

    it("satisfies a stage when the LATEST decision is approved after an earlier changes_requested", async () => {
      // Inverse of the above: the reviewer first requested changes, then the
      // implementer re-delivered and the stage was re-approved. The latest
      // decision is approved, so the stage recovers even from a nulled
      // projection.
      const changesRequestedAt = new Date("2026-09-03T19:00:40.775Z");
      const approvedAt = new Date("2026-09-03T19:56:23.986Z");
      setupDbMock({
        issueExecutionDecisions: [
          decisionRow(stageA, "changes_requested", changesRequestedAt, "changes_requested"),
          decisionRow(stageA, "approved", approvedAt, "approved"),
        ],
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: { stages: [{ id: stageA, type: "review" }] },
          executionState: null,
        },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(result.ladderUnsatisfied).toBeUndefined();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_recovered_from_decisions",
        }),
      );
    });

    it("still fails closed when the nulled-projection stage has no decision row at all (AC3)", async () => {
      setupDbMock({ issueExecutionDecisions: [] });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: { stages: [{ id: stageA, type: "review" }] },
          executionState: null,
        },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.ladderUnsatisfied).toBe(true);
    });

    it("recovers only the decided stage, leaving an undecided later stage unsatisfied (AC1 — no blanket satisfy)", async () => {
      // Two-stage ladder, projection nulled; only stage A has an approved
      // decision. Stage B has no decision, so the ladder is still unsatisfied.
      setupDbMock({ issueExecutionDecisions: [decisionRow(stageA, "approved")] });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: {
            stages: [
              { id: stageA, type: "review" },
              { id: stageB, type: "review" },
            ],
          },
          executionState: null,
        },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.ladderUnsatisfied).toBe(true);
      expect(result.reason).toContain("stage 2 of 2");
      expect(result.reason).toContain(stageB);
    });

    it("no longer advertises doneTransitionOverride for a ladder refusal (AC4)", async () => {
      setupDbMock({ issueExecutionDecisions: [] });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          executionPolicy: { stages: [{ id: stageA, type: "review" }] },
          executionState: null,
        },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Review ladder unsatisfied");
      expect(result.reason).toContain("neither completedStageIds nor skippedStageIds");
      expect(result.reason).not.toContain("doneTransitionOverride");
      expect(result.ladderUnsatisfied).toBe(true);
    });
  });

  describe("ADR-072 close-ladder shape (SUP-14579 mechanism D)", () => {
    const supportQaeId = "aaaaaaa1-0000-4000-8000-000000000001";
    const coderLeId = "bbbbbbb2-0000-4000-8000-000000000002";
    const execCtoId = "ccccccc3-0000-4000-8000-000000000003";
    const stage1 = "10000000-0000-4000-8000-000000000001";
    const stage2 = "20000000-0000-4000-8000-000000000002";
    const stage3 = "30000000-0000-4000-8000-000000000003";

    const agents = [
      { id: supportQaeId, name: "support-QAE", role: "support" },
      { id: coderLeId, name: "coder-LE", role: "engineer" },
      { id: execCtoId, name: "exec-CTO", role: "executive" },
    ];

    // The literal SUP-14306 shape: a single review stage (support-QAE only).
    const singleStageLadder = {
      stages: [
        { id: stage1, type: "review", participants: [{ type: "agent", agentId: supportQaeId }] },
      ],
    };

    // The full ADR-072 close-ladder shape.
    const fullLadder = {
      stages: [
        { id: stage1, type: "review", participants: [{ type: "agent", agentId: supportQaeId }] },
        { id: stage2, type: "review", participants: [{ type: "agent", agentId: coderLeId }] },
        { id: stage3, type: "approval", participants: [{ type: "agent", agentId: execCtoId }] },
      ],
    };

    /** A completed execution state over the given stage ids (ladder satisfied). */
    const satisfiedState = (stageIds: string[]) => ({
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      completedStageIds: stageIds,
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });

    /** One laddered child: a satisfied single-stage ladder under `identifier`. */
    const ladderedChild = (identifier: string, childStageId: string) => ({
      identifier,
      executionPolicy: { stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    const twoLadderedChildren = [
      ladderedChild("SUP-9001", "40000000-0000-4000-8000-000000000001"),
      ladderedChild("SUP-9002", "50000000-0000-4000-8000-000000000002"),
    ];

    it("refuses done for the literal SUP-14306 shape: 1-stage ladder over 2+ laddered children (AC1)", async () => {
      setupDbMock({ issues: twoLadderedChildren, agents });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("Mechanism D");
      expect(result.reason).toContain("ADR-072 close-ladder shape");
      // Fail closed before any external probe: no GitHub call, no PR resolution.
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_shape_refused",
          details: expect.objectContaining({
            reason: "adr072_close_ladder_shape_incomplete",
            missingStageLabels: ["review:coder-LE", "approval:exec-CTO"],
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-9001", "SUP-9002"],
          }),
        }),
      );
    });

    it("names the specific missing stages in the refusal reason (AC2)", async () => {
      setupDbMock({ issues: twoLadderedChildren, agents });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("review:coder-LE");
      expect(result.reason).toContain("approval:exec-CTO");
      // The stage that IS present is not named as missing.
      expect(result.reason).not.toContain("review:support-QAE");
    });

    it("allows done when the full 3-stage close ladder is present over 2+ laddered children (AC3)", async () => {
      setupDbMock({ issues: twoLadderedChildren, agents });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: fullLadder, executionState: satisfiedState([stage1, stage2, stage3]) },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("refuses done for a nested (non-top-level) decomposed parent over 2+ laddered children (SUP-14640)", async () => {
      // The shape check no longer stops at the tree root: a parent that has its
      // own parent (parentId !== null) yet closes 2+ laddered children over an
      // incomplete close ladder is refused exactly as a top-level one is. Under
      // the pre-SUP-14640 `parentId === null` depth gate this card was exempt,
      // so this test fails against current main.
      setupDbMock({ issues: twoLadderedChildren, agents });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: "99999999-9999-4999-8999-999999999999", executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("Mechanism D");
      expect(result.reason).toContain("ADR-072 close-ladder shape");
      expect(result.reason).toContain("review:coder-LE");
      expect(result.reason).toContain("approval:exec-CTO");
      expect(result.reason).not.toContain("review:support-QAE");
      // Fail closed before any external probe: no GitHub call, no PR resolution.
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_shape_refused",
          details: expect.objectContaining({
            reason: "adr072_close_ladder_shape_incomplete",
            missingStageLabels: ["review:coder-LE", "approval:exec-CTO"],
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-9001", "SUP-9002"],
          }),
        }),
      );
    });

    it("allows done when a nested decomposed parent carries the full 3-stage close ladder (SUP-14640)", async () => {
      // Removing the depth gate must not over-refuse: a nested parent whose
      // ladder carries the full ADR-072 close-ladder shape still closes.
      setupDbMock({ issues: twoLadderedChildren, agents });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: "99999999-9999-4999-8999-999999999999", executionPolicy: fullLadder, executionState: satisfiedState([stage1, stage2, stage3]) },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("exempts a parent with fewer than two laddered children from the shape check (AC4b)", async () => {
      setupDbMock({ issues: [twoLadderedChildren[0]] });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("does not fire the shape check for a ladder-less parent (AC4c)", async () => {
      setupDbMock({ issues: twoLadderedChildren });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("keeps mechanism A refusing a null-policy parent over 2+ laddered children (AC5 regression)", async () => {
      setupDbMock({ issues: twoLadderedChildren });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Mechanism A");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_null_policy_refused",
          details: expect.objectContaining({ ladderedChildCount: 2 }),
        }),
      );
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("refuses the override against a shape-incomplete close ladder: the disposition cannot waive mechanism D (AC6 / SUP-14878)", async () => {
      setupDbMock({ issues: twoLadderedChildren, agents });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        { disposition: "merged-elsewhere", reason: "closed out by ops" },
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Mechanism D");
      expect(result.reason).toContain("review:coder-LE");
      expect(result.reason).toContain("approval:exec-CTO");
      // Fail closed before any external probe: no GitHub call, no PR resolution.
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_shape_refused",
          details: expect.objectContaining({
            missingStageLabels: ["review:coder-LE", "approval:exec-CTO"],
            ladderedChildCount: 2,
          }),
        }),
      );
      // The head-check waiver receipt must NOT be written — the disposition
      // never reached the head zone (SUP-13724 §1).
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_override" }),
      );
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_override" }),
      );
    });

    it("does not fire Mechanism D when laddered predecessors are reachable only via blockedBy (SUP-15233 supersedes SUP-15031)", async () => {
      // SUP-15233 supersedes SUP-15031: a `blocks` row is a dependency edge,
      // not a decomposition edge, and a predecessor is not a child at any tree
      // depth. The live shape this originally refused (a parent whose
      // "children" were linked only by `blocks` rows with zero parent_id
      // children — the live SUP-14904 shape) is knowingly excluded: that
      // instance was contained before its blockers cleared (SUP-15032
      // installed the close ladder) and is closed, and the SUP-15031 corpus
      // scan found no other instance (0 of 130 recently completed issues
      // closed with >=2 blockedBy relations). The issue_relations seed below
      // documents the live shape; the guard no longer reads it in the child
      // ladder scan.
      setupDbMock({
        issues: [],
        issueRelations: [
          { id: "rel-1", companyId: "company-1", issueId: "child-1", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-2", companyId: "company-1", issueId: "child-2", relatedIssueId: "issue-1", type: "blocks" },
        ],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(result.reason).not.toContain("Mechanism D");
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
      // The head zone is unreachable with no resolvable repo context, so no
      // branch-compare fetch is issued.
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("does not fire Mechanism D when edge-2 blockers carry a non-null parentId (SUP-15228 sibling shape)", async () => {
      // Reproduces the live SUP-15110 shape: a leaf coding child with two
      // blockedBy predecessors (siblings) that each ran ladders. Before the
      // fix, those siblings were counted as "laddered children" and mechanism D
      // fired with a 409. SUP-15228 excluded siblings carrying a parentId;
      // SUP-15233 supersedes that filter entirely — no blockedBy row
      // contributes to the child count, parented or not, so the sibling shape
      // stays exempt. The issue_relations seed documents the live shape.
      const siblingParentId = "99999999-9999-4999-8999-999999999999";
      setupDbMock({
        issues: [],
        issueRelations: [
          { id: "rel-1", companyId: "company-1", issueId: "sibling-1", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-2", companyId: "company-1", issueId: "sibling-2", relatedIssueId: "issue-1", type: "blocks" },
        ],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: siblingParentId, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(result.reason).not.toContain("Mechanism D");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("counts zero for the SUP-15228 live shape: the parentless blocker is a predecessor, not a child (SUP-15233 supersedes the count-1 resolution)", async () => {
      // Superseded by SUP-15233: this test previously documented the count-1
      // resolution of the SUP-15228 filter — the two parented siblings
      // (SUP-15106 / SUP-15109, parent_id = SUP-15099) excluded from edge 2
      // and the one parentless blocker (SUP-15228) counted. After SUP-15233
      // the blockedBy edge is dropped entirely, so this live shape counts 0:
      // a predecessor is not a child at any tree depth. The outcome (close
      // allowed) is unchanged; the documented count is 0, not 1.
      const siblingParentId = "99999999-9999-4999-8999-999999999999";
      setupDbMock({
        issues: [],
        blockedByIssues: [
          { id: "blocker-1", companyId: "company-1", parentId: null, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
          { id: "blocker-2", companyId: "company-1", parentId: null, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        ],
        issueRelations: [
          { id: "rel-1", companyId: "company-1", issueId: "sibling-1", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-2", companyId: "company-1", issueId: "sibling-2", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-3", companyId: "company-1", issueId: "blocker-3", relatedIssueId: "issue-1", type: "blocks" },
        ],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: siblingParentId, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(result.reason).not.toContain("Mechanism D");
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("closes the SUP-15110 live shape with any number of parentless blockedBy predecessors (>= 2) (SUP-15233 regression)", async () => {
      // Superseded by SUP-15233: this test previously asserted the SUP-15228
      // boundary — two parentless blockedBy predecessors fire mechanism D.
      // A predecessor is not a child at any tree depth: a `blocks` row answers
      // "what had to land first?", not "was the work gated at the children?".
      // Counting predecessors as children is what trapped SUP-15110 at count 1
      // of the >= 2 threshold, so attaching one more parentless blocker (a
      // platform card, an ops card, whatever filed top-level) silently
      // re-fired the identical 409 and re-stranded the card. After SUP-15233
      // any number of parentless blockedBy predecessors contributes 0 to the
      // child count and the leaf closes. The issue_relations seed documents
      // the live shape (2 parentless + 2 parented, all laddered).
      const siblingParentId = "99999999-9999-4999-8999-999999999999";
      setupDbMock({
        issues: [],
        blockedByIssues: [
          { id: "parentless-1", companyId: "company-1", parentId: null, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
          { id: "parentless-2", companyId: "company-1", parentId: null, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
          { id: "sibling-1", companyId: "company-1", parentId: siblingParentId, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
          { id: "sibling-2", companyId: "company-1", parentId: siblingParentId, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        ],
        issueRelations: [
          { id: "rel-1", companyId: "company-1", issueId: "parentless-1", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-2", companyId: "company-1", issueId: "parentless-2", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-3", companyId: "company-1", issueId: "sibling-1", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-4", companyId: "company-1", issueId: "sibling-2", relatedIssueId: "issue-1", type: "blocks" },
        ],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: siblingParentId, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(result.reason).not.toContain("Mechanism D");
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
      expect(ghFetchMock).not.toHaveBeenCalled();
    });
  });

  describe("ungated decomposed parent (SUP-14561 mechanism A)", () => {
    const stageId = "55555555-5555-4555-8555-555555555555";

    const fixtureIssue = (f: (typeof mechanismACorpus)[number]) => ({
      ...issue,
      identifier: f.identifier,
      executionPolicy: f.executionPolicy,
      executionState: f.executionState,
    });

    const childState = (completed: string[] = [], skipped: string[] = []) => ({
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      completedStageIds: completed,
      skippedStageIds: skipped,
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });

    it("refuses the literal SUP-14306 shape and names the mechanism (AC1)", async () => {
      const f = mechanismACorpus.find((x) => x.identifier === "SUP-14306");
      expect(f).toBeDefined();
      setupDbMock({ issues: f!.children });
      const result = await evaluateDoneTransitionGuard(mockDb, fixtureIssue(f!), null);
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("Mechanism A");
      expect(result.reason).not.toContain("Review ladder unsatisfied");
      // Fail closed BEFORE any external probe: no GitHub call, no PR resolution.
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_null_policy_refused",
          details: expect.objectContaining({
            reason: "ungated_decomposed_parent",
            ladderedChildCount: 5,
          }),
        }),
      );
    });

    it("allows the literal SUP-13791 shape: null policy over one null-policy child (AC2)", async () => {
      const f = mechanismACorpus.find((x) => x.identifier === "SUP-13791");
      expect(f).toBeDefined();
      setupDbMock({ issues: f!.children });
      const result = await evaluateDoneTransitionGuard(mockDb, fixtureIssue(f!), null);
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );
    });

    it("refuses all 4 historical leak shapes and allows all 11 legitimate ladder-less closes (AC3)", async () => {
      const expectedCounts: Record<string, number> = {
        "SUP-13777": 3,
        "SUP-14023": 3,
        "SUP-14306": 5,
        "SUP-14309": 6,
      };
      const refused = mechanismACorpus.filter((f) => f.expected === "refused");
      const allowed = mechanismACorpus.filter((f) => f.expected === "allowed");
      expect(refused.map((f) => f.identifier).sort()).toEqual(Object.keys(expectedCounts).sort());
      expect(allowed).toHaveLength(11);

      for (const f of refused) {
        vi.mocked(logActivity).mockClear();
        setupDbMock({ issues: f.children });
        const result = await evaluateDoneTransitionGuard(mockDb, fixtureIssue(f), null);
        expect(result.allowed, `${f.identifier} should refuse`).toBe(false);
        expect(result.reason, `${f.identifier} should name the mechanism`).toContain("Mechanism A");
        expect(logActivity).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            action: "issue.done_transition_null_policy_refused",
            details: expect.objectContaining({
              ladderedChildCount: expectedCounts[f.identifier],
            }),
          }),
        );
      }
      for (const f of allowed) {
        vi.mocked(logActivity).mockClear();
        setupDbMock({ issues: f.children });
        const result = await evaluateDoneTransitionGuard(mockDb, fixtureIssue(f), null);
        expect(result.allowed, `${f.identifier} should allow`).toBe(true);
        expect(logActivity).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
        );
      }
    });

    it("writes an audit row distinct from mechanism C's action names (AC4)", async () => {
      const f = mechanismACorpus.find((x) => x.identifier === "SUP-14309");
      expect(f).toBeDefined();
      setupDbMock({ issues: f!.children });
      await evaluateDoneTransitionGuard(mockDb, fixtureIssue(f!), null);
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_refused" }),
      );
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_override" }),
      );
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_override" }),
      );
    });

    it("refuses the override on a null-policy parent over laddered children: the disposition cannot waive mechanism A (AC5 / SUP-14878)", async () => {
      const f = mechanismACorpus.find((x) => x.identifier === "SUP-14023");
      expect(f).toBeDefined();
      setupDbMock({ issues: f!.children });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        fixtureIssue(f!),
        { disposition: "child-delivery-parent-close", reason: "my children delivered this" },
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Mechanism A");
      // Fail closed BEFORE any external probe: no GitHub call, no PR resolution.
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_null_policy_refused",
          details: expect.objectContaining({
            reason: "ungated_decomposed_parent",
            ladderedChildCount: 3,
          }),
        }),
      );
      // The head-check waiver receipt must NOT be written — the disposition
      // never reached the head zone (SUP-13724 §1).
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_override" }),
      );
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_override" }),
      );
    });

    it("refuses the child-delivery-parent-close override on a null-policy parent over 5 laddered children — the SUP-14668 shape (AC2 / SUP-14878)", async () => {
      // SUP-14306 is the corpus entry whose parent closed exactly like SUP-14668:
      // executionPolicy null, five children each running their own ladder. The
      // disposition that SUP-14668 attached is precisely mechanism A's predicate.
      const f = mechanismACorpus.find((x) => x.identifier === "SUP-14306");
      expect(f).toBeDefined();
      expect(f!.executionPolicy).toBeNull();
      setupDbMock({ issues: f!.children });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        fixtureIssue(f!),
        { disposition: "child-delivery-parent-close", reason: "child-delivery-parent-close" },
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Mechanism A");
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_null_policy_refused",
          details: expect.objectContaining({
            reason: "ungated_decomposed_parent",
            ladderedChildCount: 5,
          }),
        }),
      );
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_override" }),
      );
    });

    it("does not fire when the parent carries its own ladder (mechanism C governs)", async () => {
      const f = mechanismACorpus.find((x) => x.identifier === "SUP-14306");
      expect(f).toBeDefined();
      setupDbMock({ issues: f!.children });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: { stages: [{ id: stageId, type: "review" }] }, executionState: {} },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Review ladder unsatisfied");
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );
    });

    it("keeps a null-policy parent legal with exactly one laddered child (count boundary)", async () => {
      setupDbMock({
        issues: [
          { identifier: "SUP-1", executionPolicy: { mode: "normal", stages: [{ id: stageId, type: "review" }] }, executionState: childState([stageId]) },
          { identifier: "SUP-2", executionPolicy: null, executionState: null },
        ],
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: null, executionState: null },
        null,
      );
      expect(result.allowed).toBe(true);
    });

    it("does not count children whose policy never fired a stage (no completed/skipped ids)", async () => {
      setupDbMock({
        issues: [
          { identifier: "SUP-9A", executionPolicy: { mode: "normal", stages: [{ id: stageId, type: "review" }] }, executionState: childState() },
          { identifier: "SUP-9B", executionPolicy: { mode: "normal", stages: [{ id: stageId, type: "review" }] }, executionState: childState() },
        ],
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: null, executionState: null },
        null,
      );
      expect(result.allowed).toBe(true);
    });

    it("fails closed when the child read throws (same store as the transition write)", async () => {
      const f = mechanismACorpus.find((x) => x.identifier === "SUP-14306");
      expect(f).toBeDefined();
      (mockDb.select as any).mockImplementation(() => ({
        from: () => ({
          where: () => {
            throw new Error("postgres down");
          },
        }),
      }));
      await expect(evaluateDoneTransitionGuard(mockDb, fixtureIssue(f!), null)).rejects.toThrow("postgres down");
    });

    // A laddered child row for the issues-table seed (the parent_id edge, the
    // sole child linkage after SUP-15233).
    const blockedByLadderedChild = (id: string, identifier: string) => ({
      id,
      identifier,
      executionPolicy: { mode: "normal", stages: [{ id: stageId, type: "review" }] },
      executionState: childState([stageId]),
    });

    it("does not refuse when laddered predecessors are reachable only via blockedBy relations (SUP-15233 supersedes SUP-15031)", async () => {
      // Knowingly excluded per SUP-15233 AC3: a `blocks` row is a dependency
      // edge, not a decomposition edge, and a predecessor is not a child at any
      // tree depth. The live shape this originally refused — a ladder-less
      // parent whose "children" were linked only by `blocks` rows with zero
      // parent_id children (the live SUP-14904 shape) — is no longer caught.
      // That instance was contained before its blockers cleared (SUP-15032
      // installed the close ladder) and is closed; the SUP-15031 corpus scan
      // found no other instance (0 of 130 recently completed issues closed
      // with >=2 blockedBy relations), and parent_id is the dominant
      // decomposition edge. The issue_relations seed documents the live shape;
      // the guard no longer reads it in the child ladder scan.
      setupDbMock({
        issues: [],
        issueRelations: [
          { id: "rel-1", companyId: "company-1", issueId: "child-1", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-2", companyId: "company-1", issueId: "child-2", relatedIssueId: "issue-1", type: "blocks" },
        ],
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: null, executionState: null },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );
    });

    it("does not fire Mechanism A when edge-2 blockers carry a non-null parentId (SUP-15228 sibling shape, ladder-less variant)", async () => {
      // Ladder-less variant of the SUP-15110 shape: the issue under evaluation
      // has no execution policy, and its two blockedBy predecessors are siblings
      // (they carry a non-null parentId). SUP-15228 excluded them from edge 2;
      // SUP-15233 supersedes that filter entirely — no blockedBy row
      // contributes to the child count, so mechanism A does not fire. The
      // issue_relations seed documents the live shape.
      const siblingParentId = "99999999-9999-4999-8999-999999999999";
      setupDbMock({
        issues: [],
        issueRelations: [
          { id: "rel-1", companyId: "company-1", issueId: "sibling-1", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-2", companyId: "company-1", issueId: "sibling-2", relatedIssueId: "issue-1", type: "blocks" },
        ],
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: siblingParentId, executionPolicy: null, executionState: null },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );
    });

    it("closes the SUP-15110 live shape under mechanism A with any number of parentless blockedBy predecessors (>= 2) (SUP-15233 regression)", async () => {
      // Mechanism A consumes the same corrected count as mechanism D
      // (countLadderedChildren is the shared helper). Ladder-less variant of
      // the SUP-15110 trap: two parentless blockedBy predecessors that each
      // ran ladders must NOT fire mechanism A, because a predecessor is not a
      // child at any tree depth. The issue_relations seed documents the live
      // shape; the guard no longer reads it in the child ladder scan.
      setupDbMock({
        issues: [],
        blockedByIssues: [
          { id: "parentless-1", companyId: "company-1", parentId: null, executionPolicy: { mode: "normal", stages: [{ id: stageId, type: "review" }] }, executionState: childState([stageId]) },
          { id: "parentless-2", companyId: "company-1", parentId: null, executionPolicy: { mode: "normal", stages: [{ id: stageId, type: "review" }] }, executionState: childState([stageId]) },
        ],
        issueRelations: [
          { id: "rel-1", companyId: "company-1", issueId: "parentless-1", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-2", companyId: "company-1", issueId: "parentless-2", relatedIssueId: "issue-1", type: "blocks" },
        ],
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: null, executionState: null },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );
    });

    it("counts a child linked by both parent_id and blockedBy once (SUP-15233: parent_id is the sole linkage edge)", async () => {
      // Superseded by SUP-15233: this test previously proved the two-edge
      // de-dup (childA reachable via both edges, childB only via blockedBy,
      // union counted as 2). With the blockedBy edge dropped, childA is
      // reached once via parent_id and childB — reachable only through a
      // dependency edge — is not a child at all. Count stays 1, below the
      // >= 2 threshold, so the ladder-less parent closes.
      setupDbMock({
        issues: [blockedByLadderedChild("childA", "SUP-A")],
        issueRelations: [
          { id: "rel-1", companyId: "company-1", issueId: "childA", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-2", companyId: "company-1", issueId: "childB", relatedIssueId: "issue-1", type: "blocks" },
        ],
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: null, executionState: null },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );
    });

    it("does not count blockedBy predecessors that never ran a ladder (SUP-15233: no blockedBy row contributes)", async () => {
      // SUP-15233 supersedes the SUP-15031 "predicate applies to edge 2"
      // assertion: no blockedBy row contributes to the child count at all,
      // laddered or not. The seed documents the live shape; the guard no
      // longer reads it in the child ladder scan.
      setupDbMock({
        issues: [],
        issueRelations: [
          { id: "rel-1", companyId: "company-1", issueId: "child-1", relatedIssueId: "issue-1", type: "blocks" },
          { id: "rel-2", companyId: "company-1", issueId: "child-2", relatedIssueId: "issue-1", type: "blocks" },
        ],
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: null, executionState: null },
        null,
      );
      expect(result.allowed).toBe(true);
    });
  });

  describe("platform-generated review children are not decomposition children (SUP-15451)", () => {
    const supportQaeId = "aaaaaaa1-0000-4000-8000-000000000001";
    const coderLeId = "bbbbbbb2-0000-4000-8000-000000000002";
    const execCtoId = "ccccccc3-0000-4000-8000-000000000003";
    const stage1 = "10000000-0000-4000-8000-000000000001";

    const agents = [
      { id: supportQaeId, name: "support-QAE", role: "support" },
      { id: coderLeId, name: "coder-LE", role: "engineer" },
      { id: execCtoId, name: "exec-CTO", role: "executive" },
    ];

    const singleStageLadder = {
      stages: [
        { id: stage1, type: "review", participants: [{ type: "agent", agentId: supportQaeId }] },
      ],
    };

    const satisfiedState = (stageIds: string[]) => ({
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      completedStageIds: stageIds,
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });

    // A decomposition child: a satisfied single-stage ladder under `identifier`.
    // origin_kind `manual` or `plugin:*` are the only kinds that count.
    const ladderedChild = (identifier: string, childStageId: string, originKind: string = "manual") => ({
      identifier,
      originKind,
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    // The phantom: a platform-generated card parented to the same card, laddered,
    // but origin_kind issue_productivity_review — not a decomposition child.
    const phantomProductivityChild = (identifier: string, childStageId: string) => ({
      identifier,
      originKind: "issue_productivity_review",
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    it("excludes a platform-generated review child from the count: 1 manual + 1 productivity review yields count == 1, refused by neither mechanism A nor D (AC2)", async () => {
      // Mechanism A (null policy): the single genuine manual child is the only
      // decomposition child; the phantom productivity-review card does not push
      // the count to >= 2, so the parent closes ungated-legal.
      setupDbMock({
        issues: [
          ladderedChild("SUP-9101", "40000000-0000-4000-8000-000000000001"),
          phantomProductivityChild("SUP-9102", "50000000-0000-4000-8000-000000000002"),
        ],
      });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );

      // Mechanism D (satisfied but shape-incomplete single-stage ladder): the
      // exact live shape SUP-15139/15140/15157 — one genuine manual child plus
      // one phantom. Count stays 1, below the >= 2 arm threshold, so the shape
      // check is not armed and the parent closes.
      vi.mocked(logActivity).mockClear();
      setupDbMock({
        issues: [
          ladderedChild("SUP-9101", "40000000-0000-4000-8000-000000000001"),
          phantomProductivityChild("SUP-9102", "50000000-0000-4000-8000-000000000002"),
        ],
        agents,
      });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        null,
      );
      expect(d.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("still counts two genuine manual children as 2: mechanism A and mechanism D both keep refusing (AC3)", async () => {
      // Mechanism A: two manual decomposition children -> count 2 -> refused.
      setupDbMock({
        issues: [
          ladderedChild("SUP-9201", "40000000-0000-4000-8000-000000000001", "manual"),
          ladderedChild("SUP-9202", "50000000-0000-4000-8000-000000000002", "manual"),
        ],
      });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(false);
      expect(a.reason).toContain("Mechanism A");
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_null_policy_refused",
          details: expect.objectContaining({
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-9201", "SUP-9202"],
          }),
        }),
      );

      // Mechanism D: two manual children over a shape-incomplete single-stage
      // ladder -> count 2 -> refused, and the audit lists only the two counted
      // decomposition children (AC5).
      vi.mocked(logActivity).mockClear();
      setupDbMock({
        issues: [
          ladderedChild("SUP-9201", "40000000-0000-4000-8000-000000000001", "manual"),
          ladderedChild("SUP-9202", "50000000-0000-4000-8000-000000000002", "manual"),
        ],
        agents,
      });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: singleStageLadder, executionState: satisfiedState([stage1]) },
        null,
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("Mechanism D");
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_shape_refused",
          details: expect.objectContaining({
            reason: "adr072_close_ladder_shape_incomplete",
            missingStageLabels: ["review:coder-LE", "approval:exec-CTO"],
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-9201", "SUP-9202"],
          }),
        }),
      );
    });

    it("treats a plugin:* origin kind as a decomposition child (counts toward the threshold)", async () => {
      // The two allowed origin kinds are `manual` and `plugin:*`. A plugin-filed
      // laddered child counts the same as a manual one: two of them reach >= 2
      // and mechanism A fires.
      setupDbMock({
        issues: [
          ladderedChild("SUP-9301", "40000000-0000-4000-8000-000000000001", "plugin:foo:operation"),
          ladderedChild("SUP-9302", "50000000-0000-4000-8000-000000000002", "plugin:bar:operation"),
        ],
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Mechanism A");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_null_policy_refused",
          details: expect.objectContaining({ ladderedChildCount: 2 }),
        }),
      );
    });
  });

  describe("work-type:redo children are not decomposition children (SUP-15464)", () => {
    const supportCrId = "ddddddd4-0000-4000-8000-000000000004";
    const supportQaeId = "aaaaaaa1-0000-4000-8000-000000000001";
    const coderLeId = "bbbbbbb2-0000-4000-8000-000000000002";
    const execCtoId = "ccccccc3-0000-4000-8000-000000000003";
    const parentStageId = "30000000-0000-4000-8000-000000000003";
    const redoLabelId = "60000000-0000-4000-8000-000000000006";

    const agents = [
      { id: supportCrId, name: "support-CR", role: "support" },
      { id: supportQaeId, name: "support-QAE", role: "support" },
      { id: coderLeId, name: "coder-LE", role: "engineer" },
      { id: execCtoId, name: "exec-CTO", role: "executive" },
    ];

    // The literal SUP-15421 parent: a single support-CR review stage (the coding
    // ladder), satisfied. It is shape-incomplete against the ADR-072 close ladder
    // (missing review:support-QAE, review:coder-LE, approval:exec-CTO).
    const parentLadder = {
      stages: [
        { id: parentStageId, type: "review", participants: [{ type: "agent", agentId: supportCrId }] },
      ],
    };

    const satisfiedState = (stageIds: string[]) => ({
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      completedStageIds: stageIds,
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });

    // A redo re-delivery child: origin_kind manual, a ran review ladder, and (via
    // the issue_labels join) the redo label. The row carries an id so the guard
    // can match it against the issue_labels read.
    const redoChild = (id: string, identifier: string, childStageId: string) => ({
      id,
      identifier,
      originKind: "manual",
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    // A genuine manual decomposition child (no redo label).
    const manualChild = (id: string, identifier: string, childStageId: string) => ({
      id,
      identifier,
      originKind: "manual",
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    const redoLabelRow = {
      id: redoLabelId,
      companyId: "company-1",
      name: "work-type:redo",
      color: "#000000",
    };

    it("does not arm mechanism D for the SUP-15421 shape: two work-type:redo children over a support-CR ladder (AC3 main)", async () => {
      // SUP-15439 / SUP-15449 shape: two manual children, each laddered and each
      // carrying the redo label. Before the fix both counted -> count 2 ->
      // mechanism D armed and the close refused on the missing ADR-072 close
      // ladder. After the fix the redo exclusion drops the count to 0, so the
      // shape check is not armed and the card closes. This test fails against the
      // unfixed guard (which counts both manual children and refuses the close).
      setupDbMock({
        issues: [
          redoChild("redo-1", "SUP-15439", "40000000-0000-4000-8000-000000000001"),
          redoChild("redo-2", "SUP-15449", "50000000-0000-4000-8000-000000000002"),
        ],
        labels: [redoLabelRow],
        issueLabels: [
          { issueId: "redo-1", labelId: redoLabelId, companyId: "company-1" },
          { issueId: "redo-2", labelId: redoLabelId, companyId: "company-1" },
        ],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("excludes unlabelled redo and delivery declarations only on the first non-empty line", async () => {
      setupDbMock({
        issues: [
          {
            ...manualChild("redo-1", "SUP-18190", "40000000-0000-4000-8000-000000000001"),
            title: "[redo] title-only child",
            description: "work-type:redo\nDetails first",
          },
          {
            ...manualChild("redo-2", "SUP-18191", "50000000-0000-4000-8000-000000000002"),
            title: "body-only child",
            description: "\nwork-type:redo\nDetails follow.",
          },
          {
            ...manualChild("redo-3", "SUP-18192", "50000000-0000-4000-8000-000000000003"),
            title: "[redo] declared child",
            description: "work-type:redo\nDetails follow.",
          },
          {
            ...manualChild("delivery-1", "SUP-18193", "50000000-0000-4000-8000-000000000004"),
            title: "delivery child",
            description: "work-type:delivery\nDetails follow.",
          },
          {
            ...manualChild("buried-1", "SUP-18194", "50000000-0000-4000-8000-000000000005"),
            title: "ordinary child",
            description: "Details first.\nwork-type:redo",
          },
          manualChild("genuine-1", "SUP-18195", "50000000-0000-4000-8000-000000000006"),
        ],
        labels: [redoLabelRow],
        issueLabels: [],
      });

      await expect(countLadderedChildren(mockDb, "company-1", "issue-1")).resolves.toEqual({
        count: 2,
        identifiers: ["SUP-18194", "SUP-18195"],
        excludedChildIdentifiers: ["SUP-18190", "SUP-18191", "SUP-18192", "SUP-18193"],
      });
    });

    it("arms mechanism D for the identical two manual children when they carry no redo label (AC3 negative control)", async () => {
      // Same shape, minus the redo label: the two manual laddered children are now
      // decomposition children, count reaches >= 2, and mechanism D arms over the
      // shape-incomplete support-CR ladder. This proves the exclusion — not the
      // setup — is what clears the main case.
      setupDbMock({
        issues: [
          manualChild("redo-1", "SUP-15439", "40000000-0000-4000-8000-000000000001"),
          manualChild("redo-2", "SUP-15449", "50000000-0000-4000-8000-000000000002"),
        ],
        labels: [redoLabelRow],
        issueLabels: [],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Mechanism D");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_shape_refused",
          details: expect.objectContaining({
            reason: "adr072_close_ladder_shape_incomplete",
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-15439", "SUP-15449"],
          }),
        }),
      );
    });

    it("still arms mechanism D for two genuine manual decomposition children with no redo label (AC4)", async () => {
      // A card with two genuinely decomposed manual children (no redo labels) must
      // still arm mechanism D — the exclusion must not over-suppress.
      setupDbMock({
        issues: [
          manualChild("child-1", "SUP-9501", "40000000-0000-4000-8000-000000000001"),
          manualChild("child-2", "SUP-9502", "50000000-0000-4000-8000-000000000002"),
        ],
        labels: [redoLabelRow],
        issueLabels: [],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Mechanism D");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_shape_refused",
          details: expect.objectContaining({ ladderedChildCount: 2 }),
        }),
      );
    });

    it("excludes a redo child so a 1-genuine-manual + 1-redo pair arms neither mechanism A nor D (AC1)", async () => {
      // One genuine manual decomposition child + one redo child: the redo is
      // excluded, so the count is 1 (< 2). Neither mechanism arms.
      const children = [
        manualChild("child-1", "SUP-9601", "40000000-0000-4000-8000-000000000001"),
        redoChild("redo-1", "SUP-9602", "50000000-0000-4000-8000-000000000002"),
      ];
      const issueLabels = [{ issueId: "redo-1", labelId: redoLabelId, companyId: "company-1" }];

      // Mechanism A (null policy):
      setupDbMock({ issues: children, labels: [redoLabelRow], issueLabels });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );

      // Mechanism D (shape-incomplete single-stage ladder):
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [redoLabelRow], issueLabels, agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("skips the redo exclusion when the company has no work-type:redo label (AC2, company-scoped)", async () => {
      // The exclusion is gated on resolving a label named `work-type:redo` in the
      // issue's company. A company with no such label cannot have a redo child, so
      // the issue_labels read is skipped and no exclusion happens — even if orphan
      // issue_labels rows exist. Both manual children count and mechanism D arms.
      // This proves the guard keys off the name-resolved label, not a hard-coded
      // label uuid or the raw join rows.
      const someLabelId = "70000000-0000-4000-8000-000000000007";
      setupDbMock({
        issues: [
          manualChild("child-1", "SUP-9701", "40000000-0000-4000-8000-000000000001"),
          manualChild("child-2", "SUP-9702", "50000000-0000-4000-8000-000000000002"),
        ],
        labels: [],
        issueLabels: [
          { issueId: "child-1", labelId: someLabelId, companyId: "company-1" },
          { issueId: "child-2", labelId: someLabelId, companyId: "company-1" },
        ],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Mechanism D");
    });
  });

  describe("work-type:delivery children are not decomposition children (SUP-15533)", () => {
    const supportCrId = "ddddddd4-0000-4000-8000-000000000004";
    const supportQaeId = "aaaaaaa1-0000-4000-8000-000000000001";
    const coderLeId = "bbbbbbb2-0000-4000-8000-000000000002";
    const execCtoId = "ccccccc3-0000-4000-8000-000000000003";
    const parentStageId = "30000000-0000-4000-8000-000000000003";
    const deliveryLabelId = "60000000-0000-4000-8000-000000000008";
    const redoLabelId = "60000000-0000-4000-8000-000000000009";

    const agents = [
      { id: supportCrId, name: "support-CR", role: "support" },
      { id: supportQaeId, name: "support-QAE", role: "support" },
      { id: coderLeId, name: "coder-LE", role: "engineer" },
      { id: execCtoId, name: "exec-CTO", role: "executive" },
    ];

    // The literal SUP-15140 parent: a coding child with a single, satisfied
    // review stage. It is shape-incomplete against the ADR-072 close ladder
    // (missing review:support-QAE, review:coder-LE, approval:exec-CTO), so the
    // only thing that arms mechanism D is the laddered child count reaching >= 2.
    const parentLadder = {
      stages: [
        { id: parentStageId, type: "review", participants: [{ type: "agent", agentId: supportCrId }] },
      ],
    };

    const satisfiedState = (stageIds: string[]) => ({
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      completedStageIds: stageIds,
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });

    // A carrier/delivery helper child: origin_kind manual, a ran review ladder,
    // and (via the issue_labels join) the delivery label. The row carries an id so
    // the guard can match it against the issue_labels read.
    const deliveryChild = (id: string, identifier: string, childStageId: string) => ({
      id,
      identifier,
      originKind: "manual",
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    // A genuine manual decomposition child (no carve-out label).
    const manualChild = (id: string, identifier: string, childStageId: string) => ({
      id,
      identifier,
      originKind: "manual",
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    const deliveryLabelRow = {
      id: deliveryLabelId,
      companyId: "company-1",
      name: "work-type:delivery",
      color: "#000000",
    };

    it("excludes a work-type:delivery child so a 1-genuine + 1-delivery pair arms neither mechanism A nor D (AC2 + AC4)", async () => {
      // One genuine manual decomposition child + one delivery helper: the delivery
      // child is excluded, so the count is 1 (< 2). Neither mechanism arms — the
      // single genuine child is not enough to declare a decomposed body. Mirrors
      // the redo AC1 pair test, but for the delivery label.
      const children = [
        manualChild("child-1", "SUP-9801", "40000000-0000-4000-8000-000000000001"),
        deliveryChild("delivery-1", "SUP-9802", "50000000-0000-4000-8000-000000000002"),
      ];
      const issueLabels = [{ issueId: "delivery-1", labelId: deliveryLabelId, companyId: "company-1" }];

      // Mechanism A (null policy):
      setupDbMock({ issues: children, labels: [deliveryLabelRow], issueLabels });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );

      // Mechanism D (shape-incomplete single-stage ladder): the excluded delivery
      // child drops the count to 1, below the >= 2 arm threshold.
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [deliveryLabelRow], issueLabels, agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("still counts an unlabelled sibling: 1-genuine + 1-unlabelled-manual arms mechanism A and D (AC4 negative control)", async () => {
      // Same child pair minus the delivery label: both are now genuine
      // decomposition children, the count reaches >= 2, and both mechanisms arm.
      // This proves the exclusion — not the setup — is what clears the pair case.
      const children = [
        manualChild("child-1", "SUP-9811", "40000000-0000-4000-8000-000000000001"),
        manualChild("child-2", "SUP-9812", "50000000-0000-4000-8000-000000000002"),
      ];

      // Mechanism A (null policy): two genuine children -> count 2 -> refused.
      setupDbMock({ issues: children, labels: [deliveryLabelRow], issueLabels: [] });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(false);
      expect(a.reason).toContain("Mechanism A");

      // Mechanism D: two genuine children over the shape-incomplete ladder.
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [deliveryLabelRow], issueLabels: [], agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("Mechanism D");
    });

    it("skips the carve-out when the company has neither label (AC4, zero-extra-query path, no throw)", async () => {
      // Neither `work-type:redo` nor `work-type:delivery` resolves in the company,
      // so the single labels read returns nothing and the issue_labels read is
      // skipped entirely (the zero-extra-query path). Even with orphan
      // issue_labels rows present, no exclusion happens: both children count and
      // mechanism D arms. The guard must not throw on this path.
      const someLabelId = "70000000-0000-4000-8000-000000000007";
      setupDbMock({
        issues: [
          manualChild("child-1", "SUP-9821", "40000000-0000-4000-8000-000000000001"),
          manualChild("child-2", "SUP-9822", "50000000-0000-4000-8000-000000000002"),
        ],
        labels: [],
        issueLabels: [
          { issueId: "child-1", labelId: someLabelId, companyId: "company-1" },
          { issueId: "child-2", labelId: someLabelId, companyId: "company-1" },
        ],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Mechanism D");
    });

    it("resolves work-type:redo and work-type:delivery in one exclusion set (AC1: both names honored)", async () => {
      // Two delivery children + one redo child: all three carry a carve-out label,
      // so all are excluded and the count is 0. This discriminates: if the guard
      // resolved only one of the two names, the other's children would count and
      // mechanism D would arm over the shape-incomplete ladder (refusal), failing
      // this assertion. Over the shape-incomplete ladder the close is allowed.
      setupDbMock({
        issues: [
          deliveryChild("delivery-1", "SUP-9831", "40000000-0000-4000-8000-000000000001"),
          deliveryChild("delivery-2", "SUP-9832", "50000000-0000-4000-8000-000000000002"),
          {
            id: "redo-1",
            identifier: "SUP-9833",
            originKind: "manual",
            executionPolicy: { mode: "normal", stages: [{ id: "60000001-0000-4000-8000-000000000009", type: "review" }] },
            executionState: satisfiedState(["60000001-0000-4000-8000-000000000009"]),
          },
        ],
        labels: [
          deliveryLabelRow,
          { id: redoLabelId, companyId: "company-1", name: "work-type:redo", color: "#000000" },
        ],
        issueLabels: [
          { issueId: "delivery-1", labelId: deliveryLabelId, companyId: "company-1" },
          { issueId: "delivery-2", labelId: deliveryLabelId, companyId: "company-1" },
          { issueId: "redo-1", labelId: redoLabelId, companyId: "company-1" },
        ],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("records excludedChildIdentifiers in the mechanism A and D audit payloads while still counting the genuine children (AC3)", async () => {
      // Two genuine decomposition children + one delivery helper: the delivery
      // child is carved out (the count stays 2, so both mechanisms still refuse),
      // and the excluded identifier must be visible in the audit trail so a
      // mislabel is detectable.
      const children = [
        manualChild("genuine-1", "SUP-9841", "40000000-0000-4000-8000-000000000001"),
        manualChild("genuine-2", "SUP-9842", "50000000-0000-4000-8000-000000000002"),
        deliveryChild("delivery-1", "SUP-9843", "60000001-0000-4000-8000-000000000003"),
      ];
      const issueLabels = [{ issueId: "delivery-1", labelId: deliveryLabelId, companyId: "company-1" }];

      // Mechanism A (null policy):
      setupDbMock({ issues: children, labels: [deliveryLabelRow], issueLabels });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(false);
      expect(a.reason).toContain("Mechanism A");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_null_policy_refused",
          details: expect.objectContaining({
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-9841", "SUP-9842"],
            excludedChildIdentifiers: ["SUP-9843"],
          }),
        }),
      );

      // Mechanism D (shape-incomplete single-stage ladder):
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [deliveryLabelRow], issueLabels, agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("Mechanism D");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_shape_refused",
          details: expect.objectContaining({
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-9841", "SUP-9842"],
            excludedChildIdentifiers: ["SUP-9843"],
          }),
        }),
      );
    });

    it("reproduces the SUP-15140 shape: two laddered children over a satisfied single-stage ladder (AC5)", async () => {
      // The live defect: SUP-15140 (a coding child) has a satisfied single-stage
      // review ladder and two manual laddered children — SUP-15410 (carrier PR
      // landing) and SUP-15405 (carrier-conflict merge) — that land and re-deliver
      // its own already-gated deliverable. Before SUP-15533 both counted ->
      // count 2 -> mechanism D armed and the close was refused for the missing
      // ADR-072 close-ladder stages.
      const children = [
        manualChild("sup-15410", "SUP-15410", "40000000-0000-4000-8000-000000000001"),
        manualChild("sup-15405", "SUP-15405", "50000000-0000-4000-8000-000000000002"),
      ];

      // (a) unlabelled: the two children are decomposition children, mechanism D
      // arms over the shape-incomplete ladder, and the audit names both.
      setupDbMock({
        issues: children,
        labels: [deliveryLabelRow],
        issueLabels: [],
        agents,
      });
      const refused = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          identifier: "SUP-15140",
          parentId: "sup-15098",
          executionPolicy: parentLadder,
          executionState: satisfiedState([parentStageId]),
        },
        null,
      );
      expect(refused.allowed).toBe(false);
      expect(refused.reason).toContain("Mechanism D");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_shape_refused",
          details: expect.objectContaining({
            reason: "adr072_close_ladder_shape_incomplete",
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-15410", "SUP-15405"],
          }),
        }),
      );

      // (b) both carry work-type:delivery: both are carved out, the count is 0,
      // and the close passes mechanism D.
      vi.mocked(logActivity).mockClear();
      setupDbMock({
        issues: children,
        labels: [deliveryLabelRow],
        issueLabels: [
          { issueId: "sup-15410", labelId: deliveryLabelId, companyId: "company-1" },
          { issueId: "sup-15405", labelId: deliveryLabelId, companyId: "company-1" },
        ],
        agents,
      });
      const allowed = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          identifier: "SUP-15140",
          parentId: "sup-15098",
          executionPolicy: parentLadder,
          executionState: satisfiedState([parentStageId]),
        },
        null,
      );
      expect(allowed.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });
  });

  describe("work-type:architecture-review children are not decomposition children (SUP-16586)", () => {
    const supportCrId = "ddddddd4-0000-4000-8000-000000000004";
    const supportQaeId = "aaaaaaa1-0000-4000-8000-000000000001";
    const coderLeId = "bbbbbbb2-0000-4000-8000-000000000002";
    const execCtoId = "ccccccc3-0000-4000-8000-000000000003";
    const parentStageId = "30000000-0000-4000-8000-000000000004";
    const archLabelId = "60000000-0000-4000-8000-00000000000a";
    const redoLabelId = "60000000-0000-4000-8000-000000000009";
    const deliveryLabelId = "60000000-0000-4000-8000-000000000008";

    const agents = [
      { id: supportCrId, name: "support-CR", role: "support" },
      { id: supportQaeId, name: "support-QAE", role: "support" },
      { id: coderLeId, name: "coder-LE", role: "engineer" },
      { id: execCtoId, name: "exec-CTO", role: "executive" },
    ];

    // The shape-incomplete parent (a single satisfied support-CR review stage)
    // that only arms mechanism D when the laddered child count reaches >= 2.
    const parentLadder = {
      stages: [
        { id: parentStageId, type: "review", participants: [{ type: "agent", agentId: supportCrId }] },
      ],
    };

    const satisfiedState = (stageIds: string[]) => ({
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      completedStageIds: stageIds,
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });

    // An architecture-review child: origin_kind manual, a ran review ladder, and
    // (via the issue_labels join) the architecture-review label. It is a chain
    // terminator, not sub-work.
    const archChild = (id: string, identifier: string, childStageId: string) => ({
      id,
      identifier,
      originKind: "manual",
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    // A genuine manual decomposition child (no carve-out label).
    const manualChild = (id: string, identifier: string, childStageId: string) => ({
      id,
      identifier,
      originKind: "manual",
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    const archLabelRow = {
      id: archLabelId,
      companyId: "company-1",
      name: "work-type:architecture-review",
      color: "#000000",
    };

    it("excludes a work-type:architecture-review child so a 1-genuine + 1-arch pair arms neither mechanism A nor D (AC1 regression)", async () => {
      // One genuine manual decomposition child + one architecture-review child: the
      // arch child is excluded, so the count is 1 (< 2). Neither mechanism arms.
      // This fails against the pre-change guard: the `work-type:architecture-review`
      // name is not in the carve-out set, so the arch child counts -> count 2 ->
      // mechanism A / D refuse the close.
      const children = [
        manualChild("child-1", "SUP-16561", "40000000-0000-4000-8000-000000000001"),
        archChild("arch-1", "SUP-16569", "50000000-0000-4000-8000-000000000002"),
      ];
      const issueLabels = [{ issueId: "arch-1", labelId: archLabelId, companyId: "company-1" }];

      // Mechanism A (null policy):
      setupDbMock({ issues: children, labels: [archLabelRow], issueLabels });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );

      // Mechanism D (shape-incomplete single-stage ladder):
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [archLabelRow], issueLabels, agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("still counts an unlabelled sibling: 1-genuine + 1-unlabelled-manual arms mechanism A and D (AC1 negative control)", async () => {
      // Same child pair minus the arch label: both are now genuine decomposition
      // children, the count reaches >= 2, and both mechanisms arm. Proves the
      // exclusion — not the setup — clears the main case.
      const children = [
        manualChild("child-1", "SUP-16571", "40000000-0000-4000-8000-000000000001"),
        manualChild("child-2", "SUP-16572", "50000000-0000-4000-8000-000000000002"),
      ];

      // Mechanism A (null policy):
      setupDbMock({ issues: children, labels: [archLabelRow], issueLabels: [] });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(false);
      expect(a.reason).toContain("Mechanism A");

      // Mechanism D (shape-incomplete single-stage ladder):
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [archLabelRow], issueLabels: [], agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("Mechanism D");
    });

    it("resolves work-type:redo, work-type:delivery, and work-type:architecture-review in one exclusion set (AC2)", async () => {
      // One child of each carve-out class: all three carry a carve-out label, so
      // all are excluded and the count is 0. Discriminates: if the guard resolved
      // only two of the three names, the third's child would count and mechanism
      // D would arm over the shape-incomplete ladder (refusal), failing this.
      setupDbMock({
        issues: [
          {
            id: "redo-1",
            identifier: "SUP-16581",
            originKind: "manual",
            executionPolicy: { mode: "normal", stages: [{ id: "60000001-0000-4000-8000-000000000001", type: "review" }] },
            executionState: satisfiedState(["60000001-0000-4000-8000-000000000001"]),
          },
          {
            id: "delivery-1",
            identifier: "SUP-16582",
            originKind: "manual",
            executionPolicy: { mode: "normal", stages: [{ id: "60000001-0000-4000-8000-000000000002", type: "review" }] },
            executionState: satisfiedState(["60000001-0000-4000-8000-000000000002"]),
          },
          archChild("arch-1", "SUP-16583", "60000001-0000-4000-8000-000000000003"),
        ],
        labels: [
          archLabelRow,
          { id: redoLabelId, companyId: "company-1", name: "work-type:redo", color: "#000000" },
          { id: deliveryLabelId, companyId: "company-1", name: "work-type:delivery", color: "#000000" },
        ],
        issueLabels: [
          { issueId: "redo-1", labelId: redoLabelId, companyId: "company-1" },
          { issueId: "delivery-1", labelId: deliveryLabelId, companyId: "company-1" },
          { issueId: "arch-1", labelId: archLabelId, companyId: "company-1" },
        ],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("records excludedChildIdentifiers for an architecture-review child in the mechanism A and D audit payloads (AC3)", async () => {
      // Two genuine children + one architecture-review child: the arch child is
      // carved out (the count stays 2, so both mechanisms still refuse), and its
      // identifier must be visible in the audit trail so a mislabel is detectable.
      const children = [
        manualChild("genuine-1", "SUP-16591", "40000000-0000-4000-8000-000000000001"),
        manualChild("genuine-2", "SUP-16592", "50000000-0000-4000-8000-000000000002"),
        archChild("arch-1", "SUP-16593", "60000001-0000-4000-8000-000000000003"),
      ];
      const issueLabels = [{ issueId: "arch-1", labelId: archLabelId, companyId: "company-1" }];

      // Mechanism A (null policy):
      setupDbMock({ issues: children, labels: [archLabelRow], issueLabels });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(false);
      expect(a.reason).toContain("Mechanism A");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_null_policy_refused",
          details: expect.objectContaining({
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-16591", "SUP-16592"],
            excludedChildIdentifiers: ["SUP-16593"],
          }),
        }),
      );

      // Mechanism D (shape-incomplete single-stage ladder):
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [archLabelRow], issueLabels, agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("Mechanism D");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_shape_refused",
          details: expect.objectContaining({
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-16591", "SUP-16592"],
            excludedChildIdentifiers: ["SUP-16593"],
          }),
        }),
      );
    });
  });

  describe("work-type:process children are not decomposition children (SUP-17177)", () => {
    const supportCrId = "ddddddd4-0000-4000-8000-000000000004";
    const parentStageId = "30000000-0000-4000-8000-000000000005";
    const processLabelId = "60000000-0000-4000-8000-00000000000b";
    // SUP-17180 query-count probe: a redo label id so the probe can seed a
    // redo-labelled child and assert `work-type:redo` rides in the SAME single
    // labels read as the other carve-out names (one inArray, not four queries).
    const redoLabelId = "60000000-0000-4000-8000-000000000009";

    const agents = [
      { id: supportCrId, name: "support-CR", role: "support" },
    ];

    // The shape-incomplete parent (a single satisfied support-CR review stage)
    // that only arms mechanism D when the laddered child count reaches >= 2.
    const parentLadder = {
      stages: [
        { id: parentStageId, type: "review", participants: [{ type: "agent", agentId: supportCrId }] },
      ],
    };

    const satisfiedState = (stageIds: string[]) => ({
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      completedStageIds: stageIds,
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });

    // A process child (courier / review-routing / unblock): origin_kind manual,
    // a ran review ladder, and (via the issue_labels join) the process label. It
    // gates no slice of the parent's deliverable — it is procedural, not sub-work.
    const processChild = (id: string, identifier: string, childStageId: string) => ({
      id,
      identifier,
      originKind: "manual",
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    // A genuine manual decomposition child (no carve-out label).
    const manualChild = (id: string, identifier: string, childStageId: string) => ({
      id,
      identifier,
      originKind: "manual",
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    const processLabelRow = {
      id: processLabelId,
      companyId: "company-1",
      name: "work-type:process",
      color: "#000000",
    };

    it("excludes two work-type:process children so a process-only parent owes no ADR-072 close ladder (SUP-16872 live shape, AC1 main regression)", async () => {
      // Two procedural process children (the SUP-16900 unblock + SUP-16884 courier
      // shape over SUP-16872): both carry the process label, so the laddered count
      // is 0 (< 2). Neither mechanism arms. This fails against the pre-change
      // guard: `work-type:process` is not in the carve-out set, so both process
      // children count -> count 2 -> mechanism A / D refuse the close, leaving the
      // final paperclip/approved transition unreachable.
      const children = [
        processChild("process-1", "SUP-16900", "40000000-0000-4000-8000-000000000001"),
        processChild("process-2", "SUP-16884", "50000000-0000-4000-8000-000000000002"),
      ];
      const issueLabels = [
        { issueId: "process-1", labelId: processLabelId, companyId: "company-1" },
        { issueId: "process-2", labelId: processLabelId, companyId: "company-1" },
      ];

      // Mechanism A (null policy):
      setupDbMock({ issues: children, labels: [processLabelRow], issueLabels });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );

      // Mechanism D (shape-incomplete single-stage ladder):
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [processLabelRow], issueLabels, agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("excludes a process child so a 1-genuine + 1-process pair arms neither mechanism A nor D (AC1)", async () => {
      // One genuine manual decomposition child + one process child: the process
      // child is excluded, so the count is 1 (< 2). Neither mechanism arms.
      const children = [
        manualChild("child-1", "SUP-17101", "40000000-0000-4000-8000-000000000001"),
        processChild("process-1", "SUP-17102", "50000000-0000-4000-8000-000000000002"),
      ];
      const issueLabels = [{ issueId: "process-1", labelId: processLabelId, companyId: "company-1" }];

      // Mechanism A (null policy):
      setupDbMock({ issues: children, labels: [processLabelRow], issueLabels });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );

      // Mechanism D (shape-incomplete single-stage ladder):
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [processLabelRow], issueLabels, agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("counts only the genuine children in a mixed set: 1-process + 2-genuine still arms mechanism A and D (AC2)", async () => {
      // Mixed children count only the genuine children: two genuine manual
      // decomposition children + one process child -> the process child is
      // excluded, but the two genuine children still reach the >= 2 threshold, so
      // both mechanisms keep refusing. Preserves genuine-decomposition behavior.
      const children = [
        manualChild("genuine-1", "SUP-17103", "40000000-0000-4000-8000-000000000001"),
        manualChild("genuine-2", "SUP-17104", "50000000-0000-4000-8000-000000000002"),
        processChild("process-1", "SUP-17105", "60000001-0000-4000-8000-000000000003"),
      ];
      const issueLabels = [{ issueId: "process-1", labelId: processLabelId, companyId: "company-1" }];

      // Mechanism A (null policy):
      setupDbMock({ issues: children, labels: [processLabelRow], issueLabels });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(false);
      expect(a.reason).toContain("Mechanism A");

      // Mechanism D (shape-incomplete single-stage ladder):
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [processLabelRow], issueLabels, agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("Mechanism D");
    });

    it("still arms mechanism A and D when two genuine children carry no process label (AC2 negative control)", async () => {
      // Same two genuine children with no process label anywhere: both count, the
      // count reaches >= 2, and both mechanisms arm. Proves the exclusion — not
      // the setup — clears the main cases above.
      const children = [
        manualChild("genuine-1", "SUP-17106", "40000000-0000-4000-8000-000000000001"),
        manualChild("genuine-2", "SUP-17107", "50000000-0000-4000-8000-000000000002"),
      ];

      // Mechanism A (null policy):
      setupDbMock({ issues: children, labels: [processLabelRow], issueLabels: [] });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(false);
      expect(a.reason).toContain("Mechanism A");

      // Mechanism D (shape-incomplete single-stage ladder):
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [processLabelRow], issueLabels: [], agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("Mechanism D");
    });

    it("records excludedChildIdentifiers for a process child in the mechanism A and D audit payloads while counting the genuine children (AC3)", async () => {
      // Two genuine children + one process child: the process child is carved out
      // (the count stays 2, so both mechanisms still refuse), and its identifier
      // must be visible in the audit trail so a mislabel is detectable.
      const children = [
        manualChild("genuine-1", "SUP-17108", "40000000-0000-4000-8000-000000000001"),
        manualChild("genuine-2", "SUP-17109", "50000000-0000-4000-8000-000000000002"),
        processChild("process-1", "SUP-17110", "60000001-0000-4000-8000-000000000003"),
      ];
      const issueLabels = [{ issueId: "process-1", labelId: processLabelId, companyId: "company-1" }];

      // Mechanism A (null policy):
      setupDbMock({ issues: children, labels: [processLabelRow], issueLabels });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(false);
      expect(a.reason).toContain("Mechanism A");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_null_policy_refused",
          details: expect.objectContaining({
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-17108", "SUP-17109"],
            excludedChildIdentifiers: ["SUP-17110"],
          }),
        }),
      );

      // Mechanism D (shape-incomplete single-stage ladder):
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [processLabelRow], issueLabels, agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("Mechanism D");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_shape_refused",
          details: expect.objectContaining({
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-17108", "SUP-17109"],
            excludedChildIdentifiers: ["SUP-17110"],
          }),
        }),
      );
    });

    it("skips the process carve-out when the company has no work-type:process label (AC4, company-scoped)", async () => {
      // The exclusion is gated on resolving a label named `work-type:process` in
      // the company. When that label does not exist, even two process-labelled
      // children (mapped to a label id the company does not own) count, the count
      // reaches >= 2, and mechanism D arms. The guard must not throw on this path.
      const children = [
        processChild("process-1", "SUP-17111", "40000000-0000-4000-8000-000000000001"),
        processChild("process-2", "SUP-17112", "50000000-0000-4000-8000-000000000002"),
      ];
      // issue_labels reference a label id, but the company has NO label row named
      // work-type:process, so the label read returns [] and the exclusion set is
      // never populated.
      const issueLabels = [
        { issueId: "process-1", labelId: "99999999-0000-4000-8000-000000000001", companyId: "company-1" },
        { issueId: "process-2", labelId: "99999999-0000-4000-8000-000000000002", companyId: "company-1" },
      ];

      setupDbMock({ issues: children, labels: [], issueLabels, agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("Mechanism D");
    });

    // SUP-17180 (ADR-103 M1): the SUP-17177 carve-out already merged added
    // `work-type:process` to the single company-scoped labels read but did not pin
    // the QUERY COUNT. This probe asserts what the card requires — all four
    // carve-out names resolve in ONE single inArray, not a second query for the
    // process. If a regression re-introduces a second labels query for the process
    // name, labelReadProbe would record two reads; if a single read dropped a
    // carve-out name, the requested-set assertion fails. It pins the "assert the
    // query count, not just the outcome" bullet the SUP-17177 carve-out left open.
    it("resolves all four carve-out names in a SINGLE company-scoped labels read — one inArray covers four, not a second query (SUP-17180 AC: query count)", async () => {
      const redoLabelRow = {
        id: redoLabelId,
        companyId: "company-1",
        name: "work-type:redo",
        color: "#000000",
      };
      labelReadProbe.conditions = [];
      setupDbMock({
        issues: [
          manualChild("redo-1", "SUP-17191", "60000003-0000-4000-8000-000000000001"),
          processChild("process-1", "SUP-17192", "60000003-0000-4000-8000-000000000002"),
        ],
        labels: [redoLabelRow, processLabelRow],
        issueLabels: [
          { issueId: "redo-1", labelId: redoLabelId, companyId: "company-1" },
          { issueId: "process-1", labelId: processLabelId, companyId: "company-1" },
        ],
        agents,
      });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(labelReadProbe.conditions).toHaveLength(1);
      const requested = requestedLabelNames(labelReadProbe.conditions[0]);
      expect(requested.has("work-type:redo")).toBe(true);
      expect(requested.has("work-type:delivery")).toBe(true);
      expect(requested.has("work-type:architecture-review")).toBe(true);
      expect(requested.has("work-type:process")).toBe(true);
    });
  });

  describe("ADR-103 M2: parent_link_kind read in the done-transition guard (SUP-17182)", () => {
    const supportCrId = "eeeeeee4-0000-4000-8000-000000000004";
    const parentStageId = "31000000-0000-4000-8000-000000000005";
    const processLabelId = "61000000-0000-4000-8000-00000000000b";

    const agents = [
      { id: supportCrId, name: "support-CR", role: "support" },
    ];

    const parentLadder = {
      stages: [
        { id: parentStageId, type: "review", participants: [{ type: "agent", agentId: supportCrId }] },
      ],
    };

    const satisfiedState = (stageIds: string[]) => ({
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      completedStageIds: stageIds,
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });

    const processLabelRow = {
      id: processLabelId,
      companyId: "company-1",
      name: "work-type:process",
      color: "#000000",
    };

    // A genuine decomposition child: parent_link_kind 'decomposition', a ran review
    // ladder, no carve-out label. Counts toward the >= 2 threshold.
    const decomposedChild = (id: string, identifier: string, childStageId: string) => ({
      id,
      identifier,
      originKind: "manual",
      parentLinkKind: "decomposition",
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    // A procedural child declared at the EDGE: parent_link_kind 'process', NO label.
    // The exclusion must come from the column, not from any issue_labels join.
    const processKindChild = (id: string, identifier: string, childStageId: string) => ({
      id,
      identifier,
      originKind: "manual",
      parentLinkKind: "process",
      executionPolicy: { mode: "normal", stages: [{ id: childStageId, type: "review" }] },
      executionState: satisfiedState([childStageId]),
    });

    it("excludes a parent_link_kind='process' child so a process-only parent owes no close ladder — no label required (SUP-17182 AC: column read)", async () => {
      // Two procedural children declared at the edge. Pre-change the guard ignores
      // parent_link_kind, so both count -> count 2 -> mechanism A and D refuse the
      // close. Post-change the column read excludes both -> count 0 -> the close
      // is legal. This is the direct red->green for M2.
      const children = [
        processKindChild("process-1", "SUP-17201", "42000000-0000-4000-8000-000000000001"),
        processKindChild("process-2", "SUP-17202", "43000000-0000-4000-8000-000000000002"),
      ];

      // Mechanism A (null policy): no carve-out label is seeded, so the exclusion
      // can only come from the column.
      setupDbMock({ issues: children, labels: [], issueLabels: [] });
      const a = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: null, executionState: null },
        null,
      );
      expect(a.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );

      // Mechanism D (shape-incomplete single-stage ladder):
      vi.mocked(logActivity).mockClear();
      setupDbMock({ issues: children, labels: [], issueLabels: [], agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(true);
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_ladder_shape_refused" }),
      );
    });

    it("counts a child whose parent_link_kind is defaulted/omitted, so every pre-migration row keeps today's meaning (SUP-17182 AC: default)", async () => {
      // Two ordinary children whose parent_link_kind is NOT 'process' (here omitted,
      // as a pre-migration row read before the column was ever written). The column
      // read must not over-exclude: only an explicit 'process' value excludes. Both
      // count -> count 2 -> mechanism D still refuses.
      const children = [
        { ...decomposedChild("child-1", "SUP-17203", "44000000-0000-4000-8000-000000000001"), parentLinkKind: undefined },
        { ...decomposedChild("child-2", "SUP-17204", "45000000-0000-4000-8000-000000000002"), parentLinkKind: undefined },
      ];
      setupDbMock({ issues: children, labels: [], issueLabels: [], agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("Mechanism D");
    });

    it("still excludes a carve-out-labelled child regardless of its parent_link_kind (back-compat, SUP-17182 AC)", async () => {
      // A child carrying the work-type:process label must be excluded even when the
      // column says 'decomposition' (or is unset) — M2 must not withdraw M1's label
      // protection. No relabelling campaign, and M1's protection is never withdrawn.
      const children = [
        { ...decomposedChild("labelled-1", "SUP-17205", "46000000-0000-4000-8000-000000000001") },
        { ...decomposedChild("labelled-2", "SUP-17206", "47000000-0000-4000-8000-000000000002"), parentLinkKind: undefined },
      ];
      const issueLabels = [
        { issueId: "labelled-1", labelId: processLabelId, companyId: "company-1" },
        { issueId: "labelled-2", labelId: processLabelId, companyId: "company-1" },
      ];
      setupDbMock({ issues: children, labels: [processLabelRow], issueLabels, agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(true);
    });

    it("records a parent_link_kind='process' child in excludedChildIdentifiers (SUP-17182 AC: audit)", async () => {
      // Two genuine decomposition children + one edge-declared process child (no
      // label): the count stays 2 so both mechanisms still refuse, and the process
      // child must be recorded so a procedural edge masquerading as work is
      // detectable in the audit trail.
      const children = [
        decomposedChild("genuine-1", "SUP-17207", "48000000-0000-4000-8000-000000000001"),
        decomposedChild("genuine-2", "SUP-17208", "49000000-0000-4000-8000-000000000002"),
        processKindChild("process-1", "SUP-17209", "52000000-0000-4000-8000-000000000003"),
      ];

      setupDbMock({ issues: children, labels: [], issueLabels: [], agents });
      const d = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, parentId: null, executionPolicy: parentLadder, executionState: satisfiedState([parentStageId]) },
        null,
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("Mechanism D");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_ladder_shape_refused",
          details: expect.objectContaining({
            ladderedChildCount: 2,
            ladderedChildIdentifiers: ["SUP-17207", "SUP-17208"],
            excludedChildIdentifiers: ["SUP-17209"],
          }),
        }),
      );
    });
  });

  describe("record_only delivery requirement (SUP-21258)", () => {
    it("skips repository delivery for record_only without probing GitHub or linked PRs", async () => {
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, deliveryRequirement: "record_only" },
        null,
      );
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toBe("record_only_delivery_skipped");
      expect(result.reason).toContain("repository/PR delivery is not required");
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
      expect(logActivity).not.toHaveBeenCalled();
    });

    it("does not skip repository delivery for repository_delivery", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 1, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#1", cachedState: "open", lastErrorCode: null },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, deliveryRequirement: "repository_delivery" },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.skipReason).not.toBe("record_only_delivery_skipped");
    });

    // SUP-24429: the skip follows the requirement the card carried while the
    // work was done. A close request that relabels a stored repository_delivery
    // card record_only still runs the repository landing check.
    it("runs the landing check when the close request just relabelled a stored repository_delivery card record_only (SUP-24429)", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 1, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#1", cachedState: "open", lastErrorCode: null },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, deliveryRequirement: "record_only" },
        null,
        false,
        "repository_delivery",
      );
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.skipReason).not.toBe("record_only_delivery_skipped");
      expect(mockResolveLinkedPullRequestsWithState).toHaveBeenCalled();
    });

    it("marks the decision-carried backstop row with both requirements and the close's status version when the close relabelled (SUP-24429)", async () => {
      const openPr = { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 1, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#1", cachedState: "open", lastErrorCode: null };
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([openPr]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      const relabelled = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, deliveryRequirement: "record_only", statusVersion: 4 },
        null,
        true,
        "repository_delivery",
      );
      expect(relabelled.allowed).toBe(true);
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "open_linked_prs_decision_carried:1",
            storedDeliveryRequirement: "repository_delivery",
            requestedDeliveryRequirement: "record_only",
            closeStatusVersion: 5,
          }),
        }),
      );

      // A close that did not change the requirement writes no marker.
      vi.mocked(logActivity).mockClear();
      await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, deliveryRequirement: "repository_delivery", statusVersion: 4 },
        null,
        true,
        "repository_delivery",
      );
      const unchanged = vi.mocked(logActivity).mock.calls
        .map(([, entry]) => entry.details as Record<string, unknown>)
        .find((details) => details.reason === "open_linked_prs_decision_carried:1");
      expect(unchanged).toBeDefined();
      expect(unchanged).not.toHaveProperty("storedDeliveryRequirement");
      expect(unchanged).not.toHaveProperty("closeStatusVersion");
    });

    it("keeps the record-only skip when the stored requirement is already record_only (SUP-24429)", async () => {
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, deliveryRequirement: "record_only" },
        null,
        false,
        "record_only",
      );
      expect(result.allowed).toBe(true);
      expect(result.skipReason).toBe("record_only_delivery_skipped");
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
    });

    it("treats an explicit null stored requirement as not record_only, and an omitted one as unchanged (SUP-24429)", async () => {
      const omitted = await evaluateDoneTransitionGuard(mockDb, { ...issue, deliveryRequirement: "record_only" }, null, false);
      expect(omitted.skipReason).toBe("record_only_delivery_skipped");
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();

      const explicitNull = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, deliveryRequirement: "record_only" },
        null,
        false,
        null,
      );
      expect(explicitNull.skipped).toBe(false);
      expect(explicitNull.skipReason).not.toBe("record_only_delivery_skipped");
    });

    it("still refuses a record_only close whose review ladder is unsatisfied", async () => {
      const stageA = "11111111-1111-4111-8111-111111111111";
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        {
          ...issue,
          deliveryRequirement: "record_only",
          executionPolicy: { stages: [{ id: stageA, type: "review" }] },
          executionState: {},
        },
        null,
      );
      expect(result.allowed).toBe(false);
      expect(result.mechanism).toBe("C");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });
  });

  describe("open linked PRs block", () => {
    it("blocks transition when a linked PR is cached open, no GitHub token configured, and the last refresh succeeded (zero outbound fetch)", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip-agent-tools", number: 274, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip-agent-tools#274", cachedState: "open", lastErrorCode: null },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("1 open linked PR");
      expect(result.reason).toContain("TEA-Core/paperclip-agent-tools#274");
      expect(result.reason).toContain("doneTransitionOverride");
      expect(result.reason).toContain("does not clear this block");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("blocks transition when resolveLinkedPullRequests yields multiple PRs", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip-agent-tools", number: 274, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip-agent-tools#274", cachedState: "open" },
        { id: "pr-2", owner: "TEA-Core", repo: "Trading-Signal-Platform", number: 3124, nodeId: null, headRefName: null, displayName: "TEA-Core/Trading-Signal-Platform#3124", cachedState: "open" },
      ]);
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("2 open linked PRs");
      expect(result.reason).toContain("TEA-Core/paperclip-agent-tools#274");
      expect(result.reason).toContain("TEA-Core/Trading-Signal-Platform#3124");
    });

    it("writes audit log with open_linked_prs:<n> reason and PR display names", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip-agent-tools", number: 274, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip-agent-tools#274", cachedState: "open" },
        { id: "pr-2", owner: "TEA-Core", repo: "Trading-Signal-Platform", number: 3124, nodeId: null, headRefName: null, displayName: "TEA-Core/Trading-Signal-Platform#3124", cachedState: "open" },
      ]);
      await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "open_linked_prs:2",
            skipReason: "open_linked_prs:2",
            prs: "TEA-Core/paperclip-agent-tools#274, TEA-Core/Trading-Signal-Platform#3124",
          }),
        }),
      );
    });

    it("allows a DECISION-CARRYING transition past open linked PRs and writes the decision_carried exemption audit row (SUP-13290)", async () => {
      // The review approval is exactly what arms the merge (armMergeOnApproval):
      // blocking it on the open PR it approves deadlocks the approval circuit
      // (SUP-13207, board direction B). The plain-close block below stays intact.
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip-agent-tools", number: 274, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip-agent-tools#274", cachedState: "open", lastErrorCode: null },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("arms the merge");
      expect(result.reason).toContain("TEA-Core/paperclip-agent-tools#274");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "open_linked_prs_decision_carried:1",
            skipReason: "open_linked_prs_decision_carried:1",
            prs: "TEA-Core/paperclip-agent-tools#274",
          }),
        }),
      );
    });

    it("refuses a plain done close while its linked PR is a draft", async () => {
      setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow()] });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-draft", owner: "TEA-Core", repo: "paperclip", number: 4161, nodeId: null,
          headRefName: "SUP-12345-work", displayName: "TEA-Core/paperclip#4161",
          cachedState: "open", lastErrorCode: null, draft: true, headRepoFullName: "TEA-Core/paperclip" },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, false);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("head_draft");
      expect(result.reason).toContain("4161");
      expect(mockResolveLinkedPullRequestsWithState).toHaveBeenCalledWith(
        mockDb, issue.companyId, issue.id, { includeDrafts: true },
      );
    });

    it("leaves a decision-carrying close over a draft to the approval preflight", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-draft", owner: "TEA-Core", repo: "paperclip", number: 4161, nodeId: null,
          headRefName: "SUP-12345-work", displayName: "TEA-Core/paperclip#4161",
          cachedState: "open", lastErrorCode: null, draft: true },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
      expect(result.allowed).toBe(true);
      expect(result.reason ?? "").not.toContain("head_draft");
    });

    it("lets a decomposition child close while it merely mentions the parent's draft carrier", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-carrier", owner: "TEA-Core", repo: "paperclip", number: 4161, nodeId: null,
          headRefName: "SUP-99999-carrier", title: "SUP-99999: carrier", displayName: "TEA-Core/paperclip#4161",
          cachedState: "open", lastErrorCode: null, draft: true },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      for (const decisionCarried of [true, false]) {
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null, decisionCarried);
        expect(result.reason ?? "").not.toContain("head_draft");
        expect(result.reason ?? "").not.toContain("open linked PR");
      }
    });

    it("refuses a done close over a cached draft on the card's own non-prefixed delivery branch", async () => {
      setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow()] });
      vi.mocked(resolveCardDeliveryBranchOwnership).mockResolvedValueOnce(ownDeliveryBranch("fm/fleet-fix"));
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-own", owner: "TEA-Core", repo: "paperclip", number: 4162, nodeId: null,
          headRefName: "fm/fleet-fix", title: "Add x", displayName: "TEA-Core/paperclip#4162",
          cachedState: "open", lastErrorCode: null, draft: true, headRepoFullName: "TEA-Core/paperclip" },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, false);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("head_draft");
      expect(result.reason).toContain("4162");
    });

    it.each([
      { label: "moved foreign branch", cached: { headRefName: "SUP-12345-old", title: "SUP-12345: old" }, live: { ref: "SUP-99999-new", title: "SUP-99999: new" }, owned: false },
      { label: "newly owned branch", cached: { headRefName: "SUP-99999-old", title: "SUP-99999: old" }, live: { ref: "SUP-12345-new", title: "SUP-12345: new" }, owned: true },
      { label: "newly owned title", cached: { headRefName: "shared-parent", title: "SUP-99999: old" }, live: { ref: "shared-parent", title: "SUP-12345: new" }, owned: true },
      { label: "stale owned title", cached: { headRefName: "shared-parent", title: "SUP-12345: old" }, live: { ref: "shared-parent", title: "SUP-99999: new" }, owned: false },
    ])("uses live PR identity, not a cached mention: $label", async ({ cached, live, owned }) => {
      setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow()] });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([{
        id: "pr-draft", owner: "TEA-Core", repo: "paperclip", number: 4161,
        nodeId: null, displayName: "TEA-Core/paperclip#4161",
        cachedState: "open", lastErrorCode: null, draft: true, ...cached,
      }]);
      ghFetchMock.mockImplementation(async (url: string) =>
        new Response(JSON.stringify(url.includes("/pulls/4161")
          ? { state: "open", draft: true, title: live.title, head: { ref: live.ref, repo: { full_name: "TEA-Core/paperclip" } } }
          : { ahead_by: 0 }), { status: 200 }),
      );
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, false);
      expect(result.skipReason === "head_draft").toBe(owned);
    });

    it.each([
      { label: "foreign base repository", repo: "paperclip-agent-tools", headRepo: "TEA-Core/paperclip-agent-tools" },
      { label: "fork head repository", repo: "paperclip", headRepo: "Other/paperclip" },
    ])("never attributes a draft to this card from a $label", async ({ repo, headRepo }) => {
      setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow()] });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([{
        id: "pr-draft", owner: "TEA-Core", repo, number: 4161,
        nodeId: null, headRefName: "SUP-12345-work", title: "SUP-12345: work",
        displayName: `TEA-Core/${repo}#4161`, cachedState: "open", lastErrorCode: null, draft: true,
      }]);
      ghFetchMock.mockImplementation(async (url: string) =>
        new Response(JSON.stringify(url.includes("/pulls/4161")
          ? { state: "open", draft: true, title: "SUP-12345: work", head: { ref: "SUP-12345-work", repo: { full_name: headRepo } } }
          : { ahead_by: 0 }), { status: 200 }),
      );
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, false);
      expect(result.skipReason).not.toBe("head_draft");
    });

    // SUP-14429 (mechanism B): the decisionCarried carve-out must not waive an
    // open linked PR held by an undismissed external CHANGES_REQUESTED review.
    // The hydration pass now resolves the live GraphQL reviewDecision; only that
    // exact decision refuses. Everything else keeps the D6 waiver (fail open on
    // unknown — a GitHub outage must never fail the guard closed).
    describe("open linked PR held by CHANGES_REQUESTED (SUP-14429)", () => {
      const openPr = {
        id: "pr-1",
        owner: "TEA-Core",
        repo: "paperclip-agent-tools",
        number: 274,
        nodeId: null,
        headRefName: null,
        title: null,
        displayName: "TEA-Core/paperclip-agent-tools#274",
        cachedState: "open",
        lastErrorCode: null,
        reviewDecision: null,
      };

      /** Open PR #274 with a review decision resolved via the GraphQL mock. */
      function mockOpenPr274(decision: string | null) {
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([{ ...openPr }]);
        ghFetchMock.mockImplementation(async (url: string) => {
          if (url.includes("/pulls/274")) {
            return new Response(JSON.stringify({ state: "open" }), { status: 200 });
          }
          if (url === "https://api.github.com/graphql") {
            if (decision === null) {
              return new Response(
                JSON.stringify({ data: { repository: { pullRequest: null } } }),
                { status: 200 },
              );
            }
            return new Response(
              JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: decision } } } }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({}), { status: 404 });
        });
      }

      it("REFUSES a decision-carrying close when an open linked PR is held by an undismissed CHANGES_REQUESTED review (AC2)", async () => {
        mockOpenPr274("CHANGES_REQUESTED");
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
        expect(result.allowed).toBe(false);
        expect(result.skipped).toBe(false);
        expect(result.skipReason).toBe("open_linked_prs_changes_requested:1");
        expect(result.reason).toContain("CHANGES_REQUESTED");
        expect(result.reason).toContain("TEA-Core/paperclip-agent-tools#274");
        expect(result.reason).toContain("re-approve");
        expect(result.reason).toContain("doneTransitionOverride");
        expect(logActivity).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            action: "issue.done_transition_guard_skipped",
            details: expect.objectContaining({
              reason: "open_linked_prs_changes_requested:1",
              skipReason: "open_linked_prs_changes_requested:1",
              prs: "TEA-Core/paperclip-agent-tools#274",
            }),
          }),
        );
      });

      it.each(["APPROVED", "REVIEW_REQUIRED"] as const)(
        "keeps the D6 waiver for a decision-carrying close over an open PR whose review decision is %s (AC3, SUP-13207 regression)",
        async (decision) => {
          mockOpenPr274(decision);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
          expect(result.allowed).toBe(true);
          expect(result.skipped).toBe(false);
          expect(result.reason).toContain("arms the merge");
          expect(result.reason).toContain("TEA-Core/paperclip-agent-tools#274");
          expect(logActivity).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              action: "issue.done_transition_guard_skipped",
              details: expect.objectContaining({
                reason: "open_linked_prs_decision_carried:1",
                skipReason: "open_linked_prs_decision_carried:1",
                prs: "TEA-Core/paperclip-agent-tools#274",
              }),
            }),
          );
        },
      );

      it("keeps the D6 waiver when the GraphQL review decision resolves to null (AC3/AC4)", async () => {
        mockOpenPr274(null);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
        expect(result.allowed).toBe(true);
        expect(result.reason).toContain("arms the merge");
        expect(logActivity).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            action: "issue.done_transition_guard_skipped",
            details: expect.objectContaining({ reason: "open_linked_prs_decision_carried:1" }),
          }),
        );
      });

      it.each([
        ["a non-2xx GraphQL response", 500, false],
        ["a GraphQL errors array", 200, true],
      ] as const)(
        "fails OPEN (waiver applies) when the review decision cannot be resolved via %s (AC4)",
        async (_label, status, withErrors) => {
          mockResolveLinkedPullRequestsWithState.mockResolvedValue([{ ...openPr }]);
          ghFetchMock.mockImplementation(async (url: string) => {
            if (url.includes("/pulls/274")) {
              return new Response(JSON.stringify({ state: "open" }), { status: 200 });
            }
            if (url === "https://api.github.com/graphql") {
              return new Response(
                JSON.stringify(withErrors ? { errors: [{ message: "boom" }] } : {}),
                { status },
              );
            }
            return new Response(JSON.stringify({}), { status: 404 });
          });
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
          expect(result.allowed).toBe(true);
          expect(result.skipped).toBe(false);
          expect(result.reason).toContain("arms the merge");
          expect(logActivity).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              action: "issue.done_transition_guard_skipped",
              details: expect.objectContaining({ reason: "open_linked_prs_decision_carried:1" }),
            }),
          );
        },
      );

      it("does NOT refuse a plain (non-decision-carrying) close — the open_linked_prs block is unchanged (AC6)", async () => {
        mockOpenPr274("CHANGES_REQUESTED");
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null, false);
        expect(result.allowed).toBe(false);
        expect(result.skipped).toBe(false);
        expect(result.skipReason).toBeNull();
        expect(result.reason).toContain("1 open linked PR");
        expect(result.reason).toContain("TEA-Core/paperclip-agent-tools#274");
        expect(logActivity).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            action: "issue.done_transition_guard_skipped",
            details: expect.objectContaining({
              reason: "open_linked_prs:1",
              skipReason: "open_linked_prs:1",
            }),
          }),
        );
      });

      it("counts and names ONLY the held PRs when open PRs mix refused and unrefused decisions", async () => {
        const pr2 = {
          id: "pr-2",
          owner: "TEA-Core",
          repo: "Trading-Signal-Platform",
          number: 3124,
          nodeId: null,
          headRefName: null,
          title: null,
          displayName: "TEA-Core/Trading-Signal-Platform#3124",
          cachedState: "open",
          lastErrorCode: null,
          reviewDecision: null,
        };
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([{ ...openPr }, { ...pr2 }]);
        ghFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url.includes("/pulls/274") || url.includes("/pulls/3124")) {
            return new Response(JSON.stringify({ state: "open" }), { status: 200 });
          }
          if (url === "https://api.github.com/graphql") {
            const variables = (JSON.parse(String(init?.body)) as {
              variables: { number: number };
            }).variables;
            const decision = variables.number === 274 ? "CHANGES_REQUESTED" : "APPROVED";
            return new Response(
              JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: decision } } } }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({}), { status: 404 });
        });
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
        expect(result.allowed).toBe(false);
        expect(result.skipReason).toBe("open_linked_prs_changes_requested:1");
        expect(result.reason).toContain("TEA-Core/paperclip-agent-tools#274");
        expect(result.reason).not.toContain("Trading-Signal-Platform#3124");
        expect(logActivity).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            action: "issue.done_transition_guard_skipped",
            details: expect.objectContaining({
              reason: "open_linked_prs_changes_requested:1",
              skipReason: "open_linked_prs_changes_requested:1",
              prs: "TEA-Core/paperclip-agent-tools#274",
            }),
          }),
        );
      });
    });

    it("does NOT block on an unhydrated linked PR (cachedState null) — a bare URL mention must not freeze done under the 401", async () => {
      // externalObjects rows are inserted from a URL mention with `data` NULL and are
      // hydrated later by a GitHub API refresh — the same call that 401s under
      // SUP-13038. If an unhydrated row counted as open, merely linking any PR
      // (even an already-merged one) would permanently block `done`.
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: null },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/repos/TEA-Core/paperclip/pulls/279")) {
          return new Response(JSON.stringify({ state: "closed" }), { status: 200 });
        }
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.reason).not.toContain("open linked PR");
    });

    it("emits unhydrated_linked_prs:<n> skipReason when linked PR row has cachedState null and hydration is not possible (no token)", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: null },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipReason).toMatch(/unhydrated_linked_prs:1/);
    });

    it("emits unhydrated_linked_prs:<n> skipReason when linked PR row has cachedState null and hydration fails", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: null },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/repos/TEA-Core/paperclip/pulls/279")) {
          throw new Error("network error");
        }
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipReason).toMatch(/unhydrated_linked_prs:1/);
    });

    it("does not emit unhydrated_linked_prs skipReason when cachedState is closed", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: "closed" },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 }));
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipReason).toBeNull();
    });

    it("does not emit unhydrated_linked_prs skipReason when cachedState is merged", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: "merged" },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 }));
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipReason).toBeNull();
    });

    it("best-effort hydration updates cachedState from null to closed and clears skipReason", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: null },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/repos/TEA-Core/paperclip/pulls/279")) {
          return new Response(JSON.stringify({ state: "closed" }), { status: 200 });
        }
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipReason).toBeNull();
    });

    it("best-effort hydration updates cachedState from null to open and blocks transition", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: null },
      ]);
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/repos/TEA-Core/paperclip/pulls/279")) {
          return new Response(JSON.stringify({ state: "open" }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("1 open linked PR");
      expect(result.reason).toContain("TEA-Core/paperclip#279");
    });

    it("skipReason survives through the branch-not-ahead fail-open path", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: null },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(0);
      expect(result.skipReason).toMatch(/unhydrated_linked_prs:1/);
    });

    it("skipReason survives through the merged-PR fail-open path", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: null },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 1 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([{ merged: true, merged_at: "2026-08-13T12:00:00Z" }]), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.reason).toContain("merged PR");
      expect(result.skipReason).toMatch(/unhydrated_linked_prs:1/);
    });

    it("skipReason survives through the branch-ahead-without-merged-PR path", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: null },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([{ merged: false, merged_at: null }]), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("deliver.sh");
      expect(result.skipReason).toMatch(/unhydrated_linked_prs:1/);
    });

    it("blocks only the positively-open PRs when the linked set mixes hydrated and unhydrated rows", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: null },
        { id: "pr-2", owner: "TEA-Core", repo: "paperclip-agent-tools", number: 274, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip-agent-tools#274", cachedState: "open" },
      ]);
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("1 open linked PR");
      expect(result.reason).toContain("TEA-Core/paperclip-agent-tools#274");
      expect(result.reason).not.toContain("#279");
    });

    it("allows transition when linked PR set is empty (existing green path)", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 }));
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(0);
    });

    it("no-deliverable-head override still allows transition with open linked PRs present", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip-agent-tools", number: 274, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip-agent-tools#274", cachedState: "open" },
      ]);
      const override: DoneTransitionOverride = { disposition: "upstream-equivalent-fix-no-deliverable-head", reason: "Tier 1" };
      const result = await evaluateDoneTransitionGuard(mockDb, issue, override);
      expect(result.allowed).toBe(true);
      expect(result.reason).toContain("upstream-equivalent-fix-no-deliverable-head");
    });

    it("waives only the head check for a no-ladder card: child-delivery-parent-close closes over open linked PRs (SUP-12850/SUP-14470 shapes stay lawful, AC4 / SUP-14878)", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 274, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#274", cachedState: "open", lastErrorCode: null },
      ]);
      // No execution policy, no laddered children: mechanism A count=0,
      // mechanism D not armed. The disposition reaches the head zone and waives
      // the open-PR / branch-ahead checks — it is the disposition's only job now.
      const result = await evaluateDoneTransitionGuard(
        mockDb,
        { ...issue, executionPolicy: null, executionState: null },
        { disposition: "child-delivery-parent-close", reason: "children merged; parent is the rollout record" },
      );
      expect(result.allowed).toBe(true);
      expect(result.reason).toContain("Override accepted: child-delivery-parent-close");
      // The head check was waived before any PR resolution or GitHub call.
      expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
      expect(ghFetchMock).not.toHaveBeenCalled();
      // The waiver receipt IS written; no refusal audit row is.
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_override",
          details: expect.objectContaining({ disposition: "child-delivery-parent-close" }),
        }),
      );
      expect(logActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_null_policy_refused" }),
      );
    });
  });

  describe("stale cached 'open' under credential gap (SUP-13234)", () => {
    it("fails open when no token is configured and the last refresh errored github_auth_required", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 300, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#300", cachedState: "open", lastErrorCode: "github_auth_required" },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.reason).toContain("No resolvable");
      expect(result.skipReason).toContain("stale_open_unverifiable:1");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("fails open when token resolution throws and the last refresh errored github_auth_required", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 300, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#300", cachedState: "open", lastErrorCode: "github_auth_required" },
      ]);
      mockResolveGitHubToken.mockRejectedValue(new Error("github_auth_required"));
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipReason).toContain("stale_open_unverifiable:1");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("still blocks a cached 'open' PR without a token when the last refresh succeeded (lastErrorCode null)", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 300, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#300", cachedState: "open", lastErrorCode: null },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("1 open linked PR");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("blocks only the re-verifiable open PR in a mixed set under a credential gap", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 300, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#300", cachedState: "open", lastErrorCode: "github_auth_required" },
        { id: "pr-2", owner: "TEA-Core", repo: "paperclip-agent-tools", number: 274, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip-agent-tools#274", cachedState: "open", lastErrorCode: null },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("1 open linked PR");
      expect(result.reason).toContain("TEA-Core/paperclip-agent-tools#274");
      expect(result.reason).not.toContain("paperclip#300");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("writes issue.done_transition_guard_failed_open audit on the stale-open fail-open path", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 300, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#300", cachedState: "open", lastErrorCode: "github_auth_required" },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_failed_open",
          details: expect.objectContaining({
            reason: "stale_open_unverifiable:1",
            prs: "TEA-Core/paperclip#300",
          }),
        }),
      );
    });
  });

  describe("stale 'open' re-hydration with token (SUP-13234)", () => {
    it("unblocks when re-hydration shows the cached-'open' PR was merged since the last refresh", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 300, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#300", cachedState: "open", lastErrorCode: "github_auth_required" },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/repos/TEA-Core/paperclip/pulls/300")) {
          return new Response(JSON.stringify({ state: "closed", merged: true }), { status: 200 });
        }
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(0);
      expect(result.reason).not.toContain("open linked PR");
    });

    it("keeps blocking when re-hydration confirms the PR is still open", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 300, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#300", cachedState: "open", lastErrorCode: null },
      ]);
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/repos/TEA-Core/paperclip/pulls/300")) {
          return new Response(JSON.stringify({ state: "open" }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("1 open linked PR");
      expect(result.reason).toContain("TEA-Core/paperclip#300");
    });

    it("fails open when re-hydration 401s and the last refresh errored github_auth_required", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 300, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#300", cachedState: "open", lastErrorCode: "github_auth_required" },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/repos/TEA-Core/paperclip/pulls/300")) {
          return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipReason).toContain("stale_open_unverifiable:1");
    });
  });

  describe("no repo context", () => {
    it("allows transition when no execution workspace or project context exists", async () => {
      setupDbMock({});
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.reason).toContain("No resolvable");
    });
  });

  describe("branch not ahead", () => {
    it("allows transition when ahead_by is 0", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 }));
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(0);
    });
  });

  describe("branch ahead with merged PR", () => {
    it("allows transition when branch is ahead and has a merged PR", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 1 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([{ merged: true, merged_at: "2026-08-13T12:00:00Z" }]), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(1);
      expect(result.reason).toContain("merged PR");
    });
  });

  describe("branch ahead without merged PR", () => {
    it("rejects transition with 409 when branch is ahead and has no merged PR", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([{ merged: false, merged_at: null }]), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.aheadBy).toBe(3);
      expect(result.reason).toContain("deliver.sh");
      expect(result.reason).toContain("3");
    });

    it("allows a DECISION-CARRYING transition past an ahead branch with no merged PR (SUP-13290)", async () => {
      // Same deadlock shape as open linked PRs, firing when the open PR is
      // unlinked/unhydrated: the approval that arms the merge must not be
      // blocked by the unmerged branch it is approving.
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([{ merged: false, merged_at: null }]), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.aheadBy).toBe(3);
      expect(result.reason).toContain("arms the merge");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "ahead_by_no_merged_pr_decision_carried:3",
            skipReason: "ahead_by_no_merged_pr_decision_carried:3",
          }),
        }),
      );
    });
  });

  describe("foreign workspace branch (SUP-13337)", () => {
    // The workspace branch belongs to a different issue (shared/inherited worktree,
    // merge-X card, corrective child on a parent branch): the branch's own
    // ahead/merged state must not pass or fail THIS issue's `done`.
    const foreignBranch = "SUP-99999-other-issue-branch";

    it("blocks when the branch is foreign and neither commits nor merged PRs are attributable to the issue (allowed:false naming branch and identifier)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
      });
      mockGitProbe("5", "0", " M server/src/x.ts");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.aheadBy).toBe(3);
      expect(result.branch).toBe(foreignBranch);
      expect(result.reason).toContain(foreignBranch);
      expect(result.reason).toContain("SUP-12345");
      expect(result.reason).toContain("deliver.sh");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "foreign_workspace_branch",
            skipReason: `foreign_workspace_branch:${foreignBranch}:SUP-12345`,
            branch: foreignBranch,
            attributableCommitCount: 0,
            mergedPrCount: 0,
            worktreeDirty: true,
          }),
        }),
      );
    });

    it("allows the no-repo-deliverable close when the foreign branch owns no commits, no merged PR, and the issue's worktree is clean (SUP-13873)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
      });
      mockGitProbe("5", "0", "");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
        }
        if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
          return new Response(JSON.stringify({ default_branch: "fold/tea-patches-v2026.722.0" }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.aheadBy).toBe(3);
      expect(result.branch).toBe(foreignBranch);
      expect(result.reason).toContain(foreignBranch);
      expect(result.reason).toContain("SUP-12345");
      expect(result.reason).toContain("no repo deliverable is owed");
      expect(result.skipReason).toContain(`foreign_workspace_branch:${foreignBranch}:SUP-12345`);
      expect(result.skipReason).toContain("no_repo_deliverable_clean_worktree:SUP-12345");
    });

    it("blocks the no-repo-deliverable close when the issue's worktree holds uncommitted work (owed diff)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
      });
      mockGitProbe("5", "0", "?? server/docs/design/SPEC-draft.md");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain(foreignBranch);
      expect(result.reason).toContain("SUP-12345");
      expect(result.reason).toContain("uncommitted work");
      expect(result.reason).toContain("deliver.sh");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "foreign_workspace_branch",
            worktreeDirty: true,
          }),
        }),
      );
    });

    const foreignCompareFetch = async (url: string) => {
      if (url.includes("/compare/")) {
        return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
      }
      if (url.includes("/search/issues")) {
        return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    it("refuses, instead of failing open, when the foreign-branch attribution probe cannot run safely (SUP-23163)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
      });
      mockGitProbe("5", "0", "");
      ghFetchMock.mockImplementation(foreignCompareFetch);
      const result = await withInheritedObjectDirectory(() => evaluateDoneTransitionGuard(mockDb, issue, null));
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.mechanism).toBe("delivery");
      expect(result.reason).toContain("attribution probe");
      expect(result.reason).toContain("GIT_OBJECT_DIRECTORY");
      expect(result.skipReason).toContain(`foreign_workspace_branch:${foreignBranch}:SUP-12345`);
      expect(result.skipReason).toContain("legacy_worktree_probe_unverified:attribution");
    });

    it("refuses, instead of failing open, when the foreign-branch worktree status probe cannot run safely (SUP-23163)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
      });
      mockExecFile.mockImplementation(
        (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
          if (args.includes("ls-files")) {
            cb(null, `H 160000 ${"b".repeat(40)} 0\tvendor-link\0`);
            return;
          }
          if (answerSnapshotStatusCall(args, cb)) return;
          if (args.includes("status")) {
            cb(null, "");
            return;
          }
          cb(null, args.includes("--grep") ? "0" : "5");
        },
      );
      ghFetchMock.mockImplementation(foreignCompareFetch);
      const submoduleTarget = mkdtempSync(path.join(os.tmpdir(), "paperclip-guard-submodule-"));
      mkdirSync(path.join(submoduleTarget, "sub"));
      writeFileSync(path.join(submoduleTarget, "sub", ".git"), "gitdir: elsewhere\n");
      const link = path.join(snapshotProbeGitDir, "vendor-link");
      symlinkSync(path.join(submoduleTarget, "sub"), link);
      let result: Awaited<ReturnType<typeof evaluateDoneTransitionGuard>>;
      try {
        result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      } finally {
        rmSync(link, { force: true });
        rmSync(submoduleTarget, { recursive: true, force: true });
      }
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("worktree status probe");
      expect(result.reason).toContain("reached through a symlink");
      expect(result.reason).not.toContain("Retry");
      expect(result.skipReason).toContain("legacy_worktree_probe_unverified:status");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({ reason: "legacy_worktree_probe_unverified:status" }),
        }),
      );
    });

    it("refuses, naming the bound, when the foreign-branch worktree holds more than 64 initialized submodules (SUP-23163)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
      });
      const top = realpathSync(mkdtempSync(path.join(os.tmpdir(), "paperclip-guard-submodules-")));
      const names = Array.from({ length: 65 }, (_, i) => `lib${i}`);
      for (const name of names) {
        mkdirSync(path.join(top, name));
        writeFileSync(path.join(top, name, ".git"), "gitdir: elsewhere\n");
      }
      const measured: string[] = [];
      mockExecFile.mockImplementation(
        (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
          const dir = args[args.indexOf("-C") + 1] ?? "";
          const tree = dir.startsWith(`${top}${path.sep}`) ? dir : top;
          if (args.includes("--show-object-format")) {
            if (tree !== top) measured.push(tree);
            cb(null, `${tree}\n${tree}\n${tree}\nsha1\n`);
            return;
          }
          if (args.includes("HEAD^{commit}")) {
            cb(null, `${"a".repeat(40)}\n`);
            return;
          }
          if (args.includes("ls-files")) {
            cb(null, tree === top ? names.map((name) => `H 160000 ${"b".repeat(40)} 0\t${name}\0`).join("") : "");
            return;
          }
          if (args.includes("status")) {
            cb(null, "");
            return;
          }
          cb(null, args.includes("--grep") ? "0" : "5");
        },
      );
      ghFetchMock.mockImplementation(foreignCompareFetch);
      let result: Awaited<ReturnType<typeof evaluateDoneTransitionGuard>>;
      try {
        result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      } finally {
        rmSync(top, { recursive: true, force: true });
      }
      expect(measured).toHaveLength(64);
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("more than 64 initialized submodules");
      expect(result.reason).not.toMatch(/retry/i);
      expect(result.skipReason).toContain("legacy_worktree_probe_unverified:status");
    });

    it("fails open when the foreign-branch worktree status probe cannot be measured (SUP-13873)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
      });
      mockExecFile.mockImplementation(
        (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
          if (args.includes("status")) {
            cb(new Error("git status failed"), "");
            return;
          }
          cb(null, args.includes("--grep") ? "0" : "5");
        },
      );
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain(`foreign_workspace_branch:${foreignBranch}:SUP-12345`);
      expect(result.skipReason).toContain("foreign_workspace_branch_status_probe_failed");
    });

    it("allows when the foreign branch carries at least one commit attributable to the issue (shared branch still passes)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
      });
      mockGitProbe("5", "1");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.aheadBy).toBe(3);
      expect(result.reason).toContain(foreignBranch);
      expect(result.reason).toContain("SUP-12345");
      expect(result.skipReason).toContain(`foreign_workspace_branch:${foreignBranch}:SUP-12345`);
      expect(ghFetchMock.mock.calls.some(([url]) => String(url).includes("/search/issues"))).toBe(false);
    });

    it("allows when the foreign branch has no attributable commits but a merged PR linked to the issue references it", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
        issueWorkProducts: [{ provider: "github", status: "merged", externalId: "TEA-Core/paperclip#8", url: null, metadata: null, ...BOARD_LINK_AUTHOR }],
      });
      mockGitProbe("5", "0");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({
            total_count: 2,
            items: [{ number: 7, title: "Land SUP-12345", body: null }, { number: 8, title: "Follow-up", body: "Refs SUP-12345" }],
          }), { status: 200 });
        }
        if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
          return new Response(JSON.stringify({ default_branch: "fold/tea-patches-v2026.722.0" }), { status: 200 });
        }
        if (/\/pulls\/[78]$/.test(url)) {
          return new Response(JSON.stringify({ merged: true, base: { ref: "fold/tea-patches-v2026.722.0" }, head: { ref: "fm/shared-carrier" } }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("PR TEA-Core/paperclip#8 is linked to SUP-12345");
      expect(result.skipReason).toContain(`foreign_workspace_branch:${foreignBranch}:SUP-12345`);
      expect(result.skipReason).toContain("merged_pr_attribution:linked:TEA-Core/paperclip#8");
    });

    describe("card-id attribution blind spots (SUP-25717)", () => {
      // The measured shape: the PR merged minutes before the close, carries no
      // textual card reference, and its work-product row is registered only
      // after the close.
      const defaultBranch = "fold/tea-patches-v2026.722.0";
      const mergedPull = { number: 1316, merged: true, merged_at: "2026-11-29T11:56:17Z", base: { ref: defaultBranch } };
      // Every merged-PR search hit resolves to a PR merged into `prBase` (the
      // default branch unless a test says otherwise) with `prDetail` merged over
      // that detail. The repository endpoint reports `liveDefault` as the live
      // default branch; null makes it fail.
      const routes = (
        pulls: unknown[],
        search: (url: string) => unknown = () => ({ total_count: 0, items: [] }),
        prBase = defaultBranch,
        liveDefault: string | null = defaultBranch,
        prDetail: Record<string, unknown> | ((prNumber: number) => Record<string, unknown>) = {},
      ) =>
        ghFetchMock.mockImplementation(async (url: string) => {
          if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
          if (url.includes("/pulls?")) return new Response(JSON.stringify(pulls), { status: 200 });
          if (url.includes("/search/issues")) return new Response(JSON.stringify(search(url)), { status: 200 });
          if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
            return liveDefault === null
              ? new Response("upstream error", { status: 502 })
              : new Response(JSON.stringify({ default_branch: liveDefault }), { status: 200 });
          }
          const detail = /\/pulls\/(\d+)$/.exec(url);
          if (detail) {
            const extra = typeof prDetail === "function" ? prDetail(Number(detail[1])) : prDetail;
            return new Response(JSON.stringify({ number: Number(detail[1]), merged: true, base: { ref: prBase }, ...extra }), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 404 });
        });
      // SUP-25777: a merged PR naming the card counts only from a head branch
      // that names the card or when it is linked to the card.
      const ownBranchHead = { head: { ref: "SUP-12345-per-run-usage" } };

      it("attributes a branch named with the normalized card id to the card and accepts its merged PR", async () => {
        const branch = "fm/paperclip-sup12345-per-run-usage";
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: branch })] });
        mockGitProbe("5", "0", "");
        routes([{ ...mergedPull, number: 1311 }]);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(true);
        expect(result.landingVerified).toBe(true);
        expect(result.reason).toContain("has a merged PR");
        expect(result.skipReason ?? "").not.toContain("foreign_workspace_branch");
        expect(result.skipReason ?? "").not.toContain("no_repo_deliverable_clean_worktree");
      });

      it("does not assert no_repo_deliverable when the workspace branch's PR merged before its work product was registered", async () => {
        const branch = "fm/paperclip-per-run-usage";
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: branch })] });
        mockGitProbe("5", "0", "");
        routes([mergedPull]);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(true);
        expect(result.reason).toContain("TEA-Core/paperclip#1316");
        expect(result.reason).not.toContain("no repo deliverable is owed");
        expect(result.skipReason).not.toContain("no_repo_deliverable_clean_worktree");
        expect(result.skipReason).toContain("attribution_pending:branch_merged_pr:TEA-Core/paperclip#1316");
        expect(result.skipReason).toContain("attribution_sources:");
      });

      it("does not assert no_repo_deliverable when the card has a registered PR work product the text probes cannot see", async () => {
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
          issueWorkProducts: [{ provider: "github", status: "merged", metadata: { repository: "TEA-Core/paperclip", prNumber: 1316 } }],
        });
        mockGitProbe("5", "0", "");
        routes([]);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(true);
        expect(result.skipReason).not.toContain("no_repo_deliverable_clean_worktree");
        expect(result.skipReason).toContain("attribution_pending:pr_work_products:1");
      });

      it("names every attribution source it consulted when it does conclude no repo deliverable is owed", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", "");
        routes([]);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(true);
        expect(result.skipReason).toContain("no_repo_deliverable_clean_worktree:SUP-12345");
        expect(result.skipReason).toContain(
          "attribution_sources:branch_name=0,commit_messages=0,merged_pr_text=0,linked_merged_prs=0,pr_work_products=0,branch_merged_pr=0",
        );
        expect(result.reason).toContain("Attribution sources consulted");
      });

      it("does not conclude no repo deliverable is owed when the branch merged-PR probe cannot be measured", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", "");
        ghFetchMock.mockImplementation(async (url: string) => {
          if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
          if (url.includes("/search/issues")) return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
          if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
            return new Response(JSON.stringify({ default_branch: "fold/tea-patches-v2026.722.0" }), { status: 200 });
          }
          return new Response("upstream error", { status: 502 });
        });
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(true);
        expect(result.skipped).toBe(true);
        expect(result.skipReason).not.toContain("no_repo_deliverable_clean_worktree");
        expect(result.skipReason).toContain("foreign_workspace_branch_probe_failed:branch_merged_pr");
      });

      it("attributes a merged PR whose title or body carries only the compact card id", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", "");
        routes([], (url) =>
          url.includes("sup12345")
            ? { total_count: 2, items: [{ number: 7, title: "Per-run usage (sup12345)", body: null }, { number: 8, title: "sup123456 other card", body: "" }] }
            : { total_count: 0, items: [] },
          defaultBranch,
          defaultBranch,
          ownBranchHead,
        );
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(true);
        expect(result.reason).toContain("1 merged PR references SUP-12345");
      });

      it.each([
        ["SUP-12345", true],
        ["sup-12345", true],
        ["fm/paperclip-sup12345-per-run-usage", false],
        ["sup_12345", true],
        ["fix 12345 usage", true],
        ["feat(SUP-12345): usage", true],
        ["SUP-123456", false],
        ["sup-1234", false],
        ["xsup12345", false],
        ["v12345", false],
        ["112345", false],
      ])("textReferencesIssueIdentifier(%j, SUP-12345) is %s", (text, expected) => {
        expect(textReferencesIssueIdentifier(text, "SUP-12345")).toBe(expected);
      });

      it.each([
        ["SUP-25491", "SUP-25491", true],
        ["sup25491", "SUP-25491", true],
        ["fm/paperclip-sup25491-x", "SUP-25491", false],
        ["TSP-SUP-25491", "SUP-25491", false],
        ["Refs TSP-SUP-25491 upstream", "SUP-25491", false],
        ["fm/25491-per-run-usage", "SUP-25491", false],
        ["SUP-25491.", "SUP-25491", true],
        ["(25491)", "SUP-25491", true],
        ["landed 25491 usage", "SUP-25491", true],
        ["TSP-25491", "SUP-25491", false],
        ["tsp25491", "SUP-25491", false],
        ["fm/tsp-25491-x", "SUP-25491", false],
        ["#25491", "SUP-25491", false],
        ["bump v2.25491", "SUP-25491", false],
        ["see /25491/", "SUP-25491", false],
        ["https://github.com/o/r/pull/25491/files", "SUP-25491", false],
        ["SUP-25491x", "SUP-25491", false],
        ["sup25491x", "SUP-25491", false],
        ["25491x", "SUP-25491", false],
        ["125491", "SUP-25491", false],
        ["SUP-42", "SUP-42", true],
        ["fix sup42", "SUP-42", true],
        ["fm/sup42-fix", "SUP-42", false],
        ["v1.42", "SUP-42", false],
        ["node 22.42", "SUP-42", false],
        ["fix/issue-42", "SUP-42", false],
        ["42", "SUP-42", false],
        ["release 2026-25491-11", "SUP-25491", false],
        ["fm/2026-25491-x", "SUP-25491", false],
        ["build_25491", "SUP-25491", false],
        ["--25491", "SUP-25491", false],
        ["#SUP-25491", "SUP-25491", true],
        [" #SUP-25491", "SUP-25491", true],
        ["see #SUP-25491 for usage", "SUP-25491", true],
        ["first line\n#sup25491", "SUP-25491", true],
        ["x#SUP-25491", "SUP-25491", false],
        ["(#SUP-25491)", "SUP-25491", false],
        ["?a=SUP-25491", "SUP-25491", false],
        ["see ?a=SUP-25491", "SUP-25491", false],
        [".SUP-25491", "SUP-25491", false],
        ["x.SUP-25491", "SUP-25491", false],
        ["see /issues/SUP-25491", "SUP-25491", false],
        ["http://paperclip.internal:3101/SUP/issues/SUP-25491", "SUP-25491", true],
        ["tsp/SUP-25491-root-cause", "SUP-25491", false],
        ["XSUP-25491", "SUP-25491", false],
        ["1SUP-25491", "SUP-25491", false],
        ["build_SUP-25491", "SUP-25491", false],
        ["see /25491/", "SUP-25491", false],
        ["(SUP-25491)", "SUP-25491", true],
        ["Refs: SUP-25491", "SUP-25491", true],
        ["paperclip-sup_25491", "SUP-25491", false],
        ["[SUP-25491] usage", "SUP-25491", true],
        ["fix(SUP-25491): usage", "SUP-25491", true],
        ["first line\nSUP-25491", "SUP-25491", true],
        ["Card: <http://paperclip.internal:3101/SUP/issues/SUP-25491>", "SUP-25491", true],
        ["[card](http://paperclip.internal:3101/SUP/issues/SUP-25491)", "SUP-25491", true],
        ["see http://paperclip.internal:3101/SUP/issues/SUP-25491.", "SUP-25491", true],
        ["http://paperclip.internal:3101/SUP/issues/SUP-25491, done", "SUP-25491", true],
        ["https://x.test/login?return=SUP-25491", "SUP-25491", false],
        ["https://x.test/page#anchor-SUP-25491", "SUP-25491", false],
        ["https://x.test/?a=1&x=SUP-25491", "SUP-25491", false],
        ["https://x.test/?return=(SUP-25491)", "SUP-25491", false],
        ["https://x.test/?return=/SUP/issues/SUP-25491", "SUP-25491", false],
        ["https://x.test/?x=sup25491", "SUP-25491", false],
        ["https://x.test/?id=25491", "SUP-25491", false],
        ["http://paperclip.internal:3101/SUP/issues/SUP-25491#comment-1", "SUP-25491", false],
        ["http://paperclip.internal:3101/SUP/issues/SUP-25491?tab=x", "SUP-25491", false],
        ["http://paperclip.internal:3101/SUP/issues/SUP-25491/documents", "SUP-25491", false],
      ])("textReferencesIssueIdentifier(%j, %s) is %s", (text, identifier, expected) => {
        expect(textReferencesIssueIdentifier(text, identifier)).toBe(expected);
      });

      it.each([
        ["(".repeat(200_000), false],
        ["/SUP/issues/".repeat(17_000), false],
        ["a(".repeat(100_000), false],
        [`${"a(".repeat(100_000)}SUP-25491)`, true],
        [`${"x".repeat(200_000)}/SUP/issues/SUP-25491`, true],
        [`${"/SUP/issues/".repeat(17_000)}?/SUP/issues/SUP-25491`, false],
      ])("matches a 200 KB unbroken token in linear time (case %#: %s)", (text, expected) => {
        const started = performance.now();
        expect(textReferencesIssueIdentifier(text, "SUP-25491")).toBe(expected);
        expect(performance.now() - started).toBeLessThan(1_000);
      });

      it.each([
        ["tsp/SUP-25491-root-cause", true],
        ["tsp/sup25491-x", true],
        ["fm/paperclip-sup25491-x", true],
        ["fm/paperclip-sup_25491-x", true],
        ["fm/tsp-sup25491-x", true],
        ["fm/2026-25491-x", false],
        ["fm/v1.sup25491-x", true],
        ["fm/#SUP-25491", true],
        ["fm/xsup25491-x", false],
        ["fm/tsp-25491-x", false],
      ])("branch name %j names SUP-25491: %s", (branch, expected) => {
        expect(textReferencesIssueIdentifier(branch, "SUP-25491", "branch")).toBe(expected);
      });

      it.each([
        ["fm/2026-12345-usage", true],
        ["fm/v1_sup12345-usage", true],
        ["fm/v1.sup12345-usage", false],
        ["tsp/SUP-12345-root-cause", false],
      ])("treats branch %j as foreign: %s", async (branch, foreign) => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: branch })] });
        mockGitProbe("5", "0", "");
        routes([]);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect((result.skipReason ?? "").includes(`foreign_workspace_branch:${branch}:SUP-12345`)).toBe(foreign);
      });

      it("treats a branch carrying another prefix's card number as foreign", async () => {
        const branch = "fm/tsp-12345-other-card";
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: branch })] });
        mockGitProbe("5", "0", "");
        routes([]);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.skipReason).toContain(`foreign_workspace_branch:${branch}:SUP-12345`);
      });

      it("rejects merged-PR hits that name the number under another prefix", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", "");
        routes([], (url) =>
          url.includes("q=") && !url.includes("%22")
            ? { total_count: 2, items: [{ number: 7, title: "TSP-12345 other card", body: null }, { number: 8, title: "see #12345", body: "" }] }
            : { total_count: 0, items: [] },
          defaultBranch,
          defaultBranch,
          ownBranchHead,
        );
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.reason).toContain("no merged PR references SUP-12345");
        expect(result.skipReason).toContain("no_repo_deliverable_clean_worktree:SUP-12345");
      });

      it("still refuses a dirty worktree whose only merged-PR hits name the number inside another token", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", " M server/src/x.ts");
        routes([], () => ({
          total_count: 6,
          items: [
            { number: 7, title: "Bump v2.12345", body: null },
            { number: 8, title: "Follow-up", body: "see https://github.com/o/r/pull/12345/files" },
            { number: 9, title: "SUP-12345x other card", body: "" },
            { number: 10, title: "rename 112345", body: "" },
            { number: 11, title: "TSP-12345 other card", body: "" },
            { number: 12, title: "see #12345", body: "" },
          ],
        }), defaultBranch, defaultBranch, ownBranchHead);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain("uncommitted work");
      });

      it("still refuses a dirty worktree whose only merged-PR hits are foreign-number matches", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", " M server/src/x.ts");
        routes([], () => ({
          total_count: 6,
          items: [
            { number: 7, title: "release 2026-12345-11", body: null },
            { number: 8, title: "build_12345 artifacts", body: "" },
            { number: 9, title: "see /12345/", body: "" },
            { number: 10, title: "bump XSUP-12345", body: "" },
            { number: 11, title: "rename 1SUP-12345", body: "" },
            { number: 12, title: "Follow-up", body: "see #12345" },
          ],
        }), defaultBranch, defaultBranch, ownBranchHead);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain("uncommitted work");
      });

      it("still refuses a dirty worktree whose only merged-PR hit names the card under another prefix", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", " M server/src/x.ts");
        routes([], () => ({
          total_count: 1,
          items: [{ number: 7, title: "Upstream port", body: "Ports TSP-SUP-12345 from the other tracker" }],
        }), defaultBranch, defaultBranch, ownBranchHead);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain("uncommitted work");
      });

      it("counts a merged PR whose body names the card only through its canonical card URL", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", " M server/src/x.ts");
        routes([], () => ({
          total_count: 1,
          items: [{ number: 7, title: "Fix usage rollup", body: "Card: http://paperclip.internal:3101/SUP/issues/SUP-12345" }],
        }), defaultBranch, defaultBranch, ownBranchHead);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(true);
        expect(result.reason).toContain("1 merged PR references SUP-12345");
      });

      it("still refuses a dirty worktree whose only merged PR naming the card merged into a non-default branch", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", " M server/src/x.ts");
        routes([], () => ({ total_count: 1, items: [{ number: 7, title: "Land SUP-12345", body: null }] }), "release/2026.12", defaultBranch, ownBranchHead);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain("uncommitted work");
      });

      it("does not count a merged PR from the branch that merged into a non-default branch", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "fm/paperclip-per-run-usage" })] });
        mockGitProbe("5", "0", "");
        routes([{ ...mergedPull, base: { ref: "release/2026.12" } }]);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.skipReason).not.toContain("attribution_pending");
        expect(result.skipReason).toContain("no_repo_deliverable_clean_worktree:SUP-12345");
        expect(result.skipReason).toContain("branch_merged_pr=0");
      });

      it.each([
        ["fold/tea-patches-v2026.722.0", 1],
        ["release/2026.12", 0],
      ])("counts a linked merged PR into %s as %i", async (baseRefName, count) => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", "");
        routes([]);
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([{
          id: "pr-1316", owner: "TEA-Core", repo: "paperclip", number: 1316, nodeId: null,
          headRefName: foreignBranch, displayName: "TEA-Core/paperclip#1316", cachedState: "closed",
          lastErrorCode: null, draft: false, merged: true, baseRefName,
        }]);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(true);
        expect(result.skipReason).toContain(`linked_merged_prs=${count}`);
        expect((result.skipReason ?? "").includes("attribution_pending:linked_merged_prs:1")).toBe(count === 1);
      });

      it("still refuses a dirty worktree whose only merged-PR hits name the card inside a URL query or fragment", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", " M server/src/x.ts");
        routes([], () => ({
          total_count: 3,
          items: [
            { number: 7, title: "Login fix", body: "see https://x.test/login?return=SUP-12345" },
            { number: 8, title: "Docs", body: "https://x.test/page#anchor-SUP-12345" },
            { number: 9, title: "Tracking", body: "https://x.test/?a=1&x=SUP-12345" },
          ],
        }));
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain("uncommitted work");
        expect(ghFetchMock.mock.calls.some(([url]) => /\/pulls\/\d+$/.test(String(url)))).toBe(false);
      });

      it("does not count a merged PR into the stored base when the live default branch differs", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", " M server/src/x.ts");
        routes([], () => ({ total_count: 1, items: [{ number: 7, title: "Land SUP-12345", body: null }] }), defaultBranch, "main", ownBranchHead);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain("uncommitted work");
      });

      it("does not count a merged PR naming the card when the live default branch cannot be read", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
        mockGitProbe("5", "0", " M server/src/x.ts");
        routes([], () => ({ total_count: 1, items: [{ number: 7, title: "Land SUP-12345", body: null }] }), defaultBranch, null);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain("uncommitted work");
        expect(result.skipReason).toContain("foreign_workspace_branch_probe_failed:merged_pr");
      });

      it("does not count a linked or branch PR into the stored base when the live default branch differs", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "fm/paperclip-per-run-usage" })] });
        mockGitProbe("5", "0", "");
        routes([mergedPull], undefined, defaultBranch, "main");
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([{
          id: "pr-1316", owner: "TEA-Core", repo: "paperclip", number: 1316, nodeId: null,
          headRefName: "fm/paperclip-per-run-usage", displayName: "TEA-Core/paperclip#1316", cachedState: "closed",
          lastErrorCode: null, draft: false, merged: true, baseRefName: defaultBranch,
        }]);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.skipReason).not.toContain("attribution_pending");
        expect(result.skipReason).toContain("linked_merged_prs=0");
        expect(result.skipReason).toContain("branch_merged_pr=0");
      });

      it("does not conclude no repo deliverable is owed when the live default branch cannot be read", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "fm/paperclip-per-run-usage" })] });
        mockGitProbe("5", "0", "");
        routes([mergedPull], undefined, defaultBranch, null);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(true);
        expect(result.skipped).toBe(true);
        expect(result.skipReason).not.toContain("no_repo_deliverable_clean_worktree");
        expect(result.skipReason).not.toContain("attribution_pending");
        expect(result.skipReason).toContain("foreign_workspace_branch_probe_failed:default_branch");
        expect(result.skipReason).toContain("linked_merged_prs=unmeasured");
      });

      describe("merged-PR attribution to the card (SUP-25777)", () => {
        const landHit = () => ({ total_count: 1, items: [{ number: 7, title: "Land SUP-12345", body: null }] });
        const sharedHead = { head: { ref: "fm/shared-carrier" } };

        it.each([
          ["a branch naming another card", { head: { ref: "SUP-99999-other-card" } }],
          ["a shared carrier branch", sharedHead],
          ["an unknown head branch", { head: null }],
        ])("still refuses a dirty worktree whose only merged PR naming the card is from %s and not linked to it", async (_label, detail) => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          mockGitProbe("5", "0", " M server/src/x.ts");
          routes([], landHit, defaultBranch, defaultBranch, detail);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(false);
          expect(result.reason).toContain("uncommitted work");
          expect(result.skipReason ?? "").not.toContain("merged_pr_attribution");
        });

        it.each([
          ["SUP-12345-per-run-usage"],
          ["fm/paperclip-sup12345-per-run-usage"],
          ["tsp/SUP-12345-root-cause"],
        ])("counts a merged PR naming the card from its own branch %s", async (headRef) => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          mockGitProbe("5", "0", " M server/src/x.ts");
          routes([], landHit, defaultBranch, defaultBranch, { head: { ref: headRef } });
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(true);
          expect(result.landingVerified).toBe(true);
          expect(result.reason).toContain("PR TEA-Core/paperclip#7 is from a branch naming SUP-12345");
          expect(result.skipReason).toContain("merged_pr_attribution:own_branch:TEA-Core/paperclip#7");
        });

        it.each([
          ["repository and PR number", { externalId: null, url: null, metadata: { repository: "TEA-Core/paperclip", prNumber: 7 } }],
          ["external id", { externalId: "TEA-Core/paperclip#7", url: null, metadata: null }],
          ["URL", { externalId: null, url: "https://github.com/TEA-Core/paperclip/pull/7", metadata: null }],
        ])("counts a merged PR naming the card from a shared branch when a PR work product links it by %s", async (_label, link) => {
          setupDbMock({
            executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
            issueWorkProducts: [{ provider: "github", status: "merged", ...link, ...BOARD_LINK_AUTHOR }],
          });
          mockGitProbe("5", "0", " M server/src/x.ts");
          routes([], landHit, defaultBranch, defaultBranch, sharedHead);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(true);
          expect(result.landingVerified).toBe(true);
          expect(result.reason).toContain("PR TEA-Core/paperclip#7 is linked to SUP-12345");
          expect(result.skipReason).toContain("merged_pr_attribution:linked:TEA-Core/paperclip#7");
        });

        it.each([
          ["another repository", { externalId: null, url: null, metadata: { repository: "TEA-Core/other", prNumber: 7 } }],
          ["another PR number", { externalId: "TEA-Core/paperclip#8", url: "https://github.com/TEA-Core/paperclip/pull/8", metadata: null }],
        ])("does not count a merged PR naming the card when the card's PR work product names %s", async (_label, link) => {
          setupDbMock({
            executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
            issueWorkProducts: [{ provider: "github", status: "merged", ...link, ...BOARD_LINK_AUTHOR }],
          });
          mockGitProbe("5", "0", " M server/src/x.ts");
          routes([], landHit, defaultBranch, defaultBranch, sharedHead);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(false);
          expect(result.reason).toContain("uncommitted work");
        });

        it.each(["closed", "failed", "archived"])("does not count a merged PR whose only link is a %s PR work product", async (status) => {
          setupDbMock({
            executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
            issueWorkProducts: [{ provider: "github", status, externalId: "TEA-Core/paperclip#7", url: null, metadata: null, ...BOARD_LINK_AUTHOR }],
          });
          mockGitProbe("5", "0", " M server/src/x.ts");
          routes([], landHit, defaultBranch, defaultBranch, sharedHead);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(false);
          expect(result.reason).toContain("uncommitted work");
        });

        it("refuses a dirty worktree when the card links cannot be read (SUP-25791)", async () => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          failWorkProductReads();
          mockGitProbe("5", "0", " M server/src/x.ts");
          routes([], landHit, defaultBranch, defaultBranch, sharedHead);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(false);
          expect(result.reason).toContain("merged-PR probe for SUP-12345 could not be measured");
          expect(result.skipReason).toContain("merged_pr_probe_failed:card_links");
        });

        it("refuses a clean worktree, instead of failing open, when the card links cannot be read (SUP-25791)", async () => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          failWorkProductReads();
          mockGitProbe("5", "0", "");
          routes([], landHit, defaultBranch, defaultBranch, sharedHead);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(false);
          expect(result.mechanism).toBe("delivery");
          expect(result.reason).toContain("the card's PR links could not be read");
          expect(result.skipReason).toContain("merged_pr_probe_failed:card_links");
          expect(result.skipReason).toContain(`foreign_workspace_branch:${foreignBranch}:SUP-12345`);
        });

        it("still counts a merged PR from the card's own branch when the card links cannot be read (SUP-25791)", async () => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          failWorkProductReads();
          mockGitProbe("5", "0", "");
          routes([], landHit, defaultBranch, defaultBranch, ownBranchHead);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(true);
          expect(result.skipReason).toContain("merged_pr_attribution:own_branch:TEA-Core/paperclip#7");
        });

        it("counts a later merged PR from the card's own branch when an earlier hit needs the unreadable card links (SUP-25791)", async () => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          failWorkProductReads();
          mockGitProbe("5", "0", "");
          routes(
            [],
            () => ({
              total_count: 2,
              items: [
                { number: 10, title: "Land SUP-12345 via fold queue", body: null },
                { number: 11, title: "Land SUP-12345", body: null },
              ],
            }),
            defaultBranch,
            defaultBranch,
            (prNumber) => (prNumber === 10 ? { head: { ref: "fold-queue" } } : ownBranchHead),
          );
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(true);
          expect(result.skipReason).toContain("merged_pr_attribution:own_branch:TEA-Core/paperclip#11");
          expect(result.skipReason).not.toContain("card_links");
        });

        it("writes a guard-skipped audit row when it refuses on unreadable card links (SUP-25791)", async () => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          failWorkProductReads();
          mockGitProbe("5", "0", "");
          routes([], landHit, defaultBranch, defaultBranch, sharedHead);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(false);
          expect(logActivity).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              action: "issue.done_transition_guard_skipped",
              details: expect.objectContaining({ reason: "merged_pr_probe_failed:card_links" }),
            }),
          );
        });

        it("still fails open on a clean worktree when the GitHub merged-PR search cannot answer (SUP-25791 keeps SUP-13199)", async () => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          mockGitProbe("5", "0", "");
          routes([], () => ({ items: "malformed" }), defaultBranch, defaultBranch, sharedHead);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(true);
          expect(result.skipReason).toContain("foreign_workspace_branch_probe_failed:merged_pr");
          expect(result.skipReason).not.toContain("card_links");
        });

        it.each([
          ["a URL on another host", { externalId: null, url: "https://gitlab.com/TEA-Core/paperclip/pull/7", metadata: null }],
          ["an external id and a URL on another host", { externalId: "TEA-Core/paperclip#7", url: "https://evil.example/TEA-Core/paperclip/pull/7", metadata: null }],
          ["a repository and PR number and a URL on another host", { externalId: null, url: "https://gitlab.com/TEA-Core/paperclip/pull/7", metadata: { repository: "TEA-Core/paperclip", prNumber: 7 } }],
          ["an external id and an unparseable URL", { externalId: "TEA-Core/paperclip#7", url: "TEA-Core/paperclip/pull/7", metadata: null }],
          ["an external id, no URL and another provider", { provider: "gitlab", externalId: "TEA-Core/paperclip#7", url: null, metadata: null }],
          ["a repository and PR number, no URL and another provider", { provider: "gitlab", externalId: null, url: null, metadata: { repository: "TEA-Core/paperclip", prNumber: 7 } }],
        ])("does not count a merged PR whose only link is a PR work product with %s (SUP-25791)", async (_label, link) => {
          setupDbMock({
            executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
            issueWorkProducts: [{ provider: "github", status: "merged", ...link, ...BOARD_LINK_AUTHOR }],
          });
          mockGitProbe("5", "0", " M server/src/x.ts");
          routes([], landHit, defaultBranch, defaultBranch, sharedHead);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(false);
          expect(result.reason).toContain("uncommitted work");
          expect(result.skipReason ?? "").not.toContain("merged_pr_attribution");
        });

        it.each([
          ["an upper-case forge host", { externalId: null, url: "https://GitHub.com/TEA-Core/paperclip/pull/7", metadata: null }],
          ["the www alias of the forge host", { externalId: null, url: "https://www.github.com/TEA-Core/paperclip/pull/7", metadata: null }],
          ["an external id and a URL on the forge host", { externalId: "TEA-Core/paperclip#7", url: "https://github.com/TEA-Core/paperclip/pull/7", metadata: null }],
        ])("counts a merged PR linked by a PR work product whose URL is on %s (SUP-25791)", async (_label, link) => {
          setupDbMock({
            executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
            issueWorkProducts: [{ provider: "github", status: "merged", ...link, ...BOARD_LINK_AUTHOR }],
          });
          mockGitProbe("5", "0", " M server/src/x.ts");
          routes([], landHit, defaultBranch, defaultBranch, sharedHead);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(true);
          expect(result.skipReason).toContain("merged_pr_attribution:linked:TEA-Core/paperclip#7");
        });

        describe("mention link provenance (SUP-25804 rule 3)", () => {
          const reviewerAgentId = "99999999-9999-4999-8999-999999999999";
          const assigneeAgentId = "88888888-8888-4888-8888-888888888888";
          const reviewedIssue = {
            ...issue,
            executionPolicy: {
              stages: [{ type: "review", participants: [{ agentId: reviewerAgentId }] }],
            },
          };
          const mention = (sourceKind: string) => ({ externalId: "TEA-Core/paperclip#pull/7", sourceKind, sourceRecordId: "source-1" });
          const wrote = (userId: string | null, agentId: string | null, derivedAgentId: string | null = null) =>
            ({ id: "source-1", authorUserId: userId, authorAgentId: agentId, derivedAuthorAgentId: derivedAgentId });
          const revised = (userId: string | null, agentId: string | null, runId: string | null = null) =>
            ({ documentId: "source-1", createdByUserId: userId, createdByAgentId: agentId, createdByRunId: runId });
          const postedByRun = { ...wrote("local-board", null), createdByRunId: "run-1" };
          const runBy = (agentId: string) => [{ id: "run-1", agentId }];

          async function closeWithMention(seed: Parameters<typeof setupDbMock>[0]) {
            setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })], ...seed });
            mockGitProbe("5", "0", " M server/src/x.ts");
            routes([], landHit, defaultBranch, defaultBranch, sharedHead);
            mockResolveLinkedPullRequestsWithState.mockResolvedValue([{
              id: "pr-7", owner: "TEA-Core", repo: "paperclip", number: 7, nodeId: null,
              headRefName: "fm/shared-carrier", displayName: "TEA-Core/paperclip#7", cachedState: "closed",
              lastErrorCode: null, draft: false, merged: true, baseRefName: defaultBranch,
            }]);
            return evaluateDoneTransitionGuard(mockDb, reviewedIssue, null);
          }

          it.each([
            ["a board user's comment", { prMentions: [mention("comment")], mentionSourceComments: [wrote("board-user-1", null)] }],
            ["a review-stage agent's comment", { prMentions: [mention("comment")], mentionSourceComments: [wrote(null, reviewerAgentId)] }],
            ["a document a board user and a reviewer wrote", { prMentions: [mention("document")], mentionSourceRevisions: [revised("board-user-1", null), revised(null, reviewerAgentId)] }],
            ["a reviewer run's comment posted as local-board", { prMentions: [mention("comment")], mentionSourceComments: [postedByRun], heartbeatRuns: runBy(reviewerAgentId) }],
          ])("counts a merged PR mentioned by %s", async (_label, seed) => {
            const result = await closeWithMention(seed);
            expect(result.allowed).toBe(true);
            expect(result.skipReason).toContain("merged_pr_attribution:linked:TEA-Core/paperclip#7");
          });

          it.each([
            ["a non-reviewer assignee's comment", { prMentions: [mention("comment")], mentionSourceComments: [wrote(null, assigneeAgentId)] }],
            ["a user-authored comment derived to a non-reviewer agent", { prMentions: [mention("comment")], mentionSourceComments: [wrote("local-board", null, assigneeAgentId)] }],
            ["a comment with no author", { prMentions: [mention("comment")], mentionSourceComments: [wrote(null, null)] }],
            ["a comment that cannot be found", { prMentions: [mention("comment")], mentionSourceComments: [] }],
            ["a document a non-reviewer agent also wrote", { prMentions: [mention("document")], mentionSourceRevisions: [revised(null, assigneeAgentId), revised("board-user-1", null)] }],
            ["a document with no revisions", { prMentions: [mention("document")], mentionSourceRevisions: [] }],
            ["the description, whose author is not recorded", { prMentions: [{ ...mention("description"), sourceRecordId: null }] }],
            ["an assignee run's comment posted as local-board before the thread is listed", { prMentions: [mention("comment")], mentionSourceComments: [postedByRun], heartbeatRuns: runBy(assigneeAgentId) }],
            ["a comment attributed to a run that cannot be found", { prMentions: [mention("comment")], mentionSourceComments: [postedByRun], heartbeatRuns: [] }],
            ["a document an assignee run revised as a board user", { prMentions: [mention("document")], mentionSourceRevisions: [revised("local-board", null, "run-1")], heartbeatRuns: runBy(assigneeAgentId) }],
          ])("does not count a merged PR mentioned only by %s", async (_label, seed) => {
            const result = await closeWithMention(seed);
            expect(result.allowed).toBe(false);
            expect(result.reason).toContain("uncommitted work");
            expect(result.skipReason ?? "").not.toContain("merged_pr_attribution");
          });
        });

        describe("implementer in the review pool (SUP-25804 rule 3)", () => {
          const implementerId = "88888888-8888-4888-8888-888888888888";
          const reviewerId = "99999999-9999-4999-8999-999999999999";
          const otherAgentId = "77777777-7777-4777-8777-777777777777";
          const stageId = "11111111-2222-4333-8444-555555555555";
          const executionPolicy = {
            stages: [{ id: stageId, type: "review", participants: [{ agentId: implementerId }, { agentId: reviewerId }] }],
          };
          const agentPrincipal = (agentId: string) => ({ type: "agent", agentId, userId: null });
          const reviewing = (returnAssignee: string, deliveryAuthor: string | null = null) => ({
            assigneeAgentId: reviewerId,
            executionState: {
              status: "pending",
              currentStageId: stageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: agentPrincipal(reviewerId),
              returnAssignee: agentPrincipal(returnAssignee),
              deliveryAuthor: deliveryAuthor ? agentPrincipal(deliveryAuthor) : null,
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          });
          const cards = [
            ["the return assignee", reviewing(implementerId)],
            ["the delivery author behind another return assignee", reviewing(otherAgentId, implementerId)],
            ["the assignee of a completed ladder with no return assignee", {
              assigneeAgentId: implementerId,
              executionState: {
                ...reviewing(implementerId).executionState,
                status: "completed",
                currentStageId: null,
                currentStageIndex: null,
                currentStageType: null,
                currentParticipant: null,
                returnAssignee: null,
                completedStageIds: [stageId],
              },
            }],
          ] as const;
          const linkedBy = {
            "work product": (userId: string | null, agentId: string | null) => ({
              issueWorkProducts: [{
                provider: "github", status: "merged", externalId: "TEA-Core/paperclip#7", url: null, metadata: null,
                authorType: agentId ? "agent" : "user", authorUserId: userId, authorAgentId: agentId,
              }],
            }),
            comment: (userId: string | null, agentId: string | null) => ({
              prMentions: [{ externalId: "TEA-Core/paperclip#pull/7", sourceKind: "comment", sourceRecordId: "source-1" }],
              mentionSourceComments: [{ id: "source-1", authorUserId: userId, authorAgentId: agentId, derivedAuthorAgentId: null }],
            }),
          };

          async function closeCard(card: (typeof cards)[number][1], seed: Parameters<typeof setupDbMock>[0]) {
            setupDbMock({
              executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
              issueExecutionDecisions: [{ stageId, outcome: "approved", actorAgentId: reviewerId, createdAt: new Date() }],
              ...seed,
            });
            mockGitProbe("5", "0", " M server/src/x.ts");
            routes([], landHit, defaultBranch, defaultBranch, sharedHead);
            mockResolveLinkedPullRequestsWithState.mockResolvedValue([{
              id: "pr-7", owner: "TEA-Core", repo: "paperclip", number: 7, nodeId: null,
              headRefName: "fm/shared-carrier", displayName: "TEA-Core/paperclip#7", cachedState: "closed",
              lastErrorCode: null, draft: false, merged: true, baseRefName: defaultBranch,
            }]);
            return evaluateDoneTransitionGuard(mockDb, { ...issue, executionPolicy, ...card }, null);
          }

          describe.each(["work product", "comment"] as const)("linking by %s", (kind) => {
            it.each(cards)("does not count the link of %s", async (_label, card) => {
              const result = await closeCard(card, linkedBy[kind](null, implementerId));
              expect(result.allowed).toBe(false);
              expect(result.reason).toContain("uncommitted work");
              expect(result.skipReason ?? "").not.toContain("merged_pr_attribution");
            });

            it.each([
              ["the seated reviewer", null, reviewerId],
              ["a board user", "board-user-1", null],
            ])("counts the link of %s", async (_label, userId, agentId) => {
              const result = await closeCard(reviewing(implementerId), linkedBy[kind](userId, agentId));
              expect(result.allowed).toBe(true);
              expect(result.skipReason).toContain("merged_pr_attribution:linked:TEA-Core/paperclip#7");
            });
          });
        });

        // SUP-25804 rule 3: a work-product link counts for merged-PR
        // attribution only when a board user or a reviewer added it. Rows
        // with no provenance (pre-column rows, system-recorded deliveries,
        // imports) never count — the conservative NULL decision, no backfill.
        describe("link provenance (SUP-25804 rule 3)", () => {
          const reviewerStageId = "11111111-2222-4333-8444-555555555555";
          const reviewerAgentId = "99999999-9999-4999-8999-999999999999";
          const foreignAgentId = "88888888-8888-4888-8888-888888888888";
          const link = { externalId: "TEA-Core/paperclip#7", url: null, metadata: null };
          const reviewerIssue = {
            ...issue,
            executionPolicy: {
              mode: "normal",
              commentRequired: true,
              stages: [{
                id: reviewerStageId,
                type: "review",
                approvalsNeeded: 1,
                participants: [{ id: "participant-1", agentId: reviewerAgentId }],
              }],
            },
            executionState: {
              status: "completed",
              currentStageId: null,
              currentStageIndex: null,
              currentStageType: null,
              currentParticipant: null,
              returnAssignee: null,
              completedStageIds: [reviewerStageId],
              skippedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          };

          it.each([
            ["no recorded author", { authorType: null, authorUserId: null, authorAgentId: null }],
            ["an agent with no id", { authorType: "agent", authorUserId: null, authorAgentId: null }],
            ["an agent that is not a reviewer", { authorType: "agent", authorUserId: null, authorAgentId: foreignAgentId }],
          ])("does not count a merged PR whose only link is a PR work product added by %s", async (_label, author) => {
            setupDbMock({
              executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
              issueWorkProducts: [{ provider: "github", status: "merged", ...link, ...author }],
            });
            mockGitProbe("5", "0", " M server/src/x.ts");
            routes([], landHit, defaultBranch, defaultBranch, sharedHead);
            const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
            expect(result.allowed).toBe(false);
            expect(result.reason).toContain("uncommitted work");
            expect(result.skipReason ?? "").not.toContain("merged_pr_attribution");
          });

          it("does not count a merged PR whose only link is a PR work product added by an agent seated only in an approval stage", async () => {
            const approverIssue = {
              ...reviewerIssue,
              executionPolicy: {
                ...reviewerIssue.executionPolicy,
                stages: [{
                  id: reviewerStageId,
                  type: "approval",
                  approvalsNeeded: 1,
                  participants: [{ id: "participant-1", agentId: reviewerAgentId }],
                }],
              },
            };
            setupDbMock({
              executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
              issueWorkProducts: [{ provider: "github", status: "merged", ...link, authorType: "agent", authorUserId: null, authorAgentId: reviewerAgentId }],
            });
            mockGitProbe("5", "0", " M server/src/x.ts");
            routes([], landHit, defaultBranch, defaultBranch, sharedHead);
            const result = await evaluateDoneTransitionGuard(mockDb, approverIssue, null);
            expect(result.allowed).toBe(false);
            expect(result.reason).toContain("uncommitted work");
            expect(result.skipReason ?? "").not.toContain("merged_pr_attribution");
          });

          it("counts a merged PR whose only link is a PR work product added by an agent seated in a review stage", async () => {
            setupDbMock({
              executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
              issueWorkProducts: [{ provider: "github", status: "merged", ...link, authorType: "agent", authorUserId: null, authorAgentId: reviewerAgentId }],
            });
            mockGitProbe("5", "0", " M server/src/x.ts");
            routes([], landHit, defaultBranch, defaultBranch, sharedHead);
            const result = await evaluateDoneTransitionGuard(mockDb, reviewerIssue, null);
            expect(result.allowed).toBe(true);
            expect(result.landingVerified).toBe(true);
            expect(result.reason).toContain("PR TEA-Core/paperclip#7 is linked to SUP-12345");
            expect(result.skipReason).toContain("merged_pr_attribution:linked:TEA-Core/paperclip#7");
          });
        });

        it("does not count an unmerged PR naming the card from its own branch", async () => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          mockGitProbe("5", "0", " M server/src/x.ts");
          routes([], landHit, defaultBranch, defaultBranch, { ...ownBranchHead, merged: false });
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(false);
          expect(result.reason).toContain("uncommitted work");
        });

        it.each([
          ["closed without merging", { merged: false, merged_at: null }, 0],
          ["merged without merged_at", { merged: true, merged_at: null }, 1],
          ["merged_at without the merged flag", { merged: undefined, merged_at: "2026-11-29T11:56:17Z" }, 1],
        ])("counts a PR from the workspace branch %s as branch_merged_pr=%i", async (_label, state, count) => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "fm/paperclip-per-run-usage" })] });
          mockGitProbe("5", "0", "");
          routes([{ ...mergedPull, ...state }]);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.skipReason).toContain(`branch_merged_pr=${count}`);
          expect((result.skipReason ?? "").includes("attribution_pending:branch_merged_pr:TEA-Core/paperclip#1316")).toBe(count === 1);
        });

        it.each([
          [true, 1],
          [false, 0],
        ])("counts a linked PR into the default branch with merged=%s as linked_merged_prs=%i", async (merged, count) => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          mockGitProbe("5", "0", "");
          routes([]);
          mockResolveLinkedPullRequestsWithState.mockResolvedValue([{
            id: "pr-1316", owner: "TEA-Core", repo: "paperclip", number: 1316, nodeId: null,
            headRefName: foreignBranch, displayName: "TEA-Core/paperclip#1316", cachedState: "closed",
            lastErrorCode: null, draft: false, merged, baseRefName: defaultBranch,
          }]);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.skipReason).toContain(`linked_merged_prs=${count}`);
        });

        it.each([
          ["open", 1],
          ["merged", 1],
          ["closed", 0],
          ["failed", 0],
          ["archived", 0],
        ])("counts a %s PR work product as pr_work_products=%i", async (status, count) => {
          setupDbMock({
            executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
            issueWorkProducts: [{ provider: "github", status, externalId: "TEA-Core/paperclip#1316", url: null, metadata: null }],
          });
          mockGitProbe("5", "0", "");
          routes([]);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.skipReason).toContain(`pr_work_products=${count}`);
          expect((result.skipReason ?? "").includes("no_repo_deliverable_clean_worktree:SUP-12345")).toBe(count === 0);
        });

        it("reads the live default branch and the card links once per evaluation", async () => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          mockGitProbe("5", "0", "");
          routes([], () => ({
            total_count: 2,
            items: [{ number: 7, title: "Land SUP-12345", body: null }, { number: 8, title: "Refs SUP-12345", body: null }],
          }), defaultBranch, defaultBranch, sharedHead);
          vi.mocked(mockDb.select).mockClear();
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.skipReason).toContain("no_repo_deliverable_clean_worktree:SUP-12345");
          expect(ghFetchMock.mock.calls.filter(([url]) => /\/repos\/[^/]+\/[^/]+$/.test(String(url)))).toHaveLength(1);
          const linkReads = vi.mocked(mockDb.select).mock.calls.filter(([cols]) =>
            cols !== undefined && "externalId" in (cols as object) && "status" in (cols as object));
          expect(linkReads).toHaveLength(1);
        });

        it("fetches each merged-PR search hit's detail once across the search terms", async () => {
          setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })] });
          mockGitProbe("5", "0", "");
          routes([], landHit, defaultBranch, defaultBranch, sharedHead);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(ghFetchMock.mock.calls.filter(([url]) => String(url).includes("/search/issues"))).toHaveLength(3);
          expect(ghFetchMock.mock.calls.filter(([url]) => /\/pulls\/7$/.test(String(url)))).toHaveLength(1);
          expect(result.skipReason).toContain("merged_pr_text=0");
        });
      });
    });

    describe("unmeasurable foreign-branch delivery probes", () => {
      const githubUnreachable = () =>
        ghFetchMock.mockImplementation(async (url: string) => {
          if (url.includes("/compare/")) {
            return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
          }
          if (url.includes("/search/issues")) {
            return new Response("upstream error", { status: 502 });
          }
          return new Response(JSON.stringify({}), { status: 404 });
        });
      const githubNoMergedPr = () =>
        ghFetchMock.mockImplementation(async (url: string) => {
          if (url.includes("/compare/")) {
            return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
          }
          if (url.includes("/search/issues")) {
            return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 404 });
        });

      it("refuses a DIRTY worktree when GitHub returns 502 for the merged-PR probe", async () => {
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
        });
        mockGitProbe("5", "0", " M server/src/x.ts\n?? scratch.txt");
        githubUnreachable();
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.skipped).toBe(false);
        expect(result.mechanism).toBe("delivery");
        expect(result.reason).toContain(foreignBranch);
        expect(result.reason).toContain("uncommitted work that was never delivered");
        expect(result.reason).toContain("retry the close once GitHub is reachable");
        expect(result.skipReason).toContain("foreign_workspace_branch_probe_failed:merged_pr");
      });

      it("allows a CLEAN worktree when GitHub returns 502 for the merged-PR probe", async () => {
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
        });
        mockGitProbe("5", "0", "");
        githubUnreachable();
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(true);
        expect(result.skipped).toBe(true);
        expect(result.landingVerified).toBeUndefined();
        expect(result.skipReason).toContain(`foreign_workspace_branch:${foreignBranch}:SUP-12345`);
        expect(result.skipReason).toContain("foreign_workspace_branch_probe_failed:merged_pr");
      });

      it("refuses when GitHub returns 502 for the merged-PR probe and the worktree status is unreadable", async () => {
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
        });
        mockExecFile.mockImplementation(
          (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
            if (args.includes("status")) {
              cb(new Error("git status failed"), "");
              return;
            }
            cb(null, args.includes("--grep") ? "0" : "5");
          },
        );
        githubUnreachable();
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.skipped).toBe(false);
        expect(result.mechanism).toBe("delivery");
        expect(result.reason).toContain("retry the close once GitHub is reachable");
        expect(result.skipReason).toContain("foreign_workspace_branch_probe_failed:merged_pr");
      });

      it("refuses a DIRTY worktree when the attribution probe cannot be measured, without blaming GitHub", async () => {
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
        });
        mockExecFile.mockImplementation(
          (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
            if (args.includes("status")) {
              cb(null, " M server/src/x.ts");
              return;
            }
            cb(new Error("git log failed"), "");
          },
        );
        githubNoMergedPr();
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.mechanism).toBe("delivery");
        expect(result.reason).toContain("uncommitted work that was never delivered");
        expect(result.reason).not.toContain("GitHub");
        expect(result.skipReason).toContain("foreign_workspace_branch_probe_failed:attribution");
      });

      it("refuses when the attribution probe and the worktree status are both unmeasurable", async () => {
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
        });
        mockGitProbeUnavailable();
        githubNoMergedPr();
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.mechanism).toBe("delivery");
        expect(result.skipReason).toContain("foreign_workspace_branch_probe_failed:attribution");
      });
    });

    it("keeps the decisionCarried carve-out for a foreign workspace branch", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
      });
      mockGitProbe("5", "0");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.aheadBy).toBe(3);
      expect(result.reason).toContain("arms the merge");
      expect(result.skipReason ?? "").not.toContain(`foreign_workspace_branch:${foreignBranch}:SUP-12345`);
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "ahead_by_no_merged_pr_decision_carried:3",
            skipReason: expect.stringContaining(`foreign_workspace_branch:${foreignBranch}:SUP-12345`),
          }),
        }),
      );
    });

    describe("squash-merged linked PR delivery", () => {
      // The fold merge queue squash-merges, so the branch of a merged PR stays
      // ahead of the base by its original commits, and the PR body carries no
      // card identifier (no attributable commit, no identifier-matching PR).
      const branchHead = "a".repeat(40);
      const linkedPr = (overrides: Record<string, unknown> = {}) => ({
        id: "pr-1255", owner: "TEA-Core", repo: "paperclip", number: 1255, nodeId: null,
        headRefName: foreignBranch, displayName: "TEA-Core/paperclip#1255", cachedState: "closed",
        lastErrorCode: null, draft: false, merged: true, ...overrides,
      });
      const verified = {
        ok: true as const,
        proof: { pullRequestNumber: 1255, mergeCommitSha: "b".repeat(40), headSha: branchHead },
      };

      beforeEach(() => {
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: foreignBranch })],
        });
        worktreeStatus(" M server/src/x.ts");
        ghFetchMock.mockImplementation(async (url: string) => {
          if (url.includes("/compare/")) {
            return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
          }
          if (url.includes("/search/issues")) {
            return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 404 });
        });
        mockVerifyBoardLandingProof.mockReset();
      });

      function worktreeStatus(porcelain: string) {
        mockExecFile.mockImplementation(
          (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
            if (args.includes("show-ref")) cb(null, `${branchHead}\n`);
            else if (answerSnapshotStatusCall(args, cb)) return;
            else if (args.includes("status")) cb(null, porcelain);
            else cb(null, args.includes("--grep") ? "0" : "5");
          },
        );
      }
      const closeOwingLanding = () => evaluateDoneTransitionGuard(mockDb, issue, null, false, undefined, true);

      it.each([false, true])(
        "allows a clean-worktree close when the linked PR is verified merged with the branch head (landing debt owed: %s)",
        async (landingDebtOwed) => {
          worktreeStatus("");
          mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
          mockVerifyBoardLandingProof.mockResolvedValue(verified);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null, false, undefined, landingDebtOwed);
          expect(result.allowed).toBe(true);
          expect(result.landingVerified).toBe(true);
          expect(result.landingProof).toEqual({ head: branchHead, source: "worktree" });
          expect(result.reason).toContain("TEA-Core/paperclip#1255");
          expect(result.skipReason).toContain("squash_merged_linked_pr:1255");
          expect(mockVerifyBoardLandingProof).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            { owner: "TEA-Core", repo: "paperclip", pullRequestNumber: 1255, headSha: branchHead },
          );
        },
      );

      it("still refuses a verified merged linked PR when the worktree holds uncommitted edits", async () => {
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
        mockVerifyBoardLandingProof.mockResolvedValue(verified);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(false);
        expect(result.landingVerified).toBeUndefined();
        expect(result.reason).toContain("uncommitted work that was never delivered");
        expect(mockVerifyBoardLandingProof).toHaveBeenCalled();
      });

      it("keeps a live merged linked PR as delivery proof when the card links cannot be read (SUP-25791)", async () => {
        worktreeStatus("");
        failWorkProductReads();
        ghFetchMock.mockImplementation(async (url: string) => {
          if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
          if (url.includes("/search/issues")) {
            return new Response(JSON.stringify({ total_count: 1, items: [{ number: 7, title: "Land SUP-12345", body: null }] }), { status: 200 });
          }
          if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
            return new Response(JSON.stringify({ default_branch: "fold/tea-patches-v2026.722.0" }), { status: 200 });
          }
          if (url.endsWith("/pulls/7")) {
            return new Response(JSON.stringify({
              merged: true, base: { ref: "fold/tea-patches-v2026.722.0" }, head: { ref: "fm/shared-carrier" },
            }), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 404 });
        });
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
        mockVerifyBoardLandingProof.mockResolvedValue(verified);
        const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
        expect(result.allowed).toBe(true);
        expect(result.skipReason).toContain("squash_merged_linked_pr:1255");
        expect(result.skipReason ?? "").not.toContain("card_links");
      });

      describe("with a clean worktree, an unverified PR leaves the landing unproven", () => {
        beforeEach(() => worktreeStatus(""));

        const expectUnproven = (result: Awaited<ReturnType<typeof evaluateDoneTransitionGuard>>) => {
          expect(result.allowed).toBe(false);
          expect(result.landingVerified).toBeUndefined();
          expect(result.reason).toContain("Repository landing debt remains");
        };

        it("still refuses unmerged ahead work: no linked PR means no verification", async () => {
          expectUnproven(await closeOwingLanding());
          expect(mockVerifyBoardLandingProof).not.toHaveBeenCalled();
        });

        it("never verifies a PR that is still open", async () => {
          mockResolveLinkedPullRequestsWithState.mockResolvedValue([
            linkedPr({ cachedState: "open", merged: false }),
          ]);
          const result = await closeOwingLanding();
          expect(result.allowed).toBe(false);
          expect(result.landingVerified).toBeUndefined();
          expect(result.reason).toContain("open linked PR");
          expect(mockVerifyBoardLandingProof).not.toHaveBeenCalled();
        });

        it.each<[string, { cachedState?: string; merged?: boolean; owner?: string; repo?: string }, string]>([
          ["closed without merging", { cachedState: "closed", merged: false }, "landing_proof_pr_closed_unmerged"],
          ["from a different repository", { owner: "someone-else", repo: "other" }, "landing_proof_wrong_repo"],
          ["whose head is not the branch head", {}, "landing_proof_sha_mismatch"],
          ["whose merge commit is not on the base", {}, "landing_proof_not_on_base"],
          ["that GitHub cannot verify", {}, "landing_proof_unverifiable"],
        ])("still refuses a linked PR %s", async (_label, prOverrides, code) => {
          mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr(prOverrides)]);
          mockVerifyBoardLandingProof.mockResolvedValue({ ok: false, code, reason: code });
          expectUnproven(await closeOwingLanding());
          expect(mockVerifyBoardLandingProof).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.objectContaining({ owner: prOverrides.owner ?? "TEA-Core", repo: prOverrides.repo ?? "paperclip" }),
          );
        });

        it("keeps the refusal when the verifier throws", async () => {
          mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
          mockVerifyBoardLandingProof.mockRejectedValue(new Error("network down"));
          expectUnproven(await closeOwingLanding());
          expect(mockVerifyBoardLandingProof).toHaveBeenCalled();
        });
      });

      // SUP-25735: the foreign-branch block's unmeasured-probe handling against a live
      // merged linked PR, executed end to end through the guard.
      describe("unmeasured probes against a live merged linked PR", () => {
        const probes = (status: string | Error, attributionReadable = true) => {
          mockExecFile.mockImplementation(
            (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
              if (args.includes("show-ref")) cb(null, `${branchHead}\n`);
              else if (answerSnapshotStatusCall(args, cb)) return;
              else if (args.includes("status")) status instanceof Error ? cb(status, "") : cb(null, status);
              else if (args.includes("--grep") && !attributionReadable) cb(new Error("git log failed"), "");
              else cb(null, args.includes("--grep") ? "0" : "5");
            },
          );
        };
        // The legacy probes refuse to run while the server inherits GIT_OBJECT_DIRECTORY
        // (unverified). The attribution probe runs before the merged-PR search and the
        // status probe after it, so the search flips the variable to pick which one is
        // unverified.
        const closeWithUnverified = async (probe: "attribution" | "status", searchStatus = 200) => {
          const saved = process.env.GIT_OBJECT_DIRECTORY;
          if (probe === "attribution") process.env.GIT_OBJECT_DIRECTORY = "/elsewhere/objects";
          else delete process.env.GIT_OBJECT_DIRECTORY;
          ghFetchMock.mockImplementation(async (url: string) => {
            if (url.includes("/compare/")) return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
            if (url.includes("/search/issues")) {
              if (probe === "attribution") delete process.env.GIT_OBJECT_DIRECTORY;
              else process.env.GIT_OBJECT_DIRECTORY = "/elsewhere/objects";
              return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: searchStatus });
            }
            return new Response(JSON.stringify({}), { status: 404 });
          });
          try {
            return await evaluateDoneTransitionGuard(mockDb, issue, null);
          } finally {
            if (saved === undefined) delete process.env.GIT_OBJECT_DIRECTORY;
            else process.env.GIT_OBJECT_DIRECTORY = saved;
          }
        };

        it("allows an unmeasured attribution when a live merged linked PR proves the delivery", async () => {
          probes("");
          mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
          mockVerifyBoardLandingProof.mockResolvedValue(verified);
          const result = await closeWithUnverified("attribution");
          expect(result.allowed).toBe(true);
          expect(result.landingVerified).toBe(true);
          expect(result.skipReason).toContain("squash_merged_linked_pr:1255");
          expect(result.skipReason ?? "").not.toContain("legacy_worktree_probe_unverified");
        });

        it("refuses the same unmeasured attribution when no live merged linked PR exists", async () => {
          probes("");
          const result = await closeWithUnverified("attribution");
          expect(result.allowed).toBe(false);
          expect(result.mechanism).toBe("delivery");
          expect(result.reason).toContain("attribution probe");
          expect(result.skipReason).toContain("legacy_worktree_probe_unverified:attribution");
          expect(mockVerifyBoardLandingProof).not.toHaveBeenCalled();
        });

        it("refuses with its own reason when the status probe is unverified and the merged-PR probe is unmeasured", async () => {
          probes("");
          const result = await closeWithUnverified("status", 502);
          expect(result.allowed).toBe(false);
          expect(result.mechanism).toBe("delivery");
          expect(result.reason).toContain("worktree status probe");
          expect(result.reason).not.toContain("uncommitted work that was never delivered");
          expect(result.skipReason).toContain("legacy_worktree_probe_unverified:status");
          expect(result.skipReason).toContain("foreign_workspace_branch_probe_failed:merged_pr");
        });

        it("refuses with its own reason when the status probe is unverified even beside a live merged linked PR", async () => {
          probes("");
          mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
          mockVerifyBoardLandingProof.mockResolvedValue(verified);
          const result = await closeWithUnverified("status");
          expect(result.allowed).toBe(false);
          expect(result.landingVerified).toBeUndefined();
          expect(result.reason).toContain("worktree status probe");
          expect(result.skipReason).toContain("legacy_worktree_probe_unverified:status");
        });

        it("counts an unreadable worktree status as dirty when the attribution is unmeasured and no live proof exists", async () => {
          probes(new Error("git status failed"), false);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(false);
          expect(result.mechanism).toBe("delivery");
          expect(result.reason).toContain("uncommitted work that was never delivered");
          expect(result.skipReason).toContain("foreign_workspace_branch_probe_failed:attribution");
        });

        it("does not count an unreadable worktree status as dirty once a live merged linked PR proves the delivery", async () => {
          probes(new Error("git status failed"), false);
          mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
          mockVerifyBoardLandingProof.mockResolvedValue(verified);
          const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
          expect(result.allowed).toBe(true);
          expect(result.skipReason).toContain("foreign_workspace_branch_status_probe_failed");
        });
      });
    });

    it("runs no identifier-attribution probes when the branch references the issue identifier (common path byte-identical)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 1 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([{ merged: true, merged_at: "2026-08-13T12:00:00Z" }]), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(1);
      expect(result.reason).toContain("merged PR");
      expect(result.skipReason).toBeNull();
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(ghFetchMock.mock.calls.some(([url]) => String(url).includes("/search/issues"))).toBe(false);
    });
  });

  describe("fail-open on errors", () => {
    it("blocks transition when compare API returns 404 and the worktree carries >=1 issue-attributable commit", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "1");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.skipReason).toBeNull();
      expect(result.aheadBy).toBeNull();
      expect(result.branch).toBe("SUP-12686-test-branch");
      expect(result.defaultRef).toBe("fold/tea-patches-v2026.722.0");
      expect(result.reason).toContain("SUP-12686-test-branch");
      expect(result.reason).toContain("does not exist on the remote");
      expect(result.reason).toContain("attributable to SUP-12345");
      expect(result.reason).toContain("deliver.sh");
      expect(result.reason).not.toContain("deliveryState");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "branch_absent_on_remote",
            branch: "SUP-12686-test-branch",
            defaultRef: "fold/tea-patches-v2026.722.0",
            owner: "TEA-Core",
            repo: "paperclip",
            aheadCount: 5,
            attributableCommitCount: 1,
            mergedPrCount: 0,
          }),
        }),
      );
    });

    // SUP-25777: PR 7 names the card from a branch that does not name it and is
    // not linked to the card; only PR 8, from the card's own branch, attributes.
    const carrierDeliveryFetch = (pr8HeadRef: string) =>
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({
            total_count: 2,
            items: [{ number: 7, title: "Land SUP-12345", body: null }, { number: 8, title: "Follow-up", body: "Refs SUP-12345" }],
          }), { status: 200 });
        }
        if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
          return new Response(JSON.stringify({ default_branch: "fold/tea-patches-v2026.722.0" }), { status: 200 });
        }
        const detail = /\/pulls\/([78])$/.exec(url);
        if (detail) {
          const head = { ref: detail[1] === "8" ? pr8HeadRef : "fm/shared-carrier" };
          return new Response(JSON.stringify({ merged: true, base: { ref: "fold/tea-patches-v2026.722.0" }, head }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });

    it("allows transition when compare API returns 404 with issue-attributable commits but a merged PR from the card's branch references the identifier (carrier delivery)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "1");
      carrierDeliveryFetch("SUP-12345-carrier");
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.reason).toContain("PR TEA-Core/paperclip#8 is from a branch naming SUP-12345");
      expect(result.skipReason).toContain("branch_absent_landed_via_merged_pr:SUP-12345:1");
      expect(result.skipReason).toContain("merged_pr_attribution:own_branch:TEA-Core/paperclip#8");
      expect(result.skipReason).not.toContain("compare_api_failed");
    });

    it("blocks the branch-absent close when the only merged PRs naming the identifier are neither on the card's branch nor linked to it (SUP-25777)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "1");
      carrierDeliveryFetch("SUP-99999-other-card");
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("does not exist on the remote");
      expect(result.skipReason ?? "").not.toContain("branch_absent_landed_via_merged_pr");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          details: expect.objectContaining({ reason: "branch_absent_on_remote", mergedPrCount: 0 }),
        }),
      );
    });

    it("refuses the branch-absent close, instead of failing open, when the card links cannot be read (SUP-25791)", async () => {
      setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow()] });
      failWorkProductReads();
      mockGitProbe("5", "1");
      carrierDeliveryFetch("SUP-99999-other-card");
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.mechanism).toBe("delivery");
      expect(result.reason).toContain("the card's PR links could not be read");
      expect(result.skipReason).toContain("merged_pr_probe_failed:card_links");
      expect(result.skipReason ?? "").not.toContain("branch_absent_merged_pr_probe_failed");
    });

    it("keeps the decision-carrying exemption on the branch-absent close when the card links cannot be read (SUP-25791)", async () => {
      setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow()] });
      failWorkProductReads();
      mockGitProbe("5", "1");
      carrierDeliveryFetch("SUP-99999-other-card");
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
      expect(result.allowed).toBe(true);
      expect(result.skipReason ?? "").not.toContain("card_links");
    });

    it("allows transition when compare API returns 404 with issue-attributable commits and the merged-PR probe is unmeasurable", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "1");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/search/issues")) {
          return new Response("upstream error", { status: 502 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("branch_absent_merged_pr_probe_failed:SUP-12686-test-branch");
    });

    it("allows transition when compare API returns 404 with issue-attributable commits and the merged-PR probe throws", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "1");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/search/issues")) {
          throw new Error("rate limited");
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("branch_absent_merged_pr_probe_failed:SUP-12686-test-branch");
    });

    it("does not call the merged-PR search when there are no issue-attributable commits", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "0");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipReason).toContain("branch_absent_on_remote:SUP-12686-test-branch");
      expect(ghFetchMock.mock.calls.some(([url]) => String(url).includes("/search/issues"))).toBe(false);
    });

    it("refuses, instead of failing open, when the branch-absent attribution probe cannot run safely (SUP-23163)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "1");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
      });
      const result = await withInheritedObjectDirectory(() => evaluateDoneTransitionGuard(mockDb, issue, null));
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("GIT_OBJECT_DIRECTORY");
      expect(result.skipReason).toContain("legacy_worktree_probe_unverified:attribution");
      expect(result.skipReason ?? "").not.toContain("branch_absent_on_remote:");
      expect(ghFetchMock.mock.calls.some(([url]) => String(url).includes("/search/issues"))).toBe(true);
    });

    it("allows a branch-absent close with landingVerified when a merged carrier PR names the issue, even though the attribution probe cannot run safely (SUP-23163)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "1");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({
            total_count: 1,
            items: [{ number: 7, title: "Land SUP-12345", body: null }],
          }), { status: 200 });
        }
        if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
          return new Response(JSON.stringify({ default_branch: "fold/tea-patches-v2026.722.0" }), { status: 200 });
        }
        if (/\/pulls\/7$/.test(url)) {
          return new Response(JSON.stringify({ merged: true, base: { ref: "fold/tea-patches-v2026.722.0" }, head: { ref: "SUP-12345-carrier" } }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await withInheritedObjectDirectory(() => evaluateDoneTransitionGuard(mockDb, issue, null));
      expect(result.allowed).toBe(true);
      expect(result.landingVerified).toBe(true);
      expect(result.skipReason).toContain("branch_absent_landed_via_merged_pr:SUP-12345:1");
      expect(result.skipReason ?? "").not.toContain("legacy_worktree_probe_unverified");
    });

    it("allows transition when compare API returns 404 and the worktree carries zero issue-attributable commits despite being several commits ahead (base drift only)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "0");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("branch_absent_on_remote:SUP-12686-test-branch");
      expect(result.skipReason).not.toContain("compare_api_failed");
    });

    it("allows transition when compare API returns 404 and the local worktree probe is unreachable", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbeUnavailable();
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("branch_absent_on_remote:SUP-12686-test-branch");
      expect(result.skipReason).not.toContain("compare_api_failed");
    });

    it("allows transition when compare API returns 404 and the workspace has no local worktree path", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ providerType: "project_primary", providerRef: null, cwd: null })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("branch_absent_on_remote:SUP-12686-test-branch");
      expect(result.skipReason).not.toContain("compare_api_failed");
    });

    it("allows transition when compare API throws", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockRejectedValue(new Error("network error"));
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("compare_api_failed");
    });

    it("keeps the branch-absent outcome when the unmeasured-ancestry audit write fails", async () => {
      const sha = "abcdef1234567890abcdef1234567890abcdef12";
      setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow()] });
      mockGitProbe("5", "0");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/") && url.endsWith(`...${sha}`)) {
          return new Response("bad gateway", { status: 502 });
        }
        if (url.includes("/compare/") || url.includes("/git/ref/heads/")) {
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      });
      vi.mocked(logActivity).mockRejectedValueOnce(new Error("activity store unavailable"));

      const result = await evaluateDoneTransitionGuard(
        mockDb,
        issue,
        null,
        false,
        undefined,
        false,
        { closeComment: `Closed at Tier 1 (landed, not liveness-probed): landed-at-tip ${sha} — delivered. Liveness unverified.` },
      );

      expect(result.allowed).toBe(true);
      expect(result.skipReason).toBe("branch_absent_on_remote:SUP-12686-test-branch");
      expect(vi.mocked(logActivity)).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_transition_guard_ancestry_unmeasured" }),
      );
    });

    it("allows transition when merged-PR lookup throws", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 2 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          throw new Error("rate limited");
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("merged_pr_lookup_failed");
    });
  });

  describe("origin/ baseRef prefix (SUP-13691)", () => {
    it("strips the origin/ prefix from a slashed baseRef for the GitHub compare call only", async () => {
      setupDbMock({
        executionWorkspaces: [
          mockExecutionWorkspaceRow({
            baseRef: "origin/fold/tea-patches-v2026.722.0",
            branchName: "SUP-12345-test-branch",
          }),
        ],
      });
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 }));
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(0);
      const compareUrl = ghFetchMock.mock.calls.map(([url]) => String(url)).find((u) => u.includes("/compare/"));
      expect(compareUrl).toBe(
        "https://api.github.com/repos/TEA-Core/paperclip/compare/fold%2Ftea-patches-v2026.722.0...SUP-12345-test-branch",
      );
      expect(compareUrl).not.toContain("origin%2F");
    });

    it("strips the origin/ prefix from a simple baseRef (origin/main) for the compare call", async () => {
      setupDbMock({
        executionWorkspaces: [
          mockExecutionWorkspaceRow({
            baseRef: "origin/main",
            branchName: "SUP-12345-test-branch",
          }),
        ],
      });
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 }));
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(0);
      const compareUrl = ghFetchMock.mock.calls.map(([url]) => String(url)).find((u) => u.includes("/compare/"));
      expect(compareUrl).toBe(
        "https://api.github.com/repos/TEA-Core/paperclip/compare/main...SUP-12345-test-branch",
      );
    });

    it("keeps the full origin/ ref for the local git attribution probe", async () => {
      setupDbMock({
        executionWorkspaces: [
          mockExecutionWorkspaceRow({
            baseRef: "origin/fold/tea-patches-v2026.722.0",
            branchName: "SUP-12345-test-branch",
          }),
        ],
      });
      const ranges: string[] = [];
      mockExecFile.mockImplementation(
        (_file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
          if (args.includes("rev-list")) ranges.push(args[args.length - 1] as string);
          cb(null, args.includes("--grep") ? "0" : "5");
        },
      );
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("branch_absent_on_remote:SUP-12345-test-branch");
      expect(ranges).toEqual([
        "origin/fold/tea-patches-v2026.722.0..HEAD",
        "origin/fold/tea-patches-v2026.722.0..HEAD",
      ]);
    });

    it("allows a DECISION-CARRYING approval for a pushed branch with an open PR when baseRef has the origin/ prefix (SUP-13688 repro)", async () => {
      // The false block: pushed branch + green CI, approval 409'd because the
      // compare call 404'd on the origin/-prefixed base ref and fell into the
      // branch-absent path, which had no decisionCarried carve-out.
      setupDbMock({
        executionWorkspaces: [
          mockExecutionWorkspaceRow({
            baseRef: "origin/fold/tea-patches-v2026.722.0",
            branchName: "SUP-12345-test-branch",
          }),
        ],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([{ merged: false, merged_at: null }]), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.aheadBy).toBe(3);
      expect(result.reason).toContain("arms the merge");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "ahead_by_no_merged_pr_decision_carried:3",
            skipReason: "ahead_by_no_merged_pr_decision_carried:3",
          }),
        }),
      );
    });

    it("allows a DECISION-CARRYING transition on the branch-absent path (defense-in-depth carve-out)", async () => {
      setupDbMock({
        executionWorkspaces: [
          mockExecutionWorkspaceRow({
            baseRef: "origin/fold/tea-patches-v2026.722.0",
          }),
        ],
      });
      mockGitProbe("5", "1");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.aheadBy).toBeNull();
      expect(result.branch).toBe("SUP-12686-test-branch");
      expect(result.reason).toContain("Decision-carrying transition exempted from the branch-absent-on-remote block");
      expect(result.reason).toContain("arms the merge");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "branch_absent_decision_carried:SUP-12686-test-branch",
            skipReason: "branch_absent_decision_carried:SUP-12686-test-branch",
          }),
        }),
      );
    });

    it("still blocks a plain (non-decision) close on the branch-absent path with an origin/ baseRef", async () => {
      setupDbMock({
        executionWorkspaces: [
          mockExecutionWorkspaceRow({
            baseRef: "origin/fold/tea-patches-v2026.722.0",
          }),
        ],
      });
      mockGitProbe("5", "1");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/search/issues")) {
          return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("does not exist on the remote");
      expect(result.reason).toContain("deliver.sh");
    });
  });

  describe("auth failure classification", () => {
    it("allows transition and emits auth_failed:compare:401 when compare API returns 401", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("auth_failed:compare:401");
      expect(result.skipReason).toContain("scope=company");
      expect(result.skipReason).toContain("secretName=GITHUB_TOKEN");
    });

    it("allows transition and emits auth_failed:compare:403 when compare API returns 403", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("auth_failed:compare:403");
      expect(result.skipReason).toContain("scope=company");
      expect(result.skipReason).toContain("secretName=GITHUB_TOKEN");
    });

    it("allows transition and emits auth_failed:merged_pr:401 when pulls API returns 401", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 1 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("auth_failed:merged_pr:401");
      expect(result.skipReason).toContain("scope=company");
      expect(result.skipReason).toContain("secretName=GITHUB_TOKEN");
    });

    it("allows transition and emits auth_failed:merged_pr:403 when pulls API returns 403", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 1 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("auth_failed:merged_pr:403");
    });

    it("keeps compare_api_failed prefix for 502 (non-auth error)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Bad gateway" }), { status: 502 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("compare_api_failed");
      expect(result.skipReason).not.toContain("auth_failed");
    });

    it("404 from compare API classifies as branch-absent (not auth_failed, not compare_api_failed), failing open with branch_absent_on_remote when no issue-attributable commits exist", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "0");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("branch_absent_on_remote:SUP-12686-test-branch");
      expect(result.skipReason).not.toContain("auth_failed");
      expect(result.skipReason).not.toContain("compare_api_failed");
    });
  });

  describe("unhydrated_linked_prs survives fail-open paths", () => {
    it("preserves unhydrated_linked_prs:<n> alongside auth_failed:compare:401 on the fail-open path", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: null },
      ]);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipReason).toMatch(/unhydrated_linked_prs:1/);
      expect(result.skipReason).toContain("auth_failed:compare:401");
    });

    it("preserves unhydrated_linked_prs:<n> alongside token_missing on the fail-open path", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-1", owner: "TEA-Core", repo: "paperclip", number: 279, nodeId: null, headRefName: null, displayName: "TEA-Core/paperclip#279", cachedState: null },
      ]);
      mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipReason).toMatch(/unhydrated_linked_prs:1/);
      expect(result.skipReason).toContain("token_missing");
    });
  });

  describe("no branch recorded", () => {
    it("allows transition when execution workspace has no branchName", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: null })],
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.reason).toContain("no recorded branch");
    });
  });

  describe("PR #221 shape (squash-merged, ahead_by: 1)", () => {
    it("allows transition for a squash-merged branch reporting ahead_by: 1", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 1 }), { status: 200 });
        }
        if (url.includes("/pulls?")) {
          return new Response(
            JSON.stringify([
              { state: "closed", merged: true, merged_at: "2026-08-13T12:00:00Z", draft: false },
            ]),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(1);
    });
  });

  describe("compare-404 branch probe (SUP-13831)", () => {
    it("classifies compare-404 with an existing remote branch as base-ref-unresolvable, never branch-absent", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "1");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ ref: "refs/heads/SUP-12686-test-branch" }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("compare_404_base_ref_unresolvable:SUP-12686-test-branch");
      expect(result.skipReason).not.toContain("branch_absent_on_remote");
      expect(result.reason).toContain("SUP-12686-test-branch exists on the remote");
      expect(result.reason).toContain("fold/tea-patches-v2026.722.0");
    });

    it("lets a DECISION-CARRYING transition through with the branch present and logs the exemption", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "1");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ ref: "refs/heads/SUP-12686-test-branch" }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.aheadBy).toBeNull();
      expect(result.branch).toBe("SUP-12686-test-branch");
      expect(result.reason).toContain("Decision-carrying transition allowed");
      expect(result.reason).toContain("arms the merge");
      expect(result.skipReason).toBeNull();
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "compare_404_base_ref_unresolvable_decision_carried:SUP-12686-test-branch",
          }),
        }),
      );
    });

    it("fails open with branch_probe_failed when the ref probe returns an unexpected status", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockGitProbe("5", "1");
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Bad gateway" }), { status: 502 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("branch_probe_failed:SUP-12686-test-branch");
      expect(result.skipReason).not.toContain("branch_absent_on_remote");
      expect(result.reason).toContain("could not be measured");
    });

    it("classifies a probe credential rejection distinctly as auth_failed:branch_probe", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.includes("/git/ref/heads/")) {
          return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("auth_failed:branch_probe:401");
      expect(result.skipReason).not.toContain("branch_absent_on_remote");
    });
  });

  describe("live open-PR discovery when zero linked rows are cached (SUP-13831)", () => {
    const prItems = [
      {
        number: 3264,
        draft: false,
        headRef: "SUP-12345-work",
        title: "fix(SUP-12345): rework the transition guard",
        body: null,
      },
    ];

    it("discovers the open PR via the live list and lets a DECISION-CARRYING transition through (arms the merge)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockFetchOpenPullRequests.mockResolvedValue({ ok: true, status: 200, message: null, items: prItems });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/pulls/3264")) {
          return new Response(JSON.stringify({ state: "open" }), { status: 200 });
        }
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, true);
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("1 open linked PR");
      expect(result.reason).toContain("TEA-Core/paperclip#3264");
      expect(result.skipReason).toContain("live_linked_pr_discovered:1");
      expect(logActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_transition_guard_skipped",
          details: expect.objectContaining({
            reason: "open_linked_prs_decision_carried:1",
            prs: "TEA-Core/paperclip#3264",
          }),
        }),
      );
    });

    it("refuses a plain close when the live-discovered PR is a draft", async () => {
      setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow()] });
      mockFetchOpenPullRequests.mockResolvedValue({
        ok: true, status: 200, message: null,
        items: [{ ...prItems[0], draft: true }],
      });
      ghFetchMock.mockImplementation(async (url: string) =>
        new Response(JSON.stringify(url.includes("/pulls/3264")
          ? { state: "open", draft: true, head: { ref: "SUP-12345-work", repo: { full_name: "TEA-Core/paperclip" } } }
          : { ahead_by: 0 }), { status: 200 }),
      );
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null, false);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("head_draft");
      expect(result.reason).toContain("3264");
    });

    it("blocks a plain close on the live-discovered open PR", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockFetchOpenPullRequests.mockResolvedValue({ ok: true, status: 200, message: null, items: prItems });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/pulls/3264")) {
          return new Response(JSON.stringify({ state: "open" }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("1 open linked PR");
      expect(result.reason).toContain("TEA-Core/paperclip#3264");
      expect(result.skipReason).toBeNull();
    });

    it("still live-discovers the card's own undisclosed PR when the only cached mention is a foreign draft carrier", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
      });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { id: "pr-carrier", owner: "TEA-Core", repo: "paperclip", number: 4161, nodeId: null,
          headRefName: "SUP-99999-carrier", title: "SUP-99999: carrier", displayName: "TEA-Core/paperclip#4161",
          cachedState: "open", lastErrorCode: null, draft: true },
      ]);
      mockFetchOpenPullRequests.mockResolvedValue({ ok: true, status: 200, message: null, items: prItems });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/pulls/3264")) {
          return new Response(JSON.stringify({ state: "open", draft: false }), { status: 200 });
        }
        if (url.includes("/pulls/4161")) {
          return new Response(JSON.stringify({ state: "open", draft: true }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("1 open linked PR");
      expect(result.reason).toContain("TEA-Core/paperclip#3264");
      expect(result.reason).not.toContain("4161");
    });

    it("counts a failed live list in skipReason and continues with the compare flow", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      mockFetchOpenPullRequests.mockResolvedValue({ ok: false, status: 500, message: "internal", items: [] });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(0);
      expect(result.skipReason).toContain("live_pr_discovery_failed:HTTP500");
    });

    it("stays silent when the live list is empty", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(0);
      expect(result.skipReason).toBeNull();
      expect(mockFetchOpenPullRequests).toHaveBeenCalledTimes(1);
    });


    // SUP-17162 second symptom: the live-discovery path must consume the SAME
    // anchored ownership predicate as discovery (merge-arming.ts), not a second
    // looser copy. A card's identifier cited anywhere — mid-slug in a sibling's
    // branch, mid-string in a title, anywhere in the body — is a cross-reference,
    // not a delivery claim, and must not block the card from closing `done`.
    it("does NOT block a plain done when the only open PR merely cites the card's identifier (SUP-17162 second symptom: SUP-17075 -> #760 verbatim)", async () => {
      // headRef belongs to a sibling (SUP-7799) and only cites SUP-12345 mid-slug;
      // the title leads with the sibling's identifier; the body cites SUP-12345.
      // Pre-fix, the unanchored headRef.includes / body.includes test counted this
      // as the card's open PR and fired done_transition_missing_delivery; the fix
      // lets the card close `done` with no doneTransitionOverride.
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      mockFetchOpenPullRequests.mockResolvedValue({
        ok: true,
        status: 200,
        message: null,
        items: [
          {
            number: 760,
            draft: false,
            headRef:
              "SUP-7799-fix-interaction-acceptance-must-not-reclaim-a-card-whose-execution-stage-is-pending-sup-12345-d1-ppc-be",
            title: "fix(SUP-7799): interaction acceptance must not reclaim a pending card",
            body: "**Parent ruling: SUP-12345**\n\nThe implementation ships on SUP-7799.",
          },
        ],
      });
      ghFetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(true);
      expect(result.aheadBy).toBe(0);
      // The cited PR must not surface as this card's open linked delivery.
      expect(result.skipReason).toBeNull();
      expect(result.reason).not.toContain("open linked PR");
      // Prove we actually ran live discovery (not a token/context failure).
      expect(mockFetchOpenPullRequests).toHaveBeenCalledTimes(1);
    });

    it("still blocks a plain done on a genuinely OWNED open PR (headRef identifier prefix) — anchoring did not become always-allow (SUP-17162)", async () => {
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow({ branchName: "SUP-12345-test-branch" })],
      });
      mockFetchOpenPullRequests.mockResolvedValue({
        ok: true,
        status: 200,
        message: null,
        items: [
          {
            number: 3264,
            draft: false,
            headRef: "SUP-12345-work",
            title: "fix(SUP-12345): rework the transition guard",
            body: null,
          },
        ],
      });
      ghFetchMock.mockImplementation(async (_url: string) => {
        return new Response(JSON.stringify({}), { status: 200 });
      });
      const result = await evaluateDoneTransitionGuard(mockDb, issue, null);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("1 open linked PR");
      expect(result.reason).toContain("TEA-Core/paperclip#3264");
    });
  });
});

describe("evaluateDoneTierDeclaration", () => {
  const tierIssue = {
    id: "issue-1",
    companyId: "company-1",
    identifier: "SUP-12345",
  };

  function mockComment(body: string, runId: string | null = null) {
    return {
      id: "comment-1",
      companyId: "company-1",
      issueId: "issue-1",
      authorType: "agent" as const,
      authorAgentId: "agent-1",
      authorUserId: null,
      createdByRunId: runId,
      derivedCreatedByRunId: runId,
      derivedAuthorSource: null,
      body,
      presentation: null,
      metadata: null,
      deletedAt: null,
      deletedByType: null,
      deletedByAgentId: null,
      deletedByUserId: null,
      deletedByRunId: null,
      sourceTrust: null,
      followUpRequested: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  describe("structured done-tier rendering", () => {
    const resolvedBody = (body: string | null, declaration: Parameters<typeof resolveDoneTierDeclarationSources>[1]) => {
      const resolution = resolveDoneTierDeclarationSources(body, declaration);
      if (!resolution.ok) throw new Error(`unexpected conflict: ${resolution.conflict.message}`);
      return resolution.commentBody;
    };

    it("renders Tier 2 evidence and preserves the caller body", () => {
      expect(resolvedBody("Closing now", {
        tier: "tier2",
        probeEvidence: "Health check returned 200",
      })).toBe("Closing now\n\nClosed at Tier 2 (live): Health check returned 200");
    });

    it("renders both Tier 1 landing states with exactly one landing token", () => {
      expect(resolvedBody(null, {
        tier: "tier1",
        reason: "Merged change is ready",
        landing: { mode: "landedAtTip", mergeCommit: "abcdef1234567" },
      })).toBe("Closed at Tier 1 (landed, not liveness-probed): landed-at-tip abcdef1234567 — Merged change is ready. Liveness unverified.");
      expect(resolvedBody(null, {
        tier: "tier1",
        reason: "Landing delegated",
        landing: { mode: "landingDelegated", prNumber: 123, carrier: "done-close-landing-backstop" },
      })).toBe("Closed at Tier 1 (landed, not liveness-probed): landing-delegated PR #123 via done-close-landing-backstop — Landing delegated. Liveness unverified.");
    });

    it("renders a no-repository Tier 1 close without a SHA or PR", () => {
      expect(resolvedBody(null, {
        tier: "tier1",
        reason: "No repository artifact was produced",
        landing: { mode: "noRepositoryLanding" },
      })).toBe(
        "Closed at Tier 1 (landed, not liveness-probed): no-repository-landing — No repository artifact was produced. Liveness unverified.",
      );
    });

    it("treats a decorated (not line-start) mention as prose, not a second source", () => {
      expect(resolvedBody("> quoted: Closed at Tier 2 (live): old line", {
        tier: "tier2",
        probeEvidence: "Health check returned 200",
      })).toBe("> quoted: Closed at Tier 2 (live): old line\n\nClosed at Tier 2 (live): Health check returned 200");
    });
  });

  // SUP-25336: the comment declaration and the structured doneTier are parsed
  // independently BEFORE rendering. Two sources are accepted only when the
  // comment holds exactly the canonical line the structured object renders to;
  // every other dual-source request is a typed conflict, never a silent
  // replacement of the caller's declaration.
  describe("done-tier dual-source resolution (SUP-25336)", () => {
    const SOURCE_RECORD_ONLY_EVIDENCE =
      "record-only probe `curl -fsS -H 'Authorization: Bearer sk-live-SECRET' https://ops.example.com/api/sweep/healthz` target https://ops.example.com observed 2026-11-04T09:15:00Z result: pass exit 0 the sweep consumption point served 42 fresh records";
    const SOURCE_RECORD_ONLY_LINE = `Closed at Tier 2 (live): ${SOURCE_RECORD_ONLY_EVIDENCE}`;
    const MERGE_HEAD_EVIDENCE =
      "probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: health endpoint reports the fix is live";
    const TIER1_DECLARATION = {
      tier: "tier1" as const,
      reason: "Merged change is ready",
      landing: { mode: "landedAtTip" as const, mergeCommit: "abcdef1234567" },
    };
    const TIER1_LINE =
      "Closed at Tier 1 (landed, not liveness-probed): landed-at-tip abcdef1234567 — Merged change is ready. Liveness unverified.";

    beforeEach(() => {
      // The backstop cases below must resolve nothing on GitHub and write no
      // activity row themselves; reset the providers so any call is visible.
      setupDbMock({});
      mockResolveGitHubToken.mockReset();
      ghFetchMock.mockReset();
      vi.mocked(logActivity).mockClear();
    });

    function conflictOf(body: string | null, declaration: Parameters<typeof resolveDoneTierDeclarationSources>[1]) {
      const resolution = resolveDoneTierDeclarationSources(body, declaration);
      expect(resolution.ok).toBe(false);
      if (resolution.ok) throw new Error("expected a dual-source conflict");
      expect(resolution.conflict.code).toBe(DONE_TIER_DUAL_SOURCE_CONFLICT_CODE);
      expect(resolution.conflict.code).toBe("done_tier_dual_source_conflict");
      return resolution.conflict;
    }

    it("SUP-23944 shape: a valid canonical record-only comment plus prose-only structured probeEvidence is a typed conflict, not a replacement", () => {
      const comment = `Sweep consumed; closing on live probe evidence.\n\n${SOURCE_RECORD_ONLY_LINE}`;
      const conflict = conflictOf(comment, {
        tier: "tier2",
        probeEvidence: "Re-ran the sweep probe and it passed; the consumption point is healthy.",
      });
      expect(conflict.conflicts).toEqual(["structured_declaration_malformed", "sources_not_equivalent"]);
      expect(conflict.sources.comment).toMatchObject({ status: "valid", declarationCount: 1 });
      expect(conflict.sources.structured).toMatchObject({ status: "malformed", tier: "tier2" });
      expect(conflict.differingFields).toEqual(["declaration"]);
      expect(conflict.remedy).toContain("Send exactly one done-tier source");
    });

    it("conflict excerpts are bounded and never echo the probe command", () => {
      const conflict = conflictOf(`Context\n${SOURCE_RECORD_ONLY_LINE}`, {
        tier: "tier2",
        probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE.replace("2026-11-04T09:15:00Z", "2026-11-04T09:16:00Z"),
      });
      const serialized = JSON.stringify(conflict);
      expect(serialized).not.toContain("sk-live-SECRET");
      expect(serialized).not.toContain("Authorization");
      expect(serialized).toContain("`<command redacted>`");
      for (const excerpt of [
        conflict.sources.structured.excerpt,
        ...conflict.sources.comment.declarations.map((entry) => entry.excerpt),
      ]) {
        expect(excerpt.length).toBeLessThanOrEqual(160);
      }
    });

    it("conflict excerpts never echo unbackticked prose commands from malformed sources", () => {
      const prose = "ran curl -H 'Authorization: Bearer sk-live-PROSE-SECRET' https://svc/health, passed";
      const structured = conflictOf(`Sweep consumed.\n\n${SOURCE_RECORD_ONLY_LINE}`, { tier: "tier2", probeEvidence: prose });
      const comment = conflictOf(`Closed at Tier 2 (live): ${prose}`, { tier: "tier2", probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE });
      for (const conflict of [structured, comment]) {
        const serialized = JSON.stringify(conflict);
        expect(serialized).not.toContain("sk-live-PROSE-SECRET");
        expect(serialized).not.toContain("Authorization");
        expect(serialized).not.toContain("curl");
      }
      expect(structured.sources.structured.excerpt).toBe(
        `Closed at Tier 2 (live): <unparsed evidence redacted, ${prose.length} chars>`,
      );
      expect(comment.sources.comment.declarations[0]?.excerpt).toBe(
        `Closed at Tier 2 (live): <unparsed evidence redacted, ${prose.length} chars>`,
      );
      expect(structured.sources.comment.declarations[0]?.excerpt).toContain("record-only probe `<command redacted>` target ");
    });

    it.each([
      [
        "record-only target and predicate",
        "record-only probe `probe-cmd` target svc-Bearer-sk-live-LEAK-target observed 2026-11-04T09:15:00Z result: pass ran curl -H Authorization: Bearer sk-live-LEAK-predicate",
      ],
      [
        "merge-head postMerge",
        "probe `probe-cmd` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: ran curl -H Authorization: Bearer sk-live-LEAK-postmerge",
      ],
    ])("rebuilt Tier 2 excerpts redact free-text fields (%s) on both sides", (_label, evidence) => {
      const fromComment = conflictOf(`Closed at Tier 2 (live): ${evidence}`, { tier: "tier2", probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE });
      const fromStructured = conflictOf(TIER1_LINE, { tier: "tier2", probeEvidence: evidence });
      expect(fromComment.sources.comment.status).toBe("valid");
      expect(fromStructured.sources.structured.status).toBe("valid");
      for (const conflict of [fromComment, fromStructured]) {
        const serialized = JSON.stringify(conflict);
        expect(serialized).not.toContain("sk-live-LEAK");
        expect(serialized).not.toContain("Authorization");
        expect(serialized).toMatch(/redacted, \d+ chars>/);
      }
    });

    it("rebuilt Tier 1 excerpts redact the reason and carrier on both sides", () => {
      const leaky = {
        tier: "tier1" as const,
        reason: "ran curl -H Authorization: Bearer sk-live-LEAK-reason",
        landing: { mode: "landingDelegated" as const, prNumber: 42, carrier: "done-close-landing-backstop" as const },
      };
      const leakyLine =
        "Closed at Tier 1 (landed, not liveness-probed): landing-delegated PR #42 via sk-live-LEAK-carrier — ran curl -H Authorization: Bearer sk-live-LEAK-reason. Liveness unverified.";
      const fromComment = conflictOf(leakyLine, TIER1_DECLARATION);
      const fromStructured = conflictOf(TIER1_LINE, leaky);
      expect(fromComment.sources.comment.status).toBe("valid");
      expect(fromStructured.sources.structured.excerpt).toContain(
        "landing-delegated PR #42 via <carrier redacted, 27 chars> — <reason redacted,",
      );
      for (const conflict of [fromComment, fromStructured]) {
        const serialized = JSON.stringify(conflict);
        expect(serialized).not.toContain("sk-live-LEAK");
        expect(serialized).not.toContain("Authorization");
      }
    });

    it("accepts an exactly equivalent dual source and keeps the original comment with one declaration", () => {
      const comment = `Sweep consumed.\n\n${SOURCE_RECORD_ONLY_LINE}\n\nFollow-up: none.`;
      const resolution = resolveDoneTierDeclarationSources(comment, {
        tier: "tier2",
        probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE,
      });
      expect(resolution).toEqual({ ok: true, source: "equivalent", commentBody: comment });
      if (!resolution.ok) return;
      expect(resolution.commentBody?.split("\n").filter((line) => line.startsWith("Closed at Tier"))).toHaveLength(1);
    });

    it("accepts an exactly equivalent Tier 1 dual source unchanged", () => {
      const comment = `Context\n\n${TIER1_LINE}\n\nFollow-up`;
      expect(resolveDoneTierDeclarationSources(comment, TIER1_DECLARATION)).toEqual({
        ok: true,
        source: "equivalent",
        commentBody: comment,
      });
    });

    it("accepts an equivalent merge-head Tier 2 dual source unchanged", () => {
      const comment = `Context\nClosed at Tier 2 (live): ${MERGE_HEAD_EVIDENCE}`;
      expect(resolveDoneTierDeclarationSources(comment, { tier: "tier2", probeEvidence: MERGE_HEAD_EVIDENCE })).toEqual({
        ok: true,
        source: "equivalent",
        commentBody: comment,
      });
    });

    it("structured-only renders exactly one canonical line after the caller body", () => {
      expect(resolveDoneTierDeclarationSources("Sweep consumed.", {
        tier: "tier2",
        probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE,
      })).toEqual({ ok: true, source: "structured", commentBody: `Sweep consumed.\n\n${SOURCE_RECORD_ONLY_LINE}` });
    });

    it("comment-only passes the comment through untouched for the evaluator", () => {
      const comment = `Sweep consumed.\n\n${SOURCE_RECORD_ONLY_LINE}\nClosed at Tier 0 (decision-only): extra`;
      expect(resolveDoneTierDeclarationSources(comment, undefined)).toEqual({ ok: true, source: "comment", commentBody: comment });
      expect(resolveDoneTierDeclarationSources(null, null)).toEqual({ ok: true, source: "none", commentBody: null });
    });

    it("refuses a full Tier 2 prefix inside probeEvidence instead of stripping it", () => {
      const conflict = conflictOf(SOURCE_RECORD_ONLY_LINE, {
        tier: "tier2",
        probeEvidence: SOURCE_RECORD_ONLY_LINE,
      });
      expect(conflict.conflicts).toContain("structured_declaration_malformed");
      expect(conflict.conflicts).toContain("sources_not_equivalent");
      expect(conflict.sources.structured.excerpt).toBe(
        `Closed at Tier 2 (live): <unparsed evidence redacted, ${SOURCE_RECORD_ONLY_LINE.length} chars>`,
      );
    });

    it("structured-only full-prefix input is not stripped: it renders verbatim and the evaluator refuses it", async () => {
      const rendered = resolveDoneTierDeclarationSources(null, {
        tier: "tier2",
        probeEvidence: SOURCE_RECORD_ONLY_LINE,
      });
      expect(rendered).toEqual({
        ok: true,
        source: "structured",
        commentBody: `Closed at Tier 2 (live): ${SOURCE_RECORD_ONLY_LINE}`,
      });
      if (!rendered.ok) return;
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        { ...tierIssue, deliveryRequirement: "record_only" as const },
        rendered.commentBody,
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
    });

    it("refuses multiple canonical comment declarations as ambiguous, even when one matches", () => {
      const conflict = conflictOf(
        `Context\n${SOURCE_RECORD_ONLY_LINE}\n${TIER1_LINE}`,
        { tier: "tier2", probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE },
      );
      expect(conflict.conflicts).toEqual(["comment_declaration_ambiguous", "sources_not_equivalent"]);
      expect(conflict.sources.comment).toMatchObject({ status: "ambiguous", declarationCount: 2 });
      expect(conflict.differingFields).toEqual(["declarationCount"]);
    });

    it("refuses the same canonical line repeated twice as ambiguous", () => {
      const conflict = conflictOf(
        `${SOURCE_RECORD_ONLY_LINE}\n\n${SOURCE_RECORD_ONLY_LINE}`,
        { tier: "tier2", probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE },
      );
      expect(conflict.conflicts).toContain("comment_declaration_ambiguous");
    });

    it.each([
      ["a Tier 1 comment and a Tier 2 structured object", `Context\n${TIER1_LINE}`, { tier: "tier2" as const, probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE }],
      ["a Tier 2 comment and a Tier 1 structured object", `Context\n${SOURCE_RECORD_ONLY_LINE}`, TIER1_DECLARATION],
      ["a Tier 0 comment and a Tier 2 structured object", "Context\nClosed at Tier 0 (decision-only): stale reason", { tier: "tier2" as const, probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE }],
    ])("refuses different tiers: %s", (_label, comment, declaration) => {
      const conflict = conflictOf(comment, declaration);
      expect(conflict.conflicts).toEqual(["sources_not_equivalent"]);
      expect(conflict.differingFields).toEqual(["tier"]);
      expect(conflict.sources.comment.status).toBe("valid");
      expect(conflict.sources.structured.status).toBe("valid");
    });

    it("refuses different record-only observation timestamps and names the differing field", () => {
      const conflict = conflictOf(SOURCE_RECORD_ONLY_LINE, {
        tier: "tier2",
        probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE.replace("2026-11-04T09:15:00Z", "2026-11-04T09:15:00Z-2026-11-04T09:20:00Z"),
      });
      expect(conflict.conflicts).toEqual(["sources_not_equivalent"]);
      expect(conflict.differingFields).toEqual(["observedEnd"]);

      const moved = conflictOf(SOURCE_RECORD_ONLY_LINE, {
        tier: "tier2",
        probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE.replace("2026-11-04T09:15:00Z", "2026-11-04T10:15:00Z"),
      });
      expect(moved.differingFields).toEqual(["observedStart"]);
    });

    it("refuses a different Tier 1 landing and names the differing fields", () => {
      const conflict = conflictOf(TIER1_LINE, { ...TIER1_DECLARATION, landing: { mode: "landedAtTip", mergeCommit: "1234567abcdef" } });
      expect(conflict.differingFields).toEqual(["landing.mergeCommit"]);
      const reason = conflictOf(TIER1_LINE, { ...TIER1_DECLARATION, reason: "Updated reason" });
      expect(reason.differingFields).toEqual(["reason"]);
    });

    it("refuses an equivalent pair whose shared evidence is malformed prose", () => {
      const conflict = conflictOf("Context\n\nClosed at Tier 2 (live): existing evidence\n\nFollow-up", {
        tier: "tier2",
        probeEvidence: "existing evidence",
      });
      expect(conflict.conflicts).toEqual(["comment_declaration_malformed", "structured_declaration_malformed"]);
      expect(conflict.differingFields).toEqual([]);
    });

    it("refuses a malformed comment declaration (evidence on the next line) beside a structured object", () => {
      const conflict = conflictOf(`Closed at Tier 2 (live):\n${SOURCE_RECORD_ONLY_EVIDENCE}`, {
        tier: "tier2",
        probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE,
      });
      expect(conflict.conflicts).toEqual(["comment_declaration_malformed", "sources_not_equivalent"]);
      expect(conflict.sources.comment.status).toBe("malformed");
    });

    it("refuses a stale same-tier declaration instead of replacing it", () => {
      const conflict = conflictOf("Closed at Tier 2 (live): stale evidence", {
        tier: "tier2",
        probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE,
      });
      expect(conflict.conflicts).toEqual(["comment_declaration_malformed", "sources_not_equivalent"]);
    });

    it("service backstop: a dual-source conflict refuses before any guard probe or close audit", async () => {
      const verdict = await evaluateDoneTransitionGuardForBackstopClose({
        db: mockDb,
        issue: { ...tierIssue, deliveryRequirement: "record_only", projectId: null, projectWorkspaceId: null, executionWorkspaceId: null },
        actorId: "execution-control-reconciliation",
        closeComment: `Sweep consumed.\n\n${SOURCE_RECORD_ONLY_LINE}`,
        structuredDoneTier: { tier: "tier2", probeEvidence: "Re-ran the sweep probe and it passed." },
      });
      expect(verdict.allowed).toBe(false);
      if (verdict.allowed) return;
      expect(verdict.code).toBe("done_tier_dual_source_conflict");
      if (verdict.code !== "done_tier_dual_source_conflict") return;
      expect(verdict.conflict.conflicts).toContain("sources_not_equivalent");
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(logActivity).not.toHaveBeenCalled();
    });

    it("service backstop: an equivalent dual source closes with the original comment and one declaration", async () => {
      const closeComment = `Sweep consumed.\n\n${SOURCE_RECORD_ONLY_LINE}`;
      const verdict = await evaluateDoneTransitionGuardForBackstopClose({
        db: mockDb,
        issue: { ...tierIssue, deliveryRequirement: "record_only", projectId: null, projectWorkspaceId: null, executionWorkspaceId: null },
        actorId: "execution-control-reconciliation",
        closeComment,
        structuredDoneTier: { tier: "tier2", probeEvidence: SOURCE_RECORD_ONLY_EVIDENCE },
      });
      expect(verdict.allowed, JSON.stringify(verdict)).toBe(true);
      if (!verdict.allowed) return;
      expect(verdict.closeComment).toBe(closeComment);
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(verdict.closeRowAudits[0]?.details).toMatchObject({
        tierForm: "record-only",
        observed: "2026-11-04T09:15:00Z",
        closingRunId: null,
      });
    });

    it("renders structured declarations only after both close doors resolve to done", () => {
      const route = readFileSync(new URL("../routes/issues.ts", import.meta.url), "utf8");
      const patchStatus = route.indexOf("const effectiveStatus =");
      const patchRender = route.indexOf('if (doneTier !== undefined && effectiveStatus === "done") {');
      const transitionComment = route.indexOf("const transitionCommentBody =");
      const transition = route.indexOf(
        "const transition = applyIssueExecutionPolicyTransition({",
        transitionComment,
      );
      const commentStatus = route.indexOf("const autoApproveEffectiveStatus =");
      const commentRender = route.indexOf('if (doneTier !== undefined && autoApproveEffectiveStatus === "done") {');

      expect(patchStatus).toBeGreaterThan(-1);
      expect(patchRender).toBeGreaterThan(patchStatus);
      expect(transitionComment).toBeGreaterThan(-1);
      expect(transitionComment).toBeLessThan(transition);
      expect(commentStatus).toBeGreaterThan(patchRender);
      expect(commentRender).toBeGreaterThan(commentStatus);
      expect(route).not.toContain('if (doneTier !== undefined && updateFields.status === "done")');
      expect(route).not.toContain("req.body.doneTier && req.body.reopen !== true");
    });
  });

  // SUP-21902 Tier 2 origin predicate fixtures: the probe head named in the
  // declaration (short sha), the full delivery merge head the default branch
  // resolves to, and an unrelated full sha for the mismatch regression.
  const T2_PROBE_HEAD = "aaaaaaaaaa";
  const T2_MERGE_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const T2_STRANGER_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const T2_DEFAULT_REF = "fold/tea-patches-v2026.722.0";

  function tier2Line(evidence: string) {
    return `Closed at Tier 2 (live): ${evidence}`;
  }

  function validTier2Evidence(head: string = T2_PROBE_HEAD) {
    return `probe \`curl https://app.example.com/health\` head ${head} post-merge: health endpoint reports the fix is live`;
  }

  function repoBackedTierIssue() {
    return {
      ...tierIssue,
      projectId: "project-1",
      projectWorkspaceId: "pw-1",
      executionWorkspaceId: "ew-1",
    };
  }

  // Resolve `/commits/{ref}` URLs the way the origin predicate calls them: a
  // listed ref maps to the sha it points at, `sha: null` is a 404 (unresolvable
  // on the remote), and any other URL 404s so unrelated probes never satisfy
  // the predicate by accident.
  function mockRefHeadResolutions(
    resolutions: Array<{ ref: string; sha: string | null; unprocessable?: string; status?: number }>,
  ) {
    ghFetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (!u.includes("/commits/")) return new Response(JSON.stringify({}), { status: 404 });
      for (const { ref, sha, unprocessable, status } of resolutions) {
        if (u.endsWith(`/commits/${encodeURIComponent(ref)}`)) {
          if (status !== undefined) {
            return new Response(JSON.stringify({ message: "provider error" }), { status });
          }
          if (unprocessable !== undefined) {
            return new Response(JSON.stringify({ message: unprocessable }), { status: 422 });
          }
          return sha === null
            ? new Response(JSON.stringify({ message: "Not Found" }), { status: 404 })
            : new Response(JSON.stringify({ sha }), { status: 200 });
        }
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    });
  }

  const T2_MERGED_AT = "2026-10-30T00:00:00.000Z";

  function setupTier2OriginMocks(
    recordedMergedPullRequests: Array<{ mergeCommitSha: string; mergedAt?: string }> = [
      { mergeCommitSha: T2_MERGE_SHA, mergedAt: T2_MERGED_AT },
    ],
    workspaceRow: Partial<Record<string, unknown>> = {},
  ) {
    ghFetchMock.mockReset();
    mockResolveGitHubToken.mockReset();
    mockResolveGitHubToken.mockResolvedValue({
      token: "test-token",
      scope: "company",
      secretName: "GITHUB_TOKEN",
    });
    setupDbMock({
      executionWorkspaces: [mockExecutionWorkspaceRow(workspaceRow)],
      issueWorkProducts: recordedMergedPullRequests.map((metadata) => ({ metadata })),
    });
  }

  describe("Tier 2 via accompanying comment", () => {
    beforeEach(() => {
      setupTier2OriginMocks();
    });

    it("SUP-21902: refuses a Tier 2 declaration whose evidence is arbitrary prose, not the probe/head/post-merge shape", async () => {
      // Distinguishing test (mutated from the pre-SUP-21902 arbitrary-prose
      // acceptance): non-empty prose matched the Tier 2 prefix and was accepted
      // with no verification; under the origin predicate it is malformed
      // evidence and the close fails closed before any GitHub call.
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line("probe output shows the fix is live."),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("machine-checkable");
      expect(result.reason).toContain("post-merge predicate");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("SUP-21902: refuses a valid-shape Tier 2 declaration whose named head differs from the delivery merge head", async () => {
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: T2_STRANGER_SHA },
        { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain(T2_PROBE_HEAD);
      expect(result.reason).toContain(T2_STRANGER_SHA);
      expect(result.reason).toContain(T2_MERGE_SHA);
      expect(result.reason).toContain("delivery merge head");
      expect(result.reason).toContain("recorded for this delivery");
      const commitsUrls = ghFetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/commits/"));
      expect(commitsUrls.some((url) => url.endsWith(`/commits/${encodeURIComponent(T2_PROBE_HEAD)}`))).toBe(true);
      // The comparison target is the recorded merge commit, never the live branch tip:
      // the guard must not resolve the default branch at all.
      expect(commitsUrls.some((url) => url.endsWith(`/commits/${encodeURIComponent(T2_DEFAULT_REF)}`))).toBe(false);
    });

    it("SUP-21902: refuses a Tier 2 declaration when no recorded delivery merge commit is available (merge_commit_unrecorded, no branch-tip fallback)", async () => {
      setupTier2OriginMocks([]);
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA },
        { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("merge_commit_unrecorded");
      expect(result.reason).toContain("no fallback to the live branch tip");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("SUP-21902: accepts a probe at the recorded merge commit even when the live branch tip has moved past it", async () => {
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA },
        { ref: T2_DEFAULT_REF, sha: T2_STRANGER_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
    });

    it("SUP-21902: refuses a valid-shape Tier 2 declaration whose named head does not resolve (head_unresolvable)", async () => {
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: null },
        { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("head_unresolvable");
      expect(result.reason).toContain(T2_PROBE_HEAD);
    });

    it("SUP-21902: GitHub's 422 \"No commit found\" for an unknown SHA-shaped head is head_unresolvable, not an unverifiable fault", async () => {
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: null, unprocessable: `No commit found for SHA: ${T2_PROBE_HEAD}` },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("head_unresolvable");
      expect(result.reason).toContain(T2_PROBE_HEAD);
    });

    it("SUP-21902: any other 422 from the commits probe is an unverifiable fault, never head_unresolvable", async () => {
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: null, unprocessable: "Validation Failed" },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("could not be verified");
      expect(result.reason).toContain("GitHub commits API returned 422");
      expect(result.reason).not.toContain("head_unresolvable");
    });

    it("SUP-21902: a 401 or 403 from the head resolver refuses the close (never admits on a provider auth failure)", async () => {
      for (const status of [401, 403]) {
        mockRefHeadResolutions([{ ref: T2_PROBE_HEAD, sha: null, status }]);
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          repoBackedTierIssue(),
          tier2Line(validTier2Evidence()),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("could not be verified");
        expect(result.reason).not.toContain("head_unresolvable");
      }
    });

    it("SUP-21902: accepts a valid post-merge Tier 2 declaration whose named head is the delivery merge head", async () => {
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA },
        { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("Tier 2 declaration found:");
      expect(result.reason).toContain("post-merge:");
    });

    it("SUP-21902: refuses a valid-shape Tier 2 declaration on a card with no resolvable delivery repository (fail closed)", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        { ...tierIssue, projectId: null, projectWorkspaceId: null, executionWorkspaceId: null },
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("no delivery repository is resolvable");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("SUP-21902: accepts a probe at the recorded merge commit when the repository has no default branch ref (the predicate never reads it)", async () => {
      setupTier2OriginMocks(undefined, { baseRef: null });
      mockRefHeadResolutions([{ ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA }]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
    });

    it("SUP-21902: a recorded merge commit shorter than 40 hex never matches, even when it is a prefix of the resolved probe head", async () => {
      for (const shortRecorded of [T2_MERGE_SHA.slice(0, 7), T2_PROBE_HEAD, T2_MERGE_SHA.slice(0, 39)]) {
        setupTier2OriginMocks([{ mergeCommitSha: shortRecorded, mergedAt: T2_MERGED_AT }]);
        mockRefHeadResolutions([{ ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA }]);
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          repoBackedTierIssue(),
          tier2Line(validTier2Evidence()),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("merge_commit_unrecorded");
      }
    });

    it("SUP-21902: compares the probe head only with the most recent merged PR's commit (PR#1 at A, PR#2 at B: probe at A refused, probe at B allowed)", async () => {
      // Newest row listed first so the outcome cannot depend on row order.
      const recorded = [
        { mergeCommitSha: T2_STRANGER_SHA, mergedAt: "2026-10-31T00:00:00.000Z" },
        { mergeCommitSha: T2_MERGE_SHA, mergedAt: "2026-10-29T00:00:00.000Z" },
      ];
      const probeAtB = "bbbbbbbbbb";
      const resolutions = [
        { ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA },
        { ref: probeAtB, sha: T2_STRANGER_SHA },
      ];

      setupTier2OriginMocks(recorded);
      mockRefHeadResolutions(resolutions);
      const atA = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence(T2_PROBE_HEAD)),
        null,
        () => Promise.resolve([]),
      );
      expect(atA.allowed).toBe(false);
      expect(atA.tier).toBe(null);
      expect(atA.reason).toContain(T2_STRANGER_SHA);
      expect(atA.reason).toContain("recorded for this delivery");

      setupTier2OriginMocks(recorded);
      mockRefHeadResolutions(resolutions);
      const atB = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence(probeAtB)),
        null,
        () => Promise.resolve([]),
      );
      expect(atB.allowed).toBe(true);
      expect(atB.tier).toBe("tier2");
    });

    it("SUP-21902: refuses (merge_commit_unrecorded) when the most recent merged rows tie on mergedAt with different commits", async () => {
      setupTier2OriginMocks([
        { mergeCommitSha: T2_MERGE_SHA, mergedAt: T2_MERGED_AT },
        { mergeCommitSha: T2_STRANGER_SHA, mergedAt: T2_MERGED_AT },
      ]);
      mockRefHeadResolutions([{ ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA }]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("merge_commit_unrecorded");
    });

    it("SUP-21902: refuses malformed Tier 2 shapes (missing probe command, head, or post-merge predicate) without GitHub calls", async () => {
      for (const evidence of [
        "curl https://app.example.com/health head aaaaaaaaaa post-merge: fix is live",
        "probe `curl https://app.example.com/health` post-merge: fix is live",
        "probe `curl https://app.example.com/health` head aaaaaaaaaa",
      ]) {
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          repoBackedTierIssue(),
          tier2Line(evidence),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("machine-checkable");
      }
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("SUP-21902: refuses Tier 2 shapes missing exactly one part (empty probe command, empty post-merge predicate) and a case-and-whitespace probe head", async () => {
      for (const evidence of [
        // Only the probe command text is missing (empty backticks); every
        // other part of the shape is present, so dropping the command
        // capture from the shape check would admit this.
        "probe `` head aaaaaaaaaa post-merge: fix is live",
        // Only the post-merge predicate is missing (empty after the colon);
        // every other part is present, so allowing an empty predicate
        // would admit this.
        "probe `curl -sf https://tea-core.example/healthz` head aaaaaaaaaa post-merge:",
        // Probe head carries whitespace inside it (and upper case), so it
        // is not a resolvable hex ref; trimming or case-folding a captured
        // head into a match would admit this.
        "probe `curl -sf https://tea-core.example/healthz` head AAAA AAAA post-merge: fix is live",
      ]) {
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          repoBackedTierIssue(),
          tier2Line(evidence),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("machine-checkable");
      }
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("SUP-22541: accepts an uppercase Tier 2 probe head at the recorded merge commit (H2: the captured head is case-folded before resolution)", async () => {
      // The shape regex accepts uppercase hex, and the guard folds the
      // captured head to lowercase before resolving it: dropping the
      // casefold would resolve the uppercase ref (404 on a case-sensitive
      // remote) and refuse this close.
      mockRefHeadResolutions([{ ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA }]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(validTier2Evidence(T2_PROBE_HEAD.toUpperCase())),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
      const commitsUrls = ghFetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/commits/"));
      expect(commitsUrls.some((url) => url.endsWith(`/commits/${encodeURIComponent(T2_PROBE_HEAD)}`))).toBe(true);
    });

    it("SUP-22541: refuses Tier 2 probe heads with padding or interior whitespace at the shape check with zero GitHub calls (H18 is an equivalent mutant; regression coverage only)", async () => {
      // Mutant H18 (adding trim() to the captured probe head) is equivalent:
      // the shape's head group accepts hex only and can never capture
      // whitespace, so trim() is a no-op for every reachable input and no
      // test can kill it. This test is kept as behavioural regression
      // coverage proving whitespace-bearing heads are refused at the shape
      // check with zero GitHub calls.
      for (const evidence of [
        "probe `curl -sf https://tea-core.example/healthz` head  aaaaaaaaaa post-merge: fix is live",
        "probe `curl -sf https://tea-core.example/healthz` head aaaaaaaaaa  post-merge: fix is live",
        "probe `curl -sf https://tea-core.example/healthz` head \taaaaaaaaaa post-merge: fix is live",
      ]) {
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          repoBackedTierIssue(),
          tier2Line(evidence),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("machine-checkable");
      }
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("allows transition with Tier 2 declaration and evidence on the following line", async () => {
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA },
        { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        `Some context\nClosed at Tier 2 (live):\n${validTier2Evidence()}`,
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
    });

    it("rejects Tier 2 declaration with empty evidence and no following line", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Closed at Tier 2 (live):",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("Tier 2");
    });

    it("rejects Tier 2 declaration with only whitespace on the following line", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Closed at Tier 2 (live):\n   ",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
    });

    it("SUP-24299: refuses a merge-head Tier 2 declaration that also carries the Tier 1 marker, even when the probe head would resolve", async () => {
      // Every provider mock would accept this evidence without the marker (see
      // the acceptance test above), so only the tier-conflict refusal can stop it.
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA },
        { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(`${validTier2Evidence()}. Liveness unverified.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.code).toBe("done_transition_tier_conflict");
      expect(result.reason).toContain("mutually exclusive");
      expect(result.reason).toContain(TIER2_FORM);
      expect(result.remedy).toContain(TIER1_FORM);
      expect(ghFetchMock).not.toHaveBeenCalled();
    });
  });

  // SUP-22801: a record_only card owes no repository landing, so the shared
  // done-tier evaluator accepts a machine-checkable record-only live-evidence
  // grammar (probe command, observed target, UTC observation instant, pass
  // predicate/result) with no merge head, and refuses prose, malformed
  // components, impossible instants, and failing predicates. The merge-head
  // contract for repository_delivery cards is byte-for-byte unchanged.
  describe("record-only Tier 2 live evidence (SUP-22801)", () => {
    function recordOnlyTierIssue() {
      return { ...tierIssue, deliveryRequirement: "record_only" as const };
    }

    const RECORD_ONLY_EVIDENCE =
      "record-only probe `curl -fsS https://ops.example.com/api/sweep/healthz` target https://ops.example.com observed 2026-11-04T09:15:00Z result: pass exit 0 the sweep consumption point served 42 fresh records";

    beforeEach(() => {
      // A record-only close must resolve nothing on GitHub: no token, no repo,
      // no probe head. Reset every provider mock so any call is a failure.
      setupDbMock({});
      mockResolveGitHubToken.mockReset();
      ghFetchMock.mockReset();
      vi.mocked(logActivity).mockClear();
    });

    // SUP-24079: the examples the 422 remedy advertises must be executable inputs
    // to the real parser. Examples are extracted from the remedy text itself.
    describe("advertised remedy examples (SUP-24079)", () => {
      const INSTANT_PLACEHOLDER = "<UTC ISO-8601 timestamp>";
      const FIRST_INSTANT = "2026-11-06T21:02:39Z";
      const SECOND_INSTANT = "2026-11-06T21:04:24Z";
      const PREFIX = "Closed at Tier 2 (live): ";

      function advertisedForms(): string[] {
        const forms = [...TIER2_RECORD_ONLY_FORM.matchAll(/"(Closed at Tier 2 \(live\): [^"]+)"/g)].map((m) => m[1]!);
        expect(forms.length).toBe(2);
        return forms;
      }

      function fill(form: string): string {
        return form
          .replace("<probe command>", "curl -fsS https://ops.example.com/healthz")
          .replace("<observed target>", "https://ops.example.com")
          .replace("<exit code>", "0")
          .replace("<pass predicate and observed result>", "endpoint healthy")
          .replace(INSTANT_PLACEHOLDER, FIRST_INSTANT)
          .replace(INSTANT_PLACEHOLDER, SECOND_INSTANT);
      }

      it("advertises the range and single-instant forms with no square brackets", () => {
        const [range, single] = advertisedForms();
        expect(range).toContain(`observed ${INSTANT_PLACEHOLDER}-${INSTANT_PLACEHOLDER} result:`);
        expect(single).toContain(`observed ${INSTANT_PLACEHOLDER} result:`);
        expect(TIER2_RECORD_ONLY_FORM).not.toMatch(/[[\]]/);
        expect(DONE_TIER_TIER2_RECORD_ONLY_JSON).not.toMatch(/[[\]]/);
        expect(DONE_TIER_RECORD_ONLY_STRUCTURED_FORMS).not.toMatch(/[[\]]/);
      });

      it("accepts every comment-form example the remedy advertises", async () => {
        for (const form of advertisedForms()) {
          const comment = fill(form);
          expect(comment.startsWith(PREFIX)).toBe(true);
          const result = await evaluateDoneTierDeclaration(
            mockDb,
            recordOnlyTierIssue(),
            tier2Line(comment.slice(PREFIX.length)),
            null,
            () => Promise.resolve([]),
          );
          expect(result.allowed, comment).toBe(true);
          expect(result.tier).toBe("tier2");
        }
      });

      it("accepts the structured probeEvidence example and states the prefix is excluded", async () => {
        const evidence = /"probeEvidence": "([^"]+)"/.exec(DONE_TIER_TIER2_RECORD_ONLY_JSON)![1]!;
        expect(evidence.startsWith(PREFIX.trim())).toBe(false);
        expect(DONE_TIER_RECORD_ONLY_PROBE_EVIDENCE_NOTE).toContain(`excludes the "${PREFIX}" prefix`);
        expect(DONE_TIER_RECORD_ONLY_STRUCTURED_FORMS).toContain(DONE_TIER_RECORD_ONLY_PROBE_EVIDENCE_NOTE);
        const single = evidence.replace(`${INSTANT_PLACEHOLDER}-${INSTANT_PLACEHOLDER}`, INSTANT_PLACEHOLDER);
        for (const form of [evidence, single]) {
          const result = await evaluateDoneTierDeclaration(
            mockDb,
            recordOnlyTierIssue(),
            tier2Line(fill(form)),
            null,
            () => Promise.resolve([]),
          );
          expect(result.allowed, form).toBe(true);
        }
      });
    });

    it("accepts a valid record-only declaration on a record_only card with no repo and no merged work product", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        recordOnlyTierIssue(),
        tier2Line(RECORD_ONLY_EVIDENCE),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("record-only probe");
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveGitHubToken).not.toHaveBeenCalled();
    });

    describe("record-only pass contradictions", () => {
      describe("structured probe-run counters", () => {
        const SWITCH = "PAPERCLIP_RECORD_ONLY_PROBE_COUNTERS_REQUIRED";
        const withPredicate = (predicate: string) => RECORD_ONLY_EVIDENCE.replace(
          /result: pass .+$/, `result: pass ${predicate}`,
        );
        const evaluatePredicate = (predicate: string) => evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(), tier2Line(withPredicate(predicate)),
          null, () => Promise.resolve([]),
        );

        beforeEach(() => {
          vi.stubEnv(SWITCH, undefined);
          vi.mocked(logger.warn).mockClear();
        });
        afterEach(() => vi.unstubAllEnvs());

        // Verbatim declaration lines from the measured window. The truthful
        // prose-only record is intentionally undetermined until it adds counts.
        const windowDeclarations = {
          "SUP-25216": "Closed at Tier 2 (live): record-only probe `node scripts/ci/unenqueued-green-pr-scan.mjs --arm` target TEA-Core/Trading-Signal-Platform, TEA-Core/paperclip-agent-tools, TEA-Core/paperclip, TEA-Core/paperclip-smart-router observed 2026-11-25T07:02:08Z result: pass fresh read of latest alarm workflow run #45560189666 shows completed success at 2026-11-25T06:23:45Z; scan result from this cycle failed closed across all four repositories due unavailable check-run App token; armed=0, overrides=0. Existing TEA-Core/paperclip #1255 remains unqueued on fold/tea-patches-v2026.722.0. The sweep record is the deliverable.",
          "SUP-25218": "Closed at Tier 2 (live): record-only probe `node scripts/ci/unenqueued-green-pr-scan.mjs --arm` target TEA-Core/Trading-Signal-Platform main, TEA-Core/paperclip-agent-tools main, TEA-Core/paperclip fold/tea-patches-v2026.722.0 queues and unenqueued-green-pr-alarm observed 2026-11-25T08:02:19Z-2026-11-25T08:02:48Z result: pass queue censuses remained empty and latest alarm run 45566757696 succeeded; scan failed in all four repos for unavailable check-run App token, armed=0, no step-5 overrides.",
          "SUP-25220": "Closed at Tier 2 (live): record-only probe `node scripts/ci/unenqueued-green-pr-scan.mjs --arm` target GitHub merge queues and unenqueued-green-pr-alarm observed 2026-11-25T09:02:17Z-2026-11-25T09:02:51Z result: pass scan completed; armed=0 due to unavailable check-run App token; queues read; alarm success.",
          "SUP-25223": "Closed at Tier 2 (live): record-only probe `node scripts/ci/unenqueued-green-pr-scan.mjs --arm` target TEA-Core/Trading-Signal-Platform, TEA-Core/paperclip-agent-tools, TEA-Core/paperclip, TEA-Core/paperclip-smart-router observed 2026-11-25T11:00:28Z-2026-11-25T11:03:15Z result: pass documented the scan failure (all four repos unevaluated: required check-run App token unavailable), armed=0, no step-5 refusals or overrides, alarm latest scheduled run success (2026-11-25T10:14:00Z), and confirmed existing TEA-Core/paperclip #1255 has no mergeQueueEntry and its base queue had zero entries. No arming authorization was inferred from status data; the pre-scan census was omitted because armed=0 and overrides=0.",
          "SUP-25212": "Closed at Tier 2 (live): record-only probe `node scripts/ci/unenqueued-green-pr-scan.mjs --arm` target GitHub merge queues for TEA-Core/Trading-Signal-Platform/main, TEA-Core/paperclip-agent-tools/main, TEA-Core/paperclip/fold/tea-patches-v2026.722.0 and unenqueued-green-pr-alarm workflow observed 2026-11-25T06:04:00Z-2026-11-25T06:06:03Z result: pass scan exit 0, failed=0, armed=0, all sampled merge queues empty before and after, and latest alarm workflow run completed success",
          "SUP-25225": "Closed at Tier 2 (live): record-only probe `node scripts/ci/unenqueued-green-pr-scan.mjs --arm` target four configured repositories and all matched heads observed 2026-11-25T12:09:14Z-2026-11-25T12:10:16Z result: pass scan completed across 4 repositories with 0 failures; all 15 matched heads were refused by sanctioned hand-vet and no arms were issued (`armed=0`); all eligible queues were empty before and after; TSP alarm latest run completed success at 11:13:37Z.",
        };

        it.each([
          ["SUP-25216", false], ["SUP-25218", false], ["SUP-25220", false],
          ["SUP-25223", false], ["SUP-25212", false], ["SUP-25225", false],
        ] as const)("judges verbatim %s using only its asserted probe-run counters", async (card, allowed) => {
          const result = await evaluateDoneTierDeclaration(
            mockDb, recordOnlyTierIssue(), windowDeclarations[card],
            null, () => Promise.resolve([]),
          );
          expect(result.allowed).toBe(allowed);
          if (allowed) {
            expect(result.tier2Audit?.tierForm).toBe("record-only");
          } else {
            expect(result.code).toBe("done_transition_record_only_probe_missing_counter");
            expect(result.remedy).toContain("exit 0");
            expect(result.tier2Audit).toBeUndefined();
          }
        });

        // failed=0 without scanned=N>0 cannot tell a clean scan from one that evaluated nothing.
        it("accepts verbatim SUP-25212 once it also asserts scanned above zero", async () => {
          const result = await evaluateDoneTierDeclaration(
            mockDb, recordOnlyTierIssue(),
            windowDeclarations["SUP-25212"].replace("exit 0, failed=0,", "exit 0, scanned=3, failed=0,"),
            null, () => Promise.resolve([]),
          );
          expect(result.allowed).toBe(true);
        });

        it("accepts the truthful prose record after it declares its computed probe-run counters", async () => {
          const declaration = windowDeclarations["SUP-25225"].replace(
            "result: pass ", "result: pass exit 0 failed=0 scanned=4 ",
          );
          const result = await evaluateDoneTierDeclaration(
            mockDb, recordOnlyTierIssue(), declaration,
            null, () => Promise.resolve([]),
          );
          expect(result.allowed).toBe(true);
          expect(result.tier2Audit?.tierForm).toBe("record-only");
        });

        it("logs and accepts the verbatim truthful prose record in missing-counter fallback mode", async () => {
          vi.stubEnv(SWITCH, "off");
          const result = await evaluateDoneTierDeclaration(
            mockDb, recordOnlyTierIssue(), windowDeclarations["SUP-25225"],
            null, () => Promise.resolve([]),
          );
          expect(result.allowed).toBe(true);
          expect(logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
              code: "done_transition_record_only_probe_missing_counter", mode: "log_only",
            }),
            expect.stringContaining("undetermined"),
          );
        });

        it("refuses exit 2 and failed=4 with a counter reason, without failure prose", async () => {
          const result = await evaluatePredicate("exit 2 failed=4");
          expect(result.allowed).toBe(false);
          expect(result.code).toBe("done_transition_record_only_probe_contradiction");
          expect(result.reason).toContain("probe-run counter exit=2");
          expect(result.tier2Audit).toBeUndefined();
        });

        it.each([
          ["exit 2; failed=4", "exit=2"],
          ["failed=4", "failed=4"],
          ["scanned=0", "scanned=0"],
          ["unevaluated=4", "unevaluated=4"],
          ["exit 0; exit 2", "exit=2"],
          ["unevaluated=1e-400", "unevaluated=1e-400"],
        ])("refuses contradictory counters before prose markers: %s", async (predicate, counter) => {
          const result = await evaluatePredicate(`${predicate}; REFUSED`);
          expect(result.allowed).toBe(false);
          expect(result.code).toBe("done_transition_record_only_probe_contradiction");
          expect(result.reason).toContain(`probe-run counter ${counter}`);
          expect(result.tier2Audit).toBeUndefined();
        });

        it.each(["exit 0", "exit\t0", "exit  0", "exit\u00a00", "exit\f0", "exited 0", "exit 0.", "exit 0 scanned=42. failed=0.", "exit 0 scanned=4 failed=0 unevaluated=0."])(
          "accepts an explicit exit 0 with consistent scan counters: %s",
          async (predicate) => {
            const result = await evaluatePredicate(predicate);
            expect(result.allowed).toBe(true);
            expect(result.tier2Audit?.tierForm).toBe("record-only");
          },
        );

        it.each([
          ["endpoint healthy", "exit 0"],
          ["overrides=0 armed=0", "exit 0"],
          ["scan failed in all four repos for unavailable check-run App token; overrides=0 armed=0", "exit 0"],
          ["preexit 0 prescanned=4 unfailed=0 notunevaluated=0", "exit 0"],
          ["failed=0", "exit 0, scanned=<count above 0>"],
          ["scanned=4 failed=0", "exit 0"],
          ["unevaluated=0", "exit 0, scanned=<count above 0>, failed=0"],
          ["exit 0 scanned=4", "failed=0"],
          ["exit 0 failed=0", "scanned=<count above 0>"],
          ["exit 0 unevaluated=0", "scanned=<count above 0>, failed=0"],
        ])("refuses a pass without explicit exit 0 and complete scan counters: %s", async (predicate, missing) => {
          const result = await evaluatePredicate(predicate);
          expect(result.allowed).toBe(false);
          expect(result.code).toBe("done_transition_record_only_probe_missing_counter");
          expect(result.reason).toContain(`does not assert ${missing}.`);
          expect(result.remedy).toContain(`result: pass predicate: ${missing}.`);
          expect(result.remedy).toContain(TIER2_RECORD_ONLY_FORM);
          expect(result.tier2Audit).toBeUndefined();
        });

        it("does not borrow positive counters from the command, target, or other comment lines", async () => {
          const evidence = withPredicate("overrides=0 armed=0")
            .replace("`curl -fsS https://ops.example.com/api/sweep/healthz`", "`echo exit 0`")
            .replace("target https://ops.example.com", "target scanned=4 failed=0");
          const result = await evaluateDoneTierDeclaration(
            mockDb, recordOnlyTierIssue(), `${tier2Line(evidence)}\nScan: exit 0 scanned=4`,
            null, () => Promise.resolve([]),
          );
          expect(result.allowed).toBe(false);
          expect(result.code).toBe("done_transition_record_only_probe_missing_counter");
        });

        it.each(["0", "false", "OFF", " no "])("logs and accepts missing counters when disabled with %s", async (off) => {
          vi.stubEnv(SWITCH, off);
          const result = await evaluatePredicate("overrides=0 armed=0");
          expect(result.allowed).toBe(true);
          expect(result.tier2Audit?.tierForm).toBe("record-only");
          expect(logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
              code: "done_transition_record_only_probe_missing_counter",
              mode: "log_only",
              remedy: expect.stringContaining("exit 0"),
            }),
            expect.stringContaining("undetermined"),
          );
        });

        it.each(["10", "none", "known", "falsey", "offline", "nope"])(
          "keeps missing-counter enforcement on for non-switch value %s",
          async (value) => {
            vi.stubEnv(SWITCH, value);
            const result = await evaluatePredicate("overrides=0 armed=0");
            expect(result.allowed).toBe(false);
            expect(result.code).toBe("done_transition_record_only_probe_missing_counter");
            expect(result.remedy).toContain("Add the observed probe result");
            expect(result.remedy).toContain(TIER2_RECORD_ONLY_FORM);
            expect(logger.warn).not.toHaveBeenCalled();
          },
        );

        it("keeps missing-counter enforcement on for an empty switch", async () => {
          vi.stubEnv(SWITCH, "");
          const result = await evaluatePredicate("overrides=0 armed=0");
          expect(result.allowed).toBe(false);
          expect(result.code).toBe("done_transition_record_only_probe_missing_counter");
          expect(logger.warn).not.toHaveBeenCalled();
        });

        it.each(["exit 2 failed=4", "exit 0 unevaluated=4"])(
          "does not disable counter contradictions: %s",
          async (predicate) => {
            vi.stubEnv(SWITCH, "false");
            const result = await evaluatePredicate(predicate);
            expect(result.allowed).toBe(false);
            expect(result.code).toBe("done_transition_record_only_probe_contradiction");
            expect(result.tier2Audit).toBeUndefined();
          },
        );
      });

      it.each([
        ["exit_nonzero", "exit 2"],
        ["exit_nonzero", "exited 2"],
        ["failed_positive", "failed=1"],
        ["scanned_zero", "scanned=0"],
      ])("refuses %s in a pass predicate", async (marker, prose) => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(), tier2Line(`${RECORD_ONLY_EVIDENCE}; ${prose}`),
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier2Audit).toBeUndefined();
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
        expect(result.reason).toContain(marker);
        expect(result.reason).toContain(TIER2_RECORD_ONLY_FORM);
        expect(result.remedy).toContain("Close with result: fail and the observed nonzero exit");
      });

      it.each(["exit -2", "exited +02", "failed=001", "scanned=00", "EXIT 2", "FAILED=3"])(
        "refuses integer and case variants: %s",
        async (prose) => {
          const result = await evaluateDoneTierDeclaration(
            mockDb, recordOnlyTierIssue(), tier2Line(`${RECORD_ONLY_EVIDENCE}; ${prose}`),
            null, () => Promise.resolve([]),
          );
          expect(result.allowed).toBe(false);
          expect(result.code).toBe("done_transition_record_only_probe_contradiction");
        },
      );

      it.each([
        "scanned=0.0", "scanned=-0", "scanned=0e5", "scanned=.0", "scanned=0.", "failed=1.5", "failed=1e2",
        "failed=+.5e1", "exit 2.0", "exit -0.5", "exited 1e1", "exit 2.",
        "failed=1e-400", "exit 1e-400", "exited -1e-400",
      ])("refuses complete decimal contradiction form: %s", async (prose) => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(), tier2Line(`${RECORD_ONLY_EVIDENCE}; ${prose}`),
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
      });

      it.each([
        "exit 0.0", "exit -0", "exited 00.00", "exit 0e5",
      ])("does not refuse non-contradicting decimal form: %s", async (prose) => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(), tier2Line(`${RECORD_ONLY_EVIDENCE}; ${prose}`),
          null, () => Promise.resolve([]),
        );
        expect(result.code).not.toBe("done_transition_record_only_probe_contradiction");
        expect(result.allowed).toBe(true);
      });

      it.each([
        "scanned=0.5", "scanned=+.5", "scanned=1e2", "scanned=0.001", "failed=0.0", "failed=-1", "failed=0e3",
        "failed=.0", "scanned=1e-400", "scanned=-4", "unevaluated=-0.0",
      ])("refuses a negative or fractional count: %s", async (prose) => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(), tier2Line(`${RECORD_ONLY_EVIDENCE}; ${prose}`),
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
        expect(result.remedy).toContain("Close with result: fail and the observed nonzero exit");
        expect(result.remedy).toContain(TIER2_RECORD_ONLY_FORM);
      });

      it("refuses a contradiction on the same-run comment path", async () => {
        setupDbMock({
          heartbeatRuns: [
            { id: "run-1", companyId: "company-1", startedAt: new Date("2026-11-04T09:00:00Z"), createdAt: new Date("2026-11-04T08:58:00Z") },
          ],
        });
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(), null, "run-1",
          () => Promise.resolve([mockComment(tier2Line(`${RECORD_ONLY_EVIDENCE}; exit 2`), "run-1")]),
        );
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
      });

      it("keeps a structured system-backstop contradiction from producing a close audit", async () => {
        const result = await evaluateDoneTransitionGuardForBackstopClose({
          db: mockDb,
          issue: { ...recordOnlyTierIssue(), projectId: null, projectWorkspaceId: null, executionWorkspaceId: null },
          actorId: "execution-control-reconciliation",
          closeComment: null,
          structuredDoneTier: { tier: "tier2", probeEvidence: `${RECORD_ONLY_EVIDENCE}; exit 2` },
        });
        expect(result.allowed).toBe(false);
        if (result.allowed) return;
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
        expect(logActivity).not.toHaveBeenCalled();
      });

      it.each([
        "exit criteria met",
        "anon request refused 401",
        "failed closed on anon request, expected negative path confirmed",
        "the scan failed closed on anonymous requests as expected",
        "expected-negative probe: REFUSED, non-clean anonymous path, partial failure of the unauthenticated check",
        "the scan failed closed on all 4 repos because GH_CI_ONLY_TOKEN and GH_TOKEN are unavailable",
        "exit 0; exited 0; exit -0; exited +00; failed=0; scanned=12",
        "preexit 2; failed=0; scanned=01; unREFUSED; non-cleanliness",
      ])("accepts harmless trailing prose: %s", async (prose) => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(), tier2Line(`${RECORD_ONLY_EVIDENCE}; ${prose}`),
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier2");
        expect(result.tier2Audit).toMatchObject({ tierForm: "record-only" });
      });

      it.each([
        "scanned=0, failed=4 because required check-run App token was unavailable",
        "scan failed closed with exit 2 in all four repos due unavailable GH_CI_ONLY_TOKEN/GH_TOKEN",
        "scan failed with exit 2 due to missing check-run App token",
        "all four scans exited 2 because the CheckRun App token is unavailable",
        "scan executed but failed closed (exit 2; scanned=0, failed=4, check-run App token unavailable)",
        "exited 2 with check-run App token unavailable for all four repositories (scan failure recorded, not a clean scan)",
      ])("refuses recurrence evidence: %s", async (prose) => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(), tier2Line(`${RECORD_ONLY_EVIDENCE}; ${prose}`),
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
        expect(result.tier2Audit).toBeUndefined();
      });

      it("accepts a clean recurrence scan with separate REFUSED-vet lines", async () => {
        const evidence = RECORD_ONLY_EVIDENCE.replace(
          "the sweep consumption point served 42 fresh records",
          "scanned=4 failed=0 matched=29 armed=0 exit 0",
        );
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(),
          `${tier2Line(evidence)}\n\nVet: REFUSED missing paperclip/approved; exit 1`,
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier2");
        expect(result.tier2Audit).toMatchObject({ tierForm: "record-only", probeEvidence: evidence });
      });

      // The sanctioned sweep declaration: a passing primary scan followed by the
      // required `--vet=N --repo=OWNER/REPO` hand-vets. Expected-negative vet
      // verdicts (REFUSED, `--vet` exit 1) are valid report text; only the
      // observed counters judge the pass.
      const PRIMARY_SCAN = "scan exit 0 repos=4 scanned=4 failed=0 matched=6 armed=0";
      const VET_ENTRIES = [1, 2, 3, 4, 5, 6]
        .map((n) => `--vet=${n} --repo=acme/app-${n} REFUSED missing approval status`)
        .join("; ");
      const sweepDeclaration = (predicate: string, target?: string) => evaluateDoneTierDeclaration(
        mockDb, recordOnlyTierIssue(),
        tier2Line(
          RECORD_ONLY_EVIDENCE
            .replace(/result: pass .+$/, `result: pass ${predicate}`)
            .replace("target https://ops.example.com", `target ${target ?? "https://ops.example.com"}`),
        ),
        null, () => Promise.resolve([]),
      );

      it("accepts a passing scan followed by six REFUSED --vet hand-vets", async () => {
        const result = await sweepDeclaration(`${PRIMARY_SCAN}; ${VET_ENTRIES}`);
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier2");
        expect(result.tier2Audit).toMatchObject({ tierForm: "record-only" });
      });

      it("accepts expected-negative REFUSED text anywhere beside clean counters", async () => {
        const result = await sweepDeclaration(`${PRIMARY_SCAN}; diagnostic probe REFUSED by upstream; ${VET_ENTRIES}`);
        expect(result.allowed).toBe(true);
      });

      it("accepts the verbatim SUP-25208 resumed exit-0 cycle that quotes the vet's exit 1", async () => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(),
          "Closed at Tier 2 (live): record-only probe `node scripts/ci/unenqueued-green-pr-scan.mjs --arm` target four-repository GitHub scan, sanctioned hand-vet of all 15 refusals, merge queue census for paperclip-agent-tools/main and paperclip/fold/tea-patches-v2026.722.0, and TSP alarm workflow observed 2026-11-25T03:05:41Z-2026-11-25T03:08:07Z result: pass scan exit 0 with 4 repositories scanned, 0 failures, 0 arms; all 15 refusals confirmed by `--vet` exit 1 due to missing approval status; both post-scan queues had 0 entries; alarm run #45532095491 completed/success. Existing paperclip #1255 remains unqueued; no sweep arm claimed.",
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(true);
        expect(result.tier2Audit).toMatchObject({ tierForm: "record-only" });
      });

      it("accepts the clean SUP-25178 cycle: 16 sanctioned vet REFUSED verdicts and an explicit scan result", async () => {
        const vets = Array.from({ length: 16 }, (_, i) => `--vet=${i + 1} --repo=acme/app REFUSED missing paperclip/approved`).join("; ");
        const result = await sweepDeclaration(
          `scan exit 0 repos=4 scanned=4 failed=0 matched=16 armed=0 reported=0 unevaluated=0 flagged=0 needs_rebase=0; ${vets}`,
        );
        expect(result.allowed).toBe(true);
      });

      it.each([
        ["vet_form_exit_1", `${PRIMARY_SCAN}; --vet=1 --repo=acme/app exit 1`],
        ["backticked vet exit 1", `${PRIMARY_SCAN}; \`--vet\` exit 1 for every refusal`],
        ["vet exited 1 after the scan", `${PRIMARY_SCAN}; --vet=2 exited 1.`],
      ])("exempts only the sanctioned hand-vet exit 1: %s", async (_name, predicate) => {
        expect((await sweepDeclaration(predicate)).allowed).toBe(true);
      });

      it.each([
        ["bare exit 1", `${PRIMARY_SCAN}; exit 1`],
        ["vet exit 2", `${PRIMARY_SCAN}; --vet=1 --repo=acme/app exit 2`],
        ["vet exit 10", `${PRIMARY_SCAN}; --vet=1 exit 10`],
        ["vet exit 1.5", `${PRIMARY_SCAN}; --vet=1 exit 1.5`],
        ["exit 1 detached from its vet", `${PRIMARY_SCAN}; --vet=1 REFUSED missing x; exit 1`],
        ["failed scan hidden beside a vet exit 1", `scan exit 2 scanned=4 failed=0; --vet=1 exit 1`],
      ])("still refuses a nonzero exit outside the sanctioned vet form: %s", async (_name, predicate) => {
        const result = await sweepDeclaration(predicate);
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
        expect(result.reason).toContain("exit_nonzero");
      });

      it("does not let a vet exit 1 stand in for the explicit exit 0 proof", async () => {
        const result = await sweepDeclaration("scanned=4 failed=0 armed=0; --vet=1 --repo=acme/app exit 1");
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_missing_counter");
      });

      it.each([
        ["failed_positive", "scan exit 0 scanned=4 failed=2 armed=0"],
        ["exit_nonzero", "scan exit 2 scanned=4 failed=0 armed=0"],
        ["scanned_zero", "scan exit 0 scanned=0 failed=0 armed=0"],
      ])("still refuses a failed primary scan (%s) alongside REFUSED hand-vets", async (marker, scan) => {
        const result = await sweepDeclaration(`${scan}; ${VET_ENTRIES}`);
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
        expect(result.reason).toContain(marker);
        expect(result.tier2Audit).toBeUndefined();
      });

      it.each([
        ["PASS", "exit 2", "done_transition_record_only_probe_contradiction"],
        ["PASS", "exit 0", undefined],
        ["FAIL", "exit 2", undefined],
      ])("refuses result: %s with %s", async (verdict, predicate, code) => {
        const evidence = RECORD_ONLY_EVIDENCE.replace(/result: pass .+$/, `result: ${verdict} ${predicate}`);
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(), tier2Line(evidence), null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        if (code) expect(result.code).toBe(code);
        expect(result.tier2Audit).toBeUndefined();
      });

      it("accepts result: fail when the predicate asserts a nonzero exit", async () => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(),
          tier2Line(RECORD_ONLY_EVIDENCE.replace(/result: pass .+$/, "result: fail scan exit 2 scanned=0 failed=4 token unavailable")),
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier2");
        expect(result.tier2Audit).toMatchObject({
          tierForm: "record-only",
          probeOutcome: "fail",
          failureMarker: "exit_nonzero",
          failureCounter: "exit=2",
        });
      });

      it("refuses result: fail that restates a clean pass", async () => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(),
          tier2Line(RECORD_ONLY_EVIDENCE.replace(/result: pass .+$/, `result: fail ${PRIMARY_SCAN}; ${VET_ENTRIES}`)),
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
        expect(result.reason).toContain("exit_zero");
        expect(result.tier2Audit).toBeUndefined();
      });

      it("refuses result: fail whose only nonzero exit is a sanctioned vet", async () => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(),
          tier2Line(RECORD_ONLY_EVIDENCE.replace(
            /result: pass .+$/,
            "result: fail armed=0 REFUSED; --vet=1 --repo=acme/app exit 1",
          )),
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_missing_counter");
        expect(result.tier2Audit).toBeUndefined();
      });

      it("refuses result: fail with no exit token even when the prose says the scan failed", async () => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(),
          tier2Line(RECORD_ONLY_EVIDENCE.replace(/result: pass .+$/, "result: fail scan failed closed and REFUSED every candidate")),
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_missing_counter");
        expect(result.tier2Audit).toBeUndefined();
      });

      it("refuses a pass whose predicate asserts a nonzero exit", async () => {
        const result = await sweepDeclaration("scan exit 2 scanned=4 failed=0");
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
        expect(result.tier2Audit).toBeUndefined();
      });

      // SUP-25199: the declaration's target is judged on the same counters as its predicate.
      it("refuses the verbatim SUP-25170 declaration whose target carries scan exit 2", async () => {
        const result = await evaluateDoneTierDeclaration(
          mockDb, recordOnlyTierIssue(),
          "Closed at Tier 2 (live): record-only probe `node scripts/ci/unenqueued-green-pr-scan.mjs --arm` target four configured repositories; scan exit 2, armed=0, TEA-Core/paperclip #1255 remains unqueued and TSP alarm latest run success. observed 2026-11-24T17:35:12Z-2026-11-24T17:37:45Z result: pass no arm calls made; token failure recorded; queue and alarm state captured.",
          null, () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
        expect(result.reason).toContain("exit=2 (exit_nonzero) in the declaration target");
        expect(result.tier2Audit).toBeUndefined();
      });

      it.each([
        ["failed=4", "failed_positive"],
        ["scanned=0", "scanned_zero"],
        ["exited 2", "exit_nonzero"],
      ])("refuses a clean predicate when the target asserts %s", async (targetCounter, marker) => {
        const result = await sweepDeclaration(PRIMARY_SCAN, `four repositories ${targetCounter}`);
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_contradiction");
        expect(result.reason).toContain(`(${marker}) in the declaration target`);
      });

      it("accepts a target that quotes a clean counter and never counts it as proof", async () => {
        expect((await sweepDeclaration(PRIMARY_SCAN, "four repositories scanned=4 failed=0")).allowed).toBe(true);
        const noProof = await sweepDeclaration("armed=0", "four repositories scan exit 0 scanned=4 failed=0");
        expect(noProof.allowed).toBe(false);
        expect(noProof.code).toBe("done_transition_record_only_probe_missing_counter");
      });

      // Verbatim accepted false greens: no probe-run counter anywhere in the predicate.
      it.each([
        ["SUP-25163", "token-unavailable failures for all four repos with armed=0; PR #1255 mergeQueueEntry was null; alarm workflow latest run #45411785392 completed success."],
        ["SUP-25176", "recorded queue state before/after, scan SUMMARY armed=0 (4/4 repo scans failed check-run App token unavailable; no PR evaluated or arm attempted), and alarm check (TSP latest run #45446019584 success; other three workflow lookups returned 404)."],
        ["SUP-25206", "alarm workflow latest run #45524305753 completed success; fresh GraphQL read for TEA-Core/paperclip #1255 on base fold/tea-patches-v2026.722.0 returned mergeQueueEntry null; scan attempted but all four repo scans failed because check-run App token unavailable, so no candidates evaluated and armed=0"],
        ["SUP-25210", "scan execution and alarm lookup completed; scan reported 4 repository check-run-token failures and `armed=0`; latest TSP alarm run #45538852558 succeeded at 2026-11-25T03:17:23Z."],
      ])("refuses the verbatim false green %s for lack of any probe-run counter", async (_card, predicate) => {
        const result = await sweepDeclaration(predicate);
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_record_only_probe_missing_counter");
      });
    });

    // SUP-24299: "Liveness unverified." is the Tier 1 suffix. The record-only
    // matcher ends in a catch-all predicate, so it used to accept the suffix as
    // predicate text and the close landed as both live and unverified.
    describe("Tier 1 marker on a record-only Tier 2 declaration (SUP-24299)", () => {
      const MARKER = "Liveness unverified.";

      it("refuses a record-only Tier 2 declaration whose body ends in the Tier 1 marker, with the tier-conflict code", async () => {
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(`${RECORD_ONLY_EVIDENCE}. ${MARKER}`),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.tier2Audit).toBeUndefined();
        expect(result.code).toBe(DONE_TRANSITION_TIER_CONFLICT_CODE);
        expect(result.code).toBe("done_transition_tier_conflict");
        expect(result.reason).toContain(MARKER);
        expect(result.reason).toContain("mutually exclusive");
        expect(result.reason).toContain(TIER2_RECORD_ONLY_FORM);
        expect(result.remedy).toContain(`remove "${MARKER}" from the Tier 2 line`);
        expect(result.remedy).toContain(TIER2_RECORD_ONLY_FORM);
        expect(result.remedy).toContain(TIER1_FORM);
        expect(ghFetchMock).not.toHaveBeenCalled();
      });

      it("refuses the marker on the same-run comment path with the same code", async () => {
        // Same seeded run as the accepted same-run record-only test, so without
        // the marker this comment would close.
        setupDbMock({
          heartbeatRuns: [
            { id: "run-1", companyId: "company-1", startedAt: new Date("2026-11-04T09:00:00Z"), createdAt: new Date("2026-11-04T08:58:00Z") },
          ],
        });
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          null,
          "run-1",
          () => Promise.resolve([mockComment(tier2Line(`${RECORD_ONLY_EVIDENCE} ${MARKER}`), "run-1")]),
        );
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_tier_conflict");
      });

      it("refuses the marker when the evidence sits on the line after the prefix, in any letter case", async () => {
        for (const marker of [MARKER, MARKER.toLowerCase(), MARKER.toUpperCase()]) {
          const result = await evaluateDoneTierDeclaration(
            mockDb,
            recordOnlyTierIssue(),
            `Closed at Tier 2 (live):\n${RECORD_ONLY_EVIDENCE} ${marker}`,
            null,
            () => Promise.resolve([]),
          );
          expect(result.allowed, marker).toBe(false);
          expect(result.code, marker).toBe("done_transition_tier_conflict");
        }
      });

      it("refuses the marker on a structured doneTier rendering of the record-only form", async () => {
        const resolution = resolveDoneTierDeclarationSources("Closing.", {
          tier: "tier2",
          probeEvidence: `${RECORD_ONLY_EVIDENCE} ${MARKER}`,
        });
        if (!resolution.ok) throw new Error("unexpected dual-source conflict");
        const rendered = resolution.commentBody;
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          rendered,
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.code).toBe("done_transition_tier_conflict");
      });

      it("positive control: the same record-only declaration without the marker is still accepted", async () => {
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(RECORD_ONLY_EVIDENCE),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier2");
        expect(result.code).toBeUndefined();
      });

      it("other Tier 2 refusals keep no tier-conflict code", async () => {
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line("the sweep consumed everything on schedule."),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.code).toBeUndefined();
      });
    });

    async function evaluateObservation(observation: string, verdict: "pass" | "fail" = "pass") {
      return evaluateDoneTierDeclaration(
        mockDb,
        recordOnlyTierIssue(),
        tier2Line(
          `record-only probe \`curl -fsS https://ops.example.com/healthz\` target https://ops.example.com observed ${observation} result: ${verdict} exit 0 endpoint healthy`,
        ),
        null,
        () => Promise.resolve([]),
      );
    }

    it("accepts observation ranges including the SUP-23277 sweep and equal endpoints", async () => {
      for (const observation of [
        "2026-11-06T21:02:39.503559Z-2026-11-06T21:04:24.162190Z",
        "2026-11-06T21:02:39.503559Z-2026-11-06T21:02:39.503559Z",
        "2026-11-06T21:02:39.1Z-2026-11-06T21:02:39.100000Z",
        "2026-11-06T21:02:39.100000Z-2026-11-06T21:02:39.1Z",
      ]) {
        const result = await evaluateObservation(observation);
        expect(result.allowed, observation).toBe(true);
        expect(result.tier, observation).toBe("tier2");
      }
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveGitHubToken).not.toHaveBeenCalled();
    });

    it.each(["1", "12", "123", "1234", "12345", "123456"])(
      "accepts %s fractional digits on a single instant and both range ends",
      async (fraction) => {
        for (const observation of [
          `2026-11-06T21:02:39.${fraction}Z`,
          `2026-11-06T21:02:39.${fraction}Z-2026-11-06T21:04:24.${fraction}Z`,
        ]) {
          const result = await evaluateObservation(observation);
          expect(result.allowed, observation).toBe(true);
          expect(result.tier, observation).toBe("tier2");
        }
      },
    );

    it("keeps observation-range evidence record-only on a repository_delivery card", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(
          "record-only probe `curl -fsS https://ops.example.com/healthz` target https://ops.example.com observed 2026-11-06T21:02:39.503559Z-2026-11-06T21:04:24.162190Z result: pass endpoint healthy",
        ),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("deliveryRequirement=record_only");
      expect(result.reason).toContain("probe `<probe command>` head <probe head sha> post-merge:");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("accepts a real leap-day observation instant while refusing the same day on a non-leap year", async () => {
      // SUP-22801 round-1 repair: the strict component + round-trip check must
      // not over-reject real calendar instants — 2024-02-29 is a real UTC day
      // and stays accepted even as 2026-02-29 is refused above.
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        recordOnlyTierIssue(),
        tier2Line(
          "record-only probe `curl -fsS https://ops.example.com/healthz` target https://ops.example.com observed 2024-02-29T23:59:59Z result: pass exit 0 endpoint healthy",
        ),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("accepts the same record-only declaration from the same-run comment path", async () => {
      // SUP-23490: the same-run path faces the closing-run lifetime gate too, so
      // the seeded run must have started before the cited observation — the
      // ordinary shape of a run that probed mid-execution — and the accepted
      // audit stamps the closing run identity beside the observation.
      setupDbMock({
        heartbeatRuns: [
          { id: "run-1", companyId: "company-1", startedAt: new Date("2026-11-04T09:00:00Z"), createdAt: new Date("2026-11-04T08:58:00Z") },
        ],
      });
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        recordOnlyTierIssue(),
        null,
        "run-1",
        () => Promise.resolve([mockComment(tier2Line(RECORD_ONLY_EVIDENCE), "run-1")]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
      expect(result.reason).toContain("same-run comment");
      expect(result.tier2Audit).toMatchObject({ closingRunId: "run-1", closingRunStartedAt: "2026-11-04T09:00:00.000Z" });
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("refuses arbitrary prose on a record_only card, naming the record-only accepted form verbatim", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        recordOnlyTierIssue(),
        tier2Line("the sweep consumed everything on schedule."),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("machine-checkable");
      expect(result.reason).toContain(TIER2_RECORD_ONLY_FORM);
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("refuses an impossible instant, a failing verdict, and a blank component, each naming the record-only form", async () => {
      for (const [evidence, expected] of [
        ["record-only probe `curl -fsS https://ops.example.com/healthz` target https://ops.example.com observed 2026-13-04T09:15:00Z result: pass endpoint healthy", "not a real UTC calendar instant"],
        // SUP-22801 round-1 repair: these components pass a bare Date.parse
        // because the engine NORMALIZES them (2026-02-31 -> 2026-03-03,
        // non-leap 2026-02-29 -> 2026-03-01, 24:00 -> next day); the strict
        // component + round-trip check must still refuse them.
        ["record-only probe `curl -fsS https://ops.example.com/healthz` target https://ops.example.com observed 2026-02-31T09:15:00Z result: pass endpoint healthy", "not a real UTC calendar instant"],
        ["record-only probe `curl -fsS https://ops.example.com/healthz` target https://ops.example.com observed 2026-02-29T09:15:00Z result: pass endpoint healthy", "not a real UTC calendar instant"],
        ["record-only probe `curl -fsS https://ops.example.com/healthz` target https://ops.example.com observed 2026-11-04T24:00:00Z result: pass endpoint healthy", "not a real UTC calendar instant"],
        ["record-only probe `curl -fsS https://ops.example.com/healthz` target https://ops.example.com observed 2026-11-04T09:15:00Z result: fail endpoint returned 500", "does not assert a nonzero exit"],
        ["record-only probe ` ` target https://ops.example.com observed 2026-11-04T09:15:00Z result: pass endpoint healthy", "blank probe command"],
      ] as const) {
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(evidence),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed, evidence).toBe(false);
        expect(result.tier, evidence).toBe(null);
        expect(result.reason, evidence).toContain(expected);
        expect(result.reason, evidence).toContain(TIER2_RECORD_ONLY_FORM);
      }
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("refuses over-precise instants and invalid observation ranges", async () => {
      for (const [observation, verdict, expected] of [
        ["2026-11-06T21:02:39.1234567Z", "pass", "machine-checkable"],
        ["2026-11-06T21:02:39.1234567Z-2026-11-06T21:04:24.162190Z", "pass", "machine-checkable"],
        ["2026-11-06T21:02:39.503559Z-2026-11-06T21:04:24.1234567Z", "pass", "machine-checkable"],
        ["2026-02-29T09:15:00Z-2026-11-06T21:04:24.162190Z", "pass", "not a real UTC calendar instant"],
        ["2026-11-06T21:02:39.503559Z-2026-11-04T24:00:00Z", "pass", "not a real UTC calendar instant"],
        ["2026-11-06T21:04:24.162190Z-2026-11-06T21:02:39.503559Z", "pass", "range end must not be before its start"],
        ["2026-11-06T21:02:39.503559Z-2026-11-06T21:02:39.503558Z", "pass", "range end must not be before its start"],
        ["2026-11-06T21:02:39.503559Z-2026-11-06T21:04:24.162190Z", "fail", "exit_zero"],
      ] as const) {
        const result = await evaluateObservation(observation, verdict);
        expect(result.allowed, observation).toBe(false);
        expect(result.tier, observation).toBe(null);
        expect(result.reason, observation).toContain(expected);
        expect(result.reason, observation).toContain(TIER2_RECORD_ONLY_FORM);
      }
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("refuses a malformed observation range before a later observed delimiter without backtracking", async () => {
      const result = await evaluateObservation(
        "2026-11-06T21:02:39.1234567Z-2026-11-06T21:04:24.162190Z observed 2026-11-06T21:05:00Z",
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("machine-checkable");
      expect(result.reason).toContain(TIER2_RECORD_ONLY_FORM);
      expect(ghFetchMock).not.toHaveBeenCalled();
      expect(mockResolveGitHubToken).not.toHaveBeenCalled();
    });

    it("keeps the merge-head grammar working on a record_only card that has a recorded merged work product (SUP-21258)", async () => {
      setupTier2OriginMocks();
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA },
        { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        { ...repoBackedTierIssue(), deliveryRequirement: "record_only" as const },
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
    });

    it("refuses the merge-head grammar on a repo-less record_only card while naming the form it can actually write", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        recordOnlyTierIssue(),
        tier2Line(validTier2Evidence()),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      // The refusal stays actionable for a card with no repository: both the
      // record-only form and the merge-head form are named.
      expect(result.reason).toContain(TIER2_RECORD_ONLY_FORM);
      expect(result.reason).toContain("probe `<probe command>` head <probe head sha> post-merge:");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("refuses record-only evidence on a repository_delivery card and keeps the merge-head refusal", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        tier2Line(RECORD_ONLY_EVIDENCE),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("deliveryRequirement=record_only");
      expect(result.reason).toContain("probe `<probe command>` head <probe head sha> post-merge:");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    // SUP-23490: the record-only `observed` instant must fall inside the
    // CLOSING run's lifetime. SUP-22817 restated SUP-22444's close line
    // byte-for-byte — a different run citing the first run's observation five
    // minutes later — and the guard accepted it because nothing compared the
    // cited instant against the run that was closing.
    describe("observation must fall inside the closing run's lifetime (SUP-23490)", () => {
      function seededRun(startedAt: string) {
        return { id: "run-1", companyId: "company-1", startedAt: new Date(startedAt), createdAt: new Date("2026-11-04T08:00:00Z") };
      }

      function evidenceObservedAt(observation: string) {
        return `record-only probe \`curl -fsS https://ops.example.com/api/sweep/healthz\` target https://ops.example.com observed ${observation} result: pass exit 0 active recovery action null`;
      }

      it("refuses an observation predating the closing run's start, naming the run and its start", async () => {
        setupDbMock({ heartbeatRuns: [seededRun("2026-11-08T07:15:00Z")] });
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(evidenceObservedAt("2026-11-08T07:12:36Z")),
          "run-1",
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("predates the closing run");
        expect(result.reason).toContain("run run-1, started 2026-11-08T07:15:00.000Z");
        expect(result.reason).toContain("restated");
        expect(result.reason).toContain(TIER2_RECORD_ONLY_FORM);
        expect(ghFetchMock).not.toHaveBeenCalled();
      });

      it("negative control: the same probe text reused by a second run that started after the observation is refused", async () => {
        // The SUP-22817 shape: run A observes 07:12:36 and closes; run B starts
        // 07:14, copies run A's declaration, closes 07:18 — accepted before this
        // gate, refused now.
        setupDbMock({ heartbeatRuns: [seededRun("2026-11-08T07:14:00Z")] });
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(evidenceObservedAt("2026-11-08T07:12:36Z")),
          "run-1",
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain("predates the closing run");
      });

      it("an agent close with no resolvable closing run refuses — dropping the run id must not skip the lifetime gate", async () => {
        // The run id header is optional on agent requests, so an agent closer
        // can reach the guard with no run id at all. An agent has no excuse:
        // without a resolvable closing run the cited observation cannot be
        // proven to be this run's, so the record-only close refuses. Human and
        // system closers (no closingAgentId) keep the grammar-only behavior.
        setupDbMock({ heartbeatRuns: [] });
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(evidenceObservedAt("2026-11-08T07:12:36Z")),
          null,
          () => Promise.resolve([]),
          null,
          "agent-1",
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("cannot be attributed to a closing run");
        expect(result.reason).toContain("agent agent-1");
        expect(result.reason).toContain(TIER2_RECORD_ONLY_FORM);
        expect(ghFetchMock).not.toHaveBeenCalled();
      });

      it("a closer with no agent identity and no run keeps the grammar-only behavior and records a null closing run", async () => {
        setupDbMock({ heartbeatRuns: [] });
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(evidenceObservedAt("2026-11-08T07:12:36Z")),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier2");
        expect(result.tier2Audit).toMatchObject({
          observed: "2026-11-08T07:12:36Z",
          closingRunId: null,
          closingRunStartedAt: null,
        });
      });

      it("accepts an observation inside the run's lifetime and stamps the closing run into the audit", async () => {
        setupDbMock({ heartbeatRuns: [seededRun("2026-11-08T07:10:00Z")] });
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(evidenceObservedAt("2026-11-08T07:12:36Z")),
          "run-1",
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier2");
        expect(result.tier2Audit).toMatchObject({
          observed: "2026-11-08T07:12:36Z",
          closingRunId: "run-1",
          closingRunStartedAt: "2026-11-08T07:10:00.000Z",
        });
      });

      it("falls back to createdAt when the closing run has no startedAt", async () => {
        setupDbMock({
          heartbeatRuns: [{ id: "run-1", companyId: "company-1", startedAt: null, createdAt: new Date("2026-11-08T07:10:00Z") }],
        });
        const accepted = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(evidenceObservedAt("2026-11-08T07:12:36Z")),
          "run-1",
          () => Promise.resolve([]),
        );
        expect(accepted.allowed).toBe(true);
        expect(accepted.tier2Audit).toMatchObject({ closingRunStartedAt: "2026-11-08T07:10:00.000Z" });
        const refused = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(evidenceObservedAt("2026-11-08T07:09:00Z")),
          "run-1",
          () => Promise.resolve([]),
        );
        expect(refused.allowed).toBe(false);
        expect(refused.reason).toContain("predates the closing run");
      });

      it("refuses a closing run whose heartbeat row cannot be resolved (fail-closed)", async () => {
        setupDbMock({});
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(evidenceObservedAt("2026-11-08T07:12:36Z")),
          "run-1",
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("no heartbeat run row");
        expect(result.reason).toContain("run run-1");
      });

      it("refuses an observation postdating the evaluation", async () => {
        setupDbMock({ heartbeatRuns: [seededRun("2026-11-04T08:00:00Z")] });
        const future = new Date(Date.now() + 30 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(evidenceObservedAt(future)),
          "run-1",
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain("postdates this close");
        expect(result.reason).toContain(TIER2_RECORD_ONLY_FORM);
      });

      // SUP-24266: SUP-24211's close write completed at 08:19:28.726Z, yet the
      // accepted declaration said `observed 2026-11-14T08:20:00Z` — an
      // observation 31 s after the close. The old guard allowed 5 minutes of
      // "clock skew" past the evaluation and accepted it as guard-accepted.
      describe("observation must not postdate the close write (SUP-24266)", () => {
        const CLOSE_WRITE_AT = "2026-11-14T08:19:28.726Z";

        function probeEvidenceObservedAt(observation: string) {
          return `record-only probe \`git status --porcelain=v1 && git diff --exit-code\` target SUP-24211 execution workspace observed ${observation} result: pass exit 0 clean worktree with no tracked changes`;
        }

        async function closeAt(observation: string, runStartedAt = "2026-11-14T08:00:00Z") {
          setupDbMock({ heartbeatRuns: [seededRun(runStartedAt)] });
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date(CLOSE_WRITE_AT));
          try {
            return await evaluateDoneTierDeclaration(
              mockDb,
              recordOnlyTierIssue(),
              tier2Line(probeEvidenceObservedAt(observation)),
              "run-1",
              () => Promise.resolve([]),
            );
          } finally {
            vi.useRealTimers();
          }
        }

        it("refuses the SUP-24211 shape: observed 31 s after the close write", async () => {
          const result = await closeAt("2026-11-14T08:20:00Z");
          expect(result.allowed).toBe(false);
          expect(result.tier).toBe(null);
          expect(result.reason).toContain("observed instant 2026-11-14T08:20:00Z");
          expect(result.reason).toContain("postdates this close");
          expect(result.reason).toContain("at or before the close write");
          expect(result.reason).toContain(TIER2_RECORD_ONLY_FORM);
          expect(result.tier2Audit).toBeUndefined();
        });

        it("refuses a range whose end postdates the close write even when its start is lawful", async () => {
          const result = await closeAt("2026-11-14T08:19:00Z-2026-11-14T08:20:00Z");
          expect(result.allowed).toBe(false);
          expect(result.reason).toContain("observed instant 2026-11-14T08:20:00Z");
          expect(result.reason).toContain("postdates this close");
        });

        it("refuses an observation one millisecond after the close write", async () => {
          const result = await closeAt("2026-11-14T08:19:28.727Z");
          expect(result.allowed).toBe(false);
          expect(result.reason).toContain("postdates this close");
        });

        // The grammar accepts 1-6 fractional digits; `Date.parse` truncates to
        // milliseconds, so these used to tie the close write and pass.
        it.each(["2026-11-14T08:19:28.7261Z", "2026-11-14T08:19:28.7269Z", "2026-11-14T08:19:28.726001Z"])(
          "refuses a sub-millisecond observation %s after the close write: single instant, range end, no-run closer",
          async (observation) => {
            const single = await closeAt(observation);
            expect(single.allowed).toBe(false);
            expect(single.reason).toContain(`observed instant ${observation}`);
            expect(single.reason).toContain("postdates this close");
            const range = await closeAt(`2026-11-14T08:19:00Z-${observation}`);
            expect(range.allowed).toBe(false);
            expect(range.reason).toContain(`observed instant ${observation}`);
            const noRun = await closeWithNoRunAt(observation);
            expect(noRun.allowed).toBe(false);
            expect(noRun.reason).toContain("postdates this close");
          },
        );

        it.each(["2026-11-14T08:19:28.726000Z", "2026-11-14T08:19:28.7260Z", "2026-11-14T08:19:28.725999Z", "2026-11-14T08:19:28.7259Z"])(
          "positive control: accepts %s at or one tick before the close write at full precision",
          async (observation) => {
            const single = await closeAt(observation);
            expect(single.allowed).toBe(true);
            const range = await closeAt(`2026-11-14T08:19:00Z-${observation}`);
            expect(range.allowed).toBe(true);
            const noRun = await closeWithNoRunAt(observation);
            expect(noRun.allowed).toBe(true);
          },
        );

        it("positive control: accepts an observation exactly at the close write", async () => {
          const result = await closeAt(CLOSE_WRITE_AT);
          expect(result.allowed).toBe(true);
          expect(result.tier).toBe("tier2");
          expect(result.tier2Audit).toMatchObject({ observed: CLOSE_WRITE_AT, closingRunId: "run-1" });
        });

        it("positive control: accepts a same-run observation before the close write, single instant and range", async () => {
          const single = await closeAt("2026-11-14T08:19:20Z");
          expect(single.allowed).toBe(true);
          expect(single.tier).toBe("tier2");
          expect(single.tier2Audit).toMatchObject({
            observed: "2026-11-14T08:19:20Z",
            closingRunId: "run-1",
            closingRunStartedAt: "2026-11-14T08:00:00.000Z",
          });
          const range = await closeAt("2026-11-14T08:19:10Z-2026-11-14T08:19:28Z");
          expect(range.allowed).toBe(true);
          expect(range.tier2Audit).toMatchObject({ observed: "2026-11-14T08:19:10Z", observedRangeEnd: "2026-11-14T08:19:28Z" });
        });

        it("pins unchanged behavior for an observation far in the past: refused only when it predates the run, accepted inside the run", async () => {
          const predating = await closeAt("2026-11-01T00:00:00Z");
          expect(predating.allowed).toBe(false);
          expect(predating.reason).toContain("predates the closing run");
          const insideLongRun = await closeAt("2026-11-01T00:00:00Z", "2026-10-31T00:00:00Z");
          expect(insideLongRun.allowed).toBe(true);
          expect(insideLongRun.tier2Audit).toMatchObject({ observed: "2026-11-01T00:00:00Z" });
        });

        async function closeWithNoRunAt(observation: string) {
          setupDbMock({ heartbeatRuns: [] });
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date(CLOSE_WRITE_AT));
          try {
            return await evaluateDoneTierDeclaration(
              mockDb,
              recordOnlyTierIssue(),
              tier2Line(probeEvidenceObservedAt(observation)),
              null,
              () => Promise.resolve([]),
            );
          } finally {
            vi.useRealTimers();
          }
        }

        it("refuses the SUP-24211 shape from a no-run (human/system) closer too", async () => {
          const result = await closeWithNoRunAt("2026-11-14T08:20:00Z");
          expect(result.allowed).toBe(false);
          expect(result.tier).toBe(null);
          expect(result.reason).toContain("postdates this close");
          expect(result.tier2Audit).toBeUndefined();
        });

        it("positive control: a no-run closer with a lawful observed instant still closes, grammar-only", async () => {
          const result = await closeWithNoRunAt("2026-11-14T08:19:20Z");
          expect(result.allowed).toBe(true);
          expect(result.tier).toBe("tier2");
          expect(result.tier2Audit).toMatchObject({
            observed: "2026-11-14T08:19:20Z",
            closingRunId: null,
            closingRunStartedAt: null,
          });
        });
      });

      it("keeps doors without a run id on the grammar checks alone and records the absent closing run", async () => {
        // No heartbeatRuns seeded, runId null (human close / system backstop):
        // there is no lifetime to compare against, so the pre-existing grammar
        // verdict stands and the audit's closingRunId is null.
        setupDbMock({});
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          recordOnlyTierIssue(),
          tier2Line(evidenceObservedAt("2026-11-04T09:15:00Z")),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier2");
        expect(result.tier2Audit).toMatchObject({ closingRunId: null, closingRunStartedAt: null });
      });

      it("does not lifetime-gate the merge-head grammar but still stamps the closing run", async () => {
        setupTier2OriginMocks();
        mockRefHeadResolutions([
          { ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA },
          { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
        ]);
        // The merge-head grammar names no `observed` instant — its origin
        // predicate binds the evidence to the delivery merge head — so the
        // closing-run lifetime gate must not fire on it; the closing run id is
        // still recorded on the audit. The closing run row is deliberately NOT
        // seeded: a live-form close never reads heartbeat_runs.
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          { ...repoBackedTierIssue(), deliveryRequirement: "record_only" as const },
          tier2Line(validTier2Evidence()),
          "run-1",
          () => Promise.resolve([mockComment(tier2Line(validTier2Evidence()), "run-1")]),
        );
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier2");
        expect(result.tier2Audit).toMatchObject({ tierForm: "live", closingRunId: "run-1", closingRunStartedAt: null });
      });
    });

    it("names the record-only form in the missing-declaration refusal on a record_only card", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        recordOnlyTierIssue(),
        "All done here.",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("missing a done-tier declaration");
      expect(result.reason).toContain(TIER2_RECORD_ONLY_FORM);
    });

    it("backstop close: a record_only card closes through the shared evaluator with a structured record-only doneTier", async () => {
      const verdict = await evaluateDoneTransitionGuardForBackstopClose({
        db: mockDb,
        issue: { ...recordOnlyTierIssue(), projectId: null, projectWorkspaceId: null, executionWorkspaceId: null },
        actorId: "execution-control-reconciliation",
        closeComment: null,
        structuredDoneTier: { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
      });
      expect(verdict.allowed).toBe(true);
      if (!verdict.allowed) return;
      expect(verdict.closeComment).toContain("Closed at Tier 2 (live): record-only probe");
      expect(ghFetchMock).not.toHaveBeenCalled();
      // SUP-23925: the tier close row is RETURNED for the caller's close
      // transaction, not written here — a caller whose close later refused or
      // lost the race can never leave an orphan close row behind.
      expect(verdict.closeRowAudits).toHaveLength(1);
      expect(verdict.closeRowAudits[0]).toMatchObject({
        action: "issue.done_transition_tier2_close",
        actorId: "execution-control-reconciliation",
        runId: null,
        entityType: "issue",
        entityId: "issue-1",
        details: {
          identifier: "SUP-12345",
          reason: expect.stringContaining("Tier 2 declaration found:"),
          systemBackstopActor: "execution-control-reconciliation",
          probeEvidence: RECORD_ONLY_EVIDENCE,
          probeCommand: "curl -fsS https://ops.example.com/api/sweep/healthz",
          probeTarget: "https://ops.example.com",
          observed: "2026-11-04T09:15:00Z",
          observedRangeEnd: null,
          tierForm: "record-only",
          probeHead: null,
          mergeCommit: null,
          // SUP-23490: the backstop door carries no run id, so the machine
          // record says so instead of inventing a closing run.
          closingRunId: null,
          closingRunStartedAt: null,
        },
      });
      expect(logActivity).not.toHaveBeenCalledWith(
        mockDb,
        expect.objectContaining({ action: "issue.done_transition_tier2_close" }),
      );
    });

    it.each([
      { tier: "tier1" as const, actorId: "test-backstop" },
      { tier: "tier2" as const, actorId: "test-backstop" },
    ])("returns $tier close audit provenance ($actorId) without writing before the close", async ({ tier, actorId }) => {
      if (tier === "tier1") {
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow()],
          issueWorkProducts: [{
            metadata: {
              repository: "TEA-Core/paperclip", prNumber: 4107, headRef: "issue-branch",
              mergeCommitSha: T2_MERGE_SHA, mergedAt: T2_MERGED_AT,
              serverProvenance: { actor: "pr-delivery", companyId: "company-1", issueId: "issue-1",
                host: "github.com", repository: "TEA-Core/paperclip", prNumber: 4107,
                headRef: "issue-branch", mergeCommitSha: T2_MERGE_SHA, mergedAt: T2_MERGED_AT },
            },
          }],
        });
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([]);
        mockResolveGitHubToken.mockResolvedValue({
          token: "test-token", scope: "company", secretName: "GITHUB_TOKEN",
        });
        mockResolveGitHubTokenCandidatesForRepo.mockResolvedValue([
          { token: "test-token", scope: "company", secretName: "GITHUB_TOKEN" },
        ]);
        ghFetchMock.mockImplementation(async (url: string) =>
          String(url).includes("/compare/")
            ? new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 })
            : new Response(JSON.stringify({}), { status: 404 }),
        );
      }
      const verdict = await evaluateDoneTransitionGuardForBackstopClose({
        db: mockDb,
        issue: { ...recordOnlyTierIssue(), projectId: null, projectWorkspaceId: null, executionWorkspaceId: tier === "tier1" ? "ew-1" : null },
        actorId,
        closeComment: null,
        structuredDoneTier: tier === "tier1"
          ? { tier: "tier1", reason: "Recorded delivery landed", landing: { mode: "landedAtTip", mergeCommit: T2_MERGE_SHA } }
          : { tier: "tier2", probeEvidence: RECORD_ONLY_EVIDENCE },
      });
      expect(verdict.allowed, JSON.stringify(verdict)).toBe(true);
      if (!verdict.allowed) return;
      expect(verdict.closeRowAudits).toEqual([
        expect.objectContaining({
          action: `issue.done_transition_${tier}_close`,
          actorId,
          runId: null,
          details: expect.objectContaining({ systemBackstopActor: actorId }),
        }),
      ]);
      expect(logActivity).not.toHaveBeenCalledWith(
        mockDb,
        expect.objectContaining({ action: `issue.done_transition_${tier}_close` }),
      );
    });

    it("SUP-24299 backstop close: a structured record-only doneTier carrying the Tier 1 marker is refused with the tier-conflict code", async () => {
      const verdict = await evaluateDoneTransitionGuardForBackstopClose({
        db: mockDb,
        issue: { ...recordOnlyTierIssue(), projectId: null, projectWorkspaceId: null, executionWorkspaceId: null },
        actorId: "execution-control-reconciliation",
        closeComment: null,
        structuredDoneTier: { tier: "tier2", probeEvidence: `${RECORD_ONLY_EVIDENCE}. Liveness unverified.` },
      });
      expect(verdict.allowed).toBe(false);
      if (verdict.allowed) return;
      expect(verdict.code).toBe("done_transition_tier_conflict");
      expect(logActivity).not.toHaveBeenCalled();
    });
  });

  describe("Tier 0 decision-only via accompanying comment", () => {
    it("allows a non-empty decision-only declaration only when the decision-only override is active", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Closed at Tier 0 (decision-only): The recorded decision has no repository deliverable.",
        null,
        () => Promise.resolve([]),
        null,
        null,
        { allowTier0DecisionOnly: true },
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier0");
    });

    it("does not allow a Tier 0 declaration without the decision-only override", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Closed at Tier 0 (decision-only): The recorded decision has no repository deliverable.",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
    });

    it("rejects Tier 1 evidence when the decision-only override requires Tier 0", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Closed at Tier 1 (landed, not liveness-probed): There is nothing to land. Liveness unverified.",
        null,
        () => Promise.resolve([]),
        null,
        null,
        { allowTier0DecisionOnly: true },
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Tier 0");
    });
  });

  describe("Tier 1 via accompanying comment", () => {
    describe("no-repository landing", () => {
      const comment = "Closed at Tier 1 (landed, not liveness-probed): no-repository-landing — No repository artifact was produced. Liveness unverified.";

      beforeEach(() => {
        ghFetchMock.mockReset();
        setupDbMock({ issueWorkProducts: [] });
      });

      // SUP-22570: the form is accepted only on a record_only issue closed by an
      // identified actor through PATCH /api/issues/{id}; the probe-backed proof
      // lives in done-transition-no-repository-landing-routes.test.ts.
      it.each([
        { name: "a repository_delivery issue", deliveryRequirement: "repository_delivery", reason: "only on a record_only issue", namesReclassification: true },
        { name: "a record_only issue without an identified closing actor", deliveryRequirement: "record_only", reason: "identified closing actor", namesReclassification: false },
      ])("refuses $name", async ({ deliveryRequirement, reason, namesReclassification }) => {
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          { ...tierIssue, deliveryRequirement: deliveryRequirement as "record_only" | "repository_delivery" },
          comment,
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain(reason);
        if (namesReclassification) {
          expect(result.remedy).toContain('PATCH /api/issues/{id} { "deliveryRequirement": "record_only" }');
          expect(result.remedy).toContain("authorized board user");
        } else {
          expect(result.remedy).toBeUndefined();
        }
        expect(ghFetchMock).not.toHaveBeenCalled();
      });
    });

    it("refuses a syntactically complete Tier 1 line that is only arbitrary prose", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Closed at Tier 1 (landed, not liveness-probed): production probe unavailable. Liveness unverified.",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("landed-at-tip");
    });

    it("feeds the Tier 1 remedy form through the landing-token pre-check", async () => {
      ghFetchMock.mockClear();
      const remedyForm = TIER1_FORM.split('" or "')[1]!.replace(/^"|"$/g, "");
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        remedyForm,
        null,
        () => Promise.resolve([]),
      );
      expect(result.reason).not.toContain("missing a landing-state token");
      expect(result.reason).toContain("must name a linked PR");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("SUP-21328: accepted Tier 1 forms advertise both landed-at-tip and landing-delegated", () => {
      expect(TIER1_FORM).toContain("landed-at-tip <sha>");
      expect(TIER1_FORM).toContain("landing-delegated PR #<N>");
      expect(TIER1_FORM).toContain("done-close-landing-backstop");
      // SUP-22570: the no-repository form is appended per record_only issue by
      // noRepositoryTier1FormSuffix, never baked into the shared literal.
      expect(TIER1_FORM).not.toContain("no-repository-landing");
    });

    it("SUP-21328: each advertised Tier 1 prose form reaches the landing-token pre-check", async () => {
      const forms = TIER1_FORM.split('" or "').map((form) => form.replace(/^"|"$/g, ""));
      expect(forms).toHaveLength(2);
      for (const form of forms) {
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          tierIssue,
          form,
          null,
          () => Promise.resolve([]),
        );
        expect(result.reason).not.toContain("missing a landing-state token");
      }
    });

    it("SUP-21328: missing-tier remedy names structured doneTier with an exact JSON form per tier", async () => {
      expect(DONE_TIER_STRUCTURED_FORMS).toContain('"doneTier":');
      expect(DONE_TIER_TIER2_JSON).toBe(
        '"doneTier": { "tier": "tier2", "probeEvidence": "probe `<probe command>` head <probe head sha> post-merge: <post-merge predicate>" }',
      );
      expect(DONE_TIER_TIER1_LANDED_JSON).toBe(
        '"doneTier": { "tier": "tier1", "reason": "<why not probed>", "landing": { "mode": "landedAtTip", "mergeCommit": "<sha>" } }',
      );
      expect(DONE_TIER_TIER1_DELEGATED_JSON).toBe(
        '"doneTier": { "tier": "tier1", "reason": "<why not probed>", "landing": { "mode": "landingDelegated", "prNumber": <N>, "carrier": "done-close-landing-backstop" } }',
      );
      expect(DONE_TIER_STRUCTURED_FORMS).toContain(DONE_TIER_TIER2_JSON);
      expect(DONE_TIER_STRUCTURED_FORMS).toContain(DONE_TIER_TIER1_LANDED_JSON);
      expect(DONE_TIER_STRUCTURED_FORMS).toContain(DONE_TIER_TIER1_DELEGATED_JSON);
      expect(DONE_TIER_STRUCTURED_FORMS).not.toContain("noRepositoryLanding");
      // SUP-22801: the record-only classification of the structured forms —
      // its Tier 2 entry carries the record-only grammar, never a merge head,
      // and Tier 1 entries are carried over unchanged.
      expect(DONE_TIER_RECORD_ONLY_STRUCTURED_FORMS).toContain(DONE_TIER_TIER2_RECORD_ONLY_JSON);
      expect(DONE_TIER_RECORD_ONLY_STRUCTURED_FORMS).toContain(DONE_TIER_TIER1_LANDED_JSON);
      expect(DONE_TIER_RECORD_ONLY_STRUCTURED_FORMS).toContain(DONE_TIER_TIER1_DELEGATED_JSON);
      // The no-repository Tier 1 landing (SUP-22570) is appended per issue by
      // noRepositoryStructuredFormSuffix, never baked into this shared set.
      expect(DONE_TIER_RECORD_ONLY_STRUCTURED_FORMS).not.toContain("noRepositoryLanding");
      expect(DONE_TIER_RECORD_ONLY_STRUCTURED_FORMS).not.toContain("post-merge");

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Fixed the bug, no tiers here.",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("landed-at-tip <sha>");
      expect(result.reason).toContain("landing-delegated PR #<N>");

      const route = readFileSync(new URL("../routes/issues.ts", import.meta.url), "utf8");
      expect(route).toContain("DONE_TIER_STRUCTURED_FORMS");
      expect(route).toContain("structured doneTier field");
      // AC1 says "on both doors". The remedy is built once but branches on
      // input.createDoor, so one interpolation per branch is the machine-checkable
      // shape of that promise: a future edit that names the structured field on
      // only one door drops a count and fails here, not in production. SUP-22801:
      // the interpolated value is the classification-aware `structuredForms`
      // ternary, selected by the issue's deliveryRequirement.
      expect((route.match(/\$\{structuredForms\}/g) ?? []).length).toBeGreaterThanOrEqual(2);
      expect((route.match(/\$\{tier2CommentForm\}/g) ?? []).length).toBeGreaterThanOrEqual(2);
      expect((route.match(/\$\{TIER1_FORM\}/g) ?? []).length).toBeGreaterThanOrEqual(2);
      // The classification lever itself must stay wired in the route: the
      // record-only forms are selected by deliveryRequirement, and both
      // record-only constants are named there.
      expect(route).toContain('issue.deliveryRequirement === "record_only"');
      expect(route).toContain("DONE_TIER_RECORD_ONLY_STRUCTURED_FORMS");
      expect(route).toContain("TIER2_RECORD_ONLY_FORM");
      expect((route.match(/tier0Alternative/g) ?? []).length).toBeGreaterThanOrEqual(3);
      expect(route).toContain('` or "Closed at Tier 0 (decision-only): <reason>"`');
    });

    it("SUP-21474: routes remedy interpolates TIER1_FORM un-cut so both Tier 1 forms keep balanced quotes", () => {
      const route = readFileSync(new URL("../routes/issues.ts", import.meta.url), "utf8");
      expect(route).not.toContain("TIER1_FORM.slice(1, -1)");
      expect(route).toContain("` or ${TIER1_FORM}`");

      const tier2Form = '"Closed at Tier 2 (live): probe `<probe command>` head <probe head sha> post-merge: <post-merge predicate>"';
      const remedy = `${tier2Form} or ${TIER1_FORM} — per SUP-12693.`;
      expect(remedy).toContain(
        '"Closed at Tier 1 (landed, not liveness-probed): landed-at-tip <sha> — <why Tier 2 was not probed>. Liveness unverified."',
      );
      expect(remedy).toContain(
        '"Closed at Tier 1 (landed, not liveness-probed): landing-delegated PR #<N>; landing obligation transferred to done-close-landing-backstop, not yet discharged; <why Tier 2 was not probed>. Liveness unverified."',
      );
      expect(TIER1_FORM.startsWith('"')).toBe(true);
      expect(TIER1_FORM.endsWith('"')).toBe(true);
    });

    it("rejects Tier 1 substitution with empty reason", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Closed at Tier 1 (landed, not liveness-probed): Liveness unverified.",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("empty");
    });

    it("rejects Tier 1 line missing the suffix", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Closed at Tier 1 (landed, not liveness-probed): some reason",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
    });
  });

  describe("SUP-20671 Tier 1 landing proof", () => {
    const MERGE_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const STRANGER_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    function tier1Line(reason: string) {
      return `Closed at Tier 1 (landed, not liveness-probed): ${reason} Liveness unverified.`;
    }

    function landedIssue() {
      return {
        ...tierIssue,
        projectId: "project-1",
        projectWorkspaceId: "pw-1",
        executionWorkspaceId: "ew-1",
      };
    }

    function linkedPr(number: number, cachedState = "open") {
      return {
        id: `pr-${number}`,
        owner: "TEA-Core",
        repo: "paperclip",
        number,
        nodeId: null,
        headRefName: "issue-branch",
        displayName: `TEA-Core/paperclip#${number}`,
        title: null,
        cachedState,
        lastErrorCode: null,
        reviewDecision: null,
      };
    }

    beforeEach(() => {
      vi.mocked(resolveCardDeliveryBranchOwnership).mockResolvedValue({ branch: "issue-branch", branchIsOwn: true, legitimate: true, carrier: false, ownerIssueId: null, refusalReason: null });
      ghFetchMock.mockReset();
      mockResolveLinkedPullRequestsWithState.mockReset();
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([]);
      mockResolveGitHubToken.mockReset();
      mockResolveGitHubToken.mockResolvedValue({
        token: "test-token",
        scope: "company",
        secretName: "GITHUB_TOKEN",
      });
      mockResolveGitHubTokenCandidatesForRepo.mockReset();
      mockResolveGitHubTokenCandidatesForRepo.mockResolvedValue([
        { token: "test-token", scope: "company", secretName: "GITHUB_TOKEN" },
      ]);
      setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow()] });
    });

    function compareAhead(aheadBy: number) {
      ghFetchMock.mockImplementation(async (url: string) => {
        if (String(url).includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: aheadBy }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
    }

    it("refuses arbitrary Tier 1 prose even when an open linked PR is resolved", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr(4103, "open")]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("production probe unavailable."),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("landed-at-tip");
      expect(result.reason).toContain("landing-delegated");
    });

    it("refuses landed-at-tip when the named merge commit is not an ancestor of the default branch", async () => {
      compareAhead(1);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${STRANGER_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain(STRANGER_SHA);
      expect(result.reason).toContain("ancestor");
      const compareUrl = ghFetchMock.mock.calls.map(([url]) => String(url)).find((url) => url.includes("/compare/"));
      expect(compareUrl).toContain(encodeURIComponent(STRANGER_SHA));
      expect(compareUrl).toContain("fold%2Ftea-patches-v2026.722.0");
    });

    it("SUP-23031: refuses landed-at-tip when the ancestor sha does not belong to this issue", async () => {
      // The SUP-22365 shape: the named sha IS the repo tip (ahead_by 0), but
      // no linked PR, delivery head, or work product ties it to this card —
      // ancestry alone must not accept a stranger's already-landed commit.
      compareAhead(0);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain(MERGE_SHA);
      expect(result.reason).toContain("does not belong to this issue");
      expect(result.reason).toContain("linked merged PR merge commit");
      const compareUrl = ghFetchMock.mock.calls.map(([url]) => String(url)).find((url) => url.includes("/compare/"));
      expect(compareUrl).toContain(encodeURIComponent(MERGE_SHA));
    });

    it("SUP-23031: accepts landed-at-tip when the named sha equals a linked merged PR's recorded merge_commit_sha", async () => {
      compareAhead(0);
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        {
          ...linkedPr(4103, "closed"),
          merged: true,
          mergeCommitSha: MERGE_SHA,
        },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
      // The cached MERGED row corroborates on its own: no live /pulls probe.
      const urls = ghFetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.some((u) => u.includes("/pulls/4103"))).toBe(false);
    });

    it("SUP-24299 positive control: a lawful Tier 1 declaration that ends in the required suffix still closes, with no tier-conflict code", async () => {
      compareAhead(0);
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        {
          ...linkedPr(4105, "closed"),
          merged: true,
          mergeCommitSha: MERGE_SHA,
        },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
      expect(result.code).toBeUndefined();
    });

    it("SUP-23031: accepts landed-at-tip on a short named sha that prefixes the linked merged PR's merge_commit_sha", async () => {
      compareAhead(0);
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        {
          ...linkedPr(4104, "closed"),
          merged: true,
          mergeCommitSha: MERGE_SHA,
        },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA.slice(0, 12)}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
    });

    it("SUP-23031: hydrates a stale-open linked row and accepts when the live merge corroborates the named sha", async () => {
      compareAhead(0);
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        {
          ...linkedPr(4105, "open"),
          merged: undefined,
          mergeCommitSha: null,
        },
      ]);
      ghFetchMock.mockImplementation(async (url: string) => {
        if (String(url).includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        if (String(url).includes("/pulls/4105")) {
          return new Response(
            JSON.stringify({ state: "closed", merged: true, merge_commit_sha: MERGE_SHA, draft: false, head: { ref: "issue-branch" } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
      const urls = ghFetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.some((u) => u.includes("/pulls/4105"))).toBe(true);
    });

    it("SUP-23031: tries the next repo credential when a stale linked row cannot hydrate with the first", async () => {
      compareAhead(0);
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        {
          ...linkedPr(4106, "open"),
          merged: undefined,
          mergeCommitSha: null,
        },
      ]);
      mockResolveGitHubTokenCandidatesForRepo.mockResolvedValue([
        { token: "wrong-repo-token", scope: "company", secretName: "GITHUB_TOKEN" },
        { token: "right-repo-token", scope: "company", secretName: "GITHUB_TOKEN" },
      ]);
      const authByCall: string[] = [];
      ghFetchMock.mockImplementation(async (url: string, init) => {
        if (String(url).includes("/compare/")) {
          return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
        }
        if (String(url).includes("/pulls/4106")) {
          const authorization = (init as { headers?: Record<string, string> } | undefined)?.headers?.authorization ?? "";
          authByCall.push(authorization);
          if (authorization === "Bearer wrong-repo-token") {
            return new Response("{}", { status: 403 });
          }
          return new Response(
            JSON.stringify({ state: "closed", merged: true, merge_commit_sha: MERGE_SHA, draft: false, head: { ref: "issue-branch" } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
      expect(authByCall).toEqual(["Bearer wrong-repo-token", "Bearer right-repo-token"]);
    });

    it("SUP-23031: refuses when the linked PR is recorded merged with a different merge commit and no work product corroborates", async () => {
      compareAhead(0);
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        {
          ...linkedPr(4106, "closed"),
          merged: true,
          mergeCommitSha: STRANGER_SHA,
        },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("does not belong to this issue");
      // A terminally recorded MERGED row with a different sha needs no live probe.
      const urls = ghFetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.some((u) => u.includes("/pulls/4106"))).toBe(false);
    });

    function ownedMergeMetadata() {
      const facts = { repository: "TEA-Core/paperclip", prNumber: 4107, headRef: "issue-branch", headSha: MERGE_SHA,
        mergeCommitSha: MERGE_SHA, mergedAt: "2026-11-04T00:00:00.000Z" };
      return { ...facts, serverProvenance: { ...facts, actor: "pr-delivery", companyId: "company-1", issueId: "issue-1", host: "github.com" } };
    }
    it("SUP-23031: accepts landed-at-tip when the named sha equals the issue's recorded work-product merge commit", async () => {
      compareAhead(0);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
        issueWorkProducts: [{ metadata: ownedMergeMetadata() }],
      });
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
    });

    it("SUP-23031: accepts landed-at-tip when the named sha equals the issue's recorded delivery head", async () => {
      compareAhead(0);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
        issueWorkProducts: [{ metadata: ownedMergeMetadata() }],
      });
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
    });

    it("SUP-23031: refuses when a work product exists but records a different head and merge commit", async () => {
      compareAhead(0);
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
        issueWorkProducts: [{ metadata: { headSha: STRANGER_SHA, mergeCommitSha: STRANGER_SHA } }],
      });
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("does not belong to this issue");
    });
    describe("external work-product repository", () => {
      const EXTERNAL_SHA = "ce6f6ecfdb703ff3a0ead248c0b6abf2c7252485";
      const agentToolsWorkspaceRow = (repoUrl: string) =>
        mockExecutionWorkspaceRow({ repoUrl, baseRef: "main", branchName: "external-work" });

      function serverProvenance(overrides: Record<string, unknown> = {}) {
        return {
          actor: "pr-delivery",
          companyId: "company-1", issueId: "issue-1", host: "github.com", headRef: "issue-branch",
          repository: "TEA-Core/paperclip",
          prNumber: 1005,
          mergeCommitSha: EXTERNAL_SHA,
          mergedAt: "2026-10-26T18:00:20Z",
          ...overrides,
        };
      }

      function mergedProduct(metadata: Record<string, unknown>, status = "merged") {
        return {
          status,
          metadata: {
            headRef: "issue-branch",
            repository: "TEA-Core/paperclip",
            prNumber: "1005",
            baseRef: "fold/tea-patches-v2026.722.0",
            mergeCommitSha: EXTERNAL_SHA,
            mergedAt: "2026-10-26T18:00:20Z",
            serverProvenance: serverProvenance(),
            ...metadata,
          },
          isPrimary: true,
          updatedAt: new Date("2026-10-26T18:33:38.745Z"),
        };
      }

      function authorizedWorkspace(repoUrl = "https://github.com/TEA-Core/paperclip") {
        return { repoUrl };
      }

      function runLandedDeclaration(sha: string) {
        if (sha === MERGE_SHA) mockResolveLinkedPullRequestsWithState.mockResolvedValue([{ ...linkedPr(4103, "merged"), merged: true, mergeCommitSha: MERGE_SHA }]);
        return evaluateDoneTierDeclaration(
          mockDb,
          landedIssue(),
          tier1Line(`landed-at-tip merge commit ${sha}.`),
          null,
          () => Promise.resolve([]),
        );
      }

      function mockExternalGitHub(aheadBy: number) {
        ghFetchMock.mockImplementation(async (url: string) => {
          const u = String(url);
          if (u.endsWith("/repos/TEA-Core/paperclip")) {
            return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
          }
          if (u.includes("/compare/")) {
            return new Response(JSON.stringify({ ahead_by: aheadBy }), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 404 });
        });
      }

      function compareUrls() {
        return ghFetchMock.mock.calls.map(([url]) => String(url)).filter((u) => u.includes("/compare/"));
      }

      it("verifies landed-at-tip against the external work-product repository", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({})],
          authorizedProjectWorkspaces: [authorizedWorkspace()],
        });
        mockExternalGitHub(0);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier1");
        const urls = compareUrls();
        expect(urls).toHaveLength(1);
        expect(urls[0]).toContain("/repos/TEA-Core/paperclip/compare/main...");
        expect(urls[0]).toContain(encodeURIComponent(EXTERNAL_SHA));
        expect(urls.some((u) => u.includes("paperclip-agent-tools"))).toBe(false);
      });

      it("external product is ignored when its recorded repository is the project repository", async () => {
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow()],
          issueWorkProducts: [mergedProduct({
            mergeCommitSha: MERGE_SHA,
            serverProvenance: serverProvenance({ mergeCommitSha: MERGE_SHA }),
          })],
        });
        compareAhead(0);
        const result = await runLandedDeclaration(MERGE_SHA);
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier1");
        const urls = compareUrls();
        expect(urls).toHaveLength(1);
        expect(urls[0]).toContain("fold%2Ftea-patches-v2026.722.0");
        expect(ghFetchMock.mock.calls.map(([url]) => String(url)).some((u) => u.endsWith("/repos/TEA-Core/paperclip"))).toBe(false);
      });

      it("non-merged external products are not authoritative; existing refusal is preserved", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({}, "ready_for_review")],
        });
        mockExternalGitHub(1);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain(EXTERNAL_SHA);
        expect(result.reason).toContain("ancestor");
        expect(compareUrls().some((u) => u.includes("paperclip-agent-tools"))).toBe(true);
      });

      it("a merged product whose merge commit differs from the declaration is not authoritative", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({ mergeCommitSha: STRANGER_SHA })],
        });
        mockExternalGitHub(1);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("ancestor");
        expect(compareUrls().some((u) => u.includes("paperclip-agent-tools"))).toBe(true);
      });

      it("a merged product without a merged-at marker is not authoritative", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({ mergedAt: undefined })],
        });
        mockExternalGitHub(1);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(compareUrls().some((u) => u.includes("paperclip-agent-tools"))).toBe(true);
      });

      it("a merged product with a malformed repository is not authoritative", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({ repository: "https://github.com/TEA-Core/paperclip" })],
        });
        mockExternalGitHub(1);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(compareUrls().some((u) => u.includes("paperclip-agent-tools"))).toBe(true);
      });

      it("refuses when the external repository's default branch cannot be resolved", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({})],
          authorizedProjectWorkspaces: [authorizedWorkspace()],
        });
        ghFetchMock.mockResolvedValue(new Response(JSON.stringify({}), { status: 404 }));
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("TEA-Core/paperclip");
        expect(compareUrls()).toHaveLength(0);
      });

      it("refuses when the named commit is not an ancestor of the external default branch", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({})],
          authorizedProjectWorkspaces: [authorizedWorkspace()],
        });
        mockExternalGitHub(3);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain(EXTERNAL_SHA);
        expect(result.reason).toContain("TEA-Core/paperclip");
        expect(result.reason).toContain("ancestor");
      });

      it("a merged product without server provenance is not authoritative", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({ serverProvenance: undefined })],
          authorizedProjectWorkspaces: [authorizedWorkspace()],
        });
        mockExternalGitHub(1);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("ancestor");
        expect(compareUrls().some((u) => u.includes("paperclip-agent-tools"))).toBe(true);
        expect(compareUrls().some((u) => u.includes("/repos/TEA-Core/paperclip/compare/"))).toBe(false);
      });

      it("SUP-21818: a carrier-fan-out descendant carrying only agent merge facts authorizes no external repository", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({ serverProvenance: undefined })],
          authorizedProjectWorkspaces: [authorizedWorkspace()],
        });
        mockExternalGitHub(1);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("ancestor");
        expect(compareUrls().some((u) => u.includes("/repos/TEA-Core/paperclip/compare/"))).toBe(false);
        expect(compareUrls().some((u) => u.includes("paperclip-agent-tools"))).toBe(true);
      });

      it("a merged product whose provenance does not exactly match its declaration is not authoritative", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({ serverProvenance: serverProvenance({ prNumber: 999 }) })],
          authorizedProjectWorkspaces: [authorizedWorkspace()],
        });
        mockExternalGitHub(1);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("ancestor");
        expect(compareUrls().some((u) => u.includes("paperclip-agent-tools"))).toBe(true);
        expect(compareUrls().some((u) => u.includes("/repos/TEA-Core/paperclip/compare/"))).toBe(false);
      });

      it("an external product whose repository is not authorized in the company is not authoritative", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({})],
          authorizedProjectWorkspaces: [authorizedWorkspace("https://github.com/TEA-Core/other-repo")],
        });
        mockExternalGitHub(1);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("ancestor");
        expect(compareUrls().some((u) => u.includes("paperclip-agent-tools"))).toBe(true);
        expect(compareUrls().some((u) => u.includes("/repos/TEA-Core/paperclip/compare/"))).toBe(false);
      });

      it("refuses when loading authorization workspaces fails instead of falling back", async () => {
        const error = new Error("authorization workspace query failed");
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProducts: [mergedProduct({})],
          authorizedProjectWorkspacesError: error,
        });
        compareAhead(0);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("authorization workspace query failed");
        expect(compareUrls()).toHaveLength(0);
      });

      it("refuses when loading work products fails instead of falling back to the project repository", async () => {
        const error = new Error("work product query failed");
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow("https://github.com/TEA-Core/paperclip-agent-tools")],
          issueWorkProductsError: error,
        });
        compareAhead(0);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("work product query failed");
        expect(compareUrls()).toHaveLength(0);
      });

      const PROJECT_REPO_URL = "https://github.com/TEA-Core/paperclip-agent-tools";

      function mockGitHubPerRepo(aheadByRepo: Record<string, number | "reject-lookup" | "no-ahead">) {
        ghFetchMock.mockImplementation(async (url: string) => {
          const u = String(url);
          const m = /\/repos\/([^/]+\/[^/?]+?)(?:\/compare\/.*)?$/.exec(u);
          const key = m?.[1] ?? "";
          const spec = aheadByRepo[key];
          if (spec === undefined) return new Response("{}", { status: 404 });
          if (u.includes("/compare/")) {
            return new Response(JSON.stringify(spec === "no-ahead" ? {} : { ahead_by: spec === "reject-lookup" ? 0 : spec }), { status: 200 });
          }
          if (spec === "reject-lookup") throw new Error("network down");
          return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
        });
      }
      const externalCompares = () => compareUrls().filter((u) => u.includes("/repos/TEA-Core/paperclip/compare/"));
      const authorizedExternalSetup = (product: Record<string, unknown>) =>
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow(PROJECT_REPO_URL)],
          issueWorkProducts: [product],
          authorizedProjectWorkspaces: [authorizedWorkspace()],
        });

      it("RA: scopes the work-product read to this company, this issue and pull_request, and the workspace read to this company", async () => {
        const { workProductsChain, authorizedWorkspacesChain } = authorizedExternalSetup(mergedProduct({})) as any;
        mockGitHubPerRepo({ "TEA-Core/paperclip": 0, "TEA-Core/paperclip-agent-tools": 1 });
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(true);
        const wp = requestedLabelNames(workProductsChain.where.mock.calls[0][0]);
        expect(wp).toContain("company-1");
        expect(wp).toContain("issue-1");
        expect(wp).toContain("pull_request");
        expect(requestedLabelNames(authorizedWorkspacesChain.where.mock.calls[0][0])).toContain("company-1");
      });

      it.each(["ready_for_review", "open", "closed", "draft"])(
        "RA: a %s (not merged) product never routes verification to the external repository, even when authorized",
        async (status) => {
          authorizedExternalSetup(mergedProduct({}, status));
          mockGitHubPerRepo({ "TEA-Core/paperclip": 0, "TEA-Core/paperclip-agent-tools": 1 });
          const result = await runLandedDeclaration(EXTERNAL_SHA);
          expect(result.allowed).toBe(false);
          expect(externalCompares()).toHaveLength(0);
        },
      );

      it("RA: a row whose merge commit differs from the declaration is refused even when its stamp names the declared commit", async () => {
        authorizedExternalSetup(mergedProduct({ mergeCommitSha: STRANGER_SHA }));
        mockGitHubPerRepo({ "TEA-Core/paperclip": 0, "TEA-Core/paperclip-agent-tools": 1 });
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(externalCompares()).toHaveLength(0);
      });

      it.each([
        ["stamp actor is not pr-delivery", { actor: "agent" }, {}],
        ["stamp repository differs from the row repository (same PR number, other repo)", { repository: "other-org/paperclip" }, {}],
        ["stamp merge commit differs from the declared commit", { mergeCommitSha: STRANGER_SHA }, {}],
        ["stamp mergedAt differs from the row mergedAt", { mergedAt: "2026-10-26T18:00:21Z" }, {}],
        ["numeric row prNumber differs from the stamp prNumber", {}, { prNumber: 1006 }],
        ["row has no prNumber", {}, { prNumber: undefined }],
      ])("RA: provenance is not authoritative when the %s", async (_label, stampOverride, metaOverride) => {
        authorizedExternalSetup(mergedProduct({ serverProvenance: serverProvenance(stampOverride), ...metaOverride }));
        mockGitHubPerRepo({ "TEA-Core/paperclip": 0, "TEA-Core/paperclip-agent-tools": 1 });
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(externalCompares()).toHaveLength(0);
      });

      it("RA: a workspace on a non-github.com host does not authorize a github.com repository of the same owner/name", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow(PROJECT_REPO_URL)],
          issueWorkProducts: [mergedProduct({})],
          authorizedProjectWorkspaces: [authorizedWorkspace("https://ghe.example.com/TEA-Core/paperclip")],
        });
        mockGitHubPerRepo({ "TEA-Core/paperclip": 0, "TEA-Core/paperclip-agent-tools": 1 });
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(externalCompares()).toHaveLength(0);
      });

      it("RA: refuses when the repository lookup itself rejects (network error is not proof)", async () => {
        authorizedExternalSetup(mergedProduct({}));
        mockGitHubPerRepo({ "TEA-Core/paperclip": "reject-lookup", "TEA-Core/paperclip-agent-tools": 1 });
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
        expect(externalCompares()).toHaveLength(0);
      });

      it("RA: refuses when the compare response carries no numeric ahead_by", async () => {
        authorizedExternalSetup(mergedProduct({}));
        mockGitHubPerRepo({ "TEA-Core/paperclip": "no-ahead", "TEA-Core/paperclip-agent-tools": 1 });
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(false);
      });

      it("RA: external verification talks to api.github.com only (repo lookup and compare)", async () => {
        authorizedExternalSetup(mergedProduct({}));
        mockGitHubPerRepo({ "TEA-Core/paperclip": 0 });
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed).toBe(true);
        const urls = ghFetchMock.mock.calls.map(([u]) => String(u));
        expect(urls).toHaveLength(2);
        expect(urls[0]).toBe("https://api.github.com/repos/TEA-Core/paperclip");
        expect(urls[1]).toMatch(/^https:\/\/api\.github\.com\/repos\/TEA-Core\/paperclip\/compare\/main\.\.\./);
      });

      it("RA: same-repository verification keeps the project repository host (GitHub Enterprise project repo)", async () => {
        setupDbMock({ executionWorkspaces: [agentToolsWorkspaceRow("https://ghe.example.com/Acme/widgets")] });
        ghFetchMock.mockImplementation(async () => new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 }));
        const result = await runLandedDeclaration(MERGE_SHA);
        expect(result.allowed).toBe(true);
        expect(compareUrls()).toHaveLength(1);
        expect(compareUrls()[0]).toMatch(/^https:\/\/ghe\.example\.com\/api\/v3\/repos\/Acme\/widgets\/compare\//);
      });

      it("RA: with several verifiable candidates the primary row decides, then the most recently updated", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow(PROJECT_REPO_URL)],
          issueWorkProducts: [
            { ...mergedProduct({ repository: "TEA-Core/paperclip-b", serverProvenance: serverProvenance({ repository: "TEA-Core/paperclip-b" }) }), isPrimary: false, updatedAt: new Date("2026-10-27T00:00:00Z") },
            { ...mergedProduct({}), isPrimary: true, updatedAt: new Date("2026-10-26T00:00:00Z") },
            { ...mergedProduct({ repository: "TEA-Core/paperclip-c", serverProvenance: serverProvenance({ repository: "TEA-Core/paperclip-c" }) }), isPrimary: false, updatedAt: new Date("2026-10-28T00:00:00Z") },
          ],
          authorizedProjectWorkspaces: [authorizedWorkspace(), authorizedWorkspace("https://github.com/TEA-Core/paperclip-b"), authorizedWorkspace("https://github.com/TEA-Core/paperclip-c")],
        });
        mockGitHubPerRepo({ "TEA-Core/paperclip": 0, "TEA-Core/paperclip-b": 1, "TEA-Core/paperclip-c": 1 });
        expect((await runLandedDeclaration(EXTERNAL_SHA)).allowed).toBe(true);
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow(PROJECT_REPO_URL)],
          issueWorkProducts: [
            { ...mergedProduct({}), isPrimary: false, updatedAt: new Date("2026-10-26T00:00:00Z") },
            { ...mergedProduct({ repository: "TEA-Core/paperclip-c", serverProvenance: serverProvenance({ repository: "TEA-Core/paperclip-c" }) }), isPrimary: false, updatedAt: new Date("2026-10-28T00:00:00Z") },
          ],
          authorizedProjectWorkspaces: [authorizedWorkspace(), authorizedWorkspace("https://github.com/TEA-Core/paperclip-c")],
        });
        mockGitHubPerRepo({ "TEA-Core/paperclip": 0, "TEA-Core/paperclip-c": 1 });
        expect((await runLandedDeclaration(EXTERNAL_SHA)).allowed).toBe(false);
      });

      it.each(["issueId", "companyId"])("refuses a server stamp bound to another %s", async (field) => {
        authorizedExternalSetup(mergedProduct({ serverProvenance: serverProvenance({ [field]: "another-owner" }) }));
        mockGitHubPerRepo({ "TEA-Core/paperclip": 0, "TEA-Core/paperclip-agent-tools": 1 });
        expect((await runLandedDeclaration(EXTERNAL_SHA)).allowed).toBe(false);
        expect(externalCompares()).toEqual([]);
      });

      it("does not authorize a repository from another project in the same company", async () => {
        setupDbMock({
          executionWorkspaces: [agentToolsWorkspaceRow(PROJECT_REPO_URL)],
          issueWorkProducts: [mergedProduct({})],
          authorizedProjectWorkspaces: [{ ...authorizedWorkspace(), projectId: "another-project", companyId: "company-1" }],
        });
        mockGitHubPerRepo({ "TEA-Core/paperclip": 0, "TEA-Core/paperclip-agent-tools": 1 });
        expect((await runLandedDeclaration(EXTERNAL_SHA)).allowed).toBe(false);
        expect(externalCompares()).toEqual([]);
      });

      it("scopes workspace authorization to the issue project as well as its company", async () => {
        const { authorizedWorkspacesChain } = authorizedExternalSetup(mergedProduct({}));
        mockGitHubPerRepo({ "TEA-Core/paperclip": 0 });
        expect((await runLandedDeclaration(EXTERNAL_SHA)).allowed).toBe(true);
        expect(requestedLabelNames(authorizedWorkspacesChain.where.mock.calls[0]![0])).toContain("project-1");
      });

      it("refuses a delivery stamp with an unknown forge host", async () => {
        authorizedExternalSetup(mergedProduct({ serverProvenance: serverProvenance({ host: "" }) }));
        mockGitHubPerRepo({ "TEA-Core/paperclip": 0, "TEA-Core/paperclip-agent-tools": 1 });
        expect((await runLandedDeclaration(EXTERNAL_SHA)).allowed).toBe(false);
        expect(externalCompares()).toEqual([]);
      });

      it("never verifies a GHE project commit against its public github.com homonym", async () => {
        setupDbMock({ executionWorkspaces: [agentToolsWorkspaceRow("https://ghe.example.com/Acme/widgets")] });
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([{ ...linkedPr(4103, "merged"), merged: true, mergeCommitSha: MERGE_SHA }]);
        ghFetchMock.mockImplementation(async (url) => new Response(JSON.stringify({ ahead_by: String(url).startsWith("https://api.github.com/") ? 0 : 1 }), { status: 200 }));
        expect((await runLandedDeclaration(MERGE_SHA)).allowed).toBe(false);
        expect(compareUrls()[0]).toMatch(/^https:\/\/ghe\.example\.com\/api\/v3\//);
      });

      it.each(["repository request", "compare request", "repository body", "compare body"])(
        "fails closed and aborts a hanging %s", async (hang) => {
          vi.useFakeTimers();
          try {
            authorizedExternalSetup(mergedProduct({}));
            let hangingSignal: AbortSignal | null | undefined;
            ghFetchMock.mockImplementation(async (url, init) => {
              const compare = String(url).includes("/compare/");
              const target = compare ? hang.startsWith("compare") : hang.startsWith("repository");
              if (target) {
                hangingSignal = init?.signal;
                if (hang.endsWith("request")) return new Promise<Response>(() => {});
                const response = new Response("{}");
                response.json = () => new Promise<never>(() => {});
                return response;
              }
              return new Response(JSON.stringify(compare ? { ahead_by: 0 } : { default_branch: "main" }), { status: 200 });
            });
            let allowed: boolean | undefined;
            void runLandedDeclaration(EXTERNAL_SHA).then((result) => { allowed = result.allowed; });
            await vi.advanceTimersByTimeAsync(5_001);
            expect(allowed).toBe(false);
            expect(hangingSignal?.aborted).toBe(true);
            expect(ghFetchMock).toHaveBeenCalledTimes(hang.startsWith("repository") ? 1 : 2);
          } finally { vi.useRealTimers(); }
        },
      );

      it("agent-written same-repo merge facts cannot establish issue possession", async () => {
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow()],
          issueWorkProducts: [{ metadata: { mergeCommitSha: EXTERNAL_SHA, headSha: EXTERNAL_SHA } }],
        });
        compareAhead(0);
        expect((await runLandedDeclaration(EXTERNAL_SHA)).allowed).toBe(false);
      });

      it.each([
        { creator: "user", updater: null, allowed: true },
        { creator: "user", updater: "user", allowed: true },
        { creator: "user", updater: "pr-delivery", allowed: true },
        { creator: "agent", updater: null, allowed: false },
        { creator: "user", updater: "agent", allowed: false },
        { creator: "user", updater: "system", allowed: false },
        { creator: null, updater: "user", allowed: false },
      ])("board-audited legacy possession creator=$creator updater=$updater", async ({ creator, updater, allowed }) => {
        const workProductId = "legacy-board-delivery";
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow()],
          issueWorkProducts: [{ id: workProductId, metadata: { mergeCommitSha: EXTERNAL_SHA, headSha: EXTERNAL_SHA } }],
          activityLogs: [
            ...(creator ? [{ action: "issue.work_product_created", actorType: creator, actorId: "creator", details: { workProductId } }] : []),
            ...(updater ? [{
              action: "issue.work_product_updated",
              actorType: updater === "pr-delivery" ? "system" : updater,
              actorId: updater,
              details: { workProductId, status: "merged" },
            }] : []),
          ],
        });
        compareAhead(0);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed, JSON.stringify(result)).toBe(allowed);
      });

      it.each([
        { name: "verified merge", proof: {}, details: {}, allowed: true },
        { name: "verified delivery head", proof: {}, details: { mergeCommitSha: STRANGER_SHA, headSha: EXTERNAL_SHA }, allowed: true },
        { name: "agent actor", proof: { actorType: "agent" }, details: {}, allowed: false },
        { name: "another company", proof: { companyId: "company-2" }, details: {}, allowed: false },
        { name: "another issue", proof: { entityId: "issue-2" }, details: {}, allowed: false },
        { name: "another audit record", proof: { id: "unrelated-proof" }, details: {}, allowed: false },
        { name: "another action", proof: { action: "issue.work_product_created" }, details: {}, allowed: false },
        { name: "another commit", proof: {}, details: { mergeCommitSha: STRANGER_SHA }, allowed: false },
      ])("board-verified attachment possession rejects forged authority: $name", async ({ proof, details, allowed }) => {
        setupDbMock({
          executionWorkspaces: [mockExecutionWorkspaceRow()],
          issueWorkProducts: [{
            id: "board-attachment", metadata: { mergeCommitSha: EXTERNAL_SHA, landingProofActivityId: "verified-board-proof" },
          }],
          activityLogs: [{
            id: "verified-board-proof", companyId: "company-1", entityType: "issue", entityId: "issue-1",
            action: "issue.landing_proof_attached", actorType: "user", ...proof,
            details: { mergeCommitSha: EXTERNAL_SHA, ...details },
          }],
        });
        compareAhead(0);
        const result = await runLandedDeclaration(EXTERNAL_SHA);
        expect(result.allowed, JSON.stringify(result)).toBe(allowed);
      });

      it("a linked merged stranger PR cannot bypass possession through a mention", async () => {
        setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow()] });
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([{ ...linkedPr(4103, "merged"), headRefName: "another-issue-branch", merged: true, mergeCommitSha: EXTERNAL_SHA }]);
        compareAhead(0);
        expect((await runLandedDeclaration(EXTERNAL_SHA)).allowed).toBe(false);
      });
    });

    describe("SUP-22973 cross-repo landed-at-tip via linked merged PR", () => {
      const CROSS_SHA = "cccccccccccccccccccccccccccccccccccccccc";
      const OTHER_SHA = "dddddddddddddddddddddddddddddddddddddddd";
      const AGENT_TOOLS = "TEA-Core/paperclip-agent-tools";

      function crossLinkedPr(over: Record<string, unknown> = {}) {
        return {
          ...linkedPr(657, "closed"),
          repo: "paperclip-agent-tools",
          displayName: `${AGENT_TOOLS}#657`,
          merged: true,
          mergeCommitSha: CROSS_SHA,
          ...over,
        };
      }

      // The project-repo compare 404s (the landing lives in ANOTHER repository);
      // the linked PR's own repository must answer the metadata + compare probes.
      function crossRepoFetch(
        opts: { aheadBy?: number; defaultBranch?: string | null; livePr?: Record<string, unknown> | null } = {},
      ) {
        ghFetchMock.mockImplementation(async (url: string) => {
          const u = String(url);
          if (u.includes("/repos/TEA-Core/paperclip/compare/")) {
            return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
          }
          if (u.includes(`/repos/${AGENT_TOOLS}/compare/`)) {
            return new Response(JSON.stringify({ ahead_by: opts.aheadBy ?? 0 }), { status: 200 });
          }
          if (u === `https://api.github.com/repos/${AGENT_TOOLS}`) {
            if (opts.defaultBranch === null) {
              return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
            }
            return new Response(
              JSON.stringify({ default_branch: opts.defaultBranch ?? "main" }),
              { status: 200 },
            );
          }
          if (u === `https://api.github.com/repos/${AGENT_TOOLS}/pulls/657`) {
            if (opts.livePr === null) {
              return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
            }
            return new Response(JSON.stringify(opts.livePr ?? {}), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 404 });
        });
      }

      it("accepts landed-at-tip for a cross-repo landing via the linked merged PR's own repository", async () => {
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([crossLinkedPr()]);
        crossRepoFetch();
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          landedIssue(),
          tier1Line(`landed-at-tip merge commit ${CROSS_SHA} via PR #657 (${AGENT_TOOLS}).`),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier1");
        const urls = ghFetchMock.mock.calls.map(([url]) => String(url));
        // The project repository was probed first and 404'd...
        expect(urls.some((u) => u.includes("/repos/TEA-Core/paperclip/compare/"))).toBe(true);
        // ...then ancestry was proven against the PR repository's default branch.
        expect(urls).toContain(`https://api.github.com/repos/${AGENT_TOOLS}`);
        expect(urls).toContain(`https://api.github.com/repos/${AGENT_TOOLS}/compare/main...${CROSS_SHA}`);
        // The cached MERGED row corroborates on its own: no live /pulls probe.
        expect(urls.some((u) => u === `https://api.github.com/repos/${AGENT_TOOLS}/pulls/657`)).toBe(false);
      });

      it("still refuses a project-repo 404 that names no linked PR", async () => {
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([crossLinkedPr()]);
        crossRepoFetch();
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          landedIssue(),
          tier1Line(`landed-at-tip merge commit ${CROSS_SHA}.`),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.skipped).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("could not be verified against the default branch");
        expect(result.reason).toContain(CROSS_SHA);
        expect(result.reason).toContain("must name the linked PR");
      });

      it("refuses when the named PR is not linked to the card", async () => {
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([crossLinkedPr()]);
        crossRepoFetch();
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          landedIssue(),
          tier1Line(`landed-at-tip merge commit ${CROSS_SHA} via PR #999 (${AGENT_TOOLS}).`),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("#999");
        expect(result.reason).toContain("not a linked pull request");
      });

      it("refuses when the linked PR's recorded merge commit differs from the named sha", async () => {
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([
          crossLinkedPr({ mergeCommitSha: OTHER_SHA }),
        ]);
        crossRepoFetch({ livePr: null });
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          landedIssue(),
          tier1Line(`landed-at-tip merge commit ${CROSS_SHA} via PR #657 (${AGENT_TOOLS}).`),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("does not corroborate");
        expect(result.reason).toContain(OTHER_SHA);
        expect(result.reason).toContain("merge_commit_sha");
      });

      it("refuses when the linked PR is not merged", async () => {
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([
          crossLinkedPr({ cachedState: "open", merged: false, mergeCommitSha: null }),
        ]);
        crossRepoFetch({ livePr: null });
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          landedIssue(),
          tier1Line(`landed-at-tip merge commit ${CROSS_SHA} via PR #657 (${AGENT_TOOLS}).`),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("not recorded as merged");
      });

      it("refuses when the cross-repo compare shows the merge commit is not at tip", async () => {
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([crossLinkedPr()]);
        crossRepoFetch({ aheadBy: 1 });
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          landedIssue(),
          tier1Line(`landed-at-tip merge commit ${CROSS_SHA} via PR #657 (${AGENT_TOOLS}).`),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("not an ancestor");
        expect(result.reason).toContain(AGENT_TOOLS);
        expect(result.reason).toContain("main");
      });

      it("refuses when the same PR number matches merged linked PRs in multiple repositories", async () => {
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([
          crossLinkedPr(),
          crossLinkedPr({
            repo: "paperclip-agent-tools-mirror",
            displayName: "TEA-Core/paperclip-agent-tools-mirror#657",
          }),
        ]);
        crossRepoFetch();
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          landedIssue(),
          tier1Line(`landed-at-tip merge commit ${CROSS_SHA} via PR #657 (${AGENT_TOOLS}).`),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toContain("multiple repositories");
      });

      it("accepts when the cached row is stale-open but live hydration corroborates the merge", async () => {
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([
          crossLinkedPr({ cachedState: "open", merged: undefined, mergeCommitSha: null }),
        ]);
        crossRepoFetch({
          livePr: { state: "closed", merged: true, merge_commit_sha: CROSS_SHA, draft: false, head: { ref: "issue-branch" } },
        });
        const result = await evaluateDoneTierDeclaration(
          mockDb,
          landedIssue(),
          tier1Line(`landed-at-tip merge commit ${CROSS_SHA} via PR #657 (${AGENT_TOOLS}).`),
          null,
          () => Promise.resolve([]),
        );
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier1");
        const urls = ghFetchMock.mock.calls.map(([url]) => String(url));
        expect(urls).toContain(`https://api.github.com/repos/${AGENT_TOOLS}/pulls/657`);
        expect(urls).toContain(`https://api.github.com/repos/${AGENT_TOOLS}/compare/main...${CROSS_SHA}`);
      });
    });

    it("refuses landing-delegated without a linked PR", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("linked");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("refuses landing-delegated that does not name done-close-landing-backstop", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr(4103)]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103 still open at close."),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.reason).toContain("done-close-landing-backstop");
    });

    it("accepts landing-delegated when it names a linked PR and done-close-landing-backstop", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr(4103, "open")]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
      expect(mockResolveLinkedPullRequestsWithState).toHaveBeenCalledWith(
        mockDb, "company-1", "issue-1", { includeDrafts: true },
      );
    });

    describe("SUP-24135 landing-delegated carrier re-check at close", () => {
      const HEAD_SHA = "cccccccccccccccccccccccccccccccccccccccc";
      type CarrierContext =
        | { __typename: "CheckRun"; name: string; status: string; conclusion: string | null; isRequired: boolean }
        | { __typename: "StatusContext"; context: string; state: string; isRequired: boolean };

      type CarrierShape = {
        mergeStateStatus: string;
        contexts: CarrierContext[];
        /** Rollup page boundary; defaults to a complete (single-page) list. */
        hasNextPage?: boolean | null;
        /** GraphQL PR state; defaults to OPEN. */
        state?: string;
      };

      function carrierFetch(
        carrier: CarrierShape | "errors" | "hang",
        live: { state?: string; merged?: boolean; status?: number } = {},
      ) {
        ghFetchMock.mockImplementation(async (url, init) => {
          const u = String(url);
          if (u.endsWith("/pulls/4103")) {
            if (live.status) return new Response("provider unavailable", { status: live.status });
            return new Response(JSON.stringify({
              state: live.state ?? "open",
              merged: live.merged ?? false,
              draft: false,
              head: { ref: "SUP-4103-work", sha: HEAD_SHA, repo: { full_name: "TEA-Core/paperclip" } },
              base: { ref: "main" },
              auto_merge: { merge_method: "squash" },
            }), { status: 200 });
          }
          if (u.endsWith("/repos/TEA-Core/paperclip")) {
            return new Response(JSON.stringify({ allow_auto_merge: true }), { status: 200 });
          }
          if (u.includes("graphql")) {
            const body = String((init as { body?: string } | undefined)?.body ?? "");
            if (body.includes("statusCheckRollup")) {
              if (carrier === "errors") {
                // GraphQL can return partial data beside errors; an errored read is never proof.
                return new Response(JSON.stringify({
                  errors: [{ message: "RATE_LIMITED" }],
                  data: {
                    repository: {
                      pullRequest: {
                        state: "OPEN",
                        mergeStateStatus: "DIRTY",
                        commits: { nodes: [{ commit: { oid: HEAD_SHA, statusCheckRollup: null } }] },
                      },
                    },
                  },
                }), { status: 200 });
              }
              if (carrier === "hang") {
                // Never answers on its own; only the request's abort signal ends it.
                const signal = (init as RequestInit | undefined)?.signal;
                return new Promise<Response>((_resolve, reject) => {
                  if (signal?.aborted) reject(signal.reason);
                  signal?.addEventListener("abort", () => reject(signal.reason));
                });
              }
              const contexts: Record<string, unknown> = { nodes: carrier.contexts };
              if (carrier.hasNextPage !== null) contexts.pageInfo = { hasNextPage: carrier.hasNextPage ?? false };
              return new Response(JSON.stringify({
                data: {
                  repository: {
                    pullRequest: {
                      state: carrier.state ?? "OPEN",
                      mergeStateStatus: carrier.mergeStateStatus,
                      commits: {
                        nodes: [{
                          commit: {
                            oid: HEAD_SHA,
                            statusCheckRollup: { contexts },
                          },
                        }],
                      },
                    },
                  },
                },
              }), { status: 200 });
            }
            return new Response(JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: null } } } }), { status: 200 });
          }
          return new Response("{}", { status: 500 });
        });
      }

      const failedRun = (name: string, conclusion = "FAILURE"): CarrierContext => (
        { __typename: "CheckRun", name, status: "COMPLETED", conclusion, isRequired: true }
      );

      async function closeDelegated() {
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr(4103, "open")]);
        return evaluateDoneTierDeclaration(
          mockDb,
          landedIssue(),
          tier1Line("landing-delegated PR #4103; landing obligation transferred to done-close-landing-backstop, not yet discharged; no live consumer yet."),
          null,
          () => Promise.resolve([]),
        );
      }

      describe("self-referential approval-state before trusted approval", () => {
        const approvalStateName = "paperclip/approval-state";
        const failedStatus = (context: string): CarrierContext => (
          { __typename: "StatusContext", context, state: "FAILURE", isRequired: true }
        );

        describe.each([
          ["check run", failedRun],
          ["commit status", failedStatus],
        ] as const)("%s", (_kind, failedContext) => {
          it("accepts when only approval-state is terminal-failed, with other checks passing or running", async () => {
            carrierFetch({
              mergeStateStatus: "BLOCKED",
              contexts: [
                failedContext(approvalStateName),
                { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", isRequired: true },
                { __typename: "CheckRun", name: "tests", status: "IN_PROGRESS", conclusion: null, isRequired: true },
                { __typename: "StatusContext", context: "lint", state: "SUCCESS", isRequired: true },
                { __typename: "StatusContext", context: "deploy", state: "PENDING", isRequired: true },
              ],
            });
            const result = await closeDelegated();
            expect(result.allowed).toBe(true);
            expect(result.tier).toBe("tier1");
          });

          it.each(["ci-required", "paperclip/approved"])(
            "still refuses the unrelated required failure %s alongside approval-state",
            async (name) => {
              carrierFetch({
                mergeStateStatus: "BLOCKED",
                contexts: [failedContext(approvalStateName), failedContext(name)],
              });
              const result = await closeDelegated();
              expect(result.allowed).toBe(false);
              expect(result.tier).toBe(null);
              expect(result.reason).toMatch(/^carrier_required_check_failed: /);
              expect(result.reason).toContain(`${name} (failure)`);
              expect(result.reason).not.toContain(`${approvalStateName} (failure)`);
              expect(result.remedy).toContain("passing or running");
            },
          );

          it.each([
            "paperclip/approval-state-x",
            "x-paperclip/approval-state",
            "Paperclip/Approval-State",
            " paperclip/approval-state",
            "paperclip/approval-state ",
          ])("still refuses the lookalike required failure %s", async (name) => {
            carrierFetch({
              mergeStateStatus: "BLOCKED",
              contexts: [failedContext(approvalStateName), failedContext(name)],
            });
            const result = await closeDelegated();
            expect(result.allowed).toBe(false);
            expect(result.reason).toMatch(/^carrier_required_check_failed: /);
            expect(result.reason).toContain(`${name} (failure)`);
          });
        });
      });

      it("refuses when the carrier's required check is already terminal-failed (SUP-24120 / PR 4329 shape)", async () => {
        carrierFetch({
          mergeStateStatus: "BLOCKED",
          contexts: [
            { __typename: "CheckRun", name: "ci-required", status: "COMPLETED", conclusion: "FAILURE", isRequired: true },
            { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS", isRequired: false },
          ],
        });
        const result = await closeDelegated();
        expect(result.allowed).toBe(false);
        expect(result.tier).toBe(null);
        expect(result.reason).toMatch(/^carrier_required_check_failed: /);
        expect(result.reason).toContain("PR #4103");
        expect(result.reason).toContain("ci-required (failure)");
        expect(result.reason).toContain(HEAD_SHA.slice(0, 12));
        expect(result.remedy).toContain("re-run");
      });

      it("refuses when a required commit status is terminal-failed", async () => {
        carrierFetch({
          mergeStateStatus: "BLOCKED",
          contexts: [
            { __typename: "StatusContext", context: "paperclip/approved", state: "ERROR", isRequired: true },
          ],
        });
        const result = await closeDelegated();
        expect(result.allowed).toBe(false);
        expect(result.reason).toMatch(/^carrier_required_check_failed: /);
        expect(result.reason).toContain("paperclip/approved (error)");
      });

      it("refuses when the carrier has merge conflicts", async () => {
        carrierFetch({
          mergeStateStatus: "DIRTY",
          contexts: [
            { __typename: "CheckRun", name: "ci-required", status: "COMPLETED", conclusion: "SUCCESS", isRequired: true },
          ],
        });
        const result = await closeDelegated();
        expect(result.allowed).toBe(false);
        expect(result.reason).toMatch(/^carrier_merge_conflict: /);
        expect(result.reason).toContain("PR #4103");
      });

      it("accepts a blocked carrier whose required check awaits manual approval (ACTION_REQUIRED is not terminal-failed)", async () => {
        carrierFetch({
          mergeStateStatus: "BLOCKED",
          contexts: [
            { __typename: "CheckRun", name: "ci-required", status: "COMPLETED", conclusion: "ACTION_REQUIRED", isRequired: true },
          ],
        });
        const result = await closeDelegated();
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier1");
      });

      it("accepts a blocked carrier whose required check is still running (the normal delegated close)", async () => {
        carrierFetch({
          mergeStateStatus: "BLOCKED",
          contexts: [
            { __typename: "CheckRun", name: "ci-required", status: "IN_PROGRESS", conclusion: null, isRequired: true },
            { __typename: "CheckRun", name: "optional-e2e", status: "COMPLETED", conclusion: "FAILURE", isRequired: false },
          ],
        });
        const result = await closeDelegated();
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier1");
      });

      it("accepts when a failed required check has a re-run in progress", async () => {
        carrierFetch({
          mergeStateStatus: "BLOCKED",
          contexts: [
            { __typename: "CheckRun", name: "ci-required", status: "COMPLETED", conclusion: "FAILURE", isRequired: true },
            { __typename: "CheckRun", name: "ci-required", status: "QUEUED", conclusion: null, isRequired: true },
          ],
        });
        const result = await closeDelegated();
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier1");
      });

      it("fails open when the carrier probe cannot be read", async () => {
        carrierFetch("errors");
        const result = await closeDelegated();
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier1");
      });

      it.each(["TIMED_OUT", "CANCELLED", "STARTUP_FAILURE"])(
        "refuses when the required check run concluded %s",
        async (conclusion) => {
          carrierFetch({ mergeStateStatus: "BLOCKED", contexts: [failedRun("ci-required", conclusion)] });
          const result = await closeDelegated();
          expect(result.allowed).toBe(false);
          expect(result.reason).toMatch(/^carrier_required_check_failed: /);
          expect(result.reason).toContain(`ci-required (${conclusion.toLowerCase()})`);
        },
      );

      it("refuses when a required commit status is FAILURE", async () => {
        carrierFetch({
          mergeStateStatus: "BLOCKED",
          contexts: [{ __typename: "StatusContext", context: "paperclip/approved", state: "FAILURE", isRequired: true }],
        });
        const result = await closeDelegated();
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain("paperclip/approved (failure)");
      });

      it("does not let a passing commit status hide a failed check run of the same name", async () => {
        carrierFetch({
          mergeStateStatus: "BLOCKED",
          contexts: [
            failedRun("build"),
            { __typename: "StatusContext", context: "build", state: "SUCCESS", isRequired: true },
          ],
        });
        const result = await closeDelegated();
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain("build (failure)");
      });

      it("does not refuse on checks when the context list continues on a later page", async () => {
        // The failed run is on page 1; its rerun may sit past context 100.
        carrierFetch({ mergeStateStatus: "BLOCKED", contexts: [failedRun("ci-required")], hasNextPage: true });
        const result = await closeDelegated();
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier1");
      });

      it("does not refuse on checks when the page boundary is unknown", async () => {
        carrierFetch({ mergeStateStatus: "BLOCKED", contexts: [failedRun("ci-required")], hasNextPage: null });
        const result = await closeDelegated();
        expect(result.allowed).toBe(true);
      });

      it("still refuses a merge conflict when the context list is partial", async () => {
        carrierFetch({ mergeStateStatus: "DIRTY", contexts: [failedRun("ci-required")], hasNextPage: true });
        const result = await closeDelegated();
        expect(result.allowed).toBe(false);
        expect(result.reason).toMatch(/^carrier_merge_conflict: /);
      });

      it("does not refuse a carrier that GitHub no longer reports open", async () => {
        carrierFetch({ mergeStateStatus: "DIRTY", contexts: [failedRun("ci-required")], state: "MERGED" });
        const result = await closeDelegated();
        expect(result.allowed).toBe(true);
      });

      it.each([
        ["merged", { state: "closed", merged: true }],
        ["closed", { state: "closed", merged: false }],
      ])("does not refuse a %s carrier on a stale failed check", async (_label, live) => {
        carrierFetch({ mergeStateStatus: "DIRTY", contexts: [failedRun("ci-required")] }, live);
        const result = await closeDelegated();
        expect(result.allowed).toBe(true);
        expect(result.tier).toBe("tier1");
      });

      it("does not refuse when live hydration of the carrier fails", async () => {
        carrierFetch({ mergeStateStatus: "DIRTY", contexts: [failedRun("ci-required")] }, { status: 503 });
        const result = await closeDelegated();
        expect(result.allowed).toBe(true);
      });

      it("bounds a hung carrier read with a timeout and fails open", async () => {
        const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(
          () => AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")),
        );
        try {
          carrierFetch("hang");
          const result = await closeDelegated();
          expect(result.allowed).toBe(true);
          expect(timeout).toHaveBeenCalledWith(10_000);
        } finally {
          timeout.mockRestore();
        }
      });

      it("caps the failed-check list in the refusal text", async () => {
        const longName = `matrix-${"x".repeat(200)}`;
        carrierFetch({
          mergeStateStatus: "BLOCKED",
          contexts: [failedRun(longName), failedRun("two"), failedRun("three"), failedRun("four"), failedRun("five")],
        });
        const result = await closeDelegated();
        expect(result.allowed).toBe(false);
        expect(result.reason).toContain(`${longName.slice(0, 80)}… (failure)`);
        expect(result.reason).not.toContain(longName.slice(0, 81));
        expect(result.reason).toContain("two (failure), three (failure) and 2 more");
        expect(result.reason).not.toContain("four");
        expect(result.reason.length).toBeLessThan(600);
      });
    });

    it("refuses landing-delegated when the repository has auto-merge disabled and no merge queue", async () => {
      const pr = { ...linkedPr(4103, "open"), baseRefName: "main" };
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([pr]);
      ghFetchMock.mockImplementation(async (url) => {
        if (String(url).endsWith("/pulls/4103")) {
          return new Response(JSON.stringify({ state: "open", draft: false, base: { ref: "main" } }), { status: 200 });
        }
        if (String(url).endsWith("/repos/TEA-Core/paperclip")) {
          return new Response(JSON.stringify({ allow_auto_merge: false }), { status: 200 });
        }
        if (String(url).includes("graphql")) {
          return new Response(JSON.stringify({ data: { repository: { mergeQueue: null } } }), { status: 200 });
        }
        if (String(url).endsWith("/pulls/4103")) {
          return new Response(JSON.stringify({ auto_merge: null }), { status: 200 });
        }
        return new Response("{}", { status: 500 });
      });

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("auto-merge is disabled");
      expect(result.reason).toContain("no merge queue");
      expect(mockResolveGitHubTokenCandidatesForRepo).toHaveBeenCalledWith(
        mockDb,
        "company-1",
        "TEA-Core",
        "paperclip",
      );
    });

    it("does not use a cached base branch when live hydration omits base.ref", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        { ...linkedPr(4103, "open"), baseRefName: "main" },
      ]);
      let queueProbeSeen = false;
      ghFetchMock.mockImplementation(async (url, init) => {
        const u = String(url);
        if (u.includes("graphql") && String((init as { body?: string } | undefined)?.body ?? "").includes("mergeQueue")) {
          queueProbeSeen = true;
        }
        if (u.endsWith("/pulls/4103")) {
          return new Response(JSON.stringify({
            state: "open",
            draft: false,
            head: { ref: "SUP-42-branch", repo: { full_name: "TEA-Core/paperclip" } },
          }), { status: 200 });
        }
        if (u.endsWith("/repos/TEA-Core/paperclip")) {
          return new Response(JSON.stringify({ allow_auto_merge: false }), { status: 200 });
        }
        return new Response("{}", { status: 500 });
      });

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
      expect(queueProbeSeen).toBe(false);
    });

    it("accepts landing-delegated when auto-merge is disabled but a merge queue covers the base branch", async () => {
      const pr = { ...linkedPr(4103, "open"), baseRefName: "main" };
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([pr]);
      ghFetchMock.mockImplementation(async (url) => {
        if (String(url).endsWith("/repos/TEA-Core/paperclip")) {
          return new Response(JSON.stringify({ allow_auto_merge: false }), { status: 200 });
        }
        if (String(url).includes("graphql")) {
          return new Response(JSON.stringify({ data: { repository: { mergeQueue: { configuration: { mergeMethod: "SQUASH" } } } } }), { status: 200 });
        }
        return new Response("{}", { status: 500 });
      });

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
    });

    it("accepts landing-delegated when auto-merge is disabled but the PR is already queued for auto-merge", async () => {
      const pr = { ...linkedPr(4103, "open"), baseRefName: "main" };
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([pr]);
      ghFetchMock.mockImplementation(async (url) => {
        if (String(url).endsWith("/repos/TEA-Core/paperclip")) {
          return new Response(JSON.stringify({ allow_auto_merge: false }), { status: 200 });
        }
        if (String(url).includes("graphql")) {
          return new Response(JSON.stringify({ data: { repository: { mergeQueue: null } } }), { status: 200 });
        }
        if (String(url).endsWith("/pulls/4103")) {
          return new Response(JSON.stringify({ auto_merge: { enabled_by: { login: "bot" }, merge_method: "squash", commit_title: "", commit_message: "" } }), { status: 200 });
        }
        return new Response("{}", { status: 500 });
      });

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
    });

    it("does not probe a cached base branch when live hydration omits base.ref", async () => {
      const pr = { ...linkedPr(4103, "open"), baseRefName: "stale-main" };
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([pr]);
      ghFetchMock.mockImplementation(async (url) => {
        if (String(url).endsWith("/pulls/4103")) {
          return new Response(JSON.stringify({ state: "open", draft: false, head: { ref: "SUP-4103-work" } }), { status: 200 });
        }
        if (String(url).endsWith("/repos/TEA-Core/paperclip")) {
          return new Response(JSON.stringify({ allow_auto_merge: false }), { status: 200 });
        }
        return new Response("{}", { status: 500 });
      });

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
      expect(ghFetchMock.mock.calls.some(([url, init]) => {
        if (!String(url).includes("graphql")) return false;
        const body = (init as { body?: string } | undefined)?.body;
        return typeof body === "string" && body.includes("mergeQueue");
      })).toBe(false);
    });

    it("does not probe a cached base branch when live hydration fails", async () => {
      const pr = { ...linkedPr(4103, "open"), baseRefName: "stale-main" };
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([pr]);
      ghFetchMock.mockImplementation(async (url) => {
        if (String(url).endsWith("/pulls/4103")) {
          return new Response("provider unavailable", { status: 503 });
        }
        if (String(url).endsWith("/repos/TEA-Core/paperclip")) {
          return new Response(JSON.stringify({ allow_auto_merge: false }), { status: 200 });
        }
        return new Response("{}", { status: 500 });
      });

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
      expect(ghFetchMock.mock.calls.some(([url, init]) => {
        if (!String(url).includes("graphql")) return false;
        const body = (init as { body?: string } | undefined)?.body;
        return typeof body === "string" && body.includes("mergeQueue");
      })).toBe(false);
    });

    it("accepts landing-delegated when the merge queue GraphQL response has errors", async () => {
      const pr = { ...linkedPr(4103, "open"), baseRefName: "main" };
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([pr]);
      ghFetchMock.mockImplementation(async (url) => {
        if (String(url).endsWith("/repos/TEA-Core/paperclip")) {
          return new Response(JSON.stringify({ allow_auto_merge: false }), { status: 200 });
        }
        if (String(url).includes("graphql")) {
          return new Response(JSON.stringify({ errors: [{ message: "RATE_LIMITED" }] }), { status: 200 });
        }
        return new Response("{}", { status: 500 });
      });

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
    });

    it("accepts landing-delegated when the auto-merge lookup fails", async () => {
      const pr = { ...linkedPr(4103, "open"), baseRefName: "main" };
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([pr]);
      ghFetchMock.mockImplementation(async (url) => {
        if (String(url).endsWith("/repos/TEA-Core/paperclip")) {
          return new Response(JSON.stringify({ allow_auto_merge: false }), { status: 200 });
        }
        if (String(url).includes("graphql")) {
          return new Response(JSON.stringify({ data: { repository: { mergeQueue: null } } }), { status: 200 });
        }
        if (String(url).endsWith("/pulls/4103")) {
          return new Response("{}", { status: 503 });
        }
        return new Response("{}", { status: 500 });
      });

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
    });

    it("retries the repository auto-merge read with the next repo token after a 403", async () => {
      const pr = { ...linkedPr(4103, "open"), baseRefName: "main" };
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([pr]);
      mockResolveGitHubTokenCandidatesForRepo.mockReset();
      mockResolveGitHubTokenCandidatesForRepo.mockResolvedValue([
        { token: "wrong-repo-token", scope: "company", secretName: "GITHUB_TOKEN" },
        { token: "right-repo-token", scope: "company", secretName: "GITHUB_TOKEN" },
      ]);
      const authByCall: string[] = [];
      ghFetchMock.mockImplementation(async (url, init) => {
        if (String(url).endsWith("/pulls/4103")) {
          return new Response(JSON.stringify({ state: "open", draft: false, base: { ref: "main" } }), { status: 200 });
        }
        if (String(url).endsWith("/repos/TEA-Core/paperclip")) {
          const authorization = (init as { headers?: Record<string, string> } | undefined)?.headers?.authorization ?? "";
          authByCall.push(authorization);
          if (authorization === "Bearer wrong-repo-token") {
            return new Response("{}", { status: 403 });
          }
          return new Response(JSON.stringify({ allow_auto_merge: false }), { status: 200 });
        }
        if (String(url).includes("graphql")) {
          return new Response(JSON.stringify({ data: { repository: { mergeQueue: null } } }), { status: 200 });
        }
        if (String(url).endsWith("/pulls/4103")) {
          return new Response(JSON.stringify({ auto_merge: null }), { status: 200 });
        }
        return new Response("{}", { status: 500 });
      });

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("auto-merge is disabled");
      expect(authByCall).toEqual(["Bearer wrong-repo-token", "Bearer right-repo-token"]);
    });

    it("refuses landing-delegated when the named PR number is ambiguous across repositories", async () => {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr(4103, "open"),
        { ...linkedPr(4103, "open"), owner: "other-org", repo: "other-repo" },
      ]);

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4103; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("multiple repositories");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    it("accepts the named PR from this issue's own pull_request work product", async () => {
      vi.mocked(resolveCardDeliveryBranchOwnership).mockResolvedValueOnce(ownDeliveryBranch("SUP-12345-work"));
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
        issueWorkProducts: [{
          id: "work-product-1",
          title: "Own PR",
          status: "open",
          metadata: { repository: "TEA-Core/paperclip", prNumber: 4161, headRef: "SUP-12345-work" },
        }],
      });
      ghFetchMock.mockResolvedValue(new Response("provider unavailable", { status: 503 }));

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4161; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier1");
    });

    it("does not link a same-headRef pull request work product from another repository", async () => {
      vi.mocked(resolveCardDeliveryBranchOwnership).mockResolvedValueOnce(ownDeliveryBranch("SUP-12345-work"));
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
        issueWorkProducts: [{
          id: "work-product-1",
          title: "Cross-repository PR",
          status: "open",
          metadata: { repository: "TEA-Core/other-repository", prNumber: 4161, headRef: "SUP-12345-work" },
        }],
      });
      ghFetchMock.mockResolvedValue(new Response("provider unavailable", { status: 503 }));

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4161; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("not a linked pull request");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    // SUP-23348 round 2: "SUP-99999" is deliberately NOT seeded here — the
    // unresolvable anchor stays fail-closed (unknown), which still refuses the
    // landing-delegated link exactly like a proven-foreign product would. The
    // resolvable positive case is covered in the classification describe below
    // and by the seeded route tests.
    it("does not link the same PR number from a stamped work product with a foreign-looking head ref", async () => {
      vi.mocked(resolveCardDeliveryBranchOwnership).mockResolvedValueOnce(ownDeliveryBranch("SUP-12345-work"));
      setupDbMock({
        executionWorkspaces: [mockExecutionWorkspaceRow()],
        issueWorkProducts: [{
          id: "work-product-1",
          title: "Foreign PR",
          status: "open",
          metadata: { repository: "TEA-Core/paperclip", prNumber: 4161, headRef: "SUP-99999-foreign" },
        }],
      });

      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line("landing-delegated PR #4161; post-merge carrier done-close-landing-backstop."),
        null,
        () => Promise.resolve([]),
      );

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("not a linked pull request");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });

    // SUP-23348: a pull-request work product is foreign from its head ref alone
    // whenever the ref is anchored to another REAL card of this company — the
    // anchor must resolve to an existing issue that is not this one — even when
    // this card has no legitimate delivery branch to prove ownership with (a
    // reused unrelated workspace, a workspace with no branch, no workspace at
    // all). A ref anchored to this card, carrying no card anchor, or naming an
    // identifier no issue owns (typo, stale branch, fabricated prefix) stays
    // fail-closed.
    describe("pull-request work product classification (SUP-23348)", () => {
      type Ownership = Awaited<ReturnType<typeof resolveCardDeliveryBranchOwnership>>;
      const REUSED_UNRELATED_WORKSPACE: Ownership = {
        branch: "SUP-99999-their-work",
        branchIsOwn: false,
        carrier: false,
        legitimate: false,
        ownerIssueId: "other-issue",
        refusalReason: "owned by another issue that is not its ADR-083 carrier owner",
      };
      // The issue the foreign anchor "sup-99999" resolves to (seeded by
      // default; pass [] to prove the unresolvable case stays fail-closed).
      const ANCHOR_OWNER_ISSUE = { id: "other-issue", identifier: "SUP-99999" };

      async function classifyProduct(
        ownership: Ownership,
        metadata: Record<string, unknown>,
        identifier: string | null = "SUP-12345",
        anchorIssues: Record<string, unknown>[] = [ANCHOR_OWNER_ISSUE],
      ): Promise<"own" | "foreign" | "unknown"> {
        vi.mocked(resolveCardDeliveryBranchOwnership).mockResolvedValueOnce(ownership);
        setupDbMock({
          issues: anchorIssues,
          executionWorkspaces: [mockExecutionWorkspaceRow()],
          issueWorkProducts: [
            { id: "work-product-1", title: "Stamped PR", status: "open", metadata },
          ],
        });
        const links = await readPullRequestWorkProductLinks(mockDb, {
          id: "issue-1",
          companyId: "company-1",
          projectId: "project-1",
          projectWorkspaceId: "pw-1",
          executionWorkspaceId: "ew-1",
          identifier,
        });
        expect(links).toHaveLength(1);
        return links[0]!.kind;
      }

      it("calls a foreign-headRef PR foreign on a reused unrelated workspace (legitimate: false)", async () => {
        const kind = await classifyProduct(REUSED_UNRELATED_WORKSPACE, {
          repository: "TEA-Core/paperclip",
          prNumber: 4161,
          headRef: "SUP-99999-their-work",
        });
        expect(kind).toBe("foreign");
      });

      it("calls a foreign-headRef PR foreign when the card has no delivery branch at all", async () => {
        const kind = await classifyProduct(
          { branch: null, branchIsOwn: true, carrier: false, legitimate: true, ownerIssueId: null, refusalReason: null },
          { repository: "TEA-Core/paperclip", prNumber: 4161, headRef: "SUP-99999-their-work" },
        );
        expect(kind).toBe("foreign");
      });

      it("keeps a foreign-looking anchor fail-closed when no issue owns it (typo, stale, or fabricated prefix)", async () => {
        const kind = await classifyProduct(
          REUSED_UNRELATED_WORKSPACE,
          { repository: "TEA-Core/paperclip", prNumber: 4161, headRef: "SUP-99999-their-work" },
          "SUP-12345",
          [],
        );
        expect(kind).toBe("unknown");
      });

      it("keeps a foreign-looking anchor fail-closed when the anchor resolves only to an unrelated identifier", async () => {
        const kind = await classifyProduct(
          REUSED_UNRELATED_WORKSPACE,
          { repository: "TEA-Core/paperclip", prNumber: 4161, headRef: "SUP-99999-their-work" },
          "SUP-12345",
          [{ id: "unrelated-issue", identifier: "SUP-1234" }],
        );
        expect(kind).toBe("unknown");
      });

      it("never discounts a self-anchored head ref it cannot prove is own (reused unrelated workspace)", async () => {
        const kind = await classifyProduct(REUSED_UNRELATED_WORKSPACE, {
          repository: "TEA-Core/paperclip",
          prNumber: 4161,
          headRef: "SUP-12345-work",
        });
        expect(kind).toBe("unknown");
      });

      it("keeps a head ref with no card anchor fail-closed when the branch cannot be proven", async () => {
        const kind = await classifyProduct(REUSED_UNRELATED_WORKSPACE, {
          repository: "TEA-Core/paperclip",
          prNumber: 4161,
          headRef: "fm/fleet-fix",
        });
        expect(kind).toBe("unknown");
      });

      it("stays fail-closed when the card itself carries no identifier", async () => {
        const kind = await classifyProduct(
          REUSED_UNRELATED_WORKSPACE,
          { repository: "TEA-Core/paperclip", prNumber: 4161, headRef: "SUP-99999-their-work" },
          null,
        );
        expect(kind).toBe("unknown");
      });

      it("keeps proving a real own PR own", async () => {
        const kind = await classifyProduct(ownDeliveryBranch("SUP-12345-work"), {
          repository: "TEA-Core/paperclip",
          prNumber: 4161,
          headRef: "SUP-12345-work",
        });
        expect(kind).toBe("own");
      });
    });

    async function declareDelegated(prNumber: number, cached: Record<string, unknown>) {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([{ ...linkedPr(prNumber), ...cached }]);
      return evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landing-delegated PR #${prNumber}; post-merge carrier done-close-landing-backstop.`),
        null,
        () => Promise.resolve([]),
      );
    }

    it("refuses a linked PR that is live open and draft, by name", async () => {
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ state: "open", draft: true, head: { ref: "SUP-12345-work", repo: { full_name: "TEA-Core/paperclip" } } }), { status: 200 }));
      const result = await declareDelegated(4161, { draft: true, headRefName: "SUP-12345-work" });
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("head_draft");
      expect(result.reason).toContain("PR #4161");
      expect(result.reason).toContain("promote");
      expect(mockResolveLinkedPullRequestsWithState).toHaveBeenCalledWith(
        mockDb, "company-1", "issue-1", { includeDrafts: true },
      );
    });

    it("accepts once the PR was promoted, even though the cached row still reads draft", async () => {
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ state: "open", draft: false }), { status: 200 }));
      const result = await declareDelegated(4161, { draft: true, headRefName: "SUP-12345-work" });
      expect(result.allowed).toBe(true);
    });

    it("refuses a draft on the card's own non-prefixed delivery branch", async () => {
      vi.mocked(resolveCardDeliveryBranchOwnership).mockResolvedValueOnce(ownDeliveryBranch("fm/fleet-fix"));
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ state: "open", draft: true, head: { ref: "fm/fleet-fix", repo: { full_name: "TEA-Core/paperclip" } } }), { status: 200 }));
      const result = await declareDelegated(4161, { draft: true, headRefName: "fm/fleet-fix", title: "Add x" });
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("head_draft");
    });

    it("does not refuse a foreign PR cached non-draft that is live draft", async () => {
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ state: "open", draft: true }), { status: 200 }));
      const result = await declareDelegated(4161, { draft: false, headRefName: "SUP-99999-carrier" });
      expect(result.allowed).toBe(true);
    });

    it("does not refuse a draft carrier owned by another card", async () => {
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ state: "open", draft: true }), { status: 200 }));
      const result = await declareDelegated(4161, { draft: true, headRefName: "SUP-99999-carrier" });
      expect(result.allowed).toBe(true);
    });

    it("does not call a closed draft an open draft", async () => {
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ state: "closed", draft: true }), { status: 200 }));
      const result = await declareDelegated(4161, { draft: true, cachedState: "closed", headRefName: "SUP-12345-work" });
      expect(result.reason ?? "").not.toContain("head_draft");
    });

    it("does not refuse on a stale cached draft flag when live state is unavailable", async () => {
      ghFetchMock.mockResolvedValue(new Response("{}", { status: 500 }));
      const result = await declareDelegated(4161, { draft: true, headRefName: "SUP-12345-work" });
      expect(result.allowed).toBe(true);
    });

    it("does not refuse head_draft from a fully cached own-draft row when the live lookup is unavailable", async () => {
      ghFetchMock.mockResolvedValue(new Response("provider unavailable", { status: 503 }));
      const result = await declareDelegated(4161, {
        draft: true,
        headRefName: "SUP-12345-work",
        headRepoFullName: "TEA-Core/paperclip",
      });
      expect(result.allowed).toBe(true);
      expect(result.reason ?? "").not.toContain("head_draft");
    });

    it("refuses head_draft from a fully cached own-draft row once the live lookup confirms it", async () => {
      ghFetchMock.mockImplementation(async (url) => {
        if (String(url).includes("graphql")) return new Response("{}", { status: 500 });
        if (String(url).endsWith("/repos/TEA-Core/paperclip")) {
          return new Response(JSON.stringify({ allow_auto_merge: false }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            state: "open",
            draft: true,
            base: { ref: "main" },
            head: { ref: "SUP-12345-work", repo: { full_name: "TEA-Core/paperclip" } },
          }),
          { status: 200 },
        );
      });
      const result = await declareDelegated(4161, {
        draft: true,
        headRefName: "SUP-12345-work",
        headRepoFullName: "TEA-Core/paperclip",
      });
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("head_draft");
    });

    it("refuses landed-at-tip when GitHub credential resolution fails, and does not accept", async () => {
      mockResolveGitHubToken.mockRejectedValue(new Error("secret store down"));
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.skipReason).toBeNull();
      expect(result.reason).not.toContain("transition allowed");
    });

    it("refuses landed-at-tip when the compare call rejects the credential", async () => {
      ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 }));
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        landedIssue(),
        tier1Line(`landed-at-tip merge commit ${MERGE_SHA}.`),
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.skipped).toBe(false);
      expect(result.skipReason).toBeNull();
      expect(result.reason).not.toContain("transition allowed");
    });
  });

  describe("no accompanying comment — same-run comment lookup", () => {
    it("allows transition when the same-run comment's Tier 2 declaration names the delivery merge head", async () => {
      setupTier2OriginMocks();
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA },
        { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        null,
        "run-1",
        () => Promise.resolve([mockComment(tier2Line(validTier2Evidence()), "run-1")]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
      expect(result.reason).toContain("Tier 2 declaration found in same-run comment:");
    });

    it("SUP-21902: refuses a same-run Tier 2 declaration whose named head differs from the delivery merge head", async () => {
      setupTier2OriginMocks();
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: T2_STRANGER_SHA },
        { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        null,
        "run-1",
        () => Promise.resolve([mockComment(tier2Line(validTier2Evidence()), "run-1")]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("delivery merge head");
      expect(result.reason).toContain(T2_MERGE_SHA);
    });

    it("refuses a same-run Tier 1 substitution that is only arbitrary prose", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        null,
        "run-1",
        () => Promise.resolve([
          mockComment(
            "Closed at Tier 1 (landed, not liveness-probed): probe unavailable. Liveness unverified.",
            "run-1",
          ),
        ]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("landing-delegated");
    });

    it("rejects when same-run comment has no tier declaration", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        null,
        "run-1",
        () => Promise.resolve([mockComment("Fixed the bug.", "run-1")]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("done-tier declaration");
    });

    it("rejects when no same-run comment exists", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        null,
        "run-1",
        () => Promise.resolve([mockComment("Fixed the bug.", "run-2")]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
    });

    it("rejects when no run id and no accompanying comment (no bare no-evidence allow)", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        null,
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.skipped).toBe(false);
      expect(result.skipReason).toBeNull();
      expect(result.reason).toContain("no done-tier declaration found");
      expect(result.reason).toContain("Closed at Tier 2 (live)");
      expect(result.reason).toContain("Liveness unverified");
    });
  });

  describe("fail-open on comment store errors", () => {
    it("allows transition when listComments throws", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        null,
        "run-1",
        () => Promise.reject(new Error("store unavailable")),
      );
      expect(result.allowed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain("comment_store_failed");
    });
  });

  describe("ordering with SUP-12686", () => {
    it("SUP-21902: malformed Tier 2 evidence is refused before any GitHub API call", async () => {
      setupTier2OriginMocks();
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        "Closed at Tier 2 (live): probe confirms fix.",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("machine-checkable");
      expect(ghFetchMock).not.toHaveBeenCalled();
    });
  });

  describe("SUP-15787: near-miss diagnostics", () => {
    it("rejects a bulleted Tier 2 declaration, names it found-but-not-at-line-start, and no longer says it is missing", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Done.\n- Closed at Tier 2 (live): probe output shows the fix is live.",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("does not begin its own line");
      expect(result.reason).toContain("- Closed at Tier 2 (live): probe output shows the fix is live.");
      // The whole point of SUP-15787: no blanket "missing" report for a near-miss.
      expect(result.reason).not.toContain("is missing a done-tier declaration");
      expect(result.reason).not.toContain("does not contain a done-tier declaration");
    });

    it("rejects a bolded Tier 1 declaration and names it found-but-not-at-line-start", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "**Closed at Tier 1 (landed, not liveness-probed): nothing to land. Liveness unverified.**",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("does not begin its own line");
      expect(result.reason).toContain("**Closed at Tier 1 (landed, not liveness-probed): nothing to land. Liveness unverified.**");
      expect(result.reason).not.toContain("is missing a done-tier declaration");
    });

    it("rejects a Tier 1 declaration missing the suffix with a message that names the missing suffix", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Closed at Tier 1 (landed, not liveness-probed): some reason",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("Tier 1");
      expect(result.reason).toContain("Liveness unverified.");
      expect(result.reason).toContain("suffix");
    });

    it("accepts a Tier 2 declaration whose evidence follows one or more blank lines (resolves from the next non-empty line)", async () => {
      setupTier2OriginMocks();
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA },
        { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        `Closed at Tier 2 (live):\n\n\n${validTier2Evidence()}`,
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
      expect(result.reason).toContain(validTier2Evidence());
    });

    it("rejects a Tier 2 declaration followed only by blank lines, naming the missing evidence specifically", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Closed at Tier 2 (live):\n\n   \n",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("no probe evidence follows it");
      expect(result.reason).not.toContain("is missing a done-tier declaration");
    });

    it("resolves Tier 2 evidence from the next non-empty line after a blank, even when the evidence line is duplicated", async () => {
      // Regression guard for the done-tier evidence lookahead. The prior
      // implementation read exactly one following line (`lines[idx + 1]`); with
      // a blank line directly after the prefix that single-line lookahead read
      // the blank and spuriously rejected the declaration even though the
      // evidence sat on the next non-empty line. The index-based loop resolves
      // the evidence from the true position, past the blank.
      //
      // (SUP-15844 correction: this is the blank-line evidence lookahead, NOT
      // an `indexOf` regression. The `lines.indexOf(line)` value-match on the
      // prefix is a provable no-op — see the scope/acceptance-correction block
      // below — so it is deliberately not labeled as such here.)
      setupTier2OriginMocks();
      mockRefHeadResolutions([
        { ref: T2_PROBE_HEAD, sha: T2_MERGE_SHA },
        { ref: T2_DEFAULT_REF, sha: T2_MERGE_SHA },
      ]);
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        repoBackedTierIssue(),
        `Closed at Tier 2 (live):\n\n${validTier2Evidence()}\n${validTier2Evidence()}`,
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe("tier2");
      expect(result.reason).toContain(validTier2Evidence().slice(0, 200));
    });

    // ───────────────────────────────────────────────────────────────────────
    // SUP-15844 — SCOPE / ACCEPTANCE CORRECTION
    // (round-1 review finding `tier2-indexof-regression-not-isolated`)
    //
    // The contracted target — "construct a body where the Tier 2 prefix line
    // occurs at least twice with distinct following evidence, and assert the
    // LATER prefix's evidence is selected by the fixed true-index loop (fails
    // under `lines.indexOf(line)` value-match)" — is UNACHIEVABLE: no such
    // body exists.
    //
    // Why it is unreachable. `parseTier2Declaration` RETURNS on the FIRST line
    // whose trim starts with `TIER_2_PREFIX`; every branch of the prefix handler
    // returns, so the loop never reaches a later prefix. At that first prefix
    // line an earlier identical line cannot exist — any earlier line with the
    // same value trims identically, also starts with the prefix, and would have
    // caused an earlier return. Hence `lines.indexOf(line) === true index` for
    // the prefix on every input: the value-match neither jumps to an earlier
    // duplicate nor "resolves the first prefix's evidence while processing a
    // later prefix," because there is no later-prefix processing at all.
    //
    // Proof (exhaustive, this run, `node`): over 19,607 bodies built from
    // {bare prefix, whitespace-varied prefix, prefix-with-inline-evidence,
    // blank, two distinct evidence lines, unrelated line} up to length 5:
    //   (A) 0 bodies where `lines.indexOf(prefixLine)` !== the true first-prefix
    //       index — value-match diverges from true-index in 0 cases;
    //   (B) 1,416 bodies where pre-fix vs current differ, and ALL of them are
    //       the single-line-vs-forward-skip blank-line lookahead (0 unexplained).
    //   The only observable old->new delta is that blank-line lookahead.
    //
    // Corrected acceptance (what is actually pinned in this suite):
    //   - the only SUP-15787 behavior delta is the single-line lookahead on a
    //     blank, now a forward-skip to the next non-empty line (test at :4514,
    //     and the duplicated-evidence variant at :4541 above);
    //   - "resolves from the earliest prefix, never a later duplicate" is a
    //     structural consequence of the return-on-first loop (proved above),
    //     not a separate observable behavior requiring its own distinguishing
    //     test.
    //
    // The two prefix-duplicated fixtures previously drafted for the contracted
    // target are therefore removed: one reduced to the blank-line case already
    // covered at :4514-4525, and the other passed identically on both
    // implementations. This block records that correction rather than
    // mislabeling the blank-line regression as an `indexOf` regression.
    // ───────────────────────────────────────────────────────────────────────

    it("keeps the missing-declaration message when the body has no tier phrase at all (unchanged)", async () => {
      const result = await evaluateDoneTierDeclaration(
        mockDb,
        tierIssue,
        "Fixed the bug, no tiers here.",
        null,
        () => Promise.resolve([]),
      );
      expect(result.allowed).toBe(false);
      expect(result.tier).toBe(null);
      expect(result.reason).toContain("is missing a done-tier declaration");
    });
  });
});

// ───────────────────────────────────────────────────────────────────────
// SUP-20525 (SUP-18110 ask 1): cited-commit-SHA resolver.
// ───────────────────────────────────────────────────────────────────────

describe("extractCitedCommitShas (SUP-20525)", () => {
  it("extracts each citation grammar (backtick, handle, commit URL, commit/sha word)", () => {
    const text = [
      "Landed in `674fef15d2000000000000000000000000000000` on the fold.",
      "Also TEA-Core/paperclip@afc6278bea3c0000000000000000000000000000 and",
      "https://github.com/TEA-Core/paperclip/commit/9f1d2e3c4b5a6f70000000000000000000000000 — plus",
      "merge commit 0d1e2f3a4b5c6d70000000000000000000000000 and sha c0ffee1234560000000000000000000000000000.",
    ].join("\n");
    expect(extractCitedCommitShas(text)).toEqual([
      "674fef15d2000000000000000000000000000000",
      "afc6278bea3c0000000000000000000000000000",
      "9f1d2e3c4b5a6f70000000000000000000000000",
      "0d1e2f3a4b5c6d70000000000000000000000000",
      "c0ffee1234560000000000000000000000000000",
    ]);
  });

  it("does not extract non-citations: identifiers, PR numbers, and plain-English hex words", () => {
    expect(
      extractCitedCommitShas("See `SUP-18110`, `PR #873`, and review comment `2266e31c`; the words deadbeef, cafe, and defaced are prose."),
    ).toEqual([]);
  });

  it("does not extract a bare hex token in prose or a digits-only token after 'commit'", () => {
    expect(extractCitedCommitShas("The hash abc123def456 appears bare; see commit 1234567.")).toEqual([]);
  });

  it("lowercases and dedupes across grammars", () => {
    expect(
      extractCitedCommitShas("`674FEF15D2000000000000000000000000000000` and https://github.com/TEA-Core/paperclip/commit/674fef15d2000000000000000000000000000000"),
    ).toEqual(["674fef15d2000000000000000000000000000000"]);
  });

  it("caps extraction at ten SHAs", () => {
    const many = Array.from({ length: 12 }, (_, i) => `\`${(0x1000000 + i).toString(16)}${"a".repeat(33)}\``).join(" ");
    expect(extractCitedCommitShas(many)).toHaveLength(10);
  });

  it("returns [] for null, undefined, and empty text", () => {
    expect(extractCitedCommitShas(null)).toEqual([]);
    expect(extractCitedCommitShas(undefined)).toEqual([]);
    expect(extractCitedCommitShas("")).toEqual([]);
  });
});

describe("resolveCitedCommits (SUP-20525)", () => {
  const CONTROL_REF = "fold/tea-patches-v2026.722.0";
  const CONTROL_URL = `https://api.github.com/repos/TEA-Core/paperclip/commits/${encodeURIComponent(CONTROL_REF)}`;
  const shaUrl = (sha: string) => `https://api.github.com/repos/TEA-Core/paperclip/commits/${sha}`;
  const projectRepo = { hostname: "github.com", owner: "TEA-Core", repo: "paperclip" };
  const unverifiableProject = (sha: string, reason: string) => ({
    sha,
    status: "unverifiable" as const,
    reason,
    probedRepos: [projectRepo],
  });
  const nonexistentProject = (sha: string) => ({
    sha,
    status: "nonexistent" as const,
    probedRepos: [projectRepo],
  });

  const okResponse = (body: unknown = { sha: "head" }) => new Response(JSON.stringify(body), { status: 200 });
  const noCommitFound422 = () =>
    new Response(JSON.stringify({ message: "No commit found for sha afc6278bea3c0000000000000000000000000000" }), { status: 422 });

  function probeUrls(): string[] {
    return ghFetchMock.mock.calls.map(([url]) => String(url));
  }

  function crossRepoLinkedPr(shas: { mergeCommitSha?: string | null; headSha?: string | null; baseRefName?: string | null }) {
    return {
      id: "pr-cross-repo",
      owner: "Other-Org",
      repo: "other-repo",
      number: 42,
      nodeId: null,
      headRefName: "SUP-23243-cross-repo",
      displayName: "Other-Org/other-repo#42",
      title: null,
      cachedState: "closed",
      lastErrorCode: null,
      reviewDecision: null,
      ...shas,
    };
  }

  beforeEach(() => {
    ghFetchMock.mockReset();
    mockResolveLinkedPullRequestsWithState.mockReset();
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([]);
    mockResolveGitHubToken.mockReset();
    mockResolveGitHubToken.mockResolvedValue({ token: "test-token", scope: "company", secretName: "GITHUB_TOKEN" });
    mockReadBuildCommit.mockReset();
    mockReadBuildCommit.mockReturnValue(null);
    mockExecFile.mockReset();
    setupDbMock({ executionWorkspaces: [mockExecutionWorkspaceRow()] });
  });

  it("marks a SHA resolved on a 200 and does not probe the control ref", async () => {
    ghFetchMock.mockImplementation(async (url: string) => {
      expect(url).toBe(shaUrl("674fef15d2000000000000000000000000000000"));
      return okResponse();
    });
    const resolution = await resolveCitedCommits(mockDb, issue, "Closed at Tier 2 (live): landed in `674fef15d2000000000000000000000000000000`.");
    expect(resolution).toEqual({ results: [{ sha: "674fef15d2000000000000000000000000000000", status: "resolved" }] });
    expect(probeUrls()).toEqual([shaUrl("674fef15d2000000000000000000000000000000")]);
  });

  it("marks an explicitly repository-scoped SHA nonexistent on absence with a resolving control in that repository", async () => {
    ghFetchMock.mockImplementation(async (url: string) =>
      url === CONTROL_URL ? okResponse({ ref: CONTROL_REF }) : noCommitFound422(),
    );
    const resolution = await resolveCitedCommits(mockDb, issue, "merge commit TEA-Core/paperclip@afc6278bea3c0000000000000000000000000000");
    expect(resolution).toEqual({
      results: [{
        sha: "afc6278bea3c0000000000000000000000000000",
        status: "nonexistent",
        probedRepos: [{ hostname: "github.com", owner: "TEA-Core", repo: "paperclip" }],
      }],
    });
    expect(probeUrls()).toEqual([shaUrl("afc6278bea3c0000000000000000000000000000"), CONTROL_URL]);
  });

  it("leaves a bare SHA unverifiable when every candidate repository reports absence", async () => {
    ghFetchMock.mockImplementation(async (url: string) =>
      url === CONTROL_URL ? okResponse({ ref: CONTROL_REF }) : noCommitFound422(),
    );
    const resolution = await resolveCitedCommits(mockDb, issue, "merge commit afc6278bea3c0000000000000000000000000000");
    expect(resolution).toEqual({
      results: [{
        sha: "afc6278bea3c0000000000000000000000000000",
        status: "unverifiable",
        reason: "ambiguous_repository_scope",
        probedRepos: [{ hostname: "github.com", owner: "TEA-Core", repo: "paperclip" }],
      }],
    });
    expect(probeUrls()).toEqual([shaUrl("afc6278bea3c0000000000000000000000000000")]);
  });

  it("resolves a cited merge SHA from a linked PR in another repository", async () => {
    const mergeSha = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([crossRepoLinkedPr({ mergeCommitSha: mergeSha })]);
    ghFetchMock.mockImplementation(async (url: string) =>
      url === CONTROL_URL ? okResponse({ ref: CONTROL_REF }) : noCommitFound422(),
    );

    const resolution = await resolveCitedCommits(mockDb, issue, `Landed in \`${mergeSha}\`.`);

    expect(resolution).toEqual({ results: [{ sha: mergeSha, status: "resolved" }] });
    expect(probeUrls()).toEqual([
      shaUrl(mergeSha),
      `https://api.github.com/repos/Other-Org/other-repo/commits/${mergeSha}`,
    ]);
  });

  it("resolves a cited head SHA from a linked PR in another repository", async () => {
    const headSha = "c0ffee1234560000000000000000000000000000";
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([crossRepoLinkedPr({ headSha })]);
    ghFetchMock.mockImplementation(async (url: string) =>
      url === CONTROL_URL ? okResponse({ ref: CONTROL_REF }) : noCommitFound422(),
    );

    const resolution = await resolveCitedCommits(mockDb, issue, `Head commit ${headSha}.`);

    expect(resolution).toEqual({ results: [{ sha: headSha, status: "resolved" }] });
    expect(probeUrls()).toEqual([
      shaUrl(headSha),
      `https://api.github.com/repos/Other-Org/other-repo/commits/${headSha}`,
    ]);
  });

  it("probes a linked pull-request work-product repository after the project repository reports absence", async () => {
    const mergeSha = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";
    const otherRepoUrl = `https://api.github.com/repos/Other-Org/other-repo/commits/${mergeSha}`;
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([crossRepoLinkedPr({ baseRefName: "main" })]);
    ghFetchMock.mockImplementation(async (url: string) =>
      url === otherRepoUrl ? okResponse({ sha: mergeSha }) : noCommitFound422(),
    );

    const resolution = await resolveCitedCommits(mockDb, issue, `Landed in \`${mergeSha}\`.`);

    expect(resolution).toEqual({ results: [{ sha: mergeSha, status: "resolved" }] });
    expect(probeUrls()).toEqual([shaUrl(mergeSha), otherRepoUrl]);
  });

  it("probes the repository named by an explicit commit URL", async () => {
    const citedSha = "674fef15d2000000000000000000000000000000";
    const otherRepoUrl = `https://api.github.com/repos/Other-Org/other-repo/commits/${citedSha}`;
    ghFetchMock.mockImplementation(async (url: string) =>
      url === otherRepoUrl ? okResponse({ sha: citedSha }) : noCommitFound422(),
    );

    const resolution = await resolveCitedCommits(
      mockDb,
      issue,
      `Landed in https://github.com/Other-Org/other-repo/commit/${citedSha}.`,
    );

    expect(resolution).toEqual({ results: [{ sha: citedSha, status: "resolved" }] });
    expect(probeUrls()).toEqual([otherRepoUrl]);
  });

  it("requires a resolving positive control in every explicitly scoped candidate repository", async () => {
    const missingSha = "afc6278bea3c0000000000000000000000000000";
    const otherShaUrl = `https://api.github.com/repos/Other-Org/other-repo/commits/${missingSha}`;
    const otherControlUrl = "https://api.github.com/repos/Other-Org/other-repo/commits/main";
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([crossRepoLinkedPr({ baseRefName: "main" })]);
    ghFetchMock.mockImplementation(async (url: string) =>
      url === CONTROL_URL || url === otherControlUrl ? okResponse() : noCommitFound422(),
    );

    const resolution = await resolveCitedCommits(
      mockDb,
      issue,
      `Other-Org/other-repo@${missingSha}`,
    );

    expect(resolution).toEqual({
      results: [{
        sha: missingSha,
        status: "nonexistent",
        probedRepos: [
          { hostname: "github.com", owner: "Other-Org", repo: "other-repo" },
          projectRepo,
        ],
      }],
    });
    expect(probeUrls()).toEqual([otherShaUrl, shaUrl(missingSha), otherControlUrl, CONTROL_URL]);
  });

  it("probes the served build repository for a cited commit from that repository", async () => {
    const citedSha = "674fef15d2000000000000000000000000000000";
    const buildSha = "0ea666699d3f0a7ef86f98cb21a574e95be61d22";
    const servedRepoUrl = `https://api.github.com/repos/Served-Org/control-plane/commits/${citedSha}`;
    mockReadBuildCommit.mockReturnValue(buildSha);
    vi.stubEnv("PAPERCLIP_BUILD_REPO_URL", "https://github.com/Served-Org/control-plane");
    try {
      ghFetchMock.mockImplementation(async (url: string) =>
        url === servedRepoUrl ? okResponse({ sha: citedSha }) : noCommitFound422(),
      );

      const resolution = await resolveCitedCommits(mockDb, issue, `Control plane fix at \`${citedSha}\`.`);

      expect(resolution).toEqual({ results: [{ sha: citedSha, status: "resolved" }] });
      expect(probeUrls()).toEqual([shaUrl(citedSha), servedRepoUrl]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not fall back to upstream paperclip when the served repository is unavailable", async () => {
    const citedSha = "674fef15d2000000000000000000000000000000";
    const upstreamUrl = `https://api.github.com/repos/paperclipai/paperclip/commits/${citedSha}`;
    mockReadBuildCommit.mockReturnValue("0ea666699d3f0a7ef86f98cb21a574e95be61d22");
    vi.stubEnv("PAPERCLIP_BUILD_REPO_URL", "");
    mockGitProbeUnavailable();
    ghFetchMock.mockImplementation(async (url: string) =>
      url === upstreamUrl ? okResponse({ sha: citedSha }) : noCommitFound422(),
    );

    try {
      const resolution = await resolveCitedCommits(mockDb, issue, `Control plane fix at \`${citedSha}\`.`);

      expect(resolution).toEqual({
        results: [unverifiableProject(citedSha, "ambiguous_repository_scope")],
      });
      expect(probeUrls()).toEqual([shaUrl(citedSha)]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not classify a SHA nonexistent when linked PR lookup fails", async () => {
    const missingSha = "afc6278bea3c0000000000000000000000000000";
    mockResolveLinkedPullRequestsWithState.mockRejectedValue(new Error("database unavailable"));
    ghFetchMock.mockImplementation(async (url: string) =>
      url === CONTROL_URL ? okResponse({ ref: CONTROL_REF }) : noCommitFound422(),
    );

    const resolution = await resolveCitedCommits(mockDb, issue, `Commit ${missingSha}.`);

    expect(resolution).toEqual({
      results: [unverifiableProject(missingSha, "linked_pull_request_lookup_failed")],
    });
    expect(probeUrls()).toEqual([shaUrl(missingSha)]);
  });

  it("also treats a 404 as absence (with control) and probes the control once across SHAs", async () => {
    ghFetchMock.mockImplementation(async (url: string) =>
      url === CONTROL_URL ? okResponse({ ref: CONTROL_REF }) : new Response("Not Found", { status: 404 }),
    );
    const resolution = await resolveCitedCommits(
      mockDb,
      issue,
      "TEA-Core/paperclip@afc6278bea3c0000000000000000000000000000 and TEA-Core/paperclip@0d1e2f3a4b5c6d70000000000000000000000000",
    );
    expect(resolution.results).toEqual([
      nonexistentProject("afc6278bea3c0000000000000000000000000000"),
      nonexistentProject("0d1e2f3a4b5c6d70000000000000000000000000"),
    ]);
    expect(probeUrls().filter((url) => url === CONTROL_URL)).toHaveLength(1);
  });

  it("downgrades absence to unverifiable when the control ref does not resolve", async () => {
    ghFetchMock.mockResolvedValue(new Response("Not Found", { status: 404 }));
    const resolution = await resolveCitedCommits(
      mockDb,
      issue,
      "TEA-Core/paperclip@afc6278bea3c0000000000000000000000000000",
    );
    expect(resolution).toEqual({
      results: [unverifiableProject("afc6278bea3c0000000000000000000000000000", "positive_control_unavailable")],
    });
  });

  it("treats a 422 with a different message as unverifiable, not absence (no control probe)", async () => {
    ghFetchMock.mockResolvedValue(new Response(JSON.stringify({ message: "Validation Failed" }), { status: 422 }));
    const resolution = await resolveCitedCommits(mockDb, issue, "`afc6278bea3c0000000000000000000000000000`");
    expect(resolution).toEqual({
      results: [unverifiableProject("afc6278bea3c0000000000000000000000000000", "commit_probe_error")],
    });
    expect(probeUrls()).toEqual([shaUrl("afc6278bea3c0000000000000000000000000000")]);
  });

  it("fails open (unverifiable) on 401, 403, and 5xx probe outcomes", async () => {
    for (const status of [401, 403, 500]) {
      ghFetchMock.mockResolvedValue(new Response("no", { status }));
      const resolution = await resolveCitedCommits(mockDb, issue, "`afc6278bea3c0000000000000000000000000000`");
      expect(resolution).toEqual({
        results: [unverifiableProject("afc6278bea3c0000000000000000000000000000", "commit_probe_error")],
      });
      ghFetchMock.mockReset();
    }
  });

  it("fails open when ghFetch throws (network failure)", async () => {
    ghFetchMock.mockRejectedValue(new Error("network down"));
    const resolution = await resolveCitedCommits(mockDb, issue, "`afc6278bea3c0000000000000000000000000000`");
    expect(resolution).toEqual({
      results: [unverifiableProject("afc6278bea3c0000000000000000000000000000", "commit_probe_error")],
    });
  });

  it("marks every SHA unverifiable without probing when no GitHub credential resolves", async () => {
    mockResolveGitHubToken.mockResolvedValue({ token: null, scope: null, secretName: null });
    const resolution = await resolveCitedCommits(mockDb, issue, "`afc6278bea3c0000000000000000000000000000` and `0d1e2f3a4b5c6d70000000000000000000000000`");
    expect(resolution).toEqual({
      results: [
        {
          sha: "afc6278bea3c0000000000000000000000000000",
          status: "unverifiable",
          reason: "github_credential_unavailable",
          probedRepos: [],
        },
        {
          sha: "0d1e2f3a4b5c6d70000000000000000000000000",
          status: "unverifiable",
          reason: "github_credential_unavailable",
          probedRepos: [],
        },
      ],
    });
    expect(ghFetchMock).not.toHaveBeenCalled();
  });

  it("marks every SHA unverifiable when the issue resolves no delivery repository", async () => {
    setupDbMock({});
    const resolution = await resolveCitedCommits(mockDb, issue, "`afc6278bea3c0000000000000000000000000000`");
    expect(resolution).toEqual({
      results: [{
        sha: "afc6278bea3c0000000000000000000000000000",
        status: "unverifiable",
        reason: "repository_scope_unavailable",
        probedRepos: [],
      }],
    });
    expect(ghFetchMock).not.toHaveBeenCalled();
  });

  it("probes GitHub-Enterprise-style hosts via gitHubApiBase and degrades to unverifiable when they 404", async () => {
    setupDbMock({
      executionWorkspaces: [mockExecutionWorkspaceRow({ repoUrl: "https://git.example.com/acme/widget" })],
    });
    const urls: string[] = [];
    ghFetchMock.mockImplementation(async (url: string) => {
      urls.push(url);
      return new Response("Not Found", { status: 404 });
    });
    const resolution = await resolveCitedCommits(mockDb, issue, "`afc6278bea3c0000000000000000000000000000`");
    expect(urls[0]).toBe("https://git.example.com/api/v3/repos/acme/widget/commits/afc6278bea3c0000000000000000000000000000");
    expect(resolution).toEqual({
      results: [{
        sha: "afc6278bea3c0000000000000000000000000000",
        status: "unverifiable",
        reason: "ambiguous_repository_scope",
        probedRepos: [{ hostname: "git.example.com", owner: "acme", repo: "widget" }],
      }],
    });
  });

  it("reports a mixed comment truthfully (resolved alongside nonexistent)", async () => {
    ghFetchMock.mockImplementation(async (url: string) => {
      if (url === CONTROL_URL) return okResponse({ ref: CONTROL_REF });
      if (url === shaUrl("674fef15d2000000000000000000000000000000")) return okResponse();
      return noCommitFound422();
    });
    const resolution = await resolveCitedCommits(
      mockDb,
      issue,
      "Landed in `674fef15d2000000000000000000000000000000`; fix commit TEA-Core/paperclip@afc6278bea3c0000000000000000000000000000 followed.",
    );
    expect(resolution.results).toEqual([
      { sha: "674fef15d2000000000000000000000000000000", status: "resolved" },
      nonexistentProject("afc6278bea3c0000000000000000000000000000"),
    ]);
  });

  it("makes no GitHub calls when the comment cites nothing", async () => {
    const resolution = await resolveCitedCommits(
      mockDb,
      issue,
      "Closed at Tier 2 (live): reviewer probe re-hit the changed endpoint and it no longer regresses.",
    );
    expect(resolution).toEqual({ results: [] });
    expect(ghFetchMock).not.toHaveBeenCalled();
  });

  it("makes no GitHub calls for a null comment body", async () => {
    const resolution = await resolveCitedCommits(mockDb, issue, null);
    expect(resolution).toEqual({ results: [] });
    expect(ghFetchMock).not.toHaveBeenCalled();
  });

  it("does not treat the canonical landed-at-tip declaration's merge commit as a citation", async () => {
    const resolution = await resolveCitedCommits(
      mockDb,
      issue,
      "Closed at Tier 1 (landed, not liveness-probed): landed-at-tip abcdef1234567 — done. Liveness unverified.",
    );
    expect(resolution).toEqual({ results: [] });
    expect(ghFetchMock).not.toHaveBeenCalled();
  });
});

// SUP-24429: a card's landing obligation follows the deliveryRequirement it
// carried while the work was done, not the label on the close request. These
// tests drive PATCH /api/issues/{id} and the landing backstop against a real
// Postgres; activity rows are read from the mocked logActivity above.
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping SUP-24429 record_only close-flip route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("record_only flip in the close request (SUP-24429)", () => {
  let db!: Db;
  let tempDb: EmbeddedPostgresTestDatabase | null = null;
  let app!: express.Express;
  let currentActor!: Express.Request["actor"];
  let seedSequence = 0;
  let previousSchedulingSuppression: string | undefined;

  beforeAll(async () => {
    previousSchedulingSuppression = process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = "true";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-sup-24429-");
    db = createDb(tempDb.connectionString);
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = currentActor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as unknown as StorageService));
    app.use(errorHandler);
  }, 60_000);

  afterAll(async () => {
    // The file-wide node:child_process stub above also captures the embedded
    // database teardown, which removes its data directory through execFile
    // ("/bin/rm"). An earlier case's git stub never answers that call, so the
    // cleanup hangs and leaks the directory. Teardown runs the real process.
    const { execFile: realExecFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    mockExecFile.mockImplementation(realExecFile);
    await tempDb?.cleanup();
    if (previousSchedulingSuppression === undefined) {
      delete process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    } else {
      process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = previousSchedulingSuppression;
    }
  });

  beforeEach(() => {
    vi.mocked(logActivity).mockClear();
    ghFetchMock.mockReset();
    mockResolveLinkedPullRequestsWithState.mockReset();
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([]);
    mockIssueServiceAddComment.mockReset();
    mockIssueServiceAddComment.mockImplementation(passThroughAddComment);
  });

  function boardActor(companyId: string, userId = "cloud-user-1"): Express.Request["actor"] {
    return {
      type: "board",
      userId,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
      runId: randomUUID(),
    } as Express.Request["actor"];
  }

  async function seedCard(deliveryRequirement: "repository_delivery" | "record_only", status = "in_progress") {
    seedSequence += 1;
    const issuePrefix = `FLIP${seedSequence}`;
    const companyId = randomUUID();
    const issueId = randomUUID();
    const identifier = `${issuePrefix}-1`;
    await db.insert(companiesTable).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      issueCounter: 1,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMembershipsTable).values({
      companyId,
      principalType: "user",
      principalId: "cloud-user-1",
      status: "active",
      membershipRole: "owner",
      updatedAt: new Date(),
    });
    await db.insert(issuesTable).values({
      id: issueId,
      companyId,
      identifier,
      title: "Delivered card",
      status,
      priority: "medium",
      deliveryRequirement,
      createdByUserId: "cloud-user-1",
    });
    // The work was delivered: a merged pull request is recorded on the card.
    await db.insert(issueWorkProductsTable).values({
      companyId, issueId, type: "pull_request", provider: "github",
      externalId: "TEA-Core/paperclip#404", title: "PR #404 TEA-Core/paperclip",
      url: "https://github.com/TEA-Core/paperclip/pull/404", status: "merged",
      reviewState: "none", isPrimary: true, healthStatus: "unknown",
      metadata: { prNumber: 404, repository: "TEA-Core/paperclip", mergedAt: "2026-08-29T00:11:06Z", mergeCommitSha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" },
    });
    currentActor = boardActor(companyId);
    return { companyId, issueId, identifier };
  }

  function activityFor(issueId: string) {
    return vi.mocked(logActivity).mock.calls
      .map(([, entry]) => entry as { action: string; entityId: string; details?: Record<string, unknown> | null })
      .filter((entry) => entry.entityId === issueId);
  }

  async function storedCard(issueId: string) {
    const [row] = await db
      .select({ status: issuesTable.status, deliveryRequirement: issuesTable.deliveryRequirement })
      .from(issuesTable)
      .where(eq(issuesTable.id, issueId));
    return row;
  }

  async function systemCommentsFor(issueId: string) {
    const rows = await db
      .select({ authorType: issueCommentsTable.authorType, body: issueCommentsTable.body })
      .from(issueCommentsTable)
      .where(eq(issueCommentsTable.issueId, issueId));
    return rows.filter((row) => row.authorType === "system").map((row) => row.body);
  }

  async function expectFlipRefusal(
    issueId: string,
    res: request.Response,
    expected: { stage: "request" | "locked_recheck"; decisionCarried: boolean; status: string },
  ) {
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("done_transition_record_only_flip_refused");
    expect(res.body.details).toMatchObject({
      storedDeliveryRequirement: "repository_delivery",
      requestedDeliveryRequirement: "record_only",
      landingCheckSkipped: false,
      stage: expected.stage,
    });
    expect(await storedCard(issueId)).toEqual({ status: expected.status, deliveryRequirement: "repository_delivery" });
    const rows = activityFor(issueId);
    // The erase is its own event: exactly one refusal row naming both requirements.
    const refusals = rows.filter((row) => row.action === "issue.done_transition_refused");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.details).toMatchObject({
      code: "done_transition_record_only_flip_refused",
      httpStatus: 409,
      storedDeliveryRequirement: "repository_delivery",
      requestedDeliveryRequirement: "record_only",
      landingCheckSkipped: false,
      decisionCarried: expected.decisionCarried,
      stage: expected.stage,
    });
    // A request-stage refusal runs before the guard, so no skip row exists. A
    // locked re-check refuses after the guard evaluated the stale unlocked read;
    // the write then rolls back and the refusal row above is the outcome.
    if (expected.stage === "request") {
      expect(rows.some((row) => row.details?.skipReason === "record_only_delivery_skipped")).toBe(false);
    }
    expect(rows.some((row) => row.action === "issue.updated")).toBe(false);
    // The thread carries the refusal for the next run: code and remedy.
    const comments = await systemCommentsFor(issueId);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("done_transition_record_only_flip_refused");
    expect(comments[0]).toContain("Remedy: Close without changing deliveryRequirement in this request");
    return rows;
  }

  it("refuses a board PATCH that sets record_only and done together on a stored repository_delivery card", async () => {
    const { issueId, identifier } = await seedCard("repository_delivery");

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ deliveryRequirement: "record_only", status: "done", comment: "Reclassify and close." });

    const rows = await expectFlipRefusal(issueId, res, { stage: "request", decisionCarried: false, status: "in_progress" });
    // board_actor_bypass did not clear the landing check on this request: no
    // bypass row carrying decisionCarried and no guard-skip disposition.
    expect(rows.some((row) => row.details?.skipReason === "board_actor_bypass")).toBe(false);
    expect(rows.some((row) => row.action === "issue.done_tier_declaration_skipped")).toBe(false);
    expect(rows.some((row) => row.action === "issue.done_transition_guard_skipped")).toBe(false);
  });

  it("refuses the same shape from an authorized non-assignee agent", async () => {
    const { companyId, issueId, identifier } = await seedCard("repository_delivery");
    const agentId = randomUUID();
    await db.insert(agentsTable).values({
      id: agentId, companyId, name: "Reclassifier", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    const runId = randomUUID();
    await db.insert(heartbeatRunsTable).values({
      id: runId, companyId, agentId, status: "running", contextSnapshot: { issueId },
    });
    currentActor = { type: "agent", agentId, companyId, source: "agent_key", runId } as Express.Request["actor"];

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ deliveryRequirement: "record_only", status: "done", comment: "Reclassify and close." });

    await expectFlipRefusal(issueId, res, { stage: "request", decisionCarried: false, status: "in_progress" });
  });

  it("refuses the same shape on a decision-carrying close whose approval resolves the status to done", async () => {
    const { issueId, identifier } = await seedCard("repository_delivery", "in_review");
    const stageId = randomUUID();
    const participant = { type: "user" as const, agentId: null, userId: "cloud-user-1" };
    await db
      .update(issuesTable)
      .set({
        assigneeUserId: "cloud-user-1",
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [participant] }],
        },
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: participant,
          returnAssignee: null,
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          monitor: null,
          changesRequestedCount: 0,
        },
      })
      .where(eq(issuesTable.id, issueId));

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({
        deliveryRequirement: "record_only",
        status: "done",
        comment: "Looks good.\n\nkind: review\ndecision: approved",
      });

    await expectFlipRefusal(issueId, res, { stage: "request", decisionCarried: true, status: "in_review" });
  });

  async function waitingLocks() {
    const [row] = await db.execute<{ waiting: number }>(
      sql`select count(*)::int as waiting from pg_locks where not granted`,
    );
    return row?.waiting ?? 0;
  }

  async function waitForWaitingLocks(count: number) {
    await vi.waitFor(async () => {
      if ((await waitingLocks()) < count) throw new Error(`fewer than ${count} requests wait on the issue row lock`);
    }, { timeout: 20_000, interval: 25 });
  }

  // A concurrent writer: updates the issue row and holds its lock until
  // released. Callers release it in `finally`, so a failed assertion cannot
  // leak a held row lock into later tests.
  async function holdIssueRowLock(issueId: string, write: Partial<typeof issuesTable.$inferInsert>) {
    // The server tsconfig lib predates Promise.withResolvers.
    let releaseHolder!: () => void;
    const holderReleased = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let holderLocked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      holderLocked = resolve;
    });
    const holder = db.transaction(async (tx) => {
      await tx.update(issuesTable).set(write).where(eq(issuesTable.id, issueId));
      holderLocked();
      await holderReleased;
    });
    await holderHasLock;
    return async () => {
      releaseHolder();
      await holder;
    };
  }

  async function reclassifiedRows(issueId: string) {
    const rows = await db
      .select({ details: activityLogTable.details })
      .from(activityLogTable)
      .where(and(
        eq(activityLogTable.entityId, issueId),
        eq(activityLogTable.action, "issue.delivery_requirement_reclassified"),
      ));
    return rows.map((row) => row.details as Record<string, unknown>);
  }

  it("refuses under the issue row lock when the stored requirement changes after the unlocked read", async () => {
    const { issueId, identifier } = await seedCard("record_only");
    // A concurrent writer reclassifies the card back to repository_delivery and
    // holds the row lock: the close reads the committed record_only row, then
    // waits for the lock in its write transaction.
    const release = await holdIssueRowLock(issueId, { deliveryRequirement: "repository_delivery" });
    try {
      const pending = request(app)
        .patch(`/api/issues/${identifier}`)
        .send({ deliveryRequirement: "record_only", status: "done", comment: "Close the record-only card." })
        .then((res) => res);
      await waitForWaitingLocks(1);
      await release();
      await expectFlipRefusal(issueId, await pending, { stage: "locked_recheck", decisionCarried: false, status: "in_progress" });
    } finally {
      await release();
    }
  });

  // The unlocked read sees `done`; a concurrent writer then reopens the card to
  // `todo`. Hold the already-done audit write as an explicit barrier so the
  // reopen cannot happen before that request-stage decision. The record_only
  // flip refusal at `locked_recheck` is unreachable for this interleaving. The
  // reopened row keeps its stored requirement and no reclassification is recorded.
  it.each(["board", "agent"] as const)(
    "refuses a %s close that the unlocked read saw as already done while the locked row is open again",
    async (closer) => {
      const { companyId, issueId, identifier } = await seedCard("repository_delivery", "done");
      if (closer === "agent") {
        const agentId = randomUUID();
        await db.insert(agentsTable).values({
          id: agentId, companyId, name: "Closer", role: "engineer", status: "active",
          adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
        });
        const runId = randomUUID();
        await db.insert(heartbeatRunsTable).values({
          id: runId, companyId, agentId, status: "running", contextSnapshot: { issueId },
        });
        currentActor = { type: "agent", agentId, companyId, source: "agent_key", runId } as Express.Request["actor"];
      }
      let markAlreadyDone!: () => void;
      const alreadyDoneReached = new Promise<void>((resolve) => { markAlreadyDone = resolve; });
      let releaseAlreadyDone!: () => void;
      const alreadyDoneReleased = new Promise<void>((resolve) => { releaseAlreadyDone = resolve; });
      vi.mocked(logActivity).mockImplementation(async (_db, entry) => {
        const candidate = entry as { action: string; entityId: string; details?: { code?: string } | null };
        if (candidate.action === "issue.done_transition_refused" && candidate.entityId === issueId &&
            candidate.details?.code === "done_transition_already_done") {
          markAlreadyDone();
          await alreadyDoneReleased;
        }
      });
      try {
        const pending = request(app)
          .patch(`/api/issues/${identifier}`)
          .send({ status: "done", deliveryRequirement: "record_only" })
          .then((res) => res);
        // A flip-first mutation answers before the already-done barrier and fails
        // the unchanged assertion below instead of hanging on the latch.
        await Promise.race([alreadyDoneReached, pending]);
        await db.update(issuesTable).set({ status: "todo" }).where(eq(issuesTable.id, issueId));
        releaseAlreadyDone();
        const res = await pending;
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body.code).toBe("done_transition_already_done");
        expect(res.body.details).toMatchObject({ stage: "request", completedAt: null });
        expect(await storedCard(issueId)).toEqual({ status: "todo", deliveryRequirement: "repository_delivery" });
        expect(await reclassifiedRows(issueId)).toEqual([]);
      } finally {
        releaseAlreadyDone();
      }
    },
  );

  it("rolls back a reclassification whose audit comment fails, so a committed flip never lacks its audit trail", async () => {
    const { issueId, identifier } = await seedCard("repository_delivery");
    mockIssueServiceAddComment.mockImplementation(async (realAddComment: AddCommentFn, ...args: unknown[]) => {
      if (typeof args[1] === "string" && args[1].includes("Delivery requirement reclassified")) {
        throw new Error("injected reclassification comment failure");
      }
      return realAddComment(...args);
    });

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ deliveryRequirement: "record_only" });

    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(await storedCard(issueId)).toEqual({ status: "in_progress", deliveryRequirement: "repository_delivery" });
    expect(await reclassifiedRows(issueId)).toEqual([]);
    expect(await systemCommentsFor(issueId)).toEqual([]);
  });

  it("keeps the record-only skip for a board close of a card already stored record_only", async () => {
    const { issueId, identifier } = await seedCard("record_only");

    const res = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Close the record-only card." });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await storedCard(issueId)).toEqual({ status: "done", deliveryRequirement: "record_only" });
    const rows = activityFor(issueId);
    expect(rows.some((row) => row.details?.skipReason === "record_only_delivery_skipped")).toBe(true);
    expect(rows.some((row) => row.details?.skipReason === "board_actor_bypass")).toBe(true);
    expect(rows.some((row) => row.action === "issue.done_transition_refused")).toBe(false);
    expect(await reclassifiedRows(issueId)).toEqual([]);
  });

  it("audits a record_only reclassification without a close, and refuses the later plain close while landing debt remains", async () => {
    const { issueId, identifier } = await seedCard("repository_delivery");

    const flip = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ deliveryRequirement: "record_only" });
    expect(flip.status, JSON.stringify(flip.body)).toBe(200);
    const reclassified = await reclassifiedRows(issueId);
    expect(reclassified).toHaveLength(1);
    expect(reclassified[0]).toMatchObject({
      storedDeliveryRequirement: "repository_delivery",
      requestedDeliveryRequirement: "record_only",
      actorType: "user",
      actorId: "cloud-user-1",
      landingCheckOwed: true,
    });
    const comments = await systemCommentsFor(issueId);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("Delivery requirement reclassified");
    expect(comments[0]).toContain("changed from `repository_delivery` to `record_only` by user `cloud-user-1`");

    // The two-request path is closed: the debt survives the relabel, no probe-able
    // repository exists here, and the refusal names the exit.
    const close = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ status: "done", comment: "Close after the earlier reclassification." });
    expect(close.status, JSON.stringify(close.body)).toBe(409);
    expect(close.body.code).toBe("done_transition_missing_delivery");
    expect(close.body.details.remedy).toContain("probe-able repository and branch or a merged PR");
    expect(close.body.details.remedy).toContain("cancel the issue");
    expect((await storedCard(issueId)).status).not.toBe("done");
    const rows = activityFor(issueId);
    expect(rows.some((row) => row.details?.skipReason === "record_only_delivery_skipped")).toBe(false);

    expect(await reclassifiedRows(issueId)).toHaveLength(1);
  });

  it.each([
    { label: "a title-only write", secondBody: { title: "Renamed while the flip lands" } },
    { label: "a second record_only flip", secondBody: { deliveryRequirement: "record_only", title: "Second flip" } },
  ])("attributes a concurrent reclassification to the first flipping request only, never to $label", async ({ secondBody }) => {
    const { companyId, issueId, identifier } = await seedCard("repository_delivery");
    await db.insert(companyMembershipsTable).values({
      companyId,
      principalType: "user",
      principalId: "cloud-user-2",
      status: "active",
      membershipRole: "owner",
      updatedAt: new Date(),
    });
    let flipPid: number | undefined;
    let releaseFlip!: () => void;
    const flipHeld = new Promise<void>((resolve) => { releaseFlip = resolve; });
    mockIssueServiceAddComment.mockImplementation(async (realAddComment: AddCommentFn, ...args: unknown[]) => {
      if (args[0] === issueId && typeof args[1] === "string" && args[1].includes("Delivery requirement reclassified")) {
        const tx = args[4] as Db;
        const [session] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        flipPid = session!.pid;
        await flipHeld;
      }
      return realAddComment(...args);
    });

    currentActor = boardActor(companyId, "cloud-user-1");
    const flip = request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ deliveryRequirement: "record_only" })
      .then((res) => res);
    let second: typeof flip | undefined;
    try {
      const holderPid = await vi.waitFor(() => {
        if (flipPid === undefined) throw new Error("The first flip has not reached its locked reclassification audit");
        return flipPid;
      }, { timeout: 5_000, interval: 25 });
      currentActor = boardActor(companyId, "cloud-user-2");
      second = request(app)
        .patch(`/api/issues/${identifier}`)
        .send(secondBody)
        .then((res) => res);
      await expect.poll(async () => {
        const [waiter] = await db.execute<{ blocked: boolean }>(sql`select exists (
          select 1 from pg_stat_activity
          where datname = current_database() and ${holderPid} = any(pg_blocking_pids(pid))
        ) as blocked`);
        return waiter!.blocked;
      }, { timeout: 5_000 }).toBe(true);
      releaseFlip();

      const [flipRes, secondRes] = await Promise.all([flip, second]);
      expect(flipRes.status, JSON.stringify(flipRes.body)).toBe(200);
      expect(secondRes.status, JSON.stringify(secondRes.body)).toBe(200);
    } finally {
      releaseFlip();
      await Promise.allSettled([flip, second]);
    }
    expect(await storedCard(issueId)).toEqual({ status: "in_progress", deliveryRequirement: "record_only" });
    const reclassified = await reclassifiedRows(issueId);
    expect(reclassified).toHaveLength(1);
    expect(reclassified[0]).toMatchObject({ actorId: "cloud-user-1", storedDeliveryRequirement: "repository_delivery" });
    const comments = await systemCommentsFor(issueId);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("by user `cloud-user-1`");
    const secondUpdate = activityFor(issueId).find((entry) =>
      entry.action === "issue.updated" && entry.details?.title === secondBody.title);
    expect(secondUpdate).toMatchObject({ actorType: "user", actorId: "cloud-user-2" });
  });

  it("returns the updatedAt the reclassification comment wrote, so the next expectedUpdatedAt write succeeds", async () => {
    const { issueId, identifier } = await seedCard("repository_delivery");

    const flip = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ deliveryRequirement: "record_only" });
    expect(flip.status, JSON.stringify(flip.body)).toBe(200);
    const [stored] = await db
      .select({ updatedAt: issuesTable.updatedAt })
      .from(issuesTable)
      .where(eq(issuesTable.id, issueId));
    expect(new Date(flip.body.updatedAt).getTime()).toBe(stored!.updatedAt.getTime());

    const next = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ title: "Follow-up write", expectedUpdatedAt: flip.body.updatedAt });
    expect(next.status, JSON.stringify(next.body)).toBe(200);
  });

  it("records that no landing check was owed when an already-closed repository_delivery issue is reclassified", async () => {
    const { issueId, identifier } = await seedCard("repository_delivery", "done");

    const flip = await request(app)
      .patch(`/api/issues/${identifier}`)
      .send({ deliveryRequirement: "record_only" });
    expect(flip.status, JSON.stringify(flip.body)).toBe(200);
    const reclassified = await reclassifiedRows(issueId);
    expect(reclassified).toHaveLength(1);
    expect(reclassified[0]).toMatchObject({ landingCheckOwed: false });
    const comments = await systemCommentsFor(issueId);
    expect(comments[0]).toContain("creates no new landing debt");
  });

  it("writes no reclassification audit when the stored value is already record_only or the requested value is not record_only", async () => {
    const alreadyRecordOnly = await seedCard("record_only");
    const noop = await request(app)
      .patch(`/api/issues/${alreadyRecordOnly.identifier}`)
      .send({ deliveryRequirement: "record_only" });
    expect(noop.status, JSON.stringify(noop.body)).toBe(200);

    const repositoryDelivery = await seedCard("repository_delivery");
    const sameValue = await request(app)
      .patch(`/api/issues/${repositoryDelivery.identifier}`)
      .send({ deliveryRequirement: "repository_delivery", title: "Renamed card" });
    expect(sameValue.status, JSON.stringify(sameValue.body)).toBe(200);

    const backToRepository = await seedCard("record_only");
    const reverse = await request(app)
      .patch(`/api/issues/${backToRepository.identifier}`)
      .send({ deliveryRequirement: "repository_delivery" });
    expect(reverse.status, JSON.stringify(reverse.body)).toBe(200);

    for (const card of [alreadyRecordOnly, repositoryDelivery, backToRepository]) {
      expect(await reclassifiedRows(card.issueId)).toEqual([]);
      expect(await systemCommentsFor(card.issueId)).toEqual([]);
    }
  });

  it("sweeps a card whose latest close relabelled a stored repository_delivery card, not one closed again later", async () => {
    const flipped = await seedCard("record_only", "done");
    const reclosed = await seedCard("record_only", "done");
    const reclassifiedAfterClose = await seedCard("record_only", "done");
    const closeAt = new Date("2026-08-26T00:00:00Z");
    // The decision-carried row the guard writes when the close request itself
    // changed the requirement from a stored repository_delivery (see the guard
    // unit test above), bound to the status version that close produced (a
    // seeded row starts at 0).
    const marker = {
      reason: "open_linked_prs_decision_carried:1",
      storedDeliveryRequirement: "repository_delivery",
      requestedDeliveryRequirement: "record_only",
      closeStatusVersion: 0,
    };
    await db.insert(activityLogTable).values([
      {
        companyId: flipped.companyId, actorId: "done-transition-guard", action: "issue.done_transition_guard_skipped",
        entityType: "issue", entityId: flipped.issueId, createdAt: closeAt, details: marker,
      },
      {
        companyId: reclosed.companyId, actorId: "done-transition-guard", action: "issue.done_transition_guard_skipped",
        entityType: "issue", entityId: reclosed.issueId, createdAt: closeAt, details: marker,
      },
      {
        // A lawful reclassification after the close carries no marker and stays excluded.
        companyId: reclassifiedAfterClose.companyId, actorId: "done-transition-guard",
        action: "issue.done_transition_guard_skipped",
        entityType: "issue", entityId: reclassifiedAfterClose.issueId, createdAt: closeAt,
        details: { reason: "open_linked_prs_decision_carried:1" },
      },
    ]);
    // Reopen, then close again as a plain record_only close: the marker now
    // describes an older close.
    currentActor = boardActor(reclosed.companyId);
    const reopen = await request(app)
      .patch(`/api/issues/${reclosed.identifier}`)
      .send({ status: "todo", comment: "Reopen for follow-up." });
    expect(reopen.status, JSON.stringify(reopen.body)).toBe(200);
    const reclose = await request(app)
      .patch(`/api/issues/${reclosed.identifier}`)
      .send({ status: "done", comment: "Close again." });
    expect(reclose.status, JSON.stringify(reclose.body)).toBe(200);
    expect(await storedCard(reclosed.issueId)).toEqual({ status: "done", deliveryRequirement: "record_only" });

    const service = createDoneCloseLandingBackstopService(db, {
      now: () => new Date("2026-08-28T00:00:00Z"),
      graceMs: 60_000,
      reenqueueGraceMs: 60_000,
      lookbackMs: 7 * 24 * 60 * 60 * 1000,
    });
    const result = await service.sweep();

    expect(result.candidates).toBe(1);
    const measuredIssueIds = mockResolveLinkedPullRequestsWithState.mock.calls.map((call) => call[2]);
    expect(measuredIssueIds).toContain(flipped.issueId);
    expect(measuredIssueIds).not.toContain(reclosed.issueId);
    expect(measuredIssueIds).not.toContain(reclassifiedAfterClose.issueId);
  });
});
