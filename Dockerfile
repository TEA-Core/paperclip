# syntax=docker/dockerfile:1.20
FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS base
ARG USER_UID=1000
ARG USER_GID=1000
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates gosu curl git wget ripgrep python3 tini \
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

FROM base AS tailscale-client
ARG TARGETARCH
WORKDIR /out
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) digest=260dac5f494b7cac5f15afcf52231295e225d7d4200d3cee5af8ba53bc6ccf60 ;; \
      arm64) digest=1b73d75f98f3cbc86783b6a8354e1c1935946b025703311cf3dee2ba473b0c14 ;; \
      *) echo "Unsupported Tailscale architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl --fail --silent --show-error --location --retry 2 --connect-timeout 15 --max-time 120 --proto '=https' --proto-redir '=https' \
      "https://pkgs.tailscale.com/stable/tailscale_1.106.5_${TARGETARCH}.tgz" -o tailscale.tgz; \
    printf '%s  tailscale.tgz\n' "$digest" > tailscale.sha256; \
    sha256sum -c tailscale.sha256; \
    tar -xzf tailscale.tgz --strip-components=1; \
    gosu node /out/tailscale version; \
    gosu node /out/tailscaled --version
COPY docker/tailscale.LICENSE /out/LICENSE

# GitHub CLI from its upstream release, pinned by version and checksum.
# Debian's package lags upstream by many releases and its security fixes.
FROM base AS gh-client
ARG TARGETARCH
WORKDIR /out
RUN set -eu; \
    version=2.107.0; \
    case "$TARGETARCH" in \
      amd64) digest=3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270 ;; \
      arm64) digest=2aa49071b5cc4665ae6f3af7d513f874fa9a648daf0aa4107f0630444ffbca1f ;; \
      *) echo "Unsupported GitHub CLI architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl --fail --silent --show-error --location --retry 2 --connect-timeout 15 --max-time 120 --proto '=https' --proto-redir '=https' \
      "https://github.com/cli/cli/releases/download/v${version}/gh_${version}_linux_${TARGETARCH}.tar.gz" -o gh.tgz; \
    printf '%s  gh.tgz\n' "$digest" > gh.sha256; \
    sha256sum -c gh.sha256; \
    tar -xzf gh.tgz --strip-components=1; \
    gosu node /out/bin/gh --version

FROM base AS runner-lockfile
WORKDIR /runner-lockfile
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY packages/paperclip-eval-kernel/package.json packages/paperclip-eval-kernel/
COPY packages/paperclip-runner/package.json packages/paperclip-runner/
COPY patches/ patches/
RUN pnpm install --frozen-lockfile --lockfile-only --offline --ignore-scripts --filter '@paperclipai/paperclip-runner...' > /tmp/runner-lockfile.log 2>&1 \
  || { cat /tmp/runner-lockfile.log >&2; \
    if grep -Eq 'ERR_PNPM_OUTDATED_LOCKFILE|ERR_PNPM_LOCKFILE_CONFIG_MISMATCH' /tmp/runner-lockfile.log; then \
      echo "ERROR: pnpm-lock.yaml is behind the manifests the Runner is installed from: package.json, pnpm-workspace.yaml, patches, packages/paperclip-runner/package.json or packages/paperclip-eval-kernel/package.json. The image build installs the Runner with a frozen lockfile, so it stops here. Run this command in the checkout, then build again: pnpm install --resolution-only --ignore-scripts --no-frozen-lockfile" >&2; \
    else \
      echo "ERROR: pnpm could not check pnpm-lock.yaml against the manifests the Runner is installed from. Its output is above." >&2; \
    fi; \
    exit 1; }

FROM runner-lockfile AS deps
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

# The production image ships runtime dependencies only. This stage reinstalls
# the workspace with `--prod` from the same lockfile, offline from the store
# the full install above filled, so every runtime package resolves to exactly
# the version the build used. Build and test tooling (Storybook, Vite, Vitest,
# TypeScript, ...) stays in the `build` stage. pnpm cannot prune a workspace
# install in place, so the full install's node_modules trees go first.
FROM deps AS prod-deps
RUN find . -name node_modules -type d -prune -exec rm -rf {} + \
  && pnpm install --frozen-lockfile --prod --offline --filter '!@paperclipai/ui'
