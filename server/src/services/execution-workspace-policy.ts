import type {
  ExecutionWorkspaceMode,
  ExecutionWorkspaceStrategy,
  IssueExecutionWorkspaceSettings,
  ProjectExecutionWorkspaceDefaultMode,
  ProjectExecutionWorkspacePolicy,
  SharedWorkspaceConcurrency,
} from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { asString, parseObject } from "../adapters/utils.js";

export type ParsedExecutionWorkspaceMode = Exclude<ExecutionWorkspaceMode, "inherit" | "reuse_existing">;

export const WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE = "workspace_worktree_requires_project";
export const WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION =
  "Attach a project to the task, or bind a reusable execution workspace, then retry.";
export const WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE =
  `This task is set to run in an isolated git worktree, but it has no project and no reusable execution workspace to create the worktree from. ${WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION}`;

export const WORKSPACE_REUSE_REQUIRES_EXECUTION_WORKSPACE_CODE = "workspace_reuse_requires_execution_workspace";
export const WORKSPACE_REUSE_REQUIRES_EXECUTION_WORKSPACE_REMEDIATION =
  "Pass executionWorkspaceId with the workspace to reuse, pass inheritExecutionWorkspaceFromIssueId (or parentId) to inherit one, or drop executionWorkspacePreference: \"reuse_existing\".";
export const WORKSPACE_REUSE_REQUIRES_EXECUTION_WORKSPACE_MESSAGE =
  `executionWorkspacePreference: "reuse_existing" requires executionWorkspaceId, and none was supplied or inherited. ${WORKSPACE_REUSE_REQUIRES_EXECUTION_WORKSPACE_REMEDIATION}`;

export const WORKSPACE_PATH_HELD_CODE = "workspace_path_held_by_live_workspace";
export const WORKSPACE_PATH_HELD_REMEDIATION =
  "Archive the holding execution workspace and retry the allocation.";

export const WORKSPACE_CROSS_SOURCE_BINDING_CODE = "workspace_cross_source_binding";
export const WORKSPACE_CROSS_SOURCE_BINDING_REMEDIATION =
  "Bind only to a workspace sourced by the issue itself or a shared workspace; drop the binding to allocate a fresh workspace, or archive the sourced workspace first.";

export const WORKSPACE_CROSS_SOURCE_BINDING_MESSAGE =
  `An issue cannot be bound to an execution workspace sourced by a different issue. ${WORKSPACE_CROSS_SOURCE_BINDING_REMEDIATION}`;

export const WORKSPACE_ISSUE_OVERRIDE_DISALLOWED_CODE = "workspace_issue_override_disallowed";
export const WORKSPACE_ISSUE_OVERRIDE_DISALLOWED_REMEDIATION =
  "Remove the issue's executionWorkspacePreference/executionWorkspaceId override, or set the project's executionWorkspacePolicy.allowIssueOverride to true.";
export const WORKSPACE_ISSUE_OVERRIDE_DISALLOWED_MESSAGE =
  `This issue supplies an execution-workspace override, but the project's executionWorkspacePolicy.allowIssueOverride is false. ${WORKSPACE_ISSUE_OVERRIDE_DISALLOWED_REMEDIATION}`;

type WorkspaceStrategyType = ExecutionWorkspaceStrategy["type"];

export type UnrunnableWorktreeIssueRef = {
  projectId?: string | null;
  projectWorkspaceId?: string | null;
  executionWorkspaceId?: string | null;
  executionWorkspacePreference?: string | null;
};

function cloneRecord(value: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!value) return null;
  if (Object.prototype.hasOwnProperty.call(value, "__proto__")) {
    return { ...value };
  }
  return Object.assign({}, value);
}

function parseExecutionWorkspaceStrategy(raw: unknown): ExecutionWorkspaceStrategy | null {
  const parsed = parseObject(raw);
  const type = asString(parsed.type, "");
  if (type !== "project_primary" && type !== "git_worktree" && type !== "adapter_managed" && type !== "cloud_sandbox") {
    return null;
  }
  return {
    type,
    ...(typeof parsed.baseRef === "string" || parsed.baseRef === null ? { baseRef: parsed.baseRef } : {}),
    ...(typeof parsed.branchTemplate === "string" || parsed.branchTemplate === null ? { branchTemplate: parsed.branchTemplate } : {}),
    ...(typeof parsed.existingBranch === "string" && parsed.existingBranch.trim().length > 0
      ? { existingBranch: parsed.existingBranch.trim() }
      : {}),
    ...(typeof parsed.worktreeParentDir === "string" || parsed.worktreeParentDir === null ? { worktreeParentDir: parsed.worktreeParentDir } : {}),
    ...(typeof parsed.provisionCommand === "string" || parsed.provisionCommand === null ? { provisionCommand: parsed.provisionCommand } : {}),
    ...(typeof parsed.runtimeProvisionCommand === "string" || parsed.runtimeProvisionCommand === null
      ? { runtimeProvisionCommand: parsed.runtimeProvisionCommand }
      : {}),
    ...(typeof parsed.teardownCommand === "string" || parsed.teardownCommand === null ? { teardownCommand: parsed.teardownCommand } : {}),
  };
}

export function resolveEffectiveWorkspaceStrategyType(
  mode: ParsedExecutionWorkspaceMode,
  config: Record<string, unknown> | null | undefined,
): WorkspaceStrategyType {
  const workspaceStrategy = parseObject(config?.workspaceStrategy);
  const type = asString(workspaceStrategy.type, "");
  if (type === "project_primary" || type === "git_worktree" || type === "adapter_managed" || type === "cloud_sandbox") {
    return type;
  }
  // Default mirrors workspace-runtime.ts realizeExecutionWorkspace: missing type -> "project_primary".
  // agent_default is a metadata-only mode that never creates a worktree, so it keeps "adapter_managed".
  return mode === "agent_default" ? "adapter_managed" : "project_primary";
}

export function resolvePinnedIssueWorkspaceStrategyType(input: {
  mode: ParsedExecutionWorkspaceMode;
  issueSettings: IssueExecutionWorkspaceSettings | null;
}): WorkspaceStrategyType {
  const strategyType = input.issueSettings?.workspaceStrategy?.type;
  if (
    strategyType === "project_primary" ||
    strategyType === "git_worktree" ||
    strategyType === "adapter_managed" ||
    strategyType === "cloud_sandbox"
  ) {
    return strategyType;
  }
  // When no explicit strategy type is set, mirror the runtime default (project_primary for most
  // modes; adapter_managed for agent_default). Mode alone never implies git_worktree.
  return input.mode === "agent_default" ? "adapter_managed" : "project_primary";
}

