# syntax=docker/dockerfile:1.20
FROM node:24-trixie-slim AS base
ARG USER_UID=1000
ARG USER_GID=1000
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates gosu curl gh git wget ripgrep python3 tini \
  # libcap2-bin provides capsh, which the entrypoint uses to hand the server
  # ambient CAP_KILL and CAP_FOWNER when the agent-uid split is armed — without
  # CAP_KILL the server cannot signal the agent uid (every run timeout dies
  # with EPERM); without CAP_FOWNER it cannot chmod agent-owned files in mixed
  # worktrees and pnpm linkBin aborts provisioning (SUP-13977). It is currently
  # pulled in transitively by the base image; name it explicitly so a base bump
  # cannot silently remove it.
  && apt-get install -y --no-install-recommends libcap2-bin \
  # Agents run as an unprivileged user with no sudo, so anything they need at
  # runtime has to be baked in here — they cannot apt-get install it themselves.
  # Process and network inspection: agents manage background dev servers.
  && apt-get install -y --no-install-recommends procps iproute2 lsof dnsutils \
  # Archive, patch, and file inspection.
  && apt-get install -y --no-install-recommends unzip zip xz-utils patch diffutils less file tree bsdextrautils gnupg gettext-base \
  # node-gyp toolchain: worktree provisioning runs pnpm install at runtime and
  # transitive native deps need make/g++/python3 present in the shipped image.
  && apt-get install -y --no-install-recommends make g++ pkg-config \
  # Database clients: sqlite3 for local D1 state, psql for Supabase/Postgres.
  && apt-get install -y --no-install-recommends sqlite3 postgresql-client \
  # pgTAP harness: `supabase test db` shells out to Docker, which agents do not
  # have, so pg_prove is the only way they can run the repo's pgTAP suites
  # against the local Supabase Postgres.
  && apt-get install -y --no-install-recommends libtap-parser-sourcehandler-pgtap-perl \
  # Python tooling: python3 alone cannot install anything (PEP 668 on trixie).
  && apt-get install -y --no-install-recommends python3-pip python3-venv \
  && apt-get install -y --no-install-recommends shellcheck \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable

# Modify the existing node user/group to have the specified UID/GID to match host user
RUN usermod -u $USER_UID --non-unique node \
  && groupmod -g $USER_GID --non-unique node \
  && usermod -g $USER_GID -d /paperclip node

