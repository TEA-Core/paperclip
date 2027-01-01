import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  createDb,
  executionWorkspaces,
  externalObjectMentions,
  externalObjects,
  issueComments,
  issueDeliveryReceiptLinks,
  issueDeliveryReceipts,
  issueChildCarrierAttributions,
  issueExecutionDecisions,
  issues,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import {
  anchorBackfilledHead,
  mergeApprovalStatus,
  persistBackfillRefusal,
  runApprovalStatusReconcilerTick,
  startApprovalStatusReconciler,
  evaluateStageIntegrity,
  guardBRefusalCommentLockKey,
  latestDecisionPerStage,
  type ApprovalStatusReconcilerTickSummary,
  type CandidateRow,
} from "./approval-status-reconciler.js";
import { clearAutoMergeDisarmRecord, recordPendingAutoMergeDisarm, undoMergeArm } from "./merge-arming.js";
import { disarmTiming } from "./auto-merge-disarm.js";

// SUP-15851 C1: `latestDecisionPerStage` is a pure helper (rows in, one Map by
// stage out); this probe needs no DB and runs regardless of embedded-Postgres
// support on the host. It pins the deterministic same-timestamp tie-break.
describe("latestDecisionPerStage (SUP-15851 C1: deterministic tie-break)", () => {
  type Row = { stageId: string; createdAt: Date; id: string };
  const sameTs = new Date("2026-09-01T00:00:00Z");
  const earlier = "11111111-1111-4111-8111-111111111111";
  const later = "99999999-9999-4999-8999-999999999999";

  it("breaks a same-createdAt tie on the larger id, independent of row order", () => {
    const a: Row = { stageId: "s1", createdAt: sameTs, id: earlier };
    const b: Row = { stageId: "s1", createdAt: sameTs, id: later };

    // The larger-id row must win no matter which one is enumerated first.
    expect(latestDecisionPerStage<Row>([a, b]).get("s1")!.id).toBe(later);
    expect(latestDecisionPerStage<Row>([b, a]).get("s1")!.id).toBe(later);
  });

  it("still prefers a strictly later createdAt over the id ordering", () => {
    const old: Row = { stageId: "s1", createdAt: new Date(sameTs.getTime() - 1000), id: later };
    const newer: Row = { stageId: "s1", createdAt: new Date(sameTs.getTime() + 1000), id: earlier };
    expect(latestDecisionPerStage<Row>([old, newer]).get("s1")!.id).toBe(earlier);
    expect(latestDecisionPerStage<Row>([newer, old]).get("s1")!.id).toBe(earlier);
  });

  it("returns an empty map when there are no decision rows", () => {
    expect(latestDecisionPerStage<Row>([]).size).toBe(0);
  });
});

const mockResolveSecretValue = vi.hoisted(() => vi.fn());
const mockGetByName = vi.hoisted(() => vi.fn());
const mockGhFetch = vi.hoisted(() => vi.fn());
const mockLogger = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock("./secrets.js", () => ({
  secretService: () => ({
    getByName: mockGetByName,
    resolveSecretValue: mockResolveSecretValue,
  }),
}));

const mockResolveControlPlaneToken = vi.hoisted(() => vi.fn());
vi.mock("./github-credential.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./github-credential.js")>()),
  resolveControlPlaneGitHubToken: mockResolveControlPlaneToken,
}));

vi.mock("./github-fetch.js", () => ({
  // The arming actuator writes a `paperclip/arm-gate` status around every enable; GitHub accepts it here, apart from each cell's own fake.
  ghFetch: (url: string, init?: RequestInit) => {
    if (typeof url === "string" && /\/statuses\//.test(url) && init?.method === "POST" && String(init.body ?? "").includes('"paperclip/arm-gate"')) {
      return Promise.resolve({ ok: true, status: 201, json: async () => ({ id: 9000 }) } as unknown as Response);
    }
    // A fake that does not model the RA marker read serves an empty comment list.
    return Promise.resolve(mockGhFetch(url, init)).catch((error: unknown) => {
      if (typeof url === "string" && /\/issues\/\d+\/comments/.test(url) && /unmocked|unexpected/i.test(String((error as Error)?.message))) {
        return { ok: true, status: 200, json: async () => [], headers: new Headers() } as unknown as Response;
      }
      throw error;
    });
  },
  gitHubApiBase: (hostname: string) =>
    hostname === "github.com" ? "https://api.github.com" : `https://${hostname}/api/v3`,
}));

// SUP-16032: the reconciler now surfaces a Guard B arming refusal by reusing the
// decision-time path's `issueService.addComment`. Mock ONLY `issueService` and
// preserve every other export via importOriginal spread — merge-arming imports
// `isStrictAncestorIssueIdOf` from this module, so a blank mock would break it.
const mockAddComment = vi.hoisted(() => vi.fn());
const realIssueServiceRef = vi.hoisted(() => ({ issueService: null as unknown }));
// The mocked `issueService` (kept in a hoisted ref so tests can drive the
// decision-time producer directly WITHOUT a top-level `./issues.js` import —
// importing the module at the top of this file perturbs the circular-import
// evaluation order and makes the reconciler bind the REAL `issueService`
// instead of the mock).
const mockIssueServiceRef = vi.hoisted(() => ({ issueService: null as unknown }));

vi.mock("./issues.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./issues.js")>();
  realIssueServiceRef.issueService = actual.issueService;
  // Preserve the REAL facade (and its shared Guard B boundary,
  // addGuardBArmingRefusalComment) so the reconciler's check-then-insert — lock
  // plus reason-token dedup — runs against the real embedded Postgres; override
  // ONLY addComment so the final insert stays observable/controllable
  // (mockAddComment delegates to the real addComment by default). `this.addComment`
  // inside the shared method resolves to this mock, so the real lock+dedup wraps
  // the mockable insert.
  const mockIssueService = (dbArg: Db) => ({
    ...actual.issueService(dbArg),
    addComment: mockAddComment,
  });
  mockIssueServiceRef.issueService = mockIssueService;
  return {
    ...actual,
    issueService: mockIssueService,
  };
});