# Each workspace package's own node_modules (its links into the root store and
# its .bin shims) comes from this install too, so no link in the production
# image points at a dev-only package that is not there.
RUN mkdir /package-modules \
  && find . -path ./node_modules -prune -o -name node_modules -type d -prune -print \
    | while read -r dir; do mkdir -p "/package-modules/${dir%/node_modules}" && cp -a "$dir" "/package-modules/$dir"; done

# Runner image (`--target runner-artifacts`).
#
# The stages below build the Runner once, from its own inputs only, as a plain
# file tree: the daemon, the Runner package's build output with its build
# stamp, the remote provider pack with its transport archives, and the few
# source files a sandbox image reads. The tree is the image
# ghcr.io/paperclipai/paperclip-runner, named `inputs-<digest>` after its
# inputs. doc/runner-image-contract.md is the contract;
# scripts/runner-image-layout.mjs and scripts/runner-image-identity.mjs
# enforce it.
#
# These stages are independent of every stage above. They install with a
# filtered, frozen lockfile and never read the server, the UI or the `deps`
# stage, so a change outside the Runner's inputs leaves them cached.
#
# Consumers must only read `runner-artifacts`, with `COPY --from` or a bind
# mount, or `runner-artifacts-slim`, the same tree without the pack's transport
# archives. A build can then replace the stage with an image built earlier:
#   --build-context runner-artifacts=docker-image://ghcr.io/paperclipai/paperclip-runner@sha256:<digest>
#
# The image identity is a digest of this whole file and of every file under
# the paths `runner-artifacts-context` copies. A test
# (runner-image-identity.test.ts) holds the three rules that make that enough:
# every base image of these stages is pinned by digest, only
# `runner-artifacts-context` reads the build context, and it copies only paths
# in RUNNER_IMAGE_CONTEXT_INPUTS (scripts/runner-image-identity.mjs).

# The Runner's inputs, exactly as the build context supplies them (after
# .dockerignore). Later stages copy from here, so each one is keyed by the
# content of the paths it reads and by nothing else in the repository.
FROM scratch AS runner-artifacts-context
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json /
COPY patches /patches
COPY scripts/create-provider-pack-archive.mjs scripts/link-plugin-dev-sdk.mjs scripts/runner-image-identity.mjs scripts/runner-image-layout.mjs /scripts/
COPY packages/paperclip-eval-kernel /packages/paperclip-eval-kernel
COPY packages/paperclip-runner /packages/paperclip-runner
# build:typescript checks the Runner's generated provider-failure contract
# and the Antigravity model catalog against these copies, which
# @paperclipai/shared owns.
COPY packages/shared/src/provider-failure.generated.ts packages/shared/src/antigravity-models.generated.ts /packages/shared/src/

# Debian bookworm is the oldest glibc any consumer runs, so a daemon compiled
# here also runs on trixie. The pack copies this Node binary as its own
# interpreter, which is why the exact Node release is pinned and part of the
# image identity. The digest is the multi-platform index (amd64 and arm64).
FROM node:24.22.3-bookworm@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496 AS runner-artifacts-node
RUN corepack enable

# The image identity, computed inside the build from the files the build
# actually receives. `--target runner-artifacts-identity` exports it alone, so
# CI can read the digest before it builds. The Dockerfile is copied here
# only: the identity covers its text.
FROM runner-artifacts-node AS runner-artifacts-identity-compute
WORKDIR /workspace
COPY --from=runner-artifacts-context / ./
COPY Dockerfile ./
RUN node scripts/runner-image-identity.mjs --json > /runner-image-identity.json

FROM scratch AS runner-artifacts-identity
COPY --from=runner-artifacts-identity-compute /runner-image-identity.json /runner-image-identity.json