FROM base AS deps
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY cli/package.json cli/
COPY server/package.json server/
COPY ui/package.json ui/
COPY packages/shared/package.json packages/shared/
COPY packages/db/package.json packages/db/
COPY packages/adapter-utils/package.json packages/adapter-utils/
COPY packages/google-sheets-mcp-server/package.json packages/google-sheets-mcp-server/
COPY packages/kv-demo-mcp-server/package.json packages/kv-demo-mcp-server/
COPY packages/mcp-server/package.json packages/mcp-server/
COPY packages/paperclip-eval-kernel/package.json packages/paperclip-eval-kernel/
COPY packages/paperclip-runner/package.json packages/paperclip-runner/
COPY packages/skills-catalog/package.json packages/skills-catalog/
COPY packages/tailscale-https-broker/package.json packages/tailscale-https-broker/
COPY packages/teams-catalog/package.json packages/teams-catalog/
COPY packages/adapters/claude-local/package.json packages/adapters/claude-local/
COPY packages/adapters/codex-local/package.json packages/adapters/codex-local/
COPY packages/adapters/cursor-cloud/package.json packages/adapters/cursor-cloud/
COPY packages/adapters/cursor-local/package.json packages/adapters/cursor-local/
COPY packages/adapters/gemini-local/package.json packages/adapters/gemini-local/
COPY packages/adapters/grok-local/package.json packages/adapters/grok-local/
COPY packages/adapters/kimi-local/package.json packages/adapters/kimi-local/
COPY packages/adapters/hermes/package.json packages/adapters/hermes/
COPY packages/adapters/hermes-gateway/package.json packages/adapters/hermes-gateway/
COPY packages/adapters/openclaw-gateway/package.json packages/adapters/openclaw-gateway/
COPY packages/adapters/opencode-local/package.json packages/adapters/opencode-local/
COPY packages/adapters/pi-local/package.json packages/adapters/pi-local/
COPY packages/plugins/sdk/package.json packages/plugins/sdk/
COPY --parents packages/plugins/sandbox-providers/./*/package.json packages/plugins/sandbox-providers/
COPY packages/plugins/paperclip-plugin-fake-sandbox/package.json packages/plugins/paperclip-plugin-fake-sandbox/
COPY packages/plugins/plugin-llm-wiki/package.json packages/plugins/plugin-llm-wiki/
COPY packages/plugins/plugin-workspace-diff/package.json packages/plugins/plugin-workspace-diff/
COPY patches/ patches/
COPY scripts/link-plugin-dev-sdk.mjs scripts/
COPY packages/paperclip-runner/scripts/install-copilot-assets.mjs packages/paperclip-runner/scripts/materialize-copilot-binary.mjs packages/paperclip-runner/scripts/copilot-inner-distribution.mjs packages/paperclip-runner/scripts/
COPY packages/paperclip-runner/src/drivers/acpx/copilot-installation.ts packages/paperclip-runner/src/drivers/acpx/
COPY server/scripts/install-copilot-assets.mjs server/scripts/
COPY server/src/services/copilot-connection-probe.ts server/src/services/

# CI owns repository lock updates. Resolve manifest changes in the image's
# private build tree, then install from that exact generated lock.
RUN pnpm install --resolution-only --ignore-scripts --no-frozen-lockfile && pnpm install --frozen-lockfile

FROM base AS rust-toolchain
WORKDIR /app
# Debian's packaged rust lags the ecosystem (trixie ships 1.85) and the
# runner's dependency tree now requires a newer rustc. Install rustup from a
# version-pinned, checksum-verified installer and let the runner's own
# rust-toolchain.toml choose the compiler — one pin, owned by the runner
# package, shared by CI and image builds alike.
#
# The C toolchain is explicit: apt's cargo used to pull gcc in as a
# dependency, and rustup does not — without it every build script dies on
# "linker `cc` not found".
RUN apt-get update \
  && apt-get install -y --no-install-recommends gcc libc6-dev pkg-config \
  && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH
ARG RUSTUP_VERSION=1.29.0
ARG RUSTUP_SHA256_AMD64=4acc9acc76d5079515b46346a485974457b5a79893cfb01112423c89aeb5aa10
ARG RUSTUP_SHA256_ARM64=9732d6c5e2a098d3521fca8145d826ae0aaa067ef2385ead08e6feac88fa5792
RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) rustTarget="x86_64-unknown-linux-gnu"; sha256="$RUSTUP_SHA256_AMD64" ;; \
      arm64) rustTarget="aarch64-unknown-linux-gnu"; sha256="$RUSTUP_SHA256_ARM64" ;; \
      *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${rustTarget}/rustup-init"; \
    echo "${sha256}  /tmp/rustup-init" | sha256sum -c -; \
    chmod +x /tmp/rustup-init; \
    /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain none; \
    rm /tmp/rustup-init
# Install the package-owned compiler before any application source enters the
# stage. rustup-init above installs rustup itself, not the selected compiler.
COPY packages/paperclip-runner/rust-toolchain.toml /tmp/runner-toolchain/rust-toolchain.toml
RUN cd /tmp/runner-toolchain && rustup show

# Pin the recipe generator and its dependency lockfile. It is a build-only tool
# and uses the same package-owned compiler as both native build stages.
FROM rust-toolchain AS rust-chef
RUN cd /tmp/runner-toolchain && cargo install cargo-chef --version 0.1.73 --locked

FROM rust-chef AS runner-plan
WORKDIR /app/packages/paperclip-runner
COPY packages/paperclip-runner/rust-toolchain.toml ./
COPY packages/paperclip-runner/runner ./runner
RUN cd runner && cargo chef prepare --recipe-path /tmp/runner-recipe.json

FROM rust-chef AS runner-deps
WORKDIR /app/packages/paperclip-runner/runner
COPY packages/paperclip-runner/rust-toolchain.toml ../
# The recipe changes only when dependency manifests, the lockfile, or target
# metadata change. Source edits can reuse this compiled dependency layer.
COPY --from=runner-plan /tmp/runner-recipe.json /tmp/runner-recipe.json
RUN cargo chef cook --release --locked --package paperclip-runner-core --bin paperclip-runnerd --recipe-path /tmp/runner-recipe.json \
  && find . -mindepth 1 -maxdepth 1 ! -name target -exec rm -rf {} +

FROM runner-deps AS runner-build
WORKDIR /app/packages/paperclip-runner
# Rust embeds protocol schemas and fixtures with include_str!. Keep those
# alongside the complete Cargo workspace so every compile-time input keys
# this layer. Ordinary server/UI edits can then reuse the native build.
COPY packages/paperclip-runner/rust-toolchain.toml ./
COPY packages/paperclip-runner/runner ./runner
COPY packages/paperclip-runner/protocol ./protocol
COPY packages/paperclip-runner/acpx-profiles.json packages/paperclip-runner/antigravity-distributions.json ./
# Cargo fingerprints source mtimes. Normalize them here and after the full
# source copy below so a fresh checkout cannot invalidate unchanged inputs.
RUN find runner protocol -type f -exec touch -d @0 {} + \
  && touch -d @0 rust-toolchain.toml acpx-profiles.json antigravity-distributions.json \
  && cargo build --release --manifest-path runner/Cargo.toml --locked -p paperclip-runner-core --bin paperclip-runnerd

FROM runner-build AS build
WORKDIR /app
COPY --from=deps /app /app
COPY . .
RUN find packages/paperclip-runner/runner packages/paperclip-runner/protocol -type f -exec touch -d @0 {} + \
  && touch -d @0 packages/paperclip-runner/rust-toolchain.toml packages/paperclip-runner/acpx-profiles.json packages/paperclip-runner/antigravity-distributions.json
# Both the browser bundle and server stamp need the source commit. Declare it
# after the stable dependency layers, before either application build.
ARG PAPERCLIP_BUILD_COMMIT=""
RUN pnpm --filter @paperclipai/ui build
RUN pnpm --filter @paperclipai/plugin-sdk build
# The server build runs scripts/write-build-stamp.mjs, which stamps the built
# commit into dist/build-info.json. The build context has no .git, so the
# script reads PAPERCLIP_BUILD_COMMIT instead. Docker exposes an ARG to the
# next RUN as an environment variable. The production stage below declares the
# same ARG again for the runtime fallback; an ARG goes out of scope at the
# end of its stage. Empty for local `docker build`, which then writes no stamp.
# NODE_OPTIONS covers the Node build steps. tsc is a native binary and ignores it.
ENV NODE_OPTIONS=--max-old-space-size=4096
# The image needs no declarations, and CI type-checks this source separately.
# Emitting without either cuts the tsc step from more than 10 GiB to about 2.5 GiB.
RUN PAPERCLIP_TSC_EMIT_ONLY=1 pnpm --filter @paperclipai/server build
RUN test -f server/dist/index.js || (echo "ERROR: server build output missing" && exit 1)
# Bundled plugins declare their entrypoints as build outputs under a gitignored dist/.
# Without this, every image ships them unbuilt and activation fails on a package that
# never changed. The script builds each one and verifies every declared entrypoint,
# failing the image build rather than the running instance. It runs after the SDK build
# above because each plugin's prebuild depends on the SDK's output.
RUN node scripts/build-bundled-plugins.mjs

# Both packages declare "files": ["dist"], so they must be compiled before
# npm pack or the tarballs ship a package.json with no code behind it.
RUN pnpm --filter @paperclipai/shared build
RUN pnpm --filter @paperclipai/mcp-server build
RUN test -f packages/mcp-server/dist/stdio.js || (echo "ERROR: mcp-server build output missing" && exit 1)

# Pack both MCP workspace packages into tarballs, then apply publishConfig
# by hand (npm pack does NOT apply it — only npm publish does) and pin
# @paperclipai/shared via a file: tarball path so the local build is used
# rather than a stale registry version.
RUN mkdir -p /opt/paperclip-mcp /opt/paperclip-mcp-tarballs \
  && cd packages/shared && npm pack --pack-destination /opt/paperclip-mcp-tarballs && cd /app \
  && cd packages/mcp-server && npm pack --pack-destination /opt/paperclip-mcp-tarballs && cd /app \
  && node -e '\
    const { readFileSync, writeFileSync } = require("fs"); \
    const { execSync } = require("child_process"); \
    const { join } = require("path"); \
    const dir = "/opt/paperclip-mcp-tarballs"; \
    ["shared", "mcp-server"].forEach(name => { \
      const tgz = execSync("ls " + dir + "/paperclipai-" + name + "-*.tgz").toString().trim(); \
      execSync("tar xzf " + tgz + " -C " + dir); \
      const pkg = JSON.parse(readFileSync(dir + "/package/package.json", "utf8")); \
      if (pkg.publishConfig) { \
        for (const k of ["exports","main","types","bin"]) \
          if (pkg.publishConfig[k]) pkg[k] = pkg.publishConfig[k]; \
      } \
      if (name === "mcp-server" && pkg.dependencies && pkg.dependencies["@paperclipai/shared"]) { \
        const sharedTgz = execSync("ls " + dir + "/paperclipai-shared-*.tgz").toString().trim(); \
        pkg.dependencies["@paperclipai/shared"] = "file:" + sharedTgz; \
      } \
      writeFileSync(dir + "/package/package.json", JSON.stringify(pkg, null, 2) + "\n"); \
      execSync("tar czf " + tgz + " -C " + dir + " package"); \
      execSync("rm -rf " + dir + "/package"); \
    }); \
  ' \
  && npm install --global --omit=dev --prefix /opt/paperclip-mcp \
     /opt/paperclip-mcp-tarballs/paperclipai-mcp-server-*.tgz \
  && rm -rf /opt/paperclip-mcp-tarballs

# Build-time JSON-RPC handshake: prove the installed binary starts, resolves
# its dependencies, and registers the three WorkSession tools. Fails the image
# build if the dependency tree is broken or a tool is missing.
# readConfigFromEnv() requires both PAPERCLIP_API_URL and PAPERCLIP_API_KEY and
# throws before any tool is registered, so set dummy values here to let the
# binary start during the build-only handshake. This is the build stage; the
# production stage is a separate FROM, so neither value reaches the final image.
ENV PAPERCLIP_API_URL=http://localhost:3100
ENV PAPERCLIP_API_KEY=dummy-for-build-handshake
RUN node -e '\
  const { spawn } = require("child_process"); \
  const proc = spawn("node", ["/opt/paperclip-mcp/bin/paperclip-mcp-server"], { \
    stdio: ["pipe", "pipe", "pipe"] \
  }); \
  let stderr = ""; \
  let stdout = ""; \
  proc.stderr.on("data", d => { stderr += d.toString(); }); \
  proc.stdout.on("data", d => { stdout += d.toString(); }); \
  proc.on("error", err => { console.error("handshake spawn error:", err.message); process.exit(1); }); \
  proc.on("close", code => { \
    if (stderr) { console.error("handshake stderr:", stderr); } \
    if (!stdout.includes("paperclipOpenWorkSession")) { \
      console.error("handshake FAILED: paperclipOpenWorkSession not found in tools/list"); \
      process.exit(1); \
    } \
    if (code !== 0) { console.error("handshake exit code:", code); process.exit(1); } \
    console.log("handshake PASS: paperclipOpenWorkSession present"); \
  }); \
  proc.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2024-11-05",capabilities:{},clientInfo:{name:"test",version:"1.0.0"}}})); \
  proc.stdin.write("\n"); \
  proc.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized",params:{}})); \
  proc.stdin.write("\n"); \
  proc.stdin.write(JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/list",params:{}})); \
  proc.stdin.write("\n"); \
  proc.stdin.end(); \
'
RUN pnpm --filter @paperclipai/server build:runtime \
  && test -f server/dist-runtime/index.mjs || (echo "ERROR: server runtime bundle missing" && exit 1)
RUN rm -rf packages/paperclip-runner/runner/target

# Remote OpenCode and ACPX runs require a controller-owned provider pack to
# verify the sandbox installation or stage matching assets. Ship it in the
# standard image so downstream Cloud compositions inherit the same artifacts.
# Grok's native executable stays an external sandbox prerequisite; this pack
# contains only its launcher.
FROM build AS runner-provider-pack
# Unstamped local builds remain usable, but cannot qualify a remote pack.
# Never invent a source revision to make an unqualified pack look verified.
RUN mkdir -p /provider-pack /provider-pack-transport \
  && if [ -n "${PAPERCLIP_BUILD_COMMIT}" ]; then \
    PAPERCLIP_RUNNER_SOURCE_REVISION="${PAPERCLIP_BUILD_COMMIT}" node packages/paperclip-runner/scripts/build-provider-pack.mjs /provider-pack \
      && node scripts/create-provider-pack-archive.mjs /provider-pack \
      && mv /provider-pack.archives /provider-pack.archive.json /provider-pack-transport/; \
  else \
    echo "Skipping remote provider pack: supply a full PAPERCLIP_BUILD_COMMIT to enable remote OpenCode/ACPX execution"; \
  fi

FROM base AS production
ARG USER_UID=1000
ARG USER_GID=1000
# Refreshes the tool layer below when it changes (CI stamps an ISO week, so
# the @latest CLI tools advance weekly). Without it the cached layer would
# freeze the tools until an unrelated cache bust.
ARG CLI_TOOLS_CACHE_EPOCH=""
WORKDIR /app
# Tool and OS layer BEFORE the app copy: it references nothing from /app, and
# the app copy changes on every commit — ordered the other way around, this
# (the single most expensive layer: four CLI toolchains + apt, per arch) can
# never hit the layer cache and rebuilds on every build. The two `--from=build`
# copies this fork used to open with now sit after the entrypoint, below.
RUN echo "cli-tools-epoch: ${CLI_TOOLS_CACHE_EPOCH}" \
  # npm 11 ships only a stub bin/opencode.exe; the real binary is placed by the
  # package postinstall. --allow-scripts pins that permission explicitly (npm
  # warns on every uncovered lifecycle script) so a future npm that starts
  # enforcing allowScripts cannot silently swap in the stub that errors.
  && npm install --global --omit=dev --allow-scripts=opencode-ai @anthropic-ai/claude-code@latest @openai/codex@latest opencode-ai@1.19.5 @google/gemini-cli@latest supabase@latest @moonshot-ai/kimi-code@latest \
  && test "$(/usr/local/bin/opencode --version)" = "1.19.5" \
  && test "$(command -v opencode)" = "/usr/local/bin/opencode" \
  # npm links global bins as symlinks into lib/node_modules, so readlink -f
  # lands on the package's bin/opencode.exe, never on /usr/local/bin/opencode
  # itself. Assert the resolution stays inside the pinned opencode-ai tree.
  && case "$(readlink -f /usr/local/bin/opencode)" in \
       /usr/local/lib/node_modules/opencode-ai/bin/*) ;; \
       *) echo "FAIL: opencode resolves outside the pinned opencode-ai tree: $(readlink -f /usr/local/bin/opencode)" >&2; exit 1 ;; \
     esac \
  && test ! -e /usr/local/bin/opencode2 \
  && apt-get update \
  && apt-get install -y --no-install-recommends openssh-client jq \
  # Chromium shared libraries. Playwright downloads its browsers into
  # $PAPERCLIP_HOME/.cache/ms-playwright, but the binaries fail to dynamically
  # link without these, so `playwright install chromium` succeeds and every
  # launch still fails. Mirrors the `deb.deps` manifest Playwright ships beside
  # its chromium and chrome-headless-shell builds.
  && apt-get install -y --no-install-recommends \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 \
    libdbus-1-3 libexpat1 libgbm1 libglib2.0-0 libgtk-3-0 libnspr4 libnss3 \
    libpango-1.0-0 libudev1 libvulkan1 libx11-6 libxcb1 libxcomposite1 \
    libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 xdg-utils \
  # Without fonts, headless screenshots render every glyph as tofu.
  && apt-get install -y --no-install-recommends fonts-liberation fonts-noto-color-emoji \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /paperclip \
  && chown node:node /paperclip

# OpenCode V2 sits beside the pinned V1 binary, not on PATH. `npm install -g
# @opencode/cli` would also link `opencode` and `opencode2` into /usr/local/bin
# and replace the V1 command non-opted-in agents resolve. The prefix keeps both
# of those names inside /opt/opencode-v2/bin. /paperclip is a VOLUME, so this
# must not install under it or the binary disappears at runtime. The package
# postinstall copies the platform binary into bin/opencode.exe; the image
# records that file's digest and refuses anything other than the pinned
# version. Executable by the agent principal (other-execute); not writable.
#
# OPENCODE_V2_SHA256 is the linux/x64 postinstall output verified on the host
# for @opencode/cli@2.2.4 (ELF reports `opencode v2.2.4`). arm64 and musl
# builds hash their own postinstall output into the same file. The expected
# value is asserted only when the build target is linux/amd64.
ARG OPENCODE_V2_VERSION=2.2.4
ARG OPENCODE_V2_PACKAGE=@opencode/cli@2.2.4
ARG OPENCODE_V2_SHA256=25facd7099c19018e83dce858f3ab922cd2d49ad29b144bc36968418ca6eb5aa
RUN npm install --global --omit=dev --allow-scripts=@opencode/cli --prefix /opt/opencode-v2 "${OPENCODE_V2_PACKAGE}" \
  && test "$(/opt/opencode-v2/bin/opencode --version)" = "opencode v${OPENCODE_V2_VERSION}" \
  && test "$(/opt/opencode-v2/bin/opencode2 --version)" = "opencode v${OPENCODE_V2_VERSION}" \
  && sha256sum /opt/opencode-v2/lib/node_modules/@opencode/cli/bin/opencode.exe \
       | awk '{print $1}' > /opt/opencode-v2/OPENCODE_V2_SHA256 \
  && if [ "$(uname -m)" = "x86_64" ]; then \
       test "$(cat /opt/opencode-v2/OPENCODE_V2_SHA256)" = "${OPENCODE_V2_SHA256}"; \
     fi \
  && chmod 644 /opt/opencode-v2/OPENCODE_V2_SHA256 \
  && chown -R root:root /opt/opencode-v2 \
  && chmod -R a-w /opt/opencode-v2 \
  && chmod -R a+rX /opt/opencode-v2 \
  && test "$(/usr/local/bin/opencode --version)" = "1.19.5" \
  && test ! -e /usr/local/bin/opencode2

# CodeGraph CLI — agent code-exploration index (doctrine/exploration.md: CodeGraph FIRST)
RUN npm install --global --omit=dev @colbymchenry/codegraph@1.5.0

# Blacksmith CLI — `blacksmith testbox` runs agent commands inside a real GitHub
# Actions job environment. Deliberately NOT installed to /usr/local/bin: the CLI
# self-updates on every invocation, which needs a directory writable by the
# unprivileged runtime user, so it gets its own node-owned prefix on PATH.
# BLACKSMITH_INSTALL_DIR is set explicitly because the installer otherwise
# prefers ~/.local/bin, and HOME is /paperclip — a VOLUME, so a build-time write
# there would be masked by the mounted volume at runtime.
RUN mkdir -p /opt/blacksmith/bin \
  && BLACKSMITH_INSTALL_DIR=/opt/blacksmith/bin sh -c "$(curl -fsSL https://get.blacksmith.sh)" \
  && chown -R node:node /opt/blacksmith \
  # /etc/profile hard-resets PATH for login shells, discarding the ENV PATH
  # below, so the node-owned prefix alone is not reachable from every shell.
  # Symlink from /usr/local/bin (present in both login and non-login PATH);
  # self-update rewrites the target in place, so the link keeps resolving.
  && ln -sf /opt/blacksmith/bin/blacksmith /usr/local/bin/blacksmith \
  && /opt/blacksmith/bin/blacksmith --version

# CodeRabbit CLI — `coderabbit review --agent` emits NDJSON findings a QA agent
# can consume. NOT an npm package: `@coderabbitai/cli` does not exist on the
# registry (404), so the only supported install is the vendor script, which
# fetches a ~100MB self-contained binary for the build platform. The script
# resolves linux x64 and arm64 from `uname -m`, so this layer stays correct for
# the tagged multi-arch build.
#
# Same node-owned-prefix reasoning as blacksmith above: `coderabbit update`
# self-updates the binary in place, and the default install dir (~/.local/bin)
# is under /paperclip — a VOLUME, so a build-time write there is masked at
# runtime. CODERABBIT_INSTALL_DIR moves it to a real image path.
#
# CI=1 suppresses the installer's interactive post-install login prompt, and
# putting the target on PATH for the duration keeps the installer from
# appending a PATH line to root's shell profile (it never reads it here, and
# the symlinks below are what actually make the CLI reachable).
RUN mkdir -p /opt/coderabbit/bin \
  && CI=1 CODERABBIT_INSTALL_DIR=/opt/coderabbit/bin PATH="/opt/coderabbit/bin:${PATH}" \
    sh -c "$(curl -fsSL https://cli.coderabbit.ai/install.sh)" \
  && chown -R node:node /opt/coderabbit \
  && ln -sf /opt/coderabbit/bin/coderabbit /usr/local/bin/coderabbit \
  && ln -sf /opt/coderabbit/bin/coderabbit /usr/local/bin/cr \
  && /opt/coderabbit/bin/coderabbit --version

COPY scripts/docker-entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Route M1 (SUP-12472 / SUP-12531): agent runtimes must land on a uid distinct
# from the server's, so an agent cannot read PAPERCLIP_SECRETS_MASTER_KEY out of
# /proc/<server-pid>/environ. The server runs at CapEff=0 and cannot change uid
# itself, so the privilege has to be here.
#
# NOTE: this only creates the principal and the shim. Nothing spawns as
# ${AGENT_UID} until SUP-12531 lands, and nothing chgrps to `agents` until
# SUP-12530 lands, so shipping this alone is a no-op at runtime.
#
# Do NOT replace the shim with `chmod 4755` on gosu: gosu self-aborts when its
# setuid bit is set (for root too), which would break `exec gosu node` in the
# entrypoint and stop the container from starting. Do NOT use
# `setcap cap_setuid+ep` on node either — that lets an agent setuid(0).
#
# Fork divergence (agent-uid split vs. baked cloud identity): the defaults below
# sit directly above the self-hosted server identity (USER_UID/USER_GID 1000).
# A build that moves `node` onto one of them -- upstream's cloud variant bakes
# USER_UID/USER_GID=1001 -- must pass non-colliding AGENT_UID/AGENT_GID/
# AGENTS_GID (the cloud build upstream #13827 retired did). The guard at the top of the RUN below
# fails such a build with the cause named instead of a bare groupadd/useradd
# "already exists". Never auto-pick free ids here: the agent principal owns
# files on persistent volumes, so its ids must be a deterministic input.
ARG AGENT_UID=1001
ARG AGENT_GID=1001
ARG AGENTS_GID=1002
# oom_score_adj the shim applies to itself before dropping, so the whole agent
# tree inherits it. A build arg rather than an env var because the shim reads no
# environment at all; see docker/agent-spawn-shim/spawn-agent.c. 0 disables it.
ARG AGENT_OOM_SCORE_ADJ=500
# nice steps the shim puts the agent tree below the server (0..19, capped at 19),
# so an agent's CPU load cannot starve the control plane it shares the container
# with. A build arg for the same reason as the one above. 0 disables it.
ARG AGENT_NICE=10
# buildx injects these automatically. They let the exec probes below run only on
# a native build: under binfmt/qemu emulation (BUILDPLATFORM != TARGETPLATFORM)
# the kernel never honours the setuid bit, so the probes can never pass there.
ARG BUILDPLATFORM
ARG TARGETPLATFORM
COPY docker/agent-spawn-shim/spawn-agent.c /tmp/spawn-agent.c
RUN if getent passwd "${AGENT_UID}" >/dev/null \
     || getent group "${AGENT_GID}" >/dev/null \
     || getent group "${AGENTS_GID}" >/dev/null \
     || [ "${AGENT_GID}" = "${AGENTS_GID}" ]; then \
       echo "ERROR: agent-uid split ids collide: AGENT_UID=${AGENT_UID} AGENT_GID=${AGENT_GID} AGENTS_GID=${AGENTS_GID}, but node is $(id -u node):$(id -g node) (USER_UID=${USER_UID} USER_GID=${USER_GID}) and each id must be unused and AGENT_GID != AGENTS_GID. Pass non-colliding --build-arg AGENT_UID/AGENT_GID/AGENTS_GID (the cloud build uses 1002/1002/1003 for USER_UID/USER_GID=1001)." >&2; \
       exit 1; \
     fi \
  && groupadd -g ${AGENTS_GID} agents \
  && groupadd -g ${AGENT_GID} node-agent \
  && useradd -u ${AGENT_UID} -g ${AGENT_GID} -G agents -M -d /paperclip -s /usr/sbin/nologin node-agent \
  # Both principals share `agents` so they can write the same worktrees; the
  # server needs it to chgrp new checkouts (SUP-12530).
  && usermod -aG agents node \
  && gcc -O2 -Wall -Wextra -Werror \
       -DAGENT_UID=${AGENT_UID} -DAGENT_GID=${AGENT_GID} -DAGENTS_GID=${AGENTS_GID} \
       -DAGENT_OOM_SCORE_ADJ=${AGENT_OOM_SCORE_ADJ} -DAGENT_NICE=${AGENT_NICE} \
       -o /usr/local/sbin/paperclip-spawn-agent /tmp/spawn-agent.c \
  && rm -f /tmp/spawn-agent.c \
  && chown root:root /usr/local/sbin/paperclip-spawn-agent \
  && chmod 4755 /usr/local/sbin/paperclip-spawn-agent \
  # Prove the drop works in the built image rather than at first agent run.
  # A broken shim must fail the build, not present later as an agent fault.
  # These probes can only pass on a native build: under binfmt/qemu emulation
  # the setuid bit is never honoured (the non-setuid emulator is what execs),
  # so the shim's euid!=0 refusal fires and the probe would fail forever. Gate
  # them on BUILDPLATFORM == TARGETPLATFORM, and make a skipped probe
  # unmistakable — it must never read as a passed one.
  && if [ "${BUILDPLATFORM}" = "${TARGETPLATFORM}" ]; then \
       [ "$(gosu node /usr/local/sbin/paperclip-spawn-agent id -u)" = "${AGENT_UID}" ] \
       && gosu node /usr/local/sbin/paperclip-spawn-agent sh -c \
            'cat /proc/1/environ >/dev/null 2>&1 && exit 1 || exit 0'; \
     else \
       echo "SKIP paperclip-spawn-agent exec probes: BUILDPLATFORM=${BUILDPLATFORM} != TARGETPLATFORM=${TARGETPLATFORM} (setuid bit is not honoured under binfmt emulation)"; \
     fi \
  # capsh is the other half of the uid split: the entrypoint uses it to hand the
  # server ambient CAP_KILL and CAP_FOWNER, without which the server can create
  # agent processes but never signal them, and cannot chmod agent-owned files in
  # mixed-ownership worktrees (pnpm linkBin EPERMs, SUP-13977). It arrives with
  # libcap2-bin. Prove it is present AND functional in the built image, so a
  # base-image bump that drops the package fails the build instead of silently
  # degrading every deployment to a server that cannot enforce a run timeout or
  # re-provision a tree an agent has written to.
  #
  # The grant itself also needs both capabilities in the BOUNDING set, which
  # belongs to the builder rather than the image — a builder that trims
  # capabilities would fail this probe for a reason the image cannot fix. So
  # assert the full grant only when the builder actually has both, and
  # otherwise assert presence alone and say so out loud: a probe that quietly
  # downgrades reads as a pass.
  #
  # The probe asserts the resulting capability MASK (cap_fowner+cap_kill =
  # bits 3+5 = 0x28) and the dropped uid, not the exit status alone — the capsh
  # grant fails soft and a successful-looking arm can leave the bit absent.
  && command -v capsh >/dev/null \
  && if capsh --print | sed -n 's/^Bounding set =//p' | grep -q '\bcap_kill\b' \
     && capsh --print | sed -n 's/^Bounding set =//p' | grep -q '\bcap_fowner\b'; then \
       [ "$(capsh --keep=1 --user=node --inh=cap_kill,cap_fowner --addamb=cap_kill,cap_fowner \
              --shell=/bin/sh -- -c 'echo "$(id -u) $(sed -n "s/^CapAmb:[[:space:]]*//p" /proc/self/status)"')" \
         = "$(id -u node) 0000000000000028" ]; \
     else \
       echo "SKIP capsh grant probe: cap_kill/cap_fowner not both in the builder's bounding set (capsh presence is still asserted)"; \
     fi \
  && gosu node-agent test -x /opt/opencode-v2/bin/opencode \
  && gosu node-agent test ! -w /opt/opencode-v2/bin/opencode \
  # V2 (bun) creates $HOME/.local/share/opencode/log even for --version; at
  # build time /paperclip is owned by node, so probe with HOME=/tmp. Runtime
  # mounts /paperclip writable for the agent principal.
  && test "$(gosu node-agent env HOME=/tmp /opt/opencode-v2/bin/opencode --version)" = "opencode v${OPENCODE_V2_VERSION}" \
  && test "$(gosu node /usr/local/bin/opencode --version)" = "1.19.5"

