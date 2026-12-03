import fs from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, executionWorkspaces, heartbeatRuns, issues, projectWorkspaces } from "@paperclipai/db";
import type {
  Environment,
  ExecutionWorkspace,
  ExecutionWorkspaceConfig,
} from "@paperclipai/shared";
import { parseObject } from "../adapters/utils.js";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}
import { logger } from "../middleware/logger.js";
import {
  assertGitWorktreeBaseWorkspaceReady,
  isFailedSourceWorkspaceRecoveryCardIssue,
  assertProjectPrimaryBaseWorkspaceReady,
  buildEffectiveRunSessionConfigMetadata,
  buildEffectiveRunWorkspaceConfigMetadata,
  mergeExecutionWorkspaceMetadataForPersistence,
  provisionExecutionWorkspaceForFreshnessDecision,
  readExecutionWorkspaceOccupancyDeferrals,
  reconcileReusedExecutionWorkspaceProjectWorkspaceId,
  recordWorkspaceConfigFreshnessOperation,
  resolveExecutionWorkspaceConfigFreshness,
  resolveExecutionWorkspaceOccupancyDecision,
  resolveExecutionWorkspaceReuseProvisioningPolicy,
  resolveExecutionWorkspaceReuseRequestForIssue,
  resolveNativeRecoveryExecutionWorkspaceBinding,
  resolveTaskSessionConfigFreshness,
  resolveWorkspaceAfterLowTrustPreflight,
  stripHostWorkspaceProvisionForLowTrustSandbox,
  type ResolvedWorkspaceForRun,
  type WorkspaceConfigFreshnessOperationInput,
} from "./heartbeat.js";
import { createGitRemoteAuthProvider } from "./git-credentials.js";
import {
  readManagedWorktreeInstanceOwnership,
  WORKTREE_INSTANCE_ROOT_METADATA_KEY,
} from "./workspace-instance-cleanup.js";
import { environmentRuntimeService, type EnvironmentRuntimeService } from "./environment-runtime.js";
import { environmentRunOrchestrator } from "./environment-run-orchestrator.js";
import {
  detachIssuesFromClosedExecutionWorkspace,
  executionWorkspaceService,
} from "./execution-workspaces.js";
import {
  inheritedExecutionWorkspaceBranchDeclined,
  isProtectedDeliveryBranch,
  issueExecutionWorkspaceModeForPersistedWorkspace,
  resolveEffectiveWorkspaceStrategyType,
  type ParsedExecutionWorkspaceMode,
} from "./execution-workspace-policy.js";
import { issueService, isStrictAncestorIssueIdOf } from "./issues.js";
import { environmentService } from "./environments.js";
import type { TrustPresetResolution } from "./trust-preset-resolver.js";
import {
  cleanupExecutionWorkspaceArtifacts,
  ensurePersistedExecutionWorkspaceAvailable,
  realizeExecutionWorkspace,
  type ExecutionWorkspaceInput,
  type RealizedExecutionWorkspace,
} from "./workspace-runtime.js";
import { isRuntimeOwnedGitBranch, isValidGitBranchName } from "./execution-workspace-branch-ownership.js";
import {
  workspaceOperationService,
  type WorkspaceOperationRecorder,
} from "./workspace-operations.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import type { EffectiveRunConfigSecretManifestEntry } from "./effective-run-config-fingerprints.js";
import type { ProjectExecutionWorkspacePolicy } from "@paperclipai/shared";
import { runHardenedGit, runLegacyWorktreeProbe } from "./hardened-git-probe.js";
import { PROVISIONED_GIT_ADMIN_IDENTITY_KEY, parseGitAdminIdentity, readGitAdminDirectoryIdentity } from "./worktree-git-admin-identity.js";

type AgentRow = typeof agents.$inferSelect;
type HeartbeatRun = typeof heartbeatRuns.$inferSelect;

export interface ExecutionWorkspaceProvisioningIssueRef {
  id: string;
  identifier: string | null;
  title: string | null;
  status: string | null;
  priority: string | null;
  workMode: string | null;
  description: string | null;
  projectId: string | null;
  projectWorkspaceId: string | null;
  executionWorkspaceId: string | null;
  executionWorkspacePreference: string | null;
}

export interface ExecutionWorkspaceProvisioningProjectContext {
  id: string;
  executionWorkspacePolicy: unknown;
  env: unknown;
  updatedAt: Date | string | null;
}

export interface ExecutionWorkspaceProvisioningResolvedInstanceSettings {
  experimental: {
    enableWorkspaceBranchReconcileForward: boolean;
    enableWorkspaceDirtyQuarantineRepair: boolean;
  };
}

export interface ExecutionWorkspaceProvisioningRunLifecycle {
  onExecutionWorkspaceOccupied: (input: {
    run: HeartbeatRun;
    workspaceOccupancy: WorkspaceOccupancy | null;
    workspaceOccupancyDecision: WorkspaceOccupancyDecision;
    workspaceReuseRequest: WorkspaceReuseRequest;
  }) => Promise<void>;
  onProvisionFresh?: (input: {
    run: HeartbeatRun;
    issueRef: ExecutionWorkspaceProvisioningIssueRef | null;
    issueId: string | null;
    workspaceOccupancy: WorkspaceOccupancy | null;
    deferrals: number;
  }) => Promise<void>;
}

export interface ExecutionWorkspaceProvisioningInput {
  db: Db;
  run: HeartbeatRun;
  agent: AgentRow;
  issueId: string | null;
  issueRef: ExecutionWorkspaceProvisioningIssueRef | null;
  /**
   * The execution workspace a persisted native execution input is bound to. It replaces
   * issueRef.executionWorkspaceId as the reuse request (upstream #12616/#12845), while
   * issueRef itself stays the issue's current row.
   */
  requestedExecutionWorkspaceIdOverride?: string | null;
  /**
   * Suppresses every write of this run's workspace onto the issue. Native recovery never
   * touches the issue's binding, because a newer run may already have moved or cleared it.
   */
  skipIssueBinding?: boolean;
  /** OpenAI Dot runs use private controller storage and provision no task workspace. */
  isDotRun?: boolean;
  runId: string;
  effectiveExecutionWorkspaceMode: ParsedExecutionWorkspaceMode;
  trustPreset: TrustPresetResolution;
  isolatedWorkspacesEnabled: boolean;
  selectedEnvironmentId: string | null;
  selectedEnvironmentForConfig: Environment | null;
  localEnvironment: Environment;
  environmentSelectionSource: string;
  configSnapshot: Partial<ExecutionWorkspaceConfig> | null;
  secretManifest: readonly EffectiveRunConfigSecretManifestEntry[];
  projectExecutionWorkspacePolicy: ProjectExecutionWorkspacePolicy | null;
  issueExecutionWorkspaceSettings: Record<string, unknown> | null;
  executionProjectId: string | null;
  resolvedInstanceSettings: ExecutionWorkspaceProvisioningResolvedInstanceSettings;
  mergedConfig: Record<string, unknown>;
  executionPolicy: { executionMode: string | undefined; managedSandboxOnly?: boolean };
  context: Record<string, unknown>;
  previousSessionParams: Record<string, unknown> | null;
  resolveWorkspace: (
    previousSessionParams: Record<string, unknown> | null,
  ) => Promise<ResolvedWorkspaceForRun>;
  resolveSessionConfig: (input: {
    persistedExecutionWorkspace: ExecutionWorkspace | null;
    postAttachIssuePatch: {
      executionWorkspaceId?: string;
      executionWorkspacePreference?: string;
      executionWorkspaceSettings?: Record<string, unknown>;
      projectWorkspaceId?: string | null;
    } | null;
  }) => Promise<{
    previousSessionParams: Record<string, unknown> | null;
    resetTaskSession: boolean;
    sessionResetReason: string | null;
    sessionConfigFreshness: ReturnType<typeof resolveTaskSessionConfigFreshness>;
    sessionConfigMetadata: Awaited<ReturnType<typeof buildEffectiveRunSessionConfigMetadata>>;
  }>;
  runLifecycle: ExecutionWorkspaceProvisioningRunLifecycle;
}

// Re-exported rather than redeclared. This module was extracted out of
// heartbeat.ts, and a structural copy of the resolved-workspace shape silently
// drifts every time upstream extends the original -- the 2026-08-14 fold added
// `additionalWorkspaces` and `referencedProjectFailures` there, and a duplicate
// would have dropped both without a type error at the seam.
export type { ResolvedWorkspaceForRun };

type WorkspaceReuseRequest = ReturnType<typeof resolveExecutionWorkspaceReuseRequestForIssue>;

type WorkspaceOccupancy = NonNullable<
  Awaited<ReturnType<ReturnType<typeof executionWorkspaceService>["findActiveRunOccupyingWorkspace"]>>
