import { resolveStoredPath } from "./stored-workspace-path.js";
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  activityLog, agents, companyMemberships, documentRevisions, documents, executionWorkspaces, heartbeatRuns,
  issueDeliveryReceipts, issueDocuments, issueExecutionDecisions, issueReviewEntryReceipts,
  issues, projects, projectWorkspaces, workspaceOperations, workspaceRuntimeServices, type Db,
} from "@paperclipai/db";
import type { UpdateIssue } from "@paperclipai/shared";
import { conflict } from "../errors.js";
import { resolveManagedProjectWorkspaceDir, resolvePaperclipInstanceRoot } from "../home-paths.js";
import { readNoRepositoryReviewEntryRecord, unpaidLandingDebt, type NoRepositoryLandingRecord } from "./done-transition-guard.js";
import { resolveGitHubToken } from "./github-credential.js";
import { ghFetch, gitHubApiBase } from "./github-fetch.js";
import {
  decideZeroDeltaFromForge, githubForgeReader, recheckZeroDeltaForgeAtWrite,
  ZERO_DELTA_MEASUREMENT_BUDGET, ZERO_DELTA_WRITE_BUDGET, type ForgeRepo,
} from "./zero-delta-forge-rule.js";
import {
  captureReviewEntryWorktree, recheckReviewEntryWorktree, type NoRepositoryWorktreeProbeInput, type ReviewEntryWorktreeSnapshot,
} from "./hardened-git-probe.js";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy } from "./issue-execution-policy.js";
import { PROVISIONED_GIT_ADMIN_IDENTITY_KEY, parseGitAdminIdentity } from "./worktree-git-admin-identity.js";

export type ReviewEntryPrecondition = NonNullable<UpdateIssue["reviewEntryPrecondition"]>;
type Subject = Omit<typeof issues.$inferSelect, "parentLinkKind"> & { parentLinkKind: string | null };
export type ReviewEntryActor = { agentId: string | null; userId: string | null; runId: string | null };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function fail(code: string, reason: string): never {
  throw conflict(reason, { code: `review_entry_${code}` });
}

type PhysicalWorkspace = { path: string; identity: string };
export interface PreparedReviewEntry {
  binding: { workspace: typeof executionWorkspaces.$inferSelect; project: typeof projectWorkspaces.$inferSelect };
  issueBinding: Record<string, unknown>;
  record: NoRepositoryLandingRecord;
  snapshot: Extract<ReviewEntryWorktreeSnapshot, { ok: true }>;
  baseSha: string;
  defaultBranch: string;
  capturedAt: Date;
}

/** The forge-only entry proof (SUP-25006). Every input is a server-held row or
 * a forge fact; nothing is read from the local clone, so no local probe,
 * admin identity or exclusivity scan applies. */
export interface PreparedForgeReviewEntry {
  binding: { workspace: typeof executionWorkspaces.$inferSelect; project: typeof projectWorkspaces.$inferSelect };
  issueBinding: Record<string, unknown>;
  record: NoRepositoryLandingRecord;
  repo: ForgeRepo;
  baseBranch: string;
  branch: string;
  baseSha: string;
  headSha: string;
  snapshotDigest: string;
  capturedAt: Date;
}

function issueProofBinding(issue: Subject) {
  return {
    id: issue.id, companyId: issue.companyId, status: issue.status, statusVersion: issue.statusVersion,
    deliveryRequirement: issue.deliveryRequirement, assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId,
    checkoutRunId: issue.checkoutRunId, executionRunId: issue.executionRunId, executionPolicy: issue.executionPolicy,
    executionState: issue.executionState, projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId,
    executionWorkspaceId: issue.executionWorkspaceId, executionWorkspaceSettings: issue.executionWorkspaceSettings,
    parentId: issue.parentId, originKind: issue.originKind, originId: issue.originId,
    createdByAgentId: issue.createdByAgentId, createdByUserId: issue.createdByUserId,
    reviewPolicy: issue.reviewPolicy, title: issue.title, description: issue.description,
  };
}

export function assertReviewEntryRequest(body: Record<string, unknown>) {
  if (Object.keys(body).some((key) => !["status", "comment", "reviewEntryPrecondition"].includes(key)) ||
      body.status !== "done" || typeof body.comment !== "string" || !body.comment.trim() ||
      /Closed at Tier\s/im.test(body.comment)) {
    fail("request_refused", "Conditional first review entry requires only status: done, a submission comment without a Tier claim, and reviewEntryPrecondition. Do not combine it with other mutations.");
  }
}