export function hasReusableExecutionWorkspaceBinding(issue: UnrunnableWorktreeIssueRef): boolean {
  return Boolean(issue.executionWorkspaceId && issue.executionWorkspacePreference === "reuse_existing");
}

/**
 * Does a recorded execution-workspace branch name a `sup-<n>` id that is not
 * the issue's own?
 *
 * This is the server-side mirror of the one-branch-one-issue gate that
 * scripts/deliver.sh applies at delivery time: extract every whole
 * `sup-<n>` token the branch names (case-insensitive; `SUP-15104` does not
 * count as naming `SUP-1510`), and the branch is foreign unless the
 * delivering issue's number is among them. A branch that names no `sup-<n>`
 * token at all (feature/foo, release branches) is outside the gate's scope
 * and passes, exactly as it does in deliver.sh.
 */
export function executionWorkspaceBranchNamesDifferentIssue(input: {
  issueIdentifier?: string | null;
  workspaceBranchName?: string | null;
}): boolean {
  const branchName = input.workspaceBranchName?.trim();
  if (!branchName) return false;
  const issueIdentifier = input.issueIdentifier?.trim();
  if (!issueIdentifier) return false;
  const separator = issueIdentifier.lastIndexOf("-");
  if (separator < 0) return false;
  const issueNumber = issueIdentifier.slice(separator + 1);
  if (!/^[0-9]+$/.test(issueNumber)) return false;
  const branchIssueNumbers: string[] = [];
  for (const match of branchName.matchAll(/sup-[0-9]+/gi)) {
    const digits = match[0].match(/[0-9]+/);
    if (digits) branchIssueNumbers.push(digits[0]);
  }
  if (branchIssueNumbers.length === 0) return false;
  return !branchIssueNumbers.includes(issueNumber);
}

/**
 * Does a branch carry at least one deliverable `sup-<n>` token?
 *
 * Used only at issue-create time, where the new issue's own identifier is not
 * yet assigned but its number is, by construction, strictly greater than every
 * existing issue's number. A source workspace's branch was rendered by an
 * already-existing issue, so every `sup-<n>` token it carries names a card that
 * already exists — and therefore names an id different from the new issue's.
 * For that create path this is exactly equivalent to
 * `executionWorkspaceBranchNamesDifferentIssue`, without needing the new
 * issue's identifier, and it is the branch scripts/deliver.sh's
 * one-branch-one-issue gate would refuse for the new issue. The create site in
 * issues.ts applies the SUP-15231 `shared_workspace` plan-carrier exemption
 * (`inheritedExecutionWorkspaceBranchExempt`) before declining on this
 * predicate, so an ancestor-sourced shared carrier still inherits.
 */
export function executionWorkspaceBranchNamesAnyIssueIdentifier(
  workspaceBranchName?: string | null,
): boolean {
  const branchName = workspaceBranchName?.trim();
  if (!branchName) return false;
  return /sup-[0-9]+/i.test(branchName);
}

/**
 * ADR-083 D11: does the branch BEGIN with the given issue's `sup-<n>` token?
 *
 * `deliver-carrier.sh:carrier_mode_detect` recognises a carrier branch by
 * exactly this anchor (case-insensitive), so the platform's inheritance gate
 * mirrors it: `SUP-15486-carrier-x` is anchored at SUP-15486, while
 * `feature/SUP-15486-x` (not at the start) and `SUP-1549-x` (a different
 * number) are not. Both sides are validated as whole `sup-<n>` card ids — not
 * trailing numbers — so a source whose identifier carries a foreign prefix such
 * as `ABC-15486` is not anchored at the `SUP-15486-*` branch. A missing branch
 * or a non-`sup-<n>` identifier is not anchored.
 */
function branchAnchoredAtIssueIdentifier(input: {
  workspaceBranchName?: string | null;
  issueIdentifier?: string | null;
}): boolean {
  const branchName = input.workspaceBranchName?.trim();
  if (!branchName) return false;
  const issueIdentifier = input.issueIdentifier?.trim();
  if (!issueIdentifier) return false;
  // Validate the whole identifier as a `sup-<n>` card id (case-insensitive) and
  // capture its number; a foreign prefix such as `ABC-15486` must not match a
  // `SUP-15486-*` branch on the shared number alone.
  const identifierNumber = issueIdentifier.match(/^sup-([0-9]+)$/i)?.[1];
  if (!identifierNumber) return false;
  return branchName.match(/^sup-([0-9]+)/i)?.[1] === identifierNumber;
}

/**
 * SUP-15231, widened by SUP-15837: is a parent-sourced workspace binding EXEMPT
 * from the SUP-15205 branch-identity inheritance decline?
 *
 * Two legitimate carrier shapes exist, and the platform must agree with the
 * carrier contract `deliver.sh` already enforces for exactly these:
 *
 *   1. The `shared_workspace` plan carrier. TSP's project policy defaults every
 *      card to `shared_workspace`, and the plan parent sources the carrier row
 *      that its children deliver onto. `merge-arming.ts` keys `branchIsOwn` on
 *      `workspaceRow.sourceIssueId === issueId`, so the parent — and only the
 *      parent — can lawfully mint `paperclip/approved` on the carrier PR; the
 *      children close nested and the parent lands the branch once through its
 *      own ladder. Declining that binding pushes every open child onto a fresh
 *      `baseRef: origin/main` workspace that lacks the carrier content,
 *      deadlocking the parent's ladder. (The 7 commits on #3443 and 3 on #3446
 *      were all pushed by children through deliver.sh — the carrier branch is
 *      real, shared content, not a strand.)
 *
 *   2. The SUP-15837 `isolated_workspace` redo carrier. In a project whose
 *      `defaultMode` is `isolated_workspace` (this project), an ADR-083 redo
 *      child must deliver on its parent's branch, but an ancestor-sourced
 *      `isolated_workspace` row names a foreign `SUP-nnnn`, so the
 *      branch-identity gate declined every child and carrier-child delivery was
 *      structurally unreachable (SUP-15794/SUP-15832). This shape is admitted
 *      ONLY when it matches `deliver-carrier.sh:carrier_mode_detect` precisely.
 *
 * The exemption fires iff the source `sourceIssueId` is present and a strict
 * ancestor of the bound issue (the caller walks the parent chain and supplies
 * the verdict), AND either:
 *   - the source row's mode is `shared_workspace`; or
 *   - the source row's mode is `isolated_workspace`, the row's `branchName` is
 *     anchored at the source issue's identifier (D11), and the source issue's
 *     depth is <= 2 (D6).
 *
 * Everything else declines. An `operator_branch` row, a sibling-sourced row, an
 * ancestor-sourced row whose branch is not anchored at that ancestor, and an
 * ancestor deeper than 2 are all NOT exempt. On the isolated arm a missing
 * depth, source identifier, or branch fails closed (not exempt), so an existing
 * caller that has not been taught the new inputs keeps the pre-widening verdict.
 * Self-sourced and sourceless bindings never reach here: they restore as before
 * and are outside the gate's scope.
 */