>;

type WorkspaceOccupancyDecision = ReturnType<typeof resolveExecutionWorkspaceOccupancyDecision>;

type WorkspaceConfigFreshness = ReturnType<typeof resolveExecutionWorkspaceConfigFreshness>;

type WorkspaceReuseProvisioningPolicy = ReturnType<
  typeof resolveExecutionWorkspaceReuseProvisioningPolicy
>;

export interface ProvisionedIssueExecutionWorkspace {
  kind: "provisioned";
  executionWorkspace: RealizedExecutionWorkspace;
  resolvedWorkspace: ResolvedWorkspaceForRun;
  persistedExecutionWorkspace: ExecutionWorkspace | null;
  resolvedProjectId: string | null;
  resolvedProjectWorkspaceId: string | null;
   requestedShouldReuseExisting: boolean;
   requestedReusableExecutionWorkspaceConfig: ExecutionWorkspaceConfig | null;
   reusableExistingExecutionWorkspace: ExecutionWorkspace | null;
   hostExecutionWorkspaceConfig: Record<string, unknown>;
   sessionConfigMetadata: Awaited<ReturnType<typeof buildEffectiveRunSessionConfigMetadata>>;
   latestWorkspaceConfigMetadata: Awaited<ReturnType<typeof buildEffectiveRunWorkspaceConfigMetadata>>;
   reusedExecutionWorkspace: RealizedExecutionWorkspace | null;
   workspaceReuseRequest: WorkspaceReuseRequest;
   workspaceConfigFreshness: WorkspaceConfigFreshness;
  resolvedWorkspaceReusePolicy: WorkspaceReuseProvisioningPolicy;
  workspaceOperationRecorder: WorkspaceOperationRecorder;
  resetTaskSession: boolean;
  sessionResetReason: string | null;
  sessionConfigFreshness: ReturnType<typeof resolveTaskSessionConfigFreshness>;
  previousSessionParams: Record<string, unknown> | null;
  /**
   * Re-binds the issue to the workspace environment realization settled on (upstream
   * #12901/#12904). Writes only what differs from the binding provisioning already wrote,
   * and nothing under skipIssueBinding.
   */
  bindIssueToRealizedExecutionWorkspace: (workspace: ExecutionWorkspace | null) => Promise<void>;
}

export interface DeferredIssueExecutionWorkspace {
  kind: "deferred";
}

export type ProvisionIssueExecutionWorkspaceResult =
  | ProvisionedIssueExecutionWorkspace
  | DeferredIssueExecutionWorkspace;

/**
 * SUP-15837: resolve an issue's identifier and its ancestor depth (the number of
 * strict ancestors, root = 0) in one recursive-CTE walk over `issues.parent_id`,
 * the same shape `isStrictAncestorIssueIdOf` uses. The ADR-083 isolated-carrier
 * exemption needs both: the identifier to check the branch anchor (D11) and the
 * depth for the <= 2 guard (D6). Returns null when the issue cannot be read.
 */
async function resolveIssueIdentifierAndDepth(
  db: Pick<Db, "execute">,
  companyId: string,
  issueId: string,
): Promise<{ identifier: string | null; depth: number } | null> {
  if (!issueId) return null;
  const result = await db.execute(sql`
    WITH RECURSIVE ancestors(id) AS (
      SELECT parent_id
      FROM issues
      WHERE id = ${issueId} AND company_id = ${companyId}
      UNION
      SELECT i.parent_id
      FROM issues i
      JOIN ancestors a ON i.id = a.id
      WHERE i.parent_id IS NOT NULL AND i.company_id = ${companyId}
    )
    SELECT
      (SELECT identifier FROM issues WHERE id = ${issueId} AND company_id = ${companyId} LIMIT 1) AS identifier,
      (SELECT COUNT(*) FROM ancestors WHERE id IS NOT NULL) AS depth
  `);
  const rows: unknown[] = Array.isArray(result)
    ? result
    : ((result as { rows?: unknown[] }).rows ?? []);
  const row = rows[0] as { identifier?: unknown; depth?: unknown } | undefined;
  if (!row) return null;
  const identifier =
    typeof row.identifier === "string" && row.identifier.trim().length > 0 ? row.identifier : null;
  const depth = Number(row.depth ?? 0);
  return { identifier, depth: Number.isFinite(depth) ? depth : 0 };
}

const CARRY_SOURCE_ROW_MODES: Record<ExecutionWorkspace["mode"], true> = {
  shared_workspace: true,
  isolated_workspace: true,
  operator_branch: true,
  adapter_managed: true,
  cloud_sandbox: true,
};

/**
 * SUP-26032: the delivery branch recorded on this card's most recent own,
 * non-archived execution-workspace row for the same repository, or null. The
 * newest such row, read as stored before this wake and including a row this
 * wake restores, is authoritative: when it records no branch, nothing is
 * carried, and a refusal on it never falls back to an older row. A wake whose
 * carry the checkout match refused therefore leaves a branchless authoritative
 * row, and its `deliveryBranchCarryRefusal` metadata note never feeds a later
 * carry: after such a wake the branch must be recorded on the current row (the
 * checkout had to be on it before that wake). The carry
 * reads only a source row whose mode is a valid execution-workspace mode, so
 * `project_primary` and unknown modes are refused. It is also refused for a
 * full ref name (`refs/...`), a name git would refuse, and a branch that is
 * protected by name or is a base or default ref. The checkout match and the
 * foreign-claim check run later (readCheckoutBranch, claimCarriedDeliveryBranch).
 */
async function resolvePriorOwnRowDeliveryBranch(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    projectId: string | null;
    repoUrl: string | null;
    baseRef: string | null;
  },
): Promise<string | null> {
  if (!input.repoUrl) return null;
  const [prior] = await db
    .select({
      branchName: executionWorkspaces.branchName,
      baseRef: executionWorkspaces.baseRef,
      mode: executionWorkspaces.mode,
    })
    .from(executionWorkspaces)
    .where(
      and(
        eq(executionWorkspaces.companyId, input.companyId),
        eq(executionWorkspaces.sourceIssueId, input.issueId),
        eq(executionWorkspaces.repoUrl, input.repoUrl),
        ne(executionWorkspaces.status, "archived"),
      ),
    )
    .orderBy(desc(executionWorkspaces.createdAt))
    .limit(1);
  const branch = prior?.branchName ?? null;
  if (
    !branch ||
    !Object.hasOwn(CARRY_SOURCE_ROW_MODES, prior!.mode) ||
    branch.startsWith("refs/") ||
    !isValidGitBranchName(branch)
  ) {
    return null;
  }
  const projectRefs = input.projectId
    ? await db
        .select({ defaultRef: projectWorkspaces.defaultRef, repoRef: projectWorkspaces.repoRef })
        .from(projectWorkspaces)
        .where(and(eq(projectWorkspaces.companyId, input.companyId), eq(projectWorkspaces.projectId, input.projectId)))
    : [];
  const defaultRefs = [prior!.baseRef, input.baseRef, ...projectRefs.flatMap((ref) => [ref.defaultRef, ref.repoRef])];
  if (isProtectedDeliveryBranch({ branch, defaultRefs })) return null;
  return branch;
}

/**
 * SUP-26032: the carried branch is only an identity on the row; the carry never
 * moves a checkout. It is accepted only when the realized local checkout is
 * already on exactly that branch, which the caller compares with this result.
 * Null means no checkout path, a detached HEAD, or an unreadable repository.
 */
async function readCheckoutBranch(cwd: string | null): Promise<string | null> {
  if (!cwd) return null;
  const head = await runLegacyWorktreeProbe(async (options) =>
    (await runHardenedGit(["-C", cwd, "symbolic-ref", "--quiet", "--short", "HEAD"], {
      ...options,
      ceilingDirectory: path.dirname(cwd),
    })).trim(),
  );
  return typeof head === "string" ? head : null;
}

/**
 * SUP-26032: write the carried branch onto the persisted row only when no
 * execution-workspace row in the company that this card does not own (another
 * issue's row, or a sourceless row) records the same branch, compared
 * case-insensitively and with any `refs/heads/` prefix removed. The check and
 * the write run in one transaction under an advisory lock keyed on the company
 * and the branch, so two carries of one branch are serialized and a claim that
 * lands between the check and the write is seen. Returns whether the branch was written.
 */