function assertSubject(issue: Subject, expected: ReviewEntryPrecondition, actor: ReviewEntryActor) {
  if (issue.statusVersion !== expected.expectedStatusVersion ||
      issue.executionWorkspaceId !== expected.expectedExecutionWorkspaceId ||
      !isDeepStrictEqual(issue.executionPolicy, expected.expectedExecutionPolicy) ||
      !isDeepStrictEqual(issue.executionState, expected.expectedExecutionState)) {
    fail("stale", "Issue version, policy, state or workspace changed; read the issue before submitting again.");
  }
  if ((actor.agentId ? issue.assigneeAgentId !== actor.agentId || issue.assigneeUserId !== null :
       !actor.userId || issue.assigneeUserId !== actor.userId || issue.assigneeAgentId !== null) ||
      (actor.agentId && (!actor.runId || issue.executionRunId !== actor.runId || issue.checkoutRunId !== actor.runId))) {
    fail("actor_refused", "Only the current assignee and its owning execution run can submit conditional first entry.");
  }
  if (issue.deliveryRequirement !== "record_only" || issue.completedAt || issue.cancelledAt ||
      !["todo", "in_progress"].includes(issue.status)) {
    fail("precondition_failed", "First entry requires an open issue already classified record_only.");
  }
  const state = issue.executionState;
  if (state !== null && (state.status !== "idle" || Object.entries(state).some(([key, value]) =>
    !["status", "completedStageIds", "skippedStageIds", "changesRequestedCount"].includes(key) && value != null) ||
    (Array.isArray(state.completedStageIds) && state.completedStageIds.length > 0) ||
    (Array.isArray(state.skippedStageIds) && state.skippedStageIds.length > 0) ||
    (state.changesRequestedCount != null && state.changesRequestedCount !== 0))) {
    fail("already_entered", "Only a never-entered review ladder can consume this precondition; re-entry and approval are separate operations.");
  }
  const policy = normalizeIssueExecutionPolicy(issue.executionPolicy);
  if (!policy || policy.stages[0]?.type !== "review") fail("precondition_failed", "The first configured stage must be an independent review.");
  return policy;
}

/** Entry admits only the card's own isolated worktree. A shared_workspace
 * row has other writers that no database lock fences through the status commit
 * (SUP-25922 release assurance), so its clean proof could be stale at commit. */
async function readBinding(db: Db, issue: Subject, lock = false) {
  const workspaceQuery = db.select().from(executionWorkspaces).where(and(
    eq(executionWorkspaces.id, issue.executionWorkspaceId!), eq(executionWorkspaces.companyId, issue.companyId),
  ));
  const [workspace] = await (lock ? workspaceQuery.for("update") : workspaceQuery);
  if (!workspace || workspace.sourceIssueId !== issue.id || workspace.projectId !== issue.projectId ||
      workspace.projectWorkspaceId !== issue.projectWorkspaceId || workspace.status !== "active" || workspace.closedAt ||
      workspace.mode !== "isolated_workspace" || workspace.strategyType !== "git_worktree" || workspace.providerType !== "git_worktree") {
    fail("workspace_not_isolated", "Run this card in its own isolated git worktree workspace. Shared workspaces (shared_workspace rows and project_primary directories) and borrowed workspaces cannot supply strict first-entry proof.");
  }
  if (!workspace.projectWorkspaceId || !workspace.cwd || !workspace.providerRef || workspace.cwd !== workspace.providerRef) {
    fail("workspace_unverified", "The isolated workspace must have one authoritative project binding and worktree path.");
  }
  const projectQuery = db.select().from(projectWorkspaces).where(and(
    eq(projectWorkspaces.id, workspace.projectWorkspaceId), eq(projectWorkspaces.companyId, issue.companyId),
    eq(projectWorkspaces.projectId, workspace.projectId),
  ));
  const [project] = await (lock ? projectQuery.for("share") : projectQuery);
  if (!project) fail("workspace_unverified", "The project repository binding is unavailable.");
  return { workspace, project };
}

async function readRecord(db: Db, issue: Subject, actor: ReviewEntryActor) {
  const read = await readNoRepositoryReviewEntryRecord(db, issue, actor);
  if (!read.ok) fail("precondition_failed", read.reason);
  if (read.proof !== "isolated_worktree") fail("workspace_not_isolated", "Run this card in an isolated git worktree.");
  return read.record;
}

/** Network work runs before the write lock. GitHub, not origin/HEAD or a local
 * default ref, pins the published base and positively attests each compared tip.
 * The transaction repeats the full hardened Git proof using only those identities.
 */