# A version-pinned, checksum-verified rustup on the bookworm base. The
# compiler is the one packages/paperclip-runner/rust-toolchain.toml names. The
# base image supplies the C toolchain.
FROM runner-artifacts-node AS runner-artifacts-toolchain
# cargo strips the release binary itself. The Runner's build stamp records the
# size of every file under dist, so the binary must not change after the build.
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH \
    CARGO_PROFILE_RELEASE_STRIP=symbols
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
COPY --from=runner-artifacts-context /packages/paperclip-runner/rust-toolchain.toml /tmp/runner-toolchain/rust-toolchain.toml
RUN cd /tmp/runner-toolchain && rustup toolchain install && rustc --version

# Compile the daemon from the files Cargo reads, so a TypeScript-only change
# reuses this layer. The Runner's own build below runs the same cargo command
# and finds the target current.
FROM runner-artifacts-toolchain AS runner-artifacts-runnerd
WORKDIR /workspace/packages/paperclip-runner
COPY --from=runner-artifacts-context /packages/paperclip-runner/rust-toolchain.toml ./
COPY --from=runner-artifacts-context /packages/paperclip-runner/runner ./runner
COPY --from=runner-artifacts-context /packages/paperclip-runner/protocol ./protocol
COPY --from=runner-artifacts-context /packages/paperclip-runner/acpx-profiles.json /packages/paperclip-runner/antigravity-distributions.json ./
# Cargo fingerprints source mtimes. Normalize them here and in the build
# below so a fresh checkout cannot invalidate unchanged inputs.
RUN find runner protocol -type f -exec touch -d @0 {} + \
  && touch -d @0 rust-toolchain.toml acpx-profiles.json antigravity-distributions.json \
  && cargo build --release --manifest-path runner/Cargo.toml --locked -p paperclip-runner-core --bin paperclip-runnerd