async function claimCarriedDeliveryBranch(
  db: Db,
  input: { companyId: string; issueId: string; executionWorkspaceId: string; branch: string },
): Promise<boolean> {
  const comparable = input.branch.toLowerCase();
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`execution-workspace-branch-claim:${input.companyId}:${comparable}`}, 0))`,
    );
    const [foreignClaim] = await tx
      .select({ id: executionWorkspaces.id })
      .from(executionWorkspaces)
      .where(
        and(
          eq(executionWorkspaces.companyId, input.companyId),
          sql`lower(regexp_replace(${executionWorkspaces.branchName}, '^refs/heads/', '', 'i')) = ${comparable}`,
          or(isNull(executionWorkspaces.sourceIssueId), ne(executionWorkspaces.sourceIssueId, input.issueId)),
        ),
      )
      .limit(1);
    if (foreignClaim) return false;
    const updated = await tx
      .update(executionWorkspaces)
      .set({ branchName: input.branch, updatedAt: new Date() })
      .where(
        and(
          eq(executionWorkspaces.id, input.executionWorkspaceId),
          eq(executionWorkspaces.companyId, input.companyId),
          isNull(executionWorkspaces.branchName),
        ),
      )
      .returning({ id: executionWorkspaces.id });
    return updated.length === 1;
  });
}

export interface ProvisionIssueExecutionWorkspaceOptions {
  pluginWorkerManager?: PluginWorkerManager;
  environmentRuntime?: EnvironmentRuntimeService;
}

export async function provisionIssueExecutionWorkspace(
  input: ExecutionWorkspaceProvisioningInput & ProvisionIssueExecutionWorkspaceOptions,
): Promise<ProvisionIssueExecutionWorkspaceResult> {
  const db = input.db;
  const run = input.run;
  const agent = input.agent;
  const issueId = input.issueId;
  const issueRef = input.issueRef;

  const issuesSvc = issueService(db);
  const executionWorkspacesSvc = executionWorkspaceService(db);
  const environmentsSvc = environmentService(db);
  const workspaceOperationsSvc = workspaceOperationService(db);
  const environmentRuntime =
    input.environmentRuntime ??
    environmentRuntimeService(db, { pluginWorkerManager: input.pluginWorkerManager });
  const envOrchestrator = environmentRunOrchestrator(db, {
    pluginWorkerManager: input.pluginWorkerManager,
    environmentRuntime,
  });

  const requestedExecutionWorkspaceIdOverride = readNonEmptyString(input.requestedExecutionWorkspaceIdOverride);
  const requestedExecutionWorkspaceId =
    requestedExecutionWorkspaceIdOverride ?? readNonEmptyString(issueRef?.executionWorkspaceId);
  const existingExecutionWorkspace = requestedExecutionWorkspaceId
    ? await executionWorkspacesSvc.getById(requestedExecutionWorkspaceId)
    : null;
  // A fresh workspace row must not drop the branch a recorded delivery was
  // validated against. With no reuse preference every wake mints a new
  // project_primary row whose realized branch is null, which orphaned the
  // recorded delivery identity and looped final review on
  // delivery_identity_unresolved. Carry the recorded branch onto the new row,
  // but only while the card is in_review and only when it carries THIS card's
  // identifier prefix: a board-attested record is not ownership-validated, and
  // copying it onto the row would turn another card's branch into this card's
  // validated own branch (ADR-091 D1).
  const [recordedDeliveryRow] = issueId
    ? await db
        .select({ executionState: issues.executionState, status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId))
    : [];
  const recordedDelivery = (
    recordedDeliveryRow?.executionState as { delivery?: unknown } | null | undefined
  )?.delivery;
  const recordedDeliveryBranchCandidate =
    recordedDeliveryRow?.status === "in_review" &&
    recordedDelivery !== null &&
    recordedDelivery !== undefined &&
    typeof recordedDelivery === "object" &&
    !Array.isArray(recordedDelivery) &&
    typeof (recordedDelivery as { branch?: unknown }).branch === "string"
      ? readNonEmptyString((recordedDelivery as { branch: string }).branch.trim())
      : null;
  const recordedDeliveryIdentifier = readNonEmptyString(issueRef?.identifier);
  // The carry requires the identifier-prefix anchor in every arm, case
  // sensitively (git refs are case-sensitive). Equality with the bound
  // workspace row's branch is not enough: a sourceless row can carry a
  // foreign branch name, and copying it would launder that name into this
  // card's validated own branch (ADR-091 D1).
  const recordedDeliveryBranch =
    recordedDeliveryBranchCandidate !== null &&
    recordedDeliveryIdentifier !== null &&
    isValidGitBranchName(recordedDeliveryBranchCandidate) &&
    recordedDeliveryBranchCandidate.startsWith(`${recordedDeliveryIdentifier}-`)
      ? recordedDeliveryBranchCandidate
      : null;
  const nativeRecoveryExecutionWorkspaceId = resolveNativeRecoveryExecutionWorkspaceBinding({
    bindingId: requestedExecutionWorkspaceIdOverride,
    persistedWorkspaceFound: existingExecutionWorkspace !== null,
  });

  const existingExecutionWorkspaceDirectoryExists = await (async () => {
    if (existingExecutionWorkspace?.status !== "archived") return null;
    const workspaceCwd = readNonEmptyString(existingExecutionWorkspace?.cwd);
    if (!workspaceCwd) return null;
    try {
      const stat = await fs.stat(workspaceCwd);
      return stat.isDirectory();
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return false;
      return null;
    }
  })();

  const workspaceReuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
    issueExecutionWorkspaceId: requestedExecutionWorkspaceId,
    issueExecutionWorkspacePreference: nativeRecoveryExecutionWorkspaceId
      ? "reuse_existing"
      : (issueRef?.executionWorkspacePreference ?? null),
    existingExecutionWorkspaceStatus: existingExecutionWorkspace?.status ?? null,
    existingExecutionWorkspaceCleanupReason: existingExecutionWorkspace?.cleanupReason ?? null,
    existingExecutionWorkspaceDirectoryExists,
  });

  if (workspaceReuseRequest.bindingUnrestorable && requestedExecutionWorkspaceId) {
    await detachIssuesFromClosedExecutionWorkspace(db, {
      companyId: agent.companyId,
      executionWorkspaceId: requestedExecutionWorkspaceId,
    });
    logger.warn(
      {
        runId: run.id,
        issueId: issueRef?.id ?? null,
        issueIdentifier: issueRef?.identifier ?? null,
        executionWorkspaceId: requestedExecutionWorkspaceId,
        cleanupReason: existingExecutionWorkspace?.cleanupReason ?? null,
      },
      "Cleared a reuse_existing binding to an execution workspace whose directory was removed by platform cleanup; provisioning a fresh workspace for this run",
    );
  }

  const workspaceOccupancy =
    workspaceReuseRequest.requestedShouldReuseExisting && workspaceReuseRequest.requestedExecutionWorkspaceId
      ? await executionWorkspacesSvc.findActiveRunOccupyingWorkspace({
          companyId: agent.companyId,
          executionWorkspaceId: workspaceReuseRequest.requestedExecutionWorkspaceId,
          excludingIssueId: issueId,
          excludingRunId: run.id,
          contenderRunCreatedAt: run.createdAt ?? null,
        })
      : null;

  const workspaceOccupancyDecision = resolveExecutionWorkspaceOccupancyDecision({
    reuseRequested: workspaceReuseRequest.requestedShouldReuseExisting,
    occupied: workspaceOccupancy !== null,
    priorDeferrals: readExecutionWorkspaceOccupancyDeferrals(run),
  });

  if (workspaceOccupancyDecision.action === "defer") {
    await input.runLifecycle.onExecutionWorkspaceOccupied({
      run,
      workspaceOccupancy,
      workspaceOccupancyDecision,
      workspaceReuseRequest,
    });
    return { kind: "deferred" };
  }

  let requestedShouldReuseExisting =
    workspaceOccupancyDecision.action === "provision_fresh"
      ? false
      : workspaceReuseRequest.requestedShouldReuseExisting;

  // SUP-15205 (narrowed by SUP-15231): mirror the one-branch-one-issue gate.
  // The restore arm below passes the persisted branchName verbatim into
  // ensurePersistedExecutionWorkspaceAvailable, so a cross-issue inheritance
  // would put this issue on a branch that names a different SUP id — a branch
  // no approval can lawfully stamp for this issue. This is the backstop; the
  // authoritative decline happens at the inheritance site, which knows the
  // binding is implicit.
  //
  // The sanctioned exceptions are the carriers the exemption recognises: a
  // shared_workspace row sourced by an ANCESTOR of this issue is the shared
  // branch the plan's children build on, and (SUP-15837) an isolated_workspace
  // row sourced by an ancestor whose branch is anchored at that ancestor at
  // depth <= 2 is the ADR-083 redo carrier. Both restore rather than decline.
  // Any other isolated_workspace / operator_branch row sourced by a parent still
  // declines, and so does a shared row sourced by a non-ancestor. A cross-source
  // binding whose branch names this issue's own sup id (a resumption) is still
  // restored, matching deliver.sh's explicit out-of-scope override.
  const carrierWorkspace =
    requestedShouldReuseExisting && existingExecutionWorkspace !== null
      ? existingExecutionWorkspace
      : null;
  const carrierSourceIssueId = carrierWorkspace?.sourceIssueId?.trim() ?? null;
  let sourceIssueIsAncestorOfBoundIssue = false;
  let carrierSourceIssueIdentifier: string | null = null;
  let carrierSourceIssueDepth: number | null = null;
  if (
    carrierWorkspace !== null &&
    (carrierWorkspace.mode === "shared_workspace" || carrierWorkspace.mode === "isolated_workspace") &&
    carrierSourceIssueId !== null &&
    issueId !== null &&
    carrierSourceIssueId !== issueId
  ) {
    sourceIssueIsAncestorOfBoundIssue = await isStrictAncestorIssueIdOf(
      db,
      carrierWorkspace.companyId,
      issueId,
      carrierSourceIssueId,
    );
    // SUP-15837: the isolated carrier arm additionally needs the source issue's
    // identifier (D11 branch anchor) and depth (D6 <= 2 guard). Computed only
    // for the isolated arm; the shared arm's verdict is ancestry alone.
    if (carrierWorkspace.mode === "isolated_workspace") {
      const sourceRef = await resolveIssueIdentifierAndDepth(
        db,
        carrierWorkspace.companyId,
        carrierSourceIssueId,
      );
      carrierSourceIssueIdentifier = sourceRef?.identifier ?? null;
      carrierSourceIssueDepth = sourceRef?.depth ?? null;
    }
  }

  if (
    requestedShouldReuseExisting &&
    existingExecutionWorkspace !== null &&
    inheritedExecutionWorkspaceBranchDeclined({
      issueId,
      issueIdentifier: issueRef?.identifier ?? null,
      workspaceSourceIssueId: existingExecutionWorkspace.sourceIssueId,
      workspaceBranchName: existingExecutionWorkspace.branchName,
      workspaceMode: existingExecutionWorkspace.mode,
      sourceIssueIsAncestorOfBoundIssue,
      workspaceSourceIssueIdentifier: carrierSourceIssueIdentifier,
      sourceIssueDepth: carrierSourceIssueDepth,
    })
  ) {
    requestedShouldReuseExisting = false;
    logger.warn(
      {
        runId: run.id,
        issueId,
        issueIdentifier: issueRef?.identifier ?? null,
        executionWorkspaceId: existingExecutionWorkspace.id,
        executionWorkspaceBranchName: existingExecutionWorkspace.branchName,
        executionWorkspaceSourceIssueId: existingExecutionWorkspace.sourceIssueId,
      },
      "inherited execution workspace records a branch that names a different issue; declining reuse and provisioning a fresh workspace with this issue's own branch",
    );
  }

  if (workspaceOccupancyDecision.action === "provision_fresh") {
    logger.warn(
      {
        runId: run.id,
        issueId,
        issueIdentifier: issueRef?.identifier ?? null,
        executionWorkspaceId: workspaceReuseRequest.requestedExecutionWorkspaceId,
        occupiedByRunId: workspaceOccupancy?.runId ?? null,
        occupiedByIssueId: workspaceOccupancy?.issueId ?? null,
        deferrals: workspaceOccupancyDecision.deferrals,
      },
      "execution workspace stayed occupied for the whole wait budget; provisioning a fresh workspace instead of sharing a worktree with another issue's run",
    );
    await input.runLifecycle.onProvisionFresh?.({
      run,
      issueRef,
      issueId,
      workspaceOccupancy,
      deferrals: workspaceOccupancyDecision.deferrals,
    });
  }

  const reusableExistingExecutionWorkspace =
    requestedShouldReuseExisting && workspaceReuseRequest.existingExecutionWorkspaceAvailable
      ? existingExecutionWorkspace
      : null;
  const requestedReusableExecutionWorkspaceConfig = reusableExistingExecutionWorkspace?.config ?? null;

  const effectiveExecutionWorkspaceMode = input.effectiveExecutionWorkspaceMode;

  const { selectedEnvironmentDriver: lowTrustPreflightEnvironmentDriver, workspace: resolvedWorkspace } =
    await resolveWorkspaceAfterLowTrustPreflight({
      db,
      trustPreset: input.trustPreset,
      isolatedWorkspacesEnabled: input.isolatedWorkspacesEnabled,
      effectiveExecutionWorkspaceMode,
      issue: issueRef
        ? {
            companyId: agent.companyId,
            id: issueRef.id,
            projectId: issueRef.projectId,
          }
        : null,
      resolveSelectedEnvironmentDriver: async () => {
        const preflightEnvironment = await envOrchestrator.resolveEnvironment({
          companyId: agent.companyId,
          selectedEnvironmentId: input.selectedEnvironmentId ?? input.localEnvironment.id,
          localEnvironmentId: input.localEnvironment.id,
        });
        return preflightEnvironment.driver;
      },
      resolveWorkspace: () => input.resolveWorkspace(input.previousSessionParams),
    });

  const hostExecutionWorkspaceConfig = input.isDotRun ? {} : stripHostWorkspaceProvisionForLowTrustSandbox({
    config: {
      // The failed-source recovery card (SUP-24583) runs in `agent_default` mode, so the project's
      // isolated git_worktree strategy must not be borrowed to realize a worktree off its
      // unusable base checkout.
      ...(isFailedSourceWorkspaceRecoveryCardIssue(issueRef)
        ? {}
        : { workspaceStrategy: input.projectExecutionWorkspacePolicy?.workspaceStrategy }),
      ...input.mergedConfig,
    },
    trustPreset: input.trustPreset,
    selectedEnvironmentDriver: lowTrustPreflightEnvironmentDriver,
  });

  const executionWorkspaceBase = {
    baseCwd: resolvedWorkspace.cwd,
    source: resolvedWorkspace.source,
    projectId: resolvedWorkspace.projectId,
    workspaceId: resolvedWorkspace.workspaceId,
    repoUrl: resolvedWorkspace.repoUrl,
    repoRef: resolvedWorkspace.repoRef,
    additionalWorkspaces: resolvedWorkspace.additionalWorkspaces,
  } satisfies ExecutionWorkspaceInput;

  await assertGitWorktreeBaseWorkspaceReady({
    requestedExecutionWorkspaceMode: input.effectiveExecutionWorkspaceMode,
    config: hostExecutionWorkspaceConfig,
    issue: issueRef,
    base: executionWorkspaceBase,
    anchor: {
      baseCwdFallback: resolvedWorkspace.baseCwdFallback,
      materializationFailures: resolvedWorkspace.materializationFailures,
      localPathOnlyWorkspace: resolvedWorkspace.localPathOnlyWorkspace,
    },
  });
  await assertProjectPrimaryBaseWorkspaceReady({
    requestedExecutionWorkspaceMode: input.effectiveExecutionWorkspaceMode,
    config: hostExecutionWorkspaceConfig,
    agentId: agent.id,
    issue: issueRef,
    base: executionWorkspaceBase,
  });

  const workspaceStrategyForFingerprint = parseObject(hostExecutionWorkspaceConfig.workspaceStrategy);
  const workspaceStrategyFingerprintValue =
    Object.keys(workspaceStrategyForFingerprint).length > 0 ? workspaceStrategyForFingerprint : null;
  const latestWorkspaceStrategyType = resolveEffectiveWorkspaceStrategyType(
    input.effectiveExecutionWorkspaceMode,
    hostExecutionWorkspaceConfig,
  );
  const selectedEnvironmentConfigForFingerprint = parseObject(input.selectedEnvironmentForConfig?.config);
  const workspaceEnvironmentFingerprint = input.selectedEnvironmentForConfig
    ? {
        environmentSelectionSource: input.environmentSelectionSource,
        selectedEnvironmentId: input.selectedEnvironmentId,
        driver: input.selectedEnvironmentForConfig.driver,
        provider: readNonEmptyString(selectedEnvironmentConfigForFingerprint.provider),
        config: input.selectedEnvironmentForConfig.config,
        configRevisionAt:
          input.selectedEnvironmentForConfig.updatedAt instanceof Date
            ? input.selectedEnvironmentForConfig.updatedAt.toISOString()
            : input.selectedEnvironmentForConfig.updatedAt ?? null,
        executionPolicy: input.executionPolicy,
      }
    : null;
  const workspaceRealizationFingerprint = {
    environmentDriver: input.selectedEnvironmentForConfig?.driver ?? null,
    environmentProvider: readNonEmptyString(selectedEnvironmentConfigForFingerprint.provider),
    trustPreset: input.trustPreset.kind,
    lowTrustSandboxDriver: lowTrustPreflightEnvironmentDriver,
  };
  const workspaceFreshnessSource = resolvedWorkspace.freshnessSource ?? executionWorkspaceBase;
  const latestWorkspaceConfigMetadata = buildEffectiveRunWorkspaceConfigMetadata({
    mode: input.effectiveExecutionWorkspaceMode,
    projectId: workspaceFreshnessSource.projectId,
    projectWorkspaceId: workspaceFreshnessSource.workspaceId,
    strategyType: latestWorkspaceStrategyType,
    workspaceStrategy: workspaceStrategyFingerprintValue,
    repoUrl: workspaceFreshnessSource.repoUrl,
    repoRef:
      readNonEmptyString(workspaceStrategyForFingerprint.baseRef) ?? workspaceFreshnessSource.repoRef,
    configSnapshot: input.configSnapshot,
    environment: workspaceEnvironmentFingerprint,
    realization: workspaceRealizationFingerprint,
    secretManifest: input.secretManifest,
  });
  const inferredExistingWorkspaceConfigMetadata = reusableExistingExecutionWorkspace
    ? buildEffectiveRunWorkspaceConfigMetadata({
        mode: issueExecutionWorkspaceModeForPersistedWorkspace(reusableExistingExecutionWorkspace.mode),
        projectId: reusableExistingExecutionWorkspace.projectId,
        projectWorkspaceId: reusableExistingExecutionWorkspace.projectWorkspaceId,
        strategyType: reusableExistingExecutionWorkspace.strategyType,
        workspaceStrategy: workspaceStrategyFingerprintValue
          ? {
              ...workspaceStrategyFingerprintValue,
              type: reusableExistingExecutionWorkspace.strategyType,
              ...(reusableExistingExecutionWorkspace.baseRef
                ? { baseRef: reusableExistingExecutionWorkspace.baseRef }
                : {}),
            }
          : { type: reusableExistingExecutionWorkspace.strategyType },
        repoUrl: reusableExistingExecutionWorkspace.repoUrl,
        repoRef: reusableExistingExecutionWorkspace.baseRef,
        configSnapshot: reusableExistingExecutionWorkspace.config as Record<string, unknown> | null,
        environment: workspaceEnvironmentFingerprint,
        realization: workspaceRealizationFingerprint,
        secretManifest: input.secretManifest,
        evaluatedAt: latestWorkspaceConfigMetadata.evaluatedAt,
      })
    : null;
  const workspaceConfigFreshness = resolveExecutionWorkspaceConfigFreshness({
    hasExistingWorkspace: requestedShouldReuseExisting && Boolean(reusableExistingExecutionWorkspace),
    existingWorkspaceMetadata: reusableExistingExecutionWorkspace?.metadata ?? null,
    inferredMetadata: inferredExistingWorkspaceConfigMetadata,
    nextMetadata: latestWorkspaceConfigMetadata,
  });
  const workspaceReuseProvisioningPolicy = resolveExecutionWorkspaceReuseProvisioningPolicy({
    requestedShouldReuseExisting,
    workspaceConfigFreshness,
  });
  const workspaceOperationRecorder = workspaceOperationsSvc.createRecorder({
    companyId: agent.companyId,
    heartbeatRunId: run.id,
    executionWorkspaceId: workspaceReuseProvisioningPolicy.shouldRestoreExistingWorkspace
      ? workspaceReuseRequest.requestedExecutionWorkspaceId
      : null,
    issueId,
  });
  // One credential provider per run: base-ref refreshes during workspace realization and
  // restore authenticate against private GitHub remotes with the same company-secret token
  // the managed clone uses.
  const workspaceGitAuthProvider = createGitRemoteAuthProvider(db, agent.companyId, {
    issueId,
    heartbeatRunId: run.id,
    responsibleUserId: run.responsibleUserId,
    agentId: agent.id,
    environmentDriver: input.selectedEnvironmentForConfig?.driver ?? null,
  });
  const {
    executionWorkspace,
    reusedExecutionWorkspace,
    policy: resolvedWorkspaceReusePolicy,
    reprovisionedAfterUnavailableReuse,
    reprovisionAfterUnavailableReuseCause,
  } =
    input.isDotRun ? {
      executionWorkspace: {
        ...executionWorkspaceBase,
        strategy: "project_primary" as const,
        cwd: resolvedWorkspace.cwd,
        branchName: null,
        worktreePath: null,
        warnings: [],
        created: false,
        branchCreatedByRuntime: false,
      } as RealizedExecutionWorkspace,
      reusedExecutionWorkspace: null,
      policy: workspaceReuseProvisioningPolicy,
      reprovisionedAfterUnavailableReuse: false,
      reprovisionAfterUnavailableReuseCause: null,
    } : await provisionExecutionWorkspaceForFreshnessDecision<RealizedExecutionWorkspace>({
      requestedShouldReuseExisting,
      existingExecutionWorkspaceId: workspaceReuseRequest.requestedExecutionWorkspaceId,
      issueRef,
      runId: run.id,
      workspaceConfigFreshness,
      restoreExistingWorkspace: reusableExistingExecutionWorkspace
        ? () =>
            ensurePersistedExecutionWorkspaceAvailable({
              db,
              base: executionWorkspaceBase,
              workspace: {
                id: reusableExistingExecutionWorkspace.id,
                mode: reusableExistingExecutionWorkspace.mode,
                strategyType: reusableExistingExecutionWorkspace.strategyType,
                cwd: reusableExistingExecutionWorkspace.cwd,
                providerRef: reusableExistingExecutionWorkspace.providerRef,
                projectId: reusableExistingExecutionWorkspace.projectId,
                projectWorkspaceId: reusableExistingExecutionWorkspace.projectWorkspaceId,
                repoUrl: reusableExistingExecutionWorkspace.repoUrl,
                baseRef: reusableExistingExecutionWorkspace.baseRef,
                branchName: reusableExistingExecutionWorkspace.branchName,
                metadata: reusableExistingExecutionWorkspace.metadata as Record<string, unknown> | null,
                config: {
                  provisionCommand:
                    input.configSnapshot?.provisionCommand ??
                    reusableExistingExecutionWorkspace.config?.provisionCommand ??
                    input.projectExecutionWorkspacePolicy?.workspaceStrategy?.provisionCommand ??
                    null,
                  runtimeProvisionCommand:
                    input.configSnapshot?.runtimeProvisionCommand ??
                    reusableExistingExecutionWorkspace.config?.runtimeProvisionCommand ??
                    input.projectExecutionWorkspacePolicy?.workspaceStrategy?.runtimeProvisionCommand ??
                    null,
                },
              },
              issue: issueRef,
              agent: {
                id: agent.id,
                name: agent.name,
                companyId: agent.companyId,
              },
              heartbeatRunId: run.id,
              enableWorkspaceBranchReconcileForward:
                input.resolvedInstanceSettings.experimental.enableWorkspaceBranchReconcileForward,
              enableWorkspaceDirtyQuarantineRepair:
                input.resolvedInstanceSettings.experimental.enableWorkspaceDirtyQuarantineRepair,
              recorder: workspaceOperationRecorder,
              resolveGitAuth: workspaceGitAuthProvider,
            })
        : null,
  realizeWorkspace: () =>
    realizeExecutionWorkspace({
      db,
      base: executionWorkspaceBase,
      config: hostExecutionWorkspaceConfig,
      issue: issueRef,
      agent: {
        id: agent.id,
        name: agent.name,
        companyId: agent.companyId,
      },
      heartbeatRunId: run.id,
      // Carry the persisted branch-ownership record into realization. Without
      // it every existing workspace realizes as operator-owned: the
      // restore-missing path then fails closed on a branch the runtime itself
      // created, and the unstarted-worktree refresh is skipped.
      recordedBranchOwnership:
        existingExecutionWorkspace?.status !== "archived" && existingExecutionWorkspace?.branchName
          ? {
              branchName: existingExecutionWorkspace.branchName,
              createdByRuntime: isRuntimeOwnedGitBranch(existingExecutionWorkspace.metadata),
            }
          : null,
      existingExecutionWorkspaceId: workspaceReuseRequest.requestedExecutionWorkspaceId,
      enableWorkspaceBranchReconcileForward:
        input.resolvedInstanceSettings.experimental.enableWorkspaceBranchReconcileForward,
      enableWorkspaceDirtyQuarantineRepair:
        input.resolvedInstanceSettings.experimental.enableWorkspaceDirtyQuarantineRepair,
      recorder: workspaceOperationRecorder,
      resolveGitAuth: workspaceGitAuthProvider,
    }),
    });

  if (reprovisionedAfterUnavailableReuse) {
    logger.warn(
      {
        runId: run.id,
        issueId,
        issueIdentifier: issueRef?.identifier ?? null,
        unavailableExecutionWorkspaceId: workspaceReuseRequest.requestedExecutionWorkspaceId,
        restoreFailureCause: reprovisionAfterUnavailableReuseCause,
        executionWorkspaceCwd: executionWorkspace.cwd,
      },
      "inherited execution workspace could not be restored; re-provisioned a fresh workspace instead of failing the dispatch",
    );
  }

  // SUP-20688: the terminal sweep can archive a finished workspace as a record
  // only, so its checkout stays on disk. A run that names that workspace is
  // provisioned again. When it lands at a different path, say so in the run log
  // instead of switching silently.
  const archivedCheckoutCwd = existingExecutionWorkspaceDirectoryExists
    ? readNonEmptyString(existingExecutionWorkspace?.cwd)
    : null;
  if (
    archivedCheckoutCwd
    && executionWorkspace.cwd
    && path.resolve(archivedCheckoutCwd) !== path.resolve(executionWorkspace.cwd)
  ) {
    const branch = readNonEmptyString(existingExecutionWorkspace?.branchName);
    executionWorkspace.warnings.push(
      `Execution workspace ${existingExecutionWorkspace!.id} is archived, but its checkout is still on disk at "${archivedCheckoutCwd}"${branch ? ` (recorded branch ${branch})` : ""}. This run uses a different checkout at "${executionWorkspace.cwd}", so work in the archived checkout is not here. Reopen the archived workspace to continue in it.`,
    );
  }

  const resolvedProjectId =
    executionWorkspace.projectId ?? issueRef?.projectId ?? input.executionProjectId ?? null;
  const resolvedProjectWorkspaceId =
    resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace && reusableExistingExecutionWorkspace?.strategyType === "git_worktree"
      ? reusableExistingExecutionWorkspace.projectWorkspaceId
      : issueRef?.projectWorkspaceId ?? resolvedWorkspace.workspaceId ?? null;
  let persistedExecutionWorkspace: ExecutionWorkspace | null = null;
  const baseExecutionWorkspaceMetadata = mergeExecutionWorkspaceMetadataForPersistence({
    existingMetadata: resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace
      ? reusableExistingExecutionWorkspace?.metadata ?? null
      : null,
    source: executionWorkspace.source,
    createdByRuntime: executionWorkspace.created,
    strategyType: executionWorkspace.strategy === "git_worktree" ? "git_worktree" : "project_primary",
    configSnapshot: input.configSnapshot,
    // SUP-17622: after an unavailable-reuse fallback the persisted workspace is a
    // fresh provision, so it must carry the latest config snapshot like any
    // fresh provision rather than keeping the reuse-merge semantics.
    shouldReuseExisting:
      resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace &&
      !reprovisionedAfterUnavailableReuse,
    shouldRefreshConfigSnapshot: resolvedWorkspaceReusePolicy.shouldRefreshWorkspaceConfigSnapshot,
    workspaceConfigMetadata: resolvedWorkspaceReusePolicy.shouldPersistLatestWorkspaceConfigMetadata
      ? latestWorkspaceConfigMetadata
      : null,
    baseRef: executionWorkspace.repoRef,
    baseRefSha: executionWorkspace.baseRefSha ?? null,
  });
  let persistedWorktreeInstanceRoot =
    resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace
    && !reprovisionedAfterUnavailableReuse
    && typeof reusableExistingExecutionWorkspace?.metadata?.[WORKTREE_INSTANCE_ROOT_METADATA_KEY] === "string"
      ? reusableExistingExecutionWorkspace.metadata[WORKTREE_INSTANCE_ROOT_METADATA_KEY]
      : null;
  if (
    !persistedWorktreeInstanceRoot
    && executionWorkspace.strategy === "git_worktree"
    && executionWorkspace.worktreePath
  ) {
    try {
      persistedWorktreeInstanceRoot = (
        await readManagedWorktreeInstanceOwnership(executionWorkspace.worktreePath)
      )?.instanceRoot ?? null;
    } catch (error) {
      logger.warn(
        {
          runId: run.id,
          issueId,
          executionWorkspaceCwd: executionWorkspace.cwd,
          error: error instanceof Error ? error.message : String(error),
        },
        "Could not record managed worktree instance ownership",
      );
    }
  }
  // Reuse never re-attests mutable Git metadata. A fresh provision records the
  // baseline; absent/failed legacy captures remain ineligible for review entry.
  const restoringGitAdminIdentity = resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace
    && !reprovisionedAfterUnavailableReuse;
  let persistedGitAdminIdentity = restoringGitAdminIdentity
    ? parseGitAdminIdentity(reusableExistingExecutionWorkspace?.metadata?.[PROVISIONED_GIT_ADMIN_IDENTITY_KEY])
    : null;
  if (!restoringGitAdminIdentity && executionWorkspace.strategy === "git_worktree"
      && executionWorkspace.worktreePath && (input.selectedEnvironmentForConfig?.driver ?? "local") === "local") {
    try {
      const gitDir = (await runHardenedGit(
        ["-C", executionWorkspace.worktreePath, "rev-parse", "--path-format=absolute", "--git-dir"],
        { cwd: "/", timeoutMs: 5_000, ceilingDirectory: path.dirname(executionWorkspace.worktreePath) },
      )).trim();
      persistedGitAdminIdentity = await readGitAdminDirectoryIdentity(await fs.realpath(gitDir));
    } catch (error) {
      logger.warn({ runId: run.id, issueId, executionWorkspaceCwd: executionWorkspace.cwd,
        error: error instanceof Error ? error.message : String(error) },
      "Could not record provisioned Git admin identity; conditional review entry is unavailable");
    }
  }
  const pendingForwardBranchReconcile = executionWorkspace.pendingForwardBranchReconcile ?? null;
  // Never stamp this card's recorded branch onto a restored row another
  // issue owns (an ancestor-owned shared_workspace row): the ownership
  // resolver would then read this card's branch as a legitimate carrier
  // branch (ADR-091 D1). Fresh rows and rows this card owns are unaffected.
  const restoringOntoForeignRow =
    resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace &&
    reusableExistingExecutionWorkspace != null &&
    reusableExistingExecutionWorkspace.sourceIssueId != null &&
    reusableExistingExecutionWorkspace.sourceIssueId !== "" &&
    reusableExistingExecutionWorkspace.sourceIssueId !== issueId;
  const realizedOrRecordedBranch =
    pendingForwardBranchReconcile?.recordedBranchName ??
    executionWorkspace.branchName ??
    (restoringOntoForeignRow ? null : recordedDeliveryBranch);
  // SUP-26032: a card whose delivery branch is recorded only on one of its OWN
  // earlier execution-workspace rows (a board PATCH of branch_name, or a branch
  // realized for this card) lost it on every wake that minted a fresh
  // branchless row, and final review refused delivery_identity_unresolved.
  // Carry it forward under the same bound as the recorded-identity carry
  // (in_review only, never onto a foreign row), only from this card's newest
  // own row for the same repository (resolvePriorOwnRowDeliveryBranch), only
  // when the local checkout is already on that branch, and only through the
  // locked foreign-claim check (claimCarriedDeliveryBranch) after the row is
  // persisted. The carry never moves a checkout.
  const priorOwnRowDeliveryBranchCandidate =
    realizedOrRecordedBranch === null &&
    !restoringOntoForeignRow &&
    issueId &&
    recordedDeliveryRow?.status === "in_review" &&
    (input.selectedEnvironmentForConfig?.driver ?? "local") === "local"
      ? await resolvePriorOwnRowDeliveryBranch(db, {
          companyId: agent.companyId,
          issueId,
          projectId: resolvedProjectId,
          repoUrl: readNonEmptyString(executionWorkspace.repoUrl),
          baseRef: executionWorkspace.repoRef,
        })
      : null;
  let priorOwnRowDeliveryBranch: string | null = null;
  let deliveryBranchCarryRefusal: { recordedBranch: string; checkoutBranch: string | null; at: string } | undefined;
  if (priorOwnRowDeliveryBranchCandidate !== null) {
    const checkoutBranch = await readCheckoutBranch(readNonEmptyString(executionWorkspace.cwd));
    if (checkoutBranch === priorOwnRowDeliveryBranchCandidate) {
      priorOwnRowDeliveryBranch = priorOwnRowDeliveryBranchCandidate;
    } else {
      deliveryBranchCarryRefusal = {
        recordedBranch: priorOwnRowDeliveryBranchCandidate,
        checkoutBranch,
        at: new Date().toISOString(),
      };
      const checkoutState = checkoutBranch === null ? "is detached or unreadable" : `is on "${checkoutBranch}"`;
      executionWorkspace.warnings.push(
        `Recorded delivery branch "${priorOwnRowDeliveryBranchCandidate}" was not carried onto this execution workspace because the project checkout ${checkoutState}.`,
      );
      logger.warn(
        { runId: run.id, issueId, ...deliveryBranchCarryRefusal },
        "recorded delivery branch was not carried onto the execution workspace",
      );
    }
  }
  const nextExecutionWorkspaceMetadata = {
    ...baseExecutionWorkspaceMetadata,
    deliveryBranchCarryRefusal,
    ...(executionWorkspace.strategy === "git_worktree"
      ? { [PROVISIONED_GIT_ADMIN_IDENTITY_KEY]: persistedGitAdminIdentity }
      : {}),
    ...(persistedWorktreeInstanceRoot
      ? { [WORKTREE_INSTANCE_ROOT_METADATA_KEY]: persistedWorktreeInstanceRoot }
      : {}),
    // SUP-17622: keep the re-provision attributable on the row itself — this
    // workspace was created because the reuse_existing binding named a
    // workspace that could not be restored, not because reuse succeeded.
    ...(reprovisionedAfterUnavailableReuse
      ? {
          inheritedReuseUnavailable: {
            requestedWorkspaceId:
              workspaceReuseRequest.requestedExecutionWorkspaceId ?? null,
            at: new Date().toISOString(),
          },
        }
      : {}),
  };
  const branchNameForInitialPersistence = realizedOrRecordedBranch;
  try {
    persistedExecutionWorkspace =
      resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace && reusableExistingExecutionWorkspace
        ? await executionWorkspacesSvc.update(reusableExistingExecutionWorkspace.id, {
            cwd: executionWorkspace.cwd,
            repoUrl: executionWorkspace.repoUrl,
            baseRef: executionWorkspace.repoRef,
            branchName: branchNameForInitialPersistence,
            providerType: executionWorkspace.strategy === "git_worktree" ? "git_worktree" : "local_fs",
            providerRef: executionWorkspace.worktreePath,
            status: "active",
            lastUsedAt: new Date(),
            metadata: nextExecutionWorkspaceMetadata,
            projectWorkspaceId: reconcileReusedExecutionWorkspaceProjectWorkspaceId(
              reusableExistingExecutionWorkspace.projectWorkspaceId,
              resolvedProjectWorkspaceId,
            ),
          })
        : resolvedProjectId
          ? await executionWorkspacesSvc.create({
              companyId: agent.companyId,
              projectId: resolvedProjectId,
              projectWorkspaceId: resolvedProjectWorkspaceId,
              sourceIssueId: issueRef?.id ?? null,
              mode:
                input.effectiveExecutionWorkspaceMode === "isolated_workspace"
                  ? "isolated_workspace"
                  : input.effectiveExecutionWorkspaceMode === "operator_branch"
                    ? "operator_branch"
                    : input.effectiveExecutionWorkspaceMode === "agent_default"
                      ? "adapter_managed"
                      : "shared_workspace",
              strategyType:
                executionWorkspace.strategy === "git_worktree" ? "git_worktree" : "project_primary",
              name: branchNameForInitialPersistence ?? issueRef?.identifier ?? `workspace-${agent.id.slice(0, 8)}`,
              status: "active",
              cwd: executionWorkspace.cwd,
              repoUrl: executionWorkspace.repoUrl,
              baseRef: executionWorkspace.repoRef,
              branchName: branchNameForInitialPersistence,
              providerType: executionWorkspace.strategy === "git_worktree" ? "git_worktree" : "local_fs",
              providerRef: executionWorkspace.worktreePath,
              lastUsedAt: new Date(),
              openedAt: new Date(),
              metadata: nextExecutionWorkspaceMetadata,
            })
          : null;
  } catch (error) {
    if (executionWorkspace.created) {
      try {
        await cleanupExecutionWorkspaceArtifacts({
          workspace: {
            id:
              reusableExistingExecutionWorkspace?.id ??
              workspaceReuseRequest.requestedExecutionWorkspaceId ??
              `transient-${run.id}`,
            cwd: executionWorkspace.cwd,
            providerType: executionWorkspace.strategy === "git_worktree" ? "git_worktree" : "local_fs",
            providerRef: executionWorkspace.worktreePath,
            branchName: executionWorkspace.branchName,
            repoUrl: executionWorkspace.repoUrl,
            baseRef: executionWorkspace.repoRef,
            projectId: resolvedProjectId,
            projectWorkspaceId: resolvedProjectWorkspaceId,
            sourceIssueId: issueRef?.id ?? null,
            metadata: nextExecutionWorkspaceMetadata,
          },
          projectWorkspace: {
            cwd: resolvedWorkspace.cwd,
            cleanupCommand: null,
          },
          cleanupCommand: input.configSnapshot?.cleanupCommand ?? null,
          teardownCommand:
            input.configSnapshot?.teardownCommand ??
            input.projectExecutionWorkspacePolicy?.workspaceStrategy?.teardownCommand ??
            null,
          recorder: workspaceOperationRecorder,
        });
      } catch (cleanupError) {
        logger.warn(
          {
            runId: run.id,
            issueId,
            executionWorkspaceCwd: executionWorkspace.cwd,
            cleanupError: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          },
          "Failed to cleanup realized execution workspace after persistence failure",
        );
      }
    }
    throw error;
  }
  if (
    priorOwnRowDeliveryBranch !== null &&
    persistedExecutionWorkspace !== null &&
    persistedExecutionWorkspace.branchName === null &&
    issueId &&
    (await claimCarriedDeliveryBranch(db, {
      companyId: agent.companyId,
      issueId,
      executionWorkspaceId: persistedExecutionWorkspace.id,
      branch: priorOwnRowDeliveryBranch,
    }))
  ) {
    persistedExecutionWorkspace = { ...persistedExecutionWorkspace, branchName: priorOwnRowDeliveryBranch };
  }

  await workspaceOperationRecorder.attachExecutionWorkspaceId(persistedExecutionWorkspace?.id ?? null);
  await recordWorkspaceConfigFreshnessOperation({
    recorder: workspaceOperationRecorder,
    runId: run.id,
    decision: workspaceConfigFreshness,
    hasExistingWorkspace: Boolean(reusableExistingExecutionWorkspace),
    reuseRequested: requestedShouldReuseExisting,
    workspaceReused: Boolean(reusedExecutionWorkspace),
    configSnapshotRefreshed: resolvedWorkspaceReusePolicy.shouldRefreshWorkspaceConfigSnapshot,
    previousWorkspaceId: workspaceReuseRequest.requestedExecutionWorkspaceId,
    activeWorkspaceId: persistedExecutionWorkspace?.id ?? null,
  });
  if (
    reusableExistingExecutionWorkspace &&
    persistedExecutionWorkspace &&
    reusableExistingExecutionWorkspace.id !== persistedExecutionWorkspace.id &&
    reusableExistingExecutionWorkspace.status === "active"
  ) {
    await executionWorkspacesSvc.update(reusableExistingExecutionWorkspace.id, {
      status: "idle",
      cleanupReason: null,
    });
  }
  const nextIssueWorkspaceMode = persistedExecutionWorkspace
    ? issueExecutionWorkspaceModeForPersistedWorkspace(persistedExecutionWorkspace.mode)
    : null;
  // Upstream #12901/#12904: a warm, lease-reusing sandbox keeps the issue on one workspace
  // across turns. Always false for local and SSH environments.
  const warmReusableExecutionWorkspace =
    input.selectedEnvironmentForConfig?.driver === "sandbox" &&
    selectedEnvironmentConfigForFingerprint.reuseLease === true &&
    selectedEnvironmentConfigForFingerprint.runnerLifecycleMode === "warm";
  // Upstream #13655 (43acbcc39): native provider checkpoints bind to the workspace row,
  // including ordinary local shared workspaces. Persist that binding independently of the
  // opt-in isolated-workspace UI, just as warm sandbox continuity already does.
  const nativeSharedWorkspace = agent.adapterType === "paperclip_runner" &&
    input.effectiveExecutionWorkspaceMode === "shared_workspace";
  const shouldSwitchIssueToExistingWorkspace =
    issueRef?.executionWorkspacePreference === "reuse_existing" ||
    input.effectiveExecutionWorkspaceMode === "isolated_workspace" ||
    input.effectiveExecutionWorkspaceMode === "operator_branch" ||
    warmReusableExecutionWorkspace || nativeSharedWorkspace;
  // SUP-16886: a card pinned to `agent_default` resolves to the agent home and must
  // never carry a `projectWorkspaceId` (the create boundary, SUP-16608, normalizes
  // the pair away with `agent_default` winning; the issues PATCH boundary heals it).
  // Provisioning is the third writer and the one that re-minted the pair on every
  // re-provision: it must neither mint a project workspace on such a card nor leave
  // a stored bricked pair in place. `agent_default` wins, so the issue-row binding
  // is null for these cards and a stored pair is cleared in this same system write.
  const issuePrefersAgentDefault = issueRef?.executionWorkspacePreference === "agent_default";
  const issueProjectWorkspaceIdForBinding = issuePrefersAgentDefault
    ? null
    : resolvedProjectWorkspaceId;
  const nextIssuePatch: Record<string, unknown> = {};
  const postAttachIssuePatch: {
    executionWorkspaceId?: string;
    executionWorkspacePreference?: string;
    executionWorkspaceSettings?: Record<string, unknown>;
    projectWorkspaceId?: string | null;
  } | null = persistedExecutionWorkspace ? {} : null;
  // The issue's binding as this run last wrote it, so the post-realization re-bind below
  // writes only what changed.
  let issueExecutionWorkspaceIdForRun = issueRef?.executionWorkspaceId ?? null;
  let issueProjectWorkspaceIdForRun = issueRef?.projectWorkspaceId ?? null;
  let issueExecutionWorkspacePreferenceForRun = issueRef?.executionWorkspacePreference ?? null;
  let issueExecutionWorkspaceModeForRun: unknown = input.issueExecutionWorkspaceSettings?.mode ?? null;

  if (issueId && persistedExecutionWorkspace && !input.skipIssueBinding) {
    if (issueRef?.executionWorkspaceId !== persistedExecutionWorkspace.id) {
      nextIssuePatch.executionWorkspaceId = persistedExecutionWorkspace.id;
      postAttachIssuePatch!.executionWorkspaceId = persistedExecutionWorkspace.id;
    }
    if (issuePrefersAgentDefault && issueRef?.projectWorkspaceId) {
      // Heal a stored bricked pair in the same system write that would otherwise
      // re-mint it: agent_default wins, so the project workspace binding is dropped.
      nextIssuePatch.projectWorkspaceId = null;
      postAttachIssuePatch!.projectWorkspaceId = null;
    } else if (
      issueProjectWorkspaceIdForBinding &&
      issueRef?.projectWorkspaceId !== issueProjectWorkspaceIdForBinding
    ) {
      nextIssuePatch.projectWorkspaceId = issueProjectWorkspaceIdForBinding;
      postAttachIssuePatch!.projectWorkspaceId = issueProjectWorkspaceIdForBinding;
    }
    if (shouldSwitchIssueToExistingWorkspace) {
      nextIssuePatch.executionWorkspacePreference = "reuse_existing";
      postAttachIssuePatch!.executionWorkspacePreference = "reuse_existing";
      const patchedSettings = {
        ...(input.issueExecutionWorkspaceSettings ?? {}),
        mode: nextIssueWorkspaceMode,
      };
      nextIssuePatch.executionWorkspaceSettings = patchedSettings;
      postAttachIssuePatch!.executionWorkspaceSettings = patchedSettings;
    }
    if (Object.keys(nextIssuePatch).length > 0) {
      // This binding is produced BY the project's own policy, not supplied by an
      // operator, so it must not trip the allowIssueOverride guard — otherwise an
      // `allowIssueOverride: false` project could never provision any issue at all
      // (SUP-13058).
      // Ported from upstream #13442 (slice 2d): the tenancy guard narrows this UPDATE's WHERE
      // to the agent's company. The fork extracted this block out of heartbeat.ts, so the fold's
      // merge could not carry upstream's change here -- it lands in a file neither parent
      // conflicts on and would otherwise be dropped in silence.
      // NOT ported: upstream also passes `{ bindRuntimeSharedWorkspace: (warmReusableExecutionWorkspace
      // || nativeSharedWorkspace)
      // && workspace.mode === "shared_workspace" }`. That option THROWS `unprocessable` unless the
      // issue's stored executionWorkspacePreference is already "reuse_existing" AND its
      // executionWorkspaceSettings.mode is "shared_workspace", which the fork's patch path does not
      // guarantee at this point. It only matters when enableIsolatedWorkspaces is OFF (it is ON in
      // prod), so it is deferred to an operator ruling rather than guessed at.
      await issuesSvc.update(issueId, {
        ...nextIssuePatch,
        systemWorkspaceBinding: true,
        companyGuard: agent.companyId,
      });
      issueExecutionWorkspaceIdForRun = persistedExecutionWorkspace.id;
      issueProjectWorkspaceIdForRun = issueProjectWorkspaceIdForBinding ?? issueProjectWorkspaceIdForRun;
      if (shouldSwitchIssueToExistingWorkspace) {
        issueExecutionWorkspacePreferenceForRun = "reuse_existing";
        issueExecutionWorkspaceModeForRun = nextIssueWorkspaceMode;
      }
    }
  }

  // Upstream's second bindIssueToPersistedExecutionWorkspace call, made after environment
  // realization: a sandbox realization may materialize or replace the durable workspace after
  // this provisioning boundary. It compares against what this run already wrote rather than
  // issueRef, so it is a no-op whenever realization kept the provisioned row (every local and
  // SSH run).
  const bindIssueToRealizedExecutionWorkspace = async (workspace: ExecutionWorkspace | null) => {
    if (!issueId || !workspace || input.skipIssueBinding) return;
    const realizedIssueWorkspaceMode = issueExecutionWorkspaceModeForPersistedWorkspace(workspace.mode);
    const realizedIssuePatch: Record<string, unknown> = {};
    if (issueExecutionWorkspaceIdForRun !== workspace.id) {
      realizedIssuePatch.executionWorkspaceId = workspace.id;
    }
    if (issueProjectWorkspaceIdForBinding && issueProjectWorkspaceIdForRun !== issueProjectWorkspaceIdForBinding) {
      realizedIssuePatch.projectWorkspaceId = issueProjectWorkspaceIdForBinding;
    }
    if (
      shouldSwitchIssueToExistingWorkspace &&
      (issueExecutionWorkspacePreferenceForRun !== "reuse_existing" ||
        issueExecutionWorkspaceModeForRun !== realizedIssueWorkspaceMode)
    ) {
      realizedIssuePatch.executionWorkspacePreference = "reuse_existing";
      realizedIssuePatch.executionWorkspaceSettings = {
        ...(input.issueExecutionWorkspaceSettings ?? {}),
        mode: realizedIssueWorkspaceMode,
      };
    }
    if (Object.keys(realizedIssuePatch).length === 0) return;
    // Same system-binding marker as the bind above (SUP-13058).
    await issuesSvc.update(issueId, { ...realizedIssuePatch, systemWorkspaceBinding: true });
    issueExecutionWorkspaceIdForRun = workspace.id;
    issueProjectWorkspaceIdForRun = issueProjectWorkspaceIdForBinding ?? issueProjectWorkspaceIdForRun;
    if (shouldSwitchIssueToExistingWorkspace) {
      issueExecutionWorkspacePreferenceForRun = "reuse_existing";
      issueExecutionWorkspaceModeForRun = realizedIssueWorkspaceMode;
    }
  };

  const {
    previousSessionParams,
    resetTaskSession,
    sessionResetReason,
    sessionConfigFreshness,
    sessionConfigMetadata,
  } = await input.resolveSessionConfig({
    persistedExecutionWorkspace,
    postAttachIssuePatch,
  });

  if (persistedExecutionWorkspace) {
    input.context.executionWorkspaceId = persistedExecutionWorkspace.id;
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: input.context,
        updatedAt: new Date(),
      })
      .where(eq(heartbeatRuns.id, run.id));
  }

  return {
    kind: "provisioned",
    executionWorkspace,
    // The full resolved anchor+referenced workspace, not just the realized
    // execution workspace. Run preparation needs `workspaceHints` and the
    // referenced-project set off this, and rebuilding it from
    // `executionWorkspace` alone silently drops both.
    resolvedWorkspace,
    persistedExecutionWorkspace,
    resolvedProjectId,
    resolvedProjectWorkspaceId,
    requestedShouldReuseExisting,
    requestedReusableExecutionWorkspaceConfig,
    reusableExistingExecutionWorkspace,
    hostExecutionWorkspaceConfig,
    workspaceConfigFreshness,
    sessionConfigMetadata,
    latestWorkspaceConfigMetadata,
    resolvedWorkspaceReusePolicy,
    reusedExecutionWorkspace,
    workspaceOperationRecorder,
    workspaceReuseRequest,
    resetTaskSession,
    sessionResetReason,
    sessionConfigFreshness,
    previousSessionParams,
    bindIssueToRealizedExecutionWorkspace,
  };
}