// SUP-16081 fix #3: the stranded-card alarm logs at error level. Mock the logger
// so the alarm is observable (no-op for every other logger call in the tick).
vi.mock("../middleware/logger.js", () => ({
  logger: mockLogger,
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres approval-status-reconciler tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const GITHUB_TOKEN = "ghp_test_token_value";
const NEW_HEAD = "a000000000000000000000000000000000000002";
const APPROVED_HEAD = "approved00000000000000000000000000000000001";
const MOVED_HEAD = "moved0000000000000000000000000000000000000004";
const APPROVED_AT = "2026-08-20T00:00:00Z";
const APPROVAL_STAGE_ID = "00000000-0000-0000-0000-0000000000a1";
const REVIEW_STAGE_ID = "00000000-0000-0000-0000-0000000000a2";
const PAPERCLIP_APPROVED = "paperclip/approved";
const AGENT_REVIEWER = "11111111-1111-1111-1111-111111111111";
const AGENT_AUTHOR = "22222222-2222-2222-2222-222222222222";
const AGENT_LEAD = "33333333-3333-3333-3333-333333333333";
const AGENT_CREATOR = "44444444-4444-4444-4444-444444444444";
const USER_REVIEWER = "reviewer-user";

const PR_URL = "https://api.github.com/repos/TEA-Core/paperclip/pulls/42";
const OPEN_PRS_LIST_URL = "https://api.github.com/repos/TEA-Core/paperclip/pulls?state=open&per_page=100";
const PR_43_URL = "https://api.github.com/repos/TEA-Core/paperclip/pulls/43";
const PR_44_URL = "https://api.github.com/repos/TEA-Core/paperclip/pulls/44";
const COMBINED_STATUS_URL = `https://api.github.com/repos/TEA-Core/paperclip/commits/${NEW_HEAD}/status`;
const POST_STATUS_URL = `https://api.github.com/repos/TEA-Core/paperclip/statuses/${NEW_HEAD}`;
const BASE_SHA = "base00000000000000000000000000000000000000003";
const APPROVED_DIFF_URL = `https://api.github.com/repos/TEA-Core/paperclip/compare/${BASE_SHA}...${APPROVED_HEAD}`;
const LIVE_DIFF_URL = `https://api.github.com/repos/TEA-Core/paperclip/compare/${BASE_SHA}...${NEW_HEAD}`;
const COMMENT_LIST_URL = "https://api.github.com/repos/TEA-Core/paperclip/issues/42/comments?per_page=100&direction=desc";
const COMMENT_POST_URL = "https://api.github.com/repos/TEA-Core/paperclip/issues/42/comments";
// SUP-17274: the arming mutation's endpoint and the response shape that arms —
// a 200 body without an `errors` array is a success (not already-queued).
const GRAPHQL_URL = "https://api.github.com/graphql";
const GRAPHQL_ARM_OK_BODY = { data: { enablePullRequestAutoMerge: { clientMutationId: "rearm-ok" } } };
// SUP-16122 D-B: the sha-existence proof reads check-SUITES (which carry
// `head_branch` + a server `created_at`), NOT check-runs (whose LIST response
// carries neither). The check-runs URL below is kept only to assert the code no
// longer reads it.
const CHECK_SUITES_URL = `https://api.github.com/repos/TEA-Core/paperclip/commits/${NEW_HEAD}/check-suites?per_page=100`;
const CHECK_RUNS_URL = `https://api.github.com/repos/TEA-Core/paperclip/commits/${NEW_HEAD}/check-runs?per_page=100`;
const CLOSED_43_BODY = { state: "closed", merged: false, head: { ref: "dup-branch", sha: "closed430000000000000000000000000000000000" }, base: { ref: "main", sha: BASE_SHA } };
const MERGED_44_BODY = { state: "closed", merged: true, head: { ref: "dup-branch-44", sha: "merged440000000000000000000000000000000000" }, base: { ref: "main", sha: BASE_SHA } };
const OPEN_43_BODY = { state: "open", merged: false, head: { ref: "dup-branch", sha: "open43000000000000000000000000000000000000" }, base: { ref: "main", sha: BASE_SHA } };

const OPEN_PR_BODY = {
  state: "open",
  merged: false,
  head: { ref: "SUP-42-branch", sha: NEW_HEAD },
  base: { ref: "main", sha: BASE_SHA },
};

// SUP-14747 D-E backfill fixtures. The card's approval decision is seeded at
// APPROVED_AT (2026-08-20T00:00:00Z); all head-mutating events below sit before
// it, so "last head-mutating event at/before the approval" is the one listed.
const TIMELINE_URL = `https://api.github.com/repos/TEA-Core/paperclip/issues/42/timeline?per_page=100&page=1`;
// Last head-mutating event at/before the approval is NEW_HEAD — equals the live
// head, so the backfill invariant holds and the anchor is recovered.
const TIMELINE_SAME_HEAD_BODY = [
  { event: "committed", sha: NEW_HEAD, committer: { date: "2026-08-19T09:00:00Z" }, author: { date: "2026-08-19T09:00:00Z" } },
  { event: "labeled", created_at: "2026-08-19T09:30:00Z" },
  { event: "head_ref_force_pushed", commit_id: NEW_HEAD, created_at: "2026-08-19T10:00:00Z" },
];
// Last verified (server-timed) head at/before the approval is APPROVED_HEAD,
// which differs from the live head (NEW_HEAD): the head moved after approval.
// Uses a force-push so the "moved" path is exercised from a server timestamp.
const TIMELINE_MOVED_HEAD_BODY = [
  { event: "head_ref_force_pushed", commit_id: APPROVED_HEAD, created_at: "2026-08-19T09:00:00Z" },
  { event: "labeled", created_at: "2026-08-19T09:30:00Z" },
];
// Only committed (client-timed) head events, no force-push: the head-at-approval
// cannot be verified to a server timestamp, so the backfill must refuse.
const TIMELINE_COMMITTED_ONLY_BODY = [
  { event: "committed", sha: NEW_HEAD, committer: { date: "2026-08-19T09:00:00Z" }, author: { date: "2026-08-19T09:00:00Z" } },
  { event: "labeled", created_at: "2026-08-19T09:30:00Z" },
];
// A committed event whose client-set committer.date sits before the approval,
// followed by a force-push of the SAME sha whose server created_at sits AFTER
// the approval. The client date must not place the head at/before the approval;
// the only server-timed push is post-approval, so no verified head exists.
const TIMELINE_POST_APPROVAL_PUSH_BODY = [
  { event: "committed", sha: NEW_HEAD, committer: { date: "2026-08-19T09:00:00Z" }, author: { date: "2026-08-19T09:00:00Z" } },
  { event: "head_ref_force_pushed", commit_id: NEW_HEAD, created_at: "2026-08-20T01:00:00Z" },
];
// No head-mutating event at/before the approval — the head is unverifiable.
const TIMELINE_NO_HEAD_EVENT_BODY = [
  { event: "labeled", created_at: "2026-08-19T09:00:00Z" },
  { event: "review_dismissed", created_at: "2026-08-19T09:30:00Z" },
];
// Re-approval scenario: at the first approval time (APPROVED_AT) the newest
// server-timed force-push is APPROVED_HEAD (≠ the live head NEW_HEAD), so the
// backfill refuses head-moved-since-approval. The head is later force-pushed to
// NEW_HEAD; a re-approval at a LATER time (2026-08-21) makes the head-at-approval
// time equal the live head, so the backfill now succeeds. Drives the
// approval-time keying of the refusal cache
// (backfill-refusal-not-keyed-on-approval-time).
const TIMELINE_REAPPROVAL_BODY = [
  { event: "head_ref_force_pushed", commit_id: APPROVED_HEAD, created_at: "2026-08-19T09:00:00Z" },
  { event: "head_ref_force_pushed", commit_id: NEW_HEAD, created_at: "2026-08-21T00:00:00Z" },
];
// A head_ref_force_pushed event whose commit_id is null: structurally malformed
// but STABLE — the same bytes are read on every tick. Unlike a transient HTTP /
// network failure (which must be retried next tick), this is a DETERMINISTIC
// refusal that must be cached as a named refusal, and it must not be reported as
// a transient timeline-read-failed (backfill-unparseable-event-misclassified-
// transient).
const TIMELINE_UNPARSEABLE_FORCE_PUSH_BODY = [
  { event: "labeled", created_at: "2026-08-19T09:00:00Z" },
  { event: "head_ref_force_pushed", commit_id: null, created_at: "2026-08-19T10:00:00Z" },
];

// SUP-16080: PR #448's exact event shape. The branch force-pushes (the only
// server-timed head event) at 07:51:55Z and then receives ordinary pushes —
// client-timed `committed` events — before the 10:28:39.433Z approval. The
// newest at/before-approval force-push pins headAtApproval to STALE_ANCHOR_SHA,
// but the ordinary pushes moved the live head (NEW_HEAD) past it BEFORE the
// approval. Without the stale-anchor fall-through this is a false
// `backfill:head-moved-since-approval`; with it, the live head is certified via
// the server-timed sha-existence proof.
const STALE_ANCHOR_SHA = "047c10c2";
const EARLIEST_COMMIT_SHA = "22fd3630";
const INTERMEDIATE_COMMIT_SHA = "53028971";
// PR #448's actual approval decision time.
const PR448_APPROVAL_AT = "2026-09-13T10:28:39.433Z";
const TIMELINE_STALE_ANCHOR_BODY = [
  { event: "committed", sha: EARLIEST_COMMIT_SHA, committer: { date: "2026-09-13T07:00:00Z" }, author: { date: "2026-09-13T07:00:00Z" } },
  { event: "committed", sha: STALE_ANCHOR_SHA, committer: { date: "2026-09-13T07:30:00Z" }, author: { date: "2026-09-13T07:30:00Z" } },
  { event: "head_ref_force_pushed", commit_id: STALE_ANCHOR_SHA, created_at: "2026-09-13T07:51:55Z" },
  { event: "committed", sha: INTERMEDIATE_COMMIT_SHA, committer: { date: "2026-09-13T09:00:00Z" }, author: { date: "2026-09-13T09:00:00Z" } },
  { event: "committed", sha: NEW_HEAD, committer: { date: "2026-09-13T09:59:39Z" }, author: { date: "2026-09-13T09:59:39Z" } },
];
// Same stale-anchor shape, but a post-approval force-push follows: the
// push-A/push-B/force-push-back-to-A hole. A committed after the anchor proves
// the anchor is stale, yet the post-approval force-push makes the head-at-approval
// ambiguous, so the fall-through must still refuse head-unverifiable.
const TIMELINE_STALE_ANCHOR_POST_APPROVAL_BODY = [
  { event: "head_ref_force_pushed", commit_id: STALE_ANCHOR_SHA, created_at: "2026-09-13T07:51:55Z" },
  { event: "committed", sha: NEW_HEAD, committer: { date: "2026-09-13T09:00:00Z" }, author: { date: "2026-09-13T09:00:00Z" } },
  { event: "head_ref_force_pushed", commit_id: MOVED_HEAD, created_at: "2026-09-13T12:00:00Z" },
];
// SUP-16080 round-1 (post-approval-force-push-return-to-anchor): a force-push at
// PR #448's approval time pins headAtApproval to the anchor, then — with NO
// intervening committed event (so committedAfterAnchor stays false and the anchor
// is NOT stale) — a SECOND force-push of the SAME sha after the approval. The
// ordinary headAtApproval === currentHeadSha comparison would then certify the
// anchor even though branch history was rewritten AFTER the approval. Both
// force-pushes carry the live head (NEW_HEAD, the PR head ref) so the anchor
// equals the live head.
const TIMELINE_POST_APPROVAL_FORCE_PUSH_BACK_TO_ANCHOR_BODY = [
  { event: "head_ref_force_pushed", commit_id: NEW_HEAD, created_at: "2026-09-13T07:51:55Z" },
  { event: "head_ref_force_pushed", commit_id: NEW_HEAD, created_at: "2026-09-13T12:00:00Z" },
];

// SUP-16122: PR #448's real head sha and approval-decision time (the exact
// `approvedAtMs` in SUP-16041's persisted pre-fix refusal), plus the measured
// PR shape: force-push anchor at 07:51:55Z, two later pre-approval `committed`
// events, no post-approval force-push. Replays the strand end to end.
const PR448_HEAD_SHA = "64bf4c62f3485a1a43a1793129f8989d4560f911";
const PR448_APPROVAL_MS = 1_789_295_319_433;
const PR448_COMBINED_STATUS_URL = `https://api.github.com/repos/TEA-Core/paperclip/commits/${PR448_HEAD_SHA}/status`;
const PR448_POST_STATUS_URL = `https://api.github.com/repos/TEA-Core/paperclip/statuses/${PR448_HEAD_SHA}`;
const PR448_CHECK_SUITES_URL = `https://api.github.com/repos/TEA-Core/paperclip/commits/${PR448_HEAD_SHA}/check-suites?per_page=100`;
const PR448_PR_BODY = {
  state: "open",
  merged: false,
  head: { ref: "some-branch-name", sha: PR448_HEAD_SHA },
  base: { ref: "main", sha: BASE_SHA },
};
const TIMELINE_PR448_STALE_ANCHOR_BODY = [
  { event: "committed", sha: EARLIEST_COMMIT_SHA, committer: { date: "2026-09-13T07:00:00Z" }, author: { date: "2026-09-13T07:00:00Z" } },
  { event: "committed", sha: STALE_ANCHOR_SHA, committer: { date: "2026-09-13T07:30:00Z" }, author: { date: "2026-09-13T07:30:00Z" } },
  { event: "head_ref_force_pushed", commit_id: STALE_ANCHOR_SHA, created_at: "2026-09-13T07:51:55Z" },
  { event: "committed", sha: INTERMEDIATE_COMMIT_SHA, committer: { date: "2026-09-13T09:00:00Z" }, author: { date: "2026-09-13T09:00:00Z" } },
  { event: "committed", sha: PR448_HEAD_SHA, committer: { date: "2026-09-13T09:59:39Z" }, author: { date: "2026-09-13T09:59:39Z" } },
];

// SUP-15017: a certified `no-pr` branch anchor + the commit-detail reads the
// content-identity proof makes. The certified anchor is the branch head sha
// read at approval time (pre-DB approval); the live head is the post-approval
// PR's head. Both commit-detail reads return the changed-file set each commit
// introduces over its own parent; the proof compares them for byte-identical
// equality (same filenames, same resulting blob shas).
const NO_PR_ANCHOR_SHA = "anc00000000000000000000000000000000000000001";
const ANCHOR_COMMIT_URL = `https://api.github.com/repos/TEA-Core/paperclip/commits/${NO_PR_ANCHOR_SHA}`;
const LIVE_COMMIT_URL = `https://api.github.com/repos/TEA-Core/paperclip/commits/${NEW_HEAD}`;
// The three changed files from the live SUP-14991 incident — the certified
// anchor's changed-file set.
const CONTENT_MATCH_FILES = [
  { filename: "server/src/services/done-close-landing-backstop.test.ts", status: "modified", sha: "blob11111111111111111111111111111111111111" },
  { filename: "server/src/services/done-close-landing-backstop.ts", status: "modified", sha: "blob22222222222222222222222222222222222222" },
  { filename: "server/src/services/merge-arming.ts", status: "modified", sha: "blob33333333333333333333333333333333333333" },
];
// Same two files, one differing resulting blob sha: the live head's content is
// NOT byte-identical to the certified anchor.
const CONTENT_MISMATCH_FILES = [
  { filename: "server/src/services/done-close-landing-backstop.test.ts", status: "modified", sha: "blob11111111111111111111111111111111111111" },
  { filename: "server/src/services/done-close-landing-backstop.ts", status: "modified", sha: "blob99999999999999999999999999999999999999" },
  { filename: "server/src/services/merge-arming.ts", status: "modified", sha: "blob33333333333333333333333333333333333333" },
];
// The live head adds a fourth file the certified anchor does not have.
const CONTENT_ADDED_FILE_FILES = [
  ...CONTENT_MATCH_FILES,
  { filename: "server/src/services/brand-new-file.ts", status: "added", sha: "blob44444444444444444444444444444444444444" },
];
// A GitHub commit-detail payload with a single parent and the given changed
// files (the proof requires exactly one parent on each side).
function commitDetail(files: Array<Record<string, unknown>>) {
  return {
    sha: "commit000000000000000000000000000000000000000",
    node_id: "commit_node",
    commit: { message: "test commit" },
    parents: [{ sha: "parent00000000000000000000000000000000000000000" }],
    files,
  };
}

function zeroSummary(): ApprovalStatusReconcilerTickSummary {
  return {
    scanned: 0,
    republished: 0,
    skipped: {},
    skippedDetails: [],
    failed: 0,
    failedDetails: [],
    capped: 0,
    nextScanKey: null,
    voidWarnings: 0,
    voidWarningDetails: [],
    backfilled: 0,
    backfilledDetails: [],
    stranded: 0,
    strandedNew: 0,
    strandedDetails: [],
    rearmed: 0,
    rearmDetails: [],
  };
}

function installRoutes(
  routes: Array<{ url: string | RegExp; body?: unknown; ok?: boolean; status?: number }>,
) {
  mockGhFetch.mockImplementation(async (url: string) => {
    for (const route of routes) {
      const matched = typeof route.url === "string" ? url === route.url : route.url.test(url);
      if (matched) {
        return {
          ok: route.ok ?? true,
          status: route.status ?? 200,
          json: async () => route.body ?? {},
        } as unknown as Response;
      }
    }
    throw new Error(`unmocked ghFetch URL: ${url}`);
  });
}

function postStatusCalls() {
  return mockGhFetch.mock.calls.filter((call) => {
    const url = String(call[0]);
    const init = call[1] as RequestInit | undefined;
    // The arm gate (paperclip/arm-gate) is a separate context the arming actuator writes around every enable: these cells count approvals.
    return url.includes("/statuses") && init?.method === "POST" && !String(init.body ?? "").includes('"paperclip/arm-gate"');
  });
}

function postStatusBodies(): Array<Record<string, unknown>> {
  return postStatusCalls().map((call) => JSON.parse(String((call[1] as RequestInit).body)));
}

function postCommentCalls() {
  return mockGhFetch.mock.calls.filter((call) => {
    const url = String(call[0]);
    const init = call[1] as RequestInit | undefined;
    return url === COMMENT_POST_URL && init?.method === "POST";
  });
}

function postCommentBodies(): string[] {
  return postCommentCalls().map(
    (call) => JSON.parse(String((call[1] as RequestInit).body)).body as string,
  );
}

describeEmbeddedPostgres("approval-status-reconciler", () => {
  let db: Db;
  let companyId: string;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const promptDelays = disarmTiming.promptDelaysMs;

  function approvedState(overrides: Record<string, unknown> = {}) {
    return {
      status: "completed",
      completedStageIds: [APPROVAL_STAGE_ID],
      lastDecisionOutcome: "approved",
      currentStageId: null,
      currentParticipant: null,
      returnAssignee: null,
      // Default: the approval was published on NEW_HEAD, which is also the
      // live PR head — so Guard A takes the same-SHA fast path and performs no
      // compare call in the happy-path tests. Tests that need a moved head or
      // the unrecoverable case override this.
      approvalStatus: { publishedHeadSha: NEW_HEAD, publishedAt: APPROVED_AT },
      ...overrides,
    };
  }

  /**
   * SUP-15017: an approved card that resolved to `no-pr` at approval time — no
   * publishedHeadSha, no approvedHeadSha, and a certified `no-pr` branch anchor
   * on pendingCandidates (source: "no-pr-branch", no PR `number`). The anchor's
   * `headSha` is null when the branch ref could not be read at approval time.
   * Because the entry has no integer `number`, `readPendingCandidates` drops it
   * and the reconciler enters the SUP-14747 backfill path, where the
   * content-identity proof is applied.
   */
  function noPrCardState(headSha: string | null) {
    return {
      status: "completed",
      completedStageIds: [APPROVAL_STAGE_ID],
      lastDecisionOutcome: "approved",
      currentStageId: null,
      currentParticipant: null,
      returnAssignee: null,
      approvalStatus: {
        approvedHeadSha: null,
        publishedHeadSha: null,
        pendingCandidates: [
          {
            owner: "TEA-Core",
            repo: "paperclip",
            branch: "some-branch-name",
            headSha,
            certifiedAt: APPROVED_AT,
            source: "no-pr-branch",
          },
        ],
      },
    };
  }

  const EXECUTION_POLICY = {
    mode: "normal",
    commentRequired: true,
    stages: [{ id: APPROVAL_STAGE_ID, type: "approval", approvalsNeeded: 1 }],
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-approval-status-reconciler-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    // Exercise the tick explicitly; do not leak prompt retries past fixture cleanup.
    disarmTiming.promptDelaysMs = [];
    vi.resetAllMocks();

    mockGetByName.mockResolvedValue({ id: "secret-1", name: "GITHUB_TOKEN" });
    mockResolveSecretValue.mockResolvedValue(GITHUB_TOKEN);
    mockGhFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) } as unknown as Response);
    mockResolveControlPlaneToken.mockResolvedValue({ token: "ghs_control_plane_app_token", scope: "app_installation", secretName: "GITHUB_APP_PRIVATE_KEY" });

    // SUP-15211: the reconciler's approvalStatus writes now emit an activity_log
    // row; clear it first so the company delete isn't blocked by the FK.
    await db.delete(activityLog);
    await db.delete(issueDeliveryReceiptLinks);
    await db.delete(issueDeliveryReceipts);
    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issueExecutionDecisions);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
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
    await db.insert(agents).values({ id: AGENT_CREATOR, companyId, name: "Creator" });

    // SUP-16032 default: route the reconciler's refusal comment through the REAL
    // issueService so the record is written exactly as the decision-time path
    // writes it. `vi.resetAllMocks` above clears implementations, so this is set
    // fresh each test; the fail-closed test overrides it with a rejection.
    mockAddComment.mockImplementation(
      (issueId: string, body: string, actor: object, options: object) => {
        const real = realIssueServiceRef.issueService as (d: Db) => {
          addComment: (i: string, b: string, a: object, o: object) => Promise<unknown>;
        };
        return real(db).addComment(issueId, body, actor, options);
      },
    );
  });

  afterEach(async () => {
    disarmTiming.promptDelaysMs = promptDelays;
    // SUP-15211: clear audit rows first (they FK-reference the company).
    await db.delete(activityLog);
    await db.delete(issueDeliveryReceiptLinks);
    await db.delete(issueDeliveryReceipts);
    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issueExecutionDecisions);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  async function insertAgent(id: string, name: string) {
    await db.insert(agents).values({ id, companyId, name });
  }

  async function insertIssue(
    overrides: {
      identifier?: string;
      status?: string;
      executionState?: Record<string, unknown>;
      executionPolicy?: Record<string, unknown>;
      createdByAgentId?: string | null;
      createdByUserId?: string | null;
      assigneeAgentId?: string | null;
      assigneeUserId?: string | null;
    } = {},
  ) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Test Issue",
      status: overrides.status ?? "in_review",
      identifier: overrides.identifier ?? "SUP-42",
      executionPolicy: overrides.executionPolicy ?? EXECUTION_POLICY,
      executionState: overrides.executionState ?? approvedState(),
      createdByAgentId: "createdByAgentId" in overrides ? overrides.createdByAgentId! : AGENT_CREATOR,
      createdByUserId: overrides.createdByUserId ?? null,
      assigneeAgentId: overrides.assigneeAgentId ?? null,
      assigneeUserId: overrides.assigneeUserId ?? null,
    });
    return issueId;
  }

  async function insertDecision(
    issueId: string,
    overrides: {
      stageId?: string;
      actorAgentId?: string | null;
      actorUserId?: string | null;
      outcome?: string;
      createdAt?: Date;
    } = {},
  ) {
    await db.insert(issueExecutionDecisions).values({
      companyId,
      issueId,
      stageId: overrides.stageId ?? APPROVAL_STAGE_ID,
      stageType: "approval",
      actorAgentId: overrides.actorAgentId ?? null,
      actorUserId: overrides.actorUserId ?? USER_REVIEWER,
      outcome: overrides.outcome ?? "approved",
      body: "Approved",
      createdAt: overrides.createdAt ?? new Date("2026-08-20T00:00:00Z"),
    });
  }

  async function insertMention(
    issueId: string,
    overrides: { state?: string | null; draft?: boolean; number?: number } = {},
  ) {
    const number = overrides.number ?? 42;
    const data: Record<string, unknown> = {
      state: overrides.state ?? "open",
      draft: overrides.draft ?? false,
      node_id: "PR_node_id_12345",
      head: { ref: "some-branch-name" },
      title: `Fix thing (SUP-${number})`,
    };
    const [externalObj] = await db
      .insert(externalObjects)
      .values({
        companyId,
        providerKey: "github",
        objectType: "pull_request",
        externalId: `TEA-Core/paperclip#pull/${number}`,
        data,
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
    return externalObj;
  }

  async function certifyIssue(issueId: string, headSha = NEW_HEAD, number = 42) {
    const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
    const state = row!.executionState as Record<string, unknown>;
    await db.update(issues).set({
      executionState: {
        ...state,
        lastDecisionId: "decision-42",
        approvalStatus: {
          ...(state.approvalStatus as Record<string, unknown>),
          finalDelivery: {
            owner: "TEA-Core", repo: "paperclip", number, headSha,
            displayName: `TEA-Core/paperclip#${number}`, decisionId: "decision-42",
          },
        },
      },
    }).where(eq(issues.id, issueId));
  }

  // The publisher's record that it confirmed exactly this release status (approvalStatus.releaseConfirmation).
  async function confirmRelease(issueId: string, statusId = "7001", headSha = NEW_HEAD, number = 42) {
    const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
    const state = row!.executionState as Record<string, unknown>;
    await db.update(issues).set({
      executionState: {
        ...state,
        approvalStatus: {
          ...(state.approvalStatus as Record<string, unknown>),
          releaseConfirmation: { owner: "TEA-Core", repo: "paperclip", number, headSha, statusId },
        },
      },
    }).where(eq(issues.id, issueId));
  }

  /**
   * SUP-14715 D-B: give the card a resolvable delivery identity (its execution
   * workspace's branch + repo) so the ADR-091 D1 delivery-identity gate that a
   * first publish now enforces can pass or fail on the card's own branch. The
   * seeded branch/repo match the cached mention's head ref and TEA-Core/paperclip
   * so the linked PR is "delivered by the card".
   */
  async function seedAuthorizedDeliveryReceipt(
    issueId: string,
    headSha: string,
    branchName: string,
    pullRequestNumber = 42,
    owner = "TEA-Core",
  ) {
    const receiptOwner = owner.toLowerCase();
    const receiptOwners = [...new Set([owner, receiptOwner])];
    for (const [index, receiptOwnerVariant] of receiptOwners.entries()) {
      const [externalObject] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "github",
          objectType: "pull_request",
          externalId: `${receiptOwnerVariant}/paperclip#pull/${pullRequestNumber}`,
          data: {
            state: "open",
            draft: false,
            node_id: `fixture-pr-${pullRequestNumber}-${index}`,
            head: { ref: branchName, sha: headSha },
            title: `Fix thing (SUP-${pullRequestNumber})`,
          },
        })
        .onConflictDoUpdate({
          target: [
            externalObjects.companyId,
            externalObjects.providerKey,
            externalObjects.objectType,
            externalObjects.externalId,
          ],
          set: {
            data: {
              state: "open",
              draft: false,
              node_id: `fixture-pr-${pullRequestNumber}-${index}`,
              head: { ref: branchName, sha: headSha },
              title: `Fix thing (SUP-${pullRequestNumber})`,
            },
          },
        })
        .returning({ id: externalObjects.id });
      if (index === 0) {
        await db.insert(externalObjectMentions).values({
          companyId,
          sourceIssueId: issueId,
          sourceKind: "comment",
          objectId: externalObject!.id,
          objectType: "pull_request",
          providerKey: "github",
        });
      }
      const receiptId = randomUUID();
      await db.insert(issueDeliveryReceipts).values({
        id: receiptId,
        companyId,
        sourceIssueId: issueId,
        provider: "github",
        owner: receiptOwnerVariant,
        repo: "paperclip",
        pullRequestNumber,
        headSha,
        branchName,
        sourceDeliveryRecord: { fixture: true },
        recoveryReason: "authorized test publication",
        authorizedByActorType: "user",
        authorizedByActorId: USER_REVIEWER,
        idempotencyKey: `fixture-${issueId}-${headSha}-${index}`,
        state: "ready",
      });
      await db.insert(issueDeliveryReceiptLinks).values({
        companyId,
        receiptId,
        sourceIssueId: issueId,
        externalObjectId: externalObject!.id,
        provider: "github",
        owner: receiptOwnerVariant,
        repo: "paperclip",
        pullRequestNumber,
        headSha,
      });
    }
  }

  async function seedDeliveryIdentity(issueId: string, branch: string, repoUrl: string) {
    const [projectRow] = await db
      .insert(projects)
      .values({ id: randomUUID(), companyId, name: "TEA-Core/paperclip", status: "in_progress" })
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

  describe("runApprovalStatusReconcilerTick", () => {
    it.each([
      ["failed", false, false],
      ["failed", true, false],
      ["published", false, false],
      ["published", true, false],
      ["published", false, true],
      ["published", true, true],
    ] as const)("refuses retargeted PR recovery after %s first publish (receipt=%s, already stamped=%s)", async (outcome, receipt, alreadyStamped) => {
      const issueId = await insertIssue({
        executionState: approvedState({
          lastDecisionId: "decision-42",
          approvalStatus: {
            ...(outcome === "failed"
              ? { approvedHeadSha: APPROVED_HEAD, publishFailure: { reason: "status:failed:scope_missing" } }
              : { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT }),
            finalDelivery: {
              owner: "TEA-Core", repo: "paperclip", number: 42, headSha: APPROVED_HEAD,
              displayName: "TEA-Core/paperclip#42", decisionId: "decision-42",
            },
          },
        }),
      });
      await insertDecision(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      if (receipt) {
        await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name", 99);
      } else {
        await insertMention(issueId, { number: 99 });
      }
      const movedPrUrl = "https://api.github.com/repos/TEA-Core/paperclip/pulls/99";
      installRoutes([
        { url: movedPrUrl, body: { ...OPEN_PR_BODY, head: { ref: "some-branch-name", sha: NEW_HEAD } } },
        { url: COMBINED_STATUS_URL, body: alreadyStamped
          ? { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] }
          : { state: "pending", statuses: [] } },
        { url: APPROVED_DIFF_URL, body: { files: [{ filename: "a.ts", sha: "identical-blob", status: "modified" }] } },
        { url: LIVE_DIFF_URL, body: { files: [{ filename: "a.ts", sha: "identical-blob", status: "modified" }] } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.scanned).toBe(1);
      expect(summary.republished).toBe(0);
      expect(summary.rearmed).toBe(0);
      expect(summary.skippedDetails.some((detail) => detail.includes("delivery_moved"))).toBe(true);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL)).toHaveLength(0);
    });

    it.each([
      ["absent", false],
      ["absent", true],
      ["mismatched", false],
      ["mismatched", true],
    ] as const)("requires a receipt for %s decision binding before a healed stamp (receipt=%s)", async (binding, receipt) => {
      const issueId = await insertIssue({
        executionState: approvedState({
          lastDecisionId: "decision-new",
          approvalStatus: {
            publishedHeadSha: NEW_HEAD, publishedAt: APPROVED_AT,
            ...(binding === "mismatched" ? { finalDelivery: {
              owner: "TEA-Core", repo: "paperclip", number: 42, headSha: NEW_HEAD,
              displayName: "TEA-Core/paperclip#42", decisionId: "decision-old",
            } } : {}),
          },
        }),
      });
      await insertDecision(issueId);
      if (receipt) await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");
      else await insertMention(issueId);
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12345 } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.republished).toBe(receipt ? 1 : 0);
      expect(summary.rearmed).toBe(receipt ? 1 : 0);
      expect(postStatusCalls()).toHaveLength(receipt ? 1 : 0);
      if (!receipt) expect(summary.skippedDetails.some((detail) => detail.includes("delivery-receipt-missing"))).toBe(true);
    });

    it("an operator undo still disarms a reconciler arm whose record is spelled in lower case", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          lastDecisionId: "decision-42",
          approvalStatus: {
            approvedHeadSha: NEW_HEAD,
            approvedAt: APPROVED_AT,
            finalDelivery: {
              owner: "TEA-Core", repo: "paperclip", number: 42, headSha: NEW_HEAD,
              displayName: "TEA-Core/paperclip#42", decisionId: "decision-42",
            },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      // The enable answers 502: it may have applied, so the arm record stays.
      installRoutes([
        { url: PR_URL, body: { ...OPEN_PR_BODY, head: { ref: "some-branch-name", sha: NEW_HEAD } } },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12345 } },
        { url: GRAPHQL_URL, body: { errors: [{ message: "boom" }] }, status: 502 },
      ]);
      await runApprovalStatusReconcilerTick(db);
      const [armed] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
      const armedApproval = (armed?.executionState as Record<string, unknown>)?.approvalStatus as Record<string, unknown>;
      const armedRecord = armedApproval?.autoMergeDisarm as Record<string, unknown> | undefined;
      expect(armedRecord).toBeTruthy();
      // In production the detector-spelled record is what the arm leaves:
      // the same record with the owner in lower case.
      await recordPendingAutoMergeDisarm(db, companyId, issueId, {
        ...(armedRecord as Record<string, unknown>),
        owner: "tea-core",
      } as never);
      installRoutes([
        { url: PR_URL, body: { ...OPEN_PR_BODY, node_id: "PR_node_id_12345", head: { ref: "some-branch-name", sha: NEW_HEAD } } },
        { url: GRAPHQL_URL, body: { data: { disablePullRequestAutoMerge: { clientMutationId: "d" }, dequeuePullRequest: { clientMutationId: "q" } } } },
      ]);
      const outcome = await undoMergeArm(db, companyId, issueId);
      expect(outcome.kind).toBe("disarmed");
    });

    it("publishes and re-arms the decision-bound PR when the certified head is unchanged", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          lastDecisionId: "decision-42",
          approvalStatus: {
            approvedHeadSha: NEW_HEAD,
            approvedAt: APPROVED_AT,
            finalDelivery: {
              owner: "TEA-Core", repo: "paperclip", number: 42, headSha: NEW_HEAD,
              displayName: "TEA-Core/paperclip#42", decisionId: "decision-42",
            },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      installRoutes([
        { url: PR_URL, body: { ...OPEN_PR_BODY, head: { ref: "some-branch-name", sha: NEW_HEAD } } },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12345 } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.republished).toBe(1);
      expect(summary.rearmed).toBe(1);
      expect(postStatusCalls()).toHaveLength(1);
      expect(postStatusCalls()[0]![0]).toBe(POST_STATUS_URL);
    });

    it("does not re-arm when an operator undo is recorded on the card", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          lastDecisionId: "decision-42",
          approvalStatus: {
            approvedHeadSha: NEW_HEAD,
            approvedAt: APPROVED_AT,
            mergeArmDisarmedAt: "2026-12-24T00:00:00.000Z",
            finalDelivery: {
              owner: "TEA-Core", repo: "paperclip", number: 42, headSha: NEW_HEAD,
              displayName: "TEA-Core/paperclip#42", decisionId: "decision-42",
            },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      installRoutes([
        { url: PR_URL, body: { ...OPEN_PR_BODY, head: { ref: "some-branch-name", sha: NEW_HEAD } } },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12345 } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.rearmed).toBe(0);
      expect(mockGhFetch.mock.calls.map((call) => String(call[0]))).not.toContain(GRAPHQL_URL);
    });

    it.each([false, true])("accepts a same-PR new head only after Guard A (already stamped=%s)", async (alreadyStamped) => {
      const issueId = await insertIssue({
        executionState: approvedState({
          lastDecisionId: "decision-42",
          approvalStatus: {
            publishedHeadSha: APPROVED_HEAD,
            publishedAt: APPROVED_AT,
            finalDelivery: {
              owner: "TEA-Core", repo: "paperclip", number: 42, headSha: APPROVED_HEAD,
              displayName: "TEA-Core/paperclip#42", decisionId: "decision-42",
            },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      const sameBlob = { files: [{ filename: "a.ts", sha: "identical-blob", status: "modified" }] };
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: alreadyStamped
          ? { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] }
          : { state: "pending", statuses: [] } },
        { url: APPROVED_DIFF_URL, body: sameBlob },
        { url: LIVE_DIFF_URL, body: sameBlob },
        { url: POST_STATUS_URL, body: { id: 12345 } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.republished).toBe(alreadyStamped ? 0 : 1);
      expect(summary.rearmed).toBe(1);
      expect(postStatusCalls()).toHaveLength(alreadyStamped ? 0 : 1);
      expect(mockGhFetch.mock.calls.map((call) => String(call[0]))).toContain(APPROVED_DIFF_URL);
      expect(mockGhFetch.mock.calls.map((call) => String(call[0]))).toContain(LIVE_DIFF_URL);
    });

    it("republishes exactly once when the status is missing on the live head", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);
      await certifyIssue(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12345 } },
        // SUP-17274: the card records no successful decision-time arm, so the
        // tick re-attempts it after the republish heals the stamp.
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.scanned).toBe(1);
      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.capped).toBe(0);
      expect(Object.keys(summary.skipped)).toEqual([]);

      const calls = postStatusCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0]![0]).toBe(POST_STATUS_URL);
      expect(postStatusBodies()[0]).toMatchObject({
        state: "success",
        context: PAPERCLIP_APPROVED,
        description: "SUP-42 approved via Paperclip",
      });

      // Pre-publish reads are the live PR read and the head combined-status
      // read only — no head-history or compare probes. The delegated publish
      // re-reads the PR itself (live re-resolve, SUP-13313). The re-arm adds a
      // graphql POST only (excluded from the GET set below).
      const getUrls = mockGhFetch.mock.calls
        .filter((call) => (call[1] as RequestInit | undefined)?.method !== "POST")
        .map((call) => String(call[0]));
      const distinct = [...new Set(getUrls)];
      expect(distinct).toEqual([
        PR_URL,
        COMBINED_STATUS_URL,
        "https://api.github.com/repos/TEA-Core/paperclip/issues/42/comments?per_page=100&page=1",
      ]);
      expect(getUrls.slice(0, 2)).toEqual([PR_URL, COMBINED_STATUS_URL]);

      // The live head still matches publishedHeadSha — nothing is voided,
      // so no PR warning.
      expect(postCommentCalls()).toHaveLength(0);
      expect(summary.voidWarnings).toBe(0);

      // SUP-17274: the healed stamp's arm was re-attempted and armed.
      expect(summary.rearmed).toBe(1);
      expect(summary.rearmDetails[0]).toContain("SUP-42");
      expect(summary.rearmDetails[0]).toContain("armed:");
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect((approvalStatus.armOutcome as { kind: string }).kind).toBe("armed");
      expect(approvalStatus.armReattempt).toMatchObject({ headSha: NEW_HEAD, attempts: 1 });
      const comments = await db
        .select({ body: issueComments.body })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(comments.map((c) => c.body)).toEqual([
        expect.stringMatching(/^\[Merge-arming\] armed: Auto-merge enabled for TEA-Core\/paperclip#42/),
      ]);
    });

    // SUP-24085 F1-later: the current decision was admitted over a card with
    // no open PR and certified no head. A PR linked later, even with a ready
    // receipt, must not be stamped by the reconciler for that decision.
    it("skips an uncertified no-pr decision and never stamps its later-linked PR (SUP-24085 F1-later)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          lastDecisionId: "decision-42",
          approvalStatus: {
            publishedHeadSha: NEW_HEAD, publishedAt: APPROVED_AT,
            finalDeliveryUncertified: { decisionId: "decision-42", reason: "no-pr: no open linked PR resolvable at decision time" },
          },
        }),
      });
      await insertDecision(issueId);
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12345 } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["head_uncertified"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      const [receipt] = await db.select().from(issueDeliveryReceipts);
      expect(receipt?.state).toBe("ready");
    });

    // SUP-24556 W5: the reconciler tag guard must fire for an UN-anchored card
    // too — no publishedHeadSha/approvedHeadSha, only the tag. The first
    // publish would otherwise recover the anchor from the PR timeline and stamp
    // the later-linked head (the round-2 F1-later path). The committed
    // SUP-24085 test above seeds an anchored card, so narrowing the guard to
    // anchored cards passes it and reopens that path.
    it("skips an uncertified no-pr decision with no anchored head and never stamps its later-linked PR (SUP-24556 W5)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          lastDecisionId: "decision-42",
          approvalStatus: {
            finalDeliveryUncertified: { decisionId: "decision-42", reason: "no-pr: no open linked PR resolvable at decision time" },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      // The card's delivery identity matches the linked PR, so the first
      // publish's ADR-091 D1 delivery-identity gate passes and only the tag
      // guard stands between the tick and a stamp.
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_SAME_HEAD_BODY },
        { url: POST_STATUS_URL, body: { id: 12345 } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["head_uncertified"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      const [receipt] = await db.select().from(issueDeliveryReceipts);
      expect(receipt?.state).toBe("ready");
    });

    it("still republishes when the uncertified tag belongs to an earlier decision (SUP-24085)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          lastDecisionId: "decision-42",
          approvalStatus: {
            publishedHeadSha: NEW_HEAD, publishedAt: APPROVED_AT,
            finalDeliveryUncertified: { decisionId: "decision-old", reason: "no-pr: no open linked PR resolvable at decision time" },
          },
        }),
      });
      await insertDecision(issueId);
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12345 } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(1);
      expect(postStatusCalls()).toHaveLength(1);
    });

    it("SUP-15459: a mid-ladder approved card is skipped:non-terminal-ladder and never re-stamps paperclip/approved", async () => {
      // The exact SUP-15459 shape the bug allowed through: a two-stage ladder
      // whose LAST decision was approved (so the candidate selector admits it)
      // but whose completedStageIds is short of the policy's full stage set. The
      // terminality gate must refuse the delegated re-publish before any GitHub
      // read or write.
      const issueId = await insertIssue({
        executionState: approvedState({
          // Only the first of two stages is complete -> the ladder is NOT
          // terminally approved.
          completedStageIds: [APPROVAL_STAGE_ID],
        }),
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            { id: APPROVAL_STAGE_ID, type: "approval", approvalsNeeded: 1 },
            { id: REVIEW_STAGE_ID, type: "review", approvalsNeeded: 1 },
          ],
        },
      });
      // A decision row for the completed stage (guard-b stage-without-decision).
      await insertDecision(issueId);
      // A linked open PR mention so the candidate selector admits the card.
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.scanned).toBe(1);
      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["non-terminal-ladder"]).toBe(1);

      // The refusal happens before any GitHub I/O: no status POST was made.
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("scans and evaluates the head of a zero-mention approved card via live workspace discovery (AC1)", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await certifyIssue(issueId);
      // NO external-object mention at all — the SUP-14737 / PR 455 shape. The card
      // still carries an approval anchor (approvedState().approvalStatus.publishedHeadSha)
      // and a delivery identity, so the widened candidate SQL now surfaces it.
      await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        // The shared resolver's live open-PR list probe discovers PR 42 by its
        // delivery branch (SUP-42-branch contains the card's identifier).
        {
          url: OPEN_PRS_LIST_URL,
          body: [
            { number: 42, draft: false, head: { ref: "SUP-42-branch" }, title: "Unify PR resolution (SUP-42)", body: null },
          ],
        },
        // The reconciler then reads the discovered PR and its head combined status.
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12345 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.scanned).toBe(1);
      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(Object.keys(summary.skipped)).toEqual([]);

      const calls = postStatusCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0]![0]).toBe(POST_STATUS_URL);
      expect(postStatusBodies()[0]).toMatchObject({
        state: "success",
        context: PAPERCLIP_APPROVED,
        description: "SUP-42 approved via Paperclip",
      });
    });

    it("defers (not a permanent no-open-pr) when live workspace discovery fails terminally for a zero-mention card", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        // Live discovery 404s — terminal for this tick, but NOT the no-open-pr wedge.
        { url: OPEN_PRS_LIST_URL, ok: false, status: 404, body: { message: "Not Found" } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.scanned).toBe(1);
      expect(summary.republished).toBe(0);
      expect(summary.skipped["pr-undetermined"]).toBe(1);
      expect(summary.skipped["no-open-pr"]).toBeUndefined();
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("still refuses a newly-reachable zero-mention card under Guard A when the head moved (AC5)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      // Zero mentions + a delivery identity: the widened SQL + live discovery make
      // this card scannable, but Guard A must still refuse the moved head.
      await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        {
          url: OPEN_PRS_LIST_URL,
          body: [
            { number: 42, draft: false, head: { ref: "SUP-42-branch" }, title: "Unify PR resolution (SUP-42)", body: null },
          ],
        },
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 1,
            files: [{ filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000000000001", status: "modified" }],
          },
        },
        {
          url: LIVE_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 2,
            files: [{ filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000000000002", status: "modified" }],
          },
        },
        { url: COMMENT_LIST_URL, body: [] },
        { url: COMMENT_POST_URL, body: { id: 9001 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      // Scanned (the discovery widening works) but NOT published — Guard A holds.
      expect(summary.scanned).toBe(1);
      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("persists a terminal `none` verdict and stops re-selecting the zero-mention card (SUP-14926 AC1)", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

      // The live open-PR list resolves to zero matches, so workspace discovery
      // returns `none` — the deterministic terminal verdict.
      installRoutes([{ url: OPEN_PRS_LIST_URL, body: [] }]);

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.scanned).toBe(1);
      expect(summary.republished).toBe(0);
      expect(summary.skipped["no-open-pr"]).toBe(1);

      // The terminal verdict is persisted with the anchor head and a timestamp.
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      const wd = approvalStatus.workspaceDiscovery as Record<string, unknown>;
      expect(wd.verdict).toBe("none");
      expect(wd.headSha).toBe(NEW_HEAD);
      expect(typeof wd.at).toBe("string");

      // The following tick no longer selects the card (AC1).
      const summary2 = await runApprovalStatusReconcilerTick(db);
      expect(summary2.scanned).toBe(0);
      expect(summary2.skipped["no-open-pr"]).toBeUndefined();
    });

    it("re-selects a zero-mention card whose updated_at advances past the persisted verdict (SUP-14926 AC2)", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

      installRoutes([{ url: OPEN_PRS_LIST_URL, body: [] }]);
      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.scanned).toBe(1);
      expect(summary.skipped["no-open-pr"]).toBe(1);

      const summary2 = await runApprovalStatusReconcilerTick(db);
      expect(summary2.scanned).toBe(0);

      // A new PR / activity arrives after the verdict was recorded, moving the
      // card's updated_at past the recorded `at` and re-admitting it.
      await db
        .update(issues)
        .set({ updatedAt: new Date(Date.now() + 60_000) })
        .where(eq(issues.id, issueId));

      const summary3 = await runApprovalStatusReconcilerTick(db);
      expect(summary3.scanned).toBe(1);
      expect(summary3.skipped["no-open-pr"]).toBe(1);
    });

    describe("executionState.approvalStatus merge (SUP-15211)", () => {
      async function readIssueState(issueId: string) {
        const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
        return row!.executionState as Record<string, unknown>;
      }

      function staleRow(issueId: string, executionState: Record<string, unknown>): CandidateRow {
        return {
          id: issueId,
          companyId,
          identifier: "SUP-42",
          createdByAgentId: AGENT_CREATOR,
          createdByUserId: null,
          assigneeAgentId: null,
          assigneeUserId: null,
          executionState,
          executionPolicy: EXECUTION_POLICY,
        };
      }

      // The lost-update race in one line: the candidate was loaded with a stale
      // snapshot, then a concurrent writer advanced a sibling key (`ladder` here).
      async function advanceLadderConcurrently(issueId: string) {
        await db
          .update(issues)
          .set({
            executionState: sql`jsonb_set(${issues.executionState}, '{currentStageIndex}', '2'::jsonb)`,
          })
          .where(eq(issues.id, issueId));
      }

      async function lastAuditFor(issueId: string) {
        const [audit] = await db
          .select()
          .from(activityLog)
          .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.updated")));
        return audit ?? null;
      }

      it("preserves a concurrent sibling-key advance when the tick persists the `none` verdict", async () => {
        const issueId = await insertIssue();
        await insertDecision(issueId);
        await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

        // The candidate batch load captured the column before the ladder advanced.
        // While the reconciler reads the live open-PR list, a concurrent writer
        // commits currentStageIndex -> 2; the old whole-column write reverted it.
        mockGhFetch.mockImplementation(async (url: string) => {
          if (url === OPEN_PRS_LIST_URL) {
            await advanceLadderConcurrently(issueId);
            return { ok: true, status: 200, json: async () => [] } as unknown as Response;
          }
          throw new Error(`unmocked ghFetch URL: ${url}`);
        });

        const summary = await runApprovalStatusReconcilerTick(db);
        expect(summary.scanned).toBe(1);
        expect(summary.skipped["no-open-pr"]).toBe(1);

        const state = await readIssueState(issueId);
        expect(state.currentStageIndex).toBe(2);
        const approvalStatus = state.approvalStatus as Record<string, unknown>;
        expect(approvalStatus.workspaceDiscovery).toEqual(
          expect.objectContaining({ verdict: "none", headSha: NEW_HEAD }),
        );

        const audit = await lastAuditFor(issueId);
        expect(audit).toBeTruthy();
        expect(audit!.details).toEqual(
          expect.objectContaining({
            identifier: "SUP-42",
            source: "approval-status-reconciler.persist_workspace_discovery_verdict",
            changedSubtree: "executionState.approvalStatus",
          }),
        );
      });

      it("mergeApprovalStatus merges into the live subtree and emits an audit event", async () => {
        const initial = {
          status: "completed",
          completedStageIds: [APPROVAL_STAGE_ID],
          lastDecisionOutcome: "approved",
          currentStageIndex: 0,
          approvalStatus: { publishedHeadSha: NEW_HEAD, publishedAt: APPROVED_AT },
        };
        const issueId = await insertIssue({ executionState: initial });
        const row = staleRow(issueId, initial);
        await advanceLadderConcurrently(issueId);

        await mergeApprovalStatus(
          db,
          row,
          { publishedHeadSha: MOVED_HEAD, publishedAt: APPROVED_AT },
          { source: "approval-status-reconciler.republish" },
        );

        const state = await readIssueState(issueId);
        // The sibling advance survived even though the snapshot (row.executionState)
        // still carried currentStageIndex: 0.
        expect(state.currentStageIndex).toBe(2);
        const approvalStatus = state.approvalStatus as Record<string, unknown>;
        expect(approvalStatus.publishedHeadSha).toBe(MOVED_HEAD);
        // The pre-existing approvalStatus key is preserved (jsonb || merge).
        expect(approvalStatus.publishedAt).toBe(APPROVED_AT);

        const audit = await lastAuditFor(issueId);
        expect(audit).toBeTruthy();
        expect(audit!.details).toEqual(
          expect.objectContaining({
            source: "approval-status-reconciler.republish",
            setKeys: ["publishedHeadSha", "publishedAt"],
          }),
        );
      });

      it("persistBackfillRefusal preserves sibling keys and records the refusal", async () => {
        const initial = {
          status: "completed",
          completedStageIds: [APPROVAL_STAGE_ID],
          lastDecisionOutcome: "approved",
          currentStageIndex: 0,
          approvalStatus: { publishedHeadSha: NEW_HEAD, publishedAt: APPROVED_AT },
        };
        const issueId = await insertIssue({ executionState: initial });
        const row = staleRow(issueId, initial);
        await advanceLadderConcurrently(issueId);

        const refusal = {
          reason: "backfill:head-unverifiable",
          observedHeadSha: APPROVED_HEAD,
          approvedAtMs: 1_755_628_800_000,
          observedAt: APPROVED_AT,
        };
        await persistBackfillRefusal(db, row, refusal);

        const state = await readIssueState(issueId);
        expect(state.currentStageIndex).toBe(2);
        const approvalStatus = state.approvalStatus as Record<string, unknown>;
        // SUP-16122 D-A: the refusal is stamped with the current cache version
        // so a refusal written by superseded logic is never honoured.
        expect(approvalStatus.backfillRefusal).toEqual({ ...refusal, cacheVersion: 1 });
        expect(approvalStatus.publishedHeadSha).toBe(NEW_HEAD);

        const audit = await lastAuditFor(issueId);
        expect(audit!.details).toEqual(
          expect.objectContaining({ source: "approval-status-reconciler.persist_backfill_refusal" }),
        );
      });

      it("anchorBackfilledHead preserves sibling keys, stamps the anchor, and removes the refusal", async () => {
        const initial = {
          status: "completed",
          completedStageIds: [APPROVAL_STAGE_ID],
          lastDecisionOutcome: "approved",
          currentStageIndex: 0,
          approvalStatus: {
            backfillRefusal: {
              reason: "backfill:head-unverifiable",
              observedHeadSha: APPROVED_HEAD,
              approvedAtMs: 1_755_628_800_000,
              observedAt: APPROVED_AT,
            },
          },
        };
        const issueId = await insertIssue({ executionState: initial });
        const row = staleRow(issueId, initial);
        await advanceLadderConcurrently(issueId);

        await anchorBackfilledHead(db, row, NEW_HEAD, new Date(APPROVED_AT));

        const state = await readIssueState(issueId);
        expect(state.currentStageIndex).toBe(2);
        const approvalStatus = state.approvalStatus as Record<string, unknown>;
        expect(approvalStatus.approvedHeadSha).toBe(NEW_HEAD);
        expect(approvalStatus.approvedAt).toBe(new Date(APPROVED_AT).toISOString());
        // The superseded stable refusal is gone from the live subtree.
        expect(approvalStatus.backfillRefusal).toBeUndefined();

        const audit = await lastAuditFor(issueId);
        expect(audit!.details).toEqual(
          expect.objectContaining({
            source: "approval-status-reconciler.anchor_backfilled_head",
            removedKeys: ["backfillRefusal"],
          }),
        );
      });
    });

    it("does not persist a verdict when live workspace discovery is undetermined (SUP-14926 AC3)", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

      // Live discovery 404s — transient (auth/HTTP), never a terminal verdict.
      installRoutes([{ url: OPEN_PRS_LIST_URL, ok: false, status: 404, body: { message: "Not Found" } }]);

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.scanned).toBe(1);
      expect(summary.skipped["pr-undetermined"]).toBe(1);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.workspaceDiscovery).toBeUndefined();
    });

    it("does not persist a verdict when live workspace discovery is ambiguous (SUP-14926 AC4)", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        {
          url: OPEN_PRS_LIST_URL,
          body: [
            { number: 42, draft: false, head: { ref: "SUP-42-branch" }, title: "First (SUP-42)", body: null },
            { number: 43, draft: false, head: { ref: "SUP-42-branch-2" }, title: "Second (SUP-42)", body: null },
          ],
        },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.scanned).toBe(1);
      expect(summary.skipped["ambiguous-pr"]).toBe(1);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.workspaceDiscovery).toBeUndefined();
    });

    it("stops re-selecting a card whose linked PRs are all closed (SUP-14959)", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      // The 343-shape census card: an approval anchor (publishedHeadSha) + a
      // workspace context, but every linked PR mention is closed. The mention
      // arm's EXISTS is false (no open/unhydrated PR) and, post-fix, the OR arm's
      // NOT-EXISTS also excludes it because a pull_request mention row exists.
      // Before the fix this card was re-selected on every tick and disposed as
      // no-open-pr, consuming the whole window.
      await insertMention(issueId, { state: "closed", number: 42 });
      await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

      // No routes: the card must not be selected, so no GitHub call is made.
      installRoutes([]);

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.scanned).toBe(0);
      expect(summary.capped).toBe(0);
      expect(summary.skipped["no-open-pr"]).toBeUndefined();
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("stops re-selecting a card with several closed mentions (SUP-14959, multi-PR)", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      // A card whose linked PRs are all closed (the census's `#3248 closed,
      // #3287 closed` shape) is still excluded once any closed mention exists.
      await insertMention(issueId, { state: "closed", number: 42 });
      await insertMention(issueId, { state: "closed", number: 43 });
      await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

      installRoutes([]);
      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.scanned).toBe(0);
      expect(summary.skipped["no-open-pr"]).toBeUndefined();
    });

    it("still selects a card with an open mention alongside a closed one (mention arm unchanged, SUP-14959 AC2)", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      // #42 open, #43 closed. The mention arm's EXISTS matches the open PR, so
      // the card is still a candidate even though a closed mention row also
      // exists — the OR arm's NOT-EXISTS is irrelevant because the mention arm
      // admits it. The in-memory resolver picks the single open PR as the target.
      await insertMention(issueId, { state: "open", number: 42 });
      await insertMention(issueId, { state: "closed", number: 43 });
      await certifyIssue(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12345 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.scanned).toBe(1);
      expect(summary.republished).toBe(1);
      expect(Object.keys(summary.skipped)).toEqual([]);
      expect(postStatusCalls()).toHaveLength(1);
    });

    it("performs zero writes when the head already carries paperclip/approved=success", async () => {
      // SUP-17274: the card records a successful decision-time arm, so the
      // healed-stamp re-arm is suppressed and the tick stays at zero writes.
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: {
            publishedHeadSha: NEW_HEAD,
            publishedAt: APPROVED_AT,
            armOutcome: { kind: "armed", message: "armed: Auto-merge enabled for TEA-Core/paperclip#42", at: APPROVED_AT },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        {
          url: COMBINED_STATUS_URL,
          body: {
            state: "success",
            statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }],
          },
        },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["already-success"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("refuses to re-publish when the PR's diff-vs-base changed after approval (guard A)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 1,
            files: [{ filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000001", status: "modified" }],
          },
        },
        {
          url: LIVE_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 2,
            files: [{ filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000002", status: "modified" }],
          },
        },
        { url: COMMENT_LIST_URL, body: [] },
        { url: COMMENT_POST_URL, body: { id: 9001 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("re-publishes when the live diff-vs-base shrank to a byte-identical subset of the approved one (SUP-15391)", async () => {
      // TSP PR #3462: main advanced past the branch's stale merge-base and
      // absorbed most of the approved files. The live head is a strict subset
      // of what was approved, every survivor byte-identical -- zero added, zero
      // changed -- so it carries no unreviewed content and Guard A must let the
      // stamp move forward. The old symmetric set-difference counted each
      // absorbed file as `(removed)` and refused, stranding the PR with no
      // in-band recovery because its card was already `completed`.
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await certifyIssue(issueId, APPROVED_HEAD);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: {
            status: "diverged",
            ahead_by: 13,
            behind_by: 10,
            files: [
              { filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000001", status: "modified" },
              { filename: "server/src/absorbed-a.ts", sha: "blob0000000000000000000000000000000000000002", status: "modified" },
              { filename: "server/src/absorbed-b.ts", sha: "blob0000000000000000000000000000000000000003", status: "modified" },
            ],
          },
        },
        {
          url: LIVE_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 1,
            files: [
              // Same blob SHA as the approved side: byte-identical survivor.
              { filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000001", status: "modified" },
            ],
          },
        },
        { url: POST_STATUS_URL, body: { id: 12345 } },
        { url: COMMENT_LIST_URL, body: [] },
        { url: COMMENT_POST_URL, body: { id: 9001 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["guard-a:changed-blob"]).toBeUndefined();
      // A shrink is not a void: no advisory comment is posted on the PR.
      expect(summary.voidWarnings ?? 0).toBe(0);
      expect(postStatusCalls()).toHaveLength(1);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.publishedHeadSha).toBe(NEW_HEAD);
      expect(approvalStatus.publishedAt).not.toBe(APPROVED_AT);
    });

    it("preserves the prior published head when Guard A finds a substance change", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 1,
            files: [{ filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000001", status: "modified" }],
          },
        },
        {
          url: LIVE_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 2,
            files: [{ filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000002", status: "modified" }],
          },
        },
        { url: COMMENT_LIST_URL, body: [] },
        { url: COMMENT_POST_URL, body: { id: 9001 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.publishedHeadSha).toBe(APPROVED_HEAD);
      expect(approvalStatus.publishedAt).toBe(APPROVED_AT);
    });

    it("still refuses when the live diff-vs-base added a file the approval never saw (SUP-15391 guard preserved)", async () => {
      // The narrowing must not open the gate: a file present live and absent
      // from the approval is unreviewed content and still voids the stamp.
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 1,
            files: [
              { filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000001", status: "modified" },
            ],
          },
        },
        {
          url: LIVE_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 2,
            files: [
              { filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000001", status: "modified" },
              { filename: "server/src/smuggled.ts", sha: "blob0000000000000000000000000000000000000009", status: "added" },
            ],
          },
        },
        { url: COMMENT_LIST_URL, body: [] },
        { url: COMMENT_POST_URL, body: { id: 9001 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("warns on the PR when a new head voids the published approval (SUP-14049, #349 repro)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 1,
            files: [{ filename: "docs/sup-13870.md", sha: "blob0000000000000000000000000000000000000001", status: "modified" }],
          },
        },
        {
          url: LIVE_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 2,
            files: [{ filename: "docs/sup-13870.md", sha: "blob0000000000000000000000000000000000000002", status: "modified" }],
          },
        },
        { url: COMMENT_LIST_URL, body: [] },
        { url: COMMENT_POST_URL, body: { id: 9001 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      // Guard A's verdict is unchanged: the voided head is refused, not re-stamped.
      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
      expect(summary.voidWarnings).toBe(1);
      expect(summary.voidWarningDetails).toEqual(["SUP-42: posted"]);
      expect(postStatusCalls()).toHaveLength(0);

      // Advisory-only signal, visible on the PR itself: one comment naming both
      // SHAs, the owning card, the approval timestamp, the remedies, and the
      // dedup marker — and nothing written to paperclip/approved.
      expect(postCommentCalls()).toHaveLength(1);
      const body = postCommentBodies()[0]!;
      expect(body).toContain(`This PR was approved at ${APPROVED_HEAD} (SUP-42, ${APPROVED_AT})`);
      expect(body).toContain(`head ${NEW_HEAD} voids that approval`);
      expect(body).toContain("the merge queue will reject this PR");
      expect(body).toContain("re-approve at the live head");
      expect(body).toContain(`move the late commit to its own PR and reset this branch back to ${APPROVED_HEAD}`);
      expect(body).toContain("a reset needs no new review");
      expect(body).toContain(`[paperclip:approval-voided ${APPROVED_HEAD} -> ${NEW_HEAD}]`);
      expect(body).not.toContain("context");
    });

    it("warns when the head move only ADDED an unreviewed file over byte-identical reviewed blobs (SUP-14996 #349 repro)", async () => {
      // PR #349 shape: every reviewed file has a byte-identical blob SHA at
      // both heads and the only delta is one added markdown spec — Guard A
      // refuses (an added file is unreviewed content) and the PR must be told.
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 7,
            files: [
              { filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000001", status: "modified" },
              { filename: "docs/spec.md", sha: "blob0000000000000000000000000000000000000002", status: "modified" },
            ],
          },
        },
        {
          url: LIVE_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 8,
            files: [
              { filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000001", status: "modified" },
              { filename: "docs/spec.md", sha: "blob0000000000000000000000000000000000000002", status: "modified" },
              { filename: "docs/sup-13870.md", sha: "blob0000000000000000000000000000000000000003", status: "added" },
            ],
          },
        },
        { url: COMMENT_LIST_URL, body: [] },
        { url: COMMENT_POST_URL, body: { id: 9003 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
      expect(summary.voidWarnings).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);

      expect(postCommentCalls()).toHaveLength(1);
      const body = postCommentBodies()[0]!;
      expect(body).toContain(`This PR was approved at ${APPROVED_HEAD} (SUP-42, ${APPROVED_AT})`);
      expect(body).toContain(`head ${NEW_HEAD} voids that approval`);
      expect(body).toContain("docs/sup-13870.md (added)");
      expect(body).toContain("re-approve at the live head");
      expect(body).toContain("no new review");
      expect(body).toContain(`[paperclip:approval-voided ${APPROVED_HEAD} -> ${NEW_HEAD}]`);
    });

    it("does not re-post the void warning when the same pair was already warned (dedup)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 1,
            files: [{ filename: "docs/sup-13870.md", sha: "blob0000000000000000000000000000000000000001", status: "modified" }],
          },
        },
        {
          url: LIVE_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 2,
            files: [{ filename: "docs/sup-13870.md", sha: "blob0000000000000000000000000000000000000002", status: "modified" }],
          },
        },
        {
          url: COMMENT_LIST_URL,
          body: [
            {
              id: 9001,
              body: `previous warning [paperclip:approval-voided ${APPROVED_HEAD} -> ${NEW_HEAD}]`,
            },
          ],
        },
        { url: COMMENT_POST_URL, body: { id: 9002 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
      expect(summary.voidWarnings).toBe(1);
      expect(summary.voidWarningDetails).toEqual(["SUP-42: already-posted"]);
      expect(postCommentCalls()).toHaveLength(0);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("republishes when the PR's own diff-vs-base is unchanged after an update-branch (guard A passes)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await certifyIssue(issueId, APPROVED_HEAD);

      const ownDiff = [
        { filename: "server/src/a.ts", sha: "blobaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", status: "modified" },
        { filename: "server/src/b.ts", sha: "blobbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", status: "added" },
      ];
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: APPROVED_DIFF_URL, body: { status: "ahead", ahead_by: 7, files: ownDiff } },
        { url: LIVE_DIFF_URL, body: { status: "ahead", ahead_by: 7, files: ownDiff } },
        { url: POST_STATUS_URL, body: { id: 12346 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      const calls = postStatusCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0]![0]).toBe(POST_STATUS_URL);
    });

    it.each(
      (["blobs", "patch", "tree"] as const).flatMap((equivalence) => (
        ["certified", "uncertified-new-head-receipt", "uncertified-no-receipt", "uncertified-prior-head-receipt"] as const
      ).map((binding) => [equivalence, binding] as const)),
    )("%s-equivalent head move on a %s card keeps the delivery receipt invariant (SUP-20624)", async (equivalence, binding) => {
      const priorHead = "e".repeat(40);
      const certified = binding === "certified";
      const stamps = certified || binding === "uncertified-new-head-receipt";
      const issueId = await insertIssue({
        status: "done",
        executionState: approvedState({
          delivery: {
            branch: "SUP-42-branch",
            headSha: priorHead,
            repo: { owner: "TEA-Core", repo: "paperclip" },
            prNumber: 42,
            prUrl: "https://github.com/TEA-Core/paperclip/pull/42",
          },
          approvalStatus: { publishedHeadSha: priorHead, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");
      if (certified) {
        await insertMention(issueId);
        await certifyIssue(issueId, priorHead);
      } else if (binding === "uncertified-no-receipt") {
        await insertMention(issueId);
      } else {
        await seedAuthorizedDeliveryReceipt(
          issueId, binding === "uncertified-new-head-receipt" ? NEW_HEAD : priorHead, "SUP-42-branch",
        );
      }
      const approvedFile = {
        filename: "config.txt", status: "modified", sha: "old-blob",
        additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-before\n+reviewed",
      };
      const liveFile = {
        ...approvedFile,
        sha: equivalence === "blobs" ? "old-blob" : "new-blob",
        patch: equivalence === "tree"
          ? "@@ -1 +1 @@\n-before\n+different"
          : "@@ -9 +9 @@\n-before\n+reviewed",
      };
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { statuses: [] } },
        { url: `https://api.github.com/repos/TEA-Core/paperclip/compare/${BASE_SHA}...${priorHead}`, body: { files: [approvedFile] } },
        { url: LIVE_DIFF_URL, body: { files: [liveFile] } },
        { url: `https://api.github.com/repos/TEA-Core/paperclip/git/commits/${priorHead}`, body: { sha: priorHead, tree: { sha: "same-tree" } } },
        { url: `https://api.github.com/repos/TEA-Core/paperclip/git/commits/${NEW_HEAD}`, body: { sha: NEW_HEAD, tree: { sha: "same-tree" } } },
        { url: POST_STATUS_URL, body: { id: 12346 } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(row!.status).toBe("done");
      expect(row!.executionState!.completedStageIds).toEqual([APPROVAL_STAGE_ID]);
      if (stamps) {
        expect(summary.republished).toBe(1);
        expect(postStatusCalls().map((call) => call[0])).toEqual([POST_STATUS_URL]);
        expect(row!.executionState!.approvalStatus).toMatchObject({ publishedHeadSha: NEW_HEAD });
      } else {
        const reason = binding === "uncertified-no-receipt" ? "delivery-receipt-missing" : "delivery-receipt-head_mismatch";
        expect(summary.republished).toBe(0);
        expect(summary.rearmed).toBe(0);
        expect(summary.skippedDetails.some((detail) => detail.includes(reason))).toBe(true);
        expect(postStatusCalls()).toEqual([]);
        expect(mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL)).toHaveLength(0);
        expect(row!.executionState!.approvalStatus).toMatchObject({ publishedHeadSha: priorHead });
      }
      expect(row!.executionState!.delivery).toMatchObject({ headSha: priorHead });
    });

    it.each([
      { name: "changed content", patch: "@@ -1 +1 @@\n-before\n+unreviewed", additions: 1 },
      { name: "significant whitespace", patch: "@@ -1 +1 @@\n-before\n+ reviewed", additions: 1 },
      { name: "truncated hunk", patch: "@@ -1,3 +1,3 @@\n-before\n+reviewed", additions: 1 },
      { name: "truncated numstat", patch: "@@ -1 +1 @@\n-before\n+reviewed", additions: 2 },
      { name: "omitted patch", patch: undefined, additions: 1 },
    ])("refuses automatic patch certification for $name (SUP-20624)", async ({ patch, additions }) => {
      const issueId = await insertIssue({
        status: "done",
        executionState: approvedState({ approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT } }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { statuses: [] } },
        { url: APPROVED_DIFF_URL, body: { files: [{
          filename: "config.txt", status: "modified", sha: "old", additions: 1, deletions: 1,
          patch: "@@ -1 +1 @@\n-before\n+reviewed",
        }] } },
        { url: LIVE_DIFF_URL, body: { files: [{
          filename: "config.txt", status: "modified", sha: "new", additions, deletions: 1, patch,
        }] } },
        { url: COMMENT_LIST_URL, body: [] },
        { url: COMMENT_POST_URL, body: { id: 9001 } },
      ]);
      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
      expect(postStatusCalls()).toEqual([]);
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(row!.executionState!.approvalStatus).toMatchObject({ publishedHeadSha: APPROVED_HEAD });
    });

    it("republishes exactly once on a byte-identical head move (guard A passes)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await certifyIssue(issueId, APPROVED_HEAD);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: { status: "ahead", ahead_by: 1, files: [{ filename: "server/src/a.ts", sha: "blobaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", status: "modified" }] },
        },
        {
          url: LIVE_DIFF_URL,
          body: { status: "ahead", ahead_by: 1, files: [{ filename: "server/src/a.ts", sha: "blobaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", status: "modified" }] },
        },
        { url: POST_STATUS_URL, body: { id: 12346 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      const calls = postStatusCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0]![0]).toBe(POST_STATUS_URL);
    });

    it("refuses to re-publish for a renumber, even when blob content is unchanged (guard A, ADR-074 coupling)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 1,
            files: [
              { filename: "server/db/migrations/000328_thing.sql", sha: "blob0000000000000000000000000000000000000001", status: "modified" },
            ],
          },
        },
        {
          url: LIVE_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 1,
            files: [
              { filename: "server/db/migrations/000329_thing.sql", sha: "blob0000000000000000000000000000000000000001", status: "renamed", previous_filename: "server/db/migrations/000328_thing.sql" },
            ],
          },
        },
        { url: COMMENT_LIST_URL, body: [] },
        { url: COMMENT_POST_URL, body: { id: 9001 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("refuses when the live PR payload carries no base sha (guard A)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: { ...OPEN_PR_BODY, base: { ref: "main" } } },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["guard-a:no-base-ref"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("refuses to re-publish when the approved head is unrecoverable and the PR timeline cannot be read (backfill fail-closed)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({ approvalStatus: null }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        // No timeline route: the SUP-14747 backfill cannot positively read the
        // head at approval time, so it must refuse rather than infer an anchor.
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["backfill:timeline-read-failed"]).toBe(1);
      expect(summary.backfilled).toBe(0);
      expect(postStatusCalls()).toHaveLength(0);
      // No publishedHeadSha means nothing is voided — no PR warning either.
      expect(postCommentCalls()).toHaveLength(0);
      expect(summary.voidWarnings).toBe(0);
    });

    it("fails closed when the diff-vs-base compare cannot be verified (guard A)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: APPROVED_DIFF_URL, ok: false, status: 500, body: { message: "server error" } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["guard-a:compare-failed"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("fails closed when the live diff-vs-base compare cannot be verified (guard A)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: { status: "ahead", ahead_by: 1, files: [] },
        },
        { url: LIVE_DIFF_URL, ok: false, status: 500, body: { message: "server error" } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["guard-a:compare-failed"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("fails closed when a compare returns no file list (guard A, truncation)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: APPROVED_DIFF_URL, body: { status: "ahead", ahead_by: 1 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["guard-a:unverifiable"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("fails closed when a compare is truncated (guard A)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: APPROVED_DIFF_URL, body: { status: "ahead", ahead_by: 1, truncated: true, files: [] } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["guard-a:unverifiable"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("does not stamp a head that moves between validation and the delegated write (TOCTOU pin)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      let prReads = 0;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        const method = (init as RequestInit | undefined)?.method ?? "GET";
        if (url === PR_URL && method === "GET") {
          prReads += 1;
          const headSha = prReads === 1 ? NEW_HEAD : MOVED_HEAD;
          return {
            ok: true,
            status: 200,
            json: async () => ({ ...OPEN_PR_BODY, head: { ref: "SUP-42-branch", sha: headSha } }),
          } as unknown as Response;
        }
        if (url === COMBINED_STATUS_URL) {
          return { ok: true, status: 200, json: async () => ({ state: "pending", statuses: [] }) } as unknown as Response;
        }
        if (url === APPROVED_DIFF_URL || url === LIVE_DIFF_URL) {
          return { ok: true, status: 200, json: async () => ({ status: "ahead", ahead_by: 1, files: [] }) } as unknown as Response;
        }
        if (url.includes("/statuses") && method === "POST") {
          return { ok: true, status: 201, json: async () => ({ id: 12347 }) } as unknown as Response;
        }
        throw new Error(`unmocked ghFetch URL: ${url} method ${method}`);
      });

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["guard-a:head-moved-during-write"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("never scans a card that was never approved", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({ lastDecisionOutcome: null }),
      });
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.scanned).toBe(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("never scans rejected cards", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({ lastDecisionOutcome: "rejected" }),
      });
      await insertDecision(issueId, { outcome: "rejected" });
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.scanned).toBe(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("never scans cancelled issues", async () => {
      const issueId = await insertIssue({ status: "cancelled" });
      await insertDecision(issueId);
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.scanned).toBe(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("skips when the live PR is merged", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: { ...OPEN_PR_BODY, state: "closed", merged: true } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["pr-merged"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("skips when the live PR is closed", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: { ...OPEN_PR_BODY, state: "closed", merged: false } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["pr-closed"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("skips when the approval was made by the card's createdByAgentId (guard B, ADR-092 D3 createdByAgentId fallback)", async () => {
      await insertAgent(AGENT_AUTHOR, "Creator");
      const issueId = await insertIssue({ createdByAgentId: AGENT_AUTHOR, assigneeAgentId: AGENT_AUTHOR });
      await insertDecision(issueId, { actorAgentId: AGENT_AUTHOR });
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["guard-b:decision-by-return-assignee"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("skips when the approval was made by the card's returnAssignee (guard B)", async () => {
      await insertAgent(AGENT_LEAD, "Lead");
      const issueId = await insertIssue({
        executionPolicy: { ...EXECUTION_POLICY, returnAssigneeAgentId: AGENT_LEAD },
      });
      await insertDecision(issueId, { actorAgentId: AGENT_LEAD });
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["guard-b:decision-by-return-assignee"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("refuses when no return assignee, delivery author, or creator agent is recorded (guard B, unresolvable)", async () => {
      const stage2Id = "00000000-0000-0000-0000-0000000000b1";
      const stage3Id = "00000000-0000-0000-0000-0000000000b2";
      await insertAgent(AGENT_AUTHOR, "Assignee");
      await insertAgent(AGENT_REVIEWER, "Reviewer");
      const issueId = await insertIssue({
        assigneeAgentId: AGENT_AUTHOR,
        createdByAgentId: null,
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            { id: REVIEW_STAGE_ID, type: "review", approvalsNeeded: 1 },
            { id: APPROVAL_STAGE_ID, type: "approval", approvalsNeeded: 1 },
          ],
        },
        executionState: approvedState({
          completedStageIds: [REVIEW_STAGE_ID, APPROVAL_STAGE_ID],
          returnAssignee: null,
        }),
      });
      await insertDecision(issueId, { stageId: REVIEW_STAGE_ID, actorAgentId: AGENT_AUTHOR, actorUserId: null });
      await insertDecision(issueId, { stageId: APPROVAL_STAGE_ID, actorAgentId: AGENT_REVIEWER, actorUserId: null });
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["guard-b:return-assignee-unresolved"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("does not refuse when the current assignee decided but delivery author is a different agent (SUP-13568 regression)", async () => {
      await insertAgent(AGENT_REVIEWER, "Reviewer");
      await insertAgent(AGENT_LEAD, "Deliverer");
      const issueId = await insertIssue({
        assigneeAgentId: AGENT_REVIEWER,
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            { id: REVIEW_STAGE_ID, type: "review", approvalsNeeded: 1 },
          ],
        },
        executionState: approvedState({
          completedStageIds: [REVIEW_STAGE_ID],
          returnAssignee: null,
          deliveryAuthor: { type: "agent", agentId: AGENT_LEAD, userId: null },
        }),
      });
      await insertDecision(issueId, { stageId: REVIEW_STAGE_ID, actorAgentId: AGENT_REVIEWER, actorUserId: null });
      await insertMention(issueId);
      await certifyIssue(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { statuses: [] } },
        { url: POST_STATUS_URL, body: {} },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["guard-b:decision-by-return-assignee"]).toBeUndefined();
      expect(summary.skipped["guard-b:return-assignee-unresolved"]).toBeUndefined();
      expect(summary.republished).toBe(1);
    });

    it("passes when creator=assignee, declared return assignee is a third agent, none decided by return assignee (ADR-092 D7 legal shape)", async () => {
      const stage2Id = "00000000-0000-0000-0000-0000000000c1";
      const stage3Id = "00000000-0000-0000-0000-0000000000c2";
      await insertAgent(AGENT_AUTHOR, "FilerAndAssignee");
      await insertAgent(AGENT_REVIEWER, "Reviewer");
      await insertAgent(AGENT_LEAD, "ReturnAssignee");
      const issueId = await insertIssue({
        createdByAgentId: AGENT_AUTHOR,
        assigneeAgentId: AGENT_AUTHOR,
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            { id: REVIEW_STAGE_ID, type: "review", approvalsNeeded: 1 },
            { id: APPROVAL_STAGE_ID, type: "approval", approvalsNeeded: 1 },
          ],
          returnAssigneeAgentId: AGENT_LEAD,
        },
        executionState: approvedState({
          completedStageIds: [REVIEW_STAGE_ID, APPROVAL_STAGE_ID],
          returnAssignee: { type: "agent", agentId: AGENT_LEAD, userId: null },
        }),
      });
      await insertDecision(issueId, { stageId: REVIEW_STAGE_ID, actorAgentId: AGENT_REVIEWER, actorUserId: null });
      await insertDecision(issueId, { stageId: APPROVAL_STAGE_ID, actorAgentId: AGENT_AUTHOR, actorUserId: null });
      await insertMention(issueId);
      await certifyIssue(issueId);

      installRoutes([{ url: PR_URL, body: OPEN_PR_BODY }]);
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { statuses: [] } },
        { url: POST_STATUS_URL, body: {} },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["guard-b:decision-by-return-assignee"]).toBeUndefined();
      expect(summary.republished).toBe(1);
    });

    it("refuses when the return assignee decided a completed stage (ADR-092 D7 illegal twin)", async () => {
      const stage2Id = "00000000-0000-0000-0000-0000000000d1";
      await insertAgent(AGENT_AUTHOR, "FilerAndAssignee");
      await insertAgent(AGENT_REVIEWER, "Reviewer");
      await insertAgent(AGENT_LEAD, "ReturnAssignee");
      const issueId = await insertIssue({
        createdByAgentId: AGENT_AUTHOR,
        assigneeAgentId: AGENT_AUTHOR,
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            { id: REVIEW_STAGE_ID, type: "review", approvalsNeeded: 1 },
            { id: APPROVAL_STAGE_ID, type: "approval", approvalsNeeded: 1 },
          ],
          returnAssigneeAgentId: AGENT_LEAD,
        },
        executionState: approvedState({
          completedStageIds: [REVIEW_STAGE_ID, APPROVAL_STAGE_ID],
          returnAssignee: { type: "agent", agentId: AGENT_LEAD, userId: null },
        }),
      });
      await insertDecision(issueId, { stageId: REVIEW_STAGE_ID, actorAgentId: AGENT_LEAD, actorUserId: null });
      await insertDecision(issueId, { stageId: APPROVAL_STAGE_ID, actorAgentId: AGENT_REVIEWER, actorUserId: null });
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["guard-b:decision-by-return-assignee"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("skips when a stage was auto-skipped (guard B)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          completedStageIds: [APPROVAL_STAGE_ID],
          skippedStageIds: [REVIEW_STAGE_ID],
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["guard-b:skipped-stage"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("skips when a completed stage has no decision row (guard B)", async () => {
      const issueId = await insertIssue();
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["guard-b:stage-without-decision"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("skips when a completed stage is not in the execution policy (guard B)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          completedStageIds: [APPROVAL_STAGE_ID, REVIEW_STAGE_ID],
        }),
      });
      await insertDecision(issueId, { stageId: APPROVAL_STAGE_ID });
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["guard-b:stage-not-in-policy"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("surfaces a Guard B arming refusal on the card as a [Merge-arming] system comment (SUP-16032)", async () => {
      // No decision row for the completed approval stage -> guard-b:stage-without-decision.
      // The guard-b gate runs before any GitHub I/O, so no routes are needed.
      const issueId = await insertIssue();
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      // Refusal set/counts are UNCHANGED by the surfacing (bullet: unmodified set):
      // exactly one refusal, same reason, and no arming happened.
      expect(summary.skipped["guard-b:stage-without-decision"]).toBe(1);
      expect(Object.keys(summary.skipped)).toEqual(["guard-b:stage-without-decision"]);
      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();

      // The refusal is now issue-visible: exactly one system comment, byte-for-byte
      // the decision-time record shape, written via issueService.addComment.
      const comments = await db
        .select({ body: issueComments.body, authorType: issueComments.authorType, issueId: issueComments.issueId })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(comments).toHaveLength(1);
      expect(comments[0]!.issueId).toBe(issueId);
      expect(comments[0]!.authorType).toBe("system");
      expect(comments[0]!.body).toBe(
        `[Merge-arming] status:skipped:stage_integrity:guard-b:stage-without-decision: completed stage ${APPROVAL_STAGE_ID} has no issue_execution_decisions row`,
      );
    });

    it("does not add a second record on a re-run over the same still-refused card (SUP-16032 idempotency)", async () => {
      const issueId = await insertIssue();
      await insertMention(issueId);

      await runApprovalStatusReconcilerTick(db);
      const afterFirst = await db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(afterFirst).toHaveLength(1);

      const summary2 = await runApprovalStatusReconcilerTick(db);
      expect(summary2.skipped["guard-b:stage-without-decision"]).toBe(1);
      const afterSecond = await db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(afterSecond).toHaveLength(1); // no second record for the same reason
    });

    it("adds a new record when the refusal reason changes to a different guard-b reason (SUP-16032)", async () => {
      // Tick 1 shape: a skipped stage -> guard-b:skipped-stage (fires first).
      const issueId = await insertIssue({
        executionState: approvedState({
          completedStageIds: [APPROVAL_STAGE_ID],
          skippedStageIds: [REVIEW_STAGE_ID],
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      const s1 = await runApprovalStatusReconcilerTick(db);
      expect(s1.skipped["guard-b:skipped-stage"]).toBe(1);
      const c1 = await db
        .select({ body: issueComments.body })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(c1).toHaveLength(1);
      expect(c1[0]!.body).toContain("stage_integrity:guard-b:skipped-stage:");

      // Flip the refusal reason: drop the skip and drop the decision row so the
      // completed approval stage now has no decision row -> a different reason.
      await db
        .update(issues)
        .set({ executionState: approvedState({ completedStageIds: [APPROVAL_STAGE_ID] }) })
        .where(eq(issues.id, issueId));
      await db.delete(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));

      const s2 = await runApprovalStatusReconcilerTick(db);
      expect(s2.skipped["guard-b:stage-without-decision"]).toBe(1);
      const c2 = await db
        .select({ body: issueComments.body })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(c2).toHaveLength(2);
      expect(c2.some((c) => c.body.includes("stage_integrity:guard-b:skipped-stage:"))).toBe(true);
      expect(c2.some((c) => c.body.includes("stage_integrity:guard-b:stage-without-decision:"))).toBe(true);
    });

    it("still refuses to arm and stays skipped when the refusal comment write fails (SUP-16032 fail-closed)", async () => {
      mockAddComment.mockRejectedValueOnce(new Error("simulated comment write failure"));
      const issueId = await insertIssue();
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      // The refusal still stands (skipped, not armed/failed) and no GitHub write.
      expect(summary.skipped["guard-b:stage-without-decision"]).toBe(1);
      expect(summary.republished).toBe(0);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
      // No record was written because the write failed.
      const comments = await db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(comments).toHaveLength(0);
      // The write was attempted exactly once, with the decision-time record shape.
      expect(mockAddComment).toHaveBeenCalledTimes(1);
      expect(mockAddComment.mock.calls[0]![1]).toBe(
        `[Merge-arming] status:skipped:stage_integrity:guard-b:stage-without-decision: completed stage ${APPROVAL_STAGE_ID} has no issue_execution_decisions row`,
      );
    });

    it("writes at most one record when a concurrent writer holds the same refusal lock (SUP-16032 atomic dedup)", async () => {
      // Deterministic probe for the check-then-insert race: a concurrent writer
      // takes the same issue-level advisory lock, inserts the refusal record,
      // and holds it (uncommitted) while the reconciler runs. Under the atomic
      // dedup the reconciler's lookup + insert is one lock-guarded transaction,
      // so it blocks until the writer commits, re-checks under the lock, and
      // skips — leaving exactly the writer's record. The old non-atomic path
      // would read "no record" during that uncommitted window and write a second.
      const issueId = await insertIssue();
      await insertMention(issueId);

      const refusalBody = `[Merge-arming] status:skipped:stage_integrity:guard-b:stage-without-decision: completed stage ${APPROVAL_STAGE_ID} has no issue_execution_decisions row`;

      const writer = db.transaction(async (tx) => {
        const w = tx as unknown as Db;
        await w.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${guardBRefusalCommentLockKey(issueId)}, 0))`,
        );
        await w
          .insert(issueComments)
          .values({ companyId, issueId, authorType: "system", body: refusalBody });
        // Hold the lock past the reconciler's start so the ordering is
        // deterministic: the non-atomic path would observe "no record" here.
        await new Promise((r) => setTimeout(r, 500));
      });

      const summary = await Promise.all([writer, runApprovalStatusReconcilerTick(db)]).then(
        ([, s]) => s,
      );

      // The refusal still stands (skipped, not armed/failed) and no GitHub write.
      expect(summary.skipped["guard-b:stage-without-decision"]).toBe(1);
      expect(summary.republished).toBe(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
      // Exactly one record survives the racing concurrent holder — no duplicate.
      const comments = await db
        .select({ body: issueComments.body, authorType: issueComments.authorType })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(comments).toHaveLength(1);
      expect(comments[0]!.authorType).toBe("system");
      expect(comments[0]!.body).toBe(refusalBody);
      // The reconciler saw the committed record under the lock and did not write.
      expect(mockAddComment).not.toHaveBeenCalled();
    });

    it("writes at most one record when the decision-time and reconciler producers race the same refusal (SUP-16032 cross-producer dedup)", async () => {
      // The race the local scheduler's in-process flag cannot close: the
      // decision-time arming hook and the scheduled reconciler are two SEPARATE
      // producers of the same `[Merge-arming] status:skipped:stage_integrity:
      // <reason>:` record for one card. Pre-fix the decision-time path wrote
      // straight through addComment with no lock, so both producers could each
      // observe "no record" and write — leaving two identical refusals. Post-fix
      // both write through the shared boundary, so the per-issue advisory lock
      // serializes them and the reason-token dedup re-checks under the lock.
      const issueId = await insertIssue();
      await insertMention(issueId);

      const reason = "guard-b:stage-without-decision";
      const detail = `completed stage ${APPROVAL_STAGE_ID} has no issue_execution_decisions row`;

      // Gate: force both producers into the check-then-insert window. The first
      // to take the lock passes the empty lookup and pauses at the insert, still
      // holding the lock with its transaction uncommitted; the second blocks on
      // that same lock. Opening the gate lets the first commit (insert + lock
      // release), after which the second re-checks under the lock and skips.
      let openGate: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      let gatedOnce = false;
      mockAddComment.mockImplementation(
        async (issueIdArg: string, body: string, actor: object, options: object) => {
          const real = realIssueServiceRef.issueService as (d: Db) => {
            addComment: (i: string, b: string, a: object, o: object) => Promise<unknown>;
          };
          if (!gatedOnce) {
            gatedOnce = true;
            await gate;
          }
          return real(db).addComment(issueIdArg, body, actor, options);
        },
      );

      // Decision-time producer: the same shared boundary routes/issues.ts now
      // calls. Reconciler producer: the scheduled tick. Same (issue, reason).
      const decisionTime = (
        mockIssueServiceRef.issueService as (d: Db) => {
          addGuardBArmingRefusalComment: (
            issueIdArg: string,
            reasonArg: string,
            detailArg: string,
          ) => Promise<void>;
        }
      )(db).addGuardBArmingRefusalComment(issueId, reason, detail);
      const reconciler = runApprovalStatusReconcilerTick(db);

      // Let both producers start and settle into the lock before releasing.
      await new Promise((r) => setTimeout(r, 200));
      openGate();

      const summary = await Promise.all([decisionTime, reconciler]).then(([, s]) => s);

      // The refusal still stands (skipped, not armed/failed) and no GitHub write.
      expect(summary.skipped[reason]).toBe(1);
      expect(summary.republished).toBe(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
      // Exactly one record survives the cross-producer race; the loser re-checked
      // under the lock and did not write.
      const comments = await db
        .select({ body: issueComments.body, authorType: issueComments.authorType })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(comments).toHaveLength(1);
      expect(comments[0]!.authorType).toBe("system");
      expect(comments[0]!.body).toBe(`[Merge-arming] status:skipped:stage_integrity:${reason}: ${detail}`);
      // Only ONE producer performed the insert; the other saw the record.
      expect(mockAddComment).toHaveBeenCalledTimes(1);
    });

    it("skips ambiguous cards with several open linked PRs", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId, { number: 42 });
      await insertMention(issueId, { number: 43, state: "open" });

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["ambiguous-pr"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("does not select cards whose only mention is a closed PR (dead cards stay out of the scan)", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId, { state: "closed" });

      const summary = await runApprovalStatusReconcilerTick(db);

      // SUP-14736: the linked-PR EXISTS now requires a live open/unhydrated
      // PR, so an all-closed card is excluded before it ever reaches the
      // per-candidate resolver — it no longer consumes the window.
      expect(summary.scanned).toBe(0);
      expect(summary.republished).toBe(0);
      expect(Object.keys(summary.skipped)).toEqual([]);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("caps the per-tick candidate count and reports the excess", async () => {
      for (const identifier of ["SUP-42", "SUP-43", "SUP-44"]) {
        const issueId = await insertIssue({ identifier });
        await insertDecision(issueId);
        await insertMention(issueId, { number: Number(identifier.split("-")[1]) });
      }

      installRoutes([
        { url: "https://api.github.com/repos/TEA-Core/paperclip/pulls/42", body: { ...OPEN_PR_BODY, state: "closed", merged: false } },
        { url: "https://api.github.com/repos/TEA-Core/paperclip/pulls/43", body: { ...OPEN_PR_BODY, state: "closed", merged: false } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db, { maxCandidates: 2 });

      expect(summary.scanned).toBe(2);
      expect(summary.capped).toBe(1);
      expect(summary.skipped["pr-closed"]).toBe(2);
      expect(mockGhFetch.mock.calls.map((call) => String(call[0]))).not.toContain(
        "https://api.github.com/repos/TEA-Core/paperclip/pulls/44",
      );
    });

    describe("candidate scan traversal (SUP-14736)", () => {
      function installClosedPrRoutes(numbers: number[]) {
        installRoutes(
          numbers.map((n) => ({
            url: `https://api.github.com/repos/TEA-Core/paperclip/pulls/${n}`,
            body: { ...OPEN_PR_BODY, state: "closed", merged: false },
          })),
        );
      }

      async function seedOpenCandidates(identifiers: string[]) {
        for (const identifier of identifiers) {
          const issueId = await insertIssue({ identifier });
          await insertDecision(issueId);
          await insertMention(issueId, { number: Number(identifier.split("-")[1]) });
        }
      }

      it("walks the candidate set across consecutive ticks instead of re-reading the head", async () => {
        await seedOpenCandidates(["SUP-42", "SUP-43", "SUP-44", "SUP-45", "SUP-46"]);
        installClosedPrRoutes([42, 43, 44, 45, 46]);

        const tick1 = await runApprovalStatusReconcilerTick(db, { maxCandidates: 2 });
        expect(tick1.scanned).toBe(2);
        expect(tick1.capped).toBe(1);
        expect(tick1.nextScanKey).toBe("SUP-43");

        const tick2 = await runApprovalStatusReconcilerTick(db, {
          maxCandidates: 2,
          resumeAfter: tick1.nextScanKey,
        });
        expect(tick2.scanned).toBe(2);
        expect(tick2.capped).toBe(1);
        expect(tick2.nextScanKey).toBe("SUP-45");

        const tick3 = await runApprovalStatusReconcilerTick(db, {
          maxCandidates: 2,
          resumeAfter: tick2.nextScanKey,
        });
        expect(tick3.scanned).toBe(1);
        expect(tick3.capped).toBe(0);
        expect(tick3.nextScanKey).toBeNull();

        // Every candidate was reached, and no candidate was scanned twice.
        const scannedTotal = tick1.scanned + tick2.scanned + tick3.scanned;
        expect(scannedTotal).toBe(5);
        // Consecutive ticks advanced the window — the second tick's candidate
        // set differs from the first (no re-reading of the dead head).
        expect(tick2.skippedDetails).not.toEqual(tick1.skippedDetails);
      });

      it("wraps to the start of the set once the cursor reaches the end", async () => {
        await seedOpenCandidates(["SUP-42", "SUP-43", "SUP-44"]);
        installClosedPrRoutes([42, 43, 44]);

        const tick1 = await runApprovalStatusReconcilerTick(db, { maxCandidates: 2 });
        expect(tick1.scanned).toBe(2);
        expect(tick1.nextScanKey).toBe("SUP-43");

        const tick2 = await runApprovalStatusReconcilerTick(db, {
          maxCandidates: 2,
          resumeAfter: tick1.nextScanKey,
        });
        expect(tick2.scanned).toBe(1);
        expect(tick2.capped).toBe(0);
        expect(tick2.nextScanKey).toBeNull();

        // With the cursor reset to null the scan starts back at the head.
        const tick3 = await runApprovalStatusReconcilerTick(db, {
          maxCandidates: 2,
          resumeAfter: tick2.nextScanKey,
        });
        expect(tick3.scanned).toBe(2);
        expect(tick3.nextScanKey).toBe("SUP-43");
      });
    });

    describe("pending candidate recovery (SUP-14602)", () => {
      const STABLE_DIFF = [
        { filename: "server/src/a.ts", sha: "blobaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", status: "modified" },
      ];

      function pendingCandidatesState() {
        return {
          status: "completed",
          completedStageIds: [APPROVAL_STAGE_ID],
          lastDecisionOutcome: "approved",
          currentStageId: null,
          currentParticipant: null,
          returnAssignee: null,
          // The approval transition was skipped:ambiguous — no publishedHeadSha,
          // but the per-candidate approval-time heads survived.
          approvalStatus: {
            skipReason: "skipped:ambiguous",
            certifiedAt: APPROVED_AT,
            pendingCandidates: [
              { owner: "TEA-Core", repo: "paperclip", number: 42, headShaAtApproval: APPROVED_HEAD },
              { owner: "TEA-Core", repo: "paperclip", number: 43, headShaAtApproval: MOVED_HEAD },
            ],
          },
        };
      }

      it("republishes the surviving candidate's approved head when ambiguity resolves to exactly one open PR", async () => {
        const issueId = await insertIssue({ executionState: pendingCandidatesState() });
        await insertDecision(issueId);
        await insertMention(issueId, { number: 42, state: "open" });
        await insertMention(issueId, { number: 43, state: "closed" });
        await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: PR_43_URL, body: CLOSED_43_BODY },
          { url: APPROVED_DIFF_URL, body: { status: "ahead", ahead_by: 1, files: STABLE_DIFF } },
          { url: LIVE_DIFF_URL, body: { status: "ahead", ahead_by: 1, files: STABLE_DIFF } },
          { url: POST_STATUS_URL, body: { id: 12345 } },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.scanned).toBe(1);
        expect(summary.republished).toBe(1);
        expect(summary.failed).toBe(0);
        expect(Object.keys(summary.skipped)).toEqual([]);
        const calls = postStatusCalls();
        expect(calls).toHaveLength(1);
        expect(calls[0]![0]).toBe(POST_STATUS_URL);
        expect(postStatusBodies()[0]).toMatchObject({
          state: "success",
          context: PAPERCLIP_APPROVED,
        });

        // The recovery persisted publishedHeadSha for the certified head so
        // the normal path takes over from here.
        const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
        const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
        expect(approvalStatus.publishedHeadSha).toBe(NEW_HEAD);
      });

      it("refuses recovery when the surviving candidate's diff-vs-base changed in substance (zero writes)", async () => {
        const issueId = await insertIssue({ executionState: pendingCandidatesState() });
        await insertDecision(issueId);
        await insertMention(issueId, { number: 42, state: "open" });
        await insertMention(issueId, { number: 43, state: "closed" });
        await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: PR_43_URL, body: CLOSED_43_BODY },
          {
            url: APPROVED_DIFF_URL,
            body: {
              status: "ahead",
              ahead_by: 1,
              files: [{ filename: "server/src/a.ts", sha: "blob0000000000000000000000000000000000000000000000000001", status: "modified" }],
            },
          },
          {
            url: LIVE_DIFF_URL,
            body: {
              status: "ahead",
              ahead_by: 2,
              files: [{ filename: "server/src/a.ts", sha: "blob0000000000000000000000000000000000000000000000000002", status: "modified" }],
            },
          },
          { url: COMMENT_LIST_URL, body: [] },
          { url: COMMENT_POST_URL, body: { id: 9001 } },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.republished).toBe(0);
        expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
        expect(summary.voidWarnings).toBe(1);
        expect(postStatusCalls()).toHaveLength(0);

        // No publishedHeadSha was persisted — the card stays unrecovered.
        const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
        const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
        expect(approvalStatus.publishedHeadSha).toBeUndefined();
      });

      it("refuses recovery while more than one pending candidate is still open (zero writes)", async () => {
        const issueId = await insertIssue({ executionState: pendingCandidatesState() });
        await insertDecision(issueId);
        await insertMention(issueId, { number: 42, state: "open" });
        // Stale cached state: #43 is cached closed but is in fact still open.
        await insertMention(issueId, { number: 43, state: "closed" });

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: PR_43_URL, body: OPEN_43_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.republished).toBe(0);
        expect(summary.skipped["guard-a:ambiguity-unresolved"]).toBe(1);
        expect(postStatusCalls()).toHaveLength(0);
      });

      it("refuses recovery when a pending candidate's live state is unverifiable (zero writes)", async () => {
        const issueId = await insertIssue({ executionState: pendingCandidatesState() });
        await insertDecision(issueId);
        await insertMention(issueId, { number: 42, state: "open" });
        await insertMention(issueId, { number: 43, state: "closed" });

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: PR_43_URL, ok: false, status: 500, body: { message: "server error" } },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.republished).toBe(0);
        expect(summary.skipped["guard-a:ambiguity-unresolved"]).toBe(1);
        expect(postStatusCalls()).toHaveLength(0);
      });

      it("refuses recovery when no pending candidate is open or matches the live target (zero writes)", async () => {
        const issueId = await insertIssue({
          executionState: {
            ...pendingCandidatesState(),
            approvalStatus: {
              skipReason: "skipped:ambiguous",
              certifiedAt: APPROVED_AT,
              pendingCandidates: [
                { owner: "TEA-Core", repo: "paperclip", number: 43, headShaAtApproval: APPROVED_HEAD },
                { owner: "TEA-Core", repo: "paperclip", number: 44, headShaAtApproval: MOVED_HEAD },
              ],
            },
          },
        });
        await insertDecision(issueId);
        // The only open linked PR (#42) was never an approval candidate: the
        // candidates are #43 (closed) and #44 (merged).
        await insertMention(issueId, { number: 42, state: "open" });
        await insertMention(issueId, { number: 43, state: "closed" });
        await insertMention(issueId, { number: 44, state: "closed" });

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: PR_43_URL, body: CLOSED_43_BODY },
          { url: PR_44_URL, body: MERGED_44_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.republished).toBe(0);
        expect(summary.skipped["guard-a:candidate-resolved"]).toBe(1);
        expect(postStatusCalls()).toHaveLength(0);
      });

      it("refuses recovery when the only open pending candidate is not the live target PR (zero writes)", async () => {
        // The live target (#42) was never an approval-time candidate, but
        // candidate #43 is still open. Guard A must not pair #43's certified
        // head with #42's live diff — that would compare two different PRs
        // and could post a misleading void warning on #42.
        const issueId = await insertIssue({
          executionState: {
            ...pendingCandidatesState(),
            approvalStatus: {
              skipReason: "skipped:ambiguous",
              certifiedAt: APPROVED_AT,
              pendingCandidates: [
                { owner: "TEA-Core", repo: "paperclip", number: 43, headShaAtApproval: APPROVED_HEAD },
                { owner: "TEA-Core", repo: "paperclip", number: 44, headShaAtApproval: MOVED_HEAD },
              ],
            },
          },
        });
        await insertDecision(issueId);
        await insertMention(issueId, { number: 42, state: "open" });
        // Stale cached state: #43 is cached closed but is in fact still open.
        await insertMention(issueId, { number: 43, state: "closed" });
        await insertMention(issueId, { number: 44, state: "closed" });

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: PR_43_URL, body: OPEN_43_BODY },
          { url: PR_44_URL, body: MERGED_44_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.republished).toBe(0);
        expect(summary.skipped["guard-a:candidate-not-target"]).toBe(1);
        expect(postStatusCalls()).toHaveLength(0);

        // No publishedHeadSha was persisted — the card stays unrecovered.
        const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
        const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
        expect(approvalStatus.publishedHeadSha).toBeUndefined();
      });

      it("refuses recovery when the surviving candidate has no persisted head anchor (zero writes)", async () => {
        const issueId = await insertIssue({
          executionState: {
            ...pendingCandidatesState(),
            approvalStatus: {
              skipReason: "skipped:ambiguous",
              certifiedAt: APPROVED_AT,
              pendingCandidates: [
                { owner: "TEA-Core", repo: "paperclip", number: 42, headShaAtApproval: null },
                { owner: "TEA-Core", repo: "paperclip", number: 43, headShaAtApproval: MOVED_HEAD },
              ],
            },
          },
        });
        await insertDecision(issueId);
        await insertMention(issueId, { number: 42, state: "open" });
        await insertMention(issueId, { number: 43, state: "closed" });
        await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: PR_43_URL, body: CLOSED_43_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.republished).toBe(0);
        expect(summary.skipped["guard-a:no-approved-head"]).toBe(1);
        expect(postStatusCalls()).toHaveLength(0);
      });

      it("performs zero writes on the re-run after a successful recovery republish", async () => {
        const issueId = await insertIssue({ executionState: pendingCandidatesState() });
        await insertDecision(issueId);
        await insertMention(issueId, { number: 42, state: "open" });
        await insertMention(issueId, { number: 43, state: "closed" });
        await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: PR_43_URL, body: CLOSED_43_BODY },
          { url: APPROVED_DIFF_URL, body: { status: "ahead", ahead_by: 1, files: STABLE_DIFF } },
          { url: LIVE_DIFF_URL, body: { status: "ahead", ahead_by: 1, files: STABLE_DIFF } },
          { url: POST_STATUS_URL, body: { id: 12345 } },
          // SUP-17274: the first tick's republish heals the stamp and re-arms it;
          // the armed armOutcome persisted here is what keeps the re-run below
          // at zero writes.
          { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
        ]);

        const first = await runApprovalStatusReconcilerTick(db);
        expect(first.republished).toBe(1);
        expect(first.rearmed).toBe(1);

        const callsBeforeSecondTick = mockGhFetch.mock.calls.length;
        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          {
            url: COMBINED_STATUS_URL,
            body: {
              state: "success",
              statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }],
            },
          },
        ]);

        const second = await runApprovalStatusReconcilerTick(db);

        expect(second.republished).toBe(0);
        expect(second.skipped["already-success"]).toBe(1);
        // Zero writes on the re-run — and the pending-candidate walk is no
        // longer needed now that publishedHeadSha is persisted.
        const secondTickUrls = mockGhFetch.mock.calls
          .slice(callsBeforeSecondTick)
          .map((call) => String(call[0]));
        expect(secondTickUrls).not.toContain(PR_43_URL);
        expect(postStatusCalls()).toHaveLength(1);
      });
    });
  });

  describe("SUP-17274: re-arm a healed stamp whose decision-time arm never succeeded", () => {
    it("an already-success head with no recorded armOutcome is re-armed once, persists armOutcome + armReattempt, and posts the [Merge-arming] comment", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        {
          url: COMBINED_STATUS_URL,
          body: { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] },
        },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["already-success"]).toBe(1);
      expect(summary.republished).toBe(0);
      expect(summary.rearmed).toBe(1);
      expect(summary.rearmDetails[0]).toContain("SUP-42");
      expect(summary.rearmDetails[0]).toContain("armed:");

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect((approvalStatus.armOutcome as { kind: string }).kind).toBe("armed");
      expect(approvalStatus.armReattempt).toMatchObject({ headSha: NEW_HEAD, attempts: 1 });

      const comments = await db
        .select({ body: issueComments.body, authorType: issueComments.authorType })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain("[Merge-arming]");
      expect(comments[0]!.body).toContain("armed:");
      expect(comments[0]!.authorType).toBe("system");
    });

    it.each([0, 1, 2])("returns each re-arm slot refused by a current child-only attribution after %s prior attempts", async (priorAttempts) => {
      const issueId = await insertIssue({ executionState: approvedState({
        approvalStatus: {
          publishedHeadSha: NEW_HEAD, publishedAt: APPROVED_AT,
          armReattempt: { headSha: NEW_HEAD, attempts: priorAttempts, at: APPROVED_AT },
        },
      }) });
      await insertDecision(issueId);
      await insertMention(issueId);
      const ancestorId = await insertIssue({ identifier: "SUP-900", status: "backlog", executionState: {} });
      const [proof] = await db.insert(issueChildCarrierAttributions).values({
        companyId, childIssueId: issueId, ancestorIssueId: ancestorId, provider: "github",
        owner: "tea-core", repo: "paperclip", pullRequestNumber: 42,
        branchName: "SUP-42-branch", headSha: NEW_HEAD, commitShas: [NEW_HEAD],
        writtenByActorType: "system", writtenByActorId: "system:child-carrier-attribution",
      }).returning();
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      for (let tick = 0; tick < 4; tick += 1) {
        const summary = await runApprovalStatusReconcilerTick(db);
        expect(summary.rearmDetails).toHaveLength(1);
        expect(summary.rearmDetails[0]).toContain("child-carrier-attribution");
        const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(row!.executionState?.approvalStatus).toMatchObject({
          armReattempt: { headSha: NEW_HEAD, attempts: priorAttempts },
          armOutcome: { kind: "skipped" },
        });
      }
      expect(mockGhFetch.mock.calls.filter(([url]) => url === GRAPHQL_URL)).toEqual([]);
      await db.delete(issueChildCarrierAttributions).where(eq(issueChildCarrierAttributions.id, proof!.id));
      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.rearmDetails[0]).toContain("armed:");
      expect(mockGhFetch.mock.calls.filter(([url]) => url === GRAPHQL_URL)).toHaveLength(1);
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(row!.executionState?.approvalStatus).toMatchObject({ armReattempt: { headSha: NEW_HEAD, attempts: priorAttempts + 1 } });
    });

    const RELEASE_STATUS = {
      id: 7001,
      context: PAPERCLIP_APPROVED,
      state: "success",
      description: `released by user:u1 for ${NEW_HEAD}: stamp cannot be published`,
    };
    const graphqlCalls = () => mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL);

    it("SUP-20772: a board-release success on a card with no certified delivery does not re-arm the merge", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "success", statuses: [RELEASE_STATUS] } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["already-success"]).toBeUndefined();
      expect(summary.rearmed).toBe(0);
      expect(graphqlCalls()).toHaveLength(0);
    });

    it("SUP-20772: a board-release success on a certified card at its certified head, confirmed by the publisher, re-arms bound to that head", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);
      await certifyIssue(issueId);
      await confirmRelease(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "success", statuses: [RELEASE_STATUS] } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["already-success"]).toBe(1);
      expect(summary.rearmed).toBe(1);
      const mutations = graphqlCalls().map((call) => String(JSON.parse(String((call[1] as RequestInit).body)).query));
      expect(mutations).toHaveLength(1);
      expect(mutations[0]).toContain(`expectedHeadOid: "${NEW_HEAD}"`);
    });

    // Round 8/9: CI accepts a release only beside the control plane's marker; the reconciler writes a lost one again,
    // judging an existing marker by its creator as CI does.
    const markerPosts = () => postStatusCalls().filter((call) => JSON.parse(String((call[1] as RequestInit).body)).context === "paperclip/release-confirmed");
    const LIST_STATUS_URL = `https://api.github.com/repos/TEA-Core/paperclip/commits/${NEW_HEAD}/statuses?per_page=100`;
    const CONTROL_PLANE = { id: 317012809, login: "tea-core[bot]" };
    const marker = (creator: { id: number; login: string }) => ({ id: 7002, context: "paperclip/release-confirmed", state: "success", description: "confirms status 7001", creator });
    async function tickWithMarkers(listed: unknown[], confirm = true) {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);
      await certifyIssue(issueId);
      if (confirm) await confirmRelease(issueId);
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "success", statuses: [RELEASE_STATUS] } },
        { url: LIST_STATUS_URL, body: listed },
        { url: POST_STATUS_URL, body: { id: 7003 } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);
      await runApprovalStatusReconcilerTick(db);
    }

    it("round 8: re-writes the CI confirmation marker of a confirmed release when the head does not show it", async () => {
      await tickWithMarkers([]);

      expect(markerPosts()).toHaveLength(1);
      expect(JSON.parse(String((markerPosts()[0]![1] as RequestInit).body))).toMatchObject({
        state: "success", context: "paperclip/release-confirmed", description: "confirms status 7001",
      });
    });

    it("round 8: writes no second marker when the control plane's own marker is already on the head", async () => {
      await tickWithMarkers([marker(CONTROL_PLANE)]);

      expect(markerPosts()).toEqual([]);
    });

    it("round 9: a marker-named status from anyone but the control plane does not suppress the repair", async () => {
      await tickWithMarkers([marker({ id: 42, login: "fleet-only[bot]" })]);

      expect(markerPosts()).toHaveLength(1);
    });

    it("round 8: writes no marker for a release the card never confirmed", async () => {
      await tickWithMarkers([], false);

      expect(markerPosts()).toEqual([]);
    });

    it("SUP-20772: a board-release success whose confirmation was never recorded does not re-arm", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);
      await certifyIssue(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "success", statuses: [RELEASE_STATUS] } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.rearmed).toBe(0);
      expect(graphqlCalls()).toHaveLength(0);
    });

    it("SUP-20772: a newer release status than the confirmed one (a duplicate whose answer was lost) is not consumed", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);
      await certifyIssue(issueId);
      await confirmRelease(issueId, "7001");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "success", statuses: [{ ...RELEASE_STATUS, id: 7002 }] } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.rearmed).toBe(0);
      expect(graphqlCalls()).toHaveLength(0);
    });

    it("SUP-20772: the arm is bound to the verified head, so a head that moves to an uncertified one afterwards is refused by GitHub, not armed", async () => {
      const MOVED_HEAD = "f".repeat(40);
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);
      await certifyIssue(issueId);
      await confirmRelease(issueId);
      let live = NEW_HEAD;
      let statusReads = 0;
      // GitHub's head check: a mutation naming a head other than the live one is refused.
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        const respond = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
        if (url === PR_URL) return respond({ ...OPEN_PR_BODY, head: { ...OPEN_PR_BODY.head, sha: live } });
        if (url === COMBINED_STATUS_URL) {
          // The head moves right after the arm boundary's own read of the stamp (the second one) and before the arm.
          statusReads += 1;
          const body = respond({ state: "success", statuses: [RELEASE_STATUS] });
          if (statusReads === 2) live = MOVED_HEAD;
          return body;
        }
        if (url === GRAPHQL_URL) {
          const query = String(JSON.parse(String(init?.body)).query);
          const expected = /expectedHeadOid: "([0-9a-f]+)"/.exec(query)?.[1];
          if (expected !== undefined && expected !== live) return respond({ errors: [{ message: "Head branch was modified" }] });
          return respond(GRAPHQL_ARM_OK_BODY);
        }
        throw new Error(`unmocked ghFetch URL: ${url}`);
      });

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.rearmDetails.join("\n")).not.toContain("armed: Auto-merge enabled");
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect((approvalStatus.armOutcome as { kind?: string } | undefined)?.kind).toBe("failed");
      expect(graphqlCalls().every((call) => String(JSON.parse(String((call[1] as RequestInit).body)).query).includes(`expectedHeadOid: "${NEW_HEAD}"`))).toBe(true);
    });

    // Round 9 (R7-AUTH): the card's authority is read again around the enable call on the same head.
    describe("an approval revoked on the same head", () => {
      async function seedAndTick(opts: { revokeOn: "enable" | "first-attempt-502" }) {
        const issueId = await insertIssue();
        await insertDecision(issueId);
        await insertMention(issueId);
        await certifyIssue(issueId);
        await confirmRelease(issueId);
        let enables = 0;
        const respond = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body }) as unknown as Response;
        const revoke = () => db.update(issueExecutionDecisions).set({ outcome: "changes_requested" }).where(eq(issueExecutionDecisions.issueId, issueId));
        mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url === PR_URL) return respond(OPEN_PR_BODY);
          if (url === COMBINED_STATUS_URL) return respond({ state: "success", statuses: [RELEASE_STATUS] });
          if (url === GRAPHQL_URL) {
            const query = String(JSON.parse(String(init?.body)).query);
            if (query.includes("disablePullRequestAutoMerge")) {
              return respond({ data: { disablePullRequestAutoMerge: { clientMutationId: "m" } } });
            }
            if (query.includes("dequeuePullRequest")) {
              return respond({ data: { dequeuePullRequest: { clientMutationId: "m" } } });
            }
            enables += 1;
            await revoke();
            return opts.revokeOn === "first-attempt-502" ? respond({}, false, 502) : respond(GRAPHQL_ARM_OK_BODY);
          }
          throw new Error(`unmocked ghFetch URL: ${url}`);
        });
        const summary = await runApprovalStatusReconcilerTick(db);
        return { issueId, summary, enables: () => enables, queries: () => graphqlCalls().map((call) => String(JSON.parse(String((call[1] as RequestInit).body)).query)) };
      }

      it("is taken back when it is revoked while the enable call is in flight", async () => {
        const { summary, queries } = await seedAndTick({ revokeOn: "enable" });

        expect(queries().some((q) => q.includes("disablePullRequestAutoMerge"))).toBe(true);
        expect(summary.rearmDetails.join("\n")).toContain("authority-revoked");
        expect(summary.rearmDetails.join("\n")).not.toContain("armed: Auto-merge enabled");
      });

      it("stops retries without abandoning a possibly accepted arm", async () => {
        const { issueId, enables, queries } = await seedAndTick({ revokeOn: "first-attempt-502" });

        expect(enables()).toBe(1);
        const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
        const state = row?.executionState;
        const approval = state && typeof state === "object" && "approvalStatus" in state ? state.approvalStatus : null;
        expect(approval).toMatchObject({ armOutcome: { kind: "failed" } });
        if (approval && typeof approval === "object" && "autoMergeDisarm" in approval && approval.autoMergeDisarm) {
          expect(approval.autoMergeDisarm).toMatchObject({ headSha: NEW_HEAD, number: 42 });
        } else {
          expect(queries().some((query) => query.includes("disablePullRequestAutoMerge"))).toBe(true);
        }
      });
    });

    // Round 13: the real reconciler tick (real database, real re-arm path, only the provider boundary faked) against the
    // revocation matrix release assurance applies: 4 ways of revoking the authority x 2 moments (at the final accepted
    // enable write, and before a transient retry). A revoked authority must never leave an accepted arm in force.
    describe("the revocation matrix through the real re-arm path (4 revocations x 2 moments)", () => {
      const revocations: Array<[string, (ctx: { issueId: string; agentId: string }) => Promise<void>]> = [
        ["the decision row becomes changes_requested", async ({ issueId }) => {
          await db.update(issueExecutionDecisions).set({ outcome: "changes_requested" }).where(eq(issueExecutionDecisions.issueId, issueId));
        }],
        ["the card's last decision outcome changes", async ({ issueId }) => {
          const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
          await db.update(issues).set({ executionState: { ...(row!.executionState as object), lastDecisionOutcome: "changes_requested" } }).where(eq(issues.id, issueId));
        }],
        ["the certificate is removed", async ({ issueId }) => {
          const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
          const state = row!.executionState as { approvalStatus: Record<string, unknown> };
          const { finalDelivery: _removed, ...rest } = state.approvalStatus;
          await db.update(issues).set({ executionState: { ...state, approvalStatus: rest } }).where(eq(issues.id, issueId));
        }],
        ["the decider is terminated", async ({ agentId }) => {
          await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, agentId));
        }],
      ];
      for (const [label, revoke] of revocations) {
        for (const moment of ["enable", "retry"] as const) {
          it(`${label}, at ${moment === "enable" ? "the final accepted enable" : "a transient retry"}`, async () => {
            const agentId = randomUUID();
            await insertAgent(agentId, "Decider");
            const issueId = await insertIssue();
            await insertDecision(issueId, { actorAgentId: agentId, actorUserId: null });
            await insertMention(issueId);
            await certifyIssue(issueId);
            await confirmRelease(issueId);
            let enables = 0;
            let directMerges = 0;
            const respond = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body }) as unknown as Response;
            mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
              if (url === PR_URL) return respond(OPEN_PR_BODY);
              if (url === COMBINED_STATUS_URL) return respond({ state: "success", statuses: [RELEASE_STATUS] });
              if (url === GRAPHQL_URL) {
                const query = String(JSON.parse(String(init?.body)).query);
                if (query.includes("disablePullRequestAutoMerge")) {
                  return respond({ data: { disablePullRequestAutoMerge: { clientMutationId: "m" } } });
                }
                if (query.includes("dequeuePullRequest")) {
                  return respond({ data: { dequeuePullRequest: { clientMutationId: "m" } } });
                }
                if (query.includes("mergePullRequest")) { directMerges += 1; return respond({ data: {} }); }
                enables += 1;
                await revoke({ issueId, agentId });
                return moment === "retry" ? respond({}, false, 502) : respond(GRAPHQL_ARM_OK_BODY);
              }
              throw new Error(`unmocked ghFetch URL: ${url}`);
            });

            const summary = await runApprovalStatusReconcilerTick(db);

            const details = summary.rearmDetails.join("\n");
            const queries = graphqlCalls().map((call) => String(JSON.parse(String((call[1] as RequestInit).body)).query));
            expect(details).not.toContain("armed: Auto-merge enabled");
            expect(directMerges).toBe(0);
            if (moment === "enable") {
              // The enable was accepted, so the arm is taken back and the record of it is gone.
              expect(details).toContain("authority-revoked");
              expect(queries.some((q) => q.includes("disablePullRequestAutoMerge"))).toBe(true);
            } else {
              // This retry never reached the provider; its earlier 502 is still uncertain.
              expect(enables).toBe(1);
            }
            const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
            const state = row?.executionState;
            const approval = state && typeof state === "object" && "approvalStatus" in state ? state.approvalStatus : null;
            const record = approval && typeof approval === "object" && "autoMergeDisarm" in approval ? approval.autoMergeDisarm : undefined;
            if (moment === "enable") {
              expect(record).toBeUndefined();
            } else if (record) {
              expect(record).toMatchObject({ headSha: NEW_HEAD, number: 42 });
            } else {
              expect(queries.some((query) => query.includes("disablePullRequestAutoMerge"))).toBe(true);
            }
          });
        }
      }
    });

    it("an already-success head with a recorded armed armOutcome is not re-armed (no arm actuator I/O)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: {
            publishedHeadSha: NEW_HEAD,
            publishedAt: APPROVED_AT,
            armOutcome: { kind: "armed", message: "armed: Auto-merge enabled for TEA-Core/paperclip#42", at: APPROVED_AT },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        {
          url: COMBINED_STATUS_URL,
          body: { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] },
        },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["already-success"]).toBe(1);
      expect(summary.rearmed).toBe(0);
      expect(summary.rearmDetails).toHaveLength(0);
      const graphqlCalls = mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL);
      expect(graphqlCalls).toHaveLength(0);
    });

    it("a failed decision-time armOutcome is re-attempted on the post-publish path and the failure is persisted (fail-safe)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: {
            publishedHeadSha: NEW_HEAD,
            publishedAt: APPROVED_AT,
            armOutcome: { kind: "failed", message: "failed:HTTP 502 Bad Gateway", at: APPROVED_AT },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await certifyIssue(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12345 } },
        { url: GRAPHQL_URL, ok: false, status: 403, body: { errors: [{ message: "HTTP 403" }] } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      // The stamp still republishes; the re-arm failure must not fail the tick.
      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.rearmed).toBe(1);
      expect(summary.rearmDetails[0]).toContain("failed:");

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect((approvalStatus.armOutcome as { kind: string }).kind).toBe("failed");
      expect(approvalStatus.armReattempt).toMatchObject({ headSha: NEW_HEAD, attempts: 1 });

      const comments = await db
        .select({ body: issueComments.body })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(comments.map((c) => c.body)).toEqual([expect.stringMatching(/^\[Merge-arming\] failed:/)]);
    });

    it("the per-head re-arm cap suppresses further attempts on the same head", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: {
            publishedHeadSha: NEW_HEAD,
            publishedAt: APPROVED_AT,
            armOutcome: { kind: "failed", message: "failed:HTTP 502 Bad Gateway", at: APPROVED_AT },
            armReattempt: { headSha: NEW_HEAD, attempts: 3, at: APPROVED_AT },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        {
          url: COMBINED_STATUS_URL,
          body: { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] },
        },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["already-success"]).toBe(1);
      expect(summary.rearmed).toBe(0);
      const graphqlCalls = mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL);
      expect(graphqlCalls).toHaveLength(0);
    });

    it("a moved live head resets the per-head re-arm counter", async () => {
      // The cap was exhausted on the OLD head (APPROVED_HEAD); the live head is
      // NEW_HEAD with a healed stamp — a fresh head starts a fresh counter.
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: {
            publishedHeadSha: NEW_HEAD,
            publishedAt: APPROVED_AT,
            armOutcome: { kind: "failed", message: "failed:HTTP 502 Bad Gateway", at: APPROVED_AT },
            armReattempt: { headSha: APPROVED_HEAD, attempts: 3, at: APPROVED_AT },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        {
          url: COMBINED_STATUS_URL,
          body: { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] },
        },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["already-success"]).toBe(1);
      expect(summary.rearmed).toBe(1);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.armReattempt).toMatchObject({ headSha: NEW_HEAD, attempts: 1 });
    });

    it("mergeArmingEnabled=false suppresses the re-arm (the decision-door gate)", async () => {
      await db.update(companies).set({ mergeArmingEnabled: false }).where(eq(companies.id, companyId));
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        {
          url: COMBINED_STATUS_URL,
          body: { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] },
        },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["already-success"]).toBe(1);
      expect(summary.rearmed).toBe(0);
      const graphqlCalls = mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL);
      expect(graphqlCalls).toHaveLength(0);
    });

    it("AC#5 regression (631 shape): a decision-time head_unresolvable refusal is backfilled, republished, AND re-armed in one tick", async () => {
      // The first publish was refused at decision time (no anchor persisted —
      // the arm never ran); the stamp was later healed on the live head. The
      // tick must recover the anchor from the timeline, publish, and re-arm.
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: {
            approvedHeadSha: null,
            publishedHeadSha: null,
            publishSkipped: {
              reason: "status:skipped:head_unresolvable: pr_error: HTTP 500",
              headSha: null,
              at: APPROVED_AT,
            },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_SAME_HEAD_BODY },
        { url: POST_STATUS_URL, body: { id: 12348 } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(1);
      expect(summary.backfilled).toBe(1);
      expect(summary.rearmed).toBe(1);
      expect(Object.keys(summary.skipped)).toEqual([]);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBe(NEW_HEAD);
      expect(approvalStatus.publishedHeadSha).toBe(NEW_HEAD);
      expect((approvalStatus.armOutcome as { kind: string }).kind).toBe("armed");
      expect(approvalStatus.armReattempt).toMatchObject({ headSha: NEW_HEAD, attempts: 1 });
    });

    it("returns the reserved re-arm slot when child attribution appears only after backfill publication", async () => {
      const issueId = await insertIssue({ executionState: approvedState({
        approvalStatus: {
          approvedHeadSha: null, publishedHeadSha: null,
          publishSkipped: { reason: "status:skipped:head_unresolvable: pr_error: HTTP 500", headSha: null, at: APPROVED_AT },
        },
      }) });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");
      const ancestorId = await insertIssue({ identifier: "SUP-900", status: "backlog", executionState: {} });
      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_SAME_HEAD_BODY },
        { url: POST_STATUS_URL, body: { id: 12348 } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);
      const provider = mockGhFetch.getMockImplementation()!;
      let pullReads = 0;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === PR_URL && ++pullReads === 3) {
          await db.insert(issueChildCarrierAttributions).values({
            companyId, childIssueId: issueId, ancestorIssueId: ancestorId, provider: "github",
            owner: "tea-core", repo: "paperclip", pullRequestNumber: 42,
            branchName: "some-branch-name", headSha: NEW_HEAD, commitShas: [NEW_HEAD],
            writtenByActorType: "system", writtenByActorId: "system:child-carrier-attribution",
          });
        }
        return provider(url, init);
      });

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.backfilled).toBe(1);
      expect(summary.republished).toBe(1);
      expect(summary.rearmDetails[0]).toContain("child-carrier-attribution");
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(row!.executionState?.approvalStatus).toMatchObject({
        publishedHeadSha: NEW_HEAD,
        armOutcome: { kind: "skipped" },
        armReattempt: { headSha: NEW_HEAD, attempts: 0 },
      });
      expect(mockGhFetch.mock.calls.filter(([url]) => url === GRAPHQL_URL)).toEqual([]);
    });

    it("a force-push that lands between scan and the arm-boundary re-check suppresses the re-arm (finding: stale-live-head-authorization-race)", async () => {
      // The call-site reads /pulls/42 and sees NEW_HEAD (the head that carries
      // the stamp). By the time the arm-boundary guard re-reads /pulls/42, the
      // head has force-pushed to MOVED_HEAD. arming an UNSTAMPED new head would
      // violate the "queue only stamped heads" invariant, so the re-arm must be
      // suppressed WITHOUT reserving a slot (no arm I/O, no counter write).
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await insertMention(issueId);

      const movedPrBody = { ...OPEN_PR_BODY, head: { ref: "SUP-42-branch", sha: MOVED_HEAD } };
      let pullsReads = 0;
      mockGhFetch.mockImplementation(async (url: string) => {
        if (url === PR_URL) {
          pullsReads += 1;
          // Call-site read -> NEW_HEAD (stamped). Arm-boundary re-read -> MOVED_HEAD.
          const body = pullsReads === 1 ? OPEN_PR_BODY : movedPrBody;
          return { ok: true, status: 200, json: async () => body } as unknown as Response;
        }
        if (url === COMBINED_STATUS_URL) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] }),
          } as unknown as Response;
        }
        throw new Error(`unmocked ghFetch URL: ${url}`);
      });

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["already-success"]).toBe(1);
      expect(summary.rearmed).toBe(0);
      expect(summary.rearmDetails).toHaveLength(0);
      // The actuator was never reached: no arming I/O.
      const graphqlCalls = mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL);
      expect(graphqlCalls).toHaveLength(0);
      // No slot was consumed: the per-head counter was never written.
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.armReattempt).toBeUndefined();
    });

    it("the per-head cap holds under concurrent ticks: with attempts at cap-1, two parallel ticks arm exactly once (finding: retry-cap-not-concurrency-safe)", async () => {
      // armReattempt.attempts = 2 (= MAX_REARM_ATTEMPTS_PER_HEAD - 1). Two ticks
      // run in parallel; both pass the read-side pre-check (2 < 3), but only one
      // reservation can claim the 3rd slot — the other sees attempts = 3 once the
      // first reservation commits and suppresses. Exactly one arm, and the
      // counter lands at exactly 3 (not 4).
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: {
            publishedHeadSha: NEW_HEAD,
            publishedAt: APPROVED_AT,
            armOutcome: { kind: "failed", message: "failed:HTTP 502 Bad Gateway", at: APPROVED_AT },
            armReattempt: { headSha: NEW_HEAD, attempts: 2, at: APPROVED_AT },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      await Promise.all([runApprovalStatusReconcilerTick(db), runApprovalStatusReconcilerTick(db)]);

      // Exactly one arm I/O across both ticks.
      const graphqlCalls = mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL);
      expect(graphqlCalls).toHaveLength(1);
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.armReattempt).toMatchObject({ headSha: NEW_HEAD, attempts: 3 });
    });

    it("a take-back record on the card refuses the arm without spending a re-arm slot: four ticks later the card is still re-armed once the record is gone", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: {
            publishedHeadSha: NEW_HEAD,
            publishedAt: APPROVED_AT,
            armOutcome: { kind: "failed", message: "failed:HTTP 502 Bad Gateway", at: APPROVED_AT },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await recordPendingAutoMergeDisarm(db, companyId, issueId, {
        owner: "TEA-Core", repo: "paperclip", number: 42, nodeId: "PR_node_42", headSha: NEW_HEAD, reason: "held",
        since: new Date().toISOString(), attempts: 0, lastError: null, state: "in_flight", token: "held",
      });

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] } },
        { url: GRAPHQL_URL, body: GRAPHQL_ARM_OK_BODY },
      ]);

      // A fresh in-flight record is left alone by the tick's disarm sweep (a pending one would be disabled and cleared first).
      for (let tick = 0; tick < 4; tick += 1) {
        const summary = await runApprovalStatusReconcilerTick(db);
        expect(summary.rearmed).toBe(1);
        expect(summary.rearmDetails[0]).toContain("skipped:arm-in-progress");
      }
      expect(mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL)).toHaveLength(0);
      const readAttempts = async () => {
        const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
        const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
        return (approvalStatus.armReattempt as { attempts: number }).attempts;
      };
      expect(await readAttempts()).toBe(0);

      await clearAutoMergeDisarmRecord(db, companyId, issueId);
      const summary = await runApprovalStatusReconcilerTick(db);
      expect(summary.rearmDetails[0]).toContain("armed:");
      expect(mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL)).toHaveLength(1);
      expect(await readAttempts()).toBe(1);
    });

    it("a recorded skipped:already-queued armOutcome is terminal, equivalent to armed — not re-armed (finding: already-queued-retried)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: {
            publishedHeadSha: NEW_HEAD,
            publishedAt: APPROVED_AT,
            armOutcome: {
              kind: "skipped",
              message: "skipped:already-queued: TEA-Core/paperclip#42 already queued to merge",
              at: APPROVED_AT,
            },
          },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["already-success"]).toBe(1);
      expect(summary.rearmed).toBe(0);
      expect(summary.rearmDetails).toHaveLength(0);
      // No arm I/O and no slot write: the merge is already queued.
      const graphqlCalls = mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL);
      expect(graphqlCalls).toHaveLength(0);
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.armReattempt).toBeUndefined();
      expect((approvalStatus.armOutcome as { kind: string }).kind).toBe("skipped");
    });
  });

  describe("draft-cached mention anchored on publishedHeadSha only", () => {
    it.each([
      ["approvedHeadSha absent", {}],
      ["approvedHeadSha empty", { approvedHeadSha: "" }],
    ])("re-publishes a cached draft mention when the live PR is ready on the same head (%s)", async (_label, extra) => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: NEW_HEAD, publishedAt: APPROVED_AT, ...extra },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId, { draft: true });
      await certifyIssue(issueId);

      installRoutes([
        { url: PR_URL, body: { ...OPEN_PR_BODY, draft: false } },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12348 } },
      ]);

      const first = await runApprovalStatusReconcilerTick(db);

      expect(first.scanned).toBe(1);
      expect(first.republished).toBe(1);
      expect(first.failed).toBe(0);
      expect(postStatusCalls()).toHaveLength(1);
      expect(postStatusBodies()[0]).toMatchObject({ state: "success", context: PAPERCLIP_APPROVED });

      installRoutes([
        { url: PR_URL, body: { ...OPEN_PR_BODY, draft: false } },
        {
          url: COMBINED_STATUS_URL,
          body: { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] },
        },
      ]);

      const second = await runApprovalStatusReconcilerTick(db);

      expect(second.scanned).toBe(1);
      expect(second.republished).toBe(0);
      expect(second.skipped["already-success"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(1);
    });

    it("refuses to publish or arm when the live PR is still a draft", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { publishedHeadSha: NEW_HEAD, publishedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId, { draft: true });

      installRoutes([{ url: PR_URL, body: { ...OPEN_PR_BODY, draft: true } }]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.scanned).toBe(1);
      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["live-draft"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL)).toHaveLength(0);
    });

    it.each([
      ["absent", {}],
      ["empty", { approvedHeadSha: "", publishedHeadSha: "" }],
    ])("does not select a cached draft mention when neither head anchor is set (%s)", async (_label, approvalStatus) => {
      const issueId = await insertIssue({ executionState: approvedState({ approvalStatus }) });
      await insertDecision(issueId);
      await insertMention(issueId, { draft: true });

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.scanned).toBe(0);
      expect(summary.republished).toBe(0);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it.each(["closed", "merged"])(
      "does not select a %s cached mention even with an anchor and a workspace",
      async (state) => {
        const issueId = await insertIssue({
          executionState: approvedState({
            approvalStatus: { publishedHeadSha: NEW_HEAD, publishedAt: APPROVED_AT },
          }),
        });
        await insertDecision(issueId);
        await insertMention(issueId, { state, draft: true });
        await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.scanned).toBe(0);
        expect(summary.republished).toBe(0);
        expect(postStatusCalls()).toHaveLength(0);
        expect(mockGhFetch).not.toHaveBeenCalled();
      },
    );
  });

  describe("first publish anchored on approvedHeadSha (SUP-14715 D-B)", () => {
    it("recovers a cached draft mention when the live PR is ready and the certified head is unchanged", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: NEW_HEAD, approvedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId, { draft: true });
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

      installRoutes([
        { url: PR_URL, body: { ...OPEN_PR_BODY, draft: false } },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12348 } },
      ]);

      const first = await runApprovalStatusReconcilerTick(db);

      expect(first.scanned).toBe(1);
      expect(first.republished).toBe(1);
      expect(first.failed).toBe(0);
      expect(postStatusCalls()).toHaveLength(1);

      installRoutes([
        { url: PR_URL, body: { ...OPEN_PR_BODY, draft: false } },
        {
          url: COMBINED_STATUS_URL,
          body: { state: "success", statuses: [{ context: PAPERCLIP_APPROVED, state: "success" }] },
        },
      ]);

      const second = await runApprovalStatusReconcilerTick(db);

      expect(second.scanned).toBe(1);
      expect(second.republished).toBe(0);
      expect(second.skipped["already-success"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(1);
    });

    it("refuses to publish when the live PR is still a draft", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: NEW_HEAD, approvedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId, { draft: true });
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([{ url: PR_URL, body: { ...OPEN_PR_BODY, draft: true } }]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.scanned).toBe(1);
      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["live-draft"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("refuses a live draft that appears after the reconciler precheck", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: NEW_HEAD, approvedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId, { draft: true });
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      let pullReads = 0;
      mockGhFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === PR_URL) {
          pullReads += 1;
          const body = pullReads === 1 ? { ...OPEN_PR_BODY, draft: false } : { ...OPEN_PR_BODY, draft: true };
          return { ok: true, status: 200, json: async () => body } as unknown as Response;
        }
        if (url === COMBINED_STATUS_URL) {
          return { ok: true, status: 200, json: async () => ({ state: "pending", statuses: [] }) } as unknown as Response;
        }
        if (url === POST_STATUS_URL && init?.method === "POST") {
          return { ok: true, status: 201, json: async () => ({ id: 12348 }) } as unknown as Response;
        }
        throw new Error(`unmocked ghFetch URL: ${url}`);
      });

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(pullReads).toBe(2);
      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["publish:skipped"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      expect(mockGhFetch.mock.calls.filter((call) => String(call[0]) === GRAPHQL_URL)).toHaveLength(0);
    });

    it("certifies a first publish when the live head still equals approvedHeadSha and the card delivered its own PR", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: NEW_HEAD, approvedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      // The card's delivery identity matches the linked PR (branch + repo), so
      // the first publish's delivery-identity gate passes.
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12348 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(Object.keys(summary.skipped)).toEqual([]);
      const calls = postStatusCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0]![0]).toBe(POST_STATUS_URL);
      expect(postStatusBodies()[0]).toMatchObject({ state: "success", context: PAPERCLIP_APPROVED });
    });

    it("enforces the delivery-identity gate on a first publish — refuses when no delivery branch is recorded", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: NEW_HEAD, approvedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      // No execution workspace: the card's delivery identity is unresolvable.
      // The live head equals the anchor (no Guard A compare), so the only thing
      // that can stop the publish is the D1 delivery-identity gate — which this
      // first publish now enforces (a re-publish would have stamped here).

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["publish:skipped"]).toBe(1);
      expect(summary.skippedDetails[0]).toContain("delivery_identity_unresolved");
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("gates a first publish through Guard A when the live head moved off approvedHeadSha (changed blob refuses)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: APPROVED_HEAD, approvedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        {
          url: APPROVED_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 1,
            files: [{ filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000001", status: "modified" }],
          },
        },
        {
          url: LIVE_DIFF_URL,
          body: {
            status: "ahead",
            ahead_by: 2,
            files: [{ filename: "server/src/config.ts", sha: "blob0000000000000000000000000000000000000002", status: "modified" }],
          },
        },
        { url: COMMENT_LIST_URL, body: [] },
        { url: COMMENT_POST_URL, body: { id: 9001 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
      // The voided-anchor warning still surfaces on the PR for the first-publish
      // anchor, exactly as it does for a re-publish.
      expect(summary.voidWarnings).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
    });

    it("recovers a stranded pre-D-B first publish from the PR timeline and publishes it when the head is unchanged since approval (SUP-14747 D-E)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      // The card's delivery identity matches the linked PR, so the first
      // publish's ADR-091 D1 delivery-identity gate passes.
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_SAME_HEAD_BODY },
        { url: POST_STATUS_URL, body: { id: 12348 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.backfilled).toBe(1);
      expect(Object.keys(summary.skipped)).toEqual([]);
      expect(postStatusCalls()).toHaveLength(1);
      expect(postStatusBodies()[0]).toMatchObject({ state: "success", context: PAPERCLIP_APPROVED });

      // The recovered D-B anchor and the published stamp both persist.
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBe(NEW_HEAD);
      expect(approvalStatus.publishedHeadSha).toBe(NEW_HEAD);
    });

    it("refuses the backfill when the head moved after approval and leaves the card stranded, writing no anchor (SUP-14747 D-E)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_MOVED_HEAD_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["backfill:head-moved-since-approval"]).toBe(1);
      expect(summary.backfilled).toBe(0);
      expect(postStatusCalls()).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      expect(approvalStatus.publishedHeadSha).toBeNull();
    });

    it("refuses the backfill when there is no head-mutating event at or before the approval, writing no anchor (SUP-14747 D-E)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["backfill:no-head-mutating-event"]).toBe(1);
      expect(summary.backfilled).toBe(0);
      expect(postStatusCalls()).toHaveLength(0);
    });

    // SUP-16081 fix #3: a card that closed `done` with a terminally-approved
    // ladder, exactly one linked open PR, and no publishedHeadSha is the stranded
    // shape. The reconciler's chance to (re)publish has passed; when it does not
    // publish, the tick must raise an error-level alarm naming the card + PR so the
    // drop is visible without opening the PR checks tab. The alarm is observability
    // only — it never re-stamps.
    describe("SUP-16081 stranded-card alarm + SUP-16041 reconstruction (fix #3)", () => {
      it("AC4: a done + terminally-approved card with one open PR and no publishedHeadSha raises a stranded-card alarm without re-stamping", async () => {
        const issueId = await insertIssue({
          status: "done",
          identifier: "SUP-42",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await insertDecision(issueId);
        await insertMention(issueId);
        // SUP-16579: the delivery branch must match the LIVE PR head ref
        // (OPEN_PR_BODY.head.ref = "SUP-42-branch"), which is what the ADR-091 D1
        // delivery gate now runs on, so this card is the PR's delivery card.
        await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: TIMELINE_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        // The card was scanned, not republished, and deterministically refused
        // backfill (no head-mutating event at/before the approval).
        expect(summary.scanned).toBe(1);
        expect(summary.republished).toBe(0);
        expect(summary.skipped["backfill:no-head-mutating-event"]).toBe(1);
        expect(summary.backfilled).toBe(0);
        // The stranded-card alarm fired for exactly this card — and this tick it
        // is a NEW alarm (no prior marker at this card/PR/live-head).
        expect(summary.stranded).toBe(1);
        expect(summary.strandedNew).toBe(1);
        expect(summary.strandedDetails).toHaveLength(1);
        expect(summary.strandedDetails[0]).toContain("SUP-42");
        expect(summary.strandedDetails[0]).toContain("TEA-Core/paperclip#42");
        // The alarm names the live head it observed, not the cached one.
        expect(summary.strandedDetails[0]).toContain(NEW_HEAD);
        // Observability only — the alarm never re-stamps a status.
        expect(postStatusCalls()).toHaveLength(0);
        // The alarm is an error-level log naming the identifier, the PR, and the reason.
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        const [errorMeta] = mockLogger.error.mock.calls[0] as [Record<string, unknown>];
        expect(errorMeta.identifier).toBe("SUP-42");
        expect(errorMeta.pr).toBe("TEA-Core/paperclip#42");
        expect(errorMeta.reason).toMatch(/^stranded:/);
        // The dedupe marker is persisted so the next tick does not re-alarm.
        const [alarmedRow] = await db
          .select({ executionState: issues.executionState })
          .from(issues)
          .where(eq(issues.id, issueId));
        const alarmedStatus = (alarmedRow!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
        const strandedMarker = alarmedStatus.strandedAlarm as Record<string, unknown>;
        expect(strandedMarker.pr).toBe("TEA-Core/paperclip#42");
        expect(strandedMarker.headSha).toBe(NEW_HEAD);
        expect(typeof strandedMarker.at).toBe("string");
      });

      it("SUP-16579: does not alarm a child card whose linked PR is not its delivery branch", async () => {
        // The 40-cards-every-15-min flood: child cards with their own linked open
        // PR that is NOT the card's delivery branch. Only the delivery card owns
        // the drop; the child cards must stay silent.
        const issueId = await insertIssue({
          status: "done",
          identifier: "SUP-42-child",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await insertDecision(issueId);
        await insertMention(issueId);
        await seedDeliveryIdentity(issueId, "child-branch-not-the-pr", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: TIMELINE_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.stranded).toBe(0);
        expect(summary.strandedNew).toBe(0);
        expect(postStatusCalls()).toHaveLength(0);
        expect(mockLogger.error).not.toHaveBeenCalled();
      });

      it("SUP-16579: does not alarm when the delivery branch belongs to an unrelated (non-carrier) issue", async () => {
        const issueId = await insertIssue({
          status: "done",
          identifier: "SUP-42",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await insertDecision(issueId);
        await insertMention(issueId);
        // The card rides an execution-workspace row whose sourceIssueId is some
        // OTHER issue that is not a strict ancestor (not an ADR-083 carrier): the
        // delivery identity is unresolvable, so the PR is not provably delivered.
        const ownerId = await insertIssue({ identifier: "SUP-999", status: "done" });
        const [projectRow] = await db
          .insert(projects)
          .values({ id: randomUUID(), companyId, name: "TEA-Core/paperclip", status: "in_progress" })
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
            branchName: "SUP-42-branch",
            repoUrl: "https://github.com/TEA-Core/paperclip",
            sourceIssueId: ownerId,
          })
          .returning();
        await db
          .update(issues)
          .set({ projectId: projectRow!.id, executionWorkspaceId: ewRow!.id })
          .where(eq(issues.id, issueId));

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: TIMELINE_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.stranded).toBe(0);
        expect(summary.strandedNew).toBe(0);
        expect(postStatusCalls()).toHaveLength(0);
        expect(mockLogger.error).not.toHaveBeenCalled();
      });

      it("SUP-16579: does not alarm a shared-workspace plan carrier's child (the #3565/#3568 shape)", async () => {
        // False-positive class (a): a done approved CHILD card of a shared_workspace
        // plan carrier mentions an open PR whose head branch is the PLAN's branch
        // (`SUP-<plan>`), not the child's own prefix (`SUP-<child>-...`). The ADR-091
        // D1 predicate admits the ride as a legitimate carrier (branchIsOwn=false),
        // but only the plan's delivery card owns the drop, so the child stays silent.
        const planId = await insertIssue({ identifier: "SUP-15101", status: "blocked" });
        const childId = await insertIssue({
          status: "done",
          identifier: "SUP-16221",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await db.update(issues).set({ parentId: planId }).where(eq(issues.id, childId));
        await insertDecision(childId);
        await insertMention(childId);
        const [projectRow] = await db
          .insert(projects)
          .values({ id: randomUUID(), companyId, name: "TEA-Core/paperclip", status: "in_progress" })
          .returning();
        const [ewRow] = await db
          .insert(executionWorkspaces)
          .values({
            id: randomUUID(),
            companyId,
            projectId: projectRow!.id,
            mode: "shared_workspace",
            strategyType: "git_worktree",
            name: "plan-workspace",
            status: "active",
            branchName: "SUP-15101-plan",
            repoUrl: "https://github.com/TEA-Core/paperclip",
            sourceIssueId: planId,
          })
          .returning();
        await db
          .update(issues)
          .set({ projectId: projectRow!.id, executionWorkspaceId: ewRow!.id })
          .where(eq(issues.id, childId));

        installRoutes([
          { url: PR_URL, body: { ...OPEN_PR_BODY, head: { ref: "SUP-15101-plan", sha: NEW_HEAD } } },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: TIMELINE_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.stranded).toBe(0);
        expect(summary.strandedNew).toBe(0);
        expect(postStatusCalls()).toHaveLength(0);
        expect(mockLogger.error).not.toHaveBeenCalled();
      });

      it("SUP-16579: does not alarm a cross-repo PR (the PR's repo is not this card's delivery repo)", async () => {
        const issueId = await insertIssue({
          status: "done",
          identifier: "SUP-42",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await insertDecision(issueId);
        await insertMention(issueId);
        // The card's delivery repo is a DIFFERENT repo than the linked PR's
        // (TEA-Core/paperclip), so the PR is not this card's delivery PR.
        await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/OtherOrg/other-repo");

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: TIMELINE_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.stranded).toBe(0);
        expect(summary.strandedNew).toBe(0);
        expect(postStatusCalls()).toHaveLength(0);
        expect(mockLogger.error).not.toHaveBeenCalled();
      });

      it("SUP-16579: does not alarm when the live PR read fails (404) — fail closed", async () => {
        const issueId = await insertIssue({
          status: "done",
          identifier: "SUP-42",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await insertDecision(issueId);
        await insertMention(issueId);
        await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

        installRoutes([{ url: PR_URL, ok: false, status: 404, body: { message: "Not Found" } }]);

        const summary = await runApprovalStatusReconcilerTick(db);

        // The reconciler's own live read also 404s, so the candidate is `failed`;
        // the alarm's independent live read cannot positively prove the PR open,
        // so it stays silent rather than manufacturing a false "stranded-open".
        expect(summary.stranded).toBe(0);
        expect(summary.strandedNew).toBe(0);
        expect(postStatusCalls()).toHaveLength(0);
        expect(mockLogger.error).not.toHaveBeenCalled();
      });

      it("SUP-16579: does not alarm when the linked PR is live-closed", async () => {
        const issueId = await insertIssue({
          status: "done",
          identifier: "SUP-42",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await insertDecision(issueId);
        await insertMention(issueId);
        await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          {
            url: PR_URL,
            body: { state: "closed", merged: false, head: { ref: "SUP-42-branch", sha: NEW_HEAD }, base: { ref: "main", sha: BASE_SHA } },
          },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        // The reconciler reaches the terminal `pr-closed` verdict; the alarm's
        // result gate (and its own live read) both stay silent.
        expect(summary.skipped["pr-closed"]).toBe(1);
        expect(summary.stranded).toBe(0);
        expect(summary.strandedNew).toBe(0);
        expect(postStatusCalls()).toHaveLength(0);
        expect(mockLogger.error).not.toHaveBeenCalled();
      });

      it("SUP-16579: dedupes a stranded-card alarm per (card, PR, live head SHA) and re-arms on a new head", async () => {
        const SHA_A = NEW_HEAD;
        const SHA_B = "new0000000000000000000000000000000000000009";
        const prBodyAt = (sha: string) => ({
          state: "open",
          merged: false,
          head: { ref: "SUP-42-branch", sha },
          base: { ref: "main", sha: BASE_SHA },
        });
        const combinedStatusAt = (sha: string) =>
          `https://api.github.com/repos/TEA-Core/paperclip/commits/${sha}/status`;

        const issueId = await insertIssue({
          status: "done",
          identifier: "SUP-42",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await insertDecision(issueId);
        await insertMention(issueId);
        await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

        const installForHead = (sha: string) =>
          installRoutes([
            { url: PR_URL, body: prBodyAt(sha) },
            { url: combinedStatusAt(sha), body: { state: "pending", statuses: [] } },
            { url: TIMELINE_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
          ]);

        // Tick 1: first observation -> a NEW error-level alarm + a persisted marker.
        installForHead(SHA_A);
        const s1 = await runApprovalStatusReconcilerTick(db);
        expect(s1.stranded).toBe(1);
        expect(s1.strandedNew).toBe(1);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);

        const [afterTick1] = await db
          .select({ executionState: issues.executionState })
          .from(issues)
          .where(eq(issues.id, issueId));
        const marker1 = (afterTick1!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
        expect((marker1.strandedAlarm as Record<string, unknown>).pr).toBe("TEA-Core/paperclip#42");
        expect((marker1.strandedAlarm as Record<string, unknown>).headSha).toBe(SHA_A);

        // Tick 2: same live head -> observed but deduped: no new alarm, no re-log.
        installForHead(SHA_A);
        const s2 = await runApprovalStatusReconcilerTick(db);
        expect(s2.stranded).toBe(1);
        expect(s2.strandedNew).toBe(0);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);

        // Tick 3: the live head moved -> the alarm re-arms.
        installForHead(SHA_B);
        const s3 = await runApprovalStatusReconcilerTick(db);
        expect(s3.stranded).toBe(1);
        expect(s3.strandedNew).toBe(1);
        expect(mockLogger.error).toHaveBeenCalledTimes(2);

        const [afterTick3] = await db
          .select({ executionState: issues.executionState })
          .from(issues)
          .where(eq(issues.id, issueId));
        const marker3 = (afterTick3!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
        expect((marker3.strandedAlarm as Record<string, unknown>).headSha).toBe(SHA_B);
      });

      it("SUP-16579: fails closed when the live PR payload has no head SHA — no alarm, no 'unknown' marker", async () => {
        // The dedupe contract is keyed on (card, PR, live head SHA). A payload
        // without a usable head.sha cannot name the stranded head, so the alarm
        // must return null rather than collapsing distinct heads into an
        // "unknown" marker and claiming a live-open PR it cannot identify.
        const issueId = await insertIssue({
          status: "done",
          identifier: "SUP-42",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await insertDecision(issueId);
        await insertMention(issueId);
        await seedDeliveryIdentity(issueId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          {
            url: PR_URL,
            body: {
              state: "open",
              merged: false,
              // No `sha` on head (only the ref) — the live head is unnamed.
              head: { ref: "SUP-42-branch" },
              base: { ref: "main", sha: BASE_SHA },
            },
          },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: TIMELINE_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        expect(summary.stranded).toBe(0);
        expect(summary.strandedNew).toBe(0);
        expect(postStatusCalls()).toHaveLength(0);
        expect(mockLogger.error).not.toHaveBeenCalled();
        // Fail closed: no strandedAlarm marker is written, so a later tick with a
        // readable head is not spuriously deduped against an "unknown" marker.
        const [row] = await db
          .select({ executionState: issues.executionState })
          .from(issues)
          .where(eq(issues.id, issueId));
        const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
        expect(approvalStatus.strandedAlarm).toBeUndefined();
      });

      it("AC4 (negative control): a live (in_review) card in the same shape does NOT alarm", async () => {
        const issueId = await insertIssue({
          status: "in_review",
          identifier: "SUP-42",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await insertDecision(issueId);
        await insertMention(issueId);
        await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: TIMELINE_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        // Same deterministic backfill refusal, but a live ladder is still in play,
        // so the card is not the stranded shape and no error alarm is raised.
        expect(summary.skipped["backfill:no-head-mutating-event"]).toBe(1);
        expect(summary.stranded).toBe(0);
        expect(mockLogger.error).not.toHaveBeenCalled();
      });

      it("AC5: reconstructs the SUP-16041 drop — persists a durable backfillRefusal AND raises the alarm", async () => {
        // The SUP-16041 incident card: SUP-16041 delivered PR #448, approved at
        // 10:28:39.433Z; the first publish's status write was dropped, so the card
        // closed done with no publishedHeadSha and an unverifiable head.
        const SUP_16041_ID = "SUP-16041";
        const PR_448_URL = "https://api.github.com/repos/TEA-Core/paperclip/pulls/448";
        const TIMELINE_448_URL = `https://api.github.com/repos/TEA-Core/paperclip/issues/448/timeline?per_page=100&page=1`;
        const OPEN_PR_448_BODY = {
          state: "open",
          merged: false,
          head: { ref: "SUP-16041-branch", sha: NEW_HEAD },
          base: { ref: "main", sha: BASE_SHA },
        };
        const APPROVAL_TIME = new Date("2026-09-10T10:28:39.433Z");

        const issueId = await insertIssue({
          status: "done",
          identifier: SUP_16041_ID,
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await insertDecision(issueId, { createdAt: APPROVAL_TIME });
        await insertMention(issueId, { number: 448 });
        await seedDeliveryIdentity(issueId, "SUP-16041-branch", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          { url: PR_448_URL, body: OPEN_PR_448_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          { url: TIMELINE_448_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        // The stranded-card alarm fired for SUP-16041 / PR #448.
        expect(summary.stranded).toBe(1);
        expect(summary.strandedDetails[0]).toContain("SUP-16041");
        expect(summary.strandedDetails[0]).toContain("TEA-Core/paperclip#448");
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        const [errorMeta] = mockLogger.error.mock.calls[0] as [Record<string, unknown>];
        expect(errorMeta.identifier).toBe("SUP-16041");
        expect(errorMeta.pr).toBe("TEA-Core/paperclip#448");
        expect(errorMeta.reason).toMatch(/^stranded:/);

        // The DROPPED outcome is no longer silent: the deterministic backfill
        // refusal is persisted on the card (the durable record AC5 requires),
        // keyed on the live head and the approval time.
        const [row] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
        const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
        const backfillRefusal = approvalStatus.backfillRefusal as Record<string, unknown>;
        expect(backfillRefusal.reason).toBe("backfill:no-head-mutating-event");
        expect(backfillRefusal.observedHeadSha).toBe(NEW_HEAD);
        // Keyed on the approval time so a re-approval at a later time invalidates
        // the cache (backfill-repeat-fanout); tolerate sub-millisecond DB precision.
        expect(typeof backfillRefusal.approvedAtMs).toBe("number");
        expect(Math.abs((backfillRefusal.approvedAtMs as number) - APPROVAL_TIME.getTime())).toBeLessThanOrEqual(1);
        expect(typeof backfillRefusal.observedAt).toBe("string");
        // Observability only — no re-stamp.
        expect(postStatusCalls()).toHaveLength(0);
      });

      it("SUP-16610 change 3: alarms the OWNER of a published-then-moved delivery PR once under stranded:head-moved, and not a child that merely mentions it", async () => {
        // The #3581 shape: SUP-16347 published its approval at APPROVED_HEAD, the
        // live head then moved to NEW_HEAD with a changed diff-vs-base, and Guard A
        // refuses to re-publish. The stamp no longer covers the live head, so the
        // PR is stranded — but only the DELIVERY card owns that drop.
        const ownerId = await insertIssue({
          status: "done",
          identifier: "SUP-42",
          executionState: approvedState({
            approvalStatus: { publishedHeadSha: APPROVED_HEAD, publishedAt: APPROVED_AT },
          }),
        });
        await insertDecision(ownerId);
        const prObject = await insertMention(ownerId);
        await seedDeliveryIdentity(ownerId, "SUP-42-branch", "https://github.com/TEA-Core/paperclip");

        // A sibling/child card that merely MENTIONS the same PR (the 40-cards
        // shape): it is not the PR's delivery card, so it must stay silent.
        const childId = await insertIssue({
          status: "done",
          identifier: "SUP-43",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
          }),
        });
        await insertDecision(childId);
        await db.insert(externalObjectMentions).values({
          companyId,
          sourceIssueId: childId,
          sourceKind: "comment",
          objectId: prObject!.id,
          objectType: "pull_request",
          providerKey: "github",
        });
        await seedDeliveryIdentity(childId, "SUP-43-branch", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
          {
            url: APPROVED_DIFF_URL,
            body: {
              status: "ahead",
              ahead_by: 1,
              files: [{ filename: "docs/payload.json", sha: "blob0000000000000000000000000000000000000001", status: "modified" }],
            },
          },
          {
            url: LIVE_DIFF_URL,
            body: {
              status: "ahead",
              ahead_by: 2,
              files: [{ filename: "docs/payload.json", sha: "blob0000000000000000000000000000000000000002", status: "modified" }],
            },
          },
          { url: COMMENT_LIST_URL, body: [] },
          { url: COMMENT_POST_URL, body: { id: 9001 } },
          { url: TIMELINE_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        // Guard A refuses to re-publish the moved head; the owner is the stranded card.
        expect(summary.republished).toBe(0);
        expect(summary.skipped["guard-a:changed-blob"]).toBe(1);
        expect(summary.stranded).toBe(1);
        expect(summary.strandedNew).toBe(1);
        expect(summary.strandedDetails).toHaveLength(1);
        expect(summary.strandedDetails[0]).toContain("SUP-42");
        expect(summary.strandedDetails[0]).toContain("TEA-Core/paperclip#42");
        // The reason is DISTINCT from the never-published `stranded:` drop and names
        // BOTH the published anchor head and the moved live head.
        expect(summary.strandedDetails[0]).toContain("stranded:head-moved");
        expect(summary.strandedDetails[0]).toContain(APPROVED_HEAD);
        expect(summary.strandedDetails[0]).toContain(NEW_HEAD);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        const [errorMeta] = mockLogger.error.mock.calls[0] as [Record<string, unknown>];
        expect(errorMeta.identifier).toBe("SUP-42");
        expect(errorMeta.pr).toBe("TEA-Core/paperclip#42");
        expect(errorMeta.alarmClass).toBe("head-moved");
        expect(String(errorMeta.reason)).toMatch(/^stranded:head-moved/);
        // Observability only — the alarm never re-stamps a status.
        expect(postStatusCalls()).toHaveLength(0);
        // The owner's dedupe marker records the head-moved class at the live head.
        const [ownerRow] = await db
          .select({ executionState: issues.executionState })
          .from(issues)
          .where(eq(issues.id, ownerId));
        const ownerStatus = (ownerRow!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
        const marker = ownerStatus.strandedAlarm as Record<string, unknown>;
        expect(marker.pr).toBe("TEA-Core/paperclip#42");
        expect(marker.headSha).toBe(NEW_HEAD);
        expect(marker.class).toBe("head-moved");
      });

      it("SUP-16610 change 4: alarms once per PR when a done card certified the live head but the PR's owning card is cancelled", async () => {
        // The #3536 / SUP-15728 shape: the PR's owning delivery card SUP-42 was
        // cancelled, yet SUP-43 and SUP-44 (both done + terminally approved)
        // certified the live head. The PR has no live delivery card, so it is
        // stranded — reported ONCE per (PR, live head), naming both cards, never
        // once per certifying child.
        await insertIssue({ status: "cancelled", identifier: "SUP-42" });

        const certifierA = await insertIssue({
          status: "done",
          identifier: "SUP-43",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: NEW_HEAD, publishedHeadSha: null },
          }),
        });
        await insertDecision(certifierA);
        const prObject = await insertMention(certifierA);
        await seedDeliveryIdentity(certifierA, "SUP-43-branch", "https://github.com/TEA-Core/paperclip");

        const certifierB = await insertIssue({
          status: "done",
          identifier: "SUP-44",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: NEW_HEAD, publishedHeadSha: null },
          }),
        });
        await insertDecision(certifierB);
        await db.insert(externalObjectMentions).values({
          companyId,
          sourceIssueId: certifierB,
          sourceKind: "comment",
          objectId: prObject!.id,
          objectType: "pull_request",
          providerKey: "github",
        });
        await seedDeliveryIdentity(certifierB, "SUP-44-branch", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        // Neither certifier is the PR's delivery card (the head belongs to SUP-42),
        // so both are refused the stamp...
        expect(summary.republished).toBe(0);
        expect(summary.skipped["publish:skipped"]).toBe(2);
        // ...and the orphaned PR is reported exactly ONCE, naming the cancelled
        // owner and the certifying card.
        expect(summary.stranded).toBe(1);
        expect(summary.strandedNew).toBe(1);
        expect(summary.strandedDetails).toHaveLength(1);
        expect(summary.strandedDetails[0]).toContain("stranded:delivery-card-cancelled");
        expect(summary.strandedDetails[0]).toContain("SUP-42");
        expect(summary.strandedDetails[0]).toContain("TEA-Core/paperclip#42");
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        const [errorMeta] = mockLogger.error.mock.calls[0] as [Record<string, unknown>];
        expect(errorMeta.alarmClass).toBe("delivery-card-cancelled");
        expect(String(errorMeta.reason)).toMatch(/^stranded:delivery-card-cancelled/);
        expect(String(errorMeta.reason)).toContain("SUP-42");
        // Observability only — the alarm never re-stamps a status.
        expect(postStatusCalls()).toHaveLength(0);

        // Tick 2 at the same live head: the second certifying child does not raise a
        // second alarm, and the PR is observed (not re-armed).
        const second = await runApprovalStatusReconcilerTick(db);
        expect(second.stranded).toBe(1);
        expect(second.strandedNew).toBe(0);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
      });

      it("SUP-16610 change 4: does NOT fire a false alarm when the head ref is lowercase and the owning card is live (case-insensitive lookup)", async () => {
        // A lowercase `sup-42-branch` head ref must still identify the live `SUP-42`
        // card. The old case-sensitive `eq` lookup would miss it and report the
        // owner as "missing" despite a live owner — a false stranded alarm.
        const ownerId = await insertIssue({ status: "done", identifier: "SUP-42" });

        const certifier = await insertIssue({
          status: "done",
          identifier: "SUP-43",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: NEW_HEAD, publishedHeadSha: null },
          }),
        });
        await insertDecision(certifier);
        const prObject = await db
          .insert(externalObjects)
          .values({
            companyId,
            providerKey: "github",
            objectType: "pull_request",
            externalId: "TEA-Core/paperclip#pull/42",
            data: {
              state: "open",
              draft: false,
              node_id: "PR_node_id_12345",
              head: { ref: "some-branch-name" },
              title: "Unrelated title without identifier",
            },
          })
          .returning();
        await db.insert(externalObjectMentions).values({
          companyId,
          sourceIssueId: certifier,
          sourceKind: "comment",
          objectId: prObject[0]!.id,
          objectType: "pull_request",
          providerKey: "github",
        });
        await seedDeliveryIdentity(certifier, "SUP-43-branch", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          { url: PR_URL, body: { state: "open", merged: false, head: { ref: "sup-42-branch", sha: NEW_HEAD }, base: { ref: "main", sha: BASE_SHA } } },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        // The live owner SUP-42 is found via case-insensitive lookup and is not
        // cancelled, so no alarm fires.
        expect(summary.stranded).toBe(0);
        expect(summary.strandedNew).toBe(0);
        expect(mockLogger.error).not.toHaveBeenCalled();
      });

      it("SUP-16610 change 4: does NOT misattribute ownership when the head ref has an alphanumeric continuation after the digits (identifier boundary)", async () => {
        // A head ref of `SUP-42foo-branch` must NOT match `SUP-42` — the identifier
        // boundary requires a non-alphanumeric character after the digits. The old
        // regex would extract `SUP-42` and report it as the (cancelled) owner.
        await insertIssue({ status: "cancelled", identifier: "SUP-42" });

        const certifier = await insertIssue({
          status: "done",
          identifier: "SUP-43",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: NEW_HEAD, publishedHeadSha: null },
          }),
        });
        await insertDecision(certifier);
        const prObject = await db
          .insert(externalObjects)
          .values({
            companyId,
            providerKey: "github",
            objectType: "pull_request",
            externalId: "TEA-Core/paperclip#pull/42",
            data: {
              state: "open",
              draft: false,
              node_id: "PR_node_id_12345",
              head: { ref: "some-branch-name" },
              title: "Unrelated title without identifier",
            },
          })
          .returning();
        await db.insert(externalObjectMentions).values({
          companyId,
          sourceIssueId: certifier,
          sourceKind: "comment",
          objectId: prObject[0]!.id,
          objectType: "pull_request",
          providerKey: "github",
        });
        await seedDeliveryIdentity(certifier, "SUP-43-branch", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          { url: PR_URL, body: { state: "open", merged: false, head: { ref: "SUP-42foo-branch", sha: NEW_HEAD }, base: { ref: "main", sha: BASE_SHA } } },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        // The branch regex correctly rejects `SUP-42` from `SUP-42foo-branch`
        // (alphanumeric continuation), so no owner is identified. The alarm fires
        // but names the owner as MISSING (not as cancelled SUP-42).
        expect(summary.stranded).toBe(1);
        expect(summary.strandedNew).toBe(1);
        expect(summary.strandedDetails[0]).toContain("stranded:delivery-card-cancelled");
        // Must NOT attribute to SUP-42 (the boundary prevented the match).
        expect(summary.strandedDetails[0]).not.toContain("SUP-42");
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        const [errorMeta] = mockLogger.error.mock.calls[0] as [Record<string, unknown>];
        expect(errorMeta.alarmClass).toBe("delivery-card-cancelled");
      });

      it("SUP-16610 change 4: does NOT misattribute ownership when the head ref uses a non-hyphen continuation (literal hyphen boundary)", async () => {
        // The delivery ownership contract (isDeliveredByCardIdentifierPrefix)
        // requires the identifier to be followed by a literal `-`. A head ref
        // like `SUP-42_feature` or `SUP-42/feature` must NOT resolve to `SUP-42`.
        await insertIssue({ status: "cancelled", identifier: "SUP-42" });

        const certifier = await insertIssue({
          status: "done",
          identifier: "SUP-43",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: NEW_HEAD, publishedHeadSha: null },
          }),
        });
        await insertDecision(certifier);
        const prObject = await db
          .insert(externalObjects)
          .values({
            companyId,
            providerKey: "github",
            objectType: "pull_request",
            externalId: "TEA-Core/paperclip#pull/42",
            data: {
              state: "open",
              draft: false,
              node_id: "PR_node_id_12345",
              head: { ref: "some-branch-name" },
              title: "Unrelated title without identifier",
            },
          })
          .returning();
        await db.insert(externalObjectMentions).values({
          companyId,
          sourceIssueId: certifier,
          sourceKind: "comment",
          objectId: prObject[0]!.id,
          objectType: "pull_request",
          providerKey: "github",
        });
        await seedDeliveryIdentity(certifier, "SUP-43-branch", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          { url: PR_URL, body: { state: "open", merged: false, head: { ref: "SUP-42_feature", sha: NEW_HEAD }, base: { ref: "main", sha: BASE_SHA } } },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        ]);

        const summary = await runApprovalStatusReconcilerTick(db);

        // `SUP-42_feature` does not satisfy the literal-hyphen boundary, so no
        // owner is identified from the branch. The alarm fires but names the
        // owner as MISSING (not as cancelled SUP-42).
        expect(summary.stranded).toBe(1);
        expect(summary.strandedNew).toBe(1);
        expect(summary.strandedDetails[0]).toContain("stranded:delivery-card-cancelled");
        expect(summary.strandedDetails[0]).not.toContain("SUP-42");
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        const [errorMeta] = mockLogger.error.mock.calls[0] as [Record<string, unknown>];
        expect(errorMeta.alarmClass).toBe("delivery-card-cancelled");
      });

      it("SUP-16610 change 4: dedupes the per-PR alarm across ticks when the certifying cards fall in different capped windows", async () => {
        // The cross-tick hole a single-batch fixture cannot exercise: candidates
        // are swept through a capped keyset window (`maxCandidates` +
        // `nextScanKey`), so two certifying `done` cards for the SAME PR
        // routinely land in DIFFERENT ticks. A marker readable only from the
        // scanned card's own row would let the second card re-emit a level-50
        // line for the same (PR, live head) — the per-(PR, live head) contract
        // the card requires, and Acceptance #3 ("no repeat across 1h with no
        // head change").
        await insertIssue({ status: "cancelled", identifier: "SUP-42" });

        const certifierA = await insertIssue({
          status: "done",
          identifier: "SUP-43",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: NEW_HEAD, publishedHeadSha: null },
          }),
        });
        await insertDecision(certifierA);
        const prObject = await insertMention(certifierA);
        await seedDeliveryIdentity(certifierA, "SUP-43-branch", "https://github.com/TEA-Core/paperclip");

        const certifierB = await insertIssue({
          status: "done",
          identifier: "SUP-44",
          executionState: approvedState({
            approvalStatus: { approvedHeadSha: NEW_HEAD, publishedHeadSha: null },
          }),
        });
        await insertDecision(certifierB);
        await db.insert(externalObjectMentions).values({
          companyId,
          sourceIssueId: certifierB,
          sourceKind: "comment",
          objectId: prObject!.id,
          objectType: "pull_request",
          providerKey: "github",
        });
        await seedDeliveryIdentity(certifierB, "SUP-44-branch", "https://github.com/TEA-Core/paperclip");

        installRoutes([
          { url: PR_URL, body: OPEN_PR_BODY },
          { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        ]);

        // Tick 1 scans ONLY SUP-43 (the lexicographic head of the candidate set)
        // and raises the one new alarm, persisting the PR-scoped marker on it.
        const tick1 = await runApprovalStatusReconcilerTick(db, { maxCandidates: 1 });
        expect(tick1.nextScanKey).toBe("SUP-43");
        expect(tick1.stranded).toBe(1);
        expect(tick1.strandedNew).toBe(1);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);

        // Tick 2 scans ONLY SUP-44 — the second certifier, in a DIFFERENT window.
        // It holds no marker of its own; the PR-scoped read of the cards citing
        // the PR must find tick 1's marker and stay deduped.
        const tick2 = await runApprovalStatusReconcilerTick(db, {
          maxCandidates: 1,
          resumeAfter: tick1.nextScanKey,
        });
        expect(tick2.stranded).toBe(1);
        expect(tick2.strandedNew).toBe(0);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);

        // Tick 3 wraps to the head of the set and re-scans SUP-43: still deduped.
        const tick3 = await runApprovalStatusReconcilerTick(db, {
          maxCandidates: 1,
          resumeAfter: tick2.nextScanKey,
        });
        expect(tick3.stranded).toBe(1);
        expect(tick3.strandedNew).toBe(0);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);

        // One new alarm and one level-50 line across the whole sweep.
        expect(tick1.strandedNew + tick2.strandedNew + tick3.strandedNew).toBe(1);
      });
    });

    it("refuses the backfill when the head is provable only through committed (client-timed) events and the earliest server timestamp is after the approval, writing no anchor (SUP-14747 D-E, backfill-committed-event-timing)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        {
          url: CHECK_SUITES_URL,
          // A check suite GitHub triggered on this PR's head branch, whose
          // server-assigned created_at is AFTER the approval: no branch-bound
          // evidence at/before the approval, so the head is unverifiable.
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-08-20T01:00:00Z" }],
          },
        },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["backfill:head-unverifiable"]).toBe(1);
      expect(summary.backfilled).toBe(0);
      expect(postStatusCalls()).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      expect(approvalStatus.publishedHeadSha).toBeNull();
    });

    it("does not anchor a head whose force-push landed after the approval even when a committed event's client date is earlier (SUP-14747 D-E, backfill-committed-event-timing)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_POST_APPROVAL_PUSH_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      // The committed event's committer.date sits before the approval, but the
      // only server-timed push is after it: the head-at-approval cannot be
      // verified to a server timestamp, so nothing is anchored and nothing is
      // stamped.
      expect(summary.republished).toBe(0);
      expect(summary.skipped["backfill:head-unverifiable"]).toBe(1);
      expect(summary.backfilled).toBe(0);
      expect(postStatusCalls()).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      expect(approvalStatus.publishedHeadSha).toBeNull();
    });

    it("anchors a never-force-pushed PR whose head has a check run on this PR's branch created at/before the approval time (SUP-14844)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        {
          url: CHECK_SUITES_URL,
          // A check suite GitHub triggered on this PR's head branch, whose
          // server-assigned created_at is BEFORE the approval: the sha
          // provably existed on this branch at/before the approval.
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-08-19T12:00:00Z" }],
          },
        },
        { url: POST_STATUS_URL, body: { id: 12348 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.backfilled).toBe(1);
      expect(Object.keys(summary.skipped)).toEqual([]);
      expect(postStatusCalls()).toHaveLength(1);
      expect(postStatusBodies()[0]).toMatchObject({ state: "success", context: PAPERCLIP_APPROVED });

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBe(NEW_HEAD);
      expect(approvalStatus.publishedHeadSha).toBe(NEW_HEAD);
    });

    it("backfills and anchors the live head when a stale force-push anchor was followed by ordinary pushes before the approval (SUP-16080, PR #448 shape)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      // PR #448's actual approval decision time.
      await insertDecision(issueId, { createdAt: new Date(PR448_APPROVAL_AT) });
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_STALE_ANCHOR_BODY },
        {
          url: CHECK_SUITES_URL,
          // The live head's check suite, GitHub-triggered on this PR's head branch,
          // with a server-assigned created_at at/before the approval: NEW_HEAD
          // provably existed on this branch at/before the approval even though the
          // timeline's force-push anchor (STALE_ANCHOR_SHA) is stale.
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-09-13T09:59:39Z" }],
          },
        },
        { url: POST_STATUS_URL, body: { id: 12350 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      // AC1: the live head is certified and anchored, NOT the false
      // head-moved-since-approval refusal the pinned-stale-anchor comparison
      // produced.
      expect(summary.backfilled).toBe(1);
      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["backfill:head-moved-since-approval"]).toBeUndefined();
      expect(Object.keys(summary.skipped)).toEqual([]);
      expect(postStatusCalls()).toHaveLength(1);
      expect(postStatusBodies()[0]).toMatchObject({ state: "success", context: PAPERCLIP_APPROVED });

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBe(NEW_HEAD);
      expect(approvalStatus.publishedHeadSha).toBe(NEW_HEAD);
    });

    it("re-reads the timeline and backfills when the persisted refusal predates the cache-version marker, replaying SUP-16041 / PR #448 end to end (SUP-16122 D-A+D-B, AC1+AC3)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: {
            approvedHeadSha: null,
            publishedHeadSha: null,
            // SUP-16041's persisted refusal, exactly as re-read live: written by
            // the pre-SUP-16122 logic and therefore carrying no cacheVersion
            // marker. Its observedHeadSha is the real PR head and its
            // approvedAtMs is the real decision time, so a version-less cache
            // hit would have short-circuited the corrected comparison.
            backfillRefusal: {
              reason: "backfill:head-moved-since-approval",
              observedHeadSha: PR448_HEAD_SHA,
              approvedAtMs: PR448_APPROVAL_MS,
              observedAt: "2026-09-13T10:34:25.429Z",
            },
          },
        }),
      });
      // PR #448's actual approval decision time, matching the stub above.
      await insertDecision(issueId, { createdAt: new Date(PR448_APPROVAL_MS) });
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, PR448_HEAD_SHA, "some-branch-name");

      installRoutes([
        { url: PR_URL, body: PR448_PR_BODY },
        { url: PR448_COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_PR448_STALE_ANCHOR_BODY },
        {
          url: PR448_CHECK_SUITES_URL,
          // Measured shape: one branch-bound suite, server created_at
          // 09:59:39Z — 29 minutes before the 10:28:39.433Z approval.
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-09-13T09:59:39Z" }],
          },
        },
        { url: PR448_POST_STATUS_URL, body: { id: 12351 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      // AC1: the version-less refusal was a cache miss — the timeline was
      // re-read rather than short-circuiting the corrected comparison.
      const timelineReads = mockGhFetch.mock.calls.filter(
        (call) => String(call[0]) === TIMELINE_URL,
      ).length;
      expect(timelineReads).toBeGreaterThan(0);

      // AC3: the live head certifies on the branch-bound server-timed evidence;
      // the anchor + stamp are written and the prior refusal cleared.
      expect(summary.backfilled).toBe(1);
      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["backfill:head-moved-since-approval"]).toBeUndefined();
      expect(Object.keys(summary.skipped)).toEqual([]);
      expect(postStatusCalls()).toHaveLength(1);
      expect(postStatusBodies()[0]).toMatchObject({ state: "success", context: PAPERCLIP_APPROVED });

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBe(PR448_HEAD_SHA);
      expect(approvalStatus.approvedAt).toBe(new Date(PR448_APPROVAL_MS).toISOString());
      expect(approvalStatus.publishedHeadSha).toBe(PR448_HEAD_SHA);
      expect(approvalStatus.backfillRefusal).toBeUndefined();
    });

    it("reads the proof from check-SUITES: a real-shape check-RUNS payload no longer yields sha-branch-binding / head-unverifiable (SUP-16122 D-B, AC2)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        // The real measured check-runs LIST shape: `check_suite` is `{id}` only
        // with no `head_branch`, and no run-level `created_at`. A code path that
        // still read check-runs would skip every run and deterministically
        // refuse head-unverifiable.
        {
          url: CHECK_RUNS_URL,
          body: {
            total_count: 1,
            check_runs: [{ name: "ci", created_at: null, check_suite: { id: 94118652167 } }],
          },
        },
        // The branch binding + server timestamp live on the check-suites read.
        {
          url: CHECK_SUITES_URL,
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-08-19T12:00:00Z" }],
          },
        },
        { url: POST_STATUS_URL, body: { id: 12352 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.backfilled).toBe(1);
      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["backfill:head-unverifiable"]).toBeUndefined();
      expect(postStatusCalls()).toHaveLength(1);

      const urls = mockGhFetch.mock.calls.map((call) => String(call[0]));
      expect(urls).not.toContain(CHECK_RUNS_URL);
      expect(urls).toContain(CHECK_SUITES_URL);
    });

    it("still refuses head-unverifiable when a stale anchor's live head has no branch-bound server evidence at/before the approval (SUP-16080, fail closed)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId, { createdAt: new Date(PR448_APPROVAL_AT) });
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_STALE_ANCHOR_BODY },
        {
          url: CHECK_SUITES_URL,
          // The live head's only server-timed evidence is AFTER the approval: the
          // fall-through adds a proof path, never a bypass. With no branch-bound
          // evidence at/before the approval the head cannot be certified.
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-09-13T12:00:00Z" }],
          },
        },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.backfilled).toBe(0);
      expect(summary.skipped["backfill:head-moved-since-approval"]).toBeUndefined();
      expect(summary.skipped["backfill:head-unverifiable"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);

      // The deterministic refusal is persisted as a stable refusal; no anchor is
      // stamped.
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBe(null);
      expect(approvalStatus.publishedHeadSha).toBe(null);
      expect((approvalStatus as Record<string, unknown>).backfillRefusal).toMatchObject({
        reason: "backfill:head-unverifiable",
        observedHeadSha: NEW_HEAD,
      });
    });

    it("still refuses head-unverifiable when a stale anchor is followed by a post-approval force-push (SUP-16080, hole stays closed)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId, { createdAt: new Date(PR448_APPROVAL_AT) });
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        // A committed after the at/before-approval anchor makes the anchor stale,
        // but the post-approval force-push makes the head-at-approval ambiguous
        // (push-A/push-B/force-push-back-to-A), so the fall-through is
        // short-circuited by sawPostApprovalForcePush — the check-runs read is
        // never reached.
        { url: TIMELINE_URL, body: TIMELINE_STALE_ANCHOR_POST_APPROVAL_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.backfilled).toBe(0);
      expect(summary.skipped["backfill:head-unverifiable"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBe(null);
      expect(approvalStatus.publishedHeadSha).toBe(null);
    });

    it("refuses head-unverifiable when a post-approval force-push returns to a pre-approval anchor with no intervening push (SUP-16080 round-1, force-push-back-to-anchor)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId, { createdAt: new Date(PR448_APPROVAL_AT) });
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        // No committed event follows the anchor, so committedAfterAnchor stays
        // false and headAtApproval stays pinned to NEW_HEAD (the live head). The
        // post-approval force-push back to the SAME sha must still refuse
        // head-unverifiable — the ordinary headAtApproval === currentHeadSha
        // comparison must not certify it. The check-runs read is never reached.
        { url: TIMELINE_URL, body: TIMELINE_POST_APPROVAL_FORCE_PUSH_BACK_TO_ANCHOR_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.backfilled).toBe(0);
      expect(summary.skipped["backfill:head-unverifiable"]).toBe(1);
      expect(summary.skipped["backfill:head-moved-since-approval"]).toBeUndefined();
      expect(postStatusCalls()).toHaveLength(0);

      // No anchor stamped; the deterministic refusal is persisted.
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBe(null);
      expect(approvalStatus.publishedHeadSha).toBe(null);
      expect((approvalStatus as Record<string, unknown>).backfillRefusal).toMatchObject({
        reason: "backfill:head-unverifiable",
        observedHeadSha: NEW_HEAD,
      });
    });

    it("reports a transient skip and does not persist when check-runs read fails (SUP-14844)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        { url: CHECK_SUITES_URL, body: {}, ok: false, status: 500 },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["backfill:sha-existence-read-failed"]).toBe(1);
      expect(summary.backfilled).toBe(0);
      expect(postStatusCalls()).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      expect(approvalStatus.backfillRefusal).toBeUndefined();
    });

    it("refuses (persistent) when the head sha's only check runs are cross-branch — no check run on this PR's head branch (SUP-14844, branch-binding)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        // The only check run for this sha was triggered on a DIFFERENT branch,
        // with a pre-approval created_at: without branch-binding this older
        // timestamp would wrongly anchor the sha, but it is not this PR's
        // evidence, so the binding cannot be shown and the head is unverifiable.
        {
          url: CHECK_SUITES_URL,
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "other-branch", created_at: "2026-08-19T01:00:00Z" }],
          },
        },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["backfill:head-unverifiable"]).toBe(1);
      expect(summary.backfilled).toBe(0);
      expect(postStatusCalls()).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      expect(approvalStatus.publishedHeadSha).toBeNull();
      // The absence of branch-bound evidence is deterministic, so it persists.
      expect(approvalStatus.backfillRefusal).toMatchObject({ reason: "backfill:head-unverifiable" });
    });

    it("refuses the laundering trace: a cross-branch pre-approval check run is ignored in favor of this-branch post-approval check runs (SUP-14844, Finding 2)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        // Head A is approved; the branch is later fast-forwarded (a normal push,
        // no force-push) to a pre-existing sha B that was already CI'd on another
        // branch BEFORE the approval. The cross-branch run (01:00) predates the
        // approval (2026-08-20T00:00), but the only run on THIS branch landed
        // after it (05:00). Unbound, the older cross-branch run would launder B
        // in; branch-binding keeps only the this-branch run, which is
        // post-approval, so the head is unverifiable.
        {
          url: CHECK_SUITES_URL,
          body: {
            total_count: 2,
            check_suites: [
              { head_branch: "other-branch", created_at: "2026-08-19T01:00:00Z" },
              { head_branch: "some-branch-name", created_at: "2026-08-20T05:00:00Z" },
            ],
          },
        },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.skipped["backfill:head-unverifiable"]).toBe(1);
      expect(summary.backfilled).toBe(0);
      expect(postStatusCalls()).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      expect(approvalStatus.publishedHeadSha).toBeNull();
      expect(approvalStatus.backfillRefusal).toMatchObject({ reason: "backfill:head-unverifiable" });
    });

    it("skips the timeline re-read on a stable refusal while the live head is unchanged (SUP-14747 D-E, backfill-repeat-fanout)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        {
          url: CHECK_SUITES_URL,
          // A branch-bound check run whose server created_at is post-approval:
          // a deterministic head-unverifiable refusal to drive the repeat-fanout.
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-08-20T01:00:00Z" }],
          },
        },
      ]);

      const timelineCalls = () =>
        mockGhFetch.mock.calls.filter((call) => String(call[0]) === TIMELINE_URL).length;

      const summary1 = await runApprovalStatusReconcilerTick(db);
      expect(summary1.skipped["backfill:head-unverifiable"]).toBe(1);
      const readsAfterFirst = timelineCalls();
      expect(readsAfterFirst).toBeGreaterThan(0);

      // Second tick, same live head: the persisted refusal short-circuits the
      // timeline re-read and re-reports the same refusal.
      const summary2 = await runApprovalStatusReconcilerTick(db);
      expect(summary2.skipped["backfill:head-unverifiable"]).toBe(1);
      expect(timelineCalls()).toBe(readsAfterFirst);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      const refusal = approvalStatus.backfillRefusal as Record<string, unknown>;
      expect(refusal).toMatchObject({
        reason: "backfill:head-unverifiable",
        observedHeadSha: NEW_HEAD,
        approvedAtMs: new Date(APPROVED_AT).getTime(),
      });
    });

    it("does not persist a stable refusal on a transient timeline read failure, so the next tick retries the read (SUP-14747 D-E, backfill-refusal-caches-transient-failures)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        // A transient HTTP 500 on the timeline read (a rate-limit / network blip
        // shares this branch with deterministic failures).
        { url: TIMELINE_URL, ok: false, status: 500, body: { message: "server error" } },
      ]);

      const timelineCalls = () =>
        mockGhFetch.mock.calls.filter((call) => String(call[0]) === TIMELINE_URL).length;

      const summary1 = await runApprovalStatusReconcilerTick(db);
      expect(summary1.skipped["backfill:timeline-read-failed"]).toBe(1);
      expect(summary1.backfilled).toBe(0);
      const readsAfterFirst = timelineCalls();
      expect(readsAfterFirst).toBeGreaterThan(0);

      // The transient failure must NOT be cached as a stable refusal: the
      // persisted approvalStatus carries no backfillRefusal.
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.backfillRefusal).toBeUndefined();

      // Second tick: because nothing was cached, the timeline read is retried
      // rather than short-circuited on a cached refusal.
      const summary2 = await runApprovalStatusReconcilerTick(db);
      expect(summary2.skipped["backfill:timeline-read-failed"]).toBe(1);
      expect(timelineCalls()).toBeGreaterThan(readsAfterFirst);
    });

    it("persists a stable refusal for a deterministic unparseable force-push event, so the next tick does not re-read the timeline (SUP-14747 D-E, backfill-unparseable-event-misclassified-transient)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        // A structurally malformed but stable event: a head_ref_force_pushed with
        // a null commit_id. Unlike the transient 500 above, the same bytes are
        // read on every tick, so this is a DETERMINISTIC refusal that must be
        // cached — and it must NOT be reported as a transient
        // timeline-read-failed.
        { url: TIMELINE_URL, body: TIMELINE_UNPARSEABLE_FORCE_PUSH_BODY },
      ]);

      const timelineCalls = () =>
        mockGhFetch.mock.calls.filter((call) => String(call[0]) === TIMELINE_URL).length;

      const summary1 = await runApprovalStatusReconcilerTick(db);
      // The unparseable event is its own deterministic refusal, not the transient
      // read-failed bucket.
      expect(summary1.skipped["backfill:unparseable-force-push"]).toBe(1);
      expect(summary1.skipped["backfill:timeline-read-failed"]).toBeUndefined();
      expect(summary1.backfilled).toBe(0);
      const readsAfterFirst = timelineCalls();
      expect(readsAfterFirst).toBeGreaterThan(0);

      // Zero writes: no anchor is persisted, and the deterministic refusal is.
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      const refusal = approvalStatus.backfillRefusal as Record<string, unknown>;
      expect(refusal).toMatchObject({
        reason: "backfill:unparseable-force-push",
        observedHeadSha: NEW_HEAD,
        approvedAtMs: new Date(APPROVED_AT).getTime(),
      });

      // Second tick, same live head + approval time: the persisted refusal
      // short-circuits the timeline re-read. No additional timeline HTTP calls.
      const summary2 = await runApprovalStatusReconcilerTick(db);
      expect(summary2.skipped["backfill:unparseable-force-push"]).toBe(1);
      expect(timelineCalls()).toBe(readsAfterFirst);
    });

    it("re-evaluates a cached backfill refusal when the card is re-approved at a later time with the live head unchanged (SUP-14747 D-E, backfill-refusal-not-keyed-on-approval-time)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId); // first approval at APPROVED_AT (2026-08-20T00:00:00Z)
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_REAPPROVAL_BODY },
        { url: POST_STATUS_URL, body: { id: 12348 } },
      ]);

      // First approval time: the verified head at approval (APPROVED_HEAD)
      // differs from the live head (NEW_HEAD), so the backfill refuses and
      // caches the refusal against (head, first-approval-time).
      const summary1 = await runApprovalStatusReconcilerTick(db);
      expect(summary1.skipped["backfill:head-moved-since-approval"]).toBe(1);
      expect(summary1.backfilled).toBe(0);

      // Re-approval at a LATER time (after the head was force-pushed to
      // NEW_HEAD): the head-at-approval-time now equals the live head. The live
      // head is unchanged, so a cache keyed only on the head would wrongly reuse
      // the stale head-moved refusal; keyed on the approval time too, the stale
      // refusal is invalidated and the backfill re-runs — now it recovers the
      // anchor and publishes.
      await insertDecision(issueId, { createdAt: new Date("2026-08-21T00:00:00Z") });

      const summary2 = await runApprovalStatusReconcilerTick(db);
      expect(summary2.skipped["backfill:head-moved-since-approval"]).toBeUndefined();
      expect(summary2.backfilled).toBe(1);
      expect(summary2.republished).toBe(1);
    });

    it("recovers a stranded card's anchor but refuses to stamp it when the card is not the PR's delivering card (delivery-identity gate) (SUP-14747 D-E)", async () => {
      const issueId = await insertIssue({
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: null, publishedHeadSha: null },
        }),
      });
      await insertDecision(issueId);
      await insertMention(issueId);
      // No delivery identity recorded: the card cannot be proven to have
      // delivered the linked PR. The backfill still recovers a valid anchor
      // (timeline head matches the live head), but the ADR-091 D1
      // delivery-identity gate the first publish enforces must refuse the stamp.

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_SAME_HEAD_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.backfilled).toBe(1);
      expect(summary.skipped["publish:skipped"]).toBe(1);
      expect(summary.skippedDetails[0]).toContain("delivery_identity_unresolved");
      expect(postStatusCalls()).toHaveLength(0);

      // The backfill persisted the recovered anchor; no stamp was published.
      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBe(NEW_HEAD);
      expect(approvalStatus.publishedHeadSha).toBeNull();
    });

    it("stamps paperclip/approved when the post-approval head is byte-identical to the certified no-pr anchor's changed files (SUP-15017, content-identity match)", async () => {
      const issueId = await insertIssue({ executionState: noPrCardState(NO_PR_ANCHOR_SHA) });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");
      await seedAuthorizedDeliveryReceipt(issueId, NEW_HEAD, "some-branch-name");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        // The temporal proof must deterministically fail FIRST (a post-approval
        // PR: committed-only timeline + only a post-approval branch-bound check
        // run), so the content-identity proof is reached as the fallback.
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        {
          url: CHECK_SUITES_URL,
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-08-20T01:00:00Z" }],
          },
        },
        // The two commit-detail reads: the certified anchor commit and the live
        // head commit, introducing the SAME byte-identical changed files.
        { url: ANCHOR_COMMIT_URL, body: commitDetail(CONTENT_MATCH_FILES) },
        { url: LIVE_COMMIT_URL, body: commitDetail(CONTENT_MATCH_FILES) },
        { url: POST_STATUS_URL, body: { id: 12349 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.backfilled).toBe(1);
      expect(Object.keys(summary.skipped)).toEqual([]);
      expect(postStatusCalls()).toHaveLength(1);
      expect(postStatusBodies()[0]).toMatchObject({ state: "success", context: PAPERCLIP_APPROVED });

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBe(NEW_HEAD);
      expect(approvalStatus.publishedHeadSha).toBe(NEW_HEAD);
      // The successful stamp must clear any transient backfillRefusal.
      expect(approvalStatus.backfillRefusal).toBeUndefined();
    });

    it("refuses to stamp (persistent) when the live head's changed-file set differs from the certified no-pr anchor in one blob (SUP-15017, content-identity mismatch)", async () => {
      const issueId = await insertIssue({ executionState: noPrCardState(NO_PR_ANCHOR_SHA) });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        {
          url: CHECK_SUITES_URL,
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-08-20T01:00:00Z" }],
          },
        },
        // The live head changes the same files but one differs in its resulting
        // blob sha: the content is NOT byte-identical, so no stamp.
        { url: ANCHOR_COMMIT_URL, body: commitDetail(CONTENT_MATCH_FILES) },
        { url: LIVE_COMMIT_URL, body: commitDetail(CONTENT_MISMATCH_FILES) },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.backfilled).toBe(0);
      expect(summary.skipped["backfill:head-unverifiable"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      expect(approvalStatus.publishedHeadSha).toBeNull();
      expect(approvalStatus.backfillRefusal).toMatchObject({ reason: "backfill:head-unverifiable" });
    });

    it("refuses to stamp (persistent) when the live head adds a file the certified no-pr anchor does not have (SUP-15017, content-identity added-file)", async () => {
      const issueId = await insertIssue({ executionState: noPrCardState(NO_PR_ANCHOR_SHA) });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        {
          url: CHECK_SUITES_URL,
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-08-20T01:00:00Z" }],
          },
        },
        // The live head's changed-file set is a strict superset of the certified
        // anchor's (an added file): the content differs, so no stamp.
        { url: ANCHOR_COMMIT_URL, body: commitDetail(CONTENT_MATCH_FILES) },
        { url: LIVE_COMMIT_URL, body: commitDetail(CONTENT_ADDED_FILE_FILES) },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.backfilled).toBe(0);
      expect(summary.skipped["backfill:head-unverifiable"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      expect(approvalStatus.publishedHeadSha).toBeNull();
      expect(approvalStatus.backfillRefusal).toMatchObject({ reason: "backfill:head-unverifiable" });
    });

    it("refuses (persistent) when the certified no-pr anchor sha is no longer reachable (HTTP 404) (SUP-15017, content-identity anchor-lost)", async () => {
      const issueId = await insertIssue({ executionState: noPrCardState(NO_PR_ANCHOR_SHA) });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        {
          url: CHECK_SUITES_URL,
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-08-20T01:00:00Z" }],
          },
        },
        // The certified anchor commit is gone (gc'd): a DETERMINISTIC refusal,
        // not a transient read failure, because the lost anchor can never come
        // back.
        { url: ANCHOR_COMMIT_URL, ok: false, status: 404, body: { message: "Not Found" } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.backfilled).toBe(0);
      expect(summary.skipped["backfill:head-unverifiable"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      expect(approvalStatus.publishedHeadSha).toBeNull();
      expect(approvalStatus.backfillRefusal).toMatchObject({ reason: "backfill:head-unverifiable" });
    });

    it("never attempts the content-identity read when the no-pr anchor has no certified head sha (null) and persists the temporal refusal (SUP-15017, null headSha)", async () => {
      const issueId = await insertIssue({ executionState: noPrCardState(null) });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        // No head-mutating event at/before the approval: a deterministic temporal
        // refusal (no-head-mutating-event) with no check-runs read needed.
        { url: TIMELINE_URL, body: TIMELINE_NO_HEAD_EVENT_BODY },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.backfilled).toBe(0);
      expect(summary.skipped["backfill:no-head-mutating-event"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);

      // With a null certified head sha, the content-identity commit reads must
      // never be attempted — the proof cannot run without an anchor to compare
      // against, so the card is left on the deterministic temporal refusal.
      const commitReads = mockGhFetch.mock.calls.filter((call) => {
        const url = String(call[0]);
        return url === ANCHOR_COMMIT_URL || url === LIVE_COMMIT_URL;
      });
      expect(commitReads).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      expect(approvalStatus.publishedHeadSha).toBeNull();
      expect(approvalStatus.backfillRefusal).toMatchObject({ reason: "backfill:no-head-mutating-event" });
    });

    it("skips transiently (no persistence) when the content-identity anchor commit read fails with an API error other than 404 (SUP-15017, content-identity read-failed)", async () => {
      const issueId = await insertIssue({ executionState: noPrCardState(NO_PR_ANCHOR_SHA) });
      await insertDecision(issueId);
      await insertMention(issueId);
      await seedDeliveryIdentity(issueId, "some-branch-name", "https://github.com/TEA-Core/paperclip");

      installRoutes([
        { url: PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: TIMELINE_URL, body: TIMELINE_COMMITTED_ONLY_BODY },
        {
          url: CHECK_SUITES_URL,
          body: {
            total_count: 1,
            check_suites: [{ head_branch: "some-branch-name", created_at: "2026-08-20T01:00:00Z" }],
          },
        },
        // A transient 500 on the anchor commit read (NOT a lost-anchor 404): the
        // proof cannot conclude, but the bytes may be readable next tick, so it
        // must be a transient skip — NOT persisted as a stable refusal.
        { url: ANCHOR_COMMIT_URL, ok: false, status: 500, body: { message: "server error" } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.backfilled).toBe(0);
      expect(summary.skipped["backfill:content-identity-read-failed"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);

      const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
      const approvalStatus = (row!.executionState as Record<string, unknown>).approvalStatus as Record<string, unknown>;
      expect(approvalStatus.approvedHeadSha).toBeNull();
      expect(approvalStatus.publishedHeadSha).toBeNull();
      // A transient content-identity read failure is NOT cached as a stable
      // refusal: the next tick retries the read.
      expect(approvalStatus.backfillRefusal).toBeUndefined();
    });

    it("still fires the stage-integrity (self-approval) refusal on a first-publish-anchored card", async () => {
      await insertAgent(AGENT_AUTHOR, "Assignee");
      const issueId = await insertIssue({
        createdByAgentId: AGENT_AUTHOR,
        assigneeAgentId: AGENT_AUTHOR,
        executionState: approvedState({
          approvalStatus: { approvedHeadSha: NEW_HEAD, approvedAt: APPROVED_AT },
        }),
      });
      await insertDecision(issueId, { actorAgentId: AGENT_AUTHOR });
      await insertMention(issueId);

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.skipped["guard-b:decision-by-return-assignee"]).toBe(1);
      expect(postStatusCalls()).toHaveLength(0);
      // Guard B refuses before any GitHub read.
      expect(mockGhFetch).not.toHaveBeenCalled();
    });
  });

  describe("SUP-15212: inverse stage-integrity guard (orphaned decision)", () => {
    const POLICY = {
      mode: "normal",
      commentRequired: true,
      stages: [
        { id: APPROVAL_STAGE_ID, type: "approval", approvalsNeeded: 1 },
        { id: REVIEW_STAGE_ID, type: "review", approvalsNeeded: 1 },
      ],
    };

    function buildRow(
      issueId: string,
      executionState: Record<string, unknown>,
      executionPolicy: Record<string, unknown>,
      status?: string,
    ) {
      const row: CandidateRow = {
        id: issueId,
        companyId,
        identifier: "SUP-INV",
        createdByAgentId: AGENT_CREATOR,
        createdByUserId: null,
        assigneeAgentId: null,
        assigneeUserId: null,
        executionState,
        executionPolicy,
      };
      if (status !== undefined) row.status = status;
      return row;
    }

    it("flags a durable approved decision whose stage is in policy but in neither completedStageIds nor skippedStageIds", async () => {
      const issueId = await insertIssue({
        executionPolicy: POLICY,
        executionState: { completedStageIds: [APPROVAL_STAGE_ID], skippedStageIds: [] },
      });
      // APPROVAL_STAGE_ID is completed + decided (clean); REVIEW_STAGE_ID carries
      // a durable approved verdict but is recorded in neither completed nor skipped.
      await insertDecision(issueId, { stageId: APPROVAL_STAGE_ID, actorUserId: USER_REVIEWER });
      await insertDecision(issueId, { stageId: REVIEW_STAGE_ID, actorUserId: USER_REVIEWER });

      const verdict = await evaluateStageIntegrity(
        db,
        buildRow(
          issueId,
          { completedStageIds: [APPROVAL_STAGE_ID], skippedStageIds: [] },
          POLICY,
        ),
      );

      expect(verdict?.reason).toBe("guard-b:decision-without-completed-stage");
      expect(verdict?.detail).toContain(REVIEW_STAGE_ID);
    });

    it("treats a stage in skippedStageIds as a legitimate exclusion, not an orphaned decision", async () => {
      const issueId = await insertIssue({
        executionPolicy: POLICY,
        executionState: {
          completedStageIds: [APPROVAL_STAGE_ID],
          skippedStageIds: [REVIEW_STAGE_ID],
        },
      });
      await insertDecision(issueId, { stageId: APPROVAL_STAGE_ID, actorUserId: USER_REVIEWER });
      await insertDecision(issueId, { stageId: REVIEW_STAGE_ID, actorUserId: USER_REVIEWER });

      const verdict = await evaluateStageIntegrity(
        db,
        buildRow(
          issueId,
          { completedStageIds: [APPROVAL_STAGE_ID], skippedStageIds: [REVIEW_STAGE_ID] },
          POLICY,
        ),
      );

      expect(verdict?.reason).not.toBe("guard-b:decision-without-completed-stage");
    });

    it("does not flag a decision for a stage that is not in executionPolicy.stages", async () => {
      const issueId = await insertIssue({
        executionPolicy: POLICY,
        executionState: { completedStageIds: [APPROVAL_STAGE_ID], skippedStageIds: [] },
      });
      await insertDecision(issueId, { stageId: APPROVAL_STAGE_ID, actorUserId: USER_REVIEWER });
      await insertDecision(issueId, { stageId: randomUUID(), actorUserId: USER_REVIEWER });

      const verdict = await evaluateStageIntegrity(
        db,
        buildRow(
          issueId,
          { completedStageIds: [APPROVAL_STAGE_ID], skippedStageIds: [] },
          POLICY,
        ),
      );

      expect(verdict?.reason).not.toBe("guard-b:decision-without-completed-stage");
    });

    it("still flags a live card with an orphaned approved verdict via the inverse guard, not no-completed-stage", async () => {
      const issueId = await insertIssue({
        executionPolicy: POLICY,
        executionState: { completedStageIds: [], skippedStageIds: [] },
      });
      // REVIEW_STAGE_ID holds a durable approved verdict but the live ladder has
      // completed no stage. Pre-fix this card reported no-completed-stage (and the
      // first-match return shadowed the inverse guard); post-fix the
      // close-presupposing guard is suppressed for a live card and the inverse
      // guard reports the orphan.
      await insertDecision(issueId, { stageId: REVIEW_STAGE_ID, actorUserId: USER_REVIEWER });

      const verdict = await evaluateStageIntegrity(
        db,
        buildRow(
          issueId,
          { completedStageIds: [], skippedStageIds: [] },
          POLICY,
          "blocked",
        ),
      );

      expect(verdict?.reason).toBe("guard-b:decision-without-completed-stage");
    });

    it("does not flag a live card whose only verdict is not a durable approval (no close-presupposing false positive)", async () => {
      const issueId = await insertIssue({
        executionPolicy: POLICY,
        executionState: { completedStageIds: [], skippedStageIds: [] },
      });
      // A changes_requested verdict on a live card with an empty ladder is not an
      // integrity defect: no-completed-stage is suppressed for live cards and the
      // inverse guard only fires on an approved verdict.
      await insertDecision(issueId, {
        stageId: REVIEW_STAGE_ID,
        actorUserId: USER_REVIEWER,
        outcome: "changes_requested",
      });

      const verdict = await evaluateStageIntegrity(
        db,
        buildRow(
          issueId,
          { completedStageIds: [], skippedStageIds: [] },
          POLICY,
          "in_review",
        ),
      );

      expect(verdict?.reason).not.toBe("guard-b:no-completed-stage");
      expect(verdict).toBeNull();
    });

    it("keeps flagging a terminal (done) card with an empty ladder via no-completed-stage (status absent or non-live)", async () => {
      const issueId = await insertIssue({
        executionPolicy: POLICY,
        executionState: { completedStageIds: [], skippedStageIds: [] },
      });
      // No decision rows: nothing to audit beyond the empty ladder. On a terminal
      // close the close-presupposing guard still fires (row.status absent here —
      // the reconciler / decision-time candidates never project it).
      const verdict = await evaluateStageIntegrity(
        db,
        buildRow(issueId, { completedStageIds: [], skippedStageIds: [] }, POLICY),
      );

      expect(verdict?.reason).toBe("guard-b:no-completed-stage");
    });
   });

  describe("SUP-15236: a skipped stage must not hide later guards (audit route)", () => {
    const S_APPROVAL = "00000000-0000-0000-0000-0000000000e1";
    const S_REVIEW = "00000000-0000-0000-0000-0000000000e2";
    const S_ORPHAN = "00000000-0000-0000-0000-0000000000e3";
    const POLICY = {
      mode: "normal",
      commentRequired: true,
      stages: [
        { id: S_APPROVAL, type: "approval", approvalsNeeded: 1 },
        { id: S_REVIEW, type: "review", approvalsNeeded: 1 },
        { id: S_ORPHAN, type: "review", approvalsNeeded: 1 },
      ],
    };

    function buildRow(
      issueId: string,
      executionState: Record<string, unknown>,
      status?: string,
    ) {
      const row: CandidateRow = {
        id: issueId,
        companyId,
        identifier: "SUP-15236",
        createdByAgentId: AGENT_CREATOR,
        createdByUserId: null,
        assigneeAgentId: null,
        assigneeUserId: null,
        executionState,
        executionPolicy: POLICY,
      };
      if (status !== undefined) row.status = status;
      return row;
    }

    it("AC3: the default path (reconciler / merge-arming) keeps skipped-stage terminal — a skip + orphan still returns skipped-stage", async () => {
      const issueId = await insertIssue({
        executionPolicy: POLICY,
        executionState: { completedStageIds: [S_APPROVAL], skippedStageIds: [S_REVIEW] },
      });
      await insertDecision(issueId, { stageId: S_APPROVAL, actorUserId: USER_REVIEWER });
      await insertDecision(issueId, { stageId: S_ORPHAN, actorUserId: USER_REVIEWER });

      const verdict = await evaluateStageIntegrity(
        db,
        buildRow(
          issueId,
          { completedStageIds: [S_APPROVAL], skippedStageIds: [S_REVIEW] },
          "done",
        ),
      );

      expect(verdict?.reason).toBe("guard-b:skipped-stage");
    });

    it("AC1: audit mode surfaces the orphaned decision that a skipped stage was hiding", async () => {
      const issueId = await insertIssue({
        executionPolicy: POLICY,
        executionState: { completedStageIds: [S_APPROVAL], skippedStageIds: [S_REVIEW] },
      });
      await insertDecision(issueId, { stageId: S_APPROVAL, actorUserId: USER_REVIEWER });
      await insertDecision(issueId, { stageId: S_ORPHAN, actorUserId: USER_REVIEWER });

      const verdict = await evaluateStageIntegrity(
        db,
        buildRow(
          issueId,
          { completedStageIds: [S_APPROVAL], skippedStageIds: [S_REVIEW] },
          "done",
        ),
        { continuePastSkippedStage: true },
      );

      expect(verdict?.reason).toBe("guard-b:decision-without-completed-stage");
      expect(verdict?.detail).toContain(S_ORPHAN);
    });

    it("AC1 (empty-ladder variant): audit mode still surfaces the orphan when the card has no completed stage", async () => {
      const issueId = await insertIssue({
        executionPolicy: POLICY,
        executionState: { completedStageIds: [], skippedStageIds: [S_REVIEW] },
      });
      await insertDecision(issueId, { stageId: S_ORPHAN, actorUserId: USER_REVIEWER });

      const verdict = await evaluateStageIntegrity(
        db,
        buildRow(
          issueId,
          { completedStageIds: [], skippedStageIds: [S_REVIEW] },
          "done",
        ),
        { continuePastSkippedStage: true },
      );

      expect(verdict?.reason).toBe("guard-b:decision-without-completed-stage");
    });

    it("AC2: audit mode with only a lawful skip and no other defect falls back to skipped-stage (the route drops it)", async () => {
      const issueId = await insertIssue({
        executionPolicy: POLICY,
        executionState: { completedStageIds: [S_APPROVAL], skippedStageIds: [S_REVIEW] },
      });
      await insertDecision(issueId, { stageId: S_APPROVAL, actorUserId: USER_REVIEWER });
      await insertDecision(issueId, { stageId: S_REVIEW, actorUserId: USER_REVIEWER });

      const verdict = await evaluateStageIntegrity(
        db,
        buildRow(
          issueId,
          { completedStageIds: [S_APPROVAL], skippedStageIds: [S_REVIEW] },
          "done",
        ),
        { continuePastSkippedStage: true },
      );

      expect(verdict?.reason).toBe("guard-b:skipped-stage");
    });

    it("AC4: audit mode is strictly additive — it only surfaces a guard a skip was hiding and never changes an existing finding", async () => {
      // Skip + hidden orphan: the default path reports skipped-stage (the audit
      // route drops it, so no row before); audit mode surfaces the orphan.
      const skipOrphanId = await insertIssue({
        identifier: "SUP-15236-ORPHAN",
        executionPolicy: POLICY,
        executionState: { completedStageIds: [S_APPROVAL], skippedStageIds: [S_REVIEW] },
      });
      await insertDecision(skipOrphanId, { stageId: S_APPROVAL, actorUserId: USER_REVIEWER });
      await insertDecision(skipOrphanId, { stageId: S_ORPHAN, actorUserId: USER_REVIEWER });
      const skipOrphanRow = buildRow(
        skipOrphanId,
        { completedStageIds: [S_APPROVAL], skippedStageIds: [S_REVIEW] },
        "done",
      );
      const skipBefore = await evaluateStageIntegrity(db, skipOrphanRow);
      const skipAfter = await evaluateStageIntegrity(db, skipOrphanRow, {
        continuePastSkippedStage: true,
      });
      expect(skipBefore?.reason).toBe("guard-b:skipped-stage");
      expect(skipAfter?.reason).toBe("guard-b:decision-without-completed-stage");

      // No-skip finding: byte-identical across modes, so the continue-past-skip
      // flag cannot alter or drop it. S_REVIEW is in policy with a decision but is
      // in neither completed nor skipped, so both modes report the inverse guard.
      const cleanId = await insertIssue({
        identifier: "SUP-15236-CLEAN",
        executionPolicy: POLICY,
        executionState: { completedStageIds: [S_APPROVAL], skippedStageIds: [] },
      });
      await insertDecision(cleanId, { stageId: S_APPROVAL, actorUserId: USER_REVIEWER });
      await insertDecision(cleanId, { stageId: S_REVIEW, actorUserId: USER_REVIEWER });
      const cleanRow = buildRow(
        cleanId,
        { completedStageIds: [S_APPROVAL], skippedStageIds: [] },
        "done",
      );
      const cleanBefore = await evaluateStageIntegrity(db, cleanRow);
      const cleanAfter = await evaluateStageIntegrity(db, cleanRow, {
        continuePastSkippedStage: true,
      });
      expect(cleanBefore?.reason).toBe("guard-b:decision-without-completed-stage");
      expect(cleanAfter?.reason).toBe("guard-b:decision-without-completed-stage");
      expect(cleanAfter?.detail).toBe(cleanBefore?.detail);
    });
  });

  describe("SUP-14911: terminal resolution error on unhydrated PR", () => {
    /**
     * Insert a phantom external object that mimics a typo'd GitHub URL:
     * never successfully resolved (state=null), lastErrorCode set to a
     * terminal auth error. This is the exact shape that wedged the
     * reconciler on SUP-14747.
     */
    async function insertPhantomMention(issueId: string, externalId: string, lastErrorCode: string) {
      const data: Record<string, unknown> = {};
      const [externalObj] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "github",
          objectType: "pull_request",
          externalId,
          data,
          lastErrorCode,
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
      return externalObj;
    }

    it("skips with dead-unhydrated-pr when the only unhydrated link has a terminal auth error (zero fetches)", async () => {
      // Merged real PR + phantom pairclip PR = the exact SUP-14747 shape.
      const issueId = await insertIssue();
      await insertDecision(issueId);
      // Real PR is merged.
      await insertMention(issueId, { state: "merged", number: 461 });
      // Phantom: typo'd repo, never resolved, terminal auth error.
      await insertPhantomMention(issueId, "TEA-Core/pairclip#pull/461", "github_auth_required");

      // No routes needed: the fix must perform ZERO GitHub fetches.
      mockGhFetch.mockImplementation(async (url: string) => {
        throw new Error(`unexpected ghFetch call: ${url}`);
      });

      const summary = await runApprovalStatusReconcilerTick(db);

      expect(summary.scanned).toBe(1);
      expect(summary.republished).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["dead-unhydrated-pr"]).toBe(1);
      expect(summary.skippedDetails[0]).toContain("TEA-Core/pairclip#461");
      expect(summary.skippedDetails[0]).toContain("err=github_auth_required");
      // Zero fetches: the terminal-error object was excluded before any call.
      expect(mockGhFetch).not.toHaveBeenCalled();
    });

    it("still selects and fetches a genuinely unhydrated PR with no error (negative test AC3)", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      await certifyIssue(issueId, NEW_HEAD, 461);
      // Genuinely unhydrated: state=null, lastErrorCode=null (never attempted).
      const [phantom] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "github",
          objectType: "pull_request",
          externalId: "TEA-Core/paperclip#pull/461",
          data: {},
          lastErrorCode: null,
        })
        .returning();
      await db.insert(externalObjectMentions).values({
        companyId,
        sourceIssueId: issueId,
        sourceKind: "comment",
        objectId: phantom!.id,
        objectType: "pull_request",
        providerKey: "github",
      });

      const PHANTOM_PR_URL = "https://api.github.com/repos/TEA-Core/paperclip/pulls/461";
      installRoutes([
        { url: PHANTOM_PR_URL, body: OPEN_PR_BODY },
        { url: COMBINED_STATUS_URL, body: { state: "pending", statuses: [] } },
        { url: POST_STATUS_URL, body: { id: 12345 } },
      ]);

      const summary = await runApprovalStatusReconcilerTick(db);

      // The PR was selected, fetched, and republished — not skipped.
      expect(summary.republished).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.skipped["dead-unhydrated-pr"]).toBeUndefined();
      expect(mockGhFetch).toHaveBeenCalled();
    });

    it("reports failed with owner/repo/number when a legitimate open PR 401s (AC4 + AC5)", async () => {
      const issueId = await insertIssue();
      await insertDecision(issueId);
      // A real PR that is cached as open but whose live fetch will 401.
      await insertMention(issueId, { state: "open", number: 461 });

      const LEGIT_PR_URL = "https://api.github.com/repos/TEA-Core/paperclip/pulls/461";
      mockGhFetch.mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({ message: "Bad credentials" }),
      } as unknown as Response);

      const summary = await runApprovalStatusReconcilerTick(db);

      // A genuine credential failure on a real, previously-hydrated PR still fails.
      expect(summary.failed).toBe(1);
      expect(summary.skipped["dead-unhydrated-pr"]).toBeUndefined();
      // AC5: the error detail names the owner/repo/number fetched.
      expect(summary.failedDetails[0]).toContain("TEA-Core/paperclip#461");
      expect(summary.failedDetails[0]).toContain("401");
    });
  });

  describe("startApprovalStatusReconciler", () => {
    it("runs ticks on the interval and stops on request", async () => {
      vi.useFakeTimers();
      try {
        const runTick = vi.fn().mockResolvedValue(zeroSummary());
        const stop = startApprovalStatusReconciler(db, {
          intervalMs: 60_000,
          initialDelayMs: 1_000,
          runTick,
        });

        await vi.advanceTimersByTimeAsync(1_000);
        expect(runTick).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(runTick).toHaveBeenCalledTimes(2);

        stop();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(runTick).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("skips overlapping ticks instead of queueing", async () => {
      vi.useFakeTimers();
      try {
        const deferred = { resolve: null as (() => void) | null };
        const runTick = vi.fn(() =>
          new Promise<ApprovalStatusReconcilerTickSummary>((resolve) => {
            deferred.resolve = () => resolve(zeroSummary());
          }),
        );
        const stop = startApprovalStatusReconciler(db, {
          intervalMs: 1_000,
          initialDelayMs: 10,
          runTick,
        });

        await vi.advanceTimersByTimeAsync(10);
        expect(runTick).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(runTick).toHaveBeenCalledTimes(1);

        deferred.resolve?.();
        await vi.advanceTimersByTimeAsync(0);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(runTick).toHaveBeenCalledTimes(2);

        stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("threads the keyset cursor into the next tick (SUP-14736)", async () => {
      vi.useFakeTimers();
      try {
        const summaries = [
          { ...zeroSummary(), nextScanKey: "SUP-43" },
          { ...zeroSummary(), nextScanKey: "SUP-44" },
          zeroSummary(),
        ];
        const runTick = vi.fn().mockImplementation(async () => summaries.shift()!);
        const stop = startApprovalStatusReconciler(db, {
          intervalMs: 60_000,
          initialDelayMs: 1_000,
          runTick,
        });

        await vi.advanceTimersByTimeAsync(1_000);
        expect(runTick).toHaveBeenCalledTimes(1);
        expect(runTick.mock.calls[0]![0]).toMatchObject({ resumeAfter: null });

        await vi.advanceTimersByTimeAsync(60_000);
        expect(runTick).toHaveBeenCalledTimes(2);
        expect(runTick.mock.calls[1]![0]).toMatchObject({ resumeAfter: "SUP-43" });

        await vi.advanceTimersByTimeAsync(60_000);
        expect(runTick).toHaveBeenCalledTimes(3);
        expect(runTick.mock.calls[2]![0]).toMatchObject({ resumeAfter: "SUP-44" });

        stop();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