export function inheritedExecutionWorkspaceBranchExempt(input: {
  workspaceMode?: string | null;
  workspaceSourceIssueId?: string | null;
  sourceIssueIsAncestorOfBoundIssue?: boolean;
  workspaceBranchName?: string | null;
  workspaceSourceIssueIdentifier?: string | null;
  sourceIssueDepth?: number | null;
}): boolean {
  const sourceIssueId = input.workspaceSourceIssueId?.trim();
  if (!sourceIssueId) return false;
  if (input.sourceIssueIsAncestorOfBoundIssue !== true) return false;
  // The shared_workspace plan carrier predates ADR-083 and is unchanged.
  if (input.workspaceMode === "shared_workspace") return true;
  if (input.workspaceMode !== "isolated_workspace") return false;
  const sourceIssueDepth = input.sourceIssueDepth;
  if (typeof sourceIssueDepth !== "number" || !Number.isFinite(sourceIssueDepth)) return false;
  if (sourceIssueDepth > 2) return false;
  return branchAnchoredAtIssueIdentifier({
    workspaceBranchName: input.workspaceBranchName,
    issueIdentifier: input.workspaceSourceIssueIdentifier,
  });
}

/** Release and integration branch families no card may deliver on, whatever the project configures. */
const PROTECTED_BRANCH_PREFIXES = ["release/", "releases/", "hotfix/", "fold/", "fold-sync/"];

/** A branch or ref name in comparable form: trimmed, lowercased, without `refs/heads/` or trailing slashes. */
function comparableBranchName(name: string): string {
  const lowered = name.trim().toLowerCase();
  const local = lowered.startsWith("refs/heads/") ? lowered.slice("refs/heads/".length) : lowered;
  return local.replace(/\/+$/, "");
}

/**
 * The branch names a stored default ref can denote. The control plane stores refs in several
 * forms (`main`, `origin/main`, `upstream/main`, `refs/heads/main`, `refs/remotes/origin/main`).
 * A `refs/heads/<x>` ref names exactly the local branch `x`; a `refs/remotes/<remote>/<x>` ref
 * names `x`; a bare ref names itself or, when its first segment is a remote, the rest.
 */
function branchNamesOfRef(ref: string): string[] {
  const lowered = ref.trim().toLowerCase().replace(/\/+$/, "");
  if (lowered.startsWith("refs/heads/")) return [lowered.slice("refs/heads/".length)];
  const remoteTracking = /^refs\/remotes\/[^/]+\/(.+)$/.exec(lowered);
  if (remoteTracking) return [remoteTracking[1]!];
  // Without the first path segment (a remote name); a ref with no slash yields itself again.
  return [lowered, lowered.slice(lowered.indexOf("/") + 1)];
}

/**
 * SUP-24409: a branch no card may claim as its own delivery branch, because it lands
 * integration or release work. One predicate guards every place such a branch could reach a
 * card's execution-workspace row: exact-branch and templated realization, and the board PATCH
 * of a row's branch.
 *
 * True, independent of any configuration, for `main`, `master`, `release/*`, `releases/*`,
 * `hotfix/*`, `fold/*` and `fold-sync/*`, and for any branch on a `project_primary` row (the
 * project's own checkout is never a card's delivery row). Also true for any of `defaultRefs`, the
 * repo default/base refs the caller knows (project workspace default and repo refs, a row's or
 * strategy's base ref, the remote's default branch), in whatever form they are stored.
 * Case-insensitive, and blind to a `refs/heads/` prefix, surrounding whitespace and trailing slashes.
 */
export function isProtectedDeliveryBranch(input: {
  branch: string;
  defaultRefs?: ReadonlyArray<string | null | undefined>;
  workspaceMode?: string | null;
}): boolean {
  if (input.workspaceMode === "project_primary") return true;
  const candidate = comparableBranchName(input.branch);
  if (candidate === "main" || candidate === "master") return true;
  if (PROTECTED_BRANCH_PREFIXES.some((prefix) => candidate.startsWith(prefix))) return true;
  return (input.defaultRefs ?? []).some((ref) => !!ref && branchNamesOfRef(ref).includes(candidate));
}

/**
 * SUP-15205 (narrowed by SUP-15231): should a `reuse_existing` binding be
 * declined because it would restore this issue onto another issue's delivery
 * branch?
 *
 * Default inheritance copies the parent's workspace binding onto a child, and
 * the restore arm then reads the parent's recorded branch verbatim, so the
 * child's work lands on a branch that names a different SUP id. For an
 * `isolated_workspace` / `operator_branch` row that is a defect: the child
 * would sit on a branch the parent merges and deletes, and no approval can
 * lawfully stamp it for the child. The child must realize its own workspace
 * instead.
 *
 * The sanctioned exceptions are the carriers `inheritedExecutionWorkspaceBranchExempt`
 * recognises: a `shared_workspace` plan carrier sourced by an ANCESTOR, and
 * (SUP-15837) an `isolated_workspace` redo carrier sourced by an ancestor whose
 * branch is anchored at that ancestor at depth <= 2. Both restore as before.
 *
 * This is the provisioning-side backstop; the authoritative decline happens at
 * the inheritance site (issues.ts) which knows the binding is implicit. The
 * branch discriminator is the shared source of truth: a branch that does not
 * name a foreign per-card sup id — `feature/foo`, a release branch — is out of
 * the gate's scope and restores as before, so legitimate shared-branch reuse is
 * unaffected. A binding to a sourceless or self-sourced workspace is an
 * operator opt-in or a resumption of the issue's own workspace and is left
 * alone: restoring it is the counterpart of deliver.sh's explicit out-of-scope
 * override.
 */
