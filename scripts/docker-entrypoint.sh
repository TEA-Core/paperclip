#!/bin/sh
set -e

# Timestamped progress lines make the pre-start phase (container start to
# the first app log line) measurable from the container log alone.
log() {
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) docker-entrypoint.sh: $*"
}

log "starting"

# Capture runtime UID/GID from environment variables, defaulting to 1000
PUID=${USER_UID:-1000}
PGID=${USER_GID:-1000}

# Without root we can neither remap the node user (usermod/groupmod/chown)
# nor switch users (gosu needs CAP_SETUID/CAP_SETGID), so exec directly.
# This covers Kubernetes restricted PodSecurity (runAsNonRoot + runAsUser)
# as well as platforms that assign arbitrary UIDs (e.g. OpenShift); for the
# latter a UID/GID mismatch is unfixable here, so warn instead of letting
# usermod fail cryptically and keep volume-permission issues diagnosable.
if [ "$(id -u)" -ne 0 ]; then
    if [ "$(id -u)" -ne "$PUID" ] || [ "$(id -g)" -ne "$PGID" ]; then
        echo "docker-entrypoint.sh: running unprivileged as $(id -u):$(id -g); cannot remap to requested ${PUID}:${PGID}" >&2
    fi
    umask 002
    log "starting app as $(id -u):$(id -g)"
    exec "$@"
fi

# Adjust the node user's UID/GID if they differ from the runtime request.
#
# FORK DIVERGENCE: upstream #16475 moves the passwd home away during the remap
# so usermod skips the app home, and relies on its recursive ownership repair
# below to re-own the tree. This fork forbids that recursive repair (see the
# block below), so the remap keeps usermod's own re-owning of the home.
if [ "$(id -u node)" -ne "$PUID" ]; then
    echo "Updating node UID to $PUID"
    usermod -o -u "$PUID" node
fi

if [ "$(id -g node)" -ne "$PGID" ]; then
    echo "Updating node GID to $PGID"
    groupmod -o -g "$PGID" node
    usermod -g "$PGID" node
fi

# Ensure the app home is owned by the runtime user BEFORE dropping
# privileges -- not only after a UID/GID remap. A freshly mounted volume
# (Docker named volume, Railway volume, Kubernetes PV) arrives root-owned
# and shadows the image's build-time chown, so with the default UID the old
# remap-only condition dropped privileges onto an unwritable home and the
# server crashed on its first mkdir.
#
# FORK DIVERGENCE -- do not re-adopt upstream's whole-tree repair on merge.
# Upstream probes the WHOLE tree for `! -user node -o ! -group node` and then
# runs `chown -R node:node "$home_dir"`. That is right for a plain volume and
# wrong here, because this fork's PAPERCLIP_HOME deliberately contains:
#
#   - read-only bind mounts (vaults, skills-lib). chown returns non-zero on
#     them and, under `set -e`, kills the entrypoint before the server ever
#     listens -- a total outage, not a degraded boot. Measured 2026-08-15:
#     the deploy of fold-de08d947e never reached /api/health and was rolled
#     back at gate 2 for exactly this reason;
#   - directories group-owned by `agents` (see shared-group-ownership.ts).
#     `chown -R node:node` strips that group fork-wide and silently dismantles
#     shared agent access. The probe trips on those directories in ~5s, so this
#     fires on every boot, not in some rare edge case;
#   - a root-owned shared toolchain (/paperclip/toolchain) that agents read but
#     must NOT be able to write. Chowning it to node makes it agent-writable;
#   - a large host-managed workspaces bind, where a recursive walk is costly.
#
# A freshly mounted volume is empty, so repairing the home root alone is
# sufficient: everything beneath it is created by the server as node. That is
# one stat instead of a full-tree walk, and it touches nothing that the fork
# owns deliberately.
home_dir="${PAPERCLIP_HOME:-/paperclip}"
if [ -d "$home_dir" ] && [ "$(stat -c %u "$home_dir")" != "$(id -u node)" ]; then
    echo "docker-entrypoint.sh: repairing ownership of $home_dir root"
    chown node "$home_dir"
