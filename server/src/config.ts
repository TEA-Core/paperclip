import { validateManagedCloudBootstrapPrerequisites, validateManagedCloudPrerequisites } from "./managed-cloud-prerequisites.js";
import { readConfigFile, resolveDeploymentMode } from "./config-file.js";
import { isCloudManagedInstance } from "./services/cloud-instance.js";
import { StartupRefusalError } from "./startup-refusals.js";
import type { PaperclipConfig } from "@paperclipai/shared";
import { parseChatWebhookPublicBaseUrl } from "./chat-webhook-public-url.js";
import { execFileSync } from "node:child_process";
import { basename, dirname } from "node:path";
import {
  bootEnvOrigin,
  captureOperatorEnv,
  currentBootEnvPlan,
  loadBootEnv,
} from "@paperclipai/shared/boot-env";
import { maybeRepairLegacyWorktreeConfigAndEnvFiles, readWorktreeBootIsolation } from "./worktree-config.js";
import { applyEmptyWorktreeSigningSecrets } from "./dev-runner-worktree.js";
import {
  AUTH_BASE_URL_MODES,
  BIND_MODES,
  DEPLOYMENT_EXPOSURES,
  SECRET_PROVIDERS,
  type BindMode,
  type AuthBaseUrlMode,
  type DeploymentExposure,
  type DeploymentMode,
  type SecretProvider,
  inferBindModeFromHost,
  resolveRuntimeBind,
  validateConfiguredBindMode,
} from "@paperclipai/shared";
import {
  resolveDefaultBackupDir,
  resolveDefaultEmbeddedPostgresDir,
  resolveDefaultSecretsKeyFilePath,
  resolveHomeAwarePath,
} from "./home-paths.js";
import { loadStorageConfig, type StorageConfig } from "./storage/config.js";

captureOperatorEnv(process.env);
if (!isCloudManagedInstance()) {
  const bootEnv = loadBootEnv({ cwd: process.cwd() });

  // An explicitly empty worktree owns its saved signing keys (upstream reads them
  // from `<root>/.paperclip/.env`). The boot env plan's state directory is that
  // `.paperclip` directory. A refused env file is never read for them.
  if (bootEnv.refusals.length === 0 && basename(bootEnv.plan.stateDir) === ".paperclip") {
    applyEmptyWorktreeSigningSecrets(dirname(bootEnv.plan.stateDir));
  }
  maybeRepairLegacyWorktreeConfigAndEnvFiles();
}

const TAILSCALE_DETECT_TIMEOUT_MS = 3000;

type DatabaseMode = "embedded-postgres" | "postgres";

