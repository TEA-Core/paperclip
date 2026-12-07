#!/usr/bin/env bash
set -euo pipefail

base_cwd="${PAPERCLIP_WORKSPACE_BASE_CWD:?PAPERCLIP_WORKSPACE_BASE_CWD is required}"
worktree_cwd="${PAPERCLIP_WORKSPACE_CWD:?PAPERCLIP_WORKSPACE_CWD is required}"
paperclip_home="${PAPERCLIP_HOME:-$HOME/.paperclip}"
paperclip_instance_id="${PAPERCLIP_INSTANCE_ID:-default}"
paperclip_dir="$worktree_cwd/.paperclip"
worktree_config_path="$paperclip_dir/config.json"
worktree_env_path="$paperclip_dir/.env"
seed_manifest_path="$paperclip_dir/seed-manifest.json"
seed_pending_marker_path="$paperclip_dir/seed-pending"
seed_complete_marker_path="$paperclip_dir/seed-complete"
worktree_name="${PAPERCLIP_WORKSPACE_BRANCH:-$(basename "$worktree_cwd")}"
created_worktree_config=0
worktree_instance_id="$(WORKTREE_CWD="$worktree_cwd" node <<'EOF'
const crypto = require("node:crypto");
const path = require("node:path");

const resolvedWorkspacePath = path.resolve(process.env.WORKTREE_CWD);
const normalized = path.basename(resolvedWorkspacePath)
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9_-]+/g, "-")
  .replace(/-+/g, "-")
  .replace(/^[-_]+|[-_]+$/g, "");
const prefix = (normalized || "worktree").slice(0, 48).replace(/-+$/, "");
const pathHash = crypto.createHash("sha256").update(resolvedWorkspacePath).digest("hex").slice(0, 12);
process.stdout.write(`${prefix}-${pathHash}`);
EOF
)"

if [[ ! -d "$base_cwd" ]]; then
  echo "Base workspace does not exist: $base_cwd" >&2
  exit 1
fi

if [[ ! -d "$worktree_cwd" ]]; then
  echo "Derived worktree does not exist: $worktree_cwd" >&2
  exit 1
fi

canonical_base_cwd="$(cd "$base_cwd" && pwd -P)"
if [[ -L "$canonical_base_cwd/.paperclip" && ! -d "$canonical_base_cwd/.paperclip" ]]; then
  # A broken link hides whatever it points at, so the config below would read as absent
  # on a workspace that is malformed rather than plain. Refuse instead of falling back.
  echo "Registered base project workspace .paperclip is a broken symlink: $canonical_base_cwd/.paperclip" >&2
  exit 1
fi
source_config_path="$canonical_base_cwd/.paperclip/config.json"
source_config_origin="base project workspace"
if [[ ! -e "$source_config_path" && ! -L "$source_config_path" ]]; then
  # A base workspace that is a plain checkout carries no instance config of its own.
  # Fall back to the control plane's own registered instance config, which is process
  # state this workspace cannot rewrite.
  source_config_path="${PAPERCLIP_CONFIG:-$paperclip_home/instances/$paperclip_instance_id/config.json}"
  source_config_origin="control-plane instance"
fi
# A deployment may be configured entirely from process state (for example, a shared
# DATABASE_URL in the environment) and have no on-disk instance config anywhere. That
# is not an error: there is simply no seed source to clone from, so provision a
# self-contained isolated worktree config instead of hard-failing. A source that is
# present but malformed (a symlink or a non-canonical alias) is still refused.
# FORK DIVERGENCE (SUP-15582): upstream #14795 fails an absent source with setup
# guidance; this fork keeps the self-contained provisioning path below and takes only
# upstream's origin-labelled diagnostics for a present-but-malformed source. Upstream
# #14810's config-less "plain checkout" for an absent default source is not taken.
have_source_config=0
source_env_path=""
if [[ -L "$source_config_path" ]]; then
  echo "Registered Paperclip seed source config is a symlink, so it is not a canonical file ($source_config_origin): $source_config_path" >&2
  echo "Repair the registered source path; symlinks and non-regular files are not accepted." >&2
  exit 1
fi
if [[ -e "$source_config_path" ]]; then
  if [[ ! -f "$source_config_path" ]]; then
    echo "Registered Paperclip seed source config is not a regular file, so it is not a canonical file ($source_config_origin): $source_config_path" >&2
    echo "Repair the registered source path; symlinks and non-regular files are not accepted." >&2
    exit 1
  fi
  have_source_config=1
  # An empty object carries no seed information at all; treat it like an
  # absent source (self-contained provisioning below) instead of feeding it
  # to `worktree init --from-config`, which rightly rejects it as invalid.
  if [[ "$(tr -d '[:space:]' < "$source_config_path")" == "{}" ]]; then
    echo "Registered Paperclip seed source config is empty; provisioning a self-contained isolated worktree config without a seed source." >&2
    have_source_config=0
  fi
  canonical_source_dir="$(cd "$(dirname "$source_config_path")" && pwd -P)"
  if [[ "$canonical_source_dir/config.json" != "$source_config_path" ]]; then
    echo "Registered Paperclip seed source config uses a symlink alias: $source_config_path" >&2
    exit 1
  fi
  source_env_path="$(dirname "$source_config_path")/.env"
else
  echo "No on-disk Paperclip seed source config found; provisioning a self-contained isolated worktree config without a seed source." >&2
fi

mkdir -p "$paperclip_dir"

base_cli_runner_path="$base_cwd/cli/node_modules/tsx/dist/cli.mjs"
base_cli_entry_path="$base_cwd/cli/src/index.ts"

base_cli_files_present() {
  [[ -f "$base_cli_runner_path" && -f "$base_cli_entry_path" ]]
}

# File existence is not enough: pnpm links package node_modules into the
# versioned virtual store, so a lockfile change plus a partial/filtered install
# in the base workspace leaves dangling symlinks that fail ESM resolution at
# runtime. Actually boot the CLI to prove its import graph resolves.
base_cli_healthy() {
  base_cli_files_present || return 1
  (cd "$base_cwd" && node "$base_cli_runner_path" "$base_cli_entry_path" --help >/dev/null 2>&1)
}

# The owning uid of a path, or empty when it cannot be determined. GNU and BSD
# stat disagree on the flag, and neither is guaranteed present.
path_owner_uid() {
  stat -c %u "$1" 2>/dev/null || stat -f %u "$1" 2>/dev/null || true
}