fi

# SUP-15937: keep a run-scoped toolchain install out of the shared home.
#
# Once the agent-uid split is armed, agent runs (uid 1001) have the SAME
# HOME=$home_dir as the server (uid 1000), on a persistent volume. A run that
# bootstraps a toolchain (rustup, in the incident) appends its shell hook --
# `. "<scratch>/cargo/env"` -- to $HOME/.profile. The scratch is reaped when the
# run ends, so the hook outlives its target and aborts EVERY later login shell
# in the container ("cannot open ...: No such file"), taking the server's own
# `sh -l` health checks down with it.
#
# The run env now points CARGO_HOME/RUSTUP_HOME at the run scratch, so the
# toolchain itself stays run-local. This block removes the other half: the
# shared home's login profiles must not be writable by the agent uid, so no run
# can leave a hook behind. A node-owned 0644 profile is readable (so `sh -l`
# still sources it) but not appendable by uid 1001. A fresh home gets an INERT
# node-owned .profile -- deliberately free of any source line, so it can never
# dangle; an existing profile has its CONTENT left exactly as-is (it may hold
# operator-managed settings) and only its owner/mode locked. Only a distinct
# agent uid can be locked out, so this requires the split -- never a recursive
# chown, which this fork forbids on the shared home.
if [ -n "${PAPERCLIP_AGENT_UID:-}" ] && [ -d "$home_dir" ]; then
    shared_profile="${home_dir}/.profile"
    if [ ! -e "$shared_profile" ]; then
        printf '%s\n' \
            '# Managed by paperclip docker-entrypoint.sh (SUP-15937).' \
            '# Agent runs share HOME with the server, so this file is kept free' \
            '# of run-scoped toolchain hooks: a dangling source here aborts every' \
            '# login shell in the container. Run-scoped toolchain homes live in' \
            '# the run scratch and are removed with it.' \
            > "$shared_profile" 2>/dev/null || true
    fi
    for f in "$shared_profile" "${home_dir}/.bash_profile" "${home_dir}/.bashrc" \
        "${home_dir}/.zprofile" "${home_dir}/.zshrc" "${home_dir}/.zshenv"; do
        [ -e "$f" ] || continue
        chown node "$f" 2>/dev/null || true
        chmod 0644 "$f" 2>/dev/null || true
    done
fi

# Root-own the secrets directory so agent runs (uid 1000) can neither read nor
# write it. DAC cannot distinguish the server from agents — both run uid 1000 —
# so the key is handed to the server via the environment (exported below) BEFORE
# privileges drop to node.
install -d -m 0700 -o root -g root /etc/paperclip/secrets

# First-boot key bootstrap: when no key file exists and the operator has
# explicitly opted in via PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION=1, generate
# 32 random bytes base64 as root and write master.key with root:root 0600.
# This runs in the root phase so the write succeeds — the directory is
# root-owned 0700, and uid-1000 agent runs (which share the server's UID)
# cannot create or replace the key themselves. The server's own generation
# path (local-encrypted-provider.ts) is unreachable after the gosu drop
# because the directory is unwritable by uid 1000.
#
# Format must match the provider: randomBytes(32).toString("base64"),
# which decodeMasterKey trims + base64-decodes + requires to be 32 bytes.
# `head -c 32 /dev/urandom | base64` produces the same shape.
if [ ! -f /etc/paperclip/secrets/master.key ] && [ "${PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION:-0}" = "1" ] && [ -z "${PAPERCLIP_SECRETS_MASTER_KEY:-}" ]; then
    head -c 32 /dev/urandom | base64 > /etc/paperclip/secrets/master.key
    chown root:root /etc/paperclip/secrets/master.key
    chmod 0600 /etc/paperclip/secrets/master.key
fi