COPY --from=build /app /app
# SUP-12903: root-own the entire runtime tree so uid-1000 agent runs cannot
# modify executed control-plane code or forge content-based deploy probes. Root
# ownership is what closes the write path: the server runs as uid 1000 and only
# needs read+traverse here, so it lands in the "other" class with no write bit.
# `go-w` strips write from group/other for the few trees npm/pnpm leave group-
# or world-writable.
#
# Do NOT normalise modes to 0644 files / 0755 dirs. /app ships files that must
# stay executable: the esbuild binary the tsx loader in CMD spawns, the
# node_modules/.bin targets, and the bundled skill helpers agents invoke
# directly (doc/AGENT-ARTIFACTS.md). A blanket 0644 leaves a readable tree that
# fails with EACCES the first time any of them is executed.
RUN chown -R root:root /app \
    && chmod -R go-w /app
# Self-contained MCP server tree with resolved dependencies (npm pack + install).
COPY --chown=node:node --from=build /opt/paperclip-mcp /opt/paperclip-mcp

COPY --chown=0:0 --from=runner-provider-pack /provider-pack /opt/paperclip-runner/provider-pack
COPY --from=runner-provider-pack /provider-pack-transport/ /opt/paperclip-runner/
# Managed deployments can remap node's UID at startup. This immutable pack
# contains public code and integrity metadata, never credentials; it must remain
# readable afterward.
# Keep it root-owned and verify access as an unrelated unprivileged UID.
RUN chmod -R a+rX /opt/paperclip-runner/provider-pack \
  && if [ -f /opt/paperclip-runner/provider-pack/provider-pack.json ]; then \
    gosu 65534:65534 node -e 'const fs = require("node:fs"); const path = require("node:path"); const root = "/opt/paperclip-runner/provider-pack"; const manifest = JSON.parse(fs.readFileSync(path.join(root, "provider-pack.json"), "utf8")); for (const artifact of Object.values(manifest.payload.artifacts)) fs.readFileSync(path.join(root, artifact.path)); fs.accessSync(path.join(root, manifest.payload.artifacts.nodeCommand.path), fs.constants.X_OK);'; \
  fi