repair_base_workspace_install() {
  command -v pnpm >/dev/null 2>&1 || return 1
  [[ -f "$base_cwd/package.json" && -f "$base_cwd/pnpm-lock.yaml" ]] || return 1
  echo "Base workspace CLI at $base_cli_entry_path failed its health check (typically dangling pnpm symlinks after a partial install); repairing with pnpm install in $base_cwd." >&2
  # --force guarantees relinking even when pnpm's up-to-date heuristics would
  # otherwise skip the dangling symlinks; --frozen-lockfile keeps the repair
  # from mutating the shared base workspace's lockfile.
  local repair_cmd=(pnpm install --prod=false --force --frozen-lockfile --config.confirmModulesPurge=false)
  # pnpm 9.15.4 calls the deprecated url.parse() in toNerfDart on every
  # install. Node 24 reports that call as DEP0169. Remove this flag when the
  # pinned pnpm no longer calls url.parse() in that path.
  local repair_node_options="${NODE_OPTIONS:-} --disable-warning=DEP0169"
  # Resolve the real git dir so locking also covers base workspaces that are
  # linked worktrees, where "$base_cwd/.git" is a file rather than a directory.
  local repair_lock_dir=""
  if command -v git >/dev/null 2>&1; then
    repair_lock_dir="$(git -C "$base_cwd" rev-parse --absolute-git-dir 2>/dev/null || true)"
  fi
  if [[ ! -d "$repair_lock_dir" && -d "$base_cwd/.git" ]]; then
    repair_lock_dir="$base_cwd/.git"
  fi
  if command -v flock >/dev/null 2>&1 && [[ -d "$repair_lock_dir" ]]; then
    # The post-repair verification must run under the same lock: a concurrent
    # provision's forced install could be mid-relink during an unlocked check
    # and fail a repair that actually succeeded. Holding the lock also means a
    # process that queued behind a peer's repair can skip its own reinstall.
    (
      cd "$base_cwd" || exit 1
      exec 9>"$repair_lock_dir/paperclip-provision-repair.lock"
      flock 9
      if base_cli_healthy; then
        echo "Base workspace CLI became healthy while waiting for the repair lock; skipping reinstall." >&2
        exit 0
      fi
      env -u NODE_ENV CI=true NODE_OPTIONS="$repair_node_options" "${repair_cmd[@]}" >&2 || exit 1
      base_cli_healthy
    )
  else
    (cd "$base_cwd" && env -u NODE_ENV CI=true NODE_OPTIONS="$repair_node_options" "${repair_cmd[@]}" >&2 && base_cli_healthy)
  fi
}

ensure_base_cli_healthy() {
  base_cli_files_present || return 1
  base_cli_healthy && return 0
  repair_base_workspace_install
}

run_isolated_worktree_init() {
  # With no seed source there is nothing to clone from; init a fresh
  # self-contained config instead of naming an absent source file.
  local from_config_args=()
  if [[ "$have_source_config" -eq 1 ]]; then
    from_config_args=(--from-config "$source_config_path")
  fi
  if ensure_base_cli_healthy; then
    (
      cd "$worktree_cwd" &&
        node "$base_cli_runner_path" "$base_cli_entry_path" worktree init --force --no-seed --seed-mode minimal --name "$worktree_name" --instance "$worktree_instance_id" "${from_config_args[@]}"
    )
    return
  fi

  if command -v pnpm >/dev/null 2>&1 && pnpm paperclipai --help >/dev/null 2>&1; then
    (
      cd "$worktree_cwd" &&
        pnpm paperclipai worktree init --force --no-seed --seed-mode minimal --name "$worktree_name" --instance "$worktree_instance_id" "${from_config_args[@]}"
    )
    return
  fi

  if command -v paperclipai >/dev/null 2>&1; then
    (
      cd "$worktree_cwd" &&
        paperclipai worktree init --force --no-seed --seed-mode minimal --name "$worktree_name" --instance "$worktree_instance_id" "${from_config_args[@]}"
    )
    return
  fi

  return 127
}

paperclipai_command_available() {
  if command -v pnpm >/dev/null 2>&1 && pnpm paperclipai --help >/dev/null 2>&1; then
    return 0
  fi

  if command -v node >/dev/null 2>&1 && base_cli_files_present; then
    return 0
  fi

  if command -v paperclipai >/dev/null 2>&1; then
    return 0
  fi

  return 1
}

existing_worktree_config_is_usable() {
  local config_path="${1:-$worktree_config_path}"
  local env_path="${2:-$worktree_env_path}"
  local instance_id="${3:-$worktree_instance_id}"
  WORKTREE_CONFIG_PATH="$config_path" \
  WORKTREE_ENV_PATH="$env_path" \
  WORKTREE_INSTANCE_ID="$instance_id" \
  node <<'EOF'
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function expandHomePrefix(value) {
  if (!value) return value;
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.resolve(os.homedir(), value.slice(2));
  return value;
}

function parseEnvFile(contents) {
  const entries = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = rawLine.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    const value = rawValue.trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      entries[key] = value.slice(1, -1);
      continue;
    }
    entries[key] = value.replace(/\s+#.*$/, "").trim();
  }
  return entries;
}

function fail(reason) {
  console.error(reason);
  process.exit(1);
}

const configPath = path.resolve(process.env.WORKTREE_CONFIG_PATH);
const envPath = path.resolve(process.env.WORKTREE_ENV_PATH);
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const env = parseEnvFile(fs.readFileSync(envPath, "utf8"));
const envConfigPath = expandHomePrefix(env.PAPERCLIP_CONFIG);
if (envConfigPath && path.resolve(envConfigPath) !== configPath) {
  fail(`existing worktree env points at ${envConfigPath}, not ${configPath}`);
}

const homeDir = expandHomePrefix(env.PAPERCLIP_HOME);
const instanceId = env.PAPERCLIP_INSTANCE_ID;
const expectedInstanceId = process.env.WORKTREE_INSTANCE_ID;
if (!homeDir || !instanceId) {
  fail("existing worktree env is missing PAPERCLIP_HOME or PAPERCLIP_INSTANCE_ID");
}
// Compare the ids in one spelling. A stored id that differs only in how runs of
// "-" collapse names the same instance directory — the shape written before the
// prefix truncation was made canonical — and rejecting it condemns the worktree to
// a destructive `worktree init --force` on every dispatch. Anything else still fails.
const canonicalize = (value) =>
  String(value ?? "").replace(/-+/g, "-").replace(/^[-_]+|[-_]+$/g, "");
