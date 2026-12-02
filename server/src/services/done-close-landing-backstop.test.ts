import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDb, issueChildCarrierAttributions, issues } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import {
  classifyPullRequestLanding,
  createDoneCloseLandingBackstopService,
  buildDiscoveryQuery,
  selectLandingCandidates,
  MAX_REENQUEUE_ATTEMPTS,
  type DoneCloseLandingSweepResult,
} from "./done-close-landing-backstop.js";
import type { ExternalObjectResolveResult } from "./external-objects.js";
// SUP-17092/B (AC#5): the exact SUP-16951 exemption predicate the blocked_without_blockers
// heal lane uses. Importing the real function proves the parked card's descriptor is
// the one the heal lane will leave alone — no re-dispatch into a no-op.
import { hasUsableUnblockDescriptor } from "./recovery/service.js";

const mockResolveLinkedPullRequestsWithState = vi.hoisted(() => vi.fn());
const mockResolveCardPullRequest = vi.hoisted(() => vi.fn());
const mockResolveGitHubTokenForRepo = vi.hoisted(() => vi.fn());
const mockResolveGitHubTokenCandidatesForRepo = vi.hoisted(() => vi.fn());
const mockEnableAutoMerge = vi.hoisted(() => vi.fn());
const mockDisableAutoMerge = vi.hoisted(() => vi.fn());
// The scripted rows of this fixture cannot take the take-back record (it needs a real database): a spy stands in, and
// the arming tests assert it was opened before the enable call and forgotten after.
const mockOpenArmRecord = vi.hoisted(() => vi.fn());
const mockForgetArm = vi.hoisted(() => vi.fn());
const mockSettleEnable = vi.hoisted(() => vi.fn());
const mockFetchGitHubNodeId = vi.hoisted(() => vi.fn());
// SUP-15315: head-authorization gate readers. Without these the gate would hit
// the real token-credential + GitHub paths (or, worse, real network).
const mockFetchHeadViaTokenCandidates = vi.hoisted(() => vi.fn());
const mockFetchHeadApprovedStatusViaTokenCandidates = vi.hoisted(() => vi.fn());
// SUP-15953: the merge-queue ejection reader feeding the head-changed-since-
// ejection predicate. Default below is "no ejection" so pre-existing re-enqueue
// tests keep their old behaviour.
const mockFetchLastMergeQueueEjectionViaTokenCandidates = vi.hoisted(() => vi.fn());
const mockVerifyMergedPullRequestOnBaseBranch = vi.hoisted(() => vi.fn());
const mockResolveCardDeliveryBaseRef = vi.hoisted(() => vi.fn());
vi.mock("./merge-arming.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./merge-arming.js")>();
  return {
    ...orig,
    resolveLinkedPullRequestsWithState: mockResolveLinkedPullRequestsWithState,
    resolveCardPullRequest: mockResolveCardPullRequest,
    resolveGitHubTokenForRepo: mockResolveGitHubTokenForRepo,
    resolveGitHubTokenCandidatesForRepo: mockResolveGitHubTokenCandidatesForRepo,
    enableAutoMerge: mockEnableAutoMerge,
    disableAutoMerge: mockDisableAutoMerge,
    openArmRecord: mockOpenArmRecord,
    fetchGitHubNodeId: mockFetchGitHubNodeId,
    fetchHeadViaTokenCandidates: mockFetchHeadViaTokenCandidates,
    fetchHeadApprovedStatusViaTokenCandidates: mockFetchHeadApprovedStatusViaTokenCandidates,
    fetchLastMergeQueueEjectionViaTokenCandidates: mockFetchLastMergeQueueEjectionViaTokenCandidates,
    verifyMergedPullRequestOnBaseBranch: mockVerifyMergedPullRequestOnBaseBranch,
    resolveCardDeliveryBaseRef: mockResolveCardDeliveryBaseRef,
  };
});

const mockCreateGitHubExternalObjectProvider = vi.hoisted(() => vi.fn());
vi.mock("./github-external-object-provider.js", () => ({
  createGitHubExternalObjectProvider: mockCreateGitHubExternalObjectProvider,
}));

const mockLogActivity = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "activity-row" }));
vi.mock("./activity-log.js", () => ({ logActivity: mockLogActivity }));

const mockAddComment = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "comment-row" }));
const mockUpdate = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "issue-row" }));
vi.mock("./issues.js", () => ({
  ISSUE_VERSION_CONFLICT_CODE: "issue_version_conflict",
  issueService: () => ({ addComment: mockAddComment, update: mockUpdate }),
}));

// The card's compare-and-set token as discovery read it (SUP-26042).
const CARD_UPDATED_AT = new Date("2026-08-16T00:00:01Z");

vi.mock("../middleware/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// SUP-15381: the shared-carrier interception. Keep the pure predicate
// `isSharedCarrierRefusal` REAL (importOriginal) so the tests exercise the exact
// ADR-091 D1 marker; stub only the three db-hitting helpers.
const mockResolveCarrierOwner = vi.hoisted(() => vi.fn());
const mockIssueInBlockerClosure = vi.hoisted(() => vi.fn());
const mockListNonTerminalRootCauseBlockers = vi.hoisted(() => vi.fn());
vi.mock("./blocker-closure.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./blocker-closure.js")>();
  return {
    ...orig,
    resolveCarrierOwner: mockResolveCarrierOwner,
    issueInBlockerClosure: mockIssueInBlockerClosure,
    listNonTerminalRootCauseBlockers: mockListNonTerminalRootCauseBlockers,
  };
});

import { logActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";

type DbState = {
  candidates: Array<Record<string, unknown>>;
  existingLandingRows: Array<Record<string, unknown>>;
  companyMergeArmingEnabled?: boolean;
  /**
   * The issue id the sweep is currently measuring. The real landing query is
   * company-wide (SUP-15316), so the mock returns every sibling's landing row;
   * but if the fix is reverted to the old per-issue query (which selects no
   * `entityId`), the mock falls back to this card's own rows only — so the
   * PR-scoped cap tests genuinely fail on a revert.
   */
  sweptIssueId?: string;
  /** SUP-15315: the card's executionState (drives the approval-stamp read). */
  issueExecutionState?: Record<string, unknown> | null;
  /**
   * The card's control-plane delivery identity and execution workspace. Tests
   * without these rows cannot prove ownership of an open draft.
   */
  deliveryIdentity?: {
    identifier?: string | null;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    executionWorkspaceId?: string | null;
  };
  /** Execution-workspace rows read by `resolveIssueRepoContext` / branch-ownership. */
  workspaceRows?: Array<Record<string, unknown>>;
  /** Decision rows of the card, read by the authority guard (default none). */
  decisionRows?: Array<Record<string, unknown>>;
  /** Company memberships of the users who decided, read by the authority guard (default none). */
  memberRows?: Array<Record<string, unknown>>;
  childCarrierRows?: Array<Record<string, unknown>>;
};

/**
 * Discovery selects an `issue` sub-object; company query selects mergeArmingEnabled;
 * the landing query selects flat columns. The landing branch distinguishes the
 * new company-wide PR-scoped query (selects `entityId`) from the old per-issue
 * one by that column, mirroring the SQL scope the service must get right.
 */
function makeDb(state: DbState) {
  return {
    // These fixtures have no descendants; the owner gate's recursive query is empty.
    execute: vi.fn().mockResolvedValue([]),
    select: vi.fn((cols?: Record<string, unknown>) => {
      // The guard reads the issue without a projection before resolving its
      // execution workspace; preserve the table distinction in this fake DB.
      if (cols === undefined) {
        return {
          from: (table: unknown) => ({
            // Child-carrier attribution lookup (`readCurrent`): this card has none.
            where: () => table === issueChildCarrierAttributions
              ? Object.assign(Promise.resolve(state.childCarrierRows ?? []), { limit: () => Promise.resolve(state.childCarrierRows ?? []) })
              : Promise.resolve(table === issues
              ? [{
                  projectId: state.deliveryIdentity?.projectId ?? null,
                  projectWorkspaceId: state.deliveryIdentity?.projectWorkspaceId ?? null,
                  executionWorkspaceId: state.deliveryIdentity?.executionWorkspaceId ?? null,
                }]
              : state.workspaceRows ?? []),
          }),
        };
      }
      if ("issue" in cols) {
        return {
          from: () => ({
            innerJoin: () => ({
              where: () => Promise.resolve(state.candidates),
            }),
          }),
        };
      }
      if ("mergeArmingEnabled" in cols) {
        return {
          from: () => ({
            where: () => Promise.resolve(
              state.companyMergeArmingEnabled !== undefined
                ? [{ mergeArmingEnabled: state.companyMergeArmingEnabled }]
                : [],
            ),
          }),
        };
      }
      // SUP-17133: `resolveCardDeliveryBranchOwnership` reads the
      // execution-workspace row by branch columns.
      if ("branchName" in cols) {
        return {
          from: () => ({
            where: () => Object.assign(Promise.resolve(state.workspaceRows ?? []), { limit: () => Promise.resolve(state.workspaceRows ?? []) }),
          }),
        };
      }
      // SUP-17133: `resolveDeliveryIdentity` reads the issue row by `identifier`
      // (its projection also carries `executionWorkspaceId`, so this must be
      // checked before the `executionWorkspaceId`-only read below).
      if ("identifier" in cols) {
        return {
          from: () => ({
            where: () =>
              Object.assign(Promise.resolve([
                {
                  identifier: state.deliveryIdentity?.identifier ?? null,
                  projectId: state.deliveryIdentity?.projectId ?? null,
                  projectWorkspaceId: state.deliveryIdentity?.projectWorkspaceId ?? null,
                  executionWorkspaceId: state.deliveryIdentity?.executionWorkspaceId ?? null,
                  executionState: state.issueExecutionState ?? null,
                },
              ]), { limit: () => Promise.resolve([{
                identifier: state.deliveryIdentity?.identifier ?? null,
                executionWorkspaceId: state.deliveryIdentity?.executionWorkspaceId ?? null,
                executionState: state.issueExecutionState ?? null,
              }]) }),
          }),
        };
      }
      // SUP-17133: `resolveCardDeliveryBranchOwnership` reads the issue row's
      // `executionWorkspaceId` (distinct from the `executionState` read below).
      if ("executionWorkspaceId" in cols) {
        return {
          from: () => ({
            where: () =>
              Promise.resolve([
                { executionWorkspaceId: state.deliveryIdentity?.executionWorkspaceId ?? null },
              ]),
          }),
        };
      }
      // Round 9: the authority guard reads the card (status, policy, state) and its decision rows.
      if ("executionPolicy" in cols) {
        return {
          from: () => ({
            where: () => ({
              limit: () => Promise.resolve([{ status: "done", executionPolicy: null, executionState: state.issueExecutionState ?? null }]),
            }),
          }),
        };
      }
      if ("actorAgentId" in cols) {
        return { from: () => ({ where: () => Promise.resolve(state.decisionRows ?? []) }) };
      }
      if ("principalId" in cols) {
        return { from: () => ({ innerJoin: () => ({ where: () => Promise.resolve(state.memberRows ?? []) }) }) };
      }
      if ("executionState" in cols) {
        return {
          from: () => ({
            where: () =>
              Promise.resolve([
                { executionState: state.issueExecutionState ?? null },
              ]),
          }),
        };
      }
      if ("childIssueId" in cols && !("ancestorIssueId" in cols)) {
        return { from: () => ({ where: () => Promise.resolve(
          (state.childCarrierRows ?? []).filter((row) => row.ancestorIssueId === (state.sweptIssueId ?? ISSUE)),
        ) }) };
      }
      if ("ancestorIssueId" in cols && "childIssueId" in cols) {
        return { from: () => ({ where: () => Promise.resolve(state.childCarrierRows ?? []) }) };
      }
      // Company-wide PR-scoped read (new) returns every sibling's landing row for
      // the PR; a reverted per-issue read is narrowed to this card's own rows.
      const landingRows =
        "entityId" in cols
          ? state.existingLandingRows
          : state.existingLandingRows.filter(
              (row) => state.sweptIssueId === undefined || row.entityId === state.sweptIssueId,
            );
      return {
        from: () => ({
          where: () => Promise.resolve(landingRows),
        }),
      };
    }),
  };
}

function mockResolver(implementation: (input: unknown) => Promise<unknown>) {
  const resolve = vi.fn(implementation);
  mockCreateGitHubExternalObjectProvider.mockReset();
  mockCreateGitHubExternalObjectProvider.mockReturnValue({
    detector: {},
    resolvers: [{ providerKey: "github", objectType: "pull_request", resolve }],
  });
  return resolve;
}

const COMPANY = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const ISSUE = "33333333-3333-4333-8333-333333333333";
// Pinned sweep clock. In-window skips are >= 24h and <= 7d older than this.
const NOW = "2026-08-19T00:00:00Z";
const fixedNow = () => new Date(NOW);
// 3 days old: past the 24h grace, inside the 7d lookback.
const IN_WINDOW = "2026-08-16T00:00:00Z";
// SUP-15315: live head + a stranded approval-stamp SHA (mirrors TSP #3447's
// executed-migration head vs. its pinned e7e741b… stamp).
const LIVE_SHA = "57726532dcd765819df8f76f102d15db68afd99a";
const STAMPED_SHA = "e7e741b79a7da0b7eedb227b5091aad71c2ee843";

function linkedPr(overrides: Record<string, unknown> = {}) {
  return {
    id: "eo-3158",
    owner: "paperclipai",
    repo: "paperclip",
    number: 3158,
    nodeId: null,
    headRefName: "SUP-branch",
    displayName: "paperclipai/paperclip#3158",
    cachedState: "open",
    lastErrorCode: null,
    ...overrides,
  };
}

function candidateRow(overrides: {
  status?: string;
  id?: string;
  identifier?: string | null;
  assigneeAgentId?: string | null;
  deliveryRequirement?: "repository_delivery" | "record_only";
  createdAt?: string;
  reason?: string;
  skipReason?: string;
} = {}) {
  const createdAt = overrides.createdAt ?? IN_WINDOW;
  const reason = overrides.reason ?? "open_linked_prs_decision_carried:1";
  return {
    details: {
      identifier: "SUP-13326",
      reason,
      skipReason: overrides.skipReason ?? reason,
      prs: "paperclipai/paperclip#3158",
    },
    createdAt: new Date(createdAt),
    issue: {
      id: overrides.id ?? ISSUE,
      companyId: COMPANY,
      status: overrides.status ?? "done",
      identifier: overrides.identifier ?? "SUP-13326",
      assigneeAgentId: overrides.assigneeAgentId === undefined ? AGENT : overrides.assigneeAgentId,
      deliveryRequirement: overrides.deliveryRequirement ?? "repository_delivery",
      updatedAt: CARD_UPDATED_AT,
    },
  };
}

  // SUP-14900: an arming-refusal candidate — the closing transition's arming was
  // refused (head_unresolvable, …), so the guard recorded no decision-carried skip
  // and the only signal the sweep can key on is `refusalReason`.
  function refusalCandidateRow(overrides: {
    status?: string;
    identifier?: string | null;
    assigneeAgentId?: string | null;
    createdAt?: string;
    refusalReason?: string;
  } = {}) {
    const createdAt = overrides.createdAt ?? IN_WINDOW;
    const refusalReason =
      overrides.refusalReason ??
      "status:skipped:head_unresolvable: no open PR carries the approved head for paperclipai/paperclip pull/364";
    return {
      details: {
        identifier: "SUP-14849",
        refusalReason,
        headSha: null,
        decisionOutcome: "approved",
      },
      createdAt: new Date(createdAt),
      issue: {
        id: ISSUE,
        companyId: COMPANY,
        status: overrides.status ?? "done",
        identifier: overrides.identifier ?? "SUP-14849",
        assigneeAgentId: overrides.assigneeAgentId === undefined ? AGENT : overrides.assigneeAgentId,
        updatedAt: CARD_UPDATED_AT,
      },
    };
  }

  // SUP-15381 (ADR-091 D1): a shared-carrier child whose close was refused by the
  // prefix predicate. The refusalReason carries the EXACT marker the monitor keys
  // on — `does not carry this card's identifier prefix` — which ONLY the D1
  // shared-workspace narrowing emits (a single-card head_unresolvable refusal does
  // not). This is the SUP-15098 / SUP-15126 / SUP-15203 shape.
  function sharedCarrierRefusalCandidateRow(overrides: {
    identifier?: string | null;
    assigneeAgentId?: string | null;
    refusalReason?: string;
  } = {}) {
    const refusalReason =
      overrides.refusalReason ??
      "status:skipped:not_delivered: PR #455 head paperclipai/paperclip:SUP-15098-branch does not carry this card's identifier prefix SUP-15098-; this card shares execution workspace branch SUP-15098-branch with another issue, so that branch is not its delivery branch (ADR-091 D1)";
    return {
      details: {
        identifier: "SUP-15098",
        refusalReason,
        headSha: null,
        decisionOutcome: "approved",
      },
      createdAt: new Date(IN_WINDOW),
      issue: {
        id: ISSUE,
        companyId: COMPANY,
        status: "done",
        identifier: overrides.identifier ?? "SUP-15098",
        assigneeAgentId: overrides.assigneeAgentId === undefined ? AGENT : overrides.assigneeAgentId,
      },
    };
  }


const mergedSnapshot = {
  ok: true,
  snapshot: {
    statusKey: "merged",
    statusCategory: "succeeded",
    statusTone: "success",
    data: { state: "closed", merged: true, merged_at: "2026-08-18T20:34:57Z", headRef: "SUP-13326-branch", headRepoFullName: "paperclipai/paperclip" },
  },
} as unknown as ExternalObjectResolveResult;
// SUP-13326 / #3158 fixture shape: closed without merging.
const closedSnapshot = {
  ok: true,
  snapshot: {
    statusKey: "closed",
    statusCategory: "closed",
    statusTone: "muted",
    data: { state: "closed", merged: false, closed_at: "2026-08-18T20:34:57Z", headRef: "SUP-13326-branch", headRepoFullName: "paperclipai/paperclip" },
  },
} as unknown as ExternalObjectResolveResult;
// #3145 fixture shape: still open past the grace window.
const openSnapshot = {
  ok: true,
  snapshot: {
    statusKey: "open",
    statusCategory: "open",
    statusTone: "info",
    data: { state: "open", merged: false, draft: false },
  },
} as unknown as ExternalObjectResolveResult;
const unknownDraftOpenSnapshot = {
  ok: true,
  snapshot: {
    statusKey: "open",
    statusCategory: "open",
    statusTone: "info",
    data: { state: "open", merged: false },
  },
} as unknown as ExternalObjectResolveResult;
// SUP-16689: an OPEN PR whose LIVE snapshot reports `draft: true`.
const draftOpenSnapshot = {
  ok: true,
  snapshot: {
    statusKey: "draft",
    statusCategory: "waiting",
    statusTone: "warning",
    data: { state: "open", merged: false, draft: true, headRepoFullName: "paperclipai/paperclip" },
  },
} as unknown as ExternalObjectResolveResult;
// What the real resolver reports when resolveGitHubToken has no credential.
const authUnavailable = {
  ok: false,
  liveness: "auth_required",
  errorCode: "github_token_unavailable",
} as unknown as ExternalObjectResolveResult;
// Cached-only / 404 row: live snapshot carries no readable PR state.
const notFoundSnapshot = {
  ok: true,
  snapshot: {
    statusKey: "not_found",
    statusCategory: "unknown",
    statusTone: "neutral",
    data: { notFound: true },
  },
} as unknown as ExternalObjectResolveResult;

const ownDraftContext = {
  deliveryIdentity: { identifier: "SUP-13326", executionWorkspaceId: "ws-draft" },
  workspaceRows: [{
    branchName: "SUP-13326-branch",
    repoUrl: "https://github.com/paperclipai/paperclip",
    sourceIssueId: null,
    mode: "isolated_workspace",
  }],
} satisfies Pick<DbState, "deliveryIdentity" | "workspaceRows">;

// The live head identity of a PR this card delivered.
const OWN_HEAD = { headRef: "SUP-13326-branch", headRepoFullName: "paperclipai/paperclip" };
// A merely mentioned PR: another card's branch in the same repository.
const foreignHead = (snapshot: ExternalObjectResolveResult) => {
  const own = snapshot as unknown as { snapshot: { data: Record<string, unknown> } };
  return {
    ...own,
    snapshot: { ...own.snapshot, data: { ...own.snapshot.data, headRef: "SUP-999-branch" } },
  } as unknown as ExternalObjectResolveResult;
};

function makeService(
  state: DbState,
  opts: {
    now?: () => Date;
    wakeup?: unknown;
    sweepIntervalMs?: number;
    graceMs?: number;
    reenqueueGraceMs?: number;
  } = {},
) {
  const db = makeDb(state);
  const service = createDoneCloseLandingBackstopService(db as never, {
    now: opts.now ?? fixedNow,
    sweepIntervalMs: opts.sweepIntervalMs ?? 0,
    ...(opts.wakeup ? { wakeup: opts.wakeup as never } : {}),
    ...(opts.graceMs !== undefined ? { graceMs: opts.graceMs } : {}),
    ...(opts.reenqueueGraceMs !== undefined ? { reenqueueGraceMs: opts.reenqueueGraceMs } : {}),
  });
  return { db, state, service };
}

beforeEach(() => {
  mockLogActivity.mockReset();
  mockLogActivity.mockResolvedValue({ id: "activity-row" });
  mockAddComment.mockClear();
  mockUpdate.mockClear();
  mockResolveLinkedPullRequestsWithState.mockReset();
  mockResolveCardPullRequest.mockReset();
  mockResolveGitHubTokenForRepo.mockReset();
  mockResolveGitHubTokenCandidatesForRepo.mockReset();
  mockEnableAutoMerge.mockReset();
  mockDisableAutoMerge.mockReset();
  mockForgetArm.mockReset().mockResolvedValue(undefined);
  mockSettleEnable.mockReset().mockResolvedValue(undefined);
  mockOpenArmRecord.mockReset().mockResolvedValue({ ok: true, forget: mockForgetArm, settleEnable: mockSettleEnable });
  mockFetchGitHubNodeId.mockReset();
  mockFetchHeadViaTokenCandidates.mockReset();
  mockFetchHeadApprovedStatusViaTokenCandidates.mockReset();
  // SUP-15953 default: no recent ejection, live head = LIVE_SHA, so the changed-
  // since-ejection predicate allows and pre-existing tests keep their behaviour.
  mockFetchLastMergeQueueEjectionViaTokenCandidates.mockReset();
  mockFetchLastMergeQueueEjectionViaTokenCandidates.mockResolvedValue({
    ok: true,
    headRefOid: LIVE_SHA,
    headCommitAt: "2026-08-18T16:07:16Z",
    lastEjection: null,
  });
  mockVerifyMergedPullRequestOnBaseBranch.mockReset();
  mockResolveCardDeliveryBaseRef.mockReset();
  mockCreateGitHubExternalObjectProvider.mockReset();
  mockResolveCarrierOwner.mockReset();
  mockResolveCarrierOwner.mockResolvedValue(null);
  mockIssueInBlockerClosure.mockReset();
  mockIssueInBlockerClosure.mockResolvedValue(false);
  mockListNonTerminalRootCauseBlockers.mockReset();
  mockListNonTerminalRootCauseBlockers.mockResolvedValue([]);
});

describe("classifyPullRequestLanding", () => {
  it("classifies from the raw provider snapshot, never from cached state", () => {
    expect(classifyPullRequestLanding(mergedSnapshot)).toBe("merged");
    expect(classifyPullRequestLanding(closedSnapshot)).toBe("closed");
    expect(classifyPullRequestLanding(openSnapshot)).toBe("open");
    expect(classifyPullRequestLanding(authUnavailable)).toBe("unknown");
    expect(classifyPullRequestLanding(notFoundSnapshot)).toBe("unknown");
  });
});

describe("done-close-landing discovery predicate (AC1 — #514-class card)", () => {
  // AC1 proof anchor: the VERBATIM live row recorded on SUP-14959 when it closed
  // done with an open linked PR. This is the concrete row that proves the sweep's
  // discovery predicate catches a "published-but-un-merged" card (#514-class).
  //   action   = issue.done_transition_guard_skipped
  //   reason   = open_linked_prs_decision_carried:1
  //   prs      = tea-core/paperclip#514
  //   createdAt= 2026-09-04T15:59:15.623Z
  //   issue    = 794fc6b8-... status=done identifier=SUP-14959
  const sup14959Row = {
    details: {
      prs: "tea-core/paperclip#514",
      reason: "open_linked_prs_decision_carried:1",
      identifier: "SUP-14959",
      skipReason: "open_linked_prs_decision_carried:1",
    },
    createdAt: new Date("2026-09-04T15:59:15.623Z"),
    issue: {
      id: "794fc6b8-7e52-467a-b4d7-99b93ef30f19",
      companyId: COMPANY,
      status: "done",
      identifier: "SUP-14959",
      assigneeAgentId: "3ff8593a-4231-4c76-9b72-446f668bf8cc",
    },
  };
  // A lookback/grace window that contains SUP-14959's real transition timestamp.
  const windowStart = new Date("2026-08-28T00:00:00Z");
  const graceCutoff = new Date("2026-09-05T00:00:00Z");

  it("compiles the actual discovery WHERE to the #514-class predicate", () => {
    const db = createDb("postgres://user:pass@127.0.0.1:59999/probe");
    const compiled = buildDiscoveryQuery(db, windowStart, graceCutoff).toSQL();
    // The decision-carried arm keys on the guard's skip reason via ->>'reason'.
    expect(compiled.sql).toContain(
      `"activity_log"."details"->>'reason' LIKE 'open_linked_prs_decision_carried:%'`,
    );
    // The arming-refusal arm keys on the explicit refusal action (SUP-14900).
    expect(compiled.params).toContain("issue.merge_arming_refused_on_close");
    expect(compiled.params).toContain("record_only");
    // Only issue-scoped rows, joined to the card, and only cards still `done`.
    expect(compiled.sql).toContain(`inner join "issues"`);
    expect(compiled.sql).toContain(`"activity_log"."entity_id" = "issues"."id"`);
    expect(compiled.params).toContain("issue");
    expect(compiled.params).toContain("issue.done_transition_guard_skipped");
    expect(compiled.params).toContain("done");
    // The time window is bound, not omitted.
    const asMs = (v: unknown) =>
      v instanceof Date ? v.getTime() : typeof v === "string" ? Date.parse(v) : null;
    expect(compiled.params.map(asMs)).toContain(windowStart.getTime());
    expect(compiled.params.map(asMs)).toContain(graceCutoff.getTime());
  });

  it("discovers only its own blocked draft parks for notification retries", () => {
    const db = createDb("postgres://user:pass@127.0.0.1:59999/probe");
    const query = buildDiscoveryQuery(db, windowStart, graceCutoff).toSQL();
    expect(query.sql).toContain(`"issues"."unblock_descriptor"->>'owner'`);
    expect(query.sql).toContain(`"issues"."unblock_descriptor"->>'action'`);
    expect(query.params).toContain("blocked");

    const parked = candidateRow({ status: "blocked", createdAt: "2026-08-01T00:00:00Z" });
    Object.assign(parked.issue, {
      unblockDescriptor: {
        owner: "board",
        action: "Run gh pr ready 3158 for paperclipai/paperclip#3158, then republish approval at the ready head via the board merge-arming/republish action",
      },
    });
    expect(selectLandingCandidates([parked], windowStart, graceCutoff)).toHaveLength(1);
    const unrelated = candidateRow({ status: "blocked" });
    Object.assign(unrelated.issue, { unblockDescriptor: { owner: "board", action: "Review blocker" } });
    expect(selectLandingCandidates([unrelated], windowStart, graceCutoff)).toHaveLength(0);
  });

  it("selects the verbatim SUP-14959 row through selectLandingCandidates", () => {
    const selected = selectLandingCandidates([sup14959Row], windowStart, graceCutoff);
    expect(selected).toHaveLength(1);
    expect(selected[0].issue.id).toBe("794fc6b8-7e52-467a-b4d7-99b93ef30f19");
    expect(selected[0].details as Record<string, unknown>).toMatchObject({
      reason: "open_linked_prs_decision_carried:1",
      prs: "tea-core/paperclip#514",
    });
  });

  it("selects an arming-refusal row (SUP-14900) with the same window logic", () => {
    const refusalRow = {
      details: {
        refusalReason:
          "status:skipped:head_unresolvable: no open PR carries the approved head for tea-core/paperclip pull/514",
      },
      createdAt: new Date("2026-09-04T09:00:00Z"),
      issue: {
        id: "88888888-8888-4888-8888-888888888888",
        companyId: COMPANY,
        status: "done",
        identifier: "SUP-14900",
        assigneeAgentId: AGENT,
      },
    };
    const selected = selectLandingCandidates([refusalRow], windowStart, graceCutoff);
    expect(selected).toHaveLength(1);
  });

  // SUP-15394: the arming-refusal row the post-approval close hook now records
  // when the ACTUATOR refuses a PR the publisher already stamped. Its
  // refusalReason carries the actuator's exact skip message; the backstop must
  // still pick the card up so it is not left unqueued and quiet.
  it("selects a SUP-15394 arming-refusal row whose actuator refused no-pr (AC#3)", () => {
    const row = {
      details: {
        identifier: "SUP-15394",
        refusalReason: "skipped:no-pr: No linked pull request found",
        headSha: null,
        decisionOutcome: "approved",
      },
      createdAt: new Date("2026-09-04T09:00:00Z"),
      issue: {
        id: "99999999-9999-4999-8999-999999999999",
        companyId: COMPANY,
        status: "done",
        identifier: "SUP-15394",
        assigneeAgentId: AGENT,
      },
    };
    const selected = selectLandingCandidates([row], windowStart, graceCutoff);
    expect(selected).toHaveLength(1);
    expect(selected[0]!.issue.id).toBe("99999999-9999-4999-8999-999999999999");
    expect((selected[0]!.details as Record<string, unknown>).refusalReason).toBe(
      "skipped:no-pr: No linked pull request found",
    );
  });

  it("excludes the documented edge cases", () => {
    // (a) never-linked/never-armed: a plain "ahead, N PRs open" close with no
    // decision-carried reason and no refusalReason is NOT a candidate. This pins
    // the known limitation honestly — such a card produces no qualifying row.
    const plainCloseRow = candidateRow({
      reason: "open_linked_prs:2",
      skipReason: "open_linked_prs:2",
    });
    // (b) a card that is no longer `done`.
    const notDoneRow = candidateRow({ status: "in_review" });
    // (c) a transition outside the lookback window (too old).
    const outOfWindowRow = candidateRow({ createdAt: "2026-08-01T00:00:00Z" });
    // (d) a decision-carrying reason with a different prefix.
    const otherPrefixRow = candidateRow({
      reason: "ahead_by_no_merged_pr_decision_carried:2",
      skipReason: "ahead_by_no_merged_pr_decision_carried:2",
    });

    for (const row of [plainCloseRow, notDoneRow, outOfWindowRow, otherPrefixRow]) {
      expect(selectLandingCandidates([row], windowStart, graceCutoff)).toHaveLength(0);
    }
  });

  it("discovers only the decision-carried raw row from a mixed raw activity_log set", async () => {
    const qualifying = candidateRow(); // issue id = ISSUE, decision-carried, done, in-window
    const plainClose = {
      details: {
        prs: "paperclipai/paperclip#999",
        reason: "open_linked_prs:2",
        skipReason: "open_linked_prs:2",
        identifier: "SUP-9999",
      },
      createdAt: new Date(IN_WINDOW),
      issue: {
        id: "44444444-4444-4444-8444-444444444444",
        companyId: COMPANY,
        status: "done",
        identifier: "SUP-9999",
        assigneeAgentId: AGENT,
      },
    };
    const { service } = makeService({
      candidates: [qualifying, plainClose],
      existingLandingRows: [],
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => mergedSnapshot);

    const result = await service.sweep();

    // Only the decision-carried card is a candidate; the plain-close card is
    // excluded by the discovery predicate + qualification, so its PR is never
    // resolved.
    expect(result.candidates).toBe(1);
    expect(result.confirmed).toBe(1);
    expect(mockResolveLinkedPullRequestsWithState).toHaveBeenCalledTimes(1);
  });
});

describe("createDoneCloseLandingBackstopService", () => {
  it("skips a record-only candidate before PR resolution or side effects", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      {
        candidates: [candidateRow({ deliveryRequirement: "record_only" })],
        existingLandingRows: [],
      },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    const resolve = mockResolver(async () => closedSnapshot);

    const result = await service.sweep();

    expect(result).toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 0,
      draftStranded: 0,
      unarmable: [],
    });
    expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
    expect(mockResolveCardPullRequest).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("emits issue.done_close_landing_confirmed for a merged decision-carried PR and raises nothing else", async () => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [],
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => mergedSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 1,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });

    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      actorType: "system",
      actorId: "system:done-close-landing-backstop",
      action: "issue.done_close_landing_confirmed",
      entityType: "issue",
      entityId: ISSUE,
      details: {
        identifier: "SUP-13326",
        pr: "paperclipai/paperclip#3158",
        prState: "merged",
        closedAt: "2026-08-18T20:34:57Z",
        skipReason: "open_linked_prs_decision_carried:1",
        refusal: false,
      },
    }));
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  it("emits issue.done_close_landing_failed with a system comment and assignee wake when the PR closed unmerged", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      { candidates: [candidateRow()], existingLandingRows: [] },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => closedSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 1,
      deferred: 0,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });

    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_failed",
      details: expect.objectContaining({
        pr: "paperclipai/paperclip#3158",
        prState: "closed",
        closedAt: "2026-08-18T20:34:57Z",
        skipReason: "open_linked_prs_decision_carried:1",
      }),
    }));
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    const [commentIssueId, commentBody, commentActor, commentOptions] = mockAddComment.mock.calls[0]!;
    expect(commentIssueId).toBe(ISSUE);
    expect(commentBody).toContain("[Done-close landing] SUP-13326: PR paperclipai/paperclip#3158 is closed");
    expect(commentActor).toEqual({});
    expect(commentOptions).toEqual({ authorType: "system" });
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledWith(AGENT, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: ISSUE, mutation: "comment" },
    });
  });

  it("escalates when the PR is still open past the grace window and merge arming lane is closed", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      { candidates: [candidateRow()], existingLandingRows: [], companyMergeArmingEnabled: false },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 3145, displayName: "paperclipai/paperclip#3145" }),
    ]);
    mockResolver(async () => openSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 1, draftStranded: 0,
      unarmable: [
        {
          identifier: "SUP-13326",
          pr: "paperclipai/paperclip#3145",
          reason: expect.stringContaining("merge arming lane is closed for this company (mergeArmingEnabled=false)"),
        },
      ],
    });
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_escalated",
      details: expect.objectContaining({
        pr: "paperclipai/paperclip#3145",
        prState: "open",
        reason: expect.stringContaining("mergeArmingEnabled=false"),
      }),
    }));
    expect(mockUpdate).toHaveBeenCalledWith(ISSUE, expect.objectContaining({
      status: "blocked",
      unblockDescriptor: expect.objectContaining({
        owner: "board",
        action: expect.stringContaining("PR paperclipai/paperclip#3145"),
      }),
    }));
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("still records unarmable after the PR was already escalated, without re-escalating", async () => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [
        {
          action: "issue.done_close_landing_escalated",
          entityId: ISSUE,
          details: { pr: "paperclipai/paperclip#3145" },
        },
      ],
      companyMergeArmingEnabled: false,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 3145, displayName: "paperclipai/paperclip#3145" }),
    ]);
    mockResolver(async () => openSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 0, draftStranded: 0,
      unarmable: [
        {
          identifier: "SUP-13326",
          pr: "paperclipai/paperclip#3145",
          reason: expect.stringContaining("merge arming lane is closed for this company (mergeArmingEnabled=false)"),
        },
      ],
    });
    expect(mockLogActivity).toHaveBeenCalledTimes(0);
    expect(mockUpdate).toHaveBeenCalledTimes(0);
    expect(mockAddComment).toHaveBeenCalledTimes(0);
  });

  it("escalates an arming-refusal card whose linked PR is still open past grace (SUP-14900)", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      { candidates: [refusalCandidateRow()], existingLandingRows: [], companyMergeArmingEnabled: false },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 364, displayName: "paperclipai/paperclip#364" }),
    ]);
    mockResolver(async () => openSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 1, draftStranded: 0,
      unarmable: [
        {
          identifier: "SUP-14849",
          pr: "paperclipai/paperclip#364",
          reason: expect.stringContaining("merge arming lane is closed for this company (mergeArmingEnabled=false)"),
        },
      ],
    });

    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_escalated",
      details: expect.objectContaining({
        identifier: "SUP-14849",
        pr: "paperclipai/paperclip#364",
        prState: "open",
        refusal: true,
        skipReason: expect.stringContaining("head_unresolvable"),
      }),
    }));
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    const [commentIssueId, commentBody] = mockAddComment.mock.calls[0]!;
    expect(commentIssueId).toBe(ISSUE);
    expect(commentBody).toContain("merge arming lane is closed");
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("confirms (not flags) an arming-refusal card whose linked PR did merge (SUP-14900 negative)", async () => {
    const { service } = makeService({
      candidates: [refusalCandidateRow()],
      existingLandingRows: [],
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 364, displayName: "paperclipai/paperclip#364" }),
    ]);
    mockResolver(async () => mergedSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 1,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });

    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_confirmed",
      details: expect.objectContaining({
        pr: "paperclipai/paperclip#364",
        prState: "merged",
        refusal: true,
      }),
    }));
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  describe("SUP-14917: zero cached mentions resolved via the shared workspace discovery", () => {
    const workspacePr = {
      kind: "single" as const,
      owner: "paperclipai",
      repo: "paperclip",
      number: 455,
      displayName: "paperclipai/paperclip#455",
      headRefName: "SUP-branch",
      source: "workspace" as const,
    };

    it("escalates a done card whose workspace-resolved PR is open past the grace window when lane closed (AC2)", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        { candidates: [candidateRow()], existingLandingRows: [], companyMergeArmingEnabled: false },
        { wakeup },
      );
      // Zero cached mentions; the shared resolution finds the delivered PR by workspace.
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([]);
      mockResolveCardPullRequest.mockResolvedValue(workspacePr);
      mockResolver(async () => openSnapshot);

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 1, draftStranded: 0, unarmable: [{ identifier: expect.any(String), pr: expect.any(String), reason: expect.any(String) }],
      });

      expect(mockResolveCardPullRequest).toHaveBeenCalledTimes(1);
      expect(mockLogActivity).toHaveBeenCalledTimes(1);
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_escalated",
        details: expect.objectContaining({
          pr: "paperclipai/paperclip#455",
          prState: "open",
        }),
      }));
      expect(wakeup).toHaveBeenCalledTimes(1);
    });

    it("stays silent when the shared resolution finds no PR by any path (AC3)", async () => {
      const { service } = makeService({
        candidates: [candidateRow()],
        existingLandingRows: [],
      });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([]);
      mockResolveCardPullRequest.mockResolvedValue({ kind: "none" });
      mockResolver(async () => openSnapshot);

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 0, draftStranded: 0, unarmable: [],
      });
      expect(mockLogActivity).not.toHaveBeenCalled();
      expect(mockAddComment).not.toHaveBeenCalled();
    });

    it("defers (never reports) when the shared resolution is ambiguous or undetermined (AC4)", async () => {
      const { service } = makeService({
        candidates: [candidateRow()],
        existingLandingRows: [],
      });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([]);
      mockResolveCardPullRequest.mockResolvedValue({
        kind: "ambiguous",
        reason: "mention-workspace-disagreement",
        displayNames: ["paperclipai/paperclip#455", "paperclipai/paperclip#42"],
      });
      mockResolver(async () => openSnapshot);

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 1,
        reenqueued: 0,
        escalated: 0, draftStranded: 0, unarmable: [],
      });
      expect(mockLogActivity).not.toHaveBeenCalled();
      expect(mockAddComment).not.toHaveBeenCalled();
    });
  });

  describe("SUP-23140: recorded finalDelivery discharge", () => {
    const finalDelivery = {
      owner: "tea-core",
      repo: "paperclip",
      number: 1098,
      headSha: "cc4757c92cb5f2c3435a4e69fedbe25411821eba",
      decisionId: "decision-1",
    };
    const finalMergeSha = "4840166b1507db592226b3178c9224706edc8a13";
    const issueExecutionState = { approvalStatus: { finalDelivery } };
    const finalMergedSnapshot = {
      ok: true,
      snapshot: {
        statusKey: "merged",
        statusCategory: "succeeded",
        statusTone: "success",
        data: {
          provider: "github",
          owner: "tea-core",
          repo: "paperclip",
          number: 1098,
          state: "closed",
          merged: true,
          draft: false,
          headRef: "SUP-22668-delivery",
          headSha: finalDelivery.headSha,
          headRepoFullName: "tea-core/paperclip",
          baseRef: "fold/tea-patches-v2026.722.0",
          merged_at: "2026-11-04T20:10:31Z",
          merge_commit_sha: finalMergeSha,
        },
      },
    } as unknown as ExternalObjectResolveResult;

    function primeFinalDelivery(
      mentions: Array<Record<string, unknown>> = [],
      verification: Record<string, unknown> = { outcome: "proven" },
      finalSnapshot: ExternalObjectResolveResult = finalMergedSnapshot,
    ) {
      mockResolveLinkedPullRequestsWithState.mockResolvedValue(mentions);
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_test_token",
        scope: "company",
        secretName: "github-token",
      });
      mockResolveGitHubTokenCandidatesForRepo.mockResolvedValue([{ token: "ghp_test_token" }]);
      mockResolveCardDeliveryBaseRef.mockResolvedValue("fold/tea-patches-v2026.722.0");
      mockVerifyMergedPullRequestOnBaseBranch.mockResolvedValue(verification);
      return mockResolver(async (input: unknown) =>
        (input as { object: { externalId: string } }).object.externalId.endsWith("pull/1098")
          ? finalSnapshot
          : openSnapshot,
      );
    }

    it("AC1: discharges a merged finalDelivery with no mention rows and leaves the card done", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        { candidates: [candidateRow()], existingLandingRows: [], issueExecutionState },
        { wakeup },
      );
      primeFinalDelivery();

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 1,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 0,
        draftStranded: 0,
        unarmable: [],
      });

      expect(mockResolveCardPullRequest).not.toHaveBeenCalled();
      expect(mockVerifyMergedPullRequestOnBaseBranch).toHaveBeenCalledWith(
        "ghp_test_token",
        "tea-core",
        "paperclip",
        "fold/tea-patches-v2026.722.0",
        finalMergeSha,
        { requireVerifiedBranch: true },
      );
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_confirmed",
        entityId: ISSUE,
        details: expect.objectContaining({
          pr: "tea-core/paperclip#1098",
          prState: "merged",
        }),
      }));
      expect(mockAddComment).toHaveBeenCalledTimes(1);
      expect(mockAddComment.mock.calls[0]![1]).toContain("tea-core/paperclip#1098");
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(wakeup).not.toHaveBeenCalled();
    });

    it("AC2: a stale foreign mention cannot re-open a card discharged by finalDelivery", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          issueExecutionState,
          companyMergeArmingEnabled: false,
        },
        { wakeup },
      );
      primeFinalDelivery([
        linkedPr({
          id: "eo-1083",
          owner: "tea-core",
          repo: "paperclip",
          number: 1083,
          displayName: "tea-core/paperclip#1083",
        }),
      ]);

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 1,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 0,
        draftStranded: 0,
        unarmable: [],
      });

      expect(mockAddComment).toHaveBeenCalledTimes(1);
      expect(mockAddComment.mock.calls[0]![1]).toContain("tea-core/paperclip#1098");
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(wakeup).not.toHaveBeenCalled();
    });

    it("does not repeat a previously recorded finalDelivery discharge", async () => {
      const state: DbState = {
        candidates: [candidateRow()],
        existingLandingRows: [],
        issueExecutionState,
      };
      const { service } = makeService(state);
      const resolve = primeFinalDelivery();

      await service.sweep();
      state.existingLandingRows.push({
        action: "issue.done_close_landing_confirmed",
        entityId: ISSUE,
        details: { pr: "tea-core/paperclip#1098" },
      });
      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 0,
        draftStranded: 0,
        unarmable: [],
      });

      expect(resolve).toHaveBeenCalledTimes(1);
      expect(mockLogActivity).toHaveBeenCalledTimes(1);
      expect(mockAddComment).toHaveBeenCalledTimes(1);
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("rotates credentials while proving finalDelivery merge ancestry", async () => {
      const { service } = makeService({
        candidates: [candidateRow()], existingLandingRows: [], issueExecutionState,
      });
      primeFinalDelivery();
      mockResolveGitHubTokenCandidatesForRepo.mockResolvedValue([{ token: "expired" }, { token: "working" }]);
      mockVerifyMergedPullRequestOnBaseBranch
        .mockResolvedValueOnce({ outcome: "auth-failed", status: 403 })
        .mockResolvedValueOnce({ outcome: "proven" });

      await service.sweep();

      expect(mockVerifyMergedPullRequestOnBaseBranch.mock.calls.map((call) => call[0])).toEqual(["expired", "working"]);
      expect(mockLogActivity).toHaveBeenCalledTimes(1);
      expect(mockAddComment).toHaveBeenCalledTimes(1);
    });

    it("defers a merged finalDelivery whose live head differs from the certified head", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        { candidates: [candidateRow()], existingLandingRows: [], issueExecutionState },
        { wakeup },
      );
      const movedSnapshot = structuredClone(finalMergedSnapshot);
      if (movedSnapshot.ok) {
        (movedSnapshot.snapshot.data as Record<string, unknown>).headSha = "d".repeat(40);
      }
      primeFinalDelivery([], { outcome: "proven" }, movedSnapshot);

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 1,
        reenqueued: 0,
        escalated: 0,
        draftStranded: 0,
        unarmable: [],
      });

      expect(mockVerifyMergedPullRequestOnBaseBranch).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalled();
      expect(mockAddComment).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(wakeup).not.toHaveBeenCalled();
    });

    it("defers a merged finalDelivery whose merge commit is not proven on the delivery base", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        { candidates: [candidateRow()], existingLandingRows: [], issueExecutionState },
        { wakeup },
      );
      primeFinalDelivery([], { outcome: "unproven", reason: "not an ancestor" });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 1,
        reenqueued: 0,
        escalated: 0,
        draftStranded: 0,
        unarmable: [],
      });

      expect(mockLogActivity).not.toHaveBeenCalled();
      expect(mockAddComment).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(wakeup).not.toHaveBeenCalled();
    });
  });

  describe("SUP-14971: superseded-carrier reconciliation across the card's PR set", () => {
    it("reports a closed-unmerged carrier as superseded (audit row, no comment/wake, no failed count) when a sibling merged (AC2, SUP-14849 shape)", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        { candidates: [refusalCandidateRow()], existingLandingRows: [], ...ownDraftContext },
        { wakeup },
      );
      // Two linked PRs on one card: #364 closed-unmerged (the carrier), #368 merged
      // (where the work actually landed). Both are measured in the same sweep.
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 364, displayName: "paperclipai/paperclip#364" }),
        linkedPr({ id: "eo-368", number: 368, displayName: "paperclipai/paperclip#368" }),
      ]);
      mockResolver(async (input: unknown) =>
        (input as { object: { externalId: string } }).object.externalId.endsWith("pull/364")
          ? closedSnapshot
          : mergedSnapshot,
      );

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 1,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 0, draftStranded: 0, unarmable: [],
      });

      // Two audit rows: the merged sibling confirmed, the closed carrier recorded
      // as superseded and named against the merged sibling. No attention taken.
      expect(mockLogActivity).toHaveBeenCalledTimes(2);
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_confirmed",
        details: expect.objectContaining({ pr: "paperclipai/paperclip#368", prState: "merged" }),
      }));
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_failed",
        details: expect.objectContaining({
          pr: "paperclipai/paperclip#364",
          prState: "closed",
          supersededBy: "paperclipai/paperclip#368",
        }),
      }));
      expect(mockAddComment).not.toHaveBeenCalled();
      expect(wakeup).not.toHaveBeenCalled();
    });

    it("still emits the comment and assignee wake for every closed-unmerged PR when no sibling merged (AC3)", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        { candidates: [refusalCandidateRow()], existingLandingRows: [] },
        { wakeup },
      );
      // Two closed-unmerged PRs, no merged sibling: both are genuinely stranded.
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 364, displayName: "paperclipai/paperclip#364" }),
        linkedPr({ id: "eo-368", number: 368, displayName: "paperclipai/paperclip#368" }),
      ]);
      mockResolver(async () => closedSnapshot);

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 2,
        deferred: 0,
        reenqueued: 0,
        escalated: 0, draftStranded: 0, unarmable: [],
      });

      expect(mockAddComment).toHaveBeenCalledTimes(2);
      expect(wakeup).toHaveBeenCalledTimes(2);
      // Both rows are ordinary failures (attention path) with no supersededBy detail.
      const failedDetails = mockLogActivity.mock.calls
        .map((call) => call[1] as { action: string; details: Record<string, unknown> })
        .filter((record) => record.action === "issue.done_close_landing_failed")
        .map((record) => record.details);
      expect(failedDetails).toHaveLength(2);
      for (const details of failedDetails) {
        expect(details).not.toHaveProperty("supersededBy");
      }
    });
  });

  it("never evaluates a done issue without the decision-carried skip row, and ignores other skip reasons", async () => {
    const { service } = makeService({ candidates: [], existingLandingRows: [] });
    const result = await service.sweep();
    expect(result).toEqual({ due: true, candidates: 0, confirmed: 0, failed: 0, deferred: 0, reenqueued: 0, escalated: 0, draftStranded: 0, unarmable: [] });
    expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();

    // Plain close and ahead-by skips carry different reason prefixes: even if
    // one reached the service it must not be evaluated.
    const { service: second } = makeService({
      candidates: [
        candidateRow({
          reason: "ahead_by_no_merged_pr_decision_carried:2",
          skipReason: "ahead_by_no_merged_pr_decision_carried:2",
        }),
      ],
      existingLandingRows: [],
    });
    const secondResult = await second.sweep();
    expect(secondResult.candidates).toBe(0);
    expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("re-running the sweep emits no duplicate activity rows for any (issue, PR) pair", async () => {
    const state: DbState = { candidates: [candidateRow()], existingLandingRows: [] };
    const { service } = makeService(state);
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => mergedSnapshot);

    const first: DoneCloseLandingSweepResult = await service.sweep();
    expect(first).toEqual({ due: true, candidates: 1, confirmed: 1, failed: 0, deferred: 0, reenqueued: 0, escalated: 0, draftStranded: 0, unarmable: [] });
    expect(mockLogActivity).toHaveBeenCalledTimes(1);

    // The first sweep's row now exists; a later sweep must not re-emit.
    state.existingLandingRows.push({
      action: "issue.done_close_landing_confirmed",
      entityId: ISSUE,
      details: { identifier: "SUP-13326", pr: "paperclipai/paperclip#3158" },
    });
    const second = await service.sweep();
    expect(second).toEqual({ due: true, candidates: 1, confirmed: 0, failed: 0, deferred: 0, reenqueued: 0, escalated: 0, draftStranded: 0, unarmable: [] });
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  it("defers unmeasured PRs (credential unavailable / ok:false / cached-only) without emitting either action", async () => {
    const state: DbState = { candidates: [candidateRow()], existingLandingRows: [] };
    const { service } = makeService(state);
    // Cached-only row: never hydrated, so only the live resolver can speak.
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr({ cachedState: null })]);

    mockResolver(async () => authUnavailable);
    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 1,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();

    mockResolver(async () => notFoundSnapshot);
    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 1,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  it("does not evaluate non-done issues whose skip row exists", async () => {
    const { service } = makeService({
      candidates: [
        candidateRow({ status: "in_review" }),
        candidateRow({ status: "todo" }),
      ],
      existingLandingRows: [],
    });
    const result = await service.sweep();
    expect(result.candidates).toBe(0);
    expect(mockResolveLinkedPullRequestsWithState).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("uses the latest skip row as the transition-of-record and never re-triggers older rows", async () => {
    const { service } = makeService({
      candidates: [
        candidateRow({
          createdAt: "2026-08-13T00:00:00Z",
          reason: "open_linked_prs_decision_carried:1",
          skipReason: "open_linked_prs_decision_carried:1",
        }),
        candidateRow({
          createdAt: "2026-08-16T00:00:00Z",
          reason: "open_linked_prs_decision_carried:2",
          skipReason: "open_linked_prs_decision_carried:2",
        }),
      ],
      existingLandingRows: [],
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => closedSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 1,
      deferred: 0,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({
        skipReason: "open_linked_prs_decision_carried:2",
      }),
    }));
  });

  it("skips the wake for issues without an assignee but still surfaces the comment", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      { candidates: [candidateRow({ assigneeAgentId: null })], existingLandingRows: [] },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => closedSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 1,
      deferred: 0,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("keeps every non-due tick a no-op behind the min-interval gate", async () => {
    let clock = new Date(NOW).getTime();
    const state: DbState = { candidates: [candidateRow()], existingLandingRows: [] };
    const db = makeDb(state);
    const service = createDoneCloseLandingBackstopService(db as never, {
      sweepIntervalMs: 60 * 60 * 1000,
      now: () => new Date(clock),
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => mergedSnapshot);

    await expect(service.sweep()).resolves.toMatchObject({ due: true, confirmed: 1 });
    const selectCallsAfterFirst = db.select.mock.calls.length;
    clock += 30 * 1000;
    const second = await service.sweep();
    expect(second).toEqual({ due: false, candidates: 0, confirmed: 0, failed: 0, deferred: 0, reenqueued: 0, escalated: 0, draftStranded: 0, unarmable: [] });
    // Non-due tick performed no database work at all.
    expect(db.select.mock.calls.length).toBe(selectCallsAfterFirst);
    clock += 61 * 60 * 1000;
    await expect(service.sweep()).resolves.toMatchObject({ due: true });
  });

  describe("SUP-14991: re-enqueue and escalate branches for open-past-grace PRs", () => {
    it("re-enqueues the PR when merge arming is enabled and the token resolves", async () => {
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
        },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123", displayName: "paperclipai/paperclip#514" }),
      ]);
      mockResolver(async () => openSnapshot);
      // SUP-15315 gate: live head is covered by the card's pinned stamp → authorized.
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // SUP-17965: the gate verifies the head's real stamp, so stub it as stamped.
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_test_token",
        scope: "company",
        secretName: "github-token",
      });
      mockEnableAutoMerge.mockResolvedValue({ success: true, alreadyQueued: false, error: null, status: 200 });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 1,
        escalated: 0, draftStranded: 0, unarmable: [],
      });

      expect(mockEnableAutoMerge).toHaveBeenCalledTimes(1);
      expect(mockEnableAutoMerge).toHaveBeenCalledWith("ghp_test_token", "PRNode_abc123", { expectedHeadOid: LIVE_SHA, beforeAttempt: expect.any(Function) });
      expect(mockLogActivity).toHaveBeenCalledTimes(1);
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_reenqueued",
        details: expect.objectContaining({
          pr: "paperclipai/paperclip#514",
          prState: "open",
        }),
      }));
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockAddComment).not.toHaveBeenCalled();
    });

    // SUP-20772: a board release (paperclip/approved with a "released by" description) is a human
    // decision, not a review, so it may re-enqueue a card only when the card is certified at that head AND
    // the publisher confirmed that very status (executionState.approvalStatus.releaseConfirmation).
    const certifiedAt = (headSha: string, over: Record<string, unknown> = {}) => ({
      owner: "paperclipai", repo: "paperclip", number: 514, headSha, decisionId: "decision-1", ...over,
    });
    const confirmedAt = (headSha: string, over: Record<string, unknown> = {}) => ({
      owner: "paperclipai", repo: "paperclip", number: 514, headSha, statusId: "7001", ...over,
    });
    it.each([
      ["an uncertified card ignores a board-release status", { approvalStatus: { approvedHeadSha: LIVE_SHA } }, null],
      [
        "a card certified at the live head with a confirmed release counts that status",
        {
          lastDecisionId: "decision-1",
          approvalStatus: { approvedHeadSha: LIVE_SHA, finalDelivery: certifiedAt(LIVE_SHA), releaseConfirmation: confirmedAt(LIVE_SHA) },
        },
        "7001",
      ],
      [
        "a card certified at the live head whose release was never confirmed ignores a board-release status",
        { lastDecisionId: "decision-1", approvalStatus: { approvedHeadSha: LIVE_SHA, finalDelivery: certifiedAt(LIVE_SHA) } },
        null,
      ],
      [
        "a confirmation recorded for another head is not a confirmation of this one",
        {
          lastDecisionId: "decision-1",
          approvalStatus: { approvedHeadSha: LIVE_SHA, finalDelivery: certifiedAt(LIVE_SHA), releaseConfirmation: confirmedAt("e".repeat(40)) },
        },
        null,
      ],
      [
        "a confirmation recorded for another PR is not a confirmation of this one",
        {
          lastDecisionId: "decision-1",
          approvalStatus: { approvedHeadSha: LIVE_SHA, finalDelivery: certifiedAt(LIVE_SHA), releaseConfirmation: confirmedAt(LIVE_SHA, { number: 999 }) },
        },
        null,
      ],
      [
        "a card certified for another PR at the same head ignores a board-release status",
        {
          lastDecisionId: "decision-1",
          approvalStatus: { approvedHeadSha: LIVE_SHA, finalDelivery: certifiedAt(LIVE_SHA, { number: 999 }), releaseConfirmation: confirmedAt(LIVE_SHA) },
        },
        null,
      ],
      [
        "a card certified for another repository at the same head ignores a board-release status",
        {
          lastDecisionId: "decision-1",
          approvalStatus: { approvedHeadSha: LIVE_SHA, finalDelivery: certifiedAt(LIVE_SHA, { repo: "other-repo" }), releaseConfirmation: confirmedAt(LIVE_SHA) },
        },
        null,
      ],
      [
        "a card certified at another head ignores a board-release status",
        {
          lastDecisionId: "decision-1",
          approvalStatus: { approvedHeadSha: LIVE_SHA, finalDelivery: certifiedAt("e".repeat(40)), releaseConfirmation: confirmedAt(LIVE_SHA) },
        },
        null,
      ],
    ])("%s when it re-reads the head's approval", async (_name, issueExecutionState, confirmedReleaseStatusId) => {
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState,
        },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123", displayName: "paperclipai/paperclip#514" }),
      ]);
      mockResolver(async () => openSnapshot);
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
      mockResolveGitHubTokenForRepo.mockResolvedValue({ token: "ghp_test_token", scope: "company", secretName: "github-token" });
      mockEnableAutoMerge.mockResolvedValue({ success: true, alreadyQueued: false, error: null, status: 200 });

      await service.sweep();

      expect(mockFetchHeadApprovedStatusViaTokenCandidates).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), "paperclipai", "paperclip", LIVE_SHA, { strict: true, confirmedReleaseStatusId },
      );
    });

    // SUP-20772: the authorization to arm is bound to the head it was given for. The mutation carries the
    // expected head, and the head and the approval are read again right before it.
    describe("binds the arm to the authorized head", () => {
      const OTHER_HEAD = "f".repeat(40);
      let armingState: DbState;
      const approvedRow = { id: "d-1", stageId: "stage-1", outcome: "approved", actorAgentId: null, actorUserId: "reviewer", createdAt: new Date("2026-10-01T00:00:00Z") };
      function armingFixture() {
        const { service, state } = makeService({
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
          decisionRows: [approvedRow],
        });
        armingState = state;
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([
          linkedPr({ number: 514, nodeId: "PRNode_abc123", displayName: "paperclipai/paperclip#514" }),
        ]);
        mockResolver(async () => openSnapshot);
        mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
        mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
        mockResolveGitHubTokenForRepo.mockResolvedValue({ token: "ghp_test_token", scope: "company", secretName: "github-token" });
        mockEnableAutoMerge.mockResolvedValue({ success: true, alreadyQueued: false, error: null, status: 200 });
        return service;
      }

      it("passes the authorized head to the enable mutation", async () => {
        await armingFixture().sweep();

        expect(mockEnableAutoMerge).toHaveBeenCalledTimes(1);
        expect(mockEnableAutoMerge).toHaveBeenCalledWith("ghp_test_token", "PRNode_abc123", { expectedHeadOid: LIVE_SHA, beforeAttempt: expect.any(Function) });
      });

      it("never re-enqueues a done child attribution even when the carrier head is already approved", async () => {
        const service = armingFixture();
        armingState.childCarrierRows = [{
          childIssueId: ISSUE, ancestorIssueId: "44444444-4444-4444-8444-444444444444",
          owner: "paperclipai", repo: "paperclip", pullRequestNumber: 514,
          branchName: "SUP-carrier", headSha: LIVE_SHA, state: "current",
        }];
        armingState.deliveryIdentity = { identifier: "SUP-13326", executionWorkspaceId: "child-workspace" };
        armingState.workspaceRows = [{ id: "child-workspace", branchName: "SUP-13326-own",
          sourceIssueId: ISSUE, repoUrl: "https://github.com/paperclipai/paperclip" }];
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([
          linkedPr({ number: 514, nodeId: "PRNode_abc123", headRefName: "SUP-carrier", displayName: "paperclipai/paperclip#514" }),
        ]);
        const result = await service.sweep();
        expect(result.reenqueued).toBe(0);
        expect(mockEnableAutoMerge).not.toHaveBeenCalled();
        expect(result.deferred).toBe(1);
        expect(result.escalated).toBe(0);
        expect(result.unarmable).toEqual([]);
        expect(mockUpdate).not.toHaveBeenCalled();
        expect(mockAddComment).not.toHaveBeenCalled();
      });

      it("does not arm when the PR head moved between the authorization and the arm", async () => {
        const service = armingFixture();
        mockFetchHeadViaTokenCandidates
          .mockResolvedValueOnce({ ok: true, headSha: LIVE_SHA })
          .mockResolvedValueOnce({ ok: true, headSha: OTHER_HEAD });

        await service.sweep();

        expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      });

      // Round 9: the card's authority is the authority the head is armed under, not only the head's stamp.
      const revoke = () => { armingState.decisionRows = [{ ...approvedRow, outcome: "changes_requested" }]; };

      it("does not send the mutation when the approval is revoked after the final read, before the first attempt", async () => {
        const service = armingFixture();
        mockEnableAutoMerge.mockImplementation(async (_token: string, _node: string, options: { beforeAttempt?: () => Promise<string | null> }) => {
          revoke();
          const refusal = await options.beforeAttempt?.();
          return refusal ? { success: false, alreadyQueued: false, error: `authority_changed: ${refusal}`, status: 0 } : { success: true, alreadyQueued: false, error: null, status: 200 };
        });

        const counts = await service.sweep();

        expect(counts.reenqueued).toBe(0);
        expect(mockDisableAutoMerge).not.toHaveBeenCalled();
      });

      it("checks the authority again before a retry", async () => {
        const service = armingFixture();
        const mutations: number[] = [];
        mockEnableAutoMerge.mockImplementation(async (_token: string, _node: string, options: { beforeAttempt?: () => Promise<string | null> }) => {
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            if (await options.beforeAttempt?.()) return { success: false, alreadyQueued: false, error: "authority_changed", status: 0 };
            mutations.push(attempt);
            if (attempt === 1) { revoke(); continue; } // the first attempt answers 502 and the revocation commits
            return { success: true, alreadyQueued: false, error: null, status: 200 };
          }
          return { success: false, alreadyQueued: false, error: "unreachable", status: 0 };
        });

        const counts = await service.sweep();

        expect(mutations).toEqual([1]);
        expect(counts.reenqueued).toBe(0);
      });

      it("takes the arm back when the approval is revoked while the mutation is in flight", async () => {
        const service = armingFixture();
        mockDisableAutoMerge.mockResolvedValue({ success: true, error: null });
        mockEnableAutoMerge.mockImplementation(async () => {
          revoke(); // commits inside the GitHub call, which then accepts
          return { success: true, alreadyQueued: false, error: null, status: 200 };
        });

        const counts = await service.sweep();

        expect(mockDisableAutoMerge).toHaveBeenCalledWith("ghp_test_token", "PRNode_abc123");
        expect(counts.reenqueued).toBe(0);
      });

      it("says the arm could NOT be taken back when the disable fails, instead of claiming it was", async () => {
        const service = armingFixture();
        mockDisableAutoMerge.mockResolvedValue({ success: false, error: "timeout after 10000ms" });
        mockEnableAutoMerge.mockImplementation(async () => {
          revoke();
          return { success: true, alreadyQueued: false, error: null, status: 200 };
        });
        vi.mocked(logger.warn).mockClear();
        vi.mocked(logger.error).mockClear();

        const counts = await service.sweep();

        expect(counts.reenqueued).toBe(0);
        const errors = vi.mocked(logger.error).mock.calls.map((call) => String(call[1]));
        expect(errors.some((message) => message.includes("could NOT be disabled"))).toBe(true);
        expect(vi.mocked(logger.warn).mock.calls.map((call) => String(call[1])).some((message) => message.includes("taken back"))).toBe(false);
      });

      it("opens the take-back record before the enable call and forgets it once the arm stands", async () => {
        const order: string[] = [];
        mockOpenArmRecord.mockImplementation(async () => { order.push("open"); return { ok: true, forget: async () => { order.push("forget"); }, settleEnable: async () => { order.push("settle"); } }; });
        const service = armingFixture();
        mockEnableAutoMerge.mockImplementation(async () => { order.push("enable"); return { success: true, alreadyQueued: false, error: null, status: 200 }; });

        const counts = await service.sweep();

        expect(counts.reenqueued).toBe(1);
        expect(order).toEqual(["open", "enable", "settle", "forget"]);
        expect(mockOpenArmRecord).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.objectContaining({ number: 514 }), expect.any(String), "PRNode_abc123", LIVE_SHA, expect.objectContaining({ stillHolds: expect.any(Function) }));
      });

      it("arms nothing when the take-back record is refused", async () => {
        const service = armingFixture();
        mockOpenArmRecord.mockResolvedValue({ ok: false, kind: "failed", message: "failed:disarm-backlog-full" });

        const counts = await service.sweep();

        expect(counts.reenqueued).toBe(0);
        expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      });

      it("keeps the record when the arm is taken back but the disable fails (the pending record takes over)", async () => {
        const service = armingFixture();
        mockDisableAutoMerge.mockResolvedValue({ success: false, error: "timeout after 10000ms" });
        mockEnableAutoMerge.mockImplementation(async () => { revoke(); return { success: true, alreadyQueued: false, error: null, status: 200 }; });

        await service.sweep();

        expect(mockForgetArm).not.toHaveBeenCalled();
      });

      // Round 13: the 16-cell matrix (2 consumers x 2 moments x 4 revocations); this is the real done-close backstop
      // sweep and the real authority guard over scripted rows, the provider boundary faked. The reconciler's 8 cells run
      // through the real re-arm path in approval-status-reconciler.test.ts.
      describe("the revocation matrix through the real backstop sweep (4 revocations x 2 moments)", () => {
        const CERTIFICATE = { owner: "paperclipai", repo: "paperclip", number: 514, headSha: LIVE_SHA, decisionId: "d-1" };
        const revocations: Array<[string, () => void]> = [
          ["the decision row becomes changes_requested", () => { armingState.decisionRows = [{ ...approvedRow, outcome: "changes_requested" }]; }],
          ["the card's last decision outcome changes", () => { armingState.issueExecutionState = { ...armingState.issueExecutionState, lastDecisionOutcome: "changes_requested" }; }],
          ["the certificate is removed", () => { armingState.issueExecutionState = { approvalStatus: { approvedHeadSha: LIVE_SHA } , lastDecisionOutcome: "approved" }; }],
          ["the decider's membership is revoked", () => { armingState.memberRows = [{ principalId: "reviewer", status: "suspended" }]; }],
        ];
        for (const [label, revokeNow] of revocations) {
          for (const moment of ["enable", "retry"] as const) {
            it(`${label}, at ${moment === "enable" ? "the final accepted enable" : "a transient retry"}`, async () => {
              const service = armingFixture();
              armingState.issueExecutionState = { approvalStatus: { approvedHeadSha: LIVE_SHA, finalDelivery: CERTIFICATE }, lastDecisionOutcome: "approved" };
              armingState.memberRows = [{ principalId: "reviewer", status: "active" }];
              mockDisableAutoMerge.mockResolvedValue({ success: true, error: null });
              const mutations: number[] = [];
              mockEnableAutoMerge.mockImplementation(async (_token: string, _node: string, options: { beforeAttempt?: () => Promise<string | null> }) => {
                for (let attempt = 1; attempt <= 2; attempt += 1) {
                  if (await options.beforeAttempt?.()) return { success: false, alreadyQueued: false, error: "authority_changed", status: 0 };
                  mutations.push(attempt);
                  if (moment === "enable") { revokeNow(); return { success: true, alreadyQueued: false, error: null, status: 200 }; }
                  if (attempt === 1) { revokeNow(); continue; } // the first attempt answers 502 and the revocation commits
                  return { success: true, alreadyQueued: false, error: null, status: 200 };
                }
                return { success: false, alreadyQueued: false, error: "unreachable", status: 0 };
              });

              const counts = await service.sweep();

              expect(counts.reenqueued).toBe(0);
              if (moment === "enable") {
                expect(mutations).toEqual([1]);
                expect(mockDisableAutoMerge).toHaveBeenCalledWith("ghp_test_token", "PRNode_abc123");
              } else {
                expect(mutations).toEqual([1]);
                expect(mockDisableAutoMerge).not.toHaveBeenCalled();
              }
            });
          }
        }
      });

      it("leaves a quiet card armed when nothing changed", async () => {
        const service = armingFixture();

        const counts = await service.sweep();

        expect(counts.reenqueued).toBe(1);
        expect(mockDisableAutoMerge).not.toHaveBeenCalled();
      });

      it("does not arm when the approval is gone by the time of the arm", async () => {
        const service = armingFixture();
        mockFetchHeadApprovedStatusViaTokenCandidates
          .mockResolvedValueOnce({ ok: true, approved: true })
          .mockResolvedValueOnce({ ok: true, approved: false });

        await service.sweep();

        expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      });
    });

    it("escalates when merge arming is enabled but no token is resolvable", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
        },
        { wakeup },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123", displayName: "paperclipai/paperclip#514" }),
      ]);
      mockResolver(async () => openSnapshot);
      // SUP-15315 gate: head is authorized (stamp match), so the sweep reaches
      // the re-enqueue attempt — which then fails because no token resolves.
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // SUP-17965: the gate verifies the head's real stamp, so stub it as stamped.
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: null,
        reason: "No GitHub token resolvable for paperclipai/paperclip",
      });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 1, draftStranded: 0, unarmable: [{ identifier: expect.any(String), pr: expect.any(String), reason: expect.any(String) }],
      });

      expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_escalated",
        details: expect.objectContaining({
          pr: "paperclipai/paperclip#514",
          prState: "open",
          reason: expect.stringContaining("re-enqueue attempt failed"),
        }),
      }));
      expect(mockUpdate).toHaveBeenCalledWith(ISSUE, expect.objectContaining({
        status: "blocked",
        unblockDescriptor: expect.objectContaining({ owner: "board" }),
      }));
      expect(wakeup).toHaveBeenCalledTimes(1);
    });

    it("fetches the node ID when the cached PR row has no nodeId", async () => {
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
        },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: null, displayName: "paperclipai/paperclip#514" }),
      ]);
      mockResolver(async () => openSnapshot);
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // SUP-17965: the gate verifies the head's real stamp, so stub it as stamped.
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_fetched",
        scope: "company",
        secretName: "github-token",
      });
      mockFetchGitHubNodeId.mockResolvedValue({ ok: true, status: 200, message: null, nodeId: "PRNode_fetched" });
      mockEnableAutoMerge.mockResolvedValue({ success: true, alreadyQueued: false, error: null, status: 200 });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 1,
        escalated: 0, draftStranded: 0, unarmable: [],
      });

      expect(mockFetchGitHubNodeId).toHaveBeenCalledWith("ghp_fetched", "paperclipai", "paperclip", 514);
      expect(mockEnableAutoMerge).toHaveBeenCalledWith("ghp_fetched", "PRNode_fetched", { expectedHeadOid: expect.stringMatching(/^[0-9a-f]{40}$/), beforeAttempt: expect.any(Function) });
    });

    it("re-examines and re-enqueues again on a later sweep while the cap is unexhausted (SUP-15073)", async () => {
      const state: DbState = {
        candidates: [candidateRow()],
        existingLandingRows: [],
        companyMergeArmingEnabled: true,
        issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
      };
      const { service } = makeService(state);
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
      ]);
      mockResolver(async () => openSnapshot);
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // SUP-17965: the gate verifies the head's real stamp, so stub it as stamped.
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_tok",
        scope: "company",
        secretName: "github-token",
      });
      mockEnableAutoMerge.mockResolvedValue({ success: true, alreadyQueued: false, error: null, status: 200 });

      // First sweep re-enqueues (attempt 1).
      const first = await service.sweep();
      expect(first.reenqueued).toBe(1);
      expect(first.escalated).toBe(0);
      expect(mockEnableAutoMerge).toHaveBeenCalledTimes(1);

      // Second sweep: the PR was re-enqueued once but is still `open` (the queue
      // ejected it). The old code skipped it forever (alreadyReenqueued); now the
      // sweep re-examines and re-enqueues again, because the cap is unexhausted.
      state.existingLandingRows.push({
        action: "issue.done_close_landing_reenqueued",
        details: { pr: "paperclipai/paperclip#514" },
      });
      const second = await service.sweep();
      expect(second.reenqueued).toBe(1);
      expect(second.escalated).toBe(0);
      expect(mockEnableAutoMerge).toHaveBeenCalledTimes(2);
      // Still under the cap: no escalation, no block.
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("escalates instead of re-enqueuing once the cap is exhausted and the PR is still open (SUP-15073)", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      // Pre-seed the cap's worth of prior re-enqueue rows: the PR has already
      // been re-enqueued MAX times and is back to `open` (ejected) each time.
      const priorRows = Array.from({ length: MAX_REENQUEUE_ATTEMPTS }, () => ({
        action: "issue.done_close_landing_reenqueued",
        details: { pr: "paperclipai/paperclip#514" },
      }));
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: priorRows,
          companyMergeArmingEnabled: true,
        },
        { wakeup },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
      ]);
      mockResolver(async () => openSnapshot);

      const result = await service.sweep();

      // Cap exhausted: NO re-enqueue attempt, and the sweep reaches _escalated
      // (the old skip returned deferred: 0 / escalated: 0 — permanently silent).
      expect(result).toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 1, draftStranded: 0, unarmable: [{ identifier: expect.any(String), pr: expect.any(String), reason: expect.any(String) }],
      });
      expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      expect(mockLogActivity).toHaveBeenCalledTimes(1);
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_escalated",
        details: expect.objectContaining({
          pr: "paperclipai/paperclip#514",
          prState: "open",
          reason: expect.stringContaining("re-enqueued"),
        }),
      }));
      expect(mockUpdate).toHaveBeenCalledWith(ISSUE, expect.objectContaining({
        status: "blocked",
        unblockDescriptor: expect.objectContaining({
          owner: "board",
          action: expect.stringContaining("re-enqueued"),
        }),
      }));
      expect(mockAddComment).toHaveBeenCalledTimes(1);
      expect(wakeup).toHaveBeenCalledTimes(1);
    });

    it("still confirms when the PR merges after a prior re-enqueue (SUP-15073 AC4, no regression)", async () => {
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [
            { action: "issue.done_close_landing_reenqueued", details: { pr: "paperclipai/paperclip#514" } },
          ],
          companyMergeArmingEnabled: true,
        },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
      ]);
      mockResolver(async () => mergedSnapshot);

      const result = await service.sweep();

      // Merged after a re-enqueue → confirm path fires normally; the re-enqueue
      // count neither blocks it nor triggers a spurious escalate.
      expect(result).toEqual({
        due: true,
        candidates: 1,
        confirmed: 1,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 0, draftStranded: 0, unarmable: [],
      });
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_confirmed",
      }));
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    });
  });


  describe("SUP-15316: re-enqueue cap + escalation are PR-scoped, not per-issue", () => {
    const ISSUE_A = "aaaa0000-0000-4000-8000-000000000001";
    const ISSUE_B = "bbbb0000-0000-4000-8000-000000000002";
    const ISSUE_C = "cccc0000-0000-4000-8000-000000000003";

    // Mirror production faithfully: each sweepCandidate writes its landing rows via
    // logActivity, and the NEXT sibling's fresh company-wide query sees them.
    // Without this live append the PR-scoped shared bound across siblings within a
    // single tick would be invisible to the test.
    function trackLandingWrites(state: DbState) {
      mockLogActivity.mockImplementation(
        (
          _db: unknown,
          entry: { action: string; entityId: string; companyId: string; details: Record<string, unknown> },
        ) => {
          state.existingLandingRows.push({
            action: entry.action,
            entityId: entry.entityId,
            companyId: entry.companyId,
            details: entry.details,
          });
          return Promise.resolve({ id: "activity-row" });
        },
      );
    }

    it("3 distinct done cards sharing one open PR cap at 3 re-enqueues total, then exactly 1 escalation (AC5, #3443 shape)", async () => {
      const state: DbState = {
        candidates: [
          candidateRow({ id: ISSUE_A, identifier: "SUP-15104" }),
          candidateRow({ id: ISSUE_B, identifier: "SUP-15105" }),
          candidateRow({ id: ISSUE_C, identifier: "SUP-15107" }),
        ],
        existingLandingRows: [],
        companyMergeArmingEnabled: true,
      };
      const { service } = makeService(state);
      mockResolveLinkedPullRequestsWithState.mockImplementation(async (_db, _companyId, issueId) => {
        state.sweptIssueId = issueId;
        return [linkedPr({ number: 3443, nodeId: "PRNode_3443", displayName: "paperclipai/paperclip#3443" })];
      });
      mockResolver(async () => openSnapshot);

      // SUP-15315 gate (landed in #567): authorize the open PR's live head so the sweep
      // reaches the re-enqueue path; the PR-scoped cap is what this test exercises.
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_tok",
        scope: "company",
        secretName: "github-token",
      });
      mockEnableAutoMerge.mockResolvedValue({ success: true, alreadyQueued: false, error: null, status: 200 });
      trackLandingWrites(state);

      // Sweep 1: cap unexhausted (0 prior) — all 3 siblings re-enqueue the shared
      // PR once. That is the ENTIRE allowed budget for the PR (not 3x3).
      const first = await service.sweep();
      expect(first).toEqual({
        due: true, candidates: 3, confirmed: 0, failed: 0, deferred: 0, reenqueued: 3, escalated: 0, draftStranded: 0, unarmable: [],
      });
      expect(mockEnableAutoMerge).toHaveBeenCalledTimes(3);

      // Sweep 2: the shared PR now has 3 re-enqueue rows -> cap exhausted. Exactly
      // ONE card escalates and is set blocked; the other two see the PR-scoped
      // escalated row and do NOT re-escalate (no 2nd/3rd board action on one PR).
      const second = await service.sweep();
      expect(second).toEqual({
        due: true, candidates: 3, confirmed: 0, failed: 0, deferred: 0, reenqueued: 0, escalated: 1, draftStranded: 0, unarmable: [
          { identifier: "SUP-15104", pr: "paperclipai/paperclip#3443", reason: expect.any(String) },
          { identifier: "SUP-15105", pr: "paperclipai/paperclip#3443", reason: expect.any(String) },
          { identifier: "SUP-15107", pr: "paperclipai/paperclip#3443", reason: expect.any(String) },
        ],
      });
      expect(mockEnableAutoMerge).toHaveBeenCalledTimes(3); // no 4th attempt ever
      expect(mockUpdate).toHaveBeenCalledTimes(1); // one blocked card, not three

      const calls = mockLogActivity.mock.calls as unknown as Array<
        [unknown, { action: string; entityId: string; details: Record<string, unknown> }]
      >;
      const escalatedRows = calls.filter((c) => c[1].action === "issue.done_close_landing_escalated");
      expect(escalatedRows).toHaveLength(1);
      expect(escalatedRows[0][1].details.pr).toBe("paperclipai/paperclip#3443");
    });

    it("2 distinct done cards sharing one MERGED PR each record their own confirmed row (AC6 — AC3 not over-widened)", async () => {
      const state: DbState = {
        candidates: [
          candidateRow({ id: ISSUE_A, identifier: "SUP-15142" }),
          candidateRow({ id: ISSUE_B, identifier: "SUP-15149" }),
        ],
        existingLandingRows: [],
      };
      const { service } = makeService(state);
      mockResolveLinkedPullRequestsWithState.mockImplementation(async (_db, _companyId, issueId) => {
        state.sweptIssueId = issueId;
        return [linkedPr({ number: 3447, displayName: "paperclipai/paperclip#3447" })];
      });
      mockResolver(async () => mergedSnapshot);
      trackLandingWrites(state);

      const result = await service.sweep();
      expect(result).toEqual({
        due: true, candidates: 2, confirmed: 2, failed: 0, deferred: 0, reenqueued: 0, escalated: 0, draftStranded: 0, unarmable: [],
      });

      // Both cards confirmed even though card B's fresh query sees card A's
      // confirmed row (live append): the per-card ledger is keyed on entityId, so
      // a sibling's landing of the same PR never suppresses this card's row.
      const calls = mockLogActivity.mock.calls as unknown as Array<
        [unknown, { action: string; entityId: string; details: Record<string, unknown> }]
      >;
      const confirmedRows = calls.filter((c) => c[1].action === "issue.done_close_landing_confirmed");
      expect(confirmedRows).toHaveLength(2);
      expect(confirmedRows.map((c) => c[1].entityId).sort()).toEqual([ISSUE_A, ISSUE_B]);
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    });
  });

  describe("SUP-15315: head-authorization gate for the re-enqueue path", () => {
    it("authorizes and re-enqueues when the live head carries a paperclip/approved success status (stamp absent)", async () => {
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          // No pinned stamp — authorization must come from the live commit status.
        },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
      ]);
      mockResolver(async () => openSnapshot);
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_test_token",
        scope: "company",
        secretName: "github-token",
      });
      mockEnableAutoMerge.mockResolvedValue({ success: true, alreadyQueued: false, error: null, status: 200 });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 1,
        escalated: 0, draftStranded: 0, unarmable: [],
      });
      expect(mockEnableAutoMerge).toHaveBeenCalledWith("ghp_test_token", "PRNode_abc123", { expectedHeadOid: LIVE_SHA, beforeAttempt: expect.any(Function) });
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_reenqueued",
      }));
      // The status reader WAS consulted because the stamp did not cover the live head.
      expect(mockFetchHeadApprovedStatusViaTokenCandidates).toHaveBeenCalledWith(
        expect.anything(), COMPANY, "paperclipai", "paperclip", LIVE_SHA, { strict: true, confirmedReleaseStatusId: null },
      );
    });

    it("REFUSES (does not re-enqueue) a stranded approval stamp — the live head is not the approved head (#3447 shape)", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState: { approvalStatus: { approvedHeadSha: STAMPED_SHA } },
        },
        { wakeup },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
      ]);
      mockResolver(async () => openSnapshot);
      // Live head moved past the stamped head (the migration ran after approval).
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // The new head has only a `migration/success` status — no paperclip/approved.
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: false });

      const result = await service.sweep();

      expect(result).toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 1, draftStranded: 0, unarmable: [{ identifier: expect.any(String), pr: expect.any(String), reason: expect.any(String) }],
      });
      expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      // AC2: durable refusal row with head + stamp + reason.
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_reenqueue_refused",
        details: expect.objectContaining({
          pr: "paperclipai/paperclip#514",
          headSha: LIVE_SHA,
          approvedHeadSha: STAMPED_SHA,
          reason: expect.stringContaining("stamp stranded"),
        }),
      }));
      // AC3: reaches the existing escalate path exactly once.
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_escalated",
        details: expect.objectContaining({
          pr: "paperclipai/paperclip#514",
          reason: expect.stringContaining("stamp stranded"),
        }),
      }));
      // The unblock action names re-approval (not rebase / CI).
      expect(mockUpdate).toHaveBeenCalledWith(ISSUE, expect.objectContaining({
        status: "blocked",
        unblockDescriptor: expect.objectContaining({
          owner: "board",
          action: expect.stringContaining("Re-approve PR paperclipai/paperclip#514"),
        }),
      }));
      expect(wakeup).toHaveBeenCalledTimes(1);
    });

    it("REFUSES when there is no approval stamp at all and the live head has no paperclip/approved status (#3446 shape)", async () => {
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          // No executionState.approvalStatus.approvedHeadSha pinned on the card.
        },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
      ]);
      mockResolver(async () => openSnapshot);
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // #3446: the status API returns an empty list — no paperclip/approved.
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: false });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 1, draftStranded: 0, unarmable: [{ identifier: expect.any(String), pr: expect.any(String), reason: expect.any(String) }],
      });
      expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_reenqueue_refused",
        details: expect.objectContaining({
          pr: "paperclipai/paperclip#514",
          headSha: LIVE_SHA,
          approvedHeadSha: null,
          reason: expect.stringContaining("no valid approval on head"),
        }),
      }));
      expect(mockUpdate).toHaveBeenCalledWith(ISSUE, expect.objectContaining({
        status: "blocked",
        unblockDescriptor: expect.objectContaining({
          owner: "board",
          action: expect.stringContaining("Re-approve PR paperclipai/paperclip#514"),
        }),
      }));
    });

    it("DEFERS (never re-enqueues, never reports) when the live head SHA is unresolvable (auth/network)", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
        },
        { wakeup },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
      ]);
      mockResolver(async () => openSnapshot);
      // Head unreadable this tick (auth) → fail closed.
      mockFetchHeadViaTokenCandidates.mockResolvedValue({
        ok: false,
        reason: "pr_auth: HTTP 401 invalid token (scope=repo, secretName=github-token)",
      });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 1,
        reenqueued: 0,
        escalated: 0, draftStranded: 0, unarmable: [],
      });
      expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalled();
      expect(mockAddComment).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(wakeup).not.toHaveBeenCalled();
    });

    it("DEFERS when the head resolves but its approval status is unresolvable", async () => {
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState: { approvalStatus: { approvedHeadSha: STAMPED_SHA } },
        },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
      ]);
      mockResolver(async () => openSnapshot);
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // Stamp mismatch → status read needed; the status read is unresolvable → defer.
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({
        ok: false,
        reason: "pr_network: network_error",
      });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 1,
        reenqueued: 0,
        escalated: 0, draftStranded: 0, unarmable: [],
      });
      expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("verifies the live head carries a real paperclip/approved stamp even when the approval anchor covers it (AC5, re-pinned by SUP-17965)", async () => {
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
        },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
      ]);
      mockResolver(async () => openSnapshot);
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // SUP-17965: the anchor covering the live head no longer short-circuits —
      // the gate must confirm the head actually carries a success stamp before
      // re-enqueueing (the merge boundary enforces exactly this predicate).
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_test_token",
        scope: "company",
        secretName: "github-token",
      });
      mockEnableAutoMerge.mockResolvedValue({ success: true, alreadyQueued: false, error: null, status: 200 });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 1,
        escalated: 0, draftStranded: 0, unarmable: [],
      });
      // The status reader IS consulted (the anchor is not trusted as a stamp).
      expect(mockFetchHeadApprovedStatusViaTokenCandidates).toHaveBeenCalledWith(
        expect.anything(), COMPANY, "paperclipai", "paperclip", LIVE_SHA, { strict: true, confirmedReleaseStatusId: null },
      );
      expect(mockEnableAutoMerge).toHaveBeenCalledTimes(1);
    });

    // SUP-17965 (#846): case (b) — the card is terminal, so no stamp can ever be
    // published for the live head. The approval ANCHOR (`approvedHeadSha`) points
    // at the live head, but the head carries no real `paperclip/approved` success
    // status (the anchor is written before/independently of the stamp publish).
    // Re-enqueueing this head only re-runs the failing Approval precondition and
    // burns runner-hours. This is the "show it failing first" guard: against the
    // pre-fix code the anchor===live-head shortcut re-enqueues (enableAutoMerge is
    // called) even though the head is unstamped, so this assertion fails.
    it("REFUSES (never re-enqueues) a terminal card whose approval anchor is on the live head but no paperclip/approved stamp was ever published (case b: no stamp can exist; #846 shape)", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
        },
        { wakeup },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
      ]);
      mockResolver(async () => openSnapshot);
      // Live head IS the anchor head…
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // …but that head carries NO paperclip/approved success status — the Approval
      // precondition would fail at this head, and a terminal card cannot re-stamp it.
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: false });
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_test_token",
        scope: "company",
        secretName: "github-token",
      });
      mockEnableAutoMerge.mockResolvedValue({ success: true, alreadyQueued: false, error: null, status: 200 });

      const result = await service.sweep();

      expect(result).toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 1, draftStranded: 0, unarmable: [{ identifier: expect.any(String), pr: expect.any(String), reason: expect.any(String) }],
      });
      expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      // AC2: durable refusal row naming the anchor head AND the live head (equal here)
      // plus the case-(b) reason.
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_reenqueue_refused",
        details: expect.objectContaining({
          pr: "paperclipai/paperclip#514",
          headSha: LIVE_SHA,
          approvedHeadSha: LIVE_SHA,
          reason: expect.stringContaining("approval can never publish for this head"),
        }),
      }));
      // AC3: reaches the existing escalate path exactly once; the unblock action
      // names re-approval (not rebase / CI).
      expect(mockUpdate).toHaveBeenCalledWith(ISSUE, expect.objectContaining({
        status: "blocked",
        unblockDescriptor: expect.objectContaining({
          owner: "board",
          action: expect.stringContaining("Re-approve PR paperclipai/paperclip#514"),
        }),
      }));
      expect(wakeup).toHaveBeenCalledTimes(1);
    });

    // SUP-17965: case (a) — the head MOVED past the stranded anchor, so the stamp
    // is only stale, not permanently unreachable. A fresh re-approval can re-stamp
    // the NEW head; once that real paperclip/approved success status lands on the
    // live head the gate must authorize and re-enqueue. This is the positive
    // direction that pairs with the case-(b) hard-refusal above: the anchor being
    // on an old head never blocks a genuinely-approved new head.
    it("AUTHORIZED: when the head moved past a stranded anchor and the new head gains a legitimate paperclip/approved success, the card re-enters the queue (case a: stale stamp, not terminal)", async () => {
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          // The card's approval anchor is pinned on an OLDER head (STAMPED_SHA) —
          // the head moved past it, so the anchor no longer covers the live head.
          issueExecutionState: { approvalStatus: { approvedHeadSha: STAMPED_SHA } },
        },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
      ]);
      mockResolver(async () => openSnapshot);
      // Live head is NOT the anchor head (head moved)…
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // …but the new head now carries a real paperclip/approved success status
      // (a legitimate re-approval landed after the earlier refusal).
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_test_token",
        scope: "company",
        secretName: "github-token",
      });
      mockEnableAutoMerge.mockResolvedValue({ success: true, alreadyQueued: false, error: null, status: 200 });

      const result = await service.sweep();

      // Case (a) still works: a freshly-approved head re-enters the queue.
      expect(result).toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 1,
        escalated: 0, draftStranded: 0, unarmable: [],
      });
      expect(mockEnableAutoMerge).toHaveBeenCalledTimes(1);
      // The gate consulted the live head's real stamp (the moved anchor alone does
      // not authorize; the new head's success status does).
      expect(mockFetchHeadApprovedStatusViaTokenCandidates).toHaveBeenCalledWith(
        expect.anything(), COMPANY, "paperclipai", "paperclip", LIVE_SHA, { strict: true, confirmedReleaseStatusId: null },
      );
      // No refusal row / no escalation: this head is approvable, so it quiesces by
      // landing, not by a board action.
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  });
});

