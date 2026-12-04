import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const script = new URL("../setup-paperclip-worktree.sh", import.meta.url).pathname;
const runtimeScript = new URL("../provision-worktree-runtime.sh", import.meta.url).pathname;

// Keep the PATH minimal so the fallback ladder is deterministic: node must be
// reachable, but a globally installed `paperclipai` must not shadow the paths
// under test.
const cleanupDirs = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanupDirs.push(dir);
  return dir;
}

// Upstream puts `path.dirname(process.execPath)` on the PATH directly, which also
// exposes everything else installed beside node -- including a global
// `paperclipai`, the very shadow the fallback ladder below is meant to exclude.
// Expose node through an otherwise-empty directory instead.
const nodeOnlyBin = makeTempDir("paperclip-provision-nodebin-");
fs.symlinkSync(process.execPath, path.join(nodeOnlyBin, "node"));
const testPath = [nodeOnlyBin, "/usr/bin", "/bin"].join(":");

/**
 * A control plane's own instance home. A managed project checkout carries no
 * instance config of its own, so this is the seed source the scripts fall back to.
 */
function makeInstanceHome() {
  const home = makeTempDir("paperclip-provision-instance-home-");
  fs.mkdirSync(path.join(home, "instances", "default"), { recursive: true });
  fs.writeFileSync(path.join(home, "instances", "default", "config.json"), "{}\n");
  return home;
}

test.after(() => {
  for (const dir of cleanupDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Writes a fake base workspace whose "tsx runner" is a plain node script, so
 * the provision script's health check and init call can be steered per test.
 *
 * helpExit: exit code for `... index.ts --help` (the health check boot).
 * initExit: exit code for `... index.ts worktree init ...`; on 0 the fake CLI
 *           writes a marker config so tests can tell CLI init from fallback.
 */
function makeBaseWorkspace({ helpExit, initExit, ensureExit = 0 }) {
  const baseCwd = makeTempDir("paperclip-provision-base-");
  const runnerPath = path.join(baseCwd, "cli", "node_modules", "tsx", "dist", "cli.mjs");
  const entryPath = path.join(baseCwd, "cli", "src", "index.ts");
  fs.mkdirSync(path.dirname(runnerPath), { recursive: true });
  fs.mkdirSync(path.dirname(entryPath), { recursive: true });
  fs.writeFileSync(entryPath, "// fake CLI entry\n");
  fs.writeFileSync(
    runnerPath,
    `
import fs from "node:fs";
const cliArgs = process.argv.slice(3);
fs.appendFileSync(${JSON.stringify(path.join(baseCwd, "cli-invocations.log"))}, JSON.stringify(cliArgs) + "\\n");
if (cliArgs.includes("--help")) {
  if (${helpExit} !== 0) console.error("ERR_MODULE_NOT_FOUND: drizzle-orm");
  process.exit(${helpExit});
}
if (cliArgs[0] === "worktree" && cliArgs[1] === "init") {
  if (${initExit} !== 0) {
    console.error("fake worktree init failure");
    process.exit(${initExit});
  }
  fs.mkdirSync(".paperclip", { recursive: true });
  fs.writeFileSync(".paperclip/config.json", JSON.stringify({ $meta: { source: "fake-cli" } }));
  fs.writeFileSync(".paperclip/.env", "PAPERCLIP_IN_WORKTREE=true\\n");
  process.exit(0);
}
if (cliArgs[0] === "worktree" && cliArgs[1] === "ensure-seeded") {
  // Mirror the real CLI's resolveRegisteredWorktreeSeedSource source checks:
  // a missing, symlinked, or alias-named explicit source is refused.
  const fromConfigIndex = cliArgs.indexOf("--from-config");
  if (fromConfigIndex !== -1) {
    const sourceConfig = cliArgs[fromConfigIndex + 1];
    let sourceCanonical;
    try {
      sourceCanonical = fs.realpathSync(sourceConfig);
    } catch {
      console.error("Registered source Paperclip config does not exist at " + sourceConfig + ".");
      process.exit(1);
    }
    if (sourceCanonical !== sourceConfig) {
      console.error("Explicit source Paperclip config must be a canonical path and cannot use a symlink alias.");
      process.exit(1);
    }
    if (sourceCanonical === fs.realpathSync(".paperclip/config.json")) {
      console.error("Source and target Paperclip configs are the same canonical file.");
      process.exit(1);
    }
  }
  if (${ensureExit} !== 0) {
    console.error("fake worktree ensure-seeded failure");
    process.exit(${ensureExit});
  }
  fs.rmSync(".paperclip/seed-pending", { force: true });
  fs.rmSync(".paperclip/seed-complete", { force: true });
  fs.writeFileSync(".paperclip/seed-manifest.json", JSON.stringify({
    version: 2,
    source: { instanceId: "base-source", configPath: ${JSON.stringify(path.join(baseCwd, ".paperclip", "config.json"))} },
    snapshotAt: "2026-08-19T00:00:00.000Z",
    seedMode: "minimal",
    migrationRevision: "0142_test.sql",
    targetInstanceId: "target-test",
    phase: "complete",
    state: "verified",
    attemptId: "attempt-test",
    startedAt: "2026-08-19T00:00:00.000Z",
    finishedAt: "2026-08-19T00:01:00.000Z",
    diagnostics: [{ phase: "complete", status: "succeeded", at: "2026-08-19T00:01:00.000Z" }],
  }) + "\\n");
  process.exit(0);
}
process.exit(0);
`,
  );
  return baseCwd;
}

function runProvision(baseCwd, { pathPrefix, setupWorktree, setupInstance, existingWorktree } = {}) {
  const worktreeCwd = existingWorktree ?? makeTempDir("paperclip-provision-worktree-");
  setupWorktree?.(worktreeCwd);
  const worktreesHome = makeTempDir("paperclip-provision-home-");
  const paperclipHome = makeInstanceHome();
  setupInstance?.(paperclipHome);
  const result = spawnSync("bash", [script], {
    cwd: worktreeCwd,
    encoding: "utf8",
    env: {
      PATH: pathPrefix ? `${pathPrefix}:${testPath}` : testPath,
      HOME: os.homedir(),
      PAPERCLIP_WORKSPACE_BASE_CWD: baseCwd,
      PAPERCLIP_WORKSPACE_CWD: worktreeCwd,
      PAPERCLIP_WORKSPACE_BRANCH: "feature/provision-test",
      PAPERCLIP_WORKTREES_DIR: worktreesHome,
      PAPERCLIP_HOME: paperclipHome,
      PAPERCLIP_PROJECT_WORKSPACE_ID: "project-workspace-1",
      PAPERCLIP_SEED_EXPECTED_COMPANY_ID: "company-1",
    },
  });
  return { result, worktreeCwd, worktreesHome, paperclipHome };
}

function runRuntimeProvision(baseCwd, worktreeCwd, { paperclipConfig } = {}) {
  const worktreesHome = makeTempDir("paperclip-provision-runtime-home-");
  const paperclipHome = makeInstanceHome();
  return spawnSync("bash", [runtimeScript], {
    cwd: worktreeCwd,
    encoding: "utf8",
    env: {
      PATH: testPath,
      HOME: os.homedir(),
      PAPERCLIP_WORKSPACE_BASE_CWD: baseCwd,
      PAPERCLIP_WORKSPACE_CWD: worktreeCwd,
      PAPERCLIP_WORKSPACE_BRANCH: "feature/provision-runtime-test",
      PAPERCLIP_WORKTREES_DIR: worktreesHome,
      PAPERCLIP_HOME: paperclipHome,
      ...(paperclipConfig ? { PAPERCLIP_CONFIG: paperclipConfig } : {}),
      PAPERCLIP_PROJECT_WORKSPACE_ID: "project-workspace-1",
      PAPERCLIP_COMPANY_ID: "company-1",
    },
  });
}

// An env-only worktree: a pre-seeded self-contained .paperclip config with
// seed-pending, and an instance home that has no config.json on disk.
function makeEnvOnlyWorktree(prefix) {
  const worktreeCwd = makeTempDir(prefix);
  const emptyInstanceHome = makeTempDir(`${prefix}instance-`);
  fs.mkdirSync(path.join(emptyInstanceHome, "instances", "default"), { recursive: true });
  fs.mkdirSync(path.join(worktreeCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "config.json"), "{}\n");
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "seed-pending"), "{}\n");
  return { worktreeCwd, emptyInstanceHome };
}

// Runs the runtime provisioner in the env-only shape: base is a plain checkout,
// only DATABASE_URL in env. `paperclipConfig` optionally sets PAPERCLIP_CONFIG;
// `pathPrefix` puts a directory before the test PATH and `extraEnv` adds
// variables.
function runEnvOnlyRuntimeProvision(
  baseCwd,
  worktreeCwd,
  { emptyInstanceHome, paperclipConfig, pathPrefix, extraEnv = {} },
) {
  const worktreesHome = makeTempDir("paperclip-provision-runtime-env-only-home-");
  return spawnSync("bash", [runtimeScript], {
    cwd: worktreeCwd,
    encoding: "utf8",
    env: {
      ...extraEnv,
      PATH: pathPrefix ? `${pathPrefix}:${testPath}` : testPath,
      HOME: os.homedir(),
      PAPERCLIP_WORKSPACE_BASE_CWD: baseCwd,
      PAPERCLIP_WORKSPACE_CWD: worktreeCwd,
      PAPERCLIP_WORKSPACE_BRANCH: "feature/provision-runtime-env-only",
      PAPERCLIP_WORKTREES_DIR: worktreesHome,
      PAPERCLIP_HOME: emptyInstanceHome,
      ...(paperclipConfig ? { PAPERCLIP_CONFIG: paperclipConfig } : {}),
      PAPERCLIP_PROJECT_WORKSPACE_ID: "project-workspace-1",
      PAPERCLIP_COMPANY_ID: "company-1",
      DATABASE_URL: "postgres://paperclip:paperclip@127.0.0.1:5432/paperclip",
    },
  });
}

function readCliInvocations(baseCwd) {
  const logPath = path.join(baseCwd, "cli-invocations.log");
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function readWorktreeConfig(worktreeCwd) {
  const configPath = path.join(worktreeCwd, ".paperclip", "config.json");
  assert.ok(fs.existsSync(configPath), `expected ${configPath} to exist`);
  return JSON.parse(fs.readFileSync(configPath, "utf8"));
}

test("uses the base CLI when its import graph boots", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const { result, worktreeCwd } = runProvision(baseCwd);

  assert.equal(result.status, 0, result.stderr);
  const config = readWorktreeConfig(worktreeCwd);
  assert.equal(config.$meta.source, "fake-cli");
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json"), "utf8")).state,
    "pending",
  );
  const initInvocation = readCliInvocations(baseCwd).find(
    (args) => args[0] === "worktree" && args[1] === "init",
  );
  assert.ok(
    initInvocation?.includes("--no-seed"),
    `expected --no-seed in ${JSON.stringify(initInvocation)}`,
  );
});