ENV PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH=/opt/paperclip-runner/provider-pack

# Declare per-build metadata after the stable RUN layers. Docker includes
# in-scope ARG values in a RUN's environment even when its command does not
# mention them; declaring these earlier invalidates the weekly tool cache.
# The build stage still receives the commit before writing dist/build-info.json.
# Empty for local builds, preserving the server's normal version fallbacks.
ARG PAPERCLIP_BUILD_VERSION=""
ARG PAPERCLIP_BUILD_COMMIT=""
ENV NODE_ENV=production \
  HOME=/paperclip \
  HOST=0.0.0.0 \
  PORT=3100 \
  SERVE_UI=true \
  PAPERCLIP_HOME=/paperclip \
  PAPERCLIP_INSTANCE_ID=default \
  PAPERCLIP_BUILD_VERSION=${PAPERCLIP_BUILD_VERSION} \
  PAPERCLIP_BUILD_COMMIT=${PAPERCLIP_BUILD_COMMIT} \
  USER_UID=${USER_UID} \
  USER_GID=${USER_GID} \
  PAPERCLIP_CONFIG=/paperclip/instances/default/config.json \
  PAPERCLIP_DEPLOYMENT_MODE=authenticated \
  PAPERCLIP_DEPLOYMENT_EXPOSURE=private \
  OPENCODE_ALLOW_ALL_MODELS=true \
  GEMINI_SANDBOX=false \
  PATH=/opt/blacksmith/bin:${PATH}