describe("SUP-15381: shared-carrier (ADR-091 D1) attribution", () => {
  const CARRIER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  it("parks a deadlocked shared-carrier child `blocked` with a first-class unblock descriptor (SUP-17092/B regression)", async () => {
    mockResolveCarrierOwner.mockResolvedValue({ ownerId: CARRIER, identifier: "SUP-15000" });
    mockIssueInBlockerClosure.mockResolvedValue(true);
    mockListNonTerminalRootCauseBlockers.mockResolvedValue([
      { id: "rrrrrrrr-0000-4000-8000-000000000000", identifier: "SUP-15001", status: "in_progress" },
    ]);
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      {
        candidates: [sharedCarrierRefusalCandidateRow()],
        existingLandingRows: [],
        companyMergeArmingEnabled: true,
      },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 455, displayName: "paperclipai/paperclip#455", headRefName: "SUP-15098-branch" }),
    ]);
    mockResolver(async () => openSnapshot);

    const result = await service.sweep();

    // AC#1: the deadlocked child is PARKED `blocked`, not left a false done — no
    // re-enqueue, no ordinary escalation.
    expect(result.escalated).toBe(0);
    expect(result.reenqueued).toBe(0);
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();

    // The park: a first-class unblock descriptor whose action names the carrier
    // owner AND the root-cause non-terminal blocker (AC#1) plus the PR key.
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledWith(
      ISSUE,
      expect.objectContaining({
        status: "blocked",
        unblockDescriptor: expect.objectContaining({ owner: "board" }),
      }),
    );
    const [, parkPatch] = mockUpdate.mock.calls[0]!;
    expect(parkPatch.unblockDescriptor.action).toContain("SUP-15000");
    expect(parkPatch.unblockDescriptor.action).toContain("SUP-15001");
    expect(parkPatch.unblockDescriptor.action).toContain("paperclipai/paperclip#455");

    // AC#5: the parked card carries a descriptor the SUP-16951
    // blocked_without_blockers heal lane leaves alone — it is NOT healed back to
    // todo (which would re-dispatch the assignee into the same no-op), and the
    // backstop records no assignee wakeup for it.
    expect(hasUsableUnblockDescriptor(parkPatch.unblockDescriptor)).toBe(true);

    // The attribution ledger row still records the (deadlocked) attribution.
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      actorType: "system",
      action: "issue.done_close_landing_attributed",
      entityType: "issue",
      entityId: ISSUE,
      details: expect.objectContaining({
        pr: "paperclipai/paperclip#455",
        prState: "open",
        sharedCarrier: true,
        refusal: true,
        carrierOwnerId: CARRIER,
        carrierIdentifier: "SUP-15000",
        deadlocked: true,
        rootCauseBlockers: ["SUP-15001"],
      }),
    }));

    // AC#1: the park comment names the deadlock + root cause but no longer claims
    // the card is "left done" / "no re-open or park is recorded here".
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    const [commentIssueId, commentBody] = mockAddComment.mock.calls[0]!;
    expect(commentIssueId).toBe(ISSUE);
    expect(commentBody).toContain("owned by SUP-15000");
    expect(commentBody).toContain("blocker closure");
    expect(commentBody).toContain("SUP-15001");
    expect(commentBody).not.toContain("left done");
    expect(commentBody).not.toContain("No re-open or park is recorded here");
  });

  it("attributes a non-deadlocked shared-carrier child, leaves it done, and fetches no root causes (SUP-17092/B preserved path)", async () => {
    mockResolveCarrierOwner.mockResolvedValue({ ownerId: CARRIER, identifier: "SUP-15000" });
    mockIssueInBlockerClosure.mockResolvedValue(false);
    const { service } = makeService(
      { candidates: [sharedCarrierRefusalCandidateRow()], existingLandingRows: [] },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 455, displayName: "paperclipai/paperclip#455", headRefName: "SUP-15098-branch" }),
    ]);
    mockResolver(async () => openSnapshot);

    const result = await service.sweep();

    // AC#2: not deadlocked → preserved SUP-15381 disposition: attribution row, no
    // status change (card stays done), no park.
    expect(result.escalated).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_attributed",
      details: expect.objectContaining({
        carrierOwnerId: CARRIER,
        deadlocked: false,
        rootCauseBlockers: [],
      }),
    }));
    // Root-cause walk only runs when deadlocked.
    expect(mockListNonTerminalRootCauseBlockers).not.toHaveBeenCalled();
    // Positive assertion on the preserved path: the report still says "left done".
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    const [, commentBody] = mockAddComment.mock.calls[0]!;
    expect(commentBody).toContain("left done");
    expect(commentBody).toContain("No re-open or park is recorded here");
  });

  it("falls back to escalation when a shared-carrier child's owner cannot be resolved (safe default)", async () => {
    mockResolveCarrierOwner.mockResolvedValue(null);
    const { service } = makeService(
      { candidates: [sharedCarrierRefusalCandidateRow()], existingLandingRows: [], companyMergeArmingEnabled: false },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 455, displayName: "paperclipai/paperclip#455", headRefName: "SUP-15098-branch" }),
    ]);
    mockResolver(async () => openSnapshot);

    const result = await service.sweep();

    // Unresolvable owner → no attribution, the pre-existing open-past-grace escalation fires.
    expect(result.escalated).toBe(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_escalated",
    }));
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it("still re-opens (escalates) a single-card arming-refusal child whose PR is open past grace (AC6)", async () => {
    // The default head_unresolvable refusalReason carries NO ADR-091 D1 marker, so
    // the shared-carrier interception is a no-op and the pre-existing escalation
    // path still fires. AC6: single-card behavior is unchanged.
    const { service } = makeService(
      { candidates: [refusalCandidateRow()], existingLandingRows: [], companyMergeArmingEnabled: false },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 364, displayName: "paperclipai/paperclip#364" }),
    ]);
    mockResolver(async () => openSnapshot);

    const result = await service.sweep();

    expect(result.escalated).toBe(1);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledWith(ISSUE, expect.objectContaining({ status: "blocked" }));
    // No shared-carrier handling at all.
    expect(mockResolveCarrierOwner).not.toHaveBeenCalled();
  });

  it("does not re-attribute (nor re-open) a shared-carrier child already attributed on a prior sweep", async () => {
    mockResolveCarrierOwner.mockResolvedValue({ ownerId: CARRIER, identifier: "SUP-15000" });
    const { service } = makeService(
      {
        candidates: [sharedCarrierRefusalCandidateRow()],
        existingLandingRows: [
          {
            action: "issue.done_close_landing_attributed",
            entityId: ISSUE,
            details: { pr: "paperclipai/paperclip#455" },
          },
        ],
      },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 455, displayName: "paperclipai/paperclip#455", headRefName: "SUP-15098-branch" }),
    ]);
    mockResolver(async () => openSnapshot);

    const result = await service.sweep();

    // Already attributed → no second audit row, no re-open/park. SUP-17092/B
    // round-1: the sweep still re-derives the LIVE deadlocked state (resolve the
    // carrier owner + check the blocker closure) so a deadlocked card whose park
    // update failed gets repaired; but because this card is not deadlocked (the
    // closure check defaults to false) and its attribution already exists, nothing
    // is re-logged, re-commented, or re-parked.
    expect(result.escalated).toBe(0);
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe("SUP-15953: re-enqueue leg decoupled from the 24h landing verdict + ejection predicate", () => {
  const NOW_MS = Date.parse(NOW);
  // 90 min past the close skip: older than the 1h re-enqueue grace, but NOT yet
  // 24h old, so the landing verdict is not due.
  const RECENT_ROW = new Date(NOW_MS - 90 * 60 * 1000).toISOString();
  // The verbatim #662 ejection timestamp (2026-08-18T17:04:36Z, before NOW).
  const EJECTED_AT = "2026-08-18T17:04:36Z";
  // #662's conflict head was last pushed BEFORE the ejection → head unchanged.
  const HEAD_PUSHED_BEFORE = "2026-08-18T16:07:16Z";
  // A head re-pushed AFTER the ejection → head moved since ejection (AC5).
  const HEAD_PUSHED_AFTER = "2026-08-18T19:00:00Z";
  // The merge-queue GROUP commit held at ejection — structurally DISTINCT from
  // the PR head. The predicate must never compare the head to this by oid.
  const GROUP_SHA = "cccccccccccccccccccccccccccccccccccccccc";

  function allowEjection(overrides: { headRefOid?: string } = {}) {
    mockFetchLastMergeQueueEjectionViaTokenCandidates.mockResolvedValue({
      ok: true,
      headRefOid: overrides.headRefOid ?? LIVE_SHA,
      headCommitAt: HEAD_PUSHED_BEFORE,
      lastEjection: null,
    });
  }

  function conflictEjection(
    overrides: {
      headRefOid?: string;
      beforeCommitOid?: string;
      headCommitAt?: string | null;
      reason?: string | null;
    } = {},
  ) {
    mockFetchLastMergeQueueEjectionViaTokenCandidates.mockResolvedValue({
      ok: true,
      headRefOid: overrides.headRefOid ?? LIVE_SHA,
      // Default: the head commit predates the ejection (unchanged head) and the
      // beforeCommit is a GROUP commit distinct from the head — proving the
      // predicate does not compare the head to the queue group commit.
      headCommitAt:
        overrides.headCommitAt === undefined ? HEAD_PUSHED_BEFORE : overrides.headCommitAt,
      lastEjection: {
        reason: overrides.reason === undefined ? "merge_conflict" : overrides.reason,
        createdAt: EJECTED_AT,
        beforeCommitOid: overrides.beforeCommitOid ?? GROUP_SHA,
      },
    });
  }

  function armSuccessfulReenqueue() {
    mockResolveGitHubTokenForRepo.mockResolvedValue({
      token: "ghp_test_token",
      scope: "company",
      secretName: "github-token",
    });
    mockEnableAutoMerge.mockResolvedValue({
      success: true,
      alreadyQueued: false,
      error: null,
      status: 200,
    });
  }

  function candidateIn(snapshot: ExternalObjectResolveResult) {
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 514, nodeId: "PRNode_abc123", displayName: "paperclipai/paperclip#514" }),
    ]);
    mockResolver(async () => snapshot);
    mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
    // SUP-17965: the head-authorization gate now verifies the live head actually
    // carries a paperclip/approved success status (the anchor alone is not a
    // stamp). Default the live head to stamped so the re-enqueue tests below stay
    // authorised; tests that want a refusal/defer override this after the call.
    mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
  }

  it("AC1: re-enqueues a PR only 90 min past its close skip — not gated behind the 24h verdict grace", async () => {
    const state: DbState = {
      candidates: [candidateRow({ createdAt: RECENT_ROW })],
      existingLandingRows: [],
      companyMergeArmingEnabled: true,
      issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
    };
    const { service } = makeService(state);
    candidateIn(openSnapshot);
    allowEjection();
    armSuccessfulReenqueue();

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 1,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockEnableAutoMerge).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_reenqueued",
      details: expect.objectContaining({ pr: "paperclipai/paperclip#514" }),
    }));
    // No verdict for a PR inside the grace: no confirm/failed/escalate.
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  it("AC2: does NOT confirm a merged PR until the full 24h landing grace has elapsed", async () => {
    const state: DbState = {
      candidates: [candidateRow({ createdAt: RECENT_ROW })],
      existingLandingRows: [],
      companyMergeArmingEnabled: true,
    };
    const { service } = makeService(state);
    candidateIn(mergedSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 1,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("AC2 regression: still confirms a merged PR once it is past the full 24h grace", async () => {
    const state: DbState = {
      candidates: [candidateRow({ createdAt: IN_WINDOW })],
      existingLandingRows: [],
      companyMergeArmingEnabled: true,
    };
    const { service } = makeService(state);
    candidateIn(mergedSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 1,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
  });

  it("AC3 (#662 shape): REFUSES a merge_conflict-ejected PR whose head has not moved", async () => {
    const state: DbState = {
      candidates: [candidateRow({ createdAt: IN_WINDOW })],
      existingLandingRows: [],
      companyMergeArmingEnabled: true,
      issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
    };
    const { service } = makeService(state);
    candidateIn(openSnapshot);
    // #662 shape: merge_conflict ejection, head last pushed 16:07:16 (BEFORE the
    // 17:04:36 ejection), and beforeCommit is the DISTINCT merge-queue group
    // commit — the head has not moved, so the re-enqueue is refused even though
    // beforeCommit ≠ live head.
    conflictEjection({ headCommitAt: HEAD_PUSHED_BEFORE, beforeCommitOid: GROUP_SHA });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 1, draftStranded: 0, unarmable: [{ identifier: expect.any(String), pr: expect.any(String), reason: expect.any(String) }],
    });
    // The predicate runs BEFORE the head-authorization gate: no queue add, no
    // head read (which would otherwise be a wasted API round-trip).
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockFetchHeadViaTokenCandidates).not.toHaveBeenCalled();
    expect(mockFetchLastMergeQueueEjectionViaTokenCandidates).toHaveBeenCalledWith(
      expect.anything(), COMPANY, "paperclipai", "paperclip", 514,
    );
    // AC3: the attempt counter is UNCHANGED — a refusal consumes no cap slot.
    expect(mockLogActivity).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_reenqueued",
    }));
    // Durable refusal row keyed on the ejection, not on a stranded stamp.
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_reenqueue_refused",
      details: expect.objectContaining({
        pr: "paperclipai/paperclip#514",
        headSha: LIVE_SHA,
        ejectionReason: "merge_conflict",
        refusalKind: "merge_conflict_head_unchanged",
        reason: expect.stringContaining("merge_conflict"),
      }),
    }));
    // Escalation names the conflict and the unblock action is a rebase.
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_escalated",
      details: expect.objectContaining({
        reason: expect.stringContaining("merge_conflict"),
      }),
    }));
    expect(mockUpdate).toHaveBeenCalledWith(ISSUE, expect.objectContaining({
      status: "blocked",
      unblockDescriptor: expect.objectContaining({
        owner: "board",
        action: expect.stringContaining("Rebase PR paperclipai/paperclip#514"),
      }),
    }));
  });

  it("AC3b: inside the re-enqueue-only window a conflict refusal DEFERS — no verdict escalation", async () => {
    const state: DbState = {
      candidates: [candidateRow({ createdAt: RECENT_ROW })],
      existingLandingRows: [],
      companyMergeArmingEnabled: true,
      issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
    };
    const { service } = makeService(state);
    candidateIn(openSnapshot);
    conflictEjection();

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 1,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_reenqueue_refused",
      details: expect.objectContaining({ refusalKind: "merge_conflict_head_unchanged" }),
    }));
    // No verdict yet: no escalation, no board park, no comment.
    expect(mockLogActivity).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_escalated",
    }));
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  it("AC4 (#661 shape): re-enqueues a failed_checks-ejected PR on an unchanged head", async () => {
    const state: DbState = {
      candidates: [candidateRow({ createdAt: IN_WINDOW })],
      existingLandingRows: [],
      companyMergeArmingEnabled: true,
      issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
    };
    const { service } = makeService(state);
    candidateIn(openSnapshot);
    conflictEjection({ reason: "failed_checks" });
    armSuccessfulReenqueue();

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 1,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockEnableAutoMerge).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_reenqueued",
    }));
  });

  it("AC5: re-enqueues a merge_conflict-ejected PR once its head has moved", async () => {
    const state: DbState = {
      candidates: [candidateRow({ createdAt: IN_WINDOW })],
      existingLandingRows: [],
      companyMergeArmingEnabled: true,
      issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
    };
    const { service } = makeService(state);
    candidateIn(openSnapshot);
    // The live head commit postdates the ejection — the head was re-pushed after
    // the conflict ejection, so re-enqueueing is the remedy. beforeCommit stays
    // the (distinct) GROUP commit; the decision rests on the head commit time.
    conflictEjection({ headCommitAt: HEAD_PUSHED_AFTER, headRefOid: LIVE_SHA });
    armSuccessfulReenqueue();

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 1,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockEnableAutoMerge).toHaveBeenCalledTimes(1);
  });

  it("AC6: DEFERS (fails closed) when the merge-queue ejection read is unresolvable", async () => {
    const state: DbState = {
      candidates: [candidateRow({ createdAt: IN_WINDOW })],
      existingLandingRows: [],
      companyMergeArmingEnabled: true,
      issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
    };
    const { service } = makeService(state);
    candidateIn(openSnapshot);
    mockFetchLastMergeQueueEjectionViaTokenCandidates.mockResolvedValue({
      ok: false,
      reason: "pr_network: network_error",
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 1,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockFetchHeadViaTokenCandidates).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("AC6b: DEFERS when the ejection events carry an unreadable reason", async () => {
    const state: DbState = {
      candidates: [candidateRow({ createdAt: IN_WINDOW })],
      existingLandingRows: [],
      companyMergeArmingEnabled: true,
      issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
    };
    const { service } = makeService(state);
    candidateIn(openSnapshot);
    conflictEjection({ reason: null });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 1,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("AC6c: DEFERS (fails closed) when the head commit time cannot be read", async () => {
    const state: DbState = {
      candidates: [candidateRow({ createdAt: IN_WINDOW })],
      existingLandingRows: [],
      companyMergeArmingEnabled: true,
      issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
    };
    const { service } = makeService(state);
    candidateIn(openSnapshot);
    // A merge_conflict ejection, but the head target is not a Commit (no
    // committedDate) → head movement cannot be proven → defer (fail closed).
    conflictEjection({ headCommitAt: null });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 1,
      reenqueued: 0,
      escalated: 0, draftStranded: 0, unarmable: [],
    });
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("AC7: records ONE conflict-refusal row per (PR, head, reason) across sweeps", async () => {
    const existingRefusal = {
      action: "issue.done_close_landing_reenqueue_refused",
      details: {
        pr: "paperclipai/paperclip#514",
        headSha: LIVE_SHA,
        ejectionReason: "merge_conflict",
        refusalKind: "merge_conflict_head_unchanged",
      },
    };
    const state: DbState = {
      candidates: [candidateRow({ createdAt: IN_WINDOW })],
      existingLandingRows: [existingRefusal],
      companyMergeArmingEnabled: true,
      issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
    };
    const { service } = makeService(state);
    candidateIn(openSnapshot);
    conflictEjection();

    await service.sweep();

    // The refusal is already on record for this exact head → no second row.
    expect(mockLogActivity).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_reenqueue_refused",
    }));
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
  });
});