if (canonicalize(instanceId) !== canonicalize(expectedInstanceId)) {
  fail(`existing worktree env names legacy or mismatched instance ${instanceId}, expected ${expectedInstanceId}`);
}
if (!fs.existsSync(homeDir)) {
  fail(`existing worktree home does not exist on this host: ${homeDir}`);
}

const instanceRoot = path.resolve(homeDir, "instances", instanceId);
const isInside = (rootPath, candidatePath) => {
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return !(relative.startsWith("..") || path.isAbsolute(relative));
};
// SUP-12234 relocated the worktree master key outside the home volume: the
// server-side worktree repair rewrites secrets.localEncrypted.keyFilePath to
// /etc/paperclip/worktrees/<instance>/master.key at boot, keyed on this same
// PAPERCLIP_INSTANCE_ID spelling. A key file path is therefore valid inside
// the instance root (what init writes) or inside that per-instance key root
// (what the repair writes); any other location is stale for this host.
const worktreeKeyRoot = path.resolve("/etc/paperclip/worktrees", instanceId);
const runtimePaths = [
  config.database?.embeddedPostgresDataDir,
  config.database?.backup?.dir,
  config.logging?.logDir,
  config.storage?.localDisk?.baseDir,
].filter((value) => typeof value === "string" && value.length > 0);

for (const rawValue of runtimePaths) {
  const resolved = path.resolve(expandHomePrefix(rawValue));
  if (!isInside(instanceRoot, resolved)) {
    fail(`existing worktree config path is outside ${instanceRoot}: ${resolved}`);
  }
}

const keyFilePath = config.secrets?.localEncrypted?.keyFilePath;
if (typeof keyFilePath === "string" && keyFilePath.trim().length > 0) {
  const resolvedKeyFilePath = path.resolve(expandHomePrefix(keyFilePath));
  if (!isInside(instanceRoot, resolvedKeyFilePath) && !isInside(worktreeKeyRoot, resolvedKeyFilePath)) {
    fail(
      `existing worktree secrets key file is outside ${instanceRoot} and ${worktreeKeyRoot}: ${resolvedKeyFilePath}`,
    );
  }
}
EOF
}

