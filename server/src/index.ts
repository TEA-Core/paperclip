/// <reference path="./types/express.d.ts" />
import { markServerEnvironment, setRemoteCommandEnvironmentReporter } from "@paperclipai/adapter-utils/remote-command-environment";
import { installManagedSandboxFloor } from "./services/managed-sandbox-host-floor.js";
import { registerDbPluginWorkerManager } from "./services/plugin-worker-registry.js";
import { finishServerReplacements } from "@paperclipai/adapter-utils/server-git-replace";
import { tailscaleNetworks } from "./services/connectors/tailscale/network.js";
import { agentSetupProgressService } from "./services/agent-setup-progress.js";
import type { IdleDeadlineOwners } from "./services/idle-deadline-types.js";
import { closeProcessRunAdmission, isProcessRunAdmissionClosed } from "./services/heartbeat/run-admission.js";
import { registerReattachPhaseWork } from "./services/heartbeat/reattach-phase.js";
import { createRunStartHandover, registerRunStartHandover } from "./services/run-start-handover.js";
import { registerOwnershipReconciliationWork } from "./services/native-runtime/native-finalization-reconciler.js";
import { registerPersonCommentWaitWork } from "./services/native-runtime/native-provider-turn-wait.js";
import { bindIdleDeadlineOwner } from "./services/idle-deadline-owner.js";
import { readIdleRetrySchedule } from "./services/heartbeat/idle-retry-schedule.js";
import { readIdleQuotaSchedule } from "./services/heartbeat/idle-quota-schedule.js";
import { readIdleCoordinationSchedule } from "./services/coordination/event-triggers.js";
import { readIdleSkillSourceSchedule } from "./services/skill-source-idle-schedule.js";
import { registerNativeCancellationDelivery } from "./services/native-runtime/native-cancellation-delivery.js";
import { registerNativeRuntimeResponseDelivery } from "./services/native-runtime/native-runtime-response-delivery.js";
import { attentionRetentionService, createForkAttentionRetentionSweep, registerAttentionRetentionWork } from "./services/attention-retention.js";
import { registerDecisionPrioritizationWork } from "./services/decision-prioritization.js";
import { registerRoutineExecutionStatusWork } from "./services/routine-execution-status-work.js";
import { routineExecutionStatusService } from "./services/routine-run-status.js";
import { registerMergeConfirmationWork } from "./services/merged-pr-confirmation-work.js";
import { registerNativeHarnessBackupExpirationWork } from "./services/native-runtime/native-harness-backup-expiration-work.js";
import { registerGitHubConnectionEventWork, registerGitHubConnectionContinuityWork } from "./services/github-connection-work.js";
import { registerProviderTraceRetentionWork } from "./services/provider-trace-retention-work.js";
import { registerToolConnectionContentDeletionWork } from "./services/tool-connection-content-deletion-work.js";
import { registerGooglePendingRevocationWork } from "./services/google-pending-revocation-work.js";
import { registerGoogleTechnicalInformationWork } from "./services/google-technical-information-work.js";
import { registerRunEvidenceMigrationWork } from "./services/run-evidence-migration-work.js";
import { registerDatabaseBackupWork } from "./services/database-backup-work.js";
import { registerToolConnectionHealthWork } from "./services/tool-connection-health-work.js";
import { approvalQueueSeedingService, registerApprovalQueueSeedingWork } from "./services/approval-queue-seeding-work.js";
import { joinRequestRetentionService, registerJoinRequestRetentionWork } from "./services/join-request-retention.js";
import { approvalRetentionService, registerApprovalRetentionWork } from "./services/approval-retention.js";
import { registerDecisionTargetWork } from "./services/decision-target-work.js";
import { registerDecisionEffectRecoveryWork } from "./services/decision-effect-recovery-work.js";
import { registerDecisionExpiryWork } from "./services/decision-expiry-work.js";
import { registerDecisionContinuationWork } from "./services/decision-continuation-work.js";

import { registerDecisionArchiveDeliveryWork } from "./services/decision-archive-delivery-work.js";

import { registerToolReviewProjectionWork } from "./services/tool-review-projection-work.js";
import { registerToolReviewInterruptionWork } from "./services/tool-review-interruption-work.js";
import { registerToolReviewRecoveryWork } from "./services/tool-review-recovery-work.js";
import { registerToolReviewExpiryWork } from "./services/tool-review-expiry-work.js";
import { registerGatewayCredentialExpiryWork } from "./services/gateway-credential-expiry-work.js";
import { registerMcpTaskWork } from "./services/mcp-task-work.js";
import { registerSecretProposalExpiryWork } from "./services/secret-proposal-expiry-work.js";
import { registerPluginAvailabilityDelivery } from "./services/plugin-availability-delivery.js";
import { registerCustomImageCleanupWork } from "./services/custom-image-cleanup-work.js";
import { registerWorkspaceRecoveryWork } from "./services/workspace-recovery-work.js";
import { registerEnvironmentCleanupWork } from "./services/environment-cleanup-work.js";
import { loginCleanupSchedule } from "./services/login-cleanup-state.js";
import { registerLoginCleanupWork } from "./services/login-cleanup-work.js";
import { timeStartupRecovery } from "./startup-recovery-timing.js";
import { runtimeAssetRetention } from "./services/native-runtime/runtime-asset-retention.js";
import { skillPackageWork } from "./services/skill-package-work.js";
import { skillSourceSyncService } from "./services/skill-source-sync.js";
import { registerLocalSkillWork } from "./services/local-skill-work.js";
import {
  nativeHarnessBackupExpirationService,
} from "./services/native-runtime/native-harness-backup-expiration.js";
import { registerNativeRunnerEvidenceRetentionWork } from "./services/native-runtime/native-runner-evidence-retention-work.js";
import { gitRestorePointRetentionService, registerGitRestorePointWork } from "./services/git-restore-point-ledger.js";
import { remoteWorkspaceSnapshotRetentionService, registerRemoteWorkspaceSnapshotRetentionWork } from "./services/remote-workspace-snapshot-retention.js";
import {
  nativeWorkspaceSyncRetentionService,
  registerNativeWorkspaceSyncRetentionWork,
} from "./services/native-runtime/native-workspace-sync-retention.js";
import { markGitRestorePointExpired } from "./services/git-restore-point-storage.js";
import { subscribeAllCompanyLiveEvents } from "./services/live-events.js";
import { DELIVERY_QUEUES } from "./services/delivery-work-notifications.js";
import { registerBudgetEnforcementWork, registerCostAccountingWork } from "./services/budget-enforcement-worker.js";
import { registerScheduledWork } from "./services/scheduled-work.js";
import {
  coordinationDeadlinesService,
  RoutineBatchRunFailedError,
} from "./services/coordination/event-triggers.js";
import type { createDeliveryWorkCoordinator } from "./services/delivery-work-coordinator.js";
import { assertEphemeralServerConfig, assertEphemeralServerData } from "./services/ephemeral-server-contract.js";
import { claimVolumeFreeControllerState } from "./services/native-runtime/volume-free-controller-state.js";
import { deploymentNotifications } from "./services/deployment-notifications.js";
import { registerTerminalWorkspaceWork, TERMINAL_WORKSPACE_RETRY_MS } from "./services/terminal-workspace-work.js";
import { isIdleTaskDrainActive, readTaskDrain, beginIdleTrackedWork, trackIdleWork, registerTaskDrainExpiryWork } from "./services/task-admission.js";
import { markIdleStartupComplete, registerIdleLocalWorkProbe } from "./services/idle-local-work.js";
import { idleBackupWakeMarker } from "./services/idle-database-backup.js";
import { createDatabaseBackupOwner } from "./services/database-backup-owner.js";
import { cloudWarmStandbyServerOptions } from "./middleware/cloud-warm-standby.js";
import { createCloudWarmStandby, isCloudBootstrapBackgroundHeld } from "./services/cloud-warm-standby.js";
import { initializeCloudBootstrapDiagnostics } from "./services/cloud-bootstrap-diagnostics.js";
import { chatCompletionDeliveryService } from "./services/chat-completion-delivery.js";
// Kicks off the OTel bootstrap as early as possible (no-op unless
// OTEL_EXPORTER_OTLP_ENDPOINT is set). startServer() awaits
// instrumentationReady before opening DB connections or constructing the
// HTTP server, so trace coverage does not depend on incidental timing.
import { instrumentationReady, shutdownInstrumentation } from "./instrumentation.js";
import { controllerInstanceLeaseEnabled, registerControllerInstanceDb, registerControllerInstanceLeaseWork,
  stopControllerInstanceLease } from "./services/controller-instance-lease.js";
import { registerPeerEndpoint, resolveControllerInternalUrl } from "./services/peer-ipc.js";
import { registerPeerRunControlHandler } from "./services/heartbeat/run-control.js";
import { sentryReady, shutdownSentry, captureException } from "./sentry.js";
import { setSentryRunLinkResolver } from "./sentry-links.js";
import { createSentryRunLinkResolver } from "./services/sentry-run-links.js";
import { waitForPendingRunFailureReports } from "./services/run-failure-report.js";
import { verifyStoppedNativeSessionForAutomaticReplacement } from "./services/native-runtime/native-session-executor.js";
import { registerNativeCleanupReleaseWake } from "./services/native-runtime/native-cleanup-release-wake.js";
import { logNativeCleanupQuarantines } from "./services/native-runtime/native-cleanup-quarantine-log.js";
import { embeddedPostgresOwnerPort } from "./embedded-postgres-owner.js";
import { deliverExecutionStatuses } from "./services/execution-status-delivery.js";
import { registerNativeRestartRecheck } from "./services/recovery/ownership-registry.js";
import { deliverReconciledExecutions, settleUnrecoverableExecutions } from "./services/execution-recovery-resolution.js";
import { deliverPendingPauseResumes } from "./services/issue-tree-resume.js";
import { deliverBudgetResumeContinuations, type BudgetResumeDelivery } from "./services/budget-resume-continuation.js";
import { invalidateNativeReplacementDiscovery, reconcileSafeNativeReplacements } from "./services/native-runtime/native-safe-replacement.js";
import { reconcileAbandonedExecutionControl } from "./services/execution-control-reconciliation.js";
import { acknowledgeNativeStartupCleanup } from "./services/native-runtime/native-startup-cleanup.js";
import { NATIVE_STARTUP_TIMEOUT_CANCELLATION_REASON } from "./services/native-runtime/native-startup-requeue.js";
import { executionControlSchedule, registerExecutionControlWork } from "./services/execution-control-work.js";
import { createTrackedSingleFlight } from "./lib/single-flight.js";
import { connectionIntentDeliveryService } from "./services/connection-intent-delivery.js";
import { existsSync, readFileSync, rmSync } from "node:fs";
import type { Server, RequestListener } from "node:http";
import { createPaperclipHttpServer } from "./http/server.js";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import type { Request as ExpressRequest, RequestHandler } from "express";
import { warnIfUnsupportedNodeVersion } from "@paperclipai/shared/node-version";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  ensurePostgresDatabase,
  formatEmbeddedPostgresError,
  getPostgresDataDirectory,
  inspectMigrations,
  applyPendingMigrations,
  createEmbeddedPostgresLogBuffer,
  prepareEmbeddedPostgresNativeRuntime,
  reconcilePendingMigrationHistory,
  authUsers,
  companies,
  companyMemberships,
  instanceUserRoles,
  closeLivenessDb,
  closeCheckpointDb,
  closeFileStorageDb,
  closeRunEventsDb,
  closeAccountingDb,
  closeDedicatedDbConnections,
} from "@paperclipai/db";
import detectPort from "detect-port";
import { createApp } from "./app.js";
import { serverDatabaseClientOptions } from "./services/controller-process-identity.js";
import { installRunIntakeStallWatch, stopRunIntakeStallWatch } from "./services/run-intake-stall-watch.js";
import { drainHttpRequestWork } from "./middleware/idle-admission.js";
import { initializeCloudRuntimeConfig } from "./services/cloud-runtime-config.js";
import { loadCloudBootstrapConfig, loadConfig, type Config } from "./config.js";
import { logger } from "./middleware/logger.js";
import { recoverySweepErrorLogSummary } from "./lib/recovery-sweep-isolation.js";
import { startEventLoopStallMonitor } from "./event-loop-stall-monitor.js";
import { setStartupQueuedRunPassPending, setStartupRecoveryPhase } from "./startup-recovery-state.js";
import { startupTimeline } from "./startup-timeline.js";
import {
  StartupRefusalError,
  migrationRefusalError,
  shouldReportStartupFailure,
} from "./startup-refusals.js";
import {
  getManagedInstanceConfig,
  type ManagedInstanceConfig,
} from "./services/managed-config.js";
import { getOperatorSettingDefaults } from "./services/setting-defaults.js";
import { setupEnvironmentCustomImageTerminalWebSocketServer } from "./realtime/environment-custom-image-terminal-ws.js";
import { setupLiveEventsWebSocketServer } from "./realtime/live-events-ws.js";
import { localOperatorCredential } from "./middleware/local-operator-credential.js";
import { cloudActorHeaderSourceFromHeaders, resolveCloudTenantActor } from "./middleware/auth.js";
import {
  feedbackService,
  attentionService,
  applyManagedEnvironments,
  createManagedEnvironmentRecovery,
  backfillPrincipalAccessCompatibility,
  backfillLegacyToolOAuthTokens,
  recordExistingCredentialDestinations,
  tagConnectionOAuthTokenSecrets,
  bootstrapExecutionPolicyFromEnv,
  companySkillService,
  environmentCustomImageService,
  decisionService,
  decisionRetentionService,
  createCarrierOrphanJanitorService,
  createCarrierPromotionSweepService,
  createCarrierStrandedSurfaceService,
  createDoneCloseLandingBackstopService,
  createSummarySlotRefreshSweepService,
  createToastReadabilitySweepService,
  externalObjectService,
  executionWorkspaceService,
  heartbeatService,
  issueThreadInteractionService,
  githubConnectionEventService,
  issueService,
  instanceSettingsService,
  reconcileBuiltInAgentsOnStartup,
  reconcileCodexLocalManagedHomesOnStartup,
  reconcilePersistedRuntimeServicesOnStartup,
  expirePendingInteractionsOnClosedIssues,
  routineService,
  toolAccessService,
  workspaceOperationService,
} from "./services/index.js";
import { startLiveRunCapRouterPoller, type LiveRunCapRouterPoller } from "./services/live-run-cap.js";
import { formatTerminalWorkspaceReaperSkipLogLine } from "./services/execution-workspaces.js";
import { moveAgentsOffRetiredEnvironments, retireUninstalledPluginEnvironments } from "./services/managed-plugin-uninstall.js";
import { createAgentLifecycle } from "./services/agent-lifecycle.js";
import { deliverNativeQuestionResponse } from "./services/native-runtime/native-question-bridge.js";
import { createMergedOperatorMergeCardSweepService } from "./services/merged-operator-merge-cards.js";
import { createAdr072CloseLadderEscalationSweepService } from "./services/adr072-close-ladder-escalation-sweep.js";
import { createBranchPrReconcilerSweepService } from "./services/branch-pr-reconciler.js";
import { prDeliveryService } from "./services/pr-delivery.js";
import { rotateOpenCodeLog } from "./services/opencode-log-rotation.js";
import { runProcessCensusSweep } from "./services/run-process-census.js";
import { countLiveProcessGroupMembers } from "./services/local-service-supervisor.js";
import { registerRunProcessGroupCounter } from "@paperclipai/adapter-utils/run-process-cap";
import {
  armSweepLiveness,
  sweepLivenessTracker,
} from "./services/sweep-liveness.js";
import { registerStatusCardEvaluationWork, statusCardEvaluationService } from "./services/status-card-evaluation.js";
import { createSecretProposalsService } from "./services/secret-proposals.js";
import { questionResponseDeliveryService, registerQuestionResponseDeliveryWork } from "./services/question-response-delivery.js";
import { environmentRuntimeService } from "./services/environment-runtime.js";
import { historicalCleanupVerificationService } from "./services/historical-cleanup-verification.js";
import { isCloudManagedInstance } from "./services/cloud-instance.js";
import { createDbAdapterAuthSessionStore } from "./services/device-login-service.js";
import {
  createDeviceLoginReaper,
  createProductionLoginSessionReaperRuntime,
} from "./services/device-login-reaper.js";
import { createProductionSetupTokenReaper } from "./services/setup-token-reaper.js";
import { localAiLoginService } from "./services/local-ai-login.js";
import { registerGitHubBotCloudSetupPoller } from "./services/chat-github-cloud-ingress.js";
import { resolveWorktreeRunExecutionActivationState } from "./services/instance-settings.js";
import {
  parseAdapterRegistryEnv,
  reconcileAdapterAvailability,
} from "./services/adapter-registry-bootstrap.js";
import { createFeedbackTraceShareClientFromConfig } from "./services/feedback-share-client.js";
import { buildRuntimeApiCandidateUrls, choosePrimaryRuntimeApiUrl, resolveLocalRuntimeApiUrl } from "./runtime-api.js";
import { isLoopbackHost, rewriteLoopbackUrlPort } from "./url-utils.js";
import { createPluginWorkerManager } from "./services/plugin-worker-manager.js";
import { createStorageServiceFromConfig } from "./storage/index.js";
import { abortInFlightMultipartUploads } from "./storage/s3-multipart.js";
import { printStartupBanner } from "./startup-banner.js";
import { getBoardClaimWarningUrl, initializeBoardClaimChallenge } from "./board-claim.js";
import { maybePersistWorktreeRuntimePorts } from "./worktree-config.js";
import { shutdownSkillPackageCacheTrims } from "./services/skill-package-store.js";
import { shutdownGitHubCatalogRevalidations } from "./services/tool-access.js";
import {
  createPluginWorkerTelemetrySink,
  getTelemetryClient,
  initTelemetry,
  setServerTelemetryPluginSink,
  shutdownTelemetry,
} from "./telemetry.js";
import { conflict } from "./errors.js";
import { ensureDecisionSigningSecret, assertDecisionSigningKeyPathAtBoot, countStaleSignedDecisions } from "./services/decision-signing.js";
import { createDecisionRetentionNotifyOriginAgent, createDecisionWakeOriginAgent } from "./services/decision-wakeup.js";
import {
  afterStalledShutdownStep,
  closeHttpListenerForShutdown,
  coordinateHeartbeatSchedulerShutdown,
  createPostDrainShutdownBudget,
  createPreDrainShutdownBudget,
  createShutdownDeadline,
  drainRunExecutionFinalizersForShutdown,
  loadWithoutCoordinatedShutdownSignalHooks,
  resolveShutdownDeadlineMs,
  runBoundedShutdownStep,
  sweepDetachedRunProcesses,
  withShutdownDeadline,
  finalizeServerShutdown,
} from "./shutdown.js";
import {
  releaseOwnedSettledNativeRunProcessesAtShutdown,
  type ShutdownSettledProcessRelease,
} from "./services/native-local-process-stop.js";
import { initializeCloudRuntimeIdentity } from "./services/cloud-runtime-identity.js";
import { initializeAdapterSettings } from "./services/adapter-settings.js";
import { migrateCloudConfiguration } from "./services/cloud-configuration-migration.js";
import { qualifyCloudConfigurationForCurrentImage } from "./services/cloud-configuration-qualification.js";
import { systemdNotify } from "./services/systemd-notify.js";
import { flushInFlightRunLogMirrors } from "./services/run-log-store.js";
import { startRouterRunCapGate } from "./services/router-run-cap.js";
import {
  createEmbeddedPostgresSupervisor,
  type EmbeddedPostgresSupervisor,
  type SupervisedEmbeddedPostgres,
} from "./embedded-postgres-supervisor.js";
import { runningProcesses } from "./adapters/index.js";

type BetterAuthSessionUser = {
  id: string;
  email?: string | null;
  name?: string | null;
};

type BetterAuthSessionResult = {
  session: { id: string; userId: string } | null;
  user: BetterAuthSessionUser | null;
};

type EmbeddedPostgresInstance = SupervisedEmbeddedPostgres & {
  initialise(): Promise<void>;
};

type EmbeddedPostgresCtor = new (opts: {
  databaseDir: string;
  user: string;
  password: string;
  port: number;
  persistent: boolean;
  initdbFlags?: string[];
  onLog?: (message: unknown) => void;
  onError?: (message: unknown) => void;
}) => EmbeddedPostgresInstance;

export interface StartedServer {
  server: Server;
  host: string;
  listenPort: number;
  apiUrl: string;
  databaseUrl: string;
  shutdown: (signal?: "SIGINT" | "SIGTERM") => Promise<void>;
}

// Set by the boot sequence once the primary pool exists. A boot that fails
// after that point (a bootstrap query that throws, for example) must end the
// pool before the caller exits: the driver keeps idle connections open until
// the process dies, and in a restart loop the leftover backends of every
// failed generation can exhaust `max_connections` before the next boot even
// gets a connection.
type StartupDatabaseTeardown = { close: (() => Promise<void>) | null };

// Ends the pool behind a drizzle client. Tolerates a client without `$client`
// (test doubles) and never throws, so it is safe on every exit path.
async function endDatabaseClient(client: unknown, timeoutSeconds: number): Promise<void> {
  const sql = (client as { $client?: { end?: (options?: { timeout?: number }) => Promise<void> } } | null)
    ?.$client;
  if (typeof sql?.end !== "function") return;
  await sql.end({ timeout: timeoutSeconds });
}