FROM runner-artifacts-runnerd AS runner-artifacts-build
WORKDIR /workspace
COPY --from=runner-artifacts-context / ./
COPY --from=runner-artifacts-identity /runner-image-identity.json /runner-image-identity.json
# The source revision is provenance, not identity: the commit whose build
# produced this image. PAPERCLIP_BUILD_COMMIT is the fallback so one argument
# stamps a whole `docker build`. Without either, the tree has the daemon and
# the Runner build but no provider pack.
ARG PAPERCLIP_RUNNER_SOURCE_REVISION=""
ARG PAPERCLIP_BUILD_COMMIT=""
# Set to 1 only by .github/workflows/runner-image.yml, which builds the
# publication form of the image. Only then does the pack record
# `runnerInputsDigest`, the identity of this image. Another image build that
# runs this stage inline, with PAPERCLIP_BUILD_COMMIT, builds the same Runner
# but must not claim to be this image.
ARG PAPERCLIP_RUNNER_IMAGE_PUBLICATION=""
# One layer: the install tree and the pnpm store are removed before the layer
# is committed, and the pack is granted a+rX in the layer that writes it. A
# `chmod -R` in a later layer stores every changed file a second time.
#
# The Runner is built with its own scripts, in the order its `build` script
# runs them: the two steps that write build output, between the two that record
# the build stamp. The stamp lets a later build reuse this output
# (server/scripts/prepare-runner-vendor.mjs). The other steps of `build` are
# drift checks that compare committed files across the repository; they write
# nothing, they need files outside the Runner's inputs, and repository CI runs
# them on every pull request. A test fails when `build` gains a step, so that
# a new output step cannot be missed here.
#
# The install is frozen: the identity above covers pnpm-lock.yaml as the build
# received it, and resolving again here would build from a lockfile the
# identity never saw.
#
# The pack's large dependency files get a fixed timestamp before their
# transport archives are written, so each archive has the same bytes while its
# file does. The last commands sort the tree into the layers of the two final
# stages. `dist` is what the Runner's own build writes: its large files change
# with the Runner's source, so they stay with the content that does.
RUN set -eu; \
    revision="${PAPERCLIP_RUNNER_SOURCE_REVISION:-${PAPERCLIP_BUILD_COMMIT}}"; \
    publication="${PAPERCLIP_RUNNER_IMAGE_PUBLICATION}"; \
    case "$publication" in ""|1) ;; *) echo "ERROR: PAPERCLIP_RUNNER_IMAGE_PUBLICATION must be 1 or unset" >&2; exit 1 ;; esac; \
    if [ -n "$publication" ] && [ -z "$revision" ]; then echo "ERROR: a publication build needs PAPERCLIP_RUNNER_SOURCE_REVISION" >&2; exit 1; fi; \
    find packages/paperclip-runner/runner packages/paperclip-runner/protocol -type f -exec touch -d @0 {} +; \
    touch -d @0 packages/paperclip-runner/rust-toolchain.toml packages/paperclip-runner/acpx-profiles.json packages/paperclip-runner/antigravity-distributions.json; \
    pnpm install --frozen-lockfile --filter '@paperclipai/paperclip-runner...' || { \
      echo "ERROR: the frozen install failed. If pnpm reported ERR_PNPM_OUTDATED_LOCKFILE, the committed pnpm-lock.yaml is behind the Runner's manifests. The repository's lockfile refresh fixes that on master. For a local build only, resolve it first: pnpm install --resolution-only --ignore-scripts --no-frozen-lockfile" >&2; \
      exit 1; \
    }; \
    cd packages/paperclip-runner; \
    node scripts/record-build-inputs.mjs --begin; \
    pnpm run build:typescript; \
    pnpm run build:binary; \
    node scripts/record-build-inputs.mjs --finish; \
    cd /workspace; \
    mkdir -p /out /out-large /out-archives /out-transport; \
    if [ -n "$revision" ]; then \
      if [ -n "$publication" ]; then \
        PAPERCLIP_RUNNER_INPUTS_DIGEST="$(node -p 'require("/runner-image-identity.json").digest')"; \
        export PAPERCLIP_RUNNER_INPUTS_DIGEST; \
      fi; \
      PAPERCLIP_RUNNER_SOURCE_REVISION="$revision" node packages/paperclip-runner/scripts/build-provider-pack.mjs /out/provider-pack; \
      find /out/provider-pack -path /out/provider-pack/dist -prune -o -type f -size +1048575c -exec touch -d @0 {} +; \
      node scripts/create-provider-pack-archive.mjs /out/provider-pack; \
      node_modules/.bin/esbuild /out/provider-pack/dist/live/runnerd-codex-transport.js \
        --bundle --platform=node --format=esm --log-level=warning \
        --banner:js='import { createRequire as paperclipCreateRequire } from "node:module"; const require = paperclipCreateRequire(import.meta.url);' \
        --outfile=/out/bundles/runnerd-codex-transport.mjs; \
      node scripts/runner-image-layout.mjs write --out /out --workspace /workspace --identity /runner-image-identity.json --source-revision "$revision" ${publication:+--publication}; \
      chmod -R a+rX /out; \
      node scripts/runner-image-layout.mjs check /out --variant full --expect-source-revision "$revision" ${publication:+--expect-inputs-digest "$PAPERCLIP_RUNNER_INPUTS_DIGEST"}; \
      cd / && /out/provider-pack/node_modules/node/bin/node --input-type=module -e 'const transport = await import("/out/bundles/runnerd-codex-transport.mjs"); if (typeof transport.createCapabilityRunnerdCodexTransport !== "function") process.exit(1);'; \
    else \
      echo "Skipping the provider pack: supply a full PAPERCLIP_RUNNER_SOURCE_REVISION or PAPERCLIP_BUILD_COMMIT to build a complete Runner image"; \
      node scripts/runner-image-layout.mjs write --out /out --workspace /workspace --identity /runner-image-identity.json; \
      chmod -R a+rX /out; \
      node scripts/runner-image-layout.mjs check /out --variant full --allow-unstamped; \
    fi; \
    /out/paperclip-runnerd --build-metadata > /dev/null; \
    cd /out; \
    find provider-pack -path provider-pack/dist -prune -o -type f -size +1048575c \
      -exec sh -c 'mkdir -p "/out-large/$(dirname "$1")" && mv "$1" "/out-large/$1"' _ {} \; ; \
    if [ -f provider-pack.archive.json ]; then \
      mkdir -p /out-archives/provider-pack.archives /out-transport; \
      node -e 'for (const [index, file] of require("/out/provider-pack.archive.json").files.entries()) if (!file.path.startsWith("dist/")) console.log(index)' > /tmp/stable-archives; \
      while read -r index; do mv "provider-pack.archives/$index.tar.zst" /out-archives/provider-pack.archives/; done < /tmp/stable-archives; \
      rm /tmp/stable-archives; \
      mv provider-pack.archives provider-pack.archive.json /out-transport/; \
    fi; \
    find /out-large /out-archives -exec touch -h -d @0 {} +; \
    cd /; \
    rm -rf /workspace /root/.local/share/pnpm /root/.cache

