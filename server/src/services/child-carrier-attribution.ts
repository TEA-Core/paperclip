import { isUniqueViolation } from "../db-errors.js";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  executionWorkspaces,
  issueChildCarrierAttributions,
  issueExecutionDecisions,
  issues,
} from "@paperclipai/db";
import { ghFetch, gitHubApiBase } from "./github-fetch.js";
import { resolveGitHubTokenCandidatesForRepo } from "./github-credential.js";
import { isStrictAncestorIssueIdOf } from "./issues.js";
import { logActivityInTransaction } from "./activity-log.js";
import { logger } from "../middleware/logger.js";

export const CHILD_CARRIER_ATTRIBUTION_ACTOR_ID = "system:child-carrier-attribution";

export const CHILD_CARRIER_STAMP_SKIP =
  "status:skipped:child-carrier-attribution: child approval records the decision only; paperclip/approved is not published and the carrier is not armed";

export const CHILD_CARRIER_OWNER_GATE_SKIP =
  "status:skipped:child-carrier-owner-gate: a required child attribution is missing, pending, stale, incomplete, or extra; the carrier owner does not stamp or arm";

const SHA_RE = /^[0-9a-f]{40,64}$/;
const CHILD_BRANCH_REASON_LIMIT = 200;

type CommitEnumeration =
  | { ok: true; shas: string[] }
  | { ok: false; reason: string; httpStatus?: number };

function childBranchForReason(branch: string): string {
  return branch.length <= CHILD_BRANCH_REASON_LIMIT
    ? branch
    : `${branch.slice(0, CHILD_BRANCH_REASON_LIMIT - 1)}…`;
}

export type ChildCarrierLivePullRequest = {
  owner: string;
  repo: string;
  number: number;
  headRef: string | null;
  headSha: string | null;
  state: string | null;
  draft: boolean | null;
  merged: boolean | null;
  headRepoFullName: string | null;
  baseRef: string | null;
};

export type ChildCarrierProof = {
  attributionId: string;
  ancestorIssueId: string;
  branchName: string;
  commitShas: string[];
};

export type ChildCarrierResolution =
  | { kind: "absent" }
  | {
      kind: "resolved";
      headSha: string;
      displayName: string;
      pr: { owner: string; repo: string; number: number };
      childCarrierAttribution: true;
      childCarrierProof: ChildCarrierProof;
    }
  | { kind: "unresolvable"; reason: string };

type CommitEnumerator = (input: {
  token: string;
  owner: string;
  repo: string;
  pullRequestNumber: number;
  headSha: string;
  baseRef: string | null;
  childBranch: string;
  comparisonBase?: { sha?: string };
}) => Promise<CommitEnumeration>;

export const childCarrierCommits: { enumerate: CommitEnumerator } = {
  enumerate: enumerateChildCarrierCommits,
};

function parseRepoUrl(repoUrl: string | null): { owner: string; repo: string } | null {
  if (!repoUrl) return null;
  try {
    const url = new URL(repoUrl.replace(/^git@([^:]+):/, "ssh://git@$1/"));
    if (url.hostname.toLowerCase() !== "github.com" || !["https:", "ssh:"].includes(url.protocol)
      || url.search || url.hash || (url.port && !(url.protocol === "ssh:" && url.port === "22"))) return null;
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.pathname);
    if (!match || [match[1], match[2]].some((part) => !part || part === "." || part === "..")) return null;
    return { owner: match[1]!, repo: match[2]! };
  } catch {
    return null;
  }
}

function normalizeShas(shas: string[]): string[] | null {
  const normalized = shas.map((sha) => sha.toLowerCase());
  if (normalized.length === 0 || normalized.some((sha) => !SHA_RE.test(sha))) return null;
  return [...new Set(normalized)].sort();
}

async function readChildWorkspace(db: Db, companyId: string, issueId: string) {
  const [issue] = await db
    .select({
      id: issues.id,
      identifier: issues.identifier,
      status: issues.status,
      executionWorkspaceId: issues.executionWorkspaceId,
      executionState: issues.executionState,
    })
    .from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
    .limit(1);
  if (!issue?.executionWorkspaceId) return null;
  const [workspace] = await db
    .select({
      branchName: executionWorkspaces.branchName,
      sourceIssueId: executionWorkspaces.sourceIssueId,
      repoUrl: executionWorkspaces.repoUrl,
    })
    .from(executionWorkspaces)
    .where(and(
      eq(executionWorkspaces.id, issue.executionWorkspaceId),
      eq(executionWorkspaces.companyId, companyId),
    ))
    .limit(1);
  if (!workspace?.branchName || !workspace.repoUrl) return null;
  const source = workspace.sourceIssueId?.trim() ?? "";
  if (source && source !== issueId) return null;
  const repo = parseRepoUrl(workspace.repoUrl);
  if (!repo) return null;
  return { issue, branch: workspace.branchName, repo };
}

function readClaim(executionState: unknown, repo: { owner: string; repo: string }): { prNumber: number; headSha: string | null; repoMatches: boolean } | null {
  if (!executionState || typeof executionState !== "object" || Array.isArray(executionState)) return null;
  const claim = (executionState as Record<string, unknown>).childCarrierClaim;
  if (!claim || typeof claim !== "object" || Array.isArray(claim)) return null;
  const record = claim as Record<string, unknown>;
  const prNumber = record.prNumber;
  if (typeof prNumber !== "number" || !Number.isInteger(prNumber) || prNumber <= 0) return null;
  const headSha = typeof record.headSha === "string" && SHA_RE.test(record.headSha.toLowerCase())
    ? record.headSha.toLowerCase()
    : null;
  return { prNumber, headSha, repoMatches: record.prUrl === `https://github.com/${repo.owner}/${repo.repo}/pull/${prNumber}` };
}