export async function prepareReviewEntry(
  db: Db, issue: Subject, expected: ReviewEntryPrecondition, actor: ReviewEntryActor,
): Promise<PreparedReviewEntry> {
  assertSubject(issue, expected, actor);
  const binding = await readBinding(db, issue);
  const provisionedGitAdminIdentity = parseGitAdminIdentity(
    binding.workspace.metadata?.[PROVISIONED_GIT_ADMIN_IDENTITY_KEY],
  );
  if (!provisionedGitAdminIdentity) {
    fail("workspace_unverified", "No provisioned Git admin-directory identity is recorded. Reprovision this card in a fresh isolated worktree.");
  }
  const record = await readRecord(db, issue, actor);
  const signal = AbortSignal.timeout(15_000);
  const { hostname, owner, repo } = record.repositoryLocation;
  const headers = { accept: "application/vnd.github+json", "user-agent": "paperclip-review-entry" };
  const baseUrl = `${gitHubApiBase(hostname)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  let providerRefusal: unknown;
  let baseSha: string;
  let defaultBranch: string;
  const credential = await resolveGitHubToken(db, issue.companyId, signal).catch(() =>
    fail("published_base_unavailable", "The company GitHub credential could not be resolved within the provider deadline."));
  if (!credential.token) fail("published_base_unavailable", "A company-authorized GitHub credential is required for the published base.");
  const authenticatedHeaders = { ...headers, authorization: `Bearer ${credential.token}` };
  async function get(url: string, unpublishedTip = false): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await ghFetch(url, { headers: authenticatedHeaders, signal });
    } catch { return fail("published_base_unavailable", "The trusted published base or its ancestry could not be verified within the provider deadline."); }
    if (unpublishedTip && (response.status === 404 || response.status === 422)) {
      fail("repository_work_owed", "A workspace tip is not published on the trusted remote. Land or remove that work before first entry.");
    }
    try {
      if (!response.ok) throw new Error("provider refused");
      const body: unknown = await response.json();
      signal.throwIfAborted();
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid response");
      return body as Record<string, unknown>;
    } catch { return fail("published_base_unavailable", "The trusted published base or its ancestry could not be verified within the provider deadline."); }
  }
  const repository = await get(baseUrl);
  if (typeof repository.default_branch !== "string" || !repository.default_branch) fail("published_base_unavailable", "GitHub did not identify its default branch.");
  defaultBranch = repository.default_branch;
  const base = await get(`${baseUrl}/commits/${encodeURIComponent(record.baseBranch)}`);
  if (typeof base.sha !== "string" || !/^[0-9a-f]{40}$/.test(base.sha)) fail("published_base_unavailable", "GitHub did not identify the published base commit.");
  baseSha = base.sha;
  const input: NoRepositoryWorktreeProbeInput = {
    recordedWorktreePath: record.recordedWorktreePath,
    managedProjectRoot: path.dirname(resolveManagedProjectWorkspaceDir({ companyId: issue.companyId, projectId: record.projectId })),
    issueIdentifier: record.identifier,
    projectBranches: new Set([record.baseBranch, defaultBranch, ...(record.repoRef ? [record.repoRef] : [])]),
    attributedBranches: new Set(record.attributedBranches),
    existingOtherCardIdentifiers: async (candidates) => new Set((await db.select({ identifier: issues.identifier }).from(issues)
      .where(and(eq(issues.companyId, issue.companyId), ne(issues.id, issue.id), inArray(issues.identifier, [...candidates]))))
      .flatMap((row) => row.identifier ? [row.identifier] : [])),
    countCommitsAheadOfBase: async (sha) => {
      try {
        const comparison = await get(`${baseUrl}/compare/${baseSha}...${sha}`, true);
        const remoteBase = comparison.base_commit as { sha?: unknown } | undefined;
        const mergeBase = comparison.merge_base_commit as { sha?: unknown } | undefined;
        if (comparison.ahead_by !== 0 || !["identical", "behind"].includes(String(comparison.status)) ||
            remoteBase?.sha !== baseSha || mergeBase?.sha !== sha) {
          fail("repository_work_owed", "A workspace tip is not positively covered by the trusted published base. Tree equality does not prove landed history.");
        }
        return 0;
      } catch (error) {
        providerRefusal ??= error;
        throw error;
      }
    },
  };
  const snapshot = await captureReviewEntryWorktree({ ...input, publishedBaseSha: baseSha });
  if (!snapshot.ok) {
    if (providerRefusal) throw providerRefusal;
    fail("git_refused", snapshot.reason);
  }
  if (!isDeepStrictEqual(snapshot.gitAdminIdentity, provisionedGitAdminIdentity)) {
    fail("git_refused", "The Git admin-directory pathname or device/inode differs from provisioning. Reprovision this card in a fresh isolated worktree.");
  }
  return { binding, record, snapshot, baseSha, defaultBranch, capturedAt: new Date(), issueBinding: issueProofBinding(issue) };
}

/** Network work runs before the write lock (SUP-25006): the forge-only entry
 * proof measures, from the workspace row's recorded branch, the project
 * default branch and the trusted forge, that the workspace's owed commit
 * delta already landed on the default branch. GitHub, never the local clone,
 * supplies every fact; the local worktree can be dirty or divergent without
 * swaying the proof. The transaction rechecks the measured forge digest
 * under the status-write lock.
 */
export async function prepareForgeReviewEntry(
  db: Db, issue: Subject, expected: ReviewEntryPrecondition, actor: ReviewEntryActor,
): Promise<PreparedForgeReviewEntry> {
  assertSubject(issue, expected, actor);
  const binding = await readBinding(db, issue);
  const branch = binding.workspace.branchName;
  if (!branch) {
    fail("workspace_unverified", "The isolated workspace records no branch name; the forge proof needs the card's own branch.");
  }
  const record = await readRecord(db, issue, actor);
  const credential = await resolveGitHubToken(db, issue.companyId, AbortSignal.timeout(15_000)).catch(() =>
    fail("published_base_unavailable", "The company GitHub credential could not be resolved within the provider deadline."));
  if (!credential.token) fail("published_base_unavailable", "A company-authorized GitHub credential is required for the forge proof.");
  const verdict = await decideZeroDeltaFromForge({
    repo: record.repositoryLocation,
    baseBranch: record.baseBranch,
    declaredHead: null,
    cardBranch: branch,
    cardIdentifier: record.identifier,
    otherCardBranches: new Set(record.attributedBranches),
  }, githubForgeReader(credential.token), ZERO_DELTA_MEASUREMENT_BUDGET);
  if (!verdict.ok) {
    if (verdict.retriable) fail("published_base_unavailable", `The trusted forge could not verify this card's landing: ${verdict.reason}`);
    fail("repository_work_owed", `${verdict.reason}. First entry requires this card's branch work to be on the default branch ${record.baseBranch}.`);
  }
  return {
    binding, issueBinding: issueProofBinding(issue), record,
    repo: record.repositoryLocation, baseBranch: record.baseBranch, branch,
    baseSha: verdict.proof.baseSha, headSha: verdict.proof.headSha,
    snapshotDigest: verdict.proof.snapshotDigest, capturedAt: new Date(),
  };
}


