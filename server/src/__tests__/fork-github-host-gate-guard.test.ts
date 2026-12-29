import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// TEA-Core fork (fold 2c, decision D1): static call-site guard for the GitHub host-mode gate.
//
// Local and SSH runs are host mode unless PAPERCLIP_GITHUB_MANAGED_EXECUTION=on. That only
// holds while every run-bearing git credential provider is told the run's ENVIRONMENT driver,
// and while the tool-plane consumers stay on upstream semantics. A count change here means a
// site was added or removed: classify it as run-bearing (pass environmentDriver), tool-plane
// (upstream semantics) or non-run (no heartbeatRunId, host by default) per fold decision D1,
// then update the map. After a fold, recount on the base tree alone (self-count trap).

const serverSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function productionSources(): Map<string, string> {
  const sources = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__tests__" || entry.name === "node_modules") continue;
        walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        sources.set(path.relative(serverSrc, full).split(path.sep).join("/"), readFileSync(full, "utf8"));
      }
    }
  };
  walk(serverSrc);
  return sources;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function callCounts(sources: Map<string, string>, name: string): Record<string, number> {
  const call = new RegExp(`(?<![\\w.])${escapeRegExp(name)}\\(`, "g");
  const definition = new RegExp(`function ${escapeRegExp(name)}\\(`, "g");
  const counts: Record<string, number> = {};
  for (const [file, source] of sources) {
    const count = (source.match(call)?.length ?? 0) - (source.match(definition)?.length ?? 0);
    if (count > 0) counts[file] = count;
  }
  return counts;
}

function literalCounts(sources: Map<string, string>, literal: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [file, source] of sources) {
    const count = source.split(literal).length - 1;
    if (count > 0) counts[file] = count;
  }
  return counts;
}

/** Argument text of every `name(` call, sliced to its matching `)` with a paren-depth counter. */
function callArguments(source: string, name: string): string[] {
  const call = new RegExp(`(?<![\\w.])${escapeRegExp(name)}\\(`, "g");
  const args: string[] = [];
  for (const match of source.matchAll(call)) {
    const start = match.index! + match[0].length;
    let depth = 1;
    let index = start;
    while (index < source.length && depth > 0) {
      const char = source[index];
      if (char === "(") depth += 1;
      else if (char === ")") depth -= 1;
      index += 1;
    }
    args.push(source.slice(start, index - 1));
  }
  return args;
}

const CLASSIFY =
  "A count change requires classifying the site as run-bearing (pass environmentDriver), tool-plane (upstream semantics) or non-run, per fold decision D1.";