function readBindingPr(executionState: unknown, cardBranch: string, repo: { owner: string; repo: string }): { prNumber: number; headSha: string | null; branch: string; repoMatches: boolean } | null {
  if (!executionState || typeof executionState !== "object" || Array.isArray(executionState)) return null;
  const delivery = (executionState as Record<string, unknown>).delivery;
  if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) return null;
  const record = delivery as Record<string, unknown>;
  const branch = typeof record.branch === "string" ? record.branch : null;
  const prNumber = record.prNumber;
  if (!branch || branch === cardBranch) return null;
  const headSha = typeof record.headSha === "string" && SHA_RE.test(record.headSha.toLowerCase())
    ? record.headSha.toLowerCase()
    : null;
  return typeof prNumber === "number" && Number.isInteger(prNumber) && prNumber > 0
    ? { prNumber, headSha, branch, repoMatches: record.prUrl === `https://github.com/${repo.owner}/${repo.repo}/pull/${prNumber}` }
    : null;
}

async function fetchLivePullRequest(
  db: Db,
  companyId: string,
  owner: string,
  repo: string,
  number: number,
): Promise<{ ok: true; live: ChildCarrierLivePullRequest } | { ok: false; reason: string }> {
  const candidates = await resolveGitHubTokenCandidatesForRepo(db, companyId, owner, repo);
  if (candidates.length === 0) return { ok: false, reason: "child carrier pull request cannot be verified without a GitHub token" };
  let last = "child carrier pull request open-state verification failed";
  for (const candidate of candidates) {
    const url = `${gitHubApiBase("github.com")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`;
    let response: Response;
    try {
      response = await ghFetch(url, {
        signal: AbortSignal.timeout(8_000),
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${candidate.token}`,
          "user-agent": "paperclip-child-carrier-attribution",
          "x-github-api-version": "2022-11-28",
        },
      });
    } catch {
      last = "child carrier pull request open-state verification failed: network_error";
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      last = `child carrier pull request open-state verification failed: HTTP ${response.status}`;
      continue;
    }
    if (!response.ok) return { ok: false, reason: `child carrier pull request open-state verification failed: HTTP ${response.status}` };
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    const head = body?.head as Record<string, unknown> | undefined;
    const headRepo = head?.repo as Record<string, unknown> | undefined;
    const base = body?.base as Record<string, unknown> | undefined;
    return {
      ok: true,
      live: {
        owner,
        repo,
        number,
        headRef: typeof head?.ref === "string" ? head.ref : null,
        headSha: typeof head?.sha === "string" ? head.sha.toLowerCase() : null,
        state: typeof body?.state === "string" ? body.state : null,
        draft: typeof body?.draft === "boolean" ? body.draft : null,
        merged: typeof body?.merged === "boolean" ? body.merged : null,
        headRepoFullName: typeof headRepo?.full_name === "string" ? headRepo.full_name : null,
        baseRef: typeof base?.ref === "string" ? base.ref : null,
      },
    };
  }
  return { ok: false, reason: last };
}

async function enumerateChildCarrierCommits(input: {
  token: string;
  owner: string;
  repo: string;
  pullRequestNumber: number;
  headSha: string;
  baseRef: string | null;
  childBranch: string;
  comparisonBase?: { sha?: string };
}): Promise<CommitEnumeration> {
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${input.token}`,
    "user-agent": "paperclip-child-carrier-attribution",
    "x-github-api-version": "2022-11-28",
  };
  // Both comparisons share one pinned base and page between immutable commits.
  // Each is bounded to 20 pages / 2,000 commits; larger complete sets are
  // deliberately refused to bound verification work, not treated as partial proof.
  let baseSha: string | null = input.comparisonBase?.sha ?? null;
  const completeComparison = async (headRef: string): Promise<CommitEnumeration> => {
    const root = `${gitHubApiBase("github.com")}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
    try {
      if (!baseSha) {
        const response = await ghFetch(`${root}/commits/${encodeURIComponent(input.baseRef!)}`, { headers, signal: AbortSignal.timeout(8_000) });
        if (!response.ok) return { ok: false, reason: `child carrier comparison failed: HTTP ${response.status}`, httpStatus: response.status };
        const body = await response.json().catch(() => null);
        if (typeof body?.sha !== "string" || !SHA_RE.test(body.sha)) return { ok: false, reason: "child carrier comparison has no immutable base" };
        const resolvedBase: string = body.sha.toLowerCase();
        baseSha = resolvedBase;
        if (input.comparisonBase) input.comparisonBase.sha = resolvedBase;
      }
      let headSha = headRef.toLowerCase();
      if (!SHA_RE.test(headSha)) {
        const response = await ghFetch(`${root}/commits/${encodeURIComponent(headRef)}`, { headers, signal: AbortSignal.timeout(8_000) });
        if (!response.ok) return { ok: false, reason: `child carrier commit enumeration could not resolve child branch ${childBranchForReason(headRef)}: HTTP ${response.status}`, httpStatus: response.status };
        const body = await response.json().catch(() => null);
        if (typeof body?.sha !== "string" || !SHA_RE.test(body.sha)) return { ok: false, reason: "child carrier comparison has no immutable head" };
        headSha = body.sha.toLowerCase();
      }
      const shas: string[] = [];
      const seen = new Set<string>();
      let total: number | undefined;
      for (let page = 1; page <= 20; page += 1) {
        const response = await ghFetch(`${root}/compare/${baseSha}...${headSha}?per_page=100&page=${page}`, { headers, signal: AbortSignal.timeout(8_000) });
        if (!response.ok) return { ok: false, reason: `child carrier comparison failed: HTTP ${response.status}`, httpStatus: response.status };
        const body = await response.json().catch(() => null) as {
          total_commits?: number; base_commit?: { sha?: string }; commits?: Array<{ sha?: string }>;
        } | null;
        if (!body || !Array.isArray(body.commits) || !Number.isInteger(body.total_commits)
          || body.total_commits! < 0 || body.total_commits! > 2_000
          || body.base_commit?.sha?.toLowerCase() !== baseSha
          || (total !== undefined && body.total_commits !== total)) {
          return { ok: false, reason: "child carrier comparison is incomplete" };
        }
        total = body.total_commits!;
        if (body.commits.length !== Math.min(100, total - shas.length)) {
          return { ok: false, reason: "child carrier comparison is incomplete" };
        }
        for (const row of body.commits) {
          if (typeof row.sha !== "string" || !SHA_RE.test(row.sha) || seen.has(row.sha.toLowerCase())) {
            return { ok: false, reason: "child carrier comparison is incomplete" };
          }
          const sha = row.sha.toLowerCase();
          shas.push(sha);
          seen.add(sha);
        }
        if (shas.length === total) {
          const next = /<[^>]+>;\s*rel="next"/i.test(response.headers?.get?.("link") ?? "");
          if (next || (total > 0 && shas.at(-1) !== headSha)) return { ok: false, reason: "child carrier comparison is incomplete" };
          return { ok: true, shas };
        }
      }
    } catch {
      return { ok: false, reason: "child carrier comparison failed: network_error" };
    }
    return { ok: false, reason: "child carrier comparison is incomplete" };
  };
  if (!input.baseRef) return { ok: false, reason: "child carrier commit enumeration has no base branch" };
  const carrier = await completeComparison(input.headSha);
  if (!carrier.ok) return carrier;
  if (carrier.shas.length === 0) {
    return { ok: false, reason: "child carrier head is not the tip of the enumerated pull request commits" };
  }
  const child = await completeComparison(input.childBranch);
  if (!child.ok) return child;
  const childShas = child.shas;
  const prShaSet = new Set(carrier.shas);
  const intersection = normalizeShas(childShas.filter((sha) => prShaSet.has(sha)));
  // A complete disjoint branch is not a contributor. A partial contribution is
  // still incomplete proof and must not be confused with that empty result.
  if (!intersection) return { ok: true, shas: [] };
  for (const sha of childShas) {
    if (!prShaSet.has(sha)) {
      return { ok: false, reason: "child carrier commit enumeration is missing a child commit" };
    }
  }
  return { ok: true, shas: intersection };

}

async function findCarrierAncestors(
  db: Db,
  companyId: string,
  childIssueId: string,
  branchName: string,
  repo: { owner: string; repo: string },
): Promise<string[]> {
  const rows = await db
    .select({
      sourceIssueId: executionWorkspaces.sourceIssueId,
      repoUrl: executionWorkspaces.repoUrl,
    })
    .from(executionWorkspaces)
    .where(and(
      eq(executionWorkspaces.companyId, companyId),
      eq(executionWorkspaces.branchName, branchName),
    ));
  const ancestors: string[] = [];
  for (const row of rows) {
    const source = row.sourceIssueId?.trim() ?? "";
    const candidateRepo = parseRepoUrl(row.repoUrl);
    if (
      !source
      || source === childIssueId
      || !candidateRepo
      || candidateRepo.owner.toLowerCase() !== repo.owner.toLowerCase()
      || candidateRepo.repo.toLowerCase() !== repo.repo.toLowerCase()
    ) continue;
    const [owner] = await db
      .select({ id: issues.id, status: issues.status })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, source)))
      .limit(1);
    if (!owner || owner.status === "cancelled") continue;
    const [owned] = await db
      .select({
        sourceIssueId: executionWorkspaces.sourceIssueId,
        repoUrl: executionWorkspaces.repoUrl,
        branchName: executionWorkspaces.branchName,
      })
      .from(executionWorkspaces)
      .innerJoin(issues, eq(issues.executionWorkspaceId, executionWorkspaces.id))
      .where(and(eq(issues.id, source), eq(issues.companyId, companyId)))
      .limit(1);
    const ownedRepo = parseRepoUrl(owned?.repoUrl ?? null);
    const ownedSource = owned?.sourceIssueId?.trim() ?? "";
    if (!owned || owned.sourceIssueId === undefined || !ownedRepo || owned.branchName !== branchName) continue;
    if (
      ownedRepo.owner.toLowerCase() !== repo.owner.toLowerCase()
      || ownedRepo.repo.toLowerCase() !== repo.repo.toLowerCase()
    ) continue;
    if (ownedSource && ownedSource !== source) continue;
    if (!(await isStrictAncestorIssueIdOf(db, companyId, childIssueId, source))) continue;
    if (!ancestors.includes(source)) ancestors.push(source);
  }
  return ancestors;
}

async function readCurrent(db: Db, companyId: string, childIssueId: string): Promise<ChildCarrierAttribution | null> {
  const [row] = await db
    .select()
    .from(issueChildCarrierAttributions)
    .where(and(
      eq(issueChildCarrierAttributions.companyId, companyId),
      eq(issueChildCarrierAttributions.childIssueId, childIssueId),
      eq(issueChildCarrierAttributions.state, "current"),
    ))
    .limit(1);
  return row ?? null;
}

type ChildCarrierAttribution = typeof issueChildCarrierAttributions.$inferSelect;
type CarrierScope = Pick<ChildCarrierAttribution, "companyId" | "childIssueId" | "ancestorIssueId" | "owner" | "repo">;
type VerifiedChildCarrierProof = CarrierScope & Pick<ChildCarrierAttribution,
  "pullRequestNumber" | "branchName" | "headSha" | "commitShas">;

function sameGitHubRepository(row: ChildCarrierAttribution, owner: string, repo: string): boolean {
  return row.provider === "github" && row.owner.toLowerCase() === owner.toLowerCase()
    && row.repo.toLowerCase() === repo.toLowerCase();
}

function gitHubRepositoryPredicate(owner: string, repo: string) {
  return and(
    eq(issueChildCarrierAttributions.provider, "github"),
    eq(sql`lower(${issueChildCarrierAttributions.owner})`, owner.toLowerCase()),
    eq(sql`lower(${issueChildCarrierAttributions.repo})`, repo.toLowerCase()),
  );
}

function sameCarrierScope(row: ChildCarrierAttribution, scope: CarrierScope): boolean {
  return row.companyId === scope.companyId && row.childIssueId === scope.childIssueId
    && row.ancestorIssueId === scope.ancestorIssueId && sameGitHubRepository(row, scope.owner, scope.repo);
}

function sameVerifiedProof(row: ChildCarrierAttribution, proof: VerifiedChildCarrierProof): boolean {
  return sameCarrierScope(row, proof) && row.pullRequestNumber === proof.pullRequestNumber
    && row.branchName === proof.branchName && row.headSha === proof.headSha
    && normalizeShas(row.commitShas)?.join() === normalizeShas(proof.commitShas)?.join();
}

function attributionSnapshot(row: ChildCarrierAttribution) {
  return and(
    eq(issueChildCarrierAttributions.id, row.id),
    eq(issueChildCarrierAttributions.companyId, row.companyId),
    eq(issueChildCarrierAttributions.childIssueId, row.childIssueId),
    eq(issueChildCarrierAttributions.state, row.state),
    eq(issueChildCarrierAttributions.ancestorIssueId, row.ancestorIssueId),
    eq(issueChildCarrierAttributions.provider, row.provider),
    eq(issueChildCarrierAttributions.owner, row.owner),
    eq(issueChildCarrierAttributions.repo, row.repo),
    eq(issueChildCarrierAttributions.pullRequestNumber, row.pullRequestNumber),
    eq(issueChildCarrierAttributions.branchName, row.branchName),
    eq(issueChildCarrierAttributions.headSha, row.headSha),
    eq(issueChildCarrierAttributions.commitShas, row.commitShas),
    row.childDecisionId ? eq(issueChildCarrierAttributions.childDecisionId, row.childDecisionId) : isNull(issueChildCarrierAttributions.childDecisionId),
  );
}

async function readConcurrentProof(db: Db, proof: VerifiedChildCarrierProof): Promise<string> {
  const winner = await readCurrent(db, proof.companyId, proof.childIssueId);
  if (winner && sameVerifiedProof(winner, proof)) return winner.id;
  throw new Error("child_carrier_proof_conflict");
}

async function writeCurrent(
  db: Db,
  input: VerifiedChildCarrierProof,
  expected: ChildCarrierAttribution | null,
) {
  try {
    return await db.transaction(async (transaction) => {
      const tx = transaction as unknown as Db;
      const [child] = await tx.select({ id: issues.id }).from(issues)
        .where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.childIssueId)))
        .for("update");
      if (!child) throw new Error("child_carrier_proof_conflict");
      const current = await readCurrent(tx, input.companyId, input.childIssueId);
      const unchanged = current && expected && current.id === expected.id
        && current.childDecisionId === expected.childDecisionId && sameVerifiedProof(current, expected);
      if ((current || expected) && !unchanged) {
        if (current && sameVerifiedProof(current, input)) return current.id;
        throw new Error("child_carrier_proof_conflict");
      }
      const now = new Date();
      let existing = current;
      if (current && !sameCarrierScope(current, input)) {
        const [retired] = await tx.update(issueChildCarrierAttributions).set({
          state: "invalidated",
          invalidatedAt: now,
          updatedAt: now,
        }).where(attributionSnapshot(current)).returning({ id: issueChildCarrierAttributions.id });
        if (!retired) throw new Error("child_carrier_proof_conflict");
        existing = null;
      } else if (current && (current.headSha !== input.headSha || current.pullRequestNumber !== input.pullRequestNumber)) {
        throw new Error("child_carrier_proof_conflict");
      }
      if (!existing) {
        const [historical] = await tx.select().from(issueChildCarrierAttributions).where(and(
          eq(issueChildCarrierAttributions.companyId, input.companyId),
          eq(issueChildCarrierAttributions.childIssueId, input.childIssueId),
          gitHubRepositoryPredicate(input.owner, input.repo),
          eq(issueChildCarrierAttributions.ancestorIssueId, input.ancestorIssueId),
          eq(issueChildCarrierAttributions.pullRequestNumber, input.pullRequestNumber),
          eq(issueChildCarrierAttributions.headSha, input.headSha),
        )).limit(1);
        existing = historical ?? null;
      }
      if (existing) {
        const [refreshed] = await tx.update(issueChildCarrierAttributions).set({
          state: "current",
          invalidatedAt: null,
          branchName: input.branchName,
          commitShas: input.commitShas,
          ...(sameVerifiedProof(existing, input) ? {} : { childDecisionId: null }),
          ...(existing.state === "invalidated" ? {
            writtenByActorType: "system",
            writtenByActorId: CHILD_CARRIER_ATTRIBUTION_ACTOR_ID,
          } : {}),
          provenance: { source: "control-plane-verification", headSha: input.headSha },
          updatedAt: now,
        }).where(attributionSnapshot(existing)).returning({ id: issueChildCarrierAttributions.id });
        return refreshed?.id ?? await readConcurrentProof(tx, input);
      }
      const [inserted] = await tx.insert(issueChildCarrierAttributions).values({
        companyId: input.companyId,
        childIssueId: input.childIssueId,
        ancestorIssueId: input.ancestorIssueId,
        provider: "github",
        owner: input.owner.toLowerCase(),
        repo: input.repo.toLowerCase(),
        pullRequestNumber: input.pullRequestNumber,
        branchName: input.branchName,
        headSha: input.headSha,
        commitShas: input.commitShas,
        state: "current",
        writtenByActorType: "system",
        writtenByActorId: CHILD_CARRIER_ATTRIBUTION_ACTOR_ID,
        provenance: { source: "control-plane-verification", headSha: input.headSha },
      }).returning({ id: issueChildCarrierAttributions.id });
      await logActivityInTransaction(tx, {
        companyId: input.companyId,
        actorType: "system",
        actorId: CHILD_CARRIER_ATTRIBUTION_ACTOR_ID,
        action: "issue.child_carrier_attribution_recorded",
        entityType: "issue_child_carrier_attribution",
        entityId: inserted!.id,
        issueId: input.childIssueId,
        details: {
          ancestorIssueId: input.ancestorIssueId,
          pullRequestNumber: input.pullRequestNumber,
          headSha: input.headSha,
          commitCount: input.commitShas.length,
        },
      });
      return inserted!.id;
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return readConcurrentProof(db, input);
  }
}

async function enumerateWithCredentials(input: {
  db: Db;
  companyId: string;
  owner: string;
  repo: string;
  pullRequestNumber: number;
  headSha: string;
  baseRef: string | null;
  childBranch: string;
  comparisonBase?: { sha?: string };
}): Promise<CommitEnumeration> {
  const candidates = await resolveGitHubTokenCandidatesForRepo(input.db, input.companyId, input.owner, input.repo);
  if (candidates.length === 0) {
    return { ok: false, reason: "child carrier commit enumeration has no GitHub token" };
  }
  let last = "child carrier commit enumeration failed";
  for (const candidate of candidates) {
    const enumerated = await childCarrierCommits.enumerate({
      token: candidate.token,
      owner: input.owner,
      repo: input.repo,
      pullRequestNumber: input.pullRequestNumber,
      headSha: input.headSha,
      baseRef: input.baseRef,
      childBranch: input.childBranch,
      comparisonBase: input.comparisonBase,
    });
    if (enumerated.ok || (enumerated.httpStatus !== 401 && enumerated.httpStatus !== 403)) return enumerated;
    last = enumerated.reason;
  }
  return { ok: false, reason: last };
}

export async function resolveChildCarrierDecisionHead(
  db: Db,
  companyId: string,
  issueId: string,
): Promise<ChildCarrierResolution> {
  const card = await readChildWorkspace(db, companyId, issueId);
  if (!card) return { kind: "absent" };
  const binding = readBindingPr(card.issue.executionState, card.branch, card.repo);
  const claim = readClaim(card.issue.executionState, card.repo) ?? binding;
  if (!claim) return { kind: "absent" };
  if (!claim.repoMatches || (binding && !binding.repoMatches)) {
    return { kind: "unresolvable", reason: "delivery_identity_unresolved: recorded child carrier PR URL does not match its repository and number" };
  }
  const current = await readCurrent(db, companyId, issueId);
  const liveResult = await fetchLivePullRequest(db, companyId, card.repo.owner, card.repo.repo, claim.prNumber);
  if (!liveResult.ok) return { kind: "unresolvable", reason: `delivery_identity_unresolved: ${liveResult.reason}` };
  const live = liveResult.live;
  if (binding && binding.branch !== live.headRef) {
    return { kind: "unresolvable", reason: "delivery_identity_unresolved: recorded child carrier branch does not match the live pull request branch" };
  }
  if (live.headRepoFullName && live.headRepoFullName.toLowerCase() !== `${card.repo.owner}/${card.repo.repo}`.toLowerCase()) {
    return { kind: "absent" };
  }
  if (!live.headRef || live.headRef === card.branch) return { kind: "absent" };
  const ancestors = await findCarrierAncestors(db, companyId, issueId, live.headRef, card.repo);
  if (ancestors.length === 0) return { kind: "absent" };
  if (ancestors.length !== 1) {
    return { kind: "unresolvable", reason: "delivery_identity_unresolved: multiple ancestor carrier candidates; refusing child attribution" };
  }
  if (live.draft === true) return { kind: "unresolvable", reason: "head_draft: recorded child carrier pull request is a draft" };
  if (live.merged === true || live.state !== "open") {
    return { kind: "unresolvable", reason: "head_not_open: recorded child carrier pull request is not an open unmerged pull request" };
  }
  if (!live.headSha || !SHA_RE.test(live.headSha)) {
    return { kind: "unresolvable", reason: "head_unverifiable: recorded child carrier pull request has no readable head" };
  }
  const scope = {
    companyId,
    childIssueId: issueId,
    ancestorIssueId: ancestors[0]!,
    owner: card.repo.owner,
    repo: card.repo.repo,
  };
  const currentCarrier = current && current.pullRequestNumber === claim.prNumber && sameCarrierScope(current, scope)
    ? current : null;
  const claimedHead = "headSha" in claim ? claim.headSha : null;
  if (claimedHead && claimedHead !== live.headSha) {
    if (currentCarrier && currentCarrier.headSha !== live.headSha) {
      await db
        .update(issueChildCarrierAttributions)
        .set({ state: "invalidated", invalidatedAt: new Date(), updatedAt: new Date() })
        .where(attributionSnapshot(currentCarrier));
    }
    return { kind: "unresolvable", reason: `head_moved: child carrier head moved to ${live.headSha.slice(0, 7)}; review the new head` };
  }
  if (currentCarrier && currentCarrier.headSha !== live.headSha) {
    await db
      .update(issueChildCarrierAttributions)
      .set({ state: "invalidated", invalidatedAt: new Date(), updatedAt: new Date() })
      .where(attributionSnapshot(currentCarrier));
    return { kind: "unresolvable", reason: `head_moved: child carrier head moved to ${live.headSha.slice(0, 7)}; review the new head` };
  }
  const enumerated = await enumerateWithCredentials({
    db,
    companyId,
    owner: card.repo.owner,
    repo: card.repo.repo,
    pullRequestNumber: claim.prNumber,
    headSha: live.headSha,
    baseRef: live.baseRef,
    childBranch: card.branch,
  });
  if (!enumerated.ok) return { kind: "unresolvable", reason: `delivery_identity_unresolved: ${enumerated.reason}` };
  const shas = normalizeShas(enumerated.shas);
  if (!shas) return { kind: "unresolvable", reason: "delivery_identity_unresolved: child carrier commit enumeration is empty" };
  if (currentCarrier) {
    const stored = normalizeShas(currentCarrier.commitShas) ?? [];
    if (stored.join() !== shas.join() || currentCarrier.branchName !== live.headRef) {
      await db
        .update(issueChildCarrierAttributions)
        .set({ state: "invalidated", invalidatedAt: new Date(), updatedAt: new Date() })
        .where(attributionSnapshot(currentCarrier));
      return { kind: "unresolvable", reason: "delivery_identity_unresolved: child carrier commit enumeration is missing or extra" };
    }
  }
  let attributionId: string;
  try {
    attributionId = await writeCurrent(db, {
      ...scope,
      pullRequestNumber: claim.prNumber,
      branchName: live.headRef,
      headSha: live.headSha,
      commitShas: shas,
    }, current);
  } catch (error) {
    if (error instanceof Error && error.message === "child_carrier_proof_conflict") {
      return { kind: "unresolvable", reason: "delivery_identity_unresolved: child carrier proof conflict" };
    }
    throw error;
  }
  return {
    kind: "resolved",
    headSha: live.headSha,
    displayName: `${card.repo.owner}/${card.repo.repo}#${claim.prNumber}`,
    pr: { owner: card.repo.owner, repo: card.repo.repo, number: claim.prNumber },
    childCarrierAttribution: true,
    childCarrierProof: { attributionId, ancestorIssueId: ancestors[0]!, branchName: live.headRef, commitShas: shas },
  };
}

export async function childCarrierMustNotPublish(
  db: Db,
  companyId: string,
  issueId: string,
  pr: { owner: string; repo: string; number: number },
): Promise<string | null> {
  const current = await readCurrent(db, companyId, issueId);
  if (!current) return null;
  if (sameGitHubRepository(current, pr.owner, pr.repo) && current.pullRequestNumber === pr.number) {
    return CHILD_CARRIER_STAMP_SKIP;
  }
  return null;
}
export async function classifyAncestorCarrierHead(
  db: Db,
  companyId: string,
  issueId: string,
  headRef: string,
): Promise<"absent" | "one" | "many"> {
  const card = await readChildWorkspace(db, companyId, issueId);
  if (!card || card.branch === headRef) return "absent";
  const ancestors = await findCarrierAncestors(db, companyId, issueId, headRef, card.repo);
  if (ancestors.length === 0) return "absent";
  return ancestors.length === 1 ? "one" : "many";
}

export async function childCarrierAttributionMatches(
  db: Db,
  companyId: string,
  issueId: string,
  pr: { owner: string; repo: string; number: number; headRefName: string | null },
): Promise<boolean> {
  const current = await readCurrent(db, companyId, issueId);
  if (!current || !pr.headRefName) return false;
  return sameGitHubRepository(current, pr.owner, pr.repo)
    && current.pullRequestNumber === pr.number
    && current.branchName === pr.headRefName;
}


export async function recordChildCarrierDecision(db: Db, companyId: string, issueId: string): Promise<void> {
  const card = await readChildWorkspace(db, companyId, issueId);
  if (!card) return;
  const observed = card.issue.executionState as Record<string, unknown> | null | undefined;
  const decisionId = typeof observed?.lastDecisionId === "string" ? observed.lastDecisionId : null;
  if (!decisionId || observed?.lastDecisionOutcome !== "approved") return;
  await db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    const [lockedChild] = await tx.select({ executionState: issues.executionState }).from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId))).for("update");
    const state = lockedChild?.executionState as Record<string, unknown> | null | undefined;
    if (state?.lastDecisionId !== decisionId || state?.lastDecisionOutcome !== "approved") return;
    const current = await readCurrent(tx, companyId, issueId);
    if (!current || current.childDecisionId === decisionId) return;
    const [decision] = await tx
      .select({ id: issueExecutionDecisions.id, outcome: issueExecutionDecisions.outcome })
      .from(issueExecutionDecisions)
      .where(and(
        eq(issueExecutionDecisions.id, decisionId),
        eq(issueExecutionDecisions.companyId, companyId),
        eq(issueExecutionDecisions.issueId, issueId),
      ))
      .limit(1)
      .for("share");
    if (!decision || decision.outcome !== "approved") return;
    const binding = readBindingPr(state, card.branch, card.repo);
    const claim = readClaim(state, card.repo) ?? binding;
    if (!claim || !claim.repoMatches || (binding && !binding.repoMatches)
      || claim.prNumber !== current.pullRequestNumber || claim.headSha !== current.headSha) return;
    const approval = state?.approvalStatus as Record<string, unknown> | null | undefined;
    const certificate = approval?.finalDelivery as Record<string, unknown> | null | undefined;
    if (!certificate || certificate.decisionId !== decisionId || certificate.headSha !== current.headSha
      || certificate.number !== current.pullRequestNumber
      || typeof certificate.owner !== "string" || typeof certificate.repo !== "string"
      || !sameGitHubRepository(current, certificate.owner, certificate.repo)) return;
    const proof = certificate.childCarrierProof as Record<string, unknown> | null | undefined;
    const certifiedShas = Array.isArray(proof?.commitShas) && proof.commitShas.every((sha) => typeof sha === "string")
      ? normalizeShas(proof.commitShas)
      : null;
    if (!proof || proof.attributionId !== current.id || proof.ancestorIssueId !== current.ancestorIssueId
      || proof.branchName !== current.branchName || !certifiedShas
      || certifiedShas.join() !== normalizeShas(current.commitShas)?.join()) return;
    if (binding && binding.branch !== current.branchName) return;
    await tx
      .update(issueChildCarrierAttributions)
      .set({ childDecisionId: decision.id, updatedAt: new Date() })
      .where(attributionSnapshot(current));
  });
}