// FORK DIVERGENCE (SUP-15582): upstream #14795's "explains unavailable instance
// source config without creating target state" expects an absent seed source to
// fail with setup guidance. This fork provisions a self-contained worktree for an
// absent source instead; "provisions a self-contained worktree when no seed source
// config exists on disk" and "runtime provisioning exits 0 when no seed source
// config exists on disk" below pin that behavior. Present-but-malformed sources are
// still refused (the symlink and non-regular cases that follow). Upstream #14810
// later changed the absent-default-source case to a config-less "plain checkout";
// its tests encode that upstream contract and are not carried for the same reason.
for (const defaultConfigInEnv of [false, true]) {
  test(`prepares a plain checkout without a default instance config (image default env: ${defaultConfigInEnv})`, () => {
    const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
    const { result, worktreeCwd } = runProvision(baseCwd, {
      setupInstance: (home) => fs.rmSync(path.join(home, "instances", "default", "config.json")),
      env: (home) => defaultConfigInEnv ? { PAPERCLIP_CONFIG: path.join(home, "instances", "default", "config.json") } : {},
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /preparing checkout dependencies without a seeded development instance/);
    for (const file of ["config.json", ".env", "seed-manifest.json", "seed-pending", "seed-complete"]) {
      assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", file)), false);
    }
    assert.equal(fs.realpathSync(path.join(worktreeCwd, "cli", "node_modules")), path.join(baseCwd, "cli", "node_modules"));
    assert.deepEqual(readCliInvocations(baseCwd), []);
  });
}

test("rejects a missing custom seed source", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const { result, worktreeCwd } = runProvision(baseCwd, {
    env: { PAPERCLIP_CONFIG: path.join(baseCwd, "missing", "config.json") },
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /config is unavailable \(control-plane instance\)/);
  assert.match(result.stderr, /For a seeded development instance, configure a canonical config/);
  assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip")), false);
  assert.deepEqual(readCliInvocations(baseCwd), []);
});

test("initializes a previously plain checkout once a registered seed source is available", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const first = runProvision(baseCwd, {
    setupInstance: (home) => fs.rmSync(path.join(home, "instances"), { recursive: true }),
  });
  assert.equal(first.result.status, 0, first.result.stderr);
  assert.deepEqual(readCliInvocations(baseCwd), []);

  const second = runProvision(baseCwd, { existingWorktree: first.worktreeCwd });
  assert.equal(second.result.status, 0, second.result.stderr);
  assert.equal(readWorktreeConfig(first.worktreeCwd).$meta.source, "fake-cli");
  assert.equal(JSON.parse(fs.readFileSync(path.join(first.worktreeCwd, ".paperclip", "seed-manifest.json"), "utf8")).state, "pending");
});

test("a plain checkout without a source is not ready for a seeded runtime", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  fs.mkdirSync(path.join(baseCwd, "scripts"));
  fs.copyFileSync(script, path.join(baseCwd, "scripts", "setup-paperclip-worktree.sh"));
  const setupInstance = (home) => fs.rmSync(path.join(home, "instances"), { recursive: true });
  const { result, worktreeCwd } = runProvision(baseCwd, { setupInstance });
  assert.equal(result.status, 0, result.stderr);

  const runtime = runRuntimeProvision(baseCwd, worktreeCwd, { setupInstance });
  assert.notEqual(runtime.status, 0);
  assert.match(runtime.stderr, /Worktree config still does not exist after built-in provisioning/);
  assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json")), false);
  assert.deepEqual(readCliInvocations(baseCwd), []);
});