describe("SUP-16689: draft-stranded done cards", () => {
  // A `done` card whose only linked PR is an OPEN DRAFT used to be invisible to
  // every landing leg (re-enqueue / confirmed / failed are all draft-blind) and
  // silently aged out of the 7-day discovery window. The sweep now resolves with
  // `includeDrafts: true` and reports the strand explicitly: a durable
  // `draft_stranded` audit row + system comment + assignee wake — with NO
  // re-enqueue, NO escalation, and NO MAX_REENQUEUE_ATTEMPTS quota consumed.

  it("uses the live ready state when the cached linked PR is still marked draft", async () => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [],
      ...ownDraftContext,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr({ draft: true, headRefName: "SUP-13326-branch" })]);
    mockResolver(async () => ({
      ok: true,
      snapshot: {
        statusKey: "open",
        statusCategory: "open",
        statusTone: "info",
        data: { state: "open", merged: false, draft: false },
      },
    } as unknown as ExternalObjectResolveResult));

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 1,
      draftStranded: 0, unarmable: [{ identifier: expect.any(String), pr: expect.any(String), reason: expect.any(String) }],
    });

    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_escalated",
    }));
    expect(mockLogActivity).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_draft_stranded",
    }));
  });

  it("defers an open PR when the live draft state is unknown", async () => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [],
      ...ownDraftContext,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr({ draft: false })]);
    mockResolver(async () => unknownDraftOpenSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 1,
      reenqueued: 0,
      escalated: 0,
      draftStranded: 0, unarmable: [],
    });

    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("keeps a done card done when an open draft has no live head repository", async () => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [],
      ...ownDraftContext,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ draft: true, headRefName: "SUP-13326-branch", headRepoFullName: "paperclipai/paperclip" }),
    ]);
    // The cached row's head repository is not proof of live ownership.
    mockResolver(async () => ({
      ok: true,
      snapshot: {
        statusKey: "draft",
        statusCategory: "waiting",
        statusTone: "warning",
        data: { state: "open", merged: false, draft: true },
      },
    } as unknown as ExternalObjectResolveResult));

    await expect(service.sweep()).resolves.toMatchObject({ draftStranded: 0 });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_draft_stranded",
    }));
  });

  it("reports an open DRAFT linked PR as draft-stranded with a system comment and assignee wake (AC1)", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      { candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr({ draft: true, headRefName: "SUP-13326-branch" })]);
    mockResolver(async () => draftOpenSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 0,
      draftStranded: 1, unarmable: [],
    });

    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      actorType: "system",
      action: "issue.done_close_landing_draft_stranded",
      entityType: "issue",
      entityId: ISSUE,
      details: expect.objectContaining({
        identifier: "SUP-13326",
        pr: "paperclipai/paperclip#3158",
        prState: "open",
        draft: true,
        skipReason: "open_linked_prs_decision_carried:1",
        refusal: false,
      }),
    }));
    // A draft cannot be armed or re-enqueued, but the done card must be parked
    // with an actionable board-owned descriptor before its 7-day window expires.
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledWith(ISSUE, {
      status: "blocked",
      unblockDescriptor: {
        owner: "board",
        action: expect.stringMatching(/gh pr ready 3158.*merge-arming\/republish/),
      },
    });
    expect(hasUsableUnblockDescriptor(mockUpdate.mock.calls[0]![1].unblockDescriptor)).toBe(true);
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledWith(AGENT, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: ISSUE, mutation: "comment" },
    });
  });

  it("retries comment and wake for an already parked draft when the first comment fails", async () => {
    const candidate = candidateRow();
    const state: DbState = { candidates: [candidate], existingLandingRows: [], ...ownDraftContext };
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(state, { wakeup });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ draft: true, headRefName: "SUP-13326-branch" }),
    ]);
    mockResolver(async () => draftOpenSnapshot);
    mockUpdate.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      Object.assign(candidate.issue, patch);
      return { id: ISSUE };
    });
    mockLogActivity.mockImplementation(async (_db: unknown, input: { action: string; details: Record<string, unknown> }) => {
      state.existingLandingRows.push({ action: input.action, details: input.details, entityId: ISSUE });
      return { id: "activity-row" };
    });
    mockAddComment.mockRejectedValueOnce(new Error("comment storage unavailable"));

    await expect(service.sweep()).resolves.toMatchObject({ draftStranded: 0 });
    expect(candidate.issue.status).toBe("blocked");
    expect(state.existingLandingRows).toHaveLength(0);
    expect(wakeup).not.toHaveBeenCalled();

    await expect(service.sweep()).resolves.toMatchObject({ candidates: 1, draftStranded: 1 });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockAddComment).toHaveBeenCalledTimes(2);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(state.existingLandingRows).toMatchObject([
      { action: "issue.done_close_landing_draft_stranded", details: { pr: "paperclipai/paperclip#3158" } },
    ]);
  });

  it("parks once for two own open drafts, naming both, with one comment and one wake", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      { candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ draft: true, headRefName: "SUP-13326-a" }),
      linkedPr({
        id: "eo-3159",
        number: 3159,
        displayName: "paperclipai/paperclip#3159",
        draft: true,
        headRefName: "SUP-13326-b",
      }),
    ]);
    mockResolver(async () => draftOpenSnapshot);

    await expect(service.sweep()).resolves.toMatchObject({ draftStranded: 1 });

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const action = mockUpdate.mock.calls[0]![1].unblockDescriptor.action as string;
    expect(action).toMatch(/gh pr ready 3158/);
    expect(action).toMatch(/gh pr ready 3159/);
    expect(mockLogActivity).toHaveBeenCalledTimes(2);
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    expect(mockAddComment.mock.calls[0]![1]).toContain("paperclipai/paperclip#3158");
    expect(mockAddComment.mock.calls[0]![1]).toContain("paperclipai/paperclip#3159");
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("reports a draft PR discovered from the shared workspace (zero cached mentions) as draft-stranded (AC2)", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      { candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext },
      { wakeup },
    );
    // Zero cached mentions; the shared resolution finds the delivered draft by
    // workspace. The backstop opts into drafts on this path too.
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([]);
    mockResolveCardPullRequest.mockResolvedValue({
      kind: "single",
      owner: "paperclipai",
      repo: "paperclip",
      number: 455,
      displayName: "paperclipai/paperclip#455",
      headRefName: "SUP-13326-branch",
      source: "workspace",
      draft: true,
    });
    mockResolver(async () => draftOpenSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 0,
      draftStranded: 1, unarmable: [],
    });

    expect(mockResolveCardPullRequest).toHaveBeenCalledTimes(1);
    expect(mockResolveCardPullRequest).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY,
      ISSUE,
      "SUP-13326",
      expect.objectContaining({ closingTransition: true, includeDrafts: true }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_draft_stranded",
      details: expect.objectContaining({
        pr: "paperclipai/paperclip#455",
        prState: "open",
        draft: true,
      }),
    }));
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("audits a stale draft as superseded without parking when a sibling merged on the same card", async () => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [],
      ...ownDraftContext,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ draft: true, headRefName: "SUP-13326-branch" }),
      linkedPr({ id: "eo-368", number: 368, displayName: "paperclipai/paperclip#368" }),
    ]);
    mockResolver(async (input: unknown) =>
      (input as { object: { externalId: string } }).object.externalId.endsWith("pull/368")
        ? mergedSnapshot
        : draftOpenSnapshot,
    );

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 1,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 0,
      draftStranded: 0, unarmable: [],
    });

    // Two audit rows: the merged sibling confirmed, the draft audited against the merged sibling.
    expect(mockLogActivity).toHaveBeenCalledTimes(2);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_confirmed",
      details: expect.objectContaining({ pr: "paperclipai/paperclip#368", prState: "merged" }),
    }));
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_draft_stranded",
      details: expect.objectContaining({
        pr: "paperclipai/paperclip#3158", prState: "open", draft: true, supersededBy: "paperclipai/paperclip#368",
      }),
    }));
    // The draft never touches the re-enqueue lane.
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  it("re-reads a confirmed merged sibling for ownership and still treats it as the merged sibling", async () => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [{
        action: "issue.done_close_landing_confirmed",
        details: { pr: "paperclipai/paperclip#368" },
        entityId: ISSUE,
      }],
      ...ownDraftContext,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ draft: true, headRefName: "SUP-13326-branch" }),
      linkedPr({ id: "eo-368", number: 368, displayName: "paperclipai/paperclip#368" }),
    ]);
    const resolve = mockResolver(async (input: unknown) =>
      (input as { object: { externalId: string } }).object.externalId.endsWith("pull/368")
        ? mergedSnapshot
        : draftOpenSnapshot,
    );

    await expect(service.sweep()).resolves.toMatchObject({ confirmed: 0, draftStranded: 0 });

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({
      object: expect.objectContaining({ externalId: "paperclipai/paperclip#pull/3158" }),
    }));
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_draft_stranded",
      details: expect.objectContaining({ supersededBy: "paperclipai/paperclip#368" }),
    }));
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  it("a draft PR does not consume the MAX_REENQUEUE_ATTEMPTS cap or escalate — it reports draft-stranded", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    // Pre-seed the cap's worth of prior re-enqueue rows for this PR: a NON-draft
    // open PR here would be cap-exhausted and escalate. But this PR is a DRAFT, so
    // the draft branch intercepts BEFORE the re-enqueue / escalate logic runs.
    const priorRows = Array.from({ length: MAX_REENQUEUE_ATTEMPTS }, () => ({
      action: "issue.done_close_landing_reenqueued",
      details: { pr: "paperclipai/paperclip#3158" },
    }));
    const { service } = makeService(
      {
        candidates: [candidateRow()],
        existingLandingRows: priorRows,
        companyMergeArmingEnabled: true,
        ...ownDraftContext,
      },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr({ draft: true, headRefName: "SUP-13326-branch" })]);
    mockResolver(async () => draftOpenSnapshot);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 0,
      draftStranded: 1, unarmable: [],
    });

    // No re-enqueue attempt and no re-enqueue-cap escalation: the draft gets a
    // board-owned park independently of prior queue attempts.
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledWith(ISSUE, expect.objectContaining({ status: "blocked" }));
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_draft_stranded",
      details: expect.objectContaining({ pr: "paperclipai/paperclip#3158", draft: true }),
    }));
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("does not park a shared-carrier child for the parent's draft carrier; keeps the SUP-15381 attribution", async () => {
    mockResolveCarrierOwner.mockResolvedValue({ ownerId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", identifier: "SUP-15000" });
    mockIssueInBlockerClosure.mockResolvedValue(false);
    const { service } = makeService({
      candidates: [sharedCarrierRefusalCandidateRow({ identifier: "SUP-15099" })],
      existingLandingRows: [],
      companyMergeArmingEnabled: true,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 455, displayName: "paperclipai/paperclip#455", headRefName: "SUP-15098-branch", draft: true }),
    ]);
    mockResolver(async () => draftOpenSnapshot);

    const result = await service.sweep();

    expect(result.draftStranded).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_draft_stranded",
    }));
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_attributed",
    }));
  });

  it("does not park a decision-carried card for a draft PR owned by another card", async () => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [],
      ...ownDraftContext,
      companyMergeArmingEnabled: true,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ draft: true, headRefName: "SUP-99999-carrier" }),
    ]);
    mockResolver(async () => draftOpenSnapshot);

    const result = await service.sweep();

    expect(result.draftStranded).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
  });

  it("does not park for a foreign PR that was cached non-draft but is live draft", async () => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [],
      ...ownDraftContext,
      companyMergeArmingEnabled: true,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ draft: false, headRefName: "SUP-99999-carrier" }),
    ]);
    mockResolver(async () => draftOpenSnapshot);

    const result = await service.sweep();

    expect(result.draftStranded).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
  });

  it.each([
    { label: "other base repository", owner: "paperclipai", repo: "other", liveRef: "SUP-13326-branch", liveRepo: "paperclipai/other" },
    { label: "fork head", owner: "paperclipai", repo: "paperclip", liveRef: "SUP-13326-branch", liveRepo: "other/paperclip" },
    { label: "moved foreign branch", owner: "paperclipai", repo: "paperclip", liveRef: "SUP-99999-branch", liveRepo: "paperclipai/paperclip" },
  ])("does not park a card for a live foreign draft: $label", async ({ owner, repo, liveRef, liveRepo }) => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [],
      deliveryIdentity: { identifier: "SUP-13326", executionWorkspaceId: "ws-draft" },
      workspaceRows: [{ branchName: "SUP-13326-branch", repoUrl: "https://github.com/paperclipai/paperclip", sourceIssueId: null, mode: "isolated_workspace" }],
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ owner, repo, draft: true, headRefName: "SUP-13326-branch" }),
    ]);
    mockResolver(async () => ({
      ok: true,
      snapshot: {
        statusKey: "draft",
        statusCategory: "waiting",
        statusTone: "warning",
        data: { state: "open", draft: true, headRef: liveRef, headRepoFullName: liveRepo },
      },
    } as ExternalObjectResolveResult));
    const result = await service.sweep();
    expect(result.draftStranded).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_draft_stranded",
    }));
  });

  it("does not park a done card for an identifier-matching draft when its delivery repository is unresolved", async () => {
    const candidate = candidateRow({ identifier: "RA-1" });
    candidate.details.identifier = "RA-1";
    candidate.details.prs = "Other/repository#3158";
    const wakeup = vi.fn();
    const { service } = makeService({
      candidates: [candidate],
      existingLandingRows: [],
      deliveryIdentity: { identifier: "RA-1", executionWorkspaceId: "ws-draft", projectWorkspaceId: "ws-project" },
      workspaceRows: [
        { branchName: "RA-1-owned", repoUrl: null, sourceIssueId: null, mode: "isolated_workspace" },
        { repoUrl: null },
      ],
    }, { wakeup });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({
        owner: "Other", repo: "repository", displayName: "Other/repository#3158",
        draft: true, headRefName: "RA-1-owned",
      }),
    ]);
    mockResolver(async () => ({
      ok: true,
      snapshot: {
        statusKey: "draft",
        statusCategory: "waiting",
        statusTone: "warning",
        data: { state: "open", draft: true, headRef: "RA-1-owned", headRepoFullName: "Other/repository" },
      },
    } as ExternalObjectResolveResult));

    for (let sweep = 0; sweep < 3; sweep += 1) {
      const result = await service.sweep();
      expect(result.draftStranded).toBe(0);
      expect(candidate.issue.status).toBe("done");
    }
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_draft_stranded",
    }));
  });

  it("does not park a draft when a sibling was confirmed merged on an earlier sweep", async () => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [{
        action: "issue.done_close_landing_confirmed",
        entityId: ISSUE,
        details: { pr: "paperclipai/paperclip#368" },
      }],
      ...ownDraftContext,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ draft: true, headRefName: "SUP-13326-branch" }),
      linkedPr({ id: "eo-368", number: 368, displayName: "paperclipai/paperclip#368" }),
    ]);
    mockResolver(async (input: unknown) => {
      const object = input && typeof input === "object" && "object" in input ? input.object : null;
      return object && typeof object === "object" && "externalId" in object &&
        typeof object.externalId === "string" && object.externalId.endsWith("pull/368")
        ? mergedSnapshot
        : draftOpenSnapshot;
    });
    const result = await service.sweep();
    expect(result.draftStranded).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_draft_stranded",
      details: expect.objectContaining({ supersededBy: "paperclipai/paperclip#368" }),
    }));
  });

  it("retries the audit and assignee notification after a failed draft park", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const state: DbState = { candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext };
    const { service } = makeService(state, { wakeup });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ draft: true, headRefName: "SUP-13326-branch" }),
    ]);
    mockResolver(async () => draftOpenSnapshot);
    mockUpdate.mockRejectedValueOnce(new Error("park failed"));
    mockLogActivity.mockImplementation(async (_db, row) => {
      state.existingLandingRows.push({ action: row.action, entityId: row.entityId, details: row.details });
      return { id: "activity-row" };
    });
    await service.sweep();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(state.existingLandingRows).toEqual([]);
    const second = await service.sweep();
    expect(second.draftStranded).toBe(1);
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("does not re-report a draft-stranded card+PR on a later sweep (idempotent)", async () => {
    const state: DbState = {
      candidates: [candidateRow()],
      existingLandingRows: [
        {
          action: "issue.done_close_landing_draft_stranded",
          entityId: ISSUE,
          details: { pr: "paperclipai/paperclip#3158" },
        },
      ],
      ...ownDraftContext,
    };
    const { service } = makeService(state);
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr({ draft: true, headRefName: "SUP-13326-branch" })]);
    mockResolver(async () => draftOpenSnapshot);

    const result = await service.sweep();

    // This card+PR was already reported as draft-stranded -> no second row, no
    // re-count, no re-comment.
    expect(result).toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 0,
      draftStranded: 0, unarmable: [],
    });
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  it("retries the blocked park after a logged draft strand whose update failed", async () => {
    const { service } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [{
        action: "issue.done_close_landing_draft_stranded",
        entityId: ISSUE,
        details: { pr: "paperclipai/paperclip#3158" },
      }],
      ...ownDraftContext,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr({ draft: true, headRefName: "SUP-13326-branch" })]);
    mockResolver(async () => draftOpenSnapshot);

    await service.sweep();
    expect(mockUpdate).toHaveBeenCalledWith(ISSUE, expect.objectContaining({
      status: "blocked",
      unblockDescriptor: expect.objectContaining({ owner: "board" }),
    }));
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  // SUP-17133: the done-close re-enqueue leg must apply the SAME delivery-repo
  // predicate merge-arming does (ADR-091 D5). A PR whose head repo is not this
  // card's delivery repo must be refused structurally — reported with the D5
  // remedy — and must NOT be armed, must NOT be read through any GitHub token,
  // and must NOT consume a MAX_REENQUEUE_ATTEMPTS slot.
  describe("SUP-17133: re-enqueue leg applies the merge-arming delivery-repo guard", () => {
    // The card's control-plane delivery identity: an isolated worktree whose
    // branch is SUP-17133-branch and whose repo is TEA-Core/Trading-Signal-Platform.
    const delivery = {
      deliveryIdentity: { identifier: "SUP-13326", executionWorkspaceId: "ws-17133" },
      workspaceRows: [
        {
          branchName: "SUP-17133-branch",
          repoUrl: "https://github.com/TEA-Core/Trading-Signal-Platform",
          sourceIssueId: null,
          mode: "isolated_workspace",
        },
      ],
    };

    it("refuses a cross-repo head: names the ADR-091 D5 remedy, arms nothing, spends no quota", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
          ...delivery,
        },
        { wakeup },
      );
      // The card's close artifact is a PR in a DIFFERENT repo than its delivery repo.
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({
          owner: "tea-core",
          repo: "tsp-obsidian-vault",
          number: 493,
          nodeId: "PRNode_vault493",
          headRefName: "SUP-17047-vault-note",
          displayName: "tea-core/tsp-obsidian-vault#493",
        }),
      ]);
      mockResolver(async () => openSnapshot);
      // Pre-fix these gates would PASS, and the sweep would arm the cross-repo PR
      // with the head repo's own token. The delivery guard must short-circuit
      // before any of them — none is reached (asserted below).
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // A token WOULD resolve for the head repo — proving the delivery guard, not
      // a missing credential, is what stops the re-enqueue (the pre-fix bug).
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_vault_token",
        scope: "company",
        secretName: "github-token",
      });
      mockEnableAutoMerge.mockResolvedValue({
        success: true,
        alreadyQueued: false,
        error: null,
        status: 200,
      });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 1,
        draftStranded: 0,
        unarmable: [
          {
            identifier: "SUP-13326",
            pr: "tea-core/tsp-obsidian-vault#493",
            reason: expect.stringContaining("must be filed under a project bound to that repo (ADR-091 D5)"),
          },
        ],
      });

      // Arming readers/writers never ran, nor did the ejection/head gates.
      expect(mockResolveGitHubTokenForRepo).not.toHaveBeenCalled();
      expect(mockFetchGitHubNodeId).not.toHaveBeenCalled();
      expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      expect(mockFetchLastMergeQueueEjectionViaTokenCandidates).not.toHaveBeenCalled();
      expect(mockFetchHeadViaTokenCandidates).not.toHaveBeenCalled();

      // The reported reason is the structural cross-repo cause + the D5 remedy,
      // NOT the old "no resolvable GitHub token or API error" misreport.
      const escalated = mockLogActivity.mock.calls.find(
        (call) => (call[1] as { action?: string })?.action === "issue.done_close_landing_escalated",
      );
      const reason = (escalated?.[1] as { details?: { reason?: string } })?.details?.reason ?? "";
      expect(reason).toContain("tea-core/tsp-obsidian-vault");
      expect(reason).toContain("is not this card's delivery repo");
      expect(reason).toContain("TEA-Core/Trading-Signal-Platform");
      expect(reason).toContain("must be filed under a project bound to that repo (ADR-091 D5)");
      expect(reason).not.toContain("re-enqueue attempt failed");

      // No re-enqueue row → no MAX_REENQUEUE_ATTEMPTS slot consumed.
      expect(mockLogActivity).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: "issue.done_close_landing_reenqueued" }),
      );

      expect(mockUpdate).toHaveBeenCalledWith(
        ISSUE,
        expect.objectContaining({
          status: "blocked",
          unblockDescriptor: expect.objectContaining({
            owner: "board",
            action: expect.stringContaining(
              "File the deliverable under a project bound to tea-core/tsp-obsidian-vault (ADR-091 D5)",
            ),
          }),
        }),
      );
      expect(wakeup).toHaveBeenCalledTimes(1);
    });

    it("replaces the observed SUP-17047 token/API escalation with the D5 cause (no token resolvable)", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const { service } = makeService(
        {
          candidates: [candidateRow()],
          existingLandingRows: [],
          companyMergeArmingEnabled: true,
          issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
          ...delivery,
        },
        { wakeup },
      );
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({
          owner: "tea-core",
          repo: "tsp-obsidian-vault",
          number: 493,
          headRefName: "SUP-17047-vault-note",
          displayName: "tea-core/tsp-obsidian-vault#493",
        }),
      ]);
      mockResolver(async () => openSnapshot);
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // Exactly what the vault repo resolved to on SUP-17047: no token.
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: null,
        reason: "No GitHub token resolvable for tea-core/tsp-obsidian-vault",
      });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 1,
        draftStranded: 0, unarmable: [{ identifier: expect.any(String), pr: expect.any(String), reason: expect.any(String) }],
      });

      // Pre-fix this exact setup escalated with "re-enqueue attempt failed (no
      // resolvable GitHub token or API error)"; now it names the structural cause.
      const escalated = mockLogActivity.mock.calls.find(
        (call) => (call[1] as { action?: string })?.action === "issue.done_close_landing_escalated",
      );
      const reason = (escalated?.[1] as { details?: { reason?: string } })?.details?.reason ?? "";
      expect(reason).toContain("is not this card's delivery repo");
      expect(reason).not.toContain("re-enqueue attempt failed");
      // The guard short-circuits before the token read.
      expect(mockResolveGitHubTokenForRepo).not.toHaveBeenCalled();
      expect(mockEnableAutoMerge).not.toHaveBeenCalled();
      expect(wakeup).toHaveBeenCalledTimes(1);
    });

    it("bounds the cross-repo disposition to one escalated row per PR key", async () => {
      const { service } = makeService({
        candidates: [candidateRow()],
        existingLandingRows: [
          {
            action: "issue.done_close_landing_escalated",
            entityId: ISSUE,
            details: { pr: "tea-core/tsp-obsidian-vault#493" },
          },
        ],
        companyMergeArmingEnabled: true,
        issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
        ...delivery,
      });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({
          owner: "tea-core",
          repo: "tsp-obsidian-vault",
          number: 493,
          displayName: "tea-core/tsp-obsidian-vault#493",
        }),
      ]);
      mockResolver(async () => openSnapshot);

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 0,
        escalated: 0,
        draftStranded: 0,
        unarmable: [{
          identifier: expect.any(String),
          pr: "tea-core/tsp-obsidian-vault#493",
          reason: expect.stringContaining("is not this card's delivery repo TEA-Core/Trading-Signal-Platform"),
        }],
      });
      expect(mockLogActivity).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("still re-enqueues a same-repo head (delivery predicate narrowed, not refused)", async () => {
      const { service } = makeService({
        candidates: [candidateRow()],
        existingLandingRows: [],
        companyMergeArmingEnabled: true,
        issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
        ...delivery,
      });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({
          owner: "TEA-Core",
          repo: "Trading-Signal-Platform",
          number: 514,
          nodeId: "PRNode_abc123",
          headRefName: "SUP-17133-branch",
          displayName: "TEA-Core/Trading-Signal-Platform#514",
        }),
      ]);
      mockResolver(async () => openSnapshot);
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // SUP-17965: the gate verifies the head's real stamp, so stub it as stamped.
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_test_token",
        scope: "company",
        secretName: "github-token",
      });
      mockEnableAutoMerge.mockResolvedValue({
        success: true,
        alreadyQueued: false,
        error: null,
        status: 200,
      });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 1,
        escalated: 0,
        draftStranded: 0, unarmable: [],
      });
      expect(mockEnableAutoMerge).toHaveBeenCalledTimes(1);
      expect(mockEnableAutoMerge).toHaveBeenCalledWith("ghp_test_token", "PRNode_abc123", { expectedHeadOid: LIVE_SHA, beforeAttempt: expect.any(Function) });
      expect(mockLogActivity).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "issue.done_close_landing_reenqueued",
          details: expect.objectContaining({ pr: "TEA-Core/Trading-Signal-Platform#514" }),
        }),
      );
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("is inert when the card has no resolvable delivery identity (identity-unresolved): re-enqueues, never a delivery-refusal", async () => {
      // A card with NO delivery identity (no execution workspace / repoUrl) makes
      // `narrowToDelivered` return `identity-unresolved`. The guard keys ONLY off
      // `outcome === "not-delivered"`; a regression that treats any non-`narrowed`
      // outcome as a refusal would escalate here instead of re-enqueueing. This
      // pins that boundary: identity-unresolved preserves the pre-existing
      // re-enqueue path (byte-identical legacy behaviour).
      const { service } = makeService({
        candidates: [candidateRow()],
        existingLandingRows: [],
        companyMergeArmingEnabled: true,
        issueExecutionState: { approvalStatus: { approvedHeadSha: LIVE_SHA } },
      });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr({ number: 514, nodeId: "PRNode_abc123", displayName: "paperclipai/paperclip#514" }),
      ]);
      mockResolver(async () => openSnapshot);
      mockFetchHeadViaTokenCandidates.mockResolvedValue({ ok: true, headSha: LIVE_SHA });
      // SUP-17965: the gate verifies the head's real stamp, so stub it as stamped.
      mockFetchHeadApprovedStatusViaTokenCandidates.mockResolvedValue({ ok: true, approved: true });
      mockResolveGitHubTokenForRepo.mockResolvedValue({
        token: "ghp_test_token",
        scope: "company",
        secretName: "github-token",
      });
      mockEnableAutoMerge.mockResolvedValue({
        success: true,
        alreadyQueued: false,
        error: null,
        status: 200,
      });

      await expect(service.sweep()).resolves.toEqual({
        due: true,
        candidates: 1,
        confirmed: 0,
        failed: 0,
        deferred: 0,
        reenqueued: 1,
        escalated: 0,
        draftStranded: 0, unarmable: [],
      });

      // Re-enqueue proceeded through the pre-existing path (guard inert).
      expect(mockEnableAutoMerge).toHaveBeenCalledTimes(1);
      expect(mockEnableAutoMerge).toHaveBeenCalledWith("ghp_test_token", "PRNode_abc123", { expectedHeadOid: LIVE_SHA, beforeAttempt: expect.any(Function) });
      // No delivery-refusal / escalation was emitted and the card was not blocked.
      expect(mockUpdate).not.toHaveBeenCalled();
      for (const call of mockLogActivity.mock.calls) {
        const action = (call[1] as { action?: string })?.action;
        expect(action).not.toBe("issue.done_close_landing_escalated");
      }
    });
  });
});