async function descendantIds(db: Db, companyId: string, ownerIssueId: string): Promise<Array<{ id: string; status: string }>> {
  const result = await db.execute(sql`
    WITH RECURSIVE descendants(id) AS (
      SELECT id FROM issues WHERE parent_id = ${ownerIssueId} AND company_id = ${companyId}
      UNION
      SELECT i.id FROM issues i
      JOIN descendants d ON i.parent_id = d.id
      WHERE i.company_id = ${companyId}
    )
    SELECT id, status FROM issues
    WHERE company_id = ${companyId} AND id IN (SELECT id FROM descendants) AND status <> 'cancelled'
  `);
  const rows: unknown[] = Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? []);
  return rows.flatMap((row) => {
    const record = row as { id?: unknown; status?: unknown };
    return typeof record.id === "string" && typeof record.status === "string"
      ? [{ id: record.id, status: record.status }]
      : [];
  });
}

export async function carrierOwnerChildAttributionBlock(
  db: Db,
  companyId: string,
  ownerIssueId: string,
  pr: { owner: string; repo: string; number: number; headSha?: string | null; headRef?: string | null },
): Promise<string | null> {
  // The skip string is deliberately opaque and compared exactly by consumers;
  // the operator-facing why goes to the log, with the child that caused it.
  const skip = (reason: string, childIssueId: string | null = null): string => {
    logger.info({ ownerIssueId, childIssueId, reason }, "child carrier owner gate skipped");
    return CHILD_CARRIER_OWNER_GATE_SKIP;
  };
  const descendants = await descendantIds(db, companyId, ownerIssueId);
  // Recorded obligations survive mutable workspace metadata. This is only an
  // applicability fence; complete current proof is read again after enumeration.
  const recorded = await db
    .select({ childIssueId: issueChildCarrierAttributions.childIssueId })
    .from(issueChildCarrierAttributions)
    .where(and(
      eq(issueChildCarrierAttributions.companyId, companyId),
      eq(issueChildCarrierAttributions.ancestorIssueId, ownerIssueId),
      gitHubRepositoryPredicate(pr.owner, pr.repo),
      eq(issueChildCarrierAttributions.pullRequestNumber, pr.number),
      sql`EXISTS (
        SELECT 1 FROM ${issues}
        WHERE ${issues.id} = ${issueChildCarrierAttributions.childIssueId}
          AND ${issues.companyId} = ${companyId} AND ${issues.status} <> 'cancelled'
      )`,
    ));
  if (descendants.length === 0) {
    return recorded.length > 0 ? skip("recorded child attributions exist but the owner has no non-cancelled descendants") : null;
  }
  if (recorded.length > 0) {
    const descendantSet = new Set<string>();
    for (const descendant of descendants) descendantSet.add(descendant.id);
    const outside = recorded.find(({ childIssueId }) => !descendantSet.has(childIssueId));
    if (outside) return skip("a recorded child attribution belongs to a card outside the owner's descendants", outside.childIssueId);
  }
  const recordedScopeRefusal = (reason: string): string | null => (recorded.length > 0 ? skip(reason) : null);
  const owner = await readChildWorkspace(db, companyId, ownerIssueId);
  if (!owner) return recordedScopeRefusal("owner has no readable execution workspace branch");
  if (pr.headRef && pr.headRef.toLowerCase() !== owner.branch.toLowerCase()) {
    return recordedScopeRefusal("pull request head ref differs from the owner's workspace branch");
  }
  if (pr.owner.toLowerCase() !== owner.repo.owner.toLowerCase() || pr.repo.toLowerCase() !== owner.repo.repo.toLowerCase()) {
    return recordedScopeRefusal("pull request repository differs from the owner's workspace repository");
  }
  const recordedChildIds = new Set<string>();
  for (const row of recorded) recordedChildIds.add(row.childIssueId);
  const sameRepo = [];
  for (const descendant of descendants) {
    const card = await readChildWorkspace(db, companyId, descendant.id);
    if (!card) {
      if (recordedChildIds.has(descendant.id)) return skip("child with a recorded attribution has no readable workspace branch", descendant.id);
      continue;
    }
    if (
      card.repo.owner.toLowerCase() !== owner.repo.owner.toLowerCase()
      || card.repo.repo.toLowerCase() !== owner.repo.repo.toLowerCase()
    ) {
      if (recordedChildIds.has(descendant.id)) return skip("child with a recorded attribution is in a different repository", descendant.id);
      continue;
    }
    sameRepo.push({ descendant, card });
  }
  if (sameRepo.length === 0) return null;
  const live = await fetchLivePullRequest(db, companyId, owner.repo.owner, owner.repo.repo, pr.number);
  if (!live.ok) return skip("live pull request lookup failed");
  if (!live.live.headRef || live.live.headRef !== owner.branch
    || (pr.headRef && pr.headRef !== live.live.headRef)) return skip("live pull request head ref does not match the owner's workspace branch");
  if (pr.headSha && live.live.headSha && pr.headSha.toLowerCase() !== live.live.headSha) {
    return skip("live pull request head sha differs from the requested head sha");
  }
  const headSha = live.live.headSha;
  if (!headSha) return skip("live pull request has no head sha");
  const required = new Map<string, { shas: string[]; branch: string }>();
  // Every child in this owner gate must use the same immutable comparison base.
  const comparisonBase: { sha?: string } = {};
  for (const { descendant, card } of sameRepo) {
    const enumerated = await enumerateWithCredentials({
      db,
      companyId,
      owner: owner.repo.owner,
      repo: owner.repo.repo,
      pullRequestNumber: pr.number,
      headSha,
      baseRef: live.live.baseRef,
      childBranch: card.branch,
      comparisonBase,
    });
    if (!enumerated.ok) return skip("child branch commit enumeration against the pull request failed (branch missing or unreadable on GitHub)", descendant.id);
    const shas = normalizeShas(enumerated.shas);
    if (enumerated.shas.length === 0) {
      required.set(descendant.id, { shas: [], branch: card.branch });
      continue;
    }
    if (!shas) return skip("child branch commit list is malformed", descendant.id);
    required.set(descendant.id, { shas, branch: card.branch });
  }
  if (required.size === 0) return null;
  const attributions = await db
    .select()
    .from(issueChildCarrierAttributions)
    .where(and(
      eq(issueChildCarrierAttributions.companyId, companyId),
      eq(issueChildCarrierAttributions.ancestorIssueId, ownerIssueId),
      gitHubRepositoryPredicate(pr.owner, pr.repo),
      eq(issueChildCarrierAttributions.pullRequestNumber, pr.number),
      eq(issueChildCarrierAttributions.state, "current"),
    ));
  for (const [childId, { shas, branch }] of required) {
    const row = attributions.find((item) => item.childIssueId === childId);
    if (shas.length === 0) {
      if (row) return skip("child has no commits in the pull request but holds a current attribution", childId);
      continue;
    }
    const stored = row ? normalizeShas(row.commitShas) : null;
    if (!row) return skip("required child has no current attribution", childId);
    if (!stored || stored.join() !== shas.join()) return skip("child attribution commits differ from the live pull request commits", childId);
    if (!sameGitHubRepository(row, pr.owner, pr.repo)) return skip("child attribution repository differs from the pull request", childId);
    if (row.headSha !== headSha) return skip("child attribution head sha is stale", childId);
    if (row.branchName !== live.live.headRef) return skip("child attribution branch differs from the live head ref", childId);
    if (!row.childDecisionId) return skip("child attribution has no final approval decision yet", childId);
    const [childIssue] = await db
      .select({ executionState: issues.executionState })
      .from(issues)
      .where(and(eq(issues.id, childId), eq(issues.companyId, companyId)))
      .limit(1);
    const state = childIssue?.executionState;
    const approval = state?.approvalStatus as Record<string, unknown> | null | undefined;
    const certificate = approval?.finalDelivery as Record<string, unknown> | null | undefined;
    // A historical approval is not authority after the current protected proof is cleared or superseded.
    if (state?.lastDecisionId !== row.childDecisionId || state?.lastDecisionOutcome !== "approved"
      || certificate?.decisionId !== row.childDecisionId) return skip("child's last decision or final-delivery certificate does not match the attributed approval", childId);
    const binding = readBindingPr(childIssue?.executionState, branch, owner.repo);
    const claim = readClaim(childIssue?.executionState, owner.repo) ?? binding;
    if (binding && (!binding.repoMatches || binding.branch !== row.branchName)) return skip("child's recorded delivery binding does not match the attributed branch", childId);
    if (!claim || !claim.repoMatches
      || claim.prNumber !== row.pullRequestNumber || (claim.headSha !== null && claim.headSha !== row.headSha)) {
      return skip("child has no carrier claim or binding matching the pull request number and head", childId);
    }
    const [latest] = await db
      .select({ outcome: issueExecutionDecisions.outcome })
      .from(issueExecutionDecisions)
      .where(and(
        eq(issueExecutionDecisions.issueId, childId),
        eq(issueExecutionDecisions.companyId, companyId),
      ))
      .orderBy(desc(issueExecutionDecisions.createdAt))
      .limit(1);
    if (!latest || latest.outcome !== "approved") return skip("child's latest decision is not an approval", childId);
    const [decision] = await db
      .select({ outcome: issueExecutionDecisions.outcome })
      .from(issueExecutionDecisions)
      .where(and(
        eq(issueExecutionDecisions.id, row.childDecisionId),
        eq(issueExecutionDecisions.issueId, childId),
        eq(issueExecutionDecisions.companyId, companyId),
      ))
      .limit(1);
    if (!decision || decision.outcome !== "approved") return skip("child's attributed decision is not an approval", childId);
  }
  return null;
}