# Two variants of one build. Both are plain file trees, and each `COPY --link`
# is one layer, independent of the layers under it. The layers are split by
# how often their content changes, so a new image shares its large layers with
# the one before it; the stage above gives the files of layers 1 and 3 a fixed
# timestamp, so those layers have the same bytes whenever their files do.
#   1. provider pack dependency files of 1 MiB or more (provider binaries and
#      Node), which change with a provider version or the Node pin;
#   2. everything else, which changes with every Runner source change.
# `runner-artifacts-slim` is these two layers: the Runner without the pack's
# transport form. `runner-artifacts` is the same two layers, then
#   3. the transport archive of each file in layer 1, as stable as layer 1;
#   4. the other transport archives, the overlay archive and the receipt,
#      which change with layer 2.
# Layers 3 and 4 hold the transport archives and their receipt and nothing
# else, so a reader can fetch all of them without the pack.
# `runner-image-oci.mjs check-layers` checks all of this on built images.
# Every path is where it would be in a single layer; consumers copy by path.
FROM scratch AS runner-artifacts-slim
COPY --link --from=runner-artifacts-build /out-large/ /
COPY --link --from=runner-artifacts-build /out/ /

FROM runner-artifacts-slim AS runner-artifacts
COPY --link --from=runner-artifacts-build /out-archives/ /
COPY --link --from=runner-artifacts-build /out-transport/ /

FROM deps AS build
WORKDIR /app
COPY --exclude=docker/remote-runtimes . .
COPY --from=runner-artifacts /runner-package/dist /app/packages/paperclip-runner/dist
COPY --from=runner-artifacts /runner-package/node_modules/.cache/paperclip-runner-build-inputs.json /app/packages/paperclip-runner/node_modules/.cache/paperclip-runner-build-inputs.json
ARG PAPERCLIP_RUNNER_EXPECT_INPUTS_DIGEST=""
RUN --mount=type=bind,from=runner-artifacts,source=/runner-image.json,target=/tmp/runner-image.json \
  node scripts/check-runner-image-expectation.mjs /tmp/runner-image.json
