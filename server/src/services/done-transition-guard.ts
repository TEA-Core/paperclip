import { realpath } from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  companyMemberships,
  documentRevisions,
  documents,
  environmentLeases,
  executionWorkspaceRepositories,
  executionWorkspaceRestorePoints,
  executionWorkspaceSnapshots,
  executionWorkspaceRuntimeLeases,
  executionWorkspaces,
  externalObjectMentions,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueDeliveryReceipts,
  issueDocuments,
  issueExecutionDecisions,
  issueLabels,
  issues,
  issueWorkProducts,
  labels,
  nativeRunResults,
  projectWorkspaces,
  toolRuntimeSlots,
  sandboxCreationOperations,
  workspaceOperations,
  workspaceRuntimeServices,
  type Db,
  externalObjects,
} from "@paperclipai/db";
import { conflict } from "../errors.js";
import { resolveManagedProjectWorkspaceDir } from "../home-paths.js";
import { readBuildCommit } from "../build-commit.js";
import {
  NON_DELIVERING_WORK_PRODUCT_STATUSES,
  forgeHostKey,
  pullRequestKey,
  workProductPullRequestLinks,
} from "./work-product-links.js";
import {
  HardenedGitError,
  isLegacyProbeUnverified,
  type LegacyProbeResult,
  type LegacyProbeUnverified,
  legacyWorktreeIsDirty,
  normalizeBaseBranch,
  otherCardIdentifiers,
  probeNoRepositoryWorktree,
  probeZeroDeltaWorktree,
  localRefOutsideRemoteBaseRefusal,
  recheckRecordedWorktree,
  runHardenedGit,
  runLegacyWorktreeProbe,
} from "./hardened-git-probe.js";
import { ghFetch, gitHubApiBase } from "./github-fetch.js";
import { withGitHubReadDeadline } from "./github-read-deadline.js";
import { trustedDeliveryProvenance, trustedMergedDelivery } from "./pr-delivery-provenance.js";
import { loadMergedExternalWorkProductRepository } from "./merged-work-product-repository.js";
import { detectEvidence } from "./card-evidence.js";
import { scanCardEvidence } from "./card-evidence-census.js";
import {
  decideZeroDeltaFromForge,
  githubForgeReader,
  recheckZeroDeltaForgeAtWrite,
  ZERO_DELTA_MEASUREMENT_BUDGET,
  ZERO_DELTA_WRITE_BUDGET,
} from "./zero-delta-forge-rule.js";
import {
  resolveGitHubToken,
  resolveGitHubTokenCandidatesForRepo,
  type GitHubTokenScope,
} from "./github-credential.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { isTransactionHandle } from "./db-handle.js";
import {
  BOARD_LANDING_PROOF_ACTION,
  boardWrittenWorkProductIds,
  BOARD_LANDING_PROOF_SOURCE,
  loadAttachedBoardLandingProof,
  verifyBoardLandingProof,
} from "./board-landing-proof.js";
import {
  fetchOpenPullRequests,
  GITHUB_GRAPHQL_URL,
  isAnchoredCardPullRequest,
  parseRepoUrl,
  resolveCardDeliveryBranchOwnership,
  resolveIssueRepoContext,
  resolveLinkedPullRequestsWithState,
  type IssueRepoContext,
  type LinkedPullRequest,
} from "./merge-arming.js";
import { logger } from "../middleware/logger.js";
import type { IssueComment, IssueDeliveryRequirement, UpdateIssue } from "@paperclipai/shared";
import type { DoneTierDeclaration } from "@paperclipai/shared/validators/issue";
import { normalizeAgentUrlKey } from "@paperclipai/shared";
import { parseIssueExecutionState } from "./issue-execution-policy.js";
import {
  isLadderArmingParentEdge,
  LADDERED_CHILD_CARVE_OUT_LABEL_NAMES,
} from "./laddered-child-eligibility.js";
import { resolveGatedPrincipal } from "./approval-status-reconciler.js";
import { isStrandedIssueRecoveryOriginKind } from "./recovery/origins.js";

export class GitHubAuthError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "GitHubAuthError";
    this.status = status;
  }
}

export class GitHubBranchNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubBranchNotFoundError";
  }
}

class GitHubHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "GitHubHttpError";
    this.status = status;
  }
}

const DECISION_ONLY_NO_REPOSITORY_DELIVERABLE = "decision-only-no-repository-deliverable";

const NO_DELIVERABLE_HEAD_DISPOSITIONS = new Set([
  "upstream-equivalent-fix-no-deliverable-head",
  "child-delivery-parent-close",
  "merged-elsewhere",
  "control-plane-operation-no-deliverable",
  DECISION_ONLY_NO_REPOSITORY_DELIVERABLE,
]);

// SUP-14579 (ADR-072 close-ladder shape): the three stages a top-level
// decomposed parent's review ladder must include before it may close. Each
// requirement is a (stage type, agent urlKey) pair; agent identity is matched
// by the participant agent's urlKey (see normalizeAgentUrlKey), not by a
// literal name string.
const ADR072_CLOSE_LADDER: {
  stageType: string;
  agentUrlKey: string;
  label: string;
}[] = [
  { stageType: "review", agentUrlKey: "support-qae", label: "review:support-QAE" },
  { stageType: "review", agentUrlKey: "coder-le", label: "review:coder-LE" },
   { stageType: "approval", agentUrlKey: "exec-cto", label: "approval:exec-CTO" },
];

// SUP-15464 / SUP-15533 / SUP-16586 / SUP-17177 / SUP-17553: the five
// non-decomposition label names (`work-type:redo`, `work-type:delivery`,
// `work-type:architecture-review`, `work-type:process`, `work-type:recovery`)
// used to live here as private consts. They now live in
// laddered-child-eligibility.ts beside the edge-time predicate, as the SINGLE
// copy, because the ADR-103 M4
// create/re-parent gate has to resolve exactly the same names against an
// INCOMING edge: a second copy is how that gate came to 409 children this
// counter demonstrably excludes. The per-label reasoning travels with the
// constant — see LADDERED_CHILD_CARVE_OUT_LABEL_NAMES. All five are still
// matched by NAME and resolved company-scoped in one read below, because the
// label id is company-scoped and this guard is not.

const TIER_2_PREFIX = "Closed at Tier 2 (live):";
const TIER_1_PREFIX = "Closed at Tier 1 (landed, not liveness-probed):";
const TIER_1_SUFFIX = "Liveness unverified.";
// SUP-24299: refusal code for a Tier 2 declaration that also carries TIER_1_SUFFIX.
export const DONE_TRANSITION_TIER_CONFLICT_CODE = "done_transition_tier_conflict";
const TIER_0_PREFIX = "Closed at Tier 0 (decision-only):";
// Machine-checkable accepted forms, embedded verbatim in every rejection message so the
// 422 remedy and the parser always agree on the exact literal (SUP-15787).
// SUP-21902: the Tier 2 form is self-verifying — the evidence must name the probe
// command, the probe head/commit it ran against, and a post-merge predicate, because
// the guard resolves the named head and compares it with the delivery merge head at
// close time. Arbitrary non-empty prose is no longer accepted Tier 2 evidence.
export const TIER2_FORM =
  '"Closed at Tier 2 (live): probe `<probe command>` head <probe head sha> post-merge: <post-merge predicate>"';
// SUP-22801: record-only Tier 2 form. A `record_only` card owes no repository
// landing, so its live evidence names the real probe command, the observed
// target, the UTC observation time, and a pass predicate/result — never a
// fabricated merge head. Embedded verbatim in every record-only rejection
// message (SUP-15787 invariant). Accepted ONLY on record_only cards; a
// repository_delivery card keeps the merge-head form above unchanged.
export const TIER2_RECORD_ONLY_FORM =
  '"Closed at Tier 2 (live): record-only probe `<probe command>` target <observed target> observed <UTC ISO-8601 timestamp>-<UTC ISO-8601 timestamp> result: pass exit <exit code> <pass predicate and observed result>"' +
  ' or, for a single instant, "Closed at Tier 2 (live): record-only probe `<probe command>` target <observed target> observed <UTC ISO-8601 timestamp> result: pass exit <exit code> <pass predicate and observed result>"' +
  ' or, when the probe did not pass, the same shape with "result: fail exit <nonzero exit code> <failed predicate and observed result>"';
export const TIER1_FORM =
  '"Closed at Tier 1 (landed, not liveness-probed): landed-at-tip <sha> — <why Tier 2 was not probed>. Liveness unverified."' +
  ' or "Closed at Tier 1 (landed, not liveness-probed): landing-delegated PR #<N>; ' +
  'landing obligation transferred to done-close-landing-backstop, not yet discharged; ' +
  '<why Tier 2 was not probed>. Liveness unverified."';
const TIER0_FORM = '"Closed at Tier 0 (decision-only): <reason>"';
// Structured `doneTier` forms (SUP-21328): the second accepted close form on both
// agent-writable close doors. The missing-tier remedy names these verbatim so the
// 422 remedy and the structured parser always agree (SUP-15787 invariant).
export const DONE_TIER_TIER2_JSON =
  '"doneTier": { "tier": "tier2", "probeEvidence": "probe `<probe command>` head <probe head sha> post-merge: <post-merge predicate>" }';
export const DONE_TIER_TIER1_LANDED_JSON =
  '"doneTier": { "tier": "tier1", "reason": "<why not probed>", "landing": { "mode": "landedAtTip", "mergeCommit": "<sha>" } }';
export const DONE_TIER_TIER1_DELEGATED_JSON =
  '"doneTier": { "tier": "tier1", "reason": "<why not probed>", "landing": { "mode": "landingDelegated", "prNumber": <N>, "carrier": "done-close-landing-backstop" } }';
export const DONE_TIER_STRUCTURED_FORMS =
  `${DONE_TIER_TIER2_JSON}; ${DONE_TIER_TIER1_LANDED_JSON}; ${DONE_TIER_TIER1_DELEGATED_JSON}`;
// SUP-22801: the record-only classification of the structured forms. A
// record_only card's Tier 2 probeEvidence carries the record-only grammar —
// no merge head — so the classification-aware 422 remedy names this set
// instead, keeping the remedy and the structured parser in agreement
// (SUP-15787 invariant). Tier 1 semantics are unchanged and stay listed: a
// record_only card with a recorded merged work product may still land Tier 1
// (SUP-21258). The no-repository landing form (SUP-22570) is appended to this
// set by noRepositoryStructuredFormSuffix, never listed in it, so a
// repository_delivery remedy stays byte-identical.
export const DONE_TIER_TIER2_RECORD_ONLY_JSON =
  '"doneTier": { "tier": "tier2", "probeEvidence": "record-only probe `<probe command>` target <observed target> observed <UTC ISO-8601 timestamp>-<UTC ISO-8601 timestamp> result: pass exit <exit code> <pass predicate and observed result>" }' +
  ' or "doneTier": { "tier": "tier2", "probeEvidence": "record-only probe `<probe command>` target <observed target> observed <UTC ISO-8601 timestamp>-<UTC ISO-8601 timestamp> result: fail exit <nonzero exit code> <failed predicate and observed result>" }';
// Structured probeEvidence carries the grammar WITHOUT the Tier 2 prefix: the guard
// composes the prefix itself (SUP-24079).
export const DONE_TIER_RECORD_ONLY_PROBE_EVIDENCE_NOTE =
  'probeEvidence excludes the "Closed at Tier 2 (live): " prefix because the guard composes that prefix; for a single instant, write "observed <UTC ISO-8601 timestamp>" in place of the range; the predicate must state the observed probe result: an explicit exit 0 and, for a scan, scanned=<count above 0> and failed=0 (overrides and armed are decision counters, not probe-run counters)';
export const DONE_TIER_RECORD_ONLY_STRUCTURED_FORMS =
  `${DONE_TIER_TIER2_RECORD_ONLY_JSON} (${DONE_TIER_RECORD_ONLY_PROBE_EVIDENCE_NOTE}); ${DONE_TIER_TIER1_LANDED_JSON}; ${DONE_TIER_TIER1_DELEGATED_JSON}`;
// SUP-22570: the record_only close form. Advertised only on record_only issues,
// so the repository_delivery remedies stay byte-identical.
export const TIER1_NO_REPOSITORY_FORM =
  '"Closed at Tier 1 (landed, not liveness-probed): no-repository-landing — <why Tier 2 was not probed>. Liveness unverified."';
export const DONE_TIER_TIER1_NO_REPOSITORY_JSON =
  '"doneTier": { "tier": "tier1", "reason": "<why not probed>", "landing": { "mode": "noRepositoryLanding" } }';
const NO_REPOSITORY_LANDING_CONDITIONS =
  "accepted only on a record_only issue closed through PATCH /api/issues/{id}, whose own isolated git worktree is clean " +
  "with zero commits ahead of the project's default branch (or that has no project and has never had an execution workspace), " +
  "with no linked pull request, and with an entry-ruling document on this issue written by someone other than the closer";

/** Appended after TIER1_FORM on record_only issues; empty otherwise. */
export function noRepositoryTier1FormSuffix(issue: { deliveryRequirement?: IssueDeliveryRequirement | null }): string {
  return issue.deliveryRequirement === "record_only"
    ? ` or ${TIER1_NO_REPOSITORY_FORM} (${NO_REPOSITORY_LANDING_CONDITIONS})`
    : "";
}

/** Appended after DONE_TIER_STRUCTURED_FORMS on record_only issues; empty otherwise. */
export function noRepositoryStructuredFormSuffix(issue: { deliveryRequirement?: IssueDeliveryRequirement | null }): string {
  return issue.deliveryRequirement === "record_only"
    ? `; ${DONE_TIER_TIER1_NO_REPOSITORY_JSON} (${NO_REPOSITORY_LANDING_CONDITIONS})`
    : "";
}

/** The one canonical comment line a structured `doneTier` declaration renders to. */
export function renderDoneTierDeclarationLine(declaration: DoneTierDeclaration): string {
  return declaration.tier === "tier2"
    ? `${TIER_2_PREFIX} ${declaration.probeEvidence}`
    : `${TIER_1_PREFIX} ${declaration.landing.mode === "landedAtTip"
      ? `landed-at-tip ${declaration.landing.mergeCommit}`
      : declaration.landing.mode === "landingDelegated"
        ? `landing-delegated PR #${declaration.landing.prNumber} via ${declaration.landing.carrier}`
        : "no-repository-landing"} — ${declaration.reason}. ${TIER_1_SUFFIX}`;
}

// SUP-25336: refusal code for a close that carries both a comment declaration
// and a structured `doneTier`, when the two are not exactly the same canonical
// line, either one is malformed, or the comment holds more than one declaration.
export const DONE_TIER_DUAL_SOURCE_CONFLICT_CODE = "done_tier_dual_source_conflict";

const DONE_TIER_CANONICAL_PREFIXES = [TIER_2_PREFIX, TIER_1_PREFIX, TIER_0_PREFIX] as const;
const DONE_TIER_CONFLICT_EXCERPT_LIMIT = 160;
const TIER1_RENDERED_REST_RE =
  /^(?:landed-at-tip ([0-9a-f]{7,40})|landing-delegated PR #([1-9][0-9]*) via (\S+)|(no-repository-landing)) — (.*)\. Liveness unverified\.$/i;

type DoneTierSourceTier = "tier0" | "tier1" | "tier2";

export type DoneTierDualSourceConflictReason =
  | "comment_declaration_ambiguous"
  | "comment_declaration_malformed"
  | "structured_declaration_malformed"
  | "sources_not_equivalent";

export interface DoneTierDualSourceConflict {
  code: typeof DONE_TIER_DUAL_SOURCE_CONFLICT_CODE;
  message: string;
  conflicts: DoneTierDualSourceConflictReason[];
  sources: {
    comment: {
      status: "valid" | "malformed" | "ambiguous";
      declarationCount: number;
      declarations: Array<{ tier: DoneTierSourceTier; excerpt: string }>;
    };
    structured: {
      status: "valid" | "malformed";
      tier: "tier1" | "tier2";
      excerpt: string;
    };
  };
  differingFields: string[];
  remedy: string;
}

export type DoneTierSourceResolution =
  | { ok: true; source: "none" | "comment" | "structured" | "equivalent"; commentBody: string | null }
  | { ok: false; conflict: DoneTierDualSourceConflict };

function canonicalDeclarationTier(trimmedLine: string): DoneTierSourceTier | null {
  if (trimmedLine.startsWith(TIER_2_PREFIX)) return "tier2";
  if (trimmedLine.startsWith(TIER_1_PREFIX)) return "tier1";
  if (trimmedLine.startsWith(TIER_0_PREFIX)) return "tier0";
  return null;
}

export function hasCanonicalDoneTierClaim(commentBody: string | null): boolean {
  return commentBody?.split(/\r?\n/).some((line) => {
    const tier = canonicalDeclarationTier(line.trim());
    return tier === "tier1" || tier === "tier2";
  }) ?? false;
}

const DONE_TIER_COMMAND_REDACTED = "`<command redacted>`";

function redactedDoneTierField(name: string, value: string): string {
  return `<${name} redacted, ${value.length} chars>`;
}

// A conflict response never echoes caller free text: a parsed declaration is
// rebuilt from its structural, enumerated and validated fields only, and every
// free-text field (and anything unparsed) becomes a length marker.
function doneTierConflictExcerpt(tier: DoneTierSourceTier, trimmedLine: string): string {
  const prefix = tier === "tier2" ? TIER_2_PREFIX : tier === "tier1" ? TIER_1_PREFIX : TIER_0_PREFIX;
  const fields = tier === "tier0" ? null : declarationLineFields(tier, trimmedLine);
  if (!fields) {
    const length = trimmedLine.slice(prefix.length).trim().length;
    return `${prefix} <unparsed evidence redacted, ${length} chars>`;
  }
  const rest =
    fields.form === "record-only"
      ? `record-only probe ${DONE_TIER_COMMAND_REDACTED} target ${redactedDoneTierField("target", fields.target)} ` +
        `observed ${fields.observedStart}${fields.observedEnd ? `-${fields.observedEnd}` : ""} ` +
        `result: ${fields.result} ${redactedDoneTierField("predicate", fields.predicate)}`
      : fields.form === "merge-head"
        ? `probe ${DONE_TIER_COMMAND_REDACTED} head ${fields.head} post-merge: ${redactedDoneTierField("postMerge", fields.postMerge)}`
        : `${fields["landing.mode"] === "landedAtTip"
          ? `landed-at-tip ${fields["landing.mergeCommit"]}`
          : fields["landing.mode"] === "landingDelegated"
            ? `landing-delegated PR #${fields["landing.prNumber"]} via ${redactedDoneTierField("carrier", fields["landing.carrier"])}`
            : "no-repository-landing"} — ${redactedDoneTierField("reason", fields.reason)}. ${TIER_1_SUFFIX}`;
  const excerpt = `${prefix} ${rest}`;
  return excerpt.length > DONE_TIER_CONFLICT_EXCERPT_LIMIT
    ? `${excerpt.slice(0, DONE_TIER_CONFLICT_EXCERPT_LIMIT - 1)}…`
    : excerpt;
}

function containsCanonicalPrefix(text: string): boolean {
  return DONE_TIER_CANONICAL_PREFIXES.some((prefix) => text.includes(prefix));
}

// Syntactic only: the evaluator still owns every contextual proof
// (classification, closing run, calendar, repository).
function tier2EvidenceFields(evidence: string): Record<string, string> | null {
  const trimmed = evidence.trim();
  const recordOnly = TIER2_RECORD_ONLY_PROBE_SHAPE_RE.exec(trimmed);
  if (recordOnly) {
    return {
      form: "record-only",
      command: recordOnly[1],
      target: recordOnly[2],
      observedStart: recordOnly[3],
      observedEnd: recordOnly[4] ?? "",
      result: recordOnly[5].toLowerCase(),
      predicate: recordOnly[6],
    };
  }
  const mergeHead = TIER2_PROBE_SHAPE_RE.exec(trimmed);
  if (mergeHead) {
    return {
      form: "merge-head",
      command: mergeHead[1],
      head: mergeHead[2].toLowerCase(),
      postMerge: mergeHead[3],
    };
  }
  return null;
}

function declarationLineFields(tier: DoneTierSourceTier, trimmedLine: string): Record<string, string> | null {
  if (tier === "tier2") {
    return tier2EvidenceFields(trimmedLine.slice(TIER_2_PREFIX.length));
  }
  if (tier === "tier1") {
    const rest = TIER1_RENDERED_REST_RE.exec(trimmedLine.slice(TIER_1_PREFIX.length).trim());
    if (!rest) return null;
    const landing = rest[1]
      ? { mode: "landedAtTip", mergeCommit: rest[1].toLowerCase() }
      : rest[2]
        ? { mode: "landingDelegated", prNumber: rest[2], carrier: rest[3] }
        : { mode: "noRepositoryLanding" };
    return { ...Object.fromEntries(Object.entries(landing).map(([k, v]) => [`landing.${k}`, v])), reason: rest[5] };
  }
  return null;
}

function differingDeclarationFields(
  commentTier: DoneTierSourceTier,
  commentLine: string,
  structuredTier: "tier1" | "tier2",
  renderedLine: string,
): string[] {
  if (commentTier !== structuredTier) return ["tier"];
  const commentFields = declarationLineFields(commentTier, commentLine);
  const structuredFields = declarationLineFields(structuredTier, renderedLine);
  if (!commentFields || !structuredFields) return ["declaration"];
  const keys = new Set([...Object.keys(commentFields), ...Object.keys(structuredFields)]);
  const differing = [...keys].filter((key) => commentFields[key] !== structuredFields[key]);
  return differing.length > 0 ? differing : ["declaration"];
}

/**
 * SUP-25336: resolve the done-tier declaration sources of one close request
 * BEFORE anything is rendered or written. The comment and the structured
 * `doneTier` are parsed independently:
 * - no structured declaration: the comment is used as-is (comment-only parsing
 *   stays the evaluator's job, unchanged);
 * - structured only (the comment holds no line-start canonical declaration):
 *   the canonical line is appended to the caller's comment;
 * - both: accepted only when the comment holds exactly one line-start
 *   canonical declaration, that line is exactly the canonical line rendered
 *   from the structured object, and the structured object is well formed. The
 *   original comment is then kept unchanged, so one declaration persists.
 * Every other dual-source request is a typed conflict. A caller declaration is
 * never removed to obtain acceptance, and a canonical prefix inside the
 * structured evidence is never stripped.
 */
export function resolveDoneTierDeclarationSources(
  body: string | null | undefined,
  declaration: DoneTierDeclaration | null | undefined,
): DoneTierSourceResolution {
  const commentBody = body ?? null;
  if (!declaration) {
    return { ok: true, source: commentBody && commentBody.trim().length > 0 ? "comment" : "none", commentBody };
  }
  const renderedLine = renderDoneTierDeclarationLine(declaration);
  const commentDeclarations = (commentBody ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .flatMap((line) => {
      const tier = canonicalDeclarationTier(line);
      return tier ? [{ tier, line }] : [];
    });
  if (commentDeclarations.length === 0) {
    const current = (commentBody ?? "").trim();
    return {
      ok: true,
      source: "structured",
      commentBody: current.length > 0 ? `${current}\n\n${renderedLine}` : renderedLine,
    };
  }

  const structuredText = declaration.tier === "tier2" ? declaration.probeEvidence : declaration.reason;
  const structuredMalformed =
    containsCanonicalPrefix(structuredText) ||
    (declaration.tier === "tier2" && tier2EvidenceFields(declaration.probeEvidence) === null);
  const commentMalformed = commentDeclarations.some(
    ({ tier, line }) => tier !== "tier0" && declarationLineFields(tier, line) === null,
  );
  const ambiguous = commentDeclarations.length > 1;
  // Exact equality with the rendered line also rules out a Tier 0 comment
  // declaration: structured input never renders Tier 0.
  const equivalent = !ambiguous && commentDeclarations[0].line === renderedLine;
  if (equivalent && !structuredMalformed && !commentMalformed) {
    return { ok: true, source: "equivalent", commentBody };
  }

  const conflicts: DoneTierDualSourceConflictReason[] = [];
  if (ambiguous) conflicts.push("comment_declaration_ambiguous");
  if (commentMalformed) conflicts.push("comment_declaration_malformed");
  if (structuredMalformed) conflicts.push("structured_declaration_malformed");
  if (!equivalent) conflicts.push("sources_not_equivalent");
  const differingFields = ambiguous
    ? ["declarationCount"]
    : equivalent
      ? []
      : differingDeclarationFields(
        commentDeclarations[0].tier,
        commentDeclarations[0].line,
        declaration.tier,
        renderedLine,
      );
  return {
    ok: false,
    conflict: {
      code: DONE_TIER_DUAL_SOURCE_CONFLICT_CODE,
      message:
        "This close carries a done-tier declaration in the comment and the structured doneTier field, " +
        `and the two sources do not resolve to one canonical declaration (${conflicts.join(", ")}). ` +
        "The guard does not choose between two attestations, and nothing was written.",
      conflicts,
      sources: {
        comment: {
          status: ambiguous ? "ambiguous" : commentMalformed ? "malformed" : "valid",
          declarationCount: commentDeclarations.length,
          declarations: commentDeclarations.slice(0, 3).map(({ tier, line }) => ({
            tier,
            excerpt: doneTierConflictExcerpt(tier, line),
          })),
        },
        structured: {
          status: structuredMalformed ? "malformed" : "valid",
          tier: declaration.tier,
          excerpt: doneTierConflictExcerpt(declaration.tier, renderedLine),
        },
      },
      differingFields,
      remedy:
        "Send exactly one done-tier source: either the canonical declaration line in the comment with no doneTier " +
        "field, or the structured doneTier field with no canonical declaration line in the comment. A dual-source " +
        "close is accepted only when the comment holds exactly one declaration line and it equals the line the " +
        "structured field renders to. probeEvidence excludes the \"Closed at Tier 2 (live): \" prefix.",
    },
  };
}

/**
 * ADR-103 M3: the gate that produced a refusal, carried so the route can speak
 * in the voice of the mechanism that actually refused instead of substituting a
 * remedy derived from the caller's door. `delivery` is the catch-all for the
 * head/delivery checks (open PR, branch-ahead, absent branch, foreign branch).
 */
export type DoneTransitionMechanism = "A" | "C" | "D" | "delivery";

type LandingHeadProof =
  | { head: string; source: "remote" | "worktree" }
  // SUP-25193: a board-attached merged-PR proof. `head` is the PR merge commit;
  // no execution-workspace branch is involved, so it is re-verified at the close
  // boundary against GitHub instead of re-measuring a branch head.
  | {
    head: string;
    source: typeof BOARD_LANDING_PROOF_SOURCE;
    proofActivityId: string;
    /**
     * The verified merged PR head. A pending final review approval closing on
     * this proof is stamped with it, and the close boundary re-checks it.
     */
    prHeadSha: string;
    pullRequestNumber: number;
    repoUrl: string;
    baseRef: string;
  };

export interface DoneTransitionGuardResult {
  allowed: boolean;
  /** Positive repository evidence, never a waiver or an unmeasured fail-open. */
  landingVerified?: boolean;
  /** Repository binding actually used by the positive landing probe. */
  landingContext?: IssueRepoContext;
  /** Immutable head used by the positive proof, rechecked at the close write. */
  landingProof?: LandingHeadProof;
  reason: string;
  aheadBy: number | null;
  branch: string | null;
  defaultRef: string | null;
  owner: string | null;
  repo: string | null;
  /** True when the refusal is a review-ladder refusal (mechanism C): a no-deliverable-head override does not clear it. */
  ladderUnsatisfied?: boolean;
  /**
   * ADR-103 M3: the mechanism that refused. Undefined on an allowed transition.
   * Supersedes `ladderUnsatisfied` as the sole axis (which is retained for
   * back-compat and still set by mechanism C).
   */
  mechanism?: DoneTransitionMechanism;
  /**
   * ADR-103 M3: the mechanism-specific remedy. Set on every refusal; the route
   * emits it verbatim for mechanisms A/C/D and only falls back to a door-derived
   * string for `delivery`.
   */
  remedy?: string;
  /**
   * Board ruling 2026-10-02 (F1): mechanism D's `reason` WITHOUT its trailing
   * remedy sentence. The route keeps it byte-identical as the message prefix
   * and, for every agent seat (the assignee included), appends the caller's
   * seat and a pointer to control-plane-403.md §7. A board caller keeps the
   * base text. `reason` itself is unchanged.
   */
  diagnosis?: string;
  /** ADR-103 M3.5: the laddered children counted by mechanism A/D, printed beside the excluded set. */
  ladderedChildIdentifiers?: string[];
  /** ADR-103 M3.5: the carve-out-excluded children, printed so an exclusion is never silent. */
  excludedChildIdentifiers?: string[];
  missingStageLabels?: string[];
  outOfOrderStageLabels?: string[];
  outOfOrderMatches?: Array<{
    label: string;
    stageIndex: number;
    stageId: string | null;
    reseated: boolean;
  }>;
  ladderedChildCount?: number;
  skipped: boolean;
  skipReason: string | null;
  /** Measured non-ancestor landed-at-tip citations on the branch-absent refusal. */
  citedShas?: string[];
}

/**
 * Durable audit-row debt: the system-owned marker survives loss of its actor's
 * reclassification event. Only legacy events without a disposition use the close cutoff.
 */
export function unpaidLandingDebt() {
  return and(
    inArray(activityLog.action, ["issue.delivery_requirement_reclassified", "issue.repository_landing_debt"]),
    sql`${activityLog.details}->>'landingCheckOwed' = 'true'`,
    sql`${activityLog.details}->>'landingDebtDisposition' IS DISTINCT FROM 'discharged'`,
    sql`(${activityLog.details}->>'landingDebtDisposition' IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM activity_log AS done_close
      WHERE done_close.company_id = ${activityLog.companyId}
        AND done_close.entity_type = 'issue'
        AND done_close.entity_id = ${activityLog.entityId}
        AND done_close.action = 'issue.updated'
        AND done_close.details->>'status' = 'done'
        AND done_close.details->'_previous'->>'status' <> 'done'
        AND done_close.created_at > ${activityLog.createdAt}
    ))`,
  );
}

export type LandingDebtCloseRow = Pick<typeof issues.$inferSelect,
  "executionWorkspaceId" | "projectWorkspaceId" | "projectId" | "statusVersion"> & { deliveryRequirement: string };

/** Bound close-boundary I/O. A timeout rejects, and the caller treats that as unverified. */
function withLandingDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("landing proof re-verification timed out")), GITHUB_BASE_COMPARE_TIMEOUT_MS);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/** Prepare outside the close transaction; finalize only while holding the issue row lock. */
export async function prepareLandingDebtClose(
  db: Db,
  issue: Parameters<typeof evaluateDoneTransitionGuard>[1],
  createDoor = false,
) {
  const debtWhere = and(
    eq(activityLog.companyId, issue.companyId), eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, issue.id), unpaidLandingDebt(),
  );
  const debt = createDoor ? [] : await db.select({ id: activityLog.id }).from(activityLog).where(debtWhere);
  return {
    owed: debt.length > 0,
    async finalize(
      tx: Db,
      locked: LandingDebtCloseRow,
      result: DoneTransitionGuardResult,
      closeStatusVersion = locked.statusVersion,
    ) {
      const outstanding = await tx.select({ id: activityLog.id }).from(activityLog).where(debtWhere);
      if (locked.deliveryRequirement !== issue.deliveryRequirement || (outstanding.length > 0 && (
        !result.landingVerified ||
        outstanding.some((row) => !debt.some((checked) => checked.id === row.id)) ||
        locked.executionWorkspaceId !== issue.executionWorkspaceId ||
        locked.projectWorkspaceId !== issue.projectWorkspaceId ||
        locked.projectId !== issue.projectId
      ))) throw conflict("Landing obligation changed or remains unverified; retry the close.", {
        code: "done_transition_missing_delivery", issueId: issue.id,
      });
      if (outstanding.length === 0) return;
      const proof = result.landingProof;
      if (proof?.source === BOARD_LANDING_PROOF_SOURCE) {
        // SUP-25193: re-verify the board-attached merged-PR proof at this close
        // boundary, on the locked repo binding. The attach call alone never
        // discharges debt; only this accepted close does.
        if (closeStatusVersion === undefined) {
          throw conflict("Landing proof could not be bound to this close; retry the close.", {
            code: "done_transition_missing_delivery", issueId: issue.id,
          });
        }
        let verifiedHead: string | null = null;
        let verifiedPrHead: string | null = null;
        try {
          const attached = await withLandingDeadline(loadAttachedBoardLandingProof(tx, issue));
          if (attached?.activityId === proof.proofActivityId) {
            const verified = await withLandingDeadline(verifyBoardLandingProof(tx, {
              id: issue.id, companyId: issue.companyId, projectId: locked.projectId,
              projectWorkspaceId: locked.projectWorkspaceId, executionWorkspaceId: locked.executionWorkspaceId,
            }, attached.evidence));
            if (verified.ok && verified.proof.repoUrl === proof.repoUrl && verified.proof.baseRef === proof.baseRef) {
              verifiedHead = verified.proof.mergeCommitSha;
              verifiedPrHead = verified.proof.headSha;
            }
          }
        } catch { verifiedHead = null; /* Failed and timed-out rechecks cannot discharge debt. */ }
        if (verifiedHead !== proof.head || verifiedPrHead !== proof.prHeadSha) throw conflict("Board landing proof changed or could not be re-verified; retry the close.", {
          code: "done_transition_missing_delivery", issueId: issue.id,
        });
        await tx.update(activityLog).set({
          details: sql`${activityLog.details} || jsonb_build_object(
            'landingDebtDisposition', 'discharged', 'dischargedAt', now(),
            'closeStatusVersion', ${closeStatusVersion}::int,
            'landingProof', jsonb_build_object('head', ${proof.head}::text, 'source', ${proof.source}::text,
              'repoUrl', ${proof.repoUrl}::text, 'baseRef', ${proof.baseRef}::text,
              'pullRequestNumber', ${proof.pullRequestNumber}::int, 'proofActivityId', ${proof.proofActivityId}::text))`,
        }).where(debtWhere);
        return;
      }
      // Positive probes require an execution branch. Lock that binding through
      // commit so an in-place repo/base/branch update cannot invalidate the proof.
      const [workspace] = locked.executionWorkspaceId ? await tx.select().from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.id, locked.executionWorkspaceId), eq(executionWorkspaces.companyId, issue.companyId)))
        .for("share") : [];
      const binding = result.landingContext;
      if (!workspace || !binding || !proof || closeStatusVersion === undefined ||
        workspace.repoUrl !== binding.repoUrl || workspace.baseRef !== binding.defaultRef ||
        workspace.branchName !== binding.branch ||
        (proof.source === "worktree" && (workspace.providerRef ?? workspace.cwd) !== binding.worktreePath)) {
        throw conflict("Repository binding changed; retry the landing check.", {
          code: "done_transition_missing_delivery", issueId: issue.id,
        });
      }
      // A database lock cannot freeze Git. Re-measure the same head source at
      // this close boundary; bound the I/O while holding the issue/workspace locks.
      let currentHead: string | null = null;
      try {
        if (proof.source === "worktree" && binding.worktreePath && binding.branch) {
          currentHead = await localDeliveryHead(binding.worktreePath, binding.branch);
        } else if (proof.source === "remote" && binding.branch) {
          const parsed = parseRepoUrl(binding.repoUrl);
          const signal = AbortSignal.timeout(GITHUB_BASE_COMPARE_TIMEOUT_MS);
          const { token } = await resolveGitHubToken(tx, issue.companyId, signal);
          if (parsed && token) currentHead = await resolveGitHubRefHeadSha(
            parsed.hostname, parsed.owner, parsed.repo, binding.branch, token, signal,
          );
          signal.throwIfAborted();
        }
      } catch { currentHead = null; /* Missing, failed, and timed-out rechecks cannot discharge debt. */ }
      if (currentHead !== proof.head) throw conflict("Delivery head changed or could not be verified; retry the landing check.", {
        code: "done_transition_missing_delivery", issueId: issue.id,
      });
      await tx.update(activityLog).set({
        details: sql`${activityLog.details} || jsonb_build_object(
          'landingDebtDisposition', 'discharged', 'dischargedAt', now(),
          'closeStatusVersion', ${closeStatusVersion}::int,
          'landingProof', jsonb_build_object('head', ${proof.head}::text, 'source', ${proof.source}::text,
            'repoUrl', ${binding.repoUrl}::text, 'baseRef', ${binding.defaultRef}::text, 'branch', ${binding.branch}::text))`,
      }).where(debtWhere);
    },
  };
}

/**
 * ADR-103 M3.6: the laddered-child census the guard already computed during an
 * evaluation, surfaced to the wrapper so a below-threshold carve-out can be
 * audited on a successful close without a second query.
 */
interface DoneTransitionCensus {
  count: number;
  identifiers: string[];
  excludedChildIdentifiers: string[];
}

export interface DoneTransitionOverride {
  disposition: string;
  reason?: string;
}

interface DoneTier2CloseAuditDetails {
  probeEvidence: string;
  probeCommand: string;
  probeTarget: string | null;
  observed: string | null;
  observedRangeEnd: string | null;
  tierForm: "live" | "record-only";
  /**
   * Server-written from the parsed verdict. A historical row with no value is a
   * pass. A fail close is never a pass, so a census that counts this action
   * must exclude probeOutcome "fail".
   */
  probeOutcome?: "pass" | "fail";
  /** Server-written counter that proved a fail. Absent on a pass. */
  failureMarker?: string;
  failureCounter?: string;
  probeHead: string | null;
  mergeCommit: string | null;
  /**
   * SUP-23490: the run that performed the close, as the closing door carried it
   * (null on doors without a run — human closes and the system backstop). With
   * `closingRunStartedAt` and `observed` in the same record, a restated
   * observation (an `observed` instant predating the closing run) is detectable
   * after the fact from the audit row alone.
   */
  closingRunId?: string | null;
  /** SUP-23490: the closing run's resolved start (`startedAt ?? createdAt`), when resolvable. */
  closingRunStartedAt?: string | null;
  /** SUP-24402: set when the close was accepted as a zero-delta repository_delivery close. */
  zeroDelta?: ZeroDeltaCloseMeasurement;
}

export interface DoneTierDeclarationResult {
  allowed: boolean;
  reason: string;
  tier: "tier0" | "tier1" | "tier2" | null;
  skipped: boolean;
  skipReason: string | null;
  refusalKind?: "unowned_landing";
  tier2Audit?: DoneTier2CloseAuditDetails;
  landing?: "noRepositoryLanding" | "landingDelegated";
  // SUP-22570: set when the accepted declaration is the record_only
  // no-repository form, with what it measured. The accepting door measures
  // again just before its status write (measureNoRepositoryLandingForClose)
  // and re-checks that inside the write (verifyNoRepositoryLandingAtTransition).
  noRepositoryMeasurement?: NoRepositoryLandingMeasurement;
  // SUP-24402: set when the accepted declaration is a zero-delta
  // repository_delivery close, with what it measured. The accepting door
  // re-checks that inside its status write (verifyZeroDeltaCloseAtTransition).
  zeroDeltaMeasurement?: ZeroDeltaCloseMeasurement;
  // A remedy specific to this refusal. A door that builds its own generic remedy
  // for a refused declaration uses this one instead when it is set.
  remedy?: string;
  // Set when the refusal carries its own route error code. A door that maps every
  // refused declaration to done_transition_missing_tier_declaration uses this one
  // instead when it is set.
  code?: typeof DONE_TRANSITION_TIER_CONFLICT_CODE
    | "done_transition_record_only_probe_contradiction"
    | "done_transition_record_only_probe_missing_counter";
}

interface DoneTierDeclarationOptions {
  allowTier0DecisionOnly?: boolean;
  // Only the PATCH door rechecks a zero-delta measurement inside its status write.
  zeroDeltaRecheckedAtWrite?: boolean;
  // SUP-23347: a record_only card's participant review decision carried the close
  // and the delivery guard skipped for record_only_delivery_skipped. A close
  // comment with no tier declaration text at all is then an audited skip
  // (record_only_review_decision); a malformed or refused tier line still refuses.
  recordOnlyReviewDecision?: boolean;
  // Shadow-only. A record-only review decision with no comment and no run is
  // still a live missing-declaration refusal. Only the shadow observer sets this.
  shadowNoCommentReviewDecision?: boolean;
}

function appendSkipReason(current: string | null, piece: string): string {
  return current ? `${current}; ${piece}` : piece;
}

interface GitHubComparison {
  aheadBy: number | null;
  status: string | null;
}

async function githubCompare(
  hostname: string,
  owner: string,
  repo: string,
  defaultRef: string,
  branch: string,
  token: string,
  signal?: AbortSignal,
): Promise<GitHubComparison> {
  return withGitHubReadDeadline(async (readSignal) => {
    const apiBase = gitHubApiBase(hostname);
    // baseRef is a local git ref (e.g. "origin/main", "origin/fold/tea-patches-...").
    // The GitHub compare API takes the bare remote branch name and 404s on the
    // remote-tracking prefix (SUP-13691). Strip it for this call only — the local
    // git attribution probes below keep the full ref, where it is correct.
    const compareBase =
      defaultRef.startsWith("origin/") && defaultRef.length > "origin/".length
        ? defaultRef.slice("origin/".length)
        : defaultRef;
    const url = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(compareBase)}...${encodeURIComponent(branch)}`;
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "user-agent": "paperclip-done-transition-guard",
      "x-github-api-version": "2022-11-28",
      authorization: `Bearer ${token}`,
    };
    const response = await ghFetch(url, { headers, signal: readSignal });
    if (!response.ok) {
      if (response.status === 404) {
        throw new GitHubBranchNotFoundError(
          `GitHub compare API returned 404 for ${owner}/${repo}; branch ${branch} absent on remote`,
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new GitHubAuthError(response.status, `GitHub compare API returned ${response.status}`);
      }
      throw new GitHubHttpError(response.status, `GitHub compare API returned ${response.status}`);
    }
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    return {
      aheadBy: typeof body?.ahead_by === "number" ? body.ahead_by : null,
      status: typeof body?.status === "string" ? body.status : null,
    };
  }, signal);
}

async function githubCompareAheadBy(
  hostname: string,
  owner: string,
  repo: string,
  defaultRef: string,
  branch: string,
  token: string,
  signal?: AbortSignal,
): Promise<number | null> {
  return (await githubCompare(hostname, owner, repo, defaultRef, branch, token, signal)).aheadBy;
}

/**
 * Dedicated branch-existence probe for the compare API. The compare endpoint
 * 404s when either the base or the head ref is unresolvable on the remote
 * (SUP-13831), so a compare-404 is not positive evidence the head branch is
 * absent. This ref probe distinguishes the two: a 200 here proves the branch
 * exists and the compare 404 was about the base ref (or a transient API
 * state). 401/403 is classified as auth_failed with the status; every other
 * unmeasurable outcome (network failure, unexpected status) is "error" so
 * callers fail open.
 */
type BranchProbeOutcome =
  | { outcome: "present" }
  | { outcome: "absent" }
  | { outcome: "error" }
  | { outcome: "auth_failed"; status: number };

async function githubBranchExists(
  hostname: string,
  owner: string,
  repo: string,
  branch: string,
  token: string,
  signal?: AbortSignal,
): Promise<BranchProbeOutcome> {
  const apiBase = gitHubApiBase(hostname);
  const url = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo,
  )}/git/ref/heads/${encodeURIComponent(branch)}`;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "paperclip-done-transition-guard",
    "x-github-api-version": "2022-11-28",
    authorization: `Bearer ${token}`,
  };
  try {
    const response = await ghFetch(url, { headers, signal });
    if (response.status === 401 || response.status === 403) {
      return { outcome: "auth_failed", status: response.status };
    }
    if (response.status === 404) return { outcome: "absent" };
    if (response.ok) return { outcome: "present" };
    return { outcome: "error" };
  } catch {
    return { outcome: "error" };
  }
}

async function isNoCommitFoundResponse(response: Response): Promise<boolean> {
  if (response.status !== 422) return false;
  const body = await response.json().catch(() => null);
  const message = (body as Record<string, unknown> | null)?.message;
  return typeof message === "string" && /no commit found/i.test(message);
}

/**
 * SUP-21902: resolve a named git ref (a sha, or a branch) to the full commit
 * sha it points at in the remote repository. The Tier 2 origin predicate
 * resolves only the probe head named in the close declaration through this
 * probe, so it is comparable with the recorded delivery merge commit; the
 * default branch is never resolved. Outcome classes mirror `githubBranchExists`:
 * a 200 with a sha is positive resolution; 404, or a 422 "No commit found" (how
 * GitHub answers a SHA-shaped ref it cannot resolve), is positive NON-resolution
 * (the ref does not exist on the remote); 401/403 classifies as auth failure;
 * every other outcome (network failure, unexpected status, unparseable body)
 * throws so callers can distinguish "unresolvable" from "could not be verified".
 */
async function resolveGitHubRefHeadSha(
  hostname: string,
  owner: string,
  repo: string,
  ref: string,
  token: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const apiBase = gitHubApiBase(hostname);
  const url = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "paperclip-done-transition-guard",
    "x-github-api-version": "2022-11-28",
    authorization: `Bearer ${token}`,
  };
  const response = await ghFetch(url, { headers, signal });
  if (response.status === 404 || (await isNoCommitFoundResponse(response))) return null;
  if (response.status === 401 || response.status === 403) {
    throw new GitHubAuthError(response.status, `GitHub commits API returned ${response.status}`);
  }
  if (!response.ok) {
    throw new Error(`GitHub commits API returned ${response.status}`);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const sha = body?.sha;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error("GitHub commits API returned no commit sha");
  }
  return sha.toLowerCase();
}

// SUP-22880 / SUP-23163: the local-worktree probes below read an
// agent-writable workspace, so they run under the hardened runner
// (hardened-git-probe.ts `runLegacyWorktreeProbe`): a root-owned git, a
// from-scratch environment carrying only the server's safe.directory list, no
// transport or lazy fetch, a snapshot git dir for the status, and a timeout
// that kills the process group. Callers fail open on null (git ran and could
// not answer), except the foreign-branch block, which treats an unreadable
// status as dirty when its attribution or merged-PR probe is also unmeasured.
// Every caller fails closed on an unverified result (the probe could not run
// safely or to completion).

const ISSUE_IDENTIFIER_FORM = /^([A-Za-z][A-Za-z0-9]*)-([0-9]+)$/;

const BARE_ISSUE_NUMBER_MIN_DIGITS = 4;

/**
 * SUP-25717: card-id attribution normalizes the identifier form. For `SUP-25491`
 * the forms `SUP-25491`, `sup-25491`, `sup25491`, `sup_25491` and, when the
 * number has at least four digits, the bare `25491` name the card. No form may
 * be followed by a letter or digit (`SUP-254910`, `SUP-25491x`).
 *
 * Text (PR titles and bodies, commit messages) names the card only as free
 * text or through the card URL, never inside another token, URL query or
 * fragment:
 * - free text: the id starts a whitespace-separated token, optionally behind up
 *   to two opening marks (`(`, `[`, `"`, `'`, a backtick, `*`), or follows an
 *   opening bracket in a token holding no `?`, `#`, `&`, `=` or `/`, so
 *   `SUP-25491`, `(SUP-25491)`, `[SUP-25491]` and `fix(SUP-25491):` match while
 *   `TSP-SUP-25491`, `x#SUP-25491`, `x.SUP-25491`, `?return=SUP-25491` and
 *   `?return=(SUP-25491)` do not;
 * - a plain-text hash mention: the prefixed id right behind a `#` that itself
 *   starts a whitespace-separated token (`see #SUP-25491`);
 * - the card URL: `SUP-25491` as the whole final path segment of
 *   `.../SUP/issues/SUP-25491` in a token with no `?` or `#` before it, followed
 *   by the end, whitespace, `)`, `]`, `>`, `,` or a closing `.`.
 *
 * A branch name keeps its own boundaries: `-` separates slug words and `/` path
 * segments, so `fm/paperclip-sup25491-x` and `tsp/SUP-25491-x` name the card,
 * while the bare number still needs no letter, digit, `#`, `.`, `/`, `-` or `_`
 * before it (`fm/tsp-25491-x`, `fm/2026-25491-x`). An identifier outside the
 * PREFIX-NUMBER shape keeps the case-insensitive substring match.
 */
export function textReferencesIssueIdentifier(
  text: string,
  identifier: string,
  source: "text" | "branch" = "text",
): boolean {
  const form = ISSUE_IDENTIFIER_FORM.exec(identifier);
  if (!form) return text.toLowerCase().includes(identifier.toLowerCase());
  const [, prefix, number] = form as unknown as [string, string, string];
  const prefixed = `${prefix}[-_]?${number}`;
  const barePermitted = number.length >= BARE_ISSUE_NUMBER_MIN_DIGITS;
  if (source === "branch") {
    const bare = barePermitted ? `|(?<![a-z0-9#./_-])${number}` : "";
    return new RegExp(`(?:(?<![a-z0-9_])${prefixed}${bare})(?![a-z0-9])`, "i").test(text);
  }
  const freeText =
    String.raw`^(?:#${prefixed}|(?:[^?#&=/]*[(\[])?[(\["'` + "`" + String.raw`*]{0,2}` +
    `(?:${prefixed}${barePermitted ? `|${number}` : ""}))(?![a-z0-9])`;
  const cardUrl = String.raw`^[^?#]*/${prefix}/issues/${prefix}-${number}(?:$|[)\]>,]|\.$)`;
  const tokenPattern = new RegExp(`${freeText}|${cardUrl}`, "i");
  return text.split(/\s+/).some((token) => tokenPattern.test(token));
}

/** The text-mode `textReferencesIssueIdentifier` forms as `git rev-list` commit-message grep arguments. */
function issueIdentifierCommitGrepArgs(identifier: string): string[] {
  const form = ISSUE_IDENTIFIER_FORM.exec(identifier);
  if (!form) return ["--fixed-strings", "--grep", identifier];
  const [, prefix, number] = form as unknown as [string, string, string];
  const prefixed = `${prefix}[-_]?${number}`;
  const forms = number.length >= BARE_ISSUE_NUMBER_MIN_DIGITS ? `${prefixed}|${number}` : prefixed;
  const freeText = `(^|[[:space:]])(#(${prefixed})|([^[:space:]?#&=/]*[([])?[(["'\`*]{0,2}(${forms}))([^A-Za-z0-9]|$)`;
  const cardUrl = `(^|[[:space:]])[^[:space:]?#]*/${prefix}/issues/${prefix}-${number}([]),>[:space:]]|\\.([[:space:]]|$)|$)`;
  return ["--extended-regexp", "--regexp-ignore-case", "--grep", `${freeText}|${cardUrl}`];
}

/**
 * GitHub search terms covering the normalized identifier forms; the first is the
 * exact identifier. GitHub tokenizes every term, so callers must re-check each
 * hit's own title and body with `textReferencesIssueIdentifier`.
 */
function issueIdentifierSearchTerms(identifier: string): string[] {
  const form = ISSUE_IDENTIFIER_FORM.exec(identifier);
  const exact = `"${identifier}"`;
  if (!form) return [exact];
  const [, prefix, number] = form as unknown as [string, string, string];
  const terms = [exact, `${prefix}${number}`.toLowerCase()];
  if (number.length >= BARE_ISSUE_NUMBER_MIN_DIGITS) terms.push(number);
  return terms;
}

/**
 * Count commits ahead of the remote base ref that are attributable to the given
 * issue identifier (subject, body or trailer match in any normalized id form).
 * Returns null when git could not answer (missing worktree, git failure,
 * unresolvable base ref) so callers can fail open, and an unverified result, on
 * which callers fail closed, when the probe could not run safely or to completion.
 */
export async function countIssueAttributableCommits(
  worktreePath: string,
  defaultRef: string,
  identifier: string | null,
): Promise<LegacyProbeResult<{ aheadCount: number; attributableCount: number }>> {
  if (!identifier) return null;
  return runLegacyWorktreeProbe(async (options) => {
    const range = `${defaultRef}..HEAD`;
    const aheadRaw = await runHardenedGit(["-C", worktreePath, "rev-list", "--count", range], options);
    const attributableRaw = await runHardenedGit(
      ["-C", worktreePath, "rev-list", ...issueIdentifierCommitGrepArgs(identifier), "--count", range],
      options,
    );
    const aheadCount = Number.parseInt(aheadRaw.trim(), 10);
    const attributableCount = Number.parseInt(attributableRaw.trim(), 10);
    if (Number.isNaN(aheadCount) || Number.isNaN(attributableCount)) {
      throw new HardenedGitError("failed", "unparseable commit count");
    }
    return { aheadCount, attributableCount };
  });
}

/**
 * Whether the worktree at `worktreePath` carries uncommitted content
 * (modified, staged, or untracked non-ignored files). This is the owed-diff
 * discriminator for the foreign-branch block: a clean worktree with zero
 * attributable commits and no merged PR owes no observable repo content — the
 * no-repo-deliverable shape (design/spec cards whose acceptance is a recorded
 * decision, SUP-13873). Returns null when git could not answer (path missing,
 * git failure). Callers fail open on null, except when the foreign-branch
 * block's attribution or merged-PR probe is also unmeasured: there null counts
 * as dirty and the close is refused. Returns an unverified result, on which
 * callers fail closed, when the probe could not run safely or to completion.
 */
export async function worktreeHasUncommittedContent(worktreePath: string): Promise<LegacyProbeResult<boolean>> {
  return runLegacyWorktreeProbe((options) => legacyWorktreeIsDirty(worktreePath, options));
}

/**
 * The repository_delivery refusal for a legacy worktree probe that could not
 * run safely or to completion (SUP-23163): the close is refused, never allowed
 * on a signal the probe could not verify.
 */
function legacyProbeUnverifiedRefusal(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null },
  probe: "attribution" | "worktree status",
  unverified: LegacyProbeUnverified,
  at: { aheadBy: number | null; branch: string; defaultRef: string; owner: string; repo: string; skipReason: string | null },
): DoneTransitionGuardResult {
  const token = `legacy_worktree_probe_unverified:${probe === "attribution" ? "attribution" : "status"}`;
  void writeAuditLog(db, issue, "issue.done_transition_guard_skipped", {
    reason: token,
    skipReason: appendSkipReason(at.skipReason, token),
    probeReason: unverified.reason,
    branch: at.branch,
    defaultRef: at.defaultRef,
    owner: at.owner,
    repo: at.repo,
    aheadBy: at.aheadBy,
  });
  return {
    allowed: false,
    reason:
      `The ${probe} probe of the issue's worktree for branch ${at.branch} could not be verified ` +
      `(${unverified.reason}), so the transition is refused rather than allowed on an unverified signal. ` +
      "Resolve the cause named above, or set doneTransitionOverride to a sanctioned " +
      "no-deliverable-head disposition.",
    aheadBy: at.aheadBy,
    branch: at.branch,
    defaultRef: at.defaultRef,
    owner: at.owner,
    repo: at.repo,
    mechanism: "delivery",
    skipped: false,
    skipReason: appendSkipReason(at.skipReason, token),
  };
}

/**
 * SUP-25791: the merged-PR route's refusal when the card's PR links could not be
 * read. A merged PR naming the card from a branch that does not name it counts
 * only through those links, so the close is refused rather than allowed without
 * the card's own branch.
 */
function cardLinksUnreadableRefusal(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null },
  identifier: string,
  at: { aheadBy: number | null; branch: string; defaultRef: string; owner: string; repo: string; skipReason: string | null },
): DoneTransitionGuardResult {
  const token = "merged_pr_probe_failed:card_links";
  void writeAuditLog(db, issue, "issue.done_transition_guard_skipped", {
    reason: token,
    skipReason: appendSkipReason(at.skipReason, token),
    branch: at.branch,
    defaultRef: at.defaultRef,
    owner: at.owner,
    repo: at.repo,
    aheadBy: at.aheadBy,
  });
  return {
    ...at,
    allowed: false,
    reason:
      `A merged PR references ${identifier} from a branch that does not name it, and the card's PR links could not be read, ` +
      `so the merged-PR probe for ${identifier} could not be measured. The transition is refused rather than allowed on an unmeasured signal. ` +
      "Retry the close once the card's links can be read.",
    mechanism: "delivery",
    skipped: false,
    skipReason: appendSkipReason(at.skipReason, token),
  };
}

/** How a merged PR naming the card is attributed to it (SUP-25777). */
type MergedPrAttribution = {
  pullRequestNumber: number;
  via: "own_branch" | "linked";
};

/**
 * The merged-PR probe result. `cardLinksUnreadable` marks a probe left
 * unmeasured because the card's PR links could not be read (SUP-25791): a
 * merged PR from a branch that does not name the card then cannot be
 * attributed either way, and the merged-PR route refuses rather than failing
 * open as it does for a GitHub probe that could not answer.
 */
type AttributedMergedPrProbe =
  | { count: 0 | 1; pr: MergedPrAttribution | null; cardLinksUnreadable?: undefined }
  | { count: null; pr: null; cardLinksUnreadable: true };

function mergedPrAttributionNote(
  repository: { owner: string; repo: string },
  identifier: string,
  pr: MergedPrAttribution,
): { text: string; token: string } {
  const name = `${repository.owner}/${repository.repo}#${pr.pullRequestNumber}`;
  return {
    text: pr.via === "own_branch" ? `PR ${name} is from a branch naming ${identifier}` : `PR ${name} is linked to ${identifier}`,
    token: `merged_pr_attribution:${pr.via}:${name}`,
  };
}

/**
 * The first merged PR in the repo that references the issue identifier in any
 * normalized id form (SUP-25717), merged into the repository's live default
 * branch, and is attributable to the card (SUP-25777): its head branch names the
 * card (the branch-name matcher) or it is explicitly linked to the card (see
 * `cardLinkedPullRequestReader`). It stops at the first such PR, so a card
 * named in many PRs costs one detail fetch, not one per PR. Count 0 means none.
 *
 * This is the carrier-delivery discriminator: work is routinely landed on a shared
 * carrier branch (or a differently-named head) while the issue's own execution
 * branch is never pushed, so the compare call 404s even though the deliverable is
 * merged and live. A merged, attributable PR naming the identifier is positive
 * evidence the work landed, and must not be blocked. A PR that only names the
 * card in its title or body, from a head branch that does not name it and with
 * no link to the card, is somebody else's delivery and never counts. A PR merged
 * only into another branch (a release or stacked branch, or a stored base that is
 * no longer the default branch) did not land and never counts.
 *
 * Returns null when the probe could not be measured (non-OK response, malformed
 * body, transport failure, or a hit whose live default branch cannot be read) so
 * no PR is counted on an unmeasured signal; callers decide how to fail. A hit
 * whose card links cannot be read is skipped, and the `cardLinksUnreadable`
 * result is returned only when no other hit is attributed to the card.
 */
async function githubAttributedMergedPrForIdentifier(
  hostname: string,
  owner: string,
  repo: string,
  identifier: string,
  token: string,
  expectedHead: string | null | undefined,
  liveDefaultBranch: () => Promise<string | null>,
  cardLinkedPrs: (forgeHost: string) => Promise<Set<string> | null>,
): Promise<AttributedMergedPrProbe | null> {
  if (expectedHead !== undefined && !expectedHead) return null;
  const apiBase = gitHubApiBase(hostname);
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "paperclip-done-transition-guard",
    "x-github-api-version": "2022-11-28",
    authorization: `Bearer ${token}`,
  };
  const signal = AbortSignal.timeout(GITHUB_BASE_COMPARE_TIMEOUT_MS);
  const checkedPrNumbers = new Set<number>();
  let cardLinksUnreadable = false;
  try {
    for (const term of issueIdentifierSearchTerms(identifier)) {
      const query = `repo:${owner}/${repo} is:pr is:merged in:title,body ${term}`;
      const url = `${apiBase}/search/issues?q=${encodeURIComponent(query)}&per_page=100`;
      const response = await ghFetch(url, { headers, signal });
      if (!response.ok) return null;
      const body = await response.json().catch(() => null);
      signal.throwIfAborted();
      if (!Array.isArray(body?.items)) return null;
      // A search hit counts only when its own title or body names the card
      // between identifier boundaries, whichever term found it.
      const items: Array<Record<string, unknown> | null> = body.items.filter((item: Record<string, unknown> | null) =>
        textReferencesIssueIdentifier(`${item?.title ?? ""}\n${item?.body ?? ""}`, identifier));
      for (const item of items) {
        if (!Number.isSafeInteger(item?.number) || checkedPrNumbers.has(item!.number as number)) continue;
        checkedPrNumbers.add(item!.number as number);
        const response = await ghFetch(`${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${item!.number}`, { headers, signal });
        if (!response.ok) return null;
        const pr = await response.json();
        signal.throwIfAborted();
        const defaultBranch = await liveDefaultBranch();
        if (!defaultBranch) return null;
        if (!pr?.merged || pr.base?.ref !== defaultBranch) continue;
        const prNumber = item!.number as number;
        let via: MergedPrAttribution["via"] = "own_branch";
        if (typeof pr.head?.ref !== "string" || !textReferencesIssueIdentifier(pr.head.ref, identifier, "branch")) {
          const links = await cardLinkedPrs(hostname);
          if (links === null) {
            cardLinksUnreadable = true;
            continue;
          }
          if (!links.has(pullRequestKey(owner, repo, prNumber))) continue;
          via = "linked";
        }
        if (expectedHead === undefined) return { count: 1, pr: { pullRequestNumber: prNumber, via } };
        if (!pr.head?.sha) continue;
        // The carrier may have a different branch and may have been squash-merged.
        // Its pre-merge head must contain the checked delivery, not just its identifier.
        const ahead = await githubCompareAheadBy(hostname, owner, repo, pr.head.sha, expectedHead!, token, signal);
        signal.throwIfAborted();
        if (ahead === 0) return { count: 1, pr: { pullRequestNumber: prNumber, via } };
      }
    }
    return cardLinksUnreadable ? { count: null, pr: null, cardLinksUnreadable: true } : { count: 0, pr: null };
  } catch {
    return null;
  }
}

async function localDeliveryHead(worktreePath: string, branch: string): Promise<string | null> {
  const head = (await runHardenedGit(["-C", worktreePath, "show-ref", "--verify", "--hash", `refs/heads/${branch}`], {
    cwd: "/", timeoutMs: GITHUB_BASE_COMPARE_TIMEOUT_MS,
  })).trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(head) ? head : null;
}

async function carrierDeliveryHead(ctx: IssueRepoContext, parsed: CitedCommitRepository, token: string): Promise<LandingHeadProof | null> {
  if (ctx.worktreePath && ctx.branch) {
    try {
      const head = await localDeliveryHead(ctx.worktreePath, ctx.branch);
      if (head) return { head, source: "worktree" };
    } catch { /* The remote branch can still provide the delivery head. */ }
  }
  try {
    // Await here so rejected lookups, including non-Error throws, stay unverified.
    const head = ctx.branch ? await resolveGitHubRefHeadSha(parsed.hostname, parsed.owner, parsed.repo, ctx.branch, token) : null;
    return head ? { head, source: "remote" } : null;
  } catch {
    return null;
  }
}

/**
 * The merge queue squash-merges, so a delivered PR's branch always stays ahead of
 * the base by its original commits. When one of the card's linked PRs is verified
 * MERGED live (same repo, merge commit on the card's base, PR head equal to the
 * branch head, PR is the card's own delivery) those commits are delivered via the
 * squash. Returns the verified PR number, or null when none verifies, including
 * when GitHub is unreachable: callers then keep their refusal.
 */
async function verifyLinkedMergedPrDelivery(
  db: Db,
  issue: { id: string; companyId: string; projectId: string | null; projectWorkspaceId: string | null; executionWorkspaceId: string | null },
  linkedPrs: LinkedPullRequest[],
  resolveHead: () => Promise<LandingHeadProof | null>,
): Promise<{ pullRequestNumber: number; head: LandingHeadProof } | null> {
  const candidates = linkedPrs.filter((pr) => pr.cachedState !== "open" && !pr.draft);
  if (candidates.length === 0) return null;
  const head = await resolveHead();
  if (!head) return null;
  for (const pr of candidates) {
    try {
      const verified = await verifyBoardLandingProof(db, issue, {
        owner: pr.owner,
        repo: pr.repo,
        pullRequestNumber: pr.number,
        headSha: head.head,
      });
      if (verified.ok) return { pullRequestNumber: verified.proof.pullRequestNumber, head };
    } catch { /* An unmeasured proof is not a proof. */ }
  }
  return null;
}

/**
 * Result of probing a branch for a merged pull request. The boolean is the
 * guard's original decision; the number/repository are the merged PR's identity
 * so a caller (the WS-ARCHIVE T4 branch-to-merged-PR reconciler) can record a
 * delivery work product without re-querying GitHub. `mergedPrNumber` is null
 * when the flag is false, or when a merged PR is present but its `number` was
 * absent from the API payload.
 */
export interface BranchMergedPrProbe {
  hasMergedPr: boolean;
  mergedPrNumber: number | null;
  mergedPrRepository: string | null;
}

/**
 * Probes a branch for a merged pull request on GitHub and, when one is found,
 * yields its number and owning `owner/repo`. Strictly keys on the branch
 * (`head=${owner}:${branch}`), never on an issue identifier. With `defaultRef`
 * only a PR merged into that branch counts; with `expectedHead` only a PR whose
 * head is that sha counts. Throws on auth (401/403) and any other non-2xx so
 * callers can fail open (auth) or retry.
 */
export async function githubBranchHasMergedPr(
  hostname: string,
  owner: string,
  repo: string,
  branch: string,
  token: string,
  expectedHead?: string,
  defaultRef?: string,
): Promise<BranchMergedPrProbe> {
  const apiBase = gitHubApiBase(hostname);
  const url = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=closed&per_page=100`;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "paperclip-done-transition-guard",
    "x-github-api-version": "2022-11-28",
    authorization: `Bearer ${token}`,
  };
  const response = await ghFetch(url, { headers });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new GitHubAuthError(response.status, `GitHub pulls API returned ${response.status}`);
    }
    throw new Error(`GitHub pulls API returned ${response.status}`);
  }
  const body = await response.json().catch(() => null);
  const pulls = Array.isArray(body) ? body : [];
  let hasMergedPr = false;
  let mergedPrNumber: number | null = null;
  for (const pr of pulls) {
    const record = pr as Record<string, unknown>;
    const merged = record.merged === true || typeof record.merged_at === "string";
    if (!merged) continue;
    if (defaultRef !== undefined && (record.base as { ref?: string } | null)?.ref !== defaultRef.replace(/^origin\//, "")) continue;
    if (expectedHead !== undefined && (record.head as { sha?: string } | null)?.sha !== expectedHead) continue;
    hasMergedPr = true;
    if (mergedPrNumber === null && typeof record.number === "number") {
      mergedPrNumber = record.number;
    }
  }
  return { hasMergedPr, mergedPrNumber, mergedPrRepository: `${owner}/${repo}` };
}

type DoneTransitionAuditProvenance = {
  actorId: string;
  closeRowAudits?: Array<Parameters<typeof logActivity>[1]>;
};

async function writeAuditLog(
  db: Db,
  issue: {
    id: string;
    companyId: string;
    identifier: string | null;
    doneTransitionAuditProvenance?: DoneTransitionAuditProvenance;
  },
  action: string,
  details: Record<string, unknown>,
  postCommitPublications?: ActivityPublication[],
) {
  const isLadderRefusal = action === "issue.done_transition_ladder_refused";
  try {
    const audit: Parameters<typeof logActivity>[1] = {
      companyId: issue.companyId,
      actorType: "system",
      actorId: isLadderRefusal
        ? "done-transition-guard"
        : issue.doneTransitionAuditProvenance?.actorId ?? "done-transition-guard",
      agentId: null,
      runId: null,
      agentApiKeyId: null,
      action,
      entityType: "issue",
      entityId: issue.id,
      details: {
        identifier: issue.identifier ?? null,
        ...details,
      },
    };
    // Recovery evidence belongs to the successful backstop close, just like
    // the tier audit. Writing it before settling makes every attempt look
    // freshly active and prevents a decision-only approval from ever closing.
    if (
      action === "issue.done_transition_ladder_recovered_from_decisions"
      && issue.doneTransitionAuditProvenance?.closeRowAudits
    ) {
      issue.doneTransitionAuditProvenance.closeRowAudits.push(audit);
      return;
    }
    if (postCommitPublications) await logActivity(db, audit, postCommitPublications);
    else await logActivity(db, audit);
  } catch (err) {
    logger.warn({ err, issueId: issue.id, action }, "failed to write done-transition audit log");
  }
}

/**
 * SUP-24136: a mechanism C refusal is deterministic — the same unsatisfied
 * stage refuses the same way until a decision lands — yet the 15 s
 * stranded-summary sweep (execution-control-reconciliation.ts) re-evaluates
 * the guard on every tick for a Summarizer-assigned card. SUP-24118 got 54
 * identical rows in 13 minutes, SUP-24121 47, SUP-23420 several hundred.
 * Bound the audit trail per (company, issue, reason): while fewer than
 * LADDER_REFUSAL_REPEAT_LIMIT identical refusal rows exist inside the window,
 * the refusal is recorded unchanged; the next one records a single
 * `issue.done_transition_ladder_refusal_repeated` escalation row; further
 * identical refusals inside the window record nothing.
 *
 * One clock only: the window test compares `activity_log.created_at` (stamped
 * by the database default `now()`) with the database `now()` in the same SQL
 * statement. The application clock is never read, so app/database skew cannot
 * widen or shrink the window.
 *
 * Only the audit row is bounded. The caller computes the refusal verdict
 * before this runs and returns it unchanged; nothing on the close path reads
 * these rows. The count, the decision and the insert run in ONE transaction
 * that first takes a transaction-scoped advisory lock on the cap signature, so
 * concurrent refusals for the same signature (the reaper tick plus a route
 * evaluation, or overlapping ticks) are serialized and the next one sees the
 * previous one's committed row: the bound is exact, not approximate. The
 * transaction also carries a server-side statement timeout
 * (REPEAT_CAP_STATEMENT_TIMEOUT_MS) covering the lock wait, the count and the
 * insert, so a stalled activity_log read cannot hold the refusal verdict or the
 * reaper tick. A failed or timed-out cap transaction records the refusal row,
 * as before the cap, never below the pre-cap behaviour.
 */
export const LADDER_REFUSAL_REPEAT_LIMIT = 3;
export const LADDER_REFUSAL_REPEAT_WINDOW_SECONDS = 60 * 60;
/** Server-side statement timeout of the cap's lock + count + insert transaction. */
export const REPEAT_CAP_STATEMENT_TIMEOUT_MS = 2_000;
const LADDER_REFUSED_ACTION = "issue.done_transition_ladder_refused";
const LADDER_REFUSAL_REPEATED_ACTION = "issue.done_transition_ladder_refusal_repeated";

/**
 * SUP-24298: a done write refused with 422 `done_transition_missing_tier_declaration`
 * leaves its own refusal-class row, countable like `LADDER_REFUSED_ACTION`. The row
 * is written per refused write: the thread remedy comment is deduped per guard code
 * (`postTerminalStatusRefusalComment`), so a repeated refusal posts no second
 * comment and this row is the only per-write machine trace. Never throws, so the
 * HTTP result of the refusal is unchanged by a failed audit write.
 *
 * SUP-24429: a 409 `done_transition_record_only_flip_refused` (a close request that
 * also relabels a stored repository_delivery card record_only) writes the same
 * refusal-class row, naming the stored and requested requirements and recording
 * that the landing check was not skipped.
 */
export const DONE_TRANSITION_REFUSED_ACTION = "issue.done_transition_refused";

export async function writeDoneTransitionRefusedAuditLog(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null },
  details:
    | {
        code:
          | "done_transition_missing_tier_declaration"
          | typeof DONE_TRANSITION_TIER_CONFLICT_CODE
          | "done_transition_record_only_probe_contradiction"
          | "done_transition_record_only_probe_missing_counter";
        httpStatus: 422;
        reason: string;
        decisionCarried: boolean;
        runId: string | null;
        stage?: string;
      }
    | {
        // SUP-25336: a dual-source done-tier conflict, refused before any
        // rendering or write. Only the sanitized conflict summary is stored.
        code: typeof DONE_TIER_DUAL_SOURCE_CONFLICT_CODE;
        httpStatus: 422;
        reason: string;
        runId: string | null;
        door: "patch" | "comment_auto_approval" | "recovery_action_resolution";
        conflicts: DoneTierDualSourceConflictReason[];
        differingFields: string[];
      }
    | {
        code: "done_transition_record_only_flip_refused";
        httpStatus: 409;
        reason: string;
        decisionCarried: boolean;
        runId: string | null;
        storedDeliveryRequirement: IssueDeliveryRequirement;
        requestedDeliveryRequirement: "record_only";
        landingCheckSkipped: false;
        // `request`: refused against the unlocked read; `locked_recheck`:
        // refused under the issue row lock in the write transaction.
        stage: "request" | "locked_recheck";
      },
): Promise<void> {
  await writeAuditLog(db, issue, DONE_TRANSITION_REFUSED_ACTION, {
    ...details,
    source: "done_transition_guard",
  });
}

/**
 * The shared repeat cap behind `writeLadderRefusalAuditLog` and
 * `writeGuardSkippedAuditLog`. `signatureKey` names the `activity_log.details`
 * field whose value identifies a repeat; the cap counts `action` rows and
 * `repeatedAction` escalation rows with that signature inside the window.
 */
async function writeRepeatCappedAuditLog(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null },
  cap: {
    action: string;
    repeatedAction: string;
    signatureKey: string;
    signature: string;
    details: Record<string, unknown>;
  },
): Promise<boolean> {
  const { action, repeatedAction, signatureKey, signature, details } = cap;
  const publications: ActivityPublication[] = [];
  const lockKey = `repeat-cap:${issue.companyId}:${issue.id}:${action}:${signature}`;
  let capped: boolean;
  try {
    capped = await db.transaction(async (tx) => {
      const scoped = tx as unknown as Db;
      // A caller already inside a transaction gets a savepoint here, and a
      // SET LOCAL made inside it outlives the savepoint: hand the caller's
      // own timeout back before returning.
      let previousTimeout: string | null = null;
      if (isTransactionHandle(db)) {
        const rows = await scoped.execute(sql`select current_setting('statement_timeout') as statement_timeout`);
        const first = Array.isArray(rows) ? (rows[0] as Record<string, unknown> | undefined) : undefined;
        previousTimeout = typeof first?.statement_timeout === "string" ? first.statement_timeout : null;
      }
      await scoped.execute(
        sql`select set_config('statement_timeout', ${String(REPEAT_CAP_STATEMENT_TIMEOUT_MS)}, true)`,
      );
      await scoped.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      let priorRefusals = 0;
      let priorEscalations = 0;
      const [counts] = await scoped
        .select({
          refused: sql<number>`count(*) filter (where ${activityLog.action} = ${action})`,
          escalated: sql<number>`count(*) filter (where ${activityLog.action} = ${repeatedAction})`,
        })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, issue.companyId),
            eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, issue.id),
            inArray(activityLog.action, [action, repeatedAction]),
            sql`${activityLog.details} ->> ${signatureKey}::text = ${signature}`,
            sql`${activityLog.createdAt} > now() - make_interval(secs => ${LADDER_REFUSAL_REPEAT_WINDOW_SECONDS})`,
          ),
        );
      const refused = Number(counts?.refused);
      const escalated = Number(counts?.escalated);
      if (Number.isFinite(refused)) priorRefusals = refused;
      if (Number.isFinite(escalated)) priorEscalations = escalated;
      let wasCapped = true;
      if (priorRefusals < LADDER_REFUSAL_REPEAT_LIMIT) {
        await writeAuditLog(scoped, issue, action, details, publications);
        wasCapped = false;
      } else if (priorEscalations === 0) {
        await writeAuditLog(scoped, issue, repeatedAction, {
          ...details,
          refusalCount: priorRefusals + 1,
          repeatLimit: LADDER_REFUSAL_REPEAT_LIMIT,
          windowSeconds: LADDER_REFUSAL_REPEAT_WINDOW_SECONDS,
        }, publications);
      }
      if (previousTimeout !== null) {
        await scoped.execute(sql`select set_config('statement_timeout', ${previousTimeout}, true)`);
      }
      return wasCapped;
    });
  } catch (err) {
    logger.warn({ err, issueId: issue.id, action }, "failed to count prior repeats; recording the row");
    await writeAuditLog(db, issue, action, details);
    return false;
  }
  for (const publication of publications) publishActivity(publication);
  return capped;
}

async function writeLadderRefusalAuditLog(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null },
  details: Record<string, unknown> & { reason: string },
): Promise<void> {
  const capped = await writeRepeatCappedAuditLog(db, issue, {
    action: LADDER_REFUSED_ACTION,
    repeatedAction: LADDER_REFUSAL_REPEATED_ACTION,
    signatureKey: "reason",
    signature: details.reason,
    details,
  });
  if (!capped || typeof details.ladderStateKey !== "string") return;
  // The audit cap limits INSERTs, not cache convergence. Keep original audit
  // evidence and its DB timestamp intact; refresh only the independent cursor
  // on the latest refusal, including when all rows predate keyed refusals.
  const latestRefusal = db
    .select({ id: activityLog.id })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, issue.companyId),
      eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, issue.id),
      eq(activityLog.action, LADDER_REFUSED_ACTION),
    ))
    .orderBy(sql`${activityLog.createdAt} desc`, sql`${activityLog.id} desc`)
    .limit(1);
  try {
    await db.update(activityLog).set({
      details: sql`jsonb_set(coalesce(${activityLog.details}, '{}'::jsonb),
        '{lastEvaluatedLadderStateKey}', to_jsonb(${details.ladderStateKey}::text))`,
    }).where(and(
      eq(activityLog.id, latestRefusal),
      sql`coalesce(${activityLog.details} ->> 'lastEvaluatedLadderStateKey',
        ${activityLog.details} ->> 'ladderStateKey') is distinct from ${details.ladderStateKey}`,
    ));
  } catch (err) {
    // Cache availability cannot replace the already-computed refusal with a
    // database error. A later evaluation can refresh the cursor after recovery.
    logger.warn({ err, issueId: issue.id }, "failed to refresh ladder-refusal cursor; retaining computed refusal");
  }
}

/**
 * SUP-24557 (SUP-24216): the same cap for `issue.done_transition_guard_skipped`
 * rows whose class is `branch_absent_on_remote`. The sweeps that re-run the
 * guard every tick (stranded-summary reaper, merged-operator-merge-cards) wrote
 * one such row per tick for a card whose branch stays absent from the remote.
 * The signature is (issue, skip action, class, BRANCH): the branch is parsed
 * out of the skipReason (`branch_absent_on_remote:<branch>[; <pr skip reason>]`,
 * where the optional `; ` tail varies per tick and is excluded) or taken from
 * the refusal row's `branch`, and is stored in `details.repeatSignature`. A
 * second absent branch is its own signature and starts its own count. The
 * refusal row (`reason: branch_absent_on_remote`, `allowed: false`) and the
 * fail-open row (`skipReason: branch_absent_on_remote:<branch>`) keep separate
 * signatures. The escalation row needs its own action name because
 * `issue.done_transition_ladder_refusal_repeated` is ladder-specific.
 *
 * Every other skip row is written unchanged, in the same synchronous step.
 */
export const GUARD_SKIP_REPEATED_ACTION = "issue.done_transition_guard_skip_repeated";
const GUARD_SKIPPED_ACTION = "issue.done_transition_guard_skipped";
const BRANCH_ABSENT_SKIP_CLASS = "branch_absent_on_remote";

function branchAbsentSkipSignature(details: Record<string, unknown>): string | null {
  const skipReason = details.skipReason;
  const prefix = `${BRANCH_ABSENT_SKIP_CLASS}:`;
  if (typeof skipReason === "string" && skipReason.startsWith(prefix)) {
    const branch = skipReason.slice(prefix.length).split("; ")[0];
    return branch ? `${prefix}${branch}` : null;
  }
  if (details.reason === BRANCH_ABSENT_SKIP_CLASS && typeof details.branch === "string" && details.branch) {
    return `refused:${prefix}${details.branch}`;
  }
  return null;
}

export async function writeGuardSkippedAuditLog(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null },
  details: Record<string, unknown>,
): Promise<void> {
  const signature = branchAbsentSkipSignature(details);
  if (signature === null) {
    await writeAuditLog(db, issue, GUARD_SKIPPED_ACTION, details);
    return;
  }
  await writeRepeatCappedAuditLog(db, issue, {
    action: GUARD_SKIPPED_ACTION,
    repeatedAction: GUARD_SKIP_REPEATED_ACTION,
    signatureKey: "repeatSignature",
    signature,
    details: { ...details, repeatSignature: signature },
  });
}

/**
 * SUP-14429 (mechanism B): resolve the live GraphQL `reviewDecision` of an open
 * linked PR. This is the only signal that an external reviewer is currently
 * holding the PR open — an undismissed CHANGES_REQUESTED is a pre-existing,
 * externally-visible refusal, not the card observing its own merge (the
 * SUP-13207 deadlock the decision-carrying waiver exists for).
 *
 * Every unresolvable outcome — no token handled by the caller, non-2xx, GraphQL
 * errors, a null pullRequest, malformed body, transport throw — returns null.
 * Callers must treat null as "not refused" and fail open, matching the
 * `stale_open_unverifiable` precedent: never fail closed on a GitHub outage.
 */
async function fetchPullRequestReviewDecision(
  pr: LinkedPullRequest,
  token: string,
  signal: AbortSignal,
): Promise<string | null> {
  const query =
    "query prReviewDecision($owner: String!, $name: String!, $number: Int!) { " +
    "repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewDecision } } }";
  try {
    const response = await ghFetch(GITHUB_GRAPHQL_URL, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        "user-agent": "paperclip-done-transition-guard",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        query,
        variables: { owner: pr.owner, name: pr.repo, number: pr.number },
      }),
    });
    if (!response.ok) return null;
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return null;
    if (Array.isArray(body.errors) && body.errors.length > 0) return null;
    const repository = (body.data as Record<string, unknown> | null | undefined)?.repository as
      | Record<string, unknown>
      | null
      | undefined;
    const pullRequest = repository?.pullRequest as Record<string, unknown> | null | undefined;
    const reviewDecision = pullRequest?.reviewDecision;
    return typeof reviewDecision === "string" ? reviewDecision : null;
  } catch {
    return null;
  }
}

/**
 * SUP-24135: live landability of a `landing-delegated` carrier PR, read once at
 * close time. A declaration names the carrier; this is the only read of the
 * carrier itself before the obligation transfers to the backstop.
 */
interface LandingCarrierHealth {
  headSha: string | null;
  mergeStateStatus: string | null;
  /**
   * Required checks whose every same-type, same-name context on the head is
   * terminal-failed. Empty when the context list was cut at a page boundary:
   * a rerun on a later page could still pass, so a partial read never refuses.
   */
  failedRequired: Array<{ name: string; conclusion: string }>;
}

// Terminal check-run conclusions and commit-status states that cannot satisfy a
// required check. NEUTRAL/SKIPPED/SUCCESS satisfy it; STALE is not terminal-failed.
// ACTION_REQUIRED awaits manual approval and is not terminal-failed.
const FAILED_CHECK_RUN_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE"]);
const FAILED_STATUS_STATES = new Set(["FAILURE", "ERROR"]);
// SUP-25177: the carrier's own pre-approval status is self-referential: it must
// not gate the trusted approval that makes it pass. Unrelated checks still gate.
const SELF_REFERENTIAL_APPROVAL_STATE_CHECK = "paperclip/approval-state";
// A hung carrier read must not hold the close; an aborted read fails open.
const LANDING_CARRIER_PROBE_TIMEOUT_MS = 10_000;
// The refusal names at most this many failed checks, each cut to a bounded length.
const LANDING_CARRIER_REFUSAL_MAX_CHECKS = 3;
const LANDING_CARRIER_REFUSAL_MAX_NAME_CHARS = 80;

/**
 * Read-only GraphQL probe of the carrier's head required checks and merge state.
 * Every unresolvable outcome returns null; callers fail open, as for
 * fetchPullRequestReviewDecision (never fail closed on a GitHub outage).
 */
async function fetchLandingCarrierHealth(
  pr: LinkedPullRequest,
  token: string,
): Promise<LandingCarrierHealth | null> {
  const query =
    "query landingCarrier($owner: String!, $name: String!, $number: Int!) { " +
    "repository(owner: $owner, name: $name) { pullRequest(number: $number) { state mergeStateStatus " +
    "commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage } nodes { __typename " +
    "... on CheckRun { name status conclusion isRequired(pullRequestNumber: $number) } " +
    "... on StatusContext { context state isRequired(pullRequestNumber: $number) } } } } } } } } } }";
  try {
    const response = await ghFetch(GITHUB_GRAPHQL_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "paperclip-done-transition-guard",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        query,
        variables: { owner: pr.owner, name: pr.repo, number: pr.number },
      }),
      signal: AbortSignal.timeout(LANDING_CARRIER_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || (Array.isArray(body.errors) && body.errors.length > 0)) return null;
    const repository = (body.data as Record<string, unknown> | null | undefined)?.repository as
      | Record<string, unknown>
      | null
      | undefined;
    const pullRequest = repository?.pullRequest as Record<string, unknown> | null | undefined;
    if (!pullRequest || pullRequest.state !== "OPEN") return null;
    const commitNodes = (pullRequest.commits as { nodes?: unknown } | null | undefined)?.nodes;
    const commit = Array.isArray(commitNodes)
      ? (commitNodes[0] as { commit?: Record<string, unknown> } | undefined)?.commit
      : undefined;
    const rollup = commit?.statusCheckRollup as
      | { contexts?: { nodes?: unknown; pageInfo?: { hasNextPage?: unknown } | null } }
      | null
      | undefined;
    const contexts = Array.isArray(rollup?.contexts?.nodes) ? rollup.contexts.nodes : [];
    // A re-run leaves the failed run beside a newer one with the same name, so a
    // required check counts as failed only when none of its contexts can still pass.
    // Check runs and commit statuses are separate requirements on GitHub, so one
    // type never satisfies (or hides) the other: group by type plus name.
    const byCheck = new Map<string, { name: string; failed: string | null; open: boolean }>();
    for (const node of contexts) {
      const ctx = node as Record<string, unknown> | null;
      if (!ctx || ctx.isRequired !== true) continue;
      let name: string | null = null;
      let failed: string | null = null;
      if (ctx.__typename === "CheckRun" && typeof ctx.name === "string") {
        name = ctx.name;
        const conclusion = typeof ctx.conclusion === "string" ? ctx.conclusion : null;
        if (ctx.status === "COMPLETED" && conclusion && FAILED_CHECK_RUN_CONCLUSIONS.has(conclusion)) failed = conclusion;
      } else if (ctx.__typename === "StatusContext" && typeof ctx.context === "string") {
        name = ctx.context;
        if (typeof ctx.state === "string" && FAILED_STATUS_STATES.has(ctx.state)) failed = ctx.state;
      }
      if (name === null || name === SELF_REFERENTIAL_APPROVAL_STATE_CHECK) continue;
      const key = `${ctx.__typename}\u0000${name}`;
      const entry = byCheck.get(key) ?? { name, failed: null, open: false };
      if (failed) entry.failed = failed;
      else entry.open = true;
      byCheck.set(key, entry);
    }
    const partial = rollup?.contexts?.pageInfo?.hasNextPage !== false;
    const failedRequired = partial
      ? []
      : [...byCheck.values()]
        .filter((entry) => entry.failed !== null && !entry.open)
        .map((entry) => ({ name: entry.name, conclusion: entry.failed!.toLowerCase() }));
    return {
      headSha: typeof commit?.oid === "string" ? commit.oid : null,
      mergeStateStatus: typeof pullRequest.mergeStateStatus === "string" ? pullRequest.mergeStateStatus : null,
      failedRequired,
    };
  } catch {
    return null;
  }
}

/**
 * SUP-24135: refuse a `landing-delegated` close whose carrier cannot land as it
 * stands. `BLOCKED` alone is the normal delegated state (required checks still
 * running, review pending) and `UNKNOWN` is GitHub still computing, so neither
 * refuses; a terminal-failed required check or a merge conflict does.
 */
function landingCarrierRefusal(
  prNumber: number,
  health: LandingCarrierHealth | null,
): DoneTierDeclarationResult | null {
  if (!health) return null;
  const head = health.headSha ? ` on head ${health.headSha.slice(0, 12)}` : "";
  if (health.failedRequired.length > 0) {
    const named = health.failedRequired.slice(0, LANDING_CARRIER_REFUSAL_MAX_CHECKS).map((check) => {
      const name = check.name.length > LANDING_CARRIER_REFUSAL_MAX_NAME_CHARS
        ? `${check.name.slice(0, LANDING_CARRIER_REFUSAL_MAX_NAME_CHARS)}…`
        : check.name;
      return `${name} (${check.conclusion})`;
    });
    const more = health.failedRequired.length - named.length;
    const checks = more > 0 ? `${named.join(", ")} and ${more} more` : named.join(", ");
    return refuseTier1(
      `carrier_required_check_failed: Tier 1 declaration using "landing-delegated" names PR #${prNumber}, but its required check ${checks} is terminal-failed${head}; the carrier cannot land, so the landing obligation cannot transfer to done-close-landing-backstop.`,
      `Fix the failing required check on PR #${prNumber} (push a fix or re-run it) and close again once it is passing or running, or keep the card open until the carrier can land.`,
    );
  }
  if (health.mergeStateStatus === "DIRTY") {
    return refuseTier1(
      `carrier_merge_conflict: Tier 1 declaration using "landing-delegated" names PR #${prNumber}, but it has merge conflicts with its base branch${head}; the carrier cannot land, so the landing obligation cannot transfer to done-close-landing-backstop.`,
      `Resolve the merge conflicts on PR #${prNumber} and close again, or keep the card open until the carrier can land.`,
    );
  }
  return null;
}

/**
 * Hydration result carries an explicit success flag. Callers must not infer
 * hydration success from object identity — every unresolvable outcome returns a
 * fresh object with the live-only fields cleared (SUP-21856) — nor from
 * `baseRefName` alone, which is also null on a successful lookup that omitted
 * `base.ref`.
 */
type HydratedLinkedPr = {
  pr: LinkedPullRequest;
  hydrated: boolean;
};

async function hydrateLinkedPrState(
  pr: LinkedPullRequest,
  token: string,
): Promise<HydratedLinkedPr> {
  return withGitHubReadDeadline(async (signal) => {
  const url = `${gitHubApiBase("github.com")}/repos/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/pulls/${pr.number}`;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "paperclip-done-transition-guard",
    "x-github-api-version": "2022-11-28",
    authorization: `Bearer ${token}`,
  };
  const stale = (): HydratedLinkedPr => ({ pr: { ...pr, baseRefName: null }, hydrated: false });
  try {
    const response = await ghFetch(url, { headers, signal });
    if (!response.ok) {
      return stale();
    }
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return stale();
    const state = body.state as string | undefined;
    if (typeof state === "string") {
      // The live call just succeeded: the persisted refresh error code (if any)
      // no longer describes this object, and the PR state below is positively
      // proven again. For open PRs, resolve the review decision in the same
      // hydration pass (SUP-14429) — a PR that is not open owes no decision
      // probe, and any probe failure degrades to null (fail open).
      const reviewDecision =
        state === "open" ? await fetchPullRequestReviewDecision(pr, token, signal) : null;
      const head = body.head as Record<string, unknown> | null | undefined;
      const headRepo = head?.repo as Record<string, unknown> | null | undefined;
      const headRepoFullName = typeof headRepo?.full_name === "string" ? headRepo.full_name : null;
      const base = body.base as Record<string, unknown> | null | undefined;
      return {
        hydrated: true,
        pr: {
          ...pr,
          cachedState: state,
          lastErrorCode: null,
          reviewDecision,
          draft: typeof body.draft === "boolean" ? body.draft : pr.draft,
          headRefName: typeof head?.ref === "string" ? head.ref : null,
          title: typeof body.title === "string" ? body.title : null,
          headRepoFullName,
          baseRefName: typeof base?.ref === "string" ? base.ref : null,
          merged: typeof body.merged === "boolean" ? body.merged : pr.merged,
          mergeCommitSha:
            typeof body.merge_commit_sha === "string" && body.merge_commit_sha.length > 0
              ? body.merge_commit_sha
              : pr.mergeCommitSha ?? null,
        },
      };
    }
    return stale();
  } catch {
    return stale();
  }
  }).catch(() => ({ pr: { ...pr, baseRefName: null }, hydrated: false }));
}

type Tier2Parse =
  | { kind: "matched"; evidence: string }
  | { kind: "not_at_line_start"; offendingLine: string }
  | { kind: "missing_evidence" }
  | { kind: "absent" };

type Tier1Parse =
  | { kind: "matched"; reason: string }
  | { kind: "not_at_line_start"; offendingLine: string }
  | { kind: "missing_suffix" }
  | { kind: "absent" };

type Tier0Parse =
  | { kind: "matched"; reason: string }
  | { kind: "not_at_line_start"; offendingLine: string }
  | { kind: "absent" };

function parseTier0Declaration(body: string): Tier0Parse {
  const lines = body.split(/\r?\n/);
  let notAtLineStart: string | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith(TIER_0_PREFIX)) {
      return { kind: "matched", reason: trimmed.slice(TIER_0_PREFIX.length).trim() };
    }
    if (notAtLineStart === null && trimmed.includes(TIER_0_PREFIX)) {
      notAtLineStart = trimmed;
    }
  }
  return notAtLineStart !== null
    ? { kind: "not_at_line_start", offendingLine: notAtLineStart }
    : { kind: "absent" };
}

function parseTier2Declaration(body: string): Tier2Parse {
  const lines = body.split(/\r?\n/);
  let notAtLineStart: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith(TIER_2_PREFIX)) {
      const evidence = trimmed.slice(TIER_2_PREFIX.length).trim();
      if (evidence.length > 0) {
        return { kind: "matched", evidence };
      }
      // No trailing evidence on the prefix line. Resolve it from the next
      // non-empty line using the loop's true index for the lookahead.
      //
      // The true-index form here is a robustness/complexity fix, not a
      // behaviour change: a value match such as `lines.indexOf(lines[i])`
      // would be unreachable, because this loop returns at the first prefix
      // line, so no equal-valued line can sit ahead of it to mis-resolve to an
      // earlier duplicate — a 19,607-body brute-force equivalence check found
      // zero divergence between the two (SUP-15845). Do not "revert the dead
      // code" back to a value scan.
      //
      // Blank lines are skipped, so evidence sitting after a blank still
      // resolves (SUP-15787 case 3); if no non-empty line follows, name the
      // missing evidence specifically rather than reporting the declaration as
      // absent.
      for (let j = i + 1; j < lines.length; j++) {
        const candidate = lines[j].trim();
        if (candidate.length > 0) {
          return { kind: "matched", evidence: candidate };
        }
      }
      return { kind: "missing_evidence" };
    }
    // A decorated (non-line-start) occurrence is recorded but never accepted:
    // the machine-checkable literal must begin its own line.
    if (notAtLineStart === null && trimmed.includes(TIER_2_PREFIX)) {
      notAtLineStart = trimmed;
    }
  }
  return notAtLineStart !== null
    ? { kind: "not_at_line_start", offendingLine: notAtLineStart }
    : { kind: "absent" };
}

function parseTier1Declaration(body: string): Tier1Parse {
  const lines = body.split(/\r?\n/);
  let notAtLineStart: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith(TIER_1_PREFIX)) {
      const rest = trimmed.slice(TIER_1_PREFIX.length).trim();
      const suffixIdx = rest.lastIndexOf(TIER_1_SUFFIX);
      if (suffixIdx === -1) {
        return { kind: "missing_suffix" };
      }
      const reason = rest.slice(0, suffixIdx).trim();
      return { kind: "matched", reason };
    }
    if (notAtLineStart === null && trimmed.includes(TIER_1_PREFIX)) {
      notAtLineStart = trimmed;
    }
  }
  return notAtLineStart !== null
    ? { kind: "not_at_line_start", offendingLine: notAtLineStart }
    : { kind: "absent" };
}

// Tier 1 landing proof (SUP-20671). A matched Tier 1 sentence is accepted only if its <reason>
// carries exactly one landing-state token and that token's claim verifies:
//  - `landed-at-tip`: the named commit is an ancestor of the repo default branch right now,
//    AND belongs to this issue (a linked merged PR merge commit, or this issue's recorded
//    delivery head / work-product commit — SUP-23031; ancestry alone is not possession).
//  - `landing-delegated`: names a linked `PR #<N>` and `done-close-landing-backstop` as the
//    post-merge carrier, and a live open carrier has no terminal-failed required check and
//    no merge conflict (SUP-24135; the async worker itself is unchanged here).
// TIER1_FORM is token-bearing so every emitted accepted form reaches the landing-token pre-check.
// Tier 2 is a separate live-probe concern and is not checked here; see proveTier2Live.
const LANDED_AT_TIP_TOKEN = "landed-at-tip";
const LANDING_DELEGATED_TOKEN = "landing-delegated";
const LANDING_BACKSTOP_CARRIER = "done-close-landing-backstop";
const NAMED_PR_RE = /\bPR #([1-9][0-9]*)\b/;
const NAMED_MERGE_COMMIT_RE = /\b([0-9a-f]{7,40})\b/i;

function refuseTier1(reason: string, remedy?: string): DoneTierDeclarationResult {
  return {
    allowed: false,
    reason,
    tier: null,
    skipped: false,
    skipReason: null,
    ...(remedy === undefined ? {} : { remedy }),
  };
}

function acceptTier1(reason: string, sameRun: boolean): DoneTierDeclarationResult {
  const prefix = sameRun
    ? "Tier 1 declaration found in same-run comment: "
    : "Tier 1 declaration found: ";
  return {
    allowed: true,
    reason: `${prefix}${reason.slice(0, 200)}`,
    tier: "tier1",
    skipped: false,
    skipReason: null,
  };
}

function unverifiedTier1(err: unknown): string {
  const detail = err instanceof Error ? err.message : "unknown";
  return `Tier 1 declaration could not be verified against the default branch (${detail}).`;
}

async function loadTier1RepoFields(
  db: Db,
  issue: {
    id: string;
    companyId: string;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    executionWorkspaceId?: string | null;
  },
): Promise<{
  projectId: string | null;
  projectWorkspaceId: string | null;
  executionWorkspaceId: string | null;
}> {
  if (
    "projectId" in issue ||
    "projectWorkspaceId" in issue ||
    "executionWorkspaceId" in issue
  ) {
    return {
      projectId: issue.projectId ?? null,
      projectWorkspaceId: issue.projectWorkspaceId ?? null,
      executionWorkspaceId: issue.executionWorkspaceId ?? null,
    };
  }
  const row = await db
    .select()
    .from(issues)
    .where(eq(issues.id, issue.id))
    .then((rows) => rows[0] ?? null);
  return {
    projectId: row?.projectId ?? null,
    projectWorkspaceId: row?.projectWorkspaceId ?? null,
    executionWorkspaceId: row?.executionWorkspaceId ?? null,
  };
}

export async function loadOwnPullRequestPredicate(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null },
  prs: LinkedPullRequest[],
): Promise<(pr: LinkedPullRequest) => boolean> {
  const identifier = issue.identifier?.toLowerCase() ?? null;
  if (!identifier || prs.length === 0) return () => false;
  let deliveryBranch: string | null = null;
  let branchIsOwn = false;
  let deliveryRepo: string | null = null;
  try {
    const fields = await loadTier1RepoFields(db, issue);
    const ctx = await resolveIssueRepoContext(db, { companyId: issue.companyId, ...fields });
    const parsed = parseRepoUrl(ctx?.repoUrl ?? null);
    if (parsed?.hostname === "github.com") {
      deliveryRepo = `${parsed.owner}/${parsed.repo}`.toLowerCase();
    }
    const ownership = await resolveCardDeliveryBranchOwnership(db, issue.companyId, issue.id);
    if (ownership.legitimate && ownership.branch !== null) deliveryBranch = ownership.branch.toLowerCase();
    branchIsOwn = ownership.branchIsOwn;
  } catch {
  }
  return (pr) =>
    deliveryRepo !== null &&
    `${pr.owner}/${pr.repo}`.toLowerCase() === deliveryRepo &&
    pr.headRepoFullName != null &&
    pr.headRepoFullName.toLowerCase() === deliveryRepo &&
    isAnchoredCardPullRequest(
      (pr.headRefName ?? "").toLowerCase(),
      (pr.title ?? "").toLowerCase(),
      identifier,
      deliveryBranch,
      branchIsOwn,
    );
}

type PullRequestWorkProductLink = {
  kind: "own" | "foreign" | "unknown";
  pr: LinkedPullRequest | null;
};

/**
 * SUP-23348: the card identifier a branch head ref is anchored to — "sup-23348-fix"
 * yields "sup-23348" — the parse-side counterpart of the `isAnchoredCardPullRequest`
 * prefix predicate in merge-arming. Null when the ref carries no leading card
 * anchor ("fm/fleet-fix", "feature/x").
 */
export function cardIdentifierAnchoredToBranch(branchName: string | null): string | null {
  if (branchName === null || branchName.length === 0) return null;
  const match = /^([a-z][a-z0-9]*)-(\d+)(?:-|$)/.exec(branchName.toLowerCase());
  return match ? `${match[1]!}-${match[2]!}` : null;
}

export async function readPullRequestWorkProductLinks(
  db: Db,
  issue: {
    id: string;
    companyId: string;
    identifier: string | null;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    executionWorkspaceId?: string | null;
  },
): Promise<PullRequestWorkProductLink[]> {
  const products = await db
    .select({
      id: issueWorkProducts.id,
      title: issueWorkProducts.title,
      status: issueWorkProducts.status,
      metadata: issueWorkProducts.metadata,
    })
    .from(issueWorkProducts)
    .where(
      and(
        eq(issueWorkProducts.companyId, issue.companyId),
        eq(issueWorkProducts.issueId, issue.id),
        eq(issueWorkProducts.type, "pull_request"),
      ),
    );
  if (products.length === 0) return [];
  const fields = await loadTier1RepoFields(db, issue);
  const context = await resolveIssueRepoContext(db, { companyId: issue.companyId, ...fields });
  const parsed = parseRepoUrl(context?.repoUrl ?? null);
  const deliveryRepo = parsed?.hostname === "github.com" ? `${parsed.owner}/${parsed.repo}`.toLowerCase() : null;
  const ownership = await resolveCardDeliveryBranchOwnership(db, issue.companyId, issue.id);
  const ownIdentifier = issue.identifier !== null && issue.identifier.length > 0 ? issue.identifier.toLowerCase() : null;
  // SUP-23348: an anchor only names another card when it resolves to a real
  // company-scoped issue that is demonstrably not this one. A typo, stale
  // branch, or fabricated prefix resolves to nothing and stays fail-closed
  // (the anchor is then never counted foreign).
  const foreignAnchors = new Set<string>();
  for (const product of products) {
    const metadata = product.metadata ?? {};
    const headRef = typeof metadata.headRef === "string" && metadata.headRef.length > 0 ? metadata.headRef : null;
    const headRefAnchor = cardIdentifierAnchoredToBranch(headRef);
    if (headRefAnchor !== null && ownIdentifier !== null && headRefAnchor !== ownIdentifier) foreignAnchors.add(headRefAnchor);
  }
  const resolvedAnchorOwners = new Map<string, string>();
  if (foreignAnchors.size > 0) {
    try {
      const anchorRows = await db
        .select({ id: issues.id, identifier: issues.identifier })
        .from(issues)
        .where(and(eq(issues.companyId, issue.companyId), inArray(sql`lower(${issues.identifier})`, [...foreignAnchors])));
      for (const row of anchorRows) {
        if (typeof row.identifier === "string" && row.identifier.length > 0) {
          resolvedAnchorOwners.set(row.identifier.toLowerCase(), row.id);
        }
      }
    } catch {
      // An unresolvable lookup is not proof of another card; every anchor it
      // would have resolved stays fail-closed below.
    }
  }
  return products.map((product) => {
    const metadata = product.metadata ?? {};
    const headRef = typeof metadata.headRef === "string" && metadata.headRef.length > 0 ? metadata.headRef : null;
    const branchIsKnown = headRef !== null && ownership.legitimate && ownership.branch !== null;
    const branchMatches = branchIsKnown && ownership.branch === headRef;
    // SUP-23348: a head ref anchored to another card's identifier names another
    // card's work no matter whether this card can resolve a delivery branch of
    // its own (a reused unrelated workspace, a branchless workspace, no
    // workspace at all) — but only once that anchor is proven to belong to a
    // real, different issue in this company. A ref anchored to this card, or
    // carrying no card anchor, still needs the proven branch/repo identity above.
    const headRefAnchor = cardIdentifierAnchoredToBranch(headRef);
    const anchorOwner = headRefAnchor !== null ? resolvedAnchorOwners.get(headRefAnchor) : undefined;
    const anchoredToAnotherCard =
      headRefAnchor !== null &&
      ownIdentifier !== null &&
      headRefAnchor !== ownIdentifier &&
      anchorOwner !== undefined &&
      anchorOwner !== issue.id;
    const repository = typeof metadata.repository === "string"
      ? /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(metadata.repository)
      : null;
    const repositoryName = repository ? `${repository[1]}/${repository[2]}`.toLowerCase() : null;
    const own = branchMatches && deliveryRepo !== null && repositoryName === deliveryRepo;
    const prNumber = typeof metadata.prNumber === "number" && Number.isInteger(metadata.prNumber) && metadata.prNumber > 0
      ? metadata.prNumber
      : null;
    let pr: LinkedPullRequest | null = null;
    if (repository && prNumber !== null) {
      const owner = repository[1]!;
      const repo = repository[2]!;
      pr = {
        id: product.id,
        owner,
        repo,
        number: prNumber,
        nodeId: null,
        headRefName: headRef,
        displayName: `${owner}/${repo}#${prNumber}`,
        title: product.title,
        cachedState: product.status,
        lastErrorCode: null,
        reviewDecision: null,
        draft: false,
        headRepoFullName: `${owner}/${repo}`,
      };
    }
    const kind = own
      ? "own"
      : anchoredToAnotherCard
        ? "foreign"
        : !branchIsKnown
          ? "unknown"
          : !branchMatches || (deliveryRepo !== null && repositoryName !== null)
            ? "foreign"
            : "unknown";
    return { kind, pr };
  });
}

/**
 * SUP-25717: the card's registered pull-request work products that still name a
 * delivery (any status but closed, failed or archived). Null when the read fails.
 */
async function countDeliveringPullRequestWorkProducts(
  db: Db,
  issue: { id: string; companyId: string },
): Promise<number | null> {
  try {
    const rows = await db
      .select({ status: issueWorkProducts.status })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, issue.companyId),
          eq(issueWorkProducts.issueId, issue.id),
          eq(issueWorkProducts.type, "pull_request"),
        ),
      );
    return rows.filter((row) => !NON_DELIVERING_WORK_PRODUCT_STATUSES.has(row.status)).length;
  } catch {
    return null;
  }
}

type WorkProductLinkRow = {
  provider: string;
  status: string;
  externalId: string | null;
  url: string | null;
  metadata: Record<string, unknown> | null;
  authorType: string | null;
  authorUserId: string | null;
  authorAgentId: string | null;
};

/**
 * SUP-25777: one read per guard evaluation of the pull requests explicitly linked
 * to the card by a board user or a reviewer (SUP-25804 rule 3), as
 * `pullRequestKey` values: its PR mention links and the links of its PR work
 * products (see `workProductPullRequestLinks`) on the repository's forge host.
 * The reader yields null when a link read fails.
 */
function cardLinkedPullRequestReader(
  db: Db,
  issue: { id: string; companyId: string } & CardReviewSeats,
): (forgeHost: string) => Promise<Set<string> | null> {
  const readLinks = async (): Promise<{ rows: WorkProductLinkRow[]; mentionKeys: string[] } | null> => {
    try {
      const rows = await db
        .select({
          provider: issueWorkProducts.provider,
          status: issueWorkProducts.status,
          externalId: issueWorkProducts.externalId,
          url: issueWorkProducts.url,
          metadata: issueWorkProducts.metadata,
          authorType: issueWorkProducts.authorType,
          authorUserId: issueWorkProducts.authorUserId,
          authorAgentId: issueWorkProducts.authorAgentId,
        })
        .from(issueWorkProducts)
        .where(
          and(
            eq(issueWorkProducts.companyId, issue.companyId),
            eq(issueWorkProducts.issueId, issue.id),
            eq(issueWorkProducts.type, "pull_request"),
          ),
        );
      return { rows, mentionKeys: await readBoardOrReviewerMentionKeys(db, issue) };
    } catch {
      return null;
    }
  };
  let read: ReturnType<typeof readLinks> | undefined;
  return async (forgeHost) => {
    const links = await (read ??= readLinks());
    if (links === null) return null;
    const host = forgeHostKey(forgeHost);
    const keys = new Set(links.mentionKeys);
    for (const row of links.rows) {
      if (!workProductLinkAddedByBoardOrReviewer(row, issue)) continue;
      for (const link of workProductPullRequestLinks(row)) {
        if (link.host === null || link.host === host) keys.add(link.key);
      }
    }
    return keys;
  };
}

async function readBoardOrReviewerMentionKeys(
  db: Db,
  issue: { id: string; companyId: string } & CardReviewSeats,
): Promise<string[]> {
  const mentions = await db
    .select({
      externalId: externalObjects.externalId,
      sourceKind: externalObjectMentions.sourceKind,
      sourceRecordId: externalObjectMentions.sourceRecordId,
    })
    .from(externalObjectMentions)
    .innerJoin(externalObjects, eq(externalObjects.id, externalObjectMentions.objectId))
    .where(and(
      eq(externalObjectMentions.companyId, issue.companyId),
      eq(externalObjectMentions.sourceIssueId, issue.id),
      eq(externalObjectMentions.objectType, "pull_request"),
      isNull(externalObjectMentions.createdByPluginId),
      eq(externalObjects.providerKey, "github"),
    ));
  const sourceIds = (kind: string) =>
    mentions.flatMap((mention) => (mention.sourceKind === kind && mention.sourceRecordId ? [mention.sourceRecordId] : []));
  const commentIds = sourceIds("comment");
  const documentIds = sourceIds("document");
  const comments = commentIds.length === 0 ? [] : await db
    .select({
      id: issueComments.id,
      authorUserId: issueComments.authorUserId,
      authorAgentId: issueComments.authorAgentId,
      derivedAuthorAgentId: issueComments.derivedAuthorAgentId,
      createdByRunId: issueComments.createdByRunId,
    })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, issue.companyId),
      eq(issueComments.issueId, issue.id),
      inArray(issueComments.id, commentIds),
    ));
  const revisions = documentIds.length === 0 ? [] : await db
    .select({
      documentId: documentRevisions.documentId,
      createdByUserId: documentRevisions.createdByUserId,
      createdByAgentId: documentRevisions.createdByAgentId,
      createdByRunId: documentRevisions.createdByRunId,
    })
    .from(documentRevisions)
    .where(and(
      eq(documentRevisions.companyId, issue.companyId),
      inArray(documentRevisions.documentId, documentIds),
    ));
  const runIds = [...comments, ...revisions].flatMap((write) => (write.createdByRunId ? [write.createdByRunId] : []));
  const runs = runIds.length === 0 ? [] : await db
    .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, issue.companyId), inArray(heartbeatRuns.id, runIds)));
  const runAgentIds = new Map(runs.map((run) => [run.id, run.agentId]));
  const reviewers = reviewStageAgentIds(issue);
  const allowedWrite = (userId: string | null, agentId: string | null, runId: string | null): boolean => {
    if (!runId) return writtenByBoardOrReviewer(userId, agentId, reviewers);
    const runAgentId = runAgentIds.get(runId);
    if (!runAgentId || !writtenByBoardOrReviewer(null, runAgentId, reviewers)) return false;
    return writtenByBoardOrReviewer(userId, agentId ?? runAgentId, reviewers);
  };
  const allowed = new Set<string>();
  for (const comment of comments) {
    const agentId = comment.authorAgentId ?? comment.derivedAuthorAgentId;
    if (allowedWrite(comment.authorUserId, agentId, comment.createdByRunId)) allowed.add(comment.id);
  }
  const refused = new Set<string>();
  for (const revision of revisions) {
    if (allowedWrite(revision.createdByUserId, revision.createdByAgentId, revision.createdByRunId)) {
      allowed.add(revision.documentId);
    } else {
      refused.add(revision.documentId);
    }
  }
  for (const documentId of refused) allowed.delete(documentId);
  return mentions.flatMap((mention) => {
    if (!mention.sourceRecordId || !allowed.has(mention.sourceRecordId)) return [];
    const match = /^([^/]+)\/([^/]+)#(?:pull|issues)\/([1-9][0-9]*)$/.exec(mention.externalId);
    return match ? [pullRequestKey(match[1]!, match[2]!, Number(match[3]))] : [];
  });
}

function writtenByBoardOrReviewer(
  userId: string | null,
  agentId: string | null,
  reviewers: ReadonlySet<string>,
): boolean {
  return agentId ? reviewers.has(agentId.toLowerCase()) : Boolean(userId);
}

type CardReviewSeats = {
  executionPolicy?: unknown;
  executionState?: unknown;
  assigneeAgentId?: string | null;
};

/**
 * SUP-25804 rule 3: the agent ids seated in the card's review-type execution
 * stages, minus its implementer (the return assignee, the delivery author, and
 * an assignee not actively seated as the pending participant) — its reviewers.
 * Reads the policy structurally, so a malformed or absent policy yields an
 * empty set (no reviewers, so no agent link passes).
 */
function reviewStageAgentIds(issue: CardReviewSeats): Set<string> {
  const { executionPolicy } = issue;
  const ids = new Set<string>();
  if (executionPolicy == null || typeof executionPolicy !== "object") return ids;
  if (!("stages" in executionPolicy) || !Array.isArray(executionPolicy.stages)) return ids;
  for (const stage of executionPolicy.stages) {
    if (stage == null || typeof stage !== "object") continue;
    if (!("type" in stage) || stage.type !== "review") continue;
    if (!("participants" in stage) || !Array.isArray(stage.participants)) continue;
    for (const participant of stage.participants) {
      if (participant == null || typeof participant !== "object") continue;
      if (!("agentId" in participant) || typeof participant.agentId !== "string") continue;
      if (participant.agentId.length > 0) ids.add(participant.agentId.toLowerCase());
    }
  }
  const state = parseIssueExecutionState(issue.executionState);
  const seated = state?.status === "pending" ? state.currentParticipant?.agentId : null;
  const assignee = issue.assigneeAgentId === seated ? null : issue.assigneeAgentId;
  for (const implementer of [state?.returnAssignee?.agentId, state?.deliveryAuthor?.agentId, assignee]) {
    if (implementer) ids.delete(implementer.toLowerCase());
  }
  return ids;
}

/**
 * SUP-25804 (merged-PR attribution rule 3): a work product's link counts for
 * attribution only when a board user or a reviewer added it. "user" is a
 * board-context user actor with no run attribution (a run's write is stamped
 * as that run's agent); an "agent" link counts only when that agent is one of
 * the card's reviewers (see `reviewStageAgentIds`). Every other row — an agent that is
 * not a reviewer, and above all a NULL author (rows written before the columns
 * existed, system-recorded deliveries, imports) — carries unproven provenance
 * and never counts. That NULL choice is deliberate: the reader treats unknown
 * provenance conservatively instead of backfilling.
 */
function workProductLinkAddedByBoardOrReviewer(
  row: Pick<WorkProductLinkRow, "authorType" | "authorUserId" | "authorAgentId">,
  issue: CardReviewSeats,
): boolean {
  if (row.authorType === "user") return true;
  if (row.authorType !== "agent") return false;
  return writtenByBoardOrReviewer(null, row.authorAgentId, reviewStageAgentIds(issue));
}

async function proveLandingDelegated(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null },
  reason: string,
  sameRun: boolean,
): Promise<DoneTierDeclarationResult> {
  if (!reason.includes(LANDING_BACKSTOP_CARRIER)) {
    return refuseTier1(
      'Tier 1 declaration using "landing-delegated" is missing "done-close-landing-backstop" in <reason>.',
    );
  }
  const named = NAMED_PR_RE.exec(reason);
  if (!named) {
    return refuseTier1(
      'Tier 1 declaration using "landing-delegated" must name a linked PR (PR #<N>).',
    );
  }
  const number = Number(named[1]);
  let linked: LinkedPullRequest[];
  try {
    linked = await resolveLinkedPullRequestsWithState(db, issue.companyId, issue.id, { includeDrafts: true });
    const workProductLinks = await readPullRequestWorkProductLinks(db, issue);
    const seen = new Set(linked.map((candidate) => `${candidate.owner}/${candidate.repo}#${candidate.number}`.toLowerCase()));
    for (const link of workProductLinks) {
      if (link.kind !== "own" || link.pr === null) continue;
      const key = `${link.pr.owner}/${link.pr.repo}#${link.pr.number}`.toLowerCase();
      if (seen.has(key)) continue;
      linked.push(link.pr);
      seen.add(key);
    }
  } catch (err) {
    return refuseTier1(unverifiedTier1(err));
  }
  const namedPrs = linked.filter((candidate) => candidate.number === number);
  if (namedPrs.length === 0) {
    return refuseTier1(
      `Tier 1 declaration using "landing-delegated" names PR #${number}, which is not a linked pull request.`,
    );
  }
  let pr = namedPrs[0]!;
  if (namedPrs.length > 1) {
    const openPrs = namedPrs.filter((candidate) => candidate.cachedState === "open");
    if (openPrs.length === 1) {
      pr = openPrs[0]!;
    } else {
      return refuseTier1(
        `Tier 1 declaration using "landing-delegated" names PR #${number}, which matches linked pull requests in multiple repositories (${namedPrs.map((candidate) => `${candidate.owner}/${candidate.repo}`).join(", ")}); name an unambiguous linked PR.`,
      );
    }
  }
  try {
    const candidates = await resolveGitHubTokenCandidatesForRepo(db, issue.companyId, pr.owner, pr.repo);
    for (const candidate of candidates) {
      const hydration = await hydrateLinkedPrState(pr, candidate.token);
      const live = hydration.pr;
      // A refusal must rest on live proof, never on a cached row: an unresolved
      // hydration degrades to the cached state, and failing closed on a provider
      // outage is the `stale_open_unverifiable` deadlock this file refuses to
      // create (SUP-21856). `hydrated` is the only hydration-success signal —
      // object identity is not one, since failures return a fresh object.
      if (
        hydration.hydrated &&
        live.cachedState === "open" &&
        live.draft &&
        (await loadOwnPullRequestPredicate(db, issue, [live]))(live)
      ) {
        return refuseTier1(
          `head_draft: linked PR #${number} is an open draft; promote it out of draft before closing this card done.`,
        );
      }
      const headers = {
        accept: "application/vnd.github+json",
        "user-agent": "paperclip-done-transition-guard",
        "x-github-api-version": "2022-11-28",
        authorization: `Bearer ${candidate.token}`,
      };
      const repositoryUrl = `${gitHubApiBase("github.com")}/repos/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}`;
      const repositoryResponse = await ghFetch(repositoryUrl, { headers });
      if (repositoryResponse.ok) {
        const repository = (await repositoryResponse.json().catch(() => null)) as Record<string, unknown> | null;
        if (repository?.allow_auto_merge === false) {
          // GitHub exempts branches that require a merge queue from the
          // repository-level "Allow auto-merge" setting: enablePullRequestAutoMerge
          // still lands those PRs via the queue. Only refuse when no merge queue
          // covers the PR's base branch either; an already-queued PR (its REST
          // auto_merge payload) is also positive proof of a working carrier.
          const queueGraphql = async (query: string) =>
            ghFetch(GITHUB_GRAPHQL_URL, {
              method: "POST",
              headers: { ...headers, "content-type": "application/json" },
              body: JSON.stringify({ query }),
            });
          const escapeGraphqlString = (value: string) =>
            value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          let queueCarrier: "queued" | "configured" | "none" | "unknown" = "unknown";
          if (hydration.hydrated && live.baseRefName) {
            const queueResponse = await queueGraphql(
              `query { repository(owner: "${escapeGraphqlString(pr.owner)}", name: "${escapeGraphqlString(pr.repo)}") { mergeQueue(branch: "${escapeGraphqlString(live.baseRefName)}") { configuration { mergeMethod } } } }`,
            );
            if (queueResponse.ok) {
              const payload = (await queueResponse.json().catch(() => null)) as {
                data?: { repository?: { mergeQueue?: { configuration?: unknown } | null } | null } | null;
                errors?: unknown;
              } | null;
              const hasErrors = Array.isArray(payload?.errors) && payload.errors.length > 0;
              if (payload && !hasErrors && payload.data?.repository) {
                queueCarrier = payload.data.repository.mergeQueue?.configuration != null ? "configured" : "none";
              }
            }
          }
          if (queueCarrier === "none") {
            const prLookup = await ghFetch(
              `${repositoryUrl}/pulls/${number}`,
              { headers },
            );
            if (prLookup.ok) {
              const prPayload = (await prLookup.json().catch(() => null)) as { auto_merge?: unknown } | null;
              if (prPayload === null) queueCarrier = "unknown";
              else if (prPayload.auto_merge != null) queueCarrier = "queued";
            } else {
              queueCarrier = "unknown";
            }
          }
          if (queueCarrier === "none") {
            return refuseTier1(
              `Tier 1 declaration using "landing-delegated" names PR #${number}, but repository auto-merge is disabled and no merge queue covers the PR's base branch; enable auto-merge, enable a merge queue for the base branch, or use landed-at-tip evidence. The backstop arms merges via GitHub's enablePullRequestAutoMerge, which on a repository with auto-merge disabled and no merge queue has no landing carrier.`,
            );
          }
        }
        // SUP-24135: the carrier itself must still be able to land. Only a live
        // open PR is probed; any unreadable probe fails open (null).
        if (hydration.hydrated && live.cachedState === "open") {
          const carrierRefusal = landingCarrierRefusal(
            number,
            await fetchLandingCarrierHealth(pr, candidate.token),
          );
          if (carrierRefusal) return carrierRefusal;
        }
        break;
      }
      if (![401, 403, 404].includes(repositoryResponse.status)) break;
    }
  } catch {
    // Credential or provider resolution failed: auto-merge capability is unverifiable, so do not refuse.
  }
  const accepted = acceptTier1(reason, sameRun);
  accepted.landing = "landingDelegated";
  return accepted;
}

/**
 * SUP-23031: possession evidence for the same-repo `landed-at-tip` proof.
 * Ancestry of the project default branch proves the named sha LANDED, not
 * that THIS card put it there — a card citing the repo tip of another card's
 * merge passed the ancestry check while owning none of it (SUP-22365). The
 * named sha must belong to the closing issue through recorded evidence:
 *  - a linked pull request recorded as MERGED whose recorded merge commit
 *    (`merge_commit_sha`) matches the named sha — a cached MERGED row is
 *    terminal and GitHub-authoritative on its own; a row that does not
 *    corroborate is hydrated live once before the decision, so a stale-open
 *    snapshot of a merge that has since happened still corroborates
 *    (SUP-22973 corroborate semantics);
 *  - a `pull_request` work product on this issue whose recorded delivery
 *    head (`metadata.headSha`, stamped at PR open) or recorded merge commit
 *    (`metadata.mergeCommitSha`, stamped at merge) matches the named sha.
 * Returns the corroborating source label, or null when nothing ties the sha
 * to this issue. Throws when the evidence itself cannot be resolved (the
 * caller fails closed).
 */
async function landedAtTipShaPossession(
  db: Db,
  issue: { id: string; companyId: string },
  namedSha: string,
): Promise<string | null> {
  const needle = namedSha.trim().toLowerCase();
  // Recorded shas are full 40-hex provider values; the named sha may be short
  // (7-40 hex), so a recorded value corroborates when the needle is its
  // prefix — the same match SUP-22973's corroborate uses.
  const corroboratesRecorded = (value: unknown): boolean => {
    const sha = typeof value === "string" ? value.trim().toLowerCase() : "";
    return /^[0-9a-f]{40}$/.test(sha) && sha.startsWith(needle);
  };
  let linked: LinkedPullRequest[];
  try {
    linked = await resolveLinkedPullRequestsWithState(db, issue.companyId, issue.id, { includeDrafts: true });
  } catch (err) {
    throw new Error(`linked-PR resolution failed: ${err instanceof Error ? err.message : "unknown"}`);
  }
  const ownership = linked.length > 0 ? await resolveCardDeliveryBranchOwnership(db, issue.companyId, issue.id) : null;
  const corroborates = (pr: LinkedPullRequest): boolean =>
    ownership?.legitimate === true && ownership.branchIsOwn && !!ownership.branch &&
    pr.headRefName === ownership.branch &&
    (pr.merged === true || pr.cachedState === "merged") && corroboratesRecorded(pr.mergeCommitSha);
  for (const candidate of linked) {
    if (corroborates(candidate)) {
      return `linked PR ${candidate.owner}/${candidate.repo}#${candidate.number} merge commit`;
    }
    // A cached MERGED row is terminal: a non-corroborating one needs no live
    // probe. Anything else (stale-open, unhydrated) gets one hydration pass.
    const terminallyRecorded =
      (candidate.merged === true || candidate.cachedState === "merged") &&
      typeof candidate.mergeCommitSha === "string" &&
      candidate.mergeCommitSha.trim().length > 0;
    if (terminallyRecorded) continue;
    try {
      const tokenCandidates = await resolveGitHubTokenCandidatesForRepo(
        db,
        issue.companyId,
        candidate.owner,
        candidate.repo,
      );
      for (const tokenCandidate of tokenCandidates) {
        const hydration = await hydrateLinkedPrState(candidate, tokenCandidate.token);
        if (!hydration.hydrated) continue;
        if (corroborates(hydration.pr)) {
          return `linked PR ${candidate.owner}/${candidate.repo}#${candidate.number} merge commit`;
        }
        break;
      }
    } catch {
      // Credential or provider failure on the live probe: the cached row
      // (which did not corroborate) stands and this candidate yields nothing.
    }
  }
  let products: Array<{ id: string; metadata: Record<string, unknown> | null }>;
  try {
    products = await db
      .select({ id: issueWorkProducts.id, metadata: issueWorkProducts.metadata })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, issue.companyId),
          eq(issueWorkProducts.issueId, issue.id),
          eq(issueWorkProducts.type, "pull_request"),
        ),
      );
  } catch (err) {
    throw new Error(`work-product read failed: ${err instanceof Error ? err.message : "unknown"}`);
  }
  for (const product of products) {
    const metadata = product.metadata ?? {};
    const stamp = trustedDeliveryProvenance(metadata, issue);
    if (!stamp) continue;
    if (trustedMergedDelivery(metadata, issue, namedSha)) return "recorded work-product merge commit";
    if (stamp.headSha === metadata.headSha && corroboratesRecorded(stamp.headSha)) return "recorded work-product delivery head";
  }
  const legacyCandidates = products.filter((product) =>
    corroboratesRecorded(product.metadata?.mergeCommitSha) || corroboratesRecorded(product.metadata?.headSha));
  if (legacyCandidates.length === 0) return null;
  const boardWritten = await boardWrittenWorkProductIds(db, issue, legacyCandidates.map((product) => product.id));
  const proofActivityIds: string[] = [];
  for (const product of legacyCandidates) {
    if (boardWritten.has(product.id)) return "board-audited work-product commit";
    const proofActivityId = product.metadata?.landingProofActivityId;
    if (typeof proofActivityId === "string" && proofActivityId.length > 0) proofActivityIds.push(proofActivityId);
  }
  if (proofActivityIds.length === 0) return null;
  const proofs = await db.select({ details: activityLog.details }).from(activityLog).where(and(
    eq(activityLog.companyId, issue.companyId),
    eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, issue.id),
    eq(activityLog.action, BOARD_LANDING_PROOF_ACTION),
    eq(activityLog.actorType, "user"),
    inArray(activityLog.id, proofActivityIds),
  ));
  return proofs.some((proof) =>
    corroboratesRecorded(proof.details?.mergeCommitSha) || corroboratesRecorded(proof.details?.headSha))
    ? "board-verified landing-proof commit"
    : null;
}

async function proveLandedAtTip(
  db: Db,
  issue: {
    id: string;
    companyId: string;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    executionWorkspaceId?: string | null;
  },
  reason: string,
  sameRun: boolean,
): Promise<DoneTierDeclarationResult> {
  const shaMatch = NAMED_MERGE_COMMIT_RE.exec(reason);
  if (!shaMatch) {
    return refuseTier1(
      'Tier 1 declaration using "landed-at-tip" is missing a named merge commit.',
    );
  }
  const sha = shaMatch[1]!;
  let ctx: IssueRepoContext | null;
  try {
    const fields = await loadTier1RepoFields(db, issue);
    ctx = await resolveIssueRepoContext(db, {
      companyId: issue.companyId,
      projectId: fields.projectId,
      projectWorkspaceId: fields.projectWorkspaceId,
      executionWorkspaceId: fields.executionWorkspaceId,
    });
  } catch (err) {
    return refuseTier1(unverifiedTier1(err));
  }
  if (!ctx?.repoUrl || !ctx.defaultRef) {
    return refuseTier1(
      "Tier 1 declaration could not be verified: no repository default branch is resolvable.",
    );
  }
  const parsed = parseRepoUrl(ctx.repoUrl);
  if (!parsed) {
    return refuseTier1(
      "Tier 1 declaration could not be verified: repository URL is not a GitHub repository.",
    );
  }
  let token: string | null;
  try {
    const fields = await loadTier1RepoFields(db, issue);
    const external = await loadMergedExternalWorkProductRepository(db, { ...issue, projectId: fields.projectId }, sha, parsed);
    if (external) {
      const credentials = await resolveGitHubTokenCandidatesForRepo(db, issue.companyId, external.owner, external.repo);
      for (const candidate of credentials) {
        const lookup = await withGitHubReadDeadline(async (signal) => {
          const response = await ghFetch(`${gitHubApiBase(external.hostname)}/repos/${encodeURIComponent(external.owner)}/${encodeURIComponent(external.repo)}`, {
            headers: { accept: "application/vnd.github+json", authorization: `Bearer ${candidate.token}` },
            signal,
          });
          const body = response.ok ? await response.json().catch(() => null) : null;
          return { status: response.status, defaultBranch: body?.default_branch };
        });
        if ([401, 403].includes(lookup.status)) continue;
        if (typeof lookup.defaultBranch !== "string" || !lookup.defaultBranch.trim()) {
          return refuseTier1(`Tier 1 declaration could not be verified: the default branch of ${external.owner}/${external.repo} could not be resolved.`);
        }
        const ahead = await githubCompareAheadBy(external.hostname, external.owner, external.repo, lookup.defaultBranch, sha, candidate.token);
        return ahead === 0
          ? acceptTier1(reason, sameRun)
          : refuseTier1(`Tier 1 declaration merge commit ${sha} is not an ancestor of the default branch ${lookup.defaultBranch} of ${external.owner}/${external.repo}.`);
      }
      return refuseTier1("Tier 1 declaration could not be verified: GitHub credential is not configured for the delivery repository.");
    }
  } catch (err) {
    return refuseTier1(unverifiedTier1(err));
  }
  try {
    const tokenResult = await resolveGitHubToken(db, issue.companyId);
    token = tokenResult.token;
  } catch (err) {
    return refuseTier1(unverifiedTier1(err));
  }
  if (!token) {
    return refuseTier1(
      "Tier 1 declaration could not be verified: GitHub credential is not configured.",
    );
  }
  let aheadBy: number | null;
  try {
    aheadBy = await githubCompareAheadBy(
      parsed.hostname,
      parsed.owner,
      parsed.repo,
      ctx.defaultRef,
      sha,
      token,
    );
  } catch (err) {
    if (err instanceof GitHubBranchNotFoundError) {
      return proveLandedAtTipViaLinkedPrRepo(db, issue, reason, sameRun, sha, err);
    }
    return refuseTier1(unverifiedTier1(err));
  }
  if (aheadBy !== 0) {
    return refuseTier1(
      `Tier 1 declaration merge commit ${sha} is not an ancestor of the default branch ${ctx.defaultRef}.`,
    );
  }
  // SUP-23031: ancestry alone is not possession. The compare only proves the
  // named sha is ON the project default branch; a stranger's already-landed
  // commit passes it. Before accepting, the sha must belong to THIS issue
  // through recorded possession evidence (linked merged PR merge commit, or
  // this issue's recorded delivery head / work-product commit).
  let possession: string | null;
  try {
    possession = await landedAtTipShaPossession(db, issue, sha);
  } catch (err) {
    return refuseTier1(unverifiedTier1(err));
  }
  if (possession === null) {
    return {
      ...refuseTier1(
        `Tier 1 declaration merge commit ${sha} is an ancestor of the default branch ${ctx.defaultRef} but does not belong to this issue: it matches no linked merged PR merge commit and no recorded delivery head or work-product commit on this card. Cite this issue's own landing commit.`,
      ),
      refusalKind: "unowned_landing",
    };
  }
  return acceptTier1(reason, sameRun);
}

/**
 * SUP-22973: cross-repo landed-at-tip proof. `proveLandedAtTip` verifies the
 * named merge commit against the card's project repository only, so a card
 * whose deliverable landed via a linked MERGED pull request in a DIFFERENT
 * repository (the routing/disposition card shape) can never verify — the
 * project-repo compare 404s and every truthful Tier 1 declaration is refused.
 *
 * This fallback runs only after that project-repo compare 404'd
 * (`GitHubBranchNotFoundError`): the declaration must name `PR #<N>` that
 * resolves to exactly one linked PR recorded as MERGED whose recorded merge
 * commit (`merge_commit_sha` on the cached external-object payload — or the
 * live PR, when the cached row is stale — GitHub-authoritative either way,
 * and immutable once merged) matches the named sha. Ancestry is then verified
 * LIVE against THAT PR's own repository default branch, token via
 * `resolveGitHubTokenCandidatesForRepo` (cross-repo capable, as
 * `proveLandingDelegated` already uses). No new admit path opens:
 *  - a sha whose project-repo compare RESOLVED never reaches here, whether
 *    accepted or refused — and since SUP-23031 the same-repo path demands
 *    possession too, so an ancestor sha this issue does not own refuses there;
 *  - a compare that resolved (ahead_by measurable) never reaches here, so a
 *    project-repo commit that is not at tip still refuses exactly as today;
 *  - no named PR, an unlinked PR number, a merge-commit mismatch, an unmerged
 *    PR, an ambiguous multi-repo match, or a cross-repo compare that does not
 *    prove ancestry all refuse — with the original project-repo failure
 *    carried in the message.
 */
async function proveLandedAtTipViaLinkedPrRepo(
  db: Db,
  issue: { id: string; companyId: string },
  reason: string,
  sameRun: boolean,
  namedSha: string,
  projectRepoErr: GitHubBranchNotFoundError,
): Promise<DoneTierDeclarationResult> {
  const refuse = (detail: string): DoneTierDeclarationResult =>
    refuseTier1(`${unverifiedTier1(projectRepoErr)} ${detail}`);
  const sha = namedSha.toLowerCase();
  const named = NAMED_PR_RE.exec(reason);
  if (!named) {
    return refuse(
      'For a landing in a repository other than the project repository, the declaration must name the linked PR (PR #<N>) whose merge commit is cited, so the landing can be verified against that PR\'s own repository.',
    );
  }
  const number = Number(named[1]);
  let linked: LinkedPullRequest[];
  try {
    linked = await resolveLinkedPullRequestsWithState(db, issue.companyId, issue.id, { includeDrafts: true });
  } catch (err) {
    return refuse(
      `Cross-repo landing proof could not be evaluated (linked-PR resolution failed: ${err instanceof Error ? err.message : "unknown"}).`,
    );
  }
  const namedPrs = linked.filter((candidate) => candidate.number === number);
  if (namedPrs.length === 0) {
    return refuse(
      `Named PR #${number} is not a linked pull request on this card, so the landing cannot be verified against its repository.`,
    );
  }
  const ownership = await resolveCardDeliveryBranchOwnership(db, issue.companyId, issue.id);
  const corroborates = (pr: LinkedPullRequest): string | null => {
    const merged = pr.merged === true || pr.cachedState === "merged";
    const recorded = (pr.mergeCommitSha ?? "").trim().toLowerCase();
    return ownership.legitimate && ownership.branchIsOwn && !!ownership.branch &&
      pr.headRefName === ownership.branch && merged && /^[a-f0-9]{40}$/i.test(recorded) &&
      recorded.startsWith(sha) ? recorded : null;
  };
  const matches: Array<{ pr: LinkedPullRequest; mergeCommit: string }> = [];
  const states: string[] = [];
  for (const candidate of namedPrs) {
    // A cached MERGED row is terminal and GitHub-authoritative, so it may
    // corroborate on its own; only a row that does NOT corroborate live (a
    // stale open snapshot from before a merge that has since happened) is
    // hydrated before the decision.
    let mergeCommit = corroborates(candidate);
    if (mergeCommit !== null) {
      matches.push({ pr: candidate, mergeCommit });
      continue;
    }
    try {
      const tokenCandidates = await resolveGitHubTokenCandidatesForRepo(
        db,
        issue.companyId,
        candidate.owner,
        candidate.repo,
      );
      for (const tokenCandidate of tokenCandidates) {
        const hydration = await hydrateLinkedPrState(candidate, tokenCandidate.token);
        if (!hydration.hydrated) continue;
        mergeCommit = corroborates(hydration.pr);
        if (mergeCommit !== null) {
          matches.push({ pr: hydration.pr, mergeCommit });
        }
        break;
      }
    } catch {
      // Credential or provider failure on the live probe: the cached row (which
      // did not corroborate) stands and this candidate yields no match.
    }
    if (mergeCommit === null) {
      const merged = candidate.merged === true || candidate.cachedState === "merged";
      const recorded = (candidate.mergeCommitSha ?? "").trim().toLowerCase();
      states.push(
        `${candidate.owner}/${candidate.repo}#${candidate.number} is ${
          merged ? `merged at ${recorded || "an unrecorded merge commit"}` : "not recorded as merged"
        }`,
      );
    }
  }
  if (matches.length === 0) {
    return refuse(
      `Named PR #${number} does not corroborate the merge commit ${namedSha} (${states.join("; ")}); the named merge commit must equal the linked PR's recorded merge_commit_sha.`,
    );
  }
  if (matches.length > 1) {
    return refuse(
      `Named PR #${number} matches merged linked pull requests in multiple repositories (${matches
        .map((match) => `${match.pr.owner}/${match.pr.repo}`)
        .join(", ")}); name an unambiguous linked PR.`,
    );
  }
  const { pr, mergeCommit } = matches[0]!;
  // Resolve the PR repository's default branch live — the PR's base ref is not
  // necessarily the repository default branch — under the same token
  // candidates that can read that repository.
  let defaultBranch: string | null = null;
  let compareToken: string | null = null;
  try {
    const tokenCandidates = await resolveGitHubTokenCandidatesForRepo(db, issue.companyId, pr.owner, pr.repo);
    for (const candidate of tokenCandidates) {
      const { repositoryResponse, repository } = await withGitHubReadDeadline(async (signal) => {
        const repositoryResponse = await ghFetch(
          `${gitHubApiBase("github.com")}/repos/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}`,
          {
            headers: {
              accept: "application/vnd.github+json",
              "user-agent": "paperclip-done-transition-guard",
              "x-github-api-version": "2022-11-28",
              authorization: `Bearer ${candidate.token}`,
            },
            signal,
          },
        );
        const repository = repositoryResponse.ok ? await repositoryResponse.json().catch(() => null) as Record<string, unknown> | null : null;
        return { repositoryResponse, repository };
      });
      if (repositoryResponse.ok) {
        if (typeof repository?.default_branch === "string" && repository.default_branch.length > 0) {
          defaultBranch = repository.default_branch;
          compareToken = candidate.token;
          break;
        }
      }
      if (![401, 403].includes(repositoryResponse.status)) break;
    }
  } catch (err) {
    return refuse(
      `Cross-repo landing proof could not be verified against ${pr.owner}/${pr.repo} (${err instanceof Error ? err.message : "unknown"}).`,
    );
  }
  if (!defaultBranch || !compareToken) {
    return refuse(
      `Cross-repo landing proof could not be verified: the default branch of ${pr.owner}/${pr.repo} (linked PR #${number}) is not resolvable.`,
    );
  }
  let aheadBy: number | null;
  try {
    aheadBy = await githubCompareAheadBy(
      "github.com",
      pr.owner,
      pr.repo,
      defaultBranch,
      mergeCommit,
      compareToken,
    );
  } catch (err) {
    return refuseTier1(
      `Tier 1 declaration could not be verified against the default branch of ${pr.owner}/${pr.repo} (linked PR #${number}): ${err instanceof Error ? err.message : "unknown"}.`,
    );
  }
  if (aheadBy !== 0) {
    return refuseTier1(
      `Tier 1 declaration merge commit ${namedSha} (via ${pr.owner}/${pr.repo}#${number}) is not an ancestor of that repository's default branch ${defaultBranch}.`,
    );
  }
  return acceptTier1(reason, sameRun);
}

// Tier 2 origin predicate (SUP-21902). A matched Tier 2 sentence is accepted only when
// its probe evidence carries the machine-checkable shape
//   probe `<command>` head <sha> post-merge: <predicate>
// and a close-time resolver proves the origin claim:
//  - the named head resolves in the delivery repository (a 404, or a 422
//    "No commit found", is the `head_unresolvable` refusal, not an allow);
//  - the resolved probe head equals THIS DELIVERY'S RECORDED MERGE COMMIT — the
//    full 40-hex `mergeCommitSha` stamped on the issue's MOST RECENT merged
//    `pull_request` work product by pr-delivery (`metadata.mergeCommitSha`, sourced
//    from GitHub at merge time), compared by exact equality —
//    NOT the live default-branch tip, which moves with every later merge and would
//    let a probe at an earlier merge pass as proof of the current live surface;
//  - when no recorded merge commit is available at close time the close fails
//    closed (`merge_commit_unrecorded`): there is no fallback to the branch tip;
//  - a missing credential or a provider failure is "could not be verified" and
//    fails closed, mirroring the Tier 1 landing proof.
// Arbitrary non-empty prose is malformed evidence under this contract, never live proof.
const TIER2_PROBE_SHAPE_RE = /^probe `([^`]+)` head ([0-9a-f]{7,40}) post-merge: (.+)$/i;

// SUP-22801: record-only Tier 2 live-evidence grammar, the classification-aware
// sibling of TIER2_PROBE_SHAPE_RE for `deliveryRequirement=record_only` cards.
// Machine-checkable components: a backticked probe command, the observed target,
// a strict UTC ISO-8601 observation instant or range (Z-suffixed; each endpoint
// validated as real calendar instants), and an explicit pass/fail verdict with
// the predicate and observed result. The literal `record-only probe` marker
// makes the two Tier 2 grammars mutually recognisable, so a record-only
// declaration on a repository_delivery card is refused by name, not by generic shape mismatch.
// A `fail` verdict is accepted by the shape only so it can be refused with the
// specific failing-predicate message — a failing probe is never live proof.
const UTC_INSTANT_SHAPE = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z`;
const TIER2_RECORD_ONLY_PROBE_SHAPE_RE = new RegExp(
  `^record-only probe \`([^\`]+)\` target ((?:(?! observed ).)+) observed (${UTC_INSTANT_SHAPE})(?:-(${UTC_INSTANT_SHAPE}))? result: (pass|fail) (.+)$`,
  "i",
);

// Positive proof over every declaration field except the probe command. A
// `result: pass` is accepted only on observed probe-run COUNTERS — never on
// vocabulary, so no prose denylist exists: expected-negative words such as
// `REFUSED` or `failed closed` are valid report text and neither prove nor
// contradict a pass. Judged over the declaration's TARGET and predicate/result
// alike (a probe failure written into the target is as contradictory as one in
// the predicate); the predicate alone supplies the positive proof.
// A pass requires an explicit `exit 0`; a scan that asserts any of
// scanned=/failed=/unevaluated= must also assert scanned=<N, N>0> and failed=0.
// Command text and other comment lines are not evidence.
//
// Numeric counters capture one COMPLETE signed decimal token (integer, fraction,
// or exponent form) and judge its numeric value, so `exit 0.0` / `exit -0` are zero.
// scanned=/failed=/unevaluated= values must also be non-negative integers (an
// optional sentence-ending period is allowed); negative or fractional counts are
// refused as contradictions.
const DECIMAL = String.raw`([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(?![\w]|\.\d)`;
// Exact decimal zero test on the token text (no Number() coercion, which underflows
// `1e-400` to 0): zero iff the mantissa has no nonzero digit, whatever the exponent.
const DECIMAL_ZERO_RE = /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:e[+-]?\d+)?$/i;
const isZeroDecimal = (token: string) => DECIMAL_ZERO_RE.test(token);
const isPositiveDecimal = (token: string) => !token.startsWith("-") && !isZeroDecimal(token);

const RECORD_ONLY_PROBE_RUN_COUNTER_RE = new RegExp(
  String.raw`\b(exit(?:ed)?[ \t]+|(?:scanned|failed|unevaluated)=)${DECIMAL}`,
  "gi",
);
const RECORD_ONLY_PROBE_COUNTERS_REQUIRED_ENV = "PAPERCLIP_RECORD_ONLY_PROBE_COUNTERS_REQUIRED";

// A sanctioned `--vet` hand-vet exits 1 when it refuses a candidate for a missing
// approval status; that is the expected verdict, not a failed probe. Only that
// exact `--vet[=<digits>] [--repo=<owner>/<repo>] exit 1` form is exempt from the
// counters; any other exit code, or an `exit 1` elsewhere, still counts.
const RECORD_ONLY_SANCTIONED_VET_EXIT_RE = new RegExp(
  String.raw`--vet(?:=\d+)?(?:[ \t]+--repo=[^\s\x60]+)?\x60?[ \t]+exit(?:ed)?[ \t]+1(?![\w]|\.\d)`,
  "gi",
);

const NON_NEGATIVE_INTEGER_RE = /^\+?\d+\.?$/;

interface RecordOnlyProbeCounter {
  name: "exit" | "scanned" | "failed" | "unevaluated";
  value: string;
}

function recordOnlyProbeCounters(text: string): RecordOnlyProbeCounter[] {
  const withoutVetExits = text.replace(RECORD_ONLY_SANCTIONED_VET_EXIT_RE, " ");
  return [...withoutVetExits.matchAll(RECORD_ONLY_PROBE_RUN_COUNTER_RE)].map((match) => ({
    name: match[1]!.trim().replace(/=$/, "").toLowerCase().replace(/^exited$/, "exit") as RecordOnlyProbeCounter["name"],
    value: match[2]!,
  }));
}

function recordOnlyProbeWouldPass(counters: RecordOnlyProbeCounter[]): boolean {
  const asserts = (name: RecordOnlyProbeCounter["name"]) => counters.some((counter) => counter.name === name);
  if (!asserts("exit") || counters.some((counter) => counter.name === "exit" && !isZeroDecimal(counter.value))) {
    return false;
  }
  if (asserts("scanned") || asserts("failed") || asserts("unevaluated")) {
    const scanned = counters.find((counter) => counter.name === "scanned");
    const failed = counters.find((counter) => counter.name === "failed");
    if (!scanned || !isPositiveDecimal(scanned.value) || !NON_NEGATIVE_INTEGER_RE.test(scanned.value)) return false;
    if (!failed || !isZeroDecimal(failed.value) || !NON_NEGATIVE_INTEGER_RE.test(failed.value)) return false;
    if (counters.some((counter) => counter.name === "unevaluated" && isPositiveDecimal(counter.value))) return false;
  }
  return true;
}

function recordOnlyFailProof(
  target: string,
  predicateResult: string,
): { ok: true; marker: string; counter: string } | { ok: false; refusal: DoneTierDeclarationResult } {
  const targetCounters = recordOnlyProbeCounters(target);
  const predicateCounters = recordOnlyProbeCounters(predicateResult);
  const invalidCount = (counter: RecordOnlyProbeCounter) =>
    counter.name !== "exit" && !NON_NEGATIVE_INTEGER_RE.test(counter.value);
  for (const [field, counters] of [
    ["target", targetCounters],
    ["predicate", predicateCounters],
  ] as const) {
    for (const counter of counters) {
      if (!invalidCount(counter)) continue;
      const marker = `${counter.name}_invalid_count`;
      const remedy =
        "A fail close cannot also claim a passing probe. Report the counters the probe actually " +
        "printed, or re-probe and close with result: pass only when it passes. " +
        `Accepted form: ${TIER2_RECORD_ONLY_FORM}`;
      return {
        ok: false,
        refusal: {
          ...refuseTier2(
            `record-only close Tier 2 result: fail contradicts probe-run counter ${counter.name}=${counter.value} ` +
            `(${marker}) in the declaration ${field}; ${remedy}`,
          ),
          code: "done_transition_record_only_probe_contradiction",
          remedy,
        },
      };
    }
  }
  const disguisedPass = [
    ["target", targetCounters],
    ["predicate", predicateCounters],
  ] as const;
  for (const [field, counters] of disguisedPass) {
    if (!recordOnlyProbeWouldPass(counters)) continue;
    const remedy =
      "A fail close cannot also claim a passing probe. Report the counters the probe actually " +
      "printed, or re-probe and close with result: pass only when it passes. " +
      `Accepted form: ${TIER2_RECORD_ONLY_FORM}`;
    return {
      ok: false,
      refusal: {
        ...refuseTier2(
          `record-only close Tier 2 result: fail contradicts a passing probe in the declaration ${field} ` +
          `(exit_zero); ${remedy}`,
        ),
        code: "done_transition_record_only_probe_contradiction",
        remedy,
      },
    };
  }
  const nonzeroExit = predicateCounters.find(
    (counter) => counter.name === "exit" && isPositiveDecimal(counter.value),
  );
  if (!nonzeroExit) {
    const remedy =
      "Add the observed probe result to the result: fail predicate: exit <nonzero>. A fail is proven " +
      "only by a nonzero exit outside a sanctioned --vet exit 1. armed=0 and a REFUSED verdict do not " +
      "show that the probe failed. Re-probe and close with result: pass only when the predicate genuinely " +
      `passes. Accepted form: ${TIER2_RECORD_ONLY_FORM}`;
    const reason =
      "record-only close Tier 2 result: fail is undetermined: the predicate does not assert a nonzero " +
      `exit outside a sanctioned --vet exit 1. ${remedy}`;
    return {
      ok: false,
      refusal: {
        ...refuseTier2(reason),
        code: "done_transition_record_only_probe_missing_counter",
        remedy,
      },
    };
  }
  return {
    ok: true,
    marker: "exit_nonzero",
    counter: `exit=${nonzeroExit.value}`,
  };
}

function checkRecordOnlyProbeCounters(target: string, predicateResult: string): DoneTierDeclarationResult | null {
  const predicateCounters = recordOnlyProbeCounters(predicateResult);
  for (const [field, counters] of [
    ["target", recordOnlyProbeCounters(target)],
    ["predicate", predicateCounters],
  ] as const) {
    for (const { name: counter, value } of counters) {
      // scanned/failed/unevaluated are counts: a negative or fractional value is not a count.
      const invalidCount = counter !== "exit" && !NON_NEGATIVE_INTEGER_RE.test(value);
      const contradicts = invalidCount || (counter === "exit"
        ? !isZeroDecimal(value)
        : counter === "scanned"
          ? isZeroDecimal(value)
          : isPositiveDecimal(value));
      if (!contradicts) continue;
      const marker = invalidCount ? `${counter}_invalid_count`
        : counter === "exit" ? "exit_nonzero"
        : counter === "scanned" ? "scanned_zero" : `${counter}_positive`;
      const remedy =
        "Report the non-clean cycle and do not close. Re-probe and claim Tier 2 only when the " +
        `predicate genuinely passes. Accepted form: ${TIER2_RECORD_ONLY_FORM}`;
      return {
        ...refuseTier2(
          `record-only close Tier 2 result: pass contradicts probe-run counter ${counter}=${value} (${marker}) ` +
          `in the declaration ${field}; ${remedy}`,
        ),
        code: "done_transition_record_only_probe_contradiction",
        remedy,
      };
    }
  }

  // Positive proof from the predicate. Every asserted counter is already known
  // consistent, so the proof is: an explicit exit 0, and for a scan its
  // scanned>0 and failed=0 asserted too.
  const asserts = (name: RecordOnlyProbeCounter["name"]) => predicateCounters.some((c) => c.name === name);
  const assertsScanCounter = asserts("scanned") || asserts("failed") || asserts("unevaluated");
  const missing = [
    ...(asserts("exit") ? [] : ["exit 0"]),
    ...(assertsScanCounter && !asserts("scanned") ? ["scanned=<count above 0>"] : []),
    ...(assertsScanCounter && !asserts("failed") ? ["failed=0"] : []),
  ];
  if (missing.length === 0) return null;

  const remedy =
    `Add the observed probe result to the result: pass predicate: ${missing.join(", ")}. ` +
    "A pass is proven only by an explicit exit 0 and, for a scan, scanned=<count above 0> and failed=0. " +
    "Use the actual probe result; overrides=0 and armed=0 do not show that the probe ran. " +
    `Accepted form: ${TIER2_RECORD_ONLY_FORM}`;
  const reason = "record-only close Tier 2 result: pass is undetermined: the predicate does not assert " +
    `${missing.join(", ")}. ${remedy}`;
  // Fork kill-switch convention: unset/empty defaults ON; an explicit false
  // value disables only the missing-proof refusal, never contradictions.
  if (/^(0|false|off|no)$/i.test(process.env[RECORD_ONLY_PROBE_COUNTERS_REQUIRED_ENV]?.trim() ?? "")) {
    logger.warn(
      { code: "done_transition_record_only_probe_missing_counter", mode: "log_only", remedy },
      reason,
    );
    return null;
  }
  return {
    ...refuseTier2(reason),
    code: "done_transition_record_only_probe_missing_counter",
    remedy,
  };
}

function refuseTier2(reason: string): DoneTierDeclarationResult {
  return {
    allowed: false,
    reason,
    tier: null,
    skipped: false,
    skipReason: null,
  };
}

function acceptTier2(
  evidence: string,
  sameRun: boolean,
  audit: Omit<DoneTier2CloseAuditDetails, "probeEvidence">,
): DoneTierDeclarationResult {
  const prefix = sameRun
    ? "Tier 2 declaration found in same-run comment: "
    : "Tier 2 declaration found: ";
  return {
    allowed: true,
    reason: `${prefix}${evidence.slice(0, 200)}`,
    tier: "tier2",
    skipped: false,
    skipReason: null,
    tier2Audit: { probeEvidence: evidence, ...audit },
  };
}

function unverifiedTier2(err: unknown, forms: string): string {
  const detail = err instanceof Error ? err.message : "unknown";
  return `Tier 2 declaration could not be verified against the delivery merge head (${detail}). Accepted form: ${forms}`;
}

/**
 * SUP-21902 (re-slice): this delivery's RECORDED merge commit, read from the
 * merged `pull_request` work products pr-delivery stamps with
 * `metadata.mergeCommitSha` at merge time. Only the MOST RECENT merged row
 * (latest `metadata.mergedAt`) counts: a probe at an earlier merge commit of the
 * same issue did not run against the whole delivery. The recorded value must be
 * a full 40-hex sha. Returns null when there is no unique, well-formed most
 * recent merge commit (none recorded, a malformed sha, or a tie between
 * different shas), and the caller must fail closed rather than fall back to the
 * live branch tip.
 */
async function loadRecordedDeliveryMergeCommit(
  db: Db,
  issue: { id: string; companyId: string },
): Promise<string | null> {
  const rows = await db
    .select({ metadata: issueWorkProducts.metadata })
    .from(issueWorkProducts)
    .where(
      and(
        eq(issueWorkProducts.companyId, issue.companyId),
        eq(issueWorkProducts.issueId, issue.id),
        eq(issueWorkProducts.type, "pull_request"),
        eq(issueWorkProducts.status, "merged"),
      ),
    );
  let latestMergedAt = Number.NEGATIVE_INFINITY;
  let latestShas = new Set<string | null>();
  for (const row of rows) {
    const metadata = (row.metadata ?? {}) as Record<string, unknown>;
    const mergedAt = typeof metadata.mergedAt === "string" ? Date.parse(metadata.mergedAt) : Number.NaN;
    const at = Number.isNaN(mergedAt) ? Number.NEGATIVE_INFINITY : mergedAt;
    const sha = typeof metadata.mergeCommitSha === "string" ? metadata.mergeCommitSha.trim().toLowerCase() : "";
    const recorded = /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    if (at > latestMergedAt) {
      latestMergedAt = at;
      latestShas = new Set([recorded]);
    } else if (at === latestMergedAt) {
      latestShas.add(recorded);
    }
  }
  return latestShas.size === 1 ? [...latestShas][0]! : null;
}

// SUP-22801 round-1 repair (record-only-invalid-calendar-date-accepted): a real
// UTC calendar instant must survive BOTH strict component validation and a
// round-trip re-serialization. `Date.parse` alone is not a validator — it
// normalizes impossible dates instead of rejecting them (2026-02-31 becomes
// 2026-03-03, a non-leap 2026-02-29 becomes 2026-03-01, 24:00 becomes the next
// day), so a bare NaN check accepted fabricated observation timestamps that
// name no real calendar instant. The round-trip comparison is the fail-closed
// backstop for any component range this table misses.
const UTC_INSTANT_COMPONENTS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

function isRealUtcCalendarInstant(observedAt: string): boolean {
  const parts = UTC_INSTANT_COMPONENTS_RE.exec(observedAt);
  if (!parts) {
    return false;
  }
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4]);
  const minute = Number(parts[5]);
  const second = Number(parts[6]);
  if (month < 1 || month > 12) {
    return false;
  }
  const leapYear = year % 400 === 0 || (year % 4 === 0 && year % 100 !== 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > (daysInMonth[month - 1] ?? 0)) {
    return false;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const epochMs = Date.parse(observedAt);
  if (Number.isNaN(epochMs)) {
    return false;
  }
  const roundTrip = new Date(epochMs);
  return (
    roundTrip.getUTCFullYear() === year &&
    roundTrip.getUTCMonth() === month - 1 &&
    roundTrip.getUTCDate() === day &&
    roundTrip.getUTCHours() === hour &&
    roundTrip.getUTCMinutes() === minute &&
    roundTrip.getUTCSeconds() === second
  );
}

function utcInstantSortKey(observedAt: string): string {
  const [second = "", fraction = ""] = observedAt.slice(0, -1).split(".");
  return `${second}.${fraction.padEnd(6, "0")}`;
}

// SUP-22801: record-only Tier 2 live proof. Locally verified and fail-closed — a
// record_only card has no repository landing to resolve, so nothing here touches
// GitHub or the database; every component of the accepted form is checked
// locally: the shape, non-blank command/target/predicate, real UTC instants,
// chronological range endpoints, and a `pass` verdict. Non-empty prose, missing
// components, an impossible calendar instant, an inverted range, or a failing
// predicate are all refusals naming the accepted form verbatim
// (SUP-15787 invariant).
function proveTier2RecordOnlyLive(evidence: string, sameRun: boolean): DoneTierDeclarationResult {
  const shape = TIER2_RECORD_ONLY_PROBE_SHAPE_RE.exec(evidence.trim());
  if (!shape) {
    return refuseTier2(
      "record-only close Tier 2 probe evidence is not in the machine-checkable shape that names the " +
        "probe command, observed target, UTC observation time, and pass predicate/result; non-empty prose " +
        "is not live proof, and no merge head is required on a record-only card. " +
        `Accepted form: ${TIER2_RECORD_ONLY_FORM}`,
    );
  }
  const [, probeCommand, observedTarget, observedAt, observedRangeEnd, verdict, predicateResult] = shape;
  if (!probeCommand!.trim() || !observedTarget!.trim() || !predicateResult!.trim()) {
    return refuseTier2(
      "record-only close Tier 2 probe evidence has a blank probe command, observed target, or " +
        "pass predicate/result; each accepted-form component must be non-empty. " +
        `Accepted form: ${TIER2_RECORD_ONLY_FORM}`,
    );
  }
  const invalidInstant = [observedAt!, observedRangeEnd].find(
    (instant) => instant !== undefined && !isRealUtcCalendarInstant(instant),
  );
  if (invalidInstant) {
    return refuseTier2(
      `record-only close Tier 2 probe evidence names observed instant ${invalidInstant}, which is not a ` +
        "real UTC calendar instant; the observation time must be a valid Z-suffixed ISO-8601 timestamp. " +
        `Accepted form: ${TIER2_RECORD_ONLY_FORM}`,
    );
  }
  if (observedRangeEnd && utcInstantSortKey(observedRangeEnd) < utcInstantSortKey(observedAt!)) {
    return refuseTier2(
      `record-only close Tier 2 probe evidence names observation range ${observedAt}-${observedRangeEnd}, ` +
        "whose end is before its start; the range end must not be before its start. " +
        `Accepted form: ${TIER2_RECORD_ONLY_FORM}`,
    );
  }
  // Collapse whitespace runs (tabs, double spaces, and non-breaking spaces or form
  // feeds, which the `[ \t]+` counter separators do not match) so `exit<NBSP>0` is
  // judged like `exit 0` instead of drawing a false missing-counter refusal.
  const normalizedPredicate = predicateResult!.replace(/\s+/g, " ");
  const normalizedTarget = observedTarget!.replace(/\s+/g, " ");
  if (verdict !== "pass") {
    const failProof = recordOnlyFailProof(normalizedTarget, normalizedPredicate);
    if (!failProof.ok) return failProof.refusal;
    return acceptTier2(evidence.trim(), sameRun, {
      probeCommand: probeCommand!.trim(),
      probeTarget: observedTarget!.trim(),
      observed: observedAt!,
      observedRangeEnd: observedRangeEnd ?? null,
      tierForm: "record-only",
      probeOutcome: "fail",
      failureMarker: failProof.marker,
      failureCounter: failProof.counter,
      probeHead: null,
      mergeCommit: null,
    });
  }
  const counterRefusal = checkRecordOnlyProbeCounters(normalizedTarget, normalizedPredicate);
  if (counterRefusal) return counterRefusal;
  // Every accepting door persists this audit as issue.done_transition_tier2_close
  // in the terminal write's transaction. tierForm=record-only counts this class;
  // contradictions above never mint a green row or an accepted-failure event.
  return acceptTier2(evidence.trim(), sameRun, {
    probeCommand: probeCommand!.trim(),
    probeTarget: observedTarget!.trim(),
    observed: observedAt!,
    observedRangeEnd: observedRangeEnd ?? null,
    tierForm: "record-only",
    probeOutcome: "pass",
    probeHead: null,
    mergeCommit: null,
  });
}

// ───────────────────────────────────────────────────────────────────────
// SUP-23490: a record-only Tier 2 observation must belong to the CLOSING run.
// The record-only grammar's `observed` instant is the whole liveness claim, and
// nothing used to compare it against the closing run's lifetime, so a run could
// restate another run's close line byte-for-byte (SUP-22444 → SUP-22817, a
// 290-character verbatim copy whose cited state was already false) and be
// accepted as fresh proof. The guard now loads the closing run's
// `heartbeat_runs` row and refuses an observation that predates the run's
// start (`startedAt ?? createdAt` — both precede any probe the run itself can
// make) or that postdates the evaluation (SUP-24266: no clock-skew allowance —
// the evaluation precedes the close write that carries the declaration, so an
// observed instant later than it is later than the close), with the reason
// naming the run and its start. Fail-closed: a closing run
// whose row cannot be resolved has no verifiable lifetime, so the observation
// cannot be attributed to it. The merge-head grammar has no `observed`
// component and its origin predicate (probe head == delivery merge head) is
// unchanged: it is stamped with the closing run id but never lifetime-gated.
// Doors without a run id (human closes, the system backstop) have no lifetime
// to compare against; they keep the pre-existing grammar checks plus the
// future-observed refusal (SUP-24266, applied to every closer), and the
// audit row's null `closingRunId` says so. Every accepted result — both forms —
// is stamped with `closingRunId`/`closingRunStartedAt` so the
// `issue.done_transition_tier2_close` activity row carries the closing run
// identity beside the cited observation (SUP-23366's machine record).
// ───────────────────────────────────────────────────────────────────────
async function loadClosingRunStart(
  db: Db,
  companyId: string,
  runId: string,
): Promise<Date | null> {
  const rows = await db
    .select({ startedAt: heartbeatRuns.startedAt, createdAt: heartbeatRuns.createdAt })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
  const row = rows[0];
  if (!row) {
    return null;
  }
  return row.startedAt ?? row.createdAt;
}

async function attributeTier2EvidenceToClosingRun(
  db: Db,
  issue: { companyId: string },
  result: DoneTierDeclarationResult,
  runId: string | null,
  closingAgentId: string | null = null,
): Promise<DoneTierDeclarationResult> {
  if (!result.allowed || !result.tier2Audit) {
    return result;
  }
  const audit: DoneTier2CloseAuditDetails = {
    ...result.tier2Audit,
    closingRunId: runId,
    closingRunStartedAt: null,
  };
  // The merge-head form's origin predicate (probe head resolves to the recorded
  // delivery merge head) already binds the evidence to the delivery; there is
  // no observation instant to place inside the run's lifetime.
  if (audit.tierForm !== "record-only") {
    return { ...result, tier2Audit: audit };
  }
  const latestObserved = audit.observedRangeEnd ?? audit.observed;
  // Compare at the full accepted precision (1-6 fractional digits): `Date.parse`
  // truncates to milliseconds, so `.7261Z` would tie a `.726Z` close write. The
  // evaluation clock has millisecond precision, so any observed sub-millisecond
  // tail past it is strictly later.
  if (
    latestObserved &&
    utcInstantSortKey(latestObserved) > utcInstantSortKey(new Date(Date.now()).toISOString())
  ) {
    return refuseTier2(
      `record-only close Tier 2 probe evidence names observed instant ${latestObserved}, which postdates this ` +
        "close; an observation cannot be made after the close that cites it, and it must fall inside the " +
        "closing run, at or before the close write. Re-probe from this run and close with the fresh observed " +
        "timestamp. " +
        `Accepted form: ${TIER2_RECORD_ONLY_FORM}`,
    );
  }
  if (!runId) {
    // An agent closer has no excuse: every agent request can carry the run id
    // header (or close from the issue's own checkout run), so an agent
    // record-only close with no resolvable closing run is exactly the
    // header-omission bypass — the cited observation cannot be proven to be
    // this run's, and omitting the identity must not skip the lifetime gate.
    // Human and system closers have no run to name; they keep the grammar-only
    // behavior and the audit row's null closingRunId says so.
    if (closingAgentId) {
      return refuseTier2(
        `record-only close Tier 2 probe evidence cannot be attributed to a closing run: agent ${closingAgentId} closed ` +
          "without a resolvable closing run, so the cited observation cannot be proven to be this run's. Close from a " +
          "live run (run id header set, or from the issue's own checkout run) and cite a fresh observed timestamp. " +
          `Accepted form: ${TIER2_RECORD_ONLY_FORM}`,
      );
    }
    return { ...result, tier2Audit: audit };
  }
  let runStart: Date | null = null;
  try {
    runStart = await loadClosingRunStart(db, issue.companyId, runId);
  } catch (err) {
    return refuseTier2(
      `record-only close Tier 2 probe evidence could not be checked against the closing run's lifetime ` +
        `(heartbeat run lookup for ${runId} failed: ${err instanceof Error ? err.message : "unknown"}); a closing ` +
        "run whose lifetime cannot be resolved cannot prove the cited observation is its own. " +
        `Accepted form: ${TIER2_RECORD_ONLY_FORM}`,
    );
  }
  if (runStart === null) {
    return refuseTier2(
      `record-only close Tier 2 probe evidence cannot be attributed to the closing run: run ${runId} has no ` +
        "heartbeat run row, so the closing run's lifetime is unresolvable and the cited observation cannot be " +
        "proven to be this run's. Re-probe from this run and close with the fresh observed timestamp. " +
        `Accepted form: ${TIER2_RECORD_ONLY_FORM}`,
    );
  }
  const runStartMs = runStart.getTime();
  const observedStartMs = Date.parse(audit.observed ?? "");
  if (!Number.isNaN(observedStartMs) && observedStartMs < runStartMs) {
    return refuseTier2(
      `record-only close Tier 2 probe evidence names observed instant ${audit.observed}, which predates the ` +
        `closing run (run ${runId}, started ${runStart.toISOString()}); an observation made before this run began ` +
        "is another run's observation restated, not this run's live proof. Re-probe from this run and close " +
        "with the fresh observed timestamp. " +
        `Accepted form: ${TIER2_RECORD_ONLY_FORM}`,
    );
  }
  audit.closingRunStartedAt = runStart.toISOString();
  return { ...result, tier2Audit: audit };
}

// ───────────────────────────────────────────────────────────────────────
// SUP-24402: the zero-delta repository_delivery close. A routine cycle card
// whose own branch carries no change has no pull request and no recorded merge
// commit, so the merge-head origin predicate above refused every truthful Tier
// 2 declaration it could write (merge_commit_unrecorded). Such a card closes at
// Tier 2 only when the SERVER proves, at close time, every one of:
//   (1) no pull request: no linked pull request in any state (drafts
//       included) and no pull_request work product in any status;
//   (2) no recorded merge commit: none on any work product, in any form;
//   (3) zero commits ahead of the base ref: `rev-list --count base..HEAD`
//       prints exactly 0 in the card's worktree, and GitHub's compare of the
//       base branch with that HEAD, and with the card's branch when it exists
//       on the remote, is ahead by 0;
//   (4) HEAD is an ancestor of the base ref: `merge-base --is-ancestor`;
//   (5) a clean worktree: `status --porcelain=v1 --untracked-files=all`
//       prints nothing (no tracked change, no untracked file).
// The declaration is not the evidence. Its probe head must name the HEAD the
// server measured, so a declaration that claims zero delta while the worktree
// is ahead refuses on the measurement, not on the text.
//
// The proof is bound to the card itself, never to a workspace the closer
// chooses: the execution workspace must be the one this issue owns
// (`sourceIssueId`), in this company, an isolated git worktree; the worktree
// path and branch are that row's `providerRef ?? cwd` and `branchName`, which
// an agent cannot set (PATCH /api/execution-workspaces refuses them for agent
// keys); and the base is the workspace's own `baseRef` (the base the delivery
// guard compares the branch with), accepted only when it names one of the
// project's branches: the project workspace's default or reference branch
// (board-only) or the repository's default branch on GitHub. The remote
// compare is the authority over refs the worktree can write: a worktree whose
// local origin ref was moved onto its own commits still refuses. Every failure
// to read, resolve or measure refuses, with the merge_commit_unrecorded reason
// kept as the refusal's prefix.
// ───────────────────────────────────────────────────────────────────────

const ZERO_DELTA_CLOSE_CONDITIONS =
  "A repository_delivery card with no pull request and no recorded merge commit closes at Tier 2 only through " +
  "PATCH /api/issues/{id}, and only when the server proves from the board-recorded forge repository that every " +
  "branch and tag tip is on the base line or is a pull-request head, that a ref naming this card is on the base " +
  "line, and that the declared head is on the base line. A name is never a reason to skip a tip. The close write " +
  "re-reads that snapshot and refuses if it changed. Local checks can only refuse.";

/** What a zero-delta close measured; recorded on the Tier 2 close audit row. */
export interface ZeroDeltaCloseMeasurement {
  executionWorkspaceId: string;
  workspaceProjectWorkspaceId: string;
  /** The issue row's project workspace at measurement. The close write requires it unchanged. */
  issueProjectWorkspaceId: string | null;
  repository: string;
  /** The workspace row's recorded path, verbatim; the close write compares its re-read against this. */
  recordedWorktreePath: string;
  worktreePath: string;
  commonDir: string;
  branch: string;
  baseBranch: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  /** sha256 of the forge base, every non-pull ref, and repository-owned PR head set. */
  forgeSnapshotDigest: string;
  /** The project workspace's `defaultRef` and `repoRef` as read; the close write requires both unchanged. */
  projectDefaultRef: string | null;
  projectRepoRef: string | null;
  /** The card the sibling scan attributed branches and worktrees to; the close write repeats that scan. */
  issueIdentifier: string;
  /** Digest of the branches the sibling scan read; the close write requires them unchanged. */
  refsDigest: string;
}

type ZeroDeltaCloseProof =
  | { ok: true; measurement: ZeroDeltaCloseMeasurement; token: string }
  | { ok: false; reason: string };

async function proveZeroDeltaRepositoryClose(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null; projectWorkspaceId?: string | null },
  executionWorkspaceId: string | null,
  deliveryRepository: { hostname: string; owner: string; repo: string },
): Promise<ZeroDeltaCloseProof> {
  const refuse = (reason: string): ZeroDeltaCloseProof => ({ ok: false, reason });

  const linkedPrs = await resolveLinkedPullRequestsWithState(db, issue.companyId, issue.id, { includeDrafts: true });
  if (linkedPrs.length > 0) {
    return refuse(`the card links pull requests (${linkedPrs.map((pr) => `${pr.displayName} ${pr.cachedState ?? "unknown"}`).join(", ")})`);
  }
  const workProducts = await db
    .select({ type: issueWorkProducts.type, status: issueWorkProducts.status, metadata: issueWorkProducts.metadata })
    .from(issueWorkProducts)
    .where(and(eq(issueWorkProducts.companyId, issue.companyId), eq(issueWorkProducts.issueId, issue.id)));
  const pullRequestProduct = workProducts.find((product) => product.type === "pull_request");
  if (pullRequestProduct) {
    return refuse(`the card records a pull_request work product (status ${pullRequestProduct.status})`);
  }
  if (
    workProducts.some((product) => {
      const metadata = (product.metadata ?? {}) as Record<string, unknown>;
      return (metadata.mergeCommitSha ?? metadata.merge_commit_sha ?? null) !== null;
    })
  ) {
    return refuse("the card records a merge commit on a work product");
  }

  if (!executionWorkspaceId) return refuse("the card has no execution workspace");
  const workspace = await db
    .select({
      sourceIssueId: executionWorkspaces.sourceIssueId,
      projectId: executionWorkspaces.projectId,
      projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
      mode: executionWorkspaces.mode,
      strategyType: executionWorkspaces.strategyType,
      providerType: executionWorkspaces.providerType,
      providerRef: executionWorkspaces.providerRef,
      cwd: executionWorkspaces.cwd,
      branchName: executionWorkspaces.branchName,
      baseRef: executionWorkspaces.baseRef,
    })
    .from(executionWorkspaces)
    .where(and(eq(executionWorkspaces.id, executionWorkspaceId), eq(executionWorkspaces.companyId, issue.companyId)))
    .then((rows) => rows[0] ?? null);
  if (!workspace || workspace.sourceIssueId !== issue.id) {
    return refuse("the card's execution workspace is not one this card owns in this company");
  }
  if (
    workspace.mode !== "isolated_workspace" ||
    workspace.strategyType !== "git_worktree" ||
    workspace.providerType !== "git_worktree"
  ) {
    return refuse(
      `the card's execution workspace is ${workspace.mode}/${workspace.strategyType}/${workspace.providerType}, not its own isolated git worktree`,
    );
  }
  const worktreePath = workspace.providerRef ?? workspace.cwd;
  if (!worktreePath) return refuse("the card's execution workspace records no worktree path");
  if (!workspace.branchName) return refuse("the card's execution workspace records no branch");
  const baseBranch = normalizeBaseBranch(workspace.baseRef);
  if (!baseBranch) return refuse("the card's execution workspace records no base ref");
  // The GitHub compare strips one leading `origin/` from its base, so a branch
  // literally named `origin/…` would be measured locally and remotely against
  // two different branches.
  if (baseBranch.startsWith("origin/")) {
    return refuse(`the base branch ${baseBranch} starts with origin/, which the remote compare cannot name unambiguously`);
  }
  if (!workspace.projectWorkspaceId) return refuse("the card's execution workspace names no project workspace");
  if (!workspace.projectId) return refuse("the card's execution workspace names no project");
  const projectWorkspace = await db
    .select({ defaultRef: projectWorkspaces.defaultRef, repoRef: projectWorkspaces.repoRef, repoUrl: projectWorkspaces.repoUrl })
    .from(projectWorkspaces)
    .where(
      and(
        eq(projectWorkspaces.id, workspace.projectWorkspaceId),
        eq(projectWorkspaces.companyId, issue.companyId),
        eq(projectWorkspaces.projectId, workspace.projectId),
      ),
    )
    .then((rows) => rows[0] ?? null);
  const projectRepository = parseRepoUrl(projectWorkspace?.repoUrl ?? null);
  if (
    !projectRepository ||
    `${projectRepository.hostname}/${projectRepository.owner}/${projectRepository.repo}`.toLowerCase() !==
      `${deliveryRepository.hostname}/${deliveryRepository.owner}/${deliveryRepository.repo}`.toLowerCase()
  ) {
    return refuse("the card's delivery repository is not its project workspace's repository");
  }
  const { hostname, owner, repo } = projectRepository;

  const { token } = await resolveGitHubToken(db, issue.companyId);
  if (!token) return refuse("no GitHub credential is configured to compare with the base on the remote");
  const projectBranches = new Set<string>();
  for (const ref of [projectWorkspace?.defaultRef, projectWorkspace?.repoRef]) {
    const branch = normalizeBaseBranch(ref ?? null);
    if (branch) projectBranches.add(branch);
  }
  const githubDefaultBranch = await readGitHubDefaultBranch(hostname, owner, repo, token);
  if (githubDefaultBranch) projectBranches.add(githubDefaultBranch);
  if (!projectBranches.has(baseBranch)) {
    return refuse(`the base ref ${workspace.baseRef} is not one of the project's branches`);
  }
  if (!issue.identifier) return refuse("the card has no identifier to tie its worktree's branches to it");
  // Branches registered to ANOTHER issue's execution workspace in this company
  // and project belong to that card (branchName is board-only for agents);
  // the probe refuses every other branch that is neither this card's nor one
  // of the project's own branches.
  const attributedBranches = await db
    .select({ branchName: executionWorkspaces.branchName })
    .from(executionWorkspaces)
    .where(
      and(
        eq(executionWorkspaces.companyId, issue.companyId),
        eq(executionWorkspaces.projectId, workspace.projectId),
        isNotNull(executionWorkspaces.sourceIssueId),
        ne(executionWorkspaces.sourceIssueId, issue.id),
        isNotNull(executionWorkspaces.branchName),
      ),
    )
    .then((rows) => rows.map((row) => row.branchName!).sort());
  const probe = await probeZeroDeltaWorktree({
    recordedWorktreePath: worktreePath,
    managedProjectRoot: path.dirname(
      resolveManagedProjectWorkspaceDir({ companyId: issue.companyId, projectId: workspace.projectId }),
    ),
    branch: workspace.branchName,
    baseBranch,
    issueIdentifier: issue.identifier,
    projectBranches,
    attributedBranches: new Set(attributedBranches),
    existingOtherCardIdentifiers: async (candidates) =>
      new Set(
        await db
          .select({ identifier: issues.identifier })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, issue.companyId),
              ne(issues.id, issue.id),
              inArray(issues.identifier, [...candidates]),
            ),
          )
          .then((rows) => rows.flatMap((row) => (row.identifier ? [row.identifier] : []))),
      ),
    countCommitsAheadOfBase: async (sha) => {
      const ahead = await githubCompareAheadBy(
        hostname,
        owner,
        repo,
        baseBranch,
        sha,
        token,
        AbortSignal.timeout(GITHUB_BASE_COMPARE_TIMEOUT_MS),
      );
      if (ahead === null) throw new Error("GitHub compare returned no ahead_by");
      return ahead;
    },
  });
  if (!probe.ok) return refuse(probe.reason);
  const forge = githubForgeReader(token);
  const forgeCard = { repo: { hostname, owner, repo }, baseBranch, declaredHead: probe.headSha, cardBranch: workspace.branchName, cardIdentifier: issue.identifier, otherCardBranches: new Set(attributedBranches) };
  const decided = await decideZeroDeltaFromForge(forgeCard, forge, ZERO_DELTA_MEASUREMENT_BUDGET);
  if (!decided.ok) return refuse(decided.reason);
  if (decided.proof.baseSha !== probe.baseSha.toLowerCase()) {
    return refuse(`the local base ref ${probe.baseRef} is not the remote base ${baseBranch}`);
  }
  try {
    const outside = await localRefOutsideRemoteBaseRefusal(
      path.dirname(probe.commonDir),
      decided.proof.baseSha,
      issue.identifier,
      performance.now() + ZERO_DELTA_MEASUREMENT_BUDGET.totalMs,
    );
    if (outside) return refuse(outside);
  } catch (err) {
    return refuse(`the local refs could not be compared with the remote base (${err instanceof Error ? err.message : "unknown"})`);
  }
  return {
    ok: true,
    token,
    measurement: {
      executionWorkspaceId,
      workspaceProjectWorkspaceId: workspace.projectWorkspaceId,
      issueProjectWorkspaceId: issue.projectWorkspaceId ?? null,
      repository: `${hostname}/${owner}/${repo}`,
      recordedWorktreePath: worktreePath,
      worktreePath: probe.worktreePath,
      commonDir: probe.commonDir,
      branch: probe.branch,
      baseBranch,
      baseRef: probe.baseRef,
      baseSha: decided.proof.baseSha,
      headSha: probe.headSha,
      forgeSnapshotDigest: decided.proof.snapshotDigest,
      projectDefaultRef: projectWorkspace?.defaultRef ?? null,
      projectRepoRef: projectWorkspace?.repoRef ?? null,
      issueIdentifier: issue.identifier,
      refsDigest: probe.refsDigest,
    },
  };
}

async function proveZeroDeltaTier2Live(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null; projectWorkspaceId?: string | null },
  executionWorkspaceId: string | null,
  deliveryRepository: { hostname: string; owner: string; repo: string },
  evidence: string,
  shape: RegExpExecArray,
  sameRun: boolean,
  unrecorded: string,
  tier2Forms: string,
): Promise<DoneTierDeclarationResult> {
  let proof: ZeroDeltaCloseProof;
  try {
    proof = await proveZeroDeltaRepositoryClose(db, issue, executionWorkspaceId, deliveryRepository);
  } catch (err) {
    proof = { ok: false, reason: `the proof could not be completed (${err instanceof Error ? err.message : "unknown"})` };
  }
  if (!proof.ok) {
    return refuseTier2(
      `${unrecorded}A zero-delta close was not proven: ${proof.reason}. ${ZERO_DELTA_CLOSE_CONDITIONS} ` +
        `Accepted form: ${tier2Forms}`,
    );
  }
  const { measurement } = proof;
  const probeHead = shape[2]!.toLowerCase();
  let probeHeadResolved: string | null;
  try {
    probeHeadResolved = await resolveGitHubRefHeadSha(
      deliveryRepository.hostname,
      deliveryRepository.owner,
      deliveryRepository.repo,
      probeHead,
      proof.token,
      AbortSignal.timeout(GITHUB_BASE_COMPARE_TIMEOUT_MS),
    );
  } catch (err) {
    return refuseTier2(unverifiedTier2(err, tier2Forms));
  }
  if (probeHeadResolved !== measurement.headSha) {
    return refuseTier2(
      `Tier 2 declaration head ${probeHead} (resolved ${probeHeadResolved ?? "nothing on the remote"}) is not HEAD ` +
        `${measurement.headSha} of this card's own worktree, which the server measured zero-delta against ` +
        `${measurement.baseRef}; a zero-delta close names the HEAD the server measured. ` +
        `Accepted form: ${tier2Forms}`,
    );
  }
  const probeCommand = shape[1]!.trim();
  return {
    ...acceptTier2(evidence.trim(), sameRun, {
      probeCommand,
      probeTarget: /https?:\/\/[^\s<>"']+/.exec(probeCommand)?.[0] ?? null,
      observed: null,
      observedRangeEnd: null,
      tierForm: "live",
      probeHead,
      mergeCommit: null,
      zeroDelta: measurement,
    }),
    zeroDeltaMeasurement: measurement,
  };
}

export type ZeroDeltaCloseVerdict = { ok: true } | { ok: false; reason: string };

/**
 * SUP-24402 compare-and-set, inside the status write that lands a zero-delta
 * close and against the row it holds `FOR UPDATE`. It makes no network call:
 * it re-reads the database half of the proof and requires it to match what
 * was measured (including the project settings that approved the base), then
 * requires the recorded path to still resolve to the measured worktree and
 * re-checks that worktree (index, status, ignored entries and stash on the
 * measured branch and commit), the branches the sibling scan read, and every
 * other worktree on a branch naming the card, under one shared 15 s budget,
 * so work written after the measurement refuses.
 */
export async function verifyZeroDeltaCloseAtTransition(
  tx: Db,
  lockedIssue: {
    id: string;
    companyId: string;
    status?: string | null;
    deliveryRequirement?: IssueDeliveryRequirement | null;
    executionWorkspaceId?: string | null;
    projectWorkspaceId?: string | null;
  },
  measurement: ZeroDeltaCloseMeasurement,
): Promise<ZeroDeltaCloseVerdict> {
  const refuse = (reason: string): ZeroDeltaCloseVerdict => ({ ok: false, reason });
  if (lockedIssue.status === "done" || lockedIssue.status === "cancelled") {
    return refuse("the issue's status changed after the close was measured");
  }
  if (lockedIssue.deliveryRequirement !== "repository_delivery") {
    return refuse("is accepted only on an issue already stored as repository_delivery at the close write");
  }
  if ((lockedIssue.executionWorkspaceId ?? null) !== measurement.executionWorkspaceId) {
    return refuse("the issue's execution workspace changed after the close was measured");
  }
  if ((lockedIssue.projectWorkspaceId ?? null) !== measurement.issueProjectWorkspaceId) {
    return refuse("the issue's project workspace changed after the close was measured");
  }
  try {
    const linkedPrs = await resolveLinkedPullRequestsWithState(tx, lockedIssue.companyId, lockedIssue.id, { includeDrafts: true });
    if (linkedPrs.length > 0) {
      return refuse(`the card links pull requests (${linkedPrs.map((pr) => pr.displayName).join(", ")}) at the close write`);
    }
    const workProducts = await tx
      .select({ type: issueWorkProducts.type, status: issueWorkProducts.status, metadata: issueWorkProducts.metadata })
      .from(issueWorkProducts)
      .where(and(eq(issueWorkProducts.companyId, lockedIssue.companyId), eq(issueWorkProducts.issueId, lockedIssue.id)));
    if (workProducts.some((product) => product.type === "pull_request")) {
      return refuse("the card records a pull_request work product at the close write");
    }
    if (
      workProducts.some((product) => {
        const metadata = (product.metadata ?? {}) as Record<string, unknown>;
        return (metadata.mergeCommitSha ?? metadata.merge_commit_sha ?? null) !== null;
      })
    ) {
      return refuse("the card records a merge commit on a work product at the close write");
    }
    const workspace = await tx
      .select({
        sourceIssueId: executionWorkspaces.sourceIssueId,
        projectId: executionWorkspaces.projectId,
        projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
        providerRef: executionWorkspaces.providerRef,
        cwd: executionWorkspaces.cwd,
        branchName: executionWorkspaces.branchName,
        baseRef: executionWorkspaces.baseRef,
      })
      .from(executionWorkspaces)
      .where(and(eq(executionWorkspaces.id, measurement.executionWorkspaceId), eq(executionWorkspaces.companyId, lockedIssue.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!workspace || workspace.sourceIssueId !== lockedIssue.id) {
      return refuse("the card's execution workspace is not one this card owns in this company at the close write");
    }
    if (!workspace.projectId) {
      return refuse("the card's execution workspace names no project at the close write");
    }
    if (workspace.projectWorkspaceId !== measurement.workspaceProjectWorkspaceId) {
      return refuse("the execution workspace's project workspace changed after the close was measured");
    }
    if ((workspace.providerRef ?? workspace.cwd) !== measurement.recordedWorktreePath) {
      return refuse("the recorded worktree path changed after the close was measured");
    }
    if (workspace.branchName !== measurement.branch) {
      return refuse("the recorded branch changed after the close was measured");
    }
    if (normalizeBaseBranch(workspace.baseRef) !== measurement.baseBranch) {
      return refuse("the recorded base ref changed after the close was measured");
    }
    const projectWorkspace = await tx
      .select({ defaultRef: projectWorkspaces.defaultRef, repoRef: projectWorkspaces.repoRef, repoUrl: projectWorkspaces.repoUrl })
      .from(projectWorkspaces)
      .where(
        and(
          eq(projectWorkspaces.id, measurement.workspaceProjectWorkspaceId),
          eq(projectWorkspaces.companyId, lockedIssue.companyId),
          eq(projectWorkspaces.projectId, workspace.projectId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    const projectRepository = parseRepoUrl(projectWorkspace?.repoUrl ?? null);
    if (
      !projectRepository ||
      `${projectRepository.hostname}/${projectRepository.owner}/${projectRepository.repo}`.toLowerCase() !==
        measurement.repository.toLowerCase()
    ) {
      return refuse("the project's repository changed after the close was measured");
    }
    if (
      (projectWorkspace?.defaultRef ?? null) !== measurement.projectDefaultRef ||
      (projectWorkspace?.repoRef ?? null) !== measurement.projectRepoRef
    ) {
      return refuse("the project's base branch settings changed after the close was measured");
    }
  } catch (err) {
    return refuse(`could not be verified at the close write (${err instanceof Error ? err.message : "unknown"})`);
  }
  const resolvedWorktreePath = await realpath(measurement.recordedWorktreePath).catch(() => null);
  if (resolvedWorktreePath !== measurement.worktreePath) {
    return refuse("the recorded worktree path no longer resolves to the measured worktree");
  }
  const recheck = await recheckRecordedWorktree({
    worktreePath: measurement.worktreePath,
    commonDir: measurement.commonDir,
    branch: measurement.branch,
    headSha: measurement.headSha,
    siblings: { issueIdentifier: measurement.issueIdentifier, refsDigest: measurement.refsDigest },
    base: { ref: measurement.baseRef, sha: measurement.baseSha, headSha: measurement.headSha },
  });
  if (!recheck.ok) return refuse(`refused at the close write: ${recheck.reason}`);
  try {
    const { token } = await resolveGitHubToken(tx, lockedIssue.companyId);
    if (!token) return refuse("the remote could not be re-read at the close write");
    const [hostname, owner, repo] = measurement.repository.split("/");
    if (!hostname || !owner || !repo) return refuse("the measured repository could not be re-read at the close write");
    const again = await recheckZeroDeltaForgeAtWrite(
      { repo: { hostname, owner, repo }, baseBranch: measurement.baseBranch },
      { snapshotDigest: measurement.forgeSnapshotDigest, baseSha: measurement.baseSha },
      githubForgeReader(token),
      ZERO_DELTA_WRITE_BUDGET,
    );
    if (!again.ok) return refuse(again.reason);
  } catch (err) {
    return refuse(`the remote could not be re-read at the close write (${err instanceof Error ? err.message : "unknown"})`);
  }
  const afterRemote = await recheckRecordedWorktree({
    worktreePath: measurement.worktreePath,
    commonDir: measurement.commonDir,
    branch: measurement.branch,
    headSha: measurement.headSha,
    siblings: { issueIdentifier: measurement.issueIdentifier, refsDigest: measurement.refsDigest },
    base: { ref: measurement.baseRef, sha: measurement.baseSha, headSha: measurement.headSha },
  });
  if (!afterRemote.ok) return refuse(`refused at the close write: ${afterRemote.reason}`);
  return { ok: true };
}

async function proveTier2Live(
  db: Db,
  issue: {
    id: string;
    companyId: string;
    identifier?: string | null;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    executionWorkspaceId?: string | null;
  },
  evidence: string,
  sameRun: boolean,
  deliveryRequirement: IssueDeliveryRequirement | null | undefined,
  zeroDeltaRecheckedAtWrite: boolean,
): Promise<DoneTierDeclarationResult> {
  // SUP-22801: classification-aware routing. The record-only grammar is
  // accepted only on record_only cards; a repository_delivery card submitting
  // it is refused by name rather than by generic shape mismatch. A record_only
  // card may still close through the merge-head grammar below when it has a
  // recorded merged work product (SUP-21258), so that contract is untouched;
  // every refusal on that fall-through names BOTH forms so a repo-less
  // record-only card always sees the form it can actually write.
  const recordOnlyShape = TIER2_RECORD_ONLY_PROBE_SHAPE_RE.exec(evidence.trim());
  if (recordOnlyShape) {
    if (deliveryRequirement === "record_only") {
      return proveTier2RecordOnlyLive(evidence, sameRun);
    }
    return refuseTier2(
      "record-only probe evidence is accepted only on cards classified deliveryRequirement=record_only; " +
        "this card is a repository delivery and must name its delivery merge head. " +
        `Accepted form: ${TIER2_FORM}`,
    );
  }
  const tier2Forms = deliveryRequirement === "record_only"
    ? `${TIER2_RECORD_ONLY_FORM} or ${TIER2_FORM}`
    : TIER2_FORM;
  const shape = TIER2_PROBE_SHAPE_RE.exec(evidence.trim());
  if (!shape) {
    return refuseTier2(
      "Tier 2 declaration probe evidence is not in the machine-checkable shape that names the " +
        "probe command, probe head, and post-merge predicate; non-empty prose is not live proof. " +
        `Accepted form: ${tier2Forms}`,
    );
  }
  const probeHead = shape[2]!.toLowerCase();
  let ctx: IssueRepoContext | null;
  let executionWorkspaceId: string | null;
  try {
    const fields = await loadTier1RepoFields(db, issue);
    executionWorkspaceId = fields.executionWorkspaceId;
    ctx = await resolveIssueRepoContext(db, {
      companyId: issue.companyId,
      projectId: fields.projectId,
      projectWorkspaceId: fields.projectWorkspaceId,
      executionWorkspaceId: fields.executionWorkspaceId,
    });
  } catch (err) {
    return refuseTier2(unverifiedTier2(err, tier2Forms));
  }
  if (!ctx?.repoUrl) {
    return refuseTier2(
      "Tier 2 declaration could not be verified: no delivery repository is resolvable, " +
        "so the probe head cannot be resolved against a delivery merge head. " +
        `Accepted form: ${tier2Forms}`,
    );
  }
  const parsed = parseRepoUrl(ctx.repoUrl);
  if (!parsed) {
    return refuseTier2(
      "Tier 2 declaration could not be verified: repository URL is not a GitHub repository. " +
        `Accepted form: ${tier2Forms}`,
    );
  }
  let recordedMergeCommit: string | null;
  try {
    recordedMergeCommit = await loadRecordedDeliveryMergeCommit(db, issue);
  } catch (err) {
    return refuseTier2(unverifiedTier2(err, tier2Forms));
  }
  if (recordedMergeCommit === null) {
    const unrecorded =
      "Tier 2 declaration could not be verified: no recorded delivery merge commit is available " +
      "for this issue (merge_commit_unrecorded); the recorded merge commit is the full 40-hex " +
      "`mergeCommitSha` on the most recent merged pull_request work product, and there is no " +
      "fallback to the live branch tip. ";
    // SUP-24402: only a card stored as repository_delivery may prove a
    // zero-delta close instead; every other classification, and an absent one,
    // keeps this refusal byte for byte.
    if (deliveryRequirement !== "repository_delivery") {
      return refuseTier2(`${unrecorded}Accepted form: ${tier2Forms}`);
    }
    // Only a door that re-checks the measurement inside its status write
    // (verifyZeroDeltaCloseAtTransition) may accept the zero-delta form.
    if (!zeroDeltaRecheckedAtWrite) {
      return refuseTier2(
        `${unrecorded}A zero-delta close is accepted only on PATCH /api/issues/{id}, whose status write re-checks ` +
          `the measured worktree; this close path does not. Accepted form: ${tier2Forms}`,
      );
    }
    return proveZeroDeltaTier2Live(db, { ...issue, identifier: issue.identifier ?? null }, executionWorkspaceId, parsed, evidence, shape, sameRun, unrecorded, tier2Forms);
  }
  let token: string | null;
  try {
    const tokenResult = await resolveGitHubToken(db, issue.companyId);
    token = tokenResult.token;
  } catch (err) {
    return refuseTier2(unverifiedTier2(err, tier2Forms));
  }
  if (!token) {
    return refuseTier2(
      "Tier 2 declaration could not be verified: GitHub credential is not configured. " +
        `Accepted form: ${tier2Forms}`,
    );
  }
  let probeHeadResolved: string | null;
  try {
    probeHeadResolved = await resolveGitHubRefHeadSha(
      parsed.hostname,
      parsed.owner,
      parsed.repo,
      probeHead,
      token,
    );
  } catch (err) {
    return refuseTier2(unverifiedTier2(err, tier2Forms));
  }
  if (probeHeadResolved === null) {
    return refuseTier2(
      `Tier 2 declaration head ${probeHead} is unresolvable in ${parsed.owner}/${parsed.repo} ` +
        `(head_unresolvable); the named probe head does not exist on the remote, so the probe ` +
        "evidence cannot be attributed to the delivery merge head. " +
        `Accepted form: ${tier2Forms}`,
    );
  }
  if (probeHeadResolved !== recordedMergeCommit) {
    return refuseTier2(
      `Tier 2 declaration head ${probeHead} (resolved ${probeHeadResolved}) does not match the ` +
        `delivery merge head ${recordedMergeCommit} recorded for this delivery; the probe did not run ` +
        "against this delivery's recorded merge commit, so pre-merge probe output is not live proof. " +
        `Accepted form: ${tier2Forms}`,
    );
  }
  const probeCommand = shape[1]!.trim();
  const probeTarget = /https?:\/\/[^\s<>"']+/.exec(probeCommand)?.[0] ?? null;
  return acceptTier2(evidence.trim(), sameRun, {
    probeCommand,
    probeTarget,
    observed: null,
    observedRangeEnd: null,
    tierForm: "live",
    probeHead,
    mergeCommit: recordedMergeCommit,
  });
}

// SUP-22570: the record_only no-repository close form. A record_only issue
// already skips the delivery guard; this form is the truthful Tier 1 sentence
// for one that has no repository deliverable at all. It is accepted only when
// every check below holds. The accepting door measures once more just before
// its status write, outside any transaction (measureNoRepositoryLandingForClose):
// every GitHub compare and the full Git probe run there. The write then
// compares that measurement with the row it locks and re-checks the one
// measured worktree with a short, bounded Git status
// (verifyNoRepositoryLandingAtTransition), so dirt written after the
// measurement refuses while no network call runs under the row lock.
//
// This replaces the no-repository form PR 1114 (SUP-23044) landed on the fold
// branch, which a repository_delivery card could also use when it had no pull
// request work product or merge commit. A close that records no repository
// evidence is truthful only where the card is classified as having no repository
// deliverable and the hardened probe below proves the worktree is empty, so a
// repository_delivery card now refuses, and the refusal names the way forward:
// a board user reclassifies the card to record_only, then it closes with the form.
const REPOSITORY_DELIVERY_RECLASSIFY_REMEDY =
  "This card is classified repository_delivery, and the no-repository close form is accepted only on a record_only card. " +
  "If the card genuinely has no repository deliverable, ask an authorized board user to reclassify it with " +
  'PATCH /api/issues/{id} { "deliveryRequirement": "record_only" } (an agent cannot reclassify a card it is assigned), ' +
  "then close it with the no-repository-landing form; otherwise land the card's pull request and close it with a delivery declaration.";
const NO_REPOSITORY_LANDING_TOKEN = "no-repository-landing";
const GITHUB_BASE_COMPARE_TIMEOUT_MS = 15_000;
const ENTRY_RULING_DOCUMENT_KEY = "entry-ruling";

/** Who is closing: the ruling that authorizes the close must not be theirs. */
export interface DoneTierClosingActor {
  agentId: string | null;
  userId: string | null;
}

export interface NoRepositoryLandingSubject {
  id: string;
  companyId: string;
  identifier: string | null;
  status?: string | null;
  projectId?: string | null;
  projectWorkspaceId?: string | null;
  executionWorkspaceId?: string | null;
  deliveryRequirement?: IssueDeliveryRequirement | null;
  originKind?: string | null;
  originId?: string | null;
}

/** The entry ruling a no-repository close rests on, as measured. */
interface NoRepositoryLandingRuling {
  documentId: string;
  revisionNumber: number;
  revisionCount: number;
  updatedAt: string;
}

/**
 * What a no-repository close measured on a card that owns an isolated git
 * worktree: the issue's workspace binding, the ruling it rests on, the base it
 * was compared against and the probe result. The close audit records it, and
 * the status write re-checks it.
 */
export interface NoRepositoryLandingWorktreeMeasurement {
  proof: "isolated_worktree";
  executionWorkspaceId: string;
  issueProjectWorkspaceId: string | null;
  workspaceProjectWorkspaceId: string;
  recordedWorktreePath: string;
  repository: string;
  baseBranch: string;
  /** The project workspace's reference branch, reduced to a branch name; board-only like the base. */
  repoRef: string | null;
  recoverySourceIssueId: string | null;
  permittedSourceCard: { id: string; identifier: string } | null;
  ruling: NoRepositoryLandingRuling;
  probe: {
    branch: string;
    headSha: string;
    worktreePath: string;
    commonDir: string;
    comparedTips: string[];
  };
}

/**
 * SUP-24547: what a no-repository close measured on a card with no project and
 * no execution workspace that never had one. There is no worktree to probe
 * and no repository to compare against; the close rests on the control-plane
 * records that show no workspace was ever attached to the card, the
 * independent entry ruling, and the absence of linked pull requests.
 */
export interface NoRepositoryLandingNoWorkspaceMeasurement {
  proof: "never_had_execution_workspace";
  ruling: NoRepositoryLandingRuling;
  /** Whether issue.created recorded project, project workspace and description, or the check rested on the current null pointers. */
  creationSnapshot?: "recorded" | "not_recorded";
}

export type NoRepositoryLandingMeasurement =
  | NoRepositoryLandingWorktreeMeasurement
  | NoRepositoryLandingNoWorkspaceMeasurement;

export type NoRepositoryLandingVerdict =
  | { ok: true; measurement: NoRepositoryLandingMeasurement }
  | { ok: false; reason: string; remedy?: string };

type NoRepositoryLandingRefusal = Extract<NoRepositoryLandingVerdict, { ok: false }>;

/** The records checked to establish that a card never had a project, a workspace or a repository deliverable. */
const NO_WORKSPACE_HISTORY_RECORDS = [
  "execution_workspaces, workspace_operations, environment_leases, workspace_runtime_services, execution_workspace_runtime_leases, tool_runtime_slots, execution_workspace_repositories, execution_workspace_restore_points, sandbox_creation_operations (any row tied to the issue), execution_workspace_snapshots (any row whose source run belongs to the issue)",
  "issue_work_products (only artifact or document, no project or workspace, no repository reference)",
  "heartbeat_runs linked by native_issue_id or whose context names the issue by id or identifier (no project, workspace, repository, branch, worktree or pull request key in context, result_json, usage_json, stdout/stderr excerpts or error), and native_run_results.result_json of the issue",
  "activity_log of the issue (allow-listed actions and changed fields only, no truncated text change, no repository reference, and issue.created records projectId, projectWorkspaceId and description, or, where it does not, the issue's current null project and workspace pointers stand in for the creation snapshot; the creationSnapshot field says which)",
  "issue_comments (none deleted, no repository reference)",
  "documents of the issue (every revision, no repository reference)",
  "issue title and description (current and every recorded change)",
  "external_object_mentions (none)",
] as const;

/**
 * SUP-24547: every table with an execution or project workspace column, and
 * the column that ties a row to an issue. A no-workspace close refuses a card
 * that any row of these tables names. A schema test keeps this list equal to
 * the set of such tables, so a new one cannot be added unread.
 */
export const NO_WORKSPACE_REFERENCE_TABLES: Readonly<Record<string, string>> = {
  execution_workspaces: "source_issue_id",
  workspace_operations: "issue_id",
  environment_leases: "issue_id",
  workspace_runtime_services: "issue_id",
  execution_workspace_runtime_leases: "owner_issue_id",
  tool_runtime_slots: "issue_id",
  execution_workspace_repositories: "requested_by_issue_id",
  execution_workspace_restore_points: "source_issue_id",
  // Upstream's snapshot ledger has no issue column; its source run ties it to the issue.
  execution_workspace_snapshots: "source_run_id",
  sandbox_creation_operations: "issue_id",
  issue_work_products: "issue_id",
};

/** The close audit's view of a measurement: the proof used, the ruling, and for a worktree the binding, base and probe result. */
export function noRepositoryLandingAuditDetails(measurement: NoRepositoryLandingMeasurement) {
  if (measurement.proof === "never_had_execution_workspace") {
    return {
      proof: measurement.proof,
      rulingDocumentId: measurement.ruling.documentId,
      rulingRevisionNumber: measurement.ruling.revisionNumber,
      projectId: null,
      projectWorkspaceId: null,
      executionWorkspaceId: null,
      creationSnapshot: measurement.creationSnapshot ?? "not_recorded",
      checkedRecords: [...NO_WORKSPACE_HISTORY_RECORDS],
    };
  }
  return {
    proof: measurement.proof,
    rulingDocumentId: measurement.ruling.documentId,
    rulingRevisionNumber: measurement.ruling.revisionNumber,
    executionWorkspaceId: measurement.executionWorkspaceId,
    projectWorkspaceId: measurement.workspaceProjectWorkspaceId,
    repository: measurement.repository,
    baseBranch: measurement.baseBranch,
    probe: {
      result: "clean_and_level_with_base",
      branch: measurement.probe.branch,
      headSha: measurement.probe.headSha,
      worktreePath: measurement.probe.worktreePath,
      comparedTips: measurement.probe.comparedTips,
    },
  };
}

// Repository evidence a no-repository declaration must not carry: a close that
// claims no repository landing while citing a PR, a commit, a ref or a GitHub
// URL is citing somebody's repository work as its own record.
function citedRepositoryEvidence(text: string): string | null {
  return detectEvidence(text, "prose")?.label ?? null;
}

// A ruling that opens with one of these words, or says nothing else, is a
// placeholder, not a ruling ("TODO placeholder" closed a card in release
// assurance's run).
const PLACEHOLDER_RULING_WORDS: ReadonlySet<string> = new Set([
  "todo", "tbd", "tba", "fixme", "xxx", "placeholder", "wip", "lorem", "ipsum", "na",
]);
const MIN_SUBSTANTIVE_RULING_WORDS = 3;

function placeholderRulingReason(body: string): string | null {
  const words = body.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  if (words.length > 0 && PLACEHOLDER_RULING_WORDS.has(words[0]!)) {
    return `it opens with the placeholder "${words[0]}"`;
  }
  const substantive = words.filter((word) => word.length > 1 && !PLACEHOLDER_RULING_WORDS.has(word));
  return substantive.length < MIN_SUBSTANTIVE_RULING_WORDS
    ? `it has fewer than ${MIN_SUBSTANTIVE_RULING_WORDS} words that are not placeholders`
    : null;
}

function noRepositoryRefusal(reason: string, remedy?: string): NoRepositoryLandingRefusal {
  return { ok: false, reason: `Tier 1 "${NO_REPOSITORY_LANDING_TOKEN}" ${reason}`, ...(remedy === undefined ? {} : { remedy }) };
}

/** Everything the close rests on that the database holds; `probe` aside, the measurement. */
export type NoRepositoryLandingRecord = Omit<
  NoRepositoryLandingWorktreeMeasurement,
  "proof" | "probe" | "recoverySourceIssueId" | "permittedSourceCard"
> & {
  identifier: string;
  projectId: string;
  repositoryLocation: NonNullable<ReturnType<typeof parseRepoUrl>>;
  /** Branch names registered to other issues' execution workspaces in this project. */
  attributedBranches: string[];
};

type NoRepositoryLandingRead =
  | NoRepositoryLandingRefusal
  | { ok: true; proof: "isolated_worktree"; record: NoRepositoryLandingRecord }
  | { ok: true; proof: "never_had_execution_workspace"; ruling: NoRepositoryLandingRuling; creationSnapshot: "recorded" | "not_recorded" };

const NO_WORKSPACE_REFUSAL_REASON = "requires this issue's own execution workspace.";

/**
 * SUP-24547: the one detector for repository work in a card's text. It is
 * applied to every text surface the card ever had: the current title and
 * description, every recorded change of them, every comment, every revision
 * of every document, every string in the card's audit rows and every work
 * product. It matches pull and merge requests in any form (a number, a URL of
 * GitHub, GitLab, Bitbucket or Azure DevOps, a bare `owner/repo#N`), any URL
 * or SSH address of a code host, and Git refs.
 */
function repositoryReference(text: string | null | undefined): string | null {
  if (!text) return null;
  return detectEvidence(text, "prose")?.label ?? null;
}

function forEachJsonEntry(value: unknown, visit: (key: string | null, value: unknown) => boolean): boolean {
  if (Array.isArray(value)) return value.some((item) => visit(null, item) || forEachJsonEntry(item, visit));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).some(([key, item]) => visit(key, item) || forEachJsonEntry(item, visit));
  }
  return false;
}

function jsonRepositoryReference(value: unknown): string | null {
  if (typeof value === "string") return repositoryReference(value);
  let found: string | null = null;
  forEachJsonEntry(value, (_key, item) => {
    if (typeof item === "string") found = repositoryReference(item);
    return found !== null;
  });
  return found;
}


function namesWorkspace(value: unknown): boolean {
  return detectEvidence(value, "machine")?.arm === "key";
}


// The audit actions a card with no project and no workspace can carry: its
// creation, plain field edits, comments, documents, reads, and the close
// guard's own rows. Any other action refuses.
const NO_WORKSPACE_ALLOWED_ACTIVITY_ACTIONS: ReadonlySet<string> = new Set([
  "issue.created",
  "issue.created_without_parent",
  "issue.updated",
  "issue.comment_added",
  // A tombstoned comment keeps its row with `deletedAt`, and that row refuses
  // below. Hard comment removals (`issue.comment_cancelled`,
  // `issue.queued_comment_discarded`) are not allowed and refuse here.
  "issue.comment_deleted",
  "issue.document_created",
  "issue.document_updated",
  "issue.read_marked",
  "issue.done_transition_refused",
  "issue.done_transition_guard_skipped",
  "issue.done_tier_declaration_skipped",
  "issue.done_transition_tier1_close",
  // Slice-1 observation only. A later no-repository scan must not treat the
  // measurement row as repository evidence or as a new refusal.
  "issue.board_close_shadow",
  "issue.document_locked",
  "issue.document_unlocked",
  "issue.checked_out",
  "issue.released",
  "issue.checkout_lock_adopted",
  "issue.successful_run_handoff_required",
  "issue.workspace_preflight_blocked",
  "issue.done_transition_no_repository_landing_verified",
  "issue.done_transition_exclusion_below_threshold",
]);

// The fields an `issue.updated` row may record as changed. Any other changed
// field (a project, a workspace, a parent, a delivery classification, ...)
// refuses.
const NO_WORKSPACE_ALLOWED_CHANGED_FIELDS: ReadonlySet<string> = new Set([
  "status",
  "priority",
  "title",
  "description",
  "assigneeAgentId",
  "assigneeUserId",
  "labelIds",
  "blockedByIssueIds",
  "startedAt",
  "completedAt",
  "cancelledAt",
  "checkoutRunId",
  "executionRunId",
  "executionAgentNameKey",
  "executionLockedAt",
  "statusVersion",
]);

// `buildIssueChanges` keeps at most this many characters of a changed title or
// description; a longer value is unreadable history.
const RECORDED_CHANGE_TEXT_LIMIT = 200;

function activityRowRefusal(action: string, details: unknown): NoRepositoryLandingRefusal | null {
  if (!NO_WORKSPACE_ALLOWED_ACTIVITY_ACTIONS.has(action)) return noRepositoryRefusal(NO_WORKSPACE_REFUSAL_REASON);
  if (namesWorkspace(details)) return noRepositoryRefusal(NO_WORKSPACE_REFUSAL_REASON);
  const record = details !== null && typeof details === "object" ? (details as Record<string, unknown>) : {};
  if (action === "issue.updated") {
    const changes = record.changes;
    if (changes !== undefined && (changes === null || typeof changes !== "object")) {
      return noRepositoryRefusal(NO_WORKSPACE_REFUSAL_REASON);
    }
    // A plugin host's issues.update records the requested `patch` and no old
    // value. The presence of any key outside the allow-list refuses even when
    // its value is null (a stripped project), and a text rewrite whose earlier
    // value is not recorded is unreadable history. A row with neither
    // `changes` nor `patch` records nothing about what changed.
    const patch = record.patch;
    if (patch !== undefined && (patch === null || typeof patch !== "object" || Array.isArray(patch))) {
      return noRepositoryRefusal(NO_WORKSPACE_REFUSAL_REASON);
    }
    if (changes === undefined && patch === undefined) return noRepositoryRefusal(NO_WORKSPACE_REFUSAL_REASON);
    for (const field of Object.keys((patch ?? {}) as Record<string, unknown>)) {
      if (!NO_WORKSPACE_ALLOWED_CHANGED_FIELDS.has(field)) return noRepositoryRefusal(NO_WORKSPACE_REFUSAL_REASON);
      if (field === "title" || field === "description") {
        return noRepositoryRefusal(
          "cannot be declared on an issue whose title or description was rewritten without a recorded earlier value: the earlier text can no longer be checked for repository work.",
        );
      }
    }
    for (const [field, change] of Object.entries((changes ?? {}) as Record<string, unknown>)) {
      if (!NO_WORKSPACE_ALLOWED_CHANGED_FIELDS.has(field)) return noRepositoryRefusal(NO_WORKSPACE_REFUSAL_REASON);
      const changeRecord = change !== null && typeof change === "object" ? (change as Record<string, unknown>) : null;
      if ((field === "title" || field === "description") && (changeRecord === null || !Object.hasOwn(changeRecord, "from"))) {
        return noRepositoryRefusal(
          "cannot be declared on an issue whose title or description was rewritten without a recorded earlier value: the earlier text can no longer be checked for repository work.",
        );
      }
      const { from, to } = (changeRecord ?? {}) as { from?: unknown; to?: unknown };
      if ([from, to].some((value) => typeof value === "string" && Array.from(value).length >= RECORDED_CHANGE_TEXT_LIMIT)) {
        return noRepositoryRefusal(
          "cannot be declared on an issue whose recorded title or description history is truncated: the earlier text can no longer be checked for repository work.",
        );
      }
    }
  }
  const reference = jsonRepositoryReference(details);
  if (reference) {
    return noRepositoryRefusal(`cannot be declared on an issue whose history cites repository work (${reference}).`);
  }
  return null;
}

/**
 * SUP-24547: the closed-world proof that a card with no project and no
 * workspace never had one and carries no repository work. The pointers on the
 * issue row are writable by its assignee, and its text can be edited or
 * deleted, so the proof reads what the server keeps and what cannot be
 * scrubbed: every row tied to the card in a table that can name a workspace;
 * every run whose context names the card by id or identifier under any key;
 * every audit row of the card, against an allow-list of actions and changed
 * fields; every comment (a deleted one refuses, its text is gone); every
 * revision of every document; and the current title and description. A row of
 * a kind the allow-list does not name, or text that cannot be read in full,
 * refuses.
 */
function creationSnapshotComplete(details: unknown): boolean {
  if (details === null || typeof details !== "object" || Array.isArray(details)) return false;
  const record = details as Record<string, unknown>;
  return Object.hasOwn(record, "projectId") && Object.hasOwn(record, "projectWorkspaceId") && Object.hasOwn(record, "description");
}

async function creationSnapshotState(db: Db, issue: { id: string; companyId: string }): Promise<"recorded" | "not_recorded"> {
  const rows = await db
    .select({ details: activityLog.details })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, issue.companyId),
      eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, issue.id),
      eq(activityLog.action, "issue.created"),
    ));
  return rows.length > 0 && rows.every((row) => creationSnapshotComplete(row.details)) ? "recorded" : "not_recorded";
}

const NO_WORKSPACE_EVENT_ROW_LIMIT = 2000;
const NO_WORKSPACE_EVENT_BYTE_LIMIT = 32 * 1024 * 1024;

async function noWorkspaceHistoryRefusal(
  db: Db,
  issue: { id: string; companyId: string; identifier: string },
): Promise<NoRepositoryLandingRefusal | null> {
  const referencing = await db.execute(sql`
    select 1 from ${executionWorkspaces} where ${executionWorkspaces.companyId} = ${issue.companyId} and ${executionWorkspaces.sourceIssueId} = ${issue.id}
    union all select 1 from ${workspaceOperations} where ${workspaceOperations.companyId} = ${issue.companyId} and ${workspaceOperations.issueId} = ${issue.id}
    union all select 1 from ${environmentLeases} where ${environmentLeases.companyId} = ${issue.companyId} and ${environmentLeases.issueId} = ${issue.id}
    union all select 1 from ${workspaceRuntimeServices} where ${workspaceRuntimeServices.companyId} = ${issue.companyId} and ${workspaceRuntimeServices.issueId} = ${issue.id}
    union all select 1 from ${executionWorkspaceRuntimeLeases} where ${executionWorkspaceRuntimeLeases.companyId} = ${issue.companyId} and ${executionWorkspaceRuntimeLeases.ownerIssueId} = ${issue.id}
    union all select 1 from ${toolRuntimeSlots} where ${toolRuntimeSlots.companyId} = ${issue.companyId} and ${toolRuntimeSlots.issueId} = ${issue.id}
    union all select 1 from ${executionWorkspaceRepositories} where ${executionWorkspaceRepositories.companyId} = ${issue.companyId} and ${executionWorkspaceRepositories.requestedByIssueId} = ${issue.id}
    union all select 1 from ${executionWorkspaceRestorePoints} where ${executionWorkspaceRestorePoints.companyId} = ${issue.companyId} and ${executionWorkspaceRestorePoints.sourceIssueId} = ${issue.id}
    union all select 1 from ${sandboxCreationOperations} where ${sandboxCreationOperations.companyId} = ${issue.companyId} and ${sandboxCreationOperations.issueId} = ${issue.id}
    union all select 1 from ${executionWorkspaceSnapshots} inner join ${heartbeatRuns}
      on ${heartbeatRuns.id} = ${executionWorkspaceSnapshots.sourceRunId} and ${heartbeatRuns.companyId} = ${executionWorkspaceSnapshots.companyId}
      where ${executionWorkspaceSnapshots.companyId} = ${issue.companyId}
        and (${heartbeatRuns.nativeIssueId} = ${issue.id} or ${heartbeatRuns.issueId} = ${issue.id})
    union all select 1 from ${issueWorkProducts} where ${issueWorkProducts.companyId} = ${issue.companyId} and ${issueWorkProducts.issueId} = ${issue.id}
      and (${issueWorkProducts.projectId} is not null or ${issueWorkProducts.executionWorkspaceId} is not null)
    limit 1
  `);
  if ((referencing as unknown as unknown[]).length > 0) return noRepositoryRefusal(NO_WORKSPACE_REFUSAL_REASON);

  const runs = await db
    .select()
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, issue.companyId),
        or(
          eq(heartbeatRuns.nativeIssueId, issue.id),
          and(
            isNull(heartbeatRuns.nativeIssueId),
            or(
              sql`strpos(${heartbeatRuns.contextSnapshot}::text, ${issue.id}) > 0`,
              sql`jsonb_path_exists(${heartbeatRuns.contextSnapshot}, 'strict $.** ? (@ == $ref)', jsonb_build_object('ref', ${issue.identifier}::text))`,
            ),
          ),
        ),
      ),
    );
  const runIds = runs.map((run) => run.id);
  const eventScope = and(eq(heartbeatRunEvents.companyId, issue.companyId), inArray(heartbeatRunEvents.runId, runIds));
  if (runIds.length > 0) {
    const [eventSize] = await db
      .select({
        rows: sql<number>`count(*)::int`,
        bytes: sql<number>`coalesce(sum(octet_length(to_jsonb(${heartbeatRunEvents})::text)), 0)::float8`,
      })
      .from(heartbeatRunEvents)
      .where(eventScope);
    if ((eventSize?.rows ?? 0) > NO_WORKSPACE_EVENT_ROW_LIMIT || (eventSize?.bytes ?? 0) > NO_WORKSPACE_EVENT_BYTE_LIMIT) {
      return noRepositoryRefusal("cannot be declared on an issue whose run events exceed the scan size budget.");
    }
  }
  const events = runIds.length === 0
    ? []
    : await db.select().from(heartbeatRunEvents).where(eventScope).limit(NO_WORKSPACE_EVENT_ROW_LIMIT);
  const receipts = await db
    .select()
    .from(issueDeliveryReceipts)
    .where(and(eq(issueDeliveryReceipts.companyId, issue.companyId), eq(issueDeliveryReceipts.sourceIssueId, issue.id)));
  const issueRow = await db.select().from(issues).where(eq(issues.id, issue.id)).then((rows) => rows[0] ?? null);
  const nativeResults = await db
    .select()
    .from(nativeRunResults)
    .where(and(eq(nativeRunResults.companyId, issue.companyId), eq(nativeRunResults.issueId, issue.id)));
  const surfaces: unknown[] = [...runs, ...events, ...receipts, ...nativeResults];
  if (issueRow) surfaces.push({ billingCode: issueRow.billingCode, executionPolicy: issueRow.executionPolicy });
  if (surfaces.some((surface) => detectEvidence(surface, "machine") !== null)) {
    return noRepositoryRefusal(NO_WORKSPACE_REFUSAL_REASON);
  }

  const activity = await db
    .select({ action: activityLog.action, details: activityLog.details })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, issue.companyId),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, issue.id),
      ),
    );
  for (const row of activity) {
    const refusal = activityRowRefusal(row.action, row.details);
    if (refusal) return refusal;
  }
  const created = activity.filter((row) => row.action === "issue.created");
  const projectAbsentNow = issueRow?.projectId == null && issueRow?.projectWorkspaceId == null;
  const creationUnknown = created.length === 0 || created.some((row) => !creationSnapshotComplete(row.details));
  if (!projectAbsentNow && creationUnknown) {
    return noRepositoryRefusal(
      "cannot be declared on an issue whose creation snapshot is unknown: issue.created did not record projectId, projectWorkspaceId and description.",
    );
  }

  if (projectAbsentNow) {
    const affectedIssue = sql<boolean>`${activityLog.details} -> 'affectedIssues' @> ${JSON.stringify([{ issueId: issue.id }])}::jsonb`;
    const [deletedBinding] = await db
      .select({ affectedIssue })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, issue.companyId),
          eq(activityLog.entityType, "project"),
          inArray(activityLog.action, ["project.deleted", "project.workspace_deleted"]),
          or(
            affectedIssue,
            creationUnknown && issueRow?.executionWorkspaceId == null
              ? sql`${activityLog.details} -> 'affectedTruncated' = 'true'::jsonb`
              : undefined,
          ),
        ),
      )
      .limit(1);
    if (deletedBinding) {
      if (deletedBinding.affectedIssue) return noRepositoryRefusal(NO_WORKSPACE_REFUSAL_REASON);
      return noRepositoryRefusal(
        "cannot be declared because a project or workspace deletion in this company exceeded the audit cap: the incomplete audit cannot rule out a former binding for this issue.",
        "Fix what the refusal names, or retry if it says the worktree or the remote could not be verified; " +
          "keep the issue record_only and close again; the board close path stays available.",
      );
    }
  }

  const mention = await db
    .select({ objectType: externalObjectMentions.objectType, providerKey: externalObjectMentions.providerKey })
    .from(externalObjectMentions)
    .where(and(eq(externalObjectMentions.companyId, issue.companyId), eq(externalObjectMentions.sourceIssueId, issue.id)))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (mention) {
    return noRepositoryRefusal(
      `cannot be declared on an issue that mentions an external object (${mention.providerKey} ${mention.objectType}).`,
    );
  }

  const products = await db
    .select({
      type: issueWorkProducts.type,
      url: issueWorkProducts.url,
      externalId: issueWorkProducts.externalId,
      title: issueWorkProducts.title,
      summary: issueWorkProducts.summary,
      metadata: issueWorkProducts.metadata,
    })
    .from(issueWorkProducts)
    .where(and(eq(issueWorkProducts.companyId, issue.companyId), eq(issueWorkProducts.issueId, issue.id)));
  const repositoryProduct = products.find(
    (product) =>
      !NON_REPOSITORY_WORK_PRODUCT_TYPES.has(product.type) ||
      jsonRepositoryReference([product.url, product.externalId, product.title, product.summary, product.metadata]) !== null,
  );
  if (repositoryProduct) {
    return noRepositoryRefusal(
      `cannot be declared on an issue that records a repository work product (${repositoryProduct.type}).`,
    );
  }

  const comments = await db
    .select({ body: issueComments.body, deletedAt: issueComments.deletedAt })
    .from(issueComments)
    .where(and(eq(issueComments.companyId, issue.companyId), eq(issueComments.issueId, issue.id)));
  if (comments.some((comment) => comment.deletedAt !== null)) {
    return noRepositoryRefusal(
      "cannot be declared on an issue with a deleted comment: its text can no longer be checked for repository work.",
    );
  }
  const card = await db
    .select({ title: issues.title, description: issues.description })
    .from(issues)
    .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
    .then((rows) => rows[0] ?? null);
  const revisions = await db
    .select({ body: documentRevisions.body, title: documents.title, latestBody: documents.latestBody })
    .from(issueDocuments)
    .innerJoin(documents, and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, issue.companyId)))
    .leftJoin(
      documentRevisions,
      and(eq(documentRevisions.documentId, documents.id), eq(documentRevisions.companyId, issue.companyId)),
    )
    .where(and(eq(issueDocuments.companyId, issue.companyId), eq(issueDocuments.issueId, issue.id)));
  const texts = [
    card?.title,
    card?.description,
    ...comments.map((comment) => comment.body),
    ...revisions.flatMap((revision) => [revision.body, revision.title, revision.latestBody]),
  ];
  for (const text of texts) {
    const reference = repositoryReference(text);
    if (reference) {
      return noRepositoryRefusal(`cannot be declared on an issue whose thread cites repository work (${reference}).`);
    }
  }
  if (issueRow) {
    const census = await scanCardEvidence(db, {
      id: issue.id,
      companyId: issue.companyId,
      identifier: issue.identifier,
      createdAt: issueRow.createdAt,
    }, runIds);
    if (census) {
      return noRepositoryRefusal(
        `cannot be declared on an issue whose ${census.table} row carries unread workspace or repository evidence (${census.label}).`,
      );
    }
  }
  return null;
}

// Work product types that carry no repository deliverable by themselves.
const NON_REPOSITORY_WORK_PRODUCT_TYPES: ReadonlySet<string> = new Set(["artifact", "document"]);

/**
 * SUP-24547: whether a ruling author is a board member of this company: a
 * user with an active, non-viewer membership in it. An instance admin with no
 * membership is not accepted. Agents are not accepted as authors of a ruling
 * for a card with no workspace: an assignee can rewrite the card's execution
 * policy, so a "named reviewer" read from it is not independent of the closer.
 */
async function isBoardMemberOfCompany(db: Db, companyId: string, userId: string): Promise<boolean> {
  const membership = await db
    .select({ role: companyMemberships.membershipRole })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
      ),
    )
    .then((rows) => rows[0] ?? null);
  return membership !== null && membership.role !== "viewer";
}

interface EntryRulingOptions {
  /** SUP-24547: every author of every revision must be a board user of this company. */
  boardAuthorsOnly?: boolean;
  /** Lock the ruling and its link until the status write commits, so it cannot be replaced under the close. */
  lock?: boolean;
}

/**
 * The ruling: exactly the "entry-ruling" document linked to THIS issue in
 * THIS company, with a substantive body, and no revision of it written by
 * the closing actor.
 */
async function readEntryRuling(
  db: Db,
  issue: NoRepositoryLandingSubject,
  closingActor: DoneTierClosingActor,
  options: EntryRulingOptions = {},
): Promise<NoRepositoryLandingRefusal | { ok: true; ruling: NoRepositoryLandingRuling }> {
  const rulingQuery = db
    .select({
      documentId: documents.id,
      latestBody: documents.latestBody,
      latestRevisionNumber: documents.latestRevisionNumber,
      updatedAt: documents.updatedAt,
      createdByAgentId: documents.createdByAgentId,
      createdByUserId: documents.createdByUserId,
      updatedByAgentId: documents.updatedByAgentId,
      updatedByUserId: documents.updatedByUserId,
    })
    .from(issueDocuments)
    .innerJoin(
      documents,
      and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, issue.companyId)),
    )
    .where(
      and(
        eq(issueDocuments.companyId, issue.companyId),
        eq(issueDocuments.issueId, issue.id),
        eq(issueDocuments.key, ENTRY_RULING_DOCUMENT_KEY),
      ),
    );
  const ruling = await (options.lock ? rulingQuery.for("update") : rulingQuery).then((rows) => rows[0] ?? null);
  if (!ruling || ruling.latestBody.trim().length === 0) {
    return noRepositoryRefusal(`requires a non-empty "${ENTRY_RULING_DOCUMENT_KEY}" document on this issue.`);
  }
  const placeholder = placeholderRulingReason(ruling.latestBody);
  if (placeholder) {
    return noRepositoryRefusal(
      `requires an "${ENTRY_RULING_DOCUMENT_KEY}" document that states a ruling; this one is a placeholder (${placeholder}).`,
    );
  }
  const revisions = await db
    .select({ agentId: documentRevisions.createdByAgentId, userId: documentRevisions.createdByUserId })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.companyId, issue.companyId),
        eq(documentRevisions.documentId, ruling.documentId),
      ),
    );
  const authors = [
    { agentId: ruling.createdByAgentId, userId: ruling.createdByUserId },
    { agentId: ruling.updatedByAgentId, userId: ruling.updatedByUserId },
    ...revisions,
  ];
  if (revisions.length === 0 || authors.some((author) => !author.agentId && !author.userId)) {
    return noRepositoryRefusal(
      `requires an "${ENTRY_RULING_DOCUMENT_KEY}" document whose every revision has a recorded author.`,
    );
  }
  if (
    authors.some(
      (author) =>
        (closingActor.agentId !== null && author.agentId === closingActor.agentId) ||
        (closingActor.userId !== null && author.userId === closingActor.userId),
    )
  ) {
    return noRepositoryRefusal(
      `requires an "${ENTRY_RULING_DOCUMENT_KEY}" document written by someone other than the closing actor; the closer wrote at least one revision of it.`,
    );
  }
  if (options.boardAuthorsOnly) {
    for (const author of authors) {
      if (author.agentId || !author.userId || !(await isBoardMemberOfCompany(db, issue.companyId, author.userId))) {
        return noRepositoryRefusal(
          `requires an "${ENTRY_RULING_DOCUMENT_KEY}" document whose every revision was written by a board member of this company ` +
            "(an active, non-viewer member) when the issue has no execution workspace.",
        );
      }
    }
  }
  return {
    ok: true,
    ruling: {
      documentId: ruling.documentId,
      revisionNumber: ruling.latestRevisionNumber,
      revisionCount: revisions.length,
      updatedAt: ruling.updatedAt.toISOString(),
    },
  };
}

/** Foreign repository evidence recorded on the issue itself. */
async function linkedRepositoryWorkRefusal(
  db: Db,
  issue: NoRepositoryLandingSubject,
): Promise<NoRepositoryLandingRefusal | null> {
  const linkedPrs = await resolveLinkedPullRequestsWithState(db, issue.companyId, issue.id, { includeDrafts: true });
  if (linkedPrs.length > 0) {
    return noRepositoryRefusal(
      `cannot be declared on an issue that links pull requests (${linkedPrs.map((pr) => pr.displayName).join(", ")}).`,
    );
  }
  const pullRequestProducts = await readPullRequestWorkProductLinks(db, issue);
  if (pullRequestProducts.some((product) => product.kind !== "foreign")) {
    return noRepositoryRefusal("cannot be declared on an issue that records a pull request work product.");
  }
  return null;
}

/**
 * The database half of the proof: classification, closer, workspace kind and
 * binding, base, ruling and linked pull requests. Reads only; runs no Git and
 * makes no network call, so the status write can repeat it under the row lock.
 *
 * SUP-24547: a card with no project, no project workspace and no execution
 * workspace, that the control plane shows never had one, rests on the
 * independent ruling and the absence of linked pull requests alone; there is
 * no worktree to probe. Every other card without an execution workspace keeps
 * the refusal below unchanged.
 */
async function readNoRepositoryLandingRecord(
  db: Db,
  issue: NoRepositoryLandingSubject,
  closingActor: DoneTierClosingActor | null,
  options: { lockRuling?: boolean } = {},
): Promise<NoRepositoryLandingRead> {
  if (issue.deliveryRequirement !== "record_only") {
    return noRepositoryRefusal("is accepted only on a record_only issue.", REPOSITORY_DELIVERY_RECLASSIFY_REMEDY);
  }
  if (!closingActor || (!closingActor.agentId && !closingActor.userId)) {
    return noRepositoryRefusal("is accepted only through PATCH /api/issues/{id} by an identified closing actor.");
  }
  if (!issue.identifier) {
    return noRepositoryRefusal("requires an issue identifier to tie the worktree's branch to this issue.");
  }
  if (!issue.executionWorkspaceId) {
    if (issue.projectId !== null || issue.projectWorkspaceId !== null) {
      return noRepositoryRefusal(NO_WORKSPACE_REFUSAL_REASON);
    }
    const history = await noWorkspaceHistoryRefusal(db, { id: issue.id, companyId: issue.companyId, identifier: issue.identifier });
    if (history) return history;
    const ruling = await readEntryRuling(db, issue, closingActor, {
      boardAuthorsOnly: true,
      lock: options.lockRuling === true,
    });
    if (!ruling.ok) return ruling;
    const linkedWork = await linkedRepositoryWorkRefusal(db, issue);
    if (linkedWork) return linkedWork;
    return {
      ok: true,
      proof: "never_had_execution_workspace",
      ruling: ruling.ruling,
      creationSnapshot: await creationSnapshotState(db, issue),
    };
  }

  const workspace = await db
    .select({
      sourceIssueId: executionWorkspaces.sourceIssueId,
      projectId: executionWorkspaces.projectId,
      projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
      mode: executionWorkspaces.mode,
      strategyType: executionWorkspaces.strategyType,
      providerType: executionWorkspaces.providerType,
      providerRef: executionWorkspaces.providerRef,
      cwd: executionWorkspaces.cwd,
    })
    .from(executionWorkspaces)
    .where(
      and(
        eq(executionWorkspaces.id, issue.executionWorkspaceId),
        eq(executionWorkspaces.companyId, issue.companyId),
      ),
    )
    .then((rows) => rows[0] ?? null);
  if (!workspace || workspace.sourceIssueId !== issue.id) {
    return noRepositoryRefusal("requires an execution workspace this issue owns in this company.");
  }
  // Workspace-kind allowlist: only the server-provisioned, per-issue isolated
  // git worktree. mode, strategyType and providerType are set at provisioning
  // and are not writable through PATCH /api/execution-workspaces/{id}.
  if (
    workspace.mode !== "isolated_workspace" ||
    workspace.strategyType !== "git_worktree" ||
    workspace.providerType !== "git_worktree"
  ) {
    return noRepositoryRefusal(
      `requires this issue's own isolated git worktree; this workspace is ${workspace.mode}/${workspace.strategyType}/${workspace.providerType}.`,
    );
  }
  if (!workspace.projectWorkspaceId) {
    return noRepositoryRefusal("requires the workspace's project workspace to name the default branch.");
  }
  if (!workspace.projectId) {
    return noRepositoryRefusal("requires the execution workspace to belong to a project.");
  }
  const projectWorkspace = await db
    .select({
      defaultRef: projectWorkspaces.defaultRef,
      repoRef: projectWorkspaces.repoRef,
      repoUrl: projectWorkspaces.repoUrl,
    })
    .from(projectWorkspaces)
    .where(
      and(
        eq(projectWorkspaces.id, workspace.projectWorkspaceId),
        eq(projectWorkspaces.companyId, issue.companyId),
        eq(projectWorkspaces.projectId, workspace.projectId),
      ),
    )
    .then((rows) => rows[0] ?? null);
  const baseBranch = normalizeBaseBranch(projectWorkspace?.defaultRef ?? projectWorkspace?.repoRef ?? null);
  const repoRef = normalizeBaseBranch(projectWorkspace?.repoRef ?? null);
  if (!baseBranch) {
    return noRepositoryRefusal("requires the project workspace to name its default branch.");
  }

  const ruling = await readEntryRuling(db, issue, closingActor, { lock: options.lockRuling });
  if (!ruling.ok) return ruling;
  const linkedWork = await linkedRepositoryWorkRefusal(db, issue);
  if (linkedWork) return linkedWork;

  const recordedWorktreePath = workspace.providerRef ?? workspace.cwd;
  if (!recordedWorktreePath) {
    return noRepositoryRefusal("requires the workspace to record its worktree path.");
  }

  // The base is the default branch on GitHub, reached through the project's
  // repository URL and the company credential: neither is writable by an agent
  // through its workspace, unlike every ref in the managed checkout. With no
  // such base the form refuses.
  const repositoryLocation = parseRepoUrl(projectWorkspace?.repoUrl ?? null);
  if (!repositoryLocation) {
    return noRepositoryRefusal("requires the project workspace to name a GitHub repository to measure the default branch against.");
  }
  // Branches registered to ANOTHER issue's execution workspace in this company
  // and project belong to that card (branchName is board-only for agents);
  // the probe refuses every other branch that is neither this card's nor one
  // of the project's own branches.
  const attributedBranches = await db
    .selectDistinct({ branchName: executionWorkspaces.branchName })
    .from(executionWorkspaces)
    .where(
      and(
        eq(executionWorkspaces.companyId, issue.companyId),
        eq(executionWorkspaces.projectId, workspace.projectId),
        isNotNull(executionWorkspaces.sourceIssueId),
        ne(executionWorkspaces.sourceIssueId, issue.id),
        isNotNull(executionWorkspaces.branchName),
      ),
    )
    .then((rows) => rows.map((row) => row.branchName!).sort());
  return {
    ok: true,
    proof: "isolated_worktree",
    record: {
      identifier: issue.identifier,
      projectId: workspace.projectId,
      executionWorkspaceId: issue.executionWorkspaceId,
      issueProjectWorkspaceId: issue.projectWorkspaceId ?? null,
      workspaceProjectWorkspaceId: workspace.projectWorkspaceId,
      recordedWorktreePath,
      repository: `${repositoryLocation.hostname}/${repositoryLocation.owner}/${repositoryLocation.repo}`,
      repositoryLocation,
      attributedBranches,
      baseBranch,
      repoRef,
      ruling: ruling.ruling,
    },
  };
}

/** Shared database predicates only; review admission does not evaluate a Tier
 * declaration and cannot create a terminal-close fact. */
export async function readNoRepositoryReviewEntryRecord(
  db: Db,
  issue: NoRepositoryLandingSubject,
  actor: DoneTierClosingActor,
): Promise<NoRepositoryLandingRead> {
  return readNoRepositoryLandingRecord(db, issue, actor, { lockRuling: true });
}

/**
 * The repository's own default branch, read from GitHub (never from the
 * managed checkout's origin/HEAD, which an agent worktree can write). Null when
 * it cannot be read: a failed request, a non-OK answer or no default_branch.
 */
async function readGitHubDefaultBranch(
  hostname: string,
  owner: string,
  repo: string,
  token: string,
): Promise<string | null> {
  try {
    const response = await ghFetch(
      `${gitHubApiBase(hostname)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      {
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "paperclip-done-transition-guard",
          "x-github-api-version": "2022-11-28",
          authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(GITHUB_BASE_COMPARE_TIMEOUT_MS),
      },
    );
    if (!response.ok) return null;
    const repository = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const branch = repository?.default_branch;
    return typeof branch === "string" && branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
}

/**
 * SUP-25717: one live default-branch read per guard evaluation, shared by every
 * merged-PR count. A merged PR counts only against the branch GitHub reports
 * now, never against the workspace's stored base ref, which can be stale.
 */
function liveDefaultBranchReader(
  hostname: string,
  owner: string,
  repo: string,
  token: string,
): () => Promise<string | null> {
  let read: Promise<string | null> | undefined;
  return () => (read ??= readGitHubDefaultBranch(hostname, owner, repo, token));
}

/** The full proof: the database record, then the hardened probe against the remote base. */
async function verifyNoRepositoryLanding(
  db: Db,
  issue: NoRepositoryLandingSubject,
  closingActor: DoneTierClosingActor | null,
): Promise<NoRepositoryLandingVerdict> {
  const read = await readNoRepositoryLandingRecord(db, issue, closingActor);
  if (!read.ok) return read;
  if (read.proof === "never_had_execution_workspace") {
    return { ok: true, measurement: { proof: read.proof, ruling: read.ruling, creationSnapshot: read.creationSnapshot } };
  }
  const { record } = read;
  const { token } = await resolveGitHubToken(db, issue.companyId);
  if (!token) {
    return noRepositoryRefusal("requires a configured GitHub credential to measure the default branch against.");
  }
  const { hostname, owner, repo } = record.repositoryLocation;
  const githubDefaultBranch = await readGitHubDefaultBranch(hostname, owner, repo, token);
  if (!githubDefaultBranch) {
    return noRepositoryRefusal("refused: the repository's default branch could not be read from GitHub.");
  }
  const projectBranches = new Set([record.baseBranch, githubDefaultBranch]);
  if (record.repoRef) projectBranches.add(record.repoRef);
  const recoverySourceIssueId = isStrandedIssueRecoveryOriginKind(issue.originKind) ? issue.originId ?? null : null;
  let permittedSourceCard: NoRepositoryLandingWorktreeMeasurement["permittedSourceCard"] = null;
  if (recoverySourceIssueId) {
    permittedSourceCard = await db
      .select({ id: issues.id, identifier: issues.identifier })
      .from(issues)
      .where(and(eq(issues.id, recoverySourceIssueId), eq(issues.companyId, issue.companyId)))
      .then((rows) => {
        const source = rows[0];
        return source?.identifier ? { id: source.id, identifier: source.identifier } : null;
      });
  }
  const probe = await probeNoRepositoryWorktree({
    recordedWorktreePath: record.recordedWorktreePath,
    managedProjectRoot: path.dirname(
      resolveManagedProjectWorkspaceDir({ companyId: issue.companyId, projectId: record.projectId }),
    ),
    issueIdentifier: record.identifier,
    permittedOtherCardIdentifiers: permittedSourceCard ? new Set([permittedSourceCard.identifier]) : undefined,
    projectBranches,
    attributedBranches: new Set(record.attributedBranches),
    existingOtherCardIdentifiers: async (candidates) =>
      new Set(
        await db
          .select({ identifier: issues.identifier })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, issue.companyId),
              ne(issues.id, issue.id),
              inArray(issues.identifier, [...candidates]),
            ),
          )
          .then((rows) => rows.flatMap((row) => (row.identifier ? [row.identifier] : []))),
      ),
    countCommitsAheadOfBase: async (sha) => {
      const ahead = await githubCompareAheadBy(
        hostname,
        owner,
        repo,
        record.baseBranch,
        sha,
        token,
        AbortSignal.timeout(GITHUB_BASE_COMPARE_TIMEOUT_MS),
      );
      if (ahead === null) throw new Error("GitHub compare returned no ahead_by");
      return ahead;
    },
  });
  if (!probe.ok) {
    return noRepositoryRefusal(`refused: ${probe.reason}.`);
  }
  return {
    ok: true,
    measurement: {
      proof: "isolated_worktree",
      executionWorkspaceId: record.executionWorkspaceId,
      issueProjectWorkspaceId: record.issueProjectWorkspaceId,
      workspaceProjectWorkspaceId: record.workspaceProjectWorkspaceId,
      recordedWorktreePath: record.recordedWorktreePath,
      repository: record.repository,
      baseBranch: record.baseBranch,
      repoRef: record.repoRef,
      recoverySourceIssueId,
      permittedSourceCard,
      ruling: record.ruling,
      probe: {
        branch: probe.branch,
        headSha: probe.headSha,
        worktreePath: probe.worktreePath,
        commonDir: probe.commonDir,
        comparedTips: probe.comparedTips,
      },
    },
  };
}

/** What the close request itself would change alongside the status. */
export interface NoRepositoryLandingCloseRequest {
  /** The execution workspace the declaration was checked against. */
  checkedExecutionWorkspaceId: string | null;
  requestedDeliveryRequirement: unknown;
  requestedExecutionWorkspaceId: unknown;
  requestedProjectWorkspaceId: unknown;
  requestedProjectId: unknown;
  requestedTitle?: unknown;
  requestedDescription?: unknown;
}

// Neither the classification nor the workspace binding the proof rests on may
// move in the request that lands the close.
function closeRequestRefusal(
  issue: NoRepositoryLandingSubject,
  request: NoRepositoryLandingCloseRequest,
): NoRepositoryLandingRefusal | null {
  if (request.requestedDeliveryRequirement !== undefined && request.requestedDeliveryRequirement !== "record_only") {
    return noRepositoryRefusal("cannot ride a request that changes the delivery requirement away from record_only.");
  }
  const workspaceId = issue.executionWorkspaceId ?? null;
  if (
    workspaceId !== request.checkedExecutionWorkspaceId ||
    (request.requestedExecutionWorkspaceId !== undefined && request.requestedExecutionWorkspaceId !== workspaceId)
  ) {
    return noRepositoryRefusal("refused: the issue's execution workspace changed after the declaration was checked.");
  }
  if (
    request.requestedProjectWorkspaceId !== undefined &&
    request.requestedProjectWorkspaceId !== (issue.projectWorkspaceId ?? null)
  ) {
    return noRepositoryRefusal("cannot ride a request that changes the issue's project workspace.");
  }
  // SUP-24547: a card without an execution workspace closes only while it has
  // no project, so the request that lands the close may not attach one.
  if (
    workspaceId === null &&
    request.requestedProjectId !== undefined &&
    request.requestedProjectId !== (issue.projectId ?? null)
  ) {
    return noRepositoryRefusal("cannot ride a request that changes the issue's project.");
  }
  if (workspaceId === null) {
    for (const text of [request.requestedTitle, request.requestedDescription]) {
      const reference = typeof text === "string" ? repositoryReference(text) : null;
      if (reference) {
        return noRepositoryRefusal(`cannot ride a request whose title or description cites repository work (${reference}).`);
      }
    }
  }
  return null;
}

/**
 * SUP-22570: the measurement a door takes just before its status write, outside
 * any transaction. Every Git process and GitHub call of the close runs here, so
 * none runs while the write holds the issue row; the write then re-checks this
 * measurement with verifyNoRepositoryLandingAtTransition.
 */
export async function measureNoRepositoryLandingForClose(
  db: Db,
  issue: NoRepositoryLandingSubject,
  closingActor: DoneTierClosingActor,
  request: NoRepositoryLandingCloseRequest,
): Promise<NoRepositoryLandingVerdict> {
  const refusal = closeRequestRefusal(issue, request);
  if (refusal) return refusal;
  try {
    return await verifyNoRepositoryLanding(db, issue, closingActor);
  } catch (err) {
    return noRepositoryRefusal(
      `could not be verified before the close write (${err instanceof Error ? err.message : "unknown"}).`,
    );
  }
}

function rulingChangedSinceMeasurement(current: NoRepositoryLandingRuling, measured: NoRepositoryLandingRuling): boolean {
  return (
    current.documentId !== measured.documentId ||
    current.revisionNumber !== measured.revisionNumber ||
    current.revisionCount !== measured.revisionCount ||
    current.updatedAt !== measured.updatedAt
  );
}

function changedSinceMeasurement(
  record: NoRepositoryLandingRecord,
  measurement: NoRepositoryLandingWorktreeMeasurement,
): string | null {
  if (record.workspaceProjectWorkspaceId !== measurement.workspaceProjectWorkspaceId) {
    return "the execution workspace's project workspace";
  }
  if (record.recordedWorktreePath !== measurement.recordedWorktreePath) return "the recorded worktree path";
  if (
    record.repository !== measurement.repository ||
    record.baseBranch !== measurement.baseBranch ||
    record.repoRef !== measurement.repoRef
  ) {
    return "the project's repository or default branch";
  }
  if (rulingChangedSinceMeasurement(record.ruling, measurement.ruling)) {
    return `the "${ENTRY_RULING_DOCUMENT_KEY}" document`;
  }
  return null;
}

/**
 * SUP-22570 compare-and-set, inside the status write that lands the close and
 * against the row it holds `FOR UPDATE`. It makes no network call: it re-reads
 * the database half of the proof and requires it to match what was measured,
 * then re-checks the one measured worktree (index, status and ignored entries
 * on the measured branch and commit, no GitHub compare, one shared 15 s budget
 * for the whole re-check), so dirt written after the measurement refuses. Any
 * mismatch refuses, including an issue another request already closed (done or
 * cancelled).
 */
export async function verifyNoRepositoryLandingAtTransition(
  tx: Db,
  lockedIssue: NoRepositoryLandingSubject,
  closingActor: DoneTierClosingActor,
  request: NoRepositoryLandingCloseRequest,
  measurement: NoRepositoryLandingMeasurement,
): Promise<NoRepositoryLandingVerdict> {
  const refusal = closeRequestRefusal(lockedIssue, request);
  if (refusal) return refusal;
  // A racing close of the same issue already committed: one transition writes
  // one verification row, so the others refuse instead of closing it again.
  if (lockedIssue.status === "done" || lockedIssue.status === "cancelled") {
    return noRepositoryRefusal("refused: the issue's status changed after the close was measured.");
  }
  if (lockedIssue.deliveryRequirement !== "record_only") {
    return noRepositoryRefusal("is accepted only on an issue already stored as record_only at the close write.");
  }
  if (measurement.proof === "never_had_execution_workspace") {
    return verifyNoWorkspaceLandingAtTransition(tx, lockedIssue, closingActor, measurement);
  }
  if (
    (lockedIssue.executionWorkspaceId ?? null) !== measurement.executionWorkspaceId ||
    (lockedIssue.projectWorkspaceId ?? null) !== measurement.issueProjectWorkspaceId
  ) {
    return noRepositoryRefusal("refused: the issue's workspace binding changed after the close was measured.");
  }
  const recoverySourceIssueId = isStrandedIssueRecoveryOriginKind(lockedIssue.originKind)
    ? lockedIssue.originId ?? null
    : null;
  if (recoverySourceIssueId !== measurement.recoverySourceIssueId) {
    return noRepositoryRefusal("refused: the recovery source changed after the close was measured.");
  }
  if (measurement.permittedSourceCard) {
    const sourceIdentifier = await tx
      .select({ identifier: issues.identifier })
      .from(issues)
      .where(and(
        eq(issues.id, measurement.permittedSourceCard.id),
        eq(issues.companyId, lockedIssue.companyId),
      ))
      .for("update")
      .then((rows) => rows[0]?.identifier ?? null);
    if (sourceIdentifier !== measurement.permittedSourceCard.identifier) {
      return noRepositoryRefusal("refused: the recovery source identifier changed after the close was measured.");
    }
  }
  let read: NoRepositoryLandingRead;
  try {
    read = await readNoRepositoryLandingRecord(tx, lockedIssue, closingActor);
  } catch (err) {
    return noRepositoryRefusal(
      `could not be verified at the close write (${err instanceof Error ? err.message : "unknown"}).`,
    );
  }
  if (!read.ok) return read;
  if (read.proof !== "isolated_worktree") {
    return noRepositoryRefusal("refused: the issue's workspace binding changed after the close was measured.");
  }
  const changed = changedSinceMeasurement(read.record, measurement);
  if (changed) {
    return noRepositoryRefusal(`refused: ${changed} changed after the close was measured.`);
  }
  const recheck = await recheckRecordedWorktree({
    worktreePath: measurement.probe.worktreePath,
    commonDir: measurement.probe.commonDir,
    branch: measurement.probe.branch,
    headSha: measurement.probe.headSha,
    stashScope: { issueIdentifier: read.record.identifier, attributedBranches: new Set(read.record.attributedBranches) },
  });
  if (!recheck.ok) {
    return noRepositoryRefusal(`refused at the close write: ${recheck.reason}.`);
  }
  return { ok: true, measurement };
}

/**
 * SUP-24547: the compare-and-set for a close that rests on the card never
 * having had an execution workspace. Under the row lock the card must still
 * have no project, project workspace or execution workspace, the control-plane
 * records must still show none was ever attached (a run that provisioned one
 * since the measurement refuses), and the ruling must be the one measured.
 */
async function verifyNoWorkspaceLandingAtTransition(
  tx: Db,
  lockedIssue: NoRepositoryLandingSubject,
  closingActor: DoneTierClosingActor,
  measurement: NoRepositoryLandingNoWorkspaceMeasurement,
): Promise<NoRepositoryLandingVerdict> {
  if (lockedIssue.executionWorkspaceId || lockedIssue.projectWorkspaceId || lockedIssue.projectId) {
    return noRepositoryRefusal("refused: the issue's workspace binding changed after the close was measured.");
  }
  let read: NoRepositoryLandingRead;
  try {
    // The ruling and its link stay locked until this status write commits, so
    // a ruling replaced after this re-check waits for the close, not the reverse.
    read = await readNoRepositoryLandingRecord(tx, lockedIssue, closingActor, { lockRuling: true });
  } catch (err) {
    return noRepositoryRefusal(
      `could not be verified at the close write (${err instanceof Error ? err.message : "unknown"}).`,
    );
  }
  if (!read.ok) return read;
  if (read.proof !== "never_had_execution_workspace") {
    return noRepositoryRefusal("refused: the issue's workspace binding changed after the close was measured.");
  }
  if (rulingChangedSinceMeasurement(read.ruling, measurement.ruling)) {
    return noRepositoryRefusal(`refused: the "${ENTRY_RULING_DOCUMENT_KEY}" document changed after the close was measured.`);
  }
  return { ok: true, measurement };
}

async function proveNoRepositoryLanding(
  db: Db,
  issue: NoRepositoryLandingSubject,
  reason: string,
  sameRun: boolean,
  declarationText: string,
  closingActor: DoneTierClosingActor | null,
): Promise<DoneTierDeclarationResult> {
  const evidence = citedRepositoryEvidence(declarationText);
  if (evidence !== null) {
    return refuseTier1(
      `Tier 1 "${NO_REPOSITORY_LANDING_TOKEN}" declares no repository landing, but the declaration cites ${evidence}; a no-repository close carries no repository evidence.`,
    );
  }
  const otherCards = issue.identifier ? otherCardIdentifiers(declarationText, issue.identifier) : [];
  if (otherCards.length > 0) {
    return refuseTier1(
      `Tier 1 "${NO_REPOSITORY_LANDING_TOKEN}" closes ${issue.identifier}, but the declaration names another card (${otherCards.join(", ")}); a no-repository close cites no other card's branch or work.`,
    );
  }
  let verdict: NoRepositoryLandingVerdict;
  try {
    verdict = await verifyNoRepositoryLanding(db, issue, closingActor);
  } catch (err) {
    return refuseTier1(
      `Tier 1 "${NO_REPOSITORY_LANDING_TOKEN}" could not be verified at the close boundary (${err instanceof Error ? err.message : "unknown"}).`,
    );
  }
  if (!verdict.ok) return refuseTier1(verdict.reason, verdict.remedy);
  return { ...acceptTier1(reason, sameRun), landing: "noRepositoryLanding", noRepositoryMeasurement: verdict.measurement };
}

async function proveTier1Landing(
  db: Db,
  issue: {
    id: string;
    companyId: string;
    identifier: string | null;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    executionWorkspaceId?: string | null;
    deliveryRequirement?: IssueDeliveryRequirement | null;
  },
  reason: string,
  sameRun: boolean,
  declarationText: string,
  closingActor: DoneTierClosingActor | null,
): Promise<DoneTierDeclarationResult> {
  const hasLanded = new RegExp(`\\b${LANDED_AT_TIP_TOKEN}\\b`).test(reason);
  const hasDelegated = new RegExp(`\\b${LANDING_DELEGATED_TOKEN}\\b`).test(reason);
  const hasNoRepository = new RegExp(`\\b${NO_REPOSITORY_LANDING_TOKEN}\\b`).test(reason);
  if (hasNoRepository && (hasLanded || hasDelegated)) {
    return refuseTier1(
      `Tier 1 declaration names "${NO_REPOSITORY_LANDING_TOKEN}" together with another landing-state token; name exactly one.`,
    );
  }
  if (hasNoRepository) {
    return proveNoRepositoryLanding(db, issue, reason, sameRun, declarationText, closingActor);
  }
  if (hasLanded && hasDelegated) {
    return refuseTier1(
      'Tier 1 declaration names both "landed-at-tip" and "landing-delegated"; name exactly one.',
    );
  }
  if (!hasLanded && !hasDelegated) {
    return refuseTier1(
      issue.deliveryRequirement === "record_only"
        ? 'Tier 1 declaration is missing a landing-state token in <reason>; include "landed-at-tip", ' +
            `"landing-delegated" or "${NO_REPOSITORY_LANDING_TOKEN}".`
        : 'Tier 1 declaration is missing a landing-state token in <reason>; include "landed-at-tip" ' +
            'or "landing-delegated".',
    );
  }
  if (hasDelegated) return proveLandingDelegated(db, issue, reason, sameRun);
  return proveLandedAtTip(db, issue, reason, sameRun);
}

/**
 * Turn the two parsers' near-miss results into a truthful rejection message.
 * Returns null when neither tier phrase appears at all — the caller then falls
 * back to the pre-existing "declaration is missing" message, unchanged
 * (SUP-15787 case 4). Tier 2 is the primary tier, so its specific defect is
 * reported before Tier 1's.
 */
function describeTierRejection(tier2: Tier2Parse, tier1: Tier1Parse, tier2Forms: string, tier1Forms: string): string | null {
  if (tier2.kind === "not_at_line_start") {
    return (
      "A Tier 2 declaration was found but it does not begin its own line — the guard " +
      "requires the literal to start the line (no bullet, bold, quote, or leading text). " +
      `Offending line: "${tier2.offendingLine.slice(0, 200)}". ` +
      `Accepted form: ${tier2Forms} — per SUP-12693.`
    );
  }
  if (tier2.kind === "missing_evidence") {
    return (
      "A Tier 2 declaration was found but no probe evidence follows it — the line after " +
      `"${TIER_2_PREFIX}" is blank and no non-empty line follows. ` +
      `Accepted form: ${tier2Forms} — per SUP-12693.`
    );
  }
  if (tier1.kind === "not_at_line_start") {
    return (
      "A Tier 1 declaration was found but it does not begin its own line — the guard " +
      "requires the literal to start the line (no bullet, bold, quote, or leading text). " +
      `Offending line: "${tier1.offendingLine.slice(0, 200)}". ` +
      `Accepted form: ${tier1Forms} — per SUP-12693.`
    );
  }
  if (tier1.kind === "missing_suffix") {
    return (
      "A Tier 1 declaration was found but it is missing the required " +
      `"${TIER_1_SUFFIX}" suffix on the prefix line. ` +
      `Accepted form: ${tier1Forms} — per SUP-12693.`
    );
  }
  return null;
}

/**
 * SUP-24299: the Tier 1 marker "Liveness unverified." disclaims the probe that
 * a Tier 2 (live) declaration claims, so one declaration cannot carry both. The
 * Tier 2 matchers end in a catch-all (`(.+)$`), which accepted the marker as
 * part of the predicate text. Returns the refusal, or null when the Tier 2
 * evidence does not carry the marker. The check reads only the matched evidence
 * line, so a separate Tier 1 line elsewhere in the same comment is unaffected.
 */
function refuseTier2LivenessConflict(
  evidence: string,
  tier2Forms: string,
  tier1Forms: string,
): DoneTierDeclarationResult | null {
  if (!evidence.toLowerCase().includes(TIER_1_SUFFIX.toLowerCase())) {
    return null;
  }
  return {
    allowed: false,
    reason:
      `A Tier 2 declaration also carries the Tier 1 marker "${TIER_1_SUFFIX}". The two are mutually ` +
      'exclusive: "Closed at Tier 2 (live)" claims the running surface was probed, and ' +
      `"${TIER_1_SUFFIX}" says it was not. ` +
      `Accepted Tier 2 form: ${tier2Forms} — per SUP-12693.`,
    tier: null,
    skipped: false,
    skipReason: null,
    code: DONE_TRANSITION_TIER_CONFLICT_CODE,
    remedy:
      `If you probed the running surface, remove "${TIER_1_SUFFIX}" from the Tier 2 line and keep the ` +
      `probe evidence: ${tier2Forms}. If you did not probe it, do not claim Tier 2: close at Tier 1 ` +
      `with the marker as the suffix of the Tier 1 line: ${tier1Forms} — per SUP-12693.`,
  };
}

export async function evaluateDoneTierDeclaration(
  db: Db,
  issue: {
    id: string;
    companyId: string;
    identifier: string | null;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    executionWorkspaceId?: string | null;
    // SUP-22801: the card's delivery classification selects the accepted Tier 2
    // evidence grammar. Every production door passes the full issue row, so the
    // field is present on real closes; an absent field keeps the
    // repository-delivery contract (fail closed on the pre-existing grammar).
    deliveryRequirement?: IssueDeliveryRequirement | null;
  },
  accompanyingComment: string | null,
  runId: string | null,
  listComments: (issueId: string) => Promise<IssueComment[]>,
  // SUP-22570: only a door that re-runs verifyNoRepositoryLandingAtTransition
  // inside its status write passes the closer; without one the record_only
  // no-repository form refuses.
  noRepositoryLandingCloser: DoneTierClosingActor | null = null,
  // The closing agent's id, when the closer is an agent (null for human and
  // system closers). A record-only Tier 2 close by an agent must resolve to a
  // closing run or it refuses — an agent can otherwise drop the run id header
  // and skip the closing-run lifetime gate entirely.
  closingAgentId: string | null = null,
  options: DoneTierDeclarationOptions = {},
): Promise<DoneTierDeclarationResult> {
  // SUP-22801: a record_only card's primary accepted Tier 2 form is the
  // record-only live-evidence grammar (no merge head by design); the merge-head
  // form stays accepted when the card has a recorded merged work product, so
  // both are named in classification-aware refusals. Repository deliveries see
  // exactly the pre-existing form, byte for byte.
  const tier2Forms = issue.deliveryRequirement === "record_only"
    ? `${TIER2_RECORD_ONLY_FORM} or ${TIER2_FORM}`
    : `${TIER2_FORM}`;
  const fallback = (reason: string, skipped = false, skipReason: string | null = null): DoneTierDeclarationResult => ({
    allowed: true,
    reason,
    tier: null,
    skipped,
    skipReason,
  });
  const missingDeclaration = (reason: string, specificReason: string | null): DoneTierDeclarationResult => {
    if (specificReason === null && options.recordOnlyReviewDecision) {
      return fallback(
        "Record-only participant review decision carried the close without consumer probe evidence",
        true,
        "record_only_review_decision",
      );
    }
    return {
      allowed: false,
      reason: specificReason ?? reason,
      tier: null,
      skipped: false,
      skipReason: null,
    };
  };
  const tier1Forms = `${TIER1_FORM}${noRepositoryTier1FormSuffix(issue)}`;

  if (accompanyingComment && accompanyingComment.trim().length > 0) {
    if (options.allowTier0DecisionOnly) {
      const tier0 = parseTier0Declaration(accompanyingComment);
      if (tier0.kind === "matched") {
        if (tier0.reason.length === 0) {
          return {
            allowed: false,
            reason: `Tier 0 decision-only declaration found but <reason> is empty. Use: ${TIER0_FORM}`,
            tier: null,
            skipped: false,
            skipReason: null,
          };
        }
        return {
          allowed: true,
          reason: `Tier 0 decision-only declaration found: ${tier0.reason.slice(0, 200)}`,
          tier: "tier0",
          skipped: false,
          skipReason: null,
        };
      }
      if (tier0.kind === "not_at_line_start") {
        return {
          allowed: false,
          reason:
            "A Tier 0 decision-only declaration was found but it does not begin its own line — the guard " +
            "requires the literal to start the line (no bullet, bold, quote, or leading text). " +
            `Offending line: "${tier0.offendingLine.slice(0, 200)}". Accepted form: ${TIER0_FORM}.`,
          tier: null,
          skipped: false,
          skipReason: null,
        };
      }
      return {
        allowed: false,
        reason: `Decision-only close requires ${TIER0_FORM}.`,
        tier: null,
        skipped: false,
        skipReason: null,
      };
    }
    const tier2 = parseTier2Declaration(accompanyingComment);
    if (tier2.kind === "matched") {
      const conflict = refuseTier2LivenessConflict(tier2.evidence, tier2Forms, tier1Forms);
      if (conflict) return conflict;
      // SUP-21902: a matched Tier 2 sentence is no longer accepted on its face —
      // the origin predicate resolves the named probe head and compares it with
      // the delivery merge head before the close is allowed. SUP-22801: on a
      // record_only card the record-only grammar is proven locally instead.
      // SUP-23490: the accepted evidence is then attributed to the closing run —
      // a record-only `observed` instant outside the closing run's lifetime is
      // refused as a restated observation.
      return attributeTier2EvidenceToClosingRun(
        db,
        issue,
        await proveTier2Live(db, issue, tier2.evidence, false, issue.deliveryRequirement, options.zeroDeltaRecheckedAtWrite === true),
        runId,
        closingAgentId,
      );
    }
    const tier1 = parseTier1Declaration(accompanyingComment);
    if (tier1.kind === "matched") {
      if (tier1.reason.length === 0) {
        return {
          allowed: false,
          reason: `Tier 1 declaration found but <reason> is empty. Use: ${tier1Forms}`,
          tier: null,
          skipped: false,
          skipReason: null,
        };
      }
      return proveTier1Landing(db, issue, tier1.reason, false, accompanyingComment, noRepositoryLandingCloser);
    }
    return missingDeclaration(
      "Close comment is missing a done-tier declaration. Accepted forms: " +
        `${tier2Forms}` +
        ` or ` +
        `${tier1Forms}` +
        ` — per SUP-12693.`,
      describeTierRejection(tier2, tier1, tier2Forms, tier1Forms),
    );
  }

  if (options.shadowNoCommentReviewDecision) {
    return fallback(
      "Record-only participant review decision carried the close without consumer probe evidence",
      true,
      "record_only_review_decision",
    );
  }

  if (!runId) {
    // SUP-14368: no comment and no run id means there is no evidence to verify — a
    // missing declaration, not a verified pass. The bare no-evidence allow rendered
    // "cannot verify" as "transition allowed", the fail-open exec-CTO ruled against
    // on SUP-13094. It is now treated on the same terms as any other missing
    // declaration: a 422 done_transition_missing_tier_declaration whose remedy names
    // the accepted forms (the declaration is always writable, so no close deadlocks).
    return {
      allowed: false,
      reason:
        "No accompanying comment and no run id to look up a same-run comment; no done-tier declaration found. " +
        `Accepted forms: ${tier2Forms}` +
        ` or ${tier1Forms}` +
        ` — per SUP-12693.`,
      tier: null,
      skipped: false,
      skipReason: null,
    };
  }

  let comments: IssueComment[];
  try {
    comments = await listComments(issue.id);
  } catch (err) {
    return fallback(
      "Comment store lookup failed; transition allowed",
      true,
      `comment_store_failed:${err instanceof Error ? err.message : "unknown"}`,
    );
  }

  const sameRunComment = comments.find((c) => {
    const commentRunId = c.createdByRunId ?? c.derivedCreatedByRunId;
    return commentRunId === runId;
  });

  if (!sameRunComment || !sameRunComment.body || sameRunComment.body.trim().length === 0) {
    return {
      allowed: false,
      reason:
        "No done-tier declaration found in the accompanying comment or the most recent same-run comment. " +
        `Accepted forms: ${tier2Forms}` +
        ` or ${tier1Forms}` +
        ` — per SUP-12693.`,
      tier: null,
      skipped: false,
      skipReason: null,
    };
  }

  if (options.allowTier0DecisionOnly) {
    const tier0 = parseTier0Declaration(sameRunComment.body);
    if (tier0.kind === "matched") {
      if (tier0.reason.length === 0) {
        return {
          allowed: false,
          reason: `Tier 0 decision-only declaration found in same-run comment but <reason> is empty. Use: ${TIER0_FORM}`,
          tier: null,
          skipped: false,
          skipReason: null,
        };
      }
      return {
        allowed: true,
        reason: `Tier 0 decision-only declaration found in same-run comment: ${tier0.reason.slice(0, 200)}`,
        tier: "tier0",
        skipped: false,
        skipReason: null,
      };
    }
    return {
      allowed: false,
      reason: `Decision-only close requires ${TIER0_FORM}.`,
      tier: null,
      skipped: false,
      skipReason: null,
    };
  }

  const tier2 = parseTier2Declaration(sameRunComment.body);
  if (tier2.kind === "matched") {
    const conflict = refuseTier2LivenessConflict(tier2.evidence, tier2Forms, tier1Forms);
    if (conflict) return conflict;
    // SUP-21902: same-run Tier 2 declarations face the same origin predicate as
    // accompanying-comment ones — a pre-merge or unresolvable head is refused
    // identically on both doors. SUP-23490: the same closing-run lifetime gate
    // applies — a same-run comment can still restate another run's observation.
    return attributeTier2EvidenceToClosingRun(
      db,
      issue,
      await proveTier2Live(db, issue, tier2.evidence, true, issue.deliveryRequirement, options.zeroDeltaRecheckedAtWrite === true),
      runId,
      closingAgentId,
    );
  }

  const tier1 = parseTier1Declaration(sameRunComment.body);
  if (tier1.kind === "matched") {
    if (tier1.reason.length === 0) {
      return {
        allowed: false,
        reason:
          "Tier 1 declaration found in same-run comment but <reason> is empty. " +
          `Use: ${tier1Forms}`,
        tier: null,
        skipped: false,
        skipReason: null,
      };
    }
    return proveTier1Landing(db, issue, tier1.reason, true, sameRunComment.body, noRepositoryLandingCloser);
  }

  return missingDeclaration(
    "Same-run comment does not contain a done-tier declaration. " +
      `Accepted forms: ${tier2Forms}` +
      ` or ` +
      `${tier1Forms}` +
      ` — per SUP-12693.`,
    describeTierRejection(tier2, tier1, tier2Forms, tier1Forms),
  );
}

// ───────────────────────────────────────────────────────────────────────
// SUP-20525 (SUP-18110 ask 1): cited-commit-SHA resolver. A done close
// whose accompanying comment cites a commit SHA that does not exist in the
// delivery repository is refused with 422 done_transition_cited_sha_unresolvable
// by the route. Extraction recognises four citation grammars — backticked hex
// tokens, `owner/repo@<hex>` / `<name>@<hex>` handles, GitHub commit URLs, and
// a hex token following the word "commit" or "sha" — and never a plain-English
// word: a candidate must contain at least one digit AND at least one a-f
// letter (`deadbeef`, `cafe`, `SUP-18110`, `PR #873` are not citations).
// A SHA is marked nonexistent ONLY when GitHub explicitly reports the ref
// unresolvable (422 "No commit found" or 404) AND a positive control probe
// proves the default branch ref resolves in the same repo with the same
// credential — so a repo-visibility, credential, or outage condition can never
// manufacture a refusal. Every other outcome is `unverifiable`, and the route
// fails open on it: the resolver is a liar-detector on top of the tier gate,
// not a new close requirement.
// ───────────────────────────────────────────────────────────────────────

export type CitedCommitStatus = "resolved" | "nonexistent" | "unverifiable";

export interface CitedCommitRepository {
  hostname: string;
  owner: string;
  repo: string;
}

export interface CitedCommitResolution {
  sha: string;
  status: CitedCommitStatus;
  probedRepos?: CitedCommitRepository[];
  reason?: string;
}

export interface CitedShaResolution {
  results: CitedCommitResolution[];
}

interface CitedCommitReference {
  sha: string;
  explicitRepos: CitedCommitRepository[];
  ambiguous: boolean;
}

interface CitedRepoCandidate extends CitedCommitRepository {
  controlRef: string | null;
}

interface CitedShaPattern {
  regex: RegExp;
  shaIndex: number;
  repo?: (match: RegExpMatchArray) => CitedCommitRepository | null;
}

const CITED_SHA_PATTERNS: CitedShaPattern[] = [
  { regex: /`([0-9a-f]{40})`/gi, shaIndex: 1 },
  {
    regex: /\b(?:([A-Za-z0-9_.-]+)\/)?([A-Za-z0-9_.-]+)@([0-9a-f]{40})(?![0-9a-f])/gi,
    shaIndex: 3,
    repo: (match) => match[1]
      ? { hostname: "github.com", owner: match[1], repo: match[2]! }
      : null,
  },
  {
    regex: /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/commit\/([0-9a-f]{40})(?![0-9a-f])/gi,
    shaIndex: 3,
    repo: (match) => ({ hostname: "github.com", owner: match[1]!, repo: match[2]! }),
  },
  { regex: /\b(?:commits?|shas?)\s*[:#]?\s*([0-9a-f]{40})(?![0-9a-f])/gi, shaIndex: 1 },
];

const CITED_SHA_MAX = 10;

function looksLikeShaCandidate(token: string): boolean {
  return /[0-9]/.test(token) && /[a-f]/.test(token);
}

function citedRepoKey(repo: CitedCommitRepository): string {
  return `${repo.hostname.toLowerCase()}/${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`;
}

function mergeCitedRepoCandidates(...groups: CitedRepoCandidate[][]): CitedRepoCandidate[] {
  const merged = new Map<string, CitedRepoCandidate>();
  for (const candidate of groups.flat()) {
    const key = citedRepoKey(candidate);
    const existing = merged.get(key);
    if (existing) existing.controlRef ??= candidate.controlRef;
    else merged.set(key, { ...candidate });
  }
  return [...merged.values()];
}

function extractCitedCommitReferences(text: string | null | undefined): CitedCommitReference[] {
  if (!text) return [];
  const references = new Map<string, CitedCommitReference>();
  for (const pattern of CITED_SHA_PATTERNS) {
    for (const match of text.matchAll(pattern.regex)) {
      const raw = match[pattern.shaIndex];
      if (!raw) continue;
      const sha = raw.toLowerCase();
      if (!looksLikeShaCandidate(sha)) continue;
      const reference = references.get(sha) ?? { sha, explicitRepos: [], ambiguous: false };
      const repo = pattern.repo?.(match) ?? null;
      if (repo) {
        if (!reference.explicitRepos.some((candidate) => citedRepoKey(candidate) === citedRepoKey(repo))) {
          reference.explicitRepos.push(repo);
        }
      } else {
        reference.ambiguous = true;
      }
      references.set(sha, reference);
      if (references.size >= CITED_SHA_MAX) return [...references.values()];
    }
  }
  return [...references.values()];
}

export function extractCitedCommitShas(text: string | null | undefined): string[] {
  return extractCitedCommitReferences(text).map((reference) => reference.sha);
}

type LandedAtTipAncestry =
  | { outcome: "ancestor" | "not_ancestor" }
  | { outcome: "unmeasured"; reasonClass: string };

async function githubLandedAtTipAncestry(
  hostname: string,
  owner: string,
  repo: string,
  defaultRef: string,
  sha: string,
  token: string,
  signal?: AbortSignal,
): Promise<LandedAtTipAncestry> {
  try {
    const comparison = await githubCompare(hostname, owner, repo, defaultRef, sha, token, signal);
    if (comparison.status === "identical" || comparison.status === "behind") return { outcome: "ancestor" };
    if (comparison.status === "ahead" || comparison.status === "diverged") return { outcome: "not_ancestor" };
    return { outcome: "unmeasured", reasonClass: "malformed_compare_response" };
  } catch (err) {
    if (signal?.aborted) return { outcome: "unmeasured", reasonClass: "deadline_expired" };
    if (err instanceof GitHubBranchNotFoundError) return { outcome: "unmeasured", reasonClass: "compare_404" };
    if (err instanceof GitHubAuthError) return { outcome: "unmeasured", reasonClass: `http_${err.status}` };
    if (err instanceof GitHubHttpError) return { outcome: "unmeasured", reasonClass: `http_${err.status}` };
    if (err instanceof Error && /timed out/i.test(err.message)) return { outcome: "unmeasured", reasonClass: "timeout" };
    return { outcome: "unmeasured", reasonClass: "transport_error" };
  }
}

async function githubLandedAtTipAncestryBeforeDeadline(
  hostname: string,
  owner: string,
  repo: string,
  defaultRef: string,
  sha: string,
  token: string,
  signal: AbortSignal,
): Promise<LandedAtTipAncestry> {
  if (signal.aborted) return { outcome: "unmeasured", reasonClass: "deadline_expired" };
  let removeAbortListener = () => {};
  const deadlineExpired = new Promise<LandedAtTipAncestry>((resolve) => {
    const onAbort = () => resolve({ outcome: "unmeasured", reasonClass: "deadline_expired" });
    signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
  });
  try {
    return await Promise.race([
      githubLandedAtTipAncestry(hostname, owner, repo, defaultRef, sha, token, signal),
      deadlineExpired,
    ]);
  } finally {
    removeAbortListener();
  }
}

interface BranchAbsentLandedAtTipCitation {
  sha: string;
}

const BRANCH_ABSENT_CITATION_SANITY_CEILING = 200;
const BRANCH_ABSENT_ANCESTRY_CONCURRENCY = 4;
const BRANCH_ABSENT_ANCESTRY_DEADLINE_MS = 8_000;

function extractBranchAbsentLandedAtTipCitations(
  text: string | null,
  repository: { owner: string; repo: string },
): BranchAbsentLandedAtTipCitation[] {
  if (!text) return [];
  const citations = new Map<string, BranchAbsentLandedAtTipCitation>();
  const pattern = /\blanded-at-tip\s+(?:merge\s+commit\s+)?(?:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)@)?([0-9a-f]{7,40})(?![0-9a-f])/gi;
  for (const match of text.matchAll(pattern)) {
    const owner = match[1] ?? null;
    const repo = match[2] ?? null;
    if ((owner && owner.toLowerCase() !== repository.owner.toLowerCase()) ||
        (repo && repo.toLowerCase() !== repository.repo.toLowerCase())) continue;
    const sha = match[3]!.toLowerCase();
    if (!citations.has(sha)) citations.set(sha, { sha });
  }
  return [...citations.values()];
}

export async function checkBranchAbsentLandedAtTipAncestry(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null },
  text: string | null,
  repository: { hostname: string; owner: string; repo: string },
  defaultRef: string,
  branch: string,
): Promise<{ nonAncestorShas: string[] }> {
  const citations = extractBranchAbsentLandedAtTipCitations(text, repository);
  if (citations.length === 0) return { nonAncestorShas: [] };
  const checked = citations.slice(0, BRANCH_ABSENT_CITATION_SANITY_CEILING);
  const overflow = citations.slice(BRANCH_ABSENT_CITATION_SANITY_CEILING);
  const unmeasured: Array<{ sha: string; reasonClass: string }> = overflow.map(({ sha }) => ({
    sha,
    reasonClass: "sanity_ceiling_exceeded",
  }));
  const deadlineController = new AbortController();
  const deadline = setTimeout(() => deadlineController.abort(), BRANCH_ABSENT_ANCESTRY_DEADLINE_MS);
  deadline.unref?.();
  let token: string | null = null;
  let credentialFailure = false;
  try {
    const credentialResult = await Promise.race([
      resolveGitHubToken(db, issue.companyId).then((result) => ({ outcome: "resolved" as const, token: result.token })),
      new Promise<{ outcome: "deadline" }>((resolve) => {
        deadlineController.signal.addEventListener("abort", () => resolve({ outcome: "deadline" }), { once: true });
      }),
    ]);
    if (credentialResult.outcome === "resolved") token = credentialResult.token;
  } catch {
    credentialFailure = true;
  }
  const nonAncestorShas: string[] = [];
  if (deadlineController.signal.aborted) {
    unmeasured.push(...checked.map(({ sha }) => ({ sha, reasonClass: "deadline_expired" })));
  } else if (!token) {
    unmeasured.push(...checked.map(({ sha }) => ({
      sha,
      reasonClass: credentialFailure ? "credential_resolution_failed" : "credential_missing",
    })));
  } else {
    const outcomes: Array<{ sha: string; ancestry: LandedAtTipAncestry }> = [];
    let nextIndex = 0;
    const workers = Array.from(
      { length: Math.min(BRANCH_ABSENT_ANCESTRY_CONCURRENCY, checked.length) },
      async () => {
        while (nextIndex < checked.length && !deadlineController.signal.aborted) {
          const citation = checked[nextIndex++]!;
          const ancestry = await githubLandedAtTipAncestryBeforeDeadline(
            repository.hostname,
            repository.owner,
            repository.repo,
            defaultRef,
            citation.sha,
            token,
            deadlineController.signal,
          );
          outcomes.push({ sha: citation.sha, ancestry });
        }
      },
    );
    await Promise.all(workers);
    const completedShas = new Set(outcomes.map(({ sha }) => sha));
    for (const { sha } of checked) {
      if (!completedShas.has(sha)) {
        outcomes.push({ sha, ancestry: { outcome: "unmeasured", reasonClass: "deadline_expired" } });
      }
    }
    for (const { sha, ancestry } of outcomes) {
      if (ancestry.outcome === "not_ancestor") nonAncestorShas.push(sha);
      if (ancestry.outcome === "unmeasured") unmeasured.push({ sha, reasonClass: ancestry.reasonClass });
    }
  }
  clearTimeout(deadline);
  if (unmeasured.length > 0) {
    await writeAuditLog(db, issue, "issue.done_transition_guard_ancestry_unmeasured", {
      reason: BRANCH_ABSENT_SKIP_CLASS,
      branch,
      defaultRef,
      repository: `${repository.owner}/${repository.repo}`,
      shas: unmeasured.map(({ sha }) => sha),
      results: unmeasured,
    });
  }
  return { nonAncestorShas };
}

type CommitRefProbeOutcome = "present" | "absent" | "error";

async function githubCommitRefProbe(
  hostname: string,
  owner: string,
  repo: string,
  ref: string,
  token: string,
): Promise<CommitRefProbeOutcome> {
  const url = `${gitHubApiBase(hostname)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "paperclip-done-transition-guard",
    "x-github-api-version": "2022-11-28",
    authorization: `Bearer ${token}`,
  };
  let response: Response;
  try {
    response = await ghFetch(url, { headers });
  } catch {
    // ghFetch throws on network failure; the ref's existence was not measured.
    return "error";
  }
  if (response.ok) return "present";
  if (response.status === 404) return "absent";
  if (response.status === 422) {
    // GitHub answers a SHA-shaped ref it cannot resolve with 422 + "No commit
    // found for <ref>"; a 422 with any other message says nothing about the
    // ref's existence, so it must not be read as absence.
    return (await isNoCommitFoundResponse(response)) ? "absent" : "error";
  }
  return "error";
}

async function resolveServedBuildRepo(): Promise<CitedCommitRepository | null> {
  const configured = parseRepoUrl(process.env.PAPERCLIP_BUILD_REPO_URL ?? null);
  if (configured) return configured;
  try {
    const origin = await runHardenedGit(["config", "--get", "remote.origin.url"], {
      cwd: process.cwd(),
      timeoutMs: 1500,
      inheritEnvironment: true,
    });
    const parsed = parseRepoUrl(origin.trim());
    if (parsed) return parsed;
  } catch {
  }
  return null;
}

export async function resolveCitedCommits(
  db: Db,
  issue: {
    id: string;
    companyId: string;
    identifier: string | null;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    executionWorkspaceId?: string | null;
  },
  text: string | null | undefined,
): Promise<CitedShaResolution> {
  const references = extractCitedCommitReferences(text);
  if (references.length === 0) return { results: [] };

  let globalCandidates: CitedRepoCandidate[] = [];
  let repositoryContextFailed = false;
  try {
    const fields = await loadTier1RepoFields(db, issue);
    const ctx = await resolveIssueRepoContext(db, {
      companyId: issue.companyId,
      projectId: fields.projectId,
      projectWorkspaceId: fields.projectWorkspaceId,
      executionWorkspaceId: fields.executionWorkspaceId,
    });
    const parsed = parseRepoUrl(ctx?.repoUrl ?? null);
    if (parsed) {
      globalCandidates = mergeCitedRepoCandidates(globalCandidates, [
        { ...parsed, controlRef: ctx?.defaultRef ?? null },
      ]);
    } else if (ctx?.repoUrl) {
      repositoryContextFailed = true;
    }
  } catch {
    repositoryContextFailed = true;
  }

  let linkedPrs: LinkedPullRequest[] = [];
  let linkedPrLookupFailed = false;
  try {
    linkedPrs = await resolveLinkedPullRequestsWithState(db, issue.companyId, issue.id);
  } catch {
    linkedPrLookupFailed = true;
  }
  for (const pr of linkedPrs) {
    const candidates: CitedRepoCandidate[] = [{
      hostname: "github.com",
      owner: pr.owner,
      repo: pr.repo,
      controlRef: pr.baseRefName ?? null,
    }];
    const headRepo = pr.headRepoFullName
      ? parseRepoUrl(`https://github.com/${pr.headRepoFullName}`)
      : null;
    if (headRepo) candidates.push({ ...headRepo, controlRef: null });
    globalCandidates = mergeCitedRepoCandidates(globalCandidates, candidates);
  }

  const buildCommit = readBuildCommit();
  if (buildCommit) {
    const servedRepo = await resolveServedBuildRepo();
    if (servedRepo) {
      globalCandidates = mergeCitedRepoCandidates(globalCandidates, [
        { ...servedRepo, controlRef: buildCommit },
      ]);
    }
  }

  const candidatesFor = (reference: CitedCommitReference) => mergeCitedRepoCandidates(
    reference.explicitRepos.map((repo) => ({ ...repo, controlRef: null })),
    globalCandidates,
  );
  const publicRepos = (candidates: CitedRepoCandidate[]): CitedCommitRepository[] =>
    candidates.map(({ hostname, owner, repo }) => ({ hostname, owner, repo }));
  const unverifiable = (
    reference: CitedCommitReference,
    candidates: CitedRepoCandidate[],
    reason: string,
  ): CitedCommitResolution => ({
    sha: reference.sha,
    status: "unverifiable",
    reason,
    probedRepos: publicRepos(candidates),
  });

  let token: string | null = null;
  try {
    token = (await resolveGitHubToken(db, issue.companyId)).token;
  } catch {
  }
  if (!token) {
    return {
      results: references.map((reference) => unverifiable(
        reference,
        [],
        "github_credential_unavailable",
      )),
    };
  }
  const authToken = token;
  const controlOutcomes = new Map<string, CommitRefProbeOutcome>();
  const controlPresent = async (candidate: CitedRepoCandidate): Promise<boolean> => {
    if (!candidate.controlRef) return false;
    const controlRef = candidate.controlRef.startsWith("origin/") && candidate.controlRef.length > "origin/".length
      ? candidate.controlRef.slice("origin/".length)
      : candidate.controlRef;
    const key = `${citedRepoKey(candidate)}:${controlRef}`;
    let outcome = controlOutcomes.get(key);
    if (outcome === undefined) {
      outcome = await githubCommitRefProbe(
        candidate.hostname,
        candidate.owner,
        candidate.repo,
        controlRef,
        authToken,
      );
      controlOutcomes.set(key, outcome);
    }
    return outcome === "present";
  };

  const results: CitedCommitResolution[] = [];
  for (const reference of references) {
    const candidates = candidatesFor(reference);
    const outcomes: { candidate: CitedRepoCandidate; outcome: CommitRefProbeOutcome }[] = [];
    for (const candidate of candidates) {
      const outcome = await githubCommitRefProbe(
        candidate.hostname,
        candidate.owner,
        candidate.repo,
        reference.sha,
        authToken,
      );
      outcomes.push({ candidate, outcome });
      if (outcome === "present") break;
    }
    if (outcomes.some(({ outcome }) => outcome === "present")) {
      results.push({ sha: reference.sha, status: "resolved" });
      continue;
    }
    if (
      outcomes.length > 0
      && outcomes.every(({ outcome }) => outcome === "absent")
      && linkedPrs.some((pr) => [pr.mergeCommitSha, pr.headSha]
        .some((candidate) => candidate?.trim().toLowerCase() === reference.sha))
    ) {
      results.push({ sha: reference.sha, status: "resolved" });
      continue;
    }

    const probedCandidates = outcomes.map(({ candidate }) => candidate);
    let reason: string;
    if (outcomes.some(({ outcome }) => outcome === "error")) {
      reason = "commit_probe_error";
    } else if (linkedPrLookupFailed) {
      reason = "linked_pull_request_lookup_failed";
    } else if (repositoryContextFailed) {
      reason = "repository_context_unavailable";
    } else if (outcomes.length === 0) {
      reason = "repository_scope_unavailable";
    } else if (reference.ambiguous) {
      reason = "ambiguous_repository_scope";
    } else {
      let controlsPresent = true;
      for (const { candidate } of outcomes) {
        if (!(await controlPresent(candidate))) {
          controlsPresent = false;
          break;
        }
      }
      if (controlsPresent) {
        results.push({
          sha: reference.sha,
          status: "nonexistent",
          probedRepos: publicRepos(probedCandidates),
        });
        continue;
      }
      reason = "positive_control_unavailable";
    }
    results.push(unverifiable(reference, probedCandidates, reason));
  }
  return { results };
}

/**
 * SUP-21901 / SUP-21910: service-level backstop sweeps (merged-operator
 * merge cards, execution-control reconciliation) transition cards to `done`
 * outside every HTTP door, so they must run the SAME shared predicates the
 * PATCH door runs — the delivery/ladder guard plus the done-tier declaration
 * gate — instead of writing terminal status around them. This is the
 * service-callable equivalent of the route wrapper
 * (`evaluateDoneTransitionGuards` in routes/issues.ts). It intentionally does
 * NOT post a thread-readable refusal comment: that helper is route-local, and
 * a periodic sweep re-attempting a refused card every tick would spam the
 * thread — refusals surface as the guard's own durable audit rows plus the
 * caller's warn log, and the card stays non-terminal for its owner.
 *
 * Tier handling mirrors the wrapper's two branches exactly, without
 * duplicating predicates:
 * - a sweep that holds landing evidence supplies `structuredDoneTier`; the
 *   shared `resolveDoneTierDeclarationSources` resolves it against the close
 *   comment first (a dual-source conflict refuses before any probe), then the
 *   resolved comment is persisted the same way PATCH persists it and evaluated
 *   by the shared `evaluateDoneTierDeclaration`.
 * - a declaration-incapable system janitor passes none and gets the SUP-13939
 *   board-bypass shape: the runner RETURNS the `doneTierSkipAudit` activity
 *   input (same shape the guard's own audit rows use) instead of writing it —
 *   a fire-and-forget insert here would race the caller's in-transaction
 *   settle-window read (`max(updatedAt, latest comment, latest activity-log
 *   row)`) and make the card look freshly active, silently un-closing it. The
 *   bypass caller persists the row inside its close transaction so the skip
 *   stays countable in the ghost-PASS census and dies with the close on
 *   rollback.
 *
 * Tier-close audit payloads retain the supplied caller actor provenance.
 *
 * Callers must invoke this BEFORE opening their close transaction on an
 * unlocked read: the delivery guard probes GitHub and the tier evaluator
 * reads the comment store, and running either under the sweep's row lock
 * reproduces the FOR KEY SHARE deadlock the recovery door fix documented.
 */
export async function evaluateDoneTransitionGuardForBackstopClose(input: {
  db: Db;
  issue: Parameters<typeof evaluateDoneTransitionGuard>[1] & { id: string };
  actorId: string;
  closeComment: string | null;
  structuredDoneTier?: DoneTierDeclaration | null;
  listComments?: (issueId: string) => Promise<IssueComment[]>;
}): Promise<
  | {
      allowed: true;
      closeComment: string | null;
      doneTierSkipAudit: null;
      // SUP-23925: the tier close rows are returned, not written. The backstop
      // caller persists them on the SAME transaction as its terminal write, so
      // a refused or raced sweep close can never leave an orphan close row.
      closeRowAudits: Array<Parameters<typeof logActivity>[1]>;
      finalizeLandingDebt: (tx: Db, locked: LandingDebtCloseRow, closeStatusVersion?: number) => Promise<void>;
    }
  | {
      allowed: true;
      closeComment: string | null;
      doneTierSkipAudit: Parameters<typeof logActivity>[1];
      closeRowAudits: Array<Parameters<typeof logActivity>[1]>;
      finalizeLandingDebt: (tx: Db, locked: LandingDebtCloseRow, closeStatusVersion?: number) => Promise<void>;
    }
  | {
      allowed: false;
      code:
        | "done_transition_missing_delivery"
        | "done_transition_missing_tier_declaration"
        | NonNullable<DoneTierDeclarationResult["code"]>;
      reason: string;
    }
  | {
      allowed: false;
      code: typeof DONE_TIER_DUAL_SOURCE_CONFLICT_CODE;
      reason: string;
      conflict: DoneTierDualSourceConflict;
    }
> {
  const { db, issue, actorId, closeComment, structuredDoneTier, listComments } = input;
  // SUP-25336: the same pure source resolver the route doors run, before any
  // guard probe or rendering.
  const tierSources = resolveDoneTierDeclarationSources(closeComment, structuredDoneTier);
  if (!tierSources.ok) {
    return {
      allowed: false,
      code: DONE_TIER_DUAL_SOURCE_CONFLICT_CODE,
      reason: tierSources.conflict.message,
      conflict: tierSources.conflict,
    };
  }
  const closeRowAudits: Array<Parameters<typeof logActivity>[1]> = [];
  const guardIssue = {
    ...issue,
    doneTransitionAuditProvenance: { actorId, closeRowAudits },
  };
  const debt = await prepareLandingDebtClose(db, issue);
  const guardResult = await evaluateDoneTransitionGuard(
    db,
    guardIssue,
    null,
    false,
    undefined,
    debt.owed,
    { closeComment: tierSources.commentBody },
  );
  if (!guardResult.allowed) {
    return {
      allowed: false,
      code: "done_transition_missing_delivery",
      reason: guardResult.reason,
    };
  }
  const finalizeLandingDebt = (tx: Db, locked: LandingDebtCloseRow, closeStatusVersion = locked.statusVersion) =>
    debt.finalize(tx, locked, guardResult, closeStatusVersion);
  if (structuredDoneTier) {
    const renderedComment = tierSources.commentBody;
    const tierResult = await evaluateDoneTierDeclaration(
      db,
      issue,
      renderedComment,
      null,
      listComments ?? (async () => []),
    );
    if (!tierResult.allowed) {
      return {
        allowed: false,
        code: tierResult.code ?? "done_transition_missing_tier_declaration",
        reason: tierResult.reason,
      };
    }
    // SUP-23925: the tier close rows are deferred to the caller's close
    // transaction (they used to be fire-and-forget writes here, before and
    // outside it, so a caller whose close later refused or lost the race left
    // an orphan close row on a card that never wrote status→done).
    if (tierResult.tier === "tier1") {
      closeRowAudits.push({
        companyId: issue.companyId,
        actorType: "system",
        actorId,
        agentId: null,
        runId: null,
        agentApiKeyId: null,
        action: "issue.done_transition_tier1_close",
        entityType: "issue",
        entityId: issue.id,
        issueId: issue.id,
        details: {
          identifier: issue.identifier ?? null,
          reason: tierResult.reason,
          systemBackstopActor: actorId,
        },
      });
    }
    if (tierResult.tier === "tier2" && tierResult.tier2Audit) {
      closeRowAudits.push({
        companyId: issue.companyId,
        actorType: "system",
        actorId,
        agentId: null,
        runId: null,
        agentApiKeyId: null,
        action: "issue.done_transition_tier2_close",
        entityType: "issue",
        entityId: issue.id,
        issueId: issue.id,
        details: {
          identifier: issue.identifier ?? null,
          reason: tierResult.reason,
          systemBackstopActor: actorId,
          ...tierResult.tier2Audit,
        },
      });
    }
    return { allowed: true, closeComment: renderedComment, doneTierSkipAudit: null, closeRowAudits, finalizeLandingDebt };
  }
  return {
    allowed: true,
    closeComment,
    doneTierSkipAudit: {
      companyId: issue.companyId,
      actorType: "system",
      actorId: "done-transition-guard",
      agentId: null,
      runId: null,
      agentApiKeyId: null,
      action: "issue.done_tier_declaration_skipped",
      entityType: "issue",
      entityId: issue.id,
      details: {
        identifier: issue.identifier ?? null,
        reason:
          `System backstop actor ${actorId} closed this card; a system sweep cannot write a done-tier declaration`,
        skipReason: `system_backstop_bypass:${actorId}`,
        systemBackstopActor: actorId,
      },
    },
    closeRowAudits,
    finalizeLandingDebt,
  };
}

/**
 * SUP-13831: live discovery of open PRs when the issue has zero cached
 * mention rows. Mention rows are only created when a comment posts a full PR
 * URL; repos that name a PR without the URL (e.g. "PR #3264") leave the
 * external-object table empty, so the cached resolver sees nothing even when
 * an open PR blocks. Ask GitHub directly for open, non-draft PRs ANCHORED to
 * the issue identifier — the same `isAnchoredCardPullRequest` boundary the
 * live re-resolve in merge-arming uses. SUP-17162: a card's identifier cited
 * anywhere (mid-slug in a branch, mid-string in a title, anywhere in the body)
 * is a cross-reference, not a delivery claim, and must never by itself make a
 * PR count as this card's open delivery; a cited-but-unowned PR must not block
 * the card from closing `done`.
 *
 * Failures never throw: they surface as `error` so the caller can count them
 * in skipReason, and the guard falls back to the cached-empty state plus the
 * compare flow below.
 */
async function liveDiscoverOpenLinkedPullRequests(
  db: Db,
  issue: { companyId: string; id: string; identifier: string | null },
  ctx: IssueRepoContext | null,
): Promise<{ prs: LinkedPullRequest[]; error: string | null }> {
  if (!issue.identifier || !ctx?.repoUrl) return { prs: [], error: null };
  const parsed = parseRepoUrl(ctx.repoUrl);
  if (!parsed) return { prs: [], error: null };

  let token: string | null;
  try {
    const tokenResult = await resolveGitHubToken(db, issue.companyId);
    token = tokenResult.token;
  } catch {
    // Token resolution failure is already counted by the main flow's own
    // token_resolution_failed / token_missing fallback; do not double-report.
    return { prs: [], error: null };
  }
  if (!token) return { prs: [], error: null };

  const listResult = await fetchOpenPullRequests(
    token,
    parsed.owner,
    parsed.repo,
    parsed.hostname,
  );
  if (!listResult.ok) {
    return {
      prs: [],
      error: listResult.status === 0 ? "network" : `HTTP${listResult.status}`,
    };
  }

  const needle = issue.identifier.toLowerCase();
  // SUP-17162: resolve the card's control-plane delivery branch ONCE so the
  // per-PR ownership test below is anchored to the same boundary the ADR-091 D1
  // publish gate enforces — the exact inputs `discoverCardPullRequestByWorkspace`
  // feeds the shared `isAnchoredCardPullRequest` predicate. A cited-but-unowned
  // open PR must not block this card from closing `done`.
  const deliveryOwnership = await resolveCardDeliveryBranchOwnership(db, issue.companyId, issue.id);
  const deliveryBranch =
    deliveryOwnership.legitimate && deliveryOwnership.branch !== null
      ? deliveryOwnership.branch.toLowerCase()
      : null;
  const deliveryBranchIsOwn = deliveryOwnership.branchIsOwn;
  const seen = new Set<string>();
  const prs: LinkedPullRequest[] = [];
  for (const item of listResult.items) {
    // Drafts must be visible to the done guard even though merge arming cannot
    // act on them. The owned-PR predicate below still excludes mere citations.
    const headRef = (item.headRef ?? "").toLowerCase();
    const title = (item.title ?? "").toLowerCase();
    if (!isAnchoredCardPullRequest(headRef, title, needle, deliveryBranch, deliveryBranchIsOwn)) {
      continue;
    }
    const key = `${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}#${item.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    prs.push({
      id: `live:${key}`,
      owner: parsed.owner,
      repo: parsed.repo,
      number: item.number,
      nodeId: null,
      headRefName: item.headRef,
      title: item.title,
      displayName: `${parsed.owner}/${parsed.repo}#${item.number}`,
      cachedState: "open",
      lastErrorCode: null,
      draft: item.draft === true,
      reviewDecision: null,
    });
  }
  return { prs, error: null };
}

/**
 * SUP-14912: the set of stage ids on this issue whose LATEST durable decision in
 * `issue_execution_decisions` is `approved`. The reopen path nulls the
 * `executionState` projection when a done/cancelled issue moves back to a
 * non-terminal status, but the decision rows survive. A stage is satisfied only
 * when its most recent decision is `approved`: a later `changes_requested` (or
 * any non-approved outcome) supersedes an earlier approval and leaves the stage
 * unsatisfied (fail closed, no bypass). Keying on *any* approved row would
 * resurrect a stage a reviewer reopened after it, so we resolve the latest
 * decision per stage instead. Mirrors the mechanism A count query: no
 * try/catch, so a DB error propagates and fails the close closed.
 */
async function listDecisionSatisfiedStageIds(
  db: Db,
  companyId: string,
  issueId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({
      stageId: issueExecutionDecisions.stageId,
      outcome: issueExecutionDecisions.outcome,
      createdAt: issueExecutionDecisions.createdAt,
      id: issueExecutionDecisions.id,
    })
    .from(issueExecutionDecisions)
    .where(
      and(
        eq(issueExecutionDecisions.issueId, issueId),
        eq(issueExecutionDecisions.companyId, companyId),
      ),
    );
  // Keep only the most recent decision per stage (createdAt, id tie-break),
  // then satisfy only the stages whose most recent decision is `approved`.
  // Computing the max in JS makes this independent of DB row ordering.
  const latestByStage = new Map<
    string,
    { createdAtMs: number; id: string; outcome: string }
  >();
  for (const row of rows) {
    const cur = {
      createdAtMs: row.createdAt.getTime(),
      id: row.id,
      outcome: row.outcome,
    };
    const prev = latestByStage.get(row.stageId);
    if (
      prev === undefined ||
      cur.createdAtMs > prev.createdAtMs ||
      (cur.createdAtMs === prev.createdAtMs && cur.id > prev.id)
    ) {
      latestByStage.set(row.stageId, cur);
    }
  }
  const satisfied = new Set<string>();
  for (const [stageId, latest] of latestByStage) {
    if (latest.outcome === "approved") satisfied.add(stageId);
  }
  return satisfied;
}

/**
 * SUP-17647: the recorded decision ACTOR per stage — the agent that recorded the
 * LATEST `issue_execution_decisions` row on that stage. A completed close-ladder
 * rung is discharged by its recorded actor, not by a co-participant who never
 * acted (SUP-17403). Stages with no decision row are absent from the map, so the
 * caller keeps its participation-based shape check for them (a stage that has
 * not run yet has no actor to judge). The most recent row is resolved in JS
 * (createdAt, id tie-break), mirroring {@link listDecisionSatisfiedStageIdS}; no
 * try/catch, so a DB error propagates and fails the close closed.
 */
async function listLatestDecisionActorByStageId(
  db: Db,
  companyId: string,
  issueId: string,
): Promise<Map<string, string | null>> {
  const rows = await db
    .select({
      stageId: issueExecutionDecisions.stageId,
      actorAgentId: issueExecutionDecisions.actorAgentId,
      createdAt: issueExecutionDecisions.createdAt,
      id: issueExecutionDecisions.id,
    })
    .from(issueExecutionDecisions)
    .where(
      and(
        eq(issueExecutionDecisions.issueId, issueId),
        eq(issueExecutionDecisions.companyId, companyId),
      ),
    );
  // Keep only the most recent decision per stage (createdAt, id tie-break), so
  // the actor we judge a rung by is the one that actually recorded it, not a
  // superseded earlier decision. Computing the max in JS makes this independent
  // of DB row ordering.
  const latestByStage = new Map<
    string,
    { createdAtMs: number; id: string; actorAgentId: string | null }
  >();
  for (const row of rows) {
    const cur = {
      createdAtMs: row.createdAt.getTime(),
      id: row.id,
      actorAgentId: row.actorAgentId,
    };
    const prev = latestByStage.get(row.stageId);
    if (
      prev === undefined ||
      cur.createdAtMs > prev.createdAtMs ||
      (cur.createdAtMs === prev.createdAtMs && cur.id > prev.id)
    ) {
      latestByStage.set(row.stageId, cur);
    }
  }
  const actorByStage = new Map<string, string | null>();
  for (const [stageId, latest] of latestByStage) {
    actorByStage.set(stageId, latest.actorAgentId);
  }
  return actorByStage;
}

/**
 * SUP-14446 mechanism C: a close to `done` must account for the issue's own
 * review ladder. An issue carrying a populated `executionPolicy.stages` can
 * otherwise reach `done` with zero stage decisions recorded (SUP-8098: parked
 * pending on stage 1; SUP-13253: `executionState` never initialised). A
 * null/absent or unparseable `executionState` is the empty case — zero
 * completed/skipped stages — exactly the shape these issues landed with.
 *
 * `decisionCarried` covers the in-flight final-stage approval: both call sites
 * only invoke the guard with `decisionCarried=true` when this very transition
 * records the last stage's `approved` decision, whose write (the one this
 * guard precedes) appends the stage to `completedStageIds`. Until that write
 * lands, the state's `currentStageId` would read as unsatisfied and deadlock
 * the approval circuit — so a policy stage currently pending is treated as
 * satisfied in that case only.
 *
  * `decisionSatisfiedStageIds` is the set of stage ids whose LATEST durable
  * decision row in `issue_execution_decisions` is `approved` (SUP-14912). A card
  * reopen nulls the `executionState` projection while the decision rows
  * survive; a stage in this set is satisfied even when the projection is
  * null/absent or missing the stage, so a recovered approval no longer deadlocks
  * the close. Only a stage whose most recent decision is `approved` populates
  * this set — a later `changes_requested` supersedes the approval and does NOT
  * satisfy.
 *
 * Returns null when the issue carries no ladder (out of scope for this
 * mechanism; the pre-existing null-policy path is unchanged).
 */
function evaluateReviewLadderSatisfaction(
  executionPolicy: unknown,
  executionState: unknown,
  decisionCarried: boolean,
  decisionSatisfiedStageIds?: ReadonlySet<string>,
): {
  satisfied: boolean;
  totalStages: number;
  firstUnsatisfiedIndex: number;
  firstUnsatisfiedStage: { id: string; type: string } | null;
  unsatisfiedStageIds: string[];
  completedStageIds: string[];
  skippedStageIds: string[];
} | null {
  const rawStages =
    executionPolicy != null && typeof executionPolicy === "object"
      ? (executionPolicy as { stages?: unknown }).stages
      : undefined;
  if (!Array.isArray(rawStages)) return null;
  const stages = rawStages
    .filter(
      (stage): stage is { id: string; type?: string } =>
        stage != null &&
        typeof stage === "object" &&
        typeof (stage as { id?: unknown }).id === "string",
    )
    .map((stage) => ({
      id: stage.id,
      type: typeof stage.type === "string" ? stage.type : "unknown",
    }));
  if (stages.length === 0) return null;

  const state = parseIssueExecutionState(executionState);
  const completed = new Set<string>(state?.completedStageIds ?? []);
  const skipped = new Set<string>(state?.skippedStageIds ?? []);

  // SUP-14912: a stage backed by a durable approved decision is satisfied even
  // when the projection (completedStageIds) is null/missing it — a reopen can
  // null the projection while the decision row survives.
  if (decisionSatisfiedStageIds) {
    for (const id of decisionSatisfiedStageIds) completed.add(id);
  }

  if (decisionCarried && state !== null && state.status === "pending" && state.currentStageId !== null) {
    if (stages.some((stage) => stage.id === state.currentStageId)) {
      completed.add(state.currentStageId);
    }
  }

  const unsatisfied = stages
    .map((stage, index) => ({ stage, index }))
    .filter(({ stage }) => !completed.has(stage.id) && !skipped.has(stage.id));

  const first = unsatisfied[0];
  return {
    satisfied: unsatisfied.length === 0,
    totalStages: stages.length,
    firstUnsatisfiedIndex: first ? first.index : -1,
    firstUnsatisfiedStage: first ? { id: first.stage.id, type: first.stage.type } : null,
    unsatisfiedStageIds: unsatisfied.map(({ stage }) => stage.id),
    completedStageIds: [...completed],
    skippedStageIds: [...skipped],
  };
}

type ReviewLadderEvaluation = NonNullable<ReturnType<typeof evaluateReviewLadderSatisfaction>>;

/** Race-free identity of the ladder state a refusal evaluated: no clocks. */
export function reviewLadderStateKey(evaluation: ReviewLadderEvaluation): string {
  const sorted = (values: string[]) => [...new Set(values)].sort();
  return JSON.stringify({
    totalStages: evaluation.totalStages,
    firstUnsatisfiedIndex: evaluation.firstUnsatisfiedIndex,
    firstUnsatisfiedStage: evaluation.firstUnsatisfiedStage,
    stages: sorted([
      ...evaluation.completedStageIds,
      ...evaluation.skippedStageIds,
      ...evaluation.unsatisfiedStageIds,
    ]),
    completedStageIds: sorted(evaluation.completedStageIds),
    skippedStageIds: sorted(evaluation.skippedStageIds),
    unsatisfiedStageIds: sorted(evaluation.unsatisfiedStageIds),
  });
}

/** Current ladder-state key for an issue, or null when it carries no ladder. */
export async function getReviewLadderStateKey(
  db: Db,
  issue: { id: string; companyId: string; executionPolicy?: unknown; executionState?: unknown },
): Promise<string | null> {
  let evaluation = evaluateReviewLadderSatisfaction(issue.executionPolicy, issue.executionState, false);
  if (evaluation === null) return null;
  if (!evaluation.satisfied) {
    const decisionSatisfiedStageIds = await listDecisionSatisfiedStageIds(db, issue.companyId, issue.id);
    const recovered = evaluateReviewLadderSatisfaction(
      issue.executionPolicy,
      issue.executionState,
      false,
      decisionSatisfiedStageIds,
    );
    if (recovered !== null) evaluation = recovered;
  }
  return reviewLadderStateKey(evaluation);
}

/**
 * SUP-14561 (mechanism A) + SUP-15233: count this issue's child issues that
 * each ran a review ladder — the child carries a non-null execution policy
 * and its execution state has a non-empty completedStageIds or
 * skippedStageIds.
 *
 * Children are reached through `issues.parent_id` only (child rows whose
 * parent is this issue). SUP-15031 added a second linkage edge —
 * `issue_relations` rows of type `blocks` pointing at this issue — on the
 * theory that a parent's decomposed body might be linked via blockedBy
 * rather than parent_id; SUP-15228 narrowed that edge to rows whose child
 * carries a null parent_id. Neither is right: a `blocks` row is a
 * dependency edge ("what had to land first?"), not a decomposition edge
 * ("which child gated this work?"), and a predecessor is not a child at any
 * tree depth. A top-level card that blocks this issue (a platform card, an
 * ops card, SUP-15228 itself) was still counted as this issue's
 * decomposition child — the residual defect this card removes. No predicate
 * over the blocks relation provably distinguishes decomposition from
 * dependency: the only decomposition signal in the store is `parent_id`,
 * and a child parented to this issue is already reached by the edge above.
 * The blockedBy edge is therefore dropped, not filtered.
 *
 * Knowingly excluded (documented per SUP-15233 AC3): the live shape
 * SUP-15031 was originally filed to catch — a parent whose "children" were
 * linked only by `blocks` rows and carried no `parent_id` pointing at the
 * parent (the live SUP-14904 shape) — is no longer caught. That instance
 * was contained before its blockers cleared (SUP-15032 installed the close
 * ladder) and is closed; the SUP-15031 corpus scan found no other instance
 * (0 of 130 recently completed issues closed with >=2 blockedBy relations),
  * and `parent_id` linkage is the dominant decomposition edge.
  *
  * SUP-15451: a child is only a decomposition child when its `origin_kind` is
  * `manual` or matches `plugin:*`. Every other origin kind (issue_productivity_
  * review, task_watchdog, stale_active_run_evaluation,
  * harness_liveness_escalation, ...) is platform-generated bookkeeping
  * parented to the card, not engineered sub-work — counting it re-arms the
   * guard over a single genuine manual child. This exclusion lives here so
   * both mechanism A and mechanism D inherit it; call sites never re-filter.
   *
   * SUP-15464: a `work-type:redo` child is likewise not a decomposition child.
   * The review flow files a redo card on each bounce (origin_kind manual,
   * parented to the card it re-delivers); it runs its own ladder and would
   * otherwise satisfy every clause of this predicate. But a redo re-delivers
   * the same deliverable, so it is not "which child gated this work?". Match
   * by the label NAME `work-type:redo`, resolved company-scoped for the issue
   * under test — the label id is company-scoped and this guard is not.
   *
   * SUP-15533: the carve-out extends to a second company-scoped label name,
   * `work-type:delivery`, which marks a carrier/delivery helper child (the
   * SUP-15410/SUP-15405 shape over the coding leaf SUP-15140) that lands and
   * re-delivers the parent's already-gated deliverable. Both names are resolved
   * by the SAME single company-scoped labels read and feed one exclusion set.
   *
   * SUP-16586: the carve-out extends to a third company-scoped label name,
   * `work-type:architecture-review`, which marks a card filed to adjudicate a
   * parent's close gate (SUP-16569 over SUP-15805; SUP-16584). An architecture
   * review terminates a chain rather than being sub-work, so a card filed to fix
   * a parent's ladder must never arm that ladder. All THREE names are resolved
   * by the SAME single company-scoped labels read and feed one exclusion set.
   * A laddered child excluded this way is also recorded in
   * `excludedChildIdentifiers`, so a carve-out is visible in the mechanism A /
   * D audit trail and a mislabelled genuine child is detectable. This exclusion
   * lives here too, so both mechanism A and mechanism D inherit it alongside
   * the SUP-15451 origin_kind narrowing.
   *
   * A ladder-less parent (executionPolicy null, or `stages: []` — either way
 * `evaluateReviewLadderSatisfaction` reports no ladder) sitting over two or
 * more such children is a decomposed body of reviewed engineering work: the
 * work was gated at the children, so closing the parent with `done` would
 * ship it through no review, no Definition-of-Done gate, and no approval
 * (SUP-14306 / SUP-14309 / SUP-14023 / SUP-13777). One-off ops/reflection
 * cards whose children carry no policy of their own count 0 and stay legal.
 *
 * This is a local indexed read (issues_company_parent_idx). Like mechanism C
 * this runs before any GitHub path, and it fails closed on a throw: the
 * transition write targets the same store, so a Postgres error must not be
 * waved through.
 *
 * Exported as the canonical shared in-scope predicate: the missing-approval
 * stage route probe (SUP-15878 / SUP-15958) and mechanisms A and D all count a
 * card's laddered children through this one helper so their exclusions and the
 * `>= 2` threshold can never drift.
 */
export async function countLadderedChildren(
  db: Db,
  companyId: string,
  parentId: string,
  options?: {
    /**
     * SUP-17158: the close-guard (mechanisms A/D and the missing-approval-stage
     * route probe) counts a child only once its ladder has RUN — a completed or
     * skipped stage. The proactive acquisition flag must fire while those
     * children are still open, so it passes `false` to count a child that merely
     * CARRIES a ladder. Only the completion gate is relaxed: the
     * origin/status/carve-out exclusions and the `>= 2` threshold (applied by
     * `diagnoseMissingApprovalStage`) are shared, so the two consumers can never
     * drift. Defaults to `true` (the guard behaviour).
     */
    requireCompletedLadder?: boolean;
  },
): Promise<{
  count: number;
  identifiers: string[];
  excludedChildIdentifiers: string[];
}> {
  const requireCompletedLadder = options?.requireCompletedLadder !== false;
  // Children link up via `issues.parent_id`. Dependency edges
  // (`issue_relations` rows of type `blocks`) are not decomposition edges
  // and are not consulted here (SUP-15233; supersedes the SUP-15031
  // blockedBy edge and its SUP-15228 unparented narrowing).
  const rows = await db
    .select({
      id: issues.id,
      identifier: issues.identifier,
      status: issues.status,
      executionPolicy: issues.executionPolicy,
      executionState: issues.executionState,
      originKind: issues.originKind,
      title: issues.title,
      description: issues.description,
      // ADR-103 M2: the edge's own kind, read lazily at close from the live row.
      // A `process` edge is not a decomposition signal (the child gates no slice
      // of this parent's deliverable), so it is excluded below just like a
      // carve-out-labelled child.
      parentLinkKind: issues.parentLinkKind,
    })
    .from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.parentId, parentId)));

  // SUP-15464 / SUP-15533 / SUP-16586 / SUP-17177 / SUP-17553: a
  // `work-type:redo`, `work-type:delivery`, `work-type:architecture-review`,
  // `work-type:process`, or `work-type:recovery` child is not a decomposition
  // child. The first two re-deliver the same
  // deliverable this parent already gated; the third is a card filed to
  // adjudicate this parent's close gate (a chain terminator that must never arm
  // the gate it exists to correct); the fourth and fifth are procedural courier /
  // review-routing / unblock / recovery cards that gate no slice of the parent's
  // deliverable.
  // Resolve ALL FIVE carve-out label names in a single company-scoped labels read
  // — the label id is company-scoped and this guard is not, and one read covers
  // all five names (a second query would only add a round trip for a name the
  // first already resolves). A company with none of the labels present cannot
  // have such a child, so the issue_labels read is skipped entirely.
  let carveOutChildIds: Set<string> | null = null;
  const carveOutLabelRows = await db
    .select({ id: labels.id })
    .from(labels)
    .where(
      and(
        eq(labels.companyId, companyId),
        inArray(
          labels.name,
          [...LADDERED_CHILD_CARVE_OUT_LABEL_NAMES],
        ),
      ),
    );
  if (carveOutLabelRows.length > 0) {
    const carveOutIssueLabelRows = await db
      .select({ issueId: issueLabels.issueId })
      .from(issueLabels)
      .where(
        and(
          eq(issueLabels.companyId, companyId),
          inArray(issueLabels.labelId, carveOutLabelRows.map((label) => label.id)),
        ),
      );
    carveOutChildIds = new Set(carveOutIssueLabelRows.map((row) => row.issueId));
  }

  let count = 0;
  const identifiers: string[] = [];
  const excludedChildIdentifiers: string[] = [];
  for (const row of rows) {
    // SUP-16025 (cancelled status) and SUP-15451 (platform-drawn origin): two
    // exclusions that are decided by the edge alone — a cancelled row is not a
    // decomposition signal even when it still carries a qualifying policy and a
    // completed/skipped stage (so a cancelled-only parent stays legal on both
    // `done` and `in_review`), and a platform-generated card parented to this
    // issue (issue_productivity_review, task_watchdog,
    // stale_active_run_evaluation, ...) is not an answer to "which child gated
    // this work?" — the same reasoning as the SUP-15233 drop of the blocks
    // edge: an edge the platform itself draws must not arm the guard.
    //
    // Both are applied through {@link isLadderArmingParentEdge}, the predicate
    // the ADR-103 M4 create/re-parent gate also runs against the INCOMING edge.
    // Sharing it is the point: M4 shipped with the gate adding the new child to
    // this count unconditionally, so it refused platform-drawn edges this loop
    // would never have counted (see laddered-child-eligibility.ts). Skip BEFORE
    // the policy/state/carve-out qualification so an excluded row neither counts
    // toward the `>= 2` threshold nor is recorded in the carve-out audit trail.
    //
    // `parentLinkKind` and `hasCarveOutLabel` are deliberately NOT passed here.
    // The shared predicate knows both rules and the gate feeds it both, but on
    // this side a `process` edge and a carve-out-labelled child must land in the
    // arm below so the exclusion is recorded in `excludedChildIdentifiers` —
    // that trail is what makes a mislabelled genuine child detectable in the
    // mechanism A / D audit. Folding either into this call would silently drop
    // it from the trail. The two sides therefore apply the SAME four edge-time
    // rules; only where the last two are applied differs, and that difference
    // exists solely to keep the audit trail complete.
    if (
      !isLadderArmingParentEdge({
        status: row.status,
        originKind: row.originKind,
      })
    )
      continue;
    if (row.executionPolicy == null) continue;
    const state = parseIssueExecutionState(row.executionState);
    const completed = state?.completedStageIds?.length ?? 0;
    const skipped = state?.skippedStageIds?.length ?? 0;
    if (requireCompletedLadder) {
      if (completed === 0 && skipped === 0) continue;
    } else {
      // SUP-17158 (acquisition-counts-stage-less-child): the acquisition-time
      // exception relaxes ONLY the "has the ladder run" gate above. A child whose
      // policy carries no stages is not a laddered child, so it must not be
      // counted here either — requiring an actual ladder before relaxing the
      // completion gate keeps the eligible-child predicate aligned with the done
      // guard, and only that one gate is what changes between the two consumers.
      const policyStages = (row.executionPolicy as { stages?: unknown }).stages;
      if (!Array.isArray(policyStages) || policyStages.length === 0) continue;
    }
    // SUP-15464 / SUP-15533 / SUP-16586 / SUP-17177 / SUP-17553: a
    // `work-type:redo`, `work-type:delivery`, `work-type:architecture-review`,
    // `work-type:process`, or `work-type:recovery` child is not "which child
    // gated this work?" — the first two re-deliver the
    // same deliverable this parent already gated, the third is a chain terminator
    // filed to adjudicate this parent's gate, and the fourth and fifth are
    // procedural courier / review-routing / unblock / recovery cards that gate no
    // slice of it. Record it
    // so the carve-out is visible in the mechanism A / D audit trail (a
    // mislabelled genuine child is detectable there), and do not count it toward
    // the decomposition.
    // ADR-103 M2: a `parent_link_kind = 'process'` edge is not a decomposition
    // signal either — it is declared procedural at the edge and gates no slice of
    // this parent's deliverable. Exclude it (and record it in the audit trail)
    // identically to a carve-out-labelled child. Back-compat keeps the label
    // check, so a child carrying any of the five carve-out labels is treated as
    // `process` regardless of the column value (no relabelling campaign needed).
    const firstNonEmptyDescriptionLine = row.description
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    const hasDeclaredCarveOut =
      firstNonEmptyDescriptionLine === "work-type:redo" ||
      firstNonEmptyDescriptionLine === "work-type:delivery";
    const hasRedoTitle = row.title?.startsWith("[redo]") ?? false;
    if (
      row.parentLinkKind === "process" ||
      carveOutChildIds?.has(row.id) ||
      hasDeclaredCarveOut ||
      hasRedoTitle
    ) {
      excludedChildIdentifiers.push(row.identifier ?? "<unnamed>");
      continue;
    }
    count += 1;
    identifiers.push(row.identifier ?? "<unnamed>");
  }
  return { count, identifiers, excludedChildIdentifiers };
}

/**
 * SUP-14579 (mechanism D / ADR-072 close-ladder shape): given a parent's
 * execution policy, report which of the three ADR-072 close-ladder stages
 * (review:support-QAE, review:coder-LE, approval:exec-CTO) are absent — and,
 * SUP-16532 / ADR-102 M3, which are present but out of order.
 *
 * The check is an ORDERED forward scan that consumes ADR072_CLOSE_LADDER in its
 * declared order: one pass over `policy.stages` keeps a requirement cursor and
 * advances it on each in-order match. A requirement is satisfied only when a
 * matching stage lands BEFORE any later-required stage. A requirement whose
 * only matching stage lands after an earlier requirement's stage is reported as
 * an ordering violation (its own label list), never silently accepted — the
 * order-less membership check closed this open, letting the final approver
 * sign off before the Definition-of-Done gate runs.
 *
 * A stage satisfies a requirement when its `type` matches the required stage
 * type AND at least one of its agent participants resolves to the required
 * agent urlKey. Stages carry participant agent ids, not names, so the agent
 * names are resolved in a single indexed read over the union of all
 * participant agent ids, then compared via `normalizeAgentUrlKey`. That read
 * is scoped to the issue's company so an agent from another company can never
 * be counted as satisfying a close-ladder stage.
 *
 * SUP-15650: a rung is RE-SEATED when the ADR-072 agent it names IS the card's
 * gated principal. The principal is resolved through {@link resolveGatedPrincipal}
 * — the SAME ADR-092 D3 order Guard B (ADR-073 stage integrity) uses — so the
 * two guards cannot drift on who the principal is. A requirement whose agent
 * urlKey resolves to that principal is then satisfied only by a stage of the
 * same type carrying at least one participant agent that is NOT the principal:
 * the rung moves to an independent agent and is never dropped. A stage of the
 * right type whose ONLY agent participant is the principal does NOT satisfy
 * the requirement (a self-held rung is not a rung), so a ladder with fewer
 * independent gates than ADR-072 requires still refuses. Every rung the
  * principal does not hold keeps its verbatim agent requirement. The re-seat
  * changes WHO satisfies a rung; the order rule above is applied per
  * requirement on top of that same predicate.
  *
   * SUP-17647 (SUP-17403): the predicate above matches a rung by PARTICIPATION,
   * so a co-participant of the required agent could discharge the rung even when
   * it never acted — a stage carrying two reviewers with `approvalsNeeded: 1`
   * let the wrong agent's recorded decision satisfy the other's rung. This is
   * now corrected for a COMPLETED stage: when the stage is in
   * `executionState.completedStageIds` and has a recorded
   * `issue_execution_decisions` row, the rung is satisfied only when the required
   * agent urlKey is the ACTOR on that stage's recorded decision row
   * (the most recent decision; see {@link listLatestDecisionActorByStageId}),
   * never by a mere co-participant. A PENDING stage — including one bounced to
   * `changes_requested`, which carries a decision row but has not completed —
   * keeps the participation-based shape check above verbatim, as does a stage
   * with no decision row at all, so the advisory for an unarmed / not-yet-run
   * ladder is unchanged. The re-seat above is preserved
   * for the actor form: a rung whose required agent is the gated principal is
   * satisfied only when the recorded actor is an independent (non-principal)
   * agent.
  *
  * Returns `{ missingStageLabels, outOfOrderStageLabels }`. Requirements
  * unmatched by the end of the scan are missing (unchanged shape); a
 * missing/stages-less policy reports every requirement as missing. Both lists
 * empty means the ladder carries the full close-ladder shape in the ratified
 * order.
 */
export interface Adr072CloseLadderShape {
  /** Requirements with no matching stage at all (the unchanged "missing" shape). */
  missingStageLabels: string[];
  /** Requirements matched only out of order — a distinct ordering violation (SUP-16532). */
  outOfOrderStageLabels: string[];
  outOfOrderMatches: Array<{
    label: string;
    stageIndex: number;
    stageId: string | null;
    reseated: boolean;
  }>;
}

export async function findMissingAdr072CloseLadderStages(
  db: Db,
  companyId: string,
  issueId: string,
  executionPolicy: unknown,
  executionState: unknown,
  createdByAgentId: string | null | undefined,
): Promise<Adr072CloseLadderShape> {
  const policy: Record<string, unknown> =
    executionPolicy != null && typeof executionPolicy === "object"
      ? (executionPolicy as Record<string, unknown>)
      : {};
  const state: Record<string, unknown> =
    executionState != null && typeof executionState === "object"
      ? (executionState as Record<string, unknown>)
      : {};

  const rawStages = policy.stages;
  if (!Array.isArray(rawStages)) {
    return {
      missingStageLabels: ADR072_CLOSE_LADDER.map((requirement) => requirement.label),
      outOfOrderStageLabels: [],
      outOfOrderMatches: [],
    };
  }

  const stages = rawStages
    .filter(
      (stage): stage is { id?: unknown; type?: unknown; participants?: unknown } =>
        stage != null && typeof stage === "object",
    )
    .map((stage) => ({
      id: typeof stage.id === "string" ? stage.id : null,
      type: typeof stage.type === "string" ? stage.type : null,
      participants: Array.isArray(stage.participants) ? stage.participants : [],
    }));

  // SUP-15650: the card's gated principal, resolved in the one shared ADR-092
  // D3 order Guard B uses. When it is unresolvable the set is empty and every
  // rung below stays verbatim — the conservative behaviour.
  const gated = resolveGatedPrincipal(policy, state, createdByAgentId);

  // SUP-17647: the stage ids that have actually COMPLETED. Only a completed
  // stage with a recorded decision is judged by its decision actor; a PENDING
  // stage keeps the participation shape check even when a decision row exists
  // (a stage bounced to `changes_requested` carries a row but has not run).
  const completedStageIds = new Set<string>(
    Array.isArray(state.completedStageIds)
      ? (state.completedStageIds as unknown[]).filter(
          (id): id is string => typeof id === "string",
        )
      : [],
  );

  // SUP-17647: the recorded decision actor per stage. A completed stage with a
  // row in this map is judged by the agent that recorded its decision; a
  // stage without a row — or a pending stage that carries one — keeps the
  // participation shape check. Read scoped to the issue so a decision on
  // another card can never discharge a rung here.
  const stageDecisionActor = await listLatestDecisionActorByStageId(
    db,
    companyId,
    issueId,
  );

  const agentIds = new Set<string>();
  for (const stage of stages) {
    for (const participant of stage.participants) {
      if (
        participant != null &&
        typeof participant === "object" &&
        (participant as { type?: unknown }).type === "agent" &&
        typeof (participant as { agentId?: unknown }).agentId === "string"
      ) {
        agentIds.add((participant as { agentId: string }).agentId);
      }
    }
  }
  // Include the principal's agent ids so the read below can resolve their
  // urlKeys too (needed to tell a principal-held rung from an ordinary one).
  for (const agentId of gated.agentIds) agentIds.add(agentId);
  // Include the recorded decision actors so the read below can resolve THEIR
  // urlKeys too — a completed rung is judged by its actor, not its participants
  // (SUP-17647).
  for (const actorAgentId of stageDecisionActor.values()) {
    if (actorAgentId !== null) agentIds.add(actorAgentId);
  }

  const agentIdToUrlKey = new Map<string, string | null>();
  if (agentIds.size > 0) {
    const agentRows = await db
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(inArray(agents.id, [...agentIds]), eq(agents.companyId, companyId)));
    for (const row of agentRows) {
      agentIdToUrlKey.set(row.id, normalizeAgentUrlKey(row.name));
    }
  }

  // The urlKeys the principal resolves to. A rung whose required agent urlKey
  // lands here is the principal's own rung and gets re-seated.
  const principalUrlKeys = new Set<string>();
  for (const agentId of gated.agentIds) {
    const urlKey = agentIdToUrlKey.get(agentId);
    if (urlKey !== null && urlKey !== undefined) principalUrlKeys.add(urlKey);
  }

  const requirementCount = ADR072_CLOSE_LADDER.length;

  // Per-requirement satisfaction predicate. A COMPLETED stage with a recorded
  // decision is judged by the agent that recorded it (SUP-17647); every other
  // stage — pending (including `changes_requested`-bounced), or with no
  // decision row — keeps the participation shape check. Both forms PRESERVE the
  // SUP-15650 re-seat: a
  // rung whose required agent urlKey is the gated principal's is satisfied
  // only by an INDEPENDENT (non-principal) agent — a self-held rung is not a
  // rung.
  const stageSatisfiesRequirement = (
    stage: { id: string | null; type: string | null; participants: unknown[] },
    requirementIndex: number,
  ): boolean => {
    const requirement = ADR072_CLOSE_LADDER[requirementIndex];
    if (stage.type !== requirement.stageType) return false;
    const principalHoldsRung = principalUrlKeys.has(requirement.agentUrlKey);

    // SUP-17647: a COMPLETED stage with a recorded decision is judged by the
    // ACTOR that recorded it — not by a co-participant who never acted. A
    // co-participant of the required agent does NOT satisfy it. A PENDING
    // stage (not in completedStageIds) falls through to the participation
    // check below even when it carries a decision row: a stage bounced to
    // `changes_requested` has a row but has not run.
    if (
      stage.id !== null &&
      completedStageIds.has(stage.id) &&
      stageDecisionActor.has(stage.id)
    ) {
      const actorAgentId = stageDecisionActor.get(stage.id);
      if (typeof actorAgentId !== "string") return false;
      if (principalHoldsRung) {
        // Re-seated rung: satisfied only by an INDEPENDENT (non-principal)
        // recorded actor. A rung the principal recorded itself is not a rung —
        // the gate must move to another agent, never drop.
        return !gated.agentIds.has(actorAgentId);
      }
      // Ordinary rung: the recorded actor must resolve to the required agent.
      return agentIdToUrlKey.get(actorAgentId) === requirement.agentUrlKey;
    }

    // Pending / not-yet-run stage (no recorded decision): the unchanged
    // participation shape check. A co-participant of the required agent counts.
    return stage.participants.some((participant) => {
      if (
        participant == null ||
        typeof participant !== "object" ||
        (participant as { type?: unknown }).type !== "agent" ||
        typeof (participant as { agentId?: unknown }).agentId !== "string"
      ) {
        return false;
      }
      const agentId = (participant as { agentId: string }).agentId;
      if (principalHoldsRung) {
        // Re-seated rung: satisfied only by an INDEPENDENT (non-principal)
        // agent participant. A rung held only by the principal is not a
        // rung — the gate must move to another agent, never drop.
        return !gated.agentIds.has(agentId);
      }
      // Ordinary rung: the participant must resolve to the required agent.
      return agentIdToUrlKey.get(agentId) === requirement.agentUrlKey;
    });
  };

  // Ordered forward scan (SUP-16532 / ADR-102 M3): a single pass keeps a
  // requirement cursor and advances it on each in-order match. A requirement
  // matched only OUT OF ORDER (its stage lands before an earlier-required
  // stage) is recorded separately rather than accepted, so the final approver
  // can no longer sign off before the Definition-of-Done gate runs.
  let cursor = 0;
  const matchedOutOfOrder = new Map<number, {
    stageIndex: number;
    stageId: string | null;
    reseated: boolean;
  }>();
  for (const [stageIndex, stage] of stages.entries()) {
    const matches: number[] = [];
    for (let i = 0; i < requirementCount; i += 1) {
      if (stageSatisfiesRequirement(stage, i)) matches.push(i);
    }
    if (matches.includes(cursor)) {
      // In-order: consume this requirement, and any consecutive requirement the
      // same stage also satisfies (a review stage may carry several review rungs).
      while (cursor < requirementCount && matches.includes(cursor)) cursor += 1;
    } else {
      // No in-order progress here: any LATER requirement this stage satisfies
      // appears before the rung still owed — an ordering violation.
      for (const j of matches) {
        if (j > cursor && !matchedOutOfOrder.has(j)) {
          matchedOutOfOrder.set(j, {
            stageIndex,
            stageId: stage.id,
            reseated: principalUrlKeys.has(ADR072_CLOSE_LADDER[j].agentUrlKey),
          });
        }
      }
    }
  }

  const missingStageLabels: string[] = [];
  const outOfOrderStageLabels: string[] = [];
  const outOfOrderMatches: Adr072CloseLadderShape["outOfOrderMatches"] = [];
  for (let i = 0; i < requirementCount; i += 1) {
    // An out-of-order approval remains a violation even if a later duplicate
    // matches in order: the approver signed before the Definition-of-Done reviews.
    // Only a re-seated review rung seen early can be discharged by a later
    // in-order match, so an earlier generic review does not poison that rung.
    if (
      matchedOutOfOrder.has(i) &&
      !(
        ADR072_CLOSE_LADDER[i].stageType === "review" &&
        principalUrlKeys.has(ADR072_CLOSE_LADDER[i].agentUrlKey) &&
        i < cursor
      )
    ) {
      outOfOrderStageLabels.push(ADR072_CLOSE_LADDER[i].label);
      const match = matchedOutOfOrder.get(i);
      if (match) {
        outOfOrderMatches.push({
          label: ADR072_CLOSE_LADDER[i].label,
          ...match,
        });
      }
      continue;
    }
    if (i < cursor) continue; // satisfied in order
    missingStageLabels.push(ADR072_CLOSE_LADDER[i].label);
  }
  return { missingStageLabels, outOfOrderStageLabels, outOfOrderMatches };
}

/**
 * Gate an issue's transition to `done`. Runs the pre-network fail-closed review
 * gates first — mechanism C (an unrun review ladder, SUP-14446), mechanism A
 * (a ladder-less decomposed parent over 2+ laddered children, SUP-14561), and
 * mechanism D (a shape-incomplete ADR-072 close ladder, SUP-14579) — and only
 * then the sanctioned no-deliverable-head `override`, which lands the close
 * with an audit row and waives ONLY the linked-PR / branch-ahead head check.
 * Because the override sits after the three refusals, a parent that owes a
 * ladder (unrun, ungated decomposed, or shape-incomplete) is refused before the
 * disposition is ever read — it cannot reach them and waive them (SUP-13724 §1:
 * the disposition may arm a ladder, never replace one). A card that genuinely
 * owes no content and owes no ladder reaches the override unchanged. Then the
 * guard verifies the PR/GitHub delivery and tier declaration and applies the
 * open-PR block. `decisionCarried` applies the ADR-074 D6 carve-out for
 * decision-carrying board closes. Every refusal, override, and skip records an
 * audit row.
 */
async function evaluateDoneTransitionGuardCore(
  db: Db,
  issue: {
    id: string;
    companyId: string;
    identifier: string | null;
    projectId: string | null;
    projectWorkspaceId: string | null;
    executionWorkspaceId: string | null;
    parentId?: string | null;
    createdByAgentId?: string | null;
    assigneeAgentId?: string | null;
    executionPolicy?: unknown;
    executionState?: unknown;
    deliveryRequirement?: IssueDeliveryRequirement | null;
    doneTransitionAuditProvenance?: DoneTransitionAuditProvenance;
    // The status version before this close; it binds a requirement-change
    // marker to the close (SUP-24429).
    statusVersion?: number;
  },
  override: DoneTransitionOverride | null,
  decisionCarried: boolean = false,
  // ADR-103 M3.6: out-parameter the census the core already computed, so the
  // exported wrapper can audit a below-threshold carve-out on a successful close
  // without issuing a second countLadderedChildren query.
  // `quiet` evaluates without writing audit rows (the SUP-25193 attach preflight).
  observer?: { census?: DoneTransitionCensus; landingContext?: IssueRepoContext; quiet?: boolean },
  // SUP-24429: the requirement stored before the close request; undefined when
  // the caller's request does not change it.
  storedDeliveryRequirement?: IssueDeliveryRequirement | null,
  landingDebtOwed = false,
  closeComment: string | null = null,
): Promise<DoneTransitionGuardResult> {
  const writeAudit: typeof writeAuditLog = observer?.quiet ? async () => {} : writeAuditLog;
  const writeSkippedAudit: typeof writeGuardSkippedAuditLog = observer?.quiet ? async () => {} : writeGuardSkippedAuditLog;
  const fallback = (reason: string, skipped = false, skipReason: string | null = null): DoneTransitionGuardResult => ({
    allowed: true,
    reason,
    aheadBy: null,
    branch: null,
    defaultRef: null,
    owner: null,
    repo: null,
    skipped,
    skipReason: skipReason && prSkipReason ? `${skipReason}; ${prSkipReason}` : (skipReason ?? prSkipReason),
  });

  let reviewLadder = evaluateReviewLadderSatisfaction(
    issue.executionPolicy,
    issue.executionState,
    decisionCarried,
  );

  // SUP-14912: a reopen nulls the `executionState` projection while the durable
  // decision rows survive. Before refusing, recover satisfaction from
  // `issue_execution_decisions` — a stage whose LATEST decision is `approved` is
  // satisfied regardless of the projection (a later `changes_requested`
  // supersedes the approval and is not recovered). Runs only in the fallback
  // case (ladder present and unsatisfied by the projection); on a DB error it
  // throws and fails the close closed, same as mechanism A.
  if (reviewLadder !== null && !reviewLadder.satisfied) {
    const decisionSatisfiedStageIds = await listDecisionSatisfiedStageIds(
      db,
      issue.companyId,
      issue.id,
    );
    const recovered = evaluateReviewLadderSatisfaction(
      issue.executionPolicy,
      issue.executionState,
      decisionCarried,
      decisionSatisfiedStageIds,
    );
    if (recovered !== null) {
      reviewLadder = recovered;
      if (recovered.satisfied) {
        void writeAudit(db, issue, "issue.done_transition_ladder_recovered_from_decisions", {
          reason: "review_ladder_recovered_from_decisions",
          completedStageIds: recovered.completedStageIds,
          skippedStageIds: recovered.skippedStageIds,
          decisionCarried,
        });
      }
    }
  }

  // SUP-14561 (mechanism A): a ladder-less parent is only suspect when its
  // children demonstrably ran ladders. Query the decomposition only in that
  // case; a parent that carries its own ladder is governed by mechanism C.
  const mechanismA =
    reviewLadder === null
      ? await countLadderedChildren(db, issue.companyId, issue.id)
      : null;
  if (mechanismA !== null && observer) observer.census = mechanismA;

  // SUP-14579 (mechanism D / ADR-072 close-ladder shape): a decomposed parent
  // whose review ladder is satisfied but shape-incomplete (missing one of the
  // three close-ladder stages) must not close ungated. The shape check applies at
  // every tree depth — a nested parent closing a decomposed body of work is the
  // same defect a top-level one is, so the original `parentId === null` depth
  // gate was removed (SUP-14640). Any parent sitting over two or more laddered
  // children is subject to it; the agent-resolution read happens here so the
  // override path below can record its own audit action. Computed eagerly — it
  // is a local indexed read and only runs in the pre-network zone.
  let ladderShape: {
    ladderedChildCount: number;
    ladderedChildIdentifiers: string[];
    excludedChildIdentifiers: string[];
    missingStageLabels: string[];
    outOfOrderStageLabels: string[];
    outOfOrderMatches: Adr072CloseLadderShape["outOfOrderMatches"];
  } | null = null;
  if (reviewLadder !== null && reviewLadder.satisfied) {
    const laddered = await countLadderedChildren(db, issue.companyId, issue.id);
    if (observer) observer.census = laddered;
    if (laddered.count >= 2) {
      const { missingStageLabels, outOfOrderStageLabels, outOfOrderMatches } =
        await findMissingAdr072CloseLadderStages(
          db,
          issue.companyId,
          issue.id,
          issue.executionPolicy,
          issue.executionState,
          issue.createdByAgentId,
        );
      if (missingStageLabels.length > 0 || outOfOrderStageLabels.length > 0) {
        ladderShape = {
          ladderedChildCount: laddered.count,
          ladderedChildIdentifiers: laddered.identifiers,
          excludedChildIdentifiers: laddered.excludedChildIdentifiers,
          missingStageLabels,
          outOfOrderStageLabels,
          outOfOrderMatches,
        };
      }
    }
  }

  // SUP-14878: the no-deliverable-head override is a HEAD-CHECK WAIVER, not a
  // review-gate waiver. It is consumed after the mechanism C / A / D refusals
  // below (see the block immediately before the linked-PR zone) so a disposition
  // can no longer reach — and waive — a ladder this parent owes.

  // SUP-14446 mechanism C: fail closed on an unrun review ladder. This runs
  // before any GitHub/network path so an unsatisfied ladder can never be
  // waved through by a credential-less or network-fail-open configuration.
  if (reviewLadder !== null && !reviewLadder.satisfied) {
    const first = reviewLadder.firstUnsatisfiedStage;
    await writeLadderRefusalAuditLog(db, issue, {
      ...(issue.doneTransitionAuditProvenance
        ? {
            callingActor: issue.doneTransitionAuditProvenance.actorId,
          }
        : {}),
      reason: `review_ladder_unsatisfied:${first?.id ?? "unknown"}`,
      skipReason: `review_ladder_unsatisfied:${first?.id ?? "unknown"}`,
      stageIndex: reviewLadder.firstUnsatisfiedIndex,
      stageType: first?.type ?? null,
      unsatisfiedStageIds: reviewLadder.unsatisfiedStageIds,
      completedStageIds: reviewLadder.completedStageIds,
      skippedStageIds: reviewLadder.skippedStageIds,
      ladderStateKey: reviewLadderStateKey(reviewLadder),
      decisionCarried,
    });
    return {
      allowed: false,
      reason:
        `Review ladder unsatisfied: stage ${reviewLadder.firstUnsatisfiedIndex + 1} of ` +
        `${reviewLadder.totalStages} (${first?.type ?? "unknown"}, ${first?.id ?? "unknown"}) has no recorded decision — ` +
        "its id is in neither completedStageIds nor skippedStageIds, and no approved decision row is recorded for it. " +
        "Record the stage's approval (or skip it) before marking the issue done. " +
        "A no-deliverable-head override does not clear a review-ladder refusal.",
      aheadBy: null,
      branch: null,
      defaultRef: null,
      owner: null,
      repo: null,
      ladderUnsatisfied: true,
      mechanism: "C",
      remedy:
        "Record the unsatisfied review stage's approval (or skip it) before marking the issue done — " +
        "the review ladder must be complete before a close, and a no-deliverable-head override does not " +
        "clear a review-ladder refusal.",
      skipped: false,
      skipReason: null,
    };
  }

  // SUP-14561 (mechanism A): refuse a ladder-less parent over a decomposed
  // body of work. No execution policy (or an empty one) was attached to this
  // issue, yet two or more children each ran a review ladder — the work was
  // gated at the children and the parent would close ungated. Fail closed
  // here, in the same pre-network zone as mechanism C.
  if (mechanismA !== null && mechanismA.count >= 2) {
    void writeAudit(db, issue, "issue.done_transition_null_policy_refused", {
      reason: "ungated_decomposed_parent",
      ladderedChildCount: mechanismA.count,
      ladderedChildIdentifiers: mechanismA.identifiers,
      excludedChildIdentifiers: mechanismA.excludedChildIdentifiers,
      source: "done_transition_guard",
    });
    return {
      allowed: false,
      reason:
        `Mechanism A (ungated decomposed parent) refused: this issue carries no review ladder, ` +
        `but ${mechanismA.count} child issues each ran one (${mechanismA.identifiers.join(", ")}). ` +
        "The decomposed work was gated at the children; closing the parent ungated would ship it " +
        "with no verification gate and no approval. Attach an execution policy with a review ladder " +
        "to this issue.",
      aheadBy: null,
      branch: null,
      defaultRef: null,
      owner: null,
      repo: null,
      mechanism: "A",
      remedy:
        "Attach an execution policy with a review ladder to this issue, then record each stage's decision " +
        "before marking it done.",
      ladderedChildIdentifiers: mechanismA.identifiers,
      excludedChildIdentifiers: mechanismA.excludedChildIdentifiers,
      skipped: false,
      skipReason: null,
    };
  }

  // SUP-14579 (mechanism D / ADR-072 close-ladder shape): fail closed when a
  // decomposed parent's review ladder is satisfied but shape-incomplete, at any
  // tree depth (the `parentId === null` depth gate was removed in SUP-14640).
  // Runs in the same pre-network zone as mechanisms A and C.
  if (ladderShape !== null) {
    void writeAudit(db, issue, "issue.done_transition_ladder_shape_refused", {
      reason: "adr072_close_ladder_shape_incomplete",
      missingStageLabels: ladderShape.missingStageLabels,
      outOfOrderStageLabels: ladderShape.outOfOrderStageLabels,
      outOfOrderMatches: ladderShape.outOfOrderMatches,
      ladderedChildCount: ladderShape.ladderedChildCount,
      ladderedChildIdentifiers: ladderShape.ladderedChildIdentifiers,
      excludedChildIdentifiers: ladderShape.excludedChildIdentifiers,
      source: "done_transition_guard",
    });
    // SUP-16532: name the ordering violation distinctly from a missing rung.
    const defects: string[] = [];
    if (ladderShape.missingStageLabels.length > 0) {
      defects.push(
        `missing the ADR-072 close-ladder stage(s): ${ladderShape.missingStageLabels.join(", ")}`,
      );
    }
    if (ladderShape.outOfOrderStageLabels.length > 0) {
      defects.push(
        `the ADR-072 close-ladder stage(s) ${ladderShape.outOfOrderStageLabels.join(
          ", ",
        )} appear out of order (each lands before an earlier-required close-ladder stage)`,
      );
    }
    const remedy =
      ladderShape.outOfOrderStageLabels.length > 0
        ? "Add any missing review/approval stages and place every close-ladder stage in the ADR-072 order (review:support-QAE, review:coder-LE, approval:exec-CTO)."
        : "Add the missing review/approval stages to this issue's execution policy.";
    // ADR-103 M3.4: name the actual remedies in the SUP-17167 shape first —
    // re-parent the procedural child to an ancestor, or declare it process —
    // before the "add the missing stages" step, which is legal only while the
    // pointer has not advanced past the first close-ladder rung (ADR-102 M1).
    // The procedural child that armed this gate is what makes the ladder
    // non-conforming; adding stages to an already-advanced ladder wedges it.
    const mechanismRemedy =
      "Re-parent the procedural child that armed this close gate to an ancestor, or declare it " +
      "`work-type:process` (or `parent_link_kind: 'process'`); adding a stage " +
      "to this ladder is legal only while the pointer has not advanced past the first close-ladder " +
      `rung (ADR-102 M1). Then ${remedy.charAt(0).toLowerCase()}${remedy.slice(1)}`;
    const diagnosis =
      `Mechanism D (ADR-072 close-ladder shape) refused: this issue is a ` +
      `decomposed parent over ${ladderShape.ladderedChildCount} laddered children ` +
      `(${ladderShape.ladderedChildIdentifiers.join(", ")}), and its review ladder is ${defects.join(
        "; ",
      )}.`;
    return {
      allowed: false,
      reason: `${diagnosis} ${remedy}`,
      diagnosis,
      aheadBy: null,
      branch: null,
      defaultRef: null,
      owner: null,
      repo: null,
      mechanism: "D",
      remedy: mechanismRemedy,
      missingStageLabels: ladderShape.missingStageLabels,
      outOfOrderStageLabels: ladderShape.outOfOrderStageLabels,
      outOfOrderMatches: ladderShape.outOfOrderMatches,
      ladderedChildCount: ladderShape.ladderedChildCount,
      ladderedChildIdentifiers: ladderShape.ladderedChildIdentifiers,
      excludedChildIdentifiers: ladderShape.excludedChildIdentifiers,
      skipped: false,
      skipReason: null,
    };
  }

  // SUP-24429: the skip follows the requirement stored before this request.
  // A close request that just relabelled a repository_delivery card record_only
  // falls through to the repository landing check below. A caller that passes
  // no stored requirement changes nothing in that request.
  if (
    !landingDebtOwed &&
    issue.deliveryRequirement === "record_only" &&
    (storedDeliveryRequirement === undefined || storedDeliveryRequirement === "record_only")
  ) {
    return {
      allowed: true,
      reason: "Record-only delivery requirement: repository/PR delivery is not required; transition allowed",
      aheadBy: null,
      branch: null,
      defaultRef: null,
      owner: null,
      repo: null,
      skipped: true,
      skipReason: "record_only_delivery_skipped",
    };
  }
  // An approval or no-deliverable override cannot discharge already-owed landing.
  if (landingDebtOwed) {
    override = null;
    decisionCarried = false;
  }

  // SUP-14878: head-check waiver. A card that passed all three review gates
  // above (or owes none) may still carry a no-deliverable-head disposition. It
  // lands the close with an audit row and waives ONLY the linked-PR /
  // branch-ahead checks that follow — those never run. Placing it here, after
  // the mechanism C / A / D refusals, is the fix: the disposition is a waiver of
  // the head check, and it can no longer reach (or waive) a ladder this parent
  // owes (SUP-13724 §1). A card that owes a ladder was already refused above.
  let overrideRefusal: string | null = null;
  if (override?.disposition === "control-plane-operation-no-deliverable") {
    try {
      const ownership = await resolveCardDeliveryBranchOwnership(db, issue.companyId, issue.id);
      if (ownership.legitimate && ownership.branch !== null) {
        overrideRefusal = "Override refused: control-plane-operation-no-deliverable requires no legitimate delivery branch, but this issue has one.";
      }
    } catch (err) {
      overrideRefusal = `Override refused: control-plane-operation-no-deliverable could not verify delivery-branch ownership (${err instanceof Error ? err.message : "unknown"}).`;
    }
  }
  if (overrideRefusal !== null) {
    return {
      allowed: false,
      reason: overrideRefusal,
      aheadBy: null,
      branch: null,
      defaultRef: null,
      owner: null,
      repo: null,
      skipped: false,
      skipReason: null,
    };
  }
  if (override && NO_DELIVERABLE_HEAD_DISPOSITIONS.has(override.disposition)) {
    void writeAudit(db, issue, "issue.done_transition_override", {
      disposition: override.disposition,
      overrideReason: override.reason ?? null,
      source: "done_transition_guard",
    });
    return {
      allowed: true,
      reason: `Override accepted: ${override.disposition}`,
      aheadBy: null,
      branch: null,
      defaultRef: null,
      owner: null,
      repo: null,
      skipped: false,
      skipReason: null,
    };
  }

  // Only PRs we can positively prove are open may block `done`. An external-object
  // row is created from a mere URL mention with `data` NULL, and is hydrated later by
  // a refresh that calls the GitHub API — the same call that 401s under SUP-13038.
  // Treating an unhydrated row as open would block `done` on any issue that merely
  // links a PR (including already-merged or unrelated ones) in exactly the
  // credential-less configuration this guard is built for. Fail open on unknown.
  let prSkipReason: string | null = null;
  let cachedCtx: IssueRepoContext | null | undefined;
  const getCtx = async (): Promise<IssueRepoContext | null> => {
    if (cachedCtx === undefined) {
      cachedCtx = await resolveIssueRepoContext(db, issue);
      if (observer && cachedCtx) observer.landingContext = cachedCtx;
    }
    return cachedCtx;
  };

  let resolvedPrs = await resolveLinkedPullRequestsWithState(
    db, issue.companyId, issue.id, { includeDrafts: true },
  );
  // SUP-25777: only the card's PR mentions and PR work products (not the
  // live-discovered PRs added below, which merely carry the identifier) link a
  // merged PR to the card.
  const cardLinkedPrs = cardLinkedPullRequestReader(db, issue);

  // SUP-13831: zero cached mention rows is a false negative when the PR was
  // never posted with its full URL. Live-discover open PRs carrying the issue
  // identifier; failures are counted in skipReason and the compare flow below
  // still applies.
  if (!resolvedPrs.some((p) => !p.draft)) {
    let live: { prs: LinkedPullRequest[]; error: string | null } = { prs: [], error: null };
    try {
      const liveCtx = await getCtx();
      live = await liveDiscoverOpenLinkedPullRequests(db, issue, liveCtx);
    } catch {
      live = { prs: [], error: "ctx" };
    }
    const known = new Set(resolvedPrs.map((p) => p.displayName.toLowerCase()));
    const discovered = live.prs.filter((p) => !known.has(p.displayName.toLowerCase()));
    if (discovered.length > 0) {
      resolvedPrs = [...resolvedPrs, ...discovered];
      prSkipReason = appendSkipReason(prSkipReason, `live_linked_pr_discovered:${discovered.length}`);
    } else if (live.error !== null) {
      prSkipReason = appendSkipReason(prSkipReason, `live_pr_discovery_failed:${live.error}`);
    }
  }

  // Best-effort synchronous hydration: attempt to fetch current state from GitHub for
  // any unhydrated (cachedState === null) rows and any cached-"open" rows. A cached
  // "open" is positive proof only as of the last successful refresh; a PR merged
  // since then (e.g. the merge→sweep-rehydration window) must not block `done` on
  // stale state. A thrown/failed hydration must NOT throw — degrade to the cached
  // state. We only hydrate if a company token is available; if token resolution
  // itself fails, we keep the cached states as-is.
  try {
    const tokenResult = await resolveGitHubToken(db, issue.companyId);
    if (tokenResult.token !== null) {
      const toHydrate = resolvedPrs.filter((p) => p.cachedState === null || p.cachedState === "open");
      if (toHydrate.length > 0) {
        const hydrated = await Promise.all(
          toHydrate.map(async (p) => (await hydrateLinkedPrState(p, tokenResult.token)).pr),
        );
        const hydratedMap = new Map(hydrated.map((p) => [p.id, p] as const));
        resolvedPrs = resolvedPrs.map((p) => hydratedMap.get(p.id) ?? p);
      }
    }
  } catch {
    // Token resolution failed — keep cached states, proceed to skipReason below.
  }

  // Only positively-proven-open PRs may block `done`. A cached "open" whose last
  // refresh errored github_auth_required could not be re-verified: the refresh path
  // persists that code when the provider rejects the credential (missing company
  // token, SUP-12987), and the guard above could not re-hydrate it either (no token,
  // or the live call failed). It is not positive proof the PR is open now, so — like
  // an unhydrated row — it fails open on unknown. A successful live re-hydration
  // clears lastErrorCode, so only genuinely unverified rows are excluded.
  const staleOpenUnverifiable = resolvedPrs.filter(
    (p) => p.cachedState === "open" && p.lastErrorCode === "github_auth_required",
  );
  if (staleOpenUnverifiable.length > 0) {
    prSkipReason = appendSkipReason(prSkipReason, `stale_open_unverifiable:${staleOpenUnverifiable.length}`);
    void writeAudit(db, issue, "issue.done_transition_guard_failed_open", {
      reason: `stale_open_unverifiable:${staleOpenUnverifiable.length}`,
      prs: staleOpenUnverifiable.map((p) => p.displayName).join(", "),
    });
  }
  const isOwnDraft = await loadOwnPullRequestPredicate(db, issue, resolvedPrs.filter((pr) => pr.draft));
  const openPrs = resolvedPrs.filter(
    (p) =>
      p.cachedState === "open" &&
      p.lastErrorCode !== "github_auth_required" &&
      (!p.draft || isOwnDraft(p)),
  );
  const unhydratedCount = resolvedPrs.filter((p) => p.cachedState === null).length;
  if (unhydratedCount > 0) {
    prSkipReason = appendSkipReason(prSkipReason, `unhydrated_linked_prs:${unhydratedCount}`);
  }

  if (openPrs.length > 0) {
    const prNames = openPrs.map((p) => p.displayName).join(", ");
    // Decision-carried closes are an approval: preflightTerminalApproval owns
    // their draft refusal (approval_final_delivery_preflight), so only plain closes refuse here.
    const draftPrs = decisionCarried ? [] : openPrs.filter((p) => p.draft);
    if (draftPrs.length > 0) {
      const draftNames = draftPrs.map((p) => p.displayName).join(", ");
      const draftRemedy = `Promote ${draftPrs.length === 1 ? "it" : "them"} out of draft before closing done or publishing approval.`;
      return {
        allowed: false,
        reason: `head_draft: ${draftNames} ${draftPrs.length === 1 ? "is an" : "are"} open draft PR${draftPrs.length === 1 ? "" : "s"}; ${draftRemedy}`,
        aheadBy: null,
        branch: null,
        defaultRef: null,
        owner: null,
        repo: null,
        mechanism: "delivery",
        remedy: draftRemedy,
        skipped: false,
        skipReason: "head_draft",
      };
    }
    if (decisionCarried) {
      // SUP-14429 (mechanism B): narrow the D6 waiver to what it actually covers.
      // An open linked PR held by an undismissed external CHANGES_REQUESTED review
      // is a pre-existing, externally-visible refusal — it is NOT the card
      // observing its own merge (the SUP-13207 deadlock the waiver below exists
      // for). Waiving it would close the card done over a PR that can never merge
      // and arm a merge against a head that will not land, leaving the PR open
      // forever with no trace on the issue. Only a live GraphQL reviewDecision of
      // exactly CHANGES_REQUESTED refuses; every other outcome (APPROVED,
      // REVIEW_REQUIRED, null — including "could not be resolved") keeps the
      // waiver, per the fail-open-on-unknown contract (SUP-14429 AC4).
      const refused = openPrs.filter((p) => p.reviewDecision === "CHANGES_REQUESTED");
      if (refused.length > 0) {
        const refusalToken = `open_linked_prs_changes_requested:${refused.length}`;
        const refusedNames = refused.map((p) => p.displayName).join(", ");
        void writeAudit(db, issue, "issue.done_transition_guard_skipped", {
          reason: refusalToken,
          skipReason: refusalToken,
          prs: refusedNames,
        });
        return {
          allowed: false,
          reason:
            `Issue has ${refused.length} open linked PR${refused.length === 1 ? "" : "s"} ` +
            `held unmergeable by an undismissed external CHANGES_REQUESTED review (${refusedNames}). ` +
            "Dismiss or resolve the external review and re-approve, or set doneTransitionOverride to a " +
            `sanctioned no-deliverable-head disposition (${[...NO_DELIVERABLE_HEAD_DISPOSITIONS].join(" / ")}). ` +
            "The decision-carrying carve-out does not waive a PR an external reviewer is refusing.",
          aheadBy: null,
          branch: null,
          defaultRef: null,
          owner: null,
          repo: null,
          mechanism: "delivery",
          skipped: false,
          skipReason: refusalToken,
        };
      }
      // A review approval is exactly what arms the merge (armMergeOnApproval):
      // blocking the approval on the open PR it approves deadlocks the
      // approval circuit (SUP-13207, board direction B). Plain (non-decision)
      // closes must still land the PRs first.
      void writeAudit(db, issue, "issue.done_transition_guard_skipped", {
        reason: `open_linked_prs_decision_carried:${openPrs.length}`,
        skipReason: `open_linked_prs_decision_carried:${openPrs.length}`,
        prs: prNames,
        // SUP-24429: this row is a landing-backstop candidate. When the close
        // request relabelled the stored requirement, name both sides and the
        // status version this close produces, so the backstop keeps sweeping
        // the card under a live record_only label until a later close.
        ...(storedDeliveryRequirement !== undefined && storedDeliveryRequirement !== issue.deliveryRequirement
          ? {
              storedDeliveryRequirement,
              requestedDeliveryRequirement: issue.deliveryRequirement ?? null,
              ...(issue.statusVersion !== undefined ? { closeStatusVersion: issue.statusVersion + 1 } : {}),
            }
          : {}),
      });
      return {
        allowed: true,
        reason:
          `Decision-carrying transition exempted from the open-linked-PR block: ` +
          `Issue has ${openPrs.length} open linked PR${openPrs.length === 1 ? "" : "s"} (${prNames}). ` +
          "The approval arms the merge rather than closing the issue — the PR(s) stay open until the merge lands.",
        aheadBy: null,
        branch: null,
        defaultRef: null,
        owner: null,
        repo: null,
        skipped: false,
        skipReason: prSkipReason,
      };
    }
    void writeAudit(db, issue, "issue.done_transition_guard_skipped", {
      reason: `open_linked_prs:${openPrs.length}`,
      skipReason: `open_linked_prs:${openPrs.length}`,
      prs: prNames,
    });
    return {
      allowed: false,
      reason:
        `Issue has ${openPrs.length} open linked PR${openPrs.length === 1 ? "" : "s"} (${prNames}). ` +
        "Land them (merge or close the PRs) before marking done, or set doneTransitionOverride to a " +
        `sanctioned no-deliverable-head disposition (${[...NO_DELIVERABLE_HEAD_DISPOSITIONS].join(" / ")}). ` +
        "A done-tier declaration alone does not clear this block — the tier check runs after this guard.",
      aheadBy: null,
      branch: null,
      defaultRef: null,
      owner: null,
      repo: null,
      mechanism: "delivery",
      skipped: false,
      skipReason: null,
    };
  }

  const ctx = await getCtx();
  if (!ctx || !ctx.repoUrl || !ctx.defaultRef) {
    return fallback("No resolvable execution workspace or repo context; transition allowed");
  }

  const parsed = parseRepoUrl(ctx.repoUrl);
  if (!parsed) {
    return fallback(
      `Could not parse repo URL from execution workspace; transition allowed`,
      true,
      `unparseable_repo_url:${ctx.repoUrl}`,
    );
  }

  const branch = ctx.branch;
  if (!branch) {
    return fallback("Execution workspace has no recorded branch; transition allowed");
  }

  let token: string | null;
  let tokenScope: GitHubTokenScope | null = null;
  let tokenSecretName: string | null = null;
  try {
    const tokenResult = await resolveGitHubToken(db, issue.companyId);
    token = tokenResult.token;
    if (tokenResult.token !== null) {
      tokenScope = tokenResult.scope;
      tokenSecretName = tokenResult.secretName;
    }
  } catch (err) {
    return fallback(
      "GitHub token resolution failed; transition allowed",
      true,
      `token_resolution_failed:${err instanceof Error ? err.message : "unknown"}`,
    );
  }

  if (!token) {
    return fallback(
      "GitHub token not configured for company; transition allowed",
      true,
      "token_missing",
    );
  }
  const liveDefaultBranch = liveDefaultBranchReader(parsed.hostname, parsed.owner, parsed.repo, token);
  const branchAbsentFallback = async (reason: string): Promise<DoneTransitionGuardResult> => {
    const ancestry = await checkBranchAbsentLandedAtTipAncestry(
      db,
      issue,
      closeComment,
      parsed,
      ctx.defaultRef!,
      branch,
    );
    if (ancestry.nonAncestorShas.length > 0) {
      await writeSkippedAudit(db, issue, {
        reason: BRANCH_ABSENT_SKIP_CLASS,
        branch,
        defaultRef: ctx.defaultRef,
        owner: parsed.owner,
        repo: parsed.repo,
        citedShas: ancestry.nonAncestorShas,
        citedShaAncestry: "not_ancestor",
      });
      return {
        allowed: false,
        reason:
          `Branch ${branch} is absent from the remote and cited landed-at-tip ` +
          `${ancestry.nonAncestorShas.length === 1 ? "SHA" : "SHAs"} ${ancestry.nonAncestorShas.join(", ")} ` +
          `${ancestry.nonAncestorShas.length === 1 ? "is" : "are"} not an ancestor of the default branch ` +
          `${ctx.defaultRef} in ${parsed.owner}/${parsed.repo}.`,
        aheadBy: null,
        branch,
        defaultRef: ctx.defaultRef,
        owner: parsed.owner,
        repo: parsed.repo,
        mechanism: "delivery",
        skipped: false,
        skipReason: null,
        citedShas: ancestry.nonAncestorShas,
      };
    }
    return fallback(reason, true, `branch_absent_on_remote:${branch}`);
  };

  let aheadBy: number | null;
  try {
    aheadBy = await githubCompareAheadBy(parsed.hostname, parsed.owner, parsed.repo, ctx.defaultRef, branch, token);
  } catch (err) {
    if (err instanceof GitHubAuthError) {
      return fallback(
        `GitHub compare API rejected the credential (HTTP ${err.status}); transition allowed`,
        true,
        `auth_failed:compare:${err.status}:scope=${tokenScope ?? "unknown"}:secretName=${tokenSecretName ?? "unknown"}`,
      );
    }
    if (err instanceof GitHubBranchNotFoundError) {
      // A 404 on the compare call means the branch does not exist on the remote.
      // Block only when the local worktree carries at least one commit that is
      // attributable to this issue: reachable from the workspace head, not
      // reachable from the remote base ref, and whose subject or trailer
      // references the issue identifier (matching the `fix(SUP-NNNNN):`
      // convention deliver.sh emits). Base drift alone — a worktree several
      // commits ahead of a stale local base with none attributable — must fail
      // open, because that state is a property of the checkout mechanism, not of
      // the issue's work (SUP-13205).
      //
      // A compare 404 is ambiguous (SUP-13831): it fires when the BASE ref is
      // unresolvable on the remote just as it does when the head branch is
      // absent. Probe the head ref directly before classifying the 404.
      const probe = await githubBranchExists(
        parsed.hostname,
        parsed.owner,
        parsed.repo,
        branch,
        token,
      );
      if (probe.outcome === "auth_failed") {
        return fallback(
          `GitHub ref probe rejected the credential (HTTP ${probe.status}); transition allowed`,
          true,
          `auth_failed:branch_probe:${probe.status}`,
        );
      }
      if (probe.outcome === "error") {
        return fallback(
          `Branch ${branch} ref probe could not be measured; transition allowed`,
          true,
          `branch_probe_failed:${branch}`,
        );
      }
      if (probe.outcome === "present") {
        // The head ref exists on the remote: the compare 404 was about the base
        // ref (unresolvable/stale on the remote) or a transient API state, not
        // the deliverable branch. Never report this as branch-absent.
        if (decisionCarried) {
          void writeAudit(db, issue, "issue.done_transition_guard_skipped", {
            reason: `compare_404_base_ref_unresolvable_decision_carried:${branch}`,
            skipReason: prSkipReason,
            branch,
            defaultRef: ctx.defaultRef,
            owner: parsed.owner,
            repo: parsed.repo,
          });
          return {
            allowed: true,
            reason:
              `Decision-carrying transition allowed: compare 404 for branch ${branch} but the branch exists on the remote ` +
              `(the base ref ${ctx.defaultRef} could not be resolved on the remote). ` +
              "The approval arms the merge rather than closing the issue — the branch lands with delivery.",
            aheadBy: null,
            branch,
            defaultRef: ctx.defaultRef,
            owner: parsed.owner,
            repo: parsed.repo,
            skipped: false,
            skipReason: prSkipReason,
          };
        }
        return fallback(
          `Branch ${branch} exists on the remote; the compare 404 indicates the base ref ${ctx.defaultRef} could not be resolved on the remote. Transition allowed`,
          true,
          `compare_404_base_ref_unresolvable:${branch}`,
        );
      }
      // probe.outcome === "absent": the dedicated ref probe confirms the branch
      // is genuinely absent from the remote. Existing attribution logic below.
      const attributionResult = ctx.worktreePath
        ? await countIssueAttributableCommits(ctx.worktreePath, ctx.defaultRef, issue.identifier)
        : null;
      const attributionUnverified = isLegacyProbeUnverified(attributionResult) ? attributionResult : null;
      const attribution = isLegacyProbeUnverified(attributionResult) ? null : attributionResult;
      if (attributionUnverified || (attribution && attribution.attributableCount > 0)) {
        // Carrier delivery: the deliverable is routinely merged from a shared
        // carrier branch or a differently-named head while this issue's own
        // execution branch is never pushed. The local worktree still carries the
        // pre-merge, issue-attributable commits, so attribution alone would block
        // work that is already merged and live. A merged PR naming the identifier,
        // from a branch naming the card or linked to it (SUP-25777), is positive
        // evidence of landing — fail open on it. A null attribution or
        // merged-PR result (git or GitHub ran and could not answer) still fails open
        // (SUP-13199); an unverified attribution fails closed, but only after the
        // merged-PR check finds no such PR (SUP-23163). Unreadable card links
        // fail closed too (SUP-25791).
        const deliveryHead = landingDebtOwed && issue.identifier ? await carrierDeliveryHead(ctx, parsed, token) : undefined;
        const mergedPr = issue.identifier
          ? await githubAttributedMergedPrForIdentifier(
              parsed.hostname,
              parsed.owner,
              parsed.repo,
              issue.identifier,
              token,
              landingDebtOwed ? deliveryHead?.head ?? null : undefined,
              liveDefaultBranch,
              cardLinkedPrs,
            )
          : null;
        const mergedPrCount = mergedPr?.count ?? null;
        if (mergedPr?.pr) {
          const attribution = mergedPrAttributionNote(parsed, issue.identifier!, mergedPr.pr);
          return {
            ...fallback(
              `Branch ${branch} is absent from the remote, but 1 merged PR references ${issue.identifier} (carrier delivery; ${attribution.text}); transition allowed`,
              true,
              appendSkipReason(`branch_absent_landed_via_merged_pr:${issue.identifier}:1`, attribution.token),
            ),
            landingVerified: true,
            landingProof: deliveryHead ?? undefined,
          };
        }
        // SUP-23163: an attribution probe that could not run safely or to
        // completion may hide attributable commits, so with no merged PR naming
        // the issue it refuses (fail closed) instead of failing open. A
        // decision-carrying transition keeps its exemption.
        if (attributionUnverified && !decisionCarried) {
          return legacyProbeUnverifiedRefusal(db, issue, "attribution", attributionUnverified, {
            aheadBy: null,
            branch,
            defaultRef: ctx.defaultRef,
            owner: parsed.owner,
            repo: parsed.repo,
            skipReason: prSkipReason,
          });
        }
        // SUP-25791: a merged PR from a branch that does not name the card counts
        // only through the card's links, so unreadable links refuse instead of
        // closing without the card's own branch. A decision-carrying transition
        // keeps its exemption.
        if (mergedPr?.cardLinksUnreadable && !decisionCarried) {
          return cardLinksUnreadableRefusal(db, issue, issue.identifier!, {
            aheadBy: null,
            branch,
            defaultRef: ctx.defaultRef,
            owner: parsed.owner,
            repo: parsed.repo,
            skipReason: prSkipReason,
          });
        }
        if (!attribution) {
          return branchAbsentFallback(`Branch ${branch} is absent from the remote; transition allowed`);
        }
        if (mergedPrCount === null) {
          return fallback(
            `Branch ${branch} is absent from the remote and the merged-PR probe for ${issue.identifier ?? "the issue"} could not be measured; transition allowed`,
            true,
            `branch_absent_merged_pr_probe_failed:${branch}`,
          );
        }
        if (decisionCarried) {
          // Defense-in-depth (SUP-13691): a 404 here means the branch was not
          // pushed (or the base ref did not resolve on the remote). The review
          // approval that arms the merge must not be blocked by the unpushed
          // branch it is approving (SUP-13207/13290 precedent); a plain close
          // still lands the deliverable first.
          void writeAudit(db, issue, "issue.done_transition_guard_skipped", {
            reason: `branch_absent_decision_carried:${branch}`,
            skipReason: `branch_absent_decision_carried:${branch}`,
            branch,
            defaultRef: ctx.defaultRef,
            owner: parsed.owner,
            repo: parsed.repo,
            aheadCount: attribution.aheadCount,
            attributableCommitCount: attribution.attributableCount,
            mergedPrCount,
          });
          return {
            allowed: true,
            reason:
              `Decision-carrying transition exempted from the branch-absent-on-remote block: ` +
              `Branch ${branch} is absent from the remote while the execution workspace carries ` +
              `${attribution.attributableCount} commit${attribution.attributableCount === 1 ? "" : "s"} attributable to ` +
              `${issue.identifier} and no merged PR references it. ` +
              "The approval arms the merge rather than closing the issue — the branch lands with delivery.",
            aheadBy: null,
            branch,
            defaultRef: ctx.defaultRef,
            owner: parsed.owner,
            repo: parsed.repo,
            skipped: false,
            skipReason: prSkipReason,
          };
        }
        await writeSkippedAudit(db, issue, {
          reason: "branch_absent_on_remote",
          branch,
          defaultRef: ctx.defaultRef,
          owner: parsed.owner,
          repo: parsed.repo,
          aheadCount: attribution.aheadCount,
          attributableCommitCount: attribution.attributableCount,
          mergedPrCount,
        });
        return {
          allowed: false,
          reason:
            `Branch ${branch} does not exist on the remote (${parsed.owner}/${parsed.repo}) ` +
            `while the execution workspace carries ${attribution.attributableCount} commit${attribution.attributableCount === 1 ? "" : "s"} ` +
            `attributable to ${issue.identifier} (subject/trailer reference) not reachable from the remote base ${ctx.defaultRef}, ` +
            `and no merged PR in ${parsed.owner}/${parsed.repo} references ${issue.identifier}. ` +
            "Push the branch and deliver via deliver.sh, or set doneTransitionOverride to a " +
            "sanctioned no-deliverable-head disposition.",
          aheadBy: null,
          branch,
          defaultRef: ctx.defaultRef,
          owner: parsed.owner,
          repo: parsed.repo,
          mechanism: "delivery",
          skipped: false,
          skipReason: null,
        };
      }
      return branchAbsentFallback(`Branch ${branch} is absent from the remote; transition allowed`);
    }
    return fallback(
      "GitHub compare API call failed; transition allowed",
      true,
      `compare_api_failed:${err instanceof Error ? err.message : "unknown"}`,
    );
  }

  if (aheadBy === null) {
    return fallback(
      `GitHub compare returned no ahead_by for branch ${branch}; transition allowed`,
      true,
      `compare_no_ahead_by:branch=${branch}`,
    );
  }

  if (aheadBy === 0) {
    let landingProof: LandingHeadProof | undefined;
    if (landingDebtOwed) {
      try {
        const head = await resolveGitHubRefHeadSha(parsed.hostname, parsed.owner, parsed.repo, branch, token);
        // The first compare used a moving branch name. Bind the proof to this
        // immutable head before allowing the finalizer to accept it.
        if (!head || await githubCompareAheadBy(parsed.hostname, parsed.owner, parsed.repo, ctx.defaultRef, head, token) !== 0) {
          return fallback("The current delivery head is not verified on the base; retry the landing check");
        }
        landingProof = { head, source: "remote" };
      } catch {
        return fallback("The current delivery head could not be verified; retry the landing check");
      }
    }
    return {
      allowed: true,
      landingVerified: true,
      landingProof,
      reason: `Branch ${branch} is not ahead of ${ctx.defaultRef}`,
      aheadBy: 0,
      branch,
      defaultRef: ctx.defaultRef,
      owner: parsed.owner,
      repo: parsed.repo,
      skipped: false,
      skipReason: prSkipReason,
    };
  }

  const identifier = issue.identifier;
  // SUP-25717: the branch name matches the identifier in any normalized form
  // (`fm/paperclip-sup25491-...` names SUP-25491); `/` separates path segments.
  const branchReferencesIdentifier =
    identifier !== null && textReferencesIssueIdentifier(branch, identifier, "branch");

  // SUP-13337: when the workspace branch does not reference the issue identifier, it
  // may belong to a different issue (shared/inherited worktrees, merge-X cards,
  // corrective children on a parent branch). The branch's own ahead/merged state is
  // then somebody else's delivery — it must not pass or fail THIS issue. Decide on
  // identifier-attributed commits and identifier-referencing merged PRs instead,
  // reusing the #294 helpers. Every such evaluation, allowed or blocked, records
  // `foreign_workspace_branch:<branch>:<identifier>` in skipReason so it is countable.
  if (identifier !== null && !branchReferencesIdentifier) {
    const foreignToken = `foreign_workspace_branch:${branch}:${identifier}`;
    const attributionResult = ctx.worktreePath
      ? await countIssueAttributableCommits(ctx.worktreePath, ctx.defaultRef, identifier)
      : null;
    const attributionUnverified = isLegacyProbeUnverified(attributionResult) ? attributionResult : null;
    const attribution = isLegacyProbeUnverified(attributionResult) ? null : attributionResult;
    const attributableCount = attribution?.attributableCount ?? 0;

    if (attributableCount > 0 && !landingDebtOwed) {
      return {
        allowed: true,
        reason:
          `Branch ${branch} does not reference ${identifier} (foreign/workspace-shared branch), ` +
          `but ${attributableCount} commit${attributableCount === 1 ? "" : "s"} on it are attributable to ${identifier}; transition allowed`,
        aheadBy,
        branch,
        defaultRef: ctx.defaultRef,
        owner: parsed.owner,
        repo: parsed.repo,
        skipped: false,
        skipReason: appendSkipReason(prSkipReason, foreignToken),
      };
    }

    if (decisionCarried) {
      // Same deadlock shape as the open-linked-PR block above, firing when the
      // open PR is unlinked/unhydrated: the approval that arms the merge must
      // not be blocked by the unmerged branch it is approving (SUP-13207).
      void writeAudit(db, issue, "issue.done_transition_guard_skipped", {
        reason: `ahead_by_no_merged_pr_decision_carried:${aheadBy}`,
        skipReason: appendSkipReason(
          foreignToken,
          `ahead_by_no_merged_pr_decision_carried:${aheadBy}`,
        ),
        branch,
        defaultRef: ctx.defaultRef,
        aheadBy,
      });
      return {
        allowed: true,
        reason:
          `Decision-carrying transition exempted from the ahead-of-base-without-merged-PR block: ` +
          `Branch ${branch} is ahead of ${ctx.defaultRef} by ${aheadBy} commits, does not reference ` +
          `${identifier} (foreign/workspace-shared branch), and carries no commit attributable to ${identifier}. ` +
          "The approval arms the merge rather than closing the issue — the branch stays unmerged until the PR lands.",
        aheadBy,
        branch,
        defaultRef: ctx.defaultRef,
        owner: parsed.owner,
        repo: parsed.repo,
        skipped: false,
        skipReason: prSkipReason,
      };
    }

    const deliveryHead = landingDebtOwed ? await carrierDeliveryHead(ctx, parsed, token) : undefined;
    const mergedPr = await githubAttributedMergedPrForIdentifier(
      parsed.hostname,
      parsed.owner,
      parsed.repo,
      identifier,
      token,
      landingDebtOwed ? deliveryHead?.head ?? null : undefined,
      liveDefaultBranch,
      cardLinkedPrs,
    );
    const mergedPrCount = mergedPr?.count ?? null;

    if (mergedPr?.pr) {
      const attribution = mergedPrAttributionNote(parsed, identifier, mergedPr.pr);
      return {
        allowed: true,
        landingVerified: true,
        landingProof: deliveryHead ?? undefined,
        reason:
          `Branch ${branch} does not reference ${identifier} (foreign/workspace-shared branch), ` +
          `but 1 merged PR references ${identifier} (carrier delivery; ${attribution.text}); transition allowed`,
        aheadBy,
        branch,
        defaultRef: ctx.defaultRef,
        owner: parsed.owner,
        repo: parsed.repo,
        skipped: false,
        skipReason: appendSkipReason(appendSkipReason(prSkipReason, foreignToken), attribution.token),
      };
    }

    // The fold merge queue squash-merges: a merged PR's branch stays ahead of the
    // base by its original commits, and the PR body carries no card identifier, so
    // neither probe above sees the delivery. A live-verified merged linked PR whose
    // head is this branch's head is that delivery.
    const linkedMergedPr = await verifyLinkedMergedPrDelivery(
      db,
      issue,
      resolvedPrs,
      () => (deliveryHead !== undefined ? Promise.resolve(deliveryHead) : carrierDeliveryHead(ctx, parsed, token)),
    );

    // SUP-23163: with no live delivery proof, refuse where an unmeasured
    // attribution would have failed open.
    if (attributionUnverified && linkedMergedPr === null) {
      return legacyProbeUnverifiedRefusal(db, issue, "attribution", attributionUnverified, {
        aheadBy,
        branch,
        defaultRef: ctx.defaultRef,
        owner: parsed.owner,
        repo: parsed.repo,
        skipReason: appendSkipReason(prSkipReason, foreignToken),
      });
    }

    // SUP-25791: with no live delivery proof, unreadable card links refuse
    // instead of failing open as an unmeasured merged-PR probe.
    if (mergedPr?.cardLinksUnreadable && linkedMergedPr === null) {
      return cardLinksUnreadableRefusal(db, issue, identifier, {
        aheadBy,
        branch,
        defaultRef: ctx.defaultRef,
        owner: parsed.owner,
        repo: parsed.repo,
        skipReason: appendSkipReason(prSkipReason, foreignToken),
      });
    }

    if (linkedMergedPr === null && (attribution === null || mergedPrCount === null)) {
      const unmeasured = attribution === null ? "attribution" : "merged_pr";
      const probeFailedToken = `foreign_workspace_branch_probe_failed:${unmeasured}`;
      if (landingDebtOwed) {
        return fallback(
          `Branch ${branch} does not reference ${identifier} (foreign/workspace-shared branch) ` +
            `and the attribution probe could not be fully measured (${unmeasured}); landing is not verified`,
          true,
          appendSkipReason(foreignToken, probeFailedToken),
        );
      }
      // An unreadable worktree status is not evidence of a clean worktree: with no
      // live delivery proof it is treated as dirty and the close is refused.
      // SUP-23163: a status probe that could not run safely or to completion
      // refuses with its own reason.
      const status = ctx.worktreePath ? await worktreeHasUncommittedContent(ctx.worktreePath) : false;
      if (isLegacyProbeUnverified(status)) {
        return legacyProbeUnverifiedRefusal(db, issue, "worktree status", status, {
          aheadBy,
          branch,
          defaultRef: ctx.defaultRef,
          owner: parsed.owner,
          repo: parsed.repo,
          skipReason: appendSkipReason(prSkipReason, probeFailedToken),
        });
      }
      const dirty = status ?? true;
      if (!dirty) {
        return fallback(
          `Branch ${branch} does not reference ${identifier} (foreign/workspace-shared branch) ` +
            `and the attribution probe could not be fully measured (${unmeasured}); transition allowed`,
          true,
          appendSkipReason(foreignToken, probeFailedToken),
        );
      }
      return {
        allowed: false,
        reason:
          `Branch ${branch} is ahead of ${ctx.defaultRef} by ${aheadBy} commits and does not reference ` +
          `${identifier} (foreign/workspace-shared branch), and the issue's worktree holds uncommitted ` +
          "work that was never delivered. " +
          (unmeasured === "merged_pr"
            ? `The GitHub merged-PR probe for ${identifier} could not be measured, so no live delivery ` +
              "proof exists. Deliver or discard that work, or retry the close once GitHub is reachable."
            : `The attribution probe could not read the branch's commits, so no delivery proof exists. ` +
              "Deliver that work via its own branch and deliver.sh, or discard it, before marking the issue done."),
        aheadBy,
        branch,
        defaultRef: ctx.defaultRef,
        owner: parsed.owner,
        repo: parsed.repo,
        mechanism: "delivery",
        skipped: false,
        skipReason: appendSkipReason(prSkipReason, probeFailedToken),
      };
    }

    // SUP-13873: with attribution and merged-PR probes both measured at zero,
    // the branch still owes no observable repo content only when the issue's
    // worktree itself is clean. A design/spec card whose acceptance is a
    // recorded decision (a done-tier disposition, SUP-12693) leaves no
    // attributable commit, no merged PR, and no uncommitted work — that is the
    // sanctioned no-repo-deliverable close. A dirty worktree means content
    // exists that was never delivered: keep the block and name the owed step.
    // A verified merged linked PR delivers only the committed head, so it too
    // stays blocked by a dirty worktree.
    const uncommitted = ctx.worktreePath
      ? await worktreeHasUncommittedContent(ctx.worktreePath)
      : null;
    // SUP-23163: a status probe that could not run safely or to completion
    // refuses; only a git that ran and could not answer still fails open.
    if (isLegacyProbeUnverified(uncommitted)) {
      return legacyProbeUnverifiedRefusal(db, issue, "worktree status", uncommitted, {
        aheadBy,
        branch,
        defaultRef: ctx.defaultRef,
        owner: parsed.owner,
        repo: parsed.repo,
        skipReason: appendSkipReason(prSkipReason, foreignToken),
      });
    }
    if (linkedMergedPr !== null && uncommitted === false) {
      return {
        allowed: true,
        landingVerified: true,
        landingProof: linkedMergedPr.head,
        reason:
          `Branch ${branch} does not reference ${identifier} (foreign/workspace-shared branch), ` +
          `but its head is the verified merged linked PR ${parsed.owner}/${parsed.repo}#${linkedMergedPr.pullRequestNumber}, ` +
          "so its commits were delivered by the squash merge; transition allowed",
        aheadBy,
        branch,
        defaultRef: ctx.defaultRef,
        owner: parsed.owner,
        repo: parsed.repo,
        skipped: false,
        skipReason: appendSkipReason(prSkipReason, `${foreignToken}:squash_merged_linked_pr:${linkedMergedPr.pullRequestNumber}`),
      };
    }
    if (uncommitted === null) {
      return fallback(
        `Branch ${branch} does not reference ${identifier} (foreign/workspace-shared branch) ` +
          `and the worktree status probe could not be measured; transition allowed`,
        true,
        appendSkipReason(foreignToken, "foreign_workspace_branch_status_probe_failed"),
      );
    }
    if (!uncommitted) {
      // SUP-25717: the text probes above miss a PR that names no card id, and
      // its work-product row is often registered only after the close. Before
      // concluding that nothing is owed, consult the registered work products,
      // the linked merged PRs and the merged PRs from this branch, and name
      // every source in the note. A PR counts only when it merged into the
      // live default branch; when that cannot be read, neither PR source is
      // measured and the close never reaches the no-repo-deliverable case.
      const defaultBranch = await liveDefaultBranch();
      const linkedMergedPrs = defaultBranch === null
        ? null
        : resolvedPrs.filter((pr) => pr.merged === true && pr.baseRefName === defaultBranch).length;
      const workProducts = await countDeliveringPullRequestWorkProducts(db, issue);
      let branchProbe: BranchMergedPrProbe | null = null;
      if (defaultBranch !== null) {
        try {
          branchProbe = await githubBranchHasMergedPr(parsed.hostname, parsed.owner, parsed.repo, branch, token, undefined, defaultBranch);
        } catch { /* An unmeasured probe is not evidence that nothing merged. */ }
      }
      const sourcesToken =
        `attribution_sources:branch_name=0,commit_messages=${attributableCount},merged_pr_text=${mergedPrCount},` +
        `linked_merged_prs=${linkedMergedPrs ?? "unmeasured"},pr_work_products=${workProducts ?? "unmeasured"},` +
        `branch_merged_pr=${branchProbe === null ? "unmeasured" : branchProbe.hasMergedPr ? 1 : 0}`;
      const sourcesText =
        "Attribution sources consulted: branch name, commit messages and merged-PR titles/bodies " +
        "(normalized card id), linked PR mentions, registered PR work products, and merged PRs from the branch.";
      const branchPr = branchProbe?.hasMergedPr
        ? `${parsed.owner}/${parsed.repo}${branchProbe.mergedPrNumber !== null ? `#${branchProbe.mergedPrNumber}` : ""}`
        : null;
      const pendingTokens: string[] = [];
      const pendingText: string[] = [];
      if (branchPr !== null) {
        pendingTokens.push(`branch_merged_pr:${branchPr}`);
        pendingText.push(`merged PR ${branchPr} from branch ${branch}`);
      }
      if (linkedMergedPrs !== null && linkedMergedPrs > 0) {
        pendingTokens.push(`linked_merged_prs:${linkedMergedPrs}`);
        pendingText.push(`${linkedMergedPrs} linked merged PR${linkedMergedPrs === 1 ? "" : "s"}`);
      }
      if (workProducts !== null && workProducts > 0) {
        pendingTokens.push(`pr_work_products:${workProducts}`);
        pendingText.push(`${workProducts} registered PR work product${workProducts === 1 ? "" : "s"}`);
      }
      if (pendingTokens.length > 0) {
        return {
          allowed: true,
          reason:
            `Branch ${branch} does not reference ${identifier} and no commit or merged-PR text names it, ` +
            `but a repository deliverable that may belong to ${identifier} exists: ${pendingText.join("; ")}. ` +
            "Its attribution or work-product registration may still be pending, so this close is not " +
            `treated as the no-repo-deliverable case. ${sourcesText}`,
          aheadBy,
          branch,
          defaultRef: ctx.defaultRef,
          owner: parsed.owner,
          repo: parsed.repo,
          skipped: false,
          skipReason: appendSkipReason(
            appendSkipReason(foreignToken, `attribution_pending:${pendingTokens.join(",")}`),
            sourcesToken,
          ),
        };
      }
      if (defaultBranch === null || branchProbe === null || workProducts === null) {
        const unmeasured = defaultBranch === null
          ? "default_branch"
          : branchProbe === null ? "branch_merged_pr" : "pr_work_products";
        return fallback(
          `Branch ${branch} does not reference ${identifier} (foreign/workspace-shared branch) ` +
            `and the ${unmeasured} attribution probe could not be measured; transition allowed. ${sourcesText}`,
          true,
          appendSkipReason(
            appendSkipReason(foreignToken, `foreign_workspace_branch_probe_failed:${unmeasured}`),
            sourcesToken,
          ),
        );
      }
      return {
        allowed: true,
        reason:
          `Branch ${branch} does not reference ${identifier} (foreign/workspace-shared branch); ` +
          `no commit on it is attributable to ${identifier}, no merged PR references ${identifier}, ` +
          "no merged or registered PR is linked to it, and the issue's worktree is clean — no repo deliverable is owed. " +
          "This is the sanctioned no-repo-deliverable close; the done-tier disposition " +
          `records the outcome. ${sourcesText}`,
        aheadBy,
        branch,
        defaultRef: ctx.defaultRef,
        owner: parsed.owner,
        repo: parsed.repo,
        skipped: false,
        skipReason: appendSkipReason(
          appendSkipReason(foreignToken, `no_repo_deliverable_clean_worktree:${identifier}`),
          sourcesToken,
        ),
      };
    }

    void writeAudit(db, issue, "issue.done_transition_guard_skipped", {
      reason: "foreign_workspace_branch",
      skipReason: foreignToken,
      branch,
      defaultRef: ctx.defaultRef,
      owner: parsed.owner,
      repo: parsed.repo,
      aheadBy,
      attributableCommitCount: attributableCount,
      mergedPrCount,
      worktreeDirty: true,
    });
    return {
      allowed: false,
      reason:
        `Branch ${branch} is ahead of ${ctx.defaultRef} by ${aheadBy} commits and does not reference ` +
        `${identifier} (foreign/workspace-shared branch); no commit on it is attributable to ` +
        `${identifier} and no merged PR references ${identifier}, but the issue's worktree holds ` +
        "uncommitted work that was never delivered. Deliver that work via its own branch and " +
        "deliver.sh (or record the disposition, e.g. as a design/spec card whose acceptance is a " +
        "done-tier decision) before marking the issue done.",
      aheadBy,
      branch,
      defaultRef: ctx.defaultRef,
      owner: parsed.owner,
      repo: parsed.repo,
      mechanism: "delivery",
      skipped: false,
      skipReason: prSkipReason,
    };
  }

  let hasMergedPr: boolean;
  let deliveryHead: string | null | undefined;
  try {
    deliveryHead = landingDebtOwed
      ? await resolveGitHubRefHeadSha(parsed.hostname, parsed.owner, parsed.repo, branch, token)
      : undefined;
    // Without landing debt (no delivery head) the own-branch probe keeps its
    // pre-SUP-25717 contract: any merged PR from the branch.
    hasMergedPr = deliveryHead !== null && (await githubBranchHasMergedPr(
      parsed.hostname, parsed.owner, parsed.repo, branch, token, deliveryHead,
      deliveryHead === undefined ? undefined : ctx.defaultRef,
    )).hasMergedPr;
  } catch (err) {
    if (err instanceof GitHubAuthError) {
      return fallback(
        `GitHub merged-PR lookup rejected the credential (HTTP ${err.status}); transition allowed`,
        true,
        `auth_failed:merged_pr:${err.status}:scope=${tokenScope ?? "unknown"}:secretName=${tokenSecretName ?? "unknown"}`,
      );
    }
    return fallback(
      "GitHub merged-PR lookup failed; transition allowed",
      true,
      `merged_pr_lookup_failed:${err instanceof Error ? err.message : "unknown"}`,
    );
  }

  if (hasMergedPr) {
    return {
      allowed: true,
      landingVerified: true,
      landingProof: deliveryHead ? { head: deliveryHead, source: "remote" } : undefined,
      reason: `Branch ${branch} has a merged PR; transition allowed`,
      aheadBy,
      branch,
      defaultRef: ctx.defaultRef,
      owner: parsed.owner,
      repo: parsed.repo,
      skipped: false,
      skipReason: prSkipReason,
    };
  }

  if (decisionCarried) {
    // Same deadlock shape as the open-linked-PR block above, firing when the
    // open PR is unlinked/unhydrated: the approval that arms the merge must
    // not be blocked by the unmerged branch it is approving (SUP-13207).
    void writeAudit(db, issue, "issue.done_transition_guard_skipped", {
      reason: `ahead_by_no_merged_pr_decision_carried:${aheadBy}`,
      skipReason: `ahead_by_no_merged_pr_decision_carried:${aheadBy}`,
      branch,
      defaultRef: ctx.defaultRef,
      aheadBy,
    });
    return {
      allowed: true,
      reason:
        `Decision-carrying transition exempted from the ahead-of-base-without-merged-PR block: ` +
        `Branch ${branch} is ahead of ${ctx.defaultRef} by ${aheadBy} commits and has no merged PR. ` +
        "The approval arms the merge rather than closing the issue — the branch stays unmerged until the PR lands.",
      aheadBy,
      branch,
      defaultRef: ctx.defaultRef,
      owner: parsed.owner,
      repo: parsed.repo,
      skipped: false,
      skipReason: prSkipReason,
    };
  }

  return {
    allowed: false,
    reason: `Branch ${branch} is ahead of ${ctx.defaultRef} by ${aheadBy} commits and has no merged PR. Use deliver.sh to deliver this work before marking the issue done.`,
    aheadBy,
    branch,
    defaultRef: ctx.defaultRef,
    owner: parsed.owner,
    repo: parsed.repo,
    mechanism: "delivery",
    skipped: false,
    skipReason: prSkipReason,
  };
}

/**
 * SUP-25193: why a board-attached landing proof could not change this card's
 * close outcome, or null when it could. The proof only answers outstanding
 * landing debt; it never overrides a core guard refusal such as a measured
 * ahead-of-base or foreign execution branch. Writes no audit rows.
 * `decisionCarried` measures the close as the pending final review approval that
 * will close the card (pendingFinalAgentReview), so the stage that approval
 * decides does not count as missing.
 */
export async function boardLandingProofCloseBlocker(
  db: Db,
  issue: Parameters<typeof evaluateDoneTransitionGuardCore>[1],
  landingDebtOwed: boolean,
  options: { decisionCarried?: boolean } = {},
): Promise<string | null> {
  if (!landingDebtOwed) {
    return "the card owes no repository landing debt, so a landing proof cannot change its close";
  }
  const core = await evaluateDoneTransitionGuardCore(
    db, issue, null, options.decisionCarried ?? false, { quiet: true }, undefined, true,
  );
  if (!core.allowed) {
    return `the done guard refuses this close for a reason a landing proof does not answer: ${core.reason}`;
  }
  return null;
}

/**
 * ADR-103 M3: the exported entry point. Runs the guard core, then records the
 * M3.6 exclusion audit on a successful close whose laddered-child count fell
 * below the `>= 2` threshold only because of carve-out exclusions. The census
 * comes from the core's own countLadderedChildren read (the observer
 * out-parameter), so no second query is issued. The audit row is written before
 * the transition write, matching the guard's existing pre-transaction rows —
 * exclusion must never be silent in the direction that OPENS a gate.
 */
export async function evaluateDoneTransitionGuard(
  db: Db,
  issue: Parameters<typeof evaluateDoneTransitionGuardCore>[1],
  override: DoneTransitionOverride | null,
  decisionCarried: boolean = false,
  // SUP-24429: the requirement stored before this request, passed by a door that
  // lets the close request change it. The record-only skip applies only when this
  // is record_only too; omitted means the request did not change the requirement.
  storedDeliveryRequirement?: IssueDeliveryRequirement | null,
  landingDebtOwed = false,
  // SUP-25193: only a board close may present a board-attached merged-PR landing
  // proof, plus the final approval by the independent agent reviewer of a card
  // waiting only on that review (pendingFinalAgentReview). Every other door
  // (other agent closes, the landing backstop) leaves it off, so no other agent
  // close path accepts more evidence than it did before.
  options: { acceptBoardLandingProof?: boolean; closeComment?: string | null } = {},
): Promise<DoneTransitionGuardResult> {
  const observer: { census?: DoneTransitionCensus; landingContext?: IssueRepoContext } = {};
  const result = await evaluateDoneTransitionGuardCore(
    db,
    issue,
    override,
    decisionCarried,
    observer,
    storedDeliveryRequirement,
    landingDebtOwed,
    options.closeComment ?? null,
  );
  if (landingDebtOwed && result.landingVerified) result.landingContext = observer.landingContext;
  let boardProofRefusal: string | null = null;
  if (landingDebtOwed && result.allowed && !result.landingVerified && options.acceptBoardLandingProof) {
    const attached = await loadAttachedBoardLandingProof(db, issue);
    if (attached) {
      const fields = await loadTier1RepoFields(db, issue);
      const verified = await verifyBoardLandingProof(db, { id: issue.id, companyId: issue.companyId, ...fields }, attached.evidence);
      if (verified.ok) {
        return {
          ...result,
          landingVerified: true,
          landingContext: observer.landingContext,
          landingProof: {
            head: verified.proof.mergeCommitSha,
            source: BOARD_LANDING_PROOF_SOURCE,
            proofActivityId: attached.activityId,
            prHeadSha: verified.proof.headSha,
            pullRequestNumber: verified.proof.pullRequestNumber,
            repoUrl: verified.proof.repoUrl,
            baseRef: verified.proof.baseRef,
          },
          reason: `${result.reason}; landing verified by the board-attached merged PR ` +
            `${verified.proof.owner}/${verified.proof.repo}#${verified.proof.pullRequestNumber}`,
        };
      } else {
        boardProofRefusal = `The board-attached landing proof failed re-verification (${verified.code}: ${verified.reason}).`;
      }
    }
  }
  if (landingDebtOwed && result.allowed && !result.landingVerified) {
    return {
      ...result, allowed: false, skipped: false, skipReason: null, mechanism: "delivery",
      reason: "Repository landing debt remains: no successful repository landing proof was obtained." +
        (boardProofRefusal ? ` ${boardProofRefusal}` : ""),
      remedy:
        "Verify landing via a probe-able repository and branch or a merged PR, then retry the close; reclassification and board tier-form bypass do not waive landing debt. If landing cannot be verified, cancel the issue instead.",
    };
  }
  const census = observer.census;
  if (
    result.allowed
    && census
    && census.count < 2
    && census.count + census.excludedChildIdentifiers.length >= 2
  ) {
    void writeAuditLog(db, issue, "issue.done_transition_exclusion_below_threshold", {
      reason: "carve_out_below_threshold",
      ladderedChildCount: census.count,
      ladderedChildIdentifiers: census.identifiers,
      excludedChildIdentifiers: census.excludedChildIdentifiers,
      source: "done_transition_guard",
    });
  }
  return result;
}

export { writeAuditLog };