export function inheritedExecutionWorkspaceBranchDeclined(input: {
  issueId: string | null;
  issueIdentifier?: string | null;
  workspaceSourceIssueId?: string | null;
  workspaceBranchName?: string | null;
  workspaceMode?: string | null;
  sourceIssueIsAncestorOfBoundIssue?: boolean;
  workspaceSourceIssueIdentifier?: string | null;
  sourceIssueDepth?: number | null;
}): boolean {
  if (
    inheritedExecutionWorkspaceBranchExempt({
      workspaceMode: input.workspaceMode,
      workspaceSourceIssueId: input.workspaceSourceIssueId,
      sourceIssueIsAncestorOfBoundIssue: input.sourceIssueIsAncestorOfBoundIssue,
      workspaceBranchName: input.workspaceBranchName,
      workspaceSourceIssueIdentifier: input.workspaceSourceIssueIdentifier,
      sourceIssueDepth: input.sourceIssueDepth,
    })
  ) {
    return false;
  }
  const sourceIssueId = input.workspaceSourceIssueId?.trim();
  if (!sourceIssueId || sourceIssueId === input.issueId) return false;
  return executionWorkspaceBranchNamesDifferentIssue({
    issueIdentifier: input.issueIdentifier,
    workspaceBranchName: input.workspaceBranchName,
  });
}

/**
 * Does THIS write supply an issue-level execution-workspace override?
 *
 * The question is about the fields THIS write carries — NOT about the issue's
 * persisted state. `provisionIssueExecutionWorkspace` writes
 * `executionWorkspaceId` back onto every issue it provisions, and
 * `executionWorkspacePreference: "reuse_existing"` for isolated/operator_branch
 * modes, so after one run every issue carries a binding that is
 * indistinguishable from an operator override if you only look at the row. A
 * predicate reading persisted state rejects the SECOND run of every issue in an
 * `allowIssueOverride: false` project, even though the project's own
 * `defaultMode` produced the binding.
 *
 * Only the write boundary can tell the two apart: there, an operator supplying
 * the field is observable, and provisioning's system write-back opts out via
 * `systemWorkspaceBinding`.
 *
 * `null` counts as NOT supplying an override, for two reasons. Clearing an
 * override is not itself an override, so refusing it would trap an issue in the
 * very state the project forbids. And several callers normalize with `?? null`
 * (routines `dispatchRoutineRun`, pipeline stage-entry automations), so the key
 * is present-but-null on every routine-created issue even when nothing was
 * configured — keying on presence alone would reject all of them.
 */
export function suppliesIssueExecutionWorkspaceOverride(input: {
  executionWorkspacePreference?: string | null;
  executionWorkspaceId?: string | null;
}): boolean {
  if (input.executionWorkspaceId) return true;
  const preference = input.executionWorkspacePreference;
  // "inherit" explicitly defers to the project policy — the opposite of an override.
  return Boolean(preference && preference !== "inherit");
}

/**
 * SUP-16886: the single source of truth for the forbidden issue-workspace pair —
 * `executionWorkspacePreference: "agent_default"` combined with a non-null
 * `projectWorkspaceId`. `agent_default` resolves to the agent home directory and
 * can never coexist with a project workspace binding; the create boundary
 * (SUP-16608) normalizes the pair away at write time with `agent_default` winning,
 * and the issues PATCH boundary and the provisioning write-back (this invariant's
 * other two writers) must apply the same rule instead of minting or refusing the
 * pair.
 */
export function isAgentDefaultProjectWorkspacePair(input: {
  executionWorkspacePreference?: string | null;
  projectWorkspaceId?: string | null;
}): boolean {
  if (input.executionWorkspacePreference !== "agent_default") return false;
  return typeof input.projectWorkspaceId === "string" && input.projectWorkspaceId.trim().length > 0;
}

/**
 * SUP-16886 (AC5): a pure *predicate* over the stored pair — it reads
 * `issue.projectWorkspaceId` to decide whether a worktree combo is unrunnable and
 * never writes the pair back. Because it is a reader, it does NOT need the
 * write-boundary self-heal that the two writers (the provisioning write-back in
 * `execution-workspace-provisioning.ts` and the issues PATCH guard in
 * `routes/issues.ts`) apply via `isAgentDefaultProjectWorkspacePair`; there is
 * nothing here to mint, refuse, or heal.
 */
export function isUnrunnableWorktreeCombo(input: {
  issue: UnrunnableWorktreeIssueRef;
  resolvedMode: ParsedExecutionWorkspaceMode;
  resolvedStrategy: string | null | undefined;
  reusableExecutionWorkspaceAvailable?: boolean | null;
  hasResolvablePriorSessionWorkspace?: boolean | null;
  /** The wake continues a cut-off run in a new isolated workspace that the run
   * prepares itself (`create_new`); it never needs the task's old binding. */
  freshIsolatedContinuation?: boolean | null;
}): boolean {
  if (input.freshIsolatedContinuation === true) return false;
  if (input.resolvedMode !== "isolated_workspace" && input.resolvedMode !== "operator_branch") return false;
  if (input.resolvedStrategy !== "git_worktree") return false;
  if (input.issue.projectId || input.issue.projectWorkspaceId) return false;
  const hasReusableWorkspace =
    input.reusableExecutionWorkspaceAvailable ?? hasReusableExecutionWorkspaceBinding(input.issue);
  if (hasReusableWorkspace) return false;
  return input.hasResolvablePriorSessionWorkspace !== true;
}