ENV PAPERCLIP_RUNNER_VENDOR_REQUIRE_CURRENT=1
RUN node server/scripts/prepare-runner-vendor.mjs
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
# Drop non-runtime test suites, documentation, maps, and Rust sources so the
# per-commit /app layer stays small and fast to pull on deploy.
RUN rm -rf tests doc docs maps packages/paperclip-runner/runner \
    ui/src ui/storybook ui/public screenshots releases rules announcements evals \
    .claude .devin .greptile packages/db/src/migrations/meta/*_snapshot.json \
  && find . -name node_modules -prune -o -type d -name __tests__ -prune -exec rm -rf {} + \
  && find . -name node_modules -prune -o -type f \( -name '*.test.ts' -o -name '*.test.tsx' -o -name '*.test.mts' -o -name '*.test.cts' -o -name '*.test.js' -o -name '*.test.jsx' -o -name '*.test.mjs' -o -name '*.test.cjs' -o -name '*.spec.ts' -o -name '*.spec.tsx' -o -name '*.tsbuildinfo' \) -exec rm -f {} + \
  && mkdir -p /app/server/provider-assets \
  && find /app/server/provider-assets -exec touch -h -d @0 {} +

# Remote OpenCode and ACPX runs require a controller-owned provider pack to
# verify the sandbox installation or stage matching assets. Ship it in the
# standard image so downstream Cloud compositions inherit the same artifacts.
# Grok's native executable stays an external sandbox prerequisite; this pack
# contains only its launcher.
FROM base AS runner-provider-pack
# Unstamped local builds remain usable, but cannot qualify a remote pack.
# Never invent a source revision to make an unqualified pack look verified.
# The pack is ~2.5 GB of provider binaries that change only when a provider
# version does, next to small files that change on every commit (the manifest
# carries the source revision). Move both the large pack files and their
# corresponding stable transport archives (.tar.zst for non-dist/ files) to
# their own trees so production can copy them as linked layers that stay
# identical between commits. Normalized mtimes keep those layers' bytes
# identical when this stage reruns.
RUN --mount=type=bind,from=runner-artifacts,target=/runner-artifacts \
  mkdir -p /provider-pack /provider-pack-large /provider-pack-archives-stable/provider-pack.archives /provider-pack-transport \
  && if [ -f /runner-artifacts/provider-pack/provider-pack.json ]; then \
    cp -a /runner-artifacts/provider-pack/. /provider-pack/ \
      && cp -a /runner-artifacts/provider-pack.archives /runner-artifacts/provider-pack.archive.json /provider-pack-transport/; \
  else \
    echo "Skipping remote provider pack: supply a full PAPERCLIP_BUILD_COMMIT to enable remote OpenCode/ACPX execution"; \
  fi \
  && if [ -f /provider-pack/provider-pack.json ]; then \
    gosu 65534:65534 node -e 'const fs = require("node:fs"); const path = require("node:path"); const root = "/provider-pack"; const stat = fs.lstatSync(path.join(root, "provider-pack.json")); if (stat.uid !== 0 || stat.gid !== 0) process.exit(1); const manifest = JSON.parse(fs.readFileSync(path.join(root, "provider-pack.json"), "utf8")); for (const artifact of Object.values(manifest.payload.artifacts)) fs.readFileSync(path.join(root, artifact.path)); fs.accessSync(path.join(root, manifest.payload.artifacts.nodeCommand.path), fs.constants.X_OK); if (fs.existsSync("/provider-pack-transport/provider-pack.archive.json")) { const receipt = JSON.parse(fs.readFileSync("/provider-pack-transport/provider-pack.archive.json", "utf8")); if (Array.isArray(receipt.files)) { fs.accessSync("/provider-pack-transport/provider-pack.archives/overlay.tar.zst", fs.constants.R_OK); for (let i = 0; i < receipt.files.length; i++) fs.accessSync(path.join("/provider-pack-transport/provider-pack.archives", `${i}.tar.zst`), fs.constants.R_OK); } }'; \
  fi \
  && if [ -f /provider-pack-transport/provider-pack.archive.json ]; then \
    node -e 'for (const [index, file] of require("/provider-pack-transport/provider-pack.archive.json").files.entries()) if (!file.path.startsWith("dist/")) console.log(index)' > /tmp/stable-archives \
      && while read -r index; do mv "/provider-pack-transport/provider-pack.archives/$index.tar.zst" /provider-pack-archives-stable/provider-pack.archives/; done < /tmp/stable-archives \
      && rm /tmp/stable-archives; \
  fi \
  && cd /provider-pack \
  && find . -type f -size +1048575c -exec sh -c 'mkdir -p "/provider-pack-large/$(dirname "$1")" && mv "$1" "/provider-pack-large/$1"' _ {} \; \
  && find /provider-pack-large -exec touch -h -d @0 {} + \
  && find /provider-pack-archives-stable -exec touch -h -d @0 {} + \
  && find /provider-pack /provider-pack-transport -exec touch -h -d @0 {} +

FROM base AS production-app-verify
ARG USER_UID=1000
ARG USER_GID=1000
WORKDIR /app
COPY --link --chown=${USER_UID}:${USER_GID} --from=prod-deps /app/node_modules /app/node_modules
COPY --link --chown=${USER_UID}:${USER_GID} --from=prod-deps /package-modules/ /app/
ARG PAPERCLIP_BUILD_COMMIT=""
# Pre-materialize the cached ~900 MB prod-deps layers at T=0 in parallel with
# the `build` stage (~96s) instead of waiting until `build` finishes and
# stalling the post-build critical path by ~28s.
RUN --mount=type=tmpfs,target=/tmp \
  test -d /app/node_modules && printf '%s\n' "${PAPERCLIP_BUILD_COMMIT}" > /tmp/paperclip-verify-commit
COPY --link --chown=${USER_UID}:${USER_GID} --exclude=node_modules --exclude=**/node_modules --exclude=server/provider-assets --from=build /app /app
COPY --link --chown=${USER_UID}:${USER_GID} --from=build /app/packages/paperclip-runner/node_modules/.cache/paperclip-runner-build-inputs.json /app/packages/paperclip-runner/node_modules/.cache/paperclip-runner-build-inputs.json
# Managed plugin workers start with tsx's loader from server/node_modules
# (server/src/services/bundled-plugin-runtime.ts), `pnpm paperclipai ...` runs
# the CLI source through that same tsx, and dangling links break module
# resolution and Cloud package qualification. Run all three checks in a single
# container invocation before writing `/out/paperclip-runner-build-inputs.json`.
RUN --mount=type=tmpfs,target=/tmp \
  set -eu; \
  ( \
    find /app -xtype l -print > /tmp/paperclip-dangling-links; \
    if [ -s /tmp/paperclip-dangling-links ]; then echo "ERROR: dangling links in /app:" >&2; head -n 20 /tmp/paperclip-dangling-links >&2; exit 1; fi \
  ) & \
  links_pid=$!; \
  node --input-type=module -e 'const { createRequire } = await import("node:module"); const { spawnSync } = await import("node:child_process"); const { resolveBundledPluginRuntimeLoader } = await import("/app/server/dist/services/bundled-plugin-runtime.js"); resolveBundledPluginRuntimeLoader(); const require = createRequire(import.meta.url); const cmd = `${require("/app/package.json").scripts.paperclipai} --version`; const res = spawnSync("sh", ["-c", cmd], { cwd: "/app", stdio: "inherit" }); if (res.error) throw res.error; if (res.status !== 0) process.exit(res.status ?? 1);'; \
  wait "$links_pid"; \
  mkdir -p /out; \
  cp -p /app/packages/paperclip-runner/node_modules/.cache/paperclip-runner-build-inputs.json /out/paperclip-runner-build-inputs.json