if [ -z "${PAPERCLIP_SECRETS_MASTER_KEY:-}" ] && [ -f /etc/paperclip/secrets/master.key ]; then
    chown root:root /etc/paperclip/secrets/master.key
    chmod 0600 /etc/paperclip/secrets/master.key
    # Hand the master key to the server before the gosu drop. NEVER echo it;
    # this entrypoint must never run under `set -x`.
    PAPERCLIP_SECRETS_MASTER_KEY="$(cat /etc/paperclip/secrets/master.key)"
    export PAPERCLIP_SECRETS_MASTER_KEY
elif [ -n "${PAPERCLIP_SECRETS_MASTER_KEY:-}" ] && [ -f /etc/paperclip/secrets/master.key ]; then
    env_fp="$(printf '%s' "$PAPERCLIP_SECRETS_MASTER_KEY" | sha256sum | cut -c1-12)"
    file_fp="$(printf '%s' "$(cat /etc/paperclip/secrets/master.key)" | sha256sum | cut -c1-12)"
    if [ "$env_fp" != "$file_fp" ]; then
        echo "docker-entrypoint.sh: warning: PAPERCLIP_SECRETS_MASTER_KEY env key differs from master.key file (env=${env_fp} file=${file_fp}); using env key" >&2
    fi
fi

# Populate the npm-global volume with the self-contained MCP server tree.
# The build stage (Dockerfile) ran `npm pack` + `npm install --global --omit=dev
# --prefix /opt/paperclip-mcp`, producing a fully-resolved node_modules tree
# with @modelcontextprotocol/sdk, zod, and @paperclipai/shared. The runtime
# prefix at /paperclip/.npm-global is a mounted volume and therefore empty on
# first start, so we copy the build-time tree into it. The two packages are
# atomic — the mcp-server built at this commit depends on shared symbols that
# only exist in the shared build at this same commit.
MCP_PREFIX=/opt/paperclip-mcp
NPM_GLOBAL=/paperclip/.npm-global

if [ -d "$MCP_PREFIX/lib/node_modules/@paperclipai/mcp-server" ]; then
    echo "docker-entrypoint.sh: refreshing MCP server packages in npm-global prefix..."
    gosu node sh -c '
        mkdir -p "$2"
        cp -a "$1/." "$2/"
        echo "docker-entrypoint.sh: MCP server packages refreshed"
    ' -- "$MCP_PREFIX" "$NPM_GLOBAL"
fi

# Seed CodeRabbit CLI credentials so `coderabbit review --agent` runs headless.
#
# The CLI reads ONLY $HOME/.coderabbit/auth.json. It does NOT read
# CODERABBIT_API_KEY at review time -- verified against the shipped binary:
# with the variable exported and no auth.json, `coderabbit auth status` still
# reports "signed out". Unauthenticated, `coderabbit review` does not review;
# it falls through to an interactive browser OAuth flow and, with no browser
# reachable, exits 1 in ~5s with {"status":"environment_unsupported"}. That is
# a clean failure rather than a hang, but it is still every agent review
# failing, so seeding here is what makes the CLI usable at all.
#
# Both the server (uid 1000) and agent runtimes (PAPERCLIP_AGENT_UID, uid 1001)
# have HOME=/paperclip and therefore share this one directory, so it takes the
# fork's shared-group treatment (setgid `agents`, group-writable) rather than
# the CLI's own 0700/0600 default -- which uid 1001 could not read. The CLI
# also writes machine-id, logs, and per-review state in here, so group WRITE is
# required, not just group read.
#
# Credentials are portable: an auth.json captured on one machine authenticates
# unchanged on another (no machine-id binding), and OAuth tokens carry
# "expiresAt":"never", so there is no refresh treadmill to keep alive.
coderabbit_home="${home_dir}/.coderabbit"
if [ -n "${CODERABBIT_AUTH_JSON_B64:-}" ] || [ -n "${CODERABBIT_API_KEY:-}" ]; then
    install -d -m 2770 -o node "$coderabbit_home" 2>/dev/null || mkdir -p "$coderabbit_home"
    if getent group agents >/dev/null 2>&1; then
        chgrp agents "$coderabbit_home" 2>/dev/null || true
        chmod 2770 "$coderabbit_home" 2>/dev/null || true
    fi