export function canAgentSatisfyIssueWorkspaceSettings(input: {
  issue: UnrunnableWorktreeIssueRef;
  executionWorkspaceSettings: unknown;
  projectPolicy: ProjectExecutionWorkspacePolicy | null;
  reusableExecutionWorkspaceAvailable?: boolean | null;
  hasResolvablePriorSessionWorkspace?: boolean | null;
  agentConfig?: Record<string, unknown> | null;
}): boolean {
  const settings = parseIssueExecutionWorkspaceSettings(input.executionWorkspaceSettings);
  const mode = settings?.mode;
  if (mode !== "isolated_workspace" && mode !== "operator_branch") return true;

  const resolvedMode = mode as ParsedExecutionWorkspaceMode;
  // Resolve the candidate's effective strategy exactly the way dispatch does: the agent's
  // adapterConfig is the LOWEST-precedence input, below the issue settings and the project
  // policy. Comparing the candidate's raw adapterConfig against the issue strategy instead
  // would reject every agent whose config does not restate the strategy — including the
  // common `adapterConfig: {}` agent, which dispatch resolves to the issue/project strategy
  // and runs without complaint.
  const candidateWorkspaceConfig = buildExecutionWorkspaceAdapterConfig({
    agentConfig: input.agentConfig ?? {},
    projectPolicy: input.projectPolicy,
    issueSettings: settings,
    mode: resolvedMode,
    legacyUseProjectWorkspace: null,
  });
  // SUP-13100 (reverted, ruling in SUP-13100 round-4): a previous revision preferred the
  // strategyType persisted on the bound `execution_workspaces` row over this derivation.
  // That override was provably dead code. It only engaged when
  // `hasReusableExecutionWorkspaceBinding(issue)` was true, and for exactly those inputs
  // `isUnrunnableWorktreeCombo` already short-circuits to "capable" on its reusable-workspace
  // check — the ladder (recovery/service.ts) passes no `reusableExecutionWorkspaceAvailable`,
  // so that check falls back to the same binding predicate. Measured: 540 ladder-reachable
  // input combinations × 4 bound strategyType values produced zero divergence in the return
  // value. Do not reintroduce it without first making the call site pass an explicit
  // `reusableExecutionWorkspaceAvailable`.
  const resolvedStrategy = resolveEffectiveWorkspaceStrategyType(resolvedMode, candidateWorkspaceConfig);

  return !isUnrunnableWorktreeCombo({
    issue: input.issue,
    resolvedMode,
    resolvedStrategy,
    reusableExecutionWorkspaceAvailable: input.reusableExecutionWorkspaceAvailable,
    hasResolvablePriorSessionWorkspace: input.hasResolvablePriorSessionWorkspace,
  });
}

export function parseProjectExecutionWorkspacePolicy(raw: unknown): ProjectExecutionWorkspacePolicy | null {
  const parsed = parseObject(raw);
  if (Object.keys(parsed).length === 0) return null;
  const enabled = typeof parsed.enabled === "boolean" ? parsed.enabled : false;
  const workspaceStrategy = parseExecutionWorkspaceStrategy(parsed.workspaceStrategy);
  const defaultMode = asString(parsed.defaultMode, "");
  const allowIssueOverride =
    typeof parsed.allowIssueOverride === "boolean" ? parsed.allowIssueOverride : undefined;
  const sharedWorkspaceConcurrency = parseSharedWorkspaceConcurrency(parsed.sharedWorkspaceConcurrency);
  const normalizedDefaultMode = (() => {
    if (
      defaultMode === "shared_workspace" ||
      defaultMode === "isolated_workspace" ||
      defaultMode === "operator_branch" ||
      defaultMode === "adapter_default"
    ) {
      return defaultMode as ProjectExecutionWorkspaceDefaultMode;
    }
    if (defaultMode === "project_primary") return "shared_workspace";
    if (defaultMode === "isolated") return "isolated_workspace";
    return undefined;
  })();
  return {
    enabled,
    ...(typeof parsed.storageProviderPluginId === "string" || parsed.storageProviderPluginId === null ? { storageProviderPluginId: parsed.storageProviderPluginId } : {}),
    ...(sharedWorkspaceConcurrency ? { sharedWorkspaceConcurrency } : {}),
    ...(normalizedDefaultMode ? { defaultMode: normalizedDefaultMode } : {}),
    ...(allowIssueOverride !== undefined ? { allowIssueOverride } : {}),
    ...(workspaceStrategy ? { workspaceStrategy } : {}),
    ...(parsed.workspaceRuntime && typeof parsed.workspaceRuntime === "object" && !Array.isArray(parsed.workspaceRuntime)
      ? { workspaceRuntime: { ...(parsed.workspaceRuntime as Record<string, unknown>) } }
      : {}),
    ...(parsed.branchPolicy && typeof parsed.branchPolicy === "object" && !Array.isArray(parsed.branchPolicy)
      ? { branchPolicy: { ...(parsed.branchPolicy as Record<string, unknown>) } }
      : {}),
    ...(parsed.pullRequestPolicy && typeof parsed.pullRequestPolicy === "object" && !Array.isArray(parsed.pullRequestPolicy)
      ? { pullRequestPolicy: { ...(parsed.pullRequestPolicy as Record<string, unknown>) } }
      : {}),
    ...(parsed.runtimePolicy && typeof parsed.runtimePolicy === "object" && !Array.isArray(parsed.runtimePolicy)
      ? { runtimePolicy: { ...(parsed.runtimePolicy as Record<string, unknown>) } }
      : {}),
    ...(parsed.cleanupPolicy && typeof parsed.cleanupPolicy === "object" && !Array.isArray(parsed.cleanupPolicy)
      ? { cleanupPolicy: { ...(parsed.cleanupPolicy as Record<string, unknown>) } }
      : {}),
    ...(parsed.authorizationPolicy && typeof parsed.authorizationPolicy === "object" && !Array.isArray(parsed.authorizationPolicy)
      ? { authorizationPolicy: { ...(parsed.authorizationPolicy as Record<string, unknown>) } }
      : {}),
  };
}

export function gateProjectExecutionWorkspacePolicy(
  projectPolicy: ProjectExecutionWorkspacePolicy | null,
  isolatedWorkspacesEnabled: boolean,
): ProjectExecutionWorkspacePolicy | null {
  if (!isolatedWorkspacesEnabled) return null;
  return projectPolicy;
}