reconcile_worktree_deployment_mode() {
  SOURCE_CONFIG_PATH="$source_config_path" \
  WORKTREE_CONFIG_PATH="$worktree_config_path" \
  node <<'EOF'
const fs = require("node:fs");
const path = require("node:path");

const sourceConfigPath = path.resolve(process.env.SOURCE_CONFIG_PATH);
const worktreeConfigPath = path.resolve(process.env.WORKTREE_CONFIG_PATH);
const sourceConfig = JSON.parse(fs.readFileSync(sourceConfigPath, "utf8"));
const worktreeConfig = JSON.parse(fs.readFileSync(worktreeConfigPath, "utf8"));
const deploymentMode = sourceConfig?.server?.deploymentMode ?? "local_trusted";
if (deploymentMode !== "local_trusted" && deploymentMode !== "authenticated") {
  throw new Error(`Registered source has unsupported server.deploymentMode: ${deploymentMode}`);
}
const exposure = deploymentMode === "local_trusted"
  ? "private"
  : (sourceConfig?.server?.exposure ?? "private");
const currentServer = worktreeConfig?.server && typeof worktreeConfig.server === "object"
  ? worktreeConfig.server
  : {};
if (currentServer.deploymentMode === deploymentMode && currentServer.exposure === exposure) {
  process.exit(0);
}

worktreeConfig.server = {
  ...currentServer,
  deploymentMode,
  exposure,
};
if (worktreeConfig.$meta && typeof worktreeConfig.$meta === "object") {
  worktreeConfig.$meta.updatedAt = new Date().toISOString();
}

const temporaryPath = `${worktreeConfigPath}.deployment-mode-${process.pid}`;
try {
  fs.writeFileSync(temporaryPath, `${JSON.stringify(worktreeConfig, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporaryPath, worktreeConfigPath);
} finally {
  fs.rmSync(temporaryPath, { force: true });
}
console.error(`Reconciled isolated Paperclip worktree deployment mode from ${sourceConfigPath}: ${deploymentMode}/${exposure}`);
EOF
}

write_seed_pending_manifest() {
  SEED_MANIFEST_PATH="$seed_manifest_path" \
  SEED_PENDING_MARKER_PATH="$seed_pending_marker_path" \
  SEED_COMPLETE_MARKER_PATH="$seed_complete_marker_path" \
  SOURCE_CONFIG_PATH="$source_config_path" \
  TARGET_INSTANCE_ID="$worktree_instance_id" \
  node <<'EOF'
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const manifestPath = process.env.SEED_MANIFEST_PATH;
const pendingPath = process.env.SEED_PENDING_MARKER_PATH;
const completePath = process.env.SEED_COMPLETE_MARKER_PATH;
const sourceConfigPath = path.resolve(process.env.SOURCE_CONFIG_PATH);
const sourceEnvPath = path.join(path.dirname(sourceConfigPath), ".env");
let sourceInstanceId = path.basename(path.dirname(sourceConfigPath));
if (fs.existsSync(sourceEnvPath)) {
  const match = fs.readFileSync(sourceEnvPath, "utf8").match(/^\s*(?:export\s+)?PAPERCLIP_INSTANCE_ID\s*=\s*["']?([^\s"'#]+)["']?/m);
  if (match?.[1]) sourceInstanceId = match[1];
}
fs.rmSync(completePath, { force: true });
fs.rmSync(pendingPath, { force: true });
const at = new Date().toISOString();
fs.writeFileSync(
  manifestPath,
  `${JSON.stringify({
    version: 2,
    source: {
      instanceId: sourceInstanceId,
      configPath: sourceConfigPath,
    },
    snapshotAt: null,
    seedMode: "minimal",
    migrationRevision: null,
    targetInstanceId: process.env.TARGET_INSTANCE_ID,
    phase: "pending",
    state: "pending",
    attemptId: crypto.randomUUID(),
    startedAt: null,
    finishedAt: null,
    diagnostics: [{ phase: "pending", status: "succeeded", at }],
  }, null, 2)}\n`,
  { mode: 0o600 },
);
EOF
}

write_fallback_worktree_config() {
  # The config dir and instance id are parameterized so a uid-scoped fallback
  # (SUP-14087) can be written under .paperclip/uid-<uid>/ without touching the
  # canonical .paperclip/config.json. Defaults preserve the canonical behavior.
  local config_dir="${1:-$paperclip_dir}"
  local instance_id="${2:-$worktree_instance_id}"
  WORKTREE_NAME="$worktree_name" \
  BASE_CWD="$base_cwd" \
  WORKTREE_CWD="$worktree_cwd" \
  PAPERCLIP_DIR="$config_dir" \
  SOURCE_CONFIG_PATH="$source_config_path" \
  SOURCE_ENV_PATH="$source_env_path" \
  WORKTREE_INSTANCE_ID="$instance_id" \
  PAPERCLIP_WORKTREES_DIR="${PAPERCLIP_WORKTREES_DIR:-}" \
  node <<'EOF'
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");

function expandHomePrefix(value) {
  if (!value) return value;
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.resolve(os.homedir(), value.slice(2));
  return value;
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseEnvFile(contents) {
  const entries = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = rawLine.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    const value = rawValue.trim();
    if (!value) {
      entries[key] = "";
      continue;
    }
    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      entries[key] = value.slice(1, -1);
      continue;
    }
    entries[key] = value.replace(/\s+#.*$/, "").trim();
  }
  return entries;
}

async function findAvailablePort(preferredPort, reserved = new Set()) {
  const startPort = Number.isFinite(preferredPort) && preferredPort > 0 ? Math.trunc(preferredPort) : 0;
  if (startPort > 0) {
    for (let port = startPort; port < startPort + 100; port += 1) {
      if (reserved.has(port)) continue;
      const available = await new Promise((resolve) => {
        const server = net.createServer();
        server.unref();
        server.once("error", () => resolve(false));
        server.listen(port, "127.0.0.1", () => {
          server.close(() => resolve(true));
        });
      });
      if (available) return port;
    }
  }

  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate a port.")));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function isLoopbackHost(hostname) {
  const value = hostname.trim().toLowerCase();
  return value === "127.0.0.1" || value === "localhost" || value === "::1";
}

function rewriteLocalUrlPort(rawUrl, port) {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (!isLoopbackHost(parsed.hostname)) return rawUrl;
    parsed.port = String(port);
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function resolveRuntimeLikePath(value, configPath) {
  const expanded = expandHomePrefix(value);
  if (path.isAbsolute(expanded)) return expanded;
  return path.resolve(path.dirname(configPath), expanded);
}

async function main() {
  const worktreeName = process.env.WORKTREE_NAME;
  const paperclipDir = process.env.PAPERCLIP_DIR;
  const sourceConfigPath = process.env.SOURCE_CONFIG_PATH;
  const sourceEnvPath = process.env.SOURCE_ENV_PATH;
  const worktreeHome = path.resolve(expandHomePrefix(nonEmpty(process.env.PAPERCLIP_WORKTREES_DIR) ?? "~/.paperclip-worktrees"));
  const instanceId = process.env.WORKTREE_INSTANCE_ID;
  if (!/^[A-Za-z0-9_-]+$/.test(instanceId ?? "")) {
    throw new Error("WORKTREE_INSTANCE_ID is missing or unsafe");
  }
  const instanceRoot = path.resolve(worktreeHome, "instances", instanceId);
  const configPath = path.resolve(paperclipDir, "config.json");
  const envPath = path.resolve(paperclipDir, ".env");

  let sourceConfig = null;
  if (sourceConfigPath && fs.existsSync(sourceConfigPath)) {
    sourceConfig = JSON.parse(fs.readFileSync(sourceConfigPath, "utf8"));
  }

  const sourceEnvEntries =
    sourceEnvPath && fs.existsSync(sourceEnvPath)
      ? parseEnvFile(fs.readFileSync(sourceEnvPath, "utf8"))
      : {};

  const preferredServerPort = Number(sourceConfig?.server?.port ?? 3101) + 1;
  const serverPort = await findAvailablePort(preferredServerPort);
  const preferredDbPort = Number(sourceConfig?.database?.embeddedPostgresPort ?? 54329) + 1;
  const databasePort = await findAvailablePort(preferredDbPort, new Set([serverPort]));

  fs.rmSync(configPath, { force: true });
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.mkdirSync(instanceRoot, { recursive: true });

  const authPublicBaseUrl = rewriteLocalUrlPort(sourceConfig?.auth?.publicBaseUrl, serverPort);
  const targetConfig = {
    $meta: {
      version: 1,
      updatedAt: new Date().toISOString(),
      source: "configure",
    },
    ...(sourceConfig?.llm ? { llm: sourceConfig.llm } : {}),
    database: {
      mode: "embedded-postgres",
      embeddedPostgresDataDir: path.resolve(instanceRoot, "db"),
      embeddedPostgresPort: databasePort,
      backup: {
        enabled: sourceConfig?.database?.backup?.enabled ?? true,
        intervalMinutes: sourceConfig?.database?.backup?.intervalMinutes ?? 60,
        retentionDays: sourceConfig?.database?.backup?.retentionDays ?? 30,
        dir: path.resolve(instanceRoot, "data", "backups"),
      },
    },
    logging: {
      mode: sourceConfig?.logging?.mode ?? "file",
      logDir: path.resolve(instanceRoot, "logs"),
    },
    server: {
      deploymentMode: sourceConfig?.server?.deploymentMode ?? "local_trusted",
      exposure: sourceConfig?.server?.exposure ?? "private",
      ...(sourceConfig?.server?.bind ? { bind: sourceConfig.server.bind } : {}),
      ...(sourceConfig?.server?.customBindHost ? { customBindHost: sourceConfig.server.customBindHost } : {}),
      host: sourceConfig?.server?.host ?? "127.0.0.1",
      port: serverPort,
      allowedHostnames: sourceConfig?.server?.allowedHostnames ?? [],
      serveUi: sourceConfig?.server?.serveUi ?? true,
    },
    auth: {
      baseUrlMode: sourceConfig?.auth?.baseUrlMode ?? "auto",
      ...(authPublicBaseUrl ? { publicBaseUrl: authPublicBaseUrl } : {}),
      disableSignUp: sourceConfig?.auth?.disableSignUp ?? false,
    },
    storage: {
      provider: sourceConfig?.storage?.provider ?? "local_disk",
      localDisk: {
        baseDir: path.resolve(instanceRoot, "data", "storage"),
      },
      s3: {
        bucket: sourceConfig?.storage?.s3?.bucket ?? "paperclip",
        region: sourceConfig?.storage?.s3?.region ?? "us-east-1",
        endpoint: sourceConfig?.storage?.s3?.endpoint,
        prefix: sourceConfig?.storage?.s3?.prefix ?? "",
        forcePathStyle: sourceConfig?.storage?.s3?.forcePathStyle ?? false,
      },
    },
    secrets: {
      provider: sourceConfig?.secrets?.provider ?? "local_encrypted",
      strictMode: sourceConfig?.secrets?.strictMode ?? false,
      localEncrypted: {
        keyFilePath: path.resolve(instanceRoot, "secrets", "master.key"),
      },
    },
  };

  fs.writeFileSync(configPath, `${JSON.stringify(targetConfig, null, 2)}\n`, { mode: 0o600 });

  const inlineMasterKey = nonEmpty(sourceEnvEntries.PAPERCLIP_SECRETS_MASTER_KEY);
  if (inlineMasterKey) {
    fs.mkdirSync(path.resolve(instanceRoot, "secrets"), { recursive: true });
    fs.writeFileSync(targetConfig.secrets.localEncrypted.keyFilePath, inlineMasterKey, {
      encoding: "utf8",
      mode: 0o600,
    });
  } else {
    const sourceKeyFilePath = nonEmpty(sourceEnvEntries.PAPERCLIP_SECRETS_MASTER_KEY_FILE)
      ? resolveRuntimeLikePath(sourceEnvEntries.PAPERCLIP_SECRETS_MASTER_KEY_FILE, sourceConfigPath)
      : nonEmpty(sourceConfig?.secrets?.localEncrypted?.keyFilePath)
        ? resolveRuntimeLikePath(sourceConfig.secrets.localEncrypted.keyFilePath, sourceConfigPath)
        : null;

    if (sourceKeyFilePath && fs.existsSync(sourceKeyFilePath)) {
      fs.mkdirSync(path.resolve(instanceRoot, "secrets"), { recursive: true });
      fs.copyFileSync(sourceKeyFilePath, targetConfig.secrets.localEncrypted.keyFilePath);
      fs.chmodSync(targetConfig.secrets.localEncrypted.keyFilePath, 0o600);
    }
  }

  const envLines = [
    "PAPERCLIP_HOME=" + JSON.stringify(worktreeHome),
    "PAPERCLIP_INSTANCE_ID=" + JSON.stringify(instanceId),
    "PAPERCLIP_CONFIG=" + JSON.stringify(configPath),
    "PAPERCLIP_CONTEXT=" + JSON.stringify(path.resolve(worktreeHome, "context.json")),
    "PAPERCLIP_IN_WORKTREE=true",
    "PAPERCLIP_WORKTREE_NAME=" + JSON.stringify(worktreeName),
  ];

  // Secrets that must be carried over from the source instance so the worktree's
  // dev server behaves like the real one. PAPERCLIP_TOOL_ACTION_SIGNING_SECRET is
  // required for signed tool-gateway approvals (ask-first MCP policies); without
  // it the first gated POST /tool-gateway/tools/call returns Internal server error.
  // BETTER_AUTH_SECRET keeps auth tokens compatible across the source/worktree pair.
  const propagatedSecretKeys = [
    "PAPERCLIP_AGENT_JWT_SECRET",
    "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET",
    "BETTER_AUTH_SECRET",
  ];
  for (const key of propagatedSecretKeys) {
    const value = nonEmpty(sourceEnvEntries[key]);
    if (value) {
      envLines.push(key + "=" + JSON.stringify(value));
    }
  }

  // Per-worktree decision-signing key (SUP-22126): generated here, never copied
  // from the source instance — the production key signs control-plane decision
  // records and must not exist inside an isolated worktree. A valid value in the
  // existing env file survives this rewrite, so a fallback re-write does not
  // rotate the worktree's decision signatures. Mirrors MIN_SECRET_LENGTH in
  // server/src/services/decision-signing.ts.
  const DECISION_SIGNING_MIN_LENGTH = 32;
  const existingWorktreeEnvEntries = fs.existsSync(envPath)
    ? parseEnvFile(fs.readFileSync(envPath, "utf8"))
    : {};
  const existingDecisionSigningSecret = nonEmpty(existingWorktreeEnvEntries.PAPERCLIP_DECISION_SIGNING_SECRET);
  const decisionSigningSecret =
    existingDecisionSigningSecret && existingDecisionSigningSecret.length >= DECISION_SIGNING_MIN_LENGTH
      ? existingDecisionSigningSecret
      : crypto.randomBytes(32).toString("hex");
  envLines.push("PAPERCLIP_DECISION_SIGNING_SECRET=" + JSON.stringify(decisionSigningSecret));

  fs.writeFileSync(envPath, `${envLines.join("\n")}\n`, { mode: 0o600 });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
EOF
}

# SUP-14087: the top-level worktree config belongs to another uid. Regenerating
# in place is not an option: `worktree init --force` unlinks the other uid's
# config/env/seed marker/instance data and then re-copies git hooks it cannot
# overwrite (EPERM on cross-uid-owned files), leaving both uids stranded.
# Instead, write a uid-scoped config under .paperclip/uid-<uid>/ pointing at a
# uid-scoped instance root in the shared worktree pool, so each uid keeps its
# own config, env, seed marker, and instance data without ever touching the
# other's files.
provision_uid_scoped_worktree_config() {
  local other_uid="$1"
  local current_uid scoped_dir scoped_instance_id
  current_uid="$(id -u)"
  scoped_dir="$paperclip_dir/uid-${current_uid}"
  scoped_instance_id="${worktree_instance_id}-uid-${current_uid}"

  echo "provision-worktree: cross-uid worktree config: $worktree_config_path is owned by uid $other_uid but this provision runs as uid $current_uid. The config is not stale; it belongs to another uid. Provisioning a uid-scoped config at $scoped_dir instead of regenerating in place." >&2

  if [[ -e "$scoped_dir/config.json" && -e "$scoped_dir/.env" ]]; then
    if existing_worktree_config_is_usable "$scoped_dir/config.json" "$scoped_dir/.env" "$scoped_instance_id"; then
      echo "Reusing existing uid-scoped isolated Paperclip worktree config at $scoped_dir/config.json" >&2
      seed_pending_marker_path="$scoped_dir/seed-pending"
      seed_complete_marker_path="$scoped_dir/seed-complete"
      return 0
    fi
    echo "Existing uid-scoped Paperclip worktree config at $scoped_dir/config.json is stale for this host; regenerating." >&2
  fi

  if ! mkdir -p "$scoped_dir"; then
    echo "provision-worktree: cross-uid worktree config at $worktree_config_path is owned by uid $other_uid and uid $current_uid cannot create $scoped_dir, so a uid-scoped config cannot be provisioned. This is not a stale config; provision as uid $other_uid instead, or make $paperclip_dir writable by uid $current_uid." >&2
    return 1
  fi

  write_fallback_worktree_config "$scoped_dir" "$scoped_instance_id"

  seed_pending_marker_path="$scoped_dir/seed-pending"
  seed_complete_marker_path="$scoped_dir/seed-complete"
}

# SUP-14087: a config or env owned by another uid is NOT "stale for this host".
# Stat ownership before anything else so the cross-uid case gets its own
# diagnostic and its own repair (a uid-scoped config) instead of falling into
# the regenerate path, which would clobber and then EPERM on the other uid's
# files.
worktree_config_other_uid=""
current_provision_uid="$(id -u)"
for worktree_state_path in "$worktree_config_path" "$worktree_env_path"; do
  if [[ -e "$worktree_state_path" ]]; then
    worktree_state_owner="$(path_owner_uid "$worktree_state_path")"
    if [[ -n "$worktree_state_owner" && "$worktree_state_owner" != "$current_provision_uid" ]]; then
      worktree_config_other_uid="$worktree_state_owner"
      break
    fi
  fi
done

if [[ -n "$worktree_config_other_uid" ]]; then
  provision_uid_scoped_worktree_config "$worktree_config_other_uid" || exit 1
  created_worktree_config=1
elif [[ -e "$worktree_config_path" && -e "$worktree_env_path" ]] && existing_worktree_config_is_usable; then
  echo "Reusing existing isolated Paperclip worktree config at $worktree_config_path" >&2
else
  if [[ -e "$worktree_config_path" || -e "$worktree_env_path" ]]; then
    echo "Existing isolated Paperclip worktree config is stale for this host; regenerating." >&2
  fi
  if paperclipai_command_available; then
    if run_isolated_worktree_init; then
      :
    else
      init_exit_code=$?
      if [[ "$init_exit_code" -eq 127 ]]; then
        # Every CLI candidate was unusable (e.g. an unhealthy base install that
        # the repair could not fix); degrade instead of stranding the run.
        echo "No usable paperclipai CLI found; writing isolated fallback config without DB seeding." >&2
        write_fallback_worktree_config
      else
        # A CLI that ran and failed signals a real problem; do not paper over
        # it with an unseeded fallback config.
        echo "paperclipai worktree init failed (exit $init_exit_code); failing provisioning instead of writing an unseeded fallback config." >&2
        exit "$init_exit_code"
      fi
    fi
  else
    echo "paperclipai worktree init unavailable; writing isolated fallback config without DB seeding." >&2
    write_fallback_worktree_config
  fi
  created_worktree_config=1
fi

# The target config can predate a deployment-mode change on the registered
# source, and older/fallback CLI writers may default this field independently.
# Reconcile it after either create or reuse so the final guest config always
# carries the source's deployment/auth contract without replacing its database.
# With no on-disk source there is nothing to inherit, so skip it and let the
# freshly written isolated config keep its own defaults.
if [[ "$have_source_config" -eq 1 ]]; then
  reconcile_worktree_deployment_mode
fi

if [[ "$have_source_config" -eq 1 && "$created_worktree_config" -eq 1 && ! -e "$seed_manifest_path" && ! -e "$seed_pending_marker_path" && ! -e "$seed_complete_marker_path" ]]; then
  write_seed_pending_manifest
fi

list_base_node_modules_paths() {
  cd "$base_cwd" &&
    find . \
      -mindepth 1 \
      -maxdepth 4 \
      -type d \
      -name node_modules \
      ! -path './.git/*' \
      ! -path './.paperclip/*' \
      | sed 's#^\./##'
}

compute_pnpm_install_fingerprint() {
  WORKTREE_CWD="$worktree_cwd" node <<'EOF'
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = process.env.WORKTREE_CWD;
const ignoredDirs = new Set([".git", ".paperclip", "node_modules", "dist", "storybook-static"]);
const files = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignoredDirs.has(entry.name)) continue;

    const absolutePath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(absolutePath);
      continue;
    }

    if (
      entry.isFile()
      && (entry.name === "package.json" || entry.name === "pnpm-lock.yaml" || entry.name === "pnpm-workspace.yaml")
    ) {
      files.push(absolutePath);
    }
  }
}

walk(root);
// package.json is the pnpm 9 patch manifest for this repository. Hash the
// declared paths, including non-.patch filenames and patches outside patches/.
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
for (const patch of Object.values(manifest.pnpm?.patchedDependencies ?? {})) {
  if (typeof patch !== "string") throw new Error("Invalid pnpm patch path");
  const file = path.resolve(root, patch);
  if (!files.includes(file)) files.push(file);
}
files.sort((left, right) => path.relative(root, left).localeCompare(path.relative(root, right)));

const hash = crypto.createHash("sha256");
for (const file of files) {
  const relativePath = path.relative(root, file).replaceAll(path.sep, "/");
  hash.update(relativePath);
  hash.update("\0");
  hash.update(fs.readFileSync(file));
  hash.update("\0");
}

process.stdout.write(hash.digest("hex"));
EOF
}

if [[ -f "$worktree_cwd/package.json" && -f "$worktree_cwd/pnpm-lock.yaml" ]]; then
  needs_install=0
  install_fingerprint_path="$paperclip_dir/pnpm-install-fingerprint"
  current_install_fingerprint="$(compute_pnpm_install_fingerprint)"
  previous_install_fingerprint=""
  if [[ -f "$install_fingerprint_path" ]]; then
    previous_install_fingerprint="$(cat "$install_fingerprint_path")"
  fi

  # SUP-19074: any process at the agent uid can read the environment of any
  # other (/proc/<pid>/environ needs only the same uid), and this script's
  # environment is a copy of the server's, secrets master key included. So the
  # two shim calls below never inherit it: the drop-uid probe gets PATH alone,
  # and the install gets this allowlist, each entry something the install needs:
  #   PATH, HOME                  find pnpm, node, corepack and the toolchain;
  #                               HOME locates .npmrc and the default caches
  #   NODE_ENV, CI                what pnpm installs and whether it may prompt
  #   npm_config_*, NPM_CONFIG_*  pnpm settings (store dir, registry, proxy),
  #                               minus the two parent-instance origin flags
  #                               that sanitizeRuntimeServiceBaseEnv drops too
  #   COREPACK_*                  which pnpm corepack runs and where it caches
  #   PNPM_HOME, XDG_*_HOME       pnpm derives its store path from these; a
  #                               different store makes pnpm prompt to purge
  #                               node_modules, which hangs without a tty
  #   *_PROXY, *_proxy            registry access through an egress proxy
  #   NODE_EXTRA_CA_CERTS,        TLS trust for the registry and git-hosted
  #   SSL_CERT_FILE, SSL_CERT_DIR dependencies behind a private CA
  #   LANG, LC_*                  locale for native builds (node-gyp)
  #   PAPERCLIP_WORKSPACE_*       the workspace this install is for (no secret)
  # NODE_OPTIONS is set explicitly at the call. Everything else stays out: every
  # other PAPERCLIP_* (master key, signing secrets, API URL and keys), server
  # credentials (GH_TOKEN, DATABASE_URL, provider keys), the server's GIT_*
  # config, and TMPDIR, which the setuid shim's libc drops anyway.
  build_agent_install_env() {
    local name
    agent_install_env=()
    while IFS= read -r name; do
      case "$name" in
        npm_config_tailscale_auth | npm_config_authenticated_private) ;;
        PATH | HOME | NODE_ENV | CI | LANG | LC_* | \
          npm_config_* | NPM_CONFIG_* | COREPACK_* | PNPM_HOME | \
          XDG_DATA_HOME | XDG_CACHE_HOME | XDG_CONFIG_HOME | XDG_STATE_HOME | \
          HTTP_PROXY | HTTPS_PROXY | NO_PROXY | ALL_PROXY | \
          http_proxy | https_proxy | no_proxy | all_proxy | \
          NODE_EXTRA_CA_CERTS | SSL_CERT_FILE | SSL_CERT_DIR | \
          PAPERCLIP_WORKSPACE_*)
          agent_install_env+=("$name=${!name-}")
          ;;
      esac
    done < <(compgen -e)
  }

  # SUP-16336: the worktree's node_modules is consumed by the agent uid (M1:
  # 1001), but provisioning has run pnpm install at the server uid (1000),
  # leaving bin targets owned by 1000 that the agent's pnpm install cannot
  # chmod (EPERM in linkBin). Run the worktree install through the agent setuid
  # shim so the tree is materialized by the uid that will chmod its bins. The
  # shim's target uid is fixed at compile time; discover it rather than trusting
  # a caller-supplied value. When no shim is available, or we already run at the
  # drop uid, fall back to the current-uid install exactly as before.
  agent_spawn_shim="/usr/local/sbin/paperclip-spawn-agent"
  pnpm_install_uid="$current_provision_uid"
  use_agent_shim=0
  if [[ -x "$agent_spawn_shim" ]]; then
    shim_drop_uid="$(env -i PATH="$PATH" "$agent_spawn_shim" id -u 2>/dev/null || true)"
    if [[ -n "$shim_drop_uid" && "$shim_drop_uid" != "$current_provision_uid" ]]; then
      use_agent_shim=1
      pnpm_install_uid="$shim_drop_uid"
    fi
  fi

  # SUP-16336: only enumerate the base checkout's node_modules paths when the
  # worktree does not already hold a populated pnpm tree. A populated tree's
  # virtual-store paths are keyed to the branch's own lockfile, so comparing
  # them against the base ref's paths false-positives on any branch whose
  # dependencies differ from the base ref and forces a full reinstall
  # (re-materialization) on every dispatch. The manifest fingerprint below is
  # the correct signal once a tree exists.
  worktree_tree_populated=0
  if [[ -d "$worktree_cwd/node_modules" && ! -L "$worktree_cwd/node_modules" && -f "$worktree_cwd/node_modules/.modules.yaml" ]]; then
    worktree_tree_populated=1
  fi
  if [[ "$worktree_tree_populated" -eq 0 ]]; then
    while IFS= read -r relative_path; do
      [[ -n "$relative_path" ]] || continue
      target_path="$worktree_cwd/$relative_path"

      if [[ -L "$target_path" || ! -e "$target_path" ]]; then
        needs_install=1
        break
      fi
    done < <(list_base_node_modules_paths)
  fi

  if [[ "$needs_install" -eq 0 && "$current_install_fingerprint" != "$previous_install_fingerprint" ]]; then
    needs_install=1
  fi

  # SUP-14087 / SUP-16336: a shared worktree node_modules tree that the
  # installing uid cannot relink dies with EPERM mid-flight and leaves a
  # partially rewritten tree. This check is independent of the fingerprint:
  # a tree owned by the wrong uid must be rebuilt even when the manifests are
  # unchanged, otherwise the agent's own pnpm install still EPERMs on the
  # foreign bin targets. When we own the tree but the install will run as a
  # different uid, clear it so the install recreates it owned by that uid;
  # when a third uid owns it, refuse instead of corrupting shared state. A
  # symlink is safe to replace (the install would create a fresh tree), so
  # only a real directory is gated.
  if [[ -d "$worktree_cwd/node_modules" && ! -L "$worktree_cwd/node_modules" ]]; then
    node_modules_owner_uid="$(path_owner_uid "$worktree_cwd/node_modules")"
    if [[ -n "$node_modules_owner_uid" && "$node_modules_owner_uid" != "$pnpm_install_uid" ]]; then
      if [[ "$node_modules_owner_uid" == "$current_provision_uid" ]]; then
        echo "provision-worktree: clearing worktree node_modules owned by uid $node_modules_owner_uid so the install runs as uid $pnpm_install_uid and materializes it owned by that uid (SUP-16336)." >&2
        rm -rf "$worktree_cwd/node_modules"
        needs_install=1
      else
        echo "provision-worktree: cross-uid worktree node_modules: $worktree_cwd/node_modules is owned by uid $node_modules_owner_uid but the install will run as uid $pnpm_install_uid. Skipping pnpm install to avoid EPERM on uid ${node_modules_owner_uid}-owned bins and a partially rewritten tree; the shared install is left as uid $node_modules_owner_uid last left it. Refresh dependencies for this branch by provisioning as uid $node_modules_owner_uid." >&2
        needs_install=0
      fi
    fi
  fi

  if [[ "$needs_install" -eq 1 ]]; then
    backup_suffix=".paperclip-backup-${BASHPID:-$$}"
    moved_symlink_paths=()

    while IFS= read -r relative_path; do
      [[ -n "$relative_path" ]] || continue
      target_path="$worktree_cwd/$relative_path"
      if [[ -L "$target_path" ]]; then
        backup_path="${target_path}${backup_suffix}"
        rm -rf "$backup_path"
        mv "$target_path" "$backup_path"
        moved_symlink_paths+=("$relative_path")
      fi
    done < <(list_base_node_modules_paths)

    restore_moved_symlinks() {
      local relative_path target_path backup_path
      [[ ${#moved_symlink_paths[@]} -gt 0 ]] || return 0
      for relative_path in "${moved_symlink_paths[@]}"; do
        target_path="$worktree_cwd/$relative_path"
        backup_path="${target_path}${backup_suffix}"
        [[ -L "$backup_path" ]] || continue
        rm -rf "$target_path"
        mv "$backup_path" "$target_path"
      done
    }

    cleanup_moved_symlinks() {
      local relative_path target_path backup_path
      [[ ${#moved_symlink_paths[@]} -gt 0 ]] || return 0
      for relative_path in "${moved_symlink_paths[@]}"; do
        target_path="$worktree_cwd/$relative_path"
        backup_path="${target_path}${backup_suffix}"
        [[ -L "$backup_path" ]] && rm "$backup_path"
      done
    }

    run_pnpm_install() {
      local stdout_path stderr_path
      stdout_path="$(mktemp)"
      stderr_path="$(mktemp)"

      # SUP-12984: take the install status from `|| exit_code=$?`, not from `$?` after
      # the `fi`. A bash `if` whose condition fails and which has no `else` branch exits
      # 0, so the post-`fi` read always yielded 0: an install failure that was NOT a
      # lockfile mismatch (registry 404, EACCES, missing peer) propagated as success,
      # and provisioning reported exit 0 with no node_modules installed.
      local exit_code=0
      (
        cd "$worktree_cwd"
        # pnpm 9.15.4 calls the deprecated url.parse() in toNerfDart on every
        # install. Node 24 reports that call as DEP0169. Remove this flag
        # when the pinned pnpm no longer calls url.parse() in that path.
        # SUP-16336: when use_agent_shim is set, run pnpm through the agent
        # setuid shim so node_modules is materialized owned by the agent uid
        # that will later chmod its bins; otherwise run pnpm at the current uid.
        # SUP-19074: the shim install starts from build_agent_install_env only.
        if [[ "$use_agent_shim" -eq 1 ]]; then
          build_agent_install_env
          env -i ${agent_install_env[@]+"${agent_install_env[@]}"} \
            NODE_OPTIONS="${NODE_OPTIONS:-} --disable-warning=DEP0169" "$agent_spawn_shim" pnpm install --prod=false "$@"
        else
          NODE_OPTIONS="${NODE_OPTIONS:-} --disable-warning=DEP0169" pnpm install --prod=false "$@"
        fi
      ) >"$stdout_path" 2>"$stderr_path" || exit_code=$?

      cat "$stdout_path"
      cat "$stderr_path" >&2

      if [[ "$exit_code" -eq 0 ]]; then
        rm -f "$stdout_path" "$stderr_path"
        return 0
      fi

      # SUP-12984: pnpm reports "the committed lockfile disagrees with this branch's
      # manifests" under two different codes. A changed dependency version yields
      # ERR_PNPM_OUTDATED_LOCKFILE; a changed pnpm setting inside package.json
      # (overrides, patchedDependencies, packageExtensions) yields
      # ERR_PNPM_LOCKFILE_CONFIG_MISMATCH. Both mean the lockfile has not been
      # regenerated for this branch, and the same --no-frozen-lockfile retry clears
      # both -- but only the first was matched, so an overrides-only branch
      # (SUP-12943) failed provisioning outright and no agent run could launch.
      # Upstream #13093 reached the same two-code match from the other direction;
      # the alternation below is the same set, spelled out.
      if grep -qE "ERR_PNPM_OUTDATED_LOCKFILE|ERR_PNPM_LOCKFILE_CONFIG_MISMATCH" "$stdout_path" "$stderr_path"; then
        rm -f "$stdout_path" "$stderr_path"
        return 90
      fi

      rm -f "$stdout_path" "$stderr_path"
      return "$exit_code"
    }

    if run_pnpm_install --frozen-lockfile; then
      :
    else
      install_exit_code=$?
      if [[ "$install_exit_code" -eq 90 ]]; then
        echo "pnpm-lock.yaml does not match this branch's manifests in this execution workspace; retrying install without --frozen-lockfile." >&2
        run_pnpm_install --no-frozen-lockfile || {
          restore_moved_symlinks
          exit 1
        }
      else
        restore_moved_symlinks
        exit "$install_exit_code"
      fi
    fi

    cleanup_moved_symlinks
    current_install_fingerprint="$(compute_pnpm_install_fingerprint)"
    printf '%s\n' "$current_install_fingerprint" >"$install_fingerprint_path"
  fi

  exit 0
fi

while IFS= read -r relative_path; do
  [[ -n "$relative_path" ]] || continue
  source_path="$base_cwd/$relative_path"
  target_path="$worktree_cwd/$relative_path"

  [[ -d "$source_path" ]] || continue
  [[ -e "$target_path" || -L "$target_path" ]] && continue

  mkdir -p "$(dirname "$target_path")"
  ln -s "$source_path" "$target_path"
done < <(
  list_base_node_modules_paths
)
