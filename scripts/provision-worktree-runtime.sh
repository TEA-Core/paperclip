#!/usr/bin/env bash
# Keep this script compatible with macOS's system Bash 3.2.
set -euo pipefail

base_cwd="${PAPERCLIP_WORKSPACE_BASE_CWD:?PAPERCLIP_WORKSPACE_BASE_CWD is required}"
worktree_cwd="${PAPERCLIP_WORKSPACE_CWD:?PAPERCLIP_WORKSPACE_CWD is required}"
paperclip_home="${PAPERCLIP_HOME:-$HOME/.paperclip}"
paperclip_instance_id="${PAPERCLIP_INSTANCE_ID:-default}"
paperclip_dir="$worktree_cwd/.paperclip"

# SUP-14087: on a cross-uid worktree the canonical config/env/seed state belongs
# to another uid and is 0o600. Provisioning writes a uid-scoped state dir under
# .paperclip/uid-<uid>/ for exactly that case; resolve it first by the run uid so
# this run only ever touches its own state dir. Every path below is derived after
# the redirect -- the seed manifest is part of that state, so a scoped run must
# read and write its own manifest, not the canonical one.
current_runtime_uid="$(id -u)"
if [[ -e "$paperclip_dir/uid-${current_runtime_uid}/.env" ]]; then
  paperclip_dir="$paperclip_dir/uid-${current_runtime_uid}"
fi

worktree_config_path="$paperclip_dir/config.json"
seed_manifest_path="$paperclip_dir/seed-manifest.json"
seed_skip_marker_path="$paperclip_dir/seed-skip-no-source"
seed_empty_path="$paperclip_dir/seed-empty"

if [[ ! -d "$base_cwd" ]]; then
  echo "Base workspace does not exist: $base_cwd" >&2
  exit 1
fi

if [[ ! -d "$worktree_cwd" ]]; then
  echo "Derived worktree does not exist: $worktree_cwd" >&2
  exit 1
fi

if [[ -e "$seed_empty_path" ]]; then
  echo "Worktree instance is explicitly empty; automatic database copying is disabled." >&2
  exit 0
fi

# The seed manifest is validated by the shared bounded reader and validator, not
# by a shell-local predicate. The checker never follows links or blocks on a
# FIFO; a refused manifest (legacy-unsafe minimal-no-secrets, a v3
# initialization manifest not verified for this worktree instance and schema,
# malformed or non-regular input) is a fast error with no automatic reseed and
# no parent fallback. A verified v3 fresh initialization reports `verified`, so
# it is never seeded from a parent. It runs unconditionally: a pathname test
# cannot see a manifest inside a state dir this user cannot search, and the
# checker reports a missing manifest as `absent` itself.
manifest_check_script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/worktree-state-manifest-check.mjs"
if ! seed_manifest_state="$(node "$manifest_check_script" "$seed_manifest_path")"; then
  echo "Worktree seed manifest was refused; not provisioning or reseeding this worktree: $seed_manifest_path" >&2
  exit 1
fi
if [[ "$seed_manifest_state" == "verified" ]]; then
  echo "Worktree database has a verified seed manifest; skipping runtime provisioning." >&2
  exit 0
fi

# SUP-15609: an intentional no-source skip is recorded as durable evidence that
# the worktree has nothing to seed. Re-dispatches must fast-exit on it instead of
# re-deriving the (still missing) source. The marker counts only when no
# manifest exists, as in the control plane's seed evidence: an incomplete
# manifest never fast-exits on it.
if [[ "$seed_manifest_state" == "absent" && -e "$seed_skip_marker_path" ]]; then
  echo "Worktree recorded a no-source seed skip; nothing to seed." >&2
  exit 0
fi

if [[ ! -f "$worktree_config_path" ]]; then
  initial_provision_script="$base_cwd/scripts/provision-worktree.sh"
  if [[ ! -f "$initial_provision_script" ]]; then
    echo "Worktree config does not exist and the built-in provision script is unavailable: $worktree_config_path" >&2
    exit 1
  fi
  echo "Worktree config is missing; running the built-in worktree provisioner before database seeding." >&2
  (
    cd "$worktree_cwd" &&
      bash "$initial_provision_script"
  )
fi

if [[ ! -f "$worktree_config_path" ]]; then
  echo "Worktree config still does not exist after built-in provisioning: $worktree_config_path" >&2
  exit 1
fi

# The CLI derives the source from PAPERCLIP_WORKSPACE_BASE_CWD, which the control
# plane injects from the registered project-workspace row. A base workspace that is
# a plain checkout carries no instance config of its own, so name the control plane's
# own registered instance config explicitly. The seed manifest stays diagnostic
# evidence only and must never choose the clone source.
if [[ -L "$base_cwd/.paperclip" && ! -d "$base_cwd/.paperclip" ]]; then
  echo "Registered base project workspace .paperclip is a broken symlink: $base_cwd/.paperclip" >&2
  exit 1
fi
# The marker is written through the shared atomic state-file writer, which
# refuses a linked state directory and replaces a linked marker without writing
# through it. It is recorded only when no manifest exists: an existing manifest
# (pending, running, failed, or partial) is evidence and is never deleted, moved,
# or covered by a skip marker. A marker is seed evidence only where no manifest
# exists, so one that lands beside a concurrently written manifest is ignored.
write_seed_skip_marker() {
  if [[ "$seed_manifest_state" != "absent" ]]; then
    echo "An $seed_manifest_state seed manifest exists at $seed_manifest_path; it is kept as evidence and no seed skip is recorded." >&2
    return 0
  fi
  node "$(dirname "$manifest_check_script")/worktree-seed-skip-marker-write.mjs" \
    "$seed_skip_marker_path" "$2" "$1"
}