/**
 * Operator default: a project with a configured workspace and no policy of its
 * own runs its tasks in an isolated per-task worktree.
 *
 * This substitutes a policy rather than moving the terminal fallback in
 * `resolveExecutionWorkspaceMode`, and the distinction is load-bearing:
 *
 * - A task with no project must keep its existing behavior. Isolation needs a
 *   repository to cut a worktree from, and `isUnrunnableWorktreeCombo` blocks
 *   an isolated + `git_worktree` task that has neither `projectId` nor
 *   `projectWorkspaceId`. Moving the terminal fallback would resolve isolated
 *   for project-less tasks (agent chat, for example) and strand them before
 *   dispatch. A project without a configured workspace also uses a plain
 *   managed directory, not a Git checkout. `hasProjectWorkspace` keeps both
 *   cases on their existing path; configured checkouts are still validated
 *   before a worktree is created.
 * - `buildExecutionWorkspaceAdapterConfig` only supplies the default
 *   `git_worktree` strategy when some layer actually asserts workspace
 *   control. A moved fallback would leave `hasWorkspaceControl` false and
 *   produce isolated mode carrying a `project_primary` strategy — a
 *   combination no caller expects. Substituting a real policy makes
 *   `projectHasPolicy` true, so mode and strategy stay coherent.
 *
 * A stored project policy always wins, including one that is explicitly
 * disabled: `parseProjectExecutionWorkspacePolicy` returns `enabled: false`
 * for a blob that never opted in, and that is a tenant decision to stay on the
 * shared checkout, not an absent one to fill in.
 */
export function applyDefaultIsolatedExecutionWorkspacePolicy(input: {
  projectPolicy: ProjectExecutionWorkspacePolicy | null;
  defaultIsolatedWorkspacesEnabled: boolean;
  hasProjectWorkspace: boolean;
}): ProjectExecutionWorkspacePolicy | null {
  if (!input.defaultIsolatedWorkspacesEnabled) return input.projectPolicy;
  if (!input.hasProjectWorkspace) return input.projectPolicy;
  if (input.projectPolicy) return input.projectPolicy;
  return { enabled: true, defaultMode: "isolated_workspace" };
}

type ParseIssueExecutionWorkspaceSettingsOptions = {
  includeEnvironmentId?: boolean;
};

export function parseIssueExecutionWorkspaceSettings(
  raw: unknown,
  options: ParseIssueExecutionWorkspaceSettingsOptions = {},
): IssueExecutionWorkspaceSettings | null {
  const parsed = parseObject(raw);
  if (Object.keys(parsed).length === 0) return null;
  const workspaceStrategy = parseExecutionWorkspaceStrategy(parsed.workspaceStrategy);
  const sharedWorkspaceConcurrency = parseSharedWorkspaceConcurrency(parsed.sharedWorkspaceConcurrency);
  const mode = asString(parsed.mode, "");
  const normalizedMode = (() => {
    if (
      mode === "inherit" ||
      mode === "shared_workspace" ||
      mode === "isolated_workspace" ||
      mode === "operator_branch" ||
      mode === "reuse_existing" ||
      mode === "agent_default"
    ) {
      return mode;
    }
    if (mode === "project_primary") return "shared_workspace";
    if (mode === "isolated") return "isolated_workspace";
    return "";
  })();
  const networkEgress = parseObject(parsed.networkEgress);
  const allowFqdns = Array.isArray(networkEgress.allowFqdns)
    ? networkEgress.allowFqdns
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map((value) => value.trim().toLowerCase())
    : [];
  const allowCidrs = Array.isArray(networkEgress.allowCidrs)
    ? networkEgress.allowCidrs
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map((value) => value.trim())
    : [];
  return {
    ...(normalizedMode
      ? { mode: normalizedMode as IssueExecutionWorkspaceSettings["mode"] }
      : {}),
    ...(sharedWorkspaceConcurrency ? { sharedWorkspaceConcurrency } : {}),
    ...(options.includeEnvironmentId && (typeof parsed.environmentId === "string" || parsed.environmentId === null)
      ? { environmentId: parsed.environmentId }
      : {}),
    ...(workspaceStrategy ? { workspaceStrategy } : {}),
    ...(parsed.workspaceRuntime && typeof parsed.workspaceRuntime === "object" && !Array.isArray(parsed.workspaceRuntime)
      ? { workspaceRuntime: { ...(parsed.workspaceRuntime as Record<string, unknown>) } }
      : {}),
    ...(allowFqdns.length > 0 || allowCidrs.length > 0
      ? { networkEgress: { allowFqdns, allowCidrs } }
      : {}),
  };
}

export function selectEnvironmentExecutionWorkspaceSettings(
  parsedSettings: IssueExecutionWorkspaceSettings | null,
  isolatedWorkspacesEnabled: boolean,
): IssueExecutionWorkspaceSettings | null {
  if (!parsedSettings) return null;
  if (isolatedWorkspacesEnabled) return parsedSettings;
  return parsedSettings.networkEgress
    ? { networkEgress: parsedSettings.networkEgress }
    : null;
}

export type ExecutionWorkspaceEnvironmentSource =
  | "issue"
  | "run"
  | "agent"
  | "instance"
  | "default"
  | "managed";

export type ExecutionWorkspaceEnvironmentResolution = {
  environmentId: string;
  source: ExecutionWorkspaceEnvironmentSource;
};

export class ManagedSandboxUnavailableError extends Error {
  constructor() {
    super(
      "This instance runs agents only in its platform-managed sandbox environment " +
        "(managed sandbox only), but no active managed sandbox environment exists — " +
        "its provider plugin may be unavailable. Refusing to fall back to local execution.",
    );
    this.name = "ManagedSandboxUnavailableError";
  }
}

export function lowTrustIssueEnvironmentIdForResolution(
  trustKind: string,
  issueExecutionWorkspaceSettings: unknown,
): string | null {
  return trustKind === "low_trust_review"
    ? (parseIssueExecutionWorkspaceSettings(issueExecutionWorkspaceSettings, {
        includeEnvironmentId: true,
      })?.environmentId ?? null)
    : null;
}