fi

# Preferred path: a known-good auth.json handed over base64-encoded. This is
# offline -- no call to CodeRabbit at boot -- so a CodeRabbit outage can never
# hold up a container start. Decoded to a temp file and validated before it
# replaces a working credential, so a malformed variable degrades to a warning
# instead of destroying the auth that was already on the volume.
if [ -n "${CODERABBIT_AUTH_JSON_B64:-}" ]; then
    cr_tmp="${coderabbit_home}/.auth.json.tmp"
    # The token must be a non-empty STRING, not merely present: `has()` is true
    # for {"accessToken":null} and {"accessToken":""} alike, either of which
    # would replace a working credential with one the CLI cannot use -- and,
    # because the file then exists, also suppress the API-key fallback below.
    if printf '%s' "$CODERABBIT_AUTH_JSON_B64" | base64 -d > "$cr_tmp" 2>/dev/null \
        && jq -e '(.accessToken | type == "string") and (.accessToken | length > 0)' "$cr_tmp" >/dev/null 2>&1; then
        mv "$cr_tmp" "${coderabbit_home}/auth.json"
        chown node "${coderabbit_home}/auth.json" 2>/dev/null || true
        getent group agents >/dev/null 2>&1 && chgrp agents "${coderabbit_home}/auth.json" 2>/dev/null || true
        chmod 0660 "${coderabbit_home}/auth.json" 2>/dev/null || true
        echo "docker-entrypoint.sh: seeded CodeRabbit CLI credentials from CODERABBIT_AUTH_JSON_B64"
    else
        rm -f "$cr_tmp"
        echo "docker-entrypoint.sh: warning: CODERABBIT_AUTH_JSON_B64 is not valid base64-encoded CodeRabbit auth JSON; leaving existing CodeRabbit credentials untouched. every \`coderabbit review\` will exit 1 with \"environment_unsupported\" until this is fixed." >&2
    fi
# Fallback: exchange an API key for stored credentials. This one DOES call
# CodeRabbit (the key is validated server-side), so it is skipped whenever a
# credential already exists and is non-fatal when it fails -- a degraded CLI is
# survivable, a container that will not boot is not.
elif [ -n "${CODERABBIT_API_KEY:-}" ] && [ ! -f "${coderabbit_home}/auth.json" ]; then
    if gosu node env HOME="$home_dir" coderabbit auth login --api-key "$CODERABBIT_API_KEY" >/dev/null 2>&1; then
        getent group agents >/dev/null 2>&1 && chgrp agents "${coderabbit_home}/auth.json" 2>/dev/null || true
        chmod 0660 "${coderabbit_home}/auth.json" 2>/dev/null || true
        echo "docker-entrypoint.sh: authenticated CodeRabbit CLI from CODERABBIT_API_KEY"
    else
        echo "docker-entrypoint.sh: warning: CodeRabbit API key login failed (invalid/expired key, or CodeRabbit unreachable). every \`coderabbit review\` will exit 1 with \"environment_unsupported\" until this is fixed." >&2
    fi
fi

umask 002

