import { markCloudBootstrapReady, measureCloudBootstrapPhase, observeCloudBootstrapHealth } from "../services/cloud-bootstrap-diagnostics.js";
import { supportsHostedGoogleAiLogin, supportsLocalAiLogin } from "../services/local-ai-login-policy.js";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { localOperatorCredential } from "../middleware/local-operator-credential.js";
import { Router } from "express";
import { onboardingModels } from "../services/onboarding-models.js";
import type { Db } from "@paperclipai/db";
import { and, count, desc, eq, gt, gte, inArray, isNull, sql } from "drizzle-orm";
import { healthDb, heartbeatRuns, instanceUserRoles, invites, secretsDirectoryObservations } from "@paperclipai/db";
import { preparedStatement } from "../services/prepared-statements.js";
import type { DeploymentExposure, DeploymentMode } from "@paperclipai/shared";
import {
  readPersistedDevServerStatus,
  removeDevServerRestartRequest,
  toDevServerHealthStatus,
  writeDevServerRestartRequest,
} from "../dev-server-status.js";
import { logger } from "../middleware/logger.js";
import { getServerInfoSnapshot, type ServerInfoSnapshot } from "../server-info.js";
import {
  getCloudStackContext,
  isCloudManagedInstance,
  type CloudInstanceEnv,
} from "../services/cloud-instance.js";
import {
  isSweepLivenessArmed,
  sweepLivenessTracker,
} from "../services/sweep-liveness.js";
import { getCloudRuntimeIdentity } from "../services/cloud-runtime-identity.js";
import { getHiddenSettings } from "../services/settings-visibility.js";
import { getAvailableHarnesses } from "../services/harness-availability.js";
import { getNativeConnectorYieldOverrides } from "../services/connection-native-yield.js";
import {
  inspectDatabaseBackupHealth,
  type DatabaseBackupHealthStatus,
  type DatabaseBackupHealthWarning,
  type InspectDatabaseBackupHealthOptions,
} from "../services/database-backup-health.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { isManagedWorkspaceInstance, resolveWorkspaceReadiness } from "../services/workspace-readiness.js";
import {
  resolveWorkspaceReadinessLocalToken,
  WORKSPACE_READINESS_TOKEN_HEADER,
  WORKSPACE_READINESS_USER_EMAIL_HEADER,
  WORKSPACE_READINESS_USER_ID_HEADER,
} from "../auth/workspace-login-handoff.js";
import { serverVersion } from "../version.js";
import { getStartupRecoveryState } from "../startup-recovery-state.js";
import { nativeRestartRecoverySummary } from "../services/native-runtime/native-restart-recovery.js";
import {
  removeHotRestartIntent,
  writeHotRestartIntent,
} from "../services/hot-restart.js";
import { currentControllerBootId } from "../services/controller-process-identity.js";
import {
  resolvePaperclipProcessRole,
  type PaperclipProcessRole,
} from "../services/plugin-worker-topology.js";