FROM base AS macos-runner-runtime-install
WORKDIR /app
ARG PAPERCLIP_BUILD_COMMIT=""
ARG PAPERCLIP_MACOS_RUNTIME_INPUTS_DIGEST=""
RUN --mount=type=bind,source=docker/remote-runtimes,target=/tmp/paperclip-remote-runtimes \
  --mount=type=bind,source=scripts/macos-runner-runtime.mjs,target=/app/scripts/macos-runner-runtime.mjs \
  --mount=type=bind,source=packages/paperclip-runner/package.json,target=/app/packages/paperclip-runner/package.json \
  --mount=type=bind,source=packages/paperclip-runner/src/live/runner-binary.ts,target=/app/packages/paperclip-runner/src/live/runner-binary.ts \
  mkdir -p /opt/paperclip-runner/remote-runtimes \
  && node /app/scripts/macos-runner-runtime.mjs install /tmp/paperclip-remote-runtimes /opt/paperclip-runner/remote-runtimes "${PAPERCLIP_BUILD_COMMIT}" "${PAPERCLIP_MACOS_RUNTIME_INPUTS_DIGEST}" \
  && chmod -R a+rX /opt/paperclip-runner/remote-runtimes \
  && find /opt/paperclip-runner/remote-runtimes -exec touch -h -d @0 {} +

FROM base AS production
ARG USER_UID=1000
ARG USER_GID=1000
# Refreshes the tool layer below when it changes (CI stamps an ISO week, so
# the @latest CLI tools and Debian security updates advance weekly). Without
# it the cached layer would freeze them until an unrelated cache bust.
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
  && npm cache clean --force \
  && rm -rf /root/.npm /root/.cache \
  && apt-get update \
  && apt-get upgrade -y --no-install-recommends \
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
COPY --from=tailscale-client /out/tailscale /out/tailscaled /usr/local/bin/
COPY --from=tailscale-client /out/LICENSE /usr/local/share/licenses/tailscale/LICENSE
RUN gosu node tailscale version && gosu node tailscaled --version
COPY --from=gh-client /out/bin/gh /usr/local/bin/gh
COPY --from=gh-client /out/LICENSE /usr/local/share/licenses/gh/LICENSE
RUN gosu node gh --version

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

