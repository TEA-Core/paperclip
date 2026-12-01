// The authoritative regression probe for the uid-scoped worktree state
// partition is scripts/probe-worktree-uid-partition.sh (SUP-14127, SUP-14126
// ruling item 4): it runs the resolution under two DISTINCT REAL uids and
// asserts a genuine EACCES on the other uid's 0o600 state plus own-scoped-dir
// resolution. A test that names a directory `uid-<n>` asserts a string
// convention, not a permission boundary — it must never substitute for that
// probe, and the probe's CI check is the gate for the SUP-14087/14118 cluster.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  bootstrapDevRunnerWorktreeEnv,
  applyEmptyWorktreeSigningSecrets,
  isWorktreeSeedPending,
  isLinkedGitWorktreeCheckout,
  resolveWorktreeEnvFilePath,
  resolveWorktreeSeedGate,
  resolveWorktreeStateDir,
} from "../dev-runner-worktree.ts";
import { writeCheckoutMigrations, writeVerifiedInitialization } from "./helpers/worktree-initialization.ts";

const tempRoots = new Set<string>();

afterEach(() => {
  for (const root of tempRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  tempRoots.clear();
});

function createTempRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.add(root);
  return root;
}

describe("dev-runner worktree env bootstrap", () => {
  it("uses saved empty-instance signing keys instead of inherited source keys", () => {
    const root = createTempRoot("paperclip-empty-signing-keys-");
    fs.mkdirSync(path.join(root, ".paperclip"));
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /tmp/paperclip/.git/worktrees/empty\n");
    fs.writeFileSync(path.join(root, ".paperclip", "seed-empty"), "explicitly empty\n");
    fs.writeFileSync(resolveWorktreeEnvFilePath(root), 'PAPERCLIP_AGENT_JWT_SECRET="fresh-jwt"\nPAPERCLIP_TOOL_ACTION_SIGNING_SECRET="fresh-actions"\n');
    const env = { PAPERCLIP_AGENT_JWT_SECRET: "source-jwt", PAPERCLIP_TOOL_ACTION_SIGNING_SECRET: "source-actions", BETTER_AUTH_SECRET: "source-auth" };
    bootstrapDevRunnerWorktreeEnv(root, env);
    expect(env).toMatchObject({ PAPERCLIP_AGENT_JWT_SECRET: "fresh-jwt", PAPERCLIP_TOOL_ACTION_SIGNING_SECRET: "fresh-actions", BETTER_AUTH_SECRET: "fresh-jwt" });
    fs.writeFileSync(resolveWorktreeEnvFilePath(root), 'PAPERCLIP_AGENT_JWT_SECRET="fresh-jwt"\n');
    expect(() => applyEmptyWorktreeSigningSecrets(root, env)).toThrow("missing its saved PAPERCLIP_TOOL_ACTION_SIGNING_SECRET");
  });
  it("guards seed-pending worktrees until a seed-complete marker exists", () => {
    const root = createTempRoot("paperclip-dev-runner-seed-pending-");
    fs.mkdirSync(path.join(root, ".paperclip"), { recursive: true });
    fs.writeFileSync(path.join(root, ".paperclip", "seed-pending"), "{}\n", "utf8");

    expect(isWorktreeSeedPending(root)).toBe(true);

    fs.writeFileSync(path.join(root, ".paperclip", "seed-complete"), "{}\n", "utf8");
    expect(isWorktreeSeedPending(root)).toBe(false);
  });

  it("guards every manifest state except a complete verified manifest", () => {
    const root = createTempRoot("paperclip-dev-runner-seed-manifest-");
    const manifestPath = path.join(root, ".paperclip", "seed-manifest.json");
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify({ version: 2, state: "failed" }), "utf8");
    expect(isWorktreeSeedPending(root)).toBe(true);

    fs.writeFileSync(manifestPath, JSON.stringify({ version: 2, state: "verified" }), "utf8");
    expect(isWorktreeSeedPending(root)).toBe(true);

    fs.writeFileSync(manifestPath, JSON.stringify({
      version: 2,
      source: { instanceId: "source", configPath: "/source/config.json" },
      snapshotAt: "2026-08-18T00:00:00.000Z",
      seedMode: "minimal",
      migrationRevision: "0001",
      targetInstanceId: "target",
      phase: "complete",
      state: "verified",
      attemptId: "attempt",
      startedAt: "2026-08-18T00:00:00.000Z",
      finishedAt: "2026-08-18T00:01:00.000Z",
      diagnostics: [{ phase: "complete", status: "succeeded", at: "2026-08-18T00:01:00.000Z" }],
    }), "utf8");
    expect(isWorktreeSeedPending(root)).toBe(false);

    fs.writeFileSync(manifestPath, "not-json", "utf8");
    expect(isWorktreeSeedPending(root)).toBe(true);
  });

  it("refuses legacy-unsafe, initialization, and non-regular manifests with an actionable message", () => {
    const root = createTempRoot("paperclip-dev-runner-seed-gate-");
    const stateDir = path.join(root, ".paperclip");
    const manifestPath = path.join(stateDir, "seed-manifest.json");
    fs.mkdirSync(stateDir, { recursive: true });
    const complete = (seedMode: string) => JSON.stringify({
      version: 2,
      source: { instanceId: "source", configPath: "/source/config.json" },
      snapshotAt: "2026-08-18T00:00:00.000Z",
      seedMode,
      migrationRevision: "0001",
      targetInstanceId: "target",
      phase: "complete",
      state: "verified",
      attemptId: "attempt",
      startedAt: "2026-08-18T00:00:00.000Z",
      finishedAt: "2026-08-18T00:01:00.000Z",
      diagnostics: [{ phase: "complete", status: "succeeded", at: "2026-08-18T00:01:00.000Z" }],
    });

    fs.writeFileSync(manifestPath, complete("full"), "utf8");
    expect(resolveWorktreeSeedGate(root)).toEqual({ kind: "ready" });

    fs.writeFileSync(manifestPath, complete("minimal-no-secrets"), "utf8");
    const unsafe = resolveWorktreeSeedGate(root);
    expect(unsafe.kind).toBe("refused");
    expect(unsafe.kind === "refused" ? unsafe.message : "").toMatch(/minimal-no-secrets.*clean generation/s);

    fs.writeFileSync(manifestPath, JSON.stringify({ version: 3, kind: "worktree-initialization", state: "verified" }), "utf8");
    expect(resolveWorktreeSeedGate(root).kind).toBe("refused");

    fs.rmSync(manifestPath);
    const target = path.join(root, "complete.json");
    fs.writeFileSync(target, complete("full"), "utf8");
    fs.symlinkSync(target, manifestPath);
    expect(resolveWorktreeSeedGate(root).kind).toBe("refused");

    fs.rmSync(manifestPath);
    expect(spawnSync("mkfifo", [manifestPath]).status).toBe(0);
    const started = performance.now();
    expect(resolveWorktreeSeedGate(root).kind).toBe("refused");
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(isWorktreeSeedPending(root)).toBe(true);
  });

  it("opens the gate for a verified fresh initialization of this instance and checkout lineage only", () => {
    const root = createTempRoot("paperclip-dev-runner-fresh-init-");
    const stateDir = path.join(root, ".paperclip");
    fs.mkdirSync(stateDir, { recursive: true });
    const revision = writeCheckoutMigrations(root);
    writeVerifiedInitialization(stateDir, { targetInstanceId: "wt-fresh", revision });

    expect(resolveWorktreeSeedGate(root, { PAPERCLIP_INSTANCE_ID: "wt-fresh" })).toEqual({ kind: "ready" });
    for (const env of [{ PAPERCLIP_INSTANCE_ID: "wt-other" }, {}]) {
      const gate = resolveWorktreeSeedGate(root, env);
      expect(gate.kind).toBe("refused");
    }

    // Without its initialization key the manifest cannot be verified.
    fs.rmSync(path.join(stateDir, "initialization.key"));
    expect(resolveWorktreeSeedGate(root, { PAPERCLIP_INSTANCE_ID: "wt-fresh" }).kind).toBe("refused");

    // A manifest from a diverged migration chain is refused even for this instance.
    writeVerifiedInitialization(stateDir, {
      targetInstanceId: "wt-fresh",
      revision: { ...revision, schemaFingerprint: `sha256:${"0".repeat(64)}` },
    });
    const diverged = resolveWorktreeSeedGate(root, { PAPERCLIP_INSTANCE_ID: "wt-fresh" });
    expect(diverged.kind === "refused" ? diverged.message : "").toMatch(/different destination schema/);

    // Without a readable migration journal the checkout cannot confirm any schema.
    const noLineage = createTempRoot("paperclip-dev-runner-fresh-no-lineage-");
    fs.mkdirSync(path.join(noLineage, ".paperclip"), { recursive: true });
    writeVerifiedInitialization(path.join(noLineage, ".paperclip"), { targetInstanceId: "wt-fresh", revision });
    expect(resolveWorktreeSeedGate(noLineage, { PAPERCLIP_INSTANCE_ID: "wt-fresh" }).kind).toBe("refused");
  });

  it("refuses a forged fresh initialization manifest at the boot gate", () => {
    const root = createTempRoot("paperclip-dev-runner-forged-init-");
    const stateDir = path.join(root, ".paperclip");
    fs.mkdirSync(stateDir, { recursive: true });
    const revision = writeCheckoutMigrations(root);
    writeVerifiedInitialization(stateDir, { targetInstanceId: "wt-fresh", revision, forge: true });
    const gate = resolveWorktreeSeedGate(root, { PAPERCLIP_INSTANCE_ID: "wt-fresh" });
    expect(gate.kind === "refused" ? gate.message : "").toMatch(/not bound to this worktree's initialization key/);
  });

  it("resolves the uid-scoped state dir when it exists for the running uid, else the canonical dir", () => {
    const root = createTempRoot("paperclip-dev-runner-scoped-state-");
    const uid = process.getuid ? process.getuid() : -1;
    const canonicalDir = path.join(root, ".paperclip");
    const scopedDir = path.join(canonicalDir, `uid-${uid}`);
    fs.mkdirSync(canonicalDir, { recursive: true });

    // No scoped state yet: canonical resolution, as before.
    expect(resolveWorktreeStateDir(root)).toBe(canonicalDir);
    expect(resolveWorktreeEnvFilePath(root)).toBe(path.join(canonicalDir, ".env"));
    expect(isWorktreeSeedPending(root)).toBe(false);

    fs.mkdirSync(scopedDir, { recursive: true });
    fs.writeFileSync(path.join(scopedDir, ".env"), "PAPERCLIP_IN_WORKTREE=true\n", "utf8");

    expect(resolveWorktreeStateDir(root)).toBe(scopedDir);
    expect(resolveWorktreeEnvFilePath(root)).toBe(path.join(scopedDir, ".env"));

    fs.writeFileSync(path.join(scopedDir, "seed-pending"), "{}\n", "utf8");
    expect(isWorktreeSeedPending(root)).toBe(true);
    fs.writeFileSync(path.join(scopedDir, "seed-complete"), "{}\n", "utf8");
    expect(isWorktreeSeedPending(root)).toBe(false);

    // Once the scoped state dir is active, canonical markers no longer gate
    // this run — the other uid's pending seed must not block it.
    fs.writeFileSync(path.join(canonicalDir, "seed-pending"), "{}\n", "utf8");
    expect(isWorktreeSeedPending(root)).toBe(false);
  });

  it("keeps canonical seed markers authoritative for a different uid's scoped dir", () => {
    const root = createTempRoot("paperclip-dev-runner-scoped-other-uid-");
    const canonicalDir = path.join(root, ".paperclip");
    fs.mkdirSync(canonicalDir, { recursive: true });
    fs.writeFileSync(path.join(canonicalDir, "seed-pending"), "{}\n", "utf8");

    const otherUidDir = path.join(canonicalDir, "uid-4242");
    fs.mkdirSync(otherUidDir, { recursive: true });
    fs.writeFileSync(path.join(otherUidDir, ".env"), "PAPERCLIP_IN_WORKTREE=true\n", "utf8");

    // The running uid is not 4242, so the other uid's scoped dir is ignored
    // and the canonical marker still gates.
    const uid = process.getuid ? process.getuid() : -1;
    expect(uid).not.toBe(4242);
    expect(resolveWorktreeStateDir(root)).toBe(canonicalDir);
    expect(isWorktreeSeedPending(root)).toBe(true);
  });

  it("detects linked git worktrees from .git files", () => {
    const root = createTempRoot("paperclip-dev-runner-worktree-");
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /tmp/paperclip/.git/worktrees/feature\n", "utf8");

    expect(isLinkedGitWorktreeCheckout(root)).toBe(true);
  });

  it("loads repo-local Paperclip env for initialized worktrees without overriding explicit env", () => {
    const root = createTempRoot("paperclip-dev-runner-worktree-env-");
    fs.mkdirSync(path.join(root, ".paperclip"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /tmp/paperclip/.git/worktrees/feature\n", "utf8");
    fs.writeFileSync(
      resolveWorktreeEnvFilePath(root),
      [
        "PAPERCLIP_HOME=/tmp/paperclip-worktrees",
        "PAPERCLIP_INSTANCE_ID=feature-worktree",
        "PAPERCLIP_IN_WORKTREE=true",
        "PAPERCLIP_WORKTREE_NAME=feature-worktree",
        "PAPERCLIP_OPTIONAL= # comment-only value",
        "",
      ].join("\n"),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      PAPERCLIP_INSTANCE_ID: "already-set",
    };
    const result = bootstrapDevRunnerWorktreeEnv(root, env);

    expect(result).toEqual({
      envPath: resolveWorktreeEnvFilePath(root),
      missingEnv: false,
    });
    expect(env.PAPERCLIP_HOME).toBe("/tmp/paperclip-worktrees");
    expect(env.PAPERCLIP_INSTANCE_ID).toBe("already-set");
    expect(env.PAPERCLIP_IN_WORKTREE).toBe("true");
    expect(env.PAPERCLIP_OPTIONAL).toBe("");
  });

  it("repairs stale migrated config paths before loading worktree env", () => {
    const root = createTempRoot("paperclip-dev-runner-worktree-migrated-env-");
    const localConfigPath = path.join(root, ".paperclip", "config.json");
    const worktreesDir = path.join(root, ".paperclip-worktrees");
    fs.mkdirSync(path.dirname(localConfigPath), { recursive: true });
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /tmp/paperclip/.git/worktrees/feature\n", "utf8");
    fs.writeFileSync(localConfigPath, "{}\n", "utf8");
    fs.writeFileSync(
      resolveWorktreeEnvFilePath(root),
      [
        "PAPERCLIP_HOME=/old/home/.paperclip-worktrees",
        "PAPERCLIP_INSTANCE_ID=feature-worktree",
        "PAPERCLIP_CONFIG=/old/home/paperclip/.paperclip/worktrees/feature/.paperclip/config.json",
        "PAPERCLIP_CONTEXT=/old/home/.paperclip-worktrees/context.json",
        "PAPERCLIP_IN_WORKTREE=true",
        "PAPERCLIP_WORKTREE_NAME=feature-worktree",
        "",
      ].join("\n"),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      PAPERCLIP_WORKTREES_DIR: worktreesDir,
    };
    const result = bootstrapDevRunnerWorktreeEnv(root, env);

    expect(result).toEqual({
      envPath: resolveWorktreeEnvFilePath(root),
      missingEnv: false,
    });
    expect(env.PAPERCLIP_HOME).toBe(worktreesDir);
    expect(env.PAPERCLIP_CONFIG).toBe(localConfigPath);
    expect(env.PAPERCLIP_CONTEXT).toBe(path.join(worktreesDir, "context.json"));
    expect(env.PAPERCLIP_INSTANCE_ID).toBe("feature-worktree");
  });

  it("reports uninitialized linked worktrees so dev runner can fail fast", () => {
    const root = createTempRoot("paperclip-dev-runner-worktree-missing-");
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /tmp/paperclip/.git/worktrees/feature\n", "utf8");

    expect(bootstrapDevRunnerWorktreeEnv(root, {})).toEqual({
      envPath: resolveWorktreeEnvFilePath(root),
      missingEnv: true,
    });
  });
});