EXPOSE 3100

# tini, not node, is PID 1. The entrypoint ends in `exec`, so without an init
# node inherits PID 1 and never wait()s the orphans the kernel re-parents onto
# it -- agent runs spawn git/claude/esbuild/sh descendants that outlive their
# leader, so they pile up as permanent zombies (~79/h measured) until the
# cgroup pid limit is exhausted and *every* fork() in the container fails.
# tini reaps adopted orphans and forwards signals, so the exec chain below and
# graceful shutdown are unchanged. Mirrors docker/agent-runtime/Dockerfile.base.
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "docker-entrypoint.sh"]
CMD ["node", "server/dist-runtime/index.mjs"]

# Cloud image variant (build with `--target cloud`): the production image
# plus built bundled sandbox-provider plugins. Managed instances receive a
# `plugins.autoInstall` key list through PAPERCLIP_MANAGED_CONFIG and
# install those plugins from the bundled catalog at boot
# (server/src/services/bundled-plugins.ts), which requires each plugin's
# dist/ to exist in the image — the default image ships only their source,
# so auto-install logs "bundle not present" and skips. The plugins are
# built in this separate target so the default (self-hosted) image stays
# lean; CI pins the default build to `--target production`. Both targets
# inherit the build-owned remote provider pack from the standard image.
#
# The sandbox providers are intentionally excluded from the pnpm workspace
# (see pnpm-workspace.yaml), so each installs standalone exactly as its
# README prescribes. Installing in a `build`-based stage (not `production`)
# keeps devDependencies available for tsc: `production` sets
# NODE_ENV=production, which would make pnpm skip them.
#
# CLOUD_BUNDLED_PLUGINS is the space-separated list of sandbox-provider
# directory names to build into the variant. Only what managed deployments
# actually auto-install belongs here — every entry adds its node_modules
# to the image. Growing the list is a one-line workflow change.
FROM build AS cloud-plugins
ARG CLOUD_BUNDLED_PLUGINS="daytona"
RUN set -eu; \
  for name in $CLOUD_BUNDLED_PLUGINS; do \
    dir="packages/plugins/sandbox-providers/$name"; \
    test -d "$dir" || { echo "ERROR: unknown sandbox provider '$name'" >&2; exit 1; }; \
    pnpm -C "$dir" install --ignore-workspace --no-lockfile; \
    pnpm -C "$dir" build; \
    test -f "$dir/dist/manifest.js" || { echo "ERROR: $dir is missing dist/manifest.js after build" >&2; exit 1; }; \
  done