describe("fold decision D1 call-site guard", () => {
  const sources = productionSources();

  it("reads the real server source tree", () => {
    const files = [...sources.keys()];
    expect(files.filter((file) => file.startsWith("services/")).length).toBeGreaterThan(50);
    expect(files.filter((file) => file.startsWith("routes/")).length).toBeGreaterThan(10);
    expect(sources.has("services/heartbeat.ts")).toBe(true);
    expect(sources.has("services/git-credentials.ts")).toBe(true);
  });

  it("pins production call counts for the GitHub credential and identity surface", () => {
    const expected: Record<string, Record<string, number>> = {
      createGitRemoteAuthProvider: {
        // D6 removed executeRun's sandbox-only credential probe (5 -> 4).
        // Slice 2d re-raised it to 5: folding upstream #13442 (8f1905d34) adds the
        // project-repositories preparation site, which mints a provider for each extra
        // repo workspace. It is classified RUN-BEARING per D1 and passes environmentDriver
        // (selectedEnvironmentForConfig?.driver ?? null) -- upstream's own version omits it,
        // which would have silently re-armed managed identity in host mode.
        // Upstream then split heartbeat.ts into services/heartbeat/ modules; the anchor,
        // managed-clone and project-repositories sites moved to heartbeat/workspaces.ts.
        // That module also gains upstream's reused git worktree anchor (#15528), whose
        // original-repository clone is RUN-BEARING and passes environmentDriver (5 + 1 -> 6).
        // The executor's workspace-preparation site moved into heartbeat/workspace-preparation.ts
        // (RUN-BEARING, passes environmentDriver).
        "services/heartbeat/workspace-preparation.ts": 1,
        "services/heartbeat/workspaces.ts": 5,
        "services/execution-workspace-provisioning.ts": 1,
        // Upstream's task-repository admission mints one provider per admission. It is
        // RUN-BEARING (heartbeatRunId) and passes environmentDriver. Fold s3f: upstream's
        // remote-workspace admission branch adds a second RUN-BEARING site (1 -> 2), which
        // also passes environmentDriver.
        "services/execution-workspace-repositories.ts": 2,
        // The workspace refresh fetch is NON-RUN: it supplies no heartbeatRunId, so D1 keeps
        // host credentials by default.
        "services/execution-workspaces.ts": 1,
        "routes/execution-workspaces.ts": 1,
      },
      resolveManagedGitHubIdentitySelection: {
        "services/heartbeat/execution-configuration.ts": 1,
        "services/git-credentials.ts": 3,
        // Upstream's extra batched branch remains TOOL-PLANE: it resolves the
        // same server-side connection, never a credential for the run host.
        "services/tool-gateway.ts": 4,
        // The additional completed-auth check only decides whether to show a
        // connection card. It does not project credentials into a run host.
        "services/connection-intents.ts": 2,
      },
      resolveManagedGitHubCredential: {
        "services/git-credentials.ts": 1,
        "services/github-operation-credentials.ts": 1,
        // Upstream's link preview resolves only the viewer's own connection
        // for a board read: TOOL-PLANE per D1, never a run's environment.
        "services/github-link-preview.ts": 1,
        // Upstream's project Git authorization (private project sources) is TOOL-PLANE per D1:
        // the control plane clones with the board-consented project grant; the token is
        // transient and never projected into a run's environment.
        "services/project-git-authorization.ts": 1,
      },
      // The native session executor only runs this under input.managedGitHub, which heartbeat
      // sets to `!useHostGitHub && selection.configured`: the driver gate is upstream of the site.
      // skill-source-github-access.ts (upstream #14713, GitHub-synced skill sources) is
      // TOOL-PLANE per D1: the control plane reads the repository over the GitHub API with a
      // Bearer header for an authenticated agent run; the token never reaches the run's host.
      resolveGitHubOperationCredentials: {
        "services/git-credentials.ts": 1,
        "routes/connection-intents.ts": 1,
        "services/native-runtime/native-session-executor.ts": 1,
        "services/skill-source-github-access.ts": 1,
        // Project Git authorization's run-scoped arm (TOOL-PLANE, see above): the control plane
        // resolves the run's operation credential for a server-side clone only.
        "services/project-git-authorization.ts": 1,
      },
      // Upstream moved both run-preparation sites to heartbeat/run-preparation.ts.
      filterResolvedGitHubConnectionsForRun: {
        "services/heartbeat/run-preparation.ts": 2,
        "services/native-runtime/runtime-context.ts": 1,
        // TOOL-PLANE: both server-side call sites filter consented connections
        // for a gateway listing; neither projects credentials into the run environment.
        "services/tool-gateway.ts": 2,
      },
      // D3: executeRun reaches the probe only through prepareGitExecutionEnvironmentWithHostFallback,
      // which receives the binding by reference (see git-context-probe-fallback.test.ts).
      prepareGitHubExecutionEnvironment: {},
      // Upstream moved heartbeat's staging into prepareHeartbeatGitHubLaunchers (still under
      // `if (!useHostGitHub)`); the native session supervisor stages managed access only for
      // input.managedGitHub, which is host-gated at the same decision.
      prepareHeartbeatGitHubLaunchers: { "services/heartbeat.ts": 1 },
      prepareGitHubOperationLaunchers: {},
      forkForcesHostGitHub: {
        "services/git-credentials.ts": 1,
        "services/heartbeat/execution-configuration.ts": 1,
      },
    };
    for (const [name, counts] of Object.entries(expected)) {
      expect(callCounts(sources, name), `${name}: ${CLASSIFY}`).toEqual(counts);
    }
    expect(literalCounts(sources, "prepareLaunchers({"), "Native GitHub access stages the injected operation launchers").toEqual({
      "services/heartbeat-github-launchers.ts": 1,
      "services/native-runtime/native-github-access.ts": 1,
    });
    // The github_credentials runtime token is minted only inside executeRun's managed branch.
    expect(literalCounts(sources, 'scope: "github_credentials"'), CLASSIFY).toEqual({
      "services/heartbeat.ts": 1,
    });
  });

  it("threads the environment driver into every run-bearing git credential provider", () => {
    let runBearing = 0;
    for (const [file, source] of sources) {
      for (const args of callArguments(source, "createGitRemoteAuthProvider")) {
        if (!args.includes("heartbeatRunId")) continue;
        runBearing += 1;
        expect(args, `${file}: a run-bearing createGitRemoteAuthProvider call must pass environmentDriver (fold decision D1)`).toContain(
          "environmentDriver",
        );
      }
    }
    expect(runBearing).toBeGreaterThan(0);
  });

  it("wraps upstream's useHostGitHub with the environment-driver gate", () => {
    const heartbeat = sources.get("services/heartbeat/execution-configuration.ts")!;
    const start = heartbeat.indexOf("const useHostGitHub =");
    expect(start).toBeGreaterThan(-1);
    expect(heartbeat.indexOf("const useHostGitHub =", start + 1)).toBe(-1);
    const expression = heartbeat.slice(start + "const useHostGitHub =".length, heartbeat.indexOf(";", start));
    expect(expression.trimStart().startsWith("forkHostGitHub ||")).toBe(true);
    const [gateArgs] = callArguments(heartbeat, "forkForcesHostGitHub");
    expect(gateArgs).toContain("selectedEnvironmentForConfig?.driver");
    expect(gateArgs).not.toMatch(/driverKind|driver_kind/);
  });

  it("gates the provider's run-identity branch on host mode, not on the env flag alone", () => {
    const gitCredentials = sources.get("services/git-credentials.ts")!;
    expect(gitCredentials).toContain("if (!hostGitHub && db && context?.heartbeatRunId && context.agentId)");
    expect(gitCredentials).not.toContain("managedExecutionEnabled(env) && db");
    // D1-b (operator accepted, amends I2): host mode skips the provider's managed-identity arm.
    expect(gitCredentials).toContain("managedPromise ??= db && !hostGitHub");
  });

  // Fold decision D6 (+ D5): upstream #13005 removed the run-env GitHub credential projection.
  // The fork's sandbox-only copy is gone; a clean resurrection by a later fold or rebase fails here.
  it("executeRun carries no run-env GitHub credential projection and gates the PAT binding on host mode", () => {
    expect(sources.get("services/heartbeat.ts")!).not.toContain("credential-probe.git");
    const heartbeat = sources.get("services/heartbeat/execution-configuration.ts")!;
    expect(heartbeat).not.toContain("credential-probe.git");
    expect(heartbeat).not.toContain("githubRunAuth");
    expect(heartbeat.match(/\bGIT_CREDENTIAL_TOKEN_ENV_KEY\b/g)).toBeNull();
    const start = heartbeat.indexOf("const pushCredentialBindingRequired = requiresPushCredentialBinding({");
    const end = heartbeat.indexOf("if (secretManifest.length > 0) {", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const slice = heartbeat.slice(start, end);
    expect(slice.split("resolveExecutionRunAdapterConfig({").length - 1).toBe(1);
    expect(slice).not.toContain("trustedEnvProjection");
    expect(slice).not.toContain("createGitRemoteAuthProvider(");
    expect(slice.split("managedGitHubCredentials: !useHostGitHub").length - 1).toBeLessThanOrEqual(1);
    expect(slice).toMatch(/requiredScopedEnvBinding:\s*pushCredentialBindingRequired && useHostGitHub/);
  });

  // Fold decision D7 / invariant I8: the push-remote checkout validation is never waived and was
  // dropped once by an upstream relocation; it must stay exactly one production call.
  it("keeps the push-remote checkout validation call exactly once outside __tests__", () => {
    expect(
      literalCounts(sources, "await assertPushCapabilityCheckoutValid("),
      "a change requires re-checking I8 (SUP-15639): the checkout validation must run on every push-capable local run",
    ).toEqual({ "services/heartbeat.ts": 1 });
  });
});
