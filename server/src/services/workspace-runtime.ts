import { withoutServerEnvironmentMarker } from "@paperclipai/adapter-utils/remote-command-environment";
import { logger } from "../middleware/logger.js";
import { formatCommandForDisplay } from "./workspace-command-display.js";
import { notifyStatusCardIssueChange } from "./status-card-notifications.js";
import { insertIssueComment } from "./issue-comment-writes.js";
import { restoreGitWorkspaceContents } from "./git-workspace-contents.js";
import { savedGitWorkspaceRestoration, ensureSavedGitCommit, GitCacheRestorationFailure } from "./git-workspace-restoration.js";
import { applyGitRestorePointToWorktree, ensureGitRestorePointCommit } from "./git-restore-point-storage.js";
import { getStorageService } from "../storage/index.js";
import type { StorageService } from "../storage/types.js";
import { sanitizeRuntimeServiceBaseEnv } from "./runtime-service-env.js";
import { hostCommandsRestricted, hostWorkspaceCommandUnavailable, permittedHostFolder } from "./managed-sandbox-host-floor.js";
import { verifiedRecordedIsolatedRemoteSource } from "./isolated-remote-workspace-source.js";
import { ownerFolderOf, withServerGit, ifGitFails, ifGitGivesNoResult, throwIfRepositoryUnavailable } from "@paperclipai/adapter-utils/server-git";
import { withServerGitNetwork } from "@paperclipai/adapter-utils/server-git-network";
import { serverGit } from "./server-git.js";
import { ownTaskRepository, prepareTaskRepository } from "./task-repository-preparation.js";
import { assertCurrentWorkspaceSourceHeld, workspaceSourceIdentities, withWorkspaceSourceLocks } from "./workspace-source-lock.js";
import { localWorkspaceSourcePaths } from "./execution-workspace-source-roots.js";
import { deleteReclaimedSummaryWorkspaceRow, isSummaryNonGitWorkspacePath, summaryNonGitReclaimAllowed } from "./summary-non-git-path.js";
export { sanitizeRuntimeServiceBaseEnv } from "./runtime-service-env.js";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AdapterRuntimeServiceReport } from "@paperclipai/adapter-utils";
import type { Db } from "@paperclipai/db";
import {
  executionWorkspaces,
  heartbeatRuns,
  issueComments,
  issues,
  MIGRATIONS_FOLDER,
  projectWorkspaces,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import {
  ISSUE_COMMENT_METADATA_TEXT_MAX_LENGTH,
  DEFAULT_TAILSCALE_HTTPS_EXPOSURE,
  readRemoteWorkspaceAuthority,
  deriveViteHmrPort,
  forceLoopbackBindInCommand,
  isRuntimeExposureAppPort,
  listWorkspaceServiceCommandDefinitions,
  RUNTIME_EXPOSURE_BIND_HOST,
  RUNTIME_EXPOSURE_BIND_MODE,
  rewriteUrlHostToLoopback,
  readRuntimeExposureIntent,
  resolveDeclaredRuntimeExposureConfig,
  type RuntimeExposureConfigInput,
  type RuntimeExposureIntent,
  type RuntimeExposureStatus,
  type GitWorktreeBranchAncestryVerdict,
  type GitWorktreeBranchIncoherenceEvidence as SharedGitWorktreeBranchIncoherenceEvidence,
  type GitWorktreeInProgressOperation,
  type IssueCommentMetadata,
  type IssueCommentPresentation,
  type WorkspaceOperationPhase,
  type WorkspaceRuntimeDesiredState,
  type WorkspaceRuntimeServiceStateMap,
} from "@paperclipai/shared";
import { and, desc, eq, gte, inArray, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { asNumber, asString, defaultPathForPlatform, parseObject, renderTemplate, resolveCommandForLogs } from "../adapters/utils.js";
import { conflict, unprocessable } from "../errors.js";
import { registerIdleLocalWorkProbe, type IdleLocalWork } from "./idle-local-work.js";
import { withExecutionWorkspaceLifecycleLock } from "./execution-workspace-lifecycle-lock.js";
import { resolveHomeAwarePath, resolvePaperclipInstanceRoot } from "../home-paths.js";
import {
  ensureSharedGroupOwnership,
  ensureSharedGroupTraversalPath,
  type EnsureSharedGroupOwnershipOptions,
  type SharedGroupRepairOutcome,
} from "./shared-group-ownership.js";
import { resolveWorktreeSchemaLineage } from "@paperclipai/shared/worktree-initialization-identity";
import {
  isVerifiedWorktreeSeedManifest,
  type WorktreeInitializationExpectation,
} from "@paperclipai/shared/worktree-initialization-manifest";
import { resolveWorktreeStateDir } from "../dev-runner-worktree.js";
import {
  readWorktreeInitializationKey,
  readWorktreeSeedManifestStatus,
  readWorktreeStateInstanceId,
  readWorktreeStateManifest,
} from "../worktree-seed-manifest.js";
import {
  buildManagedWorkspaceGuestEnv,
  logManagedWorkspaceReadinessRejection,
  probeManagedWorkspaceHandoffSubjects,
  probeManagedWorkspaceReadiness,
  resolveManagedWorkspaceIdentity,
  shouldBlockPublicationOnReadiness,
  waitForManagedWorkspaceReadiness,
} from "./managed-workspace-identity.js";
import {
  createLocalServiceKey,
  findLocalServiceRegistryRecordByRuntimeServiceId,
  findAdoptableLocalService,
  isLocalServiceProcessOwnedBy,
  isLocalServiceProcessInWorkspace,
  openLocalServiceLogFile,
  readLocalServiceProcessCwd,
  readLocalServiceProcessGroupId,
  readLocalServicePortOwner,
  removeLocalServiceRegistryRecord,
  terminateLocalService,
  touchLocalServiceRegistryRecord,
  writeLocalServiceRegistryRecord,
} from "./local-service-supervisor.js";
import { workspaceOperationService, type WorkspaceOperationRecorder } from "./workspace-operations.js";
import { executionWorkspaceService, readExecutionWorkspaceConfig, type ExecutionWorkspaceBranchReconcileMode } from "./execution-workspaces.js";
import { isRuntimeOwnedGitBranch } from "./execution-workspace-branch-ownership.js";
import { isProtectedDeliveryBranch } from "./execution-workspace-policy.js";
import { logActivity } from "./activity-log.js";
import {
  buildDivergenceAlertText,
  clearDivergenceRecord,
  observeDivergedRefusal,
  resolveDivergenceAlertThresholdMs,
  type BaseRepoDivergenceAlert,
} from "./base-repo-divergence-alert.js";
import {
  BaseRepoIdentityUnresolved,
  BaseRepoResetLeaseMismatch,
  BaseRepoResetLeaseTimeout,
  assertLease,
  withBaseRepoResetLease,
  type BaseRepoResetLease,
} from "./base-repo-reset-lease.js";
import { readProjectWorkspaceRuntimeConfig } from "./project-workspace-runtime-config.js";
import {
  WORKSPACE_GIT_SCAN_ERROR_CODES,
  WorkspaceGitScanError,
  workspaceGitOperationScheduler,
} from "./workspace-git-operation-scheduler.js";
import { checkWorkspaceDiskHeadroom } from "./workspace-disk-headroom.js";
import { classifyGitCloneFailure } from "./git-connection-failure.js";
import { readWorkspaceBaseRefDiagnostic, type WorkspaceBaseRefDiagnostic } from "./workspace-base-ref-diagnostics.js";
import {
  MANAGED_GIT_WORKTREE_REASON_CODES,
  readManagedGitInspectionDiagnostic,
  type ManagedGitInspectionDiagnostic,
} from "./workspace-validation-diagnostics.js";
import {
  cleanupWorktreeInstanceArtifacts,
  deriveWorktreeInstanceId,
  readWorktreeInstancePointer,
  WORKTREE_INSTANCE_ROOT_METADATA_KEY,
  type WorktreeInstancePointer,
} from "./workspace-instance-cleanup.js";

const execFileAsync = promisify(execFile);
import { UnixBrokerClient, type BrokerClient } from "./runtime-exposure/broker-client.js";
import {
  deprovisionExposure,
  provisionExposure,
  reserveExposure,
  type ExposureManagerDeps,
} from "./runtime-exposure/exposure-manager.js";
import { diagnoseRuntimeListenerBinds, readListenerBindFacts } from "./runtime-exposure/loopback-listener.js";
import { allocateExposurePortPair } from "./runtime-exposure/port-pair.js";
import {
  buildExposureReservationLedger,
  collectRowExposurePorts,
  describeExposureReservationDrift,
  ExposurePortOwnershipConflictError,
  ExposurePortPairClaims,
  findExposurePairConflict,
  findExposureReservationDrift,
  isExposureAdoptionPermitted,
  type BrokerMappingSnapshot,
  type ExposureOwnerIdentity,
  type ExposureReservationLedger,
  type InMemoryExposureSnapshot,
  type PersistedExposureRowSnapshot,
} from "./runtime-exposure/port-reservation.js";
import { resolveTailscaleDnsName } from "./runtime-exposure/tailscale-hostname.js";
import { collectNestedRepositoryWorktrees, releaseNestedRepositoryWorktrees } from "./nested-repository-worktrees.js";

export function resolveShell(): string {
  const fallback = process.platform === "win32" ? "sh" : "/bin/sh";
  const shell = process.env.SHELL?.trim();
  if (!shell) return fallback;
  if (path.isAbsolute(shell) && !existsSync(shell)) return fallback;
  return shell;
}

/**
 * A read-only referenced (mentioned) project workspace carried alongside the anchor. Additive and
 * backward-compatible: it defaults to an empty array. Additional workspaces never get git-worktree
 * realization; the anchor keeps the single scalar realization path.
 */
export interface ExecutionWorkspaceAdditionalInput {
  cwd: string;
  projectId: string;
  workspaceId: string | null;
  repoUrl: string | null;
  repoRef: string | null;
}

export interface ExecutionWorkspaceInput {
  providerBinding?: import("@paperclipai/shared").WorkspaceProviderBinding;
  baseCwd: string;
  source: "project_primary" | "task_session" | "agent_home";
  projectId: string | null;
  workspaceId: string | null;
  repoUrl: string | null;
  repoRef: string | null;
  additionalWorkspaces?: ExecutionWorkspaceAdditionalInput[];
}

/**
 * A prepared credential-bearing git invocation for one remote URL, or null to keep ambient
 * behavior. Structurally compatible with the provider built by `git-credentials.ts` — this
 * module deliberately takes prepared invocations rather than tokens, so it never imports the
 * secrets layer and test fakes stay trivial.
 */
export type GitRemoteAuthInvocation = {
  configArgs: string[];
  env: Record<string, string>;
  source?: string;
  secretName?: string | null;
};

export type GitRemoteAuthProvider = (remoteUrl: string) => Promise<GitRemoteAuthInvocation | null>;

export interface ExecutionWorkspaceIssueRef {
  id: string;
  identifier: string | null;
  title: string | null;
  workMode?: string | null;
}

export interface ExecutionWorkspaceAgentRef {
  id: string | null;
  name: string;
  companyId: string;
}

export interface RealizedExecutionWorkspace extends ExecutionWorkspaceInput {
  strategy: "project_primary" | "git_worktree";
  cwd: string;
  branchName: string | null;
  worktreePath: string | null;
  warnings: string[];
  created: boolean;
  // Branch ownership, distinct from `created` (which reports a fresh worktree
  // checkout). True only when this realization created the branch ref itself;
  // attaching a worktree to a pre-existing branch keeps the branch
  // operator-owned. Persisted with versioned branch-ownership metadata, which
  // restore and terminal cleanup use to decide whether the branch may be
  // recreated or deleted.
  branchCreatedByRuntime: boolean;
  baseRefSha?: string | null;
  pendingForwardBranchReconcile?: PendingForwardBranchReconcile | null;
}

export class WorkspaceRuntimeValidationFailure extends Error {
  code = "workspace_validation_failed" as const;
  resultJson: Record<string, unknown>;

  constructor(message: string, resultJson: Record<string, unknown>) {
    super(message);
    this.name = "WorkspaceRuntimeValidationFailure";
    this.resultJson = resultJson;
  }
}

export interface RuntimeServiceRef {
  id: string;
  companyId: string;
  projectId: string | null;
  projectWorkspaceId: string | null;
  executionWorkspaceId: string | null;
  issueId: string | null;
  serviceName: string;
  status: "provisioning" | "starting" | "running" | "stopped" | "failed";
  lifecycle: "shared" | "ephemeral";
  scopeType: "project_workspace" | "execution_workspace" | "run" | "agent";
  scopeId: string | null;
  reuseKey: string | null;
  command: string | null;
  cwd: string | null;
  port: number | null;
  url: string | null;
  provider: "local_process" | "adapter_managed";
  providerRef: string | null;
  ownerAgentId: string | null;
  startedByRunId: string | null;
  lastUsedAt: string;
  startedAt: string;
  stoppedAt: string | null;
  stopPolicy: Record<string, unknown> | null;
  healthStatus: "unknown" | "healthy" | "unhealthy";
  exposure: RuntimeExposureStatus | null;
  reused: boolean;
}

interface RuntimeServiceRecord extends RuntimeServiceRef {
  db?: Db;
  child: ChildProcess | null;
  leaseRunIds: Set<string>;
  idleTimer: ReturnType<typeof globalThis.setTimeout> | null;
  envFingerprint: string;
  serviceKey: string;
  profileKind: string;
  processGroupId: number | null;
  /** Server-private broker lease handle; never returned by toRuntimeServiceRef. */
  exposureHandle: string | null;
  /** Loopback URL used for backend readiness/adoption; never serialized. */
  backendUrl: string | null;
  exposureConfig: RuntimeExposureConfigInput | null;
}

type LocalRuntimeServiceStart = {
  record: RuntimeServiceRecord;
  readiness: Promise<void>;
};

type PendingRuntimeServiceReadiness = LocalRuntimeServiceStart & {
  service: Record<string, unknown>;
};

type StoppedRuntimeServiceReuseCandidate = {
  id: string;
  port: number | null;
};

const runtimeServicesById = new Map<string, RuntimeServiceRecord>();
const runtimeServicesByReuseKey = new Map<string, string>();
const runtimeServiceLeasesByRun = new Map<string, string[]>();
const runtimeProvisionByWorkspace = new Map<string, Promise<void>>();
/**
 * In-process lock for `provisionExecutionWorktree`, keyed by the resolved
 * worktree path. Two agents woken onto one issue both install into the same
 * checkout; without this they race `pnpm install` (`ERR_PNPM_ENOTEMPTY`).
 * Held only across the provision command, never across the agent run.
 */
const executionWorktreeProvisionByPath = new Map<string, Promise<void>>();
const runtimeControlStartByOwner = new Map<string, Promise<void>>();
const runtimeReplacementClaimsByReuseKey = new Map<string, number>();
const quarantinedRuntimeExposurePorts = new Set<number>();
/**
 * Pair-atomic in-process claims for exposure allocations that have not bound a
 * listener yet. Separate from `inFlightAllocatedPorts` (single ports, non-exposed
 * runtimes) because an exposure claim must cover the app port and its HMR
 * companion together or not at all.
 */
const exposurePortPairClaims = new ExposurePortPairClaims();
let runtimeReconstructionComplete = false;
let runtimeStopsInFlight = 0;
let runtimeReconstructionEpoch = 0;
let runtimeReconciliation: ReturnType<typeof reconstructRuntimeServices> | null = null;

/** Read owner memory only. Durable stopped rows do not describe a surviving
 * registry process, an allocation being published, or unfinished exposure cleanup. */
export function readWorkspaceRuntimeIdleWork(): IdleLocalWork {
  if (!runtimeReconstructionComplete || runtimeReconciliation !== null) return "unknown";
  return runtimeStopsInFlight || runtimeServicesById.size || runtimeProvisionByWorkspace.size || runtimeControlStartByOwner.size
    || runtimeReplacementClaimsByReuseKey.size || quarantinedRuntimeExposurePorts.size
    || exposurePortPairClaims.activePorts().size
    || [...inFlightAllocatedPorts.values()].some(until => until > Date.now()) ? "present" : "none";
}
// This registry and its probe share the application process lifetime, like the
// native-session owner. Stopping one resource must not unregister its siblings.
registerIdleLocalWorkProbe(readWorkspaceRuntimeIdleWork);
/**
 * Execution-workspace statuses that still hold an exclusive lease. `archived`
 * is the only terminal state; everything else — including `idle` — is a lane an
 * operator or agent can still return to, so its port pair stays reserved.
 */
const OPEN_EXECUTION_WORKSPACE_LEASE_STATUSES = ["active", "idle", "in_review"] as const;
const DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES = 256 * 1024;
export const WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS = 32;
const ACTIVE_RUNTIME_PORT_RESERVATION_STATUSES = ["provisioning", "starting", "running"] as const;
const DEFAULT_TAILSCALE_BROKER_SOCKET = "/run/paperclip-tailscale-broker/broker.sock";

class RuntimeServicePortBindCollision extends Error {
  readonly port: number;
  /**
   * Who held the port when the collision was seen, captured at failure time.
   * Null when no owner remained (a transient racer that already released it).
   */
  readonly diagnosis: string | null;

  /**
   * True when the port is only a preference and the caller may re-allocate a
   * different one. Exposed runtimes always draw from the dedicated broker range,
   * so a collision on the assigned port is recoverable by taking the next pair.
   */
  readonly exposureReallocatable: boolean;

  constructor(port: number, diagnosis: string | null = null, exposureReallocatable = false) {
    super(
      `Runtime service could not bind allocated port ${port}` +
        (diagnosis ? ` (${diagnosis})` : ""),
    );
    this.name = "RuntimeServicePortBindCollision";
    this.port = port;
    this.diagnosis = diagnosis;
    this.exposureReallocatable = exposureReallocatable;
  }
}

export type WorkspaceRuntimeExposureDeps = ExposureManagerDeps & {
  resolveHostname: () => Promise<string>;
  isPortAvailable: (port: number) => Promise<boolean>;
  /**
   * Whether this host can actually broker HTTPS exposures right now. Gating the
   * automatic default on broker availability is what keeps a Paperclip install
   * without the host broker from failing every managed runtime start closed.
   * An explicit opt-in still bypasses this and fails loudly.
   */
  isBrokerAvailable: () => Promise<boolean>;
};

async function isLoopbackPortAvailable(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

function resolveTailscaleBrokerSocketPath(): string {
  return process.env.PAPERCLIP_TAILSCALE_BROKER_SOCKET?.trim() || DEFAULT_TAILSCALE_BROKER_SOCKET;
}

function defaultWorkspaceRuntimeExposureDeps(): WorkspaceRuntimeExposureDeps {
  const socketPath = resolveTailscaleBrokerSocketPath();
  const broker: BrokerClient = new UnixBrokerClient({ socketPath });
  return {
    broker,
    resolveHostname: () => resolveTailscaleDnsName(),
    isPortAvailable: isLoopbackPortAvailable,
    isBrokerAvailable: async () => {
      try {
        // Presence of the socket, not a probe request: availability is checked
        // on every managed start, and an unauthenticated connect storm against
        // the broker would be its own problem.
        const stats = await fs.stat(socketPath);
        return stats.isSocket();
      } catch {
        return false;
      }
    },
    probeHealth: async (url) => {
      try {
        const response = await fetch(url, {
          redirect: "error",
          signal: AbortSignal.timeout(5_000),
        });
        return response.ok;
      } catch {
        return false;
      }
    },
    now: () => new Date().toISOString(),
    diagnoseListenerBinds: diagnoseRuntimeListenerBinds,
  };
}

let workspaceRuntimeExposureDeps = defaultWorkspaceRuntimeExposureDeps();

/** Test-only seam; resetRuntimeServicesForTests restores production defaults. */
export function setWorkspaceRuntimeExposureDepsForTests(deps: WorkspaceRuntimeExposureDeps) {
  workspaceRuntimeExposureDeps = deps;
}

/**
 * Deployment-level switch for the automatic default (PAP-17158).
 *
 *  - `auto` (default): eligible Paperclip-managed worktree runtimes get
 *    `tailscale_https` without any project template or UI caller supplying an
 *    exposure block, provided the host broker is available.
 *  - `off`: no automatic default. Explicit opt-ins still work.
 *  - `force`: default even when the broker socket is missing, so a
 *    misconfigured host fails closed and loudly instead of silently serving
 *    plain HTTP. Intended for deployments that require HTTPS previews.
 */
export type ManagedRuntimeHttpsMode = "auto" | "off" | "force";

export function resolveManagedRuntimeHttpsMode(): ManagedRuntimeHttpsMode {
  const raw = process.env.PAPERCLIP_MANAGED_RUNTIME_HTTPS?.trim().toLowerCase();
  if (raw === "off" || raw === "false" || raw === "0") return "off";
  if (raw === "force") return "force";
  return "auto";
}

/**
 * Whether a service would be defaulted to HTTPS if it declared nothing.
 *
 * Intentionally narrow: only the Paperclip-managed dev runtime. Unmanaged and
 * custom external services are left exactly as they are, because the broker
 * only publishes allowlisted loopback ports it can prove Paperclip owns and we
 * do not want to relocate a service somebody else addresses by port.
 *
 * A *pinned* port is still a candidate. The pre-feature Paperclip App template
 * hard-codes `port: 45439`, which the broker's dedicated allowlist can never
 * publish, so defaulting it to HTTPS necessarily relocates it into the
 * dedicated range. "Keep existing runtime ports when safe" is honored one layer
 * down, by preferring the current port when it already *is* an allowlisted app
 * port with a free HMR companion.
 */
function isManagedHttpsDefaultCandidate(input: {
  serviceName: string;
  command: string | null;
}): boolean {
  return isPaperclipDevRuntimeService(input);
}

export type ResolvedRuntimeServiceExposure = {
  config: RuntimeExposureConfigInput;
  /**
   * `declared` — the project template or UI caller asked for HTTPS.
   * `default` — the server applied the automatic default (PAP-17158).
   *
   * The distinction matters for port handling: a declared opt-in on a pinned
   * port is an operator misconfiguration and fails loudly, while the automatic
   * default is allowed to relocate a legacy pinned port into the dedicated
   * exposure range.
   */
  origin: "declared" | "default";
};

/**
 * Resolve the exposure config for one runtime service start.
 *
 * Precedence: deliberate opt-out → explicit opt-in → automatic default for
 * eligible managed runtimes → none.
 */
async function resolveRuntimeServiceExposure(input: {
  service: Record<string, unknown>;
  serviceName: string;
  command: string | null;
}): Promise<ResolvedRuntimeServiceExposure | null> {
  const expose = parseObject(input.service.expose);
  const intent = readRuntimeExposureIntent(expose);
  if (intent === "disabled") return null;
  // An explicit opt-in is honored verbatim and is never gated on broker
  // availability: the operator asked for HTTPS, so a missing broker must fail
  // the start rather than silently downgrade it to HTTP.
  if (intent === "enabled") {
    const declared = resolveDeclaredRuntimeExposureConfig(expose);
    return declared ? { config: declared, origin: "declared" } : null;
  }

  const mode = resolveManagedRuntimeHttpsMode();
  if (mode === "off") return null;
  if (!isManagedHttpsDefaultCandidate({ serviceName: input.serviceName, command: input.command })) {
    return null;
  }
  if (mode !== "force" && !(await workspaceRuntimeExposureDeps.isBrokerAvailable())) return null;
  return { config: DEFAULT_TAILSCALE_HTTPS_EXPOSURE, origin: "default" };
}

/**
 * Whether any entry in a start batch will take the HTTPS exposure path.
 *
 * Reads the service name and command straight off the raw config entry rather
 * than resolving the full reuse identity: templates never rewrite a service
 * name, and the substrings `isPaperclipDevRuntimeService` matches survive
 * rendering, so this agrees with the per-service decision made during spawn.
 */
async function anyRuntimeServiceUsesHttpsExposure(
  services: Record<string, unknown>[],
): Promise<boolean> {
  for (const service of services) {
    const resolved = await resolveRuntimeServiceExposure({
      service,
      serviceName: asString(service.name, "service"),
      command: asString(service.command, ""),
    });
    if (resolved) return true;
  }
  return false;
}

type ProcessOutputCapture = {
  text: string;
  truncated: boolean;
  totalBytes: number;
};

type ProcessOutputAccumulator = {
  append(chunk: string): void;
  finish(): ProcessOutputCapture;
};

/**
 * Drops in-memory runtime state between tests.
 *
 * By default the spawned backend processes are deliberately left running: the
 * startup-reconciliation suites use this to simulate a Paperclip restart, where
 * the point is that a live backend survives and has to be adopted.
 *
 * Suites that spawn real backends and do *not* need that must pass
 * `terminateProcesses` — otherwise every test leaks a listener that keeps
 * squatting a port in the dedicated exposure range for the life of the host.
 * Termination runs before the exposure deps are restored so the suite's own
 * broker fake handles the removal rather than the real host broker.
 */
export async function resetRuntimeServicesForTests(
  opts: { terminateProcesses?: boolean; simulateSupervisorExit?: boolean } = {},
) {
  runtimeReconstructionComplete = false;
  runtimeReconstructionEpoch += 1;
  if (opts.terminateProcesses) {
    for (const serviceId of [...runtimeServicesById.keys()]) {
      await stopRuntimeService(serviceId).catch(() => undefined);
    }
  }
  for (const record of runtimeServicesById.values()) {
    clearIdleTimer(record);
    if (opts.simulateSupervisorExit) {
      // A real supervisor exit closes its side of every inherited pipe. Tests
      // use this to prove surviving request-logging services do not depend on
      // Paperclip keeping an anonymous stdio peer alive.
      record.child?.stdout?.destroy();
      record.child?.stderr?.destroy();
    }
  }
  runtimeServicesById.clear();
  runtimeServicesByReuseKey.clear();
  runtimeServiceLeasesByRun.clear();
  runtimeProvisionByWorkspace.clear();
  executionWorktreeProvisionByPath.clear();
  runtimeControlStartByOwner.clear();
  runtimeReplacementClaimsByReuseKey.clear();
  quarantinedRuntimeExposurePorts.clear();
  exposurePortPairClaims.clear();
  workspaceRuntimeExposureDeps = defaultWorkspaceRuntimeExposureDeps();
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(rec[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

type WorkspaceLinkMismatch = {
  packageName: string;
  expectedPath: string;
  actualPath: string | null;
};

function readJsonFile(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

function findWorkspaceRoot(startCwd: string) {
  let current = path.resolve(startCwd);
  while (true) {
    if (existsSync(path.join(current, "pnpm-workspace.yaml"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function isLinkedGitWorktreeCheckout(rootDir: string) {
  const gitMetadataPath = path.join(rootDir, ".git");
  if (!existsSync(gitMetadataPath)) return false;

  const stat = lstatSync(gitMetadataPath);
  if (!stat.isFile()) return false;

  return readFileSync(gitMetadataPath, "utf8").trimStart().startsWith("gitdir:");
}

function discoverWorkspacePackagePaths(rootDir: string): Map<string, string> {
  const packagePaths = new Map<string, string>();
  const ignoredDirNames = new Set([".git", ".paperclip", "dist", "node_modules"]);

  function visit(dirPath: string) {
    if (!existsSync(dirPath)) return;

    const packageJsonPath = path.join(dirPath, "package.json");
    if (existsSync(packageJsonPath)) {
      const packageJson = readJsonFile(packageJsonPath);
      if (typeof packageJson.name === "string" && packageJson.name.length > 0) {
        packagePaths.set(packageJson.name, dirPath);
      }
    }

    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (ignoredDirNames.has(entry.name)) continue;
      visit(path.join(dirPath, entry.name));
    }
  }

  visit(path.join(rootDir, "packages"));
  visit(path.join(rootDir, "server"));
  visit(path.join(rootDir, "ui"));
  visit(path.join(rootDir, "cli"));

  return packagePaths;
}

function findServerWorkspaceLinkMismatches(rootDir: string): WorkspaceLinkMismatch[] {
  const serverPackageJsonPath = path.join(rootDir, "server", "package.json");
  if (!existsSync(serverPackageJsonPath)) return [];

  const serverPackageJson = readJsonFile(serverPackageJsonPath);
  const dependencies = {
    ...(serverPackageJson.dependencies as Record<string, unknown> | undefined),
    ...(serverPackageJson.devDependencies as Record<string, unknown> | undefined),
  };
  const workspacePackagePaths = discoverWorkspacePackagePaths(rootDir);
  const mismatches: WorkspaceLinkMismatch[] = [];

  for (const [packageName, version] of Object.entries(dependencies)) {
    if (typeof version !== "string" || !version.startsWith("workspace:")) continue;

    const expectedPath = workspacePackagePaths.get(packageName);
    if (!expectedPath) continue;
    const normalizedExpectedPath = existsSync(expectedPath) ? path.resolve(realpathSync(expectedPath)) : path.resolve(expectedPath);

    const linkPath = path.join(rootDir, "server", "node_modules", ...packageName.split("/"));
    const actualPath = existsSync(linkPath) ? path.resolve(realpathSync(linkPath)) : null;
    if (actualPath === normalizedExpectedPath) continue;

    mismatches.push({
      packageName,
      expectedPath: normalizedExpectedPath,
      actualPath,
    });
  }

  return mismatches;
}

export async function ensureServerWorkspaceLinksCurrent(
  startCwd: string,
  opts?: {
    onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  },
) {
  const workspaceRoot = findWorkspaceRoot(startCwd);
  if (!workspaceRoot) return;
  if (!isLinkedGitWorktreeCheckout(workspaceRoot)) return;

  const mismatches = findServerWorkspaceLinkMismatches(workspaceRoot);
  if (mismatches.length === 0) return;

  if (opts?.onLog) {
    await opts.onLog("stdout", "[runtime] detected stale workspace package links for server; relinking dependencies...\n");
    for (const mismatch of mismatches) {
      await opts.onLog(
        "stdout",
        `[runtime]   ${mismatch.packageName}: ${mismatch.actualPath ?? "missing"} -> ${mismatch.expectedPath}\n`,
      );
    }
  }

  for (const mismatch of mismatches) {
    const linkPath = path.join(workspaceRoot, "server", "node_modules", ...mismatch.packageName.split("/"));
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.rm(linkPath, { recursive: true, force: true });
    await fs.symlink(mismatch.expectedPath, linkPath);
  }

  const remainingMismatches = findServerWorkspaceLinkMismatches(workspaceRoot);
  if (remainingMismatches.length === 0) return;

  throw new Error(
    `Workspace relink did not repair all server package links: ${remainingMismatches.map((item) => item.packageName).join(", ")}`,
  );
}

function stableRuntimeServiceId(input: {
  adapterType: string;
  runId: string;
  scopeType: RuntimeServiceRef["scopeType"];
  scopeId: string | null;
  serviceName: string;
  reportId: string | null;
  providerRef: string | null;
  reuseKey: string | null;
}) {
  if (input.reportId) return input.reportId;
  const digest = createHash("sha256")
    .update(
      stableStringify({
        adapterType: input.adapterType,
        runId: input.runId,
        scopeType: input.scopeType,
        scopeId: input.scopeId,
        serviceName: input.serviceName,
        providerRef: input.providerRef,
        reuseKey: input.reuseKey,
      }),
    )
    .digest("hex")
    .slice(0, 32);
  return `${input.adapterType}-${digest}`;
}

function toRuntimeServiceRef(record: RuntimeServiceRecord, overrides?: Partial<RuntimeServiceRef>): RuntimeServiceRef {
  return {
    id: record.id,
    companyId: record.companyId,
    projectId: record.projectId,
    projectWorkspaceId: record.projectWorkspaceId,
    executionWorkspaceId: record.executionWorkspaceId,
    issueId: record.issueId,
    serviceName: record.serviceName,
    status: record.status,
    lifecycle: record.lifecycle,
    scopeType: record.scopeType,
    scopeId: record.scopeId,
    reuseKey: record.reuseKey,
    command: record.command,
    cwd: record.cwd,
    port: record.port,
    url: record.url,
    provider: record.provider,
    providerRef: record.providerRef,
    ownerAgentId: record.ownerAgentId,
    startedByRunId: record.startedByRunId,
    lastUsedAt: record.lastUsedAt,
    startedAt: record.startedAt,
    stoppedAt: record.stoppedAt,
    stopPolicy: record.stopPolicy,
    exposure: record.exposure,
    healthStatus: record.healthStatus,
    reused: record.reused,
    ...overrides,
  };
}

function sanitizeSlugPart(value: string | null | undefined, fallback: string): string {
  const raw = (value ?? "").trim().toLowerCase();
  const normalized = raw
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return normalized.length > 0 ? normalized : fallback;
}

export function renderWorkspaceTemplate(template: string, input: {
  issue: ExecutionWorkspaceIssueRef | null;
  agent: ExecutionWorkspaceAgentRef;
  projectId: string | null;
  repoRef: string | null;
}) {
  const issueIdentifier = input.issue?.identifier ?? input.issue?.id ?? "issue";
  const slug = sanitizeSlugPart(input.issue?.title, sanitizeSlugPart(issueIdentifier, "issue"));
  return renderTemplate(template, {
    issue: {
      id: input.issue?.id ?? "",
      identifier: input.issue?.identifier ?? "",
      title: input.issue?.title ?? "",
    },
    agent: {
      id: input.agent.id ?? "",
      name: input.agent.name,
    },
    project: {
      id: input.projectId ?? "",
    },
    workspace: {
      repoRef: input.repoRef ?? "",
    },
    slug,
  });
}

export function sanitizeBranchName(value: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-/.]+|[-/.]+$/g, "")
    .slice(0, 120) || "paperclip-work";
}

function isAbsolutePath(value: string) {
  return path.isAbsolute(value) || value.startsWith("~");
}

function resolveConfiguredPath(value: string, baseDir: string): string {
  if (isAbsolutePath(value)) {
    return resolveHomeAwarePath(value);
  }
  return path.resolve(baseDir, value);
}

function trimToLastBytes(value: string, limit: number) {
  const byteLength = Buffer.byteLength(value, "utf8");
  if (byteLength <= limit) return value;
  return Buffer.from(value, "utf8").subarray(byteLength - limit).toString("utf8");
}

function createProcessOutputCapture(maxBytes: number): ProcessOutputAccumulator {
  const limit = Math.max(1, Math.trunc(maxBytes));
  let text = "";
  let truncated = false;
  let totalBytes = 0;

  return {
    append(chunk: string) {
      if (!chunk) return;
      totalBytes += Buffer.byteLength(chunk, "utf8");

      const combined = text + chunk;
      if (Buffer.byteLength(combined, "utf8") <= limit) {
        text = combined;
        return;
      }

      text = trimToLastBytes(combined, limit);
      truncated = true;
    },
    finish(): ProcessOutputCapture {
      if (!truncated) {
        return {
          text,
          truncated: false,
          totalBytes,
        };
      }
      return {
        text: `[output truncated to last ${limit} bytes; total ${totalBytes} bytes]\n${text}`,
        truncated: true,
        totalBytes,
      };
    },
  };
}

// Resolves the `git` binary to an absolute path so that spawning it never
// depends on `git` happening to be on the ambient PATH. Terminal-workspace
// cleanup (reaper + `git worktree remove`) must not strand worktrees on disk
// just because a reduced ambient PATH is missing the directory that holds git.
// Returns the bare command when git cannot be located, preserving the original
// spawn behavior (and its error) rather than hiding a real missing binary.
export async function resolveGitExecutable(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const ambient = await resolveCommandForLogs("git", cwd, env);
  if (ambient !== "git") return ambient;
  const widenedPath = [env.PATH ?? env.Path ?? "", defaultPathForPlatform()].filter(Boolean).join(path.delimiter);
  return await resolveCommandForLogs("git", cwd, { ...env, PATH: widenedPath });
}

async function startProcess(input: {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  /** Stops the child (SIGTERM, then SIGKILL 5 s later) and reports a failure after this long. */
  timeoutMs?: number;
}): Promise<{
  stdout: string;
  stderr: string;
  code: number | null;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutBytes: number;
  stderrBytes: number;
}> {
  const spawnEnv = input.env ?? process.env;
  const spawnCommand =
    input.command === "git" ? await resolveGitExecutable(input.cwd, spawnEnv) : input.command;
  const proc = await new Promise<{
    stdout: ProcessOutputAccumulator;
    stderr: ProcessOutputAccumulator;
    code: number | null;
  }>((resolve, reject) => {
    // A deadline-bound command runs in its own process group, so its hooks and
    // helpers stop with it instead of holding the output pipes open.
    const child = spawn(spawnCommand, input.args, {
      cwd: input.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: spawnEnv,
      detached: input.timeoutMs !== undefined && process.platform !== "win32",
    });
    const stdout = createProcessOutputCapture(input.maxStdoutBytes ?? DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES);
    const stderr = createProcessOutputCapture(input.maxStderrBytes ?? DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES);
    child.stdout?.on("data", (chunk) => {
      stdout.append(String(chunk));
    });
    child.stderr?.on("data", (chunk) => {
      stderr.append(String(chunk));
    });
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const signal = (name: NodeJS.Signals) => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, name);
        else child.kill(name);
      } catch { /* already exited */ }
    };
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      if (killTimer) clearTimeout(killTimer);
      if (timedOut) stderr.append(`\n${input.command} timed out after ${input.timeoutMs} ms`);
      resolve({ stdout, stderr, code: timedOut ? null : code });
    };
    const deadline = input.timeoutMs === undefined ? null : setTimeout(() => {
      timedOut = true;
      signal("SIGTERM");
      killTimer = setTimeout(() => signal("SIGKILL"), 5_000);
      killTimer.unref?.();
    }, input.timeoutMs);
    deadline?.unref?.();
    child.on("error", reject);
    child.on("close", finish);
    // After a deadline the group is signalled; do not wait for pipes a straggler may hold.
    child.on("exit", (code) => {
      if (!timedOut) return;
      // Git can exit while a helper that ignores SIGTERM keeps running; stop
      // the whole group now so nothing still writes when the queue moves on.
      signal("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(code);
    });
  });
  const stdout = proc.stdout.finish();
  const stderr = proc.stderr.finish();
  return {
    stdout: stdout.text,
    stderr: stderr.text,
    code: proc.code,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    stdoutBytes: stdout.totalBytes,
    stderrBytes: stderr.totalBytes,
  };
}

async function executeProcess(input: Parameters<typeof startProcess>[0] & { network?: boolean }): ReturnType<typeof startProcess> {
  if (input.command !== "git") return await startProcess(input);
  const prepare = input.network ? withServerGitNetwork : withServerGit;
  return await prepare({ args: input.args, cwd: input.cwd, env: input.env }, (args, env) => startProcess({ ...input, args, env }));
}

export async function runGit(
  args: string[],
  cwd: string,
  // `raw` returns stdout untrimmed. Required for `-z` output: a path name may
  // legally begin or end with whitespace, and trimming would silently rename it.
  opts?: {
    env?: NodeJS.ProcessEnv;
    network?: boolean;
    raw?: boolean;
    observe?: (result: Awaited<ReturnType<typeof executeProcess>>) => void;
  },
): Promise<string> {
  const proc = await executeProcess({
    command: "git",
    args,
    cwd,
    env: opts?.env,
    network: opts?.network,
  });
  opts?.observe?.(proc);
  if (proc.code !== 0) {
    throw Object.assign(new Error(proc.stderr.trim() || proc.stdout.trim() || `git ${args.join(" ")} failed`), { killed: proc.code === null });
  }
  // `executeProcess` caps stdout at DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES and keeps the
  // LAST bytes, prefixed with `[output truncated …]`. For a machine-read result that is a
  // silent catastrophe: the leading lines vanish and the diagnostic prefix fuses onto the
  // first surviving line, so a truncated listing parses as a plausible-but-partial answer.
  // A caller that cannot get the whole output must not act on part of it, so a truncated
  // result is refused here — at the single point every `runGit` caller funnels through —
  // instead of returning a partial stdout as if it were complete.
  if (proc.stdoutTruncated) {
    throw new Error(
      `git ${args.join(" ")} output was truncated to the last ${DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES} bytes of ${proc.stdoutBytes}; refusing to return a partial result`,
    );
  }
  return opts?.raw ? proc.stdout : proc.stdout.trim();
}

/**
 * Path names out of a NUL-separated git listing, exactly as git spelled them.
 *
 * `-z` exists because path names are bytes, not lines. Without it git C-quotes
 * anything awkward — `"apps/a\nb.sql"`, quotes and escape included — and a name
 * read that way matches nothing. Splitting on newlines and trimming each value
 * loses the same names a second way: a path may contain a newline, and may begin
 * or end with a space. Every git listing whose result is compared to another
 * git listing has to go through here, or the two disagree on names neither
 * command had any trouble with.
 */
function parseNulSeparatedPaths(stdout: string): string[] {
  return stdout.split("\0").filter((value) => value.length > 0);
}

/**
 * Ceiling on a machine-read path listing. Roughly a quarter of a million paths.
 *
 * Deliberately far above any base repo anyone should have, because the point is
 * not to trim the answer — it is to have a bound at all, so a pathological
 * checkout cannot exhaust memory. A listing that reaches it is not usable and is
 * not used.
 */
const BASE_REPO_PATH_LISTING_MAX_BYTES = 16 * 1024 * 1024;

/**
 * A NUL-separated git path listing, or an admission that it could not be read.
 *
 * `executeProcess` caps output at 256 KiB and keeps the LAST bytes, prefixed
 * with `[output truncated to last …]`. For human-read logs that is the right
 * half to keep. For a machine-read listing it is quietly catastrophic: the
 * leading paths vanish, the diagnostic prefix fuses onto the first surviving
 * name with no NUL between them, and the byte-boundary cut can slice a name —
 * or a UTF-8 sequence — in half. Every one of those produces a plausible list of
 * paths that is missing the entry we came to find, and a missing entry here is
 * the silent permanent wedge this whole code path exists to remove.
 *
 * So the cap is raised to something no real repo reaches, and reaching it is
 * reported rather than papered over. A caller that cannot get the whole list
 * must not act on part of it.
 */
async function runGitPathListing(
  args: string[],
  cwd: string,
): Promise<{ paths: string[]; complete: boolean }> {
  const result = await executeProcess({
    command: "git",
    args,
    cwd,
    maxStdoutBytes: BASE_REPO_PATH_LISTING_MAX_BYTES,
  }).catch(() => null);
  if (!result || result.code !== 0 || result.stdoutTruncated) {
    return { paths: [], complete: false };
  }
  return { paths: parseNulSeparatedPaths(result.stdout), complete: true };
}

/**
 * A machine-read git command whose whole stdout is the answer.
 *
 * Same hazard as `runGitPathListing`: the global 256 KiB cap keeps the LAST
 * bytes, so a truncated `git worktree list` is a plausible partial registry.
 * Callers that decide "is this branch already checked out?" must not treat
 * that partial as complete. The cap stays the machine-read ceiling already
 * used for path listings; the global 256 KiB cap is unchanged. A truncated,
 * failed, or unreadable result throws. It is never returned as a partial
 * string and never collapsed to "not found".
 */
async function runGitMachineRead(args: string[], cwd: string): Promise<string> {
  const proc = await executeProcess({
    command: "git",
    args,
    cwd,
    maxStdoutBytes: BASE_REPO_PATH_LISTING_MAX_BYTES,
  });
  if (proc.code !== 0) {
    throw new Error(proc.stderr.trim() || proc.stdout.trim() || `git ${args.join(" ")} failed`);
  }
  if (proc.stdoutTruncated) {
    throw new Error(
      `git ${args.join(" ")} output was truncated to the last ${BASE_REPO_PATH_LISTING_MAX_BYTES} bytes of ${proc.stdoutBytes}; refusing to return a partial result`,
    );
  }
  return proc.stdout.trim();
}

async function runExpensiveGitStatus(input: {
  args: readonly string[];
  cwd: string;
  operation: string;
  fairnessKeys?: readonly string[];
}): Promise<string> {
  const result = await workspaceGitOperationScheduler.run({
    workspacePath: input.cwd,
    args: input.args,
    operation: input.operation,
    fairnessKeys: input.fairnessKeys,
    cacheTtlMs: 0,
  });
  return result.stdout.trim();
}

function formatShortSha(value: string | null | undefined) {
  return value ? value.slice(0, 12) : "unknown";
}

function gitErrorIncludes(error: unknown, needle: string) {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes(needle.toLowerCase());
}

function parseRemoteTrackingRef(ref: string): { remote: string; branch: string } | null {
  const trimmed = ref.trim();
  const refsRemotesPrefix = "refs/remotes/";
  const normalized = trimmed.startsWith(refsRemotesPrefix)
    ? trimmed.slice(refsRemotesPrefix.length)
    : trimmed;
  const slashIndex = normalized.indexOf("/");
  if (slashIndex <= 0 || slashIndex === normalized.length - 1) return null;
  const remote = normalized.slice(0, slashIndex);
  const branch = normalized.slice(slashIndex + 1);
  if (!/^[A-Za-z0-9._-]+$/.test(remote)) return null;
  return { remote, branch };
}

export async function refreshRemoteTrackingBaseRef(
  repoRoot: string,
  baseRef: string,
  resolveGitAuth?: GitRemoteAuthProvider | null,
): Promise<string[]> {
  return (await refreshRemoteTrackingBaseRefWithDiagnostic(repoRoot, baseRef, resolveGitAuth)).warnings;
}

async function refreshRemoteTrackingBaseRefWithDiagnostic(
  repoRoot: string,
  baseRef: string,
  resolveGitAuth?: GitRemoteAuthProvider | null,
): Promise<{ warnings: string[]; diagnostic: WorkspaceBaseRefDiagnostic }> {
  const diagnostic: WorkspaceBaseRefDiagnostic = {
    schemaVersion: 1, remoteLookup: "not_attempted", authLookup: "not_requested", fetch: "not_attempted",
  };
  const remoteTracking = parseRemoteTrackingRef(baseRef);
  if (!remoteTracking) return { warnings: [], diagnostic };

  const remoteUrl = await runGit(["remote", "get-url", remoteTracking.remote], repoRoot)
    .then((value) => {
      diagnostic.remoteLookup = value.trim() ? "resolved" : "empty";
      return value.trim() || null;
    })
    .catch(ifGitFails(() => { diagnostic.remoteLookup = "failed"; return null; }));
  if (!remoteUrl) return { warnings: [], diagnostic };

  const auth = resolveGitAuth ? await resolveGitAuth(remoteUrl).then((value) => {
    diagnostic.authLookup = value ? "resolved" : "unavailable";
    return value;
  }).catch(() => { diagnostic.authLookup = "failed"; return null; }) : null;
  try {
    await runGit([
      ...(auth?.configArgs ?? []),
      "fetch",
      "--prune",
      remoteTracking.remote,
      `+refs/heads/${remoteTracking.branch}:refs/remotes/${remoteTracking.remote}/${remoteTracking.branch}`,
    ], repoRoot, {
      network: true,
      ...(auth ? { env: { ...process.env, ...auth.env } } : {}),
      observe: (proc) => {
        diagnostic.fetch = proc.code === 0 ? "succeeded" : "failed";
        if (proc.code !== null) diagnostic.fetchExitCode = proc.code;
        if (proc.code === 0) return;
        diagnostic.fetchFailureKind = "unknown";
        // Diagnostic parsing must not add unbounded work to an already failed
        // fetch. Keep the existing captured warning/output limits unchanged.
        if (proc.stdoutTruncated || proc.stderrTruncated || proc.stderrBytes > 8192 || proc.stdoutBytes > 8192) return;
        // Reuse only the closed transport diagnostic parser. This is not a
        // clone failure marker and never changes reporting or ref validation.
        const failure = Object.assign(new Error(), { code: proc.code, stderr: proc.stderr });
        diagnostic.fetchFailureKind = classifyGitCloneFailure(remoteUrl, failure)?.reason ?? "unknown";
        if (proc.code === 128 && !proc.stdout.trim() &&
            proc.stderr.trim() === `fatal: couldn't find remote ref refs/heads/${remoteTracking.branch}`) {
          diagnostic.fetchFailureKind = "remote_ref_not_found";
        }
      },
    });
    return { warnings: [], diagnostic };
  } catch (error) {
    throwIfRepositoryUnavailable(error);
    diagnostic.fetch = "failed";
    diagnostic.fetchFailureKind ??= "unknown";
    const rawMessage = error instanceof Error ? error.message : String(error);
    // Keep the existing warning contract; new diagnostics never retain this text.
    const message = rawMessage
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1***@")
      .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s"'?]*)\?[^\s"']*/gi, "$1?***");
    const authNote = auth
      ? ` The fetch used ${auth.secretName ? `the ${auth.secretName} company-secret GitHub credential` : "the server-environment GitHub credential"}.`
      : "";
    return { warnings: [`Could not refresh base ref ${baseRef} before preparing the execution workspace: ${message}${authNote}`], diagnostic };
  }
}

async function resolveBaseRefSha(repoRoot: string, baseRef: string, diagnostic?: WorkspaceBaseRefDiagnostic): Promise<string | null> {
  return await runGit(["rev-parse", "--verify", `${baseRef}^{commit}`], repoRoot, diagnostic ? {
    observe: (proc) => {
      diagnostic.refResolution = proc.code === 0 ? "succeeded" : "failed";
      if (proc.code !== null) diagnostic.refExitCode = proc.code;
    },
  } : undefined).catch(ifGitFails(() => {
    if (diagnostic && !diagnostic.refResolution) diagnostic.refResolution = "spawn_failed";
    return null;
  }));
}

/**
 * SUP-14458: resolve the remote-tracking tip for a base ref. When the base ref is already a
 * remote-tracking ref (e.g. `origin/main`), refresh and resolve it directly. When it is a local
 * branch name (e.g. `main`), resolve `origin/<baseRef>` instead. Returns null when no verified
 * remote tip can be obtained — the caller must then refuse to base a worktree on the local ref.
 */
async function resolveRemoteTrackingBaseTip(
  repoRoot: string,
  baseRef: string,
  resolveGitAuth?: GitRemoteAuthProvider | null,
): Promise<{ ref: string; sha: string } | null> {
  const parsed = parseRemoteTrackingRef(baseRef);
  if (parsed && (await remoteExists(repoRoot, parsed.remote))) {
    // SUP-14458: refreshRemoteTrackingBaseRef returns [] on success and a
    // non-empty warning array ONLY when the fetch itself failed. A failed fetch
    // leaves the cached origin/<branch> ref stale, so resolving it below would
    // hand back a tip we could not verify against the remote. Refuse instead.
    const refreshWarnings = await refreshRemoteTrackingBaseRef(repoRoot, baseRef, resolveGitAuth);
    if (refreshWarnings.length > 0) return null;
    const sha = await resolveBaseRefSha(repoRoot, baseRef);
    return sha ? { ref: baseRef, sha } : null;
  }
  if (!(await remoteExists(repoRoot, "origin"))) return null;
  const remoteCandidate = `origin/${baseRef}`;
  const refreshWarnings = await refreshRemoteTrackingBaseRef(repoRoot, remoteCandidate, resolveGitAuth);
  if (refreshWarnings.length > 0) return null;
  const sha = await resolveBaseRefSha(repoRoot, remoteCandidate);
  return sha ? { ref: remoteCandidate, sha } : null;
}

function readRecordedBaseRefSha(metadata: Record<string, unknown> | null | undefined): string | null {
  const snapshot = parseObject(metadata?.baseRefSnapshot);
  const resolvedSha = snapshot.resolvedSha;
  return typeof resolvedSha === "string" && resolvedSha.trim().length > 0 ? resolvedSha.trim() : null;
}

export async function inspectExecutionWorkspaceBaseDrift(input: {
  repoRoot: string;
  worktreePath: string;
  branchName: string | null;
  baseRef: string | null;
  recordedBaseRefSha?: string | null;
  skipRefresh?: boolean;
  resolveGitAuth?: GitRemoteAuthProvider | null;
}): Promise<{
  warnings: string[];
  currentBaseRefSha: string | null;
  branchBaseRefSha: string | null;
}> {
  const baseRef = input.baseRef?.trim();
  if (!baseRef) {
    return { warnings: [], currentBaseRefSha: null, branchBaseRefSha: null };
  }

  const warnings = input.skipRefresh
    ? []
    : await refreshRemoteTrackingBaseRef(input.repoRoot, baseRef, input.resolveGitAuth);
  const currentBaseRefSha = await resolveBaseRefSha(input.repoRoot, baseRef);
  if (!currentBaseRefSha) {
    warnings.push(`Could not resolve base ref ${baseRef} while checking execution workspace freshness.`);
    return { warnings, currentBaseRefSha: null, branchBaseRefSha: null };
  }

  const branchBaseRefSha = await runGit(["merge-base", "HEAD", baseRef], input.worktreePath).catch(ifGitFails(() => null));
  if (!branchBaseRefSha) {
    warnings.push(`Could not compare execution workspace ${input.branchName ?? "branch"} against base ref ${baseRef}.`);
    return { warnings, currentBaseRefSha, branchBaseRefSha: null };
  }

  if (branchBaseRefSha !== currentBaseRefSha) {
    const behindCountRaw = await runGit(["rev-list", "--count", `HEAD..${baseRef}`], input.worktreePath).catch(ifGitFails(() => ""));
    const behindCount = parseInt(behindCountRaw, 10);
    const behindText = Number.isFinite(behindCount) && behindCount > 0
      ? `${behindCount} commit${behindCount === 1 ? "" : "s"}`
      : "newer commits";
    const recordedText = input.recordedBaseRefSha
      ? `recorded base ${formatShortSha(input.recordedBaseRefSha)}`
      : `merge-base ${formatShortSha(branchBaseRefSha)}`;
    warnings.push(
      `Execution workspace branch ${input.branchName ? `"${input.branchName}"` : "HEAD"} is behind ${baseRef} by ${behindText}: ${recordedText}, current base ${formatShortSha(currentBaseRefSha)}. Refresh or rebase the workspace before relying on recent base-branch fixes.`,
    );
  }

  return { warnings, currentBaseRefSha, branchBaseRefSha };
}

async function localBranchExists(repoRoot: string, branch: string): Promise<boolean> {
  return runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot)
    .then(() => true)
    .catch(ifGitFails(() => false));
}

async function remoteExists(repoRoot: string, remote: string): Promise<boolean> {
  return runGit(["remote", "get-url", remote], repoRoot)
    .then(() => true)
    .catch(ifGitFails(() => false));
}

/**
 * SUP-15647: a stable, canonical identity for the repository a base-repo
 * checkout represents, used as the divergence-episode key. The sidecar that
 * tracks a non-resettable divergence lives under the checkout path, so a mere
 * path match cannot prove the same repository: a different repository
 * materialized at the same path must start a fresh episode rather than inherit
 * the previous one's age. The identity is the checkout's canonical fetch-remote
 * URL with any embedded credentials/userinfo stripped; when no remote identity
 * can be resolved it falls back to the resolved checkout path, which stays
 * deterministic for that checkout. Fail-open: a git error never blocks
 * provisioning, it only degrades the identity to the path fallback.
 * Cross-reference (do NOT confuse the two): destructive cross-process reflog
 * rewrites must be serialized on the fail-CLOSED mutex identity in
 * server/src/services/base-repo-reset-lease.ts (keyed on the realpath'd
 * `git rev-parse --git-common-dir`), not on this fail-open episode identity.
 */
async function resolveCanonicalBaseRepoIdentity(repoRoot: string): Promise<string> {
  const pathFallback = path.resolve(repoRoot);
  const remotesRaw = await runGit(["remote"], repoRoot).catch(() => null);
  const remotes = remotesRaw
    ? remotesRaw.split("\n").map((name) => name.trim()).filter((name) => name.length > 0)
    : [];
  // Prefer `origin` (the canonical default remote the base ref tracks); fall back
  // to any other configured remote so two checkouts of the same repository share
  // one identity regardless of which remote names are present.
  const candidates = remotes.includes("origin")
    ? ["origin", ...remotes.filter((name) => name !== "origin")]
    : remotes;
  for (const remote of candidates) {
    const rawUrl = await runGit(["remote", "get-url", remote], repoRoot).catch(() => null);
    const identity = stripRemoteUrlCredentials(rawUrl ?? "");
    if (identity.length > 0) return identity;
  }
  return pathFallback;
}

/**
 * Strip embedded credentials/userinfo from a git remote URL so the canonical
 * identity carries no secret and does not change when only the credential does.
 * Handles both scheme form (`scheme://user:pass@host/...`) and scp form
 * (`user@host:repo`); a bare path or an empty string is returned unchanged.
 */
function stripRemoteUrlCredentials(remoteUrl: string): string {
  let url = remoteUrl.trim();
  if (url.length === 0) return url;
  // Scheme form: drop `user:pass@` (or `user@`) immediately after `scheme://`.
  url = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, "$1");
  // scp-like form (`user@host:repo`, no `://`): drop the leading `user@`.
  if (!url.includes("://")) {
    url = url.replace(/^[^/\s@]+@(?=[^:]*:)/, "");
  }
  return url.trim();
}

const GIT_WORKTREE_BRANCH_INCOHERENCE_REASON = "git_worktree_branch_incoherence";
const GIT_WORKTREE_LIVE_CONTENTION_REASON = "git_worktree_live_contention";
const GIT_WORKTREE_RECORDED_BRANCH_REPOINTED_REASON = "git_worktree_recorded_branch_repointed";
const GIT_WORKTREE_RECORDED_BRANCH_FETCH_FAILED_REASON = "git_worktree_recorded_branch_fetch_failed";
// A git command the clean switch to the recorded branch depends on failed (for
// example `git checkout` on a held index.lock, or a `git status` read that did
// not complete). The worktree itself may be switchable, so a retry can succeed.
const GIT_WORKTREE_RECORDED_BRANCH_SWITCH_FAILED_REASON = "git_worktree_recorded_branch_switch_failed";
// Safe repair was blocked only by a held git index lock or by runtime services
// on the workspace that are starting or stopping. Both clear on their own; a
// running or failed service does not, so it stays a structural refusal.
const GIT_WORKTREE_REPAIR_BUSY_REASON = "git_worktree_repair_busy";
const TRANSITIONAL_RUNTIME_SERVICE_STATUSES = new Set(["starting", "stopping", "provisioning"]);
const WORKTREE_METADATA_MISSING_REASON = "worktree_metadata_missing";

type GitWorktreeCleanliness = SharedGitWorktreeBranchIncoherenceEvidence["cleanliness"];

type GitWorktreeBranchIncoherenceEvidence = SharedGitWorktreeBranchIncoherenceEvidence;

type GitWorktreeBranchContention = NonNullable<GitWorktreeBranchIncoherenceEvidence["contention"]>;

type GitWorktreeBranchCoherenceResult = {
  branchName: string | null;
  reconciledForward: boolean;
  pendingForwardBranchReconcile?: PendingForwardBranchReconcile | null;
  dirtyQuarantineRepair?: DirtyQuarantineRepairResult | null;
  warnings: string[];
};

type DirtyQuarantineRepairResult = {
  rescueBranch: string;
  rescueCommitSha: string;
  fileCount: number;
  clearedInProgressOperation: GitWorktreeInProgressOperation | null;
  sourceAuditCommentId: string | null;
  claimantAuditCommentId: string | null;
};

export type PendingForwardBranchReconcile = {
  recordedBranchName: string;
  adoptedBranchName: string;
  prePersistenceFingerprint: string;
  reason: string;
};

function formatBranchForMessage(branch: string | null | undefined) {
  return branch && branch.length > 0 ? branch : "<detached>";
}

const GIT_IN_PROGRESS_OPERATION_MARKERS: ReadonlyArray<{
  operation: GitWorktreeInProgressOperation;
  marker: string;
}> = [
  { operation: "rebase", marker: "rebase-merge" },
  { operation: "rebase", marker: "rebase-apply" },
  { operation: "merge", marker: "MERGE_HEAD" },
  { operation: "cherry_pick", marker: "CHERRY_PICK_HEAD" },
  { operation: "revert", marker: "REVERT_HEAD" },
  { operation: "bisect", marker: "BISECT_LOG" },
];

const GIT_IN_PROGRESS_OPERATION_LABELS: Record<GitWorktreeInProgressOperation, string> = {
  rebase: "rebase",
  merge: "merge",
  cherry_pick: "cherry-pick",
  revert: "revert",
  bisect: "bisect",
};

// `--quit` clears the interrupted operation's state directory without touching
// the working tree or moving HEAD, unlike `--abort` which resets both.
const GIT_IN_PROGRESS_OPERATION_QUIT_ARGS: Record<GitWorktreeInProgressOperation, string[]> = {
  rebase: ["rebase", "--quit"],
  merge: ["merge", "--quit"],
  cherry_pick: ["cherry-pick", "--quit"],
  revert: ["revert", "--quit"],
  bisect: ["bisect", "reset", "HEAD"],
};

async function detectGitWorktreeInProgressOperation(
  worktreePath: string,
): Promise<GitWorktreeInProgressOperation | null> {
  for (const { operation, marker } of GIT_IN_PROGRESS_OPERATION_MARKERS) {
    const markerPath = await runGit(["rev-parse", "--git-path", marker], worktreePath).catch(ifGitFails(() => null));
    if (!markerPath) continue;
    if (existsSync(path.resolve(worktreePath, markerPath))) return operation;
  }
  return null;
}

const DIRTY_PATH_SAMPLE_LIMIT = 5;

function parseGitPorcelainPath(line: string) {
  const raw = line.trimEnd();
  if (raw.trim().length <= 3) return raw.trim();
  if (raw[1] === " " && raw[2] !== " ") return raw.slice(2).trim();
  return raw.slice(3).trim();
}

function sampleDirtyStatusPaths(statusLines: string[] | null) {
  return (statusLines ?? [])
    .map(parseGitPorcelainPath)
    .filter((value) => value.length > 0)
    .slice(0, DIRTY_PATH_SAMPLE_LIMIT);
}

function formatUtcBranchTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function buildDirtyQuarantineRescueBranch(sourceIssue: ExecutionWorkspaceIssueRef | null) {
  const issueComponent = sanitizeBranchName(sourceIssue?.identifier ?? sourceIssue?.id ?? "issue");
  return sanitizeBranchName(`paperclip/rescue/${issueComponent}/${formatUtcBranchTimestamp()}`);
}

function formatIssueReference(issueId: string | null | undefined, identifier: string | null | undefined) {
  if (!identifier) return issueId ? `\`${issueId}\`` : "`unknown`";
  const match = identifier.match(/^([A-Z]+)-\d+$/);
  if (!match) return `\`${identifier}\``;
  return `[${identifier}](/${match[1]}/issues/${identifier})`;
}

async function readIssueCompanyId(db: Db, issueId: string | null | undefined): Promise<string | null> {
  if (!issueId) return null;
  return db
    .select({ companyId: issues.companyId })
    .from(issues)
    .where(eq(issues.id, issueId))
    .then((rows) => rows[0]?.companyId ?? null);
}

async function findGitWorktreeBranchContention(input: {
  db: Db | null | undefined;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  executionWorkspaceId: string | null;
  worktreePath: string;
  actualBranchName: string | null;
}): Promise<GitWorktreeBranchContention | null> {
  if (!input.db) return null;
  const companyId = await readIssueCompanyId(input.db, input.sourceIssue?.id);
  if (!companyId) return null;
  return executionWorkspaceService(input.db).findGitWorktreeContention({
    companyId,
    worktreePath: input.worktreePath,
    liveBranchName: input.actualBranchName,
    excludingExecutionWorkspaceId: input.executionWorkspaceId,
  });
}

function executionWorkspaceUsesInheritedProjectRuntimeServices(
  row: typeof executionWorkspaces.$inferSelect,
) {
  if (row.mode !== "shared_workspace" || !row.projectWorkspaceId) return false;
  return !readExecutionWorkspaceConfig((row.metadata as Record<string, unknown> | null) ?? null)?.workspaceRuntime;
}

async function findActiveRuntimeServicesBlockingDirtyQuarantine(input: {
  db: Db;
  workspace: typeof executionWorkspaces.$inferSelect;
}) {
  const inheritedProjectWorkspaceId = executionWorkspaceUsesInheritedProjectRuntimeServices(input.workspace)
    ? input.workspace.projectWorkspaceId
    : null;
  const serviceScopeCondition = inheritedProjectWorkspaceId
    ? and(
        eq(workspaceRuntimeServices.companyId, input.workspace.companyId),
        eq(workspaceRuntimeServices.projectWorkspaceId, inheritedProjectWorkspaceId),
        eq(workspaceRuntimeServices.scopeType, "project_workspace"),
      )
    : and(
        eq(workspaceRuntimeServices.companyId, input.workspace.companyId),
        eq(workspaceRuntimeServices.executionWorkspaceId, input.workspace.id),
      );

  const services = await input.db
    .select({
      id: workspaceRuntimeServices.id,
      serviceName: workspaceRuntimeServices.serviceName,
      status: workspaceRuntimeServices.status,
      scopeType: workspaceRuntimeServices.scopeType,
    })
    .from(workspaceRuntimeServices)
    .where(and(serviceScopeCondition, ne(workspaceRuntimeServices.status, "stopped")))
    .orderBy(desc(workspaceRuntimeServices.updatedAt), desc(workspaceRuntimeServices.createdAt));
  return services;
}

async function assertDirtyQuarantineRuntimeServicesStopped(input: {
  db: Db;
  executionWorkspaceId: string | null;
  evidence: GitWorktreeBranchIncoherenceEvidence;
}) {
  if (!input.executionWorkspaceId) {
    input.evidence.safeRepair.eligible = false;
    input.evidence.safeRepair.reason = "dirty quarantine repair requires an execution workspace id for runtime-service checks";
    throw branchIncoherenceValidationFailure(input.evidence);
  }

  const [workspace] = await input.db
    .select()
    .from(executionWorkspaces)
    .where(eq(executionWorkspaces.id, input.executionWorkspaceId));
  if (!workspace) {
    input.evidence.safeRepair.eligible = false;
    input.evidence.safeRepair.reason = "dirty quarantine repair requires a persisted execution workspace for runtime-service checks";
    throw branchIncoherenceValidationFailure(input.evidence);
  }

  const activeServices = await findActiveRuntimeServicesBlockingDirtyQuarantine({
    db: input.db,
    workspace,
  });
  const activeService = activeServices[0];
  if (!activeService) return;

  input.evidence.safeRepair.eligible = false;
  input.evidence.safeRepair.reason =
    `dirty quarantine repair requires runtime service "${activeService.serviceName}" (${activeService.id}) to be stopped; current status is ${activeService.status}`;
  input.evidence.safeRepair.blockedOnlyByRepairBusy = activeServices.every((service) =>
    TRANSITIONAL_RUNTIME_SERVICE_STATUSES.has(service.status));
  throw branchIncoherenceValidationFailure(input.evidence);
}

async function assertGitIndexIsUnlocked(worktreePath: string) {
  const indexLockPath = await runGit(["rev-parse", "--git-path", "index.lock"], worktreePath)
    .catch(ifGitFails(() => null));
  if (indexLockPath && existsSync(indexLockPath)) {
    throw new Error(`git index lock exists at ${indexLockPath}`);
  }
}

// Detect a truncated (zero-byte) git index before any git read/write that would
// fatal on it. A zero-byte index is unrecoverable worktree corruption, not a
// transient lock — surfacing it as a workspace validation failure keeps the
// dispatch loop from crash-looping the agent into `error` and leaves the run
// with an errorCode operators can search on.
export async function assertGitIndexIntegrity(worktreePath: string): Promise<void> {
  const indexFile = await runGit(["rev-parse", "--git-path", "index"], worktreePath).catch(() => null);
  if (!indexFile) return;
  try {
    const stats = await fs.stat(indexFile);
    if (stats.size === 0) {
      throw new WorkspaceRuntimeValidationFailure(
        `Git index at "${indexFile}" is 0 bytes (truncated). The worktree git index is corrupted and must be repaired before the worktree can be used.`,
        {
          workspaceValidation: {
            reason: "git_index_truncated",
            worktreePath,
            indexFile,
            size: 0,
          },
        },
      );
    }
  } catch (error) {
    if (error instanceof WorkspaceRuntimeValidationFailure) throw error;
    // Index file absent (fresh repo) or unstat-able — nothing to guard.
  }
}

/**
 * Refuse a worktree whose HEAD does not resolve to a commit.
 *
 * SUP-10008 and SUP-10933 both reached provisioning with HEAD pointing at a branch ref that no
 * longer existed. `git worktree list` shows such a worktree as `000000000` and every rev-parse
 * fails, so an agent dispatched there cannot commit, branch, or diff — whatever it does strands.
 *
 * The reuse preflight never caught it because the branch-coherence check asks
 * `git symbolic-ref --short HEAD`, which reports the symref's *target name* whether or not that ref
 * exists. The name matched the recorded branch, so the check returned early and validation moved
 * on. The run then failed later and elsewhere — SUP-10008 surfaced as a pnpm lockfile error — which
 * pointed the operator at the wrong thing entirely.
 *
 * Deliberately narrow: this asserts only that HEAD resolves. A dirty tree, deleted tracked files, a
 * detached HEAD and an interrupted rebase all resolve fine and are none of this guard's business.
 */
export async function assertGitHeadResolvable(worktreePath: string): Promise<void> {
  const head = await runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], worktreePath).catch(() => null);
  if (head) return;

  const symbolicTarget = await runGit(["symbolic-ref", "--quiet", "HEAD"], worktreePath).catch(() => null);
  throw new WorkspaceRuntimeValidationFailure(
    symbolicTarget
      ? `Git HEAD at "${worktreePath}" does not resolve to a commit: it points at "${symbolicTarget}", which no longer exists. The worktree's branch ref was deleted or was never created, so git cannot commit, branch or diff here. Recreate the branch at the intended commit, or clear the issue's reuse_existing workspace binding so a fresh workspace is provisioned.`
      : `Git HEAD at "${worktreePath}" does not resolve to a commit. The worktree git metadata is corrupted and must be repaired before the worktree can be used.`,
    {
      workspaceValidation: {
        reason: "git_head_unresolvable",
        worktreePath,
        symbolicTarget: symbolicTarget ?? null,
      },
    },
  );
}

function fingerprintWorkspaceBranchIncoherence(input: {
  sourceIssueId: string | null;
  executionWorkspaceId: string | null;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string | null;
  cleanliness: GitWorktreeCleanliness;
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}) {
  const digest = createHash("sha256")
    .update(stableStringify({
      version: 1,
      reason: GIT_WORKTREE_BRANCH_INCOHERENCE_REASON,
      sourceIssueId: input.sourceIssueId,
      executionWorkspaceId: input.executionWorkspaceId,
      worktreePath: path.resolve(input.worktreePath),
      expectedBranch: input.expectedBranch,
      actualBranch: input.actualBranch,
      cleanliness: input.cleanliness,
      expectedHeadSha: input.expectedHeadSha,
      actualHeadSha: input.actualHeadSha,
    }))
    .digest("hex");
  return `workspace_incoherence:v1:sha256:${digest}`;
}

function fingerprintWorktreeMetadataMissing(input: {
  sourceIssueId: string | null;
  executionWorkspaceId: string | null;
  worktreePath: string;
  expectedBranch: string;
}) {
  const digest = createHash("sha256")
    .update(stableStringify({
      version: 1,
      reason: WORKTREE_METADATA_MISSING_REASON,
      sourceIssueId: input.sourceIssueId,
      executionWorkspaceId: input.executionWorkspaceId,
      worktreePath: path.resolve(input.worktreePath),
      expectedBranch: input.expectedBranch,
    }))
    .digest("hex");
  return `workspace_metadata_missing:v1:sha256:${digest}`;
}

async function getGitWorktreeBranchAncestryVerdict(input: {
  repoRoot: string;
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}): Promise<GitWorktreeBranchAncestryVerdict> {
  if (!input.expectedHeadSha || !input.actualHeadSha) return "unknown";

  const proc = await executeProcess({
    command: "git",
    args: ["merge-base", "--is-ancestor", input.expectedHeadSha, input.actualHeadSha],
    cwd: input.repoRoot,
  }).catch(ifGitFails(() => null));
  if (!proc) return "unknown";
  if (proc.code === 0) return "ancestor";
  if (proc.code === 1) return "diverged";
  return "unknown";
}

/**
 * Is the checked-out HEAD already contained in the recorded branch?
 *
 * `getGitWorktreeBranchAncestryVerdict` only asks the forward question (is the recorded branch an
 * ancestor of HEAD), so its "diverged" verdict conflates two states that must be treated
 * differently:
 *
 * - HEAD is *behind* the recorded branch — every commit it carries is already reachable from the
 *   recorded branch, so restoring that branch abandons nothing. This is the leftover-branch state
 *   SUP-10665 was filed for.
 * - HEAD and the recorded branch have genuinely diverged — HEAD carries commits the recorded branch
 *   does not. Restoring the recorded branch silently walks away from another run's work, which is
 *   exactly what workspace-branch containment exists to prevent.
 *
 * Only the first is a safe repair. Returns false on an indeterminate git result, so an unanswerable
 * question fails closed.
 */
async function isActualHeadContainedInExpectedBranch(input: {
  repoRoot: string;
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}): Promise<boolean> {
  if (!input.expectedHeadSha || !input.actualHeadSha) return false;

  const proc = await executeProcess({
    command: "git",
    args: ["merge-base", "--is-ancestor", input.actualHeadSha, input.expectedHeadSha],
    cwd: input.repoRoot,
  }).catch(() => null);
  return proc?.code === 0;
}

function explainGitWorktreeBranchIncoherence(input: {
  expectedBranchName: string;
  actualBranchName: string | null;
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
  sameHead: boolean;
  ancestryVerdict: GitWorktreeBranchAncestryVerdict;
}) {
  const actualBranch = formatBranchForMessage(input.actualBranchName);
  if (!input.expectedHeadSha || !input.actualHeadSha) {
    return `Paperclip could not determine branch ancestry because the recorded branch "${input.expectedBranchName}" or checked-out branch "${actualBranch}" is missing a resolvable HEAD commit.`;
  }
  if (input.sameHead) {
    return `The recorded branch "${input.expectedBranchName}" and checked-out branch "${actualBranch}" resolve to the same commit, so the mismatch is branch metadata rather than commit divergence.`;
  }
  if (input.ancestryVerdict === "ancestor") {
    return `The recorded branch "${input.expectedBranchName}" is an ancestor of the checked-out branch "${actualBranch}", so the checked-out branch is forward of the recorded branch.`;
  }
  if (input.ancestryVerdict === "diverged") {
    return `The recorded branch "${input.expectedBranchName}" is not an ancestor of the checked-out branch "${actualBranch}", so Paperclip cannot prove a forward-only reconciliation.`;
  }
  return `Paperclip could not determine whether the checked-out branch "${actualBranch}" is forward of the recorded branch "${input.expectedBranchName}".`;
}

async function buildWorktreeMetadataMissingEvidence(input: {
  db?: Db | null;
  repoRoot: string;
  worktreePath: string;
  expectedBranchName: string;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  executionWorkspaceId?: string | null;
}): Promise<GitWorktreeBranchIncoherenceEvidence> {
  const expectedHeadSha = await runGit(
    ["rev-parse", "--verify", `refs/heads/${input.expectedBranchName}^{commit}`],
    input.repoRoot,
  ).catch(() => null);
  const expectedBranchExists = Boolean(expectedHeadSha);

  return {
    reason: WORKTREE_METADATA_MISSING_REASON,
    fingerprint: fingerprintWorktreeMetadataMissing({
      sourceIssueId: input.sourceIssue?.id ?? null,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      worktreePath: input.worktreePath,
      expectedBranch: input.expectedBranchName,
    }),
    sourceIssueId: input.sourceIssue?.id ?? null,
    sourceIdentifier: input.sourceIssue?.identifier ?? null,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    worktreePath: path.resolve(input.worktreePath),
    repoRoot: path.resolve(input.repoRoot),
    expectedBranch: input.expectedBranchName,
    actualBranch: null,
    cleanliness: "unknown",
    inProgressOperation: null,
    statusEntryCount: null,
    dirtyPathSample: [],
    contention: null,
    provenance: {
      expectedBranchRef: `refs/heads/${input.expectedBranchName}`,
      actualBranchRef: null,
      registeredBranchRef: null,
      registeredPathFound: false,
      registeredBranchMatchesHead: false,
      expectedBranchExists,
      actualBranchExists: null,
      expectedHeadSha,
      actualHeadSha: null,
      sameHead: false,
      ancestryVerdict: "unknown",
      defaultBranch: await detectDefaultBranch(input.repoRoot).catch(() => null),
      // There is no checked-out branch to compare: the path has no worktree
      // metadata, so nothing here can be the default branch.
      actualBranchIsDefaultBranch: false,
      plainLanguageReason:
        "The workspace path is not a registered git worktree; its git metadata is missing or resolves to a different repository.",
    },
    safeRepair: {
      eligible: true,
      attempted: false,
      succeeded: false,
      reason: "worktree metadata is missing; relinking or re-provisioning may repair it",
    },
  };
}

async function inspectGitWorktreeBranchIncoherence(input: {
  db?: Db | null;
  repoRoot: string;
  worktreePath: string;
  expectedBranchName: string;
  actualBranchName: string | null;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  executionWorkspaceId?: string | null;
  contentionExcludeExecutionWorkspaceId?: string | null;
  preserveRecordedCheckoutBranch?: boolean;
}): Promise<GitWorktreeBranchIncoherenceEvidence> {
  // SUP-11169: a populated directory with no git metadata of its own resolves
  // UPWARD to the enclosing repository, so every `git` call below would answer
  // for the parent repo — reporting its branch and its dirty files as though
  // they were this workspace's, and yielding a confident but fabricated
  // `diverged` verdict. Classify the missing metadata first, before any command
  // runs inside the path.
  const resolvedTopLevel = await runGit(["rev-parse", "--show-toplevel"], input.worktreePath)
    .then((output) => resolvePathForWorktreeComparison(output))
    .catch(() => null);
  const expectedPath = await resolvePathForWorktreeComparison(input.worktreePath);
  let registeredWorktree: GitWorktreeListEntry | null;
  try {
    registeredWorktree = await findRegisteredGitWorktreeByPath(input.repoRoot, input.worktreePath);
  } catch (error) {
    throwIfRepositoryUnavailable(error);
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorkspaceRuntimeValidationFailure(
      `git worktree registry read failed: ${detail}`,
      {
        workspaceValidation: {
          reason: "git_worktree_registry_unreadable",
          reasonCode: "worktree_list_failed",
          worktreePath: path.resolve(input.worktreePath),
          repoRoot: path.resolve(input.repoRoot),
        },
      },
    );
  }
  if (!resolvedTopLevel || resolvedTopLevel !== expectedPath || !registeredWorktree) {
    return buildWorktreeMetadataMissingEvidence({
      db: input.db ?? null,
      repoRoot: input.repoRoot,
      worktreePath: input.worktreePath,
      expectedBranchName: input.expectedBranchName,
      sourceIssue: input.sourceIssue,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
    });
  }

  const status = await runExpensiveGitStatus({
    args: ["status", "--porcelain", "--untracked-files=all"],
    cwd: input.worktreePath,
    operation: "workspace_runtime.branch_incoherence_status",
    fairnessKeys: [
      ...(input.executionWorkspaceId ? [`workspace:${input.executionWorkspaceId}`] : []),
      ...(input.sourceIssue?.id ? [`issue:${input.sourceIssue.id}`] : []),
    ],
  }).catch(ifGitGivesNoResult(() => null));
  const statusLines = status === null
    ? null
    : status.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
  const dirtyPathSample = sampleDirtyStatusPaths(statusLines);
  const cleanliness: GitWorktreeCleanliness =
    status === null ? "unknown" : status.trim().length > 0 ? "dirty" : "clean";
  const registered = registeredWorktree;
  const inProgressOperation = await detectGitWorktreeInProgressOperation(input.worktreePath);
  const expectedHeadSha = await runGit(
    ["rev-parse", "--verify", `refs/heads/${input.expectedBranchName}^{commit}`],
    input.repoRoot,
  ).catch(ifGitFails(() => null));
  const actualHeadSha = await runGit(["rev-parse", "HEAD"], input.worktreePath).catch(ifGitFails(() => null));
  const actualBranchExists = input.actualBranchName
    ? await localBranchExists(input.repoRoot, input.actualBranchName)
    : null;
  const actualBranchRef = input.actualBranchName ? `refs/heads/${input.actualBranchName}` : null;
  const registeredBranchRef = registered?.branch ?? null;
  const registeredBranchMatchesHead = Boolean(registered && registeredBranchRef === actualBranchRef);
  const sameHead = Boolean(expectedHeadSha && actualHeadSha && expectedHeadSha === actualHeadSha);
  const expectedBranchExists = Boolean(expectedHeadSha);
  const defaultBranch = input.repoRoot ? await detectDefaultBranch(input.repoRoot) : null;
  const actualBranchIsDefaultBranch =
    Boolean(input.actualBranchName) &&
    Boolean(defaultBranch) &&
    normalizeDefaultBranchForComparison(input.actualBranchName) ===
      normalizeDefaultBranchForComparison(defaultBranch);
  const ancestryVerdict = await getGitWorktreeBranchAncestryVerdict({
    repoRoot: input.repoRoot,
    expectedHeadSha,
    actualHeadSha,
  });
  const actualHeadContainedInExpectedBranch = await isActualHeadContainedInExpectedBranch({
    repoRoot: input.repoRoot,
    expectedHeadSha,
    actualHeadSha,
  });
  // Contention is consulted by the eligibility predicates below, so it must be resolved before
  // them: restoring the recorded branch is only safe while no *other* workspace is actively
  // running on the branch this worktree is parked on.
  const contention = await findGitWorktreeBranchContention({
    db: input.db ?? null,
    sourceIssue: input.sourceIssue,
    executionWorkspaceId:
      input.contentionExcludeExecutionWorkspaceId ?? input.executionWorkspaceId ?? null,
    worktreePath: input.worktreePath,
    actualBranchName: input.actualBranchName,
  });
  // SUP-14781: only a claim backed by a live queued/running execution is a
  // competitor. A workspace row that still records the live branch but has no
  // active run is a stale record (the dispatch that parked the worktree on that
  // sibling branch already finished), and blocking the safe-restore on it
  // dead-blocks every later dispatch on this shared worktree. Keep the full
  // contention record in `evidence` for audit/reporting; the repair predicates
  // below consult liveContention only.
  // findGitWorktreeContention scans the whole candidate set and returns a live
  // claimant when any exists (a stale row can otherwise sort ahead of a live one),
  // so `activeRun` here is authoritative: null means no claimant is actually live.
  const liveContention = contention?.activeRun ? contention : null;
  const basePlainLanguageReason = explainGitWorktreeBranchIncoherence({
    expectedBranchName: input.expectedBranchName,
    actualBranchName: input.actualBranchName,
    expectedHeadSha,
    actualHeadSha,
    sameHead,
    ancestryVerdict,
  });
  const plainLanguageReason = inProgressOperation
    ? `${basePlainLanguageReason} An interrupted git ${GIT_IN_PROGRESS_OPERATION_LABELS[inProgressOperation]} is still in progress in this worktree.`
    : basePlainLanguageReason;
  // On managed start, restart, and repair, same-tip and contained-head
  // repairs also move HEAD, so a live claimant on this checkout keeps that
  // HEAD. Heartbeat dispatch keeps its earlier repair behaviour.
  const blockingLiveContention = input.preserveRecordedCheckoutBranch === true ? liveContention : null;
  const canCheckoutRecordedBranch =
    cleanliness === "clean" &&
    expectedBranchExists &&
    sameHead &&
    registeredBranchMatchesHead &&
    !blockingLiveContention;
  const canAdoptForwardActualBranch =
    cleanliness === "clean" &&
    expectedBranchExists &&
    actualBranchExists === true &&
    ancestryVerdict === "ancestor" &&
    !sameHead &&
    registeredBranchMatchesHead;
  const canAttachRecordedBranchToDetachedHead =
    cleanliness === "clean" &&
    expectedBranchExists &&
    input.actualBranchName === null &&
    ancestryVerdict === "ancestor" &&
    !sameHead &&
    registeredBranchMatchesHead;
  const canRebindDeletedBranchToDefaultBranch =
    cleanliness === "clean" &&
    !expectedBranchExists &&
    actualBranchExists === true &&
    registeredBranchMatchesHead &&
    actualBranchIsDefaultBranch;
  // SUP-10665: a reused worktree left on a leftover branch by the previous run must not dead-block
  // forever. But the repair may only run when restoring the recorded branch abandons nothing — that
  // is, when HEAD is already contained in the recorded branch. Divergence that would strand commits
  // stays fail-closed; see heartbeat-workspace-branch-containment. (Divergence on a *live named
  // branch* strands nothing and is handled by canRestoreRecordedBranchOverLiveNamedBranch below.)
  const canRestoreRecordedBranchOverContainedHead =
    cleanliness === "clean" &&
    expectedBranchExists &&
    !sameHead &&
    registeredBranchMatchesHead &&
    input.actualBranchName !== null &&
    ancestryVerdict !== "ancestor" &&
    actualHeadContainedInExpectedBranch &&
    !blockingLiveContention;
  // SUP-11207: the containment proof above is only *needed* when the commits on HEAD would
  // otherwise become unreachable — a detached HEAD, or a branch ref that no longer exists. When
  // HEAD is on a live named branch that git still resolves, checking out the recorded branch
  // abandons nothing: every commit stays reachable from that branch's own ref, under a name the
  // operator can see in `git branch`. Requiring containment here left every agent that ran
  // `git checkout -b` inside its worktree permanently dead-blocked behind
  // workspace_validation_failed. Still fail-closed on live contention, because yanking the
  // worktree back would pull the rug out from under another workspace's live run. A stale
  // claim with no active run is not live contention (SUP-14781).
  const canRestoreRecordedBranchOverLiveNamedBranch =
    cleanliness === "clean" &&
    expectedBranchExists &&
    !sameHead &&
    registeredBranchMatchesHead &&
    input.actualBranchName !== null &&
    actualBranchExists === true &&
    ancestryVerdict !== "ancestor" &&
    !liveContention;
  // a detached HEAD that diverged from the recorded branch is refused by every
  // predicate above, because reattachment is only provably lossless when the recorded branch
  // already contains HEAD. But the hazard is narrower than the refusal: the detached commits are
  // reachable from no ref, so checking the recorded branch out would strand them. Naming them on
  // a rescue branch first — the same move the dirty-quarantine path already makes — removes that
  // hazard, and the restore becomes as safe as canRestoreRecordedBranchOverLiveNamedBranch.
  // Fail-closed on live contention, as everywhere else here (SUP-14781).
  const canRescueDivergedDetachedHead =
    cleanliness === "clean" &&
    expectedBranchExists &&
    !sameHead &&
    registeredBranchMatchesHead &&
    input.actualBranchName === null &&
    Boolean(actualHeadSha) &&
    ancestryVerdict !== "ancestor" &&
    !liveContention;
  const eligible =
    canCheckoutRecordedBranch ||
    canAdoptForwardActualBranch ||
    canAttachRecordedBranchToDetachedHead ||
    canRebindDeletedBranchToDefaultBranch ||
    canRestoreRecordedBranchOverContainedHead ||
    canRestoreRecordedBranchOverLiveNamedBranch ||
    canRescueDivergedDetachedHead;
  const safeRepairReason = eligible
    ? canCheckoutRecordedBranch
      ? "clean worktree and expected branch points at the current HEAD"
      : canAdoptForwardActualBranch
        ? "clean worktree and checked-out branch is forward of the recorded branch"
        : canAttachRecordedBranchToDetachedHead
          ? "clean detached worktree HEAD is forward of the recorded branch"
          : canRebindDeletedBranchToDefaultBranch
            ? "clean worktree with deleted recorded branch is already on the default branch"
            : canRestoreRecordedBranchOverContainedHead
              ? "clean worktree HEAD is already contained in the recorded branch, so restoring it abandons no commits"
              : canRescueDivergedDetachedHead
                ? "clean detached worktree HEAD diverged from the recorded branch, so its commits are named on a rescue branch before the recorded branch is restored"
                : `clean worktree HEAD is on live branch "${input.actualBranchName}", which keeps its commits reachable after the recorded branch is restored`
    : cleanliness !== "clean"
      ? inProgressOperation
        ? `worktree is not clean and a git ${GIT_IN_PROGRESS_OPERATION_LABELS[inProgressOperation]} is in progress`
        : "worktree is not clean"
      : !registered
        ? "worktree path is not registered"
      : !registeredBranchMatchesHead
        ? "registered worktree branch does not match HEAD"
      : !expectedBranchExists
        ? actualBranchIsDefaultBranch
          ? "recorded branch is deleted but worktree is clean and already on the default branch"
          : "expected branch does not exist"
      : liveContention
        ? formatBranchContentionRefusal("recorded branch restore", liveContention)
        : !sameHead
          ? "expected branch and current HEAD differ"
          : "safe repair could not be proven";
  const fingerprint = fingerprintWorkspaceBranchIncoherence({
    sourceIssueId: input.sourceIssue?.id ?? null,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    worktreePath: input.worktreePath,
    expectedBranch: input.expectedBranchName,
    actualBranch: input.actualBranchName,
    cleanliness,
    expectedHeadSha,
    actualHeadSha,
  });

  return {
    reason: GIT_WORKTREE_BRANCH_INCOHERENCE_REASON,
    fingerprint,
    sourceIssueId: input.sourceIssue?.id ?? null,
    sourceIdentifier: input.sourceIssue?.identifier ?? null,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    worktreePath: path.resolve(input.worktreePath),
    repoRoot: path.resolve(input.repoRoot),
    expectedBranch: input.expectedBranchName,
    actualBranch: input.actualBranchName,
    cleanliness,
    inProgressOperation,
    statusEntryCount: statusLines?.length ?? null,
    dirtyPathSample,
    contention,
    provenance: {
      expectedBranchRef: `refs/heads/${input.expectedBranchName}`,
      actualBranchRef,
      registeredBranchRef,
      registeredPathFound: Boolean(registered),
      registeredBranchMatchesHead,
      expectedBranchExists,
      actualBranchExists,
      expectedHeadSha,
      actualHeadSha,
      sameHead,
      ancestryVerdict,
      defaultBranch,
      actualBranchIsDefaultBranch,
      plainLanguageReason,
    },
    safeRepair: {
      eligible,
      attempted: false,
      succeeded: false,
      reason: safeRepairReason,
      blockedOnlyByLiveContention: !eligible
        && cleanliness === "clean"
        && Boolean(registered)
        && registeredBranchMatchesHead
        && expectedBranchExists
        && Boolean(liveContention),
    },
  };
}

function branchIncoherenceValidationFailure(evidence: GitWorktreeBranchIncoherenceEvidence) {
  const message = evidence.reason === WORKTREE_METADATA_MISSING_REASON
    ? `Execution workspace at "${evidence.worktreePath}" is missing its git worktree metadata. Safe repair ${evidence.safeRepair.succeeded ? "succeeded" : "was not completed"}: ${evidence.safeRepair.reason}.`
    : `Execution workspace git worktree expected branch "${evidence.expectedBranch}" but found "${formatBranchForMessage(evidence.actualBranch)}" at "${evidence.worktreePath}". Safe repair ${evidence.safeRepair.succeeded ? "succeeded" : "was not completed"}: ${evidence.safeRepair.reason}.`;
  // Retag a refusal whose only blocker clears on its own, so recovery retries
  // it instead of waiting for a manual repair.
  const transientReason = evidence.reason !== GIT_WORKTREE_BRANCH_INCOHERENCE_REASON || evidence.safeRepair.succeeded
    ? null
    : evidence.safeRepair.blockedOnlyByLiveContention === true && evidence.contention?.activeRun
      ? GIT_WORKTREE_LIVE_CONTENTION_REASON
      : evidence.safeRepair.blockedOnlyByRepairBusy === true
        ? GIT_WORKTREE_REPAIR_BUSY_REASON
        : null;
  return new WorkspaceRuntimeValidationFailure(
    message,
    {
      workspaceValidation: transientReason ? { ...evidence, reason: transientReason } : evidence,
    },
  );
}

function formatBranchContentionRefusal(repairLabel: string, contention: GitWorktreeBranchContention) {
  const activeRunText = contention.activeRun
    ? ` with active run ${contention.activeRun.id}`
    : " with no active run";
  return `${repairLabel} refused because workspace ${contention.claimedByWorkspaceId} already claims the live branch${activeRunText}`;
}

function formatDirtyQuarantineContentionRefusal(contention: GitWorktreeBranchContention) {
  return formatBranchContentionRefusal("dirty quarantine repair", contention);
}

function isGitIndexContentionError(error: unknown) {
  return (
    gitErrorIncludes(error, "index.lock") ||
    gitErrorIncludes(error, "index lock") ||
    gitErrorIncludes(error, "another git process")
  );
}

function formatDirtyQuarantineFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (isGitIndexContentionError(error)) {
    return `dirty quarantine repair aborted because git reported index contention: ${message}`;
  }
  return `dirty quarantine repair failed: ${message}`;
}

function formatDirtyQuarantineAuditComment(input: {
  evidence: GitWorktreeBranchIncoherenceEvidence;
  rescueBranch: string;
  rescueCommitSha: string;
  fileCount: number;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  claimant: GitWorktreeBranchContention | null;
}) {
  const dirtySample = input.evidence.dirtyPathSample.length > 0
    ? input.evidence.dirtyPathSample.map((entry) => `\`${entry}\``).join(", ")
    : "`none captured`";
  return [
    "Execution workspace dirty worktree quarantined before restore.",
    "",
    `- Source issue: ${formatIssueReference(input.evidence.sourceIssueId, input.evidence.sourceIdentifier ?? input.sourceIssue?.identifier ?? null)}`,
    `- Workspace: \`${input.evidence.executionWorkspaceId ?? "unpersisted"}\``,
    `- Worktree: \`${input.evidence.worktreePath}\``,
    `- Recorded branch: \`${input.evidence.expectedBranch}\``,
    `- Live branch: \`${formatBranchForMessage(input.evidence.actualBranch)}\``,
    `- Rescue branch: \`${input.rescueBranch}\``,
    `- Rescue commit: \`${input.rescueCommitSha}\``,
    `- Dirty file count: \`${input.fileCount}\``,
    `- Dirty path sample: ${dirtySample}`,
    ...(input.evidence.inProgressOperation
      ? [`- Interrupted operation: \`git ${GIT_IN_PROGRESS_OPERATION_LABELS[input.evidence.inProgressOperation]}\` (state cleared after rescue; resolution preserved on the rescue branch)`]
      : []),
    `- Fingerprint: \`${input.evidence.fingerprint}\``,
    input.claimant
      ? `- Claimant: workspace \`${input.claimant.claimedByWorkspaceId}\` on issue ${formatIssueReference(input.claimant.claimedByIssueId, input.claimant.claimedByIssueIdentifier)}${input.claimant.activeRun ? ` with active run \`${input.claimant.activeRun.id}\`` : " with no active run"}`
      : "- Claimant: none",
  ].join("\n");
}

async function writeDirtyQuarantineAuditComments(input: {
  db: Db;
  companyId: string;
  evidence: GitWorktreeBranchIncoherenceEvidence;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  rescueBranch: string;
  rescueCommitSha: string;
  fileCount: number;
  heartbeatRunId: string | null;
}): Promise<{ sourceAuditCommentId: string | null; claimantAuditCommentId: string | null }> {
  const body = formatDirtyQuarantineAuditComment({
    evidence: input.evidence,
    rescueBranch: input.rescueBranch,
    rescueCommitSha: input.rescueCommitSha,
    fileCount: input.fileCount,
    sourceIssue: input.sourceIssue,
    claimant: input.evidence.contention,
  });
  let sourceAuditCommentId: string | null = null;
  let claimantAuditCommentId: string | null = null;
  const now = new Date();
  const sourceIssueId = input.evidence.sourceIssueId;
  if (sourceIssueId) {
    const [sourceComment] = await insertIssueComment(input.db, {
      companyId: input.companyId,
      issueId: sourceIssueId,
      authorAgentId: null,
      authorUserId: null,
      authorType: "system",
      createdByRunId: input.heartbeatRunId,
      body,
    });
    sourceAuditCommentId = sourceComment?.id ?? null;
    await input.db.transaction(async tx => {
      await notifyStatusCardIssueChange(tx, input.companyId);
      await tx.update(issues).set({ updatedAt: now }).where(eq(issues.id, sourceIssueId));
    });
  }

  const claimantIssueId = input.evidence.contention?.claimedByIssueId ?? null;
  if (claimantIssueId && claimantIssueId !== input.evidence.sourceIssueId) {
    const [claimantComment] = await insertIssueComment(input.db, {
      companyId: input.companyId,
      issueId: claimantIssueId,
      authorAgentId: null,
      authorUserId: null,
      authorType: "system",
      createdByRunId: input.heartbeatRunId,
      body,
    });
    claimantAuditCommentId = claimantComment?.id ?? null;
    await input.db.transaction(async tx => {
      await notifyStatusCardIssueChange(tx, input.companyId);
      await tx.update(issues).set({ updatedAt: now }).where(eq(issues.id, claimantIssueId));
    });
  }

  return { sourceAuditCommentId, claimantAuditCommentId };
}

async function logDirtyQuarantineActivity(input: {
  db: Db;
  companyId: string;
  evidence: GitWorktreeBranchIncoherenceEvidence;
  rescueBranch: string;
  rescueCommitSha: string;
  fileCount: number;
  heartbeatRunId: string | null;
  sourceAuditCommentId: string | null;
  claimantAuditCommentId: string | null;
}) {
  await logActivity(input.db, {
    companyId: input.companyId,
    actorType: "system",
    actorId: "workspace_runtime",
    runId: input.heartbeatRunId,
    action: "execution_workspace.dirty_worktree_quarantined",
    entityType: input.evidence.executionWorkspaceId ? "execution_workspace" : "issue",
    entityId: input.evidence.executionWorkspaceId ?? input.evidence.sourceIssueId ?? input.companyId,
    details: {
      reason: GIT_WORKTREE_BRANCH_INCOHERENCE_REASON,
      sourceIssueId: input.evidence.sourceIssueId,
      executionWorkspaceId: input.evidence.executionWorkspaceId,
      worktreePath: input.evidence.worktreePath,
      expectedBranch: input.evidence.expectedBranch,
      actualBranch: input.evidence.actualBranch,
      rescueBranch: input.rescueBranch,
      rescueCommitSha: input.rescueCommitSha,
      fileCount: input.fileCount,
      dirtyPathSample: input.evidence.dirtyPathSample,
      fingerprint: input.evidence.fingerprint,
      contention: input.evidence.contention,
      sourceAuditCommentId: input.sourceAuditCommentId,
      claimantAuditCommentId: input.claimantAuditCommentId,
      actor: {
        type: "system",
        id: "workspace_runtime",
        source: "workspace_runtime",
      },
    },
  });
}

async function recordDirtyQuarantineOperation(input: {
  recorder?: WorkspaceOperationRecorder | null;
  phase?: "worktree_prepare" | "workspace_finalize";
  cwd: string;
  evidence: GitWorktreeBranchIncoherenceEvidence;
  rescueBranch: string;
  rescueCommitSha: string;
  fileCount: number;
  sourceAuditCommentId: string | null;
  claimantAuditCommentId: string | null;
}) {
  if (!input.recorder) return;
  await input.recorder.recordOperation({
    phase: input.phase ?? "worktree_prepare",
    cwd: input.cwd,
    metadata: {
      repoRoot: input.evidence.repoRoot,
      worktreePath: input.evidence.worktreePath,
      expectedBranchName: input.evidence.expectedBranch,
      actualBranchName: input.evidence.actualBranch,
      branchIncoherenceDirtyQuarantineRepair: true,
      rescueBranch: input.rescueBranch,
      rescueCommitSha: input.rescueCommitSha,
      fileCount: input.fileCount,
      dirtyPathSample: input.evidence.dirtyPathSample,
      fingerprint: input.evidence.fingerprint,
      sourceIssueId: input.evidence.sourceIssueId,
      executionWorkspaceId: input.evidence.executionWorkspaceId,
      sourceAuditCommentId: input.sourceAuditCommentId,
      claimantAuditCommentId: input.claimantAuditCommentId,
    },
    run: async () => ({
      status: "succeeded",
      system:
        `Quarantined dirty git worktree state on ${input.rescueBranch} (${formatShortSha(input.rescueCommitSha)}) and restored recorded branch ${input.evidence.expectedBranch}.\n`,
    }),
  });
}

async function quarantineDirtyWorktreeBranchIncoherence(input: {
  db: Db;
  repoRoot: string;
  worktreePath: string;
  expectedBranchName: string;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  executionWorkspaceId: string | null;
  heartbeatRunId: string | null;
  evidence: GitWorktreeBranchIncoherenceEvidence;
  phase?: "worktree_prepare" | "workspace_finalize";
  recorder?: WorkspaceOperationRecorder | null;
  // Set only when the recorded branch no longer exists: the sha to recreate it at, which is the
  // worktree's HEAD from before the rescue commit moved it.
  recreateRecordedBranchAtSha?: string | null;
}): Promise<DirtyQuarantineRepairResult> {
  const companyId = await readIssueCompanyId(input.db, input.evidence.sourceIssueId);
  if (!companyId) {
    input.evidence.safeRepair.eligible = false;
    input.evidence.safeRepair.reason = "dirty quarantine repair requires a source issue company for audit";
    throw branchIncoherenceValidationFailure(input.evidence);
  }

  const freshContention = await findGitWorktreeBranchContention({
    db: input.db,
    sourceIssue: input.sourceIssue,
    executionWorkspaceId: input.executionWorkspaceId,
    worktreePath: input.worktreePath,
    actualBranchName: input.evidence.actualBranch,
  });
  input.evidence.contention = freshContention;
  if (freshContention) {
    input.evidence.safeRepair.eligible = false;
    input.evidence.safeRepair.reason = formatDirtyQuarantineContentionRefusal(freshContention);
    input.evidence.safeRepair.blockedOnlyByLiveContention = true;
    throw branchIncoherenceValidationFailure(input.evidence);
  }

  const rescueBranch = buildDirtyQuarantineRescueBranch(input.sourceIssue);
  const fileCount = input.evidence.statusEntryCount ?? input.evidence.dirtyPathSample.length;
  const baseMetadata = {
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    expectedBranchName: input.expectedBranchName,
    actualBranchName: input.evidence.actualBranch,
    branchIncoherenceDirtyQuarantineRepair: true,
    rescueBranch,
    fingerprint: input.evidence.fingerprint,
    sourceIssueId: input.evidence.sourceIssueId,
    executionWorkspaceId: input.evidence.executionWorkspaceId,
    fileCount,
    dirtyPathSample: input.evidence.dirtyPathSample,
    contention: input.evidence.contention,
  };

  let rescueBranchCreated = false;
  let expectedBranchRestored = false;
  try {
    await assertGitIndexIsUnlocked(input.worktreePath);
    await recordGitOperation(input.recorder, {
      phase: input.phase ?? "worktree_prepare",
      args: ["checkout", "-b", rescueBranch],
      cwd: input.worktreePath,
      metadata: baseMetadata,
      successMessage: `Created rescue branch ${rescueBranch} for dirty git worktree state at ${input.worktreePath}\n`,
      failureLabel: `git checkout -b ${rescueBranch}`,
    });
    rescueBranchCreated = true;
    await recordGitOperation(input.recorder, {
      phase: input.phase ?? "worktree_prepare",
      args: ["add", "-A"],
      cwd: input.worktreePath,
      metadata: baseMetadata,
      successMessage: `Staged dirty git worktree state for rescue branch ${rescueBranch}\n`,
      failureLabel: "git add -A",
    });
    await recordGitOperation(input.recorder, {
      phase: input.phase ?? "worktree_prepare",
      args: [
        "commit",
        "-m",
        "Paperclip dirty workspace rescue",
        "-m",
        [
          `Source-Issue: ${input.evidence.sourceIdentifier ?? input.evidence.sourceIssueId ?? "unknown"}`,
          `Run-Id: ${input.heartbeatRunId ?? "unknown"}`,
          `Recorded-Branch: ${input.expectedBranchName}`,
          `Live-Branch: ${formatBranchForMessage(input.evidence.actualBranch)}`,
          `Fingerprint: ${input.evidence.fingerprint}`,
        ].join("\n"),
      ],
      cwd: input.worktreePath,
      metadata: baseMetadata,
      successMessage: `Committed dirty git worktree state to rescue branch ${rescueBranch}\n`,
      failureLabel: "git commit dirty workspace rescue",
    });
    const rescueCommitSha = await runGit(["rev-parse", "HEAD"], input.worktreePath);
    const recreateAtSha = input.recreateRecordedBranchAtSha ?? null;
    // `checkout -B <branch> <sha>` rather than a plain checkout when the recorded branch is gone:
    // the rescue commit already moved HEAD, so the branch has to be pinned back to the sha the
    // worktree was on before the rescue, not to wherever HEAD sits now.
    const restoreArgs = recreateAtSha
      ? ["checkout", "--ignore-other-worktrees", "-B", input.expectedBranchName, recreateAtSha]
      : ["checkout", input.expectedBranchName];
    await recordGitOperation(input.recorder, {
      phase: input.phase ?? "worktree_prepare",
      args: restoreArgs,
      cwd: input.worktreePath,
      metadata: {
        ...baseMetadata,
        rescueCommitSha,
        ...(recreateAtSha ? { recreatedRecordedBranchAtSha: recreateAtSha } : {}),
      },
      successMessage: recreateAtSha
        ? `Recreated deleted recorded branch ${input.expectedBranchName} at ${formatShortSha(recreateAtSha)} after dirty workspace rescue ${rescueBranch}\n`
        : `Restored recorded branch ${input.expectedBranchName} after dirty workspace rescue ${rescueBranch}\n`,
      failureLabel: recreateAtSha
        ? `git checkout -B ${input.expectedBranchName} ${formatShortSha(recreateAtSha)}`
        : `git checkout ${input.expectedBranchName}`,
    });
    expectedBranchRestored = true;

    // A run that died mid-rebase (or mid-merge/cherry-pick/revert/bisect)
    // leaves the operation's state directory behind even after the recorded
    // branch is checked out, which wedges the next git command in the
    // worktree. The rescue commit above already preserved the in-flight
    // resolution, so clearing the state metadata here loses nothing.
    let clearedInProgressOperation: GitWorktreeInProgressOperation | null = null;
    const lingeringOperation = await detectGitWorktreeInProgressOperation(input.worktreePath);
    if (lingeringOperation) {
      const operationLabel = GIT_IN_PROGRESS_OPERATION_LABELS[lingeringOperation];
      const quitArgs = GIT_IN_PROGRESS_OPERATION_QUIT_ARGS[lingeringOperation];
      await recordGitOperation(input.recorder, {
        phase: input.phase ?? "worktree_prepare",
        args: quitArgs,
        cwd: input.worktreePath,
        metadata: {
          ...baseMetadata,
          clearedInProgressOperation: lingeringOperation,
        },
        successMessage: `Cleared interrupted git ${operationLabel} state after dirty workspace rescue ${rescueBranch}\n`,
        failureLabel: `git ${quitArgs.join(" ")}`,
      });
      const stillInProgress = await detectGitWorktreeInProgressOperation(input.worktreePath);
      if (stillInProgress) {
        input.evidence.safeRepair.succeeded = false;
        input.evidence.safeRepair.reason =
          `dirty quarantine repair could not clear the interrupted git ${GIT_IN_PROGRESS_OPERATION_LABELS[stillInProgress]} state`;
        throw branchIncoherenceValidationFailure(input.evidence);
      }
      clearedInProgressOperation = lingeringOperation;
    }

    const repairedBranch = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], input.worktreePath)
      .catch(ifGitFails(() => null));
    if (repairedBranch !== input.expectedBranchName) {
      input.evidence.safeRepair.succeeded = false;
      input.evidence.safeRepair.reason =
        `dirty quarantine repair checked out ${formatBranchForMessage(repairedBranch)} instead of ${input.expectedBranchName}`;
      throw branchIncoherenceValidationFailure(input.evidence);
    }
    const repairedStatus = await runExpensiveGitStatus({
      args: ["status", "--porcelain", "--untracked-files=all"],
      cwd: input.worktreePath,
      operation: "workspace_runtime.dirty_quarantine_verify",
      fairnessKeys: [
        ...(input.executionWorkspaceId ? [`workspace:${input.executionWorkspaceId}`] : []),
        ...(input.sourceIssue?.id ? [`issue:${input.sourceIssue.id}`] : []),
      ],
    });
    if (repairedStatus.trim().length > 0) {
      input.evidence.safeRepair.succeeded = false;
      input.evidence.safeRepair.reason = "dirty quarantine repair completed but the worktree is still dirty";
      throw branchIncoherenceValidationFailure(input.evidence);
    }

    const comments = await writeDirtyQuarantineAuditComments({
      db: input.db,
      companyId,
      evidence: input.evidence,
      sourceIssue: input.sourceIssue,
      rescueBranch,
      rescueCommitSha,
      fileCount,
      heartbeatRunId: input.heartbeatRunId,
    });
    await logDirtyQuarantineActivity({
      db: input.db,
      companyId,
      evidence: input.evidence,
      rescueBranch,
      rescueCommitSha,
      fileCount,
      heartbeatRunId: input.heartbeatRunId,
      sourceAuditCommentId: comments.sourceAuditCommentId,
      claimantAuditCommentId: comments.claimantAuditCommentId,
    });
    await recordDirtyQuarantineOperation({
      recorder: input.recorder,
      phase: input.phase,
      cwd: input.worktreePath,
      evidence: input.evidence,
      rescueBranch,
      rescueCommitSha,
      fileCount,
      sourceAuditCommentId: comments.sourceAuditCommentId,
      claimantAuditCommentId: comments.claimantAuditCommentId,
    });
    return {
      rescueBranch,
      rescueCommitSha,
      fileCount,
      clearedInProgressOperation,
      ...comments,
    };
  } catch (error) {
    throwIfRepositoryUnavailable(error);
    if (rescueBranchCreated && !expectedBranchRestored) {
      // When the recorded branch was deleted there is nothing to go back to under that name, so
      // fall back to the branch the worktree was actually on. Otherwise a failed rescue leaves the
      // worktree parked on the rescue branch, and the next dispatch would fold the quarantined
      // dirty commit into the recorded branch it recreates.
      const rollbackTarget = input.recreateRecordedBranchAtSha && input.evidence.actualBranch
        ? input.evidence.actualBranch
        : input.expectedBranchName;
      await runGit(["checkout", rollbackTarget], input.worktreePath).catch(() => null);
    }
    if (error instanceof WorkspaceRuntimeValidationFailure) throw error;
    input.evidence.safeRepair.succeeded = false;
    input.evidence.safeRepair.reason = formatDirtyQuarantineFailure(error);
    input.evidence.safeRepair.blockedOnlyByRepairBusy = isGitIndexContentionError(error);
    throw branchIncoherenceValidationFailure(input.evidence);
  }
}

async function recordForwardBranchReconcileOperation(input: {
  recorder?: WorkspaceOperationRecorder | null;
  phase?: "worktree_prepare" | "workspace_finalize";
  cwd: string;
  repoRoot: string;
  worktreePath: string;
  expectedBranchName: string;
  actualBranchName: string;
  executionWorkspaceId: string | null;
  sourceIssueId: string | null;
  fingerprint: string;
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
  ancestryVerdict: GitWorktreeBranchAncestryVerdict;
  mode: "record_updated" | "adopt_for_realize";
  auditCommentId?: string | null;
  recoveryActionId?: string | null;
}) {
  if (!input.recorder) return;

  await input.recorder.recordOperation({
    phase: input.phase ?? "worktree_prepare",
    cwd: input.cwd,
    metadata: {
      repoRoot: input.repoRoot,
      worktreePath: input.worktreePath,
      expectedBranchName: input.expectedBranchName,
      actualBranchName: input.actualBranchName,
      branchIncoherenceReconcileForward: true,
      reconcileMode: input.mode,
      fingerprint: input.fingerprint,
      sourceIssueId: input.sourceIssueId,
      executionWorkspaceId: input.executionWorkspaceId,
      expectedHeadSha: input.expectedHeadSha,
      actualHeadSha: input.actualHeadSha,
      ancestryVerdict: input.ancestryVerdict,
      auditCommentId: input.auditCommentId ?? null,
      recoveryActionId: input.recoveryActionId ?? null,
    },
    run: async () => ({
      status: "succeeded",
      system:
        input.mode === "record_updated"
          ? `Reconciled execution workspace branch record from ${input.expectedBranchName} to ${input.actualBranchName}; worktree left unchanged.\n`
          : `Adopted live git worktree branch ${input.actualBranchName} for this execution workspace realization; worktree left unchanged.\n`,
    }),
  });
}

async function logForwardBranchReconcileActivity(input: {
  db: Db;
  companyId: string;
  executionWorkspaceId: string;
  sourceIssueId: string | null;
  runId: string | null;
  mode: ExecutionWorkspaceBranchReconcileMode;
  reason: string | null;
  fromBranch: string;
  toBranch: string;
  fromSha: string | null;
  toSha: string | null;
  ancestryVerdict: GitWorktreeBranchAncestryVerdict;
  fingerprint: string;
  auditCommentId: string | null;
  recoveryActionId: string | null;
}) {
  await logActivity(input.db, {
    companyId: input.companyId,
    actorType: "system",
    actorId: "workspace_runtime",
    runId: input.runId,
    action: "execution_workspace.branch_reconciled",
    entityType: "execution_workspace",
    entityId: input.executionWorkspaceId,
    details: {
      mode: input.mode,
      reason: input.reason,
      fromBranch: input.fromBranch,
      toBranch: input.toBranch,
      fromSha: input.fromSha,
      toSha: input.toSha,
      ancestryVerdict: input.ancestryVerdict,
      fingerprint: input.fingerprint,
      sourceIssueId: input.sourceIssueId,
      auditCommentId: input.auditCommentId,
      recoveryActionId: input.recoveryActionId,
      actor: {
        type: "system",
        id: "workspace_runtime",
        source: "workspace_runtime",
      },
    },
  });
}

export async function reconcilePendingForwardBranchAfterPersistence(input: {
  db: Db;
  executionWorkspaceId: string;
  pending: PendingForwardBranchReconcile;
  heartbeatRunId?: string | null;
  reconcileOperationPhase?: "worktree_prepare" | "workspace_finalize";
  recorder?: WorkspaceOperationRecorder | null;
}) {
  const result = await executionWorkspaceService(input.db).reconcileExecutionWorkspaceBranch(
    input.executionWorkspaceId,
    {
      mode: "forward",
      reason: input.pending.reason,
      alternateRecoveryFingerprints: [input.pending.prePersistenceFingerprint],
      actor: {
        actorType: "system",
        actorId: "workspace_runtime",
        agentId: null,
        runId: input.heartbeatRunId ?? null,
      },
    },
  );
  await logForwardBranchReconcileActivity({
    db: input.db,
    companyId: result.workspace.companyId,
    executionWorkspaceId: result.workspace.id,
    sourceIssueId: result.workspace.sourceIssueId,
    runId: input.heartbeatRunId ?? null,
    mode: "forward",
    reason: input.pending.reason,
    fromBranch: result.inspection.fromBranch,
    toBranch: result.inspection.toBranch,
    fromSha: result.inspection.fromSha,
    toSha: result.inspection.toSha,
    ancestryVerdict: result.inspection.ancestryVerdict,
    fingerprint: result.inspection.fingerprint,
    auditCommentId: result.auditCommentId,
    recoveryActionId: result.recoveryAction?.id ?? null,
  });
  await recordForwardBranchReconcileOperation({
    recorder: input.recorder,
    phase: input.reconcileOperationPhase,
    cwd: result.inspection.worktreePath,
    repoRoot: result.inspection.repoRoot,
    worktreePath: result.inspection.worktreePath,
    expectedBranchName: result.inspection.fromBranch,
    actualBranchName: result.inspection.toBranch,
    executionWorkspaceId: result.workspace.id,
    sourceIssueId: result.workspace.sourceIssueId,
    fingerprint: result.inspection.fingerprint,
    expectedHeadSha: result.inspection.fromSha,
    actualHeadSha: result.inspection.toSha,
    ancestryVerdict: result.inspection.ancestryVerdict,
    mode: "adopt_for_realize",
    auditCommentId: result.auditCommentId,
    recoveryActionId: result.recoveryAction?.id ?? null,
  });
  return result;
}

export async function ensureGitWorktreeBranchCoherent(input: {
  db?: Db | null;
  repoRoot: string;
  worktreePath: string;
  expectedBranchName: string | null;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  executionWorkspaceId?: string | null;
  /**
   * SUP-11520: the workspace row that is *asking* for this repair, for callers that can name it
   * but do not own it. Defaults to `executionWorkspaceId`. It is used for one thing only —
   * excluding the asker from the branch-contention search — and never grants record writes.
   */
  contentionExcludeExecutionWorkspaceId?: string | null;
  actualBranchName?: string | null;
  heartbeatRunId?: string | null;
  enableWorkspaceBranchReconcileForward?: boolean;
  enableWorkspaceDirtyQuarantineRepair?: boolean;
  persistForwardReconcile?: boolean;
  reconcileOperationPhase?: "worktree_prepare" | "workspace_finalize";
  recorder?: WorkspaceOperationRecorder | null;
  preserveRecordedCheckoutBranch?: boolean;
}): Promise<GitWorktreeBranchCoherenceResult> {
  const expectedBranchName = input.expectedBranchName?.trim();
  if (!expectedBranchName) return { branchName: null, reconciledForward: false, warnings: [] };

  const currentBranch = input.actualBranchName !== undefined
    ? input.actualBranchName
    : await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], input.worktreePath).catch(ifGitFails(() => null));
  if (currentBranch === expectedBranchName) {
    return { branchName: expectedBranchName, reconciledForward: false, warnings: [] };
  }

  const evidence = await inspectGitWorktreeBranchIncoherence({
    db: input.db ?? null,
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    expectedBranchName,
    actualBranchName: currentBranch,
    sourceIssue: input.sourceIssue,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    contentionExcludeExecutionWorkspaceId:
      input.contentionExcludeExecutionWorkspaceId ?? input.executionWorkspaceId ?? null,
    preserveRecordedCheckoutBranch: input.preserveRecordedCheckoutBranch === true,
  });

  if (evidence.reason === WORKTREE_METADATA_MISSING_REASON) {
    throw branchIncoherenceValidationFailure(evidence);
  }

  if (evidence.cleanliness === "dirty" && input.enableWorkspaceDirtyQuarantineRepair === true) {
    if (!input.db) {
      evidence.safeRepair.reason = "dirty quarantine repair requires database access for claimant checks and audit";
      throw branchIncoherenceValidationFailure(evidence);
    }
    if (!evidence.provenance.registeredPathFound) {
      evidence.safeRepair.reason = "dirty quarantine repair requires a registered git worktree path";
      throw branchIncoherenceValidationFailure(evidence);
    }
    // A deleted recorded branch used to be an unconditional refusal, which dead-blocked every later
    // dispatch for an issue whose agent had merely renamed its branch. The refusal is not what keeps
    // commits safe here: the deletion already happened, and recreating the branch at the worktree's
    // current HEAD makes nothing unreachable that was still reachable a moment ago. What it cannot
    // do is recover whatever the branch pointed at before it was deleted, so the repair is only
    // allowed when there is a HEAD to recreate from, and it always says so in the warning.
    const recordedBranchRecreateSha = evidence.provenance.expectedBranchExists
      ? null
      : evidence.provenance.actualHeadSha;
    if (!evidence.provenance.expectedBranchExists && !recordedBranchRecreateSha) {
      evidence.safeRepair.reason =
        "dirty quarantine repair requires the recorded branch to exist, or a resolvable worktree HEAD to recreate it from";
      throw branchIncoherenceValidationFailure(evidence);
    }
    if (evidence.contention) {
      evidence.safeRepair.eligible = false;
      evidence.safeRepair.reason = formatDirtyQuarantineContentionRefusal(evidence.contention);
      evidence.safeRepair.blockedOnlyByLiveContention = true;
      throw branchIncoherenceValidationFailure(evidence);
    }
    await assertDirtyQuarantineRuntimeServicesStopped({
      db: input.db,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      evidence,
    });
    evidence.safeRepair.eligible = true;
    evidence.safeRepair.attempted = true;
    evidence.safeRepair.reason = "dirty worktree can be quarantined on a rescue branch before restoring the recorded branch";
    const result = await quarantineDirtyWorktreeBranchIncoherence({
      db: input.db,
      repoRoot: input.repoRoot,
      worktreePath: input.worktreePath,
      expectedBranchName,
      sourceIssue: input.sourceIssue,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      heartbeatRunId: input.heartbeatRunId ?? null,
      evidence,
      phase: input.reconcileOperationPhase,
      recorder: input.recorder ?? null,
      recreateRecordedBranchAtSha: recordedBranchRecreateSha,
    });
    evidence.safeRepair.succeeded = true;
    const recreatedNote = recordedBranchRecreateSha
      ? `; recorded branch had been deleted and was recreated at ${formatShortSha(recordedBranchRecreateSha)}`
      : "";
    evidence.safeRepair.reason = result.clearedInProgressOperation
      ? `dirty worktree quarantined on ${result.rescueBranch} at ${formatShortSha(result.rescueCommitSha)}; interrupted git ${GIT_IN_PROGRESS_OPERATION_LABELS[result.clearedInProgressOperation]} state cleared${recreatedNote}`
      : `dirty worktree quarantined on ${result.rescueBranch} at ${formatShortSha(result.rescueCommitSha)}${recreatedNote}`;
    return {
      branchName: expectedBranchName,
      reconciledForward: false,
      dirtyQuarantineRepair: result,
      warnings: [
        `Execution workspace dirty worktree state was quarantined on rescue branch "${result.rescueBranch}" (${formatShortSha(result.rescueCommitSha)}; ${result.fileCount} ${result.fileCount === 1 ? "file" : "files"}) before restoring recorded branch "${expectedBranchName}".${result.clearedInProgressOperation ? ` An interrupted git ${GIT_IN_PROGRESS_OPERATION_LABELS[result.clearedInProgressOperation]} was also cleared; its in-flight state is preserved on the rescue branch.` : ""}${recordedBranchRecreateSha ? ` Recorded branch "${expectedBranchName}" had been deleted from the repository and was recreated at ${formatShortSha(recordedBranchRecreateSha)}, the commit this worktree was on; any history it pointed at before the deletion is not recoverable from the worktree and may need to be restored from a reflog or a remote.` : ""}`,
      ],
    };
  }

  // A recorded branch that no longer exists anywhere has no commits to lose, so
  // adopting the clean checked-out branch is trivially forward-only. This is the
  // steady state left behind when an agent renames its task branch (e.g. to a
  // feat/* PR branch) and the recorded branch was never created or was deleted.
  const recordedBranchMissingButAdoptable =
    !evidence.provenance.expectedBranchExists &&
    evidence.provenance.actualBranchExists === true &&
    evidence.provenance.registeredBranchMatchesHead;
  if (
    input.enableWorkspaceBranchReconcileForward === true &&
    evidence.cleanliness === "clean" &&
    currentBranch &&
    ((evidence.provenance.ancestryVerdict === "ancestor" && !evidence.provenance.sameHead) ||
      recordedBranchMissingButAdoptable)
  ) {
    const reason = evidence.provenance.expectedBranchExists
      ? "Automatic forward reconciliation: recorded branch is an ancestor of the checked-out branch."
      : "Automatic forward reconciliation: the recorded branch no longer exists, so Paperclip adopted the clean checked-out branch.";
    if (input.executionWorkspaceId && input.persistForwardReconcile !== false) {
      if (!input.db) {
        evidence.safeRepair.reason = "forward reconciliation requires database access to update the execution workspace record";
        throw branchIncoherenceValidationFailure(evidence);
      }
      try {
        const result = await executionWorkspaceService(input.db).reconcileExecutionWorkspaceBranch(
          input.executionWorkspaceId,
          {
            mode: "forward",
            reason,
            actor: {
              actorType: "system",
              actorId: "workspace_runtime",
              agentId: null,
              runId: input.heartbeatRunId ?? null,
            },
          },
        );
        await logForwardBranchReconcileActivity({
          db: input.db,
          companyId: result.workspace.companyId,
          executionWorkspaceId: result.workspace.id,
          sourceIssueId: result.workspace.sourceIssueId ?? evidence.sourceIssueId ?? null,
          runId: input.heartbeatRunId ?? null,
          mode: "forward",
          reason,
          fromBranch: result.inspection.fromBranch,
          toBranch: result.inspection.toBranch,
          fromSha: result.inspection.fromSha,
          toSha: result.inspection.toSha,
          ancestryVerdict: result.inspection.ancestryVerdict,
          fingerprint: result.inspection.fingerprint,
          auditCommentId: result.auditCommentId,
          recoveryActionId: result.recoveryAction?.id ?? null,
        });
        await recordForwardBranchReconcileOperation({
          recorder: input.recorder,
          phase: input.reconcileOperationPhase,
          cwd: input.worktreePath,
          repoRoot: result.inspection.repoRoot,
          worktreePath: result.inspection.worktreePath,
          expectedBranchName: result.inspection.fromBranch,
          actualBranchName: result.inspection.toBranch,
          executionWorkspaceId: result.workspace.id,
          sourceIssueId: result.workspace.sourceIssueId ?? evidence.sourceIssueId ?? null,
          fingerprint: result.inspection.fingerprint,
          expectedHeadSha: result.inspection.fromSha,
          actualHeadSha: result.inspection.toSha,
          ancestryVerdict: result.inspection.ancestryVerdict,
          mode: "record_updated",
          auditCommentId: result.auditCommentId,
          recoveryActionId: result.recoveryAction?.id ?? null,
        });
        return { branchName: result.inspection.toBranch, reconciledForward: true, warnings: [] };
      } catch (error) {
        throwIfRepositoryUnavailable(error);
        evidence.safeRepair.reason =
          `forward reconciliation failed: ${error instanceof Error ? error.message : String(error)}`;
        throw branchIncoherenceValidationFailure(evidence);
      }
    }

    if (!input.db) {
      evidence.safeRepair.reason = "forward reconciliation adoption requires database access to audit after workspace realization";
      throw branchIncoherenceValidationFailure(evidence);
    }
    return {
      branchName: currentBranch,
      reconciledForward: true,
      warnings: [],
      pendingForwardBranchReconcile: {
        recordedBranchName: expectedBranchName,
        adoptedBranchName: currentBranch,
        prePersistenceFingerprint: evidence.fingerprint,
        reason,
      },
    };
  }

  if (!evidence.safeRepair.eligible) {
    throw branchIncoherenceValidationFailure(evidence);
  }

  evidence.safeRepair.attempted = true;
  const warningPrefix =
    `Execution workspace branch metadata was self-healed from "${expectedBranchName}" to "${formatBranchForMessage(currentBranch)}" at ${input.worktreePath}.`;
  if (
    currentBranch &&
    evidence.provenance.actualBranchExists === true &&
    evidence.provenance.ancestryVerdict === "ancestor" &&
    !evidence.provenance.sameHead
  ) {
    evidence.safeRepair.succeeded = true;
    evidence.safeRepair.reason = "clean worktree adopted the checked-out branch because it is forward of the recorded branch";
    return {
      branchName: currentBranch,
      reconciledForward: false,
      warnings: [
        `${warningPrefix} The checked-out branch contains the recorded branch plus newer commits, so Paperclip adopted it for subsequent runs.`,
      ],
    };
  }

  if (
    currentBranch === null &&
    evidence.provenance.ancestryVerdict === "ancestor" &&
    !evidence.provenance.sameHead &&
    evidence.provenance.actualHeadSha
  ) {
    try {
      await recordGitOperation(input.recorder, {
        phase: "worktree_prepare",
        args: ["checkout", "-B", expectedBranchName, evidence.provenance.actualHeadSha],
        cwd: input.worktreePath,
        metadata: {
          repoRoot: input.repoRoot,
          worktreePath: input.worktreePath,
          expectedBranchName,
          actualBranchName: currentBranch,
          branchIncoherenceRepair: true,
          detachedHeadRepair: true,
          fingerprint: evidence.fingerprint,
          sourceIssueId: evidence.sourceIssueId,
          executionWorkspaceId: evidence.executionWorkspaceId,
        },
        successMessage: `Reattached detached git worktree HEAD at ${input.worktreePath} to ${expectedBranchName}\n`,
        failureLabel: `git checkout -B ${expectedBranchName} ${formatShortSha(evidence.provenance.actualHeadSha)}`,
      });
    } catch (error) {
      throwIfRepositoryUnavailable(error);
      evidence.safeRepair.succeeded = false;
      evidence.safeRepair.reason = `safe detached HEAD reattachment failed: ${error instanceof Error ? error.message : String(error)}`;
      throw branchIncoherenceValidationFailure(evidence);
    }

    const repairedBranch = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], input.worktreePath)
      .catch(ifGitFails(() => null));
    if (repairedBranch !== expectedBranchName) {
      evidence.safeRepair.succeeded = false;
      evidence.safeRepair.reason = `reattach completed but HEAD is ${formatBranchForMessage(repairedBranch)}`;
      throw branchIncoherenceValidationFailure(evidence);
    }

    evidence.safeRepair.succeeded = true;
    evidence.safeRepair.reason = "clean detached worktree HEAD was reattached to the recorded branch";
    return {
      branchName: expectedBranchName,
      reconciledForward: false,
      warnings: [
        `${warningPrefix} The detached HEAD contained the recorded branch plus newer commits, so Paperclip moved the recorded branch to that HEAD.`,
      ],
    };
  }

  if (
    !evidence.provenance.expectedBranchExists &&
    currentBranch &&
    evidence.provenance.actualBranchExists === true &&
    evidence.provenance.actualBranchIsDefaultBranch &&
    evidence.provenance.registeredBranchMatchesHead
  ) {
    if (input.db && input.executionWorkspaceId) {
      const reason = `Automatic default-branch rebind: recorded branch "${expectedBranchName}" was deleted; clean worktree is on the default branch "${currentBranch}".`;
      try {
        const result = await executionWorkspaceService(input.db).reconcileExecutionWorkspaceBranch(
          input.executionWorkspaceId,
          {
            mode: "default_branch_rebind",
            reason,
            alternateRecoveryFingerprints: [evidence.fingerprint],
            actor: { actorType: "system", actorId: "workspace_runtime", agentId: null, runId: input.heartbeatRunId ?? null },
          },
        );
        await logForwardBranchReconcileActivity({
          db: input.db,
          companyId: result.workspace.companyId,
          executionWorkspaceId: result.workspace.id,
          sourceIssueId: result.workspace.sourceIssueId ?? evidence.sourceIssueId ?? null,
          runId: input.heartbeatRunId ?? null,
          mode: "default_branch_rebind",
          reason,
          fromBranch: result.inspection.fromBranch,
          toBranch: result.inspection.toBranch,
          fromSha: result.inspection.fromSha,
          toSha: result.inspection.toSha,
          ancestryVerdict: result.inspection.ancestryVerdict,
          fingerprint: result.inspection.fingerprint,
          auditCommentId: result.auditCommentId,
          recoveryActionId: result.recoveryAction?.id ?? null,
        });
        await recordForwardBranchReconcileOperation({
          recorder: input.recorder,
          phase: input.reconcileOperationPhase,
          cwd: input.worktreePath,
          repoRoot: result.inspection.repoRoot,
          worktreePath: result.inspection.worktreePath,
          expectedBranchName: result.inspection.fromBranch,
          actualBranchName: result.inspection.toBranch,
          executionWorkspaceId: result.workspace.id,
          sourceIssueId: result.workspace.sourceIssueId ?? evidence.sourceIssueId ?? null,
          fingerprint: result.inspection.fingerprint,
          expectedHeadSha: result.inspection.fromSha,
          actualHeadSha: result.inspection.toSha,
          ancestryVerdict: result.inspection.ancestryVerdict,
          mode: "record_updated",
          auditCommentId: result.auditCommentId,
          recoveryActionId: result.recoveryAction?.id ?? null,
        });
        evidence.safeRepair.succeeded = true;
        evidence.safeRepair.reason = "clean worktree with deleted recorded branch rebound to the default branch and persisted";
        return {
          branchName: result.inspection.toBranch,
          reconciledForward: false,
          warnings: [
            `${warningPrefix} The recorded branch "${expectedBranchName}" was deleted from the repository, but the worktree is clean and already on the default branch "${currentBranch}". Paperclip adopted the default branch as the workspace branch.`,
          ],
        };
      } catch (error) {
        evidence.safeRepair.succeeded = false;
        evidence.safeRepair.reason = `default branch rebind persistence failed: ${error instanceof Error ? error.message : String(error)}`;
        throw branchIncoherenceValidationFailure(evidence);
      }
    }

    evidence.safeRepair.succeeded = true;
    evidence.safeRepair.reason = "clean worktree with deleted recorded branch is already on the default branch";
    return {
      branchName: currentBranch,
      reconciledForward: false,
      warnings: [
        `${warningPrefix} The recorded branch "${expectedBranchName}" was deleted from the repository, but the worktree is clean and already on the default branch "${currentBranch}". Paperclip adopted the default branch as the workspace branch.`,
      ],
    };
  }

  // the shared checkout below strands anything reachable only from a detached HEAD, so
  // when HEAD is detached and diverged, give its commits a name first. This must happen before the
  // checkout, not after: once HEAD moves, the sha is only recoverable from the reflog.
  let divergedDetachedRescueBranch: string | null = null;
  const divergedDetachedHeadSha = evidence.provenance.actualHeadSha;
  if (
    currentBranch === null &&
    divergedDetachedHeadSha &&
    !evidence.provenance.sameHead &&
    evidence.provenance.ancestryVerdict !== "ancestor"
  ) {
    const rescueBranch = buildDirtyQuarantineRescueBranch(input.sourceIssue);
    try {
      await recordGitOperation(input.recorder, {
        phase: input.reconcileOperationPhase ?? "worktree_prepare",
        args: ["branch", rescueBranch, divergedDetachedHeadSha],
        cwd: input.worktreePath,
        metadata: {
          repoRoot: input.repoRoot,
          worktreePath: input.worktreePath,
          expectedBranchName,
          actualBranchName: currentBranch,
          branchIncoherenceRepair: true,
          divergedDetachedHeadRescue: true,
          rescueBranch,
          rescueCommitSha: divergedDetachedHeadSha,
          fingerprint: evidence.fingerprint,
          sourceIssueId: evidence.sourceIssueId,
          executionWorkspaceId: evidence.executionWorkspaceId,
        },
        successMessage:
          `Named diverged detached HEAD ${formatShortSha(divergedDetachedHeadSha)} on rescue branch ${rescueBranch} at ${input.worktreePath}\n`,
        failureLabel: `git branch ${rescueBranch} ${formatShortSha(divergedDetachedHeadSha)}`,
      });
    } catch (error) {
      evidence.safeRepair.succeeded = false;
      evidence.safeRepair.reason =
        `detached HEAD rescue branch creation failed: ${error instanceof Error ? error.message : String(error)}`;
      throw branchIncoherenceValidationFailure(evidence);
    }
    divergedDetachedRescueBranch = rescueBranch;
  }

  try {
    await recordGitOperation(input.recorder, {
      phase: "worktree_prepare",
      // --ignore-other-worktrees is required, not incidental: the recorded branch is routinely
      // checked out in the base repo, and without this git refuses every safe repair with
      // "already used by worktree at ...". The eligibility predicates above are what bound this
      // checkout; see canRestoreRecordedBranchOverContainedHead.
      args: ["checkout", "--ignore-other-worktrees", expectedBranchName],
      cwd: input.worktreePath,
      metadata: {
        repoRoot: input.repoRoot,
        worktreePath: input.worktreePath,
        expectedBranchName,
        actualBranchName: currentBranch,
        branchIncoherenceRepair: true,
        fingerprint: evidence.fingerprint,
        sourceIssueId: evidence.sourceIssueId,
        executionWorkspaceId: evidence.executionWorkspaceId,
      },
      successMessage: `Repaired clean git worktree branch mismatch at ${input.worktreePath}: checked out ${expectedBranchName}\n`,
      failureLabel: `git checkout ${expectedBranchName}`,
    });
  } catch (error) {
    throwIfRepositoryUnavailable(error);
    evidence.safeRepair.succeeded = false;
    evidence.safeRepair.reason = `safe checkout failed: ${error instanceof Error ? error.message : String(error)}`;
    throw branchIncoherenceValidationFailure(evidence);
  }

  const repairedBranch = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], input.worktreePath)
    .catch(ifGitFails(() => null));
  if (repairedBranch !== expectedBranchName) {
    evidence.safeRepair.succeeded = false;
    evidence.safeRepair.reason = `checkout completed but HEAD is ${formatBranchForMessage(repairedBranch)}`;
    throw branchIncoherenceValidationFailure(evidence);
  }

  evidence.safeRepair.succeeded = true;
  evidence.safeRepair.reason = divergedDetachedRescueBranch
    ? `clean detached worktree HEAD was preserved on rescue branch ${divergedDetachedRescueBranch} before the recorded branch was checked out`
    : "clean worktree checked out the recorded branch";
  // Name the branch the worktree was parked on. Its commits survive there, but nothing else in the
  // run surfaces them, so an agent resuming on the recorded branch would otherwise just see its
  // previous work vanish and redo it.
  const abandonedBranchNote = divergedDetachedRescueBranch
    ? ` The worktree was on a detached HEAD that diverged from the recorded branch; its commits were preserved on rescue branch "${divergedDetachedRescueBranch}" (${formatShortSha(divergedDetachedHeadSha)}) and were not discarded.`
    : currentBranch && !evidence.provenance.sameHead && evidence.provenance.actualBranchExists === true
      ? ` The worktree was parked on "${currentBranch}"; any commits made there are still reachable from that branch and were not discarded.`
      : "";
  return {
    branchName: expectedBranchName,
    reconciledForward: false,
    warnings: [
      `Execution workspace branch metadata was self-healed by checking out recorded branch "${expectedBranchName}" at ${input.worktreePath}.${abandonedBranchNote}`,
    ],
  };
}

// A configured base ref that does not resolve to a commit, even after an
// attempted fetch of its remote-tracking counterpart. The caller must
// stop before `git worktree add` and raise a pre-dispatch configuration
// failure. `requestedRef` keeps the operator spelling for the human notice.
// `recoveryIdentityRef` is the canonical remote ref the resolver probed, so two
// equivalent spellings of one remote branch map to one recovery identity.
// `attemptedRefs` names each ref the resolver tried, and `fetchError` carries
// the first fetch warning (masked) when the fetch itself failed.
export class UnresolvedWorkspaceBaseRefError extends Error {
  requestedRef: string;
  recoveryIdentityRef: string;
  attemptedRefs: string[];
  fetchError: string | null;
  defaultBranch: string | null;

  constructor(input: {
    requestedRef: string;
    recoveryIdentityRef: string;
    attemptedRefs: string[];
    fetchError?: string | null;
    defaultBranch?: string | null;
  }) {
    super(
      `Configured workspace base ref "${input.requestedRef}" could not be resolved to a commit ` +
      `(tried: ${input.attemptedRefs.join(", ")}). Check that the ref exists and the repository is accessible before retrying.`,
    );
    this.name = "UnresolvedWorkspaceBaseRefError";
    this.requestedRef = input.requestedRef;
    this.recoveryIdentityRef = input.recoveryIdentityRef;
    this.attemptedRefs = input.attemptedRefs;
    this.fetchError = input.fetchError ?? null;
    this.defaultBranch = input.defaultBranch ?? null;
  }
}

const unresolvedBaseRefDiagnostics = new WeakMap<Error, WorkspaceBaseRefDiagnostic>();

/** Reads only the actual resolver's private receipt, not similarly named fields. */
export function readUnresolvedWorkspaceBaseRefDiagnostic(error: unknown): WorkspaceBaseRefDiagnostic | null {
  return error instanceof Error ? readWorkspaceBaseRefDiagnostic(unresolvedBaseRefDiagnostics.get(error)) : null;
}

export function isUnresolvedWorkspaceBaseRefError(error: unknown): error is UnresolvedWorkspaceBaseRefError {
  return error instanceof UnresolvedWorkspaceBaseRefError;
}

// A resolved base ref that the caller can pass to `git worktree add`, or an
// unresolved outcome that must stop the caller before it creates the worktree.
type AuthoritativeBaseRefResolution =
  | { resolved: true; baseRef: string; warnings: string[]; refreshed: boolean }
  | {
      resolved: false;
      requestedRef: string;
      // The canonical remote ref the resolver probed for this branch, for
      // example `origin/fix/foo`. Two equivalent spellings of one remote branch
      // (`fix/foo` and `origin/fix/foo`) share this value, so recovery treats
      // them as one identity. Two different branches get different values.
      recoveryIdentityRef: string;
      attemptedRefs: string[];
      warnings: string[];
      fetchError: string | null;
      diagnostic: WorkspaceBaseRefDiagnostic;
    };

// Resolve the authoritative base ref for a fresh worktree. A configured local
// branch is mapped to its `origin/<branch>` counterpart so unpushed local
// divergence never leaks into the task branch; SHAs and tags are used verbatim,
// and an unset/`HEAD` base falls back to the detected default branch (which
// already prefers `origin/master`).
//
// A remote-only feature branch never has a local ref or a remote-tracking ref
// yet. The resolver fetches `origin/<branch>` with the authenticated helper,
// then re-checks the commit. This covers both the unqualified form (`fix/foo`)
// and the remote-tracking form (`origin/fix/foo`). A ref that still does not
// resolve returns `resolved: false`, so the caller stops before the worktree
// add instead of passing an invalid reference to git.
async function resolveAuthoritativeBaseRef(
  repoRoot: string,
  configuredBaseRef: string | null,
  resolveGitAuth?: GitRemoteAuthProvider | null,
): Promise<AuthoritativeBaseRefResolution> {
  const warnings: string[] = [];
  const detectOrHead = async () => (await detectDefaultBranch(repoRoot, resolveGitAuth)) ?? "HEAD";

  const configured = configuredBaseRef?.trim();
  if (!configured || configured === "HEAD") {
    const detected = await detectOrHead();
    // Operator advisory, not a failure: an unpinned base silently follows
    // whatever the detected default branch happens to be, so every workspace
    // realized from it can move under the project without anyone choosing that.
    warnings.push(
      `No baseRef configured on the workspace strategy, project workspace repoRef, or defaultRef; falling back to detected default branch "${detected}". Set project executionWorkspacePolicy.workspaceStrategy.baseRef or the workspace defaultRef to pin the base.`,
    );
    return { resolved: true, baseRef: detected, warnings, refreshed: false };
  }

  // A remote-tracking ref supplied directly (for example `origin/fix/foo`).
  // Use it verbatim when it already resolves. When it does not, fetch it once
  // and re-check, then stop if it is still absent on the remote.
  //
  // `parseRemoteTrackingRef` only checks the `remote/branch` shape. An
  // unqualified branch name that contains a slash (for example `fix/foo`) has
  // the same shape but names no real remote, so it is not a remote-tracking
  // ref. Gate this branch on the first segment naming an existing remote, and
  // let a name like `fix/foo` fall through to the remote-only branch handling
  // below.
  //
  // The verbatim fast-path below is gated on the remote existing for the same
  // reason. This fork's deploy branches are named `fold/<release>`, which has
  // the remote-tracking shape but names the local branch: an ungated
  // `resolveBaseRefSha` resolves that local ref and returns it verbatim,
  // skipping the local -> `origin/<branch>` mapping and basing execution
  // workspaces on unpushed local commits.
  const remoteTracking = parseRemoteTrackingRef(configured);
  const remoteTrackingRemoteExists = remoteTracking
    ? await remoteExists(repoRoot, remoteTracking.remote)
    : false;
  if (remoteTrackingRemoteExists && await resolveBaseRefSha(repoRoot, configured)) {
    return { resolved: true, baseRef: configured, warnings, refreshed: false };
  }
  if (remoteTracking && remoteTrackingRemoteExists) {
    const { warnings: fetchWarnings, diagnostic } = await refreshRemoteTrackingBaseRefWithDiagnostic(repoRoot, configured, resolveGitAuth);
    warnings.push(...fetchWarnings);
    if (await resolveBaseRefSha(repoRoot, configured, diagnostic)) {
      return { resolved: true, baseRef: configured, warnings, refreshed: true };
    }
    // Build the recovery identity from the parsed remote and branch. The raw
    // ref and its remote-tracking spelling (`origin/fix/foo` and
    // `refs/remotes/origin/fix/foo`) then share one recovery fingerprint, so
    // recovery treats them as one identity instead of two.
    const canonicalRemoteRef = `${remoteTracking.remote}/${remoteTracking.branch}`;
    return {
      resolved: false,
      requestedRef: configured,
      recoveryIdentityRef: canonicalRemoteRef,
      attemptedRefs: [configured],
      warnings,
      fetchError: fetchWarnings[0] ?? null,
      diagnostic,
    };
  }

  if (await localBranchExists(repoRoot, configured)) {
    const remoteCandidate = `origin/${configured}`;
    // Refresh here and keep the warnings; the caller skips its own refresh of
    // the returned ref (see `refreshed`) so we never fetch the same ref twice.
    warnings.push(...await refreshRemoteTrackingBaseRef(repoRoot, remoteCandidate, resolveGitAuth));
    if (await resolveBaseRefSha(repoRoot, remoteCandidate)) {
      return { resolved: true, baseRef: remoteCandidate, warnings, refreshed: true };
    }
    if (await remoteExists(repoRoot, "origin")) {
      warnings.push(
        `Configured base ref "${configured}" is a local branch with no matching origin/${configured}; basing the execution workspace on the local ref, which may include unpushed commits.`,
      );
    }
    return { resolved: true, baseRef: configured, warnings, refreshed: false };
  }

  // Fall-through: an unqualified ref (for example `fix/foo`) that is not `HEAD`,
  // not a remote-tracking ref, and not a local branch. A full SHA or a tag that
  // already resolves stays verbatim. Otherwise treat it as a remote-only branch
  // name: fetch `origin/<ref>` and base the worktree on the remote counterpart.
  if (await resolveBaseRefSha(repoRoot, configured)) {
    return { resolved: true, baseRef: configured, warnings, refreshed: false };
  }
  const remoteCandidate = `origin/${configured}`;
  const { warnings: fetchWarnings, diagnostic } = await refreshRemoteTrackingBaseRefWithDiagnostic(repoRoot, remoteCandidate, resolveGitAuth);
  warnings.push(...fetchWarnings);
  if (await resolveBaseRefSha(repoRoot, remoteCandidate, diagnostic)) {
    return { resolved: true, baseRef: remoteCandidate, warnings, refreshed: true };
  }
  return {
    resolved: false,
    requestedRef: configured,
    recoveryIdentityRef: remoteCandidate,
    attemptedRefs: [remoteCandidate],
    warnings,
    fetchError: fetchWarnings[0] ?? null,
    diagnostic,
  };
}

// Auto-refresh a reused worktree to the latest base only when it is provably
// unstarted: no task commits past the base and a clean tree (including untracked
// files). This pulls an idle worktree forward to the freshest `origin/master`
// after a long planning phase without ever destroying in-progress work. Only
// remote-tracking bases are eligible; local-only bases keep warn-only drift.
async function refreshUnstartedWorktreeToBase(input: {
  repoRoot: string;
  worktreePath: string;
  branchName: string | null;
  baseRef: string;
  currentBaseRefSha: string;
  recorder?: WorkspaceOperationRecorder | null;
}): Promise<{ refreshed: boolean; baseRefSha: string | null }> {
  if (!parseRemoteTrackingRef(input.baseRef)) {
    return { refreshed: false, baseRefSha: null };
  }

  const headSha = await runGit(["rev-parse", "HEAD"], input.worktreePath).catch(ifGitFails(() => null));
  if (!headSha) {
    return { refreshed: false, baseRefSha: null };
  }
  if (headSha === input.currentBaseRefSha) {
    return { refreshed: false, baseRefSha: input.currentBaseRefSha };
  }

  const commitsPastBaseRaw = await runGit(
    ["rev-list", "--count", `${input.currentBaseRefSha}..HEAD`],
    input.worktreePath,
  ).catch(ifGitFails(() => null));
  const commitsPastBase = commitsPastBaseRaw === null ? null : parseInt(commitsPastBaseRaw, 10);
  if (commitsPastBase === null || !Number.isFinite(commitsPastBase) || commitsPastBase > 0) {
    return { refreshed: false, baseRefSha: null };
  }

  // Force `--untracked-files=all` so untracked files are counted regardless of a
  // local `status.showUntrackedFiles=no`; otherwise the clean-tree guard could
  // pass and the `reset --hard` below would destroy untracked work.
  const status = await runExpensiveGitStatus({
    args: ["status", "--porcelain", "--untracked-files=all"],
    cwd: input.worktreePath,
    operation: "workspace_runtime.base_refresh_clean_guard",
    fairnessKeys: [
      ...(input.branchName ? [`branch:${input.branchName}`] : []),
    ],
  }).catch(ifGitGivesNoResult(() => null));
  if (status === null || status.trim().length > 0) {
    return { refreshed: false, baseRefSha: null };
  }

  await recordGitOperation(input.recorder, {
    phase: "worktree_prepare",
    args: ["reset", "--hard", input.currentBaseRefSha],
    cwd: input.worktreePath,
    metadata: {
      repoRoot: input.repoRoot,
      worktreePath: input.worktreePath,
      branchName: input.branchName,
      baseRef: input.baseRef,
      previousHeadSha: headSha,
      baseRefSha: input.currentBaseRefSha,
      refreshedUnstartedWorktree: true,
    },
    successMessage: `Refreshed unstarted git worktree at ${input.worktreePath} to ${input.baseRef} (${formatShortSha(input.currentBaseRefSha)})\n`,
    failureLabel: `git reset --hard ${input.currentBaseRefSha}`,
  });

  return { refreshed: true, baseRefSha: input.currentBaseRefSha };
}

type GitWorktreeListEntry = {
  worktree: string;
  branch: string | null;
};

export type ManagedGitWorktreeBranchInspection = {
  valid: boolean;
  reason: string | null;
  reasonCode: typeof MANAGED_GIT_WORKTREE_REASON_CODES[number] | null;
  inspectionDiagnostic?: ManagedGitInspectionDiagnostic;
  repoRoot: string | null;
  worktreePath: string;
  expectedBranchName: string | null;
  actualBranchName: string | null;
};

function parseGitWorktreeListPorcelain(raw: string): GitWorktreeListEntry[] {
  const entries: GitWorktreeListEntry[] = [];
  let current: Partial<GitWorktreeListEntry> = {};

  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = { worktree: line.slice("worktree ".length) };
      continue;
    }
    if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
      continue;
    }
    if (line === "" && current.worktree) {
      entries.push({
        worktree: current.worktree,
        branch: current.branch ?? null,
      });
      current = {};
    }
  }

  if (current.worktree) {
    entries.push({
      worktree: current.worktree,
      branch: current.branch ?? null,
    });
  }

  return entries;
}

async function resolveGitOwnerRepoRoot(cwd: string): Promise<string> {
  const checkoutRoot = await fs.realpath(path.resolve(await runGit(["rev-parse", "--show-toplevel"], cwd)));
  try {
    const commonDir = await fs.realpath(path.resolve(checkoutRoot, await runGit(["rev-parse", "--git-common-dir"], checkoutRoot)));
    const candidate = path.dirname(commonDir);
    const candidateRoot = await fs.realpath(path.resolve(await runGit(["rev-parse", "--show-toplevel"], candidate)));
    const candidateGitDir = await fs.realpath(path.resolve(candidate, await runGit(["rev-parse", "--absolute-git-dir"], candidate)));
    const candidateCommonDir = await fs.realpath(path.resolve(candidate, await runGit(["rev-parse", "--git-common-dir"], candidate)));
    if (candidateRoot === candidate && candidateGitDir === commonDir && candidateCommonDir === commonDir) return candidateRoot;
  } catch (error) {
    throwIfRepositoryUnavailable(error);
  }
  return checkoutRoot;
}

export async function findRegisteredGitWorktreeByBranch(repoRoot: string, branchName: string): Promise<string | null> {
  let raw: string;
  try {
    raw = await runGitMachineRead(["worktree", "list", "--porcelain"], repoRoot);
  } catch (error) {
    throwIfRepositoryUnavailable(error);
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorkspaceRuntimeValidationFailure(
      `git worktree registry read failed: ${detail}`,
      {
        workspaceValidation: {
          reason: "git_worktree_registry_unreadable",
          reasonCode: "worktree_list_failed",
          branchName,
          repoRoot: path.resolve(repoRoot),
        },
      },
    );
  }

  const expectedBranchRef = `refs/heads/${branchName}`;
  for (const entry of parseGitWorktreeListPorcelain(raw)) {
    if (entry.branch !== expectedBranchRef) continue;
    return path.resolve(entry.worktree);
  }

  return null;
}

async function findRegisteredGitWorktreeByPath(repoRoot: string, worktreePath: string): Promise<GitWorktreeListEntry | null> {
  const raw = await runGitMachineRead(["worktree", "list", "--porcelain"], repoRoot);

  const expectedPath = await resolvePathForWorktreeComparison(worktreePath);
  for (const entry of parseGitWorktreeListPorcelain(raw)) {
    if (await resolvePathForWorktreeComparison(entry.worktree) === expectedPath) {
      return entry;
    }
  }
  return null;
}

type LinkedGitWorktreeRegistration =
  | { registered: true }
  | { registered: false }
  | { registered: false; failed: string; diagnostic: ManagedGitInspectionDiagnostic };

/**
 * Prove one path is a registered linked checkout of `repoRoot` without reading
 * `git worktree list`.
 *
 * A linked worktree's gitdir lives under the owning repo's `worktrees` admin
 * directory, and that admin directory's `gitdir` file points back at the
 * checkout. Both directions are required: `--absolute-git-dir` alone accepts a
 * copied directory that still names a live admin entry, and a gitdir file that
 * does not resolve back to this path is not this path's registration.
 *
 * Output is a few hundred bytes. A path that cannot be proven registered is
 * not registered. A git failure is an inspection failure, not a silent absence.
 */
async function proveLinkedGitWorktreeRegistration(
  repoRoot: string,
  worktreePath: string,
): Promise<LinkedGitWorktreeRegistration> {
  const readAbsoluteGitPath = async (args: string[], cwd: string) => {
    const label = `git ${args.join(" ")}`;
    const failure = (failed: string, diagnostic: Record<string, unknown>) => ({
      ok: false as const,
      failed,
      diagnostic: readManagedGitInspectionDiagnostic({ command: "worktree_list", ...diagnostic })!,
    });
    let proc: Awaited<ReturnType<typeof executeProcess>>;
    try {
      proc = await executeProcess({ command: "git", args, cwd });
    } catch (error) {
      throwIfRepositoryUnavailable(error);
      return failure(`${label} could not start`, {
        failure: "spawn_failed",
        errorCode: (error as NodeJS.ErrnoException)?.code,
      });
    }
    if (proc.code !== 0) {
      return failure(`${label} exited with code ${proc.code ?? "unknown"}`, { failure: "nonzero_exit", exitCode: proc.code });
    }
    if (proc.stdoutTruncated) return failure(`${label} output was truncated`, { failure: "output_truncated" });
    const value = proc.stdout.trim();
    if (!value || value.includes("\n") || !path.isAbsolute(value)) {
      return failure(`${label} returned an unusable path`, { failure: "nonzero_exit" });
    }
    return { ok: true as const, value };
  };
  const gitDirRead = await readAbsoluteGitPath(["rev-parse", "--absolute-git-dir"], worktreePath);
  if (!gitDirRead.ok) return { registered: false, failed: gitDirRead.failed, diagnostic: gitDirRead.diagnostic };
  const commonDirRead = await readAbsoluteGitPath(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    repoRoot,
  );
  if (!commonDirRead.ok) return { registered: false, failed: commonDirRead.failed, diagnostic: commonDirRead.diagnostic };
  const absoluteGitDir = gitDirRead.value;
  const commonDir = commonDirRead.value;

  const resolvedGitDir = path.resolve(absoluteGitDir);
  // `git worktree list` also names the main worktree, and upstream's persisted
  // source check (#15528) inspects a retained repository root as its own
  // worktree. The main worktree's git dir is the common dir itself, and its
  // checkout is that `.git` directory's parent.
  if (await resolvePathForWorktreeComparison(resolvedGitDir) === await resolvePathForWorktreeComparison(commonDir)) {
    const mainCheckout = path.basename(resolvedGitDir) === ".git"
      ? await resolvePathForWorktreeComparison(path.dirname(resolvedGitDir))
      : null;
    return mainCheckout !== null && mainCheckout === await resolvePathForWorktreeComparison(worktreePath)
      ? { registered: true }
      : { registered: false };
  }
  const worktreesAdmin = path.resolve(commonDir, "worktrees");
  const relativeAdmin = path.relative(worktreesAdmin, resolvedGitDir);
  if (
    !relativeAdmin
    || relativeAdmin === ".."
    || relativeAdmin.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativeAdmin)
  ) {
    return { registered: false };
  }

  let registeredGitdir: string;
  try {
    registeredGitdir = (await fs.readFile(path.join(resolvedGitDir, "gitdir"), "utf8")).trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { registered: false };
    return {
      registered: false,
      failed: `worktree registration gitdir could not be read (${code ?? "unknown"})`,
      diagnostic: readManagedGitInspectionDiagnostic({ command: "worktree_list", failure: "spawn_failed", errorCode: code })!,
    };
  }
  if (!registeredGitdir) return { registered: false };
  const registeredCheckout = path.resolve(resolvedGitDir, path.dirname(registeredGitdir));
  const expectedCheckout = await resolvePathForWorktreeComparison(worktreePath);
  if (await resolvePathForWorktreeComparison(registeredCheckout) !== expectedCheckout) {
    return { registered: false };
  }
  return { registered: true };
}

async function isGitCheckout(cwd: string): Promise<boolean> {
  return Boolean(await runGit(["rev-parse", "--git-dir"], cwd).catch(ifGitFails(() => null)));
}

// A repair suggestion must come from the remote's advertised HEAD, never the
// runtime's main/master fallback heuristic. Failure to inspect is not a guess.
async function readAdvertisedDefaultBranch(repoRoot: string, resolveGitAuth?: GitRemoteAuthProvider | null): Promise<string | null> {
  try {
    const remoteUrl = await runGit(["remote", "get-url", "origin"], repoRoot);
    const auth = resolveGitAuth ? await resolveGitAuth(remoteUrl) : null;
    const { stdout: output } = await serverGit([...(auth?.configArgs ?? []), "ls-remote", "--symref", "origin", "HEAD"], {
      cwd: repoRoot, timeout: 10_000, maxBuffer: 64 * 1024, network: true,
      env: { ...process.env, ...auth?.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(output)?.[1] ?? null;
  } catch (error) {
    throwIfRepositoryUnavailable(error);
    return null;
  }
}

export async function detectDefaultBranch(
  repoRoot: string,
  resolveGitAuth?: GitRemoteAuthProvider | null,
): Promise<string | null> {
  const originMasterRef = "origin/master";
  await refreshRemoteTrackingBaseRef(repoRoot, originMasterRef, resolveGitAuth);
  if (await resolveBaseRefSha(repoRoot, originMasterRef)) {
    return originMasterRef;
  }

  // Try the explicit remote HEAD first (set by git clone or git remote set-head)
  try {
    const remoteHead = await runGit(
      ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
      repoRoot,
    );
    if (remoteHead) {
      await refreshRemoteTrackingBaseRef(repoRoot, remoteHead, resolveGitAuth);
      if (await resolveBaseRefSha(repoRoot, remoteHead)) return remoteHead;
    }
  } catch (error) {
    throwIfRepositoryUnavailable(error);
    // Not set — fall through to heuristic
  }

  // Fallback: check for common default branch names on the remote
  for (const candidate of ["origin/master", "origin/main", "main", "master"]) {
    try {
      await refreshRemoteTrackingBaseRef(repoRoot, candidate, resolveGitAuth);
      await runGit(["rev-parse", "--verify", `${candidate}^{commit}`], repoRoot);
      return candidate;
    } catch (error) {
      throwIfRepositoryUnavailable(error);
      // Not found — try next
    }
  }

  return null;
}

export function normalizeDefaultBranchForComparison(branch: string | null | undefined): string | null {
  if (!branch) return null;
  return branch.replace(/^origin\//, "");
}

async function detectRemoteDefaultBranch(repoRoot: string): Promise<string | null> {
  try {
    const remoteHead = (await execFileAsync(
      "git",
      ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
      { cwd: repoRoot },
    )).stdout.trim();
    if (remoteHead) {
      const stripped = remoteHead.startsWith("origin/") ? remoteHead.slice("origin/".length) : remoteHead;
      if (stripped.length > 0) return stripped;
    }
  } catch {
    // origin/HEAD not set — fall through to heuristic
  }

  for (const candidate of ["origin/master", "origin/main"]) {
    try {
      await execFileAsync("git", ["rev-parse", "--verify", `${candidate}^{commit}`], { cwd: repoRoot });
      return candidate.slice("origin/".length);
    } catch {
      // Not found — try next
    }
  }

  return null;
}

async function directoryExists(value: string) {
  try {
    return (await fs.stat(value)).isDirectory();
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return false;
    }
    throw error;
  }
}

async function resolvePathForWorktreeComparison(value: string): Promise<string> {
  const resolved = path.resolve(value);
  return fs.realpath(resolved).then((realPath) => path.resolve(realPath)).catch(() => resolved);
}

export async function inspectManagedGitWorktreeBranch(input: {
  worktreePath: string;
  expectedBranchName: string | null | undefined;
  repoRoot?: string | null;
}): Promise<ManagedGitWorktreeBranchInspection> {
  const worktreePath = await resolvePathForWorktreeComparison(input.worktreePath);
  const expectedBranchName = asString(input.expectedBranchName, "").trim() || null;
  const base = {
    worktreePath,
    expectedBranchName,
    actualBranchName: null,
  };

  if (!await directoryExists(worktreePath)) {
    return {
      ...base,
      valid: false,
      reason: `worktree path "${worktreePath}" does not exist`,
      reasonCode: "missing_worktree",
      repoRoot: input.repoRoot ? path.resolve(input.repoRoot) : null,
    };
  }

  const repoRoot = input.repoRoot
    ? path.resolve(input.repoRoot)
    : await resolveGitOwnerRepoRoot(worktreePath).catch(ifGitFails(() => null));
  if (!repoRoot) {
    return {
      ...base,
      valid: false,
      reason: "path is not a git checkout",
      reasonCode: "not_a_git_checkout",
      repoRoot: null,
    };
  }

  const registration = await proveLinkedGitWorktreeRegistration(repoRoot, worktreePath);
  if ("failed" in registration) {
    // A failed registration proof (dubious ownership, repoRoot not a usable
    // checkout) is a different defect from a path that is simply not a
    // registered linked worktree. Reporting it as `not_registered` asserts a
    // fact we never established and misleads triage.
    return {
      ...base,
      valid: false,
      reason: `could not prove git worktree registration: ${registration.failed}`,
      reasonCode: "git_inspection_failed",
      repoRoot,
      inspectionDiagnostic: registration.diagnostic,
    };
  }
  if (!registration.registered) {
    return {
      ...base,
      valid: false,
      reason: "path is not registered in `git worktree list`",
      reasonCode: "not_registered",
      repoRoot,
    };
  }

  const worktreeTopLevel = await runGit(["rev-parse", "--show-toplevel"], worktreePath).catch(ifGitFails(() => null));
  if (!worktreeTopLevel || path.resolve(worktreeTopLevel) !== worktreePath) {
    return {
      ...base,
      valid: false,
      reason: "git resolves this path to a different repository root",
      reasonCode: "wrong_repository_root",
      repoRoot,
    };
  }

  const actualBranchName = await runGit(
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
    worktreePath,
  ).catch(ifGitFails(() => null));
  if (expectedBranchName && actualBranchName !== expectedBranchName) {
    return {
      ...base,
      valid: false,
      reason: `worktree HEAD is on "${actualBranchName ?? "<detached>"}" instead of "${expectedBranchName}"`,
      reasonCode: "branch_mismatch",
      repoRoot,
      actualBranchName,
    };
  }

  return {
    ...base,
    valid: true,
    reason: null,
    reasonCode: null,
    repoRoot,
    actualBranchName,
  };
}

export type CheckoutBranchDriftReasonCode =
  | "branch_mismatch"
  | "detached_head_off_recorded_tip"
  | "recorded_ref_missing"
  | "recorded_branch_metadata_missing"
  | "checkout_unreadable";

export type CheckoutBranchDriftEvidence = {
  reason: "checkout_branch_drift";
  reasonCode: CheckoutBranchDriftReasonCode;
  expectedBranch: string | null;
  expectedRef: string | null;
  expectedTipSha: string | null;
  actualBranch: string | null;
  actualRef: string | null;
  headSha: string | null;
  canonicalCwd: string;
  executionWorkspaceId: string | null;
  /** Why Git could not read the checkout; set only for `checkout_unreadable`. */
  probeError: string | null;
};

const LOCAL_BRANCH_REF_PREFIX = "refs/heads/";

/**
 * The full local branch ref for a recorded branch name. A recorded value is
 * always a local branch name, so the comparison never shortens a ref:
 * `origin/topic` is `refs/heads/origin/topic`, not `topic`, and a branch
 * named like a 40-hex commit is an ordinary branch.
 */
function recordedBranchFullRef(recorded: string) {
  return recorded.startsWith(LOCAL_BRANCH_REF_PREFIX) ? recorded : `${LOCAL_BRANCH_REF_PREFIX}${recorded}`;
}

function shortLocalBranchName(fullRef: string | null) {
  if (!fullRef) return null;
  return fullRef.startsWith(LOCAL_BRANCH_REF_PREFIX) ? fullRef.slice(LOCAL_BRANCH_REF_PREFIX.length) : fullRef;
}

function formatCheckoutBranchDriftMessage(evidence: CheckoutBranchDriftEvidence) {
  const where =
    `in canonical cwd "${evidence.canonicalCwd}" ` +
    `(execution workspace ${evidence.executionWorkspaceId ?? "<none>"}).`;
  const found =
    `"${evidence.actualRef ?? "<detached>"}" at HEAD ${evidence.headSha ?? "<unresolved>"}`;
  switch (evidence.reasonCode) {
    case "checkout_unreadable":
      return (
        `Managed checkout branch drift: Git cannot read the checkout ${where} ` +
        `Its branch cannot be verified against "${evidence.expectedRef ?? "<none recorded>"}" ` +
        `(${evidence.probeError ?? "unknown error"}). Restore the checkout's permissions or ownership, ` +
        `or reprovision the execution workspace. The recorded branch was left unchanged.`
      );
    case "recorded_branch_metadata_missing":
      return (
        `Managed checkout branch drift: the workspace has no recorded branch, so the checkout on ${found} ` +
        `cannot be verified ${where} Reprovision the execution workspace to record its branch.`
      );
    case "recorded_ref_missing":
      return (
        `Managed checkout branch drift: the recorded branch "${evidence.expectedBranch}" has no local ref ` +
        `"${evidence.expectedRef}"; found ${found} ${where} ` +
        `Restore the local branch or reprovision the execution workspace. The recorded branch was left unchanged.`
      );
    case "detached_head_off_recorded_tip":
      return (
        `Managed checkout branch drift: expected "${evidence.expectedRef}" at ${evidence.expectedTipSha ?? "<unresolved>"} ` +
        `but found a detached HEAD ${evidence.headSha ?? "<unresolved>"} ${where} ` +
        `The recorded branch was left unchanged.`
      );
    case "branch_mismatch":
      return (
        `Managed checkout branch drift: expected "${evidence.expectedRef}" but found ${found} ${where} ` +
        `The recorded branch was left unchanged.`
      );
  }
}

type BoundCheckoutGitIdentity =
  | { kind: "git"; canonicalCwd: string; headRef: string | null; headSha: string | null }
  | { kind: "not_git"; canonicalCwd: string }
  | { kind: "unreadable"; canonicalCwd: string; probeError: string };

/**
 * Whether `dir` or one of its ancestors has a `.git` entry, or one cannot be
 * ruled out because a directory on the path cannot be read.
 */
async function mayBeInsideGitCheckout(dir: string) {
  let current = dir;
  for (;;) {
    try {
      await fs.lstat(path.join(current, ".git"));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Read the identity of a bound checkout. Returns null only when the directory
 * does not exist. A probe that fails is `unreadable` unless the path has no
 * `.git` entry at all: Git reports "not a git repository" for an unreadable
 * `.git` directory too, so its message cannot tell a plain directory apart.
 */
async function readBoundCheckoutGitIdentity(cwd: string): Promise<BoundCheckoutGitIdentity | null> {
  let canonicalCwd = cwd;
  let probed = false;
  try {
    if (!await directoryExists(cwd)) return null;
    canonicalCwd = await resolvePathForWorktreeComparison(cwd);
    probed = true;
    await runGit(["rev-parse", "--git-dir"], canonicalCwd);
  } catch (error) {
    if (probed && !await mayBeInsideGitCheckout(canonicalCwd)) return { kind: "not_git", canonicalCwd };
    return {
      kind: "unreadable",
      canonicalCwd,
      probeError: error instanceof Error ? error.message : String(error),
    };
  }
  // Full symbolic ref, never `--short`: a shortened name is ambiguous when a
  // tag or a remote-tracking ref shares it.
  const headRef = await runGit(["symbolic-ref", "--quiet", "HEAD"], canonicalCwd).catch(() => null);
  const headSha = await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], canonicalCwd).catch(() => null);
  return { kind: "git", canonicalCwd, headRef, headSha };
}

/**
 * Re-read a bound checkout after restore, provisioning, and service startup.
 * A Git checkout passes only when HEAD is the recorded local branch, compared
 * by full ref name, or a detached HEAD at that branch's tip. A recorded branch
 * with no local ref is refused. A `git_worktree` row with no recorded branch
 * is a legacy row and is refused with a reprovision remedy. Other strategies
 * are compared only when they record a branch; an empty value there is not
 * refused. Ordinary non-Git project directories are left alone, but a checkout
 * Git cannot read is refused: it is never started unverified.
 * The recorded branch is not rewritten to whatever HEAD happens to name.
 */
async function assertRecordedCheckoutBranchIdentity(input: {
  cwd: string;
  expectedBranch: string | null | undefined;
  strategy?: string | null;
  executionWorkspaceId?: string | null;
  recorder?: WorkspaceOperationRecorder | null;
}): Promise<void> {
  const expectedRaw = asString(input.expectedBranch, "").trim();
  if (!expectedRaw && input.strategy !== "git_worktree") return;
  const identity = await readBoundCheckoutGitIdentity(input.cwd);
  if (!identity || identity.kind === "not_git") return;

  const expectedRef = expectedRaw ? recordedBranchFullRef(expectedRaw) : null;
  let reasonCode: CheckoutBranchDriftReasonCode;
  let expectedTipSha: string | null = null;
  if (identity.kind === "unreadable") {
    reasonCode = "checkout_unreadable";
  } else if (!expectedRef) {
    reasonCode = "recorded_branch_metadata_missing";
  } else {
    // `show-ref --verify` reads only the exact ref. Revision parsing would fall
    // back to a tag such as `refs/tags/refs/heads/<name>` when the branch is gone,
    // and an unborn HEAD can name a branch that has no ref at all.
    expectedTipSha = await runGit(["show-ref", "--verify", "--hash", expectedRef], identity.canonicalCwd)
      .catch(() => null);
    if (!expectedTipSha) {
      reasonCode = "recorded_ref_missing";
    } else if (identity.headRef === expectedRef) {
      return;
    } else if (identity.headRef === null) {
      if (identity.headSha === expectedTipSha) return;
      reasonCode = "detached_head_off_recorded_tip";
    } else {
      reasonCode = "branch_mismatch";
    }
  }

  const headRef = identity.kind === "git" ? identity.headRef : null;
  const evidence: CheckoutBranchDriftEvidence = {
    reason: "checkout_branch_drift",
    reasonCode,
    expectedBranch: expectedRef ? shortLocalBranchName(expectedRef) : null,
    expectedRef,
    expectedTipSha,
    actualBranch: shortLocalBranchName(headRef),
    actualRef: headRef,
    headSha: identity.kind === "git" ? identity.headSha : null,
    canonicalCwd: identity.canonicalCwd,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    probeError: identity.kind === "unreadable" ? identity.probeError : null,
  };
  const message = formatCheckoutBranchDriftMessage(evidence);
  if (input.recorder) {
    await input.recorder.recordOperation({
      phase: "worktree_prepare",
      command: identity.kind === "unreadable" ? "git rev-parse --git-dir" : "git symbolic-ref HEAD",
      cwd: identity.canonicalCwd,
      metadata: { checkoutBranchDrift: evidence },
      run: async () => ({
        status: "failed",
        stderr: message,
        metadata: { checkoutBranchDrift: evidence },
      }),
    }).catch(() => undefined);
  }
  throw new WorkspaceRuntimeValidationFailure(message, {
    workspaceValidation: evidence,
  });
}

async function validateLinkedGitWorktree(input: {
  repoRoot: string;
  worktreePath: string;
  expectedBranchName: string | null;
}): Promise<
  | { valid: true }
  | {
    valid: false;
    reason: string;
    reasonCode: Exclude<ManagedGitWorktreeBranchInspection["reasonCode"], null>;
    actualBranchName?: string | null;
    inspectionDiagnostic?: ManagedGitInspectionDiagnostic;
  }
> {
  const inspection = await inspectManagedGitWorktreeBranch({
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    expectedBranchName: input.expectedBranchName,
  });
  if (!inspection.valid) {
    return {
      valid: false,
      reason: inspection.reason ?? "unknown git worktree mismatch",
      reasonCode: inspection.reasonCode ?? "not_a_git_checkout",
      actualBranchName: inspection.actualBranchName,
        ...(inspection.inspectionDiagnostic ? { inspectionDiagnostic: inspection.inspectionDiagnostic } : {}),
    };
  }
  await assertGitIndexIntegrity(input.worktreePath);
  await assertGitHeadResolvable(input.worktreePath);
  return { valid: true };
}

export function formatManagedGitWorktreeBranchInspection(input: ManagedGitWorktreeBranchInspection) {
  return {
    valid: input.valid,
    reason: input.reason,
    reasonCode: input.reasonCode,
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    expectedBranchName: input.expectedBranchName,
    actualBranchName: input.actualBranchName,
    ...(input.inspectionDiagnostic ? { inspectionDiagnostic: input.inspectionDiagnostic } : {}),
  };
}

function buildWorkspaceCommandEnv(input: {
  base: ExecutionWorkspaceInput;
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  issue: ExecutionWorkspaceIssueRef | null;
  agent: ExecutionWorkspaceAgentRef;
  created: boolean;
}) {
  const env: NodeJS.ProcessEnv = withoutServerEnvironmentMarker(process.env);
  env.PAPERCLIP_WORKSPACE_CWD = input.worktreePath;
  env.PAPERCLIP_WORKSPACE_PATH = input.worktreePath;
  env.PAPERCLIP_WORKSPACE_WORKTREE_PATH = input.worktreePath;
  env.PAPERCLIP_WORKSPACE_BRANCH = input.branchName;
  env.PAPERCLIP_WORKSPACE_BASE_CWD = input.base.baseCwd;
  env.PAPERCLIP_WORKSPACE_REPO_ROOT = input.repoRoot;
  env.PAPERCLIP_WORKSPACE_SOURCE = input.base.source;
  env.PAPERCLIP_WORKSPACE_REPO_REF = input.base.repoRef ?? "";
  env.PAPERCLIP_WORKSPACE_REPO_URL = input.base.repoUrl ?? "";
  env.PAPERCLIP_WORKSPACE_CREATED = input.created ? "true" : "false";
  env.PAPERCLIP_PROJECT_ID = input.base.projectId ?? "";
  env.PAPERCLIP_PROJECT_WORKSPACE_ID = input.base.workspaceId ?? "";
  env.PAPERCLIP_AGENT_ID = input.agent.id ?? "";
  env.PAPERCLIP_AGENT_NAME = input.agent.name;
  env.PAPERCLIP_COMPANY_ID = input.agent.companyId;
  env.PAPERCLIP_ISSUE_ID = input.issue?.id ?? "";
  env.PAPERCLIP_ISSUE_IDENTIFIER = input.issue?.identifier ?? "";
  env.PAPERCLIP_ISSUE_TITLE = input.issue?.title ?? "";
  env.PAPERCLIP_ISSUE_WORK_MODE = input.issue?.workMode ?? "";
  return env;
}

function quoteShellArg(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const BUILTIN_WORKSPACE_PROVISION_COMMAND = "bash ./scripts/provision-worktree.sh";

function resolveWorkspaceProvisionCommand(
  strategy: Record<string, unknown>,
  repoRoot: string,
) {
  const configuredCommand = asString(strategy.provisionCommand, "").trim();
  if (configuredCommand) return configuredCommand;

  return existsSync(path.join(repoRoot, "scripts", "provision-worktree.sh"))
    ? BUILTIN_WORKSPACE_PROVISION_COMMAND
    : "";
}

function resolveRepoManagedWorkspaceCommand(command: string, repoRoot: string) {
  const patterns = [
    /^(?<prefix>(?:bash|sh|zsh)\s+)(?<quote>["']?)(?<relative>\.\/[^"'\s]+)\k<quote>(?<suffix>(?:\s.*)?)$/s,
    /^(?<quote>["']?)(?<relative>\.\/[^"'\s]+)\k<quote>(?<suffix>(?:\s.*)?)$/s,
  ];

  for (const pattern of patterns) {
    const match = command.match(pattern);
    if (!match?.groups) continue;

    const relativePath = match.groups.relative;
    const repoManagedPath = path.join(repoRoot, relativePath.slice(2));
    if (!existsSync(repoManagedPath)) continue;

    const prefix = match.groups.prefix ?? "";
    const suffix = match.groups.suffix ?? "";
    return `${prefix}${quoteShellArg(repoManagedPath)}${suffix}`;
  }

  return command;
}

/**
 * A configured workspace command ran to completion but exited non-zero. The message carries the
 * command's own output. The default `Error` name is kept so existing reports keep their grouping.
 */
export class WorkspaceCommandExitError extends Error {
  readonly exitCode: number | null;
  /** The configured setup step and command, so the task page can name the setting that broke. */
  readonly step: WorkspaceCommandPhase | null;
  readonly command: string | null;
  readonly output: string | null;

  constructor(message: string, exitCode: number | null, failure?: { step: WorkspaceCommandPhase; command: string; output: string }) {
    super(message);
    this.exitCode = exitCode;
    this.step = failure?.step ?? null;
    this.command = failure?.command ?? null;
    this.output = failure?.output || null;
  }
}

type WorkspaceCommandPhase = "workspace_provision" | "workspace_seed" | "workspace_runtime_provision" | "workspace_teardown";

async function runWorkspaceCommand(input: {
  phase?: WorkspaceCommandPhase;
  command: string;
  resolvedCommand?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  label: string;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}) {
  const shell = resolveShell();
  const proc = await executeProcess({
    command: shell,
    args: ["-c", input.resolvedCommand ?? input.command],
    cwd: input.cwd,
    env: input.env,
  });
  if (proc.stdout && input.onLog) await input.onLog("stdout", `[runtime-provision] ${proc.stdout}`);
  if (proc.stderr && input.onLog) await input.onLog("stderr", `[runtime-provision] ${proc.stderr}`);
  if (proc.code === 0) return;

  const details = [trimToLastBytes(proc.stderr.trim(), DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES), proc.stdout.trim()]
    .filter(Boolean)
    .join("\n");
  throw new WorkspaceCommandExitError(
    `${input.label} failed with exit code ${proc.code ?? -1}${details ? `: ${details}` : ""}`,
    proc.code,
    input.phase ? { step: input.phase, command: input.command, output: details } : undefined,
  );
}

/**
 * `git worktree add` writes the repository's shared `.git/config` (the new
 * branch's upstream). Two creates on one repository at once fail with "could
 * not lock config file". Creates in this process run one at a time per
 * repository, keyed by its git common dir; a create that still meets another
 * process's lock retries a few times after a short wait.
 */
const repositoryWorktreeLocks = new Map<string, Promise<unknown>>();
export const WORKTREE_CONFIG_LOCK_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;
/** A stuck create must not hold its repository's queue forever. Tests shorten it. */
export const worktreeCreateLimits = { timeoutMs: 10 * 60_000 };

async function withRepositoryWorktreeLock<T>(cwd: string, work: () => Promise<T>): Promise<T> {
  const commonDir = await executeProcess({ command: "git", args: ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd })
    .then(result => result.code === 0 && result.stdout.trim() ? result.stdout.trim() : path.resolve(cwd))
    .catch(ifGitFails(() => path.resolve(cwd)));
  const key = await fs.realpath(commonDir).catch(() => commonDir);
  const previous = repositoryWorktreeLocks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(work);
  const tail = current.catch(() => undefined);
  repositoryWorktreeLocks.set(key, tail);
  try {
    return await current;
  } finally {
    if (repositoryWorktreeLocks.get(key) === tail) repositoryWorktreeLocks.delete(key);
  }
}

function isGitConfigLockFailure(result: { code: number | null; stderr: string }) {
  return result.code !== 0 && /could not lock config file/i.test(result.stderr);
}

async function executeGitCommand(args: string[], cwd: string) {
  if (args[0] !== "worktree" || args[1] !== "add") return executeProcess({ command: "git", args, cwd });
  return withRepositoryWorktreeLock(cwd, async () => {
    const branchIndex = args.indexOf("-b");
    const branch = branchIndex > 0 ? args[branchIndex + 1] : undefined;
    const startPoint = branch ? args[branchIndex + 3] : undefined;
    const baseCommit = branch && startPoint ? await executeProcess({ command: "git",
      args: ["rev-parse", "--verify", "--quiet", `${startPoint}^{commit}`], cwd }).then(result => result.code === 0 ? result.stdout.trim() : null)
      .catch(ifGitFails(() => null)) : null;
    for (let attempt = 0; ; attempt += 1) {
      const result = await executeProcess({ command: "git", args, cwd, timeoutMs: worktreeCreateLimits.timeoutMs });
      if (!isGitConfigLockFailure(result)) return result;
      // `worktree add -b` creates the branch, then fails writing its upstream,
      // and adds no worktree. The branch did not exist before (otherwise git
      // refuses with "already exists" first), so this command created it.
      // Remove it, also after the last attempt, so a retry creates it again
      // with its upstream. A branch that moved off the base commit belongs to
      // someone else meanwhile (a same-issue retry elsewhere) and is kept.
      if (branch && baseCommit) {
        const tip = await executeProcess({ command: "git", args: ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], cwd })
          .then(found => found.code === 0 ? found.stdout.trim() : null).catch(ifGitFails(() => null));
        if (tip === baseCommit) await executeProcess({ command: "git", args: ["branch", "-D", branch], cwd }).catch(() => undefined);
      }
      const delayMs = WORKTREE_CONFIG_LOCK_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) return result;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  });
}

async function recordGitOperation(
  recorder: WorkspaceOperationRecorder | null | undefined,
  input: {
    phase: WorkspaceOperationPhase;
    args: string[];
    cwd: string;
    metadata?: Record<string, unknown> | null;
    successMessage?: string | null;
    failureLabel?: string | null;
  },
): Promise<string> {
  if (!recorder) {
    const result = await executeGitCommand(input.args, input.cwd);
    if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${input.args.join(" ")} failed`);
    return result.stdout.trim();
  }

  let stdout = "";
  let stderr = "";
  let code: number | null = null;
  await recorder.recordOperation({
    phase: input.phase,
    command: formatCommandForDisplay("git", input.args),
    cwd: input.cwd,
    metadata: input.metadata ?? null,
    run: async () => {
      const result = await executeGitCommand(input.args, input.cwd);
      stdout = result.stdout;
      stderr = result.stderr;
      code = result.code;
      return {
        status: result.code === 0 ? "succeeded" : "failed",
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        system: result.code === 0 ? input.successMessage ?? null : null,
        metadata:
          result.stdoutTruncated || result.stderrTruncated
            ? {
                stdoutTruncated: result.stdoutTruncated,
                stderrTruncated: result.stderrTruncated,
                stdoutBytes: result.stdoutBytes,
                stderrBytes: result.stderrBytes,
              }
            : null,
      };
    },
  });

  if (code !== 0) {
    const details = [trimToLastBytes(stderr.trim(), DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES), stdout.trim()]
      .filter(Boolean)
      .join("\n");
    throw new Error(
      `${input.failureLabel ?? `git ${input.args.join(" ")}`} failed with exit code ${code ?? -1}${details ? `: ${details}` : ""}`,
    );
  }
  return stdout.trim();
}

async function recordWorkspaceCommandOperation(
  recorder: WorkspaceOperationRecorder | null | undefined,
  input: {
    phase: WorkspaceCommandPhase;
    command: string;
    resolvedCommand?: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    label: string;
    metadata?: Record<string, unknown> | null;
    successMessage?: string | null;
    onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
    whenRestricted?: "skip";
  },
) {
  if (await hostCommandsRestricted()) {
    if (input.whenRestricted !== "skip") throw hostWorkspaceCommandUnavailable();
    logger.info({ phase: input.phase }, "Left out a host workspace command; this instance runs them in the managed sandbox");
    if (recorder) {
      return recorder.recordOperation({
        phase: input.phase,
        command: input.command,
        cwd: input.cwd,
        metadata: { ...(input.metadata ?? {}), hostWorkspaceCommandSkipped: true },
        run: async () => ({
          status: "skipped",
          system: "Skipped on this instance: workspace commands run inside the managed sandbox, not on the server host.",
        }),
      });
    }
    return null;
  }
  if (!recorder) {
    await runWorkspaceCommand(input);
    return null;
  }

  let stdout = "";
  let stderr = "";
  let code: number | null = null;
  const operation = await recorder.recordOperation({
    phase: input.phase,
    command: input.command,
    cwd: input.cwd,
    metadata: input.metadata ?? null,
    run: async () => {
      const shell = resolveShell();
      const result = await executeProcess({
        command: shell,
        args: ["-c", input.resolvedCommand ?? input.command],
        cwd: input.cwd,
        env: input.env,
      });
      const seedEvidence = input.phase === "workspace_seed"
        ? readWorkspaceSeedOperationEvidence(input.cwd)
        : null;
      stdout = result.stdout;
      stderr = [result.stderr, seedEvidence?.error].filter(Boolean).join("\n");
      code = result.code === 0 && seedEvidence && !seedEvidence.verified ? 1 : result.code;
      if (result.stdout && input.onLog) await input.onLog("stdout", `[runtime-provision] ${result.stdout}`);
      if (stderr && input.onLog) await input.onLog("stderr", `[runtime-provision] ${stderr}`);
      const truncationMetadata = result.stdoutTruncated || result.stderrTruncated
        ? {
            stdoutTruncated: result.stdoutTruncated,
            stderrTruncated: result.stderrTruncated,
            stdoutBytes: result.stdoutBytes,
            stderrBytes: result.stderrBytes,
          }
        : null;
      const failureDetails = [trimToLastBytes(stderr.trim(), DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES), result.stdout.trim()]
        .filter(Boolean)
        .join("\n");
      const failureMessage = `${input.label} failed with exit code ${code ?? -1}${failureDetails ? `: ${failureDetails}` : ""}`;
      return {
        status: code === 0 ? "succeeded" : "failed",
        exitCode: code,
        stdout: result.stdout,
        stderr: code === 0 ? stderr : `${stderr}${stderr.endsWith("\n") ? "" : "\n"}${failureMessage}\n`,
        system: code === 0 ? input.successMessage ?? null : null,
        metadata: seedEvidence
          ? { ...seedEvidence.metadata, ...(truncationMetadata ?? {}) }
          : truncationMetadata,
      };
    },
  });

  if (code === 0) return operation;

  const details = [trimToLastBytes(stderr.trim(), DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES), stdout.trim()]
    .filter(Boolean)
    .join("\n");
  throw new WorkspaceCommandExitError(
    `${input.label} failed with exit code ${code ?? -1}${details ? `: ${details}` : ""}`,
    code,
    { step: input.phase, command: input.command, output: details },
  );
}

export async function assertWorktreeWritableByProcessUser(
  worktreePath: string,
  sharedGroupRepairOptions: EnsureSharedGroupOwnershipOptions = {},
): Promise<void> {
  await assertGitIndexIntegrity(worktreePath);
  let trackedPaths: string[];
  try {
    const proc = await executeProcess({
      command: "git",
      args: ["-C", worktreePath, "ls-files", "-z"],
      cwd: worktreePath,
    });
    if (proc.code !== 0) {
      throw new Error(proc.stderr.trim() || proc.stdout.trim() || `git ls-files failed in ${worktreePath}`);
    }
    trackedPaths = proc.stdout.split("\0").filter((p) => p.length > 0);
  } catch (error) {
    throw new Error(
      `Execution worktree at ${worktreePath} is not a valid git repository or is missing: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const uid = process.getuid != null ? process.getuid() : null;
  const gid = process.getgid != null ? process.getgid() : null;
  const MAX_FAILURES = 10;

  const probeUnwritablePaths = async (): Promise<string[]> => {
    const unwritable: string[] = [];
    if (!(await fs.access(worktreePath, fs.constants.W_OK).then(() => true, () => false))) {
      unwritable.push(worktreePath);
    }
    for (const relPath of trackedPaths) {
      const fullPath = path.join(worktreePath, relPath);
      const writable = await fs.access(fullPath, fs.constants.W_OK).then(
        () => true,
        (err: NodeJS.ErrnoException) =>
          // A tracked file that is absent is an uncommitted deletion — ordinary
          // work in progress — and says nothing about whether we can write here.
          // Treating ENOENT as a permission failure blocked provisioning for any
          // issue whose agent had deleted a file, and told the operator to run a
          // `chown` that could not have fixed it. Only real permission failures
          // count; everything else this check exists for still reports.
          err?.code === "ENOENT",
      );
      if (!writable) {
        unwritable.push(fullPath);
      }
    }
    return unwritable;
  };

  let unwritable = await probeUnwritablePaths();
  // SUP-15903: capture each shared-group repair's outcome so the failure message
  // below can distinguish "the repair ran and still could not make the file
  // writable" from "the repair was refused by the OS because the server user
  // does not own the file" — the old message conflated the two.
  const repairOutcomes = new Map<string, SharedGroupRepairOutcome>();

  if (unwritable.length > 0) {
    // SUP-14642: the common cause of an unwritable tracked file here is NOT a
    // foreign owner — it is a foreign GROUP. Worktree roots are setgid, so
    // files normally inherit the shared group and the server user writes them
    // through the group bit; a rename/mv into place preserves the source
    // group and drops the file out of that model (664, group not the shared
    // one, writable only to the owning agent uid). Prescribing `chown -R`
    // was the wrong remediation twice over: agents do not hold root, and
    // running it would strip every file out of the shared-group model. The
    // shared-group repair the provisioning path already runs at four other
    // sites in this module is the right one, so attempt it here and re-probe
    // before anyone is told to touch the host.
    repairOutcomes.set(worktreePath, await ensureSharedGroupOwnership(worktreePath, { ...sharedGroupRepairOptions, containmentRoot: worktreePath }));
    const resolvedWorktreePath = await fs.realpath(worktreePath);
    // Bounded repair: this per-path shared-group repair targets a small number
    // of files that escaped the root's setgid inheritance. A tree-wide
    // permission problem (more unwritable paths than MAX_FAILURES) is not what
    // it can fix — that is resolved by the `chgrp -R` remediation in the
    // failure message below. Capping the loop keeps a large repo from turning
    // one provisioning step into hundreds of thousands of serial
    // open/realpath/chown/chmod syscalls.
    const trackedUnwritable = unwritable.filter((p) => p !== worktreePath).slice(0, MAX_FAILURES);
    for (const fullPath of trackedUnwritable) {
      // SUP-14642 (security, redo 2) + SUP-14687: the caller-side realpath
      // pre-check is a cheap early filter; the authoritative containment
      // verification happens inside ensureSharedGroupOwnership via the
      // handle's /proc/self/fd resolution (containmentRoot param). A
      // concurrent symlink swap between this check and the mutation is
      // closed by the module's resolve-then-mutate-by-handle design.
      let resolvedFullPath: string;
      try {
        resolvedFullPath = await fs.realpath(fullPath);
      } catch {
        // Un-resolvable (e.g. vanished mid-probe): never repair what we cannot
        // prove is inside the worktree; it still surfaces in the failure list.
        continue;
      }
      if (
        resolvedFullPath !== resolvedWorktreePath &&
        !resolvedFullPath.startsWith(resolvedWorktreePath + path.sep)
      ) {
        continue;
      }
      repairOutcomes.set(fullPath, await ensureSharedGroupOwnership(fullPath, { ...sharedGroupRepairOptions, containmentRoot: worktreePath }));
    }
    const surviving = await probeUnwritablePaths();
    if (surviving.length === 0) {
      logger.warn(
        {
          worktreePath,
          repairedPathCount: unwritable.length,
          repairedPaths: unwritable.slice(0, MAX_FAILURES),
        },
        "worktree writability self-repair: shared-group repair (chgrp + group write) restored server-user write access; continuing provisioning",
      );
      return;
    }
    unwritable = surviving;
  }

  if (unwritable.length > 0) {
    const shown = unwritable.slice(0, MAX_FAILURES);
    const uidPart = uid != null ? `uid ${uid}` : "current user";
    const gidPart = gid != null ? `:${gid}` : "";
    const sharedGroupName = sharedGroupRepairOptions.groupName ?? "agents";

    // SUP-15903: classify the surviving unwritable paths. A path owned by a uid
    // other than the server uid cannot be chgrped by the server — POSIX permits
    // chown/chgrp only to the file's owner or root, so the server's shared-group
    // self-repair was refused by the OS. For those, the honest remedy is for the
    // file's OWN uid to run `chgrp` from its seat (no root, no host access). A
    // path owned by the server uid (or whose owner cannot be determined) is the
    // ordinary setgid-escape case where the host-level `chgrp -R` repair is the
    // right one. Prefer the captured repair outcome's owner; fall back to stat
    // for paths the repair never reached (containment-skipped) or a stubbed
    // repair.
    const crossUidPaths: Array<{ path: string; ownerUid: number }> = [];
    for (const p of shown) {
      let ownerUid = repairOutcomes.get(p)?.ownerUid;
      if (ownerUid == null) {
        try {
          ownerUid = (await fs.stat(p)).uid;
        } catch {
          ownerUid = undefined; // vanished between probe and here
        }
      }
      if (ownerUid != null && uid != null && ownerUid !== uid) {
        crossUidPaths.push({ path: p, ownerUid });
      }
    }
    const hasCrossUid = crossUidPaths.length > 0;

    if (hasCrossUid) {
      const ownerList = [
        ...new Set(crossUidPaths.map((c) => `uid ${c.ownerUid}`)),
      ].join(", ");
      const examplePath = crossUidPaths[0].path;
      throw new Error(
        `Execution worktree at ${worktreePath} still contains ${unwritable.length} files not writable by the server user (${uidPart}${gidPart}) (showing first ${shown.length}): ${shown.join(", ")}. ` +
          `The shared-group self-repair could not run on these: they are owned by ${ownerList}, not the server user, and POSIX allows chgrp/chown only to a file's owner or root, so the server user's chgrp was refused — the file is trivially fixable by its owner, who does not need root. ` +
          `Repair by running, as the file's owner: chgrp ${sharedGroupName} <path> (e.g. chgrp ${sharedGroupName} ${examplePath}) — then retry provisioning. ` +
          `A host operator may instead run the tree-wide repair: chgrp -R ${sharedGroupName} ${worktreePath} && chmod -R g+w ${worktreePath}. ` +
          `Fall back to chown only when a path is genuinely owned by root: chown -R ${uid != null ? uid : ""}${gidPart} ${worktreePath}.`,
      );
    }

    throw new Error(
      `Execution worktree at ${worktreePath} still contains ${unwritable.length} files not writable by the server user (${uidPart}${gidPart}) after a shared-group self-repair attempt (showing first ${shown.length}): ${shown.join(", ")}. ` +
        `Most likely cause: a tracked file escaped the worktree root's setgid inheritance and carries a group the server user is not in (its mode is usually already group-writable). Repair on the host with: chgrp -R ${sharedGroupName} ${worktreePath} && chmod -R g+w ${worktreePath} — then retry provisioning. ` +
        `Fall back to chown only when a path is genuinely owned by another user (e.g. root) that the group repair cannot reach: chown -R ${uid != null ? uid : ""}${gidPart} ${worktreePath}.`,
    );
  }
}

/**
 * SUP-13090: pnpm refuses a frozen install when the committed lockfile disagrees
 * with the branch's manifests, under two codes — ERR_PNPM_OUTDATED_LOCKFILE (a
 * changed dependency version) and ERR_PNPM_LOCKFILE_CONFIG_MISMATCH (a changed
 * pnpm setting inside package.json: overrides, patchedDependencies,
 * packageExtensions).
 *
 * SUP-12984 taught `scripts/provision-worktree.sh` to retry without
 * `--frozen-lockfile`, but a project can configure any `provisionCommand`, and
 * this project's execution workspaces carry the inline
 * `corepack enable && pnpm install --frozen-lockfile --prefer-offline`. That
 * command never reaches the script, so it had no retry: SUP-12986 and SUP-12996
 * failed EVERY dispatch in ~8s with `workspace_validation_failed`, agent- and
 * adapter-independent, because their reused worktrees carry an `overrides` change
 * whose lockfile has not been regenerated.
 *
 * The retry belongs here, at the layer that executes whatever provisionCommand a
 * project configured, so both the fresh-provision and the reuse path are covered.
 * Returns the command to retry with, or null when this failure is not a lockfile
 * mismatch (registry 404, EACCES, missing peer) — those must still fail the
 * dispatch rather than be silently re-run.
 */
const PNPM_LOCKFILE_MISMATCH_ERROR_CODES = [
  "ERR_PNPM_OUTDATED_LOCKFILE",
  "ERR_PNPM_LOCKFILE_CONFIG_MISMATCH",
] as const;

export function resolvePnpmLockfileMismatchRetryCommand(
  command: string,
  failureOutput: string,
): string | null {
  if (!PNPM_LOCKFILE_MISMATCH_ERROR_CODES.some((code) => failureOutput.includes(code))) return null;
  // Leave `--frozen-lockfile=false` and an existing `--no-frozen-lockfile` alone:
  // neither can produce this error, and rewriting them would be a no-op retry loop.
  const retryCommand = command.replace(/--frozen-lockfile(?![=\w-])/g, "--no-frozen-lockfile");
  return retryCommand === command ? null : retryCommand;
}

async function provisionExecutionWorktree(input: {
  strategy: Record<string, unknown>;
  base: ExecutionWorkspaceInput;
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  issue: ExecutionWorkspaceIssueRef | null;
  agent: ExecutionWorkspaceAgentRef;
  created: boolean;
  skipHostProvision?: boolean;
  recorder?: WorkspaceOperationRecorder | null;
}) {
  if (input.skipHostProvision) return;
  const worktreeKey = await resolvePathForWorktreeComparison(input.worktreePath);
  const previous = executionWorktreeProvisionByPath.get(worktreeKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current, () => current);
  executionWorktreeProvisionByPath.set(worktreeKey, queued);
  await previous.catch(() => undefined);
  try {
    await assertWorktreeWritableByProcessUser(input.worktreePath);
    const provisionCommand = resolveWorkspaceProvisionCommand(input.strategy, input.repoRoot);
    if (!provisionCommand) return;

    const env = buildWorkspaceCommandEnv({
      base: input.base,
      repoRoot: input.repoRoot,
      worktreePath: input.worktreePath,
      branchName: input.branchName,
      issue: input.issue,
      agent: input.agent,
      created: input.created,
    });
    const runProvisionCommand = async (command: string, lockfileMismatchRetry: boolean) => {
      const resolvedCommand = resolveRepoManagedWorkspaceCommand(command, input.repoRoot);
      await recordWorkspaceCommandOperation(input.recorder, {
        phase: "workspace_provision",
        whenRestricted: "skip",
        command,
        resolvedCommand,
        cwd: input.worktreePath,
        env,
        label: `Execution workspace provision command "${command}"`,
        metadata: {
          repoRoot: input.repoRoot,
          worktreePath: input.worktreePath,
          branchName: input.branchName,
          created: input.created,
          resolvedCommand: resolvedCommand === command ? null : resolvedCommand,
          ...(lockfileMismatchRetry ? { lockfileMismatchRetry: true, originalCommand: provisionCommand } : {}),
        },
        successMessage: `Provisioned workspace at ${input.worktreePath}\n`,
      });
    };

    try {
      await runProvisionCommand(provisionCommand, false);
    } catch (error) {
      const failureOutput = error instanceof Error ? error.message : String(error);
      const retryCommand = resolvePnpmLockfileMismatchRetryCommand(provisionCommand, failureOutput);
      if (!retryCommand) throw error;
      await runProvisionCommand(retryCommand, true);
    }
  } finally {
    release();
    if (executionWorktreeProvisionByPath.get(worktreeKey) === queued) {
      executionWorktreeProvisionByPath.delete(worktreeKey);
    }
  }
}

export type BaseRepoHygieneDecision =
  | { action: "ok" }
  | { action: "fastForward" }
  | { action: "restore"; reasons: string[]; snapshotTrackedChanges: boolean }
  | { action: "diverged"; aheadCount: number; behindCount: number; aheadCommitSubjects: string[] }
  | { action: "indeterminate"; graftCommits: string[] };

/**
 * SUP-11285: should the base repo be put back before we cut a worktree from it?
 *
 * The primary clone is nobody's workspace, but it is an ancestor directory of
 * every agent worktree (`<repoRoot>/.paperclip/worktrees/<branch>`), its path is
 * handed out as PAPERCLIP_WORKSPACE_BASE_CWD, and it is the only checkout holding
 * the default branch — so any main-branch errand an agent runs has exactly one
 * home. Observed consequences: primaries parked on task branches or detached,
 * commits for a dozen issues landing in one shared checkout, a TypeScript source
 * file left carrying conflict markers for over a day, and orphaned commits
 * reachable from no ref at all.
 *
 * Restoring is hygiene, not a gate. It never blocks the dispatch: refusing to run
 * because the base repo is untidy would dead-block issues over a condition the
 * issue did not cause, which is the SUP-11207 mistake.
 *
 * SUP-24442 narrows the premise: while the primary clone is the cwd of a live
 * project_primary execution workspace it is that card's workspace, and the
 * caller's restore guard skips `restore` (see liveProjectPrimaryRestoreGuard).
 */
export function resolveBaseRepoHygieneDecision(input: {
  /** Branch the base repo has checked out; null when detached. */
  currentBranch: string | null;
  /** The ref the base repo is expected to sit on, e.g. "main". */
  defaultRef: string | null;
  /** Tracked paths with modifications. Untracked paths are deliberately excluded. */
  dirtyTrackedPathCount: number;
  /** Unmerged index entries — a half-finished merge nobody is going to finish. */
  unmergedPathCount: number;
  /** Resolved SHA of the base repo's HEAD, or null when unresolvable. */
  headSha: string | null;
  /** Resolved SHA of the base ref, or null when unresolvable. */
  baseRefSha: string | null;
  /**
   * True when the base repo's HEAD is a strict ancestor of the base ref (i.e.
   * behind / fast-forwardable). Only consulted when there are no restore
   * reasons, so dirty/unmerged/wrong-branch repos still return `restore`.
   */
  headBehindBaseRef?: boolean;
  /**
   * Number of commits the base repo's HEAD is ahead of the base ref.
   * Best-effort; may be undefined when unavailable.
   */
  aheadCount?: number;
  /**
   * Number of commits the base repo's HEAD is behind the base ref.
   * Best-effort; may be undefined when unavailable.
   */
  behindCount?: number;
  /**
   * Subject lines of commits the base repo's HEAD is ahead of the base ref.
   * Best-effort; may be undefined when unavailable.
   */
  aheadCommitSubjects?: string[];
  /**
   * SUP-13857: false when ancestry between HEAD and the base ref cannot be
   * computed — a shallow clone whose graft severs the history, or two roots
   * with no merge base at all.
   *
   * This exists because `git rev-list --left-right --count A...B` does NOT fail
   * when there is no merge base: it silently degenerates to counting BOTH WHOLE
   * HISTORIES. Observed on the Trading-Signal-Platform base repo 2026-08-24 —
   * reported 2519 ahead / 137 behind where the truth was 22 ahead / 349 behind.
   * Those numbers then classify the repo `diverged`, and `diverged` by design
   * never resets, so the base repo drifts permanently with no way back.
   *
   * A count nobody can compute must not be published at all. Defaults to true
   * so every existing caller and every non-shallow repo behaves exactly as before.
   */
  divergenceComputable?: boolean;
  /** Graft commits read from `.git/shallow`, for the indeterminate warning. */
  graftCommits?: string[];
}): BaseRepoHygieneDecision {
  const reasons: string[] = [];
  const defaultRef = input.defaultRef?.replace(/^origin\//, "") ?? null;
  const contentMatches = Boolean(input.headSha && input.baseRefSha && input.headSha === input.baseRefSha);
  if (defaultRef && input.currentBranch !== defaultRef) {
    if (input.currentBranch === null) {
      // Detached HEAD is only a problem when the content is not already the base ref.
      if (!contentMatches) {
        reasons.push("base repo is on a detached HEAD");
      }
    } else {
      reasons.push(`base repo is on "${input.currentBranch}" instead of "${defaultRef}"`);
    }
  }
  if (input.unmergedPathCount > 0) {
    reasons.push(`base repo has ${input.unmergedPathCount} unmerged path(s) from an abandoned merge`);
  }
  if (input.dirtyTrackedPathCount > 0) {
    reasons.push(`base repo has ${input.dirtyTrackedPathCount} modified tracked path(s)`);
  }
  if (reasons.length === 0) {
    if (input.headBehindBaseRef) {
      return { action: "fastForward" };
    }
    // SUP-13857: refuse to publish a divergence we cannot compute. Deliberately
    // AFTER the fastForward check: `merge-base --is-ancestor` succeeding proves
    // the ancestry is intact for that pair, so a genuine fast-forward inside the
    // shallow window still resolves normally.
    if (input.divergenceComputable === false) {
      return { action: "indeterminate", graftCommits: input.graftCommits ?? [] };
    }
    if (input.aheadCount && input.aheadCount > 0 && input.behindCount && input.behindCount > 0) {
      return {
        action: "diverged",
        aheadCount: input.aheadCount,
        behindCount: input.behindCount,
        aheadCommitSubjects: input.aheadCommitSubjects ?? [],
      };
    }
    return { action: "ok" };
  }
  return {
    action: "restore",
    reasons,
    snapshotTrackedChanges: input.dirtyTrackedPathCount > 0 || input.unmergedPathCount > 0,
  };
}

/**
 * SUP-13857: how long a base-repo deepen may take, and how far it may reach.
 *
 * Bounded on purpose. The deepen is opportunistic hygiene on a repo the dispatched
 * issue did not break, so it must never become the thing that makes a dispatch slow
 * or stuck. One attempt at each strategy, an explicit wall clock, no retry loop.
 */
const BASE_REPO_DEEPEN_TIMEOUT_MS = 60_000;
const BASE_REPO_DEEPEN_COMMITS = 1000;

/** Run a git command with a hard wall clock. Rejects on timeout; the caller decides. */
async function runGitBounded(args: string[], cwd: string, timeoutMs: number): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    // Never let the bound itself hold the process open.
    timer.unref?.();
  });
  try {
    return await Promise.race([runGit(args, cwd), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Graft commits recorded in `.git/shallow`, or [] when the repo is not shallow. */
async function readShallowGraftCommits(repoRoot: string): Promise<string[]> {
  // Ask git where the git dir is rather than assuming `<repoRoot>/.git` — it is a
  // FILE, not a directory, in a linked worktree.
  const gitDir = await runGit(["rev-parse", "--git-dir"], repoRoot).catch(() => null);
  if (!gitDir) return [];
  const shallowPath = path.isAbsolute(gitDir)
    ? path.join(gitDir, "shallow")
    : path.join(repoRoot, gitDir, "shallow");
  return await fs
    .readFile(shallowPath, "utf8")
    .then((text) => text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0))
    .catch(() => []);
}

/**
 * SUP-13857: decide ONCE, before any counting, whether ahead/behind is computable.
 *
 * `git rev-list --left-right --count A...B` does not fail without a merge base — it
 * counts both whole histories and returns two large, meaningless integers. Those get
 * classified `diverged`, which never resets, so the base repo is stuck for good. The
 * only safe move is to not produce the numbers.
 *
 * Deepening is attempted first because the honest fix is to restore the ancestry, and
 * it is entirely best-effort: any failure becomes a warning and the dispatch proceeds.
 */
async function resolveBaseRepoShallowState(
  repoRoot: string,
  baseRef: string,
): Promise<{ divergenceComputable: boolean; graftCommits: string[]; warnings: string[]; mergeBase: string | null }> {
  const warnings: string[] = [];
  const describe = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0];
  const isShallow = async () =>
    (await runGit(["rev-parse", "--is-shallow-repository"], repoRoot).catch(() => "false")).trim() === "true";

  let shallow = await isShallow();
  if (shallow) {
    let deepened = false;
    try {
      await runGitBounded(["fetch", "--unshallow"], repoRoot, BASE_REPO_DEEPEN_TIMEOUT_MS);
      deepened = true;
    } catch (unshallowError) {
      // --unshallow fails on a repo that is already complete, and on some servers
      // that refuse it; --deepen is the narrower fallback.
      try {
        await runGitBounded(["fetch", `--deepen=${BASE_REPO_DEEPEN_COMMITS}`], repoRoot, BASE_REPO_DEEPEN_TIMEOUT_MS);
        deepened = true;
      } catch (deepenError) {
        warnings.push(
          `Base repository at ${repoRoot} is a shallow clone and could not be deepened ` +
            `(git fetch --unshallow: ${describe(unshallowError)}; ` +
            `git fetch --deepen=${BASE_REPO_DEEPEN_COMMITS}: ${describe(deepenError)}). ` +
            `Proceeding without ahead/behind counts.`,
        );
      }
    }
    if (deepened) shallow = await isShallow();
  }

  // Still checked when NOT shallow: two unrelated roots have no merge base either,
  // and the same whole-history degeneration applies.
  const mergeBase = await runGit(["merge-base", "HEAD", baseRef], repoRoot)
    .then((value) => value.trim())
    .catch(() => "");
  const divergenceComputable = !shallow && mergeBase.length > 0;
  const graftCommits = divergenceComputable ? [] : await readShallowGraftCommits(repoRoot);
  // SUP-15572 reuses the merge base to scope its content proof to the ahead work's
  // files. Resolving it twice could disagree if a concurrent fetch lands between the
  // two calls.
  return { divergenceComputable, graftCommits, warnings, mergeBase: mergeBase.length > 0 ? mergeBase : null };
}

/**
 * SUP-15572: does the base repo's ahead work carry any content the base ref lacks?
 *
 * Only ever used to authorise discarding local commits, so it is written to be wrong
 * in one direction only. The proof is CONTENT, not ancestry and not patch-id. A hard
 * reset to the base ref adopts the base ref's tree wholesale, so it is safe exactly
 * when the ahead work introduced no file whose content is not already byte-identical at
 * the base ref. That is the test, and it is scoped to the files the ahead work actually
 * touched (merge-base -> HEAD): for each such file, HEAD's blob OID must equal the base
 * ref's blob OID.
 *
 * Scoped to the ahead work's files, not the whole tree. Comparing the two full trees
 * would count the behind-drift — base files upstream has since changed, which the stale
 * local clone still holds at their old bytes — as "content the reset would lose", and
 * would freeze every repo that is merely behind. The behind-drift is not ahead work; it
 * is exactly what the reset is for.
 *
 * Content, not patch-id, on purpose. Patch-id only matches a change that reached
 * upstream by cherry-pick. The same content reached by a fold merge or a squash has a
 * different patch-id, so the proof would fail even when the resulting files are
 * byte-identical — and fold and squash are the normal ways work reaches this fork's
 * fold branch. And because the answer comes from blob OIDs rather than from a commit
 * count, there is no window to exceed: whether the base ref is 1 or 100,000 commits
 * ahead, the check is the same handful of blob comparisons. SUP-13858's 1000-commit
 * window made the gate bail before inspecting a single commit once the base ref drifted
 * past it, so a repo that crossed the cap could never self-heal no matter how redundant
 * its ahead commits were.
 */
async function resolveBaseRepoAheadCommitsAllUpstream(input: {
  repoRoot: string;
  baseRef: string;
  mergeBase: string | null;
}): Promise<{ allUpstream: boolean; aheadCount: number; reason: string | null }> {
  const aheadCountRaw = await runGit(["rev-list", "--count", `${input.baseRef}..HEAD`], input.repoRoot).catch(
    () => null,
  );
  const aheadCount = aheadCountRaw === null ? Number.NaN : Number.parseInt(aheadCountRaw, 10);
  if (Number.isNaN(aheadCount) || aheadCount < 0) {
    return { allUpstream: false, aheadCount: 0, reason: "could not count ahead commits" };
  }
  if (aheadCount === 0) {
    return { allUpstream: false, aheadCount: 0, reason: "no ahead commits to compare" };
  }
  if (!input.mergeBase) {
    return { allUpstream: false, aheadCount, reason: "no merge base — cannot scope the ahead work's content" };
  }

  const blobOid = (ref: string, file: string) =>
    runGit(["rev-parse", `${ref}:${file}`], input.repoRoot)
      .then((oid) => oid.trim())
      .catch(() => null);

  // Enumerate via runGitPathListing, not runGit: a NUL-separated file list read through
  // the default 256 KiB capture would keep the LAST bytes on a large ahead work and
  // mark nothing truncated, so a changed file could fall off the end of the list and be
  // skipped by the proof below — the one direction this gate must never go wrong in.
  const aheadFiles = await runGitPathListing(
    ["diff", "-z", "--name-only", "--no-renames", input.mergeBase, "HEAD"],
    input.repoRoot,
  );
  if (!aheadFiles.complete) {
    return {
      allUpstream: false,
      aheadCount,
      reason: "could not fully list the ahead work's files — git failure or truncated listing",
    };
  }
  for (const file of aheadFiles.paths) {
    const headOid = await blobOid("HEAD", file);
    const baseOid = await blobOid(input.baseRef, file);
    if (headOid === null || baseOid === null || headOid !== baseOid) {
      return {
        allUpstream: false,
        aheadCount,
        reason: `ahead work touches ${file}, which is not byte-identical at ${input.baseRef}`,
      };
    }
  }
  return { allUpstream: true, aheadCount, reason: null };
}

/**
 * SUP-15722: the base-repo rescue reset destructive primitive.
 *
 * This is the ONLY place the base repo is moved off its current tip back onto its
 * base ref. The base repo is shared by every worktree under it, so two concurrent
 * resets (an operator-directed `resetProjectBaseRepoWithRescue`, the auto
 * `prepareBaseRepoForWorkspace` self-heal, or two operators) must not interleave:
 * both could read the same `priorTip`, both pin, and both move HEAD, with the
 * second losing the first's update. Cross-process mutual exclusion is held by the
 * SUP-15721 lease; this primitive does NOT acquire it. It is only ever run under a
 * `BaseRepoResetLease` and re-asserts that lease, fail-closed: a forged or
 * wrong-repo lease is refused, and an unresolvable identity is refused before any
 * git runs. Order is still the whole contract: the tip is pinned (atomically) and
 * independently re-read before the tip move, and the tip is moved only by CAS
 * (`update-ref HEAD <base> <priorTip>`), so a reset can never be the step that
 * makes commits unreachable and a concurrent writer is detected and refused.
 */
export async function performBaseRepoRescueReset(input: {
  repoRoot: string;
  baseRef: string;
  baseRefSha: string;
  priorTip: string;
  aheadCount: number;
  operatorDirected: boolean;
  recorder?: WorkspaceOperationRecorder | null;
  lease: BaseRepoResetLease;
}): Promise<{ rescueRef: string; warning: string }> {
  // Fail-closed, before any git: refuse if the lease does not actually cover this
  // repoRoot (forged/wrong-repo lease -> mismatch; unresolvable identity ->
  // unresolved). Neither path mutates anything.
  assertLease(input.lease, input.repoRoot);

  const stamp = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${randomUUID().slice(0, 8)}`;
  const rescueRef = `${RESCUE_REF_PREFIX}/base-repo/${stamp}/head`;

  // Best-effort: sweep expired rescue refs so the namespaced refs do not
  // accumulate without bound; never changes whether this reset is safe.
  await pruneExpiredRescueRefs(input.repoRoot);

  // 1. Atomically pin the captured tip on a short-lived, namespaced ref that keeps
  //    the commit reachable even though we are about to move HEAD off it. The
  //    all-zeros old-value means "create only if it does not already exist," so
  //    the pin is atomic and can never clobber an existing ref.
  await runGit(["update-ref", rescueRef, input.priorTip, "0000000000000000000000000000000000000000"], input.repoRoot);

  // 2. Read it back rather than trusting update-ref's exit code: this is the only
  //    guarantee that the commits survive the reset.
  const pinned = await runGit(["rev-parse", "--verify", `${rescueRef}^{commit}`], input.repoRoot).catch(() => null);
  if (pinned !== input.priorTip) {
    throw new Error(
      `Rescue ref ${rescueRef} did not resolve to the prior tip ${input.priorTip.slice(0, 12)} ` +
        `(got ${pinned ? pinned.slice(0, 12) : "nothing"}) — refusing reset, no commits moved.`,
    );
  }

  // 3. CAS the tip move: move HEAD to the base ref only if it still equals the tip
  //    we captured. This is the guard against any write that landed between capture
  //    and here; on mismatch git fails the update and we refuse, leaving the pinned
  //    ref in place for inspection. Runs under git's own ref lock, so the
  //    check-and-move is atomic with respect to other git ref updates on this repo.
  await runGit(["update-ref", "HEAD", input.baseRefSha, input.priorTip], input.repoRoot);

  // 4. Sync the working tree and index to the (now) base ref. HEAD already points at
  //    the base ref; this reconciles the index and worktree and is a no-op on the ref.
  await runGit(["reset", "--hard", "HEAD"], input.repoRoot);

  // 5. Warn. The pin is namespaced and time-stamped; `pruneExpiredRescueRefs`
  //    sweeps it when it goes stale.
  const warning =
    `${input.operatorDirected ? "Operator reset: " : "Auto reset: "}Base repository at ${input.repoRoot} was reset to ${input.baseRef}: ` +
    `all ${input.aheadCount} ahead commit(s) carried only content already at the base ref, so none represented unshipped work. ` +
    `Prior tip ${input.priorTip.slice(0, 12)} is preserved at ${rescueRef}.`;
  return { rescueRef, warning };
}

/**
 * SUP-15722: the standalone rescue reset — the only public way to run the
 * destructive primitive without already holding the lease. It acquires the
 * SUP-15721 cross-process lease itself, hands it to the primitive, and releases
 * it when the destructive sequence completes. It contends with
 * `resetProjectBaseRepoWithRescue` and the auto `prepareBaseRepoForWorkspace`
 * path on the same on-disk lock.
 */
export async function resetBaseRepoToBaseRefWithRescue(input: {
  repoRoot: string;
  baseRef: string;
  baseRefSha: string;
  priorTip: string;
  aheadCount: number;
  recorder?: WorkspaceOperationRecorder | null;
  operatorDirected?: boolean;
}): Promise<{ rescueRef: string; warnings: string[] }> {
  const { rescueRef, warning } = await withBaseRepoResetLease(input.repoRoot, (lease) =>
    performBaseRepoRescueReset({
      repoRoot: input.repoRoot,
      baseRef: input.baseRef,
      baseRefSha: input.baseRefSha,
      priorTip: input.priorTip,
      aheadCount: input.aheadCount,
      operatorDirected: input.operatorDirected ?? false,
      recorder: input.recorder ?? null,
      lease,
    }),
  );
  return { rescueRef, warnings: [warning] };
}

export type BaseRepoRescueResetResult =
  | {
      ok: true;
      alreadyAtTarget: boolean;
      resetToSha: string;
      previousTip: string | null;
      rescueRef: string | null;
      aheadCount: number;
      warning: string | null;
    }
  | {
      ok: false;
      reason:
        | "base_ref_unresolvable"
        | "head_unresolvable"
        | "dirty_or_unmerged"
        | "identity_unresolved"
        | "lease_timeout"
        | "reset_failed";
      detail: string;
    };

/**
 * SUP-15722: the operator-directed base-repo rescue reset — the sanctioned,
 * human-initiated escape hatch for a base repo the auto path left frozen (ahead
 * commits that are NOT all upstream, or a repo the auto path will not touch).
 * The whole sequence — target resolution, tip capture, pin, CAS tip move, and
 * worktree sync — runs under a single SUP-15721 cross-process lease so it cannot
 * interleave with the auto self-heal or a second operator. It fails closed: an
 * unresolvable repository identity, a lease timeout, a CAS mismatch, or any git
 * failure refuses the reset and moves nothing.
 */
export async function resetProjectBaseRepoWithRescue(input: {
  repoRoot: string;
  baseRef: string;
  recorder?: WorkspaceOperationRecorder | null;
}): Promise<BaseRepoRescueResetResult> {
  type OpInner =
    | { kind: "reset"; resetToSha: string; previousTip: string; rescueRef: string; aheadCount: number; warning: string }
    | { kind: "already"; resetToSha: string }
    | {
        kind: "refuse";
        reason: "base_ref_unresolvable" | "head_unresolvable" | "dirty_or_unmerged";
        detail: string;
      };
  try {
    const inner = await withBaseRepoResetLease(input.repoRoot, async (lease): Promise<OpInner> => {
      // SUP-15722 R1 (finding: base-repo-reset-hygiene-bypass): the destructive
      // `reset --hard` below would discard uncommitted tracked changes that the tip
      // pin does NOT preserve. Re-inspect hygiene UNDER the lease and refuse a dirty
      // or unmerged tree before any destructive operation — the check and the move
      // share the same critical section, so no TOCTOU sits between them.
      const hygiene = await inspectBaseRepoHygiene(input.repoRoot);
      if (hygiene && (hygiene.dirtyTrackedPathCount > 0 || hygiene.unmergedPathCount > 0)) {
        return {
          kind: "refuse",
          reason: "dirty_or_unmerged",
          detail:
            `Base repository at ${input.repoRoot} has ${hygiene.dirtyTrackedPathCount} modified tracked path(s) ` +
            `and ${hygiene.unmergedPathCount} unmerged path(s); a reset --hard would discard uncommitted work, ` +
            `so the reset was refused and nothing was moved.`,
        };
      }
      const baseRefSha = await resolveBaseRefSha(input.repoRoot, input.baseRef);
      if (!baseRefSha) {
        return { kind: "refuse", reason: "base_ref_unresolvable", detail: `${input.baseRef} does not resolve to a commit` };
      }
      const headSha = await runGit(["rev-parse", "HEAD"], input.repoRoot).catch(() => null);
      if (!headSha) {
        return { kind: "refuse", reason: "head_unresolvable", detail: "HEAD does not resolve to a commit" };
      }
      if (headSha === baseRefSha) {
        return { kind: "already", resetToSha: baseRefSha };
      }
      const aheadRaw = await runGit(["rev-list", "--count", `${baseRefSha}..HEAD`], input.repoRoot).catch(() => "0");
      const aheadCount = Number.parseInt(aheadRaw, 10) || 0;
      const { rescueRef, warning } = await performBaseRepoRescueReset({
        repoRoot: input.repoRoot,
        baseRef: input.baseRef,
        baseRefSha,
        priorTip: headSha,
        aheadCount,
        operatorDirected: true,
        recorder: input.recorder ?? null,
        lease,
      });
      return { kind: "reset", resetToSha: baseRefSha, previousTip: headSha, rescueRef, aheadCount, warning };
    });
    if (inner.kind === "refuse") return { ok: false, reason: inner.reason, detail: inner.detail };
    if (inner.kind === "already") {
      return {
        ok: true,
        alreadyAtTarget: true,
        resetToSha: inner.resetToSha,
        previousTip: null,
        rescueRef: null,
        aheadCount: 0,
        warning: null,
      };
    }
    return {
      ok: true,
      alreadyAtTarget: false,
      resetToSha: inner.resetToSha,
      previousTip: inner.previousTip,
      rescueRef: inner.rescueRef,
      aheadCount: inner.aheadCount,
      warning: inner.warning,
    };
  } catch (error) {
    if (error instanceof BaseRepoIdentityUnresolved) {
      return { ok: false, reason: "identity_unresolved", detail: error.message };
    }
    if (error instanceof BaseRepoResetLeaseTimeout) {
      return { ok: false, reason: "lease_timeout", detail: error.message };
    }
    if (error instanceof BaseRepoResetLeaseMismatch) {
      return { ok: false, reason: "reset_failed", detail: error.message };
    }
    return { ok: false, reason: "reset_failed", detail: error instanceof Error ? error.message : String(error) };
  }
}

async function inspectBaseRepoHygiene(repoRoot: string) {
  const currentBranch = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], repoRoot)
    .then((value) => value || null)
    .catch(() => null);
  // Porcelain v1: untracked entries start with "??" and are deliberately ignored.
  // The worktrees themselves live at <repoRoot>/.paperclip/worktrees, and that path
  // is untracked in at least one repo on this fleet — anything that removes
  // untracked files from the base repo would delete every agent's worktree.
  const status = await runGit(["status", "--porcelain"], repoRoot).catch(() => null);
  if (status === null) return null;
  const lines = status.split("\n").filter((line) => line.trim().length > 0);
  const unmergedPathCount = lines.filter((line) => {
    const code = line.slice(0, 2);
    return code === "UU" || code === "AA" || code === "DD" ||
      code.startsWith("U") || code.endsWith("U");
  }).length;
  const dirtyTrackedPathCount = lines.filter((line) => !line.startsWith("??")).length - unmergedPathCount;
  return {
    currentBranch,
    dirtyTrackedPathCount: Math.max(0, dirtyTrackedPathCount),
    unmergedPathCount,
  };
}

/**
 * Put the base repo back on its default ref, preserving anything found there.
 *
 * Order matters and is chosen so every step is recoverable from a ref if the next
 * one fails: pin HEAD first (a commit made on a detached HEAD is reachable from
 * nothing the moment we move), then snapshot tracked modifications, only then
 * move the working tree.
 *
 * Never removes untracked files that the base ref does not itself contain. Never uses `git clean` or `stash -u`: the
 * worktree directory lives inside the base repo and is untracked in some repos,
 * so removing untracked content there would delete live agent workspaces.
 */
async function restoreBaseRepoToDefaultRef(input: {
  repoRoot: string;
  baseRef: string;
  decision: Extract<BaseRepoHygieneDecision, { action: "restore" }>;
  timestamp: string;
  recorder?: WorkspaceOperationRecorder | null;
}): Promise<{ restored: boolean; warnings: string[]; rescueRefs: string[] }> {
  const warnings: string[] = [];
  const rescueRefs: string[] = [];
  const shortDefault = input.baseRef.replace(/^origin\//, "");
  const prefix = `${RESCUE_REF_PREFIX}/base-repo/${input.timestamp}-${randomUUID().slice(0, 8)}`;

  const headSha = await runGit(["rev-parse", "HEAD"], input.repoRoot).catch(() => null);
  if (headSha) {
    await runGit(["update-ref", `${prefix}/head`, headSha], input.repoRoot)
      .then(() => rescueRefs.push(`${prefix}/head`))
      .catch((err) => warnings.push(`could not pin base repo HEAD: ${err instanceof Error ? err.message : String(err)}`));
  }

  if (input.decision.snapshotTrackedChanges) {
    // `stash create` builds the commit objects without touching the working tree
    // or index, so a failure here leaves the repo exactly as it was found.
    const stashSha = await runGit(["stash", "create", `paperclip base repo rescue ${input.timestamp}`], input.repoRoot)
      .then((value) => value || null)
      .catch((err) => {
        warnings.push(`base repo stash create failed: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
    if (stashSha) {
      await runGit(["update-ref", `${prefix}/worktree`, stashSha], input.repoRoot)
        .then(() => rescueRefs.push(`${prefix}/worktree`))
        .catch((err) => warnings.push(`could not pin base repo stashed worktree: ${err instanceof Error ? err.message : String(err)}`));
    } else {
      // An unmerged index defeats `stash create`. Fall back to recording the
      // conflicted blobs so nothing is discarded unseen.
      const unmerged = await runGit(["ls-files", "-u"], input.repoRoot).catch(() => "");
      if (unmerged.trim().length > 0) {
        warnings.push(
          "base repo had unmerged index entries that could not be stashed; their blobs remain in the object store and are listed in this operation's metadata",
        );
      }
    }
  }

  if (input.decision.snapshotTrackedChanges && !rescueRefs.some((ref) => ref.endsWith("/worktree"))) {
    warnings.push("base repo has tracked modifications that could not be snapshotted; skipping restore to avoid data loss");
    return { restored: false, warnings, rescueRefs };
  }

  // SUP-22022: the checkout must land on the configured base ref's commit.
  // `git checkout --force <shortDefault>` resolves refs/heads/<branch>, so a
  // same-named local branch that is stale (or diverged) would move the repo —
  // which on the managed reuse path can be an execution worktree itself —
  // backward off the base tip. Only a local branch that already points at the
  // base ref's commit may take the checkout; anything else detaches at that
  // commit without mutating the stale branch ref.
  const baseRefTargetSha = await resolveBaseRefSha(input.repoRoot, input.baseRef);
  const localBranchSha = await runGit(
    ["rev-parse", "--verify", "--quiet", `refs/heads/${shortDefault}`],
    input.repoRoot,
  )
    .then((value) => value.trim() || null)
    .catch(() => null);
  const staleLocalBranch = Boolean(baseRefTargetSha && localBranchSha && localBranchSha !== baseRefTargetSha);
  const checkoutCommand = staleLocalBranch
    ? `git checkout --force --detach ${baseRefTargetSha}`
    : `git checkout --force ${shortDefault}`;
  const checkout = staleLocalBranch
    ? await runGit(["checkout", "--force", "--detach", baseRefTargetSha!], input.repoRoot)
        .then(() => true)
        .catch(() => false)
    : await runGit(["checkout", "--force", shortDefault], input.repoRoot)
        .then(() => true)
        .catch(() => false);
  if (checkout && staleLocalBranch) {
    warnings.push(
      `base repo was detached at ${input.baseRef} (${baseRefTargetSha?.slice(0, 12)}) because local branch "${shortDefault}" is stale at ${localBranchSha?.slice(0, 12)} and does not point at the configured base ref`,
    );
  }
  let restored = checkout;
  if (!checkout) {
    // The default branch can be held by an agent worktree, which is its own bug
    // but must not stop us tidying the base repo. Detaching lands the same content
    // without contending for the branch — and without creating a second checkout
    // of it, which is the very thing that corrupts shared branches.
    restored = await runGit(["checkout", "--force", "--detach", input.baseRef], input.repoRoot)
      .then(() => true)
      .catch((err) => {
        warnings.push(`could not restore base repo to ${input.baseRef}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      });
    if (restored) {
      warnings.push(
        `base repo was detached at ${input.baseRef} because branch "${shortDefault}" is checked out elsewhere`,
      );
    }
  }

  if (input.recorder) {
    await input.recorder.recordOperation({
      phase: "worktree_prepare",
      command: checkoutCommand,
      cwd: input.repoRoot,
      metadata: {
        baseRepoHygiene: true,
        repoRoot: input.repoRoot,
        baseRef: input.baseRef,
        baseRefSha: baseRefTargetSha,
        reasons: input.decision.reasons,
        rescueRefs,
        restored,
      },
      run: async () => ({
        status: restored ? "succeeded" : "failed",
        system: [...input.decision.reasons, ...warnings].join("\n"),
      }),
    }).catch(() => undefined);
  }

  // Same as the reset path: this one pins a base-repo tip into the shared store and moves the
  // tree. Sweep the rescue store here so the pile is bounded, not left to incident teardown.
  // Best-effort; pruning never changes whether this restore was safe.
  await pruneExpiredRescueRefs(input.repoRoot);

  return { restored, warnings, rescueRefs };
}

/**
 * Untracked base-repo paths that the base ref itself contains.
 *
 * These, and only these, are what git refuses to overwrite:
 *
 *   error: The following untracked working tree files would be overwritten by merge:
 *
 * Derived from git state rather than parsed out of that message, so wording,
 * locale, and truncation cannot change the answer. `--exclude-standard` keeps
 * ignored paths out, and the base ref is queried with the untracked paths as a
 * pathspec, so no tree listing is materialised. Both listings are `-z`, because
 * the two are compared to each other and only NUL separation spells every path
 * name the same way in both.
 *
 * EVERY eligible untracked path is inspected. The cap on how many files a
 * quarantine may move belongs to the move, not to the search: a cap applied here
 * would stop looking after N untracked paths, and a base repo holding N harmless
 * strays ahead of the one blocking path — alphabetically, which is the order git
 * lists them in — would stay wedged with nothing reporting why. The pathspec is
 * chunked instead, so the argument list stays bounded however many there are.
 */
const BASE_REPO_LS_TREE_PATHSPEC_CHUNK = 500;

/** Every strict ancestor directory of a repo-relative path, nearest last. */
function ancestorPathsOf(relativePath: string): string[] {
  const segments = relativePath.split("/");
  return segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("/"));
}

/**
 * A path and a base-ref entry conflict when either one contains the other.
 *
 * Not just equality. Git refuses all three shapes, with two different messages:
 *
 *   untracked file `foo`      + `foo` in the ref        → "would be overwritten"
 *   untracked file `foo`      + `foo/bar` in the ref    → "would be overwritten"
 *   untracked file `foo/bar`  + blob `foo` in the ref   → "Updating the following
 *                                                         directories would lose
 *                                                         untracked files in them"
 *
 * The remedy is the same in all three: move the untracked path. The second and
 * third are why an exact-match test is not enough — `ls-tree -- foo` answers
 * `foo/bar`, and `ls-tree -- foo/bar` answers nothing at all when `foo` is a blob.
 */
function pathsConflict(untrackedPath: string, baseRefPath: string): boolean {
  return (
    untrackedPath === baseRefPath ||
    baseRefPath.startsWith(`${untrackedPath}/`) ||
    untrackedPath.startsWith(`${baseRefPath}/`)
  );
}

async function resolveBaseRepoUntrackedCollisions(input: {
  repoRoot: string;
  baseRef: string;
}): Promise<{ collisions: string[]; untracked: string[]; complete: boolean }> {
  const listing = await runGitPathListing(
    ["ls-files", "-z", "--others", "--exclude-standard"],
    input.repoRoot,
  );
  // A partial list of untracked paths cannot be told apart from a short one, and
  // acting on it would move some files while leaving the blocking one in place.
  if (!listing.complete) return { collisions: [], untracked: [], complete: false };

  const candidates = listing.paths.filter(isQuarantinableBaseRepoPath);
  if (candidates.length === 0) {
    return { collisions: [], untracked: listing.paths, complete: true };
  }

  const baseRefPaths = new Set<string>();

  // Entries at or under each candidate. A pathspec naming a file matches that
  // file; a pathspec naming a directory matches everything beneath it, which is
  // exactly the `foo` versus `foo/bar` case.
  for (let index = 0; index < candidates.length; index += BASE_REPO_LS_TREE_PATHSPEC_CHUNK) {
    const chunk = candidates.slice(index, index + BASE_REPO_LS_TREE_PATHSPEC_CHUNK);
    const found = await runGitPathListing(
      ["ls-tree", "-r", "--name-only", "-z", input.baseRef, "--", ...chunk],
      input.repoRoot,
    );
    if (!found.complete) return { collisions: [], untracked: listing.paths, complete: false };
    for (const foundPath of found.paths) baseRefPaths.add(foundPath);
  }

  // Ancestors that the base ref holds as a FILE, which no pathspec below them can
  // reach. Deliberately not `-r`: the ancestors are named exactly, so this lists
  // one entry each rather than descending whole subtrees, and the type column is
  // what distinguishes a blob `foo` from a directory `foo/`.
  const ancestors = [...new Set(candidates.flatMap(ancestorPathsOf))];
  for (let index = 0; index < ancestors.length; index += BASE_REPO_LS_TREE_PATHSPEC_CHUNK) {
    const chunk = ancestors.slice(index, index + BASE_REPO_LS_TREE_PATHSPEC_CHUNK);
    const entries = await runGitPathListing(
      ["ls-tree", "-z", input.baseRef, "--", ...chunk],
      input.repoRoot,
    );
    if (!entries.complete) return { collisions: [], untracked: listing.paths, complete: false };
    for (const entry of entries.paths) {
      // "<mode> <type> <sha>\t<path>" — the tab is the only separator that cannot
      // occur in the fixed-width prefix, so split on the first one.
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const [, type] = entry.slice(0, tab).split(" ");
      if (type === "blob") baseRefPaths.add(entry.slice(tab + 1));
    }
  }

  const collisions = baseRefPaths.size === 0
    ? []
    : candidates
        .filter((candidate) => [...baseRefPaths].some((baseRefPath) => pathsConflict(candidate, baseRefPath)))
        .slice(0, BASE_REPO_QUARANTINE_MAX_PATHS);
  return { collisions, untracked: listing.paths, complete: true };
}

/**
 * Hard limit on how many paths one quarantine may move.
 *
 * A bound on a bulk file move, not on the search that feeds it. Reaching it means
 * something is very wrong with the base repo, and the fast-forward will refuse
 * again on whatever is left over — correctly, and now with the moved paths named
 * in the operation metadata to say what was already tried.
 */
const BASE_REPO_QUARANTINE_MAX_PATHS = 200;
/** How many quarantine directories to keep before pruning the oldest. */
const BASE_REPO_QUARANTINE_KEEP = 20;
/** How many drifted path names to store alongside the count. A sample, not a census. */
const BASE_REPO_UNTRACKED_SAMPLE_SIZE = 50;

/**
 * Whether an untracked path may be moved out of the way at all.
 *
 * The agent worktrees live at `<repoRoot>/.paperclip/worktrees`, and that whole
 * directory is untracked in at least one repo on this fleet. Nothing under
 * `.paperclip/` is ever eligible, whatever the base ref claims to contain —
 * moving a live workspace to unwedge a fast-forward would trade a noisy failure
 * for a silent one.
 */
export function isQuarantinableBaseRepoPath(relativePath: string): boolean {
  if (!relativePath || path.isAbsolute(relativePath)) return false;
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  if (segments[0] === ".paperclip" || segments[0] === ".git") return false;
  return true;
}

/**
 * Move untracked base-repo files that block a fast-forward out of the way.
 *
 * The motivating incident: the Trading-Signal-Platform base repo sat on main,
 * tracked-clean and 22 commits behind, holding untracked files an agent errand
 * had left in it. Two of those paths later landed upstream, so every subsequent
 * `git merge --ff-only origin/main` aborted — 1,035 recorded worktree_prepare
 * failures over seven days, and a base repo that could never advance again,
 * because untracked paths are (correctly) excluded from the hygiene decision and
 * nothing else ever cleared them.
 *
 * Surgical by construction: only paths git state proves are both untracked and
 * present in the base ref, never a `git clean`, and the files are moved rather
 * than deleted so the content survives inspection. The destination is inside the
 * git directory, not the working tree, so a quarantine can never itself become
 * the untracked file that blocks the next merge.
 */
async function quarantineBaseRepoUntrackedCollisions(input: {
  repoRoot: string;
  baseRef: string;
  timestamp: string;
  recorder?: WorkspaceOperationRecorder | null;
}): Promise<{
  quarantined: string[];
  collisions: string[];
  destination: string | null;
  untracked: string[];
  warnings: string[];
}> {
  const warnings: string[] = [];
  const resolved = await resolveBaseRepoUntrackedCollisions(input);
  const untracked = resolved.untracked;
  if (!resolved.complete) {
    warnings.push(
      "could not read the base repo's untracked paths in full; no path was moved and the fast-forward is left to refuse on its own",
    );
    return { quarantined: [], collisions: [], destination: null, untracked, warnings };
  }
  const collisions = resolved.collisions;
  if (collisions.length === 0) {
    return { quarantined: [], collisions, destination: null, untracked, warnings };
  }

  const gitDir = await runGit(["rev-parse", "--git-common-dir"], input.repoRoot)
    .then((value) => path.resolve(input.repoRoot, value))
    .catch(() => null);
  if (!gitDir) {
    warnings.push("could not resolve the base repo git directory; leaving untracked collisions in place");
    return { quarantined: [], collisions, destination: null, untracked, warnings };
  }

  const destination = path.join(gitDir, "paperclip-base-repo-quarantine", input.timestamp);
  const quarantined: string[] = [];
  for (const relativePath of collisions) {
    const from = path.join(input.repoRoot, relativePath);
    const to = path.join(destination, relativePath);
    try {
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.rename(from, to).catch(async (error) => {
        // Cross-device or a permission shape rename cannot handle: copy, then unlink.
        // Only an unlink that succeeds counts, because a file still on disk still blocks.
        if ((error as NodeJS.ErrnoException)?.code !== "EXDEV") throw error;
        await fs.cp(from, to, { recursive: true });
        await fs.rm(from, { recursive: true, force: false });
      });
      quarantined.push(relativePath);
    } catch (error) {
      warnings.push(
        `could not quarantine untracked base repo path "${relativePath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (quarantined.length > 0) {
    await pruneBaseRepoQuarantine(path.dirname(destination));
  }

  if (input.recorder && quarantined.length > 0) {
    await input.recorder.recordOperation({
      phase: "worktree_prepare",
      command: `quarantine ${quarantined.length} untracked base repo path(s)`,
      cwd: input.repoRoot,
      metadata: {
        baseRepoHygiene: true,
        baseRepoUntrackedQuarantine: true,
        repoRoot: input.repoRoot,
        baseRef: input.baseRef,
        quarantined,
        destination,
      },
      run: async () => ({
        status: "succeeded",
        system: `Moved ${quarantined.length} untracked path(s) that ${input.baseRef} also contains to ${destination}:\n${quarantined.join("\n")}`,
      }),
    }).catch(() => undefined);
  }

  return { quarantined, collisions, destination, untracked, warnings };
}

/** Keep the quarantine bounded — it is an audit trail, not a second repository. */
async function pruneBaseRepoQuarantine(quarantineRoot: string): Promise<void> {
  const entries = await fs.readdir(quarantineRoot).catch(() => [] as string[]);
  const stale = entries.sort().slice(0, Math.max(0, entries.length - BASE_REPO_QUARANTINE_KEEP));
  for (const entry of stale) {
    await fs.rm(path.join(quarantineRoot, entry), { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Fast-forward a clean base repo to its default ref.
 *
 * Uses `git merge --ff-only`, which advances HEAD only when it is a strict
 * ancestor of the target — i.e. exactly the "behind" predicate. It refuses
 * (non-zero exit) when HEAD is ahead, diverged, or when an untracked file would
 * be overwritten, which is the desired safety behavior: a refused fast-forward
 * only warns and never blocks the dispatch (same SUP-11285 contract as restore).
 *
 * Safe, however, is not the same as self-clearing. The untracked-file refusal is
 * the one refusal that never resolves on its own: the file stays, the base ref
 * keeps containing it, and the identical abort repeats on every dispatch for as
 * long as anyone leaves it there. So that case — and only that case — is cleared
 * first, by `quarantineBaseRepoUntrackedCollisions`. It is asked before the merge
 * rather than after a refusal: reaching here means HEAD is behind, so an untracked
 * path the base ref also contains is not a risk of a refusal, it is the refusal
 * already decided, and the doomed attempt is worth neither running nor recording.
 * Ahead and diverged still just warn; they mean commits, and commits are
 * somebody's work.
 *
 * No rescue ref / snapshot is needed — a fast-forward is non-destructive (old
 * HEAD remains an ancestor of the new tip). Never uses `git reset --hard`,
 * `checkout -f`, `clean`, or `stash -u`: those could overwrite or remove
 * untracked files wholesale, including the `.paperclip/worktrees` directory.
 */
async function fastForwardBaseRepoToDefaultRef(input: {
  repoRoot: string;
  baseRef: string;
  timestamp: string;
  recorder?: WorkspaceOperationRecorder | null;
}): Promise<{ fastForwarded: boolean; quarantined: string[]; warnings: string[] }> {
  const warnings: string[] = [];
  const merge = (
    quarantined: string[],
    untracked: string[],
    blocked: { unquarantined: string[]; warnings: string[] },
  ) =>
    recordGitOperation(input.recorder, {
      phase: "worktree_prepare",
      args: ["merge", "--ff-only", input.baseRef],
      cwd: input.repoRoot,
      metadata: {
        baseRepoHygiene: true,
        repoRoot: input.repoRoot,
        baseRef: input.baseRef,
        fastForwardOnly: true,
        ...(quarantined.length > 0 ? { quarantinedUntrackedPaths: quarantined } : {}),
        // A quarantine that found collisions and moved none is indistinguishable
        // — in every row this operation writes — from one that found none at
        // all, and the two mean opposite things: the second is a healthy repo,
        // the first is a permanent wedge. It happened: a `paperclip-base-repo-quarantine`
        // directory left root-owned and not group-writable made every `mkdir`
        // under it EACCES, so the collisions were detected, none could be moved,
        // the warnings went only to the caller's return value, and the merge
        // refused on the same five paths on every dispatch for hours with
        // nothing in the record naming the cause. Recorded here so the answer is
        // one query rather than an investigation.
        ...(blocked.unquarantined.length > 0
          ? {
              unquarantinedCollisionCount: blocked.unquarantined.length,
              unquarantinedCollisionPaths: blocked.unquarantined.slice(
                0,
                BASE_REPO_UNTRACKED_SAMPLE_SIZE,
              ),
            }
          : {}),
        ...(blocked.warnings.length > 0 ? { quarantineWarnings: blocked.warnings } : {}),
        // Files an agent errand left in a checkout that is nobody's workspace.
        // None of these block anything today; any of them becomes the next wedge
        // the moment the same path lands on the base ref. Recorded rather than
        // warned so the drift is queryable without adding noise to every
        // dispatch, and without new rows — this operation is written regardless.
        //
        // The count is separate from the sample on purpose. A checkout with
        // thousands of strays is exactly the one worth finding, and it is the one
        // whose path list is least worth storing in full, so the number that
        // answers "how bad is it" must not be `jsonb_array_length` of a slice.
        ...(untracked.length > 0
          ? {
              untrackedBaseRepoPathCount: untracked.length,
              untrackedBaseRepoPaths: untracked.slice(0, BASE_REPO_UNTRACKED_SAMPLE_SIZE),
            }
          : {}),
      },
      successMessage: `Fast-forwarded base repository at ${input.repoRoot} to ${input.baseRef}\n`,
      failureLabel: `git merge --ff-only ${input.baseRef}`,
    });

  // Clear the one blocker that never clears itself, BEFORE the merge rather than
  // after it refuses. We are only here because HEAD is behind the base ref, so an
  // untracked path the base ref also contains is not a risk of a refusal — it is
  // the refusal, already decided. Asking first costs two plumbing commands and
  // means the doomed attempt is never run and never recorded as a failure.
  const quarantine = await quarantineBaseRepoUntrackedCollisions({
    repoRoot: input.repoRoot,
    baseRef: input.baseRef,
    timestamp: input.timestamp,
    recorder: input.recorder ?? null,
  }).catch((error) => ({
    quarantined: [] as string[],
    collisions: [] as string[],
    destination: null,
    untracked: [] as string[],
    warnings: [`could not quarantine untracked base repo paths: ${error instanceof Error ? error.message : String(error)}`],
  }));
  warnings.push(...quarantine.warnings);
  if (quarantine.quarantined.length > 0) {
    warnings.push(
      `Moved ${quarantine.quarantined.length} untracked path(s) that ${input.baseRef} also contains to ${quarantine.destination}: ${quarantine.quarantined.join(", ")}.`,
    );
  }

  // Reuse the listing the quarantine already took rather than shelling out again,
  // minus whatever it just moved.
  const quarantinedPaths = new Set(quarantine.quarantined);
  const remainingUntracked = quarantine.untracked.filter((candidate) => !quarantinedPaths.has(candidate));
  // Collisions the quarantine found but could not move. These, and only these,
  // are the paths the merge below is already certain to refuse on.
  const unquarantined = quarantine.collisions.filter((candidate) => !quarantinedPaths.has(candidate));
  const blocked = { unquarantined, warnings: quarantine.warnings };

  try {
    await merge(quarantine.quarantined, remainingUntracked, blocked);
    return { fastForwarded: true, quarantined: quarantine.quarantined, warnings };
  } catch (error) {
    warnings.push(error instanceof Error ? error.message : String(error));
    return { fastForwarded: false, quarantined: quarantine.quarantined, warnings };
  }
}

function buildExecutionWorkspaceCleanupEnv(input: {
  workspace: {
    cwd: string | null;
    providerRef: string | null;
    branchName: string | null;
    repoUrl: string | null;
    baseRef: string | null;
    projectId: string | null;
    projectWorkspaceId: string | null;
    sourceIssueId: string | null;
  };
  projectWorkspaceCwd?: string | null;
}) {
  const env: NodeJS.ProcessEnv = sanitizeRuntimeServiceBaseEnv(withoutServerEnvironmentMarker(process.env));
  env.PAPERCLIP_WORKSPACE_CWD = input.workspace.cwd ?? "";
  env.PAPERCLIP_WORKSPACE_PATH = input.workspace.cwd ?? "";
  env.PAPERCLIP_WORKSPACE_WORKTREE_PATH =
    input.workspace.providerRef ?? input.workspace.cwd ?? "";
  env.PAPERCLIP_WORKSPACE_BRANCH = input.workspace.branchName ?? "";
  env.PAPERCLIP_WORKSPACE_BASE_CWD = input.projectWorkspaceCwd ?? "";
  env.PAPERCLIP_WORKSPACE_REPO_ROOT = input.projectWorkspaceCwd ?? "";
  env.PAPERCLIP_WORKSPACE_REPO_URL = input.workspace.repoUrl ?? "";
  env.PAPERCLIP_WORKSPACE_REPO_REF = input.workspace.baseRef ?? "";
  env.PAPERCLIP_PROJECT_ID = input.workspace.projectId ?? "";
  env.PAPERCLIP_PROJECT_WORKSPACE_ID = input.workspace.projectWorkspaceId ?? "";
  env.PAPERCLIP_ISSUE_ID = input.workspace.sourceIssueId ?? "";
  return env;
}

async function resolveGitRepoRootForWorkspaceCleanup(
  worktreePath: string,
  projectWorkspaceCwd: string | null,
): Promise<string | null> {
  if (projectWorkspaceCwd) {
    const resolvedProjectWorkspaceCwd = path.resolve(projectWorkspaceCwd);
    const gitDir = await runGit(["rev-parse", "--git-common-dir"], resolvedProjectWorkspaceCwd)
      .catch(ifGitFails(() => null));
    if (gitDir) {
      const resolvedGitDir = path.resolve(resolvedProjectWorkspaceCwd, gitDir);
      return path.dirname(resolvedGitDir);
    }
  }

  const gitDir = await runGit(["rev-parse", "--git-common-dir"], worktreePath).catch(ifGitFails(() => null));
  if (!gitDir) return null;
  const resolvedGitDir = path.resolve(worktreePath, gitDir);
  return path.dirname(resolvedGitDir);
}

/**
 * SUP-24442: decides, only once hygiene has already chosen `restore`, whether
 * the restore must be skipped. Returns the reason to skip, or null to restore.
 */
export type BaseRepoRestoreGuard = () => Promise<string | null>;

const TERMINAL_ISSUE_STATUSES = ["done", "cancelled"];
const LIVE_HEARTBEAT_RUN_STATUSES = ["queued", "running"];

/**
 * SUP-24442: ids of the non-closed project_primary execution workspaces that a
 * live card still uses and whose cwd is this checkout: the repo root, a
 * directory inside it, or the sibling's base cwd. A card is live while its issue
 * (the workspace's source issue, or any issue bound to the workspace) is not
 * terminal, or while that issue has a queued or running heartbeat run.
 */
async function findLiveProjectPrimaryWorkspacesAtCheckout(
  db: Db,
  checkout: { repoRoot: string; baseCwd: string },
): Promise<string[]> {
  const spellings = async (dir: string) => [
    path.resolve(dir),
    await fs.realpath(dir).catch(() => path.resolve(dir)),
  ];
  const roots = [...new Set(await spellings(checkout.repoRoot))];
  const exactPaths = [...new Set([...roots, ...(checkout.baseCwd ? await spellings(checkout.baseCwd) : [])])];
  const workspaces = await db
    .select({ id: executionWorkspaces.id, sourceIssueId: executionWorkspaces.sourceIssueId })
    .from(executionWorkspaces)
    .where(and(
      eq(executionWorkspaces.strategyType, "project_primary"),
      isNull(executionWorkspaces.closedAt),
      notInArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
      or(
        inArray(executionWorkspaces.cwd, exactPaths),
        ...roots.map((root) => sql`starts_with(${executionWorkspaces.cwd}, ${root + path.sep})`),
      ),
    ));
  if (workspaces.length === 0) return [];

  const workspaceIds = workspaces.map((workspace) => workspace.id);
  const sourceIssueIds = workspaces
    .map((workspace) => workspace.sourceIssueId)
    .filter((id): id is string => Boolean(id));
  const linkedIssues = await db
    .select({
      id: issues.id,
      executionWorkspaceId: issues.executionWorkspaceId,
      status: issues.status,
      executionRunId: issues.executionRunId,
      checkoutRunId: issues.checkoutRunId,
    })
    .from(issues)
    .where(or(
      inArray(issues.executionWorkspaceId, workspaceIds),
      sourceIssueIds.length > 0 ? inArray(issues.id, sourceIssueIds) : undefined,
    ));
  const runIds = [...new Set(linkedIssues.flatMap((issue) => [issue.executionRunId, issue.checkoutRunId])
    .filter((id): id is string => Boolean(id)))];
  const liveRunIds = new Set(runIds.length === 0
    ? []
    : (await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(inArray(heartbeatRuns.id, runIds), inArray(heartbeatRuns.status, LIVE_HEARTBEAT_RUN_STATUSES))))
      .map((run) => run.id));

  return workspaces
    .filter((workspace) => linkedIssues.some((issue) =>
      (issue.executionWorkspaceId === workspace.id || issue.id === workspace.sourceIssueId) &&
      (!TERMINAL_ISSUE_STATUSES.includes(issue.status) ||
        [issue.executionRunId, issue.checkoutRunId].some((runId) => runId !== null && liveRunIds.has(runId)))))
    .map((workspace) => workspace.id);
}

/**
 * SUP-24442: the hygiene restore treats the primary checkout as nobody's
 * workspace, but it is the cwd of every project_primary execution workspace.
 * Restoring it under a live card detaches the card's branch (or force-checks
 * out main over its edits). Without a database there is nothing to look up, so
 * no guard applies and hygiene behaves as before.
 */
function liveProjectPrimaryRestoreGuard(
  db: Db | null | undefined,
  checkout: { repoRoot: string; baseCwd: string },
): BaseRepoRestoreGuard | null {
  if (!db) return null;
  return async () => {
    const liveWorkspaceIds = await findLiveProjectPrimaryWorkspacesAtCheckout(db, checkout);
    return liveWorkspaceIds.length > 0
      ? `it is the working directory of ${liveWorkspaceIds.length} live project_primary execution workspace(s)`
      : null;
  };
}

/**
 * Hygiene must not treat the checkout it is about to restore as a disposable
 * base when that path is the bound source. Canonical comparison covers a
 * symlink alias of the same checkout. The hygiene root is the toplevel of the
 * configured base checkout, so a bound linked worktree configured as that base
 * is protected only by this guard.
 */
function sameSourceCheckoutRestoreGuard(input: {
  sourceCwd: string;
  hygieneRoot: string;
}): BaseRepoRestoreGuard {
  return async () => {
    const root = await resolvePathForWorktreeComparison(input.hygieneRoot);
    const source = await resolvePathForWorktreeComparison(input.sourceCwd);
    // A workspace can run from a subdirectory of its checkout. The checkout
    // root is what hygiene would force-checkout, so compare that too.
    const sourceTopLevel = await runGit(["rev-parse", "--show-toplevel"], input.sourceCwd)
      .then((value) => resolvePathForWorktreeComparison(value))
      .catch(() => null);
    if (source === root || sourceTopLevel === root) {
      return "it is the bound source checkout, not a disposable base repository";
    }
    return null;
  };
}

function composeBaseRepoRestoreGuards(
  guards: Array<BaseRepoRestoreGuard | null | undefined>,
): BaseRepoRestoreGuard {
  return async () => {
    for (const guard of guards) {
      if (!guard) continue;
      const reason = await guard();
      if (reason) return reason;
    }
    return null;
  };
}


export async function prepareBaseRepoForWorkspace(input: {
  repoRoot: string;
  configuredBaseRef: string | null;
  resolveGitAuth?: GitRemoteAuthProvider | null;
  recorder?: WorkspaceOperationRecorder | null;
  /**
   * SUP-24442: consulted only when hygiene decides `restore`. A non-null
   * reason (or a guard failure) skips the restore and leaves the checkout
   * untouched with a warning; every other hygiene action is unaffected.
   */
  restoreGuard?: BaseRepoRestoreGuard | null;
}): Promise<{
  baseRef: string;
  baseRefSha: string | null;
  warnings: string[];
  // SUP-14458 surfaces the ref/sha the worktree should actually be cut from,
  // which is the verified remote tip when the local base has diverged.
  worktreeBaseRef: string;
  worktreeBaseSha: string | null;
  localBaseUnsafe: boolean;
  // SUP-15615: set when a non-resettable diverged base repo has persisted past
  // the configured age threshold — the first-class, escalated signal (distinct
  // from the routine advisory in `warnings`). Null otherwise.
  divergenceAlert: BaseRepoDivergenceAlert | null;
}> {
  const resolution = await resolveAuthoritativeBaseRef(
    input.repoRoot,
    input.configuredBaseRef,
    input.resolveGitAuth,
  );
  // Upstream made the resolver return a discriminated union so an unresolvable
  // ref becomes a pre-dispatch configuration failure instead of a git
  // `fatal: invalid reference` mid-provision. Raise it here, before the fork's
  // base-repo hygiene does any work.
  if (!resolution.resolved) {
    const error = new UnresolvedWorkspaceBaseRefError({
      requestedRef: resolution.requestedRef,
      recoveryIdentityRef: resolution.recoveryIdentityRef,
      attemptedRefs: resolution.attemptedRefs,
      fetchError: resolution.fetchError,
      defaultBranch: await readAdvertisedDefaultBranch(input.repoRoot, input.resolveGitAuth),
    });
    unresolvedBaseRefDiagnostics.set(error, readWorkspaceBaseRefDiagnostic(resolution.diagnostic)!);
    throw error;
  }
  const baseRef = resolution.baseRef;
  const baseRefResolutionWarnings = resolution.warnings;
  const baseRefAlreadyRefreshed = resolution.refreshed;
  const baseRefreshWarnings = [
    ...baseRefResolutionWarnings,
    ...(baseRefAlreadyRefreshed ? [] : await refreshRemoteTrackingBaseRef(input.repoRoot, baseRef, input.resolveGitAuth)),
  ];
  const currentBaseRefSha = await resolveBaseRefSha(input.repoRoot, baseRef);
  let worktreeBaseRef = baseRef;
  let worktreeBaseSha = currentBaseRefSha;
  let localBaseUnsafe = false;

  // SUP-11285: tidy the base repo before cutting from it. Strictly best-effort —
  // the dispatch proceeds whatever happens here, because the issue being run did
  // not cause the mess and must not be held hostage to it.
  const baseRepoHygieneWarnings: string[] = [];
  let divergenceAlert: BaseRepoDivergenceAlert | null = null;
  try {
    const hygiene = await inspectBaseRepoHygiene(input.repoRoot);
    if (hygiene) {
      const headSha = await runGit(["rev-parse", "HEAD"], input.repoRoot).catch(() => null);
      const headBehindBaseRef = Boolean(headSha && currentBaseRefSha && headSha !== currentBaseRefSha)
        ? await runGit(["merge-base", "--is-ancestor", headSha!, currentBaseRefSha!], input.repoRoot)
            .then(() => true).catch(() => false)
        : false;
      // SUP-13857: resolve shallowness ONCE, before any counting. When ancestry is
      // severed the counts below are not merely approximate, they are whole-history
      // totals, so the guard has to sit in front of them rather than sanity-check
      // them afterwards.
      const shallowState = await resolveBaseRepoShallowState(input.repoRoot, baseRef);
      baseRepoHygieneWarnings.push(...shallowState.warnings);
      let aheadCount: number | undefined;
      let behindCount: number | undefined;
      let aheadCommitSubjects: string[] | undefined;
      if (
        shallowState.divergenceComputable &&
        !headBehindBaseRef && headSha && currentBaseRefSha && headSha !== currentBaseRefSha
      ) {
        const revList = await runGit(["rev-list", "--left-right", "--count", baseRef + "...HEAD"], input.repoRoot)
          .then((value) => {
            const tokens = value.trim().split(/\s+/);
            if (tokens.length >= 2) {
              return { behind: parseInt(tokens[0], 10), ahead: parseInt(tokens[1], 10) };
            }
            return null;
          })
          .catch(() => null);
        if (revList) {
          behindCount = revList.behind;
          aheadCount = revList.ahead;
          if (aheadCount > 0) {
            aheadCommitSubjects = await runGit(["log", "--format=%s", baseRef + "..HEAD"], input.repoRoot)
              .then((value) => value.trim().split("\n").filter((line) => line.length > 0))
              .catch(() => []);
          }
        }
      }
      const decision = resolveBaseRepoHygieneDecision({
        currentBranch: hygiene.currentBranch,
        defaultRef: baseRef,
        dirtyTrackedPathCount: hygiene.dirtyTrackedPathCount,
        unmergedPathCount: hygiene.unmergedPathCount,
        headSha,
        baseRefSha: currentBaseRefSha,
        headBehindBaseRef,
        aheadCount,
        behindCount,
        aheadCommitSubjects,
        divergenceComputable: shallowState.divergenceComputable,
        graftCommits: shallowState.graftCommits,
      });
      const restoreSkipReason = decision.action === "restore" && input.restoreGuard
        ? await input.restoreGuard().catch((err: unknown) =>
            `the live project_primary workspace lookup failed (${err instanceof Error ? err.message : String(err)}), so the checkout is treated as live`)
        : null;
      if (decision.action === "restore" && restoreSkipReason) {
        const message =
          `Base repository at ${input.repoRoot} was not restored to ${baseRef} (${decision.reasons.join("; ")}): ` +
          `${restoreSkipReason}. Hygiene restore skipped; the checkout was left untouched.`;
        baseRepoHygieneWarnings.push(message);
        logger.warn(message);
      } else if (decision.action === "restore") {
        const result = await restoreBaseRepoToDefaultRef({
          repoRoot: input.repoRoot,
          baseRef,
          decision,
          timestamp: new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"),
          recorder: input.recorder ?? null,
        });
        baseRepoHygieneWarnings.push(
          `Base repository at ${input.repoRoot} was restored to ${baseRef}: ${decision.reasons.join("; ")}.` +
            (result.rescueRefs.length > 0
              ? ` Anything found there is preserved on ${result.rescueRefs.join(", ")}.`
              : ""),
          ...result.warnings,
        );
        // SUP-15615: a restore puts the base back on its default ref, so it is no
        // longer in the stuck-diverged state — drop any tracked divergence.
        await clearDivergenceRecord(input.repoRoot);
      } else if (decision.action === "fastForward") {
        const result = await fastForwardBaseRepoToDefaultRef({
          repoRoot: input.repoRoot,
          baseRef,
          timestamp: new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"),
          recorder: input.recorder ?? null,
        });
        baseRepoHygieneWarnings.push(
          result.fastForwarded
            ? `Base repository at ${input.repoRoot} was fast-forwarded to ${baseRef}.` +
                (result.quarantined.length > 0
                  ? ` ${result.quarantined.length} untracked path(s) it also contains were moved aside: ${result.quarantined.join(", ")}.`
                  : "")
            : `Could not fast-forward base repository at ${input.repoRoot} to ${baseRef}: ${result.warnings.join("; ")}`,
        );
        // SUP-15615: a successful fast-forward puts the base on its default ref —
        // no longer stuck-diverged, so drop any tracked divergence.
        if (result.fastForwarded) await clearDivergenceRecord(input.repoRoot);
      } else if (decision.action === "diverged") {
        // SUP-13858 / SUP-15572: `diverged` never resets, by design — which is right
        // when the ahead commits are real work, and a permanent freeze when they are
        // not. In the motivating incident 20 of 22 ahead commits were duplicates or
        // belonged to a cancelled issue and ZERO were unshipped, yet the base repo
        // stayed stuck for 16 days. So: prove the ahead work's content is already at
        // the base ref (by blob, not patch-id, with no commit-count window), pin the
        // tip, and only then reset. Anything short of proof falls through to the
        // unchanged warning below.
        // SUP-15722: the duplication proof, the tip capture, and the destructive
        // reset all run under one SUP-15721 cross-process lease, with the tip
        // re-captured INSIDE the critical section — nothing is captured or moved
        // outside it. The `headSha`/`currentBaseRefSha` read above only gate the
        // attempt; the lease-protected capture below is authoritative. Identity
        // failure, a lease timeout, a CAS mismatch, or any git failure fails
        // closed to the unchanged "warn, preserve, never reset" path below.
        const resetOutcome = await withBaseRepoResetLease(input.repoRoot, async (lease) => {
          // SUP-15722 R1 (finding: base-repo-auto-capture-outside-lease): the
          // pre-lease `decision.action === "diverged"` gate is not a destructive
          // precondition — state can change between that read and the reset. Re-verify
          // the tree is clean UNDER the lease: a dirty or unmerged tree is refused here
          // because `reset --hard` would discard uncommitted work the tip pin does not
          // preserve. This is the required inspection inside the critical section.
          const hygieneNow = await inspectBaseRepoHygiene(input.repoRoot);
          if (hygieneNow && (hygieneNow.dirtyTrackedPathCount > 0 || hygieneNow.unmergedPathCount > 0)) {
            return null;
          }
          const upstreamCheck = await resolveBaseRepoAheadCommitsAllUpstream({
            repoRoot: input.repoRoot,
            baseRef,
            mergeBase: shallowState.mergeBase,
          });
          if (!upstreamCheck.allUpstream) return null;
          const tipNow = await runGit(["rev-parse", "HEAD"], input.repoRoot).catch(() => null);
          const baseRefShaNow = await resolveBaseRefSha(input.repoRoot, baseRef);
          if (!tipNow || !baseRefShaNow) return null;
          const { rescueRef, warning } = await performBaseRepoRescueReset({
            repoRoot: input.repoRoot,
            baseRef,
            baseRefSha: baseRefShaNow,
            priorTip: tipNow,
            aheadCount: upstreamCheck.aheadCount,
            operatorDirected: false,
            recorder: input.recorder ?? null,
            lease,
          });
          return { rescueRef, warnings: [warning] };
        }).catch((error) => {
          logger.warn(
            `base-repo auto rescue reset failed closed at ${input.repoRoot}: ${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        });

        if (resetOutcome) {
          baseRepoHygieneWarnings.push(...resetOutcome.warnings);
          for (const warning of resetOutcome.warnings) logger.warn(warning);
          // SUP-15615: the auto-reset self-healed this repo, so it is no longer in
          // the stuck-diverged state — drop any tracked divergence (no signal).
          await clearDivergenceRecord(input.repoRoot);
        } else {
          // Unchanged, verbatim: at least one ahead commit is unique, or duplication
          // could not be proven. Warn, preserve, never reset.
          const subjects = decision.aheadCommitSubjects.length > 0
            ? decision.aheadCommitSubjects.join(", ")
            : "(no subjects)";
          let message =
            `Base repository at ${input.repoRoot} has diverged from ${baseRef}: ` +
            `${decision.aheadCount} ahead, ${decision.behindCount} behind. ` +
            `Ahead commits: ${subjects}. Local commits preserved — no reset performed.`;
          // SUP-14458: the worktree must not be based on the local ref that carries
          // unpushed commits. Resolve the verified remote tip and rebase the worktree
          // base onto it. When the remote tip cannot be resolved the caller must refuse.
          localBaseUnsafe = true;
          const remoteTip = await resolveRemoteTrackingBaseTip(input.repoRoot, baseRef, input.resolveGitAuth);
          if (remoteTip) {
            worktreeBaseRef = remoteTip.ref;
            worktreeBaseSha = remoteTip.sha;
            message += ` New worktrees are based on ${remoteTip.sha.slice(0, 12)} (${remoteTip.ref}), the verified remote tip, not the local branch.`;
          } else {
            worktreeBaseSha = null;
            message += ` No verified remote tip could be resolved for ${baseRef}; the worktree checkout will be refused.`;
          }
          baseRepoHygieneWarnings.push(message);
          logger.warn(message);
          // SUP-15615: this is the non-resettable diverged state. Track when it
          // began (per base repo) and, if it has persisted past the configured
          // age threshold, escalate to a first-class signal — a distinct alert
          // line plus a durable board attention row — not just the advisory.
          // SUP-15647: key the divergence episode on a stable repository identity
          // (the checkout's canonical fetch-remote URL), not the mutable checkout
          // path, so a different repository materialized at the same path starts
          // a fresh episode instead of inheriting the previous one's age.
          const repoIdentity = await resolveCanonicalBaseRepoIdentity(input.repoRoot);
          const observation = await observeDivergedRefusal(input.repoRoot, {
            baseRef,
            repoIdentity,
            aheadCount: decision.aheadCount,
            behindCount: decision.behindCount,
            aheadCommitSubjects: decision.aheadCommitSubjects,
            nowMs: Date.now(),
            thresholdMs: resolveDivergenceAlertThresholdMs(),
          });
          if (observation.shouldEmitFirstClassSignal) {
            const alert: BaseRepoDivergenceAlert = {
              repoIdentity,
              baseRef,
              aheadCount: decision.aheadCount,
              behindCount: decision.behindCount,
              aheadCommitSubjects: decision.aheadCommitSubjects,
              firstObservedAtMs: observation.record.firstObservedAtMs,
              lastObservedAtMs: observation.record.lastObservedAtMs,
              divergenceAgeMs: observation.ageMs,
              thresholdMs: observation.thresholdMs,
            };
            const alertText = buildDivergenceAlertText(alert);
            baseRepoHygieneWarnings.push(alertText);
            logger.warn(alertText);
            divergenceAlert = alert;
          }
        }
      } else if (decision.action === "indeterminate") {
        // No integers in this message, by contract: the whole point is that there is
        // no ahead/behind number anyone is entitled to state.
        const grafts = decision.graftCommits.length > 0
          ? decision.graftCommits.map((sha) => sha.slice(0, 12)).join(", ")
          : `none recorded — HEAD and ${baseRef} share no merge base`;
        let message =
          `Base repository at ${input.repoRoot} has an indeterminate (shallow) relationship to ${baseRef}: ` +
          `ancestry between HEAD and ${baseRef} cannot be computed, so no ahead/behind counts are reported ` +
          `and no reset was performed. Graft commits: ${grafts}.`;
        // SUP-14458: same guard as diverged — the worktree must not be based on a
        // local ref whose ancestry relative to the remote is unknown.
        localBaseUnsafe = true;
        const remoteTip = await resolveRemoteTrackingBaseTip(input.repoRoot, baseRef, input.resolveGitAuth);
        if (remoteTip) {
          worktreeBaseRef = remoteTip.ref;
          worktreeBaseSha = remoteTip.sha;
          message += ` New worktrees are based on ${remoteTip.sha.slice(0, 12)} (${remoteTip.ref}), the verified remote tip, not the local branch.`;
        } else {
          worktreeBaseSha = null;
          message += ` No verified remote tip could be resolved for ${baseRef}; the worktree checkout will be refused.`;
        }
        baseRepoHygieneWarnings.push(message);
        logger.warn(message);
      } else if (decision.action === "ok") {
        // SUP-15615: `ok` means the base is on its default ref and not stuck-
        // diverged (in sync, or merely ahead-only/unmerged). Drop any tracked
        // divergence so an in-sync or self-healed base leaves no signal.
        await clearDivergenceRecord(input.repoRoot);
        if (shallowState.divergenceComputable && headSha && currentBaseRefSha && headSha !== currentBaseRefSha) {
          const revList = await runGit(
            ["rev-list", "--left-right", "--count", `HEAD...${baseRef}`],
            input.repoRoot,
          ).catch(() => null);
          if (revList) {
            const [aheadStr, behindStr] = revList.split("\t");
            const ahead = Number(aheadStr);
            const behind = Number(behindStr);
            const subjects = await runGit(
              ["log", "--format=%s", `${baseRef}..HEAD`],
              input.repoRoot,
            ).catch(() => "");
            const subjectList = subjects ? subjects.split("\n") : [];
            baseRepoHygieneWarnings.push(
              `Base repository at ${input.repoRoot} is ahead of ${baseRef}: ${ahead} commit(s) ahead, ${behind} commit(s) behind. Ahead commits: ${subjectList.join(", ")}`,
            );
          }
        }
      }
    }
  } catch (err) {
    baseRepoHygieneWarnings.push(
      `Base repository hygiene check failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return {
    baseRef,
    baseRefSha: currentBaseRefSha,
    warnings: [...baseRepoHygieneWarnings, ...baseRefreshWarnings],
    worktreeBaseRef,
    worktreeBaseSha,
    localBaseUnsafe,
    divergenceAlert,
  };
}

async function emitBaseRepoDivergenceSignal(input: {
  db: Db | null | undefined;
  companyId: string;
  agentId: string | null;
  runId: string | null;
  projectId: string | null;
  alert: BaseRepoDivergenceAlert;
}) {
  if (!input.db) return;
  // SUP-15615: the first-class signal — a durable, board-published attention row
  // that is deliberately distinct from the routine per-realization advisory that
  // also lands in the workspace-ready comment. Best-effort: logActivity swallows
  // its own errors, so a signal failure never blocks the dispatch that produced
  // it (the alert line is already in the comment by the time we get here).
  await logActivity(input.db, {
    companyId: input.companyId,
    actorType: "system",
    actorId: "workspace_runtime",
    agentId: input.agentId,
    runId: input.runId,
    action: "base_repo.divergence_threshold_exceeded",
    entityType: "project_base_repo",
    entityId: input.projectId ?? input.alert.repoIdentity,
    details: {
      signalKind: "base_repo_divergence_threshold_exceeded",
      baseRepoPath: input.alert.repoIdentity,
      baseRef: input.alert.baseRef,
      aheadCount: input.alert.aheadCount,
      behindCount: input.alert.behindCount,
      aheadCommitSubjects: input.alert.aheadCommitSubjects,
      firstObservedAtMs: input.alert.firstObservedAtMs,
      lastObservedAtMs: input.alert.lastObservedAtMs,
      divergenceAgeMs: input.alert.divergenceAgeMs,
      thresholdMs: input.alert.thresholdMs,
      actor: { type: "system", id: "workspace_runtime", source: "workspace_runtime" },
    },
  });
}

export async function realizeExecutionWorkspace(input: {
  db?: Db | null;
  base: ExecutionWorkspaceInput;
  config: Record<string, unknown>;
  issue: ExecutionWorkspaceIssueRef | null;
  agent: ExecutionWorkspaceAgentRef;
  /**
   * SUP-11520: the execution workspace row this issue is already bound to, when one exists.
   *
   * Realization is a fresh *realization*, not necessarily a fresh *row*: an issue whose workspace
   * config went stale is re-realized while its existing row still points at the same worktree
   * path. The branch-contention check has to know which row belongs to the asker, or it matches
   * that row on path and reports the asking run as its own competing claimant — a refusal whose
   * precondition is created by the act of asking, so it can never clear.
   *
   * Identification only. Realization does not own this row (the dispatch persists workspace
   * records after realization returns), so this must not be passed as `executionWorkspaceId`,
   * which is what grants mid-repair write access to the record.
   */
  existingExecutionWorkspaceId?: string | null;
  recordedBranchOwnership?: {
    branchName: string;
    createdByRuntime: boolean;
  } | null;
  heartbeatRunId?: string | null;
  enableWorkspaceBranchReconcileForward?: boolean;
  enableWorkspaceDirtyQuarantineRepair?: boolean;
  recorder?: WorkspaceOperationRecorder | null;
  resolveGitAuth?: GitRemoteAuthProvider | null;
  skipHostProvision?: boolean;
  beforeSourceCopy?: (sourceCwd: string, targetCwd: string) => Promise<void>;
  afterSourceCopy?: (sourceCwd: string, targetCwd: string) => Promise<void>;
}): Promise<RealizedExecutionWorkspace> {
  const rawStrategy = parseObject(input.config.workspaceStrategy);
  const strategyType = asString(rawStrategy.type, "project_primary");
  const requestedExistingBranch = asString(rawStrategy.existingBranch, "").trim();
  if (strategyType !== "git_worktree") {
    if (requestedExistingBranch) {
      throw new WorkspaceRuntimeValidationFailure(
        `Workspace strategy pins existing branch "${requestedExistingBranch}" but has type "${strategyType}"; an exact-branch workspace requires strategy type "git_worktree". Set workspaceStrategy.type to "git_worktree" or remove existingBranch.`,
        {
          workspaceValidation: {
            reason: "existing_branch_requires_git_worktree",
            requestedExistingBranch,
            strategyType,
          },
        },
      );
    }
    return {
      ...input.base,
      strategy: "project_primary",
      cwd: input.base.baseCwd,
      branchName: null,
      worktreePath: null,
      warnings: [],
      created: false,
      branchCreatedByRuntime: false,
      baseRefSha: null,
    };
  }

  await prepareTaskRepository({ companyId: input.agent.companyId, cwd: input.base.baseCwd, repoUrl: input.base.repoUrl, resolveGitAuth: input.resolveGitAuth });
  const repoRoot = await resolveGitOwnerRepoRoot(input.base.baseCwd);
  // SUP-24409: the refs a card's delivery branch may never equal: the remote's default branch, the
  // project workspace's repo ref and the strategy's configured base ref.
  const protectedBaseRefs = [
    await detectRemoteDefaultBranch(repoRoot),
    input.base.repoRef,
    typeof rawStrategy.baseRef === "string" ? rawStrategy.baseRef : null,
  ];
  assertGitRefNames(requestedExistingBranch, asString(rawStrategy.baseRef, "").trim(), input.base.repoRef);
  let branchName: string;
  if (requestedExistingBranch) {
    // Exact-branch mode: attach the requested pre-existing branch verbatim.
    // The branch must already exist; realization never creates, renames, or
    // resets it, and any mismatch below fails closed instead of falling back
    // to a derived branch or the shared checkout.
    // SUP-24409: the attached branch becomes the card's own delivery branch; an integration or
    // release branch, or one of the repo's default/base refs, is never a card's delivery branch.
    if (isProtectedDeliveryBranch({ branch: requestedExistingBranch, defaultRefs: protectedBaseRefs })) {
      throw new WorkspaceRuntimeValidationFailure(
        `Workspace strategy pins existing branch "${requestedExistingBranch}", which is a protected branch `
        + "(main, master, a release, hotfix or fold branch, or a default branch of the repository). A card cannot deliver on it; "
        + "pin the card's own branch instead.",
        {
          workspaceValidation: {
            reason: "existing_branch_is_protected",
            requestedExistingBranch,
            remoteDefaultBranch: protectedBaseRefs[0],
          },
        },
      );
    }
    const existingBranchSha = await runGit(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${requestedExistingBranch}`],
      repoRoot,
    ).catch(ifGitFails(() => null));
    if (!existingBranchSha) {
      throw new WorkspaceRuntimeValidationFailure(
        `Workspace strategy pins existing branch "${requestedExistingBranch}", but no local branch with that name exists in "${repoRoot}". Create or fetch the branch first, or remove workspaceStrategy.existingBranch; exact-branch realization never creates a branch.`,
        {
          workspaceValidation: {
            reason: "existing_branch_not_found",
            requestedExistingBranch,
            repoRoot,
          },
        },
      );
    }
    branchName = requestedExistingBranch;
  } else {
    const branchTemplate = asString(rawStrategy.branchTemplate, "{{issue.identifier}}-{{slug}}");
    const renderedBranch = renderWorkspaceTemplate(branchTemplate, {
      issue: input.issue,
      agent: input.agent,
      projectId: input.base.projectId,
      repoRef: input.base.repoRef,
    });
    branchName = sanitizeBranchName(renderedBranch);
    // SUP-24409: the same protected set as exact-branch mode, not only the default.
    if (isProtectedDeliveryBranch({ branch: branchName, defaultRefs: protectedBaseRefs })) {
      throw new WorkspaceRuntimeValidationFailure(
        `Execution workspace branch name "${branchName}" matches the repo's default branch or another protected branch `
        + "(main, master, a release, hotfix or fold branch). Creating a worktree on it would strand the "
        + "primary clone and make an integration branch a card's delivery branch. "
        + 'Use a branch template that produces a unique name (e.g., "{{issue.identifier}}-{{slug}}").',
        {
          workspaceValidation: {
            reason: "branch_template_matches_default_branch",
            branchName,
            repoRoot,
          },
        },
      );
    }
  }
  const configuredParentDir = asString(rawStrategy.worktreeParentDir, "");
  const worktreeParentDir = await permittedHostFolder(
    configuredParentDir ? resolveConfiguredPath(configuredParentDir, repoRoot) : null,
    { companyId: input.agent.companyId, agentId: input.agent.id },
  ) ?? path.join(repoRoot, ".paperclip", "worktrees");
  const worktreePath = path.join(worktreeParentDir, branchName);
  if (path.relative(worktreeParentDir, worktreePath).startsWith("..")) {
    throw new WorkspaceRuntimeValidationFailure(
      `Workspace branch "${branchName}" resolves to a worktree path outside the managed worktree parent directory "${worktreeParentDir}".`,
      {
        workspaceValidation: {
          reason: "worktree_path_escapes_parent_dir",
          branchName,
          worktreeParentDir,
        },
      },
    );
  }
  await input.beforeSourceCopy?.(repoRoot, worktreePath);
  let pendingForwardBranchReconcile: PendingForwardBranchReconcile | null = null;
  const configuredBaseRef = typeof rawStrategy.baseRef === "string" && rawStrategy.baseRef.length > 0
    ? rawStrategy.baseRef
    : input.base.repoRef ?? null;
  const baseRepoHygiene = await prepareBaseRepoForWorkspace({
    repoRoot,
    configuredBaseRef,
    resolveGitAuth: input.resolveGitAuth ?? null,
    recorder: input.recorder ?? null,
    restoreGuard: liveProjectPrimaryRestoreGuard(input.db, { repoRoot, baseCwd: input.base.baseCwd }),
  });
  if (baseRepoHygiene.divergenceAlert) {
    await emitBaseRepoDivergenceSignal({
      db: input.db,
      companyId: input.agent.companyId,
      agentId: input.agent.id,
      runId: input.heartbeatRunId ?? null,
      projectId: input.base.projectId,
      alert: baseRepoHygiene.divergenceAlert,
    });
  }
  const baseRef = baseRepoHygiene.baseRef;
  const currentBaseRefSha = baseRepoHygiene.baseRefSha;
  // The fork's base-repo hygiene already raises UnresolvedWorkspaceBaseRefError
  // for an unresolvable ref, so by here the ref is resolved and its warnings are
  // whatever the hygiene pass collected.
  const baseRefreshWarnings = baseRepoHygiene.warnings;
  const worktreeBaseRef = baseRepoHygiene.worktreeBaseRef;
  const worktreeBaseSha = baseRepoHygiene.worktreeBaseSha;
  const localBaseUnsafe = baseRepoHygiene.localBaseUnsafe;

  await fs.mkdir(worktreeParentDir, { recursive: true });
  // Repair the whole chain, not just the leaf. The recursive mkdir above can
  // create BOTH `.paperclip` and `worktrees`, and the repo root above them was
  // never repaired at all — it was group-traversable only by accident of the
  // creating process's umask. A repo root left at 0o2700 makes every path
  // beneath it EACCES for the agent uid, which surfaces as a run on issue A
  // dying while it stats issue B's worktree.
  await ensureSharedGroupTraversalPath(worktreeParentDir, repoRoot);

  async function reuseExistingWorktree(reusablePath: string, effectiveBranchName = branchName, extraWarnings: string[] = []) {
    if (reusablePath !== worktreePath) await input.beforeSourceCopy?.(repoRoot, reusablePath);
    // An exact-branch attach must never move the requested branch, so skip
    // the unstarted-worktree fast-forward that template-derived reuse gets.
    const refresh = currentBaseRefSha && !requestedExistingBranch
      ? await refreshUnstartedWorktreeToBase({
          repoRoot,
          worktreePath: reusablePath,
          branchName: effectiveBranchName,
          baseRef,
          currentBaseRefSha,
          recorder: input.recorder ?? null,
        })
      : { refreshed: false, baseRefSha: null };
    const baseDrift = await inspectExecutionWorkspaceBaseDrift({
      repoRoot,
      worktreePath: reusablePath,
      branchName,
      baseRef,
      recordedBaseRefSha: null,
      skipRefresh: true,
    });
    if (input.recorder) {
      await input.recorder.recordOperation({
        phase: "worktree_prepare",
        cwd: repoRoot,
        metadata: {
          repoRoot,
          worktreePath: reusablePath,
          branchName: effectiveBranchName,
          baseRef,
          currentBaseRefSha: baseDrift.currentBaseRefSha,
          branchBaseRefSha: baseDrift.branchBaseRefSha,
          created: false,
          reused: true,
        },
        run: async () => ({
          status: "succeeded",
          exitCode: 0,
          system: `Reused existing git worktree at ${reusablePath}\n`,
        }),
      });
    }
    await input.afterSourceCopy?.(repoRoot, reusablePath);
    await provisionExecutionWorktree({
      skipHostProvision: input.skipHostProvision,
      strategy: rawStrategy,
      base: input.base,
      repoRoot,
      worktreePath: reusablePath,
      branchName: effectiveBranchName,
      issue: input.issue,
      agent: input.agent,
      created: false,
      recorder: input.recorder ?? null,
    });
    return {
      ...input.base,
      repoRef: baseRef,
      strategy: "git_worktree" as const,
      cwd: reusablePath,
      branchName: effectiveBranchName,
      worktreePath: reusablePath,
      warnings: [...extraWarnings, ...baseRepoHygiene.warnings, ...baseDrift.warnings],
      created: false,
      // A fresh realization may still land on the worktree recorded by a
      // previous heartbeat. Preserve that branch's ownership only when the
      // recorded branch matches the checkout being reused. Exact-branch mode
      // remains operator-owned by contract; every mismatch likewise fails
      // safe and leaves the branch behind during terminal cleanup.
      branchCreatedByRuntime:
        !requestedExistingBranch
        && input.recordedBranchOwnership?.branchName === effectiveBranchName
        && input.recordedBranchOwnership.createdByRuntime === true,
      baseRefSha: refresh.baseRefSha ?? baseDrift.branchBaseRefSha ?? baseDrift.currentBaseRefSha,
      pendingForwardBranchReconcile,
    };
  }

  async function validateReusableWorktree(reusablePath: string) {
    // SUP-10665 originally reset a clean reused worktree to its recorded branch here, before
    // validation. That erased the very state validation exists to inspect: a diverged HEAD was
    // checked out away before anything could detect it, so the run proceeded and another run's
    // commits were left behind with no failure, no audit, and no contention check — the checkout
    // even swallowed its own errors. It also preempted forward reconciliation, resetting a branch
    // that was ahead of the record instead of adopting it.
    //
    // Normalisation belongs to ensureGitWorktreeBranchCoherent, which is reached through
    // validateLinkedGitWorktree below and already encodes the safe-repair paths, the contention
    // check, and the audit trail.
    const validation = await validateLinkedGitWorktree({
      repoRoot,
      worktreePath: reusablePath,
      expectedBranchName: branchName,
    }).catch(ifGitFails(() => null));
    if (validation && !validation.valid && validation.reasonCode === "branch_mismatch") {
      if (requestedExistingBranch) {
        // Exact-branch mode never reconciles a mismatched checkout onto
        // another branch; the caller fails closed with the mismatch reason.
        return { validation, branchName, warnings: [] };
      }
      const coherence = await ensureGitWorktreeBranchCoherent({
        db: input.db ?? null,
        repoRoot,
        worktreePath: reusablePath,
        expectedBranchName: branchName,
        actualBranchName: validation.actualBranchName ?? null,
        sourceIssue: input.issue,
        executionWorkspaceId: null,
        contentionExcludeExecutionWorkspaceId: input.existingExecutionWorkspaceId ?? null,
        heartbeatRunId: input.heartbeatRunId ?? null,
        enableWorkspaceBranchReconcileForward: input.enableWorkspaceBranchReconcileForward === true,
        enableWorkspaceDirtyQuarantineRepair: input.enableWorkspaceDirtyQuarantineRepair === true,
        reconcileOperationPhase: "worktree_prepare",
        recorder: input.recorder ?? null,
      });
      const effectiveBranchName = coherence.branchName ?? branchName;
      if (coherence.reconciledForward) {
        branchName = effectiveBranchName;
        pendingForwardBranchReconcile = coherence.pendingForwardBranchReconcile ?? null;
      }
      const nextValidation = await validateLinkedGitWorktree({
        repoRoot,
        worktreePath: reusablePath,
        expectedBranchName: effectiveBranchName,
      }).catch(ifGitFails(() => null));
      return {
        validation: nextValidation,
        branchName: effectiveBranchName,
        warnings: coherence.warnings,
      };
    }
    return { validation, branchName, warnings: [] };
  }

  const existingWorktree = await directoryExists(worktreePath);
  if (existingWorktree) {
    const reusable = await validateReusableWorktree(worktreePath);
    if (reusable.validation?.valid) {
      return await reuseExistingWorktree(worktreePath, reusable.branchName, reusable.warnings);
    }
    const validation = reusable.validation;
    const reason = validation && !validation.valid ? ` (${validation.reason})` : "";
    if (requestedExistingBranch) {
      throw new WorkspaceRuntimeValidationFailure(
        `Workspace strategy pins existing branch "${requestedExistingBranch}", but the worktree path "${worktreePath}" already exists and is not a reusable checkout of that branch${reason}. Repair or remove that worktree, then retry; exact-branch realization never reconciles it onto another branch.`,
        {
          workspaceValidation: {
            reason: "existing_branch_worktree_not_reusable",
            reasonCode: validation && !validation.valid ? validation.reasonCode : null,
            requestedExistingBranch,
            worktreePath,
          },
        },
      );
    }
    throw new Error(`Configured worktree path "${worktreePath}" already exists and is not a reusable git worktree${reason}.`);
  }

  let registeredBranchWorktree = await findRegisteredGitWorktreeByBranch(repoRoot, branchName);
  if (registeredBranchWorktree && !(await directoryExists(registeredBranchWorktree))) {
    // The directory is gone, but Git still has this path registered, so a
    // same-branch checkout fails. Remove only that registration.
    await pruneStaleMissingWorktreeRegistration({
      repoRoot,
      worktreePath: registeredBranchWorktree,
    });
    registeredBranchWorktree = null;
  }
  if (registeredBranchWorktree) {
    const reusable = await validateReusableWorktree(registeredBranchWorktree);
    if (reusable.validation?.valid) {
      return await reuseExistingWorktree(registeredBranchWorktree, reusable.branchName, reusable.warnings);
    }
    const validation = reusable.validation;
    const reason = validation && !validation.valid ? ` (${validation.reason})` : "";
    if (requestedExistingBranch) {
      throw new WorkspaceRuntimeValidationFailure(
        `Workspace strategy pins existing branch "${requestedExistingBranch}", which is already checked out at "${registeredBranchWorktree}", but that worktree is not reusable${reason}. Repair or remove that worktree, then retry.`,
        {
          workspaceValidation: {
            reason: "existing_branch_worktree_not_reusable",
            reasonCode: validation && !validation.valid ? validation.reasonCode : null,
            requestedExistingBranch,
            worktreePath: registeredBranchWorktree,
          },
        },
      );
    }
    throw new Error(`Registered worktree for branch "${branchName}" at "${registeredBranchWorktree}" is not reusable${reason}.`);
  }

  // SUP-20840: only a brand-new worktree is refused; the reuse paths above add
  // no meaningful data and must keep working so in-flight issues can finish.
  const diskRefusal = await checkWorkspaceDiskHeadroom({ path: worktreeParentDir });
  if (diskRefusal) {
    throw new WorkspaceGitScanError(WORKSPACE_GIT_SCAN_ERROR_CODES.diskHeadroom, diskRefusal.message, diskRefusal.details);
  }

  if (requestedExistingBranch) {
    try {
      await recordGitOperation(input.recorder, {
        phase: "worktree_prepare",
        args: ["worktree", "add", worktreePath, branchName],
        cwd: repoRoot,
        metadata: {
          repoRoot,
          worktreePath,
          branchName,
          baseRef,
          baseRefSha: currentBaseRefSha,
          created: false,
          attachedExistingBranch: true,
        },
        successMessage: `Attached existing branch ${branchName} at ${worktreePath}\n`,
        failureLabel: `git worktree add ${worktreePath}`,
      });
    } catch (attachError) {
      throwIfRepositoryUnavailable(attachError);
      const message = attachError instanceof Error ? attachError.message : String(attachError);
      throw new WorkspaceRuntimeValidationFailure(
        `Could not attach existing branch "${requestedExistingBranch}" as a git worktree at "${worktreePath}": ${message}`,
        {
          workspaceValidation: {
            reason: "existing_branch_attach_failed",
            requestedExistingBranch,
            worktreePath,
          },
        },
      );
    }
    await input.afterSourceCopy?.(repoRoot, worktreePath);
    await provisionExecutionWorktree({
      skipHostProvision: input.skipHostProvision,
      strategy: rawStrategy,
      base: input.base,
      repoRoot,
      worktreePath,
      branchName,
      issue: input.issue,
      agent: input.agent,
      created: true,
      recorder: input.recorder ?? null,
    });
    return {
      ...input.base,
      repoRef: baseRef,
      strategy: "git_worktree",
      cwd: worktreePath,
      branchName,
      worktreePath,
      warnings: baseRefreshWarnings,
      // The worktree is new, but the pinned branch pre-existed: it stays
      // operator-owned so terminal cleanup never deletes it.
      created: true,
      branchCreatedByRuntime: false,
      baseRefSha: currentBaseRefSha,
    };
  }

  // A fresh `git worktree add -b <branch> <baseRef>` runs next. An unresolved
  // base ref would make git fail with `fatal: invalid reference`;
  // prepareBaseRepoForWorkspace above already raised the pre-dispatch
  // configuration failure for that case, so nothing to re-check here.

  let branchCreatedByRuntime = true;
  try {
    if (localBaseUnsafe && !worktreeBaseSha) {
      throw new Error(
        `Cannot create worktree: base repository at ${repoRoot} is diverged from ${baseRef} ` +
        `and no verified remote tip could be resolved. The local branch has unpushed commits ` +
        `that would contaminate the worktree. Push or reset the local branch, then retry.`,
      );
    }
    await recordGitOperation(input.recorder, {
      phase: "worktree_prepare",
      args: ["worktree", "add", "-b", branchName, worktreePath, worktreeBaseRef],
      cwd: repoRoot,
      metadata: {
        repoRoot,
        worktreePath,
        branchName,
        baseRef,
        baseRefSha: worktreeBaseSha,
        created: true,
      },
      successMessage: `Created git worktree at ${worktreePath}\n`,
      failureLabel: `git worktree add ${worktreePath}`,
    });
    await ensureSharedGroupOwnership(worktreePath);
  } catch (error) {
    if (!gitErrorIncludes(error, "already exists")) {
      throw error;
    }
    try {
      await recordGitOperation(input.recorder, {
        phase: "worktree_prepare",
        args: ["worktree", "add", worktreePath, branchName],
        cwd: repoRoot,
        metadata: {
          repoRoot,
          worktreePath,
          branchName,
          baseRef,
          baseRefSha: worktreeBaseSha,
          created: false,
          reusedExistingBranch: true,
        },
        successMessage: `Attached existing branch ${branchName} at ${worktreePath}\n`,
        failureLabel: `git worktree add ${worktreePath}`,
      });
      await ensureSharedGroupOwnership(worktreePath);
      // The template rendered to a branch that already existed, so this
      // attach did not create the branch and cleanup must not delete it.
      branchCreatedByRuntime = false;
    } catch (attachError) {
      if (!gitErrorIncludes(attachError, "already checked out")) {
        throw attachError;
      }
      const reusablePath = await findRegisteredGitWorktreeByBranch(repoRoot, branchName);
      if (!reusablePath || !await isGitCheckout(reusablePath)) {
        throw attachError;
      }
      return await reuseExistingWorktree(reusablePath);
    }
  }
  await input.afterSourceCopy?.(repoRoot, worktreePath);
  await provisionExecutionWorktree({
    skipHostProvision: input.skipHostProvision,
    strategy: rawStrategy,
    base: input.base,
    repoRoot,
    worktreePath,
    branchName,
    issue: input.issue,
    agent: input.agent,
    created: true,
    recorder: input.recorder ?? null,
  });

  return {
    ...input.base,
    repoRef: worktreeBaseRef,
    strategy: "git_worktree",
    cwd: worktreePath,
    branchName,
    worktreePath,
    warnings: baseRepoHygiene.warnings,
    created: true,
    branchCreatedByRuntime,
    // SUP-14458: record the sha the worktree was actually cut from, which is the
    // verified remote tip when the local base had diverged -- not the local sha.
    baseRefSha: worktreeBaseSha,
  };
}

async function finishPreservedCheckout(
  realized: RealizedExecutionWorkspace,
  input: {
    preserveRecordedCheckoutBranch?: boolean;
    workspace: { branchName?: string | null; id?: string | null };
    recorder?: WorkspaceOperationRecorder | null;
  },
): Promise<RealizedExecutionWorkspace> {
  if (input.preserveRecordedCheckoutBranch !== true) return realized;
  await assertRecordedCheckoutBranchIdentity({
    cwd: realized.cwd,
    expectedBranch: input.workspace.branchName,
    strategy: realized.strategy,
    executionWorkspaceId: input.workspace.id ?? null,
    recorder: input.recorder ?? null,
  });
  return {
    ...realized,
    branchName: input.workspace.branchName ?? realized.branchName,
  };
}

// `git ls-remote --exit-code` exits 2 only when the remote answered and has no
// matching ref, independent of the locale git prints messages in. Any other
// failure (an unreachable remote, rejected credentials) is not proof the
// branch is gone.
async function isBranchMissingOnRemote(
  repoRoot: string,
  remote: string,
  branch: string,
  resolveGitAuth?: GitRemoteAuthProvider | null,
): Promise<boolean> {
  const remoteUrl = await runGit(["remote", "get-url", remote], repoRoot).catch(() => null);
  if (!remoteUrl) return false;
  const auth = resolveGitAuth ? await resolveGitAuth(remoteUrl).catch(() => null) : null;
  const proc = await executeProcess({
    command: "git",
    args: [...(auth?.configArgs ?? []), "ls-remote", "--exit-code", remote, `refs/heads/${branch}`],
    cwd: repoRoot,
    env: auth ? { ...process.env, ...auth.env } : undefined,
  }).catch(() => null);
  return proc?.code === 2;
}

// A workspace's recorded branch can change after its worktree was created, for
// example when the record is aligned to the branch a pull request was opened
// from. The persisted worktree then stays on the branch it was created on, and
// reuse refuses it on every wake. When the worktree is clean, has no git
// operation in progress, HEAD is on a local branch that still exists, and the
// HEAD commit equals or is an ancestor of the recorded branch's tip, switching
// to the recorded branch loses nothing and starts from no older code. A HEAD
// carrying commits the recorded branch lacks stays refused, as does a worktree
// another workspace has a live run on. The recorded branch's tip is never
// moved. A recorded branch that is missing locally is created at its freshly
// fetched `origin` tip. Returns null when HEAD is not on another local branch,
// and otherwise either the switch warning or the cause of the refusal, so the
// caller keeps its refusal and can name why. A git command that fails or
// cannot run (a held index.lock, an I/O error) is reported as
// `switch_git_failed`, apart from the proven unsafe states, because a retry can
// succeed where a proven unsafe state needs a repair.
type PersistedWorktreeSwitchRefusalCause =
  | "live_contention"
  | "recorded_branch_fetch_failed"
  | "switch_git_failed"
  | "unsafe";

type PersistedWorktreeSwitchResult =
  | { switched: true; warning: string }
  | {
      switched: false;
      cause: PersistedWorktreeSwitchRefusalCause;
      // Why the switch was refused, in words for the operator.
      why: string;
      currentBranch: string;
      recordedBranch: string;
      contention: GitWorktreeBranchContention | null;
    };

// Exit code of a git probe whose nonzero codes carry meaning, or null when git
// could not run at all.
async function gitProbeExitCode(args: string[], cwd: string): Promise<number | null> {
  const proc = await executeProcess({ command: "git", args, cwd }).catch(() => null);
  return proc?.code ?? null;
}

async function switchCleanPersistedWorktreeToRecordedBranch(input: {
  db: Db | null;
  repoRoot: string;
  worktreePath: string;
  recordedBranch: string | null;
  executionWorkspaceId: string | null;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  resolveGitAuth?: GitRemoteAuthProvider | null;
  recorder?: WorkspaceOperationRecorder | null;
}): Promise<PersistedWorktreeSwitchResult | null> {
  const recordedBranch = input.recordedBranch?.trim();
  if (!recordedBranch) return null;
  const currentBranch = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], input.worktreePath)
    .catch(() => null);
  if (!currentBranch || currentBranch === recordedBranch) return null;
  const refuse = (
    cause: PersistedWorktreeSwitchRefusalCause,
    why: string,
    contention: GitWorktreeBranchContention | null = null,
  ): PersistedWorktreeSwitchResult => ({ switched: false, cause, why, currentBranch, recordedBranch, contention });
  // `git show-ref --verify --quiet` exits 1 for a missing ref; any other
  // nonzero code means git itself failed.
  const branchProbe = async (branch: string) => {
    const code = await gitProbeExitCode(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], input.repoRoot);
    return code === 0 ? "exists" : code === 1 ? "missing" : "failed";
  };
  const currentBranchState = await branchProbe(currentBranch);
  if (currentBranchState === "failed") return refuse("switch_git_failed", `reading branch "${currentBranch}" failed`);
  if (currentBranchState === "missing") return refuse("unsafe", `HEAD's branch "${currentBranch}" does not exist`);
  const inProgressOperation = await detectGitWorktreeInProgressOperation(input.worktreePath);
  if (inProgressOperation) {
    return refuse("unsafe", `a git ${GIT_IN_PROGRESS_OPERATION_LABELS[inProgressOperation]} is in progress in the worktree`);
  }
  const status = await runExpensiveGitStatus({
    args: ["status", "--porcelain", "--untracked-files=all"],
    cwd: input.worktreePath,
    operation: "workspace_runtime.recorded_branch_switch_status",
    fairnessKeys: [
      ...(input.executionWorkspaceId ? [`workspace:${input.executionWorkspaceId}`] : []),
      ...(input.sourceIssue?.id ? [`issue:${input.sourceIssue.id}`] : []),
    ],
  }).catch(() => null);
  if (status === null) return refuse("switch_git_failed", "`git status` in the worktree failed");
  if (status.trim().length > 0) return refuse("unsafe", "the worktree has uncommitted changes");

  let checkoutArgs: string[];
  let recordedHeadSha: string | null;
  let createdFromRemote: string | null = null;
  const recordedBranchState = await branchProbe(recordedBranch);
  if (recordedBranchState === "failed") return refuse("switch_git_failed", `reading branch "${recordedBranch}" failed`);
  if (recordedBranchState === "exists") {
    // No --ignore-other-worktrees: a branch checked out in another worktree
    // stays refused rather than shared between two checkouts.
    checkoutArgs = ["checkout", recordedBranch];
    recordedHeadSha = await runGit(
      ["rev-parse", "--verify", `refs/heads/${recordedBranch}^{commit}`],
      input.repoRoot,
    ).catch(() => null);
  } else {
    const remoteRef = `origin/${recordedBranch}`;
    // `git remote get-url` exits 2 when the remote is not configured.
    const originCode = await gitProbeExitCode(["remote", "get-url", "origin"], input.repoRoot);
    if (originCode === 2) return refuse("unsafe", `"${recordedBranch}" is not a local branch and no origin remote is configured`);
    if (originCode !== 0) return refuse("switch_git_failed", "reading the origin remote failed");
    const fetchWarnings = await refreshRemoteTrackingBaseRef(input.repoRoot, remoteRef, input.resolveGitAuth);
    if (fetchWarnings.length > 0) {
      return await isBranchMissingOnRemote(input.repoRoot, "origin", recordedBranch, input.resolveGitAuth)
        ? refuse("unsafe", `"${recordedBranch}" exists neither locally nor on origin`)
        : refuse("recorded_branch_fetch_failed", `fetching "${recordedBranch}" from origin failed`);
    }
    createdFromRemote = await runGit(
      ["rev-parse", "--verify", `refs/remotes/${remoteRef}^{commit}`],
      input.repoRoot,
    ).catch(() => null);
    if (!createdFromRemote) return refuse("switch_git_failed", `reading the fetched "${remoteRef}" failed`);
    checkoutArgs = ["checkout", "--track", "-b", recordedBranch, `refs/remotes/${remoteRef}`];
    recordedHeadSha = createdFromRemote;
  }
  const actualHeadSha = await runGit(["rev-parse", "--verify", "HEAD^{commit}"], input.worktreePath)
    .catch(() => null);
  if (!recordedHeadSha || !actualHeadSha) return refuse("switch_git_failed", "resolving the branch commits failed");
  // `git merge-base --is-ancestor` exits 1 when HEAD is not contained.
  const containedCode = await gitProbeExitCode(
    ["merge-base", "--is-ancestor", actualHeadSha, recordedHeadSha],
    input.repoRoot,
  );
  if (containedCode === 1) {
    return refuse("unsafe", `"${currentBranch}" has commits that "${recordedBranch}" does not contain`);
  }
  if (containedCode !== 0) return refuse("switch_git_failed", "comparing the branch commits failed");
  const contention = await findGitWorktreeBranchContention({
    db: input.db,
    sourceIssue: input.sourceIssue,
    executionWorkspaceId: input.executionWorkspaceId,
    worktreePath: input.worktreePath,
    actualBranchName: currentBranch,
  });
  if (contention?.activeRun) {
    return refuse("live_contention", formatBranchContentionRefusal("switching to the recorded branch", contention), contention);
  }

  try {
    await recordGitOperation(input.recorder, {
      phase: "worktree_prepare",
      args: checkoutArgs,
      cwd: input.worktreePath,
      metadata: {
        repoRoot: input.repoRoot,
        worktreePath: input.worktreePath,
        expectedBranchName: recordedBranch,
        actualBranchName: currentBranch,
        recordedBranchSwitch: true,
        createdFromRemoteSha: createdFromRemote,
        sourceIssueId: input.sourceIssue?.id ?? null,
        executionWorkspaceId: input.executionWorkspaceId,
      },
      successMessage: `Switched clean git worktree at ${input.worktreePath} from ${currentBranch} to recorded branch ${recordedBranch}\n`,
      failureLabel: `git ${checkoutArgs.join(" ")}`,
    });
  } catch (error) {
    if (gitErrorIncludes(error, "already checked out") || gitErrorIncludes(error, "already used by worktree")) {
      return refuse("unsafe", `"${recordedBranch}" is checked out in another worktree`);
    }
    // The worktree was proven clean and switchable just above, so any other
    // failed checkout is a git failure (for example a held index.lock).
    return refuse(
      "switch_git_failed",
      `\`git ${checkoutArgs.join(" ")}\` failed${isGitIndexContentionError(error) ? " because git reported index contention" : ""}`,
    );
  }
  const switchedBranch = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], input.worktreePath)
    .catch(() => null);
  if (switchedBranch === null) return refuse("switch_git_failed", "reading HEAD after the checkout failed");
  if (switchedBranch !== recordedBranch) return refuse("unsafe", `HEAD is on "${switchedBranch}" after the checkout`);

  const createdNote = createdFromRemote
    ? ` The local branch was created from origin/${recordedBranch} at ${formatShortSha(createdFromRemote)}.`
    : "";
  return {
    switched: true,
    warning: `Persisted git worktree at ${input.worktreePath} was on "${currentBranch}" but the workspace records branch "${recordedBranch}", so Paperclip switched the clean worktree to "${recordedBranch}".${createdNote} Commits on "${currentBranch}" remain reachable from that branch.`,
  };
}

// Names why a persisted worktree whose HEAD is on another local branch could
// not be switched to the recorded one, from the cause the switch reported.
// Another workspace's live run that was the only blocker, a failed fetch of the
// recorded branch, and a failed git command clear on their own, so those
// refusals are retryable. A proven unsafe state (commits the recorded branch
// lacks, uncommitted changes, a git operation in progress, a recorded branch
// that exists nowhere) needs a manual repair. The recorded branch is never
// rewritten here.
function describePersistedWorktreeSwitchRefusal(
  refusal: Extract<PersistedWorktreeSwitchResult, { switched: false }>,
): { reason: string; detail: string } {
  const { currentBranch, recordedBranch, why } = refusal;
  const mismatch = `The worktree HEAD is on branch "${currentBranch}", not the recorded branch "${recordedBranch}"`;
  if (refusal.cause === "live_contention" && refusal.contention) {
    return {
      reason: GIT_WORKTREE_LIVE_CONTENTION_REASON,
      detail: `${mismatch}: ${why}. Recovery retries after that run ends.`,
    };
  }
  if (refusal.cause === "recorded_branch_fetch_failed") {
    return {
      reason: GIT_WORKTREE_RECORDED_BRANCH_FETCH_FAILED_REASON,
      detail: `${mismatch}, and ${why}. Recovery retries the fetch.`,
    };
  }
  if (refusal.cause === "switch_git_failed") {
    return {
      reason: GIT_WORKTREE_RECORDED_BRANCH_SWITCH_FAILED_REASON,
      detail: `${mismatch}, and switching to it was not completed: ${why}. Recovery retries the switch.`,
    };
  }
  return {
    reason: GIT_WORKTREE_RECORDED_BRANCH_REPOINTED_REASON,
    detail: `${mismatch}, and the worktree cannot be switched to "${recordedBranch}" safely: ${why}. `
      + `This happens when the recorded branch was re-pointed after the worktree was created, or HEAD was moved off it since. `
      + `Check out or merge "${recordedBranch}" in that worktree, or reset the issue to a new execution workspace.`,
  };
}

function isPersistedTaskDirectory(workspace: {
  strategyType: string | null | undefined;
  projectId: string | null | undefined;
  projectWorkspaceId: string | null | undefined;
  repoUrl: string | null | undefined;
  metadata?: Record<string, unknown> | null;
}): boolean {
  return workspace.strategyType === "project_primary" && workspace.metadata?.source === "task_session"
    && workspace.projectId === null && workspace.projectWorkspaceId === null && workspace.repoUrl === null;
}

function assertGitRefNames(...refs: Array<string | null | undefined>) {
  const invalid = refs.find((ref) => ref?.trim().startsWith("-"));
  if (invalid === undefined) return;
  throw new WorkspaceRuntimeValidationFailure(
    `Git ref "${invalid}" must not start with "-". Correct the workspace's branch or base ref.`,
    { workspaceValidation: { reason: "invalid_git_ref", ref: invalid } },
  );
}

export async function ensurePersistedExecutionWorkspaceAvailable(input: {
  prepareRestoredLocalSource?: (sourceCwd: string) => Promise<() => Promise<void>>;
  persistContentsRestoredAt?: (at: string | null) => Promise<void>;
  persistRestorePointAppliedAt?: (at: string) => Promise<void>;
  restorePointStorage?: StorageService;
  db?: Db | null;
  base: ExecutionWorkspaceInput;
  workspace: {
    id?: string | null;
    mode: string | null | undefined;
    strategyType: string | null | undefined;
    cwd: string | null | undefined;
    providerRef: string | null | undefined;
    projectId: string | null | undefined;
    projectWorkspaceId: string | null | undefined;
    repoUrl: string | null | undefined;
    baseRef: string | null | undefined;
    branchName: string | null | undefined;
    metadata?: Record<string, unknown> | null;
    config?: {
      provisionCommand?: string | null;
      runtimeProvisionCommand?: string | null;
    } | null;
  };
  issue: ExecutionWorkspaceIssueRef | null;
  agent: ExecutionWorkspaceAgentRef;
  heartbeatRunId?: string | null;
  enableWorkspaceBranchReconcileForward?: boolean;
  enableWorkspaceDirtyQuarantineRepair?: boolean;
  recorder?: WorkspaceOperationRecorder | null;
  resolveGitAuth?: GitRemoteAuthProvider | null;
  preserveRecordedCheckoutBranch?: boolean;
  skipHostProvision?: boolean;
  beforeSourceCopy?: (sourceCwd: string, targetCwd: string) => Promise<void>;
  afterSourceCopy?: (sourceCwd: string, targetCwd: string) => Promise<void>;
  finishingAdmittedRun?: boolean;
  taskAgentId?: string | null;
}): Promise<RealizedExecutionWorkspace | null> {
  const cwd = asString(input.workspace.cwd ?? input.workspace.providerRef, "").trim();
  if (!cwd) return null;
  const permitted = await permittedHostFolder(cwd, { companyId: input.agent.companyId, agentId: input.taskAgentId ?? input.agent.id }) !== null;
  if (!permitted && !input.finishingAdmittedRun) return null;
  assertGitRefNames(input.workspace.branchName, input.workspace.baseRef);

  const strategy = input.workspace.strategyType === "git_worktree" ? "git_worktree" : "project_primary";
  const taskDirectory = isPersistedTaskDirectory(input.workspace);
  const realized: RealizedExecutionWorkspace = {
    baseCwd: input.base.baseCwd,
    source: input.workspace.mode === "shared_workspace" && !taskDirectory ? "project_primary" : "task_session",
    projectId: input.workspace.projectId === undefined ? input.base.projectId : input.workspace.projectId,
    workspaceId: input.workspace.projectWorkspaceId === undefined ? input.base.workspaceId : input.workspace.projectWorkspaceId,
    repoUrl: taskDirectory ? null : input.workspace.repoUrl ?? input.base.repoUrl,
    repoRef: taskDirectory ? null : input.workspace.baseRef ?? input.base.repoRef,
    additionalWorkspaces: input.base.additionalWorkspaces ?? [],
    strategy,
    cwd,
    branchName: input.workspace.branchName ?? null,
    worktreePath: strategy === "git_worktree" ? (input.workspace.providerRef ?? cwd) : null,
    warnings: [],
    created: false,
    // Only the versioned ownership record introduced with branch-level
    // ownership semantics can authorize branch recreation or deletion. Older
    // createdByRuntime=true rows described worktree ownership, so trusting
    // them here could recreate or later delete an operator-owned branch.
    branchCreatedByRuntime: isRuntimeOwnedGitBranch(input.workspace.metadata),
    baseRefSha: readRecordedBaseRefSha(input.workspace.metadata),
  };
  const provisionCommand = asString(input.workspace.config?.provisionCommand, "").trim();

  if (permitted) {
    const repository = { companyId: input.agent.companyId, repoUrl: realized.repoUrl, resolveGitAuth: input.resolveGitAuth };
    if (strategy === "git_worktree" && input.base.baseCwd) await prepareTaskRepository({ ...repository, cwd: input.base.baseCwd });
    await prepareTaskRepository({ ...repository, cwd, own: await ownTaskRepository(input.workspace, realized.worktreePath ?? cwd, [input.base.baseCwd],
      input.db && input.workspace.id ? { db: input.db, executionWorkspaceId: input.workspace.id, storage: input.restorePointStorage } : undefined) });
  }

  if (strategy !== "git_worktree" || !permitted) {
    if (!await directoryExists(cwd)) {
      return null;
    }
    return finishPreservedCheckout(realized, input);
  }
  // Validate the base checkout before the git spawn. A missing or empty base
  // path makes the "git" spawn fail with a raw "spawn git ENOENT" error. That
  // error hides the real cause: the base project checkout is not on disk.
  // Throw a clear cause first so a future failure names the missing checkout.
  // Keep the persisted path exact. A directory name can start or end with a
  // space, so a trim would change a valid checkout path.
  const baseCwd = asString(input.base.baseCwd, "");
  if (!baseCwd) {
    throw new Error(
      "Cannot rebuild the git worktree: the base project checkout path is empty.",
    );
  }
  if (!await directoryExists(baseCwd)) {
    throw new Error(
      "Cannot rebuild the git worktree: the base project checkout directory does not exist.",
    );
  }
  const restoration = savedGitWorkspaceRestoration({ metadata: input.workspace.metadata, companyId: input.agent.companyId,
    workspaceId: input.workspace.id, cwd, baseCwd, repoUrl: input.workspace.repoUrl ?? input.base.repoUrl,
    branchName: input.workspace.branchName ?? null });
  const savedCommit = restoration?.commit ?? null;
  let currentRecipe = input.workspace.metadata?.gitCacheRestoration;
  const persistContentsRestoredAt = async (at: string | null) => {
    if (!restoration?.contents || !input.workspace.id) return;
    if (input.persistContentsRestoredAt) await input.persistContentsRestoredAt(at);
    else {
      if (!input.db) throw new GitCacheRestorationFailure();
      const updated = await input.db.update(executionWorkspaces).set({
        metadata: sql`jsonb_set(${executionWorkspaces.metadata}, '{gitCacheRestoration,contentsRestoredAt}', ${JSON.stringify(at)}::jsonb)`,
      }).where(and(eq(executionWorkspaces.id, input.workspace.id), eq(executionWorkspaces.companyId, input.agent.companyId),
        sql`${executionWorkspaces.metadata}->'gitCacheRestoration' = ${JSON.stringify(currentRecipe)}::jsonb`))
        .returning({ id: executionWorkspaces.id });
      if (updated.length !== 1) throw new GitCacheRestorationFailure();
    }
    currentRecipe = { ...currentRecipe as Record<string, unknown>, contentsRestoredAt: at };
    input.workspace.metadata!.gitCacheRestoration = currentRecipe;
  };
  const applyRestorePoint = async (repositoryCwd: string, worktreePath: string) => {
    const ref = restoration?.restorePoint;
    if (!ref || ref.appliedAt || !input.workspace.id) return;
    await applyGitRestorePointToWorktree({ storage: input.restorePointStorage ?? getStorageService(),
      workspace: { companyId: input.agent.companyId, id: input.workspace.id }, ref, repositoryCwd, worktreePath })
      .catch(ifGitFails(() => { throw new GitCacheRestorationFailure(); }));
    const at = new Date().toISOString();
    if (input.persistRestorePointAppliedAt) await input.persistRestorePointAppliedAt(at);
    else {
      if (!input.db) throw new GitCacheRestorationFailure();
      const updated = await input.db.update(executionWorkspaces).set({
        metadata: sql`jsonb_set(${executionWorkspaces.metadata}, '{gitCacheRestoration,restorePoint,appliedAt}', ${JSON.stringify(at)}::jsonb)`,
      }).where(and(eq(executionWorkspaces.id, input.workspace.id), eq(executionWorkspaces.companyId, input.agent.companyId),
        sql`${executionWorkspaces.metadata}->'gitCacheRestoration'->'restorePoint'->>'id' = ${ref.id}`))
        .returning({ id: executionWorkspaces.id });
      if (updated.length !== 1) throw new GitCacheRestorationFailure();
    }
    ref.appliedAt = at;
    currentRecipe = { ...currentRecipe as Record<string, unknown>, restorePoint: { ...ref } };
    input.workspace.metadata!.gitCacheRestoration = currentRecipe;
  };
  const restoreContents = async () => {
    if (!restoration?.contents || !input.workspace.id) return;
    await restoreGitWorkspaceContents({ cwd, companyId: input.agent.companyId, workspaceId: input.workspace.id,
      projectId: input.workspace.projectId, contents: restoration.contents, resolveGitAuth: async url => {
        const auth = await input.resolveGitAuth?.(url);
        if (!auth) return null;
        const source = auth.source;
        if (source !== "company_secret" && source !== "managed_connection" && source !== "server_env") throw new GitCacheRestorationFailure();
        return { ...auth, source, secretName: auth.secretName ?? null };
      },
      authorizeSource: async source => {
        if (!input.db || !input.workspace.projectId) throw new GitCacheRestorationFailure();
        const [row] = await input.db.select().from(projectWorkspaces).where(and(
          eq(projectWorkspaces.id, source.id), eq(projectWorkspaces.companyId, input.agent.companyId),
          eq(projectWorkspaces.projectId, input.workspace.projectId)));
        if (!row || row.repoUrl !== source.repoUrl) throw new GitCacheRestorationFailure();
      }, prepareLocalSource: input.prepareRestoredLocalSource });
    await persistContentsRestoredAt(new Date().toISOString());
  };
  const repoRoot = await runGit(["rev-parse", "--show-toplevel"], baseCwd);
  await input.beforeSourceCopy?.(repoRoot, realized.worktreePath ?? cwd);
  const recordedBaseRefSha = readRecordedBaseRefSha(input.workspace.metadata);
  if (await directoryExists(cwd)) {
    const reuseWorktreePath = realized.worktreePath ?? cwd;
    const repairWarnings: string[] = [];
    if (await isGitCheckout(reuseWorktreePath) && realized.branchCreatedByRuntime) {
      // Branch-coherence repair may check out another branch, adopt a forward
      // branch, or move the recorded ref from a detached HEAD. Those repairs
      // are valid only for a branch that this runtime created. An attached
      // operator-owned branch keeps its tip: a mismatch is refused below,
      // except that a clean worktree whose HEAD commit equals or is an
      // ancestor of the recorded branch's tip has its HEAD switched to that
      // branch, which moves no branch tip.
      const coherence = await ensureGitWorktreeBranchCoherent({
        db: input.db ?? null,
        repoRoot,
        worktreePath: reuseWorktreePath,
        expectedBranchName: realized.branchName,
        sourceIssue: input.issue,
        executionWorkspaceId: input.workspace.id ?? null,
        heartbeatRunId: input.heartbeatRunId ?? null,
        enableWorkspaceBranchReconcileForward: input.enableWorkspaceBranchReconcileForward === true,
        enableWorkspaceDirtyQuarantineRepair: input.enableWorkspaceDirtyQuarantineRepair === true,
        persistForwardReconcile: false,
        reconcileOperationPhase: "worktree_prepare",
        recorder: input.recorder ?? null,
        preserveRecordedCheckoutBranch: input.preserveRecordedCheckoutBranch === true,
      });
      if (coherence.branchName) {
        realized.branchName = coherence.branchName;
      }
      if (coherence.reconciledForward) {
        realized.pendingForwardBranchReconcile = coherence.pendingForwardBranchReconcile ?? null;
      }
      repairWarnings.push(...coherence.warnings);
    }
    let validation = await validateLinkedGitWorktree({
      repoRoot,
      worktreePath: reuseWorktreePath,
      expectedBranchName: realized.branchName,
    });
    if (!validation.valid && input.preserveRecordedCheckoutBranch === true) {
      // A managed start/restart/repair reports a checkout that already
      // drifted from its recorded branch as the 409 drift refusal, with its
      // evidence. It throws only on drift; any other reuse failure falls
      // through to the error below.
      await assertRecordedCheckoutBranchIdentity({
        cwd: reuseWorktreePath,
        expectedBranch: realized.branchName,
        strategy: realized.strategy,
        executionWorkspaceId: input.workspace.id ?? null,
        recorder: input.recorder ?? null,
      });
      // The identity guard compares full refs and accepts only HEAD on
      // `refs/heads/<recorded>` or detached at the recorded tip. Every
      // registration check precedes the branch check, so a `branch_mismatch`
      // that passed the guard is a registered worktree on the recorded branch
      // (whose short name git disambiguated) or at its tip: it is not drift,
      // and the managed start leaves the checkout as it is.
      if (validation.reasonCode === "branch_mismatch") {
        await assertGitIndexIntegrity(reuseWorktreePath);
        await assertGitHeadResolvable(reuseWorktreePath);
        validation = { valid: true };
      }
    }
    let switchRefusal: Extract<PersistedWorktreeSwitchResult, { switched: false }> | null = null;
    if (
      !validation.valid
      && validation.reasonCode === "branch_mismatch"
      && input.preserveRecordedCheckoutBranch !== true
    ) {
      const switchResult = await switchCleanPersistedWorktreeToRecordedBranch({
        db: input.db ?? null,
        repoRoot,
        worktreePath: reuseWorktreePath,
        recordedBranch: realized.branchName,
        executionWorkspaceId: input.workspace.id ?? null,
        sourceIssue: input.issue,
        resolveGitAuth: input.resolveGitAuth ?? null,
        recorder: input.recorder ?? null,
      });
      if (switchResult && !switchResult.switched) {
        switchRefusal = switchResult;
      } else if (switchResult) {
        repairWarnings.push(switchResult.warning);
        validation = await validateLinkedGitWorktree({
          repoRoot,
          worktreePath: reuseWorktreePath,
          expectedBranchName: realized.branchName,
        });
      }
    }
    if (!validation.valid) {
      const branchMismatchRefusal = switchRefusal ? describePersistedWorktreeSwitchRefusal(switchRefusal) : null;
      throw new WorkspaceRuntimeValidationFailure(
        // `repoRoot` is the repository the registration was looked up in, and
        // `baseCwd` is what it was derived from. Without them a `not_registered`
        // verdict cannot be told apart from the same verdict read out of the
        // wrong repository: the worktree path is persisted, but the repository
        // it is compared against is re-derived on every run and can move. That
        // ambiguity is what made one such move take a day to find.
        `Persisted git worktree "${reuseWorktreePath}" is not reusable (${validation.reason}), `
          + `as resolved against repository root "${repoRoot}".`
          + (branchMismatchRefusal ? ` ${branchMismatchRefusal.detail}` : ""),
        {
          workspaceValidation: {
            reason: branchMismatchRefusal?.reason ?? "git_worktree_not_reusable",
            reasonCode: validation.reasonCode,
            ...(switchRefusal
              ? {
                  expectedBranch: switchRefusal.recordedBranch,
                  actualBranch: switchRefusal.currentBranch,
                  contention: switchRefusal.contention,
                }
              : {}),
            worktreePath: reuseWorktreePath,
            repoRoot,
            baseCwd,
            executionWorkspaceId: input.workspace.id ?? null,
            ...(validation.inspectionDiagnostic ? { inspectionDiagnostic: validation.inspectionDiagnostic } : {}),
          },
        },
      );
    }
    const reuseBaseRef = input.workspace.baseRef ?? input.base.repoRef ?? null;
    const baseRepoHygiene = reuseBaseRef
      ? await prepareBaseRepoForWorkspace({
          repoRoot,
          configuredBaseRef: reuseBaseRef,
          resolveGitAuth: input.resolveGitAuth ?? null,
          recorder: input.recorder ?? null,
          restoreGuard: composeBaseRepoRestoreGuards([
            liveProjectPrimaryRestoreGuard(input.db, { repoRoot, baseCwd }),
            sameSourceCheckoutRestoreGuard({ sourceCwd: cwd, hygieneRoot: repoRoot }),
          ]),
        })
      : { baseRef: reuseBaseRef, baseRefSha: null, warnings: [], worktreeBaseRef: reuseBaseRef ?? "HEAD", worktreeBaseSha: null, localBaseUnsafe: false, divergenceAlert: null };
    if (baseRepoHygiene.divergenceAlert) {
      await emitBaseRepoDivergenceSignal({
        db: input.db,
        companyId: input.agent.companyId,
        agentId: input.agent.id,
        runId: input.heartbeatRunId ?? null,
        projectId: input.workspace.projectId ?? input.base.projectId,
        alert: baseRepoHygiene.divergenceAlert,
      });
    }
    const currentBaseRefSha = baseRepoHygiene.baseRefSha;
    // An unstarted-worktree refresh can fast-forward the checked-out branch.
    // Never run it for an attached operator-owned ref.
    const refresh = !savedCommit && realized.branchCreatedByRuntime && currentBaseRefSha
      ? await refreshUnstartedWorktreeToBase({
          repoRoot,
          worktreePath: reuseWorktreePath,
          branchName: realized.branchName,
          baseRef: baseRepoHygiene.baseRef,
          currentBaseRefSha,
          recorder: input.recorder ?? null,
        })
      : { refreshed: false, baseRefSha: null };
    const baseDrift = await inspectExecutionWorkspaceBaseDrift({
      repoRoot,
      worktreePath: reuseWorktreePath,
      branchName: realized.branchName,
      baseRef: baseRepoHygiene.baseRef,
      recordedBaseRefSha,
      skipRefresh: true,
    });
    realized.warnings = [...repairWarnings, ...baseRepoHygiene.warnings, ...baseDrift.warnings];
    realized.baseRefSha = refresh.baseRefSha ?? recordedBaseRefSha ?? baseDrift.branchBaseRefSha ?? baseDrift.currentBaseRefSha;
    await input.afterSourceCopy?.(repoRoot, realized.worktreePath ?? cwd);
    await applyRestorePoint(repoRoot, realized.worktreePath ?? cwd);
    if (restoration && !restoration.contentsRestored) await restoreContents();
    await provisionExecutionWorktree({
      skipHostProvision: input.skipHostProvision,
      strategy: {
        type: "git_worktree",
        ...(provisionCommand ? { provisionCommand } : {}),
      },
      base: input.base,
      repoRoot,
      worktreePath: realized.worktreePath ?? cwd,
      branchName: realized.branchName ?? "",
      issue: input.issue,
      agent: input.agent,
      created: false,
      recorder: input.recorder ?? null,
    });
    return finishPreservedCheckout(realized, input);
  }

  const worktreePath = realized.worktreePath ?? cwd;
  const branchName = asString(input.workspace.branchName, "").trim();
  if (!branchName) {
    throw new Error(`Execution workspace "${cwd}" is missing and cannot be restored because no branch name is recorded.`);
  }

  await persistContentsRestoredAt(null);
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  await ensureSharedGroupOwnership(path.dirname(worktreePath));
  await runGit(["worktree", "prune"], repoRoot).catch(() => {});
  if (savedCommit) {
    if (restoration?.restorePoint && input.workspace.id) {
      await ensureGitRestorePointCommit({ storage: input.restorePointStorage ?? getStorageService(),
        workspace: { companyId: input.agent.companyId, id: input.workspace.id }, ref: restoration.restorePoint, repositoryCwd: repoRoot })
        .catch(ifGitFails(() => { throw new GitCacheRestorationFailure(); }));
    }
    await ensureSavedGitCommit(repoRoot, input.workspace.repoUrl ?? input.base.repoUrl!, savedCommit, input.resolveGitAuth ?? (async () => null));
    const existingTip = await resolveBaseRefSha(repoRoot, `refs/heads/${branchName}`);
    // Once restored, subsequent task commits own this branch. The saved commit
    // still prevents a clean resumed worktree from refreshing to upstream HEAD.
    if (existingTip && existingTip !== savedCommit && !restoration?.restored) throw new GitCacheRestorationFailure();
  }
  const configuredRestoreBaseRef = input.workspace.baseRef ?? input.base.repoRef ?? null;
  // A saved commit is the restore source. Fork hygiene resets the base checkout
  // toward the remote tip, so skip it when a saved commit is present; still
  // record the configured ref for drift metadata.
  const restoreBaseRef = savedCommit ? null : configuredRestoreBaseRef;
  const baseRepoHygiene = restoreBaseRef
    ? await prepareBaseRepoForWorkspace({
        repoRoot,
        configuredBaseRef: restoreBaseRef,
        resolveGitAuth: input.resolveGitAuth ?? null,
        recorder: input.recorder ?? null,
        restoreGuard: composeBaseRepoRestoreGuards([
          liveProjectPrimaryRestoreGuard(input.db, { repoRoot, baseCwd }),
          sameSourceCheckoutRestoreGuard({ sourceCwd: cwd, hygieneRoot: repoRoot }),
        ]),
      })
    : { baseRef: configuredRestoreBaseRef, baseRefSha: null, warnings: [], worktreeBaseRef: configuredRestoreBaseRef ?? "HEAD", worktreeBaseSha: null, localBaseUnsafe: false, divergenceAlert: null };
  if (baseRepoHygiene.divergenceAlert) {
    await emitBaseRepoDivergenceSignal({
      db: input.db,
      companyId: input.agent.companyId,
      agentId: input.agent.id,
      runId: input.heartbeatRunId ?? null,
      projectId: input.workspace.projectId ?? input.base.projectId,
      alert: baseRepoHygiene.divergenceAlert,
    });
  }
  const restoreCurrentBaseRefSha = baseRepoHygiene.baseRefSha;
  const restoreWorktreeBaseRef = baseRepoHygiene.worktreeBaseRef;
  const restoreWorktreeBaseSha = baseRepoHygiene.worktreeBaseSha;
  const restoreLocalBaseUnsafe = baseRepoHygiene.localBaseUnsafe;

  let created = false;
  try {
    await recordGitOperation(input.recorder, {
      phase: "worktree_prepare",
      args: ["worktree", "add", worktreePath, branchName],
      cwd: repoRoot,
      metadata: {
        repoRoot,
        worktreePath,
        branchName,
        baseRef: baseRepoHygiene.baseRef,
        currentBaseRefSha: restoreCurrentBaseRefSha,
        created: false,
        restored: true,
      },
      successMessage: `Reattached missing git worktree at ${worktreePath}\n`,
      failureLabel: `git worktree add ${worktreePath}`,
    });
    await ensureSharedGroupOwnership(worktreePath);
  } catch (error) {
    if (
      !gitErrorIncludes(error, "invalid reference")
      && !gitErrorIncludes(error, "not a commit")
      && !gitErrorIncludes(error, "unknown revision")
    ) {
      throw error;
    }
    // Only a branch this runtime created may be recreated. An operator-owned
    // branch that has been deleted must fail closed: recreating it at the base
    // ref would silently manufacture an empty branch under a name a human owns,
    // and legacy `createdByRuntime` rows (no ownership version) described the
    // WORKTREE, never the branch, so they cannot authorize this either.
    if (!realized.branchCreatedByRuntime) {
      throw new Error(
        `Execution workspace "${worktreePath}" cannot be restored because its operator-owned branch "${branchName}" no longer exists.`,
      );
    }
    // SUP-14458: a diverged local base with no verified remote tip would
    // contaminate the recreated worktree with unpushed local commits.
    if (!savedCommit && restoreLocalBaseUnsafe && !restoreWorktreeBaseSha) {
      throw new Error(
        `Cannot restore worktree: base repository at ${repoRoot} is diverged from ${baseRepoHygiene.baseRef} ` +
        `and no verified remote tip could be resolved. The local branch has unpushed commits ` +
        `that would contaminate the worktree. Push or reset the local branch, then retry.`,
      );
    }
    // With a configured base ref, cut from the verified tip SUP-14458 resolved.
    // With none, `prepareBaseRepoForWorkspace` was never called, so fall back to
    // upstream's default-branch detection rather than a bare "HEAD".
    // A saved commit is the restore source and must not be replaced by that tip.
    const baseRef = savedCommit
      ?? (restoreBaseRef
        ? restoreWorktreeBaseRef
        : (await detectDefaultBranch(repoRoot) ?? "HEAD"));
    const recreatedBaseRefSha = savedCommit || !restoreBaseRef
      ? await resolveBaseRefSha(repoRoot, baseRef)
      : restoreWorktreeBaseSha;
    await recordGitOperation(input.recorder, {
      phase: "worktree_prepare",
      args: ["worktree", "add", "-b", branchName, worktreePath, baseRef],
      cwd: repoRoot,
      metadata: {
        repoRoot,
        worktreePath,
        branchName,
        baseRef,
        baseRefSha: recreatedBaseRefSha,
        created: true,
        restored: true,
      },
      successMessage: `Recreated missing git worktree at ${worktreePath}\n`,
      failureLabel: `git worktree add ${worktreePath}`,
    });
    await ensureSharedGroupOwnership(worktreePath);
    created = true;
  }

  const baseDrift = await inspectExecutionWorkspaceBaseDrift({
    repoRoot,
    worktreePath,
    branchName,
    baseRef: baseRepoHygiene.baseRef,
    recordedBaseRefSha,
    skipRefresh: true,
  });

  await input.afterSourceCopy?.(repoRoot, worktreePath);
  await applyRestorePoint(repoRoot, worktreePath);
  await restoreContents();
  await provisionExecutionWorktree({
    skipHostProvision: input.skipHostProvision,
    strategy: {
      type: "git_worktree",
      ...(provisionCommand ? { provisionCommand } : {}),
    },
    base: input.base,
    repoRoot,
    worktreePath,
    branchName,
    issue: input.issue,
    agent: input.agent,
    created,
    recorder: input.recorder ?? null,
  });

  return finishPreservedCheckout({
    ...realized,
    cwd: worktreePath,
    worktreePath,
    warnings: [...baseRepoHygiene.warnings, ...baseDrift.warnings],
    created,
    branchCreatedByRuntime: realized.branchCreatedByRuntime || created,
    baseRefSha:
      recordedBaseRefSha
      ?? (created ? restoreWorktreeBaseSha : baseDrift.branchBaseRefSha)
      ?? baseDrift.currentBaseRefSha,
  }, input);
}

/**
 * Namespace for refs that keep rescued work reachable after its source is gone.
 *
 * The name is deliberately not "worktree" because two producers share it, and the single
 * pruner below must sweep both:
 *   - `refs/paperclip/rescue/<workspaceId>` — a worktree's uncommitted work
 *     (preserveUncommittedWorktreeWork)
 *   - `refs/paperclip/rescue/base-repo/<stamp>…/…` — a discarded base-repo tip (the two
 *     base-repo hygiene paths)
 * Nothing under `refs/paperclip/manual-rescue/**` ever enters this namespace: that holds
 * attributable operator records and is never swept.
 */
export const RESCUE_REF_PREFIX = "refs/paperclip/rescue";

/**
 * How long a rescue ref is kept. A ref keeps its whole commit reachable, so without expiry every
 * dirty teardown would pin another tree in the base repo forever and `git gc` could never reclaim
 * any of it. Long enough that a lost diff is still recoverable days later by a human who noticed.
 */
export const RESCUE_REF_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Identity plus an explicit signing opt-out: a host with `commit.gpgsign=true` in global config
// would otherwise block this commit on a passphrase it can never be given, and the work the
// commit exists to save would be destroyed by the removal below anyway.
const RESCUE_COMMIT_IDENTITY = [
  "-c",
  "user.name=Paperclip",
  "-c",
  "user.email=paperclip@localhost",
  "-c",
  "commit.gpgsign=false",
];

/**
 * Drops rescue refs older than the TTL. Best-effort and never throws: failing to prune is not a
 * reason to fail the preservation that just succeeded.
 *
 * Age is read off the honest clock for each ref kind:
 *   - a base-repo rescue ref (`refs/paperclip/rescue/base-repo/<stamp>…`) pins a PRE-EXISTING tip,
 *     so the pinned commit's committerdate says nothing about when the ref was made. Age it by the
 *     `<stamp>` already baked into the ref name.
 *   - a worktree rescue ref points at a commit created at rescue time, so committerdate is the
 *     right age signal.
 * Only refs under `refs/paperclip/rescue` are ever touched — never `refs/paperclip/manual-rescue/**`.
 */
export async function pruneExpiredRescueRefs(cwd: string, ttlMs = RESCUE_REF_TTL_MS) {
  try {
    const listed = await runGit(
      ["for-each-ref", "--format=%(refname) %(committerdate:unix)", RESCUE_REF_PREFIX],
      cwd,
    );
    const cutoffSeconds = (Date.now() - ttlMs) / 1000;
    for (const line of listed.split("\n")) {
      const [refName, committedAt] = line.trim().split(/\s+/);
      if (!refName || !committedAt) continue;
      const ageSeconds = rescueRefAgeSeconds(refName, Number(committedAt));
      if (ageSeconds === null || ageSeconds >= cutoffSeconds) continue;
      await runGit(["update-ref", "-d", refName], cwd);
    }
  } catch {
    // Pruning is housekeeping; a failure here must not surface as a preservation failure.
  }
}

/**
 * The age signal for a rescue ref, in unix seconds, or null when the ref must be left alone.
 *
 * Base-repo rescue refs carry their creation `<stamp>` in the name and pin a pre-existing tip,
 * whose committerdate is meaningless as an age signal — use the stamp. Anything else (the worktree
 * rescue refs) points at a commit made at rescue time, so committerdate is right. A base-repo ref
 * whose stamp cannot be parsed is skipped: an undatable ref is not pruned.
 */
function rescueRefAgeSeconds(refName: string, committerSeconds: number): number | null {
  const baseRepoTail = refName.startsWith(`${RESCUE_REF_PREFIX}/base-repo/`)
    ? refName.slice(`${RESCUE_REF_PREFIX}/base-repo/`.length)
    : null;
  if (baseRepoTail !== null) {
    const stamp = /^(\d{8}T\d{6}Z)/.exec(baseRepoTail);
    return stamp ? rescueStampToUnixSeconds(stamp[1]) : null;
  }
  return Number.isFinite(committerSeconds) ? committerSeconds : null;
}

/** Parse a `YYYYMMDDTHHMMSSZ` stamp into unix seconds, or null if it is not that shape. */
function rescueStampToUnixSeconds(stamp: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(stamp);
  if (!m) return null;
  const seconds = Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000);
  return Number.isFinite(seconds) ? seconds : null;
}

const WORKTREE_PRESERVATION_REF_PREFIX = "refs/preserved";

export async function preserveUnpushedWorktreeCommits(input: {
  workspacePath: string;
  branchName: string;
  issueIdentifier: string | null;
  repoRoot: string;
  recorder?: WorkspaceOperationRecorder | null;
  resolveGitAuth?: GitRemoteAuthProvider | null;
}): Promise<{
  preserved: boolean;
  preservedRef: string | null;
  commitSha: string | null;
  warning: string | null;
}> {
  const notPreserved = { preserved: false, preservedRef: null, commitSha: null, warning: null } as const;
  try {
    const revList = await runGit(["rev-list", "HEAD", "--not", "--remotes"], input.workspacePath);
    if (!revList.trim()) return notPreserved;

    const commitSha = await runGit(["rev-parse", "HEAD"], input.workspacePath);
    const safeIdentifier = (input.issueIdentifier ?? "unknown").replace(/[^a-zA-Z0-9._\-]/g, "_");
    const safeBranchName = input.branchName.replace(/[^a-zA-Z0-9._\-]/g, "_");
    const preservedRef = `${WORKTREE_PRESERVATION_REF_PREFIX}/${safeIdentifier}/${safeBranchName}`;

    // Resolve a by-name server-side GitHub credential for the push exactly like provisioning
    // clones and heartbeat base-ref refreshes do (`refreshRemoteTrackingBaseRef`): a GitHub App
    // installation token scoped to the remote's owner/repo, else a `GITHUB_TOKEN`/`GH_TOKEN`/
    // `PAPERCLIP_GITHUB_TOKEN` company secret by name, else the server env. Without it the
    // preservation push was the one server git op that could not authenticate, so every
    // genuinely-unpushed workspace failed to archive (SUP-14982). Ambient behavior is kept when
    // no resolver is supplied or it resolves nothing.
    const remoteUrl = input.resolveGitAuth
      ? await runGit(["remote", "get-url", "origin"], input.repoRoot)
          .then((value) => value.trim() || null)
          .catch(() => null)
      : null;
    const auth =
      input.resolveGitAuth && remoteUrl ? await input.resolveGitAuth(remoteUrl).catch(() => null) : null;

    try {
      // paperclip:allow-git-push: worktree cleanup would otherwise destroy unpushed commits; this
      // preserves them under refs/<preservation prefix>/, never a branch, and is the last step
      // before the worktree is removed.
      await runGit(
        [
          ...(auth?.configArgs ?? []),
          "push",
          "origin",
          `${commitSha}:${preservedRef}`,
        ],
        input.repoRoot,
        auth ? { env: { ...process.env, ...auth.env } } : undefined,
      );
    } catch (pushErr) {
      const pushMessage = pushErr instanceof Error ? pushErr.message : String(pushErr);
      return {
        preserved: false,
        preservedRef: null,
        commitSha,
        warning: `Could not push unpushed commits to preservation ref ${preservedRef}: ${pushMessage}`,
      };
    }

    if (input.recorder) {
      await input.recorder.recordOperation({
        phase: "worktree_cleanup",
        // paperclip:allow-git-push: display string for the preservation push above, not a push.
        command: formatCommandForDisplay("git", ["push", "origin", `${commitSha}:${preservedRef}`]),
        cwd: input.repoRoot,
        metadata: {
          workspacePath: input.workspacePath,
          branchName: input.branchName,
          issueIdentifier: input.issueIdentifier,
          cleanupAction: "preserve_unpushed_commits",
          commitSha,
          preservedRef,
        },
        run: async () => ({
          status: "succeeded",
          exitCode: 0,
          system:
            `Preserved unpushed commits as ${commitSha} before removing the worktree ` +
            `(recoverable from ${preservedRef})\n`,
        }),
      });
    }

    return { preserved: true, preservedRef, commitSha, warning: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      preserved: false,
      preservedRef: null,
      commitSha: null,
      warning: `Could not preserve unpushed commits in "${input.workspacePath}" before removal: ${message}`,
    };
  }
}

/**
 * Commits whatever is sitting uncommitted in a worktree before the worktree is destroyed.
 *
 * `git worktree remove --force` discards the working tree unconditionally, so a run that produced a
 * real diff but stopped before committing loses it with no warning. Committing first puts the work
 * in the base repo's object store, where two things keep it reachable: the follow-on `git branch -d`
 * is the *safe* delete and refuses an unmerged branch, and a `refs/paperclip/rescue/<workspaceId>`
 * ref covers the detached-HEAD and merged-branch cases where the branch alone would not.
 *
 * Preservation is best-effort by construction: every failure is returned as a warning and teardown
 * continues, because a worktree that cannot be cleaned up is a worse failure than a lost diff.
 */
async function preserveUncommittedWorktreeWork(input: {
  workspacePath: string;
  workspaceId: string;
  branchName: string | null;
  sourceIssueId: string | null;
  recorder?: WorkspaceOperationRecorder | null;
}): Promise<{ preserved: boolean; commitSha: string | null; warning: string | null }> {
  const notPreserved = { preserved: false, commitSha: null, warning: null } as const;
  try {
    const status = await runGit(["status", "--porcelain", "--untracked-files=all"], input.workspacePath);
    if (!status.trim()) return notPreserved;

    const rescueRef = `${RESCUE_REF_PREFIX}/${input.workspaceId}`;
    const message =
      `wip(paperclip): preserve uncommitted work from workspace ${input.workspaceId}` +
      `${input.sourceIssueId ? `\n\nIssue: ${input.sourceIssueId}` : ""}` +
      `\nRescue ref: ${rescueRef}` +
      "\n\nCommitted automatically before the worktree was removed. This is not a reviewed change.";

    await runGit(["add", "--all"], input.workspacePath);
    await runGit(
      [...RESCUE_COMMIT_IDENTITY, "commit", "--no-verify", "--message", message],
      input.workspacePath,
    );
    const commitSha = await runGit(["rev-parse", "HEAD"], input.workspacePath);
    await runGit(["update-ref", rescueRef, commitSha], input.workspacePath);
    await pruneExpiredRescueRefs(input.workspacePath);

    if (input.recorder) {
      await input.recorder.recordOperation({
        phase: "worktree_cleanup",
        command: formatCommandForDisplay("git", ["commit", "--all"]),
        cwd: input.workspacePath,
        metadata: {
          workspaceId: input.workspaceId,
          workspacePath: input.workspacePath,
          branchName: input.branchName,
          cleanupAction: "preserve_uncommitted_work",
          commitSha,
          rescueRef,
        },
        run: async () => ({
          status: "succeeded",
          exitCode: 0,
          system:
            `Preserved uncommitted work as ${commitSha} before removing the worktree ` +
            `(recoverable from ${rescueRef}${input.branchName ? ` or branch ${input.branchName}` : ""})\n`,
        }),
      });
    }

    return { preserved: true, commitSha, warning: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      preserved: false,
      commitSha: null,
      warning: `Could not preserve uncommitted work in "${input.workspacePath}" before removal: ${message}`,
    };
  }
}

function isGitSpawnEnoent(error: unknown): error is { code: string } {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}

export async function acquireGitWorktreeCleanupLock(worktreePath: string) {
  // A missing checkout has no index or ref lock to take. Spawning git with that
  // cwd throws `spawn <git> ENOENT` even when the binary exists. Treat the
  // checkout as already removed and let the caller prune the admin entry.
  const releasedLock = {
    releaseBranchRefLock: async () => {},
    release: async () => {},
  };
  if (!(await directoryExists(worktreePath))) {
    return releasedLock;
  }
  let branchRef: string | null;
  let rawLocks: Array<{ kind: "index" | "head" | "branch"; lockPath: string }>;
  try {
    branchRef = await runGit(["symbolic-ref", "--quiet", "HEAD"], worktreePath).catch(ifGitFails(() => null));
    rawLocks = await Promise.all([
      runGit(["rev-parse", "--git-path", "index.lock"], worktreePath)
        .then((lockPath) => ({ kind: "index" as const, lockPath })),
      runGit(["rev-parse", "--git-path", "HEAD.lock"], worktreePath)
        .then((lockPath) => ({ kind: "head" as const, lockPath })),
      ...(branchRef
        ? [runGit(["rev-parse", "--git-path", `${branchRef}.lock`], worktreePath)
            .then((lockPath) => ({ kind: "branch" as const, lockPath }))]
        : []),
    ]);
  } catch (error) {
    if (isGitSpawnEnoent(error) && !(await directoryExists(worktreePath))) {
      return releasedLock;
    }
    throw error;
  }
  const locks = [...new Map(rawLocks.map(({ kind, lockPath }) => {
    const resolvedLockPath = path.isAbsolute(lockPath)
      ? lockPath
      : path.resolve(worktreePath, lockPath);
    return [resolvedLockPath, { kind, lockPath: resolvedLockPath }];
  })).values()];
  const lockHandles: Array<{
    handle: fs.FileHandle;
    kind: "index" | "head" | "branch";
    lockPath: string;
  }> = [];

  async function releaseLocks(kind?: "branch") {
    for (let index = lockHandles.length - 1; index >= 0; index -= 1) {
      const lock = lockHandles[index];
      if (!lock || (kind && lock.kind !== kind)) continue;
      lockHandles.splice(index, 1);
      await lock.handle.close().catch(() => {});
      await fs.rm(lock.lockPath, { force: true }).catch(() => {});
    }
  }

  try {
    for (const lock of locks) {
      lockHandles.push({
        ...lock,
        handle: await fs.open(lock.lockPath, "wx", 0o600),
      });
    }
  } catch (error) {
    await releaseLocks();
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("git worktree cleanup lock is already held");
    }
    throw error;
  }

  return {
    // Branch deletion must acquire this native ref lock itself. Callers release
    // only that lock after the guarded worktree removal, while retaining the
    // index and HEAD locks until the whole cleanup transaction finishes.
    releaseBranchRefLock: () => releaseLocks("branch"),
    release: () => releaseLocks(),
  };
}

const BRANCH_DELETE_PREFIX = ".paperclip-branch-delete-";

async function deleteGitBranchAtVerifiedTip(input: {
  repoRoot: string;
  branchName: string;
  expectedHeadSha: string;
  recorder?: WorkspaceOperationRecorder | null;
  metadata: Record<string, unknown>;
}) {
  const commonDirRaw = await runGit(["rev-parse", "--git-common-dir"], input.repoRoot);
  const commonDir = path.isAbsolute(commonDirRaw)
    ? commonDirRaw
    : path.resolve(input.repoRoot, commonDirRaw);
  const ownerFolder = await ownerFolderOf(commonDir);
  for (const name of ownerFolder ? await fs.readdir(ownerFolder) : []) {
    const left = path.join(ownerFolder!, name);
    if (name.startsWith(BRANCH_DELETE_PREFIX) && Date.now() - ((await fs.stat(left).catch(() => null))?.mtimeMs ?? Date.now()) > 24 * 60 * 60 * 1000) await fs.rm(left, { recursive: true, force: true });
  }
  const detachedGitDir = await fs.mkdtemp(path.join(ownerFolder ?? os.tmpdir(), BRANCH_DELETE_PREFIX));
  const detachedWorktree = `${detachedGitDir}-worktree`;

  try {
    // `git branch -d` refuses branches checked out by another worktree and its
    // ref transaction fails if the tip changes concurrently. A detached HEAD
    // at the delivered SHA additionally lets squash/cross-branch deliveries
    // delete only the exact branch history that was verified before cleanup.
    await Promise.all([
      fs.writeFile(path.join(detachedGitDir, "HEAD"), `${input.expectedHeadSha}\n`, "utf8"),
      fs.writeFile(path.join(detachedGitDir, "commondir"), `${commonDir}\n`, "utf8"),
    ]);
    await recordGitOperation(input.recorder, {
      phase: "worktree_cleanup",
      args: [
        `--git-dir=${detachedGitDir}`,
        `--work-tree=${detachedWorktree}`,
        "branch",
        "-d",
        input.branchName,
      ],
      cwd: input.repoRoot,
      metadata: input.metadata,
      successMessage: `Deleted branch ${input.branchName}\n`,
      failureLabel: `git branch -d ${input.branchName}`,
    });
  } finally {
    await fs.rm(detachedGitDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Unregister one missing worktree path before a fresh checkout.
 *
 * `git worktree remove --force` on a path that is not on disk drops only that
 * registration. It does not prune other missing worktrees and it does not
 * touch a worktree whose directory still exists.
 */
export async function pruneStaleMissingWorktreeRegistration(input: {
  repoRoot: string;
  worktreePath: string;
}): Promise<boolean> {
  if (await directoryExists(input.worktreePath)) return false;
  const registered = await findRegisteredGitWorktreeByPath(input.repoRoot, input.worktreePath);
  if (!registered) return false;
  await runGit(["worktree", "remove", "--force", input.worktreePath], input.repoRoot);
  return true;
}

// Removes a git worktree artifact and returns a warning string when the removal
// did not fully succeed via git (or null on clean success). When the base-repo
// root no longer exists on disk, `git worktree remove` (which runs with
// `cwd: repoRoot`) would fail the spawn with `spawn git ENOENT` and the worktree
// would be stranded; in that case the worktree directory is removed directly
// instead. Delivery state is verified by the caller just before removal.
export async function removeGitWorktreeArtifact(input: {
  repoRoot: string;
  worktreePath: string;
  forceWorktreeRemoval?: boolean;
  recorder?: WorkspaceOperationRecorder | null;
  assertSafeToCleanup?: (() => Promise<void>) | null;
  metadata: {
    workspaceId: string;
    branchName: string | null;
  };
}): Promise<string | null> {
  const { repoRoot, worktreePath } = input;
  const force = input.forceWorktreeRemoval !== false;
  const metadata = {
    ...input.metadata,
    workspacePath: worktreePath,
    cleanupAction: "worktree_remove",
  };

  if (!(await directoryExists(worktreePath))) {
    if (!(await directoryExists(repoRoot))) return null;
    try {
      await input.assertSafeToCleanup?.();
      await recordGitOperation(input.recorder, {
        phase: "worktree_cleanup",
        args: ["worktree", "prune"],
        cwd: repoRoot,
        metadata: { ...metadata, cleanupAction: "worktree_prune" },
        successMessage: `Pruned missing git worktree ${worktreePath}\n`,
        failureLabel: "git worktree prune",
      });
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  if (!(await directoryExists(repoRoot))) {
    try {
      await input.assertSafeToCleanup?.();
      await fs.rm(worktreePath, { recursive: true, force: true });
      if (input.recorder) {
        await input.recorder.recordOperation({
          phase: "worktree_cleanup",
          command: `git worktree remove ${worktreePath} (base repo root missing)`,
          cwd: worktreePath,
          metadata: { ...metadata, removedDirectly: true },
          run: async () => ({
            status: "succeeded",
            exitCode: 0,
            system: `Base repo root "${repoRoot}" no longer exists; removed git worktree "${worktreePath}" directly.\n`,
          }),
        });
      }
      return `Base repo root "${repoRoot}" no longer exists; removed git worktree "${worktreePath}" directly.`;
    } catch (err) {
      return `Could not remove worktree "${worktreePath}" directly: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  try {
    await input.assertSafeToCleanup?.();
    await recordGitOperation(input.recorder, {
      phase: "worktree_cleanup",
      args: ["worktree", "remove", ...(force ? ["--force"] : []), worktreePath],
      cwd: repoRoot,
      metadata,
      successMessage: `Removed git worktree ${worktreePath}\n`,
      failureLabel: `git worktree remove ${worktreePath}`,
    });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function findGitMarkerEntry(root: string): Promise<string | null> {
  const rootMarker = path.join(root, ".git");
  if (await fs.lstat(rootMarker).then(() => true, () => false)) {
    return rootMarker;
  }
  const pending: string[] = [root];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.name === ".git") return entryPath;
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        pending.push(entryPath);
      }
    }
  }
  return null;
}

function isInsideLocalWorkspaceManagedRoot(candidate: string): boolean {
  const instanceRoot = resolvePaperclipInstanceRoot();
  if (["workspaces", "projects"].some((segment) => {
    const rel = path.relative(path.resolve(instanceRoot, segment), candidate);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  })) return true;
  // Summary cards keep their directory in the OS temp namespace. That namespace
  // is the only temp path this check admits.
  return isSummaryNonGitWorkspacePath(candidate);
}

export async function cleanupExecutionWorkspaceArtifacts(input: {
  workspace: {
    id: string;
    companyId: string;
    cwd: string | null;
    providerType: string;
    providerRef: string | null;
    branchName: string | null;
    repoUrl: string | null;
    baseRef: string | null;
    projectId: string | null;
    projectWorkspaceId: string | null;
    sourceIssueId: string | null;
    metadata?: Record<string, unknown> | null;
  };
  projectWorkspace?: {
    cwd: string | null;
    cleanupCommand: string | null;
  } | null;
  cleanupCommand?: string | null;
  teardownCommand?: string | null;
  recorder?: WorkspaceOperationRecorder | null;
  assertSafeToCleanup?: (() => Promise<void>) | null;
  db?: Db;
  beforeBranchDelete?: (() => Promise<void>) | null;
  expectedBranchHeadSha?: string | null;
  runCleanupCommands?: boolean;
  forceWorktreeRemoval?: boolean;
}) {
  if (input.workspace.providerType === "plugin") throw new Error("Managed workspace cleanup requires its storage plugin");
  if (readRemoteWorkspaceAuthority(input.workspace.metadata)) throw new Error("Remote workspace cleanup requires its sandbox lifecycle");
  const warnings: string[] = [];
  let summaryKept = false;
  const workspacePath = input.workspace.providerRef ?? input.workspace.cwd;
  if (workspacePath
    && (input.workspace.providerType === "git_worktree" || input.workspace.providerType === "local_fs")
    && (await permittedHostFolder(workspacePath, { companyId: input.workspace.companyId })) === null) {
    if (input.recorder) {
      await input.recorder.recordOperation({
        phase: "workspace_teardown",
        cwd: process.cwd(),
        metadata: { workspaceId: input.workspace.id, workspacePath, cleanupAction: "skip_unmanaged_folder", hostWorkspaceCommandSkipped: true },
        run: async () => ({ status: "skipped", system: "Skipped on this instance: workspace commands run inside the managed sandbox, not on the server host." }),
      });
    }
    return {
      cleanedPath: workspacePath,
      cleaned: true,
      warnings: [`Skipped cleanup for "${workspacePath}" because Paperclip does not manage it.`],
    };
  }
  const isolatedSource = await verifiedRecordedIsolatedRemoteSource(input.workspace);
  const repoRoot = input.workspace.providerType === "git_worktree" && workspacePath
    ? await resolveGitRepoRootForWorkspaceCleanup(
      workspacePath,
      isolatedSource ?? input.projectWorkspace?.cwd ?? null,
    )
    : null;
  const cleanupEnv = buildExecutionWorkspaceCleanupEnv({
    workspace: input.workspace,
    projectWorkspaceCwd: isolatedSource ?? input.projectWorkspace?.cwd ?? null,
  });
  // Callers can require the workspace to match an assessed snapshot before
  // cleanup begins. Destructive paths recheck immediately before removal.
  await input.assertSafeToCleanup?.();
  const nestedWorktrees = workspacePath ? await collectNestedRepositoryWorktrees(workspacePath).catch((err) => {
    throwIfRepositoryUnavailable(err);
    warnings.push(`Could not inspect nested repository worktrees: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }) : [];
  let worktreeInstancePointer: WorktreeInstancePointer | null = null;
  let expectedWorktreeInstanceId: string | null = null;
  if (input.workspace.providerType === "git_worktree" && workspacePath) {
    expectedWorktreeInstanceId = deriveWorktreeInstanceId(workspacePath);
    try {
      // Capture the pointer before custom cleanup commands can remove the repo-local env file.
      worktreeInstancePointer = await readWorktreeInstancePointer(workspacePath);
    } catch (err) {
      warnings.push(`Could not read worktree instance pointer: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Local-directory ownership keeps the historical createdByRuntime signal.
  // Git branch deletion additionally requires the version marker introduced
  // with branch-level ownership semantics. Unmarked legacy rows fail closed:
  // their worktrees are removable, but their branch refs are operator-owned.
  const createdByRuntime = input.workspace.metadata?.createdByRuntime === true;
  const branchCreatedByRuntime = isRuntimeOwnedGitBranch(input.workspace.metadata);
  const cleanupCommands = input.runCleanupCommands === false
    ? []
    : [
        input.cleanupCommand ?? null,
        input.projectWorkspace?.cleanupCommand ?? null,
        input.teardownCommand ?? null,
      ]
        .map((value) => asString(value, "").trim())
        .filter(Boolean);

  for (const command of cleanupCommands) {
    try {
      const resolvedCommand = repoRoot
        ? resolveRepoManagedWorkspaceCommand(command, repoRoot)
        : command;
      await recordWorkspaceCommandOperation(input.recorder, {
        phase: "workspace_teardown",
        whenRestricted: "skip",
        command,
        resolvedCommand,
        cwd: workspacePath ?? input.projectWorkspace?.cwd ?? process.cwd(),
        env: cleanupEnv,
        label: `Execution workspace cleanup command "${command}"`,
        metadata: {
          workspaceId: input.workspace.id,
          workspacePath,
          branchName: input.workspace.branchName,
          providerType: input.workspace.providerType,
          resolvedCommand: resolvedCommand === command ? null : resolvedCommand,
        },
        successMessage: `Completed cleanup command "${command}"\n`,
      });
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (worktreeInstancePointer && workspacePath && expectedWorktreeInstanceId) {
    try {
      const result = await cleanupWorktreeInstanceArtifacts({
        pointer: worktreeInstancePointer,
        workspaceId: input.workspace.id,
        workspacePath,
        expectedInstanceId: expectedWorktreeInstanceId,
        expectedInstanceRoot:
          typeof input.workspace.metadata?.[WORKTREE_INSTANCE_ROOT_METADATA_KEY] === "string"
            ? input.workspace.metadata[WORKTREE_INSTANCE_ROOT_METADATA_KEY]
            : null,
        recorder: input.recorder,
      });
      if (result.status === "refused") warnings.push(result.warning);
    } catch (err) {
      warnings.push(`Failed to clean worktree instance: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (input.workspace.providerType === "git_worktree" && workspacePath) {
    const worktreeExists = await directoryExists(workspacePath);
    if (worktreeExists) {
      // Runs regularly stop before committing; `worktree remove --force` below would discard that
      // work silently, so put it in the object store first.
      const preservation = await preserveUncommittedWorktreeWork({
        workspacePath,
        workspaceId: input.workspace.id,
        branchName: input.workspace.branchName,
        sourceIssueId: input.workspace.sourceIssueId,
        recorder: input.recorder,
      });
      if (preservation.warning) warnings.push(preservation.warning);

      if (!repoRoot) {
        warnings.push(`Could not resolve git repo root for "${workspacePath}".`);
      } else {
        const worktreeRemoveWarning = await removeGitWorktreeArtifact({
          repoRoot,
          worktreePath: workspacePath,
          forceWorktreeRemoval: input.forceWorktreeRemoval,
          recorder: input.recorder,
          assertSafeToCleanup: input.assertSafeToCleanup,
          metadata: {
            workspaceId: input.workspace.id,
            branchName: input.workspace.branchName,
          },
        });
        if (worktreeRemoveWarning) warnings.push(worktreeRemoveWarning);
      }
    } else if (repoRoot) {
      const worktreePruneWarning = await removeGitWorktreeArtifact({
        repoRoot,
        worktreePath: workspacePath,
        forceWorktreeRemoval: input.forceWorktreeRemoval,
        recorder: input.recorder,
        assertSafeToCleanup: input.assertSafeToCleanup,
        metadata: {
          workspaceId: input.workspace.id,
          branchName: input.workspace.branchName,
        },
      });
      if (worktreePruneWarning) warnings.push(worktreePruneWarning);
    }
    if (branchCreatedByRuntime && input.workspace.branchName) {
      if (!repoRoot) {
        warnings.push(`Could not resolve git repo root to delete branch "${input.workspace.branchName}".`);
      } else {
        try {
          await input.beforeBranchDelete?.();
          const metadata = {
            workspaceId: input.workspace.id,
            workspacePath,
            branchName: input.workspace.branchName,
            cleanupAction: "branch_delete",
          };
          if (input.expectedBranchHeadSha) {
            await deleteGitBranchAtVerifiedTip({
              repoRoot,
              branchName: input.workspace.branchName,
              expectedHeadSha: input.expectedBranchHeadSha,
              recorder: input.recorder,
              metadata,
            });
          } else {
            await recordGitOperation(input.recorder, {
              phase: "worktree_cleanup",
              args: ["branch", "-d", input.workspace.branchName],
              cwd: repoRoot,
              metadata,
              successMessage: `Deleted branch ${input.workspace.branchName}\n`,
              failureLabel: `git branch -d ${input.workspace.branchName}`,
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          warnings.push(`Skipped deleting branch "${input.workspace.branchName}": ${message}`);
        }
      }
    }
  } else if (input.workspace.providerType === "local_fs" && createdByRuntime && workspacePath) {
    const projectWorkspaceCwd = input.projectWorkspace?.cwd ? path.resolve(input.projectWorkspace.cwd) : null;
    const resolvedWorkspacePath = path.resolve(workspacePath);
    const containsProjectWorkspace = projectWorkspaceCwd
      ? (
          resolvedWorkspacePath === projectWorkspaceCwd ||
          projectWorkspaceCwd.startsWith(`${resolvedWorkspacePath}${path.sep}`)
        )
      : false;
    if (containsProjectWorkspace) {
      warnings.push(`Refusing to remove path "${workspacePath}" because it contains the project workspace.`);
    } else if (await directoryExists(resolvedWorkspacePath)) {
      let gitMarker: string | null = null;
      let scanError: string | null = null;
      try {
        gitMarker = await findGitMarkerEntry(resolvedWorkspacePath);
      } catch (err) {
        scanError = err instanceof Error ? err.message : String(err);
      }
      const managedNestedGitMarker = gitMarker && nestedWorktrees.some(worktree => path.resolve(gitMarker) === path.join(worktree.checkout, ".git"));
      if (scanError) {
        warnings.push(
          `Refusing to remove path "${workspacePath}" because the git repository safety scan failed: ${scanError}.`,
        );
      } else if (gitMarker === path.join(resolvedWorkspacePath, ".git")) {
        warnings.push(`Refusing to remove path "${workspacePath}" because it is a git repository.`);
      } else if (gitMarker && !managedNestedGitMarker) {
        warnings.push(
          `Refusing to remove path "${workspacePath}" because it contains a git repository at "${path.dirname(gitMarker)}".`,
        );
      } else if (
        isSummaryNonGitWorkspacePath(resolvedWorkspacePath)
          ? !(input.db != null && await summaryNonGitReclaimAllowed(input.workspace, input.db))
          : !managedNestedGitMarker && !isInsideLocalWorkspaceManagedRoot(resolvedWorkspacePath)
      ) {
        if (isSummaryNonGitWorkspacePath(resolvedWorkspacePath)) summaryKept = true;
        else warnings.push(
          `Refusing to remove path "${workspacePath}" because it is outside the runtime-managed local workspace roots.`,
        );
      } else {
        await input.assertSafeToCleanup?.();
        await fs.rm(resolvedWorkspacePath, { recursive: true, force: true });
        if (input.recorder) {
          await input.recorder.recordOperation({
            phase: "workspace_teardown",
            cwd: projectWorkspaceCwd ?? process.cwd(),
            metadata: {
              workspaceId: input.workspace.id,
              workspacePath: resolvedWorkspacePath,
              cleanupAction: "remove_local_fs",
            },
            run: async () => ({
              status: "succeeded",
              exitCode: 0,
              system: `Removed local workspace directory ${resolvedWorkspacePath}\n`,
            }),
          });
        }
      }
    }
  }

  // A local directory the runtime did not create is never removed here (operator-owned or
  // retained, such as an isolated task directory). Closing such a record has nothing left to
  // clean, so its surviving directory is the intended outcome, not a failed cleanup.
  const retainedByDesign = summaryKept || (input.workspace.providerType === "local_fs" && !createdByRuntime);
  const cleaned =
    !workspacePath ||
    retainedByDesign ||
    !(await directoryExists(workspacePath));
  if (cleaned) warnings.push(...await releaseNestedRepositoryWorktrees(nestedWorktrees));

  return {
    cleanedPath: workspacePath,
    cleaned,
    warnings,
  };
}

/** Directory plus row reclaim for a runtime-created summary workspace. Refuses anything else. */
export async function reclaimRuntimeCreatedSummaryWorkspace(
  db: Db,
  input: Parameters<typeof cleanupExecutionWorkspaceArtifacts>[0],
) {
  if (!(await summaryNonGitReclaimAllowed(input.workspace, db))) {
    return { cleaned: false, warnings: ["summary workspace reclaim refused"] };
  }
  const cleanup = await cleanupExecutionWorkspaceArtifacts({ ...input, db });
  if (cleanup.cleaned) await deleteReclaimedSummaryWorkspaceRow(db, input.workspace);
  return cleanup;
}

/**
 * Ports this process has handed to a starting runtime service but that no listener owns yet.
 * The kernel will happily hand the same ephemeral port to two concurrent `listen(0)` probes
 * once each probe socket closes, which is how two isolated workspaces starting at the same
 * moment ended up fighting over one port pair. Reserving the port for the duration of the
 * start makes concurrent allocations distinct.
 */
const inFlightAllocatedPorts = new Map<number, number>();
const PORT_RESERVATION_TTL_MS = 120_000;
const PORT_ALLOCATION_ATTEMPTS = 12;

export function resetRuntimeServicePortReservationsForTests() {
  inFlightAllocatedPorts.clear();
}

/** Test-only: the loopback ports an in-flight start still claims in-process. */
export function listRuntimeServicePortReservationsForTests() {
  return [...inFlightAllocatedPorts.keys()];
}

function reservePortIfFree(port: number, now = Date.now()): boolean {
  const heldUntil = inFlightAllocatedPorts.get(port);
  if (heldUntil !== undefined && heldUntil > now) return false;
  inFlightAllocatedPorts.set(port, now + PORT_RESERVATION_TTL_MS);
  return true;
}

/**
 * Claim the loopback port a start is about to bind. A configured port that reads free right now
 * can still be taken by a sibling workspace that is mid-start — neither has bound yet and
 * neither has a persisted row — so the claim is what makes the loser fail terminally here
 * instead of racing to bind and then hanging on a readiness probe it can never satisfy.
 * A start already holding the port from its own allocation must not be refused by itself.
 */
export function claimRuntimeServiceBindPort(bindPort: number, alreadyReservedPort: number | null) {
  if (bindPort === alreadyReservedPort) return true;
  return reservePortIfFree(bindPort);
}

function releasePortReservation(port: number | null | undefined) {
  if (typeof port !== "number") return;
  inFlightAllocatedPorts.delete(port);
}

async function probeEphemeralPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        if (!address || typeof address === "string") {
          reject(new Error("Failed to allocate port"));
          return;
        }
        resolve(address.port);
      });
    });
    server.on("error", reject);
  });
}

/**
 * Execution workspaces whose exclusive lease is still open.
 *
 * "Open" is deliberately generous — every non-archived, non-closed status
 * counts — because the reservation must outlive the *process*, not track it.
 * A lane that is stopped, torn down, and reported `removed` still owns its
 * pair until the workspace itself is released (PAP-17419).
 */
async function readActiveExecutionWorkspaceLeases(db: Db | undefined, companyId: string): Promise<Set<string>> {
  if (!db) return new Set<string>();
  const rows = await db
    .select({ id: executionWorkspaces.id })
    .from(executionWorkspaces)
    .where(
      and(
        eq(executionWorkspaces.companyId, companyId),
        inArray(executionWorkspaces.status, [...OPEN_EXECUTION_WORKSPACE_LEASE_STATUSES]),
        isNull(executionWorkspaces.closedAt),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

/**
 * Every reservation view the allocator must respect, merged into one ledger.
 *
 * This replaced a set-of-ports that only ever saw rows whose `exposure.state`
 * was not `removed`. That view could not represent the case that actually
 * broke: a leased workspace whose exposure had been torn down. See
 * `port-reservation.ts` for why the pair is re-derived from the `port` column.
 */
async function buildCompanyExposureReservationLedger(input: {
  db?: Db;
  companyId: string;
  brokerMappings?: BrokerMappingSnapshot[];
}): Promise<ExposureReservationLedger> {
  const inMemoryRuntimes: InMemoryExposureSnapshot[] = [];
  for (const record of runtimeServicesById.values()) {
    if (record.companyId !== input.companyId || !record.exposure) continue;
    inMemoryRuntimes.push({
      runtimeServiceId: record.id,
      executionWorkspaceId: record.executionWorkspaceId,
      projectWorkspaceId: record.projectWorkspaceId,
      issueId: record.issueId,
      ports: record.exposure.listeners.map((listener) => listener.targetPort),
    });
  }

  const persistedRows: PersistedExposureRowSnapshot[] = input.db
    ? (
      await input.db
        .select({
          id: workspaceRuntimeServices.id,
          status: workspaceRuntimeServices.status,
          port: workspaceRuntimeServices.port,
          exposure: workspaceRuntimeServices.exposure,
          executionWorkspaceId: workspaceRuntimeServices.executionWorkspaceId,
          projectWorkspaceId: workspaceRuntimeServices.projectWorkspaceId,
          issueId: workspaceRuntimeServices.issueId,
        })
        .from(workspaceRuntimeServices)
        .where(eq(workspaceRuntimeServices.companyId, input.companyId))
    ).map((row) => ({
      id: row.id,
      status: row.status,
      port: row.port,
      exposure: row.exposure,
      executionWorkspaceId: row.executionWorkspaceId,
      projectWorkspaceId: row.projectWorkspaceId,
      issueId: row.issueId,
    }))
    : [];

  return buildExposureReservationLedger({
    persistedRows,
    inMemoryRuntimes,
    brokerMappings: input.brokerMappings ?? [],
    quarantinedPorts: quarantinedRuntimeExposurePorts,
    activeExecutionWorkspaceIds: await readActiveExecutionWorkspaceLeases(input.db, input.companyId),
    inFlightClaimedPorts: exposurePortPairClaims.activePorts(),
  });
}

/**
 * Rows Paperclip reports stopped/removed whose reserved pair is still live on
 * the host or still mapped to someone else (PAP-17419 regression #3).
 *
 * The point is visibility. A false `stopped`/`removed` row used to be
 * indistinguishable from a genuinely released one, so the pair silently
 * returned to the free list and the next managed start collided with — or
 * adopted — an unrelated workspace's service. Surfacing it does not stop or
 * mutate the occupying service; that stays the owning issue's call.
 */
async function detectPersistedExposureReservationDrift(input: {
  rows: ReadonlyArray<{
    id: string;
    status: string;
    port: number | null;
    exposure: RuntimeExposureStatus | null;
    executionWorkspaceId: string | null;
    projectWorkspaceId: string | null;
    issueId: string | null;
  }>;
  ownedListeners: Awaited<ReturnType<BrokerClient["list"]>> | null;
}) {
  const snapshots: PersistedExposureRowSnapshot[] = input.rows.map((row) => ({
    id: row.id,
    status: row.status,
    port: row.port,
    exposure: row.exposure,
    executionWorkspaceId: row.executionWorkspaceId,
    projectWorkspaceId: row.projectWorkspaceId,
    issueId: row.issueId,
  }));

  // Probe only the ports dormant rows actually reserve; a startup sweep must not
  // walk the whole dedicated range.
  const candidatePorts = new Set<number>();
  for (const row of snapshots) {
    if (row.status !== "stopped" && row.status !== "failed" && row.exposure && row.exposure.state !== "removed") {
      continue;
    }
    for (const port of collectRowExposurePorts(row)) candidatePorts.add(port);
  }

  const livePorts = new Set<number>();
  for (const port of candidatePorts) {
    // "Not bindable" is the liveness signal the rest of this module already uses.
    const available = await workspaceRuntimeExposureDeps.isPortAvailable(port).catch(() => true);
    if (!available) livePorts.add(port);
  }

  return findExposureReservationDrift({
    persistedRows: snapshots,
    livePorts,
    listenerOwners: await readExposureListenerOwners([...livePorts]),
    brokerMappings: (input.ownedListeners ?? []).map((listener) => ({
      runtimeId: listener.runtimeId,
      port: listener.port,
    })),
  });
}

/** Paperclip-owned Serve mappings, or null when the broker cannot be read. */
async function readBrokerExposureMappings(): Promise<BrokerMappingSnapshot[] | null> {
  try {
    const owned = await workspaceRuntimeExposureDeps.broker.list();
    return owned.map((listener) => ({ runtimeId: listener.runtimeId, port: listener.port }));
  } catch {
    return null;
  }
}

/**
 * Resolve who owns the process listening on each of a pair's ports.
 *
 * A port with no listener is absent from the map; a port with a listener we
 * cannot attribute maps to `null`, which the mediator treats as a conflict.
 * Attribution goes through this process's own runtime records: a pid we did not
 * start is by definition not ours to adopt.
 */
async function readExposureListenerOwners(ports: number[]): Promise<Map<number, ExposureOwnerIdentity | null>> {
  const owners = new Map<number, ExposureOwnerIdentity | null>();
  for (const port of ports) {
    const ownerPid = await readLocalServicePortOwner(port).catch(() => null);
    if (!ownerPid) continue;
    let identity: ExposureOwnerIdentity | null = null;
    for (const record of runtimeServicesById.values()) {
      const recordPid = record.child?.pid ?? null;
      if (recordPid === null) continue;
      if (recordPid !== ownerPid && record.processGroupId !== ownerPid) continue;
      identity = {
        runtimeServiceId: record.id,
        executionWorkspaceId: record.executionWorkspaceId,
        projectWorkspaceId: record.projectWorkspaceId,
        issueId: record.issueId,
      };
      break;
    }
    owners.set(port, identity);
  }
  return owners;
}

async function allocateAndReserveExposure(input: {
  db?: Db;
  companyId: string;
  runtimeId: string;
  config: RuntimeExposureConfigInput;
  /** Identity claiming the pair; governs every ownership decision below. */
  claimant: ExposureOwnerIdentity;
  /** Port this runtime already used, preserved when it is still safe to use. */
  preferredAppPort?: number | null;
}): Promise<{ appPort: number; hmrPort: number; status: RuntimeExposureStatus; handle: string }> {
  const brokerMappings = await readBrokerExposureMappings();
  const ledger = await buildCompanyExposureReservationLedger({
    db: input.db,
    companyId: input.companyId,
    brokerMappings: brokerMappings ?? [],
  });
  // Serve mappings are checked as their own view, not folded into the ledger:
  // an unreadable broker must not silently downgrade to "no mapping exists".
  const serveMappingOwners = new Map<number, ExposureOwnerIdentity | null>();
  for (const mapping of brokerMappings ?? []) {
    serveMappingOwners.set(mapping.port, ledger.reservationByPort.get(mapping.port)?.owner ?? null);
  }

  // Reserve only what this claimant may NOT have. A leaseholder restarting its
  // own lane has to be offered its own pair back, or every restart would walk
  // the range and undo "keep existing runtime ports when safe" (PAP-17158).
  // Quarantined ports are withheld from everyone, including the owner.
  const reserved = new Set<number>();
  for (const [port, reservation] of ledger.reservationByPort) {
    if (reservation.source === "quarantine" || !isExposureAdoptionPermitted(reservation.owner, input.claimant)) {
      reserved.add(port);
    }
  }
  const retryable = new Set(["reservation_conflict", "manual_mapping_present", "quarantined"]);
  const claimed: Array<{ appPort: number; hmrPort: number }> = [];
  let preferredAppPort = input.preferredAppPort ?? null;
  try {
    while (true) {
      const pair = await allocateExposurePortPair({
        isPortAvailable: workspaceRuntimeExposureDeps.isPortAvailable,
        reserved,
        preferredAppPort,
        claimPair: (candidate) => exposurePortPairClaims.claim(candidate),
      });
      claimed.push(pair);

      // Complete mediation before the broker is asked for anything: persisted
      // reservations were already folded into `reserved`, so what remains is the
      // live host — the listener actually bound, and the Serve mapping actually
      // published. Either one belonging to a different execution workspace is
      // terminal, never an adoption.
      const conflict = findExposurePairConflict({
        pair,
        claimant: input.claimant,
        ledger,
        listenerOwners: await readExposureListenerOwners([pair.appPort, pair.hmrPort]),
        serveMappingOwners,
      });
      if (conflict) throw new ExposurePortOwnershipConflictError(conflict);

      const result = await reserveExposure(workspaceRuntimeExposureDeps, {
        runtimeId: input.runtimeId,
        config: input.config,
        appPort: pair.appPort,
      });
      if (result.handle) {
        // Keep this pair's claim; the caller releases it on stop/teardown.
        claimed.pop();
        return { appPort: pair.appPort, hmrPort: pair.hmrPort, status: result.status, handle: result.handle };
      }
      if (!result.status.lastError || !retryable.has(result.status.lastError)) {
        throw new Error(`HTTPS exposure reservation failed: ${result.status.lastError ?? "unknown broker error"}`);
      }
      reserved.add(pair.appPort);
      reserved.add(pair.hmrPort);
      // The preference lost its race with a conflicting/manual/quarantined
      // mapping; drop it so the retry scans instead of re-offering the same port.
      preferredAppPort = null;
    }
  } finally {
    // Every pair this call took but did not hand back — rejected candidates and
    // the in-flight pair on a thrown failure — goes back immediately. Leaving
    // them held would burn the range down over a retry storm.
    for (const pair of claimed) exposurePortPairClaims.release(pair);
  }
}

async function canBindRuntimePort(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") {
        resolve(false);
        return;
      }
      reject(error);
    });
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => {
        if (error) reject(error);
        else resolve(true);
      });
    });
  });
}

/**
 * True when a loopback listener is present on the port, read WITHOUT binding it.
 *
 * The readiness wait must never bind the exact port the guest is about to bind.
 * A probe `listen()` holds the port for the length of one bind/close, and if the
 * guest's own `listen()` lands in that window the guest fails with EADDRINUSE on
 * its assigned port. That self-inflicted race is the runtime exposure port flake
 * (a slow guest under load loses the race to the parent probe). A `/proc` read
 * carries the same "a listener appeared" signal with no bind. Where `/proc` is
 * absent (non-Linux dev hosts), fall back to the bind probe; those hosts do not
 * run the concurrent managed lanes that expose the race.
 */
async function hasLoopbackPortListener(port: number): Promise<boolean> {
  const facts = await readListenerBindFacts(port).catch(() => null);
  if (facts) return facts.present;
  return !(await canBindRuntimePort(port));
}

/**
 * True when one line of the failure text reports an EADDRINUSE bind conflict on
 * the given port.
 *
 * Node prints the failing bind on a single line, for example
 * `Error: listen EADDRINUSE: address already in use 127.0.0.1:42000`. The match
 * requires the EADDRINUSE marker and the port on the SAME line. So an
 * auxiliary-port conflict on one line cannot combine with an unrelated
 * assigned-port mention on a different, benign line and trigger a wrong
 * quarantine.
 *
 * Node formats a bind address as `host:port`, so the failing port always
 * follows a colon (for example `127.0.0.1:42000` or `:::42000`). The match
 * requires that colon and a full-number boundary. So a different port in the
 * same line cannot look like the assigned app or HMR port, and port 4200 never
 * matches `:42000`.
 */
function eaddrinuseTextNamesPort(text: string, port: number): boolean {
  const eaddrinusePattern = /EADDRINUSE|address already in use/i;
  const portPattern = new RegExp(`:${port}(?![0-9])`);
  return text
    .split(/\r?\n/)
    .some((line) => eaddrinusePattern.test(line) && portPattern.test(line));
}

/** Live host listener state for one assigned exposure port, read after a failure. */
export interface ExposurePortHostState {
  port: number;
  /** True when the failure text reports EADDRINUSE for this port on one line. */
  named: boolean;
  /** True when a real listener holds the port now (from /proc or lsof). */
  listenerPresent: boolean;
  /** The listener pid, or null when unknown. */
  ownerPid: number | null;
  /** The process group id of the listener owner, or null when unknown. */
  ownerProcessGroupId: number | null;
}

/**
 * Decide which assigned exposure ports a real host listener owns after a guest
 * start failure.
 *
 * The guest owns its own output, so an assigned-port EADDRINUSE line is a claim,
 * not proof. A managed guest can print a synthetic EADDRINUSE line for its
 * assigned port with no host listener behind it. A quarantine on that text alone
 * would drain the shared exposure-port pool across repeated starts. So a port
 * counts as a host collision only when all of the following hold:
 * - the failure text names the port with EADDRINUSE, and
 * - a real listener is present on the port now, and
 * - the listener owner is not the guest process the runtime just launched, nor a
 *   descendant of it.
 *
 * The runtime launches the guest as a shell process group leader, so the real dev
 * server usually binds the port from a descendant, not the shell pid itself. The
 * ownership test therefore matches the shell pid against both the owner pid and
 * the owner process group id. This is the same process-group attribution that
 * `isLocalServiceProcessOwnedBy` applies on the host platform. A raw pid equality
 * would treat a guest descendant as an external owner and quarantine a valid pair.
 *
 * An unknown owner with a present listener counts as a host owner: the /proc read
 * proves a listener, and a guest that lost its assigned port does not hold it.
 */
export function classifyExposureHostCollisions(input: {
  childPid: number | null;
  ports: ExposurePortHostState[];
}): { hostCollisionPorts: number[]; hostCollision: boolean } {
  const hostCollisionPorts: number[] = [];
  for (const state of input.ports) {
    const guestOwnsPort =
      input.childPid != null &&
      (state.ownerPid === input.childPid || state.ownerProcessGroupId === input.childPid);
    if (state.named && state.listenerPresent && !guestOwnsPort) {
      hostCollisionPorts.push(state.port);
    }
  }
  return { hostCollisionPorts, hostCollision: hostCollisionPorts.length > 0 };
}

async function readReservedRuntimePorts(input: {
  db?: Db;
  ports: number[];
  executionWorkspaceId: string | null;
}) {
  if (!input.db || input.ports.length === 0) return new Set<number>();
  const lowerBound = Math.min(...input.ports);
  const upperBound = Math.max(...input.ports);
  const otherWorkspaceCondition = input.executionWorkspaceId
    ? or(
        isNull(workspaceRuntimeServices.executionWorkspaceId),
        ne(workspaceRuntimeServices.executionWorkspaceId, input.executionWorkspaceId),
      )
    : undefined;
  const rows = await input.db
    .select({ port: workspaceRuntimeServices.port })
    .from(workspaceRuntimeServices)
    .where(
      and(
        inArray(workspaceRuntimeServices.status, [...ACTIVE_RUNTIME_PORT_RESERVATION_STATUSES]),
        gte(workspaceRuntimeServices.port, lowerBound),
        lte(workspaceRuntimeServices.port, upperBound),
        otherWorkspaceCondition,
      ),
    );
  return new Set(rows.flatMap((row) => row.port === null ? [] : [row.port]));
}

async function buildRuntimePortAllocationConflict(input: {
  db?: Db;
  companyId: string;
  executionWorkspaceId: string | null;
  preferredPort: number;
  attemptedPorts: number[];
}) {
  const conflictRows = input.db && input.attemptedPorts.length > 0
    ? await input.db
        .select({
          port: workspaceRuntimeServices.port,
          executionWorkspaceId: workspaceRuntimeServices.executionWorkspaceId,
          projectWorkspaceId: workspaceRuntimeServices.projectWorkspaceId,
        })
        .from(workspaceRuntimeServices)
        .where(
          and(
            eq(workspaceRuntimeServices.companyId, input.companyId),
            inArray(workspaceRuntimeServices.status, [...ACTIVE_RUNTIME_PORT_RESERVATION_STATUSES]),
            inArray(workspaceRuntimeServices.port, input.attemptedPorts),
            input.executionWorkspaceId
              ? or(
                  isNull(workspaceRuntimeServices.executionWorkspaceId),
                  ne(workspaceRuntimeServices.executionWorkspaceId, input.executionWorkspaceId),
                )
              : undefined,
          ),
        )
    : [];
  const attemptedRank = new Map(input.attemptedPorts.map((port, index) => [port, index]));
  const authorizedConflict = conflictRows
    .sort((left, right) =>
      (attemptedRank.get(left.port ?? -1) ?? Number.MAX_SAFE_INTEGER)
      - (attemptedRank.get(right.port ?? -1) ?? Number.MAX_SAFE_INTEGER))
    .find((row) => row.executionWorkspaceId || row.projectWorkspaceId) ?? null;
  const remediation =
    "Stop the conflicting managed service or configure a different preferred port, then retry the start.";

  return conflict(
    `No safe runtime service port is available in the bounded allocation range starting at ${input.preferredPort}.`,
    {
      code: "workspace_runtime_port_allocation_exhausted",
      port: input.preferredPort,
      attemptedPortCount: input.attemptedPorts.length,
      ...(authorizedConflict?.executionWorkspaceId
        ? { conflictingExecutionWorkspaceId: authorizedConflict.executionWorkspaceId }
        : {}),
      ...(authorizedConflict?.projectWorkspaceId
        ? { conflictingProjectWorkspaceId: authorizedConflict.projectWorkspaceId }
        : {}),
      remediation,
    },
  );
}

async function allocateIsolatedWorkspacePort(input: {
  db?: Db;
  companyId: string;
  executionWorkspaceId: string;
  preferredPort: number;
  stoppedPort: number | null;
  excludedPorts: ReadonlySet<number>;
}) {
  const lastPort = Math.min(
    65_535,
    input.preferredPort + WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS - 1,
  );
  const candidates: number[] = [];
  const addCandidate = (port: number | null) => {
    if (
      port === null
      || port < input.preferredPort
      || port > lastPort
      || input.excludedPorts.has(port)
      || candidates.includes(port)
    ) return;
    candidates.push(port);
  };
  addCandidate(input.stoppedPort);
  for (let port = input.preferredPort; port <= lastPort; port += 1) addCandidate(port);

  const reservedPorts = await readReservedRuntimePorts({
    db: input.db,
    ports: candidates,
    executionWorkspaceId: input.executionWorkspaceId,
  });
  for (const port of candidates) {
    if (reservedPorts.has(port)) continue;
    // Claim the candidate in-process before probing it: a sibling start that already holds it
    // has not persisted a row yet, so `reservedPorts` cannot see it and both lanes would
    // otherwise pick the same port (PAP-17249).
    if (!reservePortIfFree(port)) continue;
    if (await canBindRuntimePort(port)) return port;
    releasePortReservation(port);
  }
  const attemptedPorts = [
    ...input.excludedPorts,
    ...candidates,
  ].filter((port, index, ports) =>
    port >= input.preferredPort
    && port <= lastPort
    && ports.indexOf(port) === index);

  throw await buildRuntimePortAllocationConflict({
    db: input.db,
    companyId: input.companyId,
    executionWorkspaceId: input.executionWorkspaceId,
    preferredPort: input.preferredPort,
    attemptedPorts,
  });
}

/**
 * Allocate a loopback port that no other in-flight managed start already holds and that no
 * live process owns. Callers must {@link releasePortReservation} once the service either
 * reached a terminal state or bound the port itself.
 */
export async function allocateRuntimeServicePort(overrides?: {
  probe?: () => Promise<number>;
  portOwnerLookup?: (port: number) => Promise<number | null>;
}): Promise<number> {
  const probe = overrides?.probe ?? probeEphemeralPort;
  const portOwnerLookup = overrides?.portOwnerLookup ?? readLocalServicePortOwner;
  let lastCandidate: number | null = null;
  for (let attempt = 0; attempt < PORT_ALLOCATION_ATTEMPTS; attempt += 1) {
    const candidate = await probe();
    lastCandidate = candidate;
    // Never hand back a port inside the runtime exposure app-port range. The
    // reconciler classifies a persisted row by its port. A port in that range
    // marks the row as an exposure reservation, not a managed auto port. An auto
    // port from that range makes the reconciler read a stopped managed row as an
    // exposure reservation and report drift instead of the adoption. The kernel
    // can hand out an ephemeral port in that band, so skip the candidate here.
    if (isRuntimeExposureAppPort(candidate)) continue;
    if (!reservePortIfFree(candidate)) continue;
    const ownerPid = await portOwnerLookup(candidate);
    if (!ownerPid) return candidate;
    releasePortReservation(candidate);
  }
  throw new Error(
    `Could not allocate a free loopback port for a managed runtime service after ${PORT_ALLOCATION_ATTEMPTS} attempts`
      + `${lastCandidate ? ` (last candidate ${lastCandidate})` : ""}.`,
  );
}

function buildTemplateData(input: {
  workspace: RealizedExecutionWorkspace;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  adapterEnv: Record<string, string>;
  port: number | null;
}) {
  return {
    workspace: {
      cwd: input.workspace.cwd,
      branchName: input.workspace.branchName ?? "",
      worktreePath: input.workspace.worktreePath ?? "",
      repoUrl: input.workspace.repoUrl ?? "",
      repoRef: input.workspace.repoRef ?? "",
      env: input.adapterEnv,
    },
    issue: {
      id: input.issue?.id ?? "",
      identifier: input.issue?.identifier ?? "",
      title: input.issue?.title ?? "",
    },
    agent: {
      id: input.agent.id ?? "",
      name: input.agent.name,
    },
    port: input.port ?? "",
  };
}

function renderRuntimeServiceEnv(input: {
  envConfig: Record<string, unknown>;
  templateData: ReturnType<typeof buildTemplateData>;
}) {
  const rendered: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.envConfig)) {
    if (typeof value !== "string") continue;
    rendered[key] = renderTemplate(value, input.templateData);
  }
  return rendered;
}

function resolveRuntimeServiceReuseIdentity(input: {
  service: Record<string, unknown>;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  adapterEnv: Record<string, string>;
  scopeType: RuntimeServiceRef["scopeType"];
  scopeId: string | null;
}): {
  serviceName: string;
  lifecycle: RuntimeServiceRef["lifecycle"];
  command: string;
  serviceCwd: string;
  envConfig: Record<string, unknown>;
  envFingerprint: string;
  explicitPort: number;
  identityPort: number | null;
  reuseKey: string | null;
} {
  const serviceName = asString(input.service.name, "service");
  const lifecycle = asString(input.service.lifecycle, "shared") === "ephemeral" ? "ephemeral" : "shared";
  const command = asString(input.service.command, "");
  const serviceCwdTemplate = asString(input.service.cwd, ".");
  const portConfig = parseObject(input.service.port);
  const envConfig = parseObject(input.service.env);
  const explicitPort = asNumber(portConfig.value, asNumber(input.service.port, 0));
  const identityPort = explicitPort > 0 ? explicitPort : null;
  const templateData = buildTemplateData({
    workspace: input.workspace,
    agent: input.agent,
    issue: input.issue,
    adapterEnv: input.adapterEnv,
    port: identityPort,
  });
  const serviceCwd = resolveConfiguredPath(renderTemplate(serviceCwdTemplate, templateData), input.workspace.cwd);
  const renderedEnv = renderRuntimeServiceEnv({
    envConfig,
    templateData,
  });
  const envFingerprint = createHash("sha256").update(stableStringify(renderedEnv)).digest("hex");
  const reuseKey =
    lifecycle === "shared"
      ? createHash("sha256")
          .update(
            stableStringify({
              scopeType: input.scopeType,
              scopeId: input.scopeId,
              ...(input.scopeType === "run" && input.executionWorkspaceId
                ? { executionWorkspaceId: input.executionWorkspaceId } : {}),
              serviceName,
              command,
              cwd: serviceCwd,
              port: identityPort,
              env: renderedEnv,
              expose: input.service.expose ?? null,
            }),
          )
          .digest("hex")
      : null;

  return {
    serviceName,
    lifecycle,
    command,
    serviceCwd,
    envConfig,
    envFingerprint,
    explicitPort,
    identityPort,
    reuseKey,
  };
}

function resolveWorkspaceCommandExecution(input: {
  command: Record<string, unknown>;
  workspace: RealizedExecutionWorkspace;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  adapterEnv: Record<string, string>;
}) {
  const name =
    asString(input.command.name, "")
    || asString(input.command.label, "")
    || asString(input.command.title, "")
    || "workspace command";
  const command = asString(input.command.command, "");
  const templateData = buildTemplateData({
    workspace: input.workspace,
    agent: input.agent,
    issue: input.issue,
    adapterEnv: input.adapterEnv,
    port: null,
  });
  const cwd = resolveConfiguredPath(
    renderTemplate(asString(input.command.cwd, "."), templateData),
    input.workspace.cwd,
  );
  const env = {
    ...sanitizeRuntimeServiceBaseEnv(withoutServerEnvironmentMarker(process.env)),
    ...input.adapterEnv,
    ...renderRuntimeServiceEnv({
      envConfig: parseObject(input.command.env),
      templateData,
    }),
  } as Record<string, string>;

  return {
    name,
    command,
    cwd,
    env,
  };
}

export async function runWorkspaceJobForControl(input: {
  actor: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  command: Record<string, unknown>;
  adapterEnv?: Record<string, string>;
  recorder?: WorkspaceOperationRecorder | null;
  metadata?: Record<string, unknown> | null;
}) {
  const resolved = resolveWorkspaceCommandExecution({
    command: input.command,
    workspace: input.workspace,
    agent: input.actor,
    issue: input.issue,
    adapterEnv: input.adapterEnv ?? {},
  });
  if (!resolved.command) {
    throw unprocessable(`Workspace job "${resolved.name}" is missing command`);
  }

  await ensureServerWorkspaceLinksCurrent(resolved.cwd);
  try {
    return await recordWorkspaceCommandOperation(input.recorder, {
      phase: "workspace_provision",
      command: resolved.command,
      cwd: resolved.cwd,
      env: resolved.env,
      label: `Workspace job "${resolved.name}"`,
      metadata: {
        workspaceCommandKind: "job",
        workspaceCommandName: resolved.name,
        ...(input.metadata ?? {}),
      },
      successMessage: `Completed workspace job "${resolved.name}"\n`,
    });
  } catch (error) {
    // A job is an operator-authored command: a non-zero exit is its result, already recorded on
    // the operation, not a server fault.
    if (error instanceof WorkspaceCommandExitError) {
      throw unprocessable(error.message, { code: "workspace_job_failed", exitCode: error.exitCode });
    }
    throw error;
  }
}

function resolveServiceScopeId(input: {
  service: Record<string, unknown>;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  issue: ExecutionWorkspaceIssueRef | null;
  runId: string;
  agent: ExecutionWorkspaceAgentRef;
}): {
  scopeType: "project_workspace" | "execution_workspace" | "run" | "agent";
  scopeId: string | null;
} {
  const scopeTypeRaw = asString(input.service.reuseScope, input.service.lifecycle === "shared" ? "project_workspace" : "run");
  const scopeType =
    scopeTypeRaw === "project_workspace" ||
    scopeTypeRaw === "execution_workspace" ||
    scopeTypeRaw === "agent"
      ? scopeTypeRaw
      : "run";
  if (scopeType === "project_workspace") return { scopeType, scopeId: input.workspace.workspaceId ?? input.workspace.projectId };
  if (scopeType === "execution_workspace") {
    return { scopeType, scopeId: input.executionWorkspaceId ?? input.workspace.cwd };
  }
  if (scopeType === "agent") return { scopeType, scopeId: input.agent.id };
  return { scopeType: "run" as const, scopeId: input.runId };
}

function looksLikeWorkspaceDevServerCommand(command: string) {
  const normalized = command.trim().toLowerCase();
  if (!normalized) return false;
  return /(?:^|\s)(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?dev(?:\s|$)/.test(normalized);
}

export function resolveWorkspaceRuntimeReadinessTimeoutSec(service: Record<string, unknown>) {
  const readiness = parseObject(service.readiness);
  const explicitTimeoutSec = asNumber(readiness.timeoutSec, 0);
  if (explicitTimeoutSec > 0) {
    return Math.max(1, explicitTimeoutSec);
  }
  return looksLikeWorkspaceDevServerCommand(asString(service.command, "")) ? 90 : 30;
}

/**
 * Longest a single readiness probe may stay outstanding. Without this an unrelated process
 * that accepts the connection but never answers (exactly what a reallocated port produces)
 * parks `fetch` forever, the readiness deadline is never re-checked, and the managed start
 * never reaches a terminal state.
 */
export const RUNTIME_SERVICE_READINESS_PROBE_TIMEOUT_MS = 5_000;

// AbortSignal.timeout rejects with a TimeoutError DOMException; undici can also
// surface the abort as a plain AbortError. Naming the timeout in the message is
// the difference between "the service is slow" and "the port answered and then
// went silent", which is what a reallocated port looks like.
function isReadinessProbeTimeout(err: unknown) {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

export async function waitForRuntimeServiceReadiness(input: {
  service: Record<string, unknown>;
  serviceName?: string | null;
  command?: string | null;
  url: string | null;
  readinessUrl: string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}) {
  const readiness = parseObject(input.service.readiness);
  const readinessType = asString(readiness.type, "");
  const readinessTargetUrl = input.readinessUrl ?? input.url;
  if (readinessType !== "http" || !readinessTargetUrl) return;
  const readinessUrl = resolveRuntimeServiceHealthUrl(readinessTargetUrl, {
    serviceName: input.serviceName,
    command: input.command,
  });
  if (!readinessUrl) {
    throw new Error(`Readiness check failed: could not resolve health URL for ${input.url}`);
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now;
  const timeoutSec = resolveWorkspaceRuntimeReadinessTimeoutSec(input.service);
  const intervalMs = Math.max(100, asNumber(readiness.intervalMs, 500));
  // A probe needs enough budget left to mean anything. Clamping the per-probe
  // bound to the time remaining means an attempt starting a millisecond before
  // the deadline is aborted before the socket can answer, and then overwrites
  // the real diagnostic (`received HTTP 503`, a refused connection) with a
  // misleading `probe timed out after 1ms`. Give every probe after the first at
  // least one interval, and stop early rather than issue one that can only fail.
  const minProbeBudgetMs = Math.min(RUNTIME_SERVICE_READINESS_PROBE_TIMEOUT_MS, intervalMs);
  const startedAt = now();
  const deadline = startedAt + timeoutSec * 1000;
  let lastError = "service did not become ready";
  let probed = false;
  let lastCause: unknown;
  let probes = 0;
  let sawServiceFailure = false;
  while (now() < deadline) {
    const remainingMs = deadline - now();
    // When the readiness budget is what bounds this probe, aborting it only means we ran out of
    // time — it is not an observation about the service, so it must not replace one we already have.
    const boundedByDeadline = remainingMs <= RUNTIME_SERVICE_READINESS_PROBE_TIMEOUT_MS;
    const probeBudgetMs = Math.max(1, Math.min(RUNTIME_SERVICE_READINESS_PROBE_TIMEOUT_MS, remainingMs));
    if (probed && probeBudgetMs < minProbeBudgetMs) break;
    probed = true;
    let probeSignal: AbortSignal | undefined;
    probes += 1;
    try {
      probeSignal = AbortSignal.timeout(probeBudgetMs);
      const response = await fetchImpl(readinessUrl, { signal: probeSignal });
      if (response.ok) return;
      lastError = `received HTTP ${response.status}`;
      lastCause = undefined;
      sawServiceFailure = true;
    } catch (err) {
      const abortedByDeadline = Boolean(probeSignal?.aborted) && boundedByDeadline;
      if (!abortedByDeadline || !sawServiceFailure) {
        lastCause = err;
        lastError = isReadinessProbeTimeout(err)
          ? `probe timed out after ${probeBudgetMs}ms`
          : err instanceof Error
            ? err.message
            : String(err);
        // Node fetch hides connection errors behind "fetch failed". Retain the
        // transport cause so a refused port is distinguishable from a timeout.
        if (!isReadinessProbeTimeout(err) && err instanceof Error && err.cause instanceof Error) {
          lastError += `: ${err.cause.message}`;
        }
        sawServiceFailure = true;
      }
    }
    if (now() >= deadline) break;
    await delay(Math.min(intervalMs, Math.max(0, deadline - now())));
  }
  throw new Error(
    `Readiness check failed for ${readinessUrl}: ${lastError} (${probes} probes over ${now() - startedAt}ms)`,
    { cause: lastCause },
  );
}

async function waitForAllocatedPortBind(input: {
  service: Record<string, unknown>;
  port: number;
  child: ChildProcess;
}) {
  const deadline = Date.now() + resolveWorkspaceRuntimeReadinessTimeoutSec(input.service) * 1000;
  while (Date.now() < deadline) {
    if (input.child.exitCode !== null || input.child.signalCode !== null) {
      throw new Error("service process exited before binding its allocated port");
    }

    const ownerPid = await readLocalServicePortOwner(input.port);
    if (ownerPid) {
      const childPid = input.child.pid ?? null;
      if (!childPid || !(await isLocalServiceProcessOwnedBy(ownerPid, childPid))) {
        throw new RuntimeServicePortBindCollision(input.port);
      }
      // Require the same launched process group to retain ownership across a stability delay.
      // Cwd matching alone is insufficient because sibling services can share a workspace.
      await delay(250);
      if (input.child.exitCode !== null || input.child.signalCode !== null) {
        throw new Error("service process exited after losing its allocated port");
      }
      const stableOwnerPid = await readLocalServicePortOwner(input.port);
      if (!stableOwnerPid || !(await isLocalServiceProcessOwnedBy(stableOwnerPid, childPid))) {
        throw new RuntimeServicePortBindCollision(input.port);
      }
      return;
    }

    // A present listener proves only that some listener appeared. If listener ownership cannot
    // be attributed to this child after a stability delay, retry instead of accepting a sibling.
    // The presence read never binds the port, so it cannot steal the port from the child.
    if (await hasLoopbackPortListener(input.port)) {
      await delay(250);
      if (input.child.exitCode !== null || input.child.signalCode !== null) {
        throw new Error("service process exited after losing its allocated port");
      }
      const stableOwnerPid = await readLocalServicePortOwner(input.port);
      const childPid = input.child.pid ?? null;
      if (stableOwnerPid && childPid && await isLocalServiceProcessOwnedBy(stableOwnerPid, childPid)) return;
      throw new RuntimeServicePortBindCollision(input.port);
    }
    await delay(50);
  }
  throw new Error(`Runtime service did not bind allocated port ${input.port} before timeout`);
}

function isPaperclipDevRuntimeService(input: { serviceName?: string | null; command?: string | null }) {
  const serviceName = (input.serviceName ?? "").trim().toLowerCase();
  const command = (input.command ?? "").trim().toLowerCase();
  return (
    serviceName === "paperclip-dev"
    || serviceName === "paperclip-dev-once"
    || (command.includes("dev:once") && command.includes("tailscale-auth"))
  );
}

export const MANAGED_RUNTIME_PUBLIC_URL_ENV = "PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL";

const EXPLICIT_RUNTIME_ORIGIN_ENV_KEYS = [
  "PAPERCLIP_PUBLIC_URL",
  "PAPERCLIP_AUTH_PUBLIC_BASE_URL",
  "BETTER_AUTH_URL",
  "BETTER_AUTH_BASE_URL",
] as const;

function isLoopbackRuntimeHostname(hostname: string) {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized.endsWith(".localhost") || normalized === "::1") return true;
  if (net.isIP(normalized) !== 4) return false;
  const firstOctet = Number(normalized.split(".")[0]);
  return firstOctet === 127;
}

function managedRuntimeOriginError(serviceName: string, reason: string) {
  return new Error(
    `Runtime service "${serviceName}" cannot derive a browser-reachable OAuth callback origin: ${reason}. `
    + "Configure PAPERCLIP_PUBLIC_URL or BETTER_AUTH_URL for this service, or publish an HTTPS expose.urlTemplate "
    + "that the operator's browser can reach (loopback HTTP is also supported).",
  );
}

type TrustedRuntimeHostnameBoundary =
  | { exactHostname: string; hostnameSuffix?: never }
  | { exactHostname?: never; hostnameSuffix: string };

function trustedRuntimeHostnameBoundary(
  urlTemplate: string | null | undefined,
): TrustedRuntimeHostnameBoundary | null {
  if (!urlTemplate?.trim()) return null;
  let markerIndex = 0;
  const markerPrefix = "paperclip-runtime-template-";
  const safeTemplate = urlTemplate.replace(
    /{{\s*([a-zA-Z0-9_.-]+)\s*}}/g,
    (_match, path: string) => path === "port" ? "443" : `${markerPrefix}${markerIndex++}`,
  );
  let parsed: URL;
  try {
    parsed = new URL(safeTemplate);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  const hostname = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const markers = [...hostname.matchAll(/paperclip-runtime-template-\d+/g)];
  const lastMarker = markers.at(-1);
  if (!lastMarker || lastMarker.index === undefined) {
    return hostname ? { exactHostname: hostname } : null;
  }

  const hostnameSuffix = hostname.slice(lastMarker.index + lastMarker[0].length);
  // A dynamic non-loopback hostname needs at least a stable two-label domain
  // after the final interpolation. This binds rendered branch/workspace values
  // to the operator-configured domain instead of trusting URL parsing alone.
  if (!hostnameSuffix.startsWith(".") || !hostnameSuffix.slice(1).includes(".")) return null;
  return { hostnameSuffix };
}

/**
 * Resolve the low-priority public URL hint injected into a managed Paperclip dev
 * service. Explicit operator origin settings are deliberately left untouched.
 */
export function resolveManagedPaperclipRuntimePublicOrigin(input: {
  serviceName: string;
  command: string;
  environment: Record<string, string>;
  exposedUrl: string | null;
  exposedUrlTemplate?: string | null;
}) {
  if (!isPaperclipDevRuntimeService(input)) return null;
  if (EXPLICIT_RUNTIME_ORIGIN_ENV_KEYS.some((key) => input.environment[key]?.trim())) return null;
  if (!input.exposedUrl) {
    throw managedRuntimeOriginError(input.serviceName, "the managed service does not report an exposed URL");
  }

  let parsed: URL;
  try {
    parsed = new URL(input.exposedUrl);
  } catch {
    throw managedRuntimeOriginError(input.serviceName, "the managed service reports an invalid exposed URL");
  }

  if (parsed.username || parsed.password) {
    throw managedRuntimeOriginError(input.serviceName, "the exposed URL contains credentials");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw managedRuntimeOriginError(input.serviceName, "the exposed URL must use HTTP or HTTPS");
  }

  const hostname = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const loopback = isLoopbackRuntimeHostname(hostname);
  if (!hostname || hostname === "0.0.0.0" || hostname === "::") {
    throw managedRuntimeOriginError(input.serviceName, "the exposed URL uses a bind-only hostname");
  }
  if (
    !loopback
    && (
      (!hostname.includes(".") && net.isIP(hostname) === 0)
      || hostname.endsWith(".invalid")
      || hostname.endsWith(".test")
      || hostname.endsWith(".internal")
      || hostname.endsWith(".localdomain")
      || hostname === "example.com"
      || hostname.endsWith(".example.com")
      || hostname === "example.net"
      || hostname.endsWith(".example.net")
      || hostname === "example.org"
      || hostname.endsWith(".example.org")
    )
  ) {
    throw managedRuntimeOriginError(
      input.serviceName,
      `the exposed hostname "${hostname}" is internal-only or non-resolvable from a normal browser`,
    );
  }
  if (!loopback && parsed.protocol !== "https:") {
    throw managedRuntimeOriginError(input.serviceName, "non-loopback OAuth callbacks require HTTPS");
  }
  if (!loopback) {
    const boundary = trustedRuntimeHostnameBoundary(input.exposedUrlTemplate);
    if (!boundary) {
      throw managedRuntimeOriginError(
        input.serviceName,
        "the exposed URL template does not define a stable hostname boundary",
      );
    }
    const withinBoundary = "exactHostname" in boundary
      ? hostname === boundary.exactHostname
      : hostname.length > boundary.hostnameSuffix.length && hostname.endsWith(boundary.hostnameSuffix);
    if (!withinBoundary) {
      throw managedRuntimeOriginError(
        input.serviceName,
        `the exposed hostname "${hostname}" is outside the hostname boundary configured by expose.urlTemplate`,
      );
    }
  }

  return parsed.origin;
}

function resolveRuntimeServiceHealthUrl(
  url: string | null,
  input?: { serviceName?: string | null; command?: string | null },
) {
  if (!url || !isPaperclipDevRuntimeService(input ?? {})) return url;
  try {
    const parsed = new URL(url);
    if (parsed.pathname === "/" || parsed.pathname === "") {
      parsed.pathname = "/api/health";
      parsed.search = "";
      parsed.hash = "";
      return parsed.toString();
    }
  } catch {
    return url;
  }
  return url;
}

type RuntimeServiceHealthProbeInput = {
  db?: Db;
  serviceName?: string | null;
  command?: string | null;
  provider?: string | null;
  port?: number | null;
  /**
   * Workspace identity, when the caller knows it. Supplying all three upgrades
   * the probe from "the port answered with status ok" to the full protected
   * readiness contract, which is what stops a relocated port or a half-restored
   * clone from masquerading as healthy (PAP-17572).
   */
  cwd?: string | null;
  executionWorkspaceId?: string | null;
  companyId?: string | null;
};

/**
 * Whether a managed workspace runtime satisfies the *user* readiness contract.
 *
 * Returns null when this service is not an identity-resolvable managed workspace
 * runtime, so non-workspace services keep their existing behavior.
 *
 * For a workspace runtime this *replaces* the semantic transport check rather
 * than adding to it. The probe reads the same `/api/health` response the legacy
 * check read, so every legacy verdict is already implied: reaching
 * `readiness_missing` means the response was `200` with `status: ok` (exactly
 * what the legacy check asserted), and every other rejection means it was not.
 * Stacking a second request on top would double the latency of every reuse
 * decision for no extra information.
 */
async function probeManagedWorkspaceRuntimeReadiness(
  healthUrl: string,
  input: RuntimeServiceHealthProbeInput,
): Promise<boolean | null> {
  if (!isPaperclipDevRuntimeService(input)) return null;
  const identity = resolveManagedWorkspaceIdentity({
    workspaceCwd: input.cwd ?? null,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    companyId: input.companyId ?? null,
  });
  if (!identity) return null;

  const result = await probeManagedWorkspaceReadiness({ healthUrl, identity });
  const verified = !result.ok
    ? result
    : input.db
      ? await probeManagedWorkspaceHandoffSubjects({ db: input.db, healthUrl, identity })
      : {
          ok: false as const,
          reason: "not_ready" as const,
          readiness: result.readiness,
          detail: "control-plane database is unavailable for User identity verification",
        };
  if (verified.ok) return true;
  logManagedWorkspaceReadinessRejection({
    executionWorkspaceId: identity.executionWorkspaceId,
    healthUrl,
    result: verified,
  });
  // A guest that does not implement the readiness contract yet is not evidence of
  // an unhealthy clone; it is only evidence that the contract cannot be checked.
  return !shouldBlockPublicationOnReadiness(verified);
}

async function isRuntimeServiceUrlHealthy(
  url: string | null,
  input?: RuntimeServiceHealthProbeInput,
) {
  const localProbeUrl = input?.provider === "local_process" && input.port && isPaperclipDevRuntimeService(input)
    ? `http://127.0.0.1:${input.port}`
    : null;
  const probeUrl = localProbeUrl ?? url;
  if (!probeUrl) return true;
  const healthUrl = resolveRuntimeServiceHealthUrl(probeUrl, input);
  if (!healthUrl) return false;

  const readiness = await probeManagedWorkspaceRuntimeReadiness(healthUrl, input ?? {});
  if (readiness !== null) return readiness;

  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(2_000) });
    if (!response.ok) return false;
    if (!isPaperclipDevRuntimeService(input ?? {})) return true;
    const payload = await response.json().catch(() => null) as { status?: unknown } | null;
    return payload?.status === "ok";
  } catch {
    return false;
  }
}

function toPersistedWorkspaceRuntimeService(record: RuntimeServiceRecord): typeof workspaceRuntimeServices.$inferInsert {
  return {
    id: record.id,
    companyId: record.companyId,
    projectId: record.projectId,
    projectWorkspaceId: record.projectWorkspaceId,
    executionWorkspaceId: record.executionWorkspaceId,
    issueId: record.issueId,
    scopeType: record.scopeType,
    scopeId: record.scopeId,
    serviceName: record.serviceName,
    status: record.status,
    lifecycle: record.lifecycle,
    reuseKey: record.reuseKey,
    command: record.command,
    cwd: record.cwd,
    port: record.port,
    url: record.url,
    provider: record.provider,
    providerRef: record.providerRef,
    ownerAgentId: record.ownerAgentId,
    startedByRunId: record.startedByRunId,
    lastUsedAt: new Date(record.lastUsedAt),
    startedAt: new Date(record.startedAt),
    stoppedAt: record.stoppedAt ? new Date(record.stoppedAt) : null,
    stopPolicy: record.stopPolicy,
    exposure: record.exposure,
    exposureHandle: record.exposureHandle,
    backendUrl: record.backendUrl,
    healthStatus: record.healthStatus,
    updatedAt: new Date(),
  };
}

async function persistRuntimeServiceRecord(db: Db | undefined, record: RuntimeServiceRecord) {
  if (!db) return;
  const values = toPersistedWorkspaceRuntimeService(record);
  await db
    .insert(workspaceRuntimeServices)
    .values(values)
    .onConflictDoUpdate({
      target: workspaceRuntimeServices.id,
      set: {
        projectId: values.projectId,
        projectWorkspaceId: values.projectWorkspaceId,
        executionWorkspaceId: values.executionWorkspaceId,
        issueId: values.issueId,
        scopeType: values.scopeType,
        scopeId: values.scopeId,
        serviceName: values.serviceName,
        status: values.status,
        lifecycle: values.lifecycle,
        reuseKey: values.reuseKey,
        command: values.command,
        cwd: values.cwd,
        port: values.port,
        url: values.url,
        provider: values.provider,
        providerRef: values.providerRef,
        ownerAgentId: values.ownerAgentId,
        startedByRunId: values.startedByRunId,
        lastUsedAt: values.lastUsedAt,
        startedAt: values.startedAt,
        stoppedAt: values.stoppedAt,
        stopPolicy: values.stopPolicy,
        exposure: values.exposure,
        exposureHandle: values.exposureHandle,
        backendUrl: values.backendUrl,
        healthStatus: values.healthStatus,
        updatedAt: values.updatedAt,
      },
    });
}

async function findStoppedRuntimeServiceReuseCandidate(input: {
  db?: Db;
  companyId: string;
  reuseKey: string | null;
  serviceName: string;
  command: string;
  cwd: string;
  scopeType: RuntimeServiceRef["scopeType"];
  scopeId: string | null;
}): Promise<StoppedRuntimeServiceReuseCandidate | null> {
  if (!input.db) return null;
  if (input.reuseKey) {
    const row = await input.db
      .select({
        id: workspaceRuntimeServices.id,
        port: workspaceRuntimeServices.port,
      })
      .from(workspaceRuntimeServices)
      .where(
        and(
          eq(workspaceRuntimeServices.companyId, input.companyId),
          eq(workspaceRuntimeServices.reuseKey, input.reuseKey),
          eq(workspaceRuntimeServices.provider, "local_process"),
          eq(workspaceRuntimeServices.status, "stopped"),
        ),
      )
      .orderBy(desc(workspaceRuntimeServices.updatedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (row) return row;
  }

  const scopeIdCondition = input.scopeId === null
    ? isNull(workspaceRuntimeServices.scopeId)
    : eq(workspaceRuntimeServices.scopeId, input.scopeId);
  const row = await input.db
    .select({
      id: workspaceRuntimeServices.id,
      port: workspaceRuntimeServices.port,
    })
    .from(workspaceRuntimeServices)
    .where(
      and(
        eq(workspaceRuntimeServices.companyId, input.companyId),
        eq(workspaceRuntimeServices.provider, "local_process"),
        eq(workspaceRuntimeServices.status, "stopped"),
        eq(workspaceRuntimeServices.scopeType, input.scopeType),
        scopeIdCondition,
        eq(workspaceRuntimeServices.serviceName, input.serviceName),
        eq(workspaceRuntimeServices.command, input.command),
        eq(workspaceRuntimeServices.cwd, input.cwd),
      ),
    )
    .orderBy(desc(workspaceRuntimeServices.updatedAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);

  return row ?? null;
}

function clearIdleTimer(record: RuntimeServiceRecord) {
  if (!record.idleTimer) return;
  clearTimeout(record.idleTimer);
  record.idleTimer = null;
}

export function normalizeAdapterManagedRuntimeServices(input: {
  adapterType: string;
  runId: string;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  reports: AdapterRuntimeServiceReport[];
  now?: Date;
}): RuntimeServiceRef[] {
  const nowIso = (input.now ?? new Date()).toISOString();
  return input.reports.map((report) => {
    const scopeType = report.scopeType ?? "run";
    const scopeId =
      report.scopeId ??
      (scopeType === "project_workspace"
        ? input.workspace.workspaceId
        : scopeType === "execution_workspace"
          ? input.executionWorkspaceId ?? input.workspace.cwd
          : scopeType === "agent"
            ? input.agent.id
            : input.runId) ??
      null;
    const serviceName = asString(report.serviceName, "").trim() || "service";
    const status = report.status ?? "running";
    const lifecycle = report.lifecycle ?? "ephemeral";
    const healthStatus =
      report.healthStatus ??
      (status === "running" ? "healthy" : status === "failed" ? "unhealthy" : "unknown");
    return {
      id: stableRuntimeServiceId({
        adapterType: input.adapterType,
        runId: input.runId,
        scopeType,
        scopeId,
        serviceName,
        reportId: report.id ?? null,
        providerRef: report.providerRef ?? null,
        reuseKey: report.reuseKey ?? null,
      }),
      companyId: input.agent.companyId,
      projectId: report.projectId ?? input.workspace.projectId,
      projectWorkspaceId: report.projectWorkspaceId ?? input.workspace.workspaceId,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      issueId: report.issueId ?? input.issue?.id ?? null,
      serviceName,
      status,
      lifecycle,
      scopeType,
      scopeId,
      reuseKey: report.reuseKey ?? null,
      command: report.command ?? null,
      cwd: report.cwd ?? null,
      port: report.port ?? null,
      url: report.url ?? null,
      provider: "adapter_managed",
      providerRef: report.providerRef ?? null,
      ownerAgentId: report.ownerAgentId ?? input.agent.id ?? null,
      startedByRunId: input.runId,
      lastUsedAt: nowIso,
      startedAt: nowIso,
      stoppedAt: status === "running" || status === "starting" ? null : nowIso,
      stopPolicy: report.stopPolicy ?? null,
      healthStatus,
      exposure: null,
      reused: false,
    };
  });
}

type StartLocalRuntimeServiceInput = {
  db?: Db;
  runId: string;
  leaseRunId?: string | null;
  startedByRunId?: string | null;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  adapterEnv: Record<string, string>;
  service: Record<string, unknown>;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  runtimeProvisionCommand?: string | null;
  runtimeProvisionKind?: RuntimeProvisionKind | null;
  recorder?: WorkspaceOperationRecorder | null;
  provisionCoordinator?: RuntimeProvisionCoordinator;
  preparedProvisioningRecord?: RuntimeServiceRecord | null;
  runtimeServiceId?: string;
  allowFixedPortFallback?: boolean;
  excludedPorts?: ReadonlySet<number>;
  reuseKey: string | null;
  scopeType: "project_workspace" | "execution_workspace" | "run" | "agent";
  scopeId: string | null;
  assertRecordedCheckoutBranch?: boolean;
};

type RuntimeProvisionCoordinator = {
  promise: Promise<void> | null;
};

function createRuntimeProvisionCoordinator(): RuntimeProvisionCoordinator {
  return { promise: null };
}

function readRuntimeProvisionCommand(config: Record<string, unknown>) {
  const workspaceStrategy = parseObject(config.workspaceStrategy);
  return asString(
    config.runtimeProvisionCommand,
    asString(workspaceStrategy.runtimeProvisionCommand, ""),
  ).trim();
}

const BUILTIN_WORKSPACE_SEED_COMMAND = "bash ./scripts/provision-worktree-runtime.sh";

// SUP-15609: an env-only deployment (no on-disk instance config anywhere) has
// nothing to clone a seed from. The runtime seed script records this intentional
// skip as a durable marker instead of a verified seed manifest, which can never
// exist without a source. The marker is accepted seed evidence exactly where a
// verified manifest would be, and nowhere else.
//
// SUP-14087: the built-in seed command runs as this server's uid, and
// provision-worktree-runtime.sh works in the state directory that uid resolves
// (`.paperclip/uid-<uid>/` when it holds an `.env`, else `.paperclip/`).
// `resolveWorktreeStateDir` applies the same rule, so the provisioning decision,
// the provisioner and the seed evidence read one manifest and one skip marker
// in one directory. Another uid's scoped state belongs to that uid and is never
// evidence here.
const NO_SOURCE_SEED_SKIP_MARKER = "seed-skip-no-source";

/**
 * What a v3 initialization manifest in `stateDir` must be verified for: the
 * instance the worktree runs as (its state `.env`), a revision of this server
 * build's migration lineage, and the initialization key in the same state
 * directory. This server never reads the worktree's own migration files,
 * which that worktree controls.
 */
function expectWorktreeInitialization(stateDir: string): WorktreeInitializationExpectation {
  return {
    targetInstanceId: readWorktreeStateInstanceId(stateDir),
    schema: resolveWorktreeSchemaLineage(MIGRATIONS_FOLDER),
    bindingKey: readWorktreeInitializationKey(stateDir),
  };
}

type RuntimeProvisionKind = "workspace_seed" | "runtime_dependencies";

export function readWorkspaceSeedOperationEvidence(worktreePath: string): {
  verified: boolean;
  error: string | null;
  metadata: Record<string, unknown>;
} {
  const stateDir = resolveWorktreeStateDir(worktreePath);
  const manifestRead = readWorktreeStateManifest(
    path.join(stateDir, "seed-manifest.json"),
    expectWorktreeInitialization(stateDir),
  );
  if (manifestRead.kind === "initialization") {
    // A verified fresh initialization has nothing to seed: it is complete
    // evidence for this worktree, and it never selects a clone source.
    return {
      verified: true,
      error: null,
      metadata: {
        provisionKind: "workspace_seed",
        seedState: "verified",
        seedPhase: "complete",
        seedFailurePhase: null,
        initializationProfile: manifestRead.manifest.profile,
      },
    };
  }
  if (manifestRead.kind === "legacy-seed") {
    const manifest = manifestRead.manifest;
    const state = typeof manifest.state === "string" ? manifest.state : "unknown";
    const phase = typeof manifest.phase === "string" ? manifest.phase : null;
    const verified = isVerifiedWorktreeSeedManifest(manifest);
    return {
      verified,
      error: verified
        ? null
        : phase
          ? `Workspace seed command returned without a verified manifest (state: ${state}, phase: ${phase}).`
          : `Workspace seed command returned without a verified manifest (state: ${state}).`,
      metadata: {
        provisionKind: "workspace_seed",
        seedState: state,
        seedPhase: phase,
        seedFailurePhase: state === "failed" ? phase : null,
      },
    };
  }
  // A recorded no-source skip counts only when this directory holds no
  // manifest at all. A refused manifest, or one behind a linked state
  // directory, always wins over the marker.
  if (manifestRead.kind === "absent" && existsSync(path.join(stateDir, NO_SOURCE_SEED_SKIP_MARKER))) {
    return {
      verified: true,
      error: null,
      metadata: {
        provisionKind: "workspace_seed",
        seedState: "skipped-no-source",
        seedPhase: null,
        seedFailurePhase: null,
        seedSkippedNoSource: true,
      },
    };
  }
  return {
    verified: false,
    error: manifestRead.kind === "refused"
      ? `Workspace seed command returned without a readable seed manifest. ${manifestRead.message}`
      : "Workspace seed command returned without a readable seed manifest.",
    metadata: {
      provisionKind: "workspace_seed",
      seedState: manifestRead.kind === "refused" ? "unreadable" : "absent",
      seedPhase: null,
      seedFailurePhase: "seed_manifest_unreadable",
    },
  };
}

export function resolveRuntimeProvisionCommand(input: {
  config: Record<string, unknown>;
  workspace: RealizedExecutionWorkspace;
}) {
  const configuredCommand = readRuntimeProvisionCommand(input.config);
  if (configuredCommand) return configuredCommand;

  if (input.workspace.strategy !== "git_worktree") return "";

  if (existsSync(path.join(input.workspace.cwd, ".paperclip", "seed-empty"))) return "";
  const provisionScript = path.join(
    input.workspace.baseCwd,
    "scripts",
    "provision-worktree-runtime.sh",
  );
  if (!existsSync(provisionScript)) {
    return "";
  }

  // SUP-14087: only the state directory this server's uid resolves decides,
  // because that is where the built-in seed command works (see
  // NO_SOURCE_SEED_SKIP_MARKER). Another uid's scoped manifest or markers never
  // select or skip the command, so a refusal there cannot start a seed command
  // that checks a different directory.
  const stateDir = resolveWorktreeStateDir(input.workspace.cwd);
  const scoped = stateDir !== path.resolve(input.workspace.cwd, ".paperclip");
  const manifest = readWorktreeSeedManifestStatus(
    path.join(stateDir, "seed-manifest.json"),
    expectWorktreeInitialization(stateDir),
  );
  if (manifest.kind === "verified") return "";
  // The provisioner reads this same manifest and fails fast on a refused one
  // with the reason, without a reseed, so a skip marker never hides a refusal.
  if (manifest.kind === "refused") return BUILTIN_WORKSPACE_SEED_COMMAND;

  // SUP-15609: a recorded no-source skip has no database to seed; the marker is
  // the completion evidence of its state directory.
  const skipRecorded = existsSync(path.join(stateDir, NO_SOURCE_SEED_SKIP_MARKER));
  if (!scoped) return skipRecorded ? "" : BUILTIN_WORKSPACE_SEED_COMMAND;

  // Scoped state is marker-based (a scoped dir provisioned before the manifest
  // landed has markers only): it needs seeding for an incomplete manifest, or
  // while seed-pending has no sibling seed-complete.
  if (manifest.kind === "incomplete") return BUILTIN_WORKSPACE_SEED_COMMAND;
  if (skipRecorded) return "";
  return existsSync(path.join(stateDir, "seed-pending")) && !existsSync(path.join(stateDir, "seed-complete"))
    ? BUILTIN_WORKSPACE_SEED_COMMAND
    : "";
}

function resolveRuntimeProvision(input: {
  config: Record<string, unknown>;
  workspace: RealizedExecutionWorkspace;
}): { command: string; kind: RuntimeProvisionKind | null } {
  const command = resolveRuntimeProvisionCommand(input);
  if (!command) return { command, kind: null };
  return {
    command,
    kind: readRuntimeProvisionCommand(input.config)
      ? "runtime_dependencies"
      : "workspace_seed",
  };
}

function runtimeProvisionWorkspaceKey(input: StartLocalRuntimeServiceInput) {
  return input.executionWorkspaceId
    ? `execution-workspace:${input.executionWorkspaceId}`
    : input.workspace.workspaceId
      ? `project-workspace:${input.workspace.workspaceId}`
      : `cwd:${path.resolve(input.workspace.cwd)}`;
}

async function runRuntimeProvisionWithWorkspaceMutex(input: StartLocalRuntimeServiceInput) {
  const command = asString(input.runtimeProvisionCommand, "").trim();
  if (!command) return;

  const workspaceKey = runtimeProvisionWorkspaceKey(input);
  const existing = runtimeProvisionByWorkspace.get(workspaceKey);
  if (existing) {
    await existing;
    return;
  }

  const recorder = input.recorder ?? (input.db
    ? workspaceOperationService(input.db).createRecorder({
        companyId: input.agent.companyId,
        heartbeatRunId: input.startedByRunId === undefined ? input.runId : input.startedByRunId,
        executionWorkspaceId: input.executionWorkspaceId ?? null,
        issueId: input.issue?.id ?? null,
      })
    : null);
  const resolvedCommand = resolveRepoManagedWorkspaceCommand(command, input.workspace.baseCwd);
  const workspaceSeed = input.runtimeProvisionKind === "workspace_seed";
  const promise = recordWorkspaceCommandOperation(recorder, {
    phase: workspaceSeed ? "workspace_seed" : "workspace_runtime_provision",
    command,
    resolvedCommand,
    cwd: input.workspace.cwd,
    env: buildWorkspaceCommandEnv({
      base: input.workspace,
      repoRoot: input.workspace.baseCwd,
      worktreePath: input.workspace.cwd,
      branchName: input.workspace.branchName ?? "",
      issue: input.issue,
      agent: input.agent,
      created: input.workspace.created,
    }),
    label: workspaceSeed
      ? `Workspace seed command "${command}"`
      : `Runtime provision command "${command}"`,
    // SUP-14087: the runtime seed script resolves its uid-scoped state dir by
    // its own execution uid (id -u), so the server seeds the state dir it owns
    // and the run seeds its own. SUP-14126: no setuid shim here — worktree-init
    // and the 0o600 config stay at the server uid; the script must not be
    // dropped to the run's uid as a whole.
    metadata: {
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      projectWorkspaceId: input.workspace.workspaceId,
      serviceName: asString(input.service.name, "service"),
      provisionKind: workspaceSeed ? "workspace_seed" : "runtime_dependencies",
      resolvedCommand: resolvedCommand === command ? null : resolvedCommand,
    },
    successMessage: workspaceSeed
      ? `Verified the workspace database seed for ${input.workspace.cwd}\n`
      : `Provisioned runtime dependencies for ${input.workspace.cwd}\n`,
    onLog: input.onLog,
  }).then(() => undefined);

  runtimeProvisionByWorkspace.set(workspaceKey, promise);
  try {
    await promise;
  } finally {
    if (runtimeProvisionByWorkspace.get(workspaceKey) === promise) {
      runtimeProvisionByWorkspace.delete(workspaceKey);
    }
  }
}

function createProvisioningRuntimeServiceRecord(
  input: StartLocalRuntimeServiceInput,
  identity: ReturnType<typeof resolveRuntimeServiceReuseIdentity>,
): RuntimeServiceRecord {
  const nowIso = new Date().toISOString();
  const id = input.runtimeServiceId ?? randomUUID();
  return {
    id,
    companyId: input.agent.companyId,
    projectId: input.workspace.projectId,
    projectWorkspaceId: input.workspace.workspaceId,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    issueId: input.issue?.id ?? null,
    serviceName: identity.serviceName,
    status: "provisioning",
    lifecycle: identity.lifecycle,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
    reuseKey: input.reuseKey,
    command: identity.command,
    cwd: identity.serviceCwd,
    port: identity.identityPort,
    url: null,
    provider: "local_process",
    providerRef: null,
    ownerAgentId: input.agent.id ?? null,
    startedByRunId: input.startedByRunId === undefined ? input.runId : input.startedByRunId,
    lastUsedAt: nowIso,
    startedAt: nowIso,
    stoppedAt: null,
    stopPolicy: parseObject(input.service.stopPolicy),
    healthStatus: "unknown",
    exposure: null,
    reused: false,
    db: input.db,
    child: null,
    leaseRunIds: new Set(),
    idleTimer: null,
    envFingerprint: identity.envFingerprint,
    serviceKey: `runtime-provision:${runtimeProvisionWorkspaceKey(input)}:${id}`,
    profileKind: "workspace-runtime",
    processGroupId: null,
    exposureHandle: null,
    backendUrl: null,
    exposureConfig: null,
  };
}

async function spawnLocalRuntimeService(input: StartLocalRuntimeServiceInput): Promise<LocalRuntimeServiceStart> {
  // These checks run while the start transaction holds the execution
  // workspace row `FOR UPDATE`. A recorder insert on its own connection needs a
  // key-share lock on that row and would wait on this transaction forever, so
  // the refusal carries its evidence on the thrown error instead; the outer
  // workspace operation records it when it fails.
  const assertSpawnCheckoutBranch = async () => {
    if (input.assertRecordedCheckoutBranch !== true) return;
    await assertRecordedCheckoutBranchIdentity({
      cwd: input.workspace.cwd,
      expectedBranch: input.workspace.branchName,
      strategy: input.workspace.strategy,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      recorder: null,
    });
  };
  const leaseRunId = input.leaseRunId === undefined ? input.runId : input.leaseRunId;
  const startedByRunId = input.startedByRunId === undefined ? input.runId : input.startedByRunId;
  const identity = resolveRuntimeServiceReuseIdentity({
    service: input.service,
    workspace: input.workspace,
    executionWorkspaceId: input.executionWorkspaceId,
    agent: input.agent,
    issue: input.issue,
    adapterEnv: input.adapterEnv,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
  });
  const serviceName = identity.serviceName;
  const lifecycle = identity.lifecycle;
  const declaredCommand = identity.command;
  if (!declaredCommand) throw new Error(`Runtime service "${serviceName}" is missing command`);
  if (await hostCommandsRestricted()) throw hostWorkspaceCommandUnavailable();
  const portConfig = parseObject(input.service.port);
  const envConfig = identity.envConfig;
  const envFingerprint = identity.envFingerprint;
  const serviceIdentityFingerprint = input.reuseKey ?? envFingerprint;
  const explicitPort = identity.explicitPort;
  const identityPort = identity.identityPort;
  const resolvedExposure = await resolveRuntimeServiceExposure({
    service: input.service,
    serviceName,
    command: declaredCommand,
  });
  const exposureConfig = resolvedExposure?.config ?? null;
  // An exposed listener MUST be loopback-only or the broker denies it. Env vars
  // alone cannot guarantee that: the process that has to honour them is the
  // *guest checkout's* dev runner, and one from before managed exposure existed
  // overwrites PAPERCLIP_BIND from its own `--bind` argv and deletes
  // PAPERCLIP_BIND_HOST — which is exactly how a branch pinned at plain master
  // bound 0.0.0.0 and failed every start (PAP-17256). argv is honoured by every
  // dev-runner version, so put the loopback bind there.
  //
  // Scoped by `forceLoopbackBindInCommand` to commands that actually parse these
  // flags: `--bind` means something else entirely to an unrelated service (the
  // HTTPS probe canaries pass it to `python3 -m http.server`), and appending
  // flags a command cannot parse would make it exit on startup.
  const command = exposureConfig ? forceLoopbackBindInCommand(declaredCommand) : declaredCommand;
  const portType = asString(portConfig.type, "");
  const canAllocateFixedPort = Boolean(
    !exposureConfig
    && input.allowFixedPortFallback
    && input.db
    && input.executionWorkspaceId
    && explicitPort > 0,
  );
  const stoppedReuseCandidate = await findStoppedRuntimeServiceReuseCandidate({
    db: input.db,
    companyId: input.agent.companyId,
    reuseKey: input.reuseKey,
    serviceName,
    command,
    cwd: identity.serviceCwd,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
  });
  let fixedPortRegistryMatch = false;
  if (!exposureConfig && canAllocateFixedPort && identityPort) {
    const identityTemplateData = buildTemplateData({
      workspace: input.workspace,
      agent: input.agent,
      issue: input.issue,
      adapterEnv: input.adapterEnv,
      port: identityPort,
    });
    const identityExpose = parseObject(input.service.expose);
    const identityReadiness = parseObject(input.service.readiness);
    const identityUrlTemplate =
      asString(identityExpose.urlTemplate, "")
      || asString(identityReadiness.urlTemplate, "");
    const identityBackendUrl = identityUrlTemplate
      ? renderTemplate(identityUrlTemplate, identityTemplateData)
      : null;
    const identityServiceKey = createLocalServiceKey({
      profileKind: "workspace-runtime",
      serviceName,
      cwd: identity.serviceCwd,
      command,
      envFingerprint: serviceIdentityFingerprint,
      port: identityPort,
      scope: {
        scopeType: input.scopeType,
        scopeId: input.scopeId,
        executionWorkspaceId: input.executionWorkspaceId ?? null,
        reuseKey: input.reuseKey,
      },
    });
    fixedPortRegistryMatch = Boolean(await findAdoptableLocalService({
      serviceKey: identityServiceKey,
      profileKind: "workspace-runtime",
      serviceName,
      command,
      cwd: identity.serviceCwd,
      envFingerprint: serviceIdentityFingerprint,
      port: identityPort,
      url: identityBackendUrl,
    }));
  }
  const runtimeId = input.runtimeServiceId ?? stoppedReuseCandidate?.id ?? randomUUID();
  // An exposed runtime always takes its port from the dedicated broker range, so
  // a configured or previously used port is a *preference*, not a constraint. It
  // is honored when it is already an allowlisted app port whose HMR companion is
  // free — that keeps a restart on the same port and keeps a backfilled service
  // stable across deploys — and quietly relocated when it is not, which is the
  // only way a legacy pinned port (the Paperclip App template's 45439) can be
  // published at all. If the backend then fails to listen where we allocated,
  // the broker's /proc ownership proof refuses the mapping and the start fails
  // closed; it never falls back to HTTP.
  const reservedExposure = exposureConfig
    ? await allocateAndReserveExposure({
        db: input.db,
        companyId: input.agent.companyId,
        runtimeId,
        config: exposureConfig,
        claimant: {
          runtimeServiceId: runtimeId,
          executionWorkspaceId: input.executionWorkspaceId ?? null,
          projectWorkspaceId: input.workspace.workspaceId,
          issueId: input.issue?.id ?? null,
        },
        preferredAppPort: stoppedReuseCandidate?.port ?? (explicitPort > 0 ? explicitPort : null),
      })
    : null;
  // Loopback port this start claimed in-process for its own duration (PAP-17249). A bare
  // `listen(0)` probe is closed before the child binds, so the kernel is free to hand the same
  // candidate to a sibling start; holding the claim until the child owns the port — or until the
  // start reaches a terminal state — is what keeps two concurrent lanes distinct. Exposed
  // runtimes carry no in-process claim: their port pair is held by the broker reservation.
  let reservedPort: number | null = null;
  let port: number | null = reservedExposure?.appPort ?? null;
  if (!reservedExposure && portType === "auto") {
    if (
      stoppedReuseCandidate?.port
      && !input.excludedPorts?.has(stoppedReuseCandidate.port)
      // Reserving the reuse candidate keeps two concurrent starts of the same stopped service
      // from both deciding the old port is free.
      && reservePortIfFree(stoppedReuseCandidate.port)
    ) {
      if (await canBindRuntimePort(stoppedReuseCandidate.port)) {
        port = stoppedReuseCandidate.port;
        reservedPort = stoppedReuseCandidate.port;
      } else {
        releasePortReservation(stoppedReuseCandidate.port);
      }
    }
    for (let attempt = 0; port === null && attempt < WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS; attempt += 1) {
      // Reserves its candidate in-process and re-checks it for a live owner before returning.
      const candidate = await allocateRuntimeServicePort();
      if (input.excludedPorts?.has(candidate)) {
        releasePortReservation(candidate);
        continue;
      }
      port = candidate;
      reservedPort = candidate;
    }
    if (port === null) {
      throw conflict("No safe automatically allocated runtime service port is available.", {
        code: "workspace_runtime_port_allocation_exhausted",
        attemptedPortCount: WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS,
        remediation: "Retry the start or configure a different runtime service port.",
      });
    }
  } else if (!reservedExposure && canAllocateFixedPort && fixedPortRegistryMatch) {
    port = explicitPort;
  } else if (!reservedExposure && canAllocateFixedPort) {
    port = await allocateIsolatedWorkspacePort({
      db: input.db,
      companyId: input.agent.companyId,
      executionWorkspaceId: input.executionWorkspaceId!,
      preferredPort: explicitPort,
      stoppedPort: stoppedReuseCandidate?.port ?? null,
      excludedPorts: input.excludedPorts ?? new Set<number>(),
    });
    // The bounded fixed-port scan reserves the port it hands back for the same reason.
    reservedPort = port;
  } else if (!reservedExposure) {
    port = explicitPort > 0 ? explicitPort : null;
  }
  let exposureHostname: string | null = null;
  if (reservedExposure) {
    try {
      exposureHostname = await workspaceRuntimeExposureDeps.resolveHostname();
      reservedExposure.status.hostname = exposureHostname;
      reservedExposure.status.updatedAt = new Date().toISOString();
    } catch {
      await workspaceRuntimeExposureDeps.broker
        .remove(runtimeId, reservedExposure.handle)
        .catch(() => undefined);
      // The reservation deliberately keeps the winning pair's in-process claim for
      // the caller to release on stop/teardown. No runtime record exists yet, so
      // that teardown path can never run for this pair — releasing the broker
      // reservation alone would leave the claim held. A hostname outage would then
      // burn one pair per attempt, and a retry storm inside the claim TTL would
      // report the range exhausted rather than the real cause.
      exposurePortPairClaims.release({
        appPort: reservedExposure.appPort,
        hmrPort: reservedExposure.hmrPort,
      });
      throw new Error("HTTPS exposure failed: Tailscale MagicDNS hostname unavailable");
    }
  }
  const templateData = buildTemplateData({
    workspace: input.workspace,
    agent: input.agent,
    issue: input.issue,
    adapterEnv: input.adapterEnv,
    port,
  });
  const serviceCwd =
    port === identityPort
      ? identity.serviceCwd
      : resolveConfiguredPath(renderTemplate(asString(input.service.cwd, "."), templateData), input.workspace.cwd);
  const runtimeEnvOverrides: Record<string, string> = { ...input.adapterEnv };
  for (const [key, value] of Object.entries(renderRuntimeServiceEnv({ envConfig, templateData }))) {
    runtimeEnvOverrides[key] = value;
  }
  const env: Record<string, string> = {
    ...sanitizeRuntimeServiceBaseEnv(withoutServerEnvironmentMarker(process.env)),
    ...runtimeEnvOverrides,
  } as Record<string, string>;
  // Managed Paperclip worktrees are development environments, so their UI
  // should track source edits without each project repeating this setting.
  // An HTTPS profile must publish the companion HMR listener before it can use
  // this default. Otherwise, leave the value unset so dev-runner keeps its
  // built-UI safeguard. Keep every explicit service/adapter value.
  const uiDevMiddlewareHasTransport =
    !exposureConfig || exposureConfig.includePaperclipViteHmr;
  if (
    uiDevMiddlewareHasTransport
    && isPaperclipDevRuntimeService({ serviceName, command })
  ) {
    env.PAPERCLIP_UI_DEV_MIDDLEWARE ??= "true";
  }
  if (port) {
    const portEnvKey = asString(portConfig.envKey, "PORT");
    env[portEnvKey] = String(port);
  }

  // Per-workspace handoff key, readiness token, and workspace id. Injected for
  // the Paperclip dev runtime whether or not it is HTTPS-exposed, because the
  // password-independent login handoff and the protected readiness probe are
  // both needed for a plain-HTTP loopback workspace too (PAP-17572).
  const managedWorkspaceIdentity = isPaperclipDevRuntimeService({ serviceName, command })
    ? resolveManagedWorkspaceIdentity({
        workspaceCwd: input.workspace.cwd,
        executionWorkspaceId: input.executionWorkspaceId ?? null,
        companyId: input.agent.companyId,
      })
    : null;
  if (managedWorkspaceIdentity) {
    Object.assign(env, buildManagedWorkspaceGuestEnv(managedWorkspaceIdentity));
  }

  // The loopback bind is forced on a managed Paperclip dev runtime whether or
  // not managed HTTPS exposure resolved. Without exposure there is no broker to
  // reject an off-loopback listener, but the child still inherits the control
  // plane's bind environment: a container-wide HOST outranks the guest config
  // file's server.host, so a local_trusted guest resolves bind=lan and exits
  // with `local_trusted requires server.bind=loopback` (SUP-22143). These are
  // the env-var layers of the PAP-17256 hardening — PAPERCLIP_BIND /
  // PAPERCLIP_BIND_HOST for a runner that reads them, and HOST for one old
  // enough to ignore both and infer its bind mode from HOST alone; the
  // `--bind loopback` argv layer above stays exposure-only. Exposed
  // non-Paperclip services keep the same env they always had.
  if (exposureConfig || isPaperclipDevRuntimeService({ serviceName, command })) {
    env.PAPERCLIP_BIND = RUNTIME_EXPOSURE_BIND_MODE;
    env.PAPERCLIP_BIND_HOST = RUNTIME_EXPOSURE_BIND_HOST;
    env.HOST = RUNTIME_EXPOSURE_BIND_HOST;
  }
  if (exposureConfig) {
    // Exposure-only hardening. Other managed processes are still rejected by
    // the broker unless /proc proves loopback-only listeners.
    env.PAPERCLIP_VITE_HMR_PROTOCOL = "wss";
    env.PAPERCLIP_MANAGED_RUNTIME_EXPOSURE = "tailscale_https";
    env.PAPERCLIP_ALLOWED_HOSTNAMES = exposureHostname!;
    env.PAPERCLIP_AUTH_BASE_URL_MODE = "explicit";
    env.PAPERCLIP_AUTH_PUBLIC_BASE_URL = `https://${exposureHostname}:${port}`;
    env.PAPERCLIP_PUBLIC_URL = `https://${exposureHostname}:${port}`;
  }

  const expose = parseObject(input.service.expose);
  const readiness = parseObject(input.service.readiness);
  const urlTemplate =
    asString(expose.urlTemplate, "") ||
    asString(readiness.urlTemplate, "");
  const backendUrl = urlTemplate ? renderTemplate(urlTemplate, templateData) : null;
  let url = exposureConfig ? null : backendUrl;
  const readinessUrlTemplate = asString(readiness.urlTemplate, "");
  const readinessUrl = readinessUrlTemplate ? renderTemplate(readinessUrlTemplate, templateData) : null;
  const managedRuntimePublicOrigin = resolveManagedPaperclipRuntimePublicOrigin({
    serviceName,
    command,
    // Includes the trusted public origin injected above for managed HTTPS
    // exposure. The inherited parent environment was already sanitized, so
    // any remaining explicit origin is either service-configured or broker-
    // derived for this exact runtime.
    environment: env,
    exposedUrl: url,
    exposedUrlTemplate: urlTemplate,
  });
  if (managedRuntimePublicOrigin) {
    env[MANAGED_RUNTIME_PUBLIC_URL_ENV] = managedRuntimePublicOrigin;
  }
  const stopPolicy = parseObject(input.service.stopPolicy);
  const serviceKey = createLocalServiceKey({
    profileKind: "workspace-runtime",
    serviceName,
    cwd: serviceCwd,
    command,
    envFingerprint: serviceIdentityFingerprint,
    port: identityPort,
    scope: {
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      reuseKey: input.reuseKey,
    },
  });
  const adoptedRecord = exposureConfig ? null : await findAdoptableLocalService({
    serviceKey,
    profileKind: "workspace-runtime",
    serviceName,
    command,
    cwd: serviceCwd,
    envFingerprint: serviceIdentityFingerprint,
    port: port ?? identityPort,
    url: backendUrl,
  });
  if (adoptedRecord) {
    const adoptedUrl = adoptedRecord.url ?? backendUrl;
    if (!(await isRuntimeServiceUrlHealthy(adoptedUrl, {
      db: input.db,
      serviceName,
      command,
      cwd: input.workspace.cwd,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      companyId: input.agent.companyId,
    }))) {
      await terminateLocalService(adoptedRecord);
      await removeLocalServiceRegistryRecord(adoptedRecord.serviceKey);
    } else {
      releasePortReservation(reservedPort);
      return {
        record: {
          id: adoptedRecord.runtimeServiceId ?? randomUUID(),
          companyId: input.agent.companyId,
          projectId: input.workspace.projectId,
          projectWorkspaceId: input.workspace.workspaceId,
          executionWorkspaceId: input.executionWorkspaceId ?? null,
          issueId: input.issue?.id ?? null,
          serviceName,
          status: "running",
          lifecycle,
          scopeType: input.scopeType,
          scopeId: input.scopeId,
          reuseKey: input.reuseKey,
          command,
          cwd: serviceCwd,
          port: adoptedRecord.port ?? port,
          url: adoptedRecord.url ?? url,
          provider: "local_process",
          providerRef: String(adoptedRecord.pid),
          ownerAgentId: input.agent.id ?? null,
          startedByRunId,
          lastUsedAt: new Date().toISOString(),
          startedAt: adoptedRecord.startedAt,
          stoppedAt: null,
          stopPolicy,
          healthStatus: "healthy",
          exposure: null,
          reused: true,
          db: input.db,
          child: null,
          leaseRunIds: leaseRunId ? new Set([leaseRunId]) : new Set(),
          idleTimer: null,
          envFingerprint,
          serviceKey,
          profileKind: "workspace-runtime",
          processGroupId: adoptedRecord.processGroupId ?? null,
          exposureHandle: null,
          backendUrl: adoptedUrl,
          exposureConfig: null,
        },
        readiness: Promise.resolve(),
      };
    }
  }
  // A pinned port is only worth a conflict check when the service will actually
  // bind it. Under HTTPS exposure the port comes from the broker's dedicated
  // range instead, and both ports in that pair were already probed free before
  // the lease was taken — so checking the pinned port here would reject a
  // legacy `port: 45439` service purely because the pre-backfill instance still
  // holds 45439, which is exactly the workspace this feature has to upgrade.
  const conflictPort = reservedExposure ? null : port;
  if (conflictPort) {
    const ownerPid = await readLocalServicePortOwner(conflictPort);
    if (ownerPid) {
      if (canAllocateFixedPort || portType === "auto") {
        throw new RuntimeServicePortBindCollision(conflictPort);
      }
      const ownerCwd = await readLocalServiceProcessCwd(ownerPid);
      const ownerIsInWorkspace = ownerCwd
        ? await isLocalServiceProcessInWorkspace(ownerCwd, serviceCwd)
        : null;
      const ownerDescription = ownerCwd ? `pid ${ownerPid} (cwd: ${ownerCwd})` : `pid ${ownerPid} (cwd unavailable)`;
      releasePortReservation(reservedPort);
      if (ownerIsInWorkspace === false) {
        throw new Error(
          `Runtime service "${serviceName}" could not start because port ${conflictPort} has a cross-workspace port conflict with ${ownerDescription}; requested workspace: ${serviceCwd}. Stop the other service or configure a different port.`,
        );
      }
      throw new Error(
        `Runtime service "${serviceName}" could not start because port ${conflictPort} is already in use by ${ownerDescription}`,
      );
    }
    // A configured port that is free right now can still be taken by a sibling workspace that
    // is mid-start. Claiming it in-process makes the loser fail terminally here instead of
    // silently racing to bind and then hanging on a readiness probe it can never satisfy.
    // `conflictPort !== reservedPort` guards the port this start allocated for itself: we
    // must not fail a start by colliding with our own reservation.
    if (!claimRuntimeServiceBindPort(conflictPort, reservedPort)) {
      releasePortReservation(reservedPort);
      throw new Error(
        `Runtime service "${serviceName}" could not start because configured port ${conflictPort} is already being claimed by another managed start in this instance. Retry once that start settles, or configure a different port.`,
      );
    }
  }
  const claimedIdentityPort = conflictPort && conflictPort !== reservedPort ? conflictPort : null;

  const nowIso = new Date().toISOString();
  const record: RuntimeServiceRecord = {
    id: runtimeId,
    companyId: input.agent.companyId,
    projectId: input.workspace.projectId,
    projectWorkspaceId: input.workspace.workspaceId,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    issueId: input.issue?.id ?? null,
    serviceName,
    status: "starting",
    lifecycle,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
    reuseKey: input.reuseKey,
    command,
    cwd: serviceCwd,
    port,
    url,
    provider: "local_process",
    providerRef: null,
    ownerAgentId: input.agent.id ?? null,
    startedByRunId,
    lastUsedAt: nowIso,
    startedAt: nowIso,
    stoppedAt: null,
    stopPolicy,
    healthStatus: "unknown",
    exposure: reservedExposure?.status ?? null,
    reused: false,
    db: input.db,
    child: null,
    leaseRunIds: leaseRunId ? new Set([leaseRunId]) : new Set(),
    idleTimer: null,
    envFingerprint,
    serviceKey,
    profileKind: "workspace-runtime",
    processGroupId: null,
    exposureHandle: reservedExposure?.handle ?? null,
    backendUrl,
    exposureConfig,
  };
  if (reservedExposure) {
    // The broker reservation and its unguessable handle must be durable before
    // the child can bind, so a server crash cannot lose cleanup authority.
    try {
      await persistRuntimeServiceRecord(input.db, record);
    } catch (error) {
      await cleanupRecordExposure(record);
      throw error;
    }
  }

  // Every refusal between the reservations above and the spawn below leaves
  // through this one rollback: release the port claims, and remove the broker
  // exposure with its persisted row marked stopped instead of "starting".
  try {
    // The recorded-branch drift guard speaks first: for an unreadable or
    // drifted checkout its 409 (checkout_unreadable / branch drift) is the
    // answer, not the source-held assertion's failure on the same read.
    await assertSpawnCheckoutBranch();
    if (input.db) await assertCurrentWorkspaceSourceHeld(serviceCwd);
    await ensureServerWorkspaceLinksCurrent(serviceCwd, {
      onLog: input.onLog,
    });
  } catch (error) {
    releasePortReservation(reservedPort);
    releasePortReservation(claimedIdentityPort);
    if (reservedExposure) {
      record.status = "stopped";
      record.healthStatus = "unhealthy";
      record.stoppedAt = new Date().toISOString();
      await cleanupRecordExposure(record);
    }
    throw error;
  }

  const shell = resolveShell();
  const serviceLog = await openLocalServiceLogFile(serviceKey);
  let child: ChildProcess;
  let childFailure: Promise<Error>;
  try {
    child = spawn(shell, ["-lc", command], {
      cwd: serviceCwd,
      env,
      detached: process.platform !== "win32",
      // The service receives duplicate append-only file descriptors. Closing
      // Paperclip (or this parent handle below) cannot strand a request logger
      // on an orphaned socketpair during startup reconciliation.
      stdio: ["ignore", serviceLog.handle.fd, serviceLog.handle.fd],
    });
    childFailure = new Promise<Error>((resolve) => {
      child.once("error", resolve);
      child.once("close", (code, signal) => {
        resolve(new Error(
          `service process exited before readiness (code ${code ?? "unknown"}, signal ${signal ?? "none"})`,
        ));
      });
    });
  } finally {
    await serviceLog.handle.close();
  }
  record.child = child;
  record.providerRef = child.pid ? String(child.pid) : null;
  record.processGroupId = child.pid ?? null;
  const readServiceOutputExcerpt = async () => {
    try {
      const contents = await fs.readFile(serviceLog.logPath);
      return contents.subarray(Math.max(serviceLog.startOffset, contents.length - 4096)).toString("utf8");
    } catch {
      return "";
    }
  };

  if (child.pid) {
    await writeLocalServiceRegistryRecord({
      version: 1,
      serviceKey,
      profileKind: "workspace-runtime",
      serviceName,
      command,
      cwd: serviceCwd,
      envFingerprint: serviceIdentityFingerprint,
      port,
      url: backendUrl,
      pid: child.pid,
      processGroupId: child.pid,
      provider: "local_process",
      runtimeServiceId: record.id,
      reuseKey: input.reuseKey,
      startedAt: record.startedAt,
      lastSeenAt: record.lastUsedAt,
      metadata: {
        projectId: record.projectId,
        projectWorkspaceId: record.projectWorkspaceId,
        executionWorkspaceId: record.executionWorkspaceId,
        issueId: record.issueId,
        scopeType: record.scopeType,
        scopeId: record.scopeId,
      },
    });
  }

  const ownershipCheckedPorts = port
    ? exposureConfig
      ? [
          port,
          ...(exposureConfig.includePaperclipViteHmr ? [deriveViteHmrPort(port)] : []),
        ]
      : canAllocateFixedPort
        ? [port]
        : []
    : [];
  const readinessPromise = Promise.race([
    Promise.all([
      waitForRuntimeServiceReadiness({
        service: input.service,
        serviceName,
        command,
        // An exposed runtime is loopback-only by construction, so its readiness
        // probe has to target loopback too. The fallback target is the display
        // URL (a MagicDNS name), which only ever answered because the guest was
        // wrongly bound to the wildcard (PAP-17256).
        url: exposureConfig ? rewriteUrlHostToLoopback(backendUrl) : backendUrl,
        readinessUrl: exposureConfig ? rewriteUrlHostToLoopback(readinessUrl) : readinessUrl,
      }),
      ...ownershipCheckedPorts.map((ownedPort) =>
        waitForAllocatedPortBind({ service: input.service, port: ownedPort, child })
      ),
    ]).then(() => undefined),
    childFailure.then((error) => { throw error; }),
  ]).then(async () => {
    releasePortReservation(reservedPort);
    releasePortReservation(claimedIdentityPort);
    // Drift during readiness must be refused before the broker publishes the
    // backend. The check after publication still catches drift during it.
    if (record.exposureConfig) await assertSpawnCheckoutBranch();
    if (record.exposureConfig && record.exposureHandle && record.port) {
      const provisioned = await provisionExposure(workspaceRuntimeExposureDeps, {
        runtimeId: record.id,
        config: record.exposureConfig,
        handle: record.exposureHandle,
        hostname: exposureHostname!,
        appPort: record.port,
      });
      record.exposure = provisioned.status;
      record.exposureHandle = provisioned.handle;
      record.url = provisioned.status.publicUrl;
      await persistRuntimeServiceRecord(record.db, record);
      if (provisioned.status.state !== "ready" || !record.url) {
        // Carry the reason, not just the code: a bare `listener_ownership_mismatch`
        // in the operation log is what made PAP-17254 undiagnosable (PAP-17256).
        const code = provisioned.status.lastError ?? "unknown error";
        throw new Error(
          `HTTPS exposure failed: ${code}${provisioned.errorDetail ? ` — ${provisioned.errorDetail}` : ""}`,
        );
      }
    }
    // Transport readiness only proves a listener answered. A managed workspace
    // must additionally satisfy the protected readiness contract — own database,
    // cloned rows, login handoff, and matching instance/workspace identity —
    // before it may be published as running/healthy (PAP-17572).
    if (managedWorkspaceIdentity) {
      const publishHealthUrl = resolveRuntimeServiceHealthUrl(
        record.port ? `http://127.0.0.1:${record.port}` : rewriteUrlHostToLoopback(record.url ?? backendUrl),
        { serviceName, command },
      );
      if (!publishHealthUrl) {
        throw new Error("Managed workspace readiness gate could not resolve a health URL");
      }
      let gate = await waitForManagedWorkspaceReadiness({
        healthUrl: publishHealthUrl,
        identity: managedWorkspaceIdentity,
      });
      if (gate.ok) {
        if (!record.db) {
          throw new Error("Managed workspace readiness gate could not resolve the control-plane database");
        }
        gate = await probeManagedWorkspaceHandoffSubjects({
          db: record.db,
          healthUrl: publishHealthUrl,
          identity: managedWorkspaceIdentity,
        });
      }
      if (!gate.ok) {
        logManagedWorkspaceReadinessRejection({
          executionWorkspaceId: managedWorkspaceIdentity.executionWorkspaceId,
          healthUrl: publishHealthUrl,
          result: gate,
        });
        if (shouldBlockPublicationOnReadiness(gate)) {
          throw new Error(
            `Workspace is not ready to publish (${gate.reason}${gate.detail ? `: ${gate.detail}` : ""})`,
          );
        }
      }
    }
    await assertSpawnCheckoutBranch();

    record.status = "running";
    record.healthStatus = "healthy";
    record.lastUsedAt = new Date().toISOString();
    record.stoppedAt = null;
    const serviceOutputExcerpt = await readServiceOutputExcerpt();
    if (serviceOutputExcerpt && input.onLog) {
      await input.onLog("stdout", `[service:${serviceName}] ${serviceOutputExcerpt}`);
    }
    await touchLocalServiceRegistryRecord(record.serviceKey, {
      runtimeServiceId: record.id,
      lastSeenAt: record.lastUsedAt,
    });
  }).catch(async (err) => {
    releasePortReservation(reservedPort);
    releasePortReservation(claimedIdentityPort);
    const failureMessage = err instanceof Error ? err.message : String(err);
    const serviceOutputExcerpt = await readServiceOutputExcerpt();
    const bindCollision = !exposureConfig && (
      err instanceof RuntimeServicePortBindCollision || Boolean(
        port
        && (input.allowFixedPortFallback || portType === "auto")
        && /(?:EADDRINUSE|address already in use)/i.test(`${failureMessage}\n${serviceOutputExcerpt}`),
      )
    );
    // An exposed guest that exits with EADDRINUSE on its ASSIGNED port lost the
    // port after allocation. Only the assigned app or HMR port is re-allocatable
    // from the dedicated broker range, so quarantine and re-allocation apply only
    // when the failure names one of those ports. An unrelated auxiliary-port
    // conflict (a different port the guest also bound) leaves the valid pair
    // intact and surfaces as a terminal error, not a quarantine that burns the
    // bounded retries.
    const exposureAssignedPorts: number[] =
      exposureConfig && port
        ? [port, ...(exposureConfig.includePaperclipViteHmr ? [deriveViteHmrPort(port)] : [])]
        : [];
    const collisionText = `${failureMessage}\n${serviceOutputExcerpt}`;
    const exposureNamedPorts = exposureAssignedPorts.filter((candidate) =>
      eaddrinuseTextNamesPort(collisionText, candidate),
    );
    // The guest owns its own output, so an assigned-port EADDRINUSE line is a
    // claim, not proof. A managed guest can print a synthetic EADDRINUSE line for
    // its assigned port with no host listener behind it. A quarantine on that text
    // alone would burn the shared exposure-port pool across repeated starts. So the
    // runtime reads live host listener state and quarantines only after it confirms
    // that a real host listener owns the port.
    const exposureTextNamesAssignedPort = Boolean(
      exposureConfig && port && exposureNamedPorts.length > 0,
    );
    let exposureCollisionDiagnosis: string | null = null;
    let exposureHostCollision = false;
    if (exposureTextNamesAssignedPort) {
      const facts: string[] = [];
      const hostStates: ExposurePortHostState[] = [];
      for (const collisionPort of exposureAssignedPorts) {
        // `readLocalServicePortOwner` reads lsof and returns the listener pid, so a
        // non-null pid also proves a present listener. `readListenerBindFacts` reads
        // /proc for the same presence signal and the bound addresses.
        const ownerPid = await readLocalServicePortOwner(collisionPort).catch(() => null);
        const bind = await readListenerBindFacts(collisionPort).catch(() => null);
        // Read the owner process group id too. The guest runs as a shell process
        // group leader, so the real dev server usually binds the port from a
        // descendant. The classify step matches the shell pid against the owner pgid
        // to keep a guest descendant from looking like an external owner.
        const ownerProcessGroupId =
          ownerPid != null ? await readLocalServiceProcessGroupId(ownerPid).catch(() => null) : null;
        hostStates.push({
          port: collisionPort,
          named: exposureNamedPorts.includes(collisionPort),
          listenerPresent: Boolean(bind?.present) || ownerPid != null,
          ownerPid,
          ownerProcessGroupId,
        });
        const boundTo = bind?.present ? bind.addresses.join(", ") : "no listener";
        facts.push(`port ${collisionPort} bound to ${boundTo}, owner pid ${ownerPid ?? "none"}`);
      }
      exposureHostCollision = classifyExposureHostCollisions({
        childPid: child.pid ?? null,
        ports: hostStates,
      }).hostCollision;
      exposureCollisionDiagnosis = facts.join("; ");
    }
    // Quarantine the whole assigned pair, not only the named port. The broker
    // allocates the app and HMR ports as one unit, so a re-allocation must skip
    // both to land on the next free pair.
    const exposureCollisionPorts: number[] = exposureHostCollision ? exposureAssignedPorts : [];
    if (child.pid) {
      await terminateLocalService({
        pid: child.pid,
        processGroupId: child.pid,
        port,
      });
    }
    await cleanupRecordExposure(record, { preserveFailure: true });
    record.status = "stopped";
    record.healthStatus = "unhealthy";
    record.lastUsedAt = new Date().toISOString();
    record.stoppedAt = new Date().toISOString();
    await removeLocalServiceRegistryRecord(record.serviceKey).catch(() => undefined);
    if (exposureConfig) {
      await persistRuntimeServiceRecord(record.db, record).catch(() => undefined);
    }
    if (err instanceof WorkspaceRuntimeValidationFailure) throw err;
    try {
      await assertSpawnCheckoutBranch();
    } catch (drift) {
      if (drift instanceof WorkspaceRuntimeValidationFailure) {
        const wrapped = new WorkspaceRuntimeValidationFailure(
          `${drift.message} Original startup error: ${failureMessage}`,
          {
            ...drift.resultJson,
            originalError: failureMessage,
          },
        );
        wrapped.cause = err instanceof Error ? err : new Error(failureMessage);
        throw wrapped;
      }
      // An unexpected recheck error did not establish drift. Keep the original
      // startup failure and its classification below.
      await input.onLog?.(
        "stderr",
        `[service:${serviceName}] checkout branch recheck failed: ${drift instanceof Error ? drift.message : String(drift)}\n`,
      ).catch(() => undefined);
    }

    if (bindCollision && port) throw new RuntimeServicePortBindCollision(port);
    if (exposureHostCollision && port) {
      // A verified host listener holds the assigned exposure port. Quarantine the
      // pair so the bounded re-allocation never re-offers it, then throw a retryable
      // collision. `startLocalRuntimeService` re-runs allocation, which skips the
      // quarantined pair and takes the next free pair inside the dedicated range.
      // This hardens a real host that races an external process for a range port.
      for (const collisionPort of exposureCollisionPorts) {
        quarantinedRuntimeExposurePorts.add(collisionPort);
      }
      if (input.onLog) {
        await input.onLog(
          "stderr",
          `[service:${serviceName}] exposure port ${port} collided during startup (EADDRINUSE); `
            + `${exposureCollisionDiagnosis ?? "owner unavailable"}. `
            + `Quarantined pair ${exposureCollisionPorts.join("/")} and reallocating.\n`,
        ).catch(() => undefined);
      }
      throw new RuntimeServicePortBindCollision(port, exposureCollisionDiagnosis, true);
    }
    const deploymentBindConflict = /local_trusted requires server\.bind=loopback/i.test(
      `${failureMessage}\n${serviceOutputExcerpt}`,
    );
    // The guest reported an assigned-port EADDRINUSE, but no host listener owned
    // the port. Explain that the runtime did not quarantine the pair, so a future
    // occurrence needs no diagnostic cycle and the pool stays intact.
    const unverifiedExposureCollision = exposureTextNamesAssignedPort && !exposureHostCollision;
    const actionableFailure = deploymentBindConflict
      ? `${failureMessage} | deployment/bind conflict: local_trusted requires server.bind=loopback; the managed runtime requested an incompatible bind mode`
      : unverifiedExposureCollision
        ? `${failureMessage} | exposure port collision not verified: the guest reported EADDRINUSE on assigned port ${exposureNamedPorts.join("/")}, but no host listener owns it (${exposureCollisionDiagnosis ?? "owner unavailable"}); the runtime did not quarantine the pair`
        : failureMessage;
    throw new Error(
      `Failed to start runtime service "${serviceName}": ${actionableFailure}${serviceOutputExcerpt ? ` | output: ${serviceOutputExcerpt.trim()}` : ""}`,
    );
  });

  // Callers await readiness only after more work, and a deferred start only
  // after its transaction commits. A service that exits during that work must
  // not surface as an unhandled rejection; each awaiting caller still gets it.
  readinessPromise.catch(() => undefined);
  return { record, readiness: readinessPromise };
}

async function prepareRuntimeProvisioning(
  input: StartLocalRuntimeServiceInput,
): Promise<RuntimeServiceRecord | null> {
  const runtimeProvisionCommand = asString(input.runtimeProvisionCommand, "").trim();
  if (!runtimeProvisionCommand) return null;
  const coordinator = input.provisionCoordinator ?? createRuntimeProvisionCoordinator();
  if (coordinator.promise) {
    await coordinator.promise;
    return null;
  }

  const identity = resolveRuntimeServiceReuseIdentity({
    service: input.service,
    workspace: input.workspace,
    executionWorkspaceId: input.executionWorkspaceId,
    agent: input.agent,
    issue: input.issue,
    adapterEnv: input.adapterEnv,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
  });
  if (!identity.command) throw new Error(`Runtime service "${identity.serviceName}" is missing command`);
  const provisioningRecord = createProvisioningRuntimeServiceRecord(input, identity);
  await persistRuntimeServiceRecord(input.db, provisioningRecord);
  if (input.onLog) {
    await input.onLog(
      "stdout",
      `[service:${identity.serviceName}] provisioning runtime dependencies...\n`,
    );
  }

  try {
    coordinator.promise = runRuntimeProvisionWithWorkspaceMutex(input);
    await coordinator.promise;
    provisioningRecord.status = "starting";
    provisioningRecord.lastUsedAt = new Date().toISOString();
    await persistRuntimeServiceRecord(input.db, provisioningRecord);
    return provisioningRecord;
  } catch (error) {
    const nowIso = new Date().toISOString();
    provisioningRecord.status = "failed";
    provisioningRecord.healthStatus = "unhealthy";
    provisioningRecord.lastUsedAt = nowIso;
    provisioningRecord.stoppedAt = nowIso;
    await persistRuntimeServiceRecord(input.db, provisioningRecord).catch(() => undefined);
    if (input.onLog) {
      await input.onLog(
        "stderr",
        `[service:${provisioningRecord.serviceName}] runtime provisioning failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    throw error;
  }
}

async function startLocalRuntimeService(
  input: StartLocalRuntimeServiceInput,
  options?: { deferReadiness?: boolean },
): Promise<LocalRuntimeServiceStart> {
  const runtimeProvisionCommand = asString(input.runtimeProvisionCommand, "").trim();
  const provisioningRecord = input.preparedProvisioningRecord === undefined
    ? await prepareRuntimeProvisioning(input)
    : input.preparedProvisioningRecord;
  let started: LocalRuntimeServiceStart | null = null;
  const excludedPorts = new Set(input.excludedPorts ?? []);
  const portConfig = parseObject(input.service.port);
  const portType = asString(portConfig.type, "");
  const explicitPort = asNumber(portConfig.value, asNumber(input.service.port, 0));
  const fixedPortFallbackEnabled = Boolean(
    input.allowFixedPortFallback && portType !== "auto" && explicitPort > 0,
  );
  const retryBindCollisions = fixedPortFallbackEnabled || portType === "auto";
  const deferReadiness = Boolean(options?.deferReadiness);

  try {
    for (let attempt = 0; attempt < WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS; attempt += 1) {
      try {
        started = await spawnLocalRuntimeService({
          ...input,
          excludedPorts,
          runtimeServiceId: provisioningRecord?.id ?? input.runtimeServiceId,
        });
        if (runtimeProvisionCommand) {
          await persistRuntimeServiceRecord(input.db, started.record);
        }
        if (provisioningRecord && started.record.id !== provisioningRecord.id && input.db) {
          await input.db
            .delete(workspaceRuntimeServices)
            .where(eq(workspaceRuntimeServices.id, provisioningRecord.id));
        }
        if (!deferReadiness) {
          await started.readiness;
        }
        return started;
      } catch (error) {
        if (
          !(error instanceof RuntimeServicePortBindCollision)
          || !(retryBindCollisions || error.exposureReallocatable)
        ) {
          throw error;
        }
        excludedPorts.add(error.port);
        started = null;
      }
    }

    if (fixedPortFallbackEnabled && input.executionWorkspaceId) {
      throw await buildRuntimePortAllocationConflict({
        db: input.db,
        companyId: input.agent.companyId,
        executionWorkspaceId: input.executionWorkspaceId,
        preferredPort: explicitPort,
        attemptedPorts: [...excludedPorts],
      });
    }
    throw conflict("No safe automatically allocated runtime service port is available.", {
      code: "workspace_runtime_port_allocation_exhausted",
      attemptedPortCount: excludedPorts.size,
      remediation: "Retry the start or configure a different runtime service port.",
    });
  } catch (error) {
    if (
      !started
      && provisioningRecord
      && provisioningRecord.status === "starting"
      && !(await driftRefusalStoppedRuntimeServiceRow(input.db, provisioningRecord.id, error))
    ) {
      const nowIso = new Date().toISOString();
      provisioningRecord.status = "failed";
      provisioningRecord.healthStatus = "unhealthy";
      provisioningRecord.lastUsedAt = nowIso;
      provisioningRecord.stoppedAt = nowIso;
      await persistRuntimeServiceRecord(input.db, provisioningRecord).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * A checkout-drift refusal before spawn that shares the provisioning row id
 * (HTTPS exposure) already saved that row as stopped, with its exposure state
 * and broker handle. The stale in-memory provisioning object must not
 * overwrite it. Every other failed start is still recorded as failed.
 */
async function driftRefusalStoppedRuntimeServiceRow(db: Db | undefined, id: string, error: unknown) {
  if (!db) return false;
  if (!(error instanceof WorkspaceRuntimeValidationFailure)) return false;
  const validation = error.resultJson.workspaceValidation as { reason?: unknown } | undefined;
  if (validation?.reason !== "checkout_branch_drift") return false;
  const [row] = await db
    .select({ status: workspaceRuntimeServices.status })
    .from(workspaceRuntimeServices)
    .where(eq(workspaceRuntimeServices.id, id))
    .catch(() => []);
  return row?.status === "stopped";
}

function scheduleIdleStop(record: RuntimeServiceRecord) {
  clearIdleTimer(record);
  const stopType = asString(record.stopPolicy?.type, "manual");
  if (stopType !== "idle_timeout") return;
  const idleSeconds = Math.max(1, asNumber(record.stopPolicy?.idleSeconds, 1800));
  record.idleTimer = setTimeout(() => {
    stopRuntimeService(record.id).catch(() => undefined);
  }, idleSeconds * 1000);
}

async function cleanupRecordExposure(
  record: RuntimeServiceRecord,
  options?: { preserveFailure?: boolean },
) {
  if (!record.exposure) return;
  const previous = record.exposure;
  const ports = previous.listeners.map((listener) => listener.targetPort);
  const result = await deprovisionExposure(workspaceRuntimeExposureDeps, {
    runtimeId: record.id,
    handle: record.exposureHandle,
    ports,
  });
  for (const port of result.quarantinedPorts) quarantinedRuntimeExposurePorts.add(port);
  // Drop the in-process pair claim on teardown. The *lease* reservation is what
  // still protects the pair from another workspace (PAP-17419) — this only
  // releases the short-lived hold that keeps concurrent allocators apart, and
  // keeping it would block this very lane's own restart.
  if (record.port !== null && isRuntimeExposureAppPort(record.port)) {
    exposurePortPairClaims.release({ appPort: record.port, hmrPort: deriveViteHmrPort(record.port) });
  }
  if (result.status.state === "removed") {
    record.exposureHandle = null;
    record.exposure = options?.preserveFailure && previous.state === "failed"
      ? { ...previous, publicUrl: null, updatedAt: new Date().toISOString() }
      : { ...previous, state: "removed", publicUrl: null, lastError: null, updatedAt: new Date().toISOString() };
  } else {
    record.exposure = {
      ...previous,
      state: "cleanup_pending",
      publicUrl: null,
      lastError: result.status.lastError,
      updatedAt: new Date().toISOString(),
    };
  }
  record.url = null;
  await persistRuntimeServiceRecord(record.db, record).catch(() => undefined);
}

async function withRuntimeStopWork<T>(stop: () => Promise<T>): Promise<T> {
  runtimeStopsInFlight += 1;
  try { return await stop(); }
  catch (error) {
    runtimeReconstructionComplete = false;
    runtimeReconstructionEpoch += 1;
    throw error;
  } finally { runtimeStopsInFlight -= 1; }
}

async function stopRuntimeService(serviceId: string) {
  return withRuntimeStopWork(() => stopRuntimeServiceRecord(serviceId));
}

async function stopRuntimeServiceRecord(serviceId: string) {
  const record = runtimeServicesById.get(serviceId);
  if (!record) return;
  clearIdleTimer(record);
  // Remove any public exposure first, but keep the process registered and the
  // row non-stopped until verified termination succeeds.
  await cleanupRecordExposure(record);
  if (record.child && record.child.pid) {
    await terminateLocalService({
      pid: record.child.pid,
      processGroupId: record.processGroupId ?? record.child.pid,
      port: record.port,
    });
  } else if (record.providerRef) {
    const pid = Number.parseInt(record.providerRef, 10);
    if (Number.isInteger(pid) && pid > 0) {
      await terminateLocalService({
        pid,
        processGroupId: record.processGroupId,
        port: record.port,
      });
    }
  }
  record.status = "stopped";
  record.healthStatus = "unknown";
  record.lastUsedAt = new Date().toISOString();
  record.stoppedAt = new Date().toISOString();
  runtimeServicesById.delete(serviceId);
  if (record.reuseKey && runtimeServicesByReuseKey.get(record.reuseKey) === record.id) {
    runtimeServicesByReuseKey.delete(record.reuseKey);
  }
  if (record.child && record.child.pid) {
    await terminateLocalService({
      pid: record.child.pid,
      processGroupId: record.processGroupId ?? record.child.pid,
    });
  } else if (record.providerRef) {
    const pid = parseInt(record.providerRef, 10);
    if (Number.isInteger(pid) && pid > 0) {
      await terminateLocalService({
        pid,
        processGroupId: record.processGroupId,
      });
    }
  }
  await removeLocalServiceRegistryRecord(record.serviceKey);
  await persistRuntimeServiceRecord(record.db, record);
}

async function findHealthyRunningRuntimeService(reuseKey: string | null) {
  const existingId = reuseKey ? runtimeServicesByReuseKey.get(reuseKey) : null;
  const existing = existingId ? runtimeServicesById.get(existingId) : null;
  if (!existing || existing.status !== "running") return null;
  const healthInput = {
    db: existing.db,
    serviceName: existing.serviceName,
    command: existing.command,
    provider: existing.provider,
    port: existing.port,
    cwd: existing.cwd,
    executionWorkspaceId: existing.executionWorkspaceId,
    companyId: existing.companyId,
  };
  let healthy = await isRuntimeServiceUrlHealthy(existing.url, healthInput);
  if (!healthy) {
    // A single timeout or connection reset is not enough evidence to destroy a
    // shared runtime that active runs may still use. Confirm the failure after
    // a short bounded delay before entering the destructive replacement path.
    await delay(250);
    healthy = await isRuntimeServiceUrlHealthy(existing.url, healthInput);
  }
  if (healthy) return existing;
  if (existing.leaseRunIds.size > 0) {
    existing.healthStatus = "unhealthy";
    if (reuseKey && runtimeServicesByReuseKey.get(reuseKey) === existing.id) {
      runtimeServicesByReuseKey.delete(reuseKey);
    }
    await persistRuntimeServiceRecord(existing.db, existing);
    return null;
  }
  await stopRuntimeService(existing.id);
  return null;
}

async function markPersistedRuntimeServicesStoppedForExecutionWorkspace(input: {
  db: Db;
  executionWorkspaceId: string;
}) {
  const now = new Date();
  const exposureRows = await input.db
    .select({
      id: workspaceRuntimeServices.id,
      exposure: workspaceRuntimeServices.exposure,
      exposureHandle: workspaceRuntimeServices.exposureHandle,
    })
    .from(workspaceRuntimeServices)
    .where(
      and(
        eq(workspaceRuntimeServices.executionWorkspaceId, input.executionWorkspaceId),
        inArray(workspaceRuntimeServices.status, ["provisioning", "starting", "running"]),
      ),
    );
  for (const row of exposureRows) {
    if (!row.exposure) continue;
    const cleanup = await deprovisionExposure(workspaceRuntimeExposureDeps, {
      runtimeId: row.id,
      handle: row.exposureHandle,
      ports: row.exposure.listeners.map((listener) => listener.targetPort),
    });
    for (const port of cleanup.quarantinedPorts) quarantinedRuntimeExposurePorts.add(port);
    const exposure: RuntimeExposureStatus = {
      ...row.exposure,
      state: cleanup.status.state,
      publicUrl: null,
      lastError: cleanup.status.lastError,
      updatedAt: now.toISOString(),
    };
    await input.db
      .update(workspaceRuntimeServices)
      .set({
        exposure,
        exposureHandle: cleanup.status.state === "removed" ? null : row.exposureHandle,
        url: null,
      })
      .where(eq(workspaceRuntimeServices.id, row.id));
  }
  await input.db
    .update(workspaceRuntimeServices)
    .set({
      status: "stopped",
      healthStatus: "unknown",
      stoppedAt: now,
      lastUsedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(workspaceRuntimeServices.executionWorkspaceId, input.executionWorkspaceId),
        inArray(workspaceRuntimeServices.status, ["provisioning", "starting", "running"]),
      ),
    );
}

/**
 * Corroboration for a reclamation driven by persisted rows rather than by a live
 * operation (PAP-17285).
 *
 * `ownedListeners` is the broker's own current ownership view (`broker.list()`),
 * or `null` when the broker could not be reached. Passing it switches
 * `cleanupPersistedExposureRows` from "trust the row" to "trust the broker",
 * which is the difference between reclaiming what is actually published and
 * issuing removals from stale bookkeeping. Targeted stop paths omit it and keep
 * their existing behaviour, because there the caller named the runtime.
 */
interface ExposureReclaimCorroboration {
  ownedListeners: Array<{ runtimeId: string; port: number }> | null;
}

export type StaleExposureReclaimDecision =
  /** Broker unreachable: prove nothing, mutate nothing, surface cleanup_pending. */
  | { action: "defer"; reason: "broker_unreachable" }
  /** Broker owns nothing for this runtime: clear local bookkeeping, no Serve op. */
  | { action: "clear_bookkeeping"; reason: "not_owned_by_broker" }
  /** Broker still publishes this runtime's mapping: reclaiming it is correct. */
  | { action: "reclaim"; reason: "owned_by_broker" };

/**
 * Decide what a persisted-row-driven reclamation may do, given the broker's live
 * ownership view (PAP-17285).
 *
 * Extracted as a pure function because it is the entire safety contract for the
 * global startup sweep, and the sweep itself needs a database. Every branch is
 * asserted by reason code in `workspace-runtime-exposure-backfill.test.ts`.
 */
export function decideStaleExposureReclaim(input: {
  runtimeId: string;
  ownedListeners: Array<{ runtimeId: string; port: number }> | null;
}): StaleExposureReclaimDecision {
  if (input.ownedListeners === null) {
    return { action: "defer", reason: "broker_unreachable" };
  }
  const owned = input.ownedListeners.some((listener) => listener.runtimeId === input.runtimeId);
  return owned
    ? { action: "reclaim", reason: "owned_by_broker" }
    : { action: "clear_bookkeeping", reason: "not_owned_by_broker" };
}

async function cleanupPersistedExposureRows(
  db: Db,
  rows: Array<{
    id: string;
    exposure: RuntimeExposureStatus | null;
    exposureHandle: string | null;
  }>,
  corroboration?: ExposureReclaimCorroboration,
) {
  for (const row of rows) {
    if (!row.exposure) continue;

    if (corroboration) {
      // Fail closed toward PRESERVATION. A stale row is not evidence that a
      // mapping is ours to delete: rows outlive the lanes that created them, get
      // duplicated as ports are recycled, and can be days old. Reclaiming on that
      // basis alone is what destroyed the `42000/52000` mappings.
      const decision = decideStaleExposureReclaim({
        runtimeId: row.id,
        ownedListeners: corroboration.ownedListeners,
      });
      if (decision.action === "defer") {
        // Broker unreachable — we cannot prove anything. Never guess; surface it.
        await db
          .update(workspaceRuntimeServices)
          .set({
            exposure: {
              ...row.exposure,
              state: "cleanup_pending",
              publicUrl: null,
              lastError: decision.reason,
              updatedAt: new Date().toISOString(),
            },
          })
          .where(eq(workspaceRuntimeServices.id, row.id));
        continue;
      }
      if (decision.action === "clear_bookkeeping") {
        // The broker attributes nothing to this runtime, so there is nothing of
        // ours published. This is stale local bookkeeping: clear it WITHOUT
        // issuing any Serve mutation. `exposure.listeners` is retained so the
        // historical mapping stays inspectable and restorable.
        await db
          .update(workspaceRuntimeServices)
          .set({
            url: null,
            exposure: {
              ...row.exposure,
              state: "removed",
              publicUrl: null,
              lastError: null,
              updatedAt: new Date().toISOString(),
            },
            exposureHandle: null,
          })
          .where(eq(workspaceRuntimeServices.id, row.id));
        continue;
      }
    }

    const cleanup = await deprovisionExposure(workspaceRuntimeExposureDeps, {
      runtimeId: row.id,
      handle: row.exposureHandle,
      ports: row.exposure.listeners.map((listener) => listener.targetPort),
    });
    for (const port of cleanup.quarantinedPorts) quarantinedRuntimeExposurePorts.add(port);
    await db
      .update(workspaceRuntimeServices)
      .set({
        url: null,
        exposure: {
          ...row.exposure,
          state: cleanup.status.state,
          publicUrl: null,
          lastError: cleanup.status.lastError,
          updatedAt: new Date().toISOString(),
        },
        exposureHandle: cleanup.status.state === "removed" ? null : row.exposureHandle,
      })
      .where(eq(workspaceRuntimeServices.id, row.id));
  }
}

function registerRuntimeService(db: Db | undefined, record: RuntimeServiceRecord) {
  record.db = db;
  runtimeServicesById.set(record.id, record);
  if (record.reuseKey) {
    runtimeServicesByReuseKey.set(record.reuseKey, record.id);
  }

  record.child?.on("exit", (code, signal) => {
    const current = runtimeServicesById.get(record.id);
    if (!current) return;
    clearIdleTimer(current);
    current.status = code === 0 || signal === "SIGTERM" ? "stopped" : "failed";
    current.healthStatus = current.status === "failed" ? "unhealthy" : "unknown";
    current.lastUsedAt = new Date().toISOString();
    current.stoppedAt = new Date().toISOString();
    runtimeServicesById.delete(current.id);
    if (current.reuseKey && runtimeServicesByReuseKey.get(current.reuseKey) === current.id) {
      runtimeServicesByReuseKey.delete(current.reuseKey);
    }
    void (async () => {
      // The child exited on its own. Record the terminal status as best effort.
      // The persist can fail when a parent row is already gone: a caller can
      // delete the project or the company while this service still runs, and the
      // `project_id` foreign key then rejects the write. Catch every error here,
      // or the detached persist becomes an unhandled rejection and crashes the
      // host. This path runs off the child `exit` event, so no caller awaits it.
      try {
        await cleanupRecordExposure(current);
        await removeLocalServiceRegistryRecord(current.serviceKey);
        await persistRuntimeServiceRecord(db, current);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.warn(
          `[workspace-runtime] runtime service exit cleanup failed for ${current.id}: ${detail}`,
        );
      }
    })();
  });
}

function readRuntimeServiceEntries(config: Record<string, unknown>) {
  return listWorkspaceServiceCommandDefinitions(parseObject(config.workspaceRuntime))
    .map((command) => command.rawConfig);
}

export function listConfiguredRuntimeServiceEntries(config: Record<string, unknown>) {
  return readRuntimeServiceEntries(config);
}

function readConfiguredServiceStates(config: Record<string, unknown>) {
  const raw = parseObject(config.serviceStates);
  const states: WorkspaceRuntimeServiceStateMap = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === "running" || value === "stopped" || value === "manual") {
      states[key] = value;
    }
  }
  return states;
}

function readDesiredRuntimeState(value: unknown): WorkspaceRuntimeDesiredState | null {
  return value === "running" || value === "stopped" || value === "manual" ? value : null;
}

export function buildWorkspaceRuntimeDesiredStatePatch(input: {
  config: Record<string, unknown>;
  currentDesiredState: WorkspaceRuntimeDesiredState | null;
  currentServiceStates: WorkspaceRuntimeServiceStateMap | null | undefined;
  action: "start" | "stop" | "restart";
  serviceIndex?: number | null;
}): {
  desiredState: WorkspaceRuntimeDesiredState;
  serviceStates: WorkspaceRuntimeServiceStateMap | null;
} {
  const configuredServices = listConfiguredRuntimeServiceEntries(input.config);
  const fallbackState: WorkspaceRuntimeDesiredState = readDesiredRuntimeState(input.currentDesiredState) ?? "stopped";
  const nextServiceStates: WorkspaceRuntimeServiceStateMap = {};

  for (let index = 0; index < configuredServices.length; index += 1) {
    nextServiceStates[String(index)] = input.currentServiceStates?.[String(index)] ?? fallbackState;
  }

  const nextState: WorkspaceRuntimeDesiredState = input.action === "stop" ? "stopped" : "running";
  const applyActionState = (index: number) => {
    const key = String(index);
    // Manual services are intentionally left under operator control even when
    // an API action targets that individual service.
    if (nextServiceStates[key] === "manual") return;
    nextServiceStates[key] = nextState;
  };
  if (input.serviceIndex === undefined || input.serviceIndex === null) {
    for (let index = 0; index < configuredServices.length; index += 1) {
      applyActionState(index);
    }
  } else if (input.serviceIndex >= 0 && input.serviceIndex < configuredServices.length) {
    applyActionState(input.serviceIndex);
  }

  const desiredState = Object.values(nextServiceStates).some((state) => state === "running")
    ? "running"
    : Object.values(nextServiceStates).some((state) => state === "manual")
      ? "manual"
      : "stopped";

  return {
    desiredState,
    serviceStates: Object.keys(nextServiceStates).length > 0 ? nextServiceStates : null,
  };
}

function selectRuntimeServiceEntries(input: {
  config: Record<string, unknown>;
  serviceIndex?: number | null;
  respectDesiredStates?: boolean;
  defaultDesiredState?: WorkspaceRuntimeDesiredState | null;
  serviceStates?: WorkspaceRuntimeServiceStateMap | null;
}) {
  const entries = listConfiguredRuntimeServiceEntries(input.config);
  const states = input.serviceStates ?? readConfiguredServiceStates(input.config);
  const fallbackState: WorkspaceRuntimeDesiredState = readDesiredRuntimeState(input.defaultDesiredState) ?? "stopped";

  return entries.filter((_, index) => {
    if (input.serviceIndex !== undefined && input.serviceIndex !== null) {
      return index === input.serviceIndex;
    }
    if (!input.respectDesiredStates) return true;
    return (states[String(index)] ?? fallbackState) === "running";
  });
}

function selectRuntimeServicesForRun(config: Record<string, unknown>) {
  return selectRuntimeServiceEntries({
    config,
    respectDesiredStates: true,
    defaultDesiredState: readDesiredRuntimeState(config.desiredState) ?? "running",
    serviceStates: readConfiguredServiceStates(config),
  });
}

export async function listServicesNotStartedForRun(config: Record<string, unknown>): Promise<string[]> {
  if (!(await hostCommandsRestricted())) return [];
  return selectRuntimeServicesForRun(config).map((service) => asString(service.name, "").trim() || "unnamed service");
}

async function inspectPersistedRuntimeWorkspace(input: {
  db?: Db;
  companyId: string;
  executionWorkspaceId?: string | null;
}) {
  if (!input.db || !input.executionWorkspaceId) return { isolated: false, remote: false };
  const row = await input.db
    .select({ mode: executionWorkspaces.mode, metadata: executionWorkspaces.metadata })
    .from(executionWorkspaces)
    .where(
      and(
        eq(executionWorkspaces.id, input.executionWorkspaceId),
        eq(executionWorkspaces.companyId, input.companyId),
      ),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return { isolated: row?.mode === "isolated_workspace", remote: Boolean(readRemoteWorkspaceAuthority(row?.metadata)) };
}

type EnsureRuntimeServicesForRunInput = {
  db?: Db;
  runId: string;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  config: Record<string, unknown>;
  skipHostProvision?: boolean;
  adapterEnv: Record<string, string>;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  recorder?: WorkspaceOperationRecorder | null;
};

async function ensureRuntimeServicesForRunInvocation(
  input: EnsureRuntimeServicesForRunInput,
): Promise<RuntimeServiceRef[]> {
  const rawServices = selectRuntimeServicesForRun(input.config);
  const acquiredServiceIds: string[] = [];
  const refs: RuntimeServiceRef[] = [];
  const persistedWorkspace = await inspectPersistedRuntimeWorkspace({
    db: input.db,
    companyId: input.agent.companyId,
    executionWorkspaceId: input.executionWorkspaceId,
  });
  if (persistedWorkspace.remote) {
    if (rawServices.length > 0) {
      throw new WorkspaceRuntimeValidationFailure("Remote workspace storage does not support Core workspace services.",
        { reason: "remote_workspace_runtime_services_unsupported" });
    }
    return [];
  }
  const allowFixedPortFallback = persistedWorkspace.isolated;
  const runtimeProvision = input.skipHostProvision
    ? { command: "", kind: null }
    : resolveRuntimeProvision(input);
  const runtimeProvisionCommand = runtimeProvision.command;
  const provisionCoordinator = createRuntimeProvisionCoordinator();
  runtimeServiceLeasesByRun.set(input.runId, acquiredServiceIds);

  try {
    for (const service of rawServices) {
      const { scopeType, scopeId } = resolveServiceScopeId({
        service,
        workspace: input.workspace,
        executionWorkspaceId: input.executionWorkspaceId,
        issue: input.issue,
        runId: input.runId,
        agent: input.agent,
      });
      const reuseKey = resolveRuntimeServiceReuseIdentity({
        service,
        workspace: input.workspace,
        executionWorkspaceId: input.executionWorkspaceId,
        agent: input.agent,
        issue: input.issue,
        adapterEnv: input.adapterEnv,
        scopeType,
        scopeId,
      }).reuseKey;

      if (reuseKey) {
        const existing = await findHealthyRunningRuntimeService(reuseKey);
        if (existing) {
          existing.leaseRunIds.add(input.runId);
          existing.lastUsedAt = new Date().toISOString();
          existing.stoppedAt = null;
          clearIdleTimer(existing);
          void touchLocalServiceRegistryRecord(existing.serviceKey, {
            runtimeServiceId: existing.id,
            lastSeenAt: existing.lastUsedAt,
          });
          await persistRuntimeServiceRecord(input.db, existing);
          acquiredServiceIds.push(existing.id);
          refs.push(toRuntimeServiceRef(existing, { reused: true }));
          continue;
        }
      }

      const started = await startLocalRuntimeService({
        db: input.db,
        runId: input.runId,
        agent: input.agent,
        issue: input.issue,
        workspace: input.workspace,
        executionWorkspaceId: input.executionWorkspaceId,
        adapterEnv: input.adapterEnv,
        service,
        onLog: input.onLog,
        runtimeProvisionCommand,
        runtimeProvisionKind: runtimeProvision.kind,
        recorder: input.recorder,
        provisionCoordinator,
        allowFixedPortFallback,
        reuseKey,
        scopeType,
        scopeId,
      });
      const record = started.record;
      registerRuntimeService(input.db, record);
      await persistRuntimeServiceRecord(input.db, record);
      acquiredServiceIds.push(record.id);
      refs.push(toRuntimeServiceRef(record));
    }
  } catch (err) {
    await releaseRuntimeServicesForRun(input.runId);
    throw err;
  }

  return refs;
}

async function withRuntimeStartMutex<T>(ownerKey: string, start: () => Promise<T>): Promise<T> {
  const previous = runtimeControlStartByOwner.get(ownerKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  runtimeControlStartByOwner.set(ownerKey, queued);
  await previous;
  try {
    return await start();
  } finally {
    release();
    if (runtimeControlStartByOwner.get(ownerKey) === queued) runtimeControlStartByOwner.delete(ownerKey);
  }
}

function resolveRuntimeStartMutexPlan(input: {
  services: Array<Record<string, unknown>>;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  issue: ExecutionWorkspaceIssueRef | null;
  runId: string;
  agent: ExecutionWorkspaceAgentRef;
  adapterEnv: Record<string, string>;
}) {
  const fallbackOwnerId = input.executionWorkspaceId
    ?? input.workspace.workspaceId
    ?? path.resolve(input.workspace.cwd);
  const replacementReuseKeys: string[] = [];
  const keys = input.services.map((service) => {
    const { scopeType, scopeId } = resolveServiceScopeId({
      service,
      workspace: input.workspace,
      executionWorkspaceId: input.executionWorkspaceId,
      issue: input.issue,
      runId: input.runId,
      agent: input.agent,
    });
    const reuseKey = resolveRuntimeServiceReuseIdentity({
      service,
      workspace: input.workspace,
      executionWorkspaceId: input.executionWorkspaceId,
      agent: input.agent,
      issue: input.issue,
      adapterEnv: input.adapterEnv,
      scopeType,
      scopeId,
    }).reuseKey;
    // Converge all callers that can replace an existing shared runtime on its
    // reuse identity. For an initial start, retain owner-level concurrency so
    // the exposure allocator's in-flight pair claims remain authoritative.
    if (
      reuseKey
      && (runtimeServicesByReuseKey.has(reuseKey) || runtimeReplacementClaimsByReuseKey.has(reuseKey))
    ) {
      runtimeReplacementClaimsByReuseKey.set(
        reuseKey,
        (runtimeReplacementClaimsByReuseKey.get(reuseKey) ?? 0) + 1,
      );
      replacementReuseKeys.push(reuseKey);
      return `reuse:${reuseKey}`;
    }
    return `${input.agent.companyId}:owner:${fallbackOwnerId}`;
  });
  return {
    ownerKeys: [...new Set(keys)].sort(),
    replacementReuseKeys,
  };
}

function releaseRuntimeReplacementClaims(reuseKeys: string[]) {
  for (const reuseKey of reuseKeys) {
    const next = (runtimeReplacementClaimsByReuseKey.get(reuseKey) ?? 1) - 1;
    if (next <= 0) runtimeReplacementClaimsByReuseKey.delete(reuseKey);
    else runtimeReplacementClaimsByReuseKey.set(reuseKey, next);
  }
}

async function withRuntimeStartMutexes<T>(
  ownerKeys: string[],
  start: () => Promise<T>,
): Promise<T> {
  const acquire = async (index: number): Promise<T> => {
    const ownerKey = ownerKeys[index];
    if (!ownerKey) return await start();
    return await withRuntimeStartMutex(ownerKey, () => acquire(index + 1));
  };
  return await acquire(0);
}

async function withRuntimeServiceSourceLocks<T>(input: {
  db?: Db; workspace: RealizedExecutionWorkspace; agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null; adapterEnv: Record<string, string>; services: Record<string, unknown>[];
}, action: () => Promise<T>): Promise<T> {
  if (!input.db || input.services.length === 0) return action();
  const paths = [...localWorkspaceSourcePaths({ cwd: input.workspace.cwd, providerRef: input.workspace.worktreePath }),
    input.workspace.baseCwd, ...input.services.map(service =>
    resolveRuntimeServiceReuseIdentity({ ...input, service, scopeType: "project_workspace", scopeId: input.workspace.workspaceId }).serviceCwd)];
  const projectIds: string[] = [], issueIds: string[] = [];
  for (const cwd of new Set(paths)) {
    // A checkout Git cannot read (e.g. an unreadable `.git`) yields no lock
    // identities here; the recorded-branch drift guard downstream refuses
    // the start as checkout_unreadable instead of this scoping read
    // failing the request. Other identity reads keep propagating.
    const identities = await workspaceSourceIdentities(input.agent.companyId, cwd)
      .catch(() => ({ projectIds: [] as string[], issueIds: [] as string[] }));
    projectIds.push(...identities.projectIds);
    issueIds.push(...identities.issueIds);
  }
  return withWorkspaceSourceLocks(input.db, { companyId: input.agent.companyId, projectIds, issueIds }, action);
}

export async function ensureRuntimeServicesForRun(
  input: EnsureRuntimeServicesForRunInput,
): Promise<RuntimeServiceRef[]> {
  if (await hostCommandsRestricted()) return [];
  const services = selectRuntimeServicesForRun(input.config);
  const mutexPlan = resolveRuntimeStartMutexPlan({
    services,
    workspace: input.workspace,
    executionWorkspaceId: input.executionWorkspaceId,
    issue: input.issue,
    runId: input.runId,
    agent: input.agent,
    adapterEnv: input.adapterEnv,
  });
  try {
    return await withRuntimeStartMutexes(
      mutexPlan.ownerKeys,
      () => withRuntimeServiceSourceLocks({ ...input, services }, () => ensureRuntimeServicesForRunInvocation(input)),
    );
  } finally {
    releaseRuntimeReplacementClaims(mutexPlan.replacementReuseKeys);
  }
}

type StartRuntimeServicesForWorkspaceControlInput = {
  db?: Db;
  invocationId?: string;
  actor: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  config: Record<string, unknown>;
  adapterEnv: Record<string, string>;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  recorder?: WorkspaceOperationRecorder | null;
  serviceIndex?: number | null;
  runtimeServiceId?: string | null;
  respectDesiredStates?: boolean;
  assertRecordedCheckoutBranch?: boolean;
};

type WorkspaceControlStartBatch = {
  refs: RuntimeServiceRef[];
  pendingReadiness: PendingRuntimeServiceReadiness[];
  startedServiceIds: string[];
};

async function startRuntimeServicesForWorkspaceControlUnlocked(
  input: StartRuntimeServicesForWorkspaceControlInput,
  rawServices: Record<string, unknown>[],
  invocationId: string,
  persistenceDb = input.db,
  registryDb = input.db,
  options?: {
    deferReadiness?: boolean;
    allowFixedPortFallback?: boolean;
    runtimeProvisionCommand?: string;
    runtimeProvisionKind?: RuntimeProvisionKind | null;
    provisionCoordinator?: RuntimeProvisionCoordinator;
    preparedProvisioning?: {
      service: Record<string, unknown>;
      record: RuntimeServiceRecord;
    } | null;
    excludedPorts?: ReadonlySet<number>;
  },
): Promise<WorkspaceControlStartBatch> {
  const refs: RuntimeServiceRef[] = [];
  const pendingReadiness: PendingRuntimeServiceReadiness[] = [];
  const startedServiceIds: string[] = [];
  const requestedRuntimeServiceId = rawServices.length === 1 ? input.runtimeServiceId : null;

  for (const service of rawServices) {
    const { scopeType, scopeId } = resolveServiceScopeId({
      service,
      workspace: input.workspace,
      executionWorkspaceId: input.executionWorkspaceId,
      issue: input.issue,
      runId: invocationId,
      agent: input.actor,
    });
    const reuseKey = resolveRuntimeServiceReuseIdentity({
      service,
      workspace: input.workspace,
      executionWorkspaceId: input.executionWorkspaceId,
      agent: input.actor,
      issue: input.issue,
      adapterEnv: input.adapterEnv,
      scopeType,
      scopeId,
    }).reuseKey;

    if (reuseKey) {
      const existing = await findHealthyRunningRuntimeService(reuseKey);
      if (existing && (!requestedRuntimeServiceId || existing.id === requestedRuntimeServiceId)) {
        const prepared = options?.preparedProvisioning;
        if (prepared?.service === service && prepared.record.id !== existing.id && persistenceDb) {
          await persistenceDb
            .delete(workspaceRuntimeServices)
            .where(eq(workspaceRuntimeServices.id, prepared.record.id));
        }
        existing.lastUsedAt = new Date().toISOString();
        existing.stoppedAt = null;
        clearIdleTimer(existing);
        void touchLocalServiceRegistryRecord(existing.serviceKey, {
          runtimeServiceId: existing.id,
          lastSeenAt: existing.lastUsedAt,
        });
        await persistRuntimeServiceRecord(persistenceDb, existing);
        refs.push(toRuntimeServiceRef(existing, { reused: true }));
        continue;
      }
    }

    const startInput: StartLocalRuntimeServiceInput = {
      db: persistenceDb,
      runId: invocationId,
      leaseRunId: null,
      startedByRunId: null,
      agent: input.actor,
      issue: input.issue,
      workspace: input.workspace,
      executionWorkspaceId: input.executionWorkspaceId,
      adapterEnv: input.adapterEnv,
      service,
      onLog: input.onLog,
      runtimeProvisionCommand: options?.runtimeProvisionCommand,
      runtimeProvisionKind: options?.runtimeProvisionKind,
      recorder: input.recorder,
      provisionCoordinator: options?.provisionCoordinator,
      preparedProvisioningRecord:
        options?.preparedProvisioning?.service === service
          ? options.preparedProvisioning.record
          : undefined,
      allowFixedPortFallback: options?.allowFixedPortFallback,
      excludedPorts: options?.excludedPorts,
      runtimeServiceId: requestedRuntimeServiceId ?? undefined,
      reuseKey,
      scopeType,
      scopeId,
      assertRecordedCheckoutBranch: input.assertRecordedCheckoutBranch === true,
    };

    // Manually controlled services are not tied to a heartbeat run lifecycle, so they do not
    // retain a run lease and never persist a startedByRunId foreign key.
    const started = await startLocalRuntimeService(startInput, {
      deferReadiness: options?.deferReadiness,
    });
    registerRuntimeService(registryDb, started.record);
    await persistRuntimeServiceRecord(persistenceDb, started.record);
    refs.push(toRuntimeServiceRef(started.record));

    // A branch-checked managed start tracks every deferred start, not only one
    // still `starting`: a service that exits while the row above is persisted
    // is already finalized, and its readiness rejection must still fail the
    // start. Other starts keep tracking only `starting` rows, so such an exit
    // still resolves with its finalized record; widening that is a known follow-up.
    const trackReadiness =
      input.assertRecordedCheckoutBranch === true || started.record.status === "starting";
    if (options?.deferReadiness && trackReadiness && !started.record.reused) {
      pendingReadiness.push({ ...started, service });
      startedServiceIds.push(started.record.id);
    }
  }

  return { refs, pendingReadiness, startedServiceIds };
}

async function lockWorkspaceRuntimeStartParents(
  db: Db,
  input: StartRuntimeServicesForWorkspaceControlInput,
) {
  let allowFixedPortFallback = false;
  if (input.executionWorkspaceId) {
    const [lockedExecutionWorkspace] = await db
      .select({ id: executionWorkspaces.id, mode: executionWorkspaces.mode })
      .from(executionWorkspaces)
      .where(
        and(
          eq(executionWorkspaces.id, input.executionWorkspaceId),
          eq(executionWorkspaces.companyId, input.actor.companyId),
        ),
      )
      .for("update");
    if (!lockedExecutionWorkspace) throw new Error("Execution workspace not found before starting runtime services");
    allowFixedPortFallback = lockedExecutionWorkspace.mode === "isolated_workspace";
  }

  if (input.workspace.workspaceId) {
    const [lockedProjectWorkspace] = await db
      .select({ id: projectWorkspaces.id })
      .from(projectWorkspaces)
      .where(
        and(
          eq(projectWorkspaces.id, input.workspace.workspaceId),
          eq(projectWorkspaces.companyId, input.actor.companyId),
        ),
      )
      .for("update");
    if (!lockedProjectWorkspace) throw new Error("Project workspace not found before starting runtime services");
  }

  return allowFixedPortFallback;
}

function canRetryDeferredPortBindCollision(
  service: Record<string, unknown>,
  allowFixedPortFallback: boolean,
) {
  const portConfig = parseObject(service.port);
  const portType = asString(portConfig.type, "");
  const explicitPort = asNumber(portConfig.value, asNumber(service.port, 0));
  return portType === "auto" || Boolean(allowFixedPortFallback && explicitPort > 0);
}

async function discardFailedDeferredRuntimeStart(db: Db, record: RuntimeServiceRecord) {
  clearIdleTimer(record);
  if (runtimeServicesById.get(record.id) === record) runtimeServicesById.delete(record.id);
  if (record.reuseKey && runtimeServicesByReuseKey.get(record.reuseKey) === record.id) {
    runtimeServicesByReuseKey.delete(record.reuseKey);
  }
  await removeLocalServiceRegistryRecord(record.serviceKey).catch(() => undefined);
  await persistRuntimeServiceRecord(db, record);
}

async function startRuntimeServicesForWorkspaceControlInvocation(
  input: StartRuntimeServicesForWorkspaceControlInput,
): Promise<RuntimeServiceRef[]> {
  const rawServices = selectRuntimeServiceEntries({
    config: input.config,
    serviceIndex: input.serviceIndex,
    respectDesiredStates: input.respectDesiredStates,
    defaultDesiredState: readDesiredRuntimeState(input.config.desiredState) ?? "stopped",
    serviceStates: readConfiguredServiceStates(input.config),
  });
  const invocationId = input.invocationId ?? randomUUID();
  const runtimeProvision = resolveRuntimeProvision(input);
  const runtimeProvisionCommand = runtimeProvision.command;
  const provisionCoordinator = createRuntimeProvisionCoordinator();
  const hasHttpsExposure = await anyRuntimeServiceUsesHttpsExposure(rawServices);

  if (
    rawServices.length === 0
    || !input.db
    || (!input.executionWorkspaceId && !input.workspace.workspaceId)
    // The reservation row must commit before the backend binds. Keeping this
    // path outside the parent-row transaction avoids a crash window where the
    // broker lease exists but the DB transaction has not committed its handle.
    || hasHttpsExposure
  ) {
    const batch = await startRuntimeServicesForWorkspaceControlUnlocked(
      input,
      rawServices,
      invocationId,
      input.db,
      input.db,
      {
        runtimeProvisionCommand,
        runtimeProvisionKind: runtimeProvision.kind,
        provisionCoordinator,
      },
    );
    return batch.refs;
  }

  let startBatch: WorkspaceControlStartBatch = {
    refs: [],
    pendingReadiness: [],
    startedServiceIds: [],
  };
  let preparedProvisioning: {
    service: Record<string, unknown>;
    record: RuntimeServiceRecord;
  } | null = null;
  let allowFixedPortFallback = false;
  try {
    if (runtimeProvisionCommand) {
      for (const service of rawServices) {
        const { scopeType, scopeId } = resolveServiceScopeId({
          service,
          workspace: input.workspace,
          executionWorkspaceId: input.executionWorkspaceId,
          issue: input.issue,
          runId: invocationId,
          agent: input.actor,
        });
        const reuseKey = resolveRuntimeServiceReuseIdentity({
          service,
          workspace: input.workspace,
          executionWorkspaceId: input.executionWorkspaceId,
          agent: input.actor,
          issue: input.issue,
          adapterEnv: input.adapterEnv,
          scopeType,
          scopeId,
        }).reuseKey;
        const existing = await findHealthyRunningRuntimeService(reuseKey);
        if (existing) continue;

        const record = await prepareRuntimeProvisioning({
          db: input.db,
          runId: invocationId,
          leaseRunId: null,
          startedByRunId: null,
          agent: input.actor,
          issue: input.issue,
          workspace: input.workspace,
          executionWorkspaceId: input.executionWorkspaceId,
          adapterEnv: input.adapterEnv,
          service,
          onLog: input.onLog,
          runtimeProvisionCommand,
          runtimeProvisionKind: runtimeProvision.kind,
          recorder: input.recorder,
          provisionCoordinator,
          reuseKey,
          scopeType,
          scopeId,
        });
        if (record) preparedProvisioning = { service, record };
        break;
      }
    }

    await input.db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      allowFixedPortFallback = await lockWorkspaceRuntimeStartParents(txDb, input);

      // Branch reconciliation takes these same parent row locks before mutating
      // a recorded branch. Persisting a `starting` service row before commit closes
      // the process-start window without holding the DB transaction for readiness.
      startBatch = await startRuntimeServicesForWorkspaceControlUnlocked(
        { ...input, db: txDb },
        rawServices,
        invocationId,
        txDb,
        input.db,
        {
          deferReadiness: true,
          allowFixedPortFallback,
          runtimeProvisionCommand,
          runtimeProvisionKind: runtimeProvision.kind,
          provisionCoordinator,
          preparedProvisioning,
        },
      );
    });

    // Readiness never uses the transaction-scoped DB handle. A late bind collision is
    // recorded after commit, then only the next bounded reservation re-enters a short
    // parent-locked transaction. Slow builds therefore cannot retain the parent locks.
    for (const initialPending of startBatch.pendingReadiness) {
      let pending: PendingRuntimeServiceReadiness | null = initialPending;
      const excludedPorts = new Set<number>();

      while (pending) {
        try {
          await pending.readiness;
          await persistRuntimeServiceRecord(input.db, pending.record);
          break;
        } catch (error) {
          await discardFailedDeferredRuntimeStart(input.db, pending.record);
          if (
            !(error instanceof RuntimeServicePortBindCollision)
            || !canRetryDeferredPortBindCollision(pending.service, allowFixedPortFallback)
          ) {
            throw error;
          }

          excludedPorts.add(error.port);
          if (excludedPorts.size >= WORKSPACE_RUNTIME_PORT_ALLOCATION_ATTEMPTS) {
            const portConfig = parseObject(pending.service.port);
            const portType = asString(portConfig.type, "");
            const preferredPort = asNumber(portConfig.value, asNumber(pending.service.port, 0));
            if (allowFixedPortFallback && portType !== "auto" && preferredPort > 0 && input.executionWorkspaceId) {
              throw await buildRuntimePortAllocationConflict({
                db: input.db,
                companyId: input.actor.companyId,
                executionWorkspaceId: input.executionWorkspaceId,
                preferredPort,
                attemptedPorts: [...excludedPorts],
              });
            }
            throw conflict("No safe automatically allocated runtime service port is available.", {
              code: "workspace_runtime_port_allocation_exhausted",
              attemptedPortCount: excludedPorts.size,
              remediation: "Retry the start or configure a different runtime service port.",
            });
          }

          const failedRecordId = pending.record.id;
          let retryBatch: WorkspaceControlStartBatch = {
            refs: [],
            pendingReadiness: [],
            startedServiceIds: [],
          };
          let retryAllowsFixedPortFallback = false;
          await input.db.transaction(async (tx) => {
            const txDb = tx as unknown as Db;
            retryAllowsFixedPortFallback = await lockWorkspaceRuntimeStartParents(txDb, input);
            if (!canRetryDeferredPortBindCollision(pending!.service, retryAllowsFixedPortFallback)) {
              throw error;
            }
            retryBatch = await startRuntimeServicesForWorkspaceControlUnlocked(
              { ...input, db: txDb },
              [pending!.service],
              invocationId,
              txDb,
              input.db,
              {
                deferReadiness: true,
                allowFixedPortFallback: retryAllowsFixedPortFallback,
                provisionCoordinator,
                excludedPorts,
              },
            );
          });
          allowFixedPortFallback = retryAllowsFixedPortFallback;
          for (const serviceId of retryBatch.startedServiceIds) {
            if (!startBatch.startedServiceIds.includes(serviceId)) {
              startBatch.startedServiceIds.push(serviceId);
            }
          }
          const replacementRef = retryBatch.refs[0];
          const failedRefIndex = startBatch.refs.findIndex((ref) => ref.id === failedRecordId);
          if (replacementRef && failedRefIndex >= 0) startBatch.refs[failedRefIndex] = replacementRef;
          pending = retryBatch.pendingReadiness[0] ?? null;
        }
      }
    }

    return startBatch.refs.map((ref) => {
      const record = runtimeServicesById.get(ref.id);
      return record ? toRuntimeServiceRef(record, { reused: ref.reused }) : ref;
    });
  } catch (error) {
    for (const serviceId of startBatch.startedServiceIds) {
      await stopRuntimeService(serviceId).catch(() => undefined);
    }
    if (preparedProvisioning && startBatch.startedServiceIds.length === 0) {
      const nowIso = new Date().toISOString();
      preparedProvisioning.record.status = "failed";
      preparedProvisioning.record.healthStatus = "unhealthy";
      preparedProvisioning.record.lastUsedAt = nowIso;
      preparedProvisioning.record.stoppedAt = nowIso;
      await persistRuntimeServiceRecord(input.db, preparedProvisioning.record).catch(() => undefined);
    }
    throw error;
  }
}

export async function startRuntimeServicesForWorkspaceControl(
  input: StartRuntimeServicesForWorkspaceControlInput,
): Promise<RuntimeServiceRef[]> {
  if (await hostCommandsRestricted()) return [];
  const services = selectRuntimeServiceEntries({
    config: input.config,
    serviceIndex: input.serviceIndex,
    respectDesiredStates: input.respectDesiredStates,
    defaultDesiredState: readDesiredRuntimeState(input.config.desiredState) ?? "stopped",
    serviceStates: readConfiguredServiceStates(input.config),
  });
  if (services.length === 0) return [];
  const invocationId = input.invocationId ?? "workspace_control";
  const mutexPlan = resolveRuntimeStartMutexPlan({
    services,
    workspace: input.workspace,
    executionWorkspaceId: input.executionWorkspaceId,
    issue: input.issue,
    runId: invocationId,
    agent: input.actor,
    adapterEnv: input.adapterEnv,
  });
  try {
    return await withRuntimeStartMutexes(
      mutexPlan.ownerKeys,
      () => withRuntimeServiceSourceLocks({ ...input, agent: input.actor, services }, async () => {
        if (!input.db || !input.executionWorkspaceId) return startRuntimeServicesForWorkspaceControlInvocation(input);
        // Startup and direct callers can bypass the HTTP operation recorder.
        // Keep migration fenced through provision/bind/persistence, including the
        // HTTPS path which intentionally commits its reservation before binding.
        return withExecutionWorkspaceLifecycleLock(input.db, input.executionWorkspaceId, async (tx) => {
          const [fresh] = await tx.select({ cwd: executionWorkspaces.cwd, metadata: executionWorkspaces.metadata })
            .from(executionWorkspaces).where(and(eq(executionWorkspaces.id, input.executionWorkspaceId!),
              eq(executionWorkspaces.companyId, input.actor.companyId)));
          if (!fresh) throw new Error("Execution workspace not found before starting runtime services");
          if (readRemoteWorkspaceAuthority(fresh.metadata)) {
            throw unprocessable("Workspace commands are not supported for remote workspaces yet. Run the command through an agent task.",
              { code: "remote_workspace_runtime_commands_unsupported" });
          }
          if (fresh.metadata?.remoteWorkspaceMigration) {
            throw conflict("The workspace is being moved to remote storage. Retry after migration completes.",
              { code: "workspace_runtime_migration_in_progress" });
          }
          if (fresh.cwd !== input.workspace.cwd) {
            throw conflict("Execution workspace changed before command admission.", { code: "workspace_runtime_authority_changed" });
          }
          return startRuntimeServicesForWorkspaceControlInvocation(input);
        });
      }),
    );
  } finally {
    releaseRuntimeReplacementClaims(mutexPlan.replacementReuseKeys);
  }
}

export async function releaseRuntimeServicesForRun(runId: string) {
  const acquired = runtimeServiceLeasesByRun.get(runId) ?? [];
  runtimeServiceLeasesByRun.delete(runId);
  for (const serviceId of acquired) {
    const record = runtimeServicesById.get(serviceId);
    if (!record) continue;
    record.leaseRunIds.delete(runId);
    record.lastUsedAt = new Date().toISOString();
    const stopType = asString(record.stopPolicy?.type, record.lifecycle === "ephemeral" ? "on_run_finish" : "manual");
    await persistRuntimeServiceRecord(record.db, record);
    if (record.leaseRunIds.size === 0) {
      const detachedUnhealthySharedRuntime = record.healthStatus === "unhealthy"
        && Boolean(record.reuseKey)
        && runtimeServicesByReuseKey.get(record.reuseKey!) !== record.id;
      if (
        record.lifecycle === "ephemeral"
        || stopType === "on_run_finish"
        || detachedUnhealthySharedRuntime
      ) {
        await stopRuntimeService(serviceId);
        continue;
      }
      scheduleIdleStop(record);
    }
  }
}

export async function stopRuntimeServicesForExecutionWorkspace(input: Parameters<typeof stopRuntimeServicesForExecutionWorkspaceOwned>[0]) {
  return withRuntimeStopWork(() => stopRuntimeServicesForExecutionWorkspaceOwned(input));
}

async function stopRuntimeServicesForExecutionWorkspaceOwned(input: {
  db?: Db;
  executionWorkspaceId: string;
  workspaceCwd?: string | null;
  runtimeServiceId?: string | null;
}) {
  const normalizedWorkspaceCwd = input.workspaceCwd ? path.resolve(input.workspaceCwd) : null;
  const matchingServiceIds = Array.from(runtimeServicesById.values())
    .filter((record) => {
      if (input.runtimeServiceId) return record.id === input.runtimeServiceId;
      if (record.executionWorkspaceId === input.executionWorkspaceId) return true;
      if (!normalizedWorkspaceCwd || !record.cwd) return false;
      const resolvedCwd = path.resolve(record.cwd);
      return (
        resolvedCwd === normalizedWorkspaceCwd ||
        resolvedCwd.startsWith(`${normalizedWorkspaceCwd}${path.sep}`)
      );
    })
    .map((record) => record.id);

  for (const serviceId of matchingServiceIds) {
    await stopRuntimeService(serviceId);
  }

  if (input.db) {
    if (input.runtimeServiceId) {
      const now = new Date();
      const rows = await input.db
        .select({
          id: workspaceRuntimeServices.id,
          exposure: workspaceRuntimeServices.exposure,
          exposureHandle: workspaceRuntimeServices.exposureHandle,
        })
        .from(workspaceRuntimeServices)
        .where(eq(workspaceRuntimeServices.id, input.runtimeServiceId));
      await cleanupPersistedExposureRows(input.db, rows);
      await input.db
        .update(workspaceRuntimeServices)
        .set({
          status: "stopped",
          healthStatus: "unknown",
          stoppedAt: now,
          lastUsedAt: now,
          updatedAt: now,
        })
        .where(eq(workspaceRuntimeServices.id, input.runtimeServiceId));
    } else {
      await markPersistedRuntimeServicesStoppedForExecutionWorkspace({
        db: input.db,
        executionWorkspaceId: input.executionWorkspaceId,
      });
    }
  }
}

export async function stopRuntimeServicesForProjectWorkspace(input: Parameters<typeof stopRuntimeServicesForProjectWorkspaceOwned>[0]) {
  return withRuntimeStopWork(() => stopRuntimeServicesForProjectWorkspaceOwned(input));
}

async function stopRuntimeServicesForProjectWorkspaceOwned(input: {
  db?: Db;
  projectWorkspaceId: string;
  runtimeServiceId?: string | null;
}) {
  const matchingServiceIds = Array.from(runtimeServicesById.values())
    .filter((record) => {
      if (input.runtimeServiceId) return record.id === input.runtimeServiceId;
      return record.projectWorkspaceId === input.projectWorkspaceId && record.scopeType === "project_workspace";
    })
    .map((record) => record.id);

  for (const serviceId of matchingServiceIds) {
    await stopRuntimeService(serviceId);
  }

  if (input.db) {
    const now = new Date();
    const exposureCondition = input.runtimeServiceId
      ? eq(workspaceRuntimeServices.id, input.runtimeServiceId)
      : and(
          eq(workspaceRuntimeServices.projectWorkspaceId, input.projectWorkspaceId),
          eq(workspaceRuntimeServices.scopeType, "project_workspace"),
          inArray(workspaceRuntimeServices.status, ["provisioning", "starting", "running"]),
        );
    const exposureRows = await input.db
      .select({
        id: workspaceRuntimeServices.id,
        exposure: workspaceRuntimeServices.exposure,
        exposureHandle: workspaceRuntimeServices.exposureHandle,
      })
      .from(workspaceRuntimeServices)
      .where(exposureCondition);
    await cleanupPersistedExposureRows(input.db, exposureRows);
    await input.db
      .update(workspaceRuntimeServices)
      .set({
        status: "stopped",
        healthStatus: "unknown",
        stoppedAt: now,
        lastUsedAt: now,
        updatedAt: now,
      })
      .where(
        exposureCondition,
      );
  }
}

export async function listWorkspaceRuntimeServicesForProjectWorkspaces(
  db: Db,
  companyId: string,
  projectWorkspaceIds: string[],
) {
  if (projectWorkspaceIds.length === 0) return new Map<string, typeof workspaceRuntimeServices.$inferSelect[]>();
  const rows = await db
    .select()
    .from(workspaceRuntimeServices)
    .where(
      and(
        eq(workspaceRuntimeServices.companyId, companyId),
        inArray(workspaceRuntimeServices.projectWorkspaceId, projectWorkspaceIds),
        eq(workspaceRuntimeServices.scopeType, "project_workspace"),
      ),
    )
    .orderBy(desc(workspaceRuntimeServices.updatedAt), desc(workspaceRuntimeServices.createdAt));

  const grouped = new Map<string, typeof workspaceRuntimeServices.$inferSelect[]>();
  for (const row of rows) {
    if (!row.projectWorkspaceId) continue;
    const existing = grouped.get(row.projectWorkspaceId);
    if (existing) existing.push(row);
    else grouped.set(row.projectWorkspaceId, [row]);
  }
  return grouped;
}

/**
 * Statuses that mean "there is, or is supposed to be, a live backend process".
 * A row in one of these states is what the backfill has to reprovision; a
 * `stopped` row simply picks the default up on its next start.
 */
const LIVE_RUNTIME_SERVICE_STATUSES = new Set(["provisioning", "starting", "running"]);

export type ManagedRuntimeExposureBackfillDecision = {
  action: "keep" | "reprovision";
  reason: string;
};

/**
 * Decide what the HTTPS backfill should do with one persisted runtime-service
 * row (PAP-17158).
 *
 * Pure so every branch is directly testable: the reasons below are the whole
 * contract for which pre-feature workspaces get upgraded and which are left
 * exactly as they are.
 *
 * `declaredIntent === null` means no configured service entry could be matched
 * to this row. Such a row is deliberately left alone: reprovisioning works by
 * stopping the HTTP backend and letting the desired-state restart bring it back
 * with exposure, so without a config to restart from we would take a service
 * down and never bring it back.
 */
export function decideManagedRuntimeExposureBackfill(input: {
  mode: ManagedRuntimeHttpsMode;
  brokerAvailable: boolean;
  provider: string;
  serviceName: string;
  command: string | null;
  status: string;
  hasExposure: boolean;
  declaredIntent: RuntimeExposureIntent | null;
}): ManagedRuntimeExposureBackfillDecision {
  if (input.mode === "off") return { action: "keep", reason: "https_default_disabled" };
  if (input.provider !== "local_process") return { action: "keep", reason: "not_a_managed_local_process" };
  // Idempotence: a row that already carries exposure state is never re-driven,
  // so repeated deploys and restarts converge instead of churning listeners.
  if (input.hasExposure) return { action: "keep", reason: "already_exposed" };
  if (input.declaredIntent === "disabled") return { action: "keep", reason: "deliberate_opt_out" };
  if (input.declaredIntent === null) return { action: "keep", reason: "no_configured_service_entry" };
  if (!isManagedHttpsDefaultCandidate({ serviceName: input.serviceName, command: input.command })) {
    return { action: "keep", reason: "unmanaged_or_custom_service" };
  }
  if (input.mode !== "force" && !input.brokerAvailable) {
    return { action: "keep", reason: "broker_unavailable" };
  }
  if (!LIVE_RUNTIME_SERVICE_STATUSES.has(input.status)) {
    return { action: "keep", reason: "stopped_defaults_on_next_start" };
  }
  return { action: "reprovision", reason: "http_only_managed_service" };
}

/**
 * Look up the exposure intent a persisted runtime-service row inherits from its
 * owning workspace configuration, by matching the row's service name against the
 * configured entries. Returns null when no entry matches.
 */
async function buildPersistedRuntimeExposureIntentLookup(db: Db) {
  const [projectWorkspaceRows, executionWorkspaceRows] = await Promise.all([
    db.select().from(projectWorkspaces),
    db.select().from(executionWorkspaces),
  ]);
  const projectRuntimeById = new Map(projectWorkspaceRows.map((row) => [
    row.id,
    readProjectWorkspaceRuntimeConfig((row.metadata as Record<string, unknown> | null) ?? null)?.workspaceRuntime ?? null,
  ] as const));
  const executionRuntimeById = new Map(executionWorkspaceRows.map((row) => [
    row.id,
    readExecutionWorkspaceConfig((row.metadata as Record<string, unknown> | null) ?? null)?.workspaceRuntime
      ?? (row.projectWorkspaceId ? projectRuntimeById.get(row.projectWorkspaceId) ?? null : null),
  ] as const));

  return (row: {
    serviceName: string;
    projectWorkspaceId: string | null;
    executionWorkspaceId: string | null;
  }): RuntimeExposureIntent | null => {
    const runtime = (row.executionWorkspaceId ? executionRuntimeById.get(row.executionWorkspaceId) : null)
      ?? (row.projectWorkspaceId ? projectRuntimeById.get(row.projectWorkspaceId) ?? null : null);
    if (!runtime) return null;
    const entries = listConfiguredRuntimeServiceEntries({ workspaceRuntime: runtime });
    const entry = entries.find((candidate) => asString(candidate.name, "service") === row.serviceName);
    if (!entry) return null;
    return readRuntimeExposureIntent(parseObject(entry.expose));
  };
}

export async function refreshPersistedRuntimeServiceHealth(input: {
  db: Db;
  companyId: string;
  executionWorkspaceId: string;
  projectWorkspaceId?: string | null;
}) {
  const ownershipCondition = input.projectWorkspaceId
    ? or(
        eq(workspaceRuntimeServices.executionWorkspaceId, input.executionWorkspaceId),
        and(
          eq(workspaceRuntimeServices.projectWorkspaceId, input.projectWorkspaceId),
          eq(workspaceRuntimeServices.scopeType, "project_workspace"),
        ),
      )
    : eq(workspaceRuntimeServices.executionWorkspaceId, input.executionWorkspaceId);
  const rows = await input.db
    .select({
      id: workspaceRuntimeServices.id,
      serviceName: workspaceRuntimeServices.serviceName,
      command: workspaceRuntimeServices.command,
      provider: workspaceRuntimeServices.provider,
      port: workspaceRuntimeServices.port,
      url: workspaceRuntimeServices.url,
      healthStatus: workspaceRuntimeServices.healthStatus,
      cwd: workspaceRuntimeServices.cwd,
      executionWorkspaceId: workspaceRuntimeServices.executionWorkspaceId,
      companyId: workspaceRuntimeServices.companyId,
    })
    .from(workspaceRuntimeServices)
    .where(and(
      eq(workspaceRuntimeServices.companyId, input.companyId),
      eq(workspaceRuntimeServices.provider, "local_process"),
      eq(workspaceRuntimeServices.status, "running"),
      ownershipCondition,
    ));
  const results = await Promise.all(rows.map(async (row) => ({
    row,
    healthStatus: await isRuntimeServiceUrlHealthy(row.url, { ...row, db: input.db })
      ? "healthy" as const
      : "unhealthy" as const,
  })));
  await Promise.all(results.map(async ({ row, healthStatus }) => {
    const liveRecord = runtimeServicesById.get(row.id);
    if (liveRecord) liveRecord.healthStatus = healthStatus;
    if (row.healthStatus === healthStatus) return;
    await input.db.update(workspaceRuntimeServices).set({ healthStatus, updatedAt: new Date() }).where(and(
      eq(workspaceRuntimeServices.id, row.id),
      eq(workspaceRuntimeServices.companyId, input.companyId),
      eq(workspaceRuntimeServices.status, "running"),
    ));
  }));
  return {
    checked: results.length,
    healthy: results.filter((result) => result.healthStatus === "healthy").length,
    unhealthy: results.filter((result) => result.healthStatus === "unhealthy").length,
  };
}

export async function reconcilePersistedRuntimeServicesOnStartup(db: Db) {
  if (runtimeReconciliation) return runtimeReconciliation;
  runtimeReconstructionComplete = false;
  const epoch = ++runtimeReconstructionEpoch;
  runtimeReconciliation = reconstructRuntimeServices(db).then(result => {
    if (epoch === runtimeReconstructionEpoch) {
      runtimeReconstructionComplete = result.restartFailed === 0 && result.exposureReservationDrift.length === 0;
    }
    return result;
  }).finally(() => { runtimeReconciliation = null; });
  return runtimeReconciliation;
}

async function reconstructRuntimeServices(db: Db) {
  const rows = await db
    .select()
    .from(workspaceRuntimeServices)
    .where(
      and(
        eq(workspaceRuntimeServices.provider, "local_process"),
        inArray(workspaceRuntimeServices.status, ["provisioning", "starting", "running", "stopped"]),
      ),
    );

  // Backfill inputs, resolved once per startup rather than per row.
  const httpsMode = resolveManagedRuntimeHttpsMode();
  const brokerAvailable = httpsMode === "off"
    ? false
    : await workspaceRuntimeExposureDeps.isBrokerAvailable().catch(() => false);
  const readDeclaredExposureIntent = await buildPersistedRuntimeExposureIntentLookup(db);

  let ownedExposureListeners: Awaited<ReturnType<BrokerClient["list"]>> | null = [];
  // Also fetch when a row merely *reserves* a dedicated-range port. The row that
  // matters most to PAP-17419 is exactly the one with `exposure.state ===
  // "removed"`: it claims nothing, yet its leased pair can still be mapped by
  // someone else. Skipping the broker read for those rows is what let a false
  // `removed` go unnoticed.
  if (rows.some((row) => (
    (row.exposure && row.exposure.state !== "removed")
    || (row.port !== null && isRuntimeExposureAppPort(row.port))
  ))) {
    try {
      ownedExposureListeners = await workspaceRuntimeExposureDeps.broker.list();
    } catch {
      ownedExposureListeners = null;
    }
  }

  const exposureReservationDrift = await detectPersistedExposureReservationDrift({
    rows,
    ownedListeners: ownedExposureListeners,
  });
  const companyIdByRowId = new Map(rows.map((row) => [row.id, row.companyId] as const));
  for (const entry of exposureReservationDrift) {
    const description = describeExposureReservationDrift(entry);
    console.warn(`[workspace-runtime] exposure reservation drift: ${description}`);
    const companyId = companyIdByRowId.get(entry.runtimeServiceId);
    if (!companyId) continue;
    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "workspace_runtime",
      action: "workspace_runtime.exposure_reservation_drift",
      entityType: entry.owner.executionWorkspaceId ? "execution_workspace" : "workspace_runtime_service",
      entityId: entry.owner.executionWorkspaceId ?? entry.runtimeServiceId,
      issueId: entry.owner.issueId,
      details: {
        description,
        runtimeServiceId: entry.runtimeServiceId,
        port: entry.port,
        reason: entry.reason,
        executionWorkspaceId: entry.owner.executionWorkspaceId,
        conflictingExecutionWorkspaceId: entry.conflictingOwner?.executionWorkspaceId ?? null,
        conflictingRuntimeServiceId: entry.conflictingOwner?.runtimeServiceId ?? null,
      },
    }).catch(() => undefined);
  }

  let reconciled = 0;
  let adopted = 0;
  let stopped = 0;
  let backfilled = 0;
  const driftedRuntimeServiceIds = new Set(exposureReservationDrift.map((entry) => entry.runtimeServiceId));
  for (const row of rows) {
    // PAP-17419: this row's reserved pair is live, or Serve-mapped, under an
    // identity that is not this row's. Every branch below is unsafe for such a
    // row — cleanup would remove a mapping that is now someone else's, adoption
    // would take over another execution workspace's service and re-attribute it
    // here, and the health branch would terminate it outright. None of that is
    // this sweep's call to make, so leave the row and the occupying service
    // exactly as they are. The drift is already reported above, and the ledger
    // keeps the pair reserved so no start can be handed it either.
    if (driftedRuntimeServiceIds.has(row.id)) {
      reconciled += 1;
      continue;
    }
    if (row.status === "stopped" && row.exposure && row.exposure.state !== "removed") {
      // This branch is a GLOBAL sweep: `rows` spans every execution workspace and
      // company on the host, at any age, and it runs on every server start. It
      // used to issue a broker removal for each stale row on the row's authority
      // alone — which is how a restart at 12:25:49 UTC deleted the preserved
      // `42000/52000` mappings from two rows that were 2 and 3 days old
      // (PAP-17285). Corroborate against the broker's live ownership view, which
      // this function has already fetched, instead of trusting the row.
      await cleanupPersistedExposureRows(
        db,
        [{ id: row.id, exposure: row.exposure, exposureHandle: row.exposureHandle }],
        { ownedListeners: ownedExposureListeners },
      );
      reconciled += 1;
      continue;
    }
    const rowExposureListeners = ownedExposureListeners?.filter((listener) => listener.runtimeId === row.id) ?? [];
    const exposureMappingMatches = !row.exposure || (
      row.exposure.state === "ready"
      && Boolean(row.exposureHandle)
      && rowExposureListeners.length === row.exposure.listeners.length
      && row.exposure.listeners.every((expected) => rowExposureListeners.some((actual) => (
        actual.port === expected.targetPort && actual.purpose === expected.purpose
      )))
    );
    const exposureHealthMatches = !row.exposure || (
      exposureMappingMatches
      && Boolean(row.exposure.publicUrl)
      && await workspaceRuntimeExposureDeps.probeHealth(
        new URL("/api/health", row.exposure.publicUrl!).toString(),
      )
    );
    // Pre-feature rows carry no exposure state at all. An eligible one that is
    // still serving plain HTTP must not be adopted as-is, or the deploy would
    // leave `http://paperclip-dev:<port>` as the canonical URL forever. Stopping
    // it here hands it to the desired-state restart below, which brings it back
    // through the normal fail-closed exposure lifecycle.
    const backfillDecision = decideManagedRuntimeExposureBackfill({
      mode: httpsMode,
      brokerAvailable,
      provider: row.provider,
      serviceName: row.serviceName,
      command: row.command,
      status: row.status,
      hasExposure: Boolean(row.exposure && row.exposure.state !== "removed"),
      declaredIntent: readDeclaredExposureIntent({
        serviceName: row.serviceName,
        projectWorkspaceId: row.projectWorkspaceId ?? null,
        executionWorkspaceId: row.executionWorkspaceId ?? null,
      }),
    });
    let adoptedRecord = await findLocalServiceRegistryRecordByRuntimeServiceId({
      runtimeServiceId: row.id,
      profileKind: "workspace-runtime",
    });
    if (
      adoptedRecord
      && (
        adoptedRecord.command !== row.command
        || adoptedRecord.serviceName !== row.serviceName
        || adoptedRecord.envFingerprint !== (row.reuseKey ?? "")
        || adoptedRecord.port !== (row.port ?? null)
        || (row.cwd !== null && path.resolve(adoptedRecord.cwd) !== path.resolve(row.cwd))
      )
    ) {
      await removeLocalServiceRegistryRecord(adoptedRecord.serviceKey);
      adoptedRecord = null;
    }
    if (!adoptedRecord && row.command && row.cwd) {
      adoptedRecord = await findAdoptableLocalService({
        serviceKey: createLocalServiceKey({
          profileKind: "workspace-runtime",
          serviceName: row.serviceName,
          cwd: row.cwd,
          command: row.command,
          envFingerprint: row.reuseKey ?? "",
          port: null,
          scope: {
            scopeType: row.scopeType as RuntimeServiceRecord["scopeType"],
            scopeId: row.scopeId ?? null,
            executionWorkspaceId: row.executionWorkspaceId ?? null,
            reuseKey: row.reuseKey ?? null,
          },
        }),
        profileKind: "workspace-runtime",
        serviceName: row.serviceName,
        command: row.command,
        cwd: row.cwd,
        envFingerprint: row.reuseKey ?? "",
        port: row.port ?? null,
        url: row.backendUrl ?? row.url ?? null,
      });
    }
    if (adoptedRecord) {
      const adoptedUrl = adoptedRecord.url ?? row.backendUrl ?? row.url ?? null;
      const adoptedHealthInput = {
        db,
        serviceName: row.serviceName,
        command: row.command,
        provider: "local_process",
        port: adoptedRecord.port ?? row.port,
        cwd: row.cwd,
        executionWorkspaceId: row.executionWorkspaceId ?? null,
        companyId: row.companyId,
      };
      // A surviving service can be slow to answer one probe when the host is
      // busy at startup. One timeout is not enough evidence to terminate it.
      // Confirm an unhealthy verdict with a second probe after a short bounded
      // delay, the same way the reuse path protects a shared runtime.
      let adoptedHealthy = await isRuntimeServiceUrlHealthy(adoptedUrl, adoptedHealthInput);
      if (!adoptedHealthy) {
        await delay(250);
        adoptedHealthy = await isRuntimeServiceUrlHealthy(adoptedUrl, adoptedHealthInput);
      }
      if (
        backfillDecision.action === "reprovision"
        || !exposureHealthMatches
        || !adoptedHealthy
      ) {
        if (backfillDecision.action === "reprovision") backfilled += 1;
        await terminateLocalService(adoptedRecord);
        await removeLocalServiceRegistryRecord(adoptedRecord.serviceKey);
      } else {
        const record: RuntimeServiceRecord = {
          id: row.id,
          companyId: row.companyId,
          projectId: row.projectId ?? null,
          projectWorkspaceId: row.projectWorkspaceId ?? null,
          executionWorkspaceId: row.executionWorkspaceId ?? null,
          issueId: row.issueId ?? null,
          serviceName: row.serviceName,
          status: "running",
          lifecycle: row.lifecycle as RuntimeServiceRecord["lifecycle"],
          scopeType: row.scopeType as RuntimeServiceRecord["scopeType"],
          scopeId: row.scopeId ?? null,
          reuseKey: row.reuseKey ?? null,
          command: row.command ?? null,
          cwd: row.cwd ?? null,
          port: adoptedRecord.port ?? row.port ?? null,
          url: row.exposure?.publicUrl ?? adoptedRecord.url ?? row.url ?? null,
          provider: "local_process",
          providerRef: String(adoptedRecord.pid),
          ownerAgentId: row.ownerAgentId ?? null,
          startedByRunId: row.startedByRunId ?? null,
          lastUsedAt: new Date().toISOString(),
          startedAt: row.startedAt.toISOString(),
          stoppedAt: null,
          stopPolicy: (row.stopPolicy as Record<string, unknown> | null) ?? null,
          healthStatus: "healthy",
          exposure: row.exposure ?? null,
          reused: true,
          db,
          child: null,
          leaseRunIds: new Set(),
          idleTimer: null,
          envFingerprint: row.reuseKey ?? "",
          serviceKey: adoptedRecord.serviceKey,
          profileKind: "workspace-runtime",
          processGroupId: adoptedRecord.processGroupId ?? null,
          exposureHandle: row.exposureHandle ?? null,
          backendUrl: adoptedUrl,
          exposureConfig: null,
        };
        registerRuntimeService(db, record);
        await touchLocalServiceRegistryRecord(adoptedRecord.serviceKey, {
          runtimeServiceId: row.id,
          lastSeenAt: record.lastUsedAt,
        });
        await persistRuntimeServiceRecord(db, record);
        reconciled += 1;
        adopted += 1;
        continue;
      }
    }

    if (row.status === "stopped") {
      continue;
    }

    const now = new Date();
    let stoppedExposure = row.exposure ?? null;
    let stoppedExposureHandle = row.exposureHandle ?? null;
    if (stoppedExposure) {
      const cleanup = await deprovisionExposure(workspaceRuntimeExposureDeps, {
        runtimeId: row.id,
        handle: stoppedExposureHandle,
        ports: stoppedExposure.listeners.map((listener) => listener.targetPort),
      });
      for (const port of cleanup.quarantinedPorts) quarantinedRuntimeExposurePorts.add(port);
      stoppedExposure = {
        ...stoppedExposure,
        state: cleanup.status.state,
        publicUrl: null,
        lastError: cleanup.status.lastError,
        updatedAt: now.toISOString(),
      };
      if (cleanup.status.state === "removed") stoppedExposureHandle = null;
    }
    await db
      .update(workspaceRuntimeServices)
      .set({
        status: "stopped",
        healthStatus: "unknown",
        // A row queued for HTTPS backfill drops its HTTP URL now rather than
        // keeping it until the restart succeeds: if the restart fails, the
        // fail-closed contract says show no URL, not a working HTTP one.
        url: stoppedExposure || backfillDecision.action === "reprovision" ? null : row.url,
        exposure: stoppedExposure,
        exposureHandle: stoppedExposureHandle,
        stoppedAt: now,
        lastUsedAt: now,
        updatedAt: now,
      })
      .where(eq(workspaceRuntimeServices.id, row.id));
    const registryRecord = await findLocalServiceRegistryRecordByRuntimeServiceId({
      runtimeServiceId: row.id,
      profileKind: "workspace-runtime",
    });
    if (registryRecord) {
      await removeLocalServiceRegistryRecord(registryRecord.serviceKey);
    }
    reconciled += 1;
    stopped += 1;
  }

  // Row reconciliation alone cannot repair the process-start crash window: the
  // local service registry may contain a healthy managed process whose DB row
  // was never committed. Re-applying persisted desired state adopts that
  // registry entry (or restarts a missing service) and makes it visible to
  // workspace cleanup through workspace_runtime_services again.
  //
  // It is also the second half of the HTTPS backfill: services stopped above as
  // HTTP-only come back here through the ordinary start path, which now applies
  // the `tailscale_https` default and only reports them healthy behind a
  // verified HTTPS URL.
  const desiredState = await restartDesiredRuntimeServicesOnStartup(db);

  return {
    reconciled,
    adopted,
    stopped,
    backfilled,
    restarted: desiredState.restarted,
    restartFailed: desiredState.failed,
    /** Stopped/removed rows whose reserved ports are live or mapped elsewhere. */
    exposureReservationDrift,
  };
}

export async function restartDesiredRuntimeServicesOnStartup(db: Db) {
  let restarted = 0;
  let failed = 0;

  const projectWorkspaceRows = await db
    .select()
    .from(projectWorkspaces);
  const projectWorkspaceRowsById = new Map(projectWorkspaceRows.map((row) => [row.id, row] as const));

  for (const row of projectWorkspaceRows) {
    const runtimeConfig = readProjectWorkspaceRuntimeConfig((row.metadata as Record<string, unknown> | null) ?? null);
    if (runtimeConfig?.desiredState !== "running" || !runtimeConfig.workspaceRuntime || !row.cwd) continue;

    try {
      const refs = await startRuntimeServicesForWorkspaceControl({
        db,
        actor: { id: null, name: "Paperclip", companyId: row.companyId },
        issue: null,
        workspace: {
          baseCwd: row.cwd,
          source: "project_primary",
          projectId: row.projectId,
          workspaceId: row.id,
          repoUrl: row.repoUrl ?? null,
          repoRef: row.repoRef ?? null,
          strategy: "project_primary",
          cwd: row.cwd,
          branchName: row.defaultRef ?? row.repoRef ?? null,
          worktreePath: null,
          warnings: [],
          created: false,
          branchCreatedByRuntime: false,
        },
        config: {
          workspaceRuntime: runtimeConfig.workspaceRuntime,
          desiredState: runtimeConfig.desiredState,
          serviceStates: runtimeConfig.serviceStates ?? null,
        },
        adapterEnv: {},
        respectDesiredStates: true,
      });
      if (refs.length > 0) restarted += refs.filter((ref) => !ref.reused).length;
    } catch {
      failed += 1;
    }
  }

  const executionWorkspaceRows = await db
    .select()
    .from(executionWorkspaces)
    .where(inArray(executionWorkspaces.status, ["active", "idle", "in_review", "cleanup_failed"]));

  for (const row of executionWorkspaceRows) {
    const config = readExecutionWorkspaceConfig((row.metadata as Record<string, unknown> | null) ?? null);
    const inheritedRuntimeConfig = row.projectWorkspaceId
      ? readProjectWorkspaceRuntimeConfig(
          (projectWorkspaceRowsById.get(row.projectWorkspaceId)?.metadata as Record<string, unknown> | null) ?? null,
        )?.workspaceRuntime ?? null
      : null;
    const effectiveRuntimeConfig = config?.workspaceRuntime ?? inheritedRuntimeConfig;
    if (config?.desiredState !== "running" || !effectiveRuntimeConfig || !row.cwd) continue;

    try {
      const refs = await startRuntimeServicesForWorkspaceControl({
        db,
        actor: { id: null, name: "Paperclip", companyId: row.companyId },
        issue: row.sourceIssueId
          ? {
              id: row.sourceIssueId,
              identifier: null,
              title: row.name,
            }
          : null,
        workspace: {
          baseCwd: row.cwd,
          source: row.mode === "shared_workspace" && !isPersistedTaskDirectory(row) ? "project_primary" : "task_session",
          projectId: row.projectId,
          workspaceId: row.projectWorkspaceId ?? null,
          repoUrl: row.repoUrl ?? null,
          repoRef: row.baseRef ?? null,
          strategy: row.strategyType === "git_worktree" ? "git_worktree" : "project_primary",
          cwd: row.cwd,
          branchName: row.branchName ?? null,
          worktreePath: row.strategyType === "git_worktree" ? row.cwd : null,
          warnings: [],
          created: false,
          branchCreatedByRuntime: isRuntimeOwnedGitBranch(
            row.metadata as Record<string, unknown> | null,
          ),
        },
        executionWorkspaceId: row.id,
        config: {
          workspaceRuntime: effectiveRuntimeConfig,
          runtimeProvisionCommand: config.runtimeProvisionCommand,
          desiredState: config.desiredState,
          serviceStates: config.serviceStates ?? null,
        },
        adapterEnv: {},
        respectDesiredStates: true,
      });
      if (refs.length > 0) restarted += refs.filter((ref) => !ref.reused).length;
    } catch {
      failed += 1;
    }
  }

  return { restarted, failed };
}

export async function persistAdapterManagedRuntimeServices(input: {
  db: Db;
  adapterType: string;
  runId: string;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  reports: AdapterRuntimeServiceReport[];
}) {
  const refs = normalizeAdapterManagedRuntimeServices(input);
  if (refs.length === 0) return refs;

  const existingRows = await input.db
    .select()
    .from(workspaceRuntimeServices)
    .where(inArray(workspaceRuntimeServices.id, refs.map((ref) => ref.id)));
  const existingById = new Map(existingRows.map((row) => [row.id, row]));

  for (const ref of refs) {
    const existing = existingById.get(ref.id);
    const startedAt = existing?.startedAt ?? new Date(ref.startedAt);
    const createdAt = existing?.createdAt ?? new Date();
    await input.db
      .insert(workspaceRuntimeServices)
      .values({
        id: ref.id,
        companyId: ref.companyId,
        projectId: ref.projectId,
        projectWorkspaceId: ref.projectWorkspaceId,
        executionWorkspaceId: ref.executionWorkspaceId,
        issueId: ref.issueId,
        scopeType: ref.scopeType,
        scopeId: ref.scopeId,
        serviceName: ref.serviceName,
        status: ref.status,
        lifecycle: ref.lifecycle,
        reuseKey: ref.reuseKey,
        command: ref.command,
        cwd: ref.cwd,
        port: ref.port,
        url: ref.url,
        provider: ref.provider,
        providerRef: ref.providerRef,
        ownerAgentId: ref.ownerAgentId,
        startedByRunId: ref.startedByRunId,
        lastUsedAt: new Date(ref.lastUsedAt),
        startedAt,
        stoppedAt: ref.stoppedAt ? new Date(ref.stoppedAt) : null,
        stopPolicy: ref.stopPolicy,
        exposure: null,
        exposureHandle: null,
        backendUrl: null,
        healthStatus: ref.healthStatus,
        createdAt,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: workspaceRuntimeServices.id,
        set: {
          projectId: ref.projectId,
          projectWorkspaceId: ref.projectWorkspaceId,
          executionWorkspaceId: ref.executionWorkspaceId,
          issueId: ref.issueId,
          scopeType: ref.scopeType,
          scopeId: ref.scopeId,
          serviceName: ref.serviceName,
          status: ref.status,
          lifecycle: ref.lifecycle,
          reuseKey: ref.reuseKey,
          command: ref.command,
          cwd: ref.cwd,
          port: ref.port,
          url: ref.url,
          provider: ref.provider,
          providerRef: ref.providerRef,
          ownerAgentId: ref.ownerAgentId,
          startedByRunId: ref.startedByRunId,
          lastUsedAt: new Date(ref.lastUsedAt),
          startedAt,
          stoppedAt: ref.stoppedAt ? new Date(ref.stoppedAt) : null,
          stopPolicy: ref.stopPolicy,
          exposure: null,
          exposureHandle: null,
          backendUrl: null,
          healthStatus: ref.healthStatus,
          updatedAt: new Date(),
        },
      });
  }

  return refs;
}

type WorkspaceReadyCommentInput = {
  workspace: RealizedExecutionWorkspace;
  runtimeServices: RuntimeServiceRef[];
};

const COMMENT_METADATA_LABEL_MAX_LENGTH = 120;

function workspaceReadyServiceLabel(serviceName: string): string {
  const label = serviceName.trim() || "Service";
  return label.length > COMMENT_METADATA_LABEL_MAX_LENGTH
    ? `${label.slice(0, COMMENT_METADATA_LABEL_MAX_LENGTH - 1)}…`
    : label;
}

export function buildWorkspaceReadyPresentation(
  input: WorkspaceReadyCommentInput,
): IssueCommentPresentation {
  const workspaceLabel = input.workspace.branchName ?? input.workspace.strategy;
  const title = `Workspace ready · ${workspaceLabel}`;
  const hasWarnings = input.workspace.warnings.length > 0;

  return {
    kind: "system_notice",
    tone: hasWarnings ? "warning" : "info",
    title: title.length > 160 ? `${title.slice(0, 159)}…` : title,
    density: "compact",
    detailsDefaultOpen: hasWarnings,
  };
}

// Workspace warnings are unbounded provider text (git output, provisioning
// diagnostics), but issueCommentMetadataSchema caps a metadata row at
// ISSUE_COMMENT_METADATA_TEXT_MAX_LENGTH. An over-long warning made the whole
// workspace-ready comment fail zod validation with
// {"code":"too_big","path":["sections",1,"rows",0,"text"]}, so the
// workspace-ready signal never landed on the issue at all - on every run of an
// affected agent. Clamp the row the same way the presentation title is
// clamped, and keep the full text in the markdown body, which has no cap.
function clampWorkspaceReadyRowText(text: string) {
  const trimmed = text.trim();
  return trimmed.length > ISSUE_COMMENT_METADATA_TEXT_MAX_LENGTH
    ? `${trimmed.slice(0, ISSUE_COMMENT_METADATA_TEXT_MAX_LENGTH - 1)}\u2026`
    : trimmed;
}

export function buildWorkspaceReadyMetadata(
  input: WorkspaceReadyCommentInput,
): IssueCommentMetadata {
  const workspaceRows: IssueCommentMetadata["sections"][number]["rows"] = [
    { type: "key_value", label: "Strategy", value: input.workspace.strategy },
    ...(input.workspace.branchName
      ? [{ type: "key_value" as const, label: "Branch", value: input.workspace.branchName }]
      : []),
    { type: "key_value", label: "CWD", value: input.workspace.cwd },
    ...(input.workspace.worktreePath && input.workspace.worktreePath !== input.workspace.cwd
      ? [{ type: "key_value" as const, label: "Worktree", value: input.workspace.worktreePath }]
      : []),
  ];
  const serviceRows: IssueCommentMetadata["sections"][number]["rows"] = input.runtimeServices.map(
    (service) => ({
      type: "key_value",
      label: workspaceReadyServiceLabel(service.serviceName),
      value: `${service.url ?? "running"}${service.reused ? " (reused)" : ""}`,
    }),
  );

  return {
    version: 1,
    sections: [
      { title: "Workspace", rows: workspaceRows },
      ...(serviceRows.length > 0 ? [{ title: "Services", rows: serviceRows }] : []),
      ...(input.workspace.warnings.length > 0
        ? [{
            title: "Warnings",
            rows: input.workspace.warnings.map((warning) => ({
              type: "text" as const,
              text: clampWorkspaceReadyRowText(warning),
            })),
          }]
        : []),
    ],
  };
}

export function buildWorkspaceReadyComment(input: WorkspaceReadyCommentInput) {
  const lines = ["## Workspace Ready", ""];
  lines.push(`- Strategy: \`${input.workspace.strategy}\``);
  if (input.workspace.branchName) lines.push(`- Branch: \`${input.workspace.branchName}\``);
  lines.push(`- CWD: \`${input.workspace.cwd}\``);
  if (input.workspace.worktreePath && input.workspace.worktreePath !== input.workspace.cwd) {
    lines.push(`- Worktree: \`${input.workspace.worktreePath}\``);
  }
  for (const warning of input.workspace.warnings) {
    lines.push(`- Warning: ${warning}`);
  }
  for (const service of input.runtimeServices) {
    const detail = service.url ? `${service.serviceName}: ${service.url}` : `${service.serviceName}: running`;
    const suffix = service.reused ? " (reused)" : "";
    lines.push(`- Service: ${detail}${suffix}`);
  }
  return lines.join("\n");
}