source_config_args=()
if [[ ! -e "$base_cwd/.paperclip/config.json" && ! -L "$base_cwd/.paperclip/config.json" ]]; then
  source_config_path="${PAPERCLIP_CONFIG:-$paperclip_home/instances/$paperclip_instance_id/config.json}"
  if [[ "$source_config_path" == "$worktree_config_path" ]]; then
    if [[ -f "$worktree_config_path" && ! -L "$worktree_config_path" ]] &&
      WORKTREE_CONFIG_PATH="$worktree_config_path" node -e 'const fs = require("node:fs"); const target = process.env.WORKTREE_CONFIG_PATH; const stat = fs.lstatSync(target); if (!stat.isFile() || fs.realpathSync(target) !== target) process.exit(1);'; then
      write_seed_skip_marker "$source_config_path" "source-config-is-target-config"
      echo "The worktree config is the only on-disk config; the self-contained worktree has nothing to seed." >&2
      exit 0
    fi
    source_config_args=(--from-config "$source_config_path")
  else
    if [[ ! -e "$source_config_path" && ! -L "$source_config_path" ]]; then
      write_seed_skip_marker "$source_config_path" "no-on-disk-seed-source"
      echo "No on-disk Paperclip seed source config found; the self-contained worktree has nothing to seed." >&2
      exit 0
    fi
    if [[ -e "$source_config_path" && ! -L "$source_config_path" ]]; then
      source_config_canonical_path="$(SOURCE_CONFIG_PATH="$source_config_path" WORKTREE_CONFIG_PATH="$worktree_config_path" node -e 'const fs = require("node:fs"); const source = fs.realpathSync(process.env.SOURCE_CONFIG_PATH); const targetPath = process.env.WORKTREE_CONFIG_PATH; const target = fs.realpathSync(targetPath); const targetStat = fs.lstatSync(targetPath); if (source === target && targetStat.isFile() && target === targetPath) process.stdout.write("same");')"
      if [[ "$source_config_canonical_path" == "same" ]]; then
        write_seed_skip_marker "$source_config_path" "source-config-is-target-config"
        echo "The worktree config is the only on-disk config; the self-contained worktree has nothing to seed." >&2
        exit 0
      fi
    fi
    source_config_args=(--from-config "$source_config_path")
  fi
fi

base_cli_runner_path="$base_cwd/cli/node_modules/tsx/dist/cli.mjs"
base_cli_entry_path="$base_cwd/cli/src/index.ts"

base_cli_files_present() {
  [[ -f "$base_cli_runner_path" && -f "$base_cli_entry_path" ]]
}

base_cli_healthy() {
  base_cli_files_present || return 1
  (cd "$base_cwd" && node "$base_cli_runner_path" "$base_cli_entry_path" --help >/dev/null 2>&1)
}

repair_base_workspace_install() {
  command -v pnpm >/dev/null 2>&1 || return 1
  [[ -f "$base_cwd/package.json" && -f "$base_cwd/pnpm-lock.yaml" ]] || return 1
  echo "Base workspace CLI at $base_cli_entry_path failed its health check (typically dangling pnpm symlinks after a partial install); repairing with pnpm install in $base_cwd." >&2
  local repair_cmd=(pnpm install --prod=false --force --frozen-lockfile --config.confirmModulesPurge=false)
  # pnpm 9.15.4 calls the deprecated url.parse() in toNerfDart on every
  # install. Node 24 reports that call as DEP0169. Remove this flag when the
  # pinned pnpm no longer calls url.parse() in that path.
  local repair_node_options="${NODE_OPTIONS:-} --disable-warning=DEP0169"
  local repair_lock_dir=""
  if command -v git >/dev/null 2>&1; then
    repair_lock_dir="$(git -C "$base_cwd" rev-parse --absolute-git-dir 2>/dev/null || true)"
  fi
  if [[ ! -d "$repair_lock_dir" && -d "$base_cwd/.git" ]]; then
    repair_lock_dir="$base_cwd/.git"
  fi
  if command -v flock >/dev/null 2>&1 && [[ -d "$repair_lock_dir" ]]; then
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

run_ensure_seeded() {
  if ensure_base_cli_healthy; then
    (
      cd "$worktree_cwd" &&
        node "$base_cli_runner_path" "$base_cli_entry_path" worktree ensure-seeded --config "$worktree_config_path" ${source_config_args[@]+"${source_config_args[@]}"}
    )
    return
  fi

  if command -v pnpm >/dev/null 2>&1 && pnpm paperclipai --help >/dev/null 2>&1; then
    (
      cd "$worktree_cwd" &&
        pnpm paperclipai worktree ensure-seeded --config "$worktree_config_path" ${source_config_args[@]+"${source_config_args[@]}"}
    )
    return
  fi

  if command -v paperclipai >/dev/null 2>&1; then
    (
      cd "$worktree_cwd" &&
        paperclipai worktree ensure-seeded --config "$worktree_config_path" ${source_config_args[@]+"${source_config_args[@]}"}
    )
    return
  fi

  return 127
}

if run_ensure_seeded; then
  exit 0
else
  exit_code=$?
  if [[ "$exit_code" -eq 127 ]]; then
    echo "No usable paperclipai CLI found; cannot seed the worktree database." >&2
  fi
  exit "$exit_code"
fi