# Self-contained MCP server tree with resolved dependencies (npm pack + install).
COPY --chown=0:0 --chmod=go-w --from=build /opt/paperclip-mcp /opt/paperclip-mcp
# Installed runtime dependencies change only with the lockfile. They are
# copied from the prod-deps stage as their own linked layer so a commit that
# leaves the lockfile alone neither re-copies them onto the parent layer nor
# pushes or pulls them again. The build stage writes nothing under the root
# node_modules, so the rest of /app is copied without it.
COPY --link --chown=0:0 --chmod=go-w --from=prod-deps /app/node_modules /app/node_modules

# Provider-pack binaries, transport archives, and readability check sit BEFORE
# the per-commit /app copy so every layer below /app stays small (~373 MB
# instead of ~2.46 GB). Docker's overlay2 graphdriver keys pulled layers by
# chainID (parent chain + diffID), so placing ~2.08 GB of unchanged
# provider-pack layers after /app forced every `docker pull` (both the CI PID 1
# probe and staging/production deploys) to re-download and re-extract them and
# forced BuildKit to materialize the 2.18 GB runner-provider-pack stage on
# every commit.
COPY --link --chown=0:0 --from=runner-provider-pack /provider-pack-large/ /opt/paperclip-runner/provider-pack/
COPY --link --chown=0:0 --from=runner-provider-pack /provider-pack-archives-stable/ /opt/paperclip-runner/
COPY --link --chown=0:0 --from=runner-provider-pack /provider-pack /opt/paperclip-runner/provider-pack
COPY --link --chown=0:0 --from=runner-provider-pack /provider-pack-transport/ /opt/paperclip-runner/
ENV PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH=/opt/paperclip-runner/provider-pack

COPY --link --chown=0:0 --from=macos-runner-runtime-install /opt/paperclip-runner/remote-runtimes /opt/paperclip-runner/remote-runtimes
COPY --link --chown=0:0 --chmod=go-w --from=build /app/server/provider-assets /app/server/provider-assets
COPY --link --chown=0:0 --chmod=go-w --exclude=node_modules --exclude=**/node_modules --exclude=server/provider-assets --from=build /app /app
COPY --link --chown=0:0 --chmod=go-w --from=prod-deps /package-modules/ /app/
COPY --link --chown=0:0 --chmod=go-w --from=production-app-verify /out/paperclip-runner-build-inputs.json /app/packages/paperclip-runner/node_modules/.cache/paperclip-runner-build-inputs.json

# SUP-12903: every /app copy is root-owned and strips group/other write, so
# uid-1000 agent runs cannot modify executed control-plane code or forge
# content-based deploy probes. Per-copy `go-w` preserves executable bits and
# avoids a recursive RUN that would duplicate every dependency in a new layer.

ARG PAPERCLIP_BUILD_COMMIT=""
ARG PAPERCLIP_BUILD_VERSION=""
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
  done; \
  find /app/packages/plugins/sandbox-providers -exec touch -h -d @0 {} +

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
FROM base AS cloud-server-deps
WORKDIR /app
COPY package.json .npmrc ./
COPY server/package.json server/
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
  pnpm add --ignore-workspace --no-lockfile $specifiers; \
  find /app/.cloud-server-deps/node_modules -exec touch -h -d @0 {} +

FROM production AS cloud
ARG USER_UID=1000
ARG USER_GID=1000
COPY --link --chown=${USER_UID}:${USER_GID} --from=cloud-plugins /app/packages/plugins/sandbox-providers /app/packages/plugins/sandbox-providers
# Land the isolated install inside the server's own `node_modules`, the
# directory Node's module resolution walks up to from `/app/server` for
# both a CommonJS `require.resolve` and an ECMAScript `import` — an entry
# on `NODE_PATH` would satisfy only the first and silently fail the second.
COPY --link --chown=${USER_UID}:${USER_GID} --from=cloud-server-deps /app/.cloud-server-deps/node_modules /app/server/node_modules
RUN dangling="$(find /app -xtype l -print | head -n 20)"; \
  if [ -n "$dangling" ]; then echo "ERROR: dangling links in /app:" >&2; echo "$dangling" >&2; exit 1; fi