for (const relativePath of ["instances/default/config.json", "instances/default"]) {
  test(`rejects a dangling implicit source symlink at ${relativePath}`, () => {
    const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
    const { result, worktreeCwd } = runProvision(baseCwd, {
      setupInstance(home) {
        const sourcePath = path.join(home, relativePath);
        fs.rmSync(sourcePath, { recursive: true });
        fs.symlinkSync(path.join(home, "missing"), sourcePath);
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /canonical/);
    assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip")), false);
    assert.deepEqual(readCliInvocations(baseCwd), []);
  });
}

for (const file of ["config.json", ".env", "seed-manifest.json", "seed-pending", "seed-complete"]) {
  test(`does not downgrade an existing development instance with ${file} when its source disappears`, () => {
    const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
    const { result, worktreeCwd } = runProvision(baseCwd, {
      setupInstance: (home) => fs.rmSync(path.join(home, "instances", "default", "config.json")),
      setupWorktree(root) {
        fs.mkdirSync(path.join(root, ".paperclip"));
        fs.writeFileSync(path.join(root, ".paperclip", file), "retained state\n");
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /config is unavailable/);
    assert.equal(fs.readFileSync(path.join(worktreeCwd, ".paperclip", file), "utf8"), "retained state\n");
    assert.deepEqual(readCliInvocations(baseCwd), []);
  });
}

for (const installExit of [0, 42]) {
  test(`plain checkout dependency provisioning preserves install exit ${installExit}`, () => {
    const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
    const bin = makeTempDir("paperclip-checkout-pnpm-");
    fs.writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> pnpm-calls\nmkdir -p node_modules cli/node_modules\nexit ${installExit}\n`, { mode: 0o700 });
    const { result, worktreeCwd } = runProvision(baseCwd, {
      pathPrefix: bin,
      setupInstance: (home) => fs.rmSync(path.join(home, "instances", "default", "config.json")),
      setupWorktree(root) {
        fs.writeFileSync(path.join(root, "package.json"), "{}\n");
        fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      },
    });
    assert.equal(result.status, installExit, result.stderr);
    assert.match(fs.readFileSync(path.join(worktreeCwd, "pnpm-calls"), "utf8"), /^install --prod=false --frozen-lockfile/);
    assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", "pnpm-install-fingerprint")), installExit === 0);
    assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", "config.json")), false);
    assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json")), false);
    assert.deepEqual(readCliInvocations(baseCwd), []);
  });
}

test("rejects a dangling base workspace config symlink instead of falling back", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  fs.mkdirSync(path.join(baseCwd, ".paperclip"), { recursive: true });
  fs.symlinkSync(path.join(baseCwd, "absent.json"), path.join(baseCwd, ".paperclip", "config.json"));

  const { result, worktreeCwd } = runProvision(baseCwd);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /seed source config is a symlink/);
  assert.match(result.stderr, /is not a canonical file \(base project workspace\)/);
  assert.doesNotMatch(result.stderr, /checkout-only|provisionCommand/);
  assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip")), false);
  assert.deepEqual(readCliInvocations(baseCwd), []);
});

test("rejects a non-regular instance config without suggesting a setup bypass", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const { result, worktreeCwd } = runProvision(baseCwd, {
    setupInstance: (home) => {
      const configPath = path.join(home, "instances", "default", "config.json");
      fs.rmSync(configPath);
      fs.mkdirSync(configPath);
    },
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /is not a canonical file \(control-plane instance\)/);
  assert.match(result.stderr, /Repair the registered source path/);
  assert.doesNotMatch(result.stderr, /checkout-only|provisionCommand/);
  assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip")), false);
  assert.deepEqual(readCliInvocations(baseCwd), []);
});

test("rejects a dangling base workspace .paperclip symlink instead of falling back", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  // `-e`/`-L` on the config resolve `.paperclip` first, so the config reads as absent
  // here even though the workspace is malformed rather than a plain checkout.
  fs.symlinkSync(path.join(baseCwd, "absent-dir"), path.join(baseCwd, ".paperclip"));

  const { result } = runProvision(baseCwd);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\.paperclip is a broken symlink/);
});

test("provisions a self-contained worktree when no seed source config exists on disk", () => {
  // Env-configured deployment: the base is a plain checkout (no instance config),
  // the registered PAPERCLIP_HOME instance home has no config.json, and no
  // PAPERCLIP_CONFIG is set — only DATABASE_URL. Provisioning must not hard-fail;
  // it degrades to a fresh isolated config instead of demanding a seed source.
  const baseCwd = makeBaseWorkspace({ helpExit: 1, initExit: 0 });
  const worktreeCwd = makeTempDir("paperclip-provision-env-only-worktree-");
  const worktreesHome = makeTempDir("paperclip-provision-env-only-home-");
  const emptyInstanceHome = makeTempDir("paperclip-provision-env-only-instance-");
  fs.mkdirSync(path.join(emptyInstanceHome, "instances", "default"), { recursive: true });
  // No config.json written into the instance home: this is the env-only case.

  const result = spawnSync("bash", [script], {
    cwd: worktreeCwd,
    encoding: "utf8",
    env: {
      PATH: testPath,
      HOME: os.homedir(),
      PAPERCLIP_WORKSPACE_BASE_CWD: baseCwd,
      PAPERCLIP_WORKSPACE_CWD: worktreeCwd,
      PAPERCLIP_WORKSPACE_BRANCH: "feature/provision-env-only",
      PAPERCLIP_WORKTREES_DIR: worktreesHome,
      PAPERCLIP_HOME: emptyInstanceHome,
      PAPERCLIP_PROJECT_WORKSPACE_ID: "project-workspace-1",
      PAPERCLIP_SEED_EXPECTED_COMPANY_ID: "company-1",
      DATABASE_URL: "postgres://paperclip:paperclip@127.0.0.1:5432/paperclip",
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stderr,
    /No on-disk Paperclip seed source config found; provisioning a self-contained isolated worktree config without a seed source/,
  );
  const config = readWorktreeConfig(worktreeCwd);
  assert.equal(config.$meta.source, "configure");
  const dataDir = config.database.embeddedPostgresDataDir;
  assert.ok(
    !path.relative(worktreesHome, dataDir).startsWith(".."),
    `expected ${dataDir} to live under ${worktreesHome}`,
  );
  const env = fs.readFileSync(path.join(worktreeCwd, ".paperclip", ".env"), "utf8");
  assert.match(env, /PAPERCLIP_IN_WORKTREE=true/);
  // Nothing to seed from: no pending manifest may reference a source that does not exist.
  assert.equal(
    fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json")),
    false,
  );
});

test("provisions through the base CLI when no seed source config exists on disk", () => {
  // The production-shaped env-only case: the base CLI is healthy (its import graph
  // boots), so the init rung runs with a missing --from-config, and there is still
  // no on-disk source anywhere (no base config, empty instance home, no
  // PAPERCLIP_CONFIG, only DATABASE_URL). Provisioning must succeed through the
  // CLI init rung and must not write a seed manifest that references a source that
  // does not exist.
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const worktreeCwd = makeTempDir("paperclip-provision-env-only-cli-worktree-");
  const worktreesHome = makeTempDir("paperclip-provision-env-only-cli-home-");
  const emptyInstanceHome = makeTempDir("paperclip-provision-env-only-cli-instance-");
  fs.mkdirSync(path.join(emptyInstanceHome, "instances", "default"), { recursive: true });

  const result = spawnSync("bash", [script], {
    cwd: worktreeCwd,
    encoding: "utf8",
    env: {
      PATH: testPath,
      HOME: os.homedir(),
      PAPERCLIP_WORKSPACE_BASE_CWD: baseCwd,
      PAPERCLIP_WORKSPACE_CWD: worktreeCwd,
      PAPERCLIP_WORKSPACE_BRANCH: "feature/provision-env-only-cli",
      PAPERCLIP_WORKTREES_DIR: worktreesHome,
      PAPERCLIP_HOME: emptyInstanceHome,
      PAPERCLIP_PROJECT_WORKSPACE_ID: "project-workspace-1",
      PAPERCLIP_SEED_EXPECTED_COMPANY_ID: "company-1",
      DATABASE_URL: "postgres://paperclip:paperclip@127.0.0.1:5432/paperclip",
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stderr,
    /No on-disk Paperclip seed source config found; provisioning a self-contained isolated worktree config without a seed source/,
  );
  // The base CLI init rung was taken (its marker config), not the fallback writer.
  const initInvocation = readCliInvocations(baseCwd).find(
    (args) => args[0] === "worktree" && args[1] === "init",
  );
  assert.ok(initInvocation, "expected the base CLI init rung to be invoked");
  const config = readWorktreeConfig(worktreeCwd);
  assert.equal(config.$meta.source, "fake-cli");
  // No on-disk source to seed from: no pending manifest may reference one.
  assert.equal(
    fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json")),
    false,
  );
});

test("isolates fallback configuration and reconciles deployment mode from the registered source when reusing a guest config", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 1, initExit: 0 });
  const { result: first, worktreeCwd, worktreesHome, paperclipHome } = runProvision(baseCwd);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stderr, /writing isolated fallback config/);
  const config = readWorktreeConfig(worktreeCwd);
  assert.equal(config.$meta.source, "configure");
  const dataDir = config.database.embeddedPostgresDataDir;
  assert.ok(
    !path.relative(worktreesHome, dataDir).startsWith(".."),
    `expected ${dataDir} to live under ${worktreesHome}`,
  );
  const env = fs.readFileSync(path.join(worktreeCwd, ".paperclip", ".env"), "utf8");
  assert.match(env, /PAPERCLIP_IN_WORKTREE=true/);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json"), "utf8")).state,
    "pending",
  );

  assert.equal(readWorktreeConfig(worktreeCwd).server.deploymentMode, "local_trusted");

  // A base workspace that does carry its own instance config outranks the fallback.
  fs.mkdirSync(path.join(baseCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(
    path.join(baseCwd, ".paperclip", "config.json"),
    `${JSON.stringify({
      server: {
        deploymentMode: "authenticated",
        exposure: "private",
      },
    }, null, 2)}\n`,
  );

  const second = spawnSync("bash", [script], {
    cwd: worktreeCwd,
    encoding: "utf8",
    env: {
      PATH: testPath,
      HOME: os.homedir(),
      PAPERCLIP_WORKSPACE_BASE_CWD: baseCwd,
      PAPERCLIP_WORKSPACE_CWD: worktreeCwd,
      PAPERCLIP_WORKSPACE_BRANCH: "feature/provision-test",
      PAPERCLIP_WORKTREES_DIR: worktreesHome,
      PAPERCLIP_HOME: paperclipHome,
      PAPERCLIP_PROJECT_WORKSPACE_ID: "project-workspace-1",
      PAPERCLIP_SEED_EXPECTED_COMPANY_ID: "company-1",
    },
  });

  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /Reusing existing isolated Paperclip worktree config/);
  assert.match(second.stderr, /Reconciled isolated Paperclip worktree deployment mode/);
  assert.equal(readWorktreeConfig(worktreeCwd).server.deploymentMode, "authenticated");
  assert.equal(readWorktreeConfig(worktreeCwd).server.exposure, "private");
});

test("reuses a config whose secrets key file lives under the SUP-12234 worktree key root and preserves the decision-signing secret", () => {
  // SUP-12234 relocates the worktree master key outside the home volume: the
  // server-side worktree repair rewrites secrets.localEncrypted.keyFilePath to
  // /etc/paperclip/worktrees/<instance>/master.key at boot. The usability
  // validator must accept that path instead of declaring the config stale for
  // this host — which forced `worktree init --force` on every dispatch and
  // wiped the worktree .env (SUP-22126).
  const baseCwd = makeBaseWorkspace({ helpExit: 1, initExit: 0 });
  const { result: first, worktreeCwd, worktreesHome, paperclipHome } = runProvision(baseCwd);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stderr, /writing isolated fallback config/);
  const envPath = path.join(worktreeCwd, ".paperclip", ".env");
  const configPath = path.join(worktreeCwd, ".paperclip", "config.json");
  assert.match(
    fs.readFileSync(envPath, "utf8"),
    /PAPERCLIP_DECISION_SIGNING_SECRET="[0-9a-f]{64}"/,
  );

  // Simulate the server-side SUP-12234 repair rewriting the key file path.
  const config = readWorktreeConfig(worktreeCwd);
  const instanceId = path.basename(path.dirname(config.database.embeddedPostgresDataDir));
  config.secrets.localEncrypted.keyFilePath = path.join("/etc/paperclip/worktrees", instanceId, "master.key");
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const provisionEnv = {
    PATH: testPath,
    HOME: os.homedir(),
    PAPERCLIP_WORKSPACE_BASE_CWD: baseCwd,
    PAPERCLIP_WORKSPACE_CWD: worktreeCwd,
    PAPERCLIP_WORKSPACE_BRANCH: "feature/provision-test",
    PAPERCLIP_WORKTREES_DIR: worktreesHome,
    PAPERCLIP_HOME: paperclipHome,
    PAPERCLIP_PROJECT_WORKSPACE_ID: "project-workspace-1",
    PAPERCLIP_SEED_EXPECTED_COMPANY_ID: "company-1",
  };

  const second = spawnSync("bash", [script], { cwd: worktreeCwd, encoding: "utf8", env: provisionEnv });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /Reusing existing isolated Paperclip worktree config/);
  assert.doesNotMatch(second.stderr, /stale for this host; regenerating/);
  const envAfterReuse = fs.readFileSync(envPath, "utf8");
  assert.match(envAfterReuse, /PAPERCLIP_IN_WORKTREE=true/);
  assert.match(envAfterReuse, /PAPERCLIP_DECISION_SIGNING_SECRET="[0-9a-f]{64}"/);

  // A genuinely stale config (runtime path outside the instance root) forces a
  // fallback rewrite; the valid existing decision-signing secret must survive
  // it rather than being rotated.
  const decisionSecret = envAfterReuse.match(/PAPERCLIP_DECISION_SIGNING_SECRET="([0-9a-f]{64})"/)?.[1];
  assert.ok(decisionSecret, "expected a decision-signing secret after reuse");
  const staleConfig = readWorktreeConfig(worktreeCwd);
  staleConfig.database.embeddedPostgresDataDir = "/opt/elsewhere/db";
  fs.writeFileSync(configPath, `${JSON.stringify(staleConfig, null, 2)}\n`);

  const third = spawnSync("bash", [script], { cwd: worktreeCwd, encoding: "utf8", env: provisionEnv });
  assert.equal(third.status, 0, third.stderr);
  assert.match(third.stderr, /stale for this host; regenerating/);
  const envAfterRewrite = fs.readFileSync(envPath, "utf8");
  assert.ok(
    envAfterRewrite.includes(decisionSecret),
    "expected the fallback rewrite to preserve the existing decision-signing secret",
  );
});

test("repairs an unhealthy base install under the lock and then uses the CLI", (t) => {
  const hasTools = ["flock", "git"].every(
    (tool) => spawnSync("bash", ["-lc", `command -v ${tool}`], { env: { PATH: testPath } }).status === 0,
  );
  if (!hasTools) {
    t.skip("flock or git not available on this host");
    return;
  }

  // The CLI's health is controlled by a flag file, and a fake `pnpm install`
  // creates that flag — modeling a forced reinstall that relinks the store.
  const baseCwd = makeTempDir("paperclip-provision-repair-base-");
  const healthFlag = path.join(baseCwd, "cli-healthy.flag");
  const runnerPath = path.join(baseCwd, "cli", "node_modules", "tsx", "dist", "cli.mjs");
  const entryPath = path.join(baseCwd, "cli", "src", "index.ts");
  fs.mkdirSync(path.dirname(runnerPath), { recursive: true });
  fs.mkdirSync(path.dirname(entryPath), { recursive: true });
  fs.writeFileSync(entryPath, "// fake CLI entry\n");
  fs.writeFileSync(
    runnerPath,
    `
import fs from "node:fs";
const cliArgs = process.argv.slice(3);
if (cliArgs.includes("--help")) {
  process.exit(fs.existsSync(${JSON.stringify(healthFlag)}) ? 0 : 1);
}
if (cliArgs[0] === "worktree" && cliArgs[1] === "init") {
  fs.mkdirSync(".paperclip", { recursive: true });
  fs.writeFileSync(".paperclip/config.json", JSON.stringify({ $meta: { source: "fake-cli" } }));
  fs.writeFileSync(".paperclip/.env", "PAPERCLIP_IN_WORKTREE=true\\n");
  process.exit(0);
}
process.exit(0);
`,
  );
  fs.writeFileSync(path.join(baseCwd, "package.json"), "{}\n");
  fs.writeFileSync(path.join(baseCwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  spawnSync("git", ["init", "-q", baseCwd], { env: { PATH: testPath } });

  const fakeBin = makeTempDir("paperclip-provision-fakebin-");
  const installLog = path.join(baseCwd, "pnpm-invocations.log");
  fs.writeFileSync(
    path.join(fakeBin, "pnpm"),
    `#!/usr/bin/env bash
if [[ "$1" == "install" ]]; then
  echo "$@" >> ${JSON.stringify(installLog)}
  touch ${JSON.stringify(healthFlag)}
  exit 0
fi
exit 1
`,
    { mode: 0o755 },
  );

  const { result, worktreeCwd } = runProvision(baseCwd, { pathPrefix: fakeBin });

  assert.equal(result.status, 0, result.stderr);
  const config = readWorktreeConfig(worktreeCwd);
  assert.equal(config.$meta.source, "fake-cli");
  const installs = fs.readFileSync(installLog, "utf8").trim().split("\n");
  assert.equal(installs.length, 1, `expected exactly one repair install, got: ${installs.join(" | ")}`);
  assert.match(installs[0], /--force/);
  assert.match(installs[0], /--frozen-lockfile/);
  assert.ok(
    fs.existsSync(path.join(baseCwd, ".git", "paperclip-provision-repair.lock")),
    "expected the repair lock file inside the resolved git dir",
  );
});

test("a failed CLI init fails provisioning instead of being masked as success", () => {
  // Regression test for the masked `return 0` after the init subshell: a CLI
  // that passes the health check but fails `worktree init` signals a real
  // problem, so the script must propagate the failure rather than report
  // success or write an unseeded fallback config over it.
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 3 });
  const { result, worktreeCwd } = runProvision(baseCwd);

  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /fake worktree init failure/);
  assert.ok(!fs.existsSync(path.join(worktreeCwd, ".paperclip", "config.json")));
});

test("runtime provisioning invokes ensure-seeded once and fast-exits after success", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const worktreeCwd = makeTempDir("paperclip-provision-runtime-worktree-");
  fs.mkdirSync(path.join(worktreeCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "config.json"), "{}\n");
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "seed-pending"), "{}\n");

  const first = runRuntimeProvision(baseCwd, worktreeCwd);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json"), "utf8")).state,
    "verified",
  );
  assert.ok(!fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-pending")));

  const ensureCallsAfterFirst = readCliInvocations(baseCwd)
    .filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded");
  assert.equal(ensureCallsAfterFirst.length, 1);
  assert.ok(ensureCallsAfterFirst[0].includes("--config"));
  assert.ok(ensureCallsAfterFirst[0].includes("--from-config"));

  const second = runRuntimeProvision(baseCwd, worktreeCwd);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /verified seed manifest.*skipping/);
  const ensureCallsAfterSecond = readCliInvocations(baseCwd)
    .filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded");
  assert.equal(ensureCallsAfterSecond.length, 1);
});

test("runtime provisioning omits the source override when the base config exists", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  fs.mkdirSync(path.join(baseCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(path.join(baseCwd, ".paperclip", "config.json"), "{}\n");
  const worktreeCwd = makeTempDir("paperclip-provision-runtime-base-config-");
  fs.mkdirSync(path.join(worktreeCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "config.json"), "{}\n");

  const result = runRuntimeProvision(baseCwd, worktreeCwd);

  assert.equal(result.status, 0, result.stderr);
  const ensureCall = readCliInvocations(baseCwd).find(
    (args) => args[0] === "worktree" && args[1] === "ensure-seeded",
  );
  assert.ok(ensureCall, "expected the runtime provisioner to invoke ensure-seeded");
  assert.ok(!ensureCall.includes("--from-config"));
});

test("runtime provisioning skips when PAPERCLIP_CONFIG canonically names the target", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const worktreeCwd = makeTempDir("paperclip-provision-runtime-target-source-");
  fs.mkdirSync(path.join(worktreeCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "config.json"), "{}\n");
  const nonIdenticalTargetPath = `${worktreeCwd}/./.paperclip/config.json`;

  const result = runRuntimeProvision(baseCwd, worktreeCwd, {
    paperclipConfig: nonIdenticalTargetPath,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /worktree config is the only on-disk config/);
  assert.equal(
    readCliInvocations(baseCwd).filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded").length,
    0,
  );
  const skipEvidence = JSON.parse(
    fs.readFileSync(path.join(worktreeCwd, ".paperclip", "seed-skip-no-source"), "utf8"),
  );
  assert.equal(skipEvidence.reason, "source-config-is-target-config");
  assert.equal(skipEvidence.sourceConfigPath, nonIdenticalTargetPath);
});

test("runtime provisioning skips when PAPERCLIP_CONFIG exactly names the target", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const worktreeCwd = makeTempDir("paperclip-provision-runtime-exact-target-source-");
  fs.mkdirSync(path.join(worktreeCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "config.json"), "{}\n");
  const targetPath = path.join(worktreeCwd, ".paperclip", "config.json");

  const result = runRuntimeProvision(baseCwd, worktreeCwd, {
    paperclipConfig: targetPath,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /worktree config is the only on-disk config/);
  assert.equal(
    readCliInvocations(baseCwd).filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded").length,
    0,
  );
  const skipEvidence = JSON.parse(
    fs.readFileSync(path.join(worktreeCwd, ".paperclip", "seed-skip-no-source"), "utf8"),
  );
  assert.equal(skipEvidence.reason, "source-config-is-target-config");
  assert.equal(skipEvidence.sourceConfigPath, targetPath);
});

test("runtime provisioning refuses a canonical source when the target config is a symlink", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const worktreeCwd = makeTempDir("paperclip-provision-runtime-symlink-target-");
  const sourceConfigPath = path.join(worktreeCwd, "source-config.json");
  fs.mkdirSync(path.join(worktreeCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(sourceConfigPath, "{}\n");
  fs.symlinkSync(sourceConfigPath, path.join(worktreeCwd, ".paperclip", "config.json"));

  const result = runRuntimeProvision(baseCwd, worktreeCwd, {
    paperclipConfig: sourceConfigPath,
  });

  assert.notEqual(result.status, 0, "a symlinked target must not be accepted as a no-source skip");
  assert.match(result.stderr, /same canonical file/);
  assert.equal(
    readCliInvocations(baseCwd).filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded").length,
    1,
  );
  assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-skip-no-source")), false);
});

test("runtime provisioning exits 0 when no seed source config exists on disk", () => {
  // Env-configured deployment: the base is a plain checkout (no instance config),
  // the registered PAPERCLIP_HOME instance home has no config.json, and no
  // PAPERCLIP_CONFIG is set — only DATABASE_URL. The self-contained worktree
  // config has no database to seed from, so runtime provisioning must skip
  // seeding instead of hard-failing on the missing registered source.
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const { worktreeCwd, emptyInstanceHome } = makeEnvOnlyWorktree(
    "paperclip-provision-runtime-env-only-worktree-",
  );

  const first = runEnvOnlyRuntimeProvision(baseCwd, worktreeCwd, { emptyInstanceHome });
  assert.equal(first.status, 0, first.stderr);
  assert.match(
    first.stderr,
    /No on-disk Paperclip seed source config found; the self-contained worktree has nothing to seed/,
  );
  assert.equal(
    readCliInvocations(baseCwd).filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded").length,
    0,
    "expected no ensure-seeded call when there is no on-disk seed source",
  );
  // The intentional skip is recorded as durable evidence for the runtime
  // consumer, which otherwise demands a verified seed manifest after the
  // workspace_seed command.
  const skipEvidence = JSON.parse(
    fs.readFileSync(path.join(worktreeCwd, ".paperclip", "seed-skip-no-source"), "utf8"),
  );
  assert.equal(skipEvidence.reason, "no-on-disk-seed-source");
  // No source to seed from: no verified manifest may reference one.
  assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json")), false);

  // A re-dispatch fast-exits on the recorded skip instead of re-deriving the
  // (still missing) source.
  const second = runEnvOnlyRuntimeProvision(baseCwd, worktreeCwd, { emptyInstanceHome });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /recorded a no-source seed skip/);
  assert.equal(
    readCliInvocations(baseCwd).filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded").length,
    0,
  );
});

function freshPendingSeedManifest() {
  return {
    version: 2,
    source: { instanceId: "source", configPath: "/source/config.json" },
    snapshotAt: null,
    seedMode: "minimal",
    migrationRevision: null,
    targetInstanceId: "target",
    phase: "pending",
    state: "pending",
    attemptId: "attempt",
    startedAt: null,
    finishedAt: null,
    diagnostics: [{ phase: "pending", status: "succeeded", at: "2026-09-10T00:00:00.000Z" }],
  };
}

function failedSeedManifest() {
  return {
    ...freshPendingSeedManifest(),
    phase: "restore",
    state: "failed",
    startedAt: "2026-09-10T00:00:00.000Z",
    finishedAt: "2026-09-10T00:01:00.000Z",
    diagnostics: [{ phase: "restore", status: "failed", at: "2026-09-10T00:01:00.000Z" }],
  };
}

test("runtime provisioning records the skip beside a pending manifest and fast-exits on the next run", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const { worktreeCwd, emptyInstanceHome } = makeEnvOnlyWorktree("paperclip-provision-runtime-pending-skip-");
  const markerPath = path.join(worktreeCwd, ".paperclip", "seed-skip-no-source");
  const manifestPath = path.join(worktreeCwd, ".paperclip", "seed-manifest.json");
  const contents = JSON.stringify(freshPendingSeedManifest());
  fs.writeFileSync(manifestPath, contents);

  const result = runEnvOnlyRuntimeProvision(baseCwd, worktreeCwd, { emptyInstanceHome });

  assert.equal(result.status, 0, result.stderr);
  const markerStat = fs.lstatSync(markerPath);
  assert.ok(markerStat.isFile());
  assert.equal(markerStat.nlink, 1);
  const marker = fs.readFileSync(markerPath, "utf8");
  assert.equal(JSON.parse(marker).reason, "no-on-disk-seed-source");
  assert.equal(fs.readFileSync(manifestPath, "utf8"), contents);

  const rerun = runEnvOnlyRuntimeProvision(baseCwd, worktreeCwd, { emptyInstanceHome });

  assert.equal(rerun.status, 0, rerun.stderr);
  assert.match(rerun.stderr, /recorded a no-source seed skip/);
  assert.equal(fs.readFileSync(markerPath, "utf8"), marker);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), contents);
});

test("runtime provisioning never removes a seed manifest written while the skip is recorded", () => {
  // A concurrent writer records a failed seed at the first filesystem change
  // the provisioner makes after it found no manifest: in its Node processes
  // before any rename, unlink or rm, and in the shell before `rm`. The failed
  // record must survive this run and the next.
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const { worktreeCwd, emptyInstanceHome } = makeEnvOnlyWorktree("paperclip-provision-runtime-concurrent-");
  const stateDir = path.join(worktreeCwd, ".paperclip");
  const manifestPath = path.join(stateDir, "seed-manifest.json");
  const failedContents = JSON.stringify(failedSeedManifest());

  const harness = makeTempDir("paperclip-provision-runtime-concurrent-harness-");
  const failedFixture = path.join(harness, "failed-manifest.json");
  fs.writeFileSync(failedFixture, failedContents);
  const landedPath = path.join(harness, "landed");
  const preload = path.join(harness, "land-before-change.mjs");
  fs.writeFileSync(preload, `
import fs from "node:fs";
function land(target) {
  if (!/seed-(manifest|skip)/.test(String(target)) || fs.existsSync(${JSON.stringify(landedPath)})) return;
  fs.writeFileSync(${JSON.stringify(landedPath)}, "");
  fs.copyFileSync(${JSON.stringify(failedFixture)}, ${JSON.stringify(`${manifestPath}.landing`)});
  fs.renameSync(${JSON.stringify(`${manifestPath}.landing`)}, ${JSON.stringify(manifestPath)});
}
for (const name of ["renameSync", "unlinkSync", "rmSync"]) {
  const original = fs[name];
  fs[name] = function (target, ...rest) {
    land(target);
    return original.call(this, target, ...rest);
  };
}
`);
  const shimBin = makeTempDir("paperclip-provision-runtime-concurrent-bin-");
  fs.writeFileSync(path.join(shimBin, "rm"), `#!/bin/sh
for target in "$@"; do
  case "$target" in
    *seed-manifest*|*seed-skip*)
      if [ ! -e '${landedPath}' ]; then
        : > '${landedPath}'
        cp '${failedFixture}' '${manifestPath}.landing'
        /bin/mv '${manifestPath}.landing' '${manifestPath}'
      fi
      ;;
  esac
done
exec /bin/rm "$@"
`, { mode: 0o755 });

  const result = runEnvOnlyRuntimeProvision(baseCwd, worktreeCwd, {
    emptyInstanceHome,
    pathPrefix: shimBin,
    extraEnv: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(landedPath), "the concurrent writer must have landed during the run");
  assert.equal(fs.readFileSync(manifestPath, "utf8"), failedContents, "the failed record must be kept");
  assert.deepEqual(
    fs.readdirSync(stateDir).filter((name) => name.includes("seed-manifest")),
    ["seed-manifest.json"],
  );

  const rerun = runEnvOnlyRuntimeProvision(baseCwd, worktreeCwd, { emptyInstanceHome });

  assert.equal(rerun.status, 0, rerun.stderr);
  assert.match(rerun.stderr, /recorded a no-source seed skip/);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), failedContents, "the failed record must be kept on rerun");
});

const markerWriteScript = new URL("../worktree-seed-skip-marker-write.mjs", import.meta.url).pathname;

// A skip marker fixture beside an outside victim file: `symlink` and `hardlink`
// alias the victim, `dangling` points at a missing outside path, and any other
// cell leaves the marker for the caller.
function makeLinkedSkipMarker(cell) {
  const { worktreeCwd, emptyInstanceHome } = makeEnvOnlyWorktree(`paperclip-provision-runtime-marker-${cell}-`);
  const outside = makeTempDir(`paperclip-provision-runtime-marker-${cell}-outside-`);
  const victim = path.join(outside, "victim");
  const victimContents = randomBytes(16).toString("hex");
  fs.writeFileSync(victim, victimContents);
  const markerPath = path.join(worktreeCwd, ".paperclip", "seed-skip-no-source");
  const dangling = path.join(outside, "dangling");
  if (cell === "symlink") fs.symlinkSync(victim, markerPath);
  if (cell === "dangling") fs.symlinkSync(dangling, markerPath);
  if (cell === "hardlink") fs.linkSync(victim, markerPath);
  return { worktreeCwd, emptyInstanceHome, victim, victimContents, markerPath, dangling };
}

function assertMarkerReplacedNotWrittenThrough({ victim, victimContents, markerPath, dangling }, cell, reason) {
  assert.equal(fs.readFileSync(victim, "utf8"), victimContents, `${cell}: the outside file must be preserved`);
  assert.equal(fs.existsSync(dangling), false, `${cell}: the dangling link target must not be created`);
  const markerStat = fs.lstatSync(markerPath);
  assert.ok(markerStat.isFile(), `${cell}: the marker must be a regular file`);
  assert.equal(markerStat.nlink, 1, `${cell}: the marker must not be aliased`);
  assert.equal(JSON.parse(fs.readFileSync(markerPath, "utf8")).reason, reason, cell);
}

test("the skip marker writer replaces a symlinked, dangling or hard-linked marker without writing through it", () => {
  for (const cell of ["symlink", "dangling", "hardlink"]) {
    const fixture = makeLinkedSkipMarker(cell);

    const result = spawnSync(process.execPath, [markerWriteScript, fixture.markerPath, "no-on-disk-seed-source"], {
      encoding: "utf8",
    });

    assert.equal(result.status, 0, `${cell}: ${result.stderr}`);
    assertMarkerReplacedNotWrittenThrough(fixture, cell, "no-on-disk-seed-source");
  }
});

test("runtime provisioning never writes through a regular, symlinked, dangling or hard-linked skip marker", () => {
  for (const cell of ["regular", "symlink", "dangling", "hardlink"]) {
    for (const withManifest of [false, true]) {
      const label = `${cell}${withManifest ? " beside a pending manifest" : ""}`;
      const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
      const fixture = makeLinkedSkipMarker(cell);
      if (cell === "regular") fs.writeFileSync(fixture.markerPath, "{}\n");
      const manifestPath = path.join(fixture.worktreeCwd, ".paperclip", "seed-manifest.json");
      const manifestContents = JSON.stringify(freshPendingSeedManifest());
      if (withManifest) fs.writeFileSync(manifestPath, manifestContents);

      const result = runEnvOnlyRuntimeProvision(baseCwd, fixture.worktreeCwd, {
        emptyInstanceHome: fixture.emptyInstanceHome,
      });

      assert.equal(result.status, 0, `${label}: ${result.stderr}`);
      assert.equal(fs.readFileSync(fixture.victim, "utf8"), fixture.victimContents, `${label}: the outside file must be preserved`);
      assert.equal(fs.existsSync(fixture.dangling), false, `${label}: the dangling link target must not be created`);
      if (withManifest) {
        assert.equal(fs.readFileSync(manifestPath, "utf8"), manifestContents, `${label}: the manifest must be kept`);
      }
      if (cell === "dangling") {
        // A dangling marker does not exist for the fast exit, so the skip is
        // recorded, replacing the link.
        assertMarkerReplacedNotWrittenThrough(fixture, label, "no-on-disk-seed-source");
      } else {
        assert.match(result.stderr, /recorded a no-source seed skip/, label);
      }
      if (cell === "regular") assert.equal(fs.readFileSync(fixture.markerPath, "utf8"), "{}\n", label);
    }
  }
});

test("runtime provisioning exits 0 when the registered PAPERCLIP_CONFIG points at nothing", () => {
  // The production-shaped env-only case: PAPERCLIP_CONFIG is set at the control
  // plane's registered instance config path but no such file exists, and the
  // base is a plain checkout. The CLI's resolver would throw "Registered source
  // Paperclip config does not exist", so the runtime provisioner must skip
  // seeding and exit 0 instead of failing every dispatch.
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const { worktreeCwd, emptyInstanceHome } = makeEnvOnlyWorktree(
    "paperclip-provision-runtime-env-only-cfg-worktree-",
  );
  const danglingRegistered = path.join(emptyInstanceHome, "instances", "default", "config.json");

  const result = runEnvOnlyRuntimeProvision(baseCwd, worktreeCwd, {
    emptyInstanceHome,
    paperclipConfig: danglingRegistered,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stderr,
    /No on-disk Paperclip seed source config found; the self-contained worktree has nothing to seed/,
  );
  assert.equal(
    readCliInvocations(baseCwd).filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded").length,
    0,
    "expected no ensure-seeded call when the registered PAPERCLIP_CONFIG does not exist",
  );
  const skipEvidence = JSON.parse(
    fs.readFileSync(path.join(worktreeCwd, ".paperclip", "seed-skip-no-source"), "utf8"),
  );
  assert.equal(skipEvidence.sourceConfigPath, danglingRegistered);
  assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json")), false);
});

test("runtime provisioning refuses a dangling registered source-config symlink", () => {
  // A source that is present but malformed is NOT a no-source skip: the script
  // must still hand it to the CLI, which refuses it, so the dispatch fails
  // without writing any success evidence.
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const { worktreeCwd, emptyInstanceHome } = makeEnvOnlyWorktree(
    "paperclip-provision-runtime-symlink-source-",
  );
  const danglingRegistered = path.join(emptyInstanceHome, "instances", "default", "config.json");
  fs.symlinkSync(path.join(emptyInstanceHome, "absent.json"), danglingRegistered);

  const result = runEnvOnlyRuntimeProvision(baseCwd, worktreeCwd, {
    emptyInstanceHome,
    paperclipConfig: danglingRegistered,
  });

  assert.notEqual(result.status, 0, "a dangling source symlink must be refused, not skipped");
  assert.match(result.stderr, /does not exist at/);
  assert.equal(
    readCliInvocations(baseCwd).filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded").length,
    1,
    "the malformed source must still reach the CLI, which refuses it",
  );
  assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-skip-no-source")), false);
  assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json")), false);
});

test("runtime provisioning refuses a symlink-alias registered source config", () => {
  // A non-canonical alias of a real config is refused by the CLI's source
  // resolver; the runtime provisioner must propagate the refusal verbatim and
  // record no success evidence.
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const { worktreeCwd, emptyInstanceHome } = makeEnvOnlyWorktree(
    "paperclip-provision-runtime-alias-source-",
  );
  fs.writeFileSync(path.join(emptyInstanceHome, "instances", "default", "real-config.json"), "{}\n");
  const aliasRegistered = path.join(emptyInstanceHome, "instances", "default", "config.json");
  fs.symlinkSync("real-config.json", aliasRegistered);

  const result = runEnvOnlyRuntimeProvision(baseCwd, worktreeCwd, {
    emptyInstanceHome,
    paperclipConfig: aliasRegistered,
  });

  assert.notEqual(result.status, 0, "a symlink-alias source must be refused, not skipped");
  assert.match(result.stderr, /cannot use a symlink alias/);
  assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-skip-no-source")), false);
  assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json")), false);
});

test("runtime provisioning guards every optional source-config expansion for Bash 3.2", () => {
  const source = fs.readFileSync(runtimeScript, "utf8");
  const ensureSeededLines = source
    .split("\n")
    .filter((line) => line.includes("worktree ensure-seeded --config"));

  assert.equal(ensureSeededLines.length, 3);
  for (const line of ensureSeededLines) {
    assert.ok(
      line.includes('${source_config_args[@]+"${source_config_args[@]}"}'),
      `expected Bash 3.2-compatible optional array expansion in: ${line}`,
    );
  }
});

test("runtime provisioning seeds a worktree config that has no seed markers", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const worktreeCwd = makeTempDir("paperclip-provision-runtime-unmarked-config-");
  fs.mkdirSync(path.join(worktreeCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "config.json"), "{}\n");

  const result = runRuntimeProvision(baseCwd, worktreeCwd);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readCliInvocations(baseCwd)
      .filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded").length,
    1,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json"), "utf8")).state,
    "verified",
  );
});

test("runtime provisioning bootstraps and seeds an empty .paperclip directory", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  fs.mkdirSync(path.join(baseCwd, "scripts"), { recursive: true });
  fs.copyFileSync(script, path.join(baseCwd, "scripts", "setup-paperclip-worktree.sh"));
  const worktreeCwd = makeTempDir("paperclip-provision-runtime-empty-state-");
  fs.mkdirSync(path.join(worktreeCwd, ".paperclip"), { recursive: true });

  const result = runRuntimeProvision(baseCwd, worktreeCwd);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /config is missing; running the built-in worktree provisioner/);
  const invocations = readCliInvocations(baseCwd);
  assert.equal(
    invocations.filter((args) => args[0] === "worktree" && args[1] === "init").length,
    1,
  );
  assert.equal(
    invocations.filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded").length,
    1,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json"), "utf8")).state,
    "verified",
  );
});

test("runtime provisioning leaves seed-pending in place when ensure-seeded fails", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0, ensureExit: 4 });
  const worktreeCwd = makeTempDir("paperclip-provision-runtime-failure-");
  fs.mkdirSync(path.join(worktreeCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "config.json"), "{}\n");
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "seed-pending"), "{}\n");

  const result = runRuntimeProvision(baseCwd, worktreeCwd);
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stderr, /fake worktree ensure-seeded failure/);
  assert.ok(fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-pending")));
  assert.ok(!fs.existsSync(path.join(worktreeCwd, ".paperclip", "seed-complete")));
});

test("runtime provisioning does not trust a truncated verified manifest", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0, ensureExit: 4 });
  const worktreeCwd = makeTempDir("paperclip-provision-runtime-truncated-");
  fs.mkdirSync(path.join(worktreeCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "config.json"), "{}\n");
  fs.writeFileSync(
    path.join(worktreeCwd, ".paperclip", "seed-manifest.json"),
    JSON.stringify({ version: 2, state: "verified" }),
  );

  const result = runRuntimeProvision(baseCwd, worktreeCwd);
  assert.equal(result.status, 4, result.stderr);
  assert.equal(
    readCliInvocations(baseCwd)
      .filter((args) => args[0] === "worktree" && args[1] === "ensure-seeded").length,
    1,
  );
});

function completeSeedManifest(seedMode) {
  return JSON.stringify({
    version: 2,
    source: { instanceId: "base-source", configPath: "/fixture/source/config.json" },
    snapshotAt: "2026-08-19T00:00:00.000Z",
    seedMode,
    migrationRevision: "0142_test.sql",
    targetInstanceId: "target-test",
    phase: "complete",
    state: "verified",
    attemptId: "attempt-test",
    startedAt: "2026-08-19T00:00:00.000Z",
    finishedAt: "2026-08-19T00:01:00.000Z",
    diagnostics: [{ phase: "complete", status: "succeeded", at: "2026-08-19T00:01:00.000Z" }],
  });
}

function makeManifestWorktree(prefix, writeManifest) {
  const worktreeCwd = makeTempDir(prefix);
  fs.mkdirSync(path.join(worktreeCwd, ".paperclip"), { recursive: true });
  fs.writeFileSync(path.join(worktreeCwd, ".paperclip", "config.json"), "{}\n");
  writeManifest(path.join(worktreeCwd, ".paperclip", "seed-manifest.json"));
  return worktreeCwd;
}

test("runtime provisioning skips complete minimal and full seed manifests", () => {
  for (const seedMode of ["minimal", "full"]) {
    const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
    const worktreeCwd = makeManifestWorktree(`paperclip-provision-runtime-${seedMode}-`, (manifestPath) => {
      fs.writeFileSync(manifestPath, completeSeedManifest(seedMode));
    });
    const result = runRuntimeProvision(baseCwd, worktreeCwd);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /verified seed manifest; skipping runtime provisioning/);
    assert.deepEqual(readCliInvocations(baseCwd), []);
  }
});

/**
 * A verified v3 fresh manifest for this checkout's migration lineage head and
 * its 0600 initialization key, as the real writer stores them. `forge` keeps
 * the key but writes a binding the key did not produce.
 */
async function verifiedFreshFiles(targetInstanceId, { schemaOverride = {}, forge = false } = {}) {
  const { computeWorktreeSchemaLineage } = await import(
    new URL("../../packages/shared/src/worktree-initialization-identity.ts", import.meta.url).href
  );
  const { computeWorktreeInitializationBinding } = await import(
    new URL("../../packages/shared/src/worktree-initialization-manifest.ts", import.meta.url).href
  );
  const head = computeWorktreeSchemaLineage(new URL("../../packages/db/src/migrations/", import.meta.url).pathname).at(-1);
  const generationId = randomUUID();
  const attemptId = randomUUID();
  const body = {
    version: 3,
    kind: "worktree-initialization",
    profile: "fresh",
    policyVersion: 1,
    schemaFingerprint: head.schemaFingerprint,
    migrationRevision: head.migrationRevision,
    ...schemaOverride,
    targetInstanceId,
    generationId,
    attemptId,
    state: "verified",
    phase: "complete",
    startedAt: "2026-11-16T10:00:00.000Z",
    finishedAt: "2026-11-16T10:00:05.000Z",
    source: null,
    diagnostics: [{ phase: "complete", code: "fresh_ready", status: "succeeded", at: "2026-11-16T10:00:05.000Z" }],
    validation: { kind: "fresh-ready", attemptId, generationId, completedAt: "2026-11-16T10:00:05.000Z" },
  };
  const key = randomBytes(32);
  const binding = forge
    ? `hmac-sha256:${randomBytes(32).toString("hex")}`
    : computeWorktreeInitializationBinding(key, body);
  return { manifest: JSON.stringify({ ...body, binding }), key };
}

function writeFreshFiles(manifestPath, files, env) {
  fs.writeFileSync(manifestPath, files.manifest);
  fs.writeFileSync(path.join(path.dirname(manifestPath), "initialization.key"), files.key, { mode: 0o600 });
  if (env !== null) fs.writeFileSync(path.join(path.dirname(manifestPath), ".env"), env);
}

test("runtime provisioning skips a verified fresh initialization for this worktree instance and schema", async () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const files = await verifiedFreshFiles("wt-fresh");
  const worktreeCwd = makeManifestWorktree("paperclip-provision-runtime-fresh-", (manifestPath) => {
    writeFreshFiles(manifestPath, files, "PAPERCLIP_INSTANCE_ID=wt-fresh\n");
  });
  const result = runRuntimeProvision(baseCwd, worktreeCwd);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /verified seed manifest; skipping runtime provisioning/);
  assert.deepEqual(readCliInvocations(baseCwd), [], "a fresh worktree is never seeded from a parent");
});

test("runtime provisioning refuses a forged fresh initialization, or one for another instance or schema, without reseeding", async () => {
  const cases = [
    ["forged", await verifiedFreshFiles("wt-fresh", { forge: true }), "PAPERCLIP_INSTANCE_ID=wt-fresh\n", /not bound to this worktree's initialization key/],
    ["other-instance", await verifiedFreshFiles("wt-fresh"), "PAPERCLIP_INSTANCE_ID=wt-other\n", /different target instance/],
    ["no-env", await verifiedFreshFiles("wt-fresh"), null, /cannot confirm the target identity/],
    [
      "diverged-schema",
      await verifiedFreshFiles("wt-fresh", { schemaOverride: { schemaFingerprint: `sha256:${"0".repeat(64)}` } }),
      "PAPERCLIP_INSTANCE_ID=wt-fresh\n",
      /different destination schema/,
    ],
  ];
  for (const [label, files, env, reason] of cases) {
    const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
    const worktreeCwd = makeManifestWorktree(`paperclip-provision-runtime-fresh-refuse-${label}-`, (manifestPath) => {
      writeFreshFiles(manifestPath, files, env);
    });
    const result = runRuntimeProvision(baseCwd, worktreeCwd);
    assert.equal(result.status, 1, `${label}: ${result.stderr}`);
    assert.match(result.stderr, reason, label);
    assert.deepEqual(readCliInvocations(baseCwd), [], `${label}: the seed CLI must not run`);
  }
});

test("runtime provisioning refuses legacy-unsafe, initialization and malformed manifests without reseeding", () => {
  const cases = [
    ["legacy-unsafe", completeSeedManifest("minimal-no-secrets"), /minimal-no-secrets.*clean generation/s],
    ["initialization", JSON.stringify({ version: 3, kind: "worktree-initialization", state: "verified" }), /initialization manifest/],
    ["malformed", "{ truncated", /not a complete strict JSON document/],
    ["null", "null", /not a JSON object/],
  ];
  for (const [label, contents, reason] of cases) {
    const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
    const worktreeCwd = makeManifestWorktree(`paperclip-provision-runtime-refuse-${label}-`, (manifestPath) => {
      fs.writeFileSync(manifestPath, contents);
    });
    const result = runRuntimeProvision(baseCwd, worktreeCwd);
    assert.equal(result.status, 1, `${label}: ${result.stderr}`);
    assert.match(result.stderr, reason, label);
    assert.match(result.stderr, /not provisioning or reseeding this worktree/, label);
    assert.deepEqual(readCliInvocations(baseCwd), [], `${label}: the seed CLI must not run`);
    assert.equal(fs.readFileSync(path.join(worktreeCwd, ".paperclip", "seed-manifest.json"), "utf8"), contents, label);
  }
});

test("runtime provisioning refuses a manifest in a state dir it cannot search", { skip: process.getuid?.() === 0 ? "root ignores directory search permission" : false }, () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const worktreeCwd = makeManifestWorktree("paperclip-provision-runtime-unsearchable-", (manifestPath) => {
    fs.writeFileSync(manifestPath, completeSeedManifest("full"));
  });
  const stateDir = path.join(worktreeCwd, ".paperclip");
  fs.chmodSync(stateDir, 0o600);
  try {
    const result = runRuntimeProvision(baseCwd, worktreeCwd);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Refusing worktree state file/);
    assert.match(result.stderr, /not provisioning or reseeding this worktree/);
    assert.deepEqual(readCliInvocations(baseCwd), [], "the seed CLI must not run");
  } finally {
    fs.chmodSync(stateDir, 0o700);
  }
});

test("runtime provisioning refuses FIFO, directory and symlinked manifests without blocking", () => {
  const cases = [
    ["fifo", (manifestPath) => assert.equal(spawnSync("mkfifo", [manifestPath]).status, 0), /FIFO/],
    ["directory", (manifestPath) => fs.mkdirSync(manifestPath), /directory/],
    ["symlink", (manifestPath) => {
      const target = path.join(path.dirname(manifestPath), "complete.json");
      fs.writeFileSync(target, completeSeedManifest("full"));
      fs.symlinkSync(target, manifestPath);
    }, /symbolic link/],
    ["dangling-symlink", (manifestPath) => fs.symlinkSync(path.join(path.dirname(manifestPath), "missing.json"), manifestPath), /symbolic link/],
  ];
  for (const [label, writeManifest, reason] of cases) {
    const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
    const worktreeCwd = makeManifestWorktree(`paperclip-provision-runtime-nonregular-${label}-`, writeManifest);
    const started = performance.now();
    const result = spawnSync("bash", [runtimeScript], {
      cwd: worktreeCwd,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: testPath,
        HOME: os.homedir(),
        PAPERCLIP_WORKSPACE_BASE_CWD: baseCwd,
        PAPERCLIP_WORKSPACE_CWD: worktreeCwd,
        PAPERCLIP_HOME: makeInstanceHome(),
      },
    });
    const elapsedMs = performance.now() - started;
    assert.equal(result.signal, null, `${label}: the provisioner was killed instead of finishing`);
    assert.ok(elapsedMs < 2_000, `${label}: took ${Math.round(elapsedMs)}ms`);
    assert.equal(result.status, 1, `${label}: ${result.stderr}`);
    assert.match(result.stderr, reason, label);
    assert.deepEqual(readCliInvocations(baseCwd), [], `${label}: the seed CLI must not run`);
  }
});

test("runtime provisioning refuses a manifest behind a linked state directory", () => {
  // Another instance's state directory holds a complete manifest. A worktree
  // whose `.paperclip`, or whose `uid-<uid>` scoped directory, links to it must
  // refuse that manifest rather than borrow it and skip provisioning.
  const otherState = makeTempDir("paperclip-provision-runtime-other-state-");
  fs.writeFileSync(path.join(otherState, "config.json"), "{}\n");
  fs.writeFileSync(path.join(otherState, ".env"), "");
  fs.writeFileSync(path.join(otherState, "seed-manifest.json"), completeSeedManifest("full"));

  const linkedRoot = makeTempDir("paperclip-provision-runtime-linked-root-");
  fs.symlinkSync(otherState, path.join(linkedRoot, ".paperclip"));
  const linkedScoped = makeTempDir("paperclip-provision-runtime-linked-scoped-");
  fs.mkdirSync(path.join(linkedScoped, ".paperclip"));
  fs.writeFileSync(path.join(linkedScoped, ".paperclip", "config.json"), "{}\n");
  fs.symlinkSync(otherState, path.join(linkedScoped, ".paperclip", `uid-${process.getuid()}`));

  for (const worktreeCwd of [linkedRoot, linkedScoped]) {
    const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
    const result = runRuntimeProvision(baseCwd, worktreeCwd);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /below its trusted state root is a symbolic link/);
    assert.match(result.stderr, /not provisioning or reseeding this worktree/);
    assert.deepEqual(readCliInvocations(baseCwd), [], "the seed CLI must not run");
  }
});

/**
 * pnpm 9.15.4 calls the deprecated url.parse() once per `pnpm install`
 * (see toNerfDart in the pnpm bundle), which Node 24 reports as DEP0169.
 * Each `pnpm install` call site must silence that one warning code, and must
 * append the flag to any NODE_OPTIONS value the environment already set
 * instead of overwriting it.
 */
test("every pnpm install call site silences DEP0169 without overwriting NODE_OPTIONS", () => {
  const disableWarningFlag = "--disable-warning=DEP0169";
  const appendsToExistingNodeOptions = /NODE_OPTIONS="\$\{NODE_OPTIONS:-\} --disable-warning=DEP0169"/;

  const provisionSource = fs.readFileSync(script, "utf8");
  const repairCallSites = provisionSource.match(/env -u NODE_ENV CI=true NODE_OPTIONS="\$repair_node_options" "\$\{repair_cmd\[@\]\}"/g) ?? [];
  assert.equal(repairCallSites.length, 2, "expected the repair pnpm install to carry the flag at both call sites (locked and unlocked)");
  assert.match(provisionSource, /local repair_node_options="\$\{NODE_OPTIONS:-\} --disable-warning=DEP0169"/);
  assert.match(provisionSource, appendsToExistingNodeOptions);
  assert.match(provisionSource, /NODE_OPTIONS="\$\{NODE_OPTIONS:-\} --disable-warning=DEP0169" pnpm install --prod=false "\$@"/);

  const runtimeSource = fs.readFileSync(runtimeScript, "utf8");
  const runtimeRepairCallSites = runtimeSource.match(/env -u NODE_ENV CI=true NODE_OPTIONS="\$repair_node_options" "\$\{repair_cmd\[@\]\}"/g) ?? [];
  assert.equal(runtimeRepairCallSites.length, 2, "expected the repair pnpm install to carry the flag at both call sites (locked and unlocked)");
  assert.match(runtimeSource, /local repair_node_options="\$\{NODE_OPTIONS:-\} --disable-warning=DEP0169"/);

  // No other warning code is suppressed anywhere in either script.
  for (const source of [provisionSource, runtimeSource]) {
    const disableWarningMatches = source.match(/--disable-warning=[^\s"]+/g) ?? [];
    for (const match of disableWarningMatches) {
      assert.equal(match, disableWarningFlag);
    }
  }
});

test("the test PATH exposes our node and no paperclipai shadow", () => {
  const resolve = (binary) =>
    spawnSync("bash", ["-c", `command -v ${binary}`], { env: { PATH: testPath }, encoding: "utf8" });

  const node = resolve("node");
  assert.equal(node.status, 0, "node must be reachable on the test PATH");
  assert.equal(
    node.stdout.trim(),
    path.join(nodeOnlyBin, "node"),
    "node must resolve to the isolated symlink, so nothing else from its install directory is on the PATH",
  );

  assert.notEqual(
    resolve("paperclipai").status,
    0,
    "a globally installed paperclipai must not be reachable — it shadows the fallback rung under test",
  );
});

for (const failure of ["ERR_PNPM_LOCKFILE_CONFIG_MISMATCH", "ERR_PNPM_OUTDATED_LOCKFILE", "ENOTFOUND", "retry-fails"]) {
  test(`dependency provisioning preserves failures and bounds recovery: ${failure}`, () => {
    const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
    const bin = makeTempDir("paperclip-fake-pnpm-");
    fs.writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh
printf '%s\\n' "$*" >> pnpm-calls
case "$*" in
  *--frozen-lockfile*) echo '${failure === "retry-fails" ? "ERR_PNPM_LOCKFILE_CONFIG_MISMATCH" : failure}' >&2; exit 42 ;;
  *) ${failure === "retry-fails" ? "exit 43" : "mkdir -p node_modules; exit 0"} ;;
esac
`, { mode: 0o700 });
    const { result, worktreeCwd } = runProvision(baseCwd, {
      pathPrefix: bin,
      setupWorktree(root) {
        fs.writeFileSync(path.join(root, "package.json"), "{}\n");
        fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      },
    });
    const recovers = failure.startsWith("ERR_PNPM_");
    assert.equal(result.status, recovers ? 0 : failure === "ENOTFOUND" ? 42 : 1, result.stderr);
    assert.equal(fs.existsSync(path.join(worktreeCwd, ".paperclip/pnpm-install-fingerprint")), recovers);
    const calls = fs.readFileSync(path.join(worktreeCwd, "pnpm-calls"), "utf8").trim().split("\n").filter((call) => call.startsWith("install "));
    assert.equal(calls.length, failure === "ENOTFOUND" ? 1 : 2);
    if (calls.length === 2) assert.match(calls[1], /--no-frozen-lockfile/);
  });
}

test("patch content changes invalidate an otherwise matching install fingerprint", () => {
  const baseCwd = makeBaseWorkspace({ helpExit: 0, initExit: 0 });
  const bin = makeTempDir("paperclip-patch-pnpm-");
  fs.writeFileSync(path.join(bin, "pnpm"), '#!/bin/sh\ncase "$1" in install) echo install >> pnpm-calls; mkdir -p node_modules cli/node_modules ;; esac\n', { mode: 0o700 });
  const first = runProvision(baseCwd, { pathPrefix: bin, setupWorktree(root) {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ pnpm: { patchedDependencies: { "dependency@1": "patches/dependency.diff" } } }));
    fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    fs.mkdirSync(path.join(root, "patches"));
    fs.writeFileSync(path.join(root, "patches/dependency.diff"), "first patch");
  } });
  assert.equal(first.result.status, 0, first.result.stderr);
  const options = { pathPrefix: bin, existingWorktree: first.worktreeCwd };
  assert.equal(runProvision(baseCwd, options).result.status, 0);
  const callsPath = path.join(first.worktreeCwd, "pnpm-calls");
  assert.equal(fs.readFileSync(callsPath, "utf8"), "install\n");
  fs.writeFileSync(path.join(first.worktreeCwd, "unrelated.patch"), "unrelated change");
  assert.equal(runProvision(baseCwd, options).result.status, 0);
  assert.equal(fs.readFileSync(callsPath, "utf8"), "install\n");
  fs.writeFileSync(path.join(first.worktreeCwd, "patches/dependency.diff"), "changed patch");
  assert.equal(runProvision(baseCwd, options).result.status, 0);
  assert.equal(fs.readFileSync(callsPath, "utf8"), "install\ninstall\n");
});