export function resolveExecutionWorkspaceEnvironmentId(input: {
  /** Explicit operator-selected sandbox for a task with a low-trust boundary. */
  lowTrustIssueEnvironmentId?: string | null;
  agentDefaultEnvironmentId: string | null;
  instanceDefaultEnvironmentId: string | null;
  localDefaultEnvironmentId: string;
  /**
   * Managed-sandbox-only policy (`enableManagedSandboxOnly`): any selection
   * that lands on the local environment is redirected to the managed
   * sandbox environment instead, and with no managed environment available
   * the resolution fails closed — never local. Non-local selections (ssh,
   * user-created sandboxes) are untouched: the policy hides local, it does
   * not forbid other environments.
   */
  managedSandboxOnly?: boolean;
  managedSandboxEnvironmentId?: string | null;
}): ExecutionWorkspaceEnvironmentResolution {
  const resolved = ((): ExecutionWorkspaceEnvironmentResolution => {
    if (input.lowTrustIssueEnvironmentId) {
      return {environmentId: input.lowTrustIssueEnvironmentId, source: "issue"};
    }
    if (input.agentDefaultEnvironmentId) {
      return {
        environmentId: input.agentDefaultEnvironmentId,
        source: "agent",
      };
    }
    if (input.instanceDefaultEnvironmentId) {
      return {
        environmentId: input.instanceDefaultEnvironmentId,
        source: "instance",
      };
    }
    return {
      environmentId: input.localDefaultEnvironmentId,
      source: "default",
    };
  })();
  if (input.managedSandboxOnly !== true || resolved.environmentId !== input.localDefaultEnvironmentId) {
    return resolved;
  }
  if (!input.managedSandboxEnvironmentId) {
    throw new ManagedSandboxUnavailableError();
  }
  return { environmentId: input.managedSandboxEnvironmentId, source: "managed" };
}

export function defaultIssueExecutionWorkspaceSettingsForProject(
  projectPolicy: ProjectExecutionWorkspacePolicy | null,
): IssueExecutionWorkspaceSettings | null {
  if (!projectPolicy?.enabled || projectPolicy.defaultMode === undefined) return null;
  return {
    mode:
      projectPolicy.defaultMode === "isolated_workspace"
        ? "isolated_workspace"
        : projectPolicy.defaultMode === "operator_branch"
          ? "operator_branch"
          : projectPolicy.defaultMode === "adapter_default"
            ? "agent_default"
            : "shared_workspace",
  };
}

/**
 * SUP-26008: a record_only card enters its first review stage only from its
 * own isolated git worktree (`readBinding` in review-entry-precondition.ts
 * refuses a shared_workspace row, whose clean proof could be stale at commit).
 * Once a run is live the assignee cannot switch the workspace, so the choice
 * is made at create time: a record_only card that names no workspace of its
 * own gets an isolated `git_worktree` instead of the project default.
 *
 * Returns null, keeping the project default, unless all of these hold:
 * - the project policy is enabled (and so is the isolated-workspaces
 *   experiment, which gates the policy before it reaches here);
 * - the policy lets an issue override its default;
 * - the default is not already isolated;
 * - the policy names no strategy, or names `git_worktree`;
 * - the project workspace is a Git repository (`git_repo`, or a `local_path`
 *   that records its repository URL). A plain local path, a non-Git path, or
 *   a remote-managed workspace cannot supply a worktree.
 */
export function defaultRecordOnlyIssueExecutionWorkspaceSettings(input: {
  deliveryRequirement: string | null | undefined;
  projectPolicy: ProjectExecutionWorkspacePolicy | null;
  projectWorkspace: { sourceType: string; repoUrl: string | null } | null;
}): IssueExecutionWorkspaceSettings | null {
  const { projectPolicy: policy, projectWorkspace: workspace } = input;
  if (input.deliveryRequirement !== "record_only") return null;
  if (!policy?.enabled || policy.allowIssueOverride === false) return null;
  if (policy.defaultMode === "isolated_workspace") return null;
  if (policy.workspaceStrategy && policy.workspaceStrategy.type !== "git_worktree") return null;
  const gitBacked = workspace?.sourceType === "git_repo" ||
    (workspace?.sourceType === "local_path" && Boolean(workspace.repoUrl?.trim()));
  if (!gitBacked) return null;
  return { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } };
}

export function issueExecutionWorkspaceModeForPersistedWorkspace(
  mode: string | null | undefined,
): IssueExecutionWorkspaceSettings["mode"] {
  if (mode === null || mode === undefined) {
    return "agent_default";
  }
  if (mode === "isolated_workspace" || mode === "operator_branch" || mode === "shared_workspace") {
    return mode;
  }
  if (mode === "adapter_managed" || mode === "cloud_sandbox") {
    return "agent_default";
  }
  return "shared_workspace";
}

export function resolveExecutionWorkspaceMode(input: {
  projectPolicy: ProjectExecutionWorkspacePolicy | null;
  issueSettings: IssueExecutionWorkspaceSettings | null;
  legacyUseProjectWorkspace: boolean | null;
}): ParsedExecutionWorkspaceMode {
  const effectiveIssueSettings = input.projectPolicy?.allowIssueOverride === false ? null : input.issueSettings;
  const issueMode = effectiveIssueSettings?.mode;
  if (issueMode && issueMode !== "inherit" && issueMode !== "reuse_existing") {
    return issueMode;
  }
  if (input.projectPolicy?.enabled) {
    if (input.projectPolicy.defaultMode === "isolated_workspace") return "isolated_workspace";
    if (input.projectPolicy.defaultMode === "operator_branch") return "operator_branch";
    if (input.projectPolicy.defaultMode === "adapter_default") return "agent_default";
    return "shared_workspace";
  }
  if (input.legacyUseProjectWorkspace === false) {
    return "agent_default";
  }
  return "shared_workspace";
}

interface ParsedIssueAssigneeAdapterOverrides {
  adapterConfig: Record<string, unknown> | null;
  useProjectWorkspace: boolean | null;
}

export function parseIssueAssigneeAdapterOverrides(
  raw: unknown,
): ParsedIssueAssigneeAdapterOverrides | null {
  const parsed = parseObject(raw);
  const parsedAdapterConfig = Object.fromEntries(
    Object.entries(parseObject(parsed.adapterConfig)).filter(([key]) => key !== "homeMode"),
  );
  const adapterConfig =
    Object.keys(parsedAdapterConfig).length > 0 ? parsedAdapterConfig : null;
  const useProjectWorkspace =
    typeof parsed.useProjectWorkspace === "boolean"
      ? parsed.useProjectWorkspace
      : null;
  if (!adapterConfig && useProjectWorkspace === null) return null;
  return {
    adapterConfig,
    useProjectWorkspace,
  };
}

function parseSharedWorkspaceConcurrency(raw: unknown): SharedWorkspaceConcurrency | undefined {
  return raw === "auto" || raw === "serialize" || raw === "allow" ? raw : undefined;
}