function initializeRuntimeConfigConsumers(config: ReturnType<typeof loadConfig>): void {
  initTelemetry({ enabled: config.telemetryEnabled });
  if (process.env.PAPERCLIP_SECRETS_PROVIDER === undefined) {
    process.env.PAPERCLIP_SECRETS_PROVIDER = config.secretsProvider;
  }
  if (process.env.PAPERCLIP_SECRETS_STRICT_MODE === undefined) {
    process.env.PAPERCLIP_SECRETS_STRICT_MODE = config.secretsStrictMode ? "true" : "false";
  }
  if (process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE === undefined) {
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = config.secretsMasterKeyFilePath;
  }
}

export function logStartupHostRestartSweepFailure(err: unknown): void {
  logger.error(
    recoverySweepErrorLogSummary(err),
    "startup host-restart strand sweep failed - it runs again on the next startup",
  );
}
const LOCAL_BOARD_USER_ID = "local-board";
const LOCAL_BOARD_USER_EMAIL = "local@paperclip.local";
const LOCAL_BOARD_USER_NAME = "Local user";

export async function ensureLocalTrustedBoardPrincipal(db: any): Promise<void> {
  const now = new Date();
  const existingUser = await db
    .select({ id: authUsers.id })
    .from(authUsers)
    .where(eq(authUsers.id, LOCAL_BOARD_USER_ID))
    .then((rows: Array<{ id: string }>) => rows[0] ?? null);

  if (!existingUser) {
    await db.insert(authUsers).values({
      id: LOCAL_BOARD_USER_ID,
      name: LOCAL_BOARD_USER_NAME,
      email: LOCAL_BOARD_USER_EMAIL,
      emailVerified: true,
      image: null,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing();
  }

  const role = await db
    .select({ id: instanceUserRoles.id })
    .from(instanceUserRoles)
    .where(and(eq(instanceUserRoles.userId, LOCAL_BOARD_USER_ID), eq(instanceUserRoles.role, "instance_admin")))
    .then((rows: Array<{ id: string }>) => rows[0] ?? null);
  if (!role) {
    await db.insert(instanceUserRoles).values({
      userId: LOCAL_BOARD_USER_ID,
      role: "instance_admin",
    }).onConflictDoNothing();
  }

  const companyRows = await db.select({ id: companies.id }).from(companies);
  for (const company of companyRows) {
    const membership = await db
      .select({ id: companyMemberships.id })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, company.id),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, LOCAL_BOARD_USER_ID),
        ),
      )
      .then((rows: Array<{ id: string }>) => rows[0] ?? null);
    if (membership) continue;
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: LOCAL_BOARD_USER_ID,
      status: "active",
      membershipRole: "owner",
    }).onConflictDoNothing();
  }
}

export async function startServer(): Promise<StartedServer> {
  const startupDatabase: StartupDatabaseTeardown = { close: null };
  try {
    return await startServerWithDatabaseTeardown(startupDatabase);
  } catch (error) {
    if (startupDatabase.close) {
      await startupDatabase.close().catch((closeError) => {
        logger.error({ err: closeError }, "failed to close database clients after startup failure");
      });
    }
    throw error;
  }
}