describe("SUP-17656: exhausted PR escalates inside the 24h verdict grace", () => {
  const NOW_MS = Date.parse(NOW);
  const RECENT_ROW = new Date(NOW_MS - 90 * 60 * 1000).toISOString();

  it("escalates an exhausted open PR that is NOT yet verdict-eligible (the #825 shape)", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const priorRows = Array.from({ length: MAX_REENQUEUE_ATTEMPTS }, () => ({
      action: "issue.done_close_landing_reenqueued",
      details: { pr: "paperclipai/paperclip#514" },
    }));
    const { service } = makeService(
      {
        candidates: [candidateRow({ createdAt: RECENT_ROW })],
        existingLandingRows: priorRows,
        companyMergeArmingEnabled: true,
      },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
    ]);
    mockResolver(async () => openSnapshot);

    const result = await service.sweep();

    // Exhausted + not verdict-eligible: the SUP-17656 fix lets this PR through
    // to the escalation write instead of deferring silently.
    expect(result).toEqual({
      due: true,
      candidates: 1,
      confirmed: 0,
      failed: 0,
      deferred: 0,
      reenqueued: 0,
      escalated: 1, draftStranded: 0, unarmable: [{ identifier: expect.any(String), pr: expect.any(String), reason: expect.any(String) }],
    });
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_escalated",
      details: expect.objectContaining({
        pr: "paperclipai/paperclip#514",
        prState: "open",
        reason: expect.stringContaining("re-enqueued"),
      }),
    }));
    expect(mockUpdate).toHaveBeenCalledWith(ISSUE, expect.objectContaining({
      status: "blocked",
      unblockDescriptor: expect.objectContaining({
        owner: "board",
        action: expect.stringContaining("re-enqueued"),
      }),
    }));
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    expect(mockAddComment).toHaveBeenCalledWith(ISSUE, expect.stringContaining("[Done-close landing]"), expect.anything(), expect.objectContaining({
      authorType: "system",
    }));
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("idempotency: second sweep does NOT re-escalate the same PR", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const priorRows = Array.from({ length: MAX_REENQUEUE_ATTEMPTS }, () => ({
      action: "issue.done_close_landing_reenqueued",
      details: { pr: "paperclipai/paperclip#514" },
    }));
    const state: DbState = {
      candidates: [candidateRow({ createdAt: RECENT_ROW })],
      existingLandingRows: priorRows,
      companyMergeArmingEnabled: true,
    };
    const { service } = makeService(state, { wakeup });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 514, nodeId: "PRNode_abc123" }),
    ]);
    mockResolver(async () => openSnapshot);

    const first = await service.sweep();
    expect(first.escalated).toBe(1);

    // Simulate the next sweep seeing the escalation row written by the first.
    state.existingLandingRows.push({
      action: "issue.done_close_landing_escalated",
      details: { pr: "paperclipai/paperclip#514" },
    });
    const second = await service.sweep();
    expect(second.escalated).toBe(0);
    expect(second.deferred).toBe(0);
    // No duplicate comment or update.
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledTimes(1);
  });
});