export interface Config extends StorageConfig {
  deploymentMode: DeploymentMode;
  deploymentExposure: DeploymentExposure;
  bind: BindMode;
  customBindHost: string | undefined;
  host: string;
  port: number;
  allowedHostnames: string[];
  authBaseUrlMode: AuthBaseUrlMode;
  authPublicBaseUrl: string | undefined;
  chatWebhookPublicBaseUrl: string | undefined;
  authDisableSignUp: boolean;
  databaseMode: DatabaseMode;
  databaseUrl: string | undefined;
  databaseMigrationUrl: string | undefined;
  embeddedPostgresDataDir: string;
  embeddedPostgresPort: number;
  databaseBackupEnabled: boolean;
  databaseBackupIntervalMinutes: number;
  databaseBackupRetentionDays: number;
  databaseBackupDir: string;
  opencodeJanitorEnabled: boolean;
  opencodeJanitorIntervalMinutes: number;
  opencodeJanitorRetentionDays: number;
  opencodeJanitorVacuum: boolean;
  opencodeLogRotationEnabled: boolean;
  opencodeLogMaxSizeBytes: number;
  opencodeLogRetainedArchives: number;
  opencodeLogRetainedTailBytes: number;
  approvalStatusReconcilerEnabled: boolean;
  approvalStatusReconcilerIntervalMinutes: number;
  gitCacheExpirationEnabled: boolean;
  gitBaseExpirationEnabled: boolean;
  gitCacheExpirationDryRun: boolean;
  isolatedSourceRehomeEnabled: boolean;
  isolatedSourceRehomeDryRun: boolean;
  nestedCloneMigrationEnabled: boolean;
  nestedCloneMigrationDryRun: boolean;
  workspaceReaperCooldownDays: number;
  workspaceCompactionDelayHours: number | null;
  skillVersionRetentionEnabled: boolean;
  skillVersionRetentionDryRun: boolean;
  skillVersionRetentionKeepNewest: number;
  skillVersionRetentionGraceMinutes: number;
  nativeHarnessBackupExpirationEnabled: boolean;
  nativeHarnessBackupExpirationDryRun: boolean;
  nativeHarnessBackupExpirationDays: number;
  nativeRunnerEvidenceRetentionDays: number;
  nativeWorkspaceSyncRetentionEnabled: boolean;
  nativeWorkspaceSyncRetentionDryRun: boolean;
  nativeWorkspaceSyncRetentionDays: number;
  gitRestorePointRetentionDays: number;
  gitRestorePointsEnabled: boolean;
  gitRestorePointTerminalDelayDays: number;
  gitRestorePointIdleDays: number;
  taskDirectoryRetentionEnabled: boolean;
  taskDirectoryRetentionDryRun: boolean;
  taskDirectoryOrphanGraceDays: number;
  serveUi: boolean;
  uiDevMiddleware: boolean;
  secretsProvider: SecretProvider;
  secretsStrictMode: boolean;
  secretsMasterKeyFilePath: string;
  secretsDirWatchIntervalMs: number;
  feedbackExportBackendUrl: string | undefined;
  feedbackExportBackendToken: string | undefined;
  heartbeatSchedulerEnabled: boolean;
  heartbeatSchedulerIntervalMs: number;
  selfDeclaredRunTtlMs: number;
  /** SUP-24563: router `/api/runcap` URL polled as a lower-only live-run cap input; null = no router input. */
  liveRunCapRouterUrl: string | null;
  resolvedDependencyWakeRearmWindowMs: number;
  resolvedDependencyWakeRearmMaxCount: number;
  pendingReviewRearmWindowMs: number;
  pendingReviewRearmMaxCount: number;
  recoveryActionWakeIntervalMs: number;
  companyDeletionEnabled: boolean;
  externalObjectRefreshIntervalMs: number;
  /** Deletion is explicitly turned off. Unlike an unset toggle, this makes the server refuse it. */
  companyDeletionDisabled: boolean;
  telemetryEnabled: boolean;
  announcementsEnabled: boolean;
  announcementsFeedUrl: string;
}

let tailscaleAddressForProcess: { address: string | undefined } | undefined;

function detectTailnetBindHost(): string | undefined {
  const explicit = process.env.PAPERCLIP_TAILNET_BIND_HOST?.trim();
  if (explicit) return explicit;

  tailscaleAddressForProcess ??= { address: runTailscaleAddressCommand() };
  return tailscaleAddressForProcess.address;
}

function runTailscaleAddressCommand(): string | undefined {
  try {
    const stdout = execFileSync("tailscale", ["ip", "-4"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: TAILSCALE_DETECT_TIMEOUT_MS,
    });
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
  } catch {
    return undefined;
  }
}

// Cheap re-arm window accessor for hot paths that must not pay loadConfig's tailnet
// probe on every call. Env-only, mirrors the loadConfig derivation (SUP-15369).
export function pendingReviewRearmWindowMsFromEnv(): number {
  return Math.max(30 * 60 * 1000, Number(process.env.PENDING_REVIEW_REARM_WINDOW_MS) || 30 * 60 * 1000);
}

// Participant freshness window for the review-attention `execution_participant`
// path (SUP-15565): a live review participant running only on other assignments
// must not keep a card `covered` longer than this window after the stage armed.
// Env-only, mirrors pendingReviewRearmWindowMsFromEnv.
export function pendingReviewParticipantGraceMsFromEnv(): number {
  return Math.max(30 * 60 * 1000, Number(process.env.PENDING_REVIEW_PARTICIPANT_GRACE_MS) || 30 * 60 * 1000);
}

function worktreeDatabaseUrl(fileDbUrl: string | undefined, isolation: boolean): string | undefined {
  const plan = currentBootEnvPlan();
  if (plan?.mode === "worktree") {
    return bootEnvOrigin("DATABASE_URL") === "operator" ? process.env.DATABASE_URL : undefined;
  }
  return process.env.DATABASE_URL ?? (isolation ? undefined : fileDbUrl);
}

function worktreeMigrationUrl(): string | undefined {
  const plan = currentBootEnvPlan();
  if (plan?.mode === "worktree" && bootEnvOrigin("DATABASE_MIGRATION_URL") !== "operator") return undefined;
  return process.env.DATABASE_MIGRATION_URL;
}