export function resolveSharedWorkspaceConcurrency(input: {
  projectPolicy: ProjectExecutionWorkspacePolicy | null;
  issueSettings: IssueExecutionWorkspaceSettings | null;
}): SharedWorkspaceConcurrency {
  const effectiveIssueSettings = input.projectPolicy?.allowIssueOverride === false ? null : input.issueSettings;
  return effectiveIssueSettings?.sharedWorkspaceConcurrency
    ?? (input.projectPolicy?.enabled ? input.projectPolicy.sharedWorkspaceConcurrency : undefined)
    ?? "auto";
}

export function buildExecutionWorkspaceAdapterConfig(input: {
  agentConfig: Record<string, unknown>;
  adapterConfigOverrides?: Record<string, unknown> | null;
  projectPolicy: ProjectExecutionWorkspacePolicy | null;
  issueSettings: IssueExecutionWorkspaceSettings | null;
  mode: ParsedExecutionWorkspaceMode;
  legacyUseProjectWorkspace: boolean | null;
}): Record<string, unknown> {
  const nextConfig = { ...input.agentConfig };
  const effectiveIssueSettings = input.projectPolicy?.allowIssueOverride === false ? null : input.issueSettings;
  const projectHasPolicy = Boolean(input.projectPolicy?.enabled);
  const issueHasWorkspaceOverrides = Boolean(
    effectiveIssueSettings?.mode ||
    effectiveIssueSettings?.workspaceStrategy ||
    effectiveIssueSettings?.workspaceRuntime,
  );
  const hasWorkspaceControl = projectHasPolicy || issueHasWorkspaceOverrides || input.legacyUseProjectWorkspace === false;

  if (hasWorkspaceControl) {
    if (input.mode === "isolated_workspace" ||
        (projectHasPolicy && input.projectPolicy?.storageProviderPluginId && input.mode !== "agent_default")) {
      const projectStrategy = projectHasPolicy ? input.projectPolicy?.workspaceStrategy : undefined;
      // Fork: allowIssueOverride=false drops the issue strategy (effectiveIssueSettings).
      const issueStrategy = effectiveIssueSettings?.workspaceStrategy;
      // An issue that changes its branch still needs the project's setup hooks.
      // Do not carry those defaults into a different execution strategy.
      const strategy = issueStrategy && projectStrategy?.type === issueStrategy.type
        ? { ...projectStrategy, ...issueStrategy }
        : issueStrategy ?? projectStrategy ??
        (input.mode === "isolated_workspace" ? parseExecutionWorkspaceStrategy(nextConfig.workspaceStrategy) : undefined) ??
        ({ type: input.mode === "isolated_workspace" ? "git_worktree" : "project_primary" } satisfies ExecutionWorkspaceStrategy);
      if (issueStrategy?.existingBranch && issueStrategy.branchTemplate === undefined && strategy !== issueStrategy) {
        delete strategy.branchTemplate;
      }
      nextConfig.workspaceStrategy = strategy as unknown as Record<string, unknown>;
    } else {
      delete nextConfig.workspaceStrategy;
    }

    if (input.mode === "agent_default") {
      delete nextConfig.workspaceRuntime;
    } else if (effectiveIssueSettings?.workspaceRuntime) {
      nextConfig.workspaceRuntime = cloneRecord(effectiveIssueSettings.workspaceRuntime) ?? undefined;
    } else if (input.projectPolicy?.workspaceRuntime) {
      nextConfig.workspaceRuntime = cloneRecord(input.projectPolicy.workspaceRuntime) ?? undefined;
    }
  }

  const { env: overrideEnv, ...overrideWithoutEnv } = input.adapterConfigOverrides ?? {};
  return {
    ...nextConfig,
    ...overrideWithoutEnv,
    ...(overrideEnv === undefined
      ? {}
      : { env: { ...parseObject(nextConfig.env), ...parseObject(overrideEnv) } }),
  };
}

export function taskWorkspaceRuntimeSelectionEnabled(input: {
  legacyUiEnabled: boolean;
  hasTypedSelection: boolean;
  hasBinding: boolean;
}): boolean {
  return input.legacyUiEnabled || input.hasTypedSelection || input.hasBinding;
}

export function canApplyTaskWorkspaceSelectionAtAdmission(input: {
  admittedInput: unknown;
  restarting: boolean;
  hasLeaseOwner: boolean;
  nativeReview?: boolean;
}): boolean {
  return input.admittedInput == null && !input.restarting && !input.hasLeaseOwner && !input.nativeReview;
}

export const PENDING_TASK_WORKSPACE_RECOVERY_SETTLING_CODE = "pending_task_workspace_recovery_settling";
export const PENDING_TASK_WORKSPACE_RECOVERY_HOLD_CODE = "pending_task_workspace_recovery_hold";

export type PendingTaskWorkspaceRecoveryHoldReason =
  | "running_holder"
  | "recovery_lease"
  | "run_active"
  | "finalization_pending"
  | "environment_lease"
  | "environment_cleanup_failed"
  | "workspace_finalize_running"
  | "workspace_finalize_failed"
  | "accepted_result_unfinalized";

export class PendingTaskWorkspaceRecoveryHoldError extends HttpError {
  readonly code: string;
  readonly reason: PendingTaskWorkspaceRecoveryHoldReason;
  readonly settling: boolean;

  constructor(
    message: string,
    options: {
      reason: PendingTaskWorkspaceRecoveryHoldReason;
      settling: boolean;
    },
  ) {
    const code = options.settling
      ? PENDING_TASK_WORKSPACE_RECOVERY_SETTLING_CODE
      : PENDING_TASK_WORKSPACE_RECOVERY_HOLD_CODE;
    super(409, message, { code, reason: options.reason, settling: options.settling });
    this.name = "PendingTaskWorkspaceRecoveryHoldError";
    this.code = code;
    this.reason = options.reason;
    this.settling = options.settling;
  }
}

export function findPendingTaskWorkspaceRecoveryHoldError(
  error: unknown,
): PendingTaskWorkspaceRecoveryHoldError | null {
  const pending: unknown[] = [error];
  for (let seen = 0; pending.length > 0 && seen < 16; seen += 1) {
    const current = pending.shift();
    if (current instanceof PendingTaskWorkspaceRecoveryHoldError) return current;
    if (current instanceof AggregateError) pending.push(...current.errors);
    if (current instanceof Error && current.cause !== undefined) pending.push(current.cause);
  }
  return null;
}