describe("SUP-26042: a closed-unmerged carrier with no merged sibling parks the done card", () => {
  const closedUnmergedAction = (call: unknown[]) =>
    ((call[1] as { unblockDescriptor?: { action?: string } }).unblockDescriptor?.action ?? "");

  it("parks the card blocked with a board unblock descriptor before the audit row, comment and wake", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      { candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => closedSnapshot);

    const result = await service.sweep();

    expect(result.failed).toBe(1);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const [parkedId, patch] = mockUpdate.mock.calls[0]! as [string, { status: string; unblockDescriptor: { owner: "board"; action: string }; expectedUpdatedAt: Date }];
    expect(parkedId).toBe(ISSUE);
    expect(patch.status).toBe("blocked");
    expect(patch.unblockDescriptor.owner).toBe("board");
    expect(patch.unblockDescriptor.action).toContain("Re-open and merge paperclipai/paperclip#3158");
    // Compare-and-set on the token discovery read (SUP-26042 F1).
    expect(patch.expectedUpdatedAt).toBe(CARD_UPDATED_AT);
    // The blocked_without_blockers heal lane leaves a usable descriptor alone.
    expect(hasUsableUnblockDescriptor(patch.unblockDescriptor)).toBe(true);
    // The park is written first: a failed update must leave the PR unaudited.
    expect(mockUpdate.mock.invocationCallOrder[0]!).toBeLessThan(mockLogActivity.mock.invocationCallOrder[0]!);
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_failed",
      details: expect.objectContaining({ pr: "paperclipai/paperclip#3158", prState: "closed" }),
    }));
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    expect(mockAddComment.mock.calls[0]![1]).toContain("This card is parked blocked, not done");
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("is idempotent: the next tick neither re-parks nor re-comments, parked or re-closed done", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const state: DbState = { candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext };
    const { service } = makeService(state, { wakeup });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => closedSnapshot);

    await service.sweep();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const parked = (mockUpdate.mock.calls[0]![1] as { unblockDescriptor: { owner: "board"; action: string } }).unblockDescriptor;
    state.existingLandingRows.push({
      action: "issue.done_close_landing_failed",
      entityId: ISSUE,
      details: { identifier: "SUP-13326", pr: "paperclipai/paperclip#3158" },
    });

    // Tick 2: the card is now parked. It is rediscovered as this sweep's own
    // park, but its PR is still closed, so nothing is written.
    const parkedIssue = state.candidates[0]!.issue as Record<string, unknown>;
    parkedIssue.status = "blocked";
    parkedIssue.unblockDescriptor = parked;
    const second = await service.sweep();
    expect(second.candidates).toBe(1);
    expect(second.confirmed).toBe(0);

    // Tick 3: the board closed the card done again over the same closed PR.
    // The per-card failed row records the earlier park; it is not repeated.
    parkedIssue.status = "done";
    parkedIssue.unblockDescriptor = null;
    const third = await service.sweep();
    expect(third.candidates).toBe(1);
    expect(third.failed).toBe(0);

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("retries the park on the next tick when the first update fails, without an audit row in between", async () => {
    const { service } = makeService({ candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => closedSnapshot);
    mockUpdate.mockRejectedValueOnce(new Error("db down"));

    const first = await service.sweep();
    expect(first.failed).toBe(0);
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();

    const second = await service.sweep();
    expect(second.failed).toBe(1);
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect((mockUpdate.mock.calls[1]![1] as { status: string }).status).toBe("blocked");
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockAddComment).toHaveBeenCalledTimes(1);
  });

  it("parks once for two closed-unmerged PRs and names both", async () => {
    const { service } = makeService({ candidates: [refusalCandidateRow()], existingLandingRows: [], ...ownDraftContext });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 364, displayName: "paperclipai/paperclip#364" }),
      linkedPr({ id: "eo-368", number: 368, displayName: "paperclipai/paperclip#368" }),
    ]);
    mockResolver(async () => closedSnapshot);

    const result = await service.sweep();

    expect(result.failed).toBe(2);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(closedUnmergedAction(mockUpdate.mock.calls[0]!)).toContain(
      "Re-open and merge paperclipai/paperclip#364, paperclipai/paperclip#368",
    );
  });

  it("does not park when a sibling merged (superseded carrier): audit row only", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      { candidates: [refusalCandidateRow()], existingLandingRows: [], ...ownDraftContext },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 364, displayName: "paperclipai/paperclip#364" }),
      linkedPr({ id: "eo-368", number: 368, displayName: "paperclipai/paperclip#368" }),
    ]);
    mockResolver(async (input: unknown) =>
      (input as { object: { externalId: string } }).object.externalId.endsWith("pull/364")
        ? closedSnapshot
        : mergedSnapshot,
    );

    const result = await service.sweep();

    expect(result.failed).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("does not park when the merged sibling was confirmed on an earlier sweep", async () => {
    const { service } = makeService({
      candidates: [refusalCandidateRow()],
      ...ownDraftContext,
      existingLandingRows: [{
        action: "issue.done_close_landing_confirmed",
        entityId: ISSUE,
        details: { pr: "paperclipai/paperclip#368" },
      }],
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr({ number: 364, displayName: "paperclipai/paperclip#364" }),
      linkedPr({ id: "eo-368", number: 368, displayName: "paperclipai/paperclip#368" }),
    ]);
    mockResolver(async (input: unknown) =>
      (input as { object: { externalId: string } }).object.externalId.endsWith("pull/364")
        ? closedSnapshot
        : mergedSnapshot,
    );

    const result = await service.sweep();

    expect(result.failed).toBe(0);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("does not park for a merged carrier or for an open carrier", async () => {
    const { service } = makeService({ candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => mergedSnapshot);
    await service.sweep();
    expect(mockUpdate).not.toHaveBeenCalled();

    // An open carrier past grace takes the existing re-enqueue/escalation lane,
    // never the closed-unmerged park.
    const { service: openService } = makeService({
      candidates: [candidateRow()],
      existingLandingRows: [],
      ...ownDraftContext,
      companyMergeArmingEnabled: false,
    });
    mockResolver(async () => openSnapshot);
    await openService.sweep();
    for (const call of mockUpdate.mock.calls) {
      expect(closedUnmergedAction(call)).not.toContain("closed unmerged");
    }
  });

  it("does not park inside the landing grace window", async () => {
    const { service } = makeService({
      candidates: [candidateRow({ createdAt: "2026-08-18T12:00:00Z" })],
      existingLandingRows: [],
      ...ownDraftContext,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => closedSnapshot);

    const result = await service.sweep();

    expect(result.deferred).toBe(1);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("does not park a record-only card whose repository delivery is not required", async () => {
    const { service } = makeService({
      candidates: [candidateRow({ deliveryRequirement: "record_only" })],
      existingLandingRows: [],
      ...ownDraftContext,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => closedSnapshot);

    await service.sweep();

    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
  });

  it("F1: skips without writing when the card changed since discovery (compare-and-set miss)", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService({ candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext }, { wakeup });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => closedSnapshot);
    mockUpdate.mockRejectedValueOnce(new HttpError(409, "Issue changed since it was read", {
      code: "issue_version_conflict",
      updatedAt: "2026-08-18T00:00:00.000Z",
    }));

    const result = await service.sweep();

    expect(result.failed).toBe(0);
    expect(result.deferred).toBe(1);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("F2: a merge or reopen between the measurement and the park defers without writing", async () => {
    for (const raced of [mergedSnapshot, openSnapshot]) {
      mockUpdate.mockClear();
      mockLogActivity.mockClear();
      mockAddComment.mockClear();
      const { service } = makeService({ candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
      let calls = 0;
      mockResolver(async () => (++calls === 1 ? closedSnapshot : raced));

      const result = await service.sweep();

      expect(result.deferred).toBe(1);
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalled();
      expect(mockAddComment).not.toHaveBeenCalled();
    }
  });

  describe("rediscovery of the backstop's own closed-unmerged park", () => {
    const parkDescriptor = {
      owner: "board" as const,
      action: "Re-open and merge paperclipai/paperclip#3158, or land this card's deliverable through another linked PR, then verify it is on the delivery base branch before closing this card done; the PR was closed unmerged past the done-close grace window with no merged sibling, so the deliverable is not landed",
    };
    const parkedRow = (createdAt?: string) => {
      const row = candidateRow({ status: "blocked", ...(createdAt ? { createdAt } : {}) });
      Object.assign(row.issue, { unblockDescriptor: parkDescriptor });
      return row;
    };
    const provenOnBase = () => {
      mockResolveGitHubTokenCandidatesForRepo.mockResolvedValue([{ token: "token" }]);
      mockResolveCardDeliveryBaseRef.mockResolvedValue("main");
      mockVerifyMergedPullRequestOnBaseBranch.mockResolvedValue({ outcome: "proven" });
    };
    const mergedAtHead = (headSha = LIVE_SHA) => {
      const merged = mergedSnapshot as unknown as { snapshot: { data: Record<string, unknown> } };
      return {
        ...merged,
        snapshot: { ...merged.snapshot, data: { ...merged.snapshot.data, headSha, merge_commit_sha: STAMPED_SHA } },
      } as unknown as ExternalObjectResolveResult;
    };
    const parkedState = (row = parkedRow()): DbState => ({
      candidates: [row],
      existingLandingRows: [failedRow],
      ...ownDraftContext,
    });
    const isPr = (input: unknown, number: number) =>
      (input as { object: { externalId: string } }).object.externalId.endsWith(`pull/${number}`);
    const mention900 = linkedPr({ id: "eo-900", number: 900, displayName: "paperclipai/paperclip#900" });
    const failedRow = {
      action: "issue.done_close_landing_failed",
      entityId: ISSUE,
      details: { identifier: "SUP-13326", pr: "paperclipai/paperclip#3158" },
    };

    it("is a discovery candidate past the lookback window; an unrelated blocked card is not", () => {
      const windowStart = new Date("2026-08-12T00:00:00Z");
      const graceCutoff = new Date("2026-08-18T00:00:00Z");
      expect(selectLandingCandidates([parkedRow("2026-08-01T00:00:00Z")], windowStart, graceCutoff)).toHaveLength(1);
      const unrelated = candidateRow({ status: "blocked" });
      Object.assign(unrelated.issue, { unblockDescriptor: { owner: "board", action: "Re-open and merge the PR" } });
      expect(selectLandingCandidates([unrelated], windowStart, graceCutoff)).toHaveLength(0);
      const db = createDb("postgres://user:pass@127.0.0.1:59999/probe");
      expect(buildDiscoveryQuery(db, windowStart, graceCutoff).toSQL().params).toContain(
        "Re-open and merge %closed unmerged past the done-close grace window%",
      );
    });

    it("clears the park back to done with a confirmed row when the PR merged after the park", async () => {
      const { service } = makeService(parkedState());
      provenOnBase();
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
      mockResolver(async () => mergedAtHead());

      const result = await service.sweep();

      expect(result.confirmed).toBe(1);
      expect(mockUpdate).toHaveBeenCalledTimes(1);
      expect(mockUpdate).toHaveBeenCalledWith(ISSUE, {
        status: "done",
        unblockDescriptor: null,
        expectedUpdatedAt: CARD_UPDATED_AT,
      });
      expect(mockUpdate.mock.invocationCallOrder[0]!).toBeLessThan(mockLogActivity.mock.invocationCallOrder[0]!);
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_confirmed",
        details: expect.objectContaining({ pr: "paperclipai/paperclip#3158", parkCleared: true }),
      }));
      expect(mockAddComment).toHaveBeenCalledTimes(1);
    });

    it("negative control: keeps the park and writes nothing while the PR is closed or reopened", async () => {
      for (const live of [closedSnapshot, openSnapshot]) {
        mockUpdate.mockClear();
        mockLogActivity.mockClear();
        mockAddComment.mockClear();
        const { service } = makeService(parkedState());
      provenOnBase();
        mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
        mockResolver(async () => live);

        await service.sweep();

        expect(mockUpdate).not.toHaveBeenCalled();
        expect(mockLogActivity).not.toHaveBeenCalled();
        expect(mockAddComment).not.toHaveBeenCalled();
      }
    });

    it("does not clear a park the board changed since discovery (compare-and-set miss)", async () => {
      const { service } = makeService(parkedState());
      provenOnBase();
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
      mockResolver(async () => mergedAtHead());
      mockUpdate.mockRejectedValueOnce(new HttpError(409, "Issue changed since it was read", {
        code: "issue_version_conflict",
        updatedAt: "2026-08-18T00:00:00.000Z",
      }));

      const result = await service.sweep();

      expect(result.confirmed).toBe(0);
      expect(mockLogActivity).not.toHaveBeenCalled();
      expect(mockAddComment).not.toHaveBeenCalled();
    });

    it("negative control: a merged foreign mention does not clear the park", async () => {
      const { service } = makeService(parkedState());
      provenOnBase();
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr(), mention900]);
      mockResolver(async (input: unknown) => (isPr(input, 900) ? foreignHead(mergedAtHead()) : closedSnapshot));

      await service.sweep();

      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalled();
    });

    it("negative control: a merged foreign mention does not suppress the park", async () => {
      const { service } = makeService({ candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr(), mention900]);
      mockResolver(async (input: unknown) => (isPr(input, 900) ? foreignHead(mergedSnapshot) : closedSnapshot));

      const result = await service.sweep();

      expect(result.failed).toBe(1);
      expect(mockUpdate).toHaveBeenCalledTimes(1);
      expect(closedUnmergedAction(mockUpdate.mock.calls[0]!)).toContain("Re-open and merge paperclipai/paperclip#3158,");
    });

    it("a closed foreign mention is reported but never parks the card", async () => {
      const { service } = makeService({ candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([mention900]);
      mockResolver(async () => foreignHead(closedSnapshot));

      const result = await service.sweep();

      expect(result.failed).toBe(1);
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockAddComment.mock.calls[0]![1]).not.toContain("parked blocked");
    });

    it("negative control: a merge that is not on the delivery base does not clear the park", async () => {
      const { service } = makeService(parkedState());
      provenOnBase();
      mockVerifyMergedPullRequestOnBaseBranch.mockResolvedValue({ outcome: "unproven", reason: "not on main", notOnBase: true });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
      mockResolver(async () => mergedAtHead());

      await service.sweep();

      expect(mockVerifyMergedPullRequestOnBaseBranch).toHaveBeenCalledWith(
        "token", "paperclipai", "paperclip", "main", STAMPED_SHA, { requireVerifiedBranch: true },
      );
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalled();
    });

    it("negative control: a finalDelivery merged at another head does not clear the park", async () => {
      const { service } = makeService({
        ...parkedState(),
        issueExecutionState: {
          approvalStatus: { finalDelivery: { owner: "paperclipai", repo: "paperclip", number: 3158, headSha: STAMPED_SHA } },
        },
      });
      provenOnBase();
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
      mockResolver(async () => mergedAtHead(LIVE_SHA));

      await service.sweep();

      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalled();
    });

    it("keeps a two-PR park on a partial merge and clears it once both named PRs merged", async () => {
      const row = parkedRow();
      Object.assign(row.issue, {
        unblockDescriptor: {
          owner: "board",
          action: parkDescriptor.action.replace("#3158,", "#3158, paperclipai/paperclip#368,"),
        },
      });
      const state = parkedState(row);
      state.existingLandingRows.push({ ...failedRow, details: { pr: "paperclipai/paperclip#368" } });
      const { service } = makeService(state);
      provenOnBase();
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([
        linkedPr(),
        linkedPr({ id: "eo-368", number: 368, displayName: "paperclipai/paperclip#368" }),
      ]);
      mockResolver(async (input: unknown) => (isPr(input, 368) ? closedSnapshot : mergedAtHead()));

      await service.sweep();
      expect(mockUpdate).not.toHaveBeenCalled();

      mockResolver(async () => mergedAtHead());
      const { service: next } = makeService(state);
      const result = await next.sweep();

      expect(result.confirmed).toBe(2);
      expect(mockUpdate).toHaveBeenCalledTimes(1);
    });

    it("keeps an open replacement PR in the escalation lane without replacing the park descriptor", async () => {
      const { service } = makeService({ ...parkedState(), companyMergeArmingEnabled: false });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr(), mention900]);
      mockResolver(async (input: unknown) => (isPr(input, 900) ? openSnapshot : closedSnapshot));

      const result = await service.sweep();

      expect(result.escalated).toBe(1);
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("finishes the report from the park when the first comment fails", async () => {
      const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
      const state: DbState = { candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext };
      const { service } = makeService(state, { wakeup });
      mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
      mockResolver(async () => closedSnapshot);
      mockAddComment.mockRejectedValueOnce(new Error("comment failed"));

      await service.sweep();
      expect(mockLogActivity).not.toHaveBeenCalled();

      state.candidates = [parkedRow()];
      const result = await service.sweep();

      expect(result.failed).toBe(1);
      expect(mockUpdate).toHaveBeenCalledTimes(1);
      expect(wakeup).toHaveBeenCalledTimes(1);
      expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: "issue.done_close_landing_failed",
      }));
    });
  });
});