# The hosted image variant ships selected optional peer packages
# pre-installed. A managed tenant then needs no separate install step.
# The self-hosted image stays on the opt-in contract: it never runs this
# stage, so a package like `@sentry/node` stays a true optional peer
# dependency. A self-hosted operator installs it by hand (see
# doc/observability.md).
#
# CLOUD_BUNDLED_SERVER_DEPS names the optional peer packages to install.
# The value is a space-separated list, the same shape as
# CLOUD_BUNDLED_PLUGINS above. The stage reads each package's version
# from the `peerDependencies` block of `server/package.json` at build
# time, so the version has one committed home.
#
# The stage fails the build in three cases:
# - the argument is empty
# - server/package.json declares no version for a named package
# - the named package is not an optional peer
#
# This check keeps the argument limited to packages the server already
# treats as optional.
#
# The install happens in its own isolated directory, not inside
# `server`'s own workspace install. The self-hosted target above never
# gains these packages this way. The directory sits under `/app`, not
# `server/`, and `--ignore-workspace` below excludes it from the pnpm
# workspace. From that directory, pnpm still finds the `packageManager`
# pin in the repo's own `package.json` by walking up — the same pnpm
# version the rest of the build uses.
#
# The install writes no lock file (`--no-lockfile`, the same flag the
# `cloud-plugins` stage above uses). Two builds of the same commit can
# therefore install different transitive versions of a named package.
# Three facts make this an accepted trade-off:
# - the `cloud-plugins` stage above already has the same property, with
#   the same flag
# - the direct version of each named package comes from one exact,
#   single-sourced place: the `peerDependencies` block of
#   `server/package.json`
# - an automated check asserts the installed direct version after every
#   build, so a transitive drift that breaks the package still fails the
#   build
FROM build AS cloud-server-deps
WORKDIR /app/.cloud-server-deps
ARG CLOUD_BUNDLED_SERVER_DEPS="@sentry/node"
RUN set -eu; \
  test -n "$CLOUD_BUNDLED_SERVER_DEPS" || { echo "ERROR: CLOUD_BUNDLED_SERVER_DEPS is empty; name at least one optional peer package to install" >&2; exit 1; }; \
  echo '{"name":"paperclip-cloud-server-deps","private":true}' > package.json; \
  specifiers=""; \
  for name in $CLOUD_BUNDLED_SERVER_DEPS; do \
    version="$(node -e "const pkg=require('/app/server/package.json'); const name=process.argv[1]; const version=(pkg.peerDependencies||{})[name]; if(!version){console.error('ERROR: server/package.json declares no peerDependencies version for '+JSON.stringify(name));process.exit(1);} const meta=(pkg.peerDependenciesMeta||{})[name]; if(!meta||meta.optional!==true){console.error('ERROR: '+JSON.stringify(name)+' is not declared as an optional peer dependency in server/package.json; CLOUD_BUNDLED_SERVER_DEPS may name only optional peer packages');process.exit(1);} process.stdout.write(version);" "$name")"; \
    test -n "$version" || { echo "ERROR: could not resolve a version for '$name'" >&2; exit 1; }; \
    specifiers="$specifiers ${name}@${version}"; \
  done; \
  test -n "$specifiers" || { echo "ERROR: CLOUD_BUNDLED_SERVER_DEPS names no package" >&2; exit 1; }; \
  pnpm add --ignore-workspace --no-lockfile $specifiers

FROM production AS cloud
COPY --chown=node:node --from=cloud-plugins /app/packages/plugins/sandbox-providers /app/packages/plugins/sandbox-providers
# Land the isolated install inside the server's own `node_modules`, the
# directory Node's module resolution walks up to from `/app/server` for
# both a CommonJS `require.resolve` and an ECMAScript `import` — an entry
# on `NODE_PATH` would satisfy only the first and silently fail the second.
COPY --chown=node:node --from=cloud-server-deps /app/.cloud-server-deps/node_modules /app/server/node_modules
