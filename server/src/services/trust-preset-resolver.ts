import {
  DEFAULT_TRUST_PRESET,
  LOW_TRUST_REVIEW_PRESET,
  type LowTrustBoundary,
  type TrustPreset,
  lowTrustBoundarySchema,
  lowTrustReviewPresetPolicySchema,
  trustAuthorizationPolicySchema,
  trustPresetSchema,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import {
  type RefusalCaller,
  type RefusalIssue,
  resolveCallerSeat,
  SELF_GATED_ATTACH_TIME_REMEDY,
  selfGatedLadderHasRun,
  selfGatedNextAction,
} from "./seat-authority-refusal.js";

type JsonRecord = Record<string, unknown>;

export const LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH = 12;

export type TrustPresetPolicySource = "agent" | "project" | "workspace_source_project" | "issue" | "run";

export type AssertIssueExecutionPolicySatisfiableInput = {
  companyId: string;
  executionPolicy: unknown;
  /**
   * The issue's own assignee AFTER the write being validated. `resolveReturnAssignee()`
   * falls back to it when the policy declares no `returnAssigneeAgentId`, so it is half
   * of the principal the runtime excludes. Omit it only where the write genuinely has no
   * assignee in hand — the guard then degrades to the declared field alone.
   */
  assigneeAgentId?: string | null;
  /**
   * Board ruling 2026-10-02 (F1): who is writing, and the issue as stored before
   * this write (`issue: null` on create). When present, a self-gated refusal
   * carries `details.callerSeat` / `details.nextAction` and, on a ladder that has
   * already run, replaces the attach-time remedy with the terminal next action.
   * Absent (plugin host, internal callers) the refusal is unchanged.
   * `boardActor`: a board user keeps the payload-fix remedy on a ladder that
   * has run, because a board rearmExecutionPolicy is the board's own lever.
   */
  refusalContext?: { caller: RefusalCaller; issue: RefusalIssue | null; boardActor?: boolean };
};

/**
 * A stage the runtime can never route to anyone but the principal it excludes.
 *
 * `selectStageParticipant` excludes `resolveReturnAssignee(...)` from stage
 * participation, so a stage whose participants are ALL the resolved return
 * assignee has no eligible participant at all. SUP-10602 made
 * that case fall back to the excluded principal rather than fail, which turned
 * an unroutable gate into a self-satisfied one: an approval stage approved by
 * the very agent it was meant to gate, recorded as an ordinary `approved`
 * decision. 28 stages were self-approved that way before this was caught.
 *
 * The fallback is gone; the deadlock it was papering over is prevented here
 * instead, at the only point where the bad policy can still be stopped from
 * landing. This runs on the WRITE paths only (issue create, child create,
 * bulk-child create, issue PATCH, plugin host) — never on a read or a
 * normalize of an already-stored policy, so the issues that already carry one
 * stay mutable and are not stranded by this change.
 *
 * RESOLVE THE PRINCIPAL THE WAY THE RUNTIME DOES. `returnAssigneeAgentId` is the
 * MINORITY case: only 7 of the 40 collisions measured on 2026-08-19 declared it.
 * The other 33 collided implicitly, because `resolveReturnAssignee()` seeds the
 * excluded principal from the issue's own assignee when the field is unset. A
 * guard keyed on the declared field alone therefore misses 82% of the population
 * it exists to stop, and every miss becomes a 422 at stage advance instead — the
 * SUP-10602 deadlock, re-exposed for the common case. `_resolve_return_assignee()`
 * in fire_issue.py already keys on `returnAssigneeAgentId or assigneeAgentId`;
 * this is the same resolution on the server write paths.
 */
export function assertIssueExecutionPolicyGatesAreEnforceable(
  executionPolicy: unknown,
  assigneeAgentId?: string | null,
  refusalContext?: AssertIssueExecutionPolicySatisfiableInput["refusalContext"],
): void {
  if (executionPolicy == null || typeof executionPolicy !== "object") return;
  const policy = executionPolicy as {
    returnAssigneeAgentId?: unknown;
    stages?: unknown;
  };
  const declaredReturnAssigneeAgentId =
    typeof policy.returnAssigneeAgentId === "string" && policy.returnAssigneeAgentId.length > 0
      ? policy.returnAssigneeAgentId
      : null;
  const derivedReturnAssigneeAgentId =
    typeof assigneeAgentId === "string" && assigneeAgentId.length > 0 ? assigneeAgentId : null;
  const returnAssigneeAgentId = declaredReturnAssigneeAgentId ?? derivedReturnAssigneeAgentId;
  const returnAssigneeSource = declaredReturnAssigneeAgentId
    ? "returnAssigneeAgentId"
    : "assigneeAgentId";
  if (!returnAssigneeAgentId || !Array.isArray(policy.stages)) return;

  policy.stages.forEach((rawStage, index) => {
    if (rawStage == null || typeof rawStage !== "object") return;
    const stage = rawStage as { type?: unknown; participants?: unknown };
    if (!Array.isArray(stage.participants) || stage.participants.length === 0) return;
    const allAreReturnAssignee = stage.participants.every((rawParticipant) => {
      if (rawParticipant == null || typeof rawParticipant !== "object") return false;
      const participant = rawParticipant as { type?: unknown; agentId?: unknown };
      return participant.type === "agent" && participant.agentId === returnAssigneeAgentId;
    });
    if (!allAreReturnAssignee) return;
    const stageType = typeof stage.type === "string" ? stage.type : "unknown";
    const sourceDescription = declaredReturnAssigneeAgentId
      ? "executionPolicy.returnAssigneeAgentId"
      : "the issue's own assigneeAgentId (returnAssigneeAgentId is unset, so the runtime seeds the "
        + "return assignee from the assignee at transition time)";
    // The diagnosis is the byte-identical prefix agent doctrine quotes; the tail
    // is the remedy. Board ruling 2026-10-02 (F1): with a refusal context the
    // tail is seat- and ladder-aware. A board caller keeps the existing remedy;
    // an agent gets its seat and a pointer to control-plane-403.md §7, whose
    // table row says this is a payload error with one fix at attach time and
    // terminal on a ladder that has run (the a37e3e65 / SUP-18002 re-point).
    const diagnosis =
      `Execution policy stage ${index} (${stageType}) is gated solely by its own return assignee `
      + `${returnAssigneeAgentId}, taken from ${sourceDescription}; the return assignee is excluded `
      + "from participant selection, so the stage could never be decided by anyone else.";
    if (!refusalContext) {
      throw unprocessable(`${diagnosis} ${SELF_GATED_ATTACH_TIME_REMEDY}`, {
        stageIndex: index,
        stageType,
        returnAssigneeAgentId,
        returnAssigneeSource,
      });
    }
    const callerSeat = resolveCallerSeat(refusalContext.caller, refusalContext.issue);
    const ladderHasRun = selfGatedLadderHasRun(refusalContext.issue?.executionState ?? null);
    const nextAction = selfGatedNextAction(callerSeat, { ladderHasRun, boardActor: refusalContext.boardActor === true });
    throw unprocessable(`${diagnosis} ${nextAction}`, {
      stageIndex: index,
      stageType,
      returnAssigneeAgentId,
      returnAssigneeSource,
      callerSeat,
      ladderHasRun,
      nextAction,
    });
  });
}

export function assertIssueExecutionPolicySatisfiable(input: AssertIssueExecutionPolicySatisfiableInput): void {
  assertIssueExecutionPolicyGatesAreEnforceable(
    input.executionPolicy,
    input.assigneeAgentId ?? null,
    input.refusalContext,
  );
  const resolution = resolveCoreTrustPreset({
    companyId: input.companyId,
    issue: {
      companyId: input.companyId,
      executionPolicy: input.executionPolicy,
    },
  });
  if (resolution.kind === "denied") {
    throw unprocessable(
      `Unsatisfiable low-trust authorization policy at write: ${resolution.reason}`,
      { reason: resolution.reason, detail: resolution.detail },
    );
  }
}

export type ResolveCoreTrustPresetInput = {
  companyId: string;
  agent?: {
    companyId?: string | null;
    permissions?: unknown;
  } | null;
  project?: {
    companyId?: string | null;
    executionWorkspacePolicy?: unknown;
  } | null;
  workspaceSourceProject?: {
    companyId?: string | null;
    executionWorkspacePolicy?: unknown;
  } | null;
  issue?: {
    companyId?: string | null;
    executionPolicy?: unknown;
  } | null;
  run?: {
    companyId?: string | null;
    executionPolicy?: unknown;
  } | null;
};

export const TRUST_PRESET_DENY_REASONS = [
  "unsupported_trust_preset",
  "invalid_authorization_policy",
  "invalid_low_trust_boundary",
  "cross_company_boundary",
  "conflicting_low_trust_boundary",
  "missing_low_trust_boundary_scope",
] as const;

export type TrustPresetDenyReason = (typeof TRUST_PRESET_DENY_REASONS)[number];

export const MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL =
  "Low-trust review requires a concrete project, root issue, or issue-id boundary.";

export type TrustPresetResolution =
  | {
    kind: "standard";
    preset: typeof DEFAULT_TRUST_PRESET;
    boundary: null;
    sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>;
  }
  | {
    kind: "low_trust_review";
    preset: typeof LOW_TRUST_REVIEW_PRESET;
    /** Server-derived authority for this run's exact task; never a policy input. */
    humanDirectedIssueId?: string;
    boundary: LowTrustBoundary & { companyId: string };
    sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>;
  }
  | {
    kind: "denied";
    reason: TrustPresetDenyReason;
    source: TrustPresetPolicySource | null;
    detail: string;
    sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>;
  };

type ParsedPolicySource = {
  source: TrustPresetPolicySource;
  companyId: string | null;
  rawPolicy: JsonRecord | null;
  authorizationPolicy: JsonRecord | null;
  trustPreset: TrustPreset | null;
  boundary: LowTrustBoundary | null;
  impliesLowTrust: boolean;
};

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function deny(
  reason: TrustPresetDenyReason,
  source: TrustPresetPolicySource | null,
  detail: string,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): TrustPresetResolution {
  return { kind: "denied", reason, source, detail, sourcePresets };
}

function isTrustPresetResolution(value: unknown): value is TrustPresetResolution {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "standard" || kind === "low_trust_review" || kind === "denied";
}

function parsePreset(
  value: unknown,
  source: TrustPresetPolicySource,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): TrustPresetResolution | TrustPreset | null {
  if (value === undefined || value === null) return null;
  const parsed = trustPresetSchema.safeParse(value);
  if (!parsed.success) {
    return deny(
      "unsupported_trust_preset",
      source,
      `Unsupported trust preset in ${source} policy.`,
      sourcePresets,
    );
  }
  return parsed.data;
}

function parseReviewPresetId(
  value: unknown,
  source: TrustPresetPolicySource,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): TrustPresetResolution | TrustPreset | null {
  if (value === undefined || value === null) return null;
  const parsed = lowTrustReviewPresetPolicySchema.safeParse(value);
  if (!parsed.success) {
    return deny(
      "unsupported_trust_preset",
      source,
      `Unsupported review preset in ${source} policy.`,
      sourcePresets,
    );
  }
  return parsed.data.id;
}

function parseAuthorizationPolicy(
  value: unknown,
  source: TrustPresetPolicySource,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): TrustPresetResolution | JsonRecord | null {
  if (value === undefined || value === null) return null;
  const parsed = trustAuthorizationPolicySchema.safeParse(value);
  if (!parsed.success) {
    return deny(
      "invalid_authorization_policy",
      source,
      `Invalid authorization policy in ${source} policy.`,
      sourcePresets,
    );
  }
  return parsed.data as JsonRecord;
}

function parseBoundary(
  value: unknown,
  source: TrustPresetPolicySource,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): TrustPresetResolution | LowTrustBoundary | null {
  if (value === undefined || value === null) return null;
  const parsed = lowTrustBoundarySchema.safeParse(value);
  if (!parsed.success) {
    return deny(
      "invalid_low_trust_boundary",
      source,
      `Invalid low-trust boundary in ${source} policy.`,
      sourcePresets,
    );
  }
  return parsed.data;
}

function parseSource(
  source: TrustPresetPolicySource,
  companyId: string | null | undefined,
  rawPolicy: JsonRecord | null,
  authorizationPolicyInput: unknown,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): ParsedPolicySource | TrustPresetResolution {
  const topPreset = parsePreset(rawPolicy?.trustPreset, source, sourcePresets);
  if (isTrustPresetResolution(topPreset)) return topPreset;

  const topReviewPreset = parseReviewPresetId(rawPolicy?.reviewPreset, source, sourcePresets);
  if (isTrustPresetResolution(topReviewPreset)) return topReviewPreset;

  const authorizationPolicy = parseAuthorizationPolicy(authorizationPolicyInput, source, sourcePresets);
  if (isTrustPresetResolution(authorizationPolicy)) return authorizationPolicy;

  const authPreset = parsePreset(authorizationPolicy?.trustPreset, source, sourcePresets);
  if (isTrustPresetResolution(authPreset)) return authPreset;

  const authReviewPreset = parseReviewPresetId(authorizationPolicy?.reviewPreset, source, sourcePresets);
  if (isTrustPresetResolution(authReviewPreset)) return authReviewPreset;

  const boundary = parseBoundary(authorizationPolicy?.trustBoundary, source, sourcePresets);
  if (isTrustPresetResolution(boundary)) return boundary;

  const trustPreset = topPreset ?? topReviewPreset ?? authPreset ?? authReviewPreset;
  if (trustPreset) sourcePresets[source] = trustPreset;

  return {
    source,
    companyId: companyId ?? null,
    rawPolicy,
    authorizationPolicy,
    trustPreset,
    boundary,
    impliesLowTrust: trustPreset === LOW_TRUST_REVIEW_PRESET || Boolean(boundary),
  };
}

function normalizeSet(values: readonly string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined;
  return [...new Set(values)].sort();
}

function intersectSets(left: string[] | undefined, right: string[] | undefined): string[] | undefined {
  const normalizedRight = normalizeSet(right);
  if (normalizedRight === undefined) return left;
  const normalizedLeft = normalizeSet(left);
  if (normalizedLeft === undefined) return normalizedRight;
  const rightSet = new Set(normalizedRight);
  return normalizedLeft.filter((value) => rightSet.has(value));
}

function mergeBoundary(
  current: (LowTrustBoundary & { companyId: string }) | null,
  next: LowTrustBoundary,
  companyId: string,
  source: TrustPresetPolicySource,
  sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>>,
): (LowTrustBoundary & { companyId: string }) | TrustPresetResolution {
  if (next.companyId && next.companyId !== companyId) {
    return deny(
      "cross_company_boundary",
      source,
      "Low-trust boundary refers to a different company.",
      sourcePresets,
    );
  }

  const base = current ?? { mode: LOW_TRUST_REVIEW_PRESET, companyId };
  if (base.rootIssueId && next.rootIssueId && base.rootIssueId !== next.rootIssueId) {
    return deny(
      "conflicting_low_trust_boundary",
      source,
      "Low-trust boundary root issue scopes do not overlap.",
      sourcePresets,
    );
  }

  return {
    ...base,
    projectIds: intersectSets(base.projectIds, next.projectIds),
    rootIssueId: base.rootIssueId ?? next.rootIssueId,
    issueIds: intersectSets(base.issueIds, next.issueIds),
    allowedAgentIds: intersectSets(base.allowedAgentIds, next.allowedAgentIds),
    allowedSecretBindingIds: intersectSets(base.allowedSecretBindingIds, next.allowedSecretBindingIds),
    allowedToolClasses: intersectSets(base.allowedToolClasses, next.allowedToolClasses),
    outputPromotionTarget: next.outputPromotionTarget ?? base.outputPromotionTarget,
  };
}

function hasBoundaryScope(boundary: LowTrustBoundary): boolean {
  return Boolean(boundary.rootIssueId)
    || Boolean(boundary.projectIds?.length)
    || Boolean(boundary.issueIds?.length);
}

export function resolveCoreTrustPreset(input: ResolveCoreTrustPresetInput): TrustPresetResolution {
  const sourcePresets: Partial<Record<TrustPresetPolicySource, TrustPreset>> = {};
  const sources: ParsedPolicySource[] = [];

  const agentPermissions = asRecord(input.agent?.permissions);
  const agent = parseSource("agent", input.agent?.companyId, agentPermissions, agentPermissions?.authorizationPolicy, sourcePresets);
  if ("kind" in agent) return agent;
  sources.push(agent);

  const projectPolicy = asRecord(input.project?.executionWorkspacePolicy);
  const project = parseSource("project", input.project?.companyId, projectPolicy, projectPolicy?.authorizationPolicy, sourcePresets);
  if ("kind" in project) return project;
  sources.push(project);

  const workspaceSourcePolicy = asRecord(input.workspaceSourceProject?.executionWorkspacePolicy);
  const workspaceSource = parseSource("workspace_source_project", input.workspaceSourceProject?.companyId,
    workspaceSourcePolicy, workspaceSourcePolicy?.authorizationPolicy, sourcePresets);
  if ("kind" in workspaceSource) return workspaceSource;
  sources.push(workspaceSource);

  const issuePolicy = asRecord(input.issue?.executionPolicy);
  const issue = parseSource("issue", input.issue?.companyId, issuePolicy, issuePolicy?.authorizationPolicy, sourcePresets);
  if ("kind" in issue) return issue;
  sources.push(issue);

  const runPolicy = asRecord(input.run?.executionPolicy);
  const run = parseSource("run", input.run?.companyId, runPolicy, runPolicy?.authorizationPolicy, sourcePresets);
  if ("kind" in run) return run;
  sources.push(run);

  for (const source of sources) {
    if (source.companyId && source.companyId !== input.companyId) {
      return deny(
        "cross_company_boundary",
        source.source,
        "Policy source belongs to a different company.",
        sourcePresets,
      );
    }
  }

  const effectivePreset = sources.some((source) => source.impliesLowTrust)
    ? LOW_TRUST_REVIEW_PRESET
    : DEFAULT_TRUST_PRESET;

  if (effectivePreset === DEFAULT_TRUST_PRESET) {
    return {
      kind: "standard",
      preset: DEFAULT_TRUST_PRESET,
      boundary: null,
      sourcePresets,
    };
  }

  let boundary: (LowTrustBoundary & { companyId: string }) | null = null;
  for (const source of sources) {
    if (!source.boundary) continue;
    const merged = mergeBoundary(boundary, source.boundary, input.companyId, source.source, sourcePresets);
    if (isTrustPresetResolution(merged)) return merged;
    boundary = merged;
  }

  if (!boundary || !hasBoundaryScope(boundary)) {
    return deny(
      "missing_low_trust_boundary_scope",
      null,
      MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL,
      sourcePresets,
    );
  }

  return {
    kind: "low_trust_review",
    preset: LOW_TRUST_REVIEW_PRESET,
    boundary,
    sourcePresets,
  };
}

export function isIssueWithinLowTrustBoundary(
  boundary: LowTrustBoundary & { companyId: string },
  issue: { companyId: string; id?: string | null; projectId?: string | null },
): boolean {
  if (issue.companyId !== boundary.companyId) return false;
  if (issue.id && issue.id === boundary.rootIssueId) return true;
  if (issue.id && boundary.issueIds?.includes(issue.id)) return true;
  if (issue.projectId && boundary.projectIds?.includes(issue.projectId)) return true;
  return false;
}