describe("SUP-26042: escalation parks stay in the sweep and retry their notification", () => {
  const escalated = linkedPr({ number: 900, id: "eo-900", displayName: "paperclipai/paperclip#900" });
  const draft = linkedPr({ draft: true, headRefName: "SUP-13326-branch" });
  const resolveEscalatedAndDraft = () => mockResolver(async (input: unknown) =>
    (input as { object: { externalId: string } }).object.externalId.endsWith("pull/900")
      ? openSnapshot
      : draftOpenSnapshot);
  const parkAction = (call: unknown[]) =>
    (call[1] as { unblockDescriptor: { action: string } }).unblockDescriptor.action;
  const escalatedRows = () => mockLogActivity.mock.calls.filter(
    (call) => (call[1] as { action: string }).action === "issue.done_close_landing_escalated",
  );

  it("writes the own draft's park over an escalation from the same sweep", async () => {
    const { service } = makeService({
      candidates: [candidateRow()], existingLandingRows: [], companyMergeArmingEnabled: false, ...ownDraftContext,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([escalated, draft]);
    resolveEscalatedAndDraft();

    const result = await service.sweep();

    expect(result).toMatchObject({ escalated: 1, draftStranded: 1 });
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(parkAction(mockUpdate.mock.calls[0]!)).toContain("paperclipai/paperclip#900");
    expect(parkAction(mockUpdate.mock.calls[0]!)).toContain("[done-close landing escalation]");
    expect(parkAction(mockUpdate.mock.calls[1]!)).toContain("Run gh pr ready 3158");
  });

  it("negative control: an escalation after the own draft's park leaves that park in place", async () => {
    const { service } = makeService({
      candidates: [candidateRow()], existingLandingRows: [], companyMergeArmingEnabled: false, ...ownDraftContext,
    });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([draft, escalated]);
    resolveEscalatedAndDraft();

    const result = await service.sweep();

    expect(result).toMatchObject({ escalated: 1, draftStranded: 1 });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(parkAction(mockUpdate.mock.calls[0]!)).toContain("Run gh pr ready 3158");
  });

  it("retries an escalation from its park when the comment throws", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const state: DbState = { candidates: [candidateRow()], existingLandingRows: [], companyMergeArmingEnabled: false };
    const { service } = makeService(state, { wakeup });
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr()]);
    mockResolver(async () => openSnapshot);
    mockAddComment.mockRejectedValueOnce(new Error("comment failed"));

    await service.sweep();
    expect(escalatedRows()).toHaveLength(0);

    const parked = candidateRow({ status: "blocked", createdAt: "2026-08-01T00:00:00Z" });
    Object.assign(parked.issue, {
      unblockDescriptor: (mockUpdate.mock.calls[0]![1] as { unblockDescriptor: unknown }).unblockDescriptor,
    });
    state.candidates = [parked];
    const result = await service.sweep();

    expect(result).toMatchObject({ candidates: 1, escalated: 1 });
    expect(escalatedRows()).toHaveLength(1);
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("negative control: a blocked card with an unmarked board action is not rediscovered", () => {
    const unrelated = candidateRow({ status: "blocked" });
    Object.assign(unrelated.issue, {
      unblockDescriptor: { owner: "board", action: "Manually merge or re-enqueue PR paperclipai/paperclip#3158" },
    });
    expect(selectLandingCandidates([unrelated], new Date("2026-08-12T00:00:00Z"), new Date("2026-08-18T00:00:00Z"))).toHaveLength(0);
  });
});

describe("SUP-26042: a refused assignee wake neither repeats a report nor stops the card", () => {
  const second = linkedPr({ number: 900, id: "eo-900", displayName: "paperclipai/paperclip#900" });
  const rows = (action: string) => mockLogActivity.mock.calls
    .map((call) => call[1] as { action: string; details: { pr: string } })
    .filter((record) => record.action === action);

  async function sweepTwice(input: { state: DbState; wakeup: ReturnType<typeof vi.fn>; action: string }) {
    const { service } = makeService(input.state, { wakeup: input.wakeup });
    const first = await service.sweep();
    input.state.existingLandingRows.push(
      ...rows(input.action).map((record) => ({ ...record, entityId: ISSUE })),
    );
    const parked = candidateRow({ status: "blocked" });
    Object.assign(parked.issue, {
      unblockDescriptor: (mockUpdate.mock.calls.at(-1)![1] as { unblockDescriptor: unknown }).unblockDescriptor,
    });
    input.state.candidates = [parked];
    await service.sweep();
    return first;
  }

  const pausedWake = () => vi.fn().mockRejectedValue(new HttpError(409, "Agent is not invokable"));
  const acceptedWake = () => vi.fn().mockResolvedValue({ id: "wake" });

  it.each([
    ["paused assignee", pausedWake],
    ["negative control: invokable assignee", acceptedWake],
  ])("reports each closed-unmerged PR once across two sweeps (%s)", async (_name, makeWake) => {
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr(), second]);
    mockResolver(async () => closedSnapshot);

    const result = await sweepTwice({
      state: { candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext },
      wakeup: makeWake(),
      action: "issue.done_close_landing_failed",
    });

    expect(result.failed).toBe(2);
    expect(mockAddComment).toHaveBeenCalledTimes(2);
    expect(rows("issue.done_close_landing_failed").map((record) => record.details.pr)).toEqual([
      "paperclipai/paperclip#3158",
      "paperclipai/paperclip#900",
    ]);
  });

  it.each([
    ["paused assignee", pausedWake],
    ["negative control: invokable assignee", acceptedWake],
  ])("escalates each open PR once across two sweeps (%s)", async (_name, makeWake) => {
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr(), second]);
    mockResolver(async () => openSnapshot);

    const result = await sweepTwice({
      state: { candidates: [candidateRow()], existingLandingRows: [], companyMergeArmingEnabled: false },
      wakeup: makeWake(),
      action: "issue.done_close_landing_escalated",
    });

    expect(result.escalated).toBe(2);
    expect(mockAddComment).toHaveBeenCalledTimes(2);
    expect(rows("issue.done_close_landing_escalated")).toHaveLength(2);
  });

  it.each([
    ["paused assignee", pausedWake],
    ["negative control: invokable assignee", acceptedWake],
  ])("reports a stranded draft once across two sweeps (%s)", async (_name, makeWake) => {
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([linkedPr({ draft: true, headRefName: "SUP-13326-branch" })]);
    mockResolver(async () => draftOpenSnapshot);

    const result = await sweepTwice({
      state: { candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext },
      wakeup: makeWake(),
      action: "issue.done_close_landing_draft_stranded",
    });

    expect(result.draftStranded).toBe(1);
    expect(mockAddComment).toHaveBeenCalledTimes(1);
    expect(rows("issue.done_close_landing_draft_stranded")).toHaveLength(1);
  });
});