export function loadConfig(override?: PaperclipConfig | null): Config {
  const isolation = readWorktreeBootIsolation();
  const configFile = override === undefined
    ? (isolation ? { config: isolation, explicitStorageS3Bucket: true } : readConfigFile({ includeProvenance: true }))
    : override ? { config: override, explicitStorageS3Bucket: true } : null;
  const fileConfig = configFile?.config ?? null;
  const fileDatabaseMode =
    (isCloudManagedInstance() || fileConfig?.database.mode === "postgres" ? "postgres" : "embedded-postgres") as DatabaseMode;

  const fileDbUrl =
    !isCloudManagedInstance() && fileDatabaseMode === "postgres"
      ? fileConfig?.database.connectionString
      : undefined;
  const fileDatabaseBackup = fileConfig?.database.backup;
  const fileSecrets = fileConfig?.secrets;

  const providerFromEnvRaw = process.env.PAPERCLIP_SECRETS_PROVIDER;
  const providerFromEnv =
    providerFromEnvRaw && SECRET_PROVIDERS.includes(providerFromEnvRaw as SecretProvider)
      ? (providerFromEnvRaw as SecretProvider)
      : null;
  const providerFromFile = fileSecrets?.provider;
  const secretsProvider: SecretProvider = providerFromEnv ?? providerFromFile ?? "local_encrypted";

  const storage = loadStorageConfig(fileConfig);
  validateManagedCloudPrerequisites({ ...storage,
    storageS3Bucket: process.env.PAPERCLIP_STORAGE_S3_BUCKET
      ?? (configFile?.explicitStorageS3Bucket ? fileConfig?.storage.s3.bucket : undefined),
    databaseUrl: process.env.DATABASE_URL ?? fileDbUrl,
  }, process.env);
  const feedbackExportBackendUrl =
    process.env.PAPERCLIP_FEEDBACK_EXPORT_BACKEND_URL?.trim() ||
    process.env.PAPERCLIP_TELEMETRY_BACKEND_URL?.trim() ||
    undefined;
  const feedbackExportBackendToken =
    process.env.PAPERCLIP_FEEDBACK_EXPORT_BACKEND_TOKEN?.trim() ||
    process.env.PAPERCLIP_TELEMETRY_BACKEND_TOKEN?.trim() ||
    undefined;

  const deploymentMode = resolveDeploymentMode(fileConfig);
  const strictModeFromEnv = process.env.PAPERCLIP_SECRETS_STRICT_MODE;
  const secretsStrictMode =
    strictModeFromEnv !== undefined
      ? strictModeFromEnv === "true"
      : (fileSecrets?.strictMode ?? deploymentMode === "authenticated");
  const deploymentExposureFromEnvRaw = process.env.PAPERCLIP_DEPLOYMENT_EXPOSURE;
  const deploymentExposureFromEnv =
    deploymentExposureFromEnvRaw &&
    DEPLOYMENT_EXPOSURES.includes(deploymentExposureFromEnvRaw as DeploymentExposure)
      ? (deploymentExposureFromEnvRaw as DeploymentExposure)
      : null;
  const deploymentExposure: DeploymentExposure =
    deploymentMode === "local_trusted"
      ? "private"
      : (deploymentExposureFromEnv ?? fileConfig?.server.exposure ?? "private");
  const bindFromEnvRaw = process.env.PAPERCLIP_BIND;
  const bindFromEnv =
    bindFromEnvRaw && BIND_MODES.includes(bindFromEnvRaw as BindMode)
      ? (bindFromEnvRaw as BindMode)
      : null;
  const configuredHost = process.env.HOST ?? fileConfig?.server.host ?? "127.0.0.1";
  const configuredBind = bindFromEnv ?? fileConfig?.server.bind;
  const bindReadsTailnetAddress = configuredBind
    ? configuredBind === "tailnet"
    : inferBindModeFromHost(configuredHost) === "custom";
  const tailnetBindHost = bindReadsTailnetAddress ? detectTailnetBindHost() : undefined;
  const bind = configuredBind ?? inferBindModeFromHost(configuredHost, { tailnetBindHost });
  const customBindHost = process.env.PAPERCLIP_BIND_HOST ?? fileConfig?.server.customBindHost;
  const authBaseUrlModeFromEnvRaw = process.env.PAPERCLIP_AUTH_BASE_URL_MODE;
  const authBaseUrlModeFromEnv =
    authBaseUrlModeFromEnvRaw &&
    AUTH_BASE_URL_MODES.includes(authBaseUrlModeFromEnvRaw as AuthBaseUrlMode)
      ? (authBaseUrlModeFromEnvRaw as AuthBaseUrlMode)
      : null;
  const publicUrlFromEnv = process.env.PAPERCLIP_PUBLIC_URL;
  const configuredAuthPublicBaseUrlRaw = [
    process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL,
    process.env.BETTER_AUTH_URL,
    process.env.BETTER_AUTH_BASE_URL,
    publicUrlFromEnv,
    fileConfig?.auth?.publicBaseUrl,
  ].find((value): value is string => typeof value === "string" && value.trim().length > 0);
  const managedRuntimePublicUrl = process.env.PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL?.trim() || undefined;
  const authPublicBaseUrlRaw = configuredAuthPublicBaseUrlRaw ?? managedRuntimePublicUrl;
  const authPublicBaseUrl = authPublicBaseUrlRaw?.trim() || undefined;
  const authBaseUrlMode: AuthBaseUrlMode =
    authBaseUrlModeFromEnv ??
    (configuredAuthPublicBaseUrlRaw === undefined && managedRuntimePublicUrl
      ? "explicit"
      : fileConfig?.auth?.baseUrlMode ?? (authPublicBaseUrl ? "explicit" : "auto"));
  const disableSignUpFromEnv = process.env.PAPERCLIP_AUTH_DISABLE_SIGN_UP;
  const authDisableSignUp: boolean =
    disableSignUpFromEnv !== undefined
      ? disableSignUpFromEnv === "true"
      : (fileConfig?.auth?.disableSignUp ?? false);
  const allowedHostnamesFromEnvRaw = process.env.PAPERCLIP_ALLOWED_HOSTNAMES;
  const allowedHostnamesFromEnv = allowedHostnamesFromEnvRaw
    ? allowedHostnamesFromEnvRaw
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value.length > 0)
    : null;
  const publicUrlHostname = authPublicBaseUrl
    ? (() => {
      try {
        return new URL(authPublicBaseUrl).hostname.trim().toLowerCase();
      } catch {
        return null;
      }
    })()
    : null;
  const allowedHostnames = Array.from(
    new Set(
      [
        ...(allowedHostnamesFromEnv ?? fileConfig?.server.allowedHostnames ?? []),
        ...(publicUrlHostname ? [publicUrlHostname] : []),
      ]
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean),
    ),
  );
  const companyDeletionEnvRaw = process.env.PAPERCLIP_ENABLE_COMPANY_DELETION;
  const companyDeletionEnabled =
    companyDeletionEnvRaw !== undefined
      ? companyDeletionEnvRaw === "true"
      : deploymentMode === "local_trusted";
  const companyDeletionDisabled = companyDeletionEnvRaw !== undefined && !companyDeletionEnabled;
  const databaseBackupEnabled =
    process.env.PAPERCLIP_DB_BACKUP_ENABLED !== undefined
      ? process.env.PAPERCLIP_DB_BACKUP_ENABLED === "true"
      : (fileDatabaseBackup?.enabled ?? true);
  const databaseBackupIntervalMinutes = Math.max(
    1,
    Number(process.env.PAPERCLIP_DB_BACKUP_INTERVAL_MINUTES) ||
      fileDatabaseBackup?.intervalMinutes ||
      60,
  );
  const databaseBackupRetentionDays = Math.max(
    1,
    Number(process.env.PAPERCLIP_DB_BACKUP_RETENTION_DAYS) ||
      fileDatabaseBackup?.retentionDays ||
      7,
  );
  const databaseBackupDir = resolveHomeAwarePath(
    process.env.PAPERCLIP_DB_BACKUP_DIR ??
      fileDatabaseBackup?.dir ??
      resolveDefaultBackupDir(),
  );
  // SUP-10914. opencode deletes no rows and never truncates its WAL, so its
  // databases grow until something outside opencode reclaims them. On by
  // default: an unswept deployment is how a 51 GB database and a 954 MB WAL
  // happened, and the sweep is a no-op where opencode is not used.
  const opencodeJanitorEnabled =
    process.env.PAPERCLIP_OPENCODE_JANITOR_ENABLED !== undefined
      ? process.env.PAPERCLIP_OPENCODE_JANITOR_ENABLED === "true"
      : true;
  const opencodeJanitorIntervalMinutes = Math.max(
    1,
    Number(process.env.PAPERCLIP_OPENCODE_JANITOR_INTERVAL_MINUTES) || 24 * 60,
  );
  const opencodeJanitorRetentionDays = Math.max(
    1,
    Number(process.env.PAPERCLIP_OPENCODE_JANITOR_RETENTION_DAYS) || 7,
  );
  // Opt-in, unlike the rest of the sweep: VACUUM holds an exclusive lock for the
  // length of a full-file rewrite, and getting that wrong starves the fleet.
  const opencodeJanitorVacuum = process.env.PAPERCLIP_OPENCODE_JANITOR_VACUUM === "true";
  // SUP-13970. opencode's own log is a single unrotated file; on the paperclip
  // host it reached 1 GB on the same volume that holds worktrees. The periodic
  // rotation caps it: when the live log exceeds max size, its most recent tail
  // bytes are archived and the file is truncated in place. On by default: the
  // no-op cost where opencode is not used is one stat per scheduler tick, and
  // the archive footprint is bounded by retainedArchives x retainedTailBytes.
  const opencodeLogRotationEnabled =
    process.env.PAPERCLIP_OPENCODE_LOG_ROTATION_ENABLED !== undefined
      ? process.env.PAPERCLIP_OPENCODE_LOG_ROTATION_ENABLED === "true"
      : true;
  // Zero is meaningful for all three of these (rotate on every tick, keep no
  // archive, keep no tail), so the usual `Number(env) || default` idiom cannot
  // be used: it would silently rewrite an explicit 0 into the default. Read the
  // override only when the variable is present and parses to a finite number.
  const opencodeLogNumber = (name: string, fallback: number): number => {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : fallback;
  };
  const opencodeLogMaxSizeBytes = opencodeLogNumber(
    "PAPERCLIP_OPENCODE_LOG_MAX_SIZE_BYTES",
    512 * 1024 * 1024,
  );
  const opencodeLogRetainedArchives = opencodeLogNumber(
    "PAPERCLIP_OPENCODE_LOG_RETAINED_ARCHIVES",
    5,
  );
  const opencodeLogRetainedTailBytes = opencodeLogNumber(
    "PAPERCLIP_OPENCODE_LOG_RETAINED_TAIL_BYTES",
    32 * 1024 * 1024,
  );
  // SUP-13535. The paperclip/approved commit status is written once, on the
  // head that existed at approval time. When that head later moves (conflict
  // resolution, update-branch) the status is stranded and the merge queue
  // loses it. This reconciler re-publishes on the live head, gated by content
  // identity (Guard A) and stage integrity (Guard B). On by default: the write
  // is a single idempotent GitHub API call, and off-by-default is how the
  // stranded-status incidents keep happening.
  const approvalStatusReconcilerEnabled =
    process.env.PAPERCLIP_APPROVAL_STATUS_RECONCILER_ENABLED !== undefined
      ? process.env.PAPERCLIP_APPROVAL_STATUS_RECONCILER_ENABLED === "true"
      : true;
  const approvalStatusReconcilerIntervalMinutes = Math.max(
    1,
    Number(process.env.PAPERCLIP_APPROVAL_STATUS_RECONCILER_INTERVAL_MINUTES) || 5,
  );
  // The terminal-workspace reaper waits this many days after an issue tree
  // becomes terminal before it archives the workspace. A person can reopen the
  // work inside this window. A value of 0 disables the cooldown and restores
  // immediate reaping. A negative or non-numeric value falls back to the
  // default. The day granularity obeys the PAPERCLIP_DB_BACKUP_RETENTION_DAYS
  // precedent above. The default is 1 day: regenerable files are compacted
  // after a few hours anyway, so a longer hold only keeps source checkouts of
  // delivered work, and a recurring task produces one workspace per run.
  const workspaceReaperCooldownDaysEnv =
    process.env.PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS?.trim();
  const workspaceReaperCooldownDaysRaw = Number(workspaceReaperCooldownDaysEnv);
  const workspaceReaperCooldownDays =
    workspaceReaperCooldownDaysEnv
      && Number.isFinite(workspaceReaperCooldownDaysRaw)
      && workspaceReaperCooldownDaysRaw >= 0
      ? workspaceReaperCooldownDaysRaw
      : 1;
  // The terminal-workspace reaper removes regenerable files (installed
  // dependencies, build output, tool caches) from a terminal workspace this
  // many hours after its issue tree becomes terminal. The worktree and every
  // source file stay; a resumed task regenerates the files when its workspace
  // is provisioned again. 0 compacts on the next sweep. A negative, empty, or
  // non-numeric value falls back to the default of 1 hour.
  // PAPERCLIP_WORKSPACE_COMPACTION_ENABLED=false turns compaction off.
  const workspaceCompactionDelayHoursEnv =
    process.env.PAPERCLIP_WORKSPACE_COMPACTION_DELAY_HOURS?.trim();
  const workspaceCompactionDelayHoursRaw = Number(workspaceCompactionDelayHoursEnv);
  const workspaceCompactionDelayHours =
    process.env.PAPERCLIP_WORKSPACE_COMPACTION_ENABLED?.trim().toLowerCase() === "false"
      ? null
      : workspaceCompactionDelayHoursEnv
          && Number.isFinite(workspaceCompactionDelayHoursRaw)
          && workspaceCompactionDelayHoursRaw >= 0
        ? workspaceCompactionDelayHoursRaw
        : 1;
  // Skill version retention removes materialized version directories under
  // `skills/<companyId>/__versions__/` that no current version, agent pin, or
  // live run uses. It keeps this many newest versions per skill as a warm
  // cache. A version directory used within the grace window also stays. A
  // removed directory is written again from its version row on next use.
  // Negative, empty, or non-numeric values fall back to the defaults.
  const nonNegativeIntegerEnv = (name: string, fallback: number) => {
    const raw = process.env[name]?.trim();
    const value = Number(raw);
    return raw && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
  };
  const skillVersionRetentionKeepNewest = nonNegativeIntegerEnv("PAPERCLIP_SKILL_VERSION_RETENTION_KEEP", 0);
  const skillVersionRetentionGraceMinutes = nonNegativeIntegerEnv("PAPERCLIP_SKILL_VERSION_RETENTION_GRACE_MINUTES", 60);
  const nativeHarnessBackupExpirationDays = Math.max(1, nonNegativeIntegerEnv("PAPERCLIP_NATIVE_HARNESS_BACKUP_EXPIRATION_DAYS", 7));
  const nativeRunnerEvidenceRetentionDays = Math.max(1, nonNegativeIntegerEnv("PAPERCLIP_NATIVE_RUNNER_EVIDENCE_RETENTION_DAYS", 7));
  const nativeWorkspaceSyncRetentionDays = Math.max(1, nonNegativeIntegerEnv("PAPERCLIP_NATIVE_WORKSPACE_SYNC_RETENTION_DAYS", 7));
  const gitRestorePointRetentionDays = Math.max(1, nonNegativeIntegerEnv("PAPERCLIP_GIT_RESTORE_POINT_RETENTION_DAYS", 90));
  const gitRestorePointTerminalDelayDays = nonNegativeIntegerEnv("PAPERCLIP_GIT_RESTORE_POINT_TERMINAL_DELAY_DAYS", 3);
  const gitRestorePointIdleDays = nonNegativeIntegerEnv("PAPERCLIP_GIT_RESTORE_POINT_IDLE_DAYS", 7);
  const taskDirectoryOrphanGraceDays = Math.max(1, nonNegativeIntegerEnv("PAPERCLIP_TASK_DIRECTORY_ORPHAN_GRACE_DAYS", 7));
  const bindValidationErrors = validateConfiguredBindMode({
    deploymentMode,
    deploymentExposure,
    bind,
    host: configuredHost,
    customBindHost,
  });
  if (bindValidationErrors.length > 0) {
    throw new Error(bindValidationErrors[0]);
  }
  const resolvedBind = resolveRuntimeBind({
    bind,
    host: configuredHost,
    customBindHost,
    tailnetBindHost,
  });
  if (resolvedBind.errors.length > 0) {
    throw new Error(resolvedBind.errors[0]);
  }

  return {
    deploymentMode,
    deploymentExposure,
    bind: resolvedBind.bind,
    customBindHost: resolvedBind.customBindHost,
    host: resolvedBind.host,
    port: Number(process.env.PORT) || fileConfig?.server.port || 3100,
    allowedHostnames,
    authBaseUrlMode,
    authPublicBaseUrl,
    chatWebhookPublicBaseUrl: parseChatWebhookPublicBaseUrl(
      process.env.PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL,
    ),
    authDisableSignUp,
    databaseMode: fileDatabaseMode,
    databaseUrl: worktreeDatabaseUrl(fileDbUrl, isolation !== null),
    databaseMigrationUrl: worktreeMigrationUrl(),
    embeddedPostgresDataDir: resolveHomeAwarePath(
      fileConfig?.database.embeddedPostgresDataDir ?? resolveDefaultEmbeddedPostgresDir(),
    ),
    embeddedPostgresPort: fileConfig?.database.embeddedPostgresPort ?? 54329,
    opencodeJanitorEnabled,
    opencodeJanitorIntervalMinutes,
    opencodeJanitorRetentionDays,
    opencodeJanitorVacuum,
    opencodeLogRotationEnabled,
    opencodeLogMaxSizeBytes,
    opencodeLogRetainedArchives,
    opencodeLogRetainedTailBytes,
    approvalStatusReconcilerEnabled,
    approvalStatusReconcilerIntervalMinutes,
    databaseBackupEnabled,
    databaseBackupIntervalMinutes,
    databaseBackupRetentionDays,
    databaseBackupDir,
    gitCacheExpirationEnabled: process.env.PAPERCLIP_GIT_CACHE_EXPIRATION_ENABLED === "true",
    gitBaseExpirationEnabled: process.env.PAPERCLIP_GIT_BASE_EXPIRATION_ENABLED === "true",
    gitCacheExpirationDryRun: process.env.PAPERCLIP_GIT_CACHE_EXPIRATION_DRY_RUN !== "false",
    isolatedSourceRehomeEnabled: process.env.PAPERCLIP_ISOLATED_SOURCE_REHOME_ENABLED === "true",
    isolatedSourceRehomeDryRun: process.env.PAPERCLIP_ISOLATED_SOURCE_REHOME_DRY_RUN === "true",
    nestedCloneMigrationEnabled: process.env.PAPERCLIP_NESTED_CLONE_MIGRATION_ENABLED === "true",
    nestedCloneMigrationDryRun: process.env.PAPERCLIP_NESTED_CLONE_MIGRATION_DRY_RUN === "true",
    workspaceReaperCooldownDays,
    workspaceCompactionDelayHours,
    skillVersionRetentionEnabled: process.env.PAPERCLIP_SKILL_VERSION_RETENTION_ENABLED !== "false",
    skillVersionRetentionDryRun: process.env.PAPERCLIP_SKILL_VERSION_RETENTION_DRY_RUN === "true",
    skillVersionRetentionKeepNewest,
    skillVersionRetentionGraceMinutes,
    nativeHarnessBackupExpirationEnabled: process.env.PAPERCLIP_NATIVE_HARNESS_BACKUP_EXPIRATION_ENABLED !== "false",
    nativeHarnessBackupExpirationDryRun: process.env.PAPERCLIP_NATIVE_HARNESS_BACKUP_EXPIRATION_DRY_RUN === "true",
    nativeHarnessBackupExpirationDays,
    nativeRunnerEvidenceRetentionDays,
    nativeWorkspaceSyncRetentionEnabled: process.env.PAPERCLIP_NATIVE_WORKSPACE_SYNC_RETENTION_ENABLED !== "false",
    nativeWorkspaceSyncRetentionDryRun: process.env.PAPERCLIP_NATIVE_WORKSPACE_SYNC_RETENTION_DRY_RUN === "true",
    nativeWorkspaceSyncRetentionDays,
    gitRestorePointRetentionDays,
    gitRestorePointsEnabled: process.env.PAPERCLIP_GIT_RESTORE_POINTS_ENABLED === "true",
    gitRestorePointTerminalDelayDays,
    gitRestorePointIdleDays,
    taskDirectoryRetentionEnabled: process.env.PAPERCLIP_TASK_DIRECTORY_RETENTION_ENABLED === "true",
    taskDirectoryRetentionDryRun: process.env.PAPERCLIP_TASK_DIRECTORY_RETENTION_DRY_RUN !== "false",
    taskDirectoryOrphanGraceDays,
    serveUi:
      process.env.SERVE_UI !== undefined
        ? process.env.SERVE_UI === "true"
        : fileConfig?.server.serveUi ?? true,
    uiDevMiddleware: process.env.PAPERCLIP_UI_DEV_MIDDLEWARE === "true",
    secretsProvider,
    secretsStrictMode,
    secretsMasterKeyFilePath:
      resolveHomeAwarePath(
        (currentBootEnvPlan()?.mode === "worktree" && bootEnvOrigin("PAPERCLIP_SECRETS_MASTER_KEY_FILE") !== "operator"
          ? undefined
          : process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE) ??
          fileSecrets?.localEncrypted.keyFilePath ??
          (currentBootEnvPlan()?.mode === "worktree"
            ? `/etc/paperclip/worktrees/${process.env.PAPERCLIP_INSTANCE_ID}/master.key`
            : resolveDefaultSecretsKeyFilePath()),
      ),
    secretsDirWatchIntervalMs: Math.max(
      30_000,
      Number(process.env.PAPERCLIP_SECRETS_DIR_WATCH_INTERVAL_MS) || 5 * 60 * 1000,
    ),
    ...storage,
    feedbackExportBackendUrl,
    feedbackExportBackendToken,
    heartbeatSchedulerEnabled: process.env.HEARTBEAT_SCHEDULER_ENABLED !== "false",
    heartbeatSchedulerIntervalMs: Math.max(10000, Number(process.env.HEARTBEAT_SCHEDULER_INTERVAL_MS) || 30000),
    selfDeclaredRunTtlMs: Math.max(60_000, Number(process.env.SELF_DECLARED_RUN_TTL_MS) || 15 * 60 * 1000),
    liveRunCapRouterUrl: process.env.PAPERCLIP_LIVE_RUN_CAP_ROUTER_URL?.trim() || null,
    recoveryActionWakeIntervalMs: Math.max(60000, Number(process.env.RECOVERY_ACTION_WAKE_INTERVAL_MS) || 300000),
    resolvedDependencyWakeRearmWindowMs: Math.max(30 * 60 * 1000, Number(process.env.RESOLVED_DEPENDENCY_WAKE_REARM_WINDOW_MS) || 6 * 60 * 60 * 1000),
    resolvedDependencyWakeRearmMaxCount: Math.max(1, Number(process.env.RESOLVED_DEPENDENCY_WAKE_REARM_MAX_COUNT) || 3),
    pendingReviewRearmWindowMs: pendingReviewRearmWindowMsFromEnv(),
    pendingReviewRearmMaxCount: Math.max(1, Number(process.env.PENDING_REVIEW_REARM_MAX_COUNT) || 3),
    companyDeletionEnabled,
    externalObjectRefreshIntervalMs: Math.max(60000, Number(process.env.EXTERNAL_OBJECT_REFRESH_INTERVAL_MS) || 60_000),
    companyDeletionDisabled,
    telemetryEnabled: fileConfig?.telemetry?.enabled ?? true,
    announcementsEnabled: process.env.PAPERCLIP_ANNOUNCEMENTS_ENABLED !== "false",
    announcementsFeedUrl: process.env.PAPERCLIP_ANNOUNCEMENTS_FEED_URL?.trim() || "https://pages.paperclip.ing/announcements/v1/current.json",
  };
}

export type CloudBootstrapConfig = {
  databaseMode: "postgres";
  databaseUrl: string;
  databaseMigrationUrl: string | undefined;
};

export function loadCloudBootstrapConfig(): CloudBootstrapConfig {
  if (!isCloudManagedInstance()) throw new Error("Cloud bootstrap configuration requires a managed instance");
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new StartupRefusalError("database-contract-unmet", "Cloud bootstrap requires DATABASE_URL from the environment");
  const migrationUrl = process.env.DATABASE_MIGRATION_URL?.trim() || undefined;
  for (const [name, value] of [["DATABASE_URL", url], ["DATABASE_MIGRATION_URL", migrationUrl]]) {
    if (!value) continue;
    let parsed: URL;
    try { parsed = new URL(value); } catch { throw new Error(`Cloud bootstrap ${name} must use PostgreSQL`); }
    if (!["postgres:", "postgresql:"].includes(parsed.protocol)) throw new Error(`Cloud bootstrap ${name} must use PostgreSQL`);
  }
  validateManagedCloudBootstrapPrerequisites({ databaseUrl: url }, process.env);
  return { databaseMode: "postgres", databaseUrl: url, databaseMigrationUrl: migrationUrl };
}