function supportsPreparedStatements(db: Pick<Db, "select">): boolean {
  return typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

const activeHeartbeatRunCountStatement = preparedStatement((db: Db) =>
  db
    .select({ count: count() })
    .from(heartbeatRuns)
    .where(sql`${heartbeatRuns.status} in ('queued', 'running')`)
    .prepare("health_active_heartbeat_run_count"),
);

function resolveHealthProcessRole(env: CloudInstanceEnv): PaperclipProcessRole {
  try {
    return resolvePaperclipProcessRole(env);
  } catch {
    return "all";
  }
}

function shouldExposeFullHealthDetails(
  actorType: "none" | "board" | "agent" | null | undefined,
  deploymentMode: DeploymentMode,
) {
  if (deploymentMode !== "authenticated") return true;
  return actorType === "board" || actorType === "agent";
}

function matchesSharedToken(expectedToken: string | undefined | null, providedToken: string | undefined) {
  const expectedValue = expectedToken?.trim();
  const token = providedToken?.trim();
  if (!expectedValue || !token) return false;

  const expected = Buffer.from(expectedValue);
  const provided = Buffer.from(token);
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

function hasDevServerStatusToken(providedToken: string | undefined) {
  return matchesSharedToken(process.env.PAPERCLIP_DEV_SERVER_STATUS_TOKEN, providedToken);
}

/**
 * Whether the caller may read this instance's workspace readiness.
 *
 * A managed workspace runs in `authenticated` mode, so its own control plane has
 * no board session against it. The runtime injects a derived probe token into the
 * guest and presents it here — the same shared-secret shape the dev-server
 * supervisor already uses, and never a browser-supplied identity header.
 */
function hasWorkspaceReadinessToken(providedToken: string | undefined) {
  return matchesSharedToken(resolveWorkspaceReadinessLocalToken(), providedToken);
}

function redactedDatabaseBackupWarning(warning: DatabaseBackupHealthWarning): DatabaseBackupHealthWarning {
  const messages: Record<DatabaseBackupHealthWarning["code"], string> = {
    database_backup_check_failed: "Database backup health check failed.",
    database_backup_last_failure: "Database backup failure marker is present.",
    database_backup_missing: "No recent database backup was found.",
    database_backup_stale: "Latest database backup is stale.",
  };
  return {
    code: warning.code,
    message: messages[warning.code],
  };
}

function redactedDatabaseBackupHealth(databaseBackup: DatabaseBackupHealthStatus) {
  return {
    enabled: databaseBackup.enabled,
    status: databaseBackup.status,
    warnings: databaseBackup.warnings.map(redactedDatabaseBackupWarning),
  };
}

function getCloudHealthStatus(env: CloudInstanceEnv) {
  const context = getCloudStackContext(env);
  if (!context) return undefined;
  const runtimeIdentity = env === process.env ? getCloudRuntimeIdentity() : null;
  const availableHarnesses = getAvailableHarnesses(env);
  const nativeConnectorYieldOverrides = getNativeConnectorYieldOverrides(env);

  return {
    managed: true as const,
    managedBy: "paperclip-cloud" as const,
    stackSlug: context.stackSlug,
    cloudBaseUrl: context.cloudOrigin,
    ...(availableHarnesses !== undefined ? { availableHarnesses } : {}),
    ...(nativeConnectorYieldOverrides !== undefined ? { nativeConnectorYieldOverrides } : {}),
    ...(runtimeIdentity ? {
      runtimeIdentity: {
        canonicalOrigin: runtimeIdentity.canonicalOrigin,
        stackSlug: runtimeIdentity.stackSlug,
      },
    } : {}),
  };
}

export function healthRoutes(
  db?: Db,
  opts: {
    deploymentMode: DeploymentMode;
    deploymentExposure: DeploymentExposure;
    authReady: boolean;
    companyDeletionEnabled: boolean;
    serverInfo?: ServerInfoSnapshot;
    databaseBackupHealth?: InspectDatabaseBackupHealthOptions;
    runtimeEnv?: CloudInstanceEnv;
    isWarmStandby?: () => boolean;
  } = {
    deploymentMode: "local_trusted",
    deploymentExposure: "private",
    authReady: true,
    companyDeletionEnabled: true,
  },
) {
  const router = Router();

  router.post("/dev-server/restart", async (req, res) => {
    const actorType = "actor" in req ? req.actor?.type : null;
    if (opts.deploymentMode === "authenticated" && actorType !== "board") {
      res.status(403).json({ error: "board_access_required" });
      return;
    }

    const persistedDevServerStatus = readPersistedDevServerStatus();
    if (!persistedDevServerStatus) {
      res.status(404).json({ error: "dev_server_supervisor_unavailable" });
      return;
    }

    const restartRequired =
      persistedDevServerStatus.dirty ||
      persistedDevServerStatus.changedPathCount > 0 ||
      persistedDevServerStatus.pendingMigrations.length > 0;
    if (!restartRequired) {
      res.status(409).json({ error: "restart_not_required" });
      return;
    }

    if (!db) {
      res.status(503).json({ error: "database_unavailable" });
      return;
    }

    const requestId = randomUUID();
    const requestedAt = new Date();
    const serverInfo = opts.serverInfo ?? getServerInfoSnapshot();
    const preflightActiveRunIds = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.status} = 'running'`)
      .then((rows) => rows.map((row) => row.id));
    let intent: Awaited<ReturnType<typeof writeHotRestartIntent>> | null = null;
    try {
      intent = await writeHotRestartIntent({
        previousServerPid: process.pid,
        previousServerIdentity: serverInfo.processStartedAt,
        previousServerVersion: serverVersion,
        preflightActiveRunIds,
        recoveryRequestId: requestId,
        requestedAt,
      });
      const written = writeDevServerRestartRequest({
        requestedAt: requestedAt.toISOString(),
        reason: "manual_restart_now",
        requestId,
        mode: "hot",
        previousServerIdentity: serverInfo.processStartedAt,
      });
      if (!written) {
        throw new Error("dev_server_supervisor_unavailable");
      }
    } catch (error) {
      try {
        removeDevServerRestartRequest({ requestId });
      } catch (rollbackError) {
        logger.error(
          { err: rollbackError, requestId },
          "failed to roll back dev-server restart request",
        );
      }
      if (intent) {
        await removeHotRestartIntent(undefined, intent).catch(
          (rollbackError) => {
            logger.error(
              { err: rollbackError, requestId },
              "failed to roll back hot-restart intent",
            );
          },
        );
      }
      if (
        error instanceof Error &&
        error.message === "dev_server_supervisor_unavailable"
      ) {
        res.status(404).json({ error: "dev_server_supervisor_unavailable" });
        return;
      }
      logger.error({ err: error, requestId }, "failed to coordinate hot restart request");
      res.status(500).json({ error: "hot_restart_intent_failed" });
      return;
    }

    res.status(202).json({
      status: "restart_requested",
      requestId,
      mode: "hot",
    });
  });

  router.get("/", observeCloudBootstrapHealth(async (req, res) => {
    const actorType = "actor" in req ? req.actor?.type : null;
    const exposeFullDetails = shouldExposeFullHealthDetails(
      actorType,
      opts.deploymentMode,
    );
    const runtimeEnv = opts.runtimeEnv ?? process.env;
    const startupRecovery = getStartupRecoveryState();
    const healthStatus =
      startupRecovery.phase === "ready" ? "ok" : "starting";
    const cloud = getCloudHealthStatus(runtimeEnv);
    const preferredOnboardingModels = onboardingModels(runtimeEnv);
    // Operator-hidden settings ride every response (like `cloud`): the list
    // holds UI surface names only, and the settings nav needs it before any
    // fuller-detail fetch. Omitted entirely when nothing is hidden, so
    // deployments without the env var keep today's byte-identical responses.
    const hiddenSettings = [...getHiddenSettings(runtimeEnv)];
    // A local board that requires the operator credential tells a browser
    // without it how to sign in, instead of failing every request.
    const operatorSignIn = opts.deploymentMode === "local_trusted" && actorType !== "board"
      && localOperatorCredential().required ? { localOperatorSignInRequired: true } : {};
    // serverInfo (git SHA + process start) rides on the full-details responses
    // only, so it reaches board/agent actors in authenticated mode or any caller
    // in local_trusted dev — never anonymous authenticated callers. The
    // enableServerInfoDebugView experimental flag gates the UI surface, not this
    // already access-controlled field.
    const serverInfo = opts.serverInfo ?? getServerInfoSnapshot();
    // The build commit is a plain git SHA of a public repository — not a
    // secret — so it is surfaced on every response, including the redacted
    // one, unlike the fuller `serverInfo` block. Deploy tooling (and anyone)
    // can read which commit this server is running without authenticating.
    const commit = serverInfo.git.available ? serverInfo.git.fullSha : null;
    const exposeDevServerDetails =
      exposeFullDetails || hasDevServerStatusToken(req.get("x-paperclip-dev-server-status-token"));
    // Workspace readiness names the instance and execution workspace that
    // answered, so it rides the protected responses only. Public health stays
    // redacted: an anonymous caller still learns liveness and nothing else.
    const exposeWorkspaceReadiness =
      isManagedWorkspaceInstance()
      && (exposeFullDetails || hasWorkspaceReadinessToken(req.get(WORKSPACE_READINESS_TOKEN_HEADER)));
    const requestedHandoffUserId = req.get(WORKSPACE_READINESS_USER_ID_HEADER)?.trim();
    const requestedHandoffUserEmail = req.get(WORKSPACE_READINESS_USER_EMAIL_HEADER)?.trim();
    const handoffSubject = requestedHandoffUserId && requestedHandoffUserEmail
      ? { userId: requestedHandoffUserId, email: requestedHandoffUserEmail }
      : null;

    // SUP-14227: expose a last-run-per-sweep timestamp/counter so an operator
    // can tell "ran, found nothing" from "never fired" without a log window.
    // Only present in the full-details response, and only once the server
    // entry has armed the tracker — test apps that build healthRoutes directly
    // keep their existing response shape byte-identical.
    const sweepLivenessDetails = isSweepLivenessArmed()
      ? { sweepLiveness: sweepLivenessTracker.snapshot() }
      : {};
    const processIdentity = exposeFullDetails
      ? {
          processRole: resolveHealthProcessRole(runtimeEnv),
          bootId: currentControllerBootId(),
          pid: process.pid,
        }
      : {};

    if (!db) {
      res.json(
        exposeFullDetails
          ? {
              status: healthStatus,
              version: serverVersion,
              serverVersion: serverVersion,
              commit,
              serverInfo,
              ...sweepLivenessDetails,
              ...(Object.keys(preferredOnboardingModels).length ? { onboardingModels: preferredOnboardingModels } : {}),
              ...(cloud ? { cloud } : {}),
              ...(hiddenSettings.length ? { hiddenSettings } : {}),
              ...processIdentity,
              ...operatorSignIn,
            }
          : {
              status: healthStatus,
              deploymentMode: opts.deploymentMode,
              commit,
              ...(cloud ? { cloud } : {}),
              ...(hiddenSettings.length ? { hiddenSettings } : {}),
              ...operatorSignIn,
            },
      );
      return;
    }

    // Startup has already validated the empty database. During warm standby,
    // readiness means the HTTP app can accept a signed claim; probing SQL would
    // keep the idle database awake. The claim itself still performs durable SQL,
    // and claimed instances retain the normal live database check below.
    if (opts.isWarmStandby?.()) {
      res.json({
        status: healthStatus,
        deploymentMode: opts.deploymentMode,
        deploymentExposure: opts.deploymentExposure,
        commit,
        warmStandby: true,
        ...(cloud ? { cloud } : {}),
        ...(hiddenSettings.length ? { hiddenSettings } : {}),
        ...operatorSignIn,
      });
      return;
    }

    const hasSelect = typeof (db as { select?: unknown }).select === "function";
    const persistedDevServerStatus = readPersistedDevServerStatus();

    // Route required `/api/health` reads onto the dedicated private health pool
    // so health checks neither queue behind primary-pool run bursts nor contend
    // with native execution lease renewals on `livenessDb`. `healthDb(db)`
    // returns test doubles unchanged and fails closed if Postgres is unreachable.
    const probeDb = healthDb(db);
    const probePromise = measureCloudBootstrapPhase("health.database_probe", () => probeDb.execute(sql`SELECT 1`));
    const workspaceReadinessPromise = exposeWorkspaceReadiness
      ? measureCloudBootstrapPhase("health.details", () => resolveWorkspaceReadiness({ db: probeDb, handoffSubject })).catch((error) => {
          logger.warn({ err: error }, "workspace readiness probe failed");
          return null;
        })
      : Promise.resolve(null);

    const bootstrapPromise: Promise<{ bootstrapStatus: "ready" | "bootstrap_pending"; bootstrapInviteActive: boolean }> =
      opts.deploymentMode === "authenticated" && !isCloudManagedInstance(runtimeEnv) && hasSelect
        ? (async () => {
            const roleCount = await probeDb
              .select({ count: count() })
              .from(instanceUserRoles)
              .where(sql`${instanceUserRoles.role} = 'instance_admin'`)
              .then((rows) => Number(rows[0]?.count ?? 0));
            const status: "ready" | "bootstrap_pending" = roleCount > 0 ? "ready" : "bootstrap_pending";
            if (status !== "bootstrap_pending") {
              return { bootstrapStatus: status, bootstrapInviteActive: false };
            }
            const now = new Date();
            const inviteCount = await probeDb
              .select({ count: count() })
              .from(invites)
              .where(
                and(
                  eq(invites.inviteType, "bootstrap_ceo"),
                  isNull(invites.revokedAt),
                  isNull(invites.acceptedAt),
                  gt(invites.expiresAt, now),
                ),
              )
              .then((rows) => Number(rows[0]?.count ?? 0));
            return { bootstrapStatus: status, bootstrapInviteActive: inviteCount > 0 };
          })()
        : Promise.resolve({ bootstrapStatus: "ready" as const, bootstrapInviteActive: false });
    bootstrapPromise.catch(() => {});

    const devServerPromise: Promise<ReturnType<typeof toDevServerHealthStatus> | undefined> =
      exposeDevServerDetails && persistedDevServerStatus && hasSelect
        ? (async () => {
            const instanceSettings = instanceSettingsService(probeDb);
            const [settledExperimental, settledActiveRuns] = await Promise.allSettled([
              measureCloudBootstrapPhase("health.details", () => instanceSettings.getExperimental()),
              (supportsPreparedStatements(probeDb)
                ? activeHeartbeatRunCountStatement(probeDb).execute()
                : probeDb
                    .select({ count: count() })
                    .from(heartbeatRuns)
                    .where(sql`${heartbeatRuns.status} in ('queued', 'running')`))
                .then((rows) => Number(rows[0]?.count ?? 0)),
            ]);
            if (settledExperimental.status === "rejected") throw settledExperimental.reason;
            if (settledActiveRuns.status === "rejected") throw settledActiveRuns.reason;
            return toDevServerHealthStatus(persistedDevServerStatus, {
              autoRestartEnabled: settledExperimental.value.autoRestartDevServerWhenIdle ?? false,
              activeRunCount: settledActiveRuns.value,
            });
          })()
        : Promise.resolve(undefined);
    devServerPromise.catch(() => {});

    const databaseBackupPromise = opts.databaseBackupHealth
      ? measureCloudBootstrapPhase("health.details", () => inspectDatabaseBackupHealth(opts.databaseBackupHealth!))
      : Promise.resolve(undefined);
    databaseBackupPromise.catch(() => {});

    const nativeRecoveryPromise = exposeFullDetails
      ? measureCloudBootstrapPhase("health.details", () => nativeRestartRecoverySummary(probeDb)).catch((error) => {
          logger.warn({ err: error }, "native recovery health summary failed");
          return {};
        })
      : Promise.resolve(undefined);
    const secretsDirectoryPromise = exposeFullDetails
      ? (async () => {
          try {
            const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
            const [unexpectedCountRows, latestUnexpected] = await Promise.all([
              probeDb
                .select({ count: count() })
                .from(secretsDirectoryObservations)
                .where(and(eq(secretsDirectoryObservations.classification, "unexpected"), gte(secretsDirectoryObservations.createdAt, since))),
              probeDb
                .select({
                  fileName: secretsDirectoryObservations.observedFileName,
                  sha256FingerprintPrefix: secretsDirectoryObservations.sha256FingerprintPrefix,
                  mode: secretsDirectoryObservations.mode,
                  uid: secretsDirectoryObservations.uid,
                  gid: secretsDirectoryObservations.gid,
                  size: secretsDirectoryObservations.size,
                  mtimeMs: secretsDirectoryObservations.mtimeMs,
                  observedAt: secretsDirectoryObservations.createdAt,
                })
                .from(secretsDirectoryObservations)
                .where(eq(secretsDirectoryObservations.classification, "unexpected"))
                .orderBy(desc(secretsDirectoryObservations.createdAt))
                .limit(5),
            ]);
            return { unexpectedCount24h: Number(unexpectedCountRows[0]?.count ?? 0), latestUnexpected };
          } catch (err) {
            // The table may not exist yet if the migration is pending on an
            // embedded database; omit the summary rather than fail the probe.
            logger.warn({ err }, "secrets directory health summary unavailable");
            return null;
          }
        })()
      : Promise.resolve(null);
    secretsDirectoryPromise.catch(() => {});

    const experimentalFeaturesPromise =
      exposeFullDetails && hasSelect
        ? measureCloudBootstrapPhase("health.details", () => instanceSettingsService(probeDb).getExperimental()).catch(() => null)
        : Promise.resolve(null);

    try {
      await probePromise;
    } catch (error) {
      logger.warn({ err: error }, "Health check database probe failed");
      const [, , settledWorkspace] = await Promise.allSettled([
        bootstrapPromise,
        devServerPromise,
        workspaceReadinessPromise,
        databaseBackupPromise,
        nativeRecoveryPromise,
      ]);
      const workspace =
        exposeWorkspaceReadiness && settledWorkspace.status === "fulfilled"
          ? settledWorkspace.value
          : null;
      res.status(503).json({
        status: "unhealthy",
        ...(exposeFullDetails ? { version: serverVersion, serverVersion } : {}),
        commit,
        error: "database_unreachable",
        // Consistent with the other full-details responses: expose the sweep
        // liveness snapshot here too when full details are allowed, so the
        // "when did sweep X last run?" answer does not vanish just because the
        // DB probe failed. Omitted (byte-identical) when the tracker is un-armed.
        ...(exposeFullDetails ? { serverInfo, ...sweepLivenessDetails } : {}),
        ...(workspace ? { workspace } : {}),
        ...(cloud ? { cloud } : {}),
        ...processIdentity,
      });
      return;
    }

    const [
      settledBootstrap,
      settledDevServer,
      settledWorkspace,
      settledDatabaseBackup,
      settledNativeRecovery,
      settledSecretsDirectory,
      settledExperimentalFeatures,
    ] = await Promise.allSettled([
      bootstrapPromise,
      devServerPromise,
      workspaceReadinessPromise,
      databaseBackupPromise,
      nativeRecoveryPromise,
      secretsDirectoryPromise,
      experimentalFeaturesPromise,
    ]);
    if (settledBootstrap.status === "rejected") throw settledBootstrap.reason;
    if (settledDevServer.status === "rejected") throw settledDevServer.reason;
    if (settledWorkspace.status === "rejected") throw settledWorkspace.reason;
    if (settledDatabaseBackup.status === "rejected") throw settledDatabaseBackup.reason;
    if (settledNativeRecovery.status === "rejected") throw settledNativeRecovery.reason;
    if (settledSecretsDirectory.status === "rejected") throw settledSecretsDirectory.reason;
    const { bootstrapStatus, bootstrapInviteActive } = settledBootstrap.value;
    const devServer = settledDevServer.value;
    const workspaceReadiness = settledWorkspace.value;
    const databaseBackup = settledDatabaseBackup.value;
    const nativeRecovery = settledNativeRecovery.value;
    const secretsDirectory = settledSecretsDirectory.value;
    const interactiveDecisionViewsEnabled =
      settledExperimentalFeatures.status === "fulfilled"
      && settledExperimentalFeatures.value?.enableInteractiveDecisionViews === true;
    const warnings = databaseBackup?.warnings.length ? databaseBackup.warnings : undefined;

    markCloudBootstrapReady(healthStatus === "ok" && bootstrapStatus === "ready");
    if (!exposeFullDetails) {
      const redactedDatabaseBackup = databaseBackup ? redactedDatabaseBackupHealth(databaseBackup) : undefined;
      const redactedWarnings = redactedDatabaseBackup?.warnings.length ? redactedDatabaseBackup.warnings : undefined;
      res.json({
        status: healthStatus,
        deploymentMode: opts.deploymentMode,
        deploymentExposure: opts.deploymentExposure,
        localAiLoginSupported: supportsLocalAiLogin(opts),
        hostedGoogleAiLoginSupported: supportsHostedGoogleAiLogin(opts),
        commit,
        bootstrapStatus,
        bootstrapInviteActive,
        ...(redactedDatabaseBackup ? { databaseBackup: redactedDatabaseBackup } : {}),
        ...(redactedWarnings ? { warnings: redactedWarnings } : {}),
        ...(devServer ? { devServer } : {}),
        // Token-authorized probe on an otherwise redacted response: the control
        // plane needs readiness without a board session, and nothing else about
        // this instance becomes visible.
        ...(workspaceReadiness ? { workspace: workspaceReadiness } : {}),
        ...(cloud ? { cloud } : {}),
        ...(hiddenSettings.length ? { hiddenSettings } : {}),
        ...operatorSignIn,
      });
      return;
    }

    res.json({
      status: healthStatus,
      version: serverVersion,
      ...(Object.keys(preferredOnboardingModels).length ? { onboardingModels: preferredOnboardingModels } : {}),
      serverVersion,
      commit,
      deploymentMode: opts.deploymentMode,
      deploymentExposure: opts.deploymentExposure,
      localAiLoginSupported: supportsLocalAiLogin(opts),
      hostedGoogleAiLoginSupported: supportsHostedGoogleAiLogin(opts),
      authReady: opts.authReady,
      bootstrapStatus,
      bootstrapInviteActive,
      features: {
        companyDeletionEnabled: opts.companyDeletionEnabled,
        ...(interactiveDecisionViewsEnabled ? { interactiveDecisionViewsEnabled: true } : {}),
      },
      serverInfo,
      ...sweepLivenessDetails,
      startupRecovery,
      nativeRecovery,
      ...(databaseBackup ? { databaseBackup } : {}),
      ...(warnings ? { warnings } : {}),
      ...(devServer ? { devServer } : {}),
      ...(cloud ? { cloud } : {}),
      ...(secretsDirectory ? { secretsDirectory } : {}),
      ...(workspaceReadiness ? { workspace: workspaceReadiness } : {}),
      ...(hiddenSettings.length ? { hiddenSettings } : {}),
      ...processIdentity,
      ...operatorSignIn,
    });
  }));

  return router;
}