describe("SUP-26042: an unmeasured sibling defers the whole card", () => {
  it("writes nothing while the merged sibling is unreadable, then treats the closed PR as superseded", async () => {
    const wakeup = vi.fn().mockResolvedValue({ id: "wake" });
    const { service } = makeService(
      { candidates: [candidateRow()], existingLandingRows: [], ...ownDraftContext },
      { wakeup },
    );
    mockResolveLinkedPullRequestsWithState.mockResolvedValue([
      linkedPr(),
      linkedPr({ id: "eo-368", number: 368, displayName: "paperclipai/paperclip#368" }),
    ]);
    let siblingReads = 0;
    mockResolver(async (input: unknown) => {
      if (!(input as { object: { externalId: string } }).object.externalId.endsWith("pull/368")) return closedSnapshot;
      siblingReads += 1;
      return siblingReads === 1 ? authUnavailable : mergedSnapshot;
    });

    const first = await service.sweep();

    expect(first).toMatchObject({ deferred: 1, failed: 0, confirmed: 0 });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();

    const second = await service.sweep();

    expect(second).toMatchObject({ deferred: 0, failed: 0, confirmed: 1 });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockAddComment).not.toHaveBeenCalled();
    expect(wakeup).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "issue.done_close_landing_failed",
      details: expect.objectContaining({ supersededBy: "paperclipai/paperclip#368" }),
    }));
  });
});