export async function childCarrierStampBlock(
  db: Db,
  companyId: string,
  pr: { owner: string; repo: string; number: number; headSha?: string | null; headRef?: string | null },
  issueId?: string,
): Promise<string | null> {
  if (issueId) {
    const childSkip = await childCarrierMustNotPublish(db, companyId, issueId, pr);
    if (childSkip) return childSkip;
    const ownerSkip = await carrierOwnerChildAttributionBlock(db, companyId, issueId, pr);
    if (ownerSkip) return ownerSkip;
  }
  const rows = await db
    .select({
      ancestorIssueId: issueChildCarrierAttributions.ancestorIssueId,
      childIssueId: issueChildCarrierAttributions.childIssueId,
    })
    .from(issueChildCarrierAttributions)
    .where(and(
      eq(issueChildCarrierAttributions.companyId, companyId),
      gitHubRepositoryPredicate(pr.owner, pr.repo),
      eq(issueChildCarrierAttributions.pullRequestNumber, pr.number),
    ));
  const checkedOwners = new Set(issueId ? [issueId] : []);
  for (const { ancestorIssueId } of rows) {
    if (checkedOwners.has(ancestorIssueId)) continue;
    checkedOwners.add(ancestorIssueId);
    const ownerSkip = await carrierOwnerChildAttributionBlock(db, companyId, ancestorIssueId, pr);
    if (ownerSkip) return ownerSkip;
  }
  return null;
}

export async function carrierArmBlock(
  db: Db,
  companyId: string,
  issueId: string,
  pr: { owner: string; repo: string; number: number; headSha?: string | null; headRef?: string | null } | null,
): Promise<string | null> {
  if (pr) return childCarrierStampBlock(db, companyId, pr, issueId);
  if (await readCurrent(db, companyId, issueId)) return CHILD_CARRIER_STAMP_SKIP;
  return null;
}