# Normalise mixed-ownership worktrees once the uid split is armed.
#
# Before the split, the whole fleet wrote as uid 1000 and every worktree was
# uniformly 1000-owned. Agent runs under the split write as uid 1001 in the
# same shared `agents` group, so a worktree that has seen an agent run holds a
# mix of 1000- and 1001-owned files. The next provision (server, uid 1000)
# then chmods those 1001-owned node_modules/.bin links and EPERMs — chmod(2)
# keys off ownership or CAP_FOWNER, and group write is irrelevant to it
# (SUP-13977). chown is the one-time repair for trees that already carry the
# mix; the CAP_FOWNER grant below covers files agents write between boots, so
# a tree that becomes mixed again never needs this pass.
#
# ONE-TIME, marker-gated. A recursive chown over the whole worktrees subtree
# costs real minutes against ~969 trees, so it runs only until it has fully
# succeeded once. The marker lives in $home_dir — the same persistent volume
# that holds the worktrees — so it survives restarts, and it is NOT written
# when any worktree failed, so a partial pass retries at the next boot. The
# stale-marker hole (a volume restored to a mixed snapshot) is covered by the
# CAP_FOWNER grant: the grant is the ongoing mechanism, this pass only drains
# the pre-existing backlog.
#
# Scoped to the worktrees subtree ONLY — never the home root or the workspaces
# bind at large. Chowning a read-only bind (vaults, skills-lib) or the root
# shared toolchain is exactly the outage class this fork walked into on
# 2026-08-15 (deploy never reached /api/health, rolled back at gate 2), so the
# glob deliberately matches only `instances/<id>/projects/*/*/paperclip/
# .paperclip/worktrees/*`.
#
# `chown` does not touch mode bits, so setgid directories (which the split
# relies on to keep new files group-agents) survive unchanged.
normalise_marker="${home_dir}/.paperclip-worktree-normalise.done"
if [ -n "${PAPERCLIP_AGENT_UID:-}" ] && [ ! -f "$normalise_marker" ]; then
    worktrees_root="${home_dir}/instances/${PAPERCLIP_INSTANCE_ID:-default}/projects"
    agents_gid="$(getent group agents | cut -d: -f3 2>/dev/null || true)"
    agents_gid="${agents_gid:-1002}"
    wt_fail=0
    for wt in "$worktrees_root"/*/*/paperclip/.paperclip/worktrees/*; do
        [ -d "$wt" ] || continue
        if ! chown -R "${PUID}:${agents_gid}" "$wt" 2>/dev/null; then
            echo "docker-entrypoint.sh: warning: could not normalise ownership of $wt to ${PUID}:${agents_gid}" >&2
            wt_fail=$((wt_fail + 1))
        fi
    done
    if [ "$wt_fail" -eq 0 ]; then
        if touch "$normalise_marker" 2>/dev/null; then
            echo "docker-entrypoint.sh: normalised mixed-ownership worktrees to ${PUID}:${agents_gid}"
        else
            echo "docker-entrypoint.sh: warning: worktrees normalised but could not write $normalise_marker; the pass will run again next boot" >&2
        fi
    else
        echo "docker-entrypoint.sh: warning: $wt_fail mixed-ownership worktree(s) could not be normalised; retrying next boot. Provisioning them may still EPERM on chmod." >&2
    fi
fi

# Give the server CAP_KILL and CAP_FOWNER when the agent-uid split is armed.
#
# With PAPERCLIP_AGENT_UID set, agent runtimes are spawned as a DIFFERENT uid
# through the setuid shim (/usr/local/sbin/paperclip-spawn-agent). The server
# runs as plain uid 1000 with an empty capability set, so it can CREATE those
# children but can never SIGNAL them: every kill(2) returns EPERM. That is not
# a cosmetic failure — it defeats the whole run-timeout path. The kill error
# arrives as an `error` event on an already-running child, which reports a
# signalling failure as "Failed to start command", records adapter_failed with
# timeout_fired: false instead of timed_out, and leaves the runtime executing
# unattended with nothing able to reap it.
#
# CAP_KILL is the narrowest fix available. The property the setuid spawn shim
# exists to protect is a FILESYSTEM one — uid 1001 must not read the root-owned
# secrets master key. CAP_KILL grants signalling only and cannot read a file,
# so it is orthogonal to that boundary rather than a weakening of it. The
# alternative, a second setuid-root helper that signals on the server's behalf,
# would need exactly-correct validation of target uid, provenance and signal
# set; CAP_KILL is kernel-enforced with no argument parsing to get wrong and
# needs zero changes to the kill path.
#
# CAP_FOWNER is the same one-directional shape for the FILESYSTEM boundary's
# other half. Both uids share group `agents`, so both can read and write each
# other's worktree files, but chmod(2) keys off ownership — group write is
# irrelevant to it — so pnpm's linkBin EPERMs on any node_modules/.bin link
# the other uid owns and headless install aborts (SUP-13977).
#
# THE GRANT IS DELIBERATELY ONE-DIRECTIONAL. Do NOT widen it to "so either uid
# can chmod a file owned by the other": that dissolves the uid split in both
# directions. The failing chmod is performed by pnpm inside provisioning at the
# SERVER uid (1000) on files owned by 1001. So uid 1000 (server/provisioner)
# gains CAP_FOWNER, and uid 1001 (agent) gains nothing and must remain unable
# to chmod server-owned files. That preserves the M1 property the uid split
# exists to buy: an agent cannot read /proc/<server-pid>/environ or the
# root-owned secrets master key, and the capability never crosses the setuid
# boundary (below).
#
# Both are raised as AMBIENT capabilities so they survive the setuid drop to
# node and are held by the server process itself. The privilege does NOT flow
# back down to agents: the kernel clears the ambient set on execve of a setuid
# binary, so every runtime spawned through the shim lands at uid 1001 with
# CapPrm/CapEff/CapAmb all zero (verified in-container). The asymmetry is the
# point — the server can signal agents and chmod agent-owned files; agents can
# do neither.
#
# cap_kill and cap_fowner are both already in the container's bounding set
# (CapBnd 00000000a80425fb under stock Docker — bit 3 is fowner, bit 5 is
# kill), so no compose `cap_add` is required. Accepted cost: the server can
# now signal any process in the container, pid 1 included, and chmod any file
# in the container regardless of owner.
#
# `sh -c 'exec "$@"' --` re-execs the original argv with no shell left in the
# middle, so the server keeps the same process shape it has under gosu and tini
# still reaps it directly.
#
# PROBE THE GRANT, NOT THE BINARY. `command -v capsh` proves only that the file
# exists. The grant additionally needs both capabilities in the container's
# BOUNDING set, which is a property of the runtime and not of the image: under
# `cap_drop: [KILL]` (or `[FOWNER]`), a restricted Kubernetes PodSecurity
# profile, or any runtime that trims the default set, `--inh=cap_kill,cap_fowner`
# fails with
#
#   Unable to set inheritable capabilities: Operation not permitted
#
# and capsh exits 1. Because the real invocation is `exec`ed, that exit status
# IS the entrypoint's, so a flag whose only intent was to REMOVE a privilege
# would instead put the server into a boot loop and take the deployment down.
# That is the same failure class as the whole-tree chown above, which never
# reached /api/health on 2026-08-15 and had to be rolled back at gate 2.
#
# So: run the exact same option vector in a subshell first and only exec it if
# it succeeded. One extra fork at boot converts an outage into a documented
# degrade back to the gosu path — the server then behaves exactly as it did
# before CAP_KILL/CAP_FOWNER existed, which is survivable, unlike not starting.
#
# A missing capsh takes the same branch (127 from the shell), so one probe
# covers both causes and the captured stderr names which one it was.
if [ -n "${PAPERCLIP_AGENT_UID:-}" ]; then
    if cap_probe_err="$(capsh --keep=1 --user=node --inh=cap_kill,cap_fowner --addamb=cap_kill,cap_fowner \
        --shell=/bin/sh -- -c 'exit 0' 2>&1)"; then
        exec capsh --keep=1 --user=node --inh=cap_kill,cap_fowner --addamb=cap_kill,cap_fowner \
            --shell=/bin/sh -- -c 'exec "$@"' -- "$@"
    fi
    echo "docker-entrypoint.sh: warning: PAPERCLIP_AGENT_UID is set but CAP_KILL/CAP_FOWNER could not be granted (${cap_probe_err:-capsh unavailable}). Starting without them: the server cannot signal agent processes, so run timeouts will fail with EPERM and leave runtimes orphaned, and cannot chmod agent-owned files in mixed-ownership worktrees, so pnpm linkBin will EPERM during provision. Restore the KILL and FOWNER capabilities to fix this." >&2
fi

log "starting app as node"
exec gosu node "$@"