async function startServerWithDatabaseTeardown(
  startupDatabase: StartupDatabaseTeardown,
): Promise<StartedServer> {
  process.umask(0o002);
  setStartupRecoveryPhase("starting");
  markServerEnvironment();
  setRemoteCommandEnvironmentReporter((entry) => logger.warn(entry, "Removed inherited settings from a remote command"));
  warnIfUnsupportedNodeVersion(process.versions.node, (message) => logger.warn(message));
  // Tracing must be active (or have failed and logged) before the first DB
  // connection or the HTTP server exists — see instrumentation.ts.
  await instrumentationReady;
  // SUP-16011: wire the census-grade process-group counter into the run-child
  // seam before any run child can be created (run children only exist once the
  // heartbeat services run, well after instrumentation is ready). This is the
  // single, explicit registration point so the per-run process cap measures the
  // run's existing group. Inert on non-Linux hosts, where the counter returns
  // null and the cap fails open.
  registerRunProcessGroupCounter(countLiveProcessGroupMembers);
  ensureDecisionSigningSecret();
  assertDecisionSigningKeyPathAtBoot();
  // sentry.ts.
  await sentryReady;
  const startupConfig = isCloudManagedInstance() ? loadCloudBootstrapConfig() : loadConfig();
  initializeCloudBootstrapDiagnostics();
  if ("deploymentMode" in startupConfig) {
    assertEphemeralServerConfig(startupConfig);
    ensureDecisionSigningSecret();
    initializeRuntimeConfigConsumers(startupConfig);
  }

  if (process.env.PAPERCLIP_SECRETS_PROVIDER === "local_encrypted") {
    const { assertKeyPathAtBoot } = await import("./secrets/local-encrypted-provider.js");
    assertKeyPathAtBoot();
  }

  type MigrationSummary =
    | "skipped"
    | "already applied"
    | "applied (empty database)"
    | "applied (pending migrations)";
  
  function formatPendingMigrationSummary(migrations: string[]): string {
    if (migrations.length === 0) return "none";
    return migrations.length > 3
      ? `${migrations.slice(0, 3).join(", ")} (+${migrations.length - 3} more)`
      : migrations.join(", ");
  }
  
  async function promptApplyMigrations(migrations: string[]): Promise<boolean> {
    if (process.env.PAPERCLIP_MIGRATION_AUTO_APPLY === "true") return true;
    if (process.env.PAPERCLIP_MIGRATION_PROMPT === "never") return false;
    if (!stdin.isTTY || !stdout.isTTY) return true;
  
    const prompt = createInterface({ input: stdin, output: stdout });
    try {
      const answer = (await prompt.question(
        `Apply pending migrations (${formatPendingMigrationSummary(migrations)}) now? (y/N): `,
      )).trim().toLowerCase();
      return answer === "y" || answer === "yes";
    } finally {
      prompt.close();
    }
  }
  
  type EnsureMigrationsOptions = {
    autoApply?: boolean;
  };
  
  async function ensureMigrations(
    connectionString: string,
    label: string,
    opts?: EnsureMigrationsOptions,
  ): Promise<MigrationSummary> {
    const autoApply = opts?.autoApply === true;
    let state = await inspectMigrations(connectionString);
    if (state.status === "needsMigrations" && state.reason === "pending-migrations") {
      const repair = await reconcilePendingMigrationHistory(connectionString);
      if (repair.repairedMigrations.length > 0) {
        logger.warn(
          { repairedMigrations: repair.repairedMigrations },
          `${label} had drifted migration history; repaired migration journal entries from existing schema state.`,
        );
        state = await inspectMigrations(connectionString);
        if (state.status === "upToDate") return "already applied";
      }
    }
    if (state.status === "upToDate") return "already applied";
    if (state.status === "needsMigrations" && state.reason === "no-migration-journal-non-empty-db") {
      logger.warn(
        { tableCount: state.tableCount },
        `${label} has existing tables but no migration journal. Run migrations manually to sync schema.`,
      );
      const apply = autoApply ? true : await promptApplyMigrations(state.pendingMigrations);
      if (!apply) {
        throw new Error(
          `${label} has pending migrations (${formatPendingMigrationSummary(state.pendingMigrations)}). ` +
            "Refusing to start against a stale schema. Run pnpm db:migrate or set PAPERCLIP_MIGRATION_AUTO_APPLY=true.",
        );
      }
  
      logger.info({ pendingMigrations: state.pendingMigrations }, `Applying ${state.pendingMigrations.length} pending migrations for ${label}`);
      await applyPendingMigrations(connectionString);
      return "applied (pending migrations)";
    }
  
    const apply = autoApply ? true : await promptApplyMigrations(state.pendingMigrations);
    if (!apply) {
      // A database with zero applied migrations and zero tables has
      // never been migrated: under a managed-cloud supervisor that is
      // the expected first-boot race (the harness migrates and
      // restarts), so the refusal carries the supervised-transient
      // class. Applied history — or pre-existing tables beside an empty
      // journal — means drift and keeps the plain, always-reported
      // Error.
      throw migrationRefusalError(
        state,
        `${label} has pending migrations (${formatPendingMigrationSummary(state.pendingMigrations)}). ` +
          "Refusing to start against a stale schema. Run pnpm db:migrate or set PAPERCLIP_MIGRATION_AUTO_APPLY=true.",
      );
    }

    logger.info({ pendingMigrations: state.pendingMigrations }, `Applying ${state.pendingMigrations.length} pending migrations for ${label}`);
    await applyPendingMigrations(connectionString);
    return "applied (pending migrations)";
  }
  
  function isPostgresConnectionString(connectionString: string): boolean {
    try {
      const parsed = new URL(connectionString);
      return parsed.protocol === "postgres:" || parsed.protocol === "postgresql:";
    } catch {
      return false;
    }
  }

  function assertCloudDatabaseContract(config: Config): void {
    if (config.deploymentMode !== "authenticated" || config.deploymentExposure !== "public") {
      return;
    }
    if (!config.databaseUrl) {
      // Under a managed-cloud supervisor a missing DATABASE_URL on boot
      // is the config-application race (the container can start before
      // the staged variables land), not operator error — the supervisor
      // restarts once the config holds. A malformed value below is a
      // real misconfiguration and stays an always-reported Error.
      throw new StartupRefusalError(
        "database-contract-unmet",
        "authenticated public deployments require DATABASE_URL or config.database.connectionString; refusing embedded PostgreSQL fallback",
      );
    }
    if (!isPostgresConnectionString(config.databaseUrl)) {
      throw new Error(
        "authenticated public deployments require DATABASE_URL to be a postgres/postgresql connection string",
      );
    }
  }

  let db;
  let pluginMigrationDb;
  let embeddedPostgres: EmbeddedPostgresInstance | null = null;
  let embeddedPostgresSupervisor: EmbeddedPostgresSupervisor | null = null;
  let embeddedPostgresStartedByThisProcess = false;
  let migrationSummary: MigrationSummary = "skipped";
  let activeDatabaseConnectionString: string;
  let resolvedEmbeddedPostgresPort: number | null = null;
  let startupDbInfo:
    | { mode: "external-postgres"; connectionString: string }
    | { mode: "embedded-postgres"; dataDir: string; port: number };
  if ("deploymentMode" in startupConfig) assertCloudDatabaseContract(startupConfig);
  if (startupConfig.databaseUrl) {
    const migrationUrl = startupConfig.databaseMigrationUrl ?? startupConfig.databaseUrl;
    migrationSummary = await ensureMigrations(migrationUrl, "PostgreSQL");

    db = createDb(startupConfig.databaseUrl, serverDatabaseClientOptions());
    pluginMigrationDb = startupConfig.databaseMigrationUrl ? createDb(startupConfig.databaseMigrationUrl) : db;
    logger.info("Using external PostgreSQL via DATABASE_URL/config");
    activeDatabaseConnectionString = startupConfig.databaseUrl;
    startupDbInfo = { mode: "external-postgres", connectionString: startupConfig.databaseUrl };
  } else {
    if (!("deploymentMode" in startupConfig)) throw new Error("Cloud bootstrap requires an external PostgreSQL connection");
    const config = startupConfig;
    const moduleName = "embedded-postgres";
    let EmbeddedPostgres: EmbeddedPostgresCtor;
    try {
      // embedded-postgres registers async-exit-hook handlers as an import side
      // effect. Those handlers stop PostgreSQL immediately on SIGINT/SIGTERM,
      // racing Paperclip's later heartbeat snapshot query. Paperclip explicitly
      // stops the managed cluster in its own ordered shutdown path instead.
      const mod = await loadWithoutCoordinatedShutdownSignalHooks(
        () => import(moduleName),
      );
      EmbeddedPostgres = mod.default as EmbeddedPostgresCtor;
    } catch {
      throw new Error(
        "Embedded PostgreSQL mode requires dependency `embedded-postgres`. Reinstall dependencies (without omitting required packages), or set DATABASE_URL for external Postgres.",
      );
    }
    await prepareEmbeddedPostgresNativeRuntime();

    const dataDir = resolve(config.embeddedPostgresDataDir);
    const configuredPort = config.embeddedPostgresPort;
    let port = configuredPort;
    const logBuffer = createEmbeddedPostgresLogBuffer(120);
    const verboseEmbeddedPostgresLogs = process.env.PAPERCLIP_EMBEDDED_POSTGRES_VERBOSE === "true";
    const appendEmbeddedPostgresLog = (message: unknown) => {
      logBuffer.append(message);
      if (!verboseEmbeddedPostgresLogs) {
        return;
      }
      const lines = typeof message === "string"
        ? message.split(/\r?\n/)
        : message instanceof Error
          ? [message.message]
          : [String(message ?? "")];
      for (const lineRaw of lines) {
        const line = lineRaw.trim();
        if (!line) continue;
        logger.info({ embeddedPostgresLog: line }, "embedded-postgres");
      }
    };
    const logEmbeddedPostgresFailure = (phase: "initialise" | "start", err: unknown) => {
      const recentLogs = logBuffer.getRecentLogs();
      if (recentLogs.length > 0) {
        logger.error(
          {
            phase,
            recentLogs,
            err,
          },
          "Embedded PostgreSQL failed; showing buffered startup logs",
        );
      }
    };
  
    if (config.databaseMode === "postgres") {
      logger.warn("Database mode is postgres but no connection string was set; falling back to embedded PostgreSQL");
    }
  
    const clusterVersionFile = resolve(dataDir, "PG_VERSION");
    const clusterAlreadyInitialized = existsSync(clusterVersionFile);
    const postmasterPidFile = resolve(dataDir, "postmaster.pid");
    const isPidRunning = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
  
    const getRunningPid = (): number | null => {
      if (!existsSync(postmasterPidFile)) return null;
      try {
        const pidLine = readFileSync(postmasterPidFile, "utf8").split("\n")[0]?.trim();
        const pid = Number(pidLine);
        if (!Number.isInteger(pid) || pid <= 0) return null;
        if (!isPidRunning(pid)) return null;
        return pid;
      } catch {
        return null;
      }
    };
  
    const runningPid = getRunningPid();
    if (runningPid) {
      port = embeddedPostgresOwnerPort(readFileSync(postmasterPidFile, "utf8"), dataDir, runningPid);
      const actualDataDir = await getPostgresDataDirectory(`postgres://paperclip:paperclip@127.0.0.1:${port}/postgres`);
      if (typeof actualDataDir !== "string" || resolve(actualDataDir) !== resolve(dataDir)) {
        throw new Error("Refusing to reuse PostgreSQL: its data directory belongs to another instance.");
      }
      logger.warn(`Embedded PostgreSQL already running; reusing existing process (pid=${runningPid}, port=${port})`);
    } else {
      const configuredAdminConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${configuredPort}/postgres`;
      try {
        const actualDataDir = await getPostgresDataDirectory(configuredAdminConnectionString);
        if (
          typeof actualDataDir !== "string" ||
          resolve(actualDataDir) !== resolve(dataDir)
        ) {
          throw new Error("reachable postgres does not use the expected embedded data directory");
        }
        await ensurePostgresDatabase(configuredAdminConnectionString, "paperclip");
        logger.warn(
          `Embedded PostgreSQL appears to already be reachable without a pid file; reusing existing server on configured port ${configuredPort}`,
        );
      } catch {
        const detectedPort = await detectPort(configuredPort);
        if (detectedPort !== configuredPort) {
          logger.warn(`Embedded PostgreSQL port is in use; using next free port (requestedPort=${configuredPort}, selectedPort=${detectedPort})`);
        }
        port = detectedPort;
        logger.info(`Using embedded PostgreSQL because no DATABASE_URL set (dataDir=${dataDir}, port=${port})`);
        const createEmbeddedPostgres = () => new EmbeddedPostgres({
          databaseDir: dataDir,
          user: "paperclip",
          password: "paperclip",
          port,
          persistent: true,
          initdbFlags: ["--encoding=UTF8", "--locale=C", "--lc-messages=C"],
          onLog: appendEmbeddedPostgresLog,
          onError: appendEmbeddedPostgresLog,
        });
        embeddedPostgres = createEmbeddedPostgres();

        if (!clusterAlreadyInitialized) {
          try {
            await embeddedPostgres.initialise();
          } catch (err) {
            logEmbeddedPostgresFailure("initialise", err);
            throw formatEmbeddedPostgresError(err, {
              fallbackMessage: `Failed to initialize embedded PostgreSQL cluster in ${dataDir} on port ${port}`,
              recentLogs: logBuffer.getRecentLogs(),
            });
          }
        } else {
          logger.info(`Embedded PostgreSQL cluster already exists (${clusterVersionFile}); skipping init`);
        }

        if (existsSync(postmasterPidFile)) {
          logger.warn("Removing stale embedded PostgreSQL lock file");
          rmSync(postmasterPidFile, { force: true });
        }
        try {
          await embeddedPostgres.start();
        } catch (err) {
          logEmbeddedPostgresFailure("start", err);
          throw formatEmbeddedPostgresError(err, {
            fallbackMessage: `Failed to start embedded PostgreSQL on port ${port}`,
            recentLogs: logBuffer.getRecentLogs(),
          });
        }
        embeddedPostgresStartedByThisProcess = true;
        embeddedPostgresSupervisor = createEmbeddedPostgresSupervisor({
          initialInstance: embeddedPostgres,
          createInstance: createEmbeddedPostgres,
          beforeRestart: () => {
            const runningPostgresPid = getRunningPid();
            if (runningPostgresPid) {
              throw new Error(`Refusing embedded PostgreSQL recovery because the data directory reports a live process (pid=${runningPostgresPid})`);
            }
            if (existsSync(postmasterPidFile)) rmSync(postmasterPidFile, { force: true });
          },
          onUnexpectedExit: (code, signal) => logger.error(
            { code, signal, recentLogs: logBuffer.getRecentLogs() },
            "Embedded PostgreSQL exited unexpectedly; attempting recovery",
          ),
          onRestartAttemptFailed: (err, attempt) => logger.error(
            { err, attempt, recentLogs: logBuffer.getRecentLogs() },
            "Embedded PostgreSQL recovery attempt failed",
          ),
          onRestarted: (attempt) => logger.info(
            { attempt, port },
            "Embedded PostgreSQL recovered after unexpected exit",
          ),
          onRecoveryExhausted: (err) => {
            logger.fatal(
              { err, recentLogs: logBuffer.getRecentLogs() },
              "Embedded PostgreSQL recovery exhausted; stopping the unhealthy server",
            );
            process.kill(process.pid, "SIGTERM");
          },
        });
      }
    }
  
    const embeddedAdminConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/postgres`;
    const dbStatus = await ensurePostgresDatabase(embeddedAdminConnectionString, "paperclip");
    if (dbStatus === "created") {
      logger.info("Created embedded PostgreSQL database: paperclip");
    }
  
    const embeddedConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/paperclip`;
    const shouldAutoApplyFirstRunMigrations = !clusterAlreadyInitialized || dbStatus === "created";
    if (shouldAutoApplyFirstRunMigrations) {
      logger.info("Detected first-run embedded PostgreSQL setup; applying pending migrations automatically");
    }
    migrationSummary = await ensureMigrations(embeddedConnectionString, "Embedded PostgreSQL", {
      autoApply: shouldAutoApplyFirstRunMigrations,
    });
  
    db = createDb(embeddedConnectionString, serverDatabaseClientOptions());
    pluginMigrationDb = db;
    logger.info("Embedded PostgreSQL ready");
    activeDatabaseConnectionString = embeddedConnectionString;
    resolvedEmbeddedPostgresPort = port;
    startupDbInfo = { mode: "embedded-postgres", dataDir, port };
  }

  // Ends every pool this process opened. Used by the orderly shutdown path
  // (after the application services, before the embedded provider stops) and
  // by the fail-loud startup path, so no exit leaves pooled backends behind.
  const closeDatabaseClients = async () => {
    setSentryRunLinkResolver(null);
    stopRunIntakeStallWatch();
    const clients = pluginMigrationDb === db ? [db] : [db, pluginMigrationDb];
    await Promise.all([...clients.map((client) => endDatabaseClient(client, 5)), closeLivenessDb(db, 5), closeCheckpointDb(db, 5), closeFileStorageDb(db, 5), closeRunEventsDb(db, 5), closeAccountingDb(db, 5), closeDedicatedDbConnections(db, 5)]);
  };
  startupDatabase.close = closeDatabaseClients;
  installRunIntakeStallWatch(db);
  startupTimeline.mark("database");
  setSentryRunLinkResolver(createSentryRunLinkResolver(db));
  await migrateCloudConfiguration(db as any);
  await initializeAdapterSettings(db as any);
  
  await initializeCloudRuntimeConfig(db as any);
  let config = "deploymentMode" in startupConfig ? startupConfig : loadConfig();
  const deploymentListenUrl = assertEphemeralServerConfig(config);
  const runnerStateClaim = await claimVolumeFreeControllerState(deploymentListenUrl !== null);
  if (runnerStateClaim === "unclaimed") {
    logger.warn("Volume-free server found runner controller state it did not write; the data eligibility gate decides whether it blocks startup");
  }
  // Cloud storage depends on the canonical DB snapshot. Validate it before
  // signing keys or other configuration consumers can mutate local state.
  if (isCloudManagedInstance()) ensureDecisionSigningSecret();

  // A claimed warm-pool stack may restart while its provider environment still
  // names the pool host. Restore the signed, durable identity before Better
  // Auth, routes, or child-runtime configuration capture any public URL.
  const restoredCloudRuntimeIdentity = await initializeCloudRuntimeIdentity(db as any);
  if (restoredCloudRuntimeIdentity) config = loadConfig();
  if (isCloudManagedInstance()) initializeRuntimeConfigConsumers(config);

  // The volume-free data gate can refuse to start. Its inputs are the migrated
  // database and the owner marker claimed above, so it runs here: before the
  // app, its delivery queues and plugins start, before the listener binds, and
  // before any queued run is dispatched or any old run adopted. A refused start
  // then abandons no work. It used to run minutes later, after startup had
  // already dispatched queued runs. No startup step it skipped could make an
  // ineligible database eligible: the migrations that clear its blockers are
  // maintenance commands (the gate itself copies only retained runtime skill
  // bundles still on this disk), and the background passes startup starts
  // were never awaited before it.
  if (deploymentListenUrl !== null) await assertEphemeralServerData(db as any);
  startupTimeline.mark("volume_free_data_gate");

  const isHttpWarmStandby = await createCloudWarmStandby(db as any);
  // HTTP/WebSocket admission opens as soon as identity commits, while
  // background pollers stay held until the signed bootstrap response finishes.
  const isWarmStandby = () => isHttpWarmStandby() || isCloudBootstrapBackgroundHeld();

  if (config.deploymentMode === "local_trusted" && !isLoopbackHost(config.host)) {
    throw new Error(
      `local_trusted mode requires loopback host binding (received: ${config.host}). ` +
        "Use authenticated mode for non-loopback deployments.",
    );
  }
  
  if (config.deploymentMode === "local_trusted" && config.deploymentExposure !== "private") {
    throw new Error("local_trusted mode only supports private exposure");
  }
  
  if (config.deploymentMode === "authenticated") {
    if (config.authBaseUrlMode === "explicit" && !config.authPublicBaseUrl) {
      throw new Error("auth.baseUrlMode=explicit requires auth.publicBaseUrl");
    }
    if (config.deploymentExposure === "public") {
      if (config.authBaseUrlMode !== "explicit") {
        throw new Error("authenticated public exposure requires auth.baseUrlMode=explicit");
      }
      if (!config.authPublicBaseUrl) {
        throw new Error("authenticated public exposure requires auth.publicBaseUrl");
      }
    }
  }

  const requestedListenPort = config.port;
  const listenPort = await detectPort({
    port: requestedListenPort,
    hostname: config.host,
  });
  if (config.authBaseUrlMode === "explicit" && config.authPublicBaseUrl) {
    config.authPublicBaseUrl = rewriteLoopbackUrlPort(config.authPublicBaseUrl, listenPort);
  }
  
  let authReady = config.deploymentMode === "local_trusted";
  let betterAuthHandler: RequestHandler | undefined;
  let resolveSession:
    | ((req: ExpressRequest) => Promise<BetterAuthSessionResult | null>)
    | undefined;
  let resolveSessionFromHeaders:
    | ((headers: Headers) => Promise<BetterAuthSessionResult | null>)
    | undefined;
  if (config.deploymentMode === "local_trusted") {
    await ensureLocalTrustedBoardPrincipal(db as any);
  }
  const accessBackfill = await backfillPrincipalAccessCompatibility(db as any);
  if (accessBackfill.agentMembershipsInserted > 0 || accessBackfill.humanGrantsInserted > 0) {
    logger.info(accessBackfill, "Backfilled principal access compatibility records");
  }
  const toolOAuthBackfill = await backfillLegacyToolOAuthTokens(db as any);
  if (toolOAuthBackfill.sanitizedConnections > 0 || toolOAuthBackfill.migratedConnections > 0) {
    logger.info(toolOAuthBackfill, "Backfilled legacy tool OAuth credentials into company secrets");
  }
  const recordedDestinations = await recordExistingCredentialDestinations(db as any);
  logger.info(recordedDestinations, "Recorded the addresses saved connection credentials belong to");
  const taggedConnectionTokens = await tagConnectionOAuthTokenSecrets(db as any);
  if (taggedConnectionTokens > 0) {
    logger.info({ taggedConnectionTokens }, "Labelled connection OAuth tokens as server-only secrets");
  }
  const confirmationSweep = await issueThreadInteractionService(db as any)
    .sweepSupersededPendingRequestConfirmations();
  if (confirmationSweep.expired > 0) {
    logger.info(confirmationSweep, "Expired pending confirmations superseded by newer agent requests");
  }
  const staleSignedDecisions = await countStaleSignedDecisions(db as any);
  if (staleSignedDecisions) {
    logger.info(
      { count: staleSignedDecisions.count, containerStart: staleSignedDecisions.containerStart.toISOString() },
      `SUP-13017: ${staleSignedDecisions.count} decisions with signedSpec older than current container start — their signatures cannot be verified if the signing key was regenerated`,
    );
  }
  startupTimeline.mark("startup_backfills");
  if (config.deploymentMode === "authenticated") {
    const {
      createBetterAuthHandler,
      createBetterAuthInstance,
      deriveAuthTrustedOrigins,
      resolveBetterAuthSession,
      resolveBetterAuthSessionFromHeaders,
    } = await import("./auth/better-auth.js");
    const derivedTrustedOrigins = deriveAuthTrustedOrigins(config, { listenPort });
    const envTrustedOrigins = (process.env.BETTER_AUTH_TRUSTED_ORIGINS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    const effectiveTrustedOrigins = Array.from(new Set([...derivedTrustedOrigins, ...envTrustedOrigins]));
    logger.info(
      {
        authBaseUrlMode: config.authBaseUrlMode,
        authPublicBaseUrl: config.authPublicBaseUrl ?? null,
        trustedOrigins: effectiveTrustedOrigins,
        trustedOriginsSource: {
          derived: derivedTrustedOrigins.length,
          env: envTrustedOrigins.length,
        },
      },
      "Authenticated mode auth origin configuration",
    );
    const auth = createBetterAuthInstance(db as any, config, effectiveTrustedOrigins);
    betterAuthHandler = createBetterAuthHandler(auth);
    resolveSession = (req) => resolveBetterAuthSession(auth, req);
    resolveSessionFromHeaders = (headers) => resolveBetterAuthSessionFromHeaders(auth, headers);
    await initializeBoardClaimChallenge(db as any, { deploymentMode: config.deploymentMode });
    authReady = true;
  }

  if (resolvedEmbeddedPostgresPort !== null && resolvedEmbeddedPostgresPort !== config.embeddedPostgresPort) {
    config.embeddedPostgresPort = resolvedEmbeddedPostgresPort;
  }
  maybePersistWorktreeRuntimePorts({
    serverPort: listenPort,
    databasePort: resolvedEmbeddedPostgresPort,
  });
  // Cloud managed-config contract (harness → app). Parse PAPERCLIP_MANAGED_CONFIG
  // once so a malformed document (blank value, bad JSON, unknown feature key,
  // unsupported v, missing section) refuses startup with a precise error instead
  // of silently running without the feature overlay. Absent env = self-hosted:
  // nothing changes. The parsed document is never persisted; instanceSettingsService
  // overlays it per read. This MUST run before any instanceSettingsService(db)
  // construction — that constructor parses the same env, and it would otherwise
  // throw first, bypassing this fail-closed log path.
  let managedConfig: ManagedInstanceConfig | null;
  try {
    managedConfig = getManagedInstanceConfig();
    if (managedConfig) {
      logger.warn(
        {
          catalogVersion: managedConfig.catalogVersion,
          managedFeatureKeys: Object.keys(managedConfig.features).sort(),
          autoInstallPlugins: [...managedConfig.plugins.autoInstall],
        },
        "cloud managed configuration active",
      );
    }
  } catch (err) {
    logger.error({ err }, "invalid PAPERCLIP_MANAGED_CONFIG; refusing to start (fail closed)");
    throw err;
  }

  // Operator setting defaults (PAPERCLIP_SETTING_DEFAULTS). Same fail-closed
  // posture as the managed-config parse above: malformed JSON or an invalid
  // value for a known field refuses startup; unknown field names only warn.
  try {
    const operatorDefaults = getOperatorSettingDefaults();
    if (operatorDefaults && Object.keys(operatorDefaults).length > 0) {
      logger.warn(
        { defaultedSettings: Object.keys(operatorDefaults).sort() },
        "operator setting defaults active",
      );
    }
  } catch (err) {
    logger.error({ err }, "invalid PAPERCLIP_SETTING_DEFAULTS; refusing to start (fail closed)");
    throw err;
  }

  const uiMode = config.uiDevMiddleware ? "vite-dev" : config.serveUi ? "static" : "none";
  const storageService = createStorageServiceFromConfig(config);
  const feedback = feedbackService(db as any, {
    shareClient: createFeedbackTraceShareClientFromConfig(config),
  });
  const backupSettingsSvc = instanceSettingsService(db);
  const databaseBackupMaxAgeHours = Math.max(
    1,
    Number(process.env.PAPERCLIP_DB_BACKUP_MAX_AGE_HOURS) ||
      Math.max(26, Math.ceil((config.databaseBackupIntervalMinutes / 60) * 2)),
  );
  const databaseBackupAlertFile =
    process.env.PAPERCLIP_DB_BACKUP_ALERT_FILE ||
    resolve(config.databaseBackupDir, "..", "health", "db-backup-to-s3.failure");
  const databaseBackupAlertFiles = [
    databaseBackupAlertFile,
    resolve(config.databaseBackupDir, "db-backup-to-s3.failure"),
    resolve(config.databaseBackupDir, "..", "db-backup-to-s3.failure"),
  ];
  const idleDatabaseBackupEnabled = config.databaseBackupEnabled
    && process.env.PAPERCLIP_DB_BACKUP_IDLE_CHECKPOINT_ENABLED === "1";
  const runServerDatabaseBackup = createDatabaseBackupOwner({
    connectionString: activeDatabaseConnectionString,
    backupDir: config.databaseBackupDir,
    getRetention: async () => (await backupSettingsSvc.getGeneral()).backupRetention,
    logger,
  });
  // Every heartbeat service instance in this process reads the one gate; it
  // stays off unless PAPERCLIP_ROUTER_RUNCAP_MODE is shadow or enforce.
  startRouterRunCapGate(db);
  const pluginWorkerManager = createPluginWorkerManager();
  registerDbPluginWorkerManager(db as any, pluginWorkerManager);
  const heartbeat = config.heartbeatSchedulerEnabled
    ? heartbeatService(db as any, { pluginWorkerManager })
    : null;
  const accountingHeartbeat = heartbeat ?? heartbeatService(db as any, { pluginWorkerManager });
  // A native run whose controller the ownership reconciler proves gone is re-checked here,
  // so a crashed old server's runs end or resume without another server boot.
  if (heartbeat) registerNativeRestartRecheck(runIds => heartbeat.recoverNativeRunsAfterRestart(new Date(), runIds));
  const decisionServiceOptions = {
    wakeOriginAgent: createDecisionWakeOriginAgent(heartbeat?.wakeup ?? null),
  };
  // Managed instances drive bundled plugin auto-install from the managed-config
  // document parsed fail-closed above (`plugins.autoInstall`). Absent env means
  // self-hosted: createApp falls back to its built-in kubernetes-only default.
  const managedPluginAutoInstall = managedConfig?.plugins.autoInstall ?? null;
  const cloudQualification = await qualifyCloudConfigurationForCurrentImage(db as any);
  if (cloudQualification && !cloudQualification.configurationPackagesEligible) {
    logger.warn({ scope: cloudQualification.scope, blockerCodes: cloudQualification.blockers.map((blocker) => blocker.code) }, "Cloud configuration and package qualification has blockers");
  }
  const idleDeadlineOwners: IdleDeadlineOwners = {};
  // createApp fills the chat Retry callback; the continuation and
  // provider-limit Retry workers read it.
  const budgetResumeDelivery: BudgetResumeDelivery = {};
  await installManagedSandboxFloor(db as any);
  await finishServerReplacements().catch((err) => { logger.warn({ err }, "could not complete the replacement of a Git repository"); });
  const app = await createApp(db as any, {
    idleDeadlineOwners,
    budgetResumeDelivery,
    prepareIdleDatabaseBackup: idleDatabaseBackupEnabled
      ? async () => (await runServerDatabaseBackup("idle")) !== null
      : undefined,
    cloudWarmStandby: isHttpWarmStandby,
    uiMode,
    serverPort: listenPort,
    storageService,
    feedbackExportService: feedback,
    databaseBackupService: {
      runManualBackup: async () => {
        const result = await runServerDatabaseBackup("manual");
        if (!result) {
          throw conflict("Database backup already in progress");
        }
        return result;
      },
    },
    databaseBackupHealth: config.databaseBackupEnabled
      ? {
          enabled: config.databaseBackupEnabled,
          backupDir: config.databaseBackupDir,
          maxAgeHours: databaseBackupMaxAgeHours,
          alertFile: databaseBackupAlertFile,
          alertFiles: databaseBackupAlertFiles,
        }
      : undefined,
    deploymentMode: config.deploymentMode,
    deploymentExposure: config.deploymentExposure,
    allowedHostnames: config.allowedHostnames,
    bindHost: config.host,
    authPublicBaseUrl: config.authPublicBaseUrl,
    chatWebhookPublicBaseUrl: config.chatWebhookPublicBaseUrl,
    authReady,
    companyDeletionEnabled: config.companyDeletionEnabled,
    selfDeclaredRunTtlMs: config.selfDeclaredRunTtlMs,
    companyDeletionDisabled: config.companyDeletionDisabled,
    announcements: { enabled: config.announcementsEnabled, feedUrl: config.announcementsFeedUrl },
    pluginMigrationDb: pluginMigrationDb as any,
    betterAuthHandler,
    resolveSession,
    pluginWorkerManager,
    decisionServiceOptions,
    managedPluginAutoInstall,
    managedPluginUninstall: managedConfig?.plugins.uninstall ?? [],
  });

  const telemetryAppLocals = (app as {
    locals?: { managedBundledPluginKeys?: readonly string[] };
  }).locals;
  setServerTelemetryPluginSink(
    createPluginWorkerTelemetrySink(pluginWorkerManager, {
      db: db as any,
      managedPluginKeys: () => telemetryAppLocals?.managedBundledPluginKeys ?? [],
    }),
  );

  startupTimeline.mark("app_created");
  if (listenPort !== requestedListenPort) {
    logger.warn(`Requested port is busy; using next free port (requestedPort=${requestedListenPort}, selectedPort=${listenPort})`);
  }
  
  const runtimeListenHost = config.host;
  const runtimeApiUrl = choosePrimaryRuntimeApiUrl({
    authPublicBaseUrl: config.authPublicBaseUrl ?? null,
    allowedHostnames: config.allowedHostnames,
    bindHost: runtimeListenHost,
    port: listenPort,
  });
  const configuredApiUrl = process.env.PAPERCLIP_API_URL?.trim() || runtimeApiUrl;
  // Upgrade admission runs before every WebSocket listener, outside Express.
  const server = createPaperclipHttpServer(app as unknown as RequestListener, {
    apiUrl: configuredApiUrl,
    httpOptions: cloudWarmStandbyServerOptions(() => isHttpWarmStandby() || isIdleTaskDrainActive()),
  });
  // Outlive reverse-proxy idle timeouts to avoid intermittent resets.
  server.keepAliveTimeout = 185000;
  server.headersTimeout = 186000;
  const runtimeApiCandidates = buildRuntimeApiCandidateUrls({
    preferredApiUrl: configuredApiUrl,
    authPublicBaseUrl: config.authPublicBaseUrl ?? null,
    allowedHostnames: config.allowedHostnames,
    bindHost: runtimeListenHost,
    port: listenPort,
  });
  process.env.PAPERCLIP_LISTEN_HOST = runtimeListenHost;
  process.env.PAPERCLIP_LISTEN_PORT = String(listenPort);
  process.env.PAPERCLIP_RUNTIME_API_URL = runtimeApiUrl;
  process.env.PAPERCLIP_RUNTIME_API_CANDIDATES_JSON = JSON.stringify(runtimeApiCandidates);
  process.env.PAPERCLIP_API_URL = configuredApiUrl;

  const deliveryWork = app.locals.deliveryWork as ReturnType<typeof createDeliveryWorkCoordinator>;
  const deploymentHints = deploymentListenUrl !== null
    ? deploymentNotifications(db as any, deliveryWork, {
      directDatabaseUrl: deploymentListenUrl, isWarmStandby,
    }) : null;
  const cancellationDelivery = deploymentListenUrl !== null ? registerNativeCancellationDelivery(db as any, deliveryWork) : null;
  const runtimeResponseDelivery = deploymentListenUrl !== null ? registerNativeRuntimeResponseDelivery(db as any, deliveryWork) : null;
  await deploymentHints?.ready();
  await cancellationDelivery?.ready;
  await runtimeResponseDelivery?.ready;

  let startupListenerBound = false;
  try {
  setupEnvironmentCustomImageTerminalWebSocketServer(server, db as any, {
    pluginWorkerManager,
  });
  const liveEventsWebSocketServer = setupLiveEventsWebSocketServer(server, db as any, {
    deploymentMode: config.deploymentMode,
    subscribeInvalidation: deploymentHints?.subscribeCompany,
    resolveSessionFromHeaders,
    // Cloud-proxied browsers carry trusted x-paperclip-cloud-* headers instead
    // of a local Better Auth session; without this lane every live-events
    // upgrade behind the Cloud front door 403s forever. The resolver is
    // self-gating: it returns null unless a Cloud server credential
    // (PAPERCLIP_CLOUD_TENANT_STACK_TOKEN or PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN)
    // is configured and the request presents it for this workspace's id, so
    // self-hosted deployments never take this path.
    resolveCloudActor: async (req) => {
      const actor = await resolveCloudTenantActor(
        db as any,
        cloudActorHeaderSourceFromHeaders(req.headers),
      );
      if (!actor?.userId || !actor.companyIds) return null;
      return { userId: actor.userId, companyIds: actor.companyIds, authorizationActor: actor, ...(actor.supportSession ? { supportSession: true } : {}) };
    },
  });

  setStartupRecoveryPhase("recovering");
  // Bind the shared HTTP/PRP listener before native startup recovery. A
  // runnerd process that survived a controller crash is already reconnecting
  // to this address; delaying listen until after orphan reconciliation makes
  // authenticated adoption impossible and turns a healthy process into a
  // duplicate-provider risk.
  await startupTimeline.precondition("listen", () => new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      server.off("error", onError);
      rejectListen(err);
    };
    server.once("error", onError);
    server.listen(listenPort, config.host, () => {
      server.off("error", onError);
      logger.info(
        `Server listener bound on ${config.host}:${listenPort}; startup recovery in progress`,
      );
      resolveListen();
    });
  }));
  startupListenerBound = true;
  startupTimeline.mark("listening");
  // A blocked event loop lapses every controller lease and freezes every
  // request, so record each long block with the deltas that name its class.
  const eventLoopStallMonitor = startEventLoopStallMonitor({
    log: (stall) => logger.warn({ eventLoopStall: stall }, `event loop blocked for ${stall.stallMs} ms (likely ${stall.likelyCause})`),
  });
  // A failed startup closes the listener without the ordered shutdown path.
  server.once("close", () => eventLoopStallMonitor.stop());
  // The factory publishes the verified numeric endpoint on listening. Native
  // recovery must never fall back to a configured/public URL if it is absent.
  resolveLocalRuntimeApiUrl();

  try {
    const result = await startupTimeline.precondition("runtime_control_operations", () => workspaceOperationService(db as any)
      .reconcileStaleRuntimeControlOperations());
    if (result.reconciled > 0) {
      logger.warn(
        { reconciled: result.reconciled, operationIds: result.operationIds },
        "reconciled stale managed runtime control operations from a previous server process",
      );
    }
  } catch (err) {
    logger.error({ err }, "startup reconciliation of managed runtime control operations failed");
  }

  // Records this boot owns are stamped with its boot id; the lease lets a server on
  // another host or container prove this boot gone after it is replaced.
  registerControllerInstanceDb(db as any);
  const controllerInstanceLeaseWork = controllerInstanceLeaseEnabled()
    ? registerControllerInstanceLeaseWork(db as any, deliveryWork) : null;
  if (controllerInstanceLeaseWork) server.on("close", () => { void controllerInstanceLeaseWork.stop(); });
  const unregisterPeerRunControl = registerPeerRunControlHandler(db as any);
  server.on("close", unregisterPeerRunControl);
  if (resolveControllerInternalUrl()) {
    void trackIdleWork(
      registerPeerEndpoint(db as any).catch((err) => {
        logger.warn({ err }, "failed to register peer IPC endpoint in controller_instances");
      }),
    );
  }

  // These jobs need not delay readiness, but their writes must finish before
  // an idle report can authorize sleep. Count the whole detached promise.
  void trackIdleWork(reconcilePersistedRuntimeServicesOnStartup(db as any)
    .then((result) => {
      if (
        result.reconciled > 0
        || result.restarted > 0
        || result.restartFailed > 0
        || result.backfilled > 0
      ) {
        logger.warn(
          {
            reconciled: result.reconciled,
            adopted: result.adopted,
            stopped: result.stopped,
            // Managed HTTP-only services taken down so they come back on a
            // verified HTTPS origin (PAP-17158).
            httpsBackfilled: result.backfilled,
            restarted: result.restarted,
            restartFailed: result.restartFailed,
          },
          "reconciled persisted runtime services from a previous server process",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup reconciliation of persisted runtime services failed");
    }));

  // Backfill auth.json into any already-isolated codex_local managed home that
  // was created by the #8272 isolation guard before the Phase 1 seeding fix.
  // Idempotent; the Phase 1 execute-time seeding covers new strandings.
  void trackIdleWork(reconcileCodexLocalManagedHomesOnStartup(db)
    .then((result) => {
      if (result.seeded > 0 || result.failed > 0) {
        logger.warn(
          { seeded: result.seeded, failed: result.failed, scanned: result.scanned },
          "reconciled codex_local managed homes (backfilled missing auth)",
        );
      }
      if (result.sourceAuthMissing > 0) {
        logger.warn(
          { sourceAuthMissing: result.sourceAuthMissing, scanned: result.scanned },
          "could not backfill codex_local managed homes because shared Codex auth is missing",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup reconciliation of codex_local managed homes failed");
    }));

  void trackIdleWork(reconcileBuiltInAgentsOnStartup(db as any)
    .then((result) => {
      if (
        result.reconciled > 0
        || result.unknown > 0
        || result.duplicates > 0
        || result.autoEnsured > 0
        || result.companyFailures > 0
      ) {
        logger.warn(
          result,
          "startup reconciliation of built-in agents complete",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup reconciliation of built-in agents failed");
    }));

  // Expire pending cards that older code paths left on done or cancelled
  // issues (PAP-749). Idempotent, once per start, never on a timer.
  void trackIdleWork(expirePendingInteractionsOnClosedIssues(db as any)
    .then((result) => {
      if (result.expired > 0 || result.failed > 0) {
        logger.warn(result, "expired pending interactions on closed issues");
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup sweep of pending interactions on closed issues failed");
    }));

  // Force the instance onto the Kubernetes sandbox provider when configured via
  // env (PAPERCLIP_EXECUTION_MODE=kubernetes). Runs BEFORE the heartbeat resumes
  // queued runs so the policy + managed k8s environments are in place. A bad
  // PAPERCLIP_EXECUTION_MODE / PAPERCLIP_K8S_* value throws and fails startup
  // (fail-loud) rather than silently allowing local execution.
  try {
    const policyResult = await startupTimeline.precondition("execution_policy", () => bootstrapExecutionPolicyFromEnv(db as any));
    if (policyResult) {
      logger.warn(
        {
          executionMode: policyResult.executionMode,
          companiesConfigured: policyResult.companiesConfigured,
        },
        "forced execution policy applied at startup",
      );
    }
  } catch (err) {
    logger.error({ err }, "failed to apply forced execution policy from environment");
    throw err;
  }

  // Post-boot recovery of managed environments (re-ensuring a row when its
  // plugin worker becomes ready). Shutdown stops it before the database closes,
  // and so does the startup-failure teardown: a later startup step that throws
  // must not leave an attempt writing through a closed database.
  const managedEnvironmentRecovery = createManagedEnvironmentRecovery();
  const closeDatabaseAfterStartupFailure = startupDatabase.close;
  startupDatabase.close = async () => {
    await managedEnvironmentRecovery.stop();
    await closeDatabaseAfterStartupFailure?.();
  };

  // Ensure the sandbox and plugin environments declared in the managed-config
  // document (`environments` section) before the heartbeat resumes queued runs. The
  // document already parsed fail-closed above; the ensure step itself is
  // fail-safe per entry (a degraded boot beats a fleet-wide crash loop), but
  // a contradictory deployment that also forces PAPERCLIP_EXECUTION_MODE
  // throws here and fails startup. `pluginsReady` sequences the ensure after
  // the bundled-plugin install/load pass so a declared environment never
  // activates before its provider driver is registered; the worker manager
  // additionally gates each entry on a live plugin worker (and archives the
  // row of a provider that did not come up).
  try {
    const appLocals = (app as {
      locals?: { bundledPluginsStartup?: Promise<unknown>; managedBundledPluginKeys?: readonly string[]; managedUninstalledPluginKeys?: readonly string[] };
    }).locals;
    const managedEnvironmentsResult = await startupTimeline.precondition("managed_environments", async () => {
      await appLocals?.bundledPluginsStartup;
      const retiredEnvironmentIds = await retireUninstalledPluginEnvironments(db as any, appLocals?.managedUninstalledPluginKeys ?? [], { logger })
        .catch((err) => { logger.error({ err }, "could not retire environments of uninstalled managed plugins"); return [] as string[]; });
      const result = await applyManagedEnvironments(db as any, managedConfig, {
        recovery: managedEnvironmentRecovery,
        pluginsReady: appLocals?.bundledPluginsStartup,
        autoInstalledPluginKeys: appLocals?.managedBundledPluginKeys,
        workerManager: pluginWorkerManager,
      });
      if (managedConfig) {
        await moveAgentsOffRetiredEnvironments(db as any, retiredEnvironmentIds, managedConfig, { lifecycle: createAgentLifecycle(db as any), logger })
          .catch((err) => logger.error({ err }, "could not move agents off retired environments"));
      }
      return result;
    });
    if (managedEnvironmentsResult) {
      logger.warn(managedEnvironmentsResult, "managed environments ensured from managed config");
    }
  } catch (err) {
    logger.error({ err }, "failed to apply managed environments from managed config");
    throw err;
  }

  let drainHeartbeatRunsForShutdown: ((
    signal: "SIGINT" | "SIGTERM",
    runIds?: readonly string[] | null,
  ) => Promise<unknown>) | null = null;
  let drainHeartbeatExecutionFinalizers: (() => Promise<void>) | null = null;
  let handOffNativeRunsForShutdown: ((signal: "SIGINT" | "SIGTERM") => Promise<string[]>) | null = null;
  let releaseSettledNativeProcessesForShutdown: (() => Promise<ShutdownSettledProcessRelease>) | null = null;
  let prepareHotRestartShutdown: ((signal: "SIGINT" | "SIGTERM", now?: Date, abort?: AbortSignal) => Promise<{
    skipDrain: boolean;
    drainRunIds?: string[];
  }>) | null = null;
  let heartbeatSchedulerStopped = false;
  let heartbeatSchedulerInterval: ReturnType<typeof setInterval> | null = null;
  let liveRunCapRouterPoller: LiveRunCapRouterPoller | null = null;
  const heartbeatSchedulerInFlight = new Set<Promise<void>>();
  // SUP-14227: arm the process-wide sweep-liveness registry so the /health
  // surface exposes a last-run-per-sweep timestamp/counter readable without a
  // log window. Observability only — no sweep behaviour change.
  armSweepLiveness();
  const trackHeartbeatSchedulerWork = (
    work: Promise<unknown>,
    liveness?: { name: string },
  ) => {
    const finishIdleWork = beginIdleTrackedWork();
    let tracked: Promise<void>;
    tracked = Promise.resolve(work)
      .then((result: unknown) => {
        // SUP-14227: every named sweep completion leaves a trace — including an
        // all-zero result — so "ran, found nothing" is distinguishable from
        // "never fired." Sweeps that do not pass a name (the outer tick and
        // the non-sweep helpers) keep the previous no-op behaviour.
        if (liveness) sweepLivenessTracker.record(liveness.name, result);
      })
      .catch(() => {
        // The wrapped sweep already logs its own error; swallow here so the
        // in-flight tracking promise never becomes an unhandled rejection.
      })
      .finally(() => {
        heartbeatSchedulerInFlight.delete(tracked);
        finishIdleWork();
      });
    heartbeatSchedulerInFlight.add(tracked);
  };
  const runPeriodicRecovery = createTrackedSingleFlight({
    trackWork: trackHeartbeatSchedulerWork,
    onSkipped: (inFlightForMs) => {
      if (inFlightForMs >= 3 * config.heartbeatSchedulerIntervalMs) {
        logger.error({ inFlightForMs }, "periodic heartbeat recovery remains in flight; duplicate pass suppressed");
      } else {
        logger.warn({ inFlightForMs }, "skipped periodic heartbeat recovery tick; previous chain still in flight");
      }
    },
  });
  // Deploy overlap: once this server starts runs, an older server still serving
  // leaves new run starts to it (and starts them again if this server stops).
  // Only where servers overlap and hear each other's notifications.
  const runStartHandover = deploymentListenUrl !== null && controllerInstanceLeaseWork && config.heartbeatSchedulerEnabled
    ? createRunStartHandover({
      db: db as any,
      coordinator: deliveryWork,
      canDispatch: () => !heartbeatSchedulerStopped && !isProcessRunAdmissionClosed() && !isWarmStandby()
        && readTaskDrain(new Date()) === null,
      onResume: () => {
        if (heartbeatSchedulerStopped) return;
        trackHeartbeatSchedulerWork(accountingHeartbeat.resumeQueuedRunsAfterDrain().catch(err => {
          logger.error({ err }, "failed to resume queued runs after the newer server stopped starting them");
        }));
      },
    }) : null;
  registerRunStartHandover(runStartHandover);
  const waitForHeartbeatSchedulerIdle = async () => {
    while (heartbeatSchedulerInFlight.size > 0) {
      await Promise.allSettled([...heartbeatSchedulerInFlight]);
    }
  };
  const startHeartbeatSchedulerInterval = (callback: () => void) => {
    heartbeatSchedulerInterval = setInterval(() => {
      if (!isWarmStandby() && !isIdleTaskDrainActive()) callback();
    }, config.heartbeatSchedulerIntervalMs);
    heartbeatSchedulerInterval?.unref?.();
  };
  // Queued turns that never executed do not depend on restart recovery of
  // other runs. Start them as soon as providers and adapters are loaded,
  // instead of behind every unrelated startup recovery pass. Agents with a run
  // left `running`, or a queued retry/continuation, keep waiting for the full
  // queued-run pass registered after native restart recovery below.
  if (heartbeat && config.heartbeatSchedulerEnabled && !isWarmStandby()) {
    const reattachHeartbeat = heartbeat;
    registerReattachPhaseWork(deliveryWork, db as any, {
      claim: runIds => reattachHeartbeat.recoverNativeRunsAfterRestart(new Date(), runIds),
      onEnd: summary => {
        if (!summary.gatedStarts || heartbeatSchedulerStopped) return;
        trackHeartbeatSchedulerWork(accountingHeartbeat.resumeQueuedRunsAfterDrain().catch(err => {
          logger.error({ err }, "failed to start queued runs held during the reattach phase");
        }));
      },
    });
  }
  if (heartbeat) {
    const startupHeartbeat = heartbeat;
    trackHeartbeatSchedulerWork(timeStartupRecovery("fresh_queued_runs", async () => {
      await app.locals.bundledPluginsStartup;
      const { waitForExternalAdapters } = await import("./adapters/registry.js");
      await waitForExternalAdapters();
      if (heartbeatSchedulerStopped || isIdleTaskDrainActive() || isWarmStandby() || readTaskDrain(new Date()) !== null) return;
      const result = await startupHeartbeat.resumeFreshQueuedRunsAtStartup();
      logger.info({ ...result, processUptimeMs: Math.round(process.uptime() * 1000) }, "startup dispatch of queued runs without prior execution complete");
    }).catch((err: unknown) => {
      logger.error({ err }, "startup dispatch of queued runs without prior execution failed; they remain queued for the full pass");
    }));
  }
  const skillSourceSync = skillSourceSyncService(db as any);
  const nativeHarnessBackupExpiration = nativeHarnessBackupExpirationService(db as any, {
    duty: "backups",
    dryRun: config.nativeHarnessBackupExpirationDryRun,
    closedForDays: config.nativeHarnessBackupExpirationDays,
    evidenceRetentionDays: config.nativeRunnerEvidenceRetentionDays,
    shouldContinue: () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby(),
  });
  const externalObjects = externalObjectService(db as any, {
    pluginWorkerManager,
    enabled: async () => (await instanceSettingsService(db).getExperimental()).enableExternalObjects === true,
  });
  // SUP-13970: the opencode log is a single unrotated file that reached 1 GB on
  // the same volume as the worktrees. The size-triggered rotation is a no-op
  // where opencode_local is not used, and like the run-scratch reaper it keeps
  // running while dispatch is quiesced: bounding disk must not stop for a
  // drain. Defined outside the `heartbeat` branch and called from both interval
  // callbacks — a host with HEARTBEAT_SCHEDULER_ENABLED=false still writes this
  // log, so gating rotation on the heartbeat service would leave exactly the
  // hosts that cannot self-heal unbounded.
  const scheduleOpenCodeLogRotationSweep = () => {
    if (!config.opencodeLogRotationEnabled) return;
    if (heartbeatSchedulerStopped) return;
    trackHeartbeatSchedulerWork(rotateOpenCodeLog({
        maxSizeBytes: config.opencodeLogMaxSizeBytes,
        retainedArchives: config.opencodeLogRetainedArchives,
        retainedTailBytes: config.opencodeLogRetainedTailBytes,
      })
      .then((result) => {
        if (result.rotated) {
          logger.warn({ ...result }, "periodic opencode log rotation truncated an oversized log");
        }
        return result;
      })
      .catch((err) => {
        logger.error({ err }, "periodic opencode log rotation failed");
      }), { name: "openCodeLogRotation" });
  };
  // SUP-16010: sample every tracked run's live child-process count and publish
  // the distribution on /health under
  // sweepLiveness.sweeps.runProcessCensus.lastResult. Observe-only, and like
  // the log rotation it runs in both interval callbacks: a quiesced dispatch is
  // exactly when the container sits closest to its process/memory ceiling, so
  // the census must not stop for a drain.
  const scheduleRunProcessCensusSweep = () => {
    if (heartbeatSchedulerStopped) return;
    trackHeartbeatSchedulerWork(runProcessCensusSweep()
      .then((result) => {
        if (result.unreadable > 0) {
          logger.warn({ ...result }, "run-process census could not read a run process group");
        }
        return result;
      })
      .catch((err) => {
        logger.error({ err }, "run-process census sweep failed");
      }), { name: "runProcessCensus" });
  };

  // The retry backstop for orphan sandboxes. An acquire that rejects a
  // foreign-company insert tears the provisioned sandbox down. If that teardown
  // also fails, the acquire records a lease-less `pending_cleanup` lease row. No
  // other path releases that sandbox, so the master pending-cleanup sweep retries
  // the provider teardown and releases the orphan. The sweep runs on startup,
  // committed writes, and deadlines derived from unresolved cleanup.
  //
  // This backstop is independent of the heartbeat scheduler toggle. A leaked
  // provider sandbox costs money whether or not the instance schedules
  // heartbeats, so both the enabled and the disabled path run the sweep. A
  // disabled heartbeat scheduler must not strand a paid sandbox forever.
  //
  // The master pending-cleanup sweep is the single owner of these rows. Its
  // atomic per-attempt claim makes two overlapping sweeps safe, so the enabled
  // path can also run the sweep from the orphaned-run reaper without a second
  // teardown. The delivery coordinator owns pending-work scheduling whether
  // or not the heartbeat scheduler is enabled.
  const environmentLeaseCleanupHeartbeat = accountingHeartbeat;
  const chatCompletionDeliveries = chatCompletionDeliveryService(db as any, environmentLeaseCleanupHeartbeat);
  const connectionDeliveries = connectionIntentDeliveryService(db as any, environmentLeaseCleanupHeartbeat);
  const questionResponseDeliveries = questionResponseDeliveryService(db as any, {
    heartbeat: environmentLeaseCleanupHeartbeat,
    resolveNativeQuestion: (interaction) => deliverNativeQuestionResponse(db as any, interaction),
  });
  const externalObjectWork = externalObjects.registerRefreshWork(deliveryWork,
    () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby());
  idleDeadlineOwners.externalObjects = bindIdleDeadlineOwner(externalObjectWork.reconciliationSnapshot,
    (tx, now, owner) => externalObjects.readIdleSchedule(tx, now, owner),
    () => ({ coverage: { kind: "external_objects" } }));
  if (config.nativeHarnessBackupExpirationEnabled) {
    nativeHarnessBackupExpiration.registerCheckpointExpiration(deliveryWork);
    const backupExpirationWork = registerNativeHarnessBackupExpirationWork(deliveryWork, db as any, {
      dryRun: config.nativeHarnessBackupExpirationDryRun,
      closedForDays: config.nativeHarnessBackupExpirationDays,
    }, () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby());
    trackHeartbeatSchedulerWork(backupExpirationWork.ready);
    server.on("close", backupExpirationWork.stop);
  }
  const taskDrainExpiryWork = registerTaskDrainExpiryWork(deliveryWork, () => {
    if (heartbeatSchedulerStopped || isWarmStandby()) return;
    trackHeartbeatSchedulerWork(accountingHeartbeat.resumeQueuedRunsAfterDrain().catch(err => {
      logger.error({ err }, "failed to resume queued work after task drain expiry");
    }));
  });
  server.on("close", () => { void taskDrainExpiryWork.stop(); });
  const runEvidenceMigrationWork = registerRunEvidenceMigrationWork(db, deliveryWork,
    () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby(), { storageProvider: config.storageProvider });
  if (runEvidenceMigrationWork) trackHeartbeatSchedulerWork(runEvidenceMigrationWork.ready);
  const providerTraceRetentionWork = registerProviderTraceRetentionWork(db, deliveryWork,
    () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby());
  trackHeartbeatSchedulerWork(providerTraceRetentionWork.ready);
  server.on("close", providerTraceRetentionWork.stop);
  const toolConnectionContentDeletionWork = registerToolConnectionContentDeletionWork(db, deliveryWork,
    () => !heartbeatSchedulerStopped && !isWarmStandby());
  trackHeartbeatSchedulerWork(toolConnectionContentDeletionWork.ready);
  server.on("close", toolConnectionContentDeletionWork.stop);
  const googlePendingRevocationWork = registerGooglePendingRevocationWork(db, deliveryWork,
    () => !heartbeatSchedulerStopped && !isWarmStandby());
  trackHeartbeatSchedulerWork(googlePendingRevocationWork.ready);
  server.on("close", googlePendingRevocationWork.stop);
  const googleTechnicalInformationWork = registerGoogleTechnicalInformationWork(db, deliveryWork,
    () => !heartbeatSchedulerStopped && !isWarmStandby());
  trackHeartbeatSchedulerWork(googleTechnicalInformationWork.ready);
  server.on("close", googleTechnicalInformationWork.stop);
  const executionSchedule = executionControlSchedule(db);
  const workspaceRecoveryRuntime = environmentRuntimeService(db, { pluginWorkerManager });
  const nativeRunnerEvidenceRetentionWorker = config.nativeHarnessBackupExpirationEnabled
    ? registerNativeRunnerEvidenceRetentionWork(deliveryWork, db as any, {
      dryRun: config.nativeHarnessBackupExpirationDryRun,
      evidenceRetentionDays: config.nativeRunnerEvidenceRetentionDays,
    }, () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby())
    : null;
  if (nativeRunnerEvidenceRetentionWorker) trackHeartbeatSchedulerWork(nativeRunnerEvidenceRetentionWorker.ready);
  const workspaceRecoveryWork = registerWorkspaceRecoveryWork(db, deliveryWork, workspaceRecoveryRuntime,
    accountingHeartbeat.resumeRemoteStopComments, () => !heartbeatSchedulerStopped);
  // Each native cleanup quarantine is logged with its cause when created. The
  // subscription lives with the process: closes that fail during shutdown,
  // after HTTP closes, still need their cause logged.
  logNativeCleanupQuarantines(logger);
  const localLoginCleanup = localAiLoginService(db);
  const localLoginCleanupWork = registerExecutionControlWork(deliveryWork, [
    { queue: DELIVERY_QUEUES.localLoginCleanup, run: localLoginCleanup.reapExpired, next: localLoginCleanup.nextCleanupAt },
  ], () => !heartbeatSchedulerStopped);
  const unsubscribeLocalLoginCleanup = localLoginCleanup.subscribeCleanupReady(localLoginCleanupWork.wake);
  server.on("close", unsubscribeLocalLoginCleanup);
  // A retained native session close holds task input in process memory. When
  // it is released, wake deferred execution so held Retries re-evaluate.
  const unsubscribeNativeCleanupSettled = registerNativeCleanupReleaseWake(db, (error, companyId) => {
    logger.warn({ err: error, companyId }, "native cleanup release could not wake deferred execution");
  });
  server.on("close", unsubscribeNativeCleanupSettled);
  registerExecutionControlWork(deliveryWork, [
    { queue: DELIVERY_QUEUES.executionFinalization, run: () => reconcileAbandonedExecutionControl(db, new Date(), {
      startupCleanup: async scope => {
        await accountingHeartbeat.cancelRun(scope.runId, NATIVE_STARTUP_TIMEOUT_CANCELLATION_REASON);
        await acknowledgeNativeStartupCleanup(db, scope);
      },
    }), next: executionSchedule.finalization },
    { queue: DELIVERY_QUEUES.executionStatus, run: () => deliverExecutionStatuses(db), next: executionSchedule.status },
    { queue: DELIVERY_QUEUES.executionDisposition, run: () => settleUnrecoverableExecutions(db), next: executionSchedule.disposition },
    ...(heartbeat ? [
      { queue: DELIVERY_QUEUES.executionReplacement, run: () => reconcileSafeNativeReplacements(db, new Date(), { verifyStoppedSession: run => verifyStoppedNativeSessionForAutomaticReplacement(db, run) }), next: executionSchedule.replacement, onSettled: () => invalidateNativeReplacementDiscovery(db), settleEmptyWhilePaused: true },
      { queue: DELIVERY_QUEUES.executionContinuation, run: async () => {
        await deliverReconciledExecutions(db, heartbeat.wakeup);
        await deliverPendingPauseResumes(db, heartbeat.wakeup);
        await deliverBudgetResumeContinuations(db, { ...budgetResumeDelivery,
          resumeTaskRetry: (companyId, requestId) => heartbeat.resumeTaskRetry(companyId, requestId) });
      }, next: executionSchedule.continuation },
    ] : []),
  ], () => !heartbeatSchedulerStopped);

  const budgetEnforcementWorker = registerBudgetEnforcementWork(db, deliveryWork, {
    cancelWorkForScope: accountingHeartbeat.cancelBudgetScopeWork,
    deliverResumeContinuations: () => deliverBudgetResumeContinuations(db, { ...budgetResumeDelivery,
      resumeTaskRetry: (companyId, requestId) => accountingHeartbeat.resumeTaskRetry(companyId, requestId) }),
  });
  // Its stop also removes the run-status listener that wakes resume delivery.
  server.on("close", () => { void budgetEnforcementWorker.stop(); });
  const accountingWorker = registerCostAccountingWork(db, deliveryWork, accountingHeartbeat.reconcileCostAccounting);
  server.on("close", accountingWorker.stop);
  const personCommentWaitWorker = registerPersonCommentWaitWork(db, deliveryWork);
  server.on("close", personCommentWaitWorker.stop);
  skillSourceSync.start(deliveryWork);
  trackHeartbeatSchedulerWork(registerLocalSkillWork(deliveryWork, companySkillService(db)).ready);
  idleDeadlineOwners.skills = bindIdleDeadlineOwner(skillSourceSync.reconciliationSnapshot, readIdleSkillSourceSchedule,
    () => ({ coverage: { kind: "skill_sources" } }));
  skillPackageWork(db).start(deliveryWork);
  const runtimeAssetCleanup = runtimeAssetRetention(db).start(deliveryWork);
  server.on("close", () => { void runtimeAssetCleanup.stop(); });
  let unregisterTerminalWorkspaceProbe: (() => void) | undefined;
  let unsubscribeNativeResponsePresentation: (() => void) | undefined;
  let unsubscribeNativeWorkspaceFinalization: (() => void) | undefined;
  let unsubscribeRetainedNativeSessionCleanup: (() => void) | undefined;
  let unsubscribeNativeWorkspaceSyncRetention: (() => void) | undefined;
  const fastResponses = app.locals.fastResponses as ReturnType<typeof import("./services/fast-responses.js").fastResponseService>;
  const fastResponseWorker = deliveryWork.register(DELIVERY_QUEUES.fastResponse, {
    retryMs: 100, run: (signal) => fastResponses.sweepPending(signal), hasPending: () => fastResponses.hasPending(),
  });
  const deliveryWorkers = ([
    [DELIVERY_QUEUES.chatCompletion, chatCompletionDeliveries],
    [DELIVERY_QUEUES.connection, connectionDeliveries],
    [DELIVERY_QUEUES.toolAction, app.locals.toolActionDeliveries as ReturnType<typeof import("./services/tool-action-delivery.js").toolActionDeliveryService>],
  ] as const).map(([queue, service]) => deliveryWork.register(queue, {
    retryMs: config.heartbeatSchedulerIntervalMs,
    run: () => service.sweepPending(),
    hasPending: () => service.hasPending(),
    ...(queue === DELIVERY_QUEUES.connection ? { nextRunAt: connectionDeliveries.nextRunAt, pausePassiveMaintenance: true } : {}),
  }));
  deliveryWorkers.push(registerQuestionResponseDeliveryWork(deliveryWork, questionResponseDeliveries,
    deploymentListenUrl ? undefined : config.heartbeatSchedulerIntervalMs));
  // Preserve the existing task-scoped activity fast path. Claims in the
  // delivery service arbitrate with the coordinator's startup/recovery sweep.
  const unsubscribeChatCompletions = subscribeAllCompanyLiveEvents(event => {
    if (isIdleTaskDrainActive() || isWarmStandby() || heartbeatSchedulerStopped || event.type !== "activity.logged" ||
      event.payload.action !== "issue.updated" || typeof event.payload.entityId !== "string") return;
    trackHeartbeatSchedulerWork(chatCompletionDeliveries.sweepPending({ companyId: event.companyId, taskId: event.payload.entityId })
      .catch(err => logger.error({ err }, "post-commit chat completion delivery failed")));
  });
  server.on("close", unsubscribeChatCompletions);
  const cleanupInspectionRuntime = environmentRuntimeService(db as any, { pluginWorkerManager });
  const environmentCustomImages = environmentCustomImageService(db as any, { pluginWorkerManager });
  const historicalCleanup = historicalCleanupVerificationService(db as any, {
    inspectLease: lease => cleanupInspectionRuntime.inspectLeaseResource(lease.id),
    inspectSetup: setup => environmentCustomImages.inspectSetupResource(setup),
  });
  const runEnvironmentLeaseCleanupSweep = async (backoffMs: number) => {
    const result = await environmentLeaseCleanupHeartbeat.sweepPendingCleanupLeases({ backoffMs });
    if (result.destroyed > 0 || result.capped > 0) {
      logger.info(result, "environment lease cleanup retried sandbox teardowns");
    }
  };
  const startEnvironmentCleanup = async () => {
    const worker = registerEnvironmentCleanupWork(db, deliveryWork, {
      sweepPending: runEnvironmentLeaseCleanupSweep,
      historical: isCloudManagedInstance() ? historicalCleanup : undefined,
      canRun: () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
      minimumSpacingMs: config.heartbeatSchedulerIntervalMs,
    });
    server.on("close", worker.stop);
    await worker.ready;
  };
  const githubConnectionEvents = githubConnectionEventService(db as any, {
    wakeup: environmentLeaseCleanupHeartbeat.wakeup,
  });
  const tools = toolAccessService(db as any, {
    deploymentMode: config.deploymentMode,
    deploymentExposure: config.deploymentExposure,
    trustedLocalStdioRuntimeHost: process.env.PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST
      ?? process.env.PAPERCLIP_TOOL_RUNTIME_TRUSTED_HOST
      ?? null,
  });
  const githubCanRun = () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped;
  const githubEventWorker = registerGitHubConnectionEventWork(db, deliveryWork, githubConnectionEvents, githubCanRun);
  const githubContinuityWorker = registerGitHubConnectionContinuityWork(db, deliveryWork, tools, githubCanRun);
  server.on("close", () => { void githubEventWorker.stop(); void githubContinuityWorker.stop(); });
  server.on("close", registerGitHubBotCloudSetupPoller(db, async () => {
    if (githubCanRun()) await githubConnectionEvents.pollOnce({ forSetup: true });
  }));

  // A queue's first pass scales with saved backlog and can wait on outside
  // services, so none of them holds readiness: on a busy instance these passes
  // took longer than a deploy's whole health-check window and the replacement
  // server was killed before it reported ready. Each queue owns its work, is
  // woken by commits and retries on its own schedule; a first pass that ends
  // after ready is the same as any later pass. Requests are already served
  // while they run, and shutdown and idle sleep wait for them as tracked work.
  trackHeartbeatSchedulerWork(startupTimeline.background("tool_reviews", () => timeStartupRecovery("tool_reviews", async () => {
    if (config.heartbeatSchedulerEnabled) {
      await registerToolReviewExpiryWork(deliveryWork, app.locals.toolGateway,
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready;
    } else {
      await app.locals.toolGateway.sweepExpiredActionReviews();
    }
    if (config.heartbeatSchedulerEnabled) {
      await registerToolReviewRecoveryWork(deliveryWork, app.locals.toolGateway,
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready;
    } else {
      await app.locals.toolGateway.recoverApprovedActionReviews();
    }
    if (config.heartbeatSchedulerEnabled) {
      await registerToolReviewInterruptionWork(deliveryWork, app.locals.toolGateway,
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready;
    } else {
      await app.locals.toolGateway.settleInterruptedActionReviews();
    }
    return config.heartbeatSchedulerEnabled
      ? registerToolReviewProjectionWork(deliveryWork, { sweep: app.locals.toolGateway.repairActionReviewProjections, companies: app.locals.toolGateway.actionReviewProjectionCompanies },
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready
      : app.locals.toolGateway.repairActionReviewProjections();
  }).catch((err: unknown) => logger.error({ err }, "startup tool review recovery failed"))));
  trackHeartbeatSchedulerWork(startupTimeline.background("gateway_sessions", () => timeStartupRecovery("gateway_sessions", () => config.heartbeatSchedulerEnabled
    ? registerGatewayCredentialExpiryWork(deliveryWork, app.locals.toolGateway,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready
    : app.locals.toolGateway.cleanupExpiredSessions()).catch((err: unknown) => logger.error({ err }, "startup gateway token cleanup failed"))));
  // Provider tasks outlive calls, restarts, and deploys; polling resumes from
  // the rows. Tool calls create tasks whether or not heartbeats are scheduled,
  // so recovery always runs; only waking an agent needs the scheduler.
  trackHeartbeatSchedulerWork(startupTimeline.background("mcp_tasks", () => timeStartupRecovery("mcp_tasks", () =>
    registerMcpTaskWork(deliveryWork, app.locals.toolGateway, heartbeat,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready)
    .catch((err: unknown) => logger.error({ err }, "startup provider task recovery failed"))));
  trackHeartbeatSchedulerWork(startupTimeline.background("delivery_workers", () => timeStartupRecovery("delivery_workers",
    () => Promise.all([budgetEnforcementWorker, accountingWorker, personCommentWaitWorker, fastResponseWorker, ...deliveryWorkers].map(worker => worker.ready)))));
  trackHeartbeatSchedulerWork(startupTimeline.background("github_connections",
    () => Promise.all([githubEventWorker.ready, githubContinuityWorker.ready])));

  if (heartbeat) {
    const secretProposals = createSecretProposalsService(db as any);
    const decisionExecutor = decisionService(db as any, decisionServiceOptions);
    const retentionExecutor = decisionRetentionService(db as any, {
      notifyOriginAgent: createDecisionRetentionNotifyOriginAgent(heartbeat.wakeup),
    });
    drainHeartbeatRunsForShutdown = (signal, runIds) => (
      heartbeat.drainRunningRunsForShutdown(signal, new Date(), runIds)
    );
    drainHeartbeatExecutionFinalizers = () =>
      heartbeat.drainActiveRunExecutions();
    handOffNativeRunsForShutdown = signal => heartbeat.handOffNativeRunsForShutdown(signal);
    releaseSettledNativeProcessesForShutdown = () => releaseOwnedSettledNativeRunProcessesAtShutdown(db as any);
    prepareHotRestartShutdown = heartbeat.prepareHotRestartShutdown;
    const routines = routineService(db as any, { pluginWorkerManager });
    const statusCardEvaluation = statusCardEvaluationService(db as any, heartbeat);
    const issues = issueService(db as any);
    const mergedPullRequestConfirmations = issueThreadInteractionService(db as any, {
      wakeup: heartbeat.wakeup,
    });
    const mergedOperatorMergeCards = createMergedOperatorMergeCardSweepService(db as any, {
      enqueueWakeup: heartbeat.wakeup,
    });
    const terminalWorkspaces = executionWorkspaceService(db as any, {
      destroyRemoteWorkspaceLease: input => cleanupInspectionRuntime.destroyRemoteWorkspaceLease(input),
      pluginWorkerManager,
      gitCacheExpirationEnabled: config.gitCacheExpirationEnabled,
      gitBaseExpirationEnabled: config.gitBaseExpirationEnabled,
      gitCacheExpirationDryRun: config.gitCacheExpirationDryRun,
      isolatedSourceRehomeEnabled: config.isolatedSourceRehomeEnabled,
      isolatedSourceRehomeDryRun: config.isolatedSourceRehomeDryRun,
      nestedCloneMigrationEnabled: config.nestedCloneMigrationEnabled,
      nestedCloneMigrationDryRun: config.nestedCloneMigrationDryRun,
      gitRestorePoints: config.gitRestorePointsEnabled ? {
        storage: storageService,
        terminalDelayMs: config.gitRestorePointTerminalDelayDays * 24 * 60 * 60 * 1000,
        idleMs: config.gitRestorePointIdleDays > 0 ? config.gitRestorePointIdleDays * 24 * 60 * 60 * 1000 : null,
        keyDurable: config.storageProvider !== "s3" || Boolean(process.env.PAPERCLIP_SECRETS_MASTER_KEY?.trim()),
      } : undefined,
      taskDirectoryRetention: config.taskDirectoryRetentionEnabled ? {
        dryRun: config.taskDirectoryRetentionDryRun,
        terminalDelayMs: config.gitRestorePointTerminalDelayDays * 24 * 60 * 60 * 1000,
        orphanGraceMs: config.taskDirectoryOrphanGraceDays * 24 * 60 * 60 * 1000,
      } : undefined,
      workspaceReaperCooldownDays: config.workspaceReaperCooldownDays,
      workspaceCompactionDelayMs: config.workspaceCompactionDelayHours === null
        ? null
        : config.workspaceCompactionDelayHours * 60 * 60 * 1000,
      terminalWorkspaceInspectionBackoffMs: TERMINAL_WORKSPACE_RETRY_MS,
    });
    const doneCloseLandingBackstop = createDoneCloseLandingBackstopService(db as any, {
      wakeup: heartbeat.wakeup,
    });
    const adr072CloseLadderEscalation = createAdr072CloseLadderEscalationSweepService(db as any, {
      wakeup: heartbeat.wakeup,
    });
    const carrierPromotionSweep = createCarrierPromotionSweepService(db as any);
    const summarySlotRefreshSweep = createSummarySlotRefreshSweepService(db as any, {
      wakeup: heartbeat.wakeup,
    });
    const prDelivery = prDeliveryService(db as any);
    const branchPrReconciler = createBranchPrReconcilerSweepService(db as any, {
      recordAtOpen: prDelivery.recordAtOpen,
    });
    const carrierOrphanJanitor = createCarrierOrphanJanitorService(db as any);
    const carrierStrandedSurface = createCarrierStrandedSurfaceService(db as any);
    const toastReadability = createToastReadabilitySweepService(db as any);
    /** Fires one carrier promotion sweep on the heartbeat tick; logs when something was dispositioned, and the wrapper leaves a per-run liveness trace on every completion (SUP-14227). */
    const scheduleCarrierPromotionSweep = () => {
      if (heartbeatSchedulerStopped) return;
      trackHeartbeatSchedulerWork(carrierPromotionSweep
        .sweep()
        .then((result) => {
          if (result.candidates > 0 || result.promoted > 0 || result.blocked > 0 || result.failed > 0) {
            logger.info(result, "carrier promotion sweep dispositioned draft carrier pull requests");
          }
          return result;
        })
         .catch((err) => {
           logger.error({ err }, "carrier promotion sweep failed");
         }), { name: "carrierPromotion" });
    };
    /** Fires one summary-slot refresh sweep on the heartbeat tick (SUP-12426, shape 2): claims a generation task for stale/failed summary slots so the Summarizer can complete a write that the board-only generate gate can no longer trigger. Cadence is gated inside the service so a non-due tick is a cheap no-op. */
    const scheduleSummarySlotRefreshSweep = () => {
      if (heartbeatSchedulerStopped) return;
      trackHeartbeatSchedulerWork(summarySlotRefreshSweep
        .sweep()
        .then((result) => {
          if (result.candidates > 0 || result.claimed > 0 || result.inFlight > 0 || result.released > 0 || result.failed > 0) {
            logger.info(result, "summary slot refresh sweep dispositioned stale summary slots");
          }
          return result;
        })
        .catch((err) => {
          logger.error({ err }, "summary slot refresh sweep failed");
        }), { name: "summarySlotRefresh" });
    };
    /** Fires one carrier orphan janitor sweep on the heartbeat tick; logs when an orphan carrier was disposed (ADR-083 D14 deletion path, separately disableable from the surface path). */
    const scheduleCarrierOrphanJanitor = () => {
      if (heartbeatSchedulerStopped) return;
      trackHeartbeatSchedulerWork(carrierOrphanJanitor
        .sweep()
        .then((result) => {
          if (result.candidates > 0 || result.skippedNonTerminalTree > 0 || result.stranded > 0 || result.closed > 0 || result.failed > 0) {
            logger.info(result, "carrier orphan janitor evaluated orphaned carrier pull requests");
          }
          return result;
        })
        .catch((err) => {
          logger.error({ err }, "carrier orphan janitor failed");
        }), { name: "carrierOrphanJanitor" });
    };
    /** Fires one carrier stranded surface sweep on the heartbeat tick; logs when a stranded carrier was surfaced to an operator (ADR-083 D14 surface path, never a deletion). */
    const scheduleCarrierStrandedSurface = () => {
      if (heartbeatSchedulerStopped) return;
      trackHeartbeatSchedulerWork(carrierStrandedSurface
        .sweep()
        .then((result) => {
          if (result.candidates > 0 || result.surfaced > 0 || result.prNotOpen > 0 || result.failed > 0) {
            logger.info(result, "carrier stranded surface evaluated cancelled carrier pull requests");
          }
          return result;
        })
        .catch((err) => {
          logger.error({ err }, "carrier stranded surface failed");
        }), { name: "carrierStrandedSurface" });
    };
    /** Fires one TOAST readability sweep on the heartbeat tick (SUP-14582): cadence is gated inside the service (default daily) so a non-due tick is a cheap no-op, and a disabled sweep skips the wrapper entirely, leaving the tick unchanged. */
    const scheduleToastReadabilitySweep = () => {
      if (heartbeatSchedulerStopped) return;
      if (toastReadability.disabled) return;
      trackHeartbeatSchedulerWork(toastReadability
        .sweep()
        .catch((err) => {
          logger.error({ err }, "toast readability sweep failed");
        }), { name: "toastReadability" });
    };
    const scheduleDoneCloseLandingBackstopSweep = () => {
      if (heartbeatSchedulerStopped) return;
      trackHeartbeatSchedulerWork(doneCloseLandingBackstop
        .sweep()
        .then((result) => {
          if (result.unarmable.length > 0) {
            logger.warn(result, "done-close landing backstop sweep found unarmable pending cards");
          } else if (result.candidates > 0 || result.confirmed > 0 || result.failed > 0 || result.deferred > 0) {
            logger.info(result, "done-close landing backstop sweep dispositioned decision-carried skips");
          }
          return result;
        })
        .catch((err) => {
          logger.error({ err }, "done-close landing backstop sweep failed");
        }), { name: "doneCloseLandingBackstop" });
    };
    const scheduleAdr072CloseLadderEscalationSweep = () => {
      if (heartbeatSchedulerStopped) return;
      trackHeartbeatSchedulerWork(adr072CloseLadderEscalation
        .sweep()
        .then((result) => {
          if (result.failed > 0) {
            logger.warn(result, "adr072 close-ladder escalation sweep found failed candidates");
          } else if (result.escalated > 0 || result.escalatedToBoard > 0) {
            logger.info(result, "adr072 close-ladder escalation sweep escalated parents to exec-CTO or the board");
          }
          return result;
        })
        .catch((err) => {
          logger.error({ err }, "adr072 close-ladder escalation sweep failed");
        }), { name: "adr072CloseLadderEscalation" });
    };
    /** Closes stale operator merge cards whose named pull requests have all merged, then fires issue_blockers_resolved wakes for the dependents they stranded (SUP-14347). */
    const scheduleMergedOperatorMergeCardSweep = () => {
      if (heartbeatSchedulerStopped) return;
      trackHeartbeatSchedulerWork(mergedOperatorMergeCards
        .sweepMergedOperatorMergeCards()
        .then((result) => {
          if (result.candidates > 0 || result.closed > 0 || result.woken > 0) {
            logger.info(result, "merged operator merge-card sweep closed satisfied merge gates");
          }
          return result;
        })
        .catch((err) => {
          logger.error({ err }, "merged operator merge-card sweep failed");
        }), { name: "mergedOperatorMergeCard" });
    };
    /** Re-resolves recorded open delivery PRs against GitHub and flips them to `merged` once GitHub reports it, so the delivery predicate can read `merged_via_pr` (SUP-14645). */
    const schedulePrMergeStateSweep = () => {
      if (heartbeatSchedulerStopped) return;
      trackHeartbeatSchedulerWork(prDelivery
        .sweepMergeState()
        .then((result) => {
          if (result.flipped > 0) {
            logger.info(result, "PR merge-state sweep flipped delivery pull requests to merged");
          }
          return result;
        })
        .catch((err) => {
          logger.error({ err }, "PR merge-state sweep failed");
        }), { name: "prMergeState" });
    };
    /** Fills in missing pull_request work products from GitHub for active workspaces that have a repo + branch but no PR product (WS-ARCHIVE T4); the per-workspace cooldown gate lives inside the service so a non-due workspace is a cheap no-op. */
    const scheduleBranchPrReconcilerSweep = () => {
      if (heartbeatSchedulerStopped) return;
      trackHeartbeatSchedulerWork(branchPrReconciler
        .sweep()
        .then((result) => {
          if (result.created > 0 || result.skipped > 0 || result.rateLimited > 0 || result.failed > 0) {
            logger.info(result, "branch-to-merged-PR reconciler sweep dispositioned active workspaces");
          }
          return result;
        })
        .catch((err) => {
          logger.error({ err }, "branch-to-merged-PR reconciler sweep failed");
        }), { name: "branchPrReconcile" });
    };
    registerMergeConfirmationWork(deliveryWork, mergedPullRequestConfirmations,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
    const gitRestorePointWorker = registerGitRestorePointWork(deliveryWork, gitRestorePointRetentionService(db as any, {
      storage: storageService,
      retentionDays: config.gitRestorePointRetentionDays,
      beforeExpire: (restorePoint) => markGitRestorePointExpired(db as any, restorePoint),
    }), (result) => {
      if (result.abandoned > 0 || result.expired > 0 || result.orphaned > 0 || result.deleted > 0 || result.failed > 0) {
        logger.info(result, "git restore point retention");
      }
    });
    registerRemoteWorkspaceSnapshotRetentionWork(deliveryWork,
      remoteWorkspaceSnapshotRetentionService(db as any, { storage: storageService }), result => {
        if (result.deleted || result.failed) logger.info(result, "remote workspace snapshot retention");
      });
    if (config.nativeWorkspaceSyncRetentionEnabled) {
      unsubscribeNativeWorkspaceSyncRetention = registerNativeWorkspaceSyncRetentionWork(deliveryWork, nativeWorkspaceSyncRetentionService(db as any, {
        retentionDays: config.nativeWorkspaceSyncRetentionDays,
        dryRun: config.nativeWorkspaceSyncRetentionDryRun,
      }), {
        shouldContinue: () => !heartbeatSchedulerStopped && !isIdleTaskDrainActive() && !isWarmStandby(),
        onResult: (result) => {
          if (result.candidates > 0 || result.leftoversRemoved > 0 || result.failed > 0) {
            logger.info({ ...result, dryRun: config.nativeWorkspaceSyncRetentionDryRun }, "native workspace sync retention");
          }
        },
      }).unsubscribe;
    }
    let lastTerminalWorkspaceSkipLogAt = 0;
    const terminalWorkspaceSkipLogIntervalMs = 10 * 60 * 1000;
    const terminalWorkspaceWorker = registerTerminalWorkspaceWork(deliveryWork, {
      ...terminalWorkspaces,
      terminalWorkspaceWorkSettled: (hints, options) => {
        terminalWorkspaces.terminalWorkspaceWorkSettled?.(hints, options);
        gitRestorePointWorker.issuesChanged();
      },
      sweepTerminalWorkspaces: async (limit, signal, options) => {
        const result = await terminalWorkspaces.sweepTerminalWorkspaces(limit, signal, options);
        if (result.archived > 0 || result.cleanupFailed > 0 || result.compacted > 0 || result.compactionFailed > 0) {
          logger.info(result, "terminal issue workspace reaper changed workspace state");
        } else {
          // A sweep that skips every candidate is otherwise silent, so a reaper
          // that never archives anything is indistinguishable from a dead one.
          // Rate-limited so a permanently-skipping sweep does not flood the log.
          const skipped =
            result.skippedActiveRun
            + result.skippedNonTerminalTree
            + result.skippedUndelivered
            + result.skippedRace
            + result.skippedReopened
            + result.skippedCooldown;
          const nowMs = Date.now();
          if (skipped > 0 && nowMs - lastTerminalWorkspaceSkipLogAt >= terminalWorkspaceSkipLogIntervalMs) {
            lastTerminalWorkspaceSkipLogAt = nowMs;
            logger.info(result, formatTerminalWorkspaceReaperSkipLogLine(result));
          }
        }
        return result;
      },
    }, () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
    unregisterTerminalWorkspaceProbe = registerIdleLocalWorkProbe(() => terminalWorkspaceWorker.hasUnrecoveredWork() ? "present" : "none");
    trackHeartbeatSchedulerWork(startupTimeline.background("terminal_workspaces", () => terminalWorkspaceWorker.ready));

    const adapterLoginReaper = createDeviceLoginReaper({
      store: createDbAdapterAuthSessionStore(db as any),
      runtime: createProductionLoginSessionReaperRuntime({
        db: db as any,
        environmentRuntime: environmentRuntimeService(db as any, { pluginWorkerManager }),
      }),
    });
    const logAdapterLoginReaperResult = (
      result: Awaited<ReturnType<typeof adapterLoginReaper.sweep>>,
    ) => {
      if (
        result.expiredTimedOut > 0 ||
        result.cleanupCleared > 0 ||
        result.orphanLeasesDeleted > 0 ||
        result.cleanupPendingRemaining > 0
      ) {
        logger.info(result, "adapter login reaper swept login sessions");
      }
    };

    const setupTokenReaper = createProductionSetupTokenReaper({
      db: db as any,
      environmentRuntime: environmentRuntimeService(db as any, { pluginWorkerManager }),
      log: (line) => logger.info(line),
    });
    const logSetupTokenReaperResult = (
      result: Awaited<ReturnType<typeof setupTokenReaper.sweep>>,
    ) => {
      if (result.released > 0 || result.failed > 0) {
        logger.info(result, "setup-token login reaper cleared records");
      }
    };

    const worktreeRunExecutionActivation = await startupTimeline.precondition("worktree_run_execution", () => resolveWorktreeRunExecutionActivationState({
      getExperimental: () => instanceSettingsService(db).getExperimental(),
    }));
    logger.info(
      {
        state: worktreeRunExecutionActivation.armed ? "armed" : "disarmed",
        cutoff: worktreeRunExecutionActivation.cutoff,
      },
      "worktree run-execution cutoff state",
    );
    const heartbeatSchedulingSuppression = await startupTimeline.precondition("scheduling_suppression", () => heartbeat.resolveSchedulingSuppression());

    // Reap orphaned runs before timer ticks start so wakeups cannot coalesce
    // into a dead "running" row during startup recovery.
    if (heartbeatSchedulingSuppression.suppressed) {
      logger.warn(
        { reason: heartbeatSchedulingSuppression.reason },
        "heartbeat scheduling suppressed for this runtime instance",
      );
    } else {
      const startupHeartbeatRecovery = (async () => {
        // Legacy remote recovery releases sandbox leases. Wait for provider
        // workers before cleanup or retry admission, including unmanaged installs.
        await timeStartupRecovery("plugin_workers", () => app.locals.bundledPluginsStartup);
        try {
          const nativeRecovery = await timeStartupRecovery("native_recovery", () => heartbeat.recoverNativeRunsAfterRestart(new Date(), undefined, { skipDelegatedWork: true }));
          if (nativeRecovery.dispositions.length > 0) {
            logger.info(
              {
                restartKind: nativeRecovery.restartKind,
                claims: nativeRecovery.claims.map((claim) => ({
                  runId: claim.runId,
                  disposition: claim.kind,
                  controllerGeneration: claim.controllerGeneration,
                })),
                awaitingEvidenceRunIds:
                  nativeRecovery.awaitingEvidenceRunIds,
                blockedRunIds: nativeRecovery.blockedRunIds,
              },
              "startup native runner restart recovery classified",
            );
          }
        } catch (err) {
          logger.error(
            { err },
            "startup native runner restart recovery failed closed",
          );
          throw err;
        }
        try {
          const hotRestart = await timeStartupRecovery("hot_restart", () => heartbeat.reconcileHotRestartAdoption());
          if (hotRestart.mode === "reported") {
            logger.info(
              hotRestart,
              "startup hot-restart adoption reconciliation complete",
            );
          }
        } catch (err) {
          logger.error(
            { err },
            "startup hot-restart adoption reconciliation failed - recovery deadlines remain registered",
          );
        }

        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            const result = await timeStartupRecovery("orphan_reaping", () => heartbeat.reapOrphanedRuns({ selfDeclaredRunTtlMs: config.selfDeclaredRunTtlMs }));
            logger.info(
              { reaped: result.reaped, runIds: result.runIds },
              "startup reap of orphaned heartbeat runs complete",
            );
            break;
          } catch (err) {
            if (attempt < 2) {
              logger.warn({ err, attempt }, "startup reap failed, retrying");
            } else {
              logger.error(
                { err },
                "startup reap of orphaned heartbeat runs failed after retry - periodic reaper will serve as degraded backstop",
              );
            }
          }
        }

        // B2: repair cards left stranded by the restart. Runs after the reap
        // above so B1's resultJson.hostRestart marker is present on the last run.
        try {
          const strandSweep = await heartbeat.sweepHostRestartStrandedIssues();
          if (strandSweep.reArmed.length > 0 || strandSweep.escalated.length > 0) {
            logger.warn(
              { ...strandSweep },
              "startup host-restart strand sweep repaired stranded cards",
            );
          }
        } catch (err) {
          logStartupHostRestartSweepFailure(err);
        }

        // SUP-13949: the startup pass is the one that matters most. A server
        // that died mid-run left its scratch directories and their detached
        // process groups behind with nothing holding a handle to them, so this
        // is the only thing that will ever reach them. Runs still executing are
        // protected by the liveness lookup, not by skipping the sweep.
        try {
          const scratchSweep = await heartbeat.sweepAbandonedRunScratch();
          if (scratchSweep.reaped > 0 || scratchSweep.survived > 0) {
            logger.warn(
              { ...scratchSweep },
              "startup sweep reclaimed abandoned run scratch directories",
            );
          }
        } catch (err) {
          logger.error(
            { err },
            "startup abandoned run scratch sweep failed - periodic sweep will serve as backstop",
          );
        }

        await timeStartupRecovery("scheduled_retries", () => heartbeat.promoteDueScheduledRetries());
        await timeStartupRecovery("queued_runs", () => heartbeat.resumeQueuedRuns());
        // After resume, so a claimable run starts instead of expiring; before the
        // stranded-issue reconciler, so a released issue is re-woken this pass.
        // The run-dispatch work registered below re-drives both on its own cadence;
        // this ordering is what keeps the fork's age bound from racing a dispatch.
        const expiredQueuedRuns = await heartbeat.expireStaleQueuedRuns();
        if (expiredQueuedRuns.expired > 0 || expiredQueuedRuns.pageCapReached) {
          logger.warn({ ...expiredQueuedRuns }, "startup queued-run age bound expired never-started runs");
        }
        const recoveredGoalActions = await timeStartupRecovery("goal_actions", () => heartbeat.recoverPendingSessionGoalActions()).catch(err => {
          logger.error({ err }, "startup session-goal action recovery failed");
          return { enqueued: 0, invalid: 0 };
        });
        if (
          recoveredGoalActions.enqueued > 0 ||
          recoveredGoalActions.invalid > 0
        ) {
          logger.warn(
            recoveredGoalActions,
            "startup session-goal action outbox recovery reconciled pending controls",
          );
        }
        const recoveredGoals = await timeStartupRecovery("active_goals", () => heartbeat.recoverActiveSessionGoals()).catch(err => {
          logger.error({ err }, "startup active session-goal recovery failed");
          return { enqueued: 0 };
        });
        if (recoveredGoals.enqueued > 0) {
          logger.warn(
            recoveredGoals,
            "startup session-goal recovery resumed durable agent goals",
          );
        }
        // The fork schedules the issue-graph liveness orchestrator, not upstream's bare
        // dependency-wake backstop. It runs that backstop AND the fork sweeps that share this
        // timer (SUP-14881 dispatch-suppression park, SUP-15552 deferred-wake replay, SUP-15553
        // todo-stranded park, blocked-without-blockers heal). Upstream #12681 swapped this call
        // when it retired its escalation experiment; taking the swap silently stops those sweeps.
        const issueGraphReconciled = await heartbeat.reconcileIssueGraphLiveness();
        if (issueGraphReconciled.dependencyWakesHealed > 0) {
          logger.warn(
            { ...issueGraphReconciled },
            "startup issue-graph liveness reconciliation changed issue graph state",
          );
        }

        const stillbornAssignedBacklog = await heartbeat.reconcileStillbornAssignedBacklog();
        if (stillbornAssignedBacklog.reported > 0) {
          logger.warn(
            { ...stillbornAssignedBacklog },
            "startup stillborn-assigned-backlog sweep reported issues",
          );
        }

        const cancelledOnlyBlockerDependents = await heartbeat.reconcileCancelledOnlyBlockerDependents();
        if (cancelledOnlyBlockerDependents.reported > 0) {
          logger.warn(
            { ...cancelledOnlyBlockerDependents },
            "startup cancelled-only-blocker-dependent sweep reported issues",
          );
        }

        const undispatchableAssigned = await heartbeat.reconcileUndispatchableAssignedIssues();
        if (undispatchableAssigned.reported > 0) {
          logger.warn(
            { ...undispatchableAssigned },
            "startup undispatchable-assigned sweep reported issues",
          );
        }

        const staleIssueMonitors = await heartbeat.detectStaleIssueMonitors();
        if (staleIssueMonitors.reported > 0) {
          logger.warn(
            { ...staleIssueMonitors },
            "startup fired-never-rearmed monitor detector reported issues",
          );
        }

        const hardStopped = await heartbeat.scanTerminableSilentActiveRuns();
        if (hardStopped.terminated > 0) {
          logger.warn({ ...hardStopped }, "startup active-run output watchdog terminated runs with no child output");
        }

        const blockedWithoutBlockers = await heartbeat.reconcileBlockedWithoutBlockers();
        if (blockedWithoutBlockers.escalated > 0) {
          logger.warn({ ...blockedWithoutBlockers }, "startup blocked-without-blockers sweep escalated issues");
        }

        const completedRunStrand = await heartbeat.reconcileCompletedRunStrandIssues();
        if (completedRunStrand.escalated.length > 0) {
          logger.warn({ ...completedRunStrand }, "startup completed-run strand sweep escalated issues");
        }

        const pendingReviewRearm = await heartbeat.reconcilePendingReviewRearm();
        if (pendingReviewRearm.reArmed > 0) {
          logger.warn({ ...pendingReviewRearm }, "startup pending-review-rearm sweep re-surfaced undecided review stages");
        }

        const staleWakes = await heartbeat.reconcileStaleRecoveryActionWakes({ intervalMs: config.recoveryActionWakeIntervalMs });
        if (staleWakes.reFired > 0 || staleWakes.rerouted > 0 || staleWakes.maxAttemptsReached > 0) {
          logger.warn({ ...staleWakes }, "startup stale recovery action wake sweep re-fired wakes");
        }

        const exhaustedDrain = await heartbeat.reconcileExhaustedRecoveryDrain();
        if (exhaustedDrain.monitorArmed > 0 || exhaustedDrain.recoveryIssueMinted > 0 || exhaustedDrain.noInvokableOwner > 0) {
          logger.warn({ ...exhaustedDrain }, "startup exhausted recovery drain swept terminal actions into live wake paths");
        }

        const permanentlyUnfinalizable = await heartbeat.reconcileUnfinalizableWorkspaceBarriers();
        if (permanentlyUnfinalizable.reported > 0) {
          logger.warn({ ...permanentlyUnfinalizable }, "startup permanently-unfinalizable-blocker sweep reported issues");
        }

        const staleInReview = await heartbeat.ingestStaleInReviewChildIssues();
        if (staleInReview.archived > 0) {
          logger.warn({ ...staleInReview }, "startup stale in_review child archive sweep archived issues");
        }
      })().catch((err) => {
        logger.error({ err }, "startup heartbeat recovery failed");
        throw err;
      });
      trackHeartbeatSchedulerWork(startupHeartbeatRecovery);
      // Adoption of old runs and the gates that can refuse a start finish
      // before this server takes over (see the comment below).
      await startupTimeline.precondition("native_recovery", () => startupHeartbeatRecovery);
    }

    startupTimeline.mark("native_recovery");

    // The first passes of the periodic recovery queues below (residual
    // recovery, the full queued-run dispatch, watchdogs, native settlement)
    // scale with saved work: minutes on a busy workspace. They need not finish
    // before the server serves requests correctly, so they run as tracked
    // scheduler work without delaying readiness:
    // - Every gate that can refuse a start (the volume-free data gate, native
    //   recovery failing closed) and the adoption of old runs (native recovery,
    //   hot-restart adoption) still complete before ready.
    // - Each queue is the owner of its work and is already retried, woken by
    //   commits, and re-run on its deadline; a first pass that finishes after
    //   ready is the same as any later pass.
    // - Until the queued-run pass finishes, a queued turn still says it waits
    //   for the server to finish recovery (see startup-recovery-state.ts).
    // - Idle sleep stays blocked while the passes run (tracked work), and
    //   shutdown waits for them like any scheduler work.
    const runStartupRecoveryPasses = async () => {
      if (!config.heartbeatSchedulerEnabled) return;
      // Each pass is isolated: one that throws is logged and the passes after
      // it still run. A pass's queue stays registered and retries on its own
      // schedule (retry interval, deadlines, commit wakes).
      const pass = async <T>(name: string, work: () => Promise<T>) => {
        if (heartbeatSchedulerStopped) return;
        try { return await work(); }
        catch (err) { logger.error({ err, startupRecoveryPass: name }, "startup recovery pass failed; its queue retries on its own schedule"); }
      };
      const queuedRunPass = pass("RunDispatch", async () => {
        try {
          const work = heartbeat.registerQueuedRunDispatchWork(deliveryWork,
            () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
          await work.ready;
          startupTimeline.mark("queued_run_pass");
          logger.info({ processUptimeMs: Math.round(process.uptime() * 1000) }, "startup queued-run dispatch pass complete");
          return work;
        } finally {
          setStartupQueuedRunPassPending(false);
        }
      });
      await pass("ResidualRecovery", () => heartbeat.registerResidualRecoveryWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
      { selfDeclaredRunTtlMs: config.selfDeclaredRunTtlMs }).ready);
    // Report-only ownership reconciliation (durable ownership plan, Phase 1).
    // Its first pass runs in the background so it never delays readiness.
      void registerOwnershipReconciliationWork(db as any, deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
      { enabled: async () => !(await heartbeat.resolveSchedulingSuppression()).suppressed }).ready
      .catch(err => logger.warn({ err }, "ownership reconciliation report pass failed"));
      await pass("ActiveRunSilence", () => heartbeat.registerActiveRunSilenceWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await pass("IssueStateRecovery", async () => {
        const work = heartbeat.registerIssueStateRecoveryWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
        idleDeadlineOwners.watchdogs = bindIdleDeadlineOwner(work.watchdogs.reconciliationSnapshot,
          heartbeat.readIdleWatchdogSchedule, () => ({ coverage: { kind: "watchdogs" } }));
        await work.ready;
      });
      await pass("DeferredReceipt", () => heartbeat.registerDeferredReceiptWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
    // A connected conversation's Retry needs the chat callback createApp registered.
      await pass("ProviderLimitResume", () => heartbeat.registerProviderLimitResumeWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
      () => budgetResumeDelivery.prepareChatRetry).ready);
      const retryDispatch = await pass("ScheduledRetryDispatch", async () => {
        const retries = heartbeat.registerScheduledRetryDispatchWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
        idleDeadlineOwners.retries = bindIdleDeadlineOwner(retries.reconciliationSnapshot, readIdleRetrySchedule,
          snapshot => ({ coverage: { kind: "scheduled_retries", runIds: snapshot.runIds, wakeIds: snapshot.wakeIds }, issueWaits: snapshot.issueWaits }));
        await retries.ready;
        return retries;
      });
      const runDispatchWork = await queuedRunPass;
      if (runDispatchWork && retryDispatch && runStartHandover) await pass("RunStartHandover", async () => {
        await runStartHandover.begin()
          .catch(err => logger.warn({ err }, "could not record that this server starts runs; an older server keeps starting them"));
        if (runStartHandover.isHandingOver()) {
          retryDispatch.wake();
          runDispatchWork.wake();
        }
      });
      await pass("ScheduledRetryCancellation", () => heartbeat.registerScheduledRetryCancellationWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);

      await pass("CapturedInstructionCommit", () => heartbeat.registerCapturedInstructionCommitWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("InstructionDirectoryCleanup", () => heartbeat.registerInstructionDirectoryCleanupWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("NativeWorkspaceFinalization", async () => {
        const worker = heartbeat.registerNativeWorkspaceFinalizationWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        unsubscribeNativeWorkspaceFinalization = worker.stop;
        server.on("close", worker.stop);
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("RetainedNativeSessionCleanup", async () => {
        const worker = heartbeat.registerRetainedNativeSessionCleanupWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        unsubscribeRetainedNativeSessionCleanup = worker.stop;
        server.on("close", worker.stop);
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("ExternalConversationSettlement", async () => {
        const worker = heartbeat.registerExternalConversationSettlementWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativeRecoveryNotice", async () => {
        const worker = heartbeat.registerNativeRecoveryNoticeWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativeEnvironmentSettlement", async () => {
        const worker = heartbeat.registerNativeEnvironmentSettlementWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativeRunProjection", async () => {
        const worker = heartbeat.registerNativeRunProjectionWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativeResultCommit", async () => {
        const worker = heartbeat.registerNativeResultCommitWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativeStatusReassessment", () => heartbeat.registerNativeStatusReassessmentWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("NativeReviewResponse", () => heartbeat.registerNativeReviewResponseWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("NativeResponsePresentation", async () => {
        const worker = heartbeat.registerNativeResponsePresentationWork(deliveryWork,
          () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby());
        unsubscribeNativeResponsePresentation = worker.stop;
        server.on("close", worker.stop);
        trackHeartbeatSchedulerWork(worker.ready);
      });
      await pass("NativePendingEffect", () => heartbeat.registerNativePendingEffectWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("UnsafeWorkspaceExport", () => heartbeat.registerUnsafeWorkspaceExportWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("AutomaticCompletionReview", () => heartbeat.registerAutomaticCompletionReviewWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("ObsoletePolicyReview", () => heartbeat.registerObsoletePolicyReviewWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("CancelledWorkspacePreservation", () => heartbeat.registerCancelledWorkspacePreservationWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await pass("StoppedInstructionCollection", () => heartbeat.registerStoppedInstructionCollectionWork(deliveryWork,
      () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
    startupTimeline.mark("recovery_passes");
    };

    const runForkAttentionRetentionSweep = createForkAttentionRetentionSweep(db as any, attentionService(db as any), retentionExecutor);
    const runStartupHousekeeping = async () => {
      const step = (name: string, work: () => Promise<unknown>) =>
        work().catch((err: unknown) => {
          logger.error({ err, startupStep: name }, "startup housekeeping step failed");
        });
      await step("plugin_availability_notifications", async () => registerPluginAvailabilityDelivery(
        db,
        deliveryWork,
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby(),
        {
          pluginWorkerManager,
        },
      )?.ready);
      await step("secret_proposal_expiry", () => registerSecretProposalExpiryWork(deliveryWork, secretProposals,
        () => !isIdleTaskDrainActive() && !heartbeatSchedulerStopped && !isWarmStandby()).ready);
      await step("custom_image_setup_cleanup", () => registerCustomImageCleanupWork(deliveryWork, environmentCustomImages,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
        config.heartbeatSchedulerIntervalMs).ready);
      await step("tool_connection_health", () => registerToolConnectionHealthWork(deliveryWork, tools.scheduledHealth,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("decision_continuation_worker", () => registerDecisionContinuationWork(deliveryWork, decisionExecutor,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("decision_expiry_worker", () => registerDecisionExpiryWork(deliveryWork, decisionExecutor,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("decision_effect_recovery_worker", () => registerDecisionEffectRecoveryWork(deliveryWork, decisionExecutor,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("decision_target_worker", () => registerDecisionTargetWork(deliveryWork, decisionExecutor,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      const loginSchedule = loginCleanupSchedule(db, config.heartbeatSchedulerIntervalMs);
      await step("login_cleanup_workers", () => registerLoginCleanupWork(deliveryWork, [
        { queue: DELIVERY_QUEUES.adapterLoginCleanup, run: () => adapterLoginReaper.sweep().then(logAdapterLoginReaperResult), next: loginSchedule.adapter },
        { queue: DELIVERY_QUEUES.setupTokenCleanup, run: () => setupTokenReaper.sweep().then(logSetupTokenReaperResult), next: loginSchedule.setupToken, retryDelayMs: setupTokenReaper.retryDelayMs },
      ], () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped, config.heartbeatSchedulerIntervalMs).ready);
      // Retry any orphan sandbox teardown left by a failed acquire before a
      // server restart, so a leaked sandbox does not stay allocated.
      await step("environment_lease_cleanup", startEnvironmentCleanup);
      await step("archive_notification_worker", () => registerDecisionArchiveDeliveryWork(deliveryWork, retentionExecutor,
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("approval_queue_seeding", () => registerApprovalQueueSeedingWork(deliveryWork, approvalQueueSeedingService(db as any),
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      // Once per start, not a recurring scan: clear agent setup checklists a day past expiry.
      await step("agent_setup_progress_cleanup", () => agentSetupProgressService(db).sweepExpired());
      await step("approval_retention", () => registerApprovalRetentionWork(deliveryWork, approvalRetentionService(db as any),
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("join_request_retention", () => registerJoinRequestRetentionWork(deliveryWork, joinRequestRetentionService(db as any),
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("status_card_evaluation", () => {
        const work = registerStatusCardEvaluationWork(deliveryWork, statusCardEvaluation,
          () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
        idleDeadlineOwners.statusCards = bindIdleDeadlineOwner(work.reconciliationSnapshot,
          (tx, now, owner) => statusCardEvaluation.readIdleSchedule(tx, now, owner),
          () => ({ coverage: { kind: "status_cards" } }));
        return work.ready;
      });
      await step("attention_retention", () => registerAttentionRetentionWork(deliveryWork, attentionRetentionService(db as any),
        () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).ready);
      await step("fork_attention_retention_sweep", runForkAttentionRetentionSweep);
      await step("decision_prioritization", () => {
        const work = registerDecisionPrioritizationWork(deliveryWork, db as any);
        return Promise.all([work.scoringWorker.ready, work.distillationWorker.ready]);
      });
    };

    const createHeartbeatSchedulerTick = () => () => {
      // Track the outer async callback as well as the work it starts. Shutdown
      // can then wait through an already-running suppression check before it
      // captures the authoritative set of running heartbeat rows.
      trackHeartbeatSchedulerWork((async () => {
        if (isIdleTaskDrainActive() || heartbeatSchedulerStopped) return;

        scheduleMergedOperatorMergeCardSweep();
        schedulePrMergeStateSweep();
        scheduleBranchPrReconcilerSweep();
        scheduleDoneCloseLandingBackstopSweep();
        scheduleAdr072CloseLadderEscalationSweep();
        scheduleCarrierPromotionSweep();
        scheduleSummarySlotRefreshSweep();
        scheduleCarrierOrphanJanitor();
        scheduleCarrierStrandedSurface();
        scheduleToastReadabilitySweep();
        trackHeartbeatSchedulerWork(runForkAttentionRetentionSweep().catch((err: unknown) => {
          logger.error({ err }, "fork attention retention sweep failed");
        }));

        // SUP-13949: deliberately outside the scheduling-suppression gate below.
        // Quiescing dispatch must not also stop reclaiming the processes of
        // runs that already finished — a drain is exactly when the container is
        // most likely to be near its memory limit.
        trackHeartbeatSchedulerWork(heartbeat.sweepAbandonedRunScratch()
          .then((scratchSweep) => {
            if (scratchSweep.reaped > 0 || scratchSweep.survived > 0) {
              logger.warn({ ...scratchSweep }, "periodic sweep reclaimed abandoned run scratch directories");
            }
          })
          .catch((err) => {
            logger.error({ err }, "periodic abandoned run scratch sweep failed");
          }));

        scheduleOpenCodeLogRotationSweep();
        scheduleRunProcessCensusSweep();

        if (isIdleTaskDrainActive() || heartbeatSchedulerStopped) return;
        if (!(await heartbeat.resolveSchedulingSuppression()).suppressed) {
          // Periodically reap orphaned runs (5-min staleness threshold) and make sure
          // persisted queued work is still being driven forward.
          runPeriodicRecovery(() => heartbeat
            .reapOrphanedRuns({ staleThresholdMs: 5 * 60 * 1000, selfDeclaredRunTtlMs: config.selfDeclaredRunTtlMs })
            .then(() => heartbeat.promoteDueScheduledRetries())
            .then(async () => {
              // After resume, so a claimable run starts instead of expiring (see the startup pass).
              await heartbeat.resumeQueuedRuns();
              const expiredQueuedRuns = await heartbeat.expireStaleQueuedRuns();
              if (expiredQueuedRuns.expired > 0 || expiredQueuedRuns.pageCapReached) {
                logger.warn({ ...expiredQueuedRuns }, "periodic queued-run age bound expired never-started runs");
              }
            })
            .then(async () => {
              // The orchestrator, not the bare backstop: fork sweeps ride on it (see the startup call).
              const reconciled = await heartbeat.reconcileIssueGraphLiveness();
              if (reconciled.dependencyWakesHealed > 0) {
                logger.warn({ ...reconciled }, "periodic issue-graph liveness reconciliation changed issue graph state");
              }
            })
            .then(async () => {
              const stillbornAssignedBacklog = await heartbeat.reconcileStillbornAssignedBacklog();
              if (stillbornAssignedBacklog.reported > 0) {
                logger.warn(
                  { ...stillbornAssignedBacklog },
                  "periodic stillborn-assigned-backlog sweep reported issues",
                );
              }
            })
            .then(async () => {
              const cancelledOnlyBlockerDependents = await heartbeat.reconcileCancelledOnlyBlockerDependents();
              if (cancelledOnlyBlockerDependents.reported > 0) {
                logger.warn(
                  { ...cancelledOnlyBlockerDependents },
                  "periodic cancelled-only-blocker-dependent sweep reported issues",
                );
              }
            })
            .then(async () => {
              const undispatchableAssigned = await heartbeat.reconcileUndispatchableAssignedIssues();
              if (undispatchableAssigned.reported > 0) {
                logger.warn(
                  { ...undispatchableAssigned },
                  "periodic undispatchable-assigned sweep reported issues",
                );
              }
            })
            .then(async () => {
              const staleIssueMonitors = await heartbeat.detectStaleIssueMonitors();
              if (staleIssueMonitors.reported > 0) {
                logger.warn({ ...staleIssueMonitors }, "periodic fired-never-rearmed monitor detector reported issues");
              }
            })
            .then(async () => {
              const hardStopped = await heartbeat.scanTerminableSilentActiveRuns();
              if (hardStopped.terminated > 0) {
                logger.warn(
                  { ...hardStopped },
                  "periodic active-run output watchdog terminated runs with no child output",
                );
              }
            })
            .then(async () => {
              const blockedWithoutBlockers = await heartbeat.reconcileBlockedWithoutBlockers();
              if (blockedWithoutBlockers.escalated > 0) {
                logger.warn({ ...blockedWithoutBlockers }, "periodic blocked-without-blockers sweep escalated issues");
              }
              const pendingReviewRearm = await heartbeat.reconcilePendingReviewRearm();
              if (pendingReviewRearm.reArmed > 0) {
                logger.warn({ ...pendingReviewRearm }, "periodic pending-review-rearm sweep re-surfaced undecided review stages");
              }
              const staleWakes = await heartbeat.reconcileStaleRecoveryActionWakes({ intervalMs: config.recoveryActionWakeIntervalMs });
              if (staleWakes.reFired > 0 || staleWakes.rerouted > 0 || staleWakes.maxAttemptsReached > 0) {
                logger.warn({ ...staleWakes }, "periodic stale recovery action wake sweep re-fired wakes");
              }
              const exhaustedDrain = await heartbeat.reconcileExhaustedRecoveryDrain();
              if (exhaustedDrain.monitorArmed > 0 || exhaustedDrain.recoveryIssueMinted > 0 || exhaustedDrain.noInvokableOwner > 0) {
                logger.warn({ ...exhaustedDrain }, "periodic exhausted recovery drain swept terminal actions into live wake paths");
              }
            })
            .then(async () => {
              const completedRunStrand = await heartbeat.reconcileCompletedRunStrandIssues();
              if (completedRunStrand.escalated.length > 0) {
                logger.warn(
                  { ...completedRunStrand },
                  "periodic completed-run strand sweep escalated issues",
                );
              }
            })
            .then(async () => {
              const permanentlyUnfinalizable = await heartbeat.reconcileUnfinalizableWorkspaceBarriers();
              if (permanentlyUnfinalizable.reported > 0) {
                logger.warn({ ...permanentlyUnfinalizable }, "periodic permanently-unfinalizable-blocker sweep reported issues");
              }
            })
            .then(async () => {
              const staleInReview = await heartbeat.ingestStaleInReviewChildIssues();
              if (staleInReview.archived > 0) {
                logger.warn({ ...staleInReview }, "periodic stale in_review child archive sweep archived issues");
              }
            })
            .catch((err) => {
              logger.error({ err }, "periodic heartbeat recovery failed");
            }));
        }
      })().catch((err) => {
        logger.error({ err }, "heartbeat scheduler tick failed");
      }));
    };
    const startHeartbeatScheduler = () => {
      if (isCloudManagedInstance()) {
        const status = registerRoutineExecutionStatusWork(deliveryWork, routineExecutionStatusService(db as any),
          () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped);
        trackHeartbeatSchedulerWork(status.ready);
      }
      const coordIssues = issueService(db as any);
      const coordDeadlines = coordinationDeadlinesService(db as any, {
        heartbeat,
        checkIssueReady: async (issueId) =>
          (await coordIssues.getDependencyReadiness(issueId)).isDependencyReady,
        dispatchRoutineBatch: async ({ routineId, payload, idempotencyKey }) => {
          const run = await routines.runRoutine(routineId, {
            source: "api",
            payload,
            idempotencyKey,
          });
          if (run.status === "failed") {
            throw new RoutineBatchRunFailedError(
              run.failureReason ?? "Routine event-trigger batch run failed",
            );
          }
        },
      });
      const scheduled = registerScheduledWork(deliveryWork, {
        retryMs: config.heartbeatSchedulerIntervalMs,
        tickAgentTimers: async signal => {
          const result = await heartbeat.tickAgentTimers(new Date(),
            () => !signal.aborted && readTaskDrain(new Date()) === null && !isWarmStandby() && !heartbeatSchedulerStopped);
          if (result.enqueued > 0) logger.info({ ...result }, "heartbeat timer tick enqueued runs");
        },
        canRun: () => !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped,
        nextAgentTimerAt: () => heartbeat.nextAgentTimerAt(),
        nextIssueMonitorAt: () => heartbeat.nextIssueMonitorAt(),
        tickIssueMonitors: signal => heartbeat.tickIssueMonitors(new Date(),
          () => !signal.aborted && !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped),
        nextRoutineRunAt: () => routines.nextScheduledTriggerAt(),
        tickRoutines: signal => routines.tickScheduledTriggers(new Date(),
          () => !signal.aborted && !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).then(result => {
          if (result.triggered > 0) logger.info({ ...result }, "routine scheduler tick enqueued runs");
        }),
        nextCoordinationDeadlineAt: () => coordDeadlines.nextDeadlineAt(),
        tickCoordinationDeadlines: signal => coordDeadlines.tickDeadlines(new Date(),
          () => !signal.aborted && !isIdleTaskDrainActive() && !isWarmStandby() && !heartbeatSchedulerStopped).then(result => {
          if (result.evaluatedRequirements > 0 || result.flushedTriggers > 0) {
            logger.info({ ...result }, "coordination deadlines tick completed");
          }
        }),
      });
      idleDeadlineOwners.quota = bindIdleDeadlineOwner(scheduled.monitors.reconciliationSnapshot, readIdleQuotaSchedule,
        snapshot => ({ issueWaits: snapshot.issueWaits }));
      if (scheduled.coordination) {
        idleDeadlineOwners.coordination = bindIdleDeadlineOwner(
          scheduled.coordination.reconciliationSnapshot,
          readIdleCoordinationSchedule,
          () => ({ coverage: { kind: "coordination_deadlines" } }),
        );
      }
      trackHeartbeatSchedulerWork(Promise.all([
        scheduled.timers.ready,
        scheduled.monitors.ready,
        scheduled.routines.ready,
        ...(scheduled.coordination ? [scheduled.coordination.ready] : []),
      ]));
      // Fork sweeps with no durable-work owner stay on the interval tick.
      startHeartbeatSchedulerInterval(createHeartbeatSchedulerTick());
    };
    // Wait for recovery passes before housekeeping and the scheduler.
    // A pass that fails is logged and the passes after it, the
    // housekeeping and the scheduler still run, as after a failed housekeeping
    // step. A queue whose first pass failed stays registered and retries.
    setStartupQueuedRunPassPending(true);
    trackHeartbeatSchedulerWork(runStartupRecoveryPasses()
      .catch((err: unknown) => { logger.error({ err }, "startup recovery passes failed; their queues retry on their own schedule"); })
      .finally(() => setStartupQueuedRunPassPending(false))
      .then(() => {
        startupTimeline.log("startup recovery passes complete");
        return runStartupHousekeeping();
      })
      .then(() => {
        // SUP-24563: the router's run cap is a lower-only input to the global
        // live-run cap. Admission reads the cached sample and never awaits a poll;
        // a rise (higher value, or the sample went stale) drives the queue at once.
        if (config.liveRunCapRouterUrl) {
          liveRunCapRouterPoller = startLiveRunCapRouterPoller({
            url: config.liveRunCapRouterUrl,
            onRaise: () => {
              if (heartbeatSchedulerStopped || isWarmStandby()) return;
              trackHeartbeatSchedulerWork(heartbeat.redriveQueueForLiveRunCap());
            },
          });
        }
        if (!heartbeatSchedulerStopped) startHeartbeatScheduler();
      }));
  } else {
    // The heartbeat scheduler is disabled, but the orphan-sandbox cleanup sweep
    // is still required. A failed acquire can leak a paid provider sandbox, so
    // this path registers the same startup recovery and pending-work deadlines
    // as the enabled path.
    startHeartbeatSchedulerInterval(() => {
      scheduleOpenCodeLogRotationSweep();
      scheduleRunProcessCensusSweep();
    });
    trackHeartbeatSchedulerWork(startupTimeline.background("environment_lease_cleanup", startEnvironmentCleanup));
  }
  
  let idleWakeBackup: Promise<void> | null = null;
  if (config.databaseBackupEnabled) {
    const backupIntervalMs = config.databaseBackupIntervalMinutes * 60 * 1000;

    logger.info(
      {
        intervalMinutes: config.databaseBackupIntervalMinutes,
        retentionSource: "instance-settings-db",
        backupDir: config.databaseBackupDir,
      },
      "Automatic database backups enabled",
    );
    // The final pre-sleep dump remains on the volume throughout sleep. Take
    // a fresh backup on restart before idle eligibility is enabled, including
    // after rollback of the opt-in flag. Failure retains the marker for retry.
    // A dump grows with the database, so it holds idle eligibility, not
    // readiness.
    if (!isWarmStandby() && existsSync(idleBackupWakeMarker(config.databaseBackupDir))) {
      idleWakeBackup = startupTimeline.background("idle_wake_backup", () => runServerDatabaseBackup("scheduled").catch(() => {}));
      trackHeartbeatSchedulerWork(idleWakeBackup);
    }
    trackHeartbeatSchedulerWork(startupTimeline.background("database_backups", () => registerDatabaseBackupWork(deliveryWork, {
      intervalMs: backupIntervalMs,
      run: () => runServerDatabaseBackup("scheduled"),
    }).ready));
  }

  // SUP-10914. Nothing inside opencode ever deletes a row or truncates its WAL,
  // so without this the per-agent databases grow until a host operator notices.
  // The sweep is a no-op on deployments that do not run opencode_local.
  if (config.opencodeJanitorEnabled) {
    trackHeartbeatSchedulerWork(startupTimeline.background("opencode_db_janitor", async () => {
      const { startOpenCodeDatabaseJanitor } = await import("./services/opencode-db-janitor.js");
      logger.info(
        {
          intervalMinutes: config.opencodeJanitorIntervalMinutes,
          retentionDays: config.opencodeJanitorRetentionDays,
          vacuum: config.opencodeJanitorVacuum,
        },
        "OpenCode database janitor enabled",
      );
      startOpenCodeDatabaseJanitor({
        intervalMs: config.opencodeJanitorIntervalMinutes * 60 * 1000,
        retentionDays: config.opencodeJanitorRetentionDays,
        vacuum: config.opencodeJanitorVacuum,
      });
    }));
  }

  // SUP-13535. The paperclip/approved status is written once, on the head that
  // existed at approval time. When that head later moves (conflict resolution,
  // update-branch) the status is stranded and the merge queue loses it. This
  // reconciler re-publishes on the live head, gated by content identity
  // (Guard A) and stage integrity (Guard B); idempotent re-runs perform zero
  // writes.
  {
    // SUP-20772: take-backs of auto-merge arms recorded before this process started are tried now, not at the first tick
    // (the in-process retry timers died with the last process), whether or not the reconciler is enabled.
    trackHeartbeatSchedulerWork(startupTimeline.background("auto_merge_disarms", async () => {
      const { resumePendingAutoMergeDisarms } = await import("./services/auto-merge-disarm.js");
      await resumePendingAutoMergeDisarms(db);
    }));
  }
  if (config.approvalStatusReconcilerEnabled) {
    trackHeartbeatSchedulerWork(startupTimeline.background("approval_status_reconciler", async () => {
      const { startApprovalStatusReconciler } = await import("./services/approval-status-reconciler.js");
      logger.info(
        {
          intervalMinutes: config.approvalStatusReconcilerIntervalMinutes,
        },
        "Approval status reconciler enabled",
      );
      startApprovalStatusReconciler(db, {
        intervalMs: config.approvalStatusReconcilerIntervalMinutes * 60 * 1000,
      });
    }));
  } else {
    logger.info(
      {},
      "Approval status reconciler disabled (PAPERCLIP_APPROVAL_STATUS_RECONCILER_ENABLED)",
    );
  }

  // SUP-13018: detect + attribute unexpected files in the secrets directory.
  // The boot scan is immediate (runs once migrations are applied and the DB is
  // ready); the interval keeps a mid-lifetime drop bounded to the stated window.
  {
    trackHeartbeatSchedulerWork(startupTimeline.background("secrets_directory_watch", async () => {
      const { runSecretsDirectoryWatch, startSecretsDirectoryWatch } = await import("./secrets/secrets-dir-watch.js");
      void runSecretsDirectoryWatch(db).catch((err) => {
        logger.error({ err }, "secrets directory watch failed at boot");
      });
      startSecretsDirectoryWatch(db, {
        intervalMs: config.secretsDirWatchIntervalMs,
        initialDelayMs: config.secretsDirWatchIntervalMs,
      });
    }));
  }

  // Wait for external adapters to finish loading before accepting requests.
  // Without this, adapter type validation (assertKnownAdapterType) would
  // reject valid external adapter types during the startup loading window.
  await startupTimeline.precondition("external_adapters", async () => {
    const { waitForExternalAdapters } = await import("./adapters/registry.js");
    await waitForExternalAdapters();
  });

  // Reconcile the agent-creation picker to the declaratively-configured adapter
  // set (PAPERCLIP_ADAPTERS). Must run after external adapters are loaded so the
  // known-adapter list is complete. Fail loud on misconfig (a declared adapter
  // with no implementation), consistent with the execution-policy bootstrap:
  // log the structured error, then rethrow to fail startup.
  try {
    reconcileAdapterAvailability(parseAdapterRegistryEnv());
  } catch (err) {
    logger.error({ err }, "failed to reconcile adapter availability from PAPERCLIP_ADAPTERS");
    throw err;
  }

  if (deploymentListenUrl !== null) {
    const qualification = await startupTimeline.precondition("cloud_configuration", () => qualifyCloudConfigurationForCurrentImage(db as any, {
      bundledManifestsReady: app.locals.bundledPluginManifestsReady,
    }));
    if (qualification && !qualification.configurationPackagesEligible) {
      throw new Error(`Volume-free server packages are not eligible: ${qualification.blockers.map(blocker => blocker.code).join(", ")}`);
    }
  }
  const markIdleStartup = () => markIdleStartupComplete({ scheduledBackups: config.databaseBackupEnabled });
  if (idleWakeBackup) void idleWakeBackup.then(markIdleStartup);
  else markIdleStartup();
  setStartupRecoveryPhase("ready");
  startupTimeline.mark("ready");
  startupTimeline.log("startup timeline at readiness");
  deploymentHints?.markReady();
  logger.info(`Server startup recovery complete on ${config.host}:${listenPort}`);
  void systemdNotify(["--ready", `--status=Listening on ${config.host}:${listenPort}`]).then((notified) => {
    if (notified) logger.info("Notified systemd that Paperclip is ready");
  });
  if (process.env.PAPERCLIP_OPEN_ON_LISTEN === "true") {
    const openHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
    const boardUrl = `http://${openHost.includes(":") ? `[${openHost}]` : openHost}:${listenPort}`;
    const operator = config.deploymentMode === "local_trusted" ? localOperatorCredential() : null;
    let url = boardUrl;
    try {
      if (operator?.required) url = operator.signInUrl(boardUrl);
    } catch (err) {
      logger.warn({ err }, "Could not make a board sign-in link; run `paperclipai open` to sign in");
    }
    void import("open")
      .then((mod) => mod.default(url))
      .then(() => {
        logger.info(`Opened browser at ${boardUrl}`);
      })
      .catch((err) => {
        logger.warn({ err, url: boardUrl }, "Failed to open browser on startup");
      });
  }
  printStartupBanner({
    bind: config.bind,
    host: config.host,
    deploymentMode: config.deploymentMode,
        deploymentExposure: config.deploymentExposure,
        authReady,
        requestedPort: requestedListenPort,
        listenPort,
        uiMode,
        db: startupDbInfo,
        migrationSummary,
        heartbeatSchedulerEnabled: config.heartbeatSchedulerEnabled,
        heartbeatSchedulerIntervalMs: config.heartbeatSchedulerIntervalMs,
        databaseBackupEnabled: config.databaseBackupEnabled,
        databaseBackupIntervalMinutes: config.databaseBackupIntervalMinutes,
        databaseBackupRetentionDays: config.databaseBackupRetentionDays,
        databaseBackupDir: config.databaseBackupDir,
  });
  if (config.deploymentMode === "local_trusted" && localOperatorCredential().required
    && process.env.PAPERCLIP_OPEN_ON_LISTEN !== "true") {
    console.log("  Open the board from this computer with `paperclipai open`.");
  }
  const boardClaimUrl = getBoardClaimWarningUrl(config.host, listenPort);
  if (boardClaimUrl) {
    const red = "\x1b[41m\x1b[30m";
    const yellow = "\x1b[33m";
    const reset = "\x1b[0m";
    console.log(
      [
        `${red}  BOARD CLAIM REQUIRED  ${reset}`,
        `${yellow}This instance was previously local_trusted and still has local-board as the only admin.${reset}`,
        `${yellow}Sign in with a real user and open this one-time URL to claim ownership:${reset}`,
        `${yellow}${boardClaimUrl}${reset}`,
        `${yellow}If you are connecting over Tailscale, replace the host in this URL with your Tailscale IP/MagicDNS name.${reset}`,
      ].join("\n"),
    );
  }
  
  const abortStuckMultipartUploads = async (signal: "SIGINT" | "SIGTERM", graceMs = 0) => {
    const abortedUploads = await abortInFlightMultipartUploads(new Error("server_shutdown"), { graceMs });
    if (abortedUploads) logger.info({ signal, abortedUploads }, "aborted in-flight multipart uploads before exit");
  };

  const performShutdown = async (
    signal: "SIGINT" | "SIGTERM",
    exitProcess: boolean,
  ) => {
    const shutdownStartedAt = Date.now();
    logger.info({ signal }, "shutdown signal received; starting ordered shutdown");
    eventLoopStallMonitor.stop();
    const nativeHandOffStartedAt = Date.now();
    const nativeHandOff = runStartHandover && handOffNativeRunsForShutdown
      ? handOffNativeRunsForShutdown(signal).then(runIds => {
        logger.info({ signal, runs: runIds.length, durationMs: Date.now() - nativeHandOffStartedAt },
          "handed live native runs to the next server at shutdown start");
      }, err => { logger.warn({ err, signal }, "early native run hand-off failed; the graceful drain hands them off"); })
      : null;
    setStartupRecoveryPhase("draining");
    for (const client of liveEventsWebSocketServer.clients) client.close(1012, "Server restarting");
    liveEventsWebSocketServer.close();
    // Finish admitted HTTP requests while their services, workers and database
    // are still available. Railway must switch routing before signaling A.
    // An older server still serving (rollback, failed deploy) starts runs again at once:
    // the release starts when run admission closes, and shutdown waits for it below.
    let runStartRelease: Promise<void> | undefined;
    await closeHttpListenerForShutdown({ server, signal, timeoutMs: 30_000, log: logger, closeRunAdmission: () => {
      closeProcessRunAdmission();
      runStartRelease = runStartHandover?.release();
    },
      drainRequests: abort => drainHttpRequestWork(app, abort) });
    const preDrain = createPreDrainShutdownBudget({ signal, log: logger });
    await preDrain.run("run_start_handover_release", async () => {
      await runStartRelease;
      // A failed clear is retried once more before the workers stop.
      await runStartHandover?.release();
    });
    await preDrain.run("systemd_notify", () =>
      systemdNotify(["--stopping", `--status=Stopping after ${signal}`]));
    heartbeatSchedulerStopped = true;
    liveRunCapRouterPoller?.stop();
    // SUP-14227: surface the latch in the liveness snapshot so a reader can
    // tell "scheduler stopped (all sweeps frozen)" from "ran, found nothing".
    sweepLivenessTracker.setSchedulerStopped(true);
    skillVersionRetentionWorker?.unsubscribe();
    await preDrain.run("task_drain_expiry_stop", () => taskDrainExpiryWork.stop());
    nativeRunnerEvidenceRetentionWorker?.unsubscribe();
    await preDrain.run("skill_source_sync_stop", () => skillSourceSync.stop());
    unsubscribeChatCompletions();
    unsubscribeNativeResponsePresentation?.();
    unsubscribeNativeWorkspaceFinalization?.();
    unsubscribeRetainedNativeSessionCleanup?.();
    // B can accept Stop/answers while A still owns an execution. Preserve the
    // owner command workers and their transport until the handoff below ends.
    const deliveryWorkStop = await preDrain.run("delivery_work_stop", () => deliveryWork.stop(deploymentHints ? new Set([
      DELIVERY_QUEUES.nativeCancellation, DELIVERY_QUEUES.nativeRuntimeResponses, DELIVERY_QUEUES.question,
      DELIVERY_QUEUES.deploymentNotifications, DELIVERY_QUEUES.liveInvalidations,
    ]) : undefined));
    await afterStalledShutdownStep(deliveryWorkStop, () => abortStuckMultipartUploads(signal));
    await preDrain.run("run_evidence_migration_stop", async () => {
      await runEvidenceMigrationWork?.stop();
    });
    await preDrain.run("provider_trace_retention_stop", () => providerTraceRetentionWork.stop());
    await preDrain.run("tool_connection_content_deletion_stop", () => toolConnectionContentDeletionWork.stop());
    await preDrain.run("google_pending_revocation_stop", () => googlePendingRevocationWork.stop());
    await preDrain.run("google_technical_information_stop", () => googleTechnicalInformationWork.stop());
    await preDrain.run("skill_version_retention_dispose", async () => {
    });
    const workspaceRecoveryStop = workspaceRecoveryWork.stop();
    await afterStalledShutdownStep(await preDrain.run("workspace_recovery_stop", () => workspaceRecoveryStop),
      () => abortStuckMultipartUploads(signal));
    unregisterTerminalWorkspaceProbe?.();
    unsubscribeNativeWorkspaceSyncRetention?.();

    // SUP-10309. Run children are detached, so they never receive the
    // container's signals -- only this handler can reach them, and only
    // before Docker's stop timeout SIGKILLs us. Every stage below runs
    // against one shared budget, and a backstop timer guarantees the exit
    // even if a stage wedges somewhere this handler cannot bound.
    const shutdownDeadline = createShutdownDeadline(resolveShutdownDeadlineMs());
    let killSweepArmed = false;
    let killSweepDone = false;
    const killSurvivingRunChildren = (reason: string) => {
      if (!killSweepArmed || killSweepDone) return;
      killSweepDone = true;
      const entries = [...runningProcesses.entries()];
      if (entries.length === 0) return;
      const swept = sweepDetachedRunProcesses({ entries });
      runningProcesses.clear();
      logger.warn(
        {
          signal,
          reason,
          killed: swept.signalled.length,
          alreadyGone: swept.failed.length,
          untargetable: swept.skipped.length,
          runIds: swept.signalled,
        },
        "SIGKILLed detached run process groups that outlived the graceful drain",
      );
    };
    // The forced exit is a backstop for the signal-driven path only. The
    // programmatic `StartedServer.shutdown()` (exitProcess=false) must return
    // to its caller, never exit the host process out from under it.
    const forcedExitTimer = exitProcess
      ? setTimeout(() => {
          killSurvivingRunChildren("shutdown_deadline_exceeded");
          logger.error(
            { signal, deadlineMs: shutdownDeadline.totalMs },
            "shutdown deadline exceeded; forcing exit",
          );
          process.exit(0);
        }, shutdownDeadline.totalMs)
      : null;

    if (nativeHandOff) await preDrain.run("native_run_hand_off", () => nativeHandOff);
    const prepareHotRestart = prepareHotRestartShutdown;
    const heartbeatShutdown = await coordinateHeartbeatSchedulerShutdown({
      signal,
      prepareHotRestartShutdown: prepareHotRestart
        ? async (preparationSignal) => {
          const preparation = await preDrain.run("hot_restart_prepare", abort =>
            prepareHotRestart(preparationSignal, undefined, abort));
          if (preparation.outcome === "completed") return preparation.value;
          if (preparation.outcome === "failed") throw preparation.error;
          throw new Error("hot-restart shutdown preparation timed out");
        }
        : null,
      waitForHeartbeatSchedulerIdle: async () => {
        await preDrain.run("scheduler_idle", waitForHeartbeatSchedulerIdle);
      },
      deadline: shutdownDeadline,
    });
    const skipHeartbeatDrain = heartbeatShutdown.hotRestart?.skipDrain === true;
    // A hot restart deliberately leaves run children alive for the incoming
    // server to adopt. Arming the sweep on that path would kill exactly what
    // the restart is trying to preserve.
    killSweepArmed = !skipHeartbeatDrain;
    if (heartbeatShutdown.schedulerIdleTimedOut) {
      logger.warn(
        { signal, deadlineMs: shutdownDeadline.totalMs },
        "heartbeat scheduler did not go idle within the shutdown deadline; continuing without it",
      );
    }
    const selectiveDrainRunIds = heartbeatShutdown.hotRestart?.drainRunIds ?? null;
    if (skipHeartbeatDrain) {
      logger.info(
        { signal, hotRestart: heartbeatShutdown.hotRestart },
        "hot-restart shutdown prepared after scheduler quiescence; skipping graceful run drain",
      );
    } else if (heartbeatShutdown.preparationError) {
      logger.error(
        { err: heartbeatShutdown.preparationError, signal },
        "hot-restart shutdown preparation failed; falling back to graceful heartbeat run drain",
      );
    }

    if (!skipHeartbeatDrain && drainHeartbeatRunsForShutdown) {
      const drainStartedAt = Date.now();
      logger.info(
        { signal, sinceSignalMs: drainStartedAt - shutdownStartedAt },
        "starting graceful heartbeat run drain",
      );
      try {
        // The drain waits `graceSec` per run, sequentially, so on a busy
        // server it alone can outlast the container's stop timeout. Give it
        // whatever is left of the budget and no more; the kill sweep below
        // is what guarantees nothing detached survives either way.
        const drain = await withShutdownDeadline(
          drainHeartbeatRunsForShutdown(signal, selectiveDrainRunIds),
          shutdownDeadline,
        );
        if (drain.completed) {
          logger.info({ signal, drain: drain.value }, "graceful heartbeat run drain complete");
        } else {
          logger.warn(
            { signal, deadlineMs: shutdownDeadline.totalMs },
            "graceful heartbeat run drain exceeded the shutdown deadline; killing survivors",
          );
        }
      } catch (err) {
        logger.error({ err, signal }, "graceful heartbeat run drain failed");
      }
    }

    killSurvivingRunChildren("post_drain_sweep");
    await abortStuckMultipartUploads(signal, 5_000);

    if (!skipHeartbeatDrain) {
      // The execution finalizer drain runs after the kill sweep: an execution
      // whose child was just killed can now settle instead of holding the drain
      // open until its own timeout. It is also held to whatever is left of the
      // shared SUP-10309 budget, so it cannot starve the teardown below.
      try {
        const finalizers = await withShutdownDeadline(
          drainRunExecutionFinalizersForShutdown({
            signal,
            drain: drainHeartbeatExecutionFinalizers,
            timeoutMs: 30_000,
            log: logger,
          }),
          shutdownDeadline,
        );
        if (!finalizers.completed) {
          logger.warn(
            { signal, deadlineMs: shutdownDeadline.totalMs },
            "heartbeat execution finalizer drain exceeded the shutdown deadline; continuing",
          );
        }
      } catch (err) {
        logger.error({ err, signal }, "heartbeat execution finalizer drain failed");
      }
    }

    await workspaceRecoveryStop;

    const releaseSettledNativeProcesses = releaseSettledNativeProcessesForShutdown;
    if (releaseSettledNativeProcesses) {
      await runBoundedShutdownStep({
        step: "settled_native_process_release",
        signal,
        timeoutMs: 3_000,
        run: async () => {
          const release = await releaseSettledNativeProcesses();
          logger.info({ signal, ...release }, "released the process identity of settled native runs this server ran");
          return release;
        },
        log: logger,
      });
    }

    if (getTelemetryClient()) {
      await runBoundedShutdownStep({
        step: "telemetry_flush",
        signal,
        timeoutMs: 5_000,
        // Flushes queued events, then closes the Cloud PostHog client if any.
        run: () => shutdownTelemetry(),
        log: logger,
      });
    }
    setServerTelemetryPluginSink(null);

    // One deadline covers every stop from here through the application
    // teardown, and each step is logged by name. A stalled stop must not keep
    // a finished server alive until the platform's SIGKILL.
    const postDrain = createPostDrainShutdownBudget({ signal, log: logger });
    await postDrain.run("cancellation_delivery_stop", async () => { await cancellationDelivery?.stop(); });
    await postDrain.run("runtime_response_delivery_stop", async () => { await runtimeResponseDelivery?.stop(); });
    await postDrain.run("deployment_hints_stop", async () => { await deploymentHints?.stop(); });
    await postDrain.run("delivery_work_final_stop", () => deliveryWork.stop());
    await postDrain.run("managed_environment_recovery_stop", () => managedEnvironmentRecovery.stop());

    // Whatever the drain did not finalize (timed-out runs, the hot-restart
    // skip path) still has a local-only tail when the in-flight run-log
    // mirror is enabled; upload those tails now so an orderly restart
    // never loses run output. No-op when the mirror is off.
    await postDrain.run("run_log_mirror_flush", () => flushInFlightRunLogMirrors());

    const appShutdown = (app as { locals?: { paperclipShutdown?: () => Promise<void> } }).locals
      ?.paperclipShutdown;
    const stopEmbeddedPostgres = embeddedPostgres && embeddedPostgresStartedByThisProcess
      ? () => embeddedPostgresSupervisor?.shutdown() ?? embeddedPostgres!.stop()
      : null;

    // Await the ordered application teardown before the process exits. A live
    // setup-token login session must stop and release its sandbox lease before
    // the database and the provider stop, so an orderly shutdown never leaves a
    // sandbox lease or confidential login state alive past the process exit.
    // HTTP admission and request work were drained above before stopping workers.
    // Keep the finalizer's defensive listener close for partial teardown paths.
    await finalizeServerShutdown({
      signal,
      shutdownAppServices: async () => {
        try { await appShutdown?.(); } finally {
          await shutdownSkillPackageCacheTrims(db).catch(() => {});
          await shutdownGitHubCatalogRevalidations(db).catch(() => {});
          await runStartHandover?.stop().catch(() => {});
          registerRunStartHandover(null);
          try { await tailscaleNetworks.close(); } finally { await stopControllerInstanceLease(); }
        }
      },
      closeHttpListener: () =>
        closeHttpListenerForShutdown({ server, signal, log: logger }),
      drainPendingRunFailureReports: waitForPendingRunFailureReports,
      // Mark the pool as ending before `sql.end()` rejects the first query,
      // so the error handler recognizes a request that outlived the drain.
      closeDatabase: () => {
        (app.locals as { paperclipDatabaseClosing?: boolean }).paperclipDatabaseClosing = true;
        return closeDatabaseClients();
      },
      stopEmbeddedPostgres,
      shutdownInstrumentation,
      shutdownSentry,
      log: logger,
      postDrain,
    });

    if (!exitProcess && server.listening) {
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      });
    }

    if (forcedExitTimer) clearTimeout(forcedExitTimer);
    if (exitProcess) process.exit(0);
  };

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal: "SIGINT" | "SIGTERM", exitProcess: boolean) =>
    shutdownPromise ??= performShutdown(signal, exitProcess);

  process.once("SIGINT", () => {
    void shutdown("SIGINT", true);
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM", true);
  });

  return {
    server,
    host: config.host,
    listenPort,
    apiUrl: configuredApiUrl,
    databaseUrl: activeDatabaseConnectionString,
    shutdown: (signal = "SIGTERM") => shutdown(signal, false),
  };
  } catch (error) {
    if (startupListenerBound) {
      logger.error(
        { err: error },
        "startup failed after the HTTP listener bound; closing listener before database teardown",
      );
      await new Promise<void>((resolveClose) => {
        try {
          server.close((closeError?: Error) => {
            if (
              closeError &&
              (closeError as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
            ) {
              logger.error({ err: closeError }, "failed to close HTTP listener after startup failure");
            }
            resolveClose();
          });
        } catch (closeError) {
          logger.error({ err: closeError }, "failed to close HTTP listener after startup failure");
          resolveClose();
        }
      });
    }
    throw error;
  }
}

function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(resolve(entry)).href === metaUrl;
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  void startServer().catch(async (err) => {
    logger.error({ err }, "Paperclip server failed to start");
    // Supervised-transient refusals in managed-cloud deployments are an
    // expected provisioning phase (see startup-refusals.ts) — they log
    // and exit nonzero but do not page Sentry.
    if (shouldReportStartupFailure(err)) {
      captureException(err);
    }
    await shutdownSentry();
    process.exit(1);
  });
}