async function physicalPath(candidate: string): Promise<PhysicalWorkspace> {
  const resolved = await realpath(candidate);
  const info = await stat(resolved);
  if (!info.isDirectory()) fail("workspace_unverified", "A recorded workspace path is not a directory.");
  return { path: resolved, identity: `${info.dev}:${info.ino}` };
}

export interface ReviewEntryBlocker {
  source: "execution_workspaces" | "project_workspaces" | "workspace_runtime_services" | "workspace_operations" | "issues" | "heartbeat_runs";
  id: string;
  path: string | null;
  code: "review_entry_workspace_shared" | "review_entry_workspace_busy" | "review_entry_workspace_unverified";
  reason: string;
}

function containsPath(parent: string, candidate: string) {
  return candidate === parent || candidate.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`);
}

/** Follow links before consuming dot-dot. Only verified broad ancestors are
 * company-scoped; concrete managed-tree aliases remain global blockers.
 */
async function worktreePathRelation(candidate: unknown, own: PhysicalWorkspace, managedRoot: string) {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return null;
  const resolved = await resolveStoredPath(candidate, managedRoot);
  if (resolved.uncertain || resolved.dangling) {
    return resolved.scopeTouched ? "unverified" : null;
  }
  if (!resolved.missing) {
    try {
      const info = await stat(resolved.path);
      if (`${info.dev}:${info.ino}` === own.identity) return "shared";
    } catch {
      return resolved.scopeTouched ? "unverified" : null;
    }
  }
  if (!containsPath(own.path, resolved.path) && !containsPath(resolved.path, own.path)) return null;
  return containsPath(resolved.path, managedRoot) ? "company_ancestor" : "shared";
}

/** Admission consumes only the first blocker; the operator read enumerates
 * caller-company rows. Keep both on the same path and liveness predicates.
 */
async function* reviewEntryBlockers(
  db: Db, issue: Subject, workspace: typeof executionWorkspaces.$inferSelect,
  own: PhysicalWorkspace, owningRunId: string | null, companyId?: string,
): AsyncGenerator<ReviewEntryBlocker> {
  const managedRoot = await realpath(path.join(resolvePaperclipInstanceRoot(), "projects")).catch(() =>
    fail("workspace_unverified", "The managed projects root could not be verified."));
  const pathBlocker = async (
    source: ReviewEntryBlocker["source"], id: string, rowCompanyId: string, candidates: unknown[],
    code: ReviewEntryBlocker["code"], reason: string,
  ): Promise<ReviewEntryBlocker | null> => {
    for (const candidate of candidates) {
      const relation = await worktreePathRelation(candidate, own, managedRoot);
      if (relation === "company_ancestor" && rowCompanyId !== issue.companyId) continue;
      if (relation) return {
        source, id, path: candidate as string,
        code: relation === "unverified" ? "review_entry_workspace_unverified" : code,
        reason: relation === "unverified"
          ? "A live workspace path or symlink target reaches the managed projects root but could not be resolved. Inspect this company's review-entry-blockers read, retire the stale record or wait for it to finish."
          : reason,
      };
    }
    return null;
  };
  const liveWorkspaces = await db.select({ id: executionWorkspaces.id, companyId: executionWorkspaces.companyId,
    cwd: executionWorkspaces.cwd, providerRef: executionWorkspaces.providerRef })
    .from(executionWorkspaces).where(and(
      ne(executionWorkspaces.id, workspace.id), isNull(executionWorkspaces.closedAt),
      inArray(executionWorkspaces.status, ["active", "idle", "in_review"]),
      inArray(executionWorkspaces.providerType, ["local_fs", "git_worktree"]),
      companyId ? eq(executionWorkspaces.companyId, companyId) : undefined,
    ));
  for (const candidate of liveWorkspaces) {
    const blocker = await pathBlocker("execution_workspaces", candidate.id, candidate.companyId, [candidate.cwd, candidate.providerRef],
      "review_entry_workspace_shared", "Another execution workspace can write this physical tree. Provision a new isolated worktree for this card.");
    if (blocker) yield blocker;
  }
  for (const project of await db.select({ id: projectWorkspaces.id, companyId: projectWorkspaces.companyId, cwd: projectWorkspaces.cwd }).from(projectWorkspaces)
    .innerJoin(projects, eq(projects.id, projectWorkspaces.projectId))
    .where(and(isNull(projects.archivedAt), ne(projectWorkspaces.sourceType, "remote_managed"),
      ne(projectWorkspaces.id, workspace.projectWorkspaceId!),
      companyId ? eq(projectWorkspaces.companyId, companyId) : undefined))) {
    // The card's own source binding is metadata, not an additional writer.
    const blocker = await pathBlocker("project_workspaces", project.id, project.companyId, [project.cwd],
      "review_entry_workspace_shared", "Another project workspace can write this physical tree. Provision a separate isolated worktree.");
    if (blocker) yield blocker;
  }
  for (const service of await db.select({
    id: workspaceRuntimeServices.id, companyId: workspaceRuntimeServices.companyId,
    executionWorkspaceId: workspaceRuntimeServices.executionWorkspaceId, cwd: workspaceRuntimeServices.cwd,
  }).from(workspaceRuntimeServices).where(and(
    isNull(workspaceRuntimeServices.stoppedAt), ne(workspaceRuntimeServices.provider, "adapter_managed"),
    companyId ? eq(workspaceRuntimeServices.companyId, companyId) : undefined,
  ))) {
    const reason = "A runtime service can still write this worktree; wait for its confirmed stop.";
    const blocker = service.executionWorkspaceId === workspace.id
      ? { source: "workspace_runtime_services" as const, id: service.id, path: service.cwd, code: "review_entry_workspace_busy" as const, reason }
      : await pathBlocker("workspace_runtime_services", service.id, service.companyId, [service.cwd], "review_entry_workspace_busy", reason);
    if (blocker) yield blocker;
  }
  for (const operation of await db.select({
    id: workspaceOperations.id, companyId: workspaceOperations.companyId,
    executionWorkspaceId: workspaceOperations.executionWorkspaceId, cwd: workspaceOperations.cwd,
  }).from(workspaceOperations).where(and(isNull(workspaceOperations.finishedAt),
    companyId ? eq(workspaceOperations.companyId, companyId) : undefined))) {
    const reason = "A workspace operation can still write this worktree; wait for it to finish.";
    const blocker = operation.executionWorkspaceId === workspace.id
      ? { source: "workspace_operations" as const, id: operation.id, path: operation.cwd, code: "review_entry_workspace_busy" as const, reason }
      : await pathBlocker("workspace_operations", operation.id, operation.companyId, [operation.cwd], "review_entry_workspace_busy", reason);
    if (blocker) yield blocker;
  }
  const bindings = await db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.executionWorkspaceId, workspace.id), ne(issues.id, issue.id),
    companyId ? eq(issues.companyId, companyId) : undefined,
  ));
  for (const binding of bindings) yield {
    source: "issues", id: binding.id, path: null, code: "review_entry_workspace_shared",
    reason: "Another card uses this execution workspace. Provision a new isolated worktree.",
  };
  const context = heartbeatRuns.contextSnapshot;
  const runs = await db.select({
    id: heartbeatRuns.id, companyId: heartbeatRuns.companyId,
    holdsCard: sql<boolean>`coalesce(${heartbeatRuns.nativeIssueId} = ${issue.id} OR ${context}->>'issueId' = ${issue.id}
      OR ${context}->>'taskId' = ${issue.id} OR ${context}->>'executionWorkspaceId' = ${workspace.id}, false)`,
    paths: sql<string[]>`review_entry_run_paths(${context})`,
    local: sql<boolean>`coalesce(${context}->'paperclipEnvironment'->>'driver', 'local') = 'local'`,
  }).from(heartbeatRuns).where(and(
    inArray(heartbeatRuns.status, ["queued", "running"]),
    owningRunId ? ne(heartbeatRuns.id, owningRunId) : undefined,
    companyId ? eq(heartbeatRuns.companyId, companyId) : undefined,
  ));
  for (const run of runs) {
    if (run.holdsCard) yield {
      source: "heartbeat_runs", id: run.id, path: null, code: "review_entry_workspace_busy",
      reason: "Another run holds this card or workspace; wait for it to finish before first entry.",
    };
    else {
      const blocker = await pathBlocker("heartbeat_runs", run.id, run.companyId, run.local ? run.paths : [],
        "review_entry_workspace_busy", "Another run can write this physical tree; run this card alone in an isolated worktree.");
      if (blocker) yield blocker;
    }
  }
}

/** Diagnostic only: no Git/provider proof, locks, mutation or admission token. */
export async function listReviewEntryBlockers(db: Db, issue: Subject) {
  const { workspace } = await readBinding(db, issue);
  const own = await physicalPath(workspace.providerRef!).catch(() =>
    fail("workspace_unverified", "The isolated workspace path could not be verified."));
  const blockers: ReviewEntryBlocker[] = [];
  for await (const blocker of reviewEntryBlockers(db, issue, workspace, own,
    issue.assigneeAgentId ? issue.executionRunId : null, issue.companyId)) blockers.push(blocker);
  return blockers;
}

async function assertExclusive(
  db: Db, issue: Subject, actor: ReviewEntryActor, prepared: PreparedReviewEntry,
  workspace: typeof executionWorkspaces.$inferSelect,
) {
  const own = await physicalPath(workspace.providerRef!).catch(() =>
    fail("workspace_unverified", "The isolated workspace path could not be verified."));
  if (own.path !== prepared.snapshot.worktreePath) fail("git_changed", "The physical worktree identity changed during proof.");
  // Concrete managed-tree writers are global; broad root ancestors are company-scoped.
  for await (const blocker of reviewEntryBlockers(db, issue, workspace, own, actor.agentId ? actor.runId : null)) {
    throw conflict(blocker.reason, { code: blocker.code });
  }
  await assertOwningRun(db, issue, actor, workspace.id);
  return own;
}

/** The actor's run must still be running and attest this issue and its
 * isolated workspace. Entry is an execution-run act, whatever proof kind
 * supplies the repository facts. */
async function assertOwningRun(db: Db, issue: Subject, actor: ReviewEntryActor, workspaceId: string) {
  if (!actor.agentId) return;
  const [run] = await db.select({
    companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId, status: heartbeatRuns.status,
    nativeIssueId: heartbeatRuns.nativeIssueId, contextSnapshot: heartbeatRuns.contextSnapshot,
  }).from(heartbeatRuns).where(eq(heartbeatRuns.id, actor.runId!)).for("share");
  if (!run || run.status !== "running") fail("actor_refused", "The owning execution run is no longer running.");
  const runContext = run.contextSnapshot ?? {};
  if (run.companyId !== issue.companyId || run.agentId !== actor.agentId ||
      (run.nativeIssueId ?? runContext.issueId ?? runContext.taskId) !== issue.id || runContext.executionWorkspaceId !== workspaceId) {
    fail("actor_refused", "The owning run does not attest this issue and isolated execution workspace.");
  }
}

async function pinnedRevision(db: Db, issue: Subject, key: string, revisionId: string) {
  const [revision] = await db.select({
    id: documentRevisions.id, documentId: documents.id, body: documentRevisions.body,
    revisionNumber: documentRevisions.revisionNumber,
  }).from(issueDocuments).innerJoin(documents, and(eq(documents.id, issueDocuments.documentId), eq(documents.companyId, issue.companyId)))
    .innerJoin(documentRevisions, and(eq(documentRevisions.documentId, documents.id), eq(documentRevisions.companyId, issue.companyId)))
    .where(and(eq(issueDocuments.companyId, issue.companyId), eq(issueDocuments.issueId, issue.id), eq(issueDocuments.key, key),
      eq(documentRevisions.id, revisionId), eq(documentRevisions.revisionNumber, documents.latestRevisionNumber),
      eq(documentRevisions.body, documents.latestBody)))
    .for("update");
  if (!revision || !revision.body.trim()) fail("revision_stale", "The ruling or reviewed artifact revision is missing, foreign, empty or no longer current.");
  return { documentId: revision.documentId, revisionId: revision.id, revisionNumber: revision.revisionNumber, bodyDigest: digest(revision.body) };
}

/** Called with the issue FOR UPDATE, before any handoff/comment write. Rows are
 * locked in one order: workspace binding, ruling, owning run, artifact, then
 * ruling authors and reviewer. Entry is checked optimistically: live writers
 * and the final Git fingerprint are rechecked inside this transaction, but
 * nothing fences ordinary writers, so a writer on the card-owned isolated
 * worktree can still act after the final check and before commit. The receipt
 * records what was observed; it is not an exclusion guarantee.
 */
export async function verifyReviewEntryAtTransition(
  tx: Db, issue: Subject, expected: ReviewEntryPrecondition, actor: ReviewEntryActor,
  prepared: PreparedReviewEntry, comment: string,
) {
  const policy = assertSubject(issue, expected, actor);
  if (!isDeepStrictEqual(issueProofBinding(issue), prepared.issueBinding)) {
    fail("stale", "The issue's classification, ownership or review authority changed after capture.");
  }
  const binding = await readBinding(tx, issue, true);
  const record = await readRecord(tx, issue, actor);
  if (!isDeepStrictEqual(binding, prepared.binding) || !isDeepStrictEqual(record, prepared.record)) {
    fail("stale", "Workspace, repository configuration or entry ruling changed after the published-base proof.");
  }
  const exclusive = await assertExclusive(tx, issue, actor, prepared, binding.workspace);
  const admission = await verifyEntryAdmission(tx, issue, expected, actor, comment, policy);
  const recheck = await recheckReviewEntryWorktree(prepared.snapshot);
  if (!recheck.ok) fail("git_changed", recheck.reason);
  const finalPhysical = await physicalPath(binding.workspace.providerRef!).catch(() =>
    fail("workspace_unverified", "The isolated worktree path disappeared during proof."));
  if (!isDeepStrictEqual(finalPhysical, exclusive)) fail("git_changed", "The physical worktree identity changed during proof.");
  return { transition: admission.transition, evidence: {
    kind: expected.kind, actor, stageId: admission.stageId, participant: admission.participant,
    policy: issue.executionPolicy, beforeState: issue.executionState, deliveryRequirement: "record_only",
    classificationProvenance: admission.classification ?? {
      source: "issue_creation", createdByAgentId: issue.createdByAgentId, createdByUserId: issue.createdByUserId, recordedAt: issue.createdAt,
    },
    ruling: admission.ruling,
    artifact: { documentKey: expected.artifact.documentKey, ...admission.artifact }, noLandingDebt: true, noRepositoryDelivery: true,
    executionWorkspaceId: binding.workspace.id, projectWorkspaceId: binding.project.id, projectId: issue.projectId,
    repository: record.repository, baseBranch: record.baseBranch, baseSha: prepared.baseSha, remoteDefaultBranch: prepared.defaultBranch,
    headSha: prepared.snapshot.headSha,
    workspaceOwnership: { kind: "isolated_card_run", sourceIssueId: issue.id, runId: actor.runId, ...exclusive },
    snapshot: prepared.snapshot,
  } };
}

/** Admission checks every entry proof kind shares: first-entry exclusivity,
 * pinned ruling and artifact revisions, ruling-author membership, the
 * record_only classification provenance, and the locked transition into the
 * first independent review stage. Repository facts stay with each proof kind.
 */
async function verifyEntryAdmission(
  tx: Db, issue: Subject, expected: ReviewEntryPrecondition, actor: ReviewEntryActor,
  comment: string, policy: ReturnType<typeof assertSubject>,
) {
  const [previousEntry] = await tx.select({ id: issueReviewEntryReceipts.id }).from(issueReviewEntryReceipts)
    .where(and(eq(issueReviewEntryReceipts.companyId, issue.companyId), eq(issueReviewEntryReceipts.issueId, issue.id)));
  const [decision] = await tx.select({ id: issueExecutionDecisions.id }).from(issueExecutionDecisions)
    .where(and(eq(issueExecutionDecisions.companyId, issue.companyId), eq(issueExecutionDecisions.issueId, issue.id)));
  if (previousEntry || decision) fail("already_entered", "This issue already has a first-entry receipt or review decision; the proof is not reusable.");
  const [debt] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, issue.companyId), eq(activityLog.entityId, issue.id), eq(activityLog.entityType, "issue"), unpaidLandingDebt(),
  ));
  const [delivery] = await tx.select({ id: issueDeliveryReceipts.id }).from(issueDeliveryReceipts)
    .where(and(eq(issueDeliveryReceipts.companyId, issue.companyId), eq(issueDeliveryReceipts.sourceIssueId, issue.id)));
  if (debt || delivery) fail("repository_work_owed", "Repository landing debt or a repository delivery receipt contradicts no owed repository work. First entry never discharges debt.");
  const ruling = await pinnedRevision(tx, issue, "entry-ruling", expected.entryRulingRevisionId);
  const artifact = await pinnedRevision(tx, issue, expected.artifact.documentKey, expected.artifact.revisionId);
  if (ruling.documentId === artifact.documentId) fail("revision_refused", "The reviewed artifact must be separate from the independent entry ruling.");
  const rulingAuthors = await tx.select({ agentId: documentRevisions.createdByAgentId, userId: documentRevisions.createdByUserId })
    .from(documentRevisions).where(eq(documentRevisions.documentId, ruling.documentId));
  for (const author of rulingAuthors) {
    if (author.agentId) {
      const [agent] = await tx.select({ id: agents.id }).from(agents)
        .where(and(eq(agents.id, author.agentId), eq(agents.companyId, issue.companyId))).for("share");
      if (!agent) fail("ruling_refused", "An entry-ruling author does not belong to this company.");
    } else {
      const [member] = await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
        eq(companyMemberships.companyId, issue.companyId), eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, author.userId!), eq(companyMemberships.status, "active"),
        ne(companyMemberships.membershipRole, "viewer"),
      )).for("share");
      if (!member) fail("ruling_refused", "An entry-ruling author is not an active board member of this company.");
    }
  }
  const transition = applyIssueExecutionPolicyTransition({
    issue, policy, previousPolicy: policy, requestedStatus: "done", requestedAssigneePatch: {}, actor,
    allowBoardOverride: false, commentBody: comment,
  });
  const state = transition.patch.executionState as Record<string, unknown> | undefined;
  if (transition.decision || !transition.workflowControlledAssignment || transition.patch.status !== "in_review" ||
      state?.status !== "pending" || state.currentStageId !== policy.stages[0]!.id ||
      state.currentStageIndex !== 0 || (state.completedStageIds as unknown[])?.length || (state.skippedStageIds as unknown[])?.length ||
      state.lastDecisionId || state.lastDecisionOutcome || transition.patch.assigneeAgentId === actor.agentId && actor.agentId !== null ||
      transition.patch.assigneeUserId === actor.userId && actor.userId !== null) {
    fail("reviewer_refused", "The locked transition must select the first independent review participant without a decision, skip or completion.");
  }
  if (typeof transition.patch.assigneeAgentId === "string") {
    const [reviewer] = await tx.select().from(agents)
      .where(and(eq(agents.id, transition.patch.assigneeAgentId), eq(agents.companyId, issue.companyId))).for("share");
    if (!reviewer || ["paused", "terminated", "deleted", "pending_approval", "error"].includes(reviewer.status)) fail("reviewer_refused", "The independent reviewer is not eligible to take work.");
  }
  else if (typeof transition.patch.assigneeUserId === "string") {
    const [reviewer] = await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
      eq(companyMemberships.companyId, issue.companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, transition.patch.assigneeUserId), eq(companyMemberships.status, "active"),
      ne(companyMemberships.membershipRole, "viewer"),
    )).for("share");
    if (!reviewer) fail("reviewer_refused", "The independent human reviewer is not eligible to take work.");
  } else fail("reviewer_refused", "The first review has no eligible participant.");
  const [classification] = await tx.select({
    activityId: activityLog.id, actorType: activityLog.actorType, actorId: activityLog.actorId, recordedAt: activityLog.createdAt,
  }).from(activityLog).where(and(eq(activityLog.companyId, issue.companyId), eq(activityLog.entityId, issue.id),
    eq(activityLog.entityType, "issue"), eq(activityLog.action, "issue.delivery_requirement_reclassified"),
    sql`${activityLog.details}->>'requestedDeliveryRequirement' = 'record_only'`,
  )).orderBy(desc(activityLog.createdAt), desc(activityLog.id)).limit(1);
  return {
    transition,
    stageId: state.currentStageId, participant: state.currentParticipant,
    ruling, artifact, classification,
  };
}

/** The forge-only proof's in-transaction twin (SUP-25006). Called with the
 * issue FOR UPDATE, after the measurement ran outside any transaction. The
 * server-held binding and record rows are re-read and compared with what was
 * measured, the shared admission checks run, and the forge is read once
 * more: the refs digest and base commit must still be the ones measured, so
 * a remote that moved cannot back a first entry. No local Git state is read,
 * so the proof holds whatever the local clone looks like. */
export async function verifyForgeReviewEntryAtTransition(
  tx: Db, issue: Subject, expected: ReviewEntryPrecondition, actor: ReviewEntryActor,
  prepared: PreparedForgeReviewEntry, comment: string,
) {
  const policy = assertSubject(issue, expected, actor);
  if (!isDeepStrictEqual(issueProofBinding(issue), prepared.issueBinding)) {
    fail("stale", "The issue's classification, ownership or review authority changed after capture.");
  }
  const binding = await readBinding(tx, issue, true);
  const record = await readRecord(tx, issue, actor);
  if (!isDeepStrictEqual(binding, prepared.binding) || !isDeepStrictEqual(record, prepared.record)) {
    fail("stale", "Workspace, repository configuration or entry ruling changed after the forge proof.");
  }
  await assertOwningRun(tx, issue, actor, binding.workspace.id);
  const admission = await verifyEntryAdmission(tx, issue, expected, actor, comment, policy);
  const credential = await resolveGitHubToken(tx, issue.companyId, AbortSignal.timeout(15_000)).catch(() =>
    fail("published_base_unavailable", "The company GitHub credential could not be resolved within the provider deadline."));
  if (!credential.token) fail("published_base_unavailable", "A company-authorized GitHub credential is required to recheck the forge proof.");
  const recheck = await recheckZeroDeltaForgeAtWrite(
    { repo: prepared.repo, baseBranch: prepared.baseBranch },
    { snapshotDigest: prepared.snapshotDigest, baseSha: prepared.baseSha },
    githubForgeReader(credential.token),
    ZERO_DELTA_WRITE_BUDGET,
  );
  if (!recheck.ok) fail("forge_changed", recheck.reason);
  return { transition: admission.transition, evidence: {
    kind: expected.kind, actor, stageId: admission.stageId, participant: admission.participant,
    policy: issue.executionPolicy, beforeState: issue.executionState, deliveryRequirement: "record_only",
    classificationProvenance: admission.classification ?? {
      source: "issue_creation", createdByAgentId: issue.createdByAgentId, createdByUserId: issue.createdByUserId, recordedAt: issue.createdAt,
    },
    ruling: admission.ruling,
    artifact: { documentKey: expected.artifact.documentKey, ...admission.artifact }, noLandingDebt: true, noRepositoryDelivery: true,
    executionWorkspaceId: binding.workspace.id, projectWorkspaceId: binding.project.id, projectId: issue.projectId,
    repository: record.repository, baseBranch: prepared.baseBranch, baseSha: prepared.baseSha,
    branch: prepared.branch, headSha: prepared.headSha, snapshotDigest: prepared.snapshotDigest,
    forge: { baseSha: prepared.baseSha, snapshotDigest: prepared.snapshotDigest, headSha: prepared.headSha, capturedAt: prepared.capturedAt },
  } };
}
