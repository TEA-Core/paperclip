/**
 * Mutation log, isolated Linux Docker with Node 24.22.3, 4 CPUs and 8 GiB.
 * Only completed runs with a named failing assertion count as kills.
 *
 * G04 no digest comparison: arbitrary mainTip still enforces the digest.
 * G06 ignore source identity, keep basename: same-basename sourcePath row.
 * G07/G08 ignore sources/manifest version: independent version rows.
 * G17 ignore metadata types: independent mainTip, updatedAt, updatedBy rows.
 * G09/G10 ignore company/agent membership: company scope / non-router tests.
 * G11/G19 accept a missing manifest/reuse mismatch code: distinct refusal.
 * S01/S02 pass caller bytes to write/rename sink: write/rename ordering tests.
 * S03 rescan workspace source: apply without a caller-supplied snapshot.
 * S06 drop inode rollback: persistence failure after rename.
 * S07 skip legacy preflight: refusal before supporting files are materialized.
 * S13 add an unclassified export: runtime export inventory.
 * S14 use previous bulk implementation; S16 omit snapshot: first-read test.
 * S17 skip bulk digest validation: missing-entry fallback refusal.
 * S18 skip entry selection guard: select existing supporting file.
 * S19/S20 skip write/rename guard; S21 exempt plugin: path-specific refusals.
 *
 * 22 kills. S15 survived: re-encoding the same primitive string in the frozen
 * snapshot produces identical bytes; it does not read caller state again.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb, databaseStatementCount } from "@paperclipai/db";
import { agentFileRoots, agents, agentInstructionHeads, agentInstructionRevisions, authUsers, builtInManagedResources, companies, companyMemberships, heartbeatRuns, plugins, pluginManagedResources, principalPermissionGrants } from "@paperclipai/db";
import { eq, inArray, sql } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import * as fileStoreExports from "../services/agent-file-store.js";
import { AGENT_FILES_CONTRACT, adoptAgentFiles, agentFileStore, fileHash, snapshotAgentFiles } from "../services/agent-file-store.js";
import { cachedAgentFileManifest } from "../services/agent-file-checkpoints.js";
import { agentInstructionWorkingCopyService } from "../services/agent-instruction-working-copies.js";
import { agentInstructionRevisionService } from "../services/agent-instruction-revisions.js";
import { assignableAgentsGid, withAgentsGid } from "./helpers/agents-gid.js";
import { readInstructionBytes } from "../services/agent-instruction-files.js";
import * as instructionsExports from "../services/agent-instructions.js";
import { agentInstructionsService, resolveManagedInstructionsRoot } from "../services/agent-instructions.js";
import { builtInAgentService } from "../services/built-in-agents.js";
import { withBuiltInAgentMarker } from "../lib/built-in-agent-metadata.js";
import { stockHash } from "../services/managed-resource-drift.js";
import type { AuthorizationActor } from "../services/authorization.js";
import type * as StorageModule from "../storage/index.js";
import {
  assertRoutersManifestEntryAllowed,
  parseRoutersManifest,
  parseRoutersManifestSources,
  resolvePackagedRoutersManifestPaths,
  ROUTERS_MANIFEST_DIGEST_MISMATCH,
  ROUTERS_MANIFEST_UNAVAILABLE,
} from "../services/routers-manifest-guard.js";

const orderingHooks = vi.hoisted(() => ({
  beforeTempWrite: null as { root: string; run: () => void | Promise<void> } | null,
  afterAdoption: null as (() => Promise<void>) | null,
  workspace: null as { entry: string; replacement: string; scans: number; copies: number } | null,
  failPersist: false,
  failRenamePersist: false,
  renamedAwayIno: null as number | null,
  failCleanup: false,
  adoptionMutationRoot: null as string | null,
}));
const guardFixturePaths = vi.hoisted(() => ({ sourcesPath: "", manifestPath: "" }));

vi.mock("node:child_process", async (importOriginal) =>
  (await import("./helpers/agents-gid.js")).mockAgentsGroupLookup(await importOriginal()));
const durableFixture = vi.hoisted(() => ({
  object: null as { companyId: string; key: string; bytes: Buffer } | null,
}));

vi.mock("../storage/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof StorageModule>();
  return {
    ...actual,
    getStorageService: () => {
      const object = durableFixture.object;
      if (!object) return actual.getStorageService();
      return {
        provider: "s3",
        async getObject(companyId: string, key: string) {
          if (companyId !== object.companyId || key !== object.key) throw new Error("fixture object missing");
          return { stream: Readable.from([object.bytes]) };
        },
      };
    },
  };
});

vi.mock("../services/routers-manifest-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/routers-manifest-guard.js")>();
  const options = () => guardFixturePaths.sourcesPath && guardFixturePaths.manifestPath
    ? { sourcesPath: guardFixturePaths.sourcesPath, manifestPath: guardFixturePaths.manifestPath }
    : {};
  return {
    ...actual,
    assertRoutersManifestEntryAllowed: (
      input: Parameters<typeof actual.assertRoutersManifestEntryAllowed>[0],
      explicit?: Parameters<typeof actual.assertRoutersManifestEntryAllowed>[1],
    ) => actual.assertRoutersManifestEntryAllowed(input, explicit ?? options()),
    checkedRoutersManifestBytes: (
      input: Parameters<typeof actual.checkedRoutersManifestBytes>[0],
      explicit?: Parameters<typeof actual.checkedRoutersManifestBytes>[1],
    ) => actual.checkedRoutersManifestBytes(input, explicit ?? options()),
    isRoutersManifestAgentListed: (
      input: Parameters<typeof actual.isRoutersManifestAgentListed>[0],
      explicit?: Parameters<typeof actual.isRoutersManifestAgentListed>[1],
    ) => actual.isRoutersManifestAgentListed(input, explicit ?? options()),
  };
});

vi.mock("../services/agent-file-durability.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/agent-file-durability.js")>();
  return {
    ...actual,
    persistDurableAgentFiles: async (...args: Parameters<typeof actual.persistDurableAgentFiles>) => {
      if (orderingHooks.failRenamePersist && !args[3] && orderingHooks.renamedAwayIno !== null) {
        orderingHooks.failRenamePersist = false;
        throw new Error("injected durable persistence failure");
      }
      if (orderingHooks.failPersist) {
        orderingHooks.failPersist = false;
        throw new Error("injected durable persistence failure");
      }
      if (orderingHooks.adoptionMutationRoot === args[6]) {
        await fs.writeFile(path.join(args[6], "AGENTS.md"), "# Concurrent replacement\n");
        orderingHooks.adoptionMutationRoot = null;
        if (process.env.PAPERCLIP_DURABLE_AGENT_FILES === "true") {
          await actual.installCapturedAgentFileProjection(args[2], args[6], args[7]);
          return;
        }
      }
      await actual.persistDurableAgentFiles(...args);
      if (args[3] && orderingHooks.afterAdoption) {
        const afterAdoption = orderingHooks.afterAdoption;
        orderingHooks.afterAdoption = null;
        await afterAdoption();
      }
    },
  };
});

// Observe the atomic-write boundary and delegate to the real filesystem.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const wrapped = { ...actual };
  const originalOpen = actual.open.bind(actual);
  wrapped.open = (async (...args: unknown[]) => {
    const target = typeof args[0] === "string" ? args[0] : "";
    const hook = orderingHooks.beforeTempWrite;
    if (hook && args[1] === "wx" && path.dirname(target) === hook.root
      && path.basename(target).startsWith(".instruction-")) {
      orderingHooks.beforeTempWrite = null;
      await hook.run();
    }
    return (originalOpen as (...a: unknown[]) => Promise<unknown>)(...args);
  }) as typeof actual.open;
  const originalRename = actual.rename.bind(actual);
  wrapped.rename = (async (src: unknown, dest: unknown, ...rest: unknown[]) => {
    if (typeof src === "string" && typeof dest === "string"
      && dest.includes("file-sync") && path.posix.basename(dest).startsWith("rename-")) {
      orderingHooks.renamedAwayIno = (await actual.stat(src)).ino;
    }
    return (originalRename as (...a: unknown[]) => Promise<void>)(src, dest, ...rest);
  }) as typeof actual.rename;
  const originalRm = actual.rm.bind(actual);
  wrapped.rm = (async (target: unknown, ...rest: unknown[]) => {
    if (orderingHooks.failCleanup && typeof target === "string" && target.split(/[\\/]/).at(-1)?.startsWith("rename-")) {
      orderingHooks.failCleanup = false;
      throw new Error("injected rename cleanup failure");
    }
    return (originalRm as (...a: unknown[]) => Promise<void>)(target, ...rest);
  }) as typeof actual.rm;
  return { ...wrapped, default: wrapped };
});

// The workspace merge imports the same promises API through "node:fs".
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const originalCopyFile = actual.promises.copyFile.bind(actual.promises);
  const originalReaddir = actual.promises.opendir.bind(actual.promises);
  const promises = {
    ...actual.promises,
    copyFile: (async (src: unknown, dest: unknown, ...rest: unknown[]) => {
      const workspace = orderingHooks.workspace;
      if (workspace && src === workspace.entry && typeof dest === "string"
        && path.basename(dest).startsWith(".paperclip-merge-")) {
        if (workspace.copies++ === 0) await actual.promises.writeFile(workspace.entry, workspace.replacement);
      }
      return (originalCopyFile as (...a: unknown[]) => Promise<void>)(src, dest, ...rest);
    }) as typeof actual.promises.copyFile,
    opendir: (async (target: unknown, ...rest: unknown[]) => {
      const workspace = orderingHooks.workspace;
      if (workspace && target === path.dirname(workspace.entry) && ++workspace.scans === 2) {
        await actual.promises.writeFile(workspace.entry, workspace.replacement);
      }
      return (originalReaddir as (...a: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as typeof actual.promises.opendir,
  };
  const wrapped = { ...actual, promises };
  return { ...wrapped, default: wrapped };
});

const sha256 = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");
const APPROVED = "# Approved router entry\n";
const execFileAsync = promisify(execFile);
const UNIT_COMPANY_ID = "a1111111-1111-4111-8111-111111111111";
const UNIT_AGENT_ID = "b2222222-2222-4222-8222-222222222222";

function fixtureManifest(companyId = UNIT_COMPANY_ID, agentId = UNIT_AGENT_ID, mainTip = "a".repeat(40)) {
  return {
    version: 1,
    mainTip,
    updatedAt: "2026-12-15T00:00:00.000Z",
    updatedBy: "test fixture",
    routers: [{
      companyId,
      agentId,
      label: "Fixture Router",
      sourcePath: "fixtures/AGENTS.md",
      entryFile: "AGENTS.md",
      sha256: sha256(APPROVED),
    }],
  };
}

describe("routers manifest guard (unit)", () => {
  it("ignores hostile runtime and working-directory manifest authority", async () => {
    const priorSources = process.env.PAPERCLIP_ROUTERS_SOURCES_PATH;
    const priorManifest = process.env.PAPERCLIP_ROUTERS_MANIFEST_PATH;
    const priorCwd = process.cwd();
    const hostileDir = await fs.mkdtemp(path.join(os.tmpdir(), "hostile-routers-manifest-"));
    const hostileSources = path.join(hostileDir, "routers-manifest.sources.json");
    const hostileManifest = path.join(hostileDir, "routers-manifest.json");
    await fs.writeFile(hostileSources, JSON.stringify({ version: 1, routers: [{
      companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, sourcePath: "hostile.md",
    }] }));
    await fs.writeFile(hostileManifest, JSON.stringify({
      ...fixtureManifest(), routers: [{ ...fixtureManifest().routers[0], sourcePath: "hostile.md", sha256: "0".repeat(64) }],
    }));
    process.env.PAPERCLIP_ROUTERS_SOURCES_PATH = hostileSources;
    process.env.PAPERCLIP_ROUTERS_MANIFEST_PATH = hostileManifest;
    process.chdir(hostileDir);
    try {
      expect(() => assertRoutersManifestEntryAllowed({
        companyId: UNIT_COMPANY_ID,
        agentId: UNIT_AGENT_ID,
        entryFile: "AGENTS.md",
        content: Buffer.from("anything"),
      })).not.toThrow();
    } finally {
      process.chdir(priorCwd);
      if (priorSources === undefined) delete process.env.PAPERCLIP_ROUTERS_SOURCES_PATH;
      else process.env.PAPERCLIP_ROUTERS_SOURCES_PATH = priorSources;
      if (priorManifest === undefined) delete process.env.PAPERCLIP_ROUTERS_MANIFEST_PATH;
      else process.env.PAPERCLIP_ROUTERS_MANIFEST_PATH = priorManifest;
    }
  });

  it("resolves manifest assets from an installed-package layout", async () => {
    const packageRoot = await fs.mkdtemp(path.join(os.tmpdir(), "routers-package-"));
    const dist = path.join(packageRoot, "dist");
    await fs.mkdir(path.join(dist, "services"), { recursive: true });
    await fs.writeFile(path.join(dist, "routers-manifest.sources.json"), JSON.stringify({ version: 1, routers: [] }));
    await fs.writeFile(path.join(dist, "routers-manifest.json"), JSON.stringify({
      version: 1, mainTip: "a".repeat(40), updatedAt: "2026-12-15T00:00:00.000Z", updatedBy: "test", routers: [],
    }));
    const resolved = resolvePackagedRoutersManifestPaths(path.join(dist, "services"));
    expect(resolved).toEqual({
      sourcesPath: path.join(dist, "routers-manifest.sources.json"),
      manifestPath: path.join(dist, "routers-manifest.json"),
    });
    expect(() => assertRoutersManifestEntryAllowed(
      { companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, entryFile: "AGENTS.md", content: Buffer.from("anything") },
      { sourcesPath: resolved.sourcesPath!, manifestPath: resolved.manifestPath! },
    )).not.toThrow();
  });

  it("converges rewrite and check modes when only provenance changes", async () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "routers-generator-convergence-"));
    const scriptPath = path.join(fixtureRoot, "scripts/update-routers-manifest.mjs");
    const manifestPath = path.join(fixtureRoot, "routers-manifest.json");
    const source = {
      companyId: UNIT_COMPANY_ID,
      agentId: UNIT_AGENT_ID,
      sourcePath: "fixtures/AGENTS.md",
    };
    await fs.mkdir(path.join(fixtureRoot, "scripts"), { recursive: true });
    await fs.mkdir(path.join(fixtureRoot, "fixtures"), { recursive: true });
    await fs.copyFile(path.join(repoRoot, "scripts/update-routers-manifest.mjs"), scriptPath);
    await fs.writeFile(path.join(fixtureRoot, "routers-manifest.sources.json"), JSON.stringify({ version: 1, routers: [source] }));
    await fs.writeFile(path.join(fixtureRoot, source.sourcePath), APPROVED);
    await execFileAsync(process.execPath, [scriptPath], {
      cwd: fixtureRoot,
      env: { ...process.env, ROUTERS_MANIFEST_MAIN_TIP: "a".repeat(40) },
    });
    const before = await fs.stat(manifestPath);
    const content = await fs.readFile(manifestPath, "utf8");
    await execFileAsync(process.execPath, [scriptPath], {
      cwd: fixtureRoot,
      env: { ...process.env, ROUTERS_MANIFEST_MAIN_TIP: "f".repeat(40) },
    });
    const checked = await execFileAsync(process.execPath, [scriptPath, "--check"], {
      cwd: fixtureRoot,
      env: { ...process.env, ROUTERS_MANIFEST_MAIN_TIP: "e".repeat(40) },
    });
    const after = await fs.stat(manifestPath);
    expect(await fs.readFile(manifestPath, "utf8")).toBe(content);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(checked.stdout).toContain("routers-manifest.json is up to date.");

    const changedEntry = `${APPROVED}x`;
    const changedTip = "d".repeat(40);
    await fs.writeFile(path.join(fixtureRoot, source.sourcePath), changedEntry);
    await execFileAsync(process.execPath, [scriptPath], {
      cwd: fixtureRoot,
      env: { ...process.env, ROUTERS_MANIFEST_MAIN_TIP: changedTip },
    });
    const changedManifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    expect(changedManifest.mainTip).toBe(changedTip);
    expect(changedManifest.routers).toEqual([
      expect.objectContaining({
        companyId: source.companyId,
        agentId: source.agentId,
        sourcePath: source.sourcePath,
        sha256: sha256(changedEntry),
      }),
    ]);
  });

  it("lets a non-router agent through even when the manifest is missing", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-guard-"));
    const sourcesPath = path.join(dir, "sources.json");
    await fs.writeFile(sourcesPath, JSON.stringify({ version: 1, routers: [] }));
    expect(() => assertRoutersManifestEntryAllowed(
      { companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, entryFile: "AGENTS.md", content: Buffer.from("anything") },
      { sourcesPath, manifestPath: path.join(dir, "missing.json") },
    )).not.toThrow();
  });

  it("refuses every entry write when the sources file itself is missing", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-guard-"));
    expect(() => assertRoutersManifestEntryAllowed(
      { companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, entryFile: "AGENTS.md", content: Buffer.from("anything") },
      { sourcesPath: path.join(dir, "missing-sources.json"), manifestPath: path.join(dir, "missing.json") },
    )).toThrowError(expect.objectContaining({ details: { code: ROUTERS_MANIFEST_UNAVAILABLE } }));
  });

  it("an arbitrary mainTip still enforces the checked-in digest", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-guard-"));
    const sourcesPath = path.join(dir, "sources.json");
    const manifestPath = path.join(dir, "manifest.json");
    await fs.writeFile(sourcesPath, JSON.stringify({
      version: 1,
      routers: [{ companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, label: "Fixture Router", sourcePath: "fixtures/AGENTS.md" }],
    }));
    await fs.writeFile(manifestPath, JSON.stringify(fixtureManifest()));
    const input = { companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, entryFile: "AGENTS.md", content: Buffer.from(APPROVED) };
    const options = { sourcesPath, manifestPath };
    expect(() => assertRoutersManifestEntryAllowed(input, options)).not.toThrow();
    expect(() => assertRoutersManifestEntryAllowed({ ...input, content: Buffer.from(`${APPROVED}x`) }, options))
      .toThrowError(expect.objectContaining({ details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } }));
  });

  it("refuses an old digest when the router source path changed", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-source-drift-"));
    const sourcesPath = path.join(dir, "sources.json");
    const manifestPath = path.join(dir, "manifest.json");
    await fs.writeFile(sourcesPath, JSON.stringify({
      version: 1,
      routers: [{ companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, sourcePath: "fixtures/new-router-AGENTS.md" }],
    }));
    await fs.writeFile(manifestPath, JSON.stringify(fixtureManifest()));

    expect(() => assertRoutersManifestEntryAllowed(
      { companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, entryFile: "AGENTS.md", content: Buffer.from(APPROVED) },
      { sourcesPath, manifestPath },
    )).toThrowError(expect.objectContaining({ details: { code: ROUTERS_MANIFEST_UNAVAILABLE } }));
  });

  it("refuses a manifest entry filename that disagrees with its source path", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-entry-file-drift-"));
    const sourcesPath = path.join(dir, "sources.json");
    const manifestPath = path.join(dir, "manifest.json");
    await fs.writeFile(sourcesPath, JSON.stringify({
      version: 1,
      routers: [{ companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, sourcePath: "fixtures/AGENTS.md" }],
    }));
    const manifest = fixtureManifest();
    manifest.routers[0]!.entryFile = "OTHER.md";
    await fs.writeFile(manifestPath, JSON.stringify(manifest));

    expect(() => assertRoutersManifestEntryAllowed(
      { companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, entryFile: "AGENTS.md", content: Buffer.from(APPROVED) },
      { sourcesPath, manifestPath },
    )).toThrowError(expect.objectContaining({ details: { code: ROUTERS_MANIFEST_UNAVAILABLE } }));
  });

  it("canonicalizes uppercase UUID membership in sources and manifest", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-uuid-case-"));
    const sourcesPath = path.join(dir, "sources.json");
    const manifestPath = path.join(dir, "manifest.json");
    await fs.writeFile(sourcesPath, JSON.stringify({ version: 1, routers: [{
      companyId: UNIT_COMPANY_ID.toUpperCase(), agentId: UNIT_AGENT_ID.toUpperCase(), sourcePath: "fixtures/AGENTS.md",
    }] }));
    const manifest = fixtureManifest();
    manifest.routers[0]!.companyId = UNIT_COMPANY_ID.toUpperCase();
    manifest.routers[0]!.agentId = UNIT_AGENT_ID.toUpperCase();
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    const input = { companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, entryFile: "AGENTS.md", content: Buffer.from(APPROVED) };
    expect(() => assertRoutersManifestEntryAllowed(input, { sourcesPath, manifestPath })).not.toThrow();
    expect(() => assertRoutersManifestEntryAllowed({ ...input, content: Buffer.from(`${APPROVED}x`) }, { sourcesPath, manifestPath }))
      .toThrowError(expect.objectContaining({ details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } }));
  });

  it("rejects duplicate normalized identities in both router artifacts", () => {
    const companyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const agentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const source = { companyId, agentId, sourcePath: "fixtures/AGENTS.md" };
    expect(parseRoutersManifestSources({ version: 1, routers: [source, {
      ...source, companyId: companyId.toUpperCase(), agentId: agentId.toUpperCase(),
    }] })).toBeNull();
    const manifest = fixtureManifest(companyId, agentId);
    manifest.routers.push({ ...manifest.routers[0]!, companyId: companyId.toUpperCase(), agentId: agentId.toUpperCase() });
    expect(parseRoutersManifest(manifest)).toBeNull();
  });

  it("generator rejects duplicate identities and non-repository source files", async () => {
    const makeFixture = async (routers: unknown[]) => {
      const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "routers-generator-"));
      await fs.mkdir(path.join(fixtureRoot, "scripts"), { recursive: true });
      await fs.mkdir(path.join(fixtureRoot, "fixtures"), { recursive: true });
      const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
      await fs.copyFile(path.join(repoRoot, "scripts/update-routers-manifest.mjs"), path.join(fixtureRoot, "scripts/update-routers-manifest.mjs"));
      await fs.writeFile(path.join(fixtureRoot, "routers-manifest.sources.json"), JSON.stringify({ version: 1, routers }));
      await fs.writeFile(path.join(fixtureRoot, "fixtures/AGENTS.md"), APPROVED);
      return fixtureRoot;
    };
    const companyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const agentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const source = { companyId, agentId, sourcePath: "fixtures/AGENTS.md" };
    const duplicateRoot = await makeFixture([source, { ...source, companyId: companyId.toUpperCase(), agentId: agentId.toUpperCase() }]);
    await expect(execFileAsync(process.execPath, [path.join(duplicateRoot, "scripts/update-routers-manifest.mjs")], {
      cwd: duplicateRoot, env: { ...process.env, ROUTERS_MANIFEST_MAIN_TIP: "f".repeat(40) },
    })).rejects.toMatchObject({ stderr: expect.stringContaining("duplicate router identity") });
    const escapeRoot = await makeFixture([{ ...source, sourcePath: "../outside.md" }]);
    await expect(execFileAsync(process.execPath, [path.join(escapeRoot, "scripts/update-routers-manifest.mjs")], {
      cwd: escapeRoot, env: { ...process.env, ROUTERS_MANIFEST_MAIN_TIP: "f".repeat(40) },
    })).rejects.toMatchObject({ stderr: expect.stringContaining("sourcePath escapes repository") });
    await fs.rm(duplicateRoot, { recursive: true, force: true });
    await fs.rm(escapeRoot, { recursive: true, force: true });
  });

  it.each(["file", "parent directory"] as const)("generator refuses a source outside its repository through a %s link", async (kind) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "routers-generator-links-"));
    try {
      const repo = path.join(workspace, "repo");
      const outside = path.join(workspace, "repo-outside");
      const script = path.join(repo, "scripts/update-routers-manifest.mjs");
      const manifest = path.join(repo, "routers-manifest.json");
      const sourcePath = "fixtures/AGENTS.md";
      const sourceFile = path.join(repo, sourcePath);
      await fs.mkdir(path.dirname(script), { recursive: true });
      await fs.mkdir(path.dirname(sourceFile), { recursive: true });
      await fs.mkdir(outside);
      const outsideFile = path.join(outside, "AGENTS.md");
      await fs.writeFile(outsideFile, "Unapproved fixture bytes\n");
      await fs.copyFile(new URL("../../../scripts/update-routers-manifest.mjs", import.meta.url), script);
      await fs.writeFile(path.join(repo, "routers-manifest.sources.json"), JSON.stringify({
        version: 1, routers: [{ companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, sourcePath }],
      }));
      const generate = (...args: string[]) => execFileAsync(process.execPath, [script, ...args], {
        cwd: repo, env: { ...process.env, ROUTERS_MANIFEST_MAIN_TIP: "f".repeat(40) },
      });

      await fs.writeFile(sourceFile, APPROVED);
      await generate();
      const before = await fs.readFile(manifest, "utf8");
      expect(JSON.parse(before).routers).toMatchObject([{ sourcePath, sha256: sha256(APPROVED) }]);

      const link = kind === "file" ? sourceFile : path.dirname(sourceFile);
      await fs.rm(link, { recursive: kind === "parent directory" });
      await fs.symlink(kind === "file" ? outsideFile : outside, link, kind === "file" ? "file" : "dir");
      for (const args of [[], ["--check"]]) {
        await expect(generate(...args)).rejects.toMatchObject({
          code: 1, stderr: expect.stringContaining(`sourcePath escapes repository: ${sourcePath}`),
        });
        expect(await fs.readFile(manifest, "utf8")).toBe(before);
      }

      await fs.unlink(link);
      if (kind === "parent directory") {
        const inside = path.join(repo, "approved");
        await fs.mkdir(inside);
        await fs.writeFile(path.join(inside, "AGENTS.md"), APPROVED);
        await fs.symlink(inside, link, "dir");
        expect((await generate("--check")).stdout).toContain("is up to date");
      } else {
        await fs.symlink(script, link, "file");
        await expect(generate("--check")).rejects.toMatchObject({
          code: 1, stderr: expect.stringContaining(`sourcePath is not a regular file: ${sourcePath}`),
        });
      }
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it.each([
    ["sources", "version", 2],
    ["sources", "version", "1"],
    ["sources", "routers", {}],
    ["source row", "companyId", 123],
    ["source row", "agentId", null],
    ["source row", "label", 123],
    ["source row", "sourcePath", []],
    ["manifest", "version", 2],
    ["manifest", "version", "1"],
    ["manifest", "mainTip", 42],
    ["manifest", "updatedAt", null],
    ["manifest", "updatedBy", {}],
    ["manifest", "routers", {}],
    ["manifest row", "companyId", []],
    ["manifest row", "agentId", 123],
    ["manifest row", "label", 123],
    ["manifest row", "sourcePath", null],
    ["manifest row", "sourcePath", "fixtures/other/AGENTS.md"],
    ["manifest row", "entryFile", []],
    ["manifest row", "entryFile", "OTHER.md"],
    ["manifest row", "sha256", 123],
    ["manifest row", "sha256", "not a digest"],
  ] as const)("refuses invalid %s %s (%j) with other fields valid", async (record, key, value) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-field-"));
    try {
      const sourcesPath = path.join(dir, "sources.json");
      const manifestPath = path.join(dir, "manifest.json");
      const manifest = fixtureManifest();
      const source = { companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, sourcePath: "fixtures/AGENTS.md", label: "Fixture Router" };
      const sources = { version: 1, routers: [source] };
      Object.assign({ sources, "source row": source, manifest, "manifest row": manifest.routers[0]! }[record], { [key]: value });
      await fs.writeFile(sourcesPath, JSON.stringify(sources));
      await fs.writeFile(manifestPath, JSON.stringify(manifest));
      expect(() => assertRoutersManifestEntryAllowed(
        { companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, entryFile: "AGENTS.md", content: Buffer.from(APPROVED) },
        { sourcesPath, manifestPath },
      )).toThrow(expect.objectContaining({ details: { code: ROUTERS_MANIFEST_UNAVAILABLE } }));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("scopes router membership to the listed company", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-company-"));
    const sourcesPath = path.join(dir, "sources.json");
    await fs.writeFile(sourcesPath, JSON.stringify({ version: 1, routers: [{
      companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, sourcePath: "fixtures/AGENTS.md",
    }] }));
    expect(() => assertRoutersManifestEntryAllowed({
      companyId: "33333333-3333-4333-8333-333333333333", agentId: UNIT_AGENT_ID,
      entryFile: "AGENTS.md", content: Buffer.from("anything"),
    }, { sourcesPath, manifestPath: path.join(dir, "missing.json") })).not.toThrow();
  });
});

let fixtureSourcesPath = "";
let fixtureManifestPath = "";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("routers manifest enforcement", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let revisions: ReturnType<typeof agentInstructionRevisionService>;
  let files: ReturnType<typeof agentFileStore>;
  const previousHome = process.env.PAPERCLIP_HOME;
  let home: string;
  let fixtureDir: string;
  let companyId: string, agentId: string, plainAgentId: string, actorId: string, userId: string, runId: string;
  let root: string, plainRoot: string;
  let actor: AuthorizationActor;
  const entryFile = "AGENTS.md";

  beforeAll(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "routers-manifest-home-")));
    process.env.PAPERCLIP_HOME = home;
    fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-manifest-fixture-"));
    fixtureSourcesPath = path.join(fixtureDir, "sources.json");
    fixtureManifestPath = path.join(fixtureDir, "manifest.json");
    await fs.writeFile(fixtureSourcesPath, JSON.stringify({
      version: 1,
      routers: [{ companyId: UNIT_COMPANY_ID, agentId: UNIT_AGENT_ID, sourcePath: "fixtures/AGENTS.md" }],
    }));
    await fs.writeFile(fixtureManifestPath, JSON.stringify(fixtureManifest()));
    guardFixturePaths.sourcesPath = fixtureSourcesPath;
    guardFixturePaths.manifestPath = fixtureManifestPath;
    database = await startEmbeddedPostgresTestDatabase("routers-manifest-db-");
    db = createDb(database.connectionString);
    revisions = agentInstructionRevisionService(db);
    files = agentFileStore(db);
  }, 90_000);

  afterAll(async () => {
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previousHome;
    await database?.cleanup();
    if (home) await fs.rm(home, { recursive: true, force: true });
    if (fixtureDir) await fs.rm(fixtureDir, { recursive: true, force: true });
    guardFixturePaths.sourcesPath = "";
    guardFixturePaths.manifestPath = "";
  });

  async function seedAgent(id: string, name: string) {
    const agentRoot = resolveManagedInstructionsRoot({ id, companyId, name, adapterConfig: {} });
    await db.insert(agents).values({
      id, companyId, name,
      adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: agentRoot, instructionsEntryFile: entryFile },
    });
    await fs.mkdir(agentRoot, { recursive: true });
    await fs.writeFile(path.join(agentRoot, entryFile), APPROVED);
    return agentRoot;
  }

  beforeEach(async () => {
    companyId = randomUUID(); agentId = randomUUID(); plainAgentId = randomUUID();
    actorId = randomUUID(); userId = randomUUID(); runId = randomUUID();
    await fs.writeFile(fixtureSourcesPath, JSON.stringify({ version: 1, routers: [{
      companyId, agentId, label: "Fixture Router", sourcePath: "fixtures/AGENTS.md",
    }] }));
    await fs.writeFile(fixtureManifestPath, JSON.stringify(fixtureManifest(companyId, agentId)));
    await db.insert(companies).values({ id: companyId, name: "Manifest tests", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(authUsers).values({ id: userId, name: "Editor", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    root = await seedAgent(agentId, "Fixture Router");
    plainRoot = await seedAgent(plainAgentId, "Plain Agent");
    const [router, plainAgent] = await db.select().from(agents)
      .where(inArray(agents.id, [agentId, plainAgentId]));
    const seeded = new Map([router, plainAgent].filter(Boolean).map(agent => [agent!.id, agent!]));
    await db.transaction(async tx => {
      await adoptAgentFiles(tx, seeded.get(agentId)!);
      await adoptAgentFiles(tx, seeded.get(plainAgentId)!);
    });
    await db.insert(agents).values({ id: actorId, companyId, name: "Writer" });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "owner" },
      { companyId, principalType: "agent", principalId: actorId, membershipRole: "member" },
    ]);
    await db.insert(principalPermissionGrants).values([
      { companyId, principalType: "user", principalId: userId, permissionKey: "agents:configure", scope: { agentIds: [agentId, plainAgentId] } },
      { companyId, principalType: "agent", principalId: actorId, permissionKey: "agents:configure", scope: { agentIds: [agentId, plainAgentId] } },
    ]);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: actorId, invocationSource: "on_demand", responsibleUserId: userId });
    actor = { type: "agent", companyId, agentId: actorId, runId, source: "agent_jwt" };
  });

  afterEach(() => {
    orderingHooks.beforeTempWrite = null;
    orderingHooks.afterAdoption = null;
    orderingHooks.workspace = null;
    orderingHooks.failPersist = false;
    orderingHooks.failRenamePersist = false;
    orderingHooks.renamedAwayIno = null;
    orderingHooks.failCleanup = false;
    orderingHooks.adoptionMutationRoot = null;
    durableFixture.object = null;
  });

  const target = () => ({ companyId, agentId });
  async function baseRevisionId() {
    const current = await revisions.readCurrent(target(), actor);
    return current?.revision.id ?? null;
  }
  async function currentEntry() {
    const bytes = await readInstructionBytes(root, entryFile);
    return bytes?.toString("utf8") ?? null;
  }

  const agentsGid = assignableAgentsGid();
  it.skipIf(agentsGid === undefined)("shares only the registered router heartbeat doctrine in the deployed tree and fresh live copy", async () => {
    const gid = agentsGid!;
    const doctrine = "backlog-review-on-heartbeat.md";
    const content = "Review open work on each timer wake.\n";
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "timer", responsibleUserId: userId });
    await fs.chmod(home, 0o755);
    await fs.mkdir(path.join(root, "notes"));
    const privatePaths = ["auth.json", `notes/${doctrine}`];
    const writePrivate = async (tree: string, relative: string, bytes: string) => {
      const file = path.join(tree, relative);
      await fs.writeFile(file, bytes, { mode: 0o600 });
      await fs.chmod(file, 0o600);
    };
    await writePrivate(root, doctrine, content);
    await writePrivate(plainRoot, doctrine, content);
    for (const relative of privatePaths) await writePrivate(root, relative, "private fixture");
    await cachedAgentFileManifest(root);

    const copies = agentInstructionWorkingCopyService(db);
    const copy = await withAgentsGid(gid, async () => {
      await files.read(companyId, plainAgentId, doctrine, actor);
      return copies.prepare({ ...target(), runId, cwd: home, warm: true });
    });
    const serverUid = process.geteuid!();
    const sharedPaths = [path.join(root, doctrine), path.join(copy!.localRoot, doctrine)];
    for (const filename of sharedPaths) {
      const stat = await fs.stat(filename);
      expect({ uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o7777 }).toEqual({ uid: serverUid, gid, mode: 0o640 });
    }
    const deniedPaths = [
      path.join(plainRoot, doctrine),
      ...[root, copy!.localRoot].flatMap((tree) => privatePaths.map((relative) => path.join(tree, relative))),
      path.join(path.dirname(root), "file-sync", "canonical-manifest.json"),
      path.join(path.dirname(copy!.localRoot), "owner.json"),
    ];
    for (const filename of deniedPaths) expect((await fs.stat(filename)).mode & 0o7777).toBe(0o600);
    for (const filename of sharedPaths) expect(await fs.readFile(filename, "utf8")).toBe(content);

    const readerFixture = process.env.PAPERCLIP_TEST_AGENT_READER_FIXTURE;
    if (readerFixture) {
      const read = `
        const fs = require("node:fs");
        const results = process.argv.slice(1).map(file => {
          try { return fs.readFileSync(file, "utf8"); }
          catch (error) { if (error.code !== "EACCES") throw error; return error.code; }
        });
        console.log(JSON.stringify({ uid: process.geteuid(), gid: process.getegid(), groups: process.getgroups(), results }));
      `;
      const openAs = async (name: "agent" | "outside") => {
        const { stdout } = await execFileAsync(path.join(readerFixture, name), [process.execPath, "-e", read, ...sharedPaths, ...deniedPaths]);
        return JSON.parse(stdout);
      };
      const denied = deniedPaths.map(() => "EACCES");
      expect(await openAs("agent")).toEqual({ uid: 1001, gid: 1001, groups: expect.arrayContaining([gid]), results: [content, content, ...denied] });
      expect(await openAs("outside")).toEqual({ uid: 1003, gid: 1003, groups: expect.not.arrayContaining([gid]), results: ["EACCES", "EACCES", ...denied] });
    }
  });

  async function renameRouter() {
    await db.update(agents).set({ name: "Renamed Router" }).where(eq(agents.id, agentId));
  }
  async function bindPluginReset(targetAgentId: string, agentKey: string) {
    const pluginId = randomUUID();
    const pluginKey = `test.plugin.${pluginId}`;
    const [targetAgent] = await db.select().from(agents).where(eq(agents.id, targetAgentId));
    if (!targetAgent) throw new Error(`Missing plugin reset target agent ${targetAgentId}`);
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "1.0.0",
      apiVersion: 1,
      categories: ["automation"],
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Test plugin",
        description: "Test plugin",
        author: "Paperclip",
        categories: ["automation"],
        capabilities: ["agents.managed"],
        entrypoints: { worker: "./worker.js" },
        agents: [{ agentKey, displayName: targetAgent.name, instructions: { entryFile, content: APPROVED } }],
      },
      status: "ready",
      installOrder: 1,
    });
    await db.update(agents).set({ metadata: { paperclipManagedResource: {
      pluginId, pluginKey, resourceKind: "agent", resourceKey: agentKey,
    } } }).where(eq(agents.id, targetAgentId));
    await db.insert(pluginManagedResources).values({
      companyId, pluginId, pluginKey, resourceKind: "agent", resourceKey: agentKey,
      resourceId: targetAgentId, defaultsJson: {},
    });
    return { type: "plugin" as const, pluginId, pluginKey, agentKey };
  }

  it("accepts entry content that matches the manifest digest", async () => {
    const receipt = await revisions.commit(
      { ...target(), entryFile, content: APPROVED, baseRevisionId: await baseRevisionId(), source: "api" },
      actor,
    );
    expect(receipt.revision.contentHash).toBe(sha256(APPROVED));
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("renaming a listed router does not bypass instruction commit enforcement", async () => {
    await renameRouter();
    const before = await revisions.readCurrent(target(), actor);
    await expect(revisions.commit(
      { ...target(), entryFile, content: `${APPROVED}x`, baseRevisionId: await baseRevisionId(), source: "api" },
      actor,
    )).rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    const after = await revisions.readCurrent(target(), actor);
    expect(after?.revision.id ?? null).toBe(before?.revision.id ?? null);
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("refuses with the distinct unavailable code when the manifest is missing", async () => {
    const baseRevisionIdBeforeManifestRemoval = await baseRevisionId();
    guardFixturePaths.manifestPath = path.join(fixtureDir, "does-not-exist.json");
    try {
      await expect(revisions.commit(
        { ...target(), entryFile, content: APPROVED, baseRevisionId: baseRevisionIdBeforeManifestRemoval, source: "api" },
        actor,
      )).rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_UNAVAILABLE } });
    } finally {
      guardFixturePaths.manifestPath = fixtureManifestPath;
    }
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("an arbitrary manifest mainTip still enforces the digest on commit", async () => {
    await fs.writeFile(fixtureManifestPath, JSON.stringify(fixtureManifest(companyId, agentId, "b".repeat(40))));
    await expect(revisions.commit(
      { ...target(), entryFile, content: `${APPROVED}x`, baseRevisionId: await baseRevisionId(), source: "api" },
      actor,
    )).rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    const receipt = await revisions.commit(
      { ...target(), entryFile, content: APPROVED, baseRevisionId: await baseRevisionId(), source: "api" },
      actor,
    );
    expect(receipt.revision.contentHash).toBe(sha256(APPROVED));
  });

  it("enforces the digest on the managed-file write path", async () => {
    await renameRouter();
    const currentHash = fileHash((await readInstructionBytes(root, entryFile))!);
    await expect(files.write(
      { companyId, agentId, path: entryFile, bytes: Buffer.from(`${APPROVED}x`), baseHash: currentHash },
      actor,
    )).rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    expect(await currentEntry()).toBe(APPROVED);
    const result = await files.write(
      { companyId, agentId, path: entryFile, bytes: Buffer.from(APPROVED), baseHash: currentHash },
      actor,
    );
    expect(result.changed).toBe(false);
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("a rename of the entry file cannot dodge the digest", async () => {
    await renameRouter();
    const currentHash = fileHash((await readInstructionBytes(root, entryFile))!);
    await expect(files.rename(
      { companyId, agentId, path: entryFile, renameTo: "AGENTS-moved.md", bytes: Buffer.from(`${APPROVED}x`), baseHash: currentHash },
      actor,
    )).rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    expect(await currentEntry()).toBe(APPROVED);
    await files.rename(
      { companyId, agentId, path: entryFile, renameTo: "AGENTS-moved.md", bytes: Buffer.from(APPROVED), baseHash: currentHash },
      actor,
    );
    const [moved] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(moved?.adapterConfig).toMatchObject({ instructionsEntryFile: "AGENTS-moved.md" });
  });

  it("rename rollback restores the original entry without rematerializing it", async () => {
    const currentHash = fileHash((await readInstructionBytes(root, entryFile))!);
    orderingHooks.failRenamePersist = true;
    await expect(files.rename(
      { companyId, agentId, path: entryFile, renameTo: "AGENTS-moved.md", bytes: Buffer.from(APPROVED), baseHash: currentHash },
      actor,
    )).rejects.toThrow("injected durable persistence failure");
    expect((await readInstructionBytes(root, entryFile))?.toString("utf8")).toBe(APPROVED);
    expect(orderingHooks.renamedAwayIno).not.toBeNull();
    expect(orderingHooks.failRenamePersist).toBe(false);
    expect((await fs.stat(path.join(root, entryFile))).ino).toBe(orderingHooks.renamedAwayIno);
    await expect(fs.stat(path.join(root, "AGENTS-moved.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("post-commit rename cleanup failure keeps the successful result", async () => {
    const currentHash = fileHash((await readInstructionBytes(root, entryFile))!);
    orderingHooks.failCleanup = true;
    await expect(files.rename(
      { companyId, agentId, path: entryFile, renameTo: "AGENTS-moved.md", bytes: Buffer.from(APPROVED), baseHash: currentHash },
      actor,
    )).resolves.toBeUndefined();
    const [moved] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(moved?.adapterConfig).toMatchObject({ instructionsEntryFile: "AGENTS-moved.md" });
    expect((await readInstructionBytes(root, "AGENTS-moved.md"))?.toString("utf8")).toBe(APPROVED);
    await expect(fs.stat(path.join(root, entryFile))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("unversioned entry write and delete APIs refuse configured-entry mutation", async () => {
    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    const instructions = agentInstructionsService(db);
    await expect(instructions.writeFile(router!, entryFile, APPROVED))
      .rejects.toMatchObject({ status: 422, details: { code: "INSTRUCTION_REVISION_REQUIRED" } });
    await expect(instructions.deleteFile(router!, entryFile))
      .rejects.toMatchObject({ status: 422 });
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("a non-router agent is unaffected", async () => {
    await db.update(agents).set({ name: "Fixture Router" }).where(eq(agents.id, plainAgentId));
    const plainCurrent = await revisions.readCurrent({ companyId, agentId: plainAgentId }, actor);
    const receipt = await revisions.commit(
      { companyId, agentId: plainAgentId, entryFile, content: "# Free-form entry\n", baseRevisionId: plainCurrent?.revision.id ?? null, source: "api" },
      actor,
    );
    expect(receipt.revision.contentHash).toBe(sha256("# Free-form entry\n"));
    const bytes = await readInstructionBytes(plainRoot, entryFile);
    expect(bytes?.toString("utf8")).toBe("# Free-form entry\n");
  });

  it("a listed router plugin reset is refused and writes nothing", async () => {
    await renameRouter();
    const pluginActor = await bindPluginReset(agentId, "fixture-router");
    const baseline = await revisions.readForPluginReset(target(), pluginActor);
    await expect(revisions.commitPluginReset({
      ...target(), entryFile, content: `${APPROVED}x`, baseRevisionId: baseline.snapshot?.revision.id ?? null,
      configuredEntryFile: baseline.configuredEntryFile,
    }, pluginActor)).rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    expect(await currentEntry()).toBe(APPROVED);
    expect(await revisions.readCurrent(target(), actor)).toMatchObject({ revision: { contentHash: sha256(APPROVED) } });
  });

  it("an unlisted plugin-managed agent reset still succeeds", async () => {
    const pluginActor = await bindPluginReset(plainAgentId, "plain-agent");
    const plainTarget = { companyId, agentId: plainAgentId };
    const baseline = await revisions.readForPluginReset(plainTarget, pluginActor);
    const receipt = await revisions.commitPluginReset({
      ...plainTarget, entryFile, content: "# Plugin stock entry\n", baseRevisionId: baseline.snapshot?.revision.id ?? null,
      configuredEntryFile: baseline.configuredEntryFile,
    }, pluginActor);
    expect(receipt.revision.contentHash).toBe(sha256("# Plugin stock entry\n"));
    expect((await readInstructionBytes(plainRoot, entryFile))?.toString("utf8")).toBe("# Plugin stock entry\n");
  });

  it("a listed router workspace apply is refused and writes nothing", async () => {
    await renameRouter();
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-apply-"));
    await fs.cp(root, sourceDir, { recursive: true });
    const baseline = await snapshotAgentFiles(root);
    await fs.writeFile(path.join(sourceDir, entryFile), `${APPROVED}x`);
    await expect(files.apply({ companyId, agentId, sourceDir, baseline }, actor))
      .rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("workspace rejects a changed captured entry before deleting supporting files", async () => {
    const sourceDir = await fs.mkdtemp(path.join(fixtureDir, "apply-swap-"));
    const supportingFile = "notes.md";
    const notes = "Keep these notes on refusal\n";
    const captured = "# Captured workspace entry\n";
    await fs.writeFile(path.join(root, supportingFile), notes);
    const baseline = await snapshotAgentFiles(root);
    await fs.writeFile(path.join(sourceDir, entryFile), captured);
    const snapshot = await snapshotAgentFiles(sourceDir);
    expect(baseline.entries.get(supportingFile)).toMatchObject({
      kind: "file",
      hash: sha256(notes),
    });
    expect(snapshot.entries.has(supportingFile)).toBe(false);
    expect(snapshot.entries.get(entryFile)).toMatchObject({
      kind: "file",
      hash: sha256(captured),
    });
    await fs.writeFile(path.join(sourceDir, entryFile), APPROVED);

    const apply = () => files.apply({ companyId, agentId, sourceDir, baseline, snapshot }, actor);
    await expect(apply()).rejects.toMatchObject({ code: "DIRECTORY_MERGE_SOURCE_CHANGED", path: entryFile });
    expect(await currentEntry()).toBe(APPROVED);
    expect((await readInstructionBytes(root, supportingFile))?.toString("utf8")).toBe(notes);

    await fs.writeFile(path.join(sourceDir, entryFile), captured);
    changeApprovalAfterAdoption(captured);
    await apply();
    expect(await currentEntry()).toBe(captured);
    expect(await readInstructionBytes(root, supportingFile)).toBeNull();
  });

  it("an unlisted agent workspace apply still succeeds", async () => {
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-plain-apply-"));
    await fs.cp(plainRoot, sourceDir, { recursive: true });
    const baseline = await snapshotAgentFiles(plainRoot);
    await fs.writeFile(path.join(sourceDir, entryFile), "# Workspace entry\n");
    await files.apply({ companyId, agentId: plainAgentId, sourceDir, baseline }, actor);
    expect((await readInstructionBytes(plainRoot, entryFile))?.toString("utf8")).toBe("# Workspace entry\n");
  });

  it("renaming a listed router does not bypass managed bundle materialization", async () => {
    await renameRouter();
    const [renamed] = await db.select().from(agents).where(eq(agents.id, agentId));
    await expect(agentInstructionsService(db).materializeManagedBundle(renamed!, {
      [entryFile]: `${APPROVED}x`,
    }, { entryFile, replaceExisting: true })).rejects.toMatchObject({
      status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH },
    });
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("legacy entry adoption validates before materializing supporting files", async () => {
    const content = `${APPROVED}legacy`;
    const revisionId = randomUUID();
    const supportingRevisionId = randomUUID();
    const supportingFile = "A-support.md";
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(path.join(path.dirname(root), "file-sync"), { recursive: true, force: true });
    await db.insert(agentInstructionRevisions).values([{
      id: supportingRevisionId, companyId, agentId, entryFile: supportingFile,
      contentBase64: Buffer.from("supporting").toString("base64"), contentHash: sha256("supporting"),
      byteLength: Buffer.byteLength("supporting"), source: "board",
    }, {
      id: revisionId, companyId, agentId, entryFile,
      contentBase64: Buffer.from(content).toString("base64"), contentHash: sha256(content),
      byteLength: Buffer.byteLength(content), source: "board",
    }]);
    await db.insert(agentInstructionHeads).values([
      { companyId, agentId, entryFile: supportingFile, revisionId: supportingRevisionId },
      { companyId, agentId, entryFile, revisionId },
    ]);

    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    await expect(db.transaction(tx => adoptAgentFiles(tx, router!)))
      .rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    expect(await readInstructionBytes(root, entryFile)).toBeNull();
    expect(await readInstructionBytes(root, supportingFile)).toBeNull();
  });

  it("legacy adoption validates a missing entry before files or marker", async () => {
    const supportingRevisionId = randomUUID();
    const supportingFile = "A-support.md";
    const markerFile = path.join(path.dirname(root), "file-sync", "adopted.json");
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(path.dirname(markerFile), { recursive: true, force: true });
    await db.insert(agentInstructionRevisions).values({
      id: supportingRevisionId, companyId, agentId, entryFile: supportingFile,
      contentBase64: Buffer.from("supporting").toString("base64"), contentHash: sha256("supporting"),
      byteLength: Buffer.byteLength("supporting"), source: "board",
    });
    await db.insert(agentInstructionHeads).values({
      companyId, agentId, entryFile: supportingFile, revisionId: supportingRevisionId,
    });

    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    await expect(db.transaction(tx => adoptAgentFiles(tx, router!)))
      .rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    expect(await readInstructionBytes(root, supportingFile)).toBeNull();
    await expect(fs.stat(markerFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("legacy adoption accepts an approved local entry with supporting heads", async () => {
    const supportingRevisionId = randomUUID();
    const supportingFile = "A-support.md";
    const markerFile = path.join(path.dirname(root), "file-sync", "adopted.json");
    await fs.rm(path.dirname(markerFile), { recursive: true, force: true });
    await fs.writeFile(path.join(root, entryFile), APPROVED);
    await db.insert(agentInstructionRevisions).values({
      id: supportingRevisionId, companyId, agentId, entryFile: supportingFile,
      contentBase64: Buffer.from("supporting").toString("base64"), contentHash: sha256("supporting"),
      byteLength: Buffer.byteLength("supporting"), source: "board",
    });
    await db.insert(agentInstructionHeads).values({
      companyId, agentId, entryFile: supportingFile, revisionId: supportingRevisionId,
    });

    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    await expect(db.transaction(tx => adoptAgentFiles(tx, router!))).resolves.toBe(root);
    expect((await readInstructionBytes(root, entryFile))?.toString("utf8")).toBe(APPROVED);
    expect((await readInstructionBytes(root, supportingFile))?.toString("utf8")).toBe("supporting");
    expect((await fs.stat(markerFile)).isFile()).toBe(true);
  });

  it("existing-marker local adoption validates the configured entry before publication", async () => {
    const markerRoot = path.join(path.dirname(root), "file-sync");
    await fs.mkdir(markerRoot, { recursive: true });
    await fs.writeFile(path.join(markerRoot, "adopted.json"), JSON.stringify({ schema: AGENT_FILES_CONTRACT }));
    await fs.writeFile(path.join(root, entryFile), "# Unapproved entry\n");
    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    const prior = process.env.PAPERCLIP_DURABLE_AGENT_FILES;
    process.env.PAPERCLIP_DURABLE_AGENT_FILES = "true";
    try {
      await expect(db.transaction(tx => adoptAgentFiles(tx, router!)))
        .rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    } finally {
      if (prior === undefined) delete process.env.PAPERCLIP_DURABLE_AGENT_FILES;
      else process.env.PAPERCLIP_DURABLE_AGENT_FILES = prior;
    }
    expect(await currentEntry()).toBe("# Unapproved entry\n");
  });

  it("first-time local adoption validates the configured entry before publication", async () => {
    await fs.rm(path.join(path.dirname(root), "file-sync"), { recursive: true, force: true });
    await fs.writeFile(path.join(root, entryFile), "# Unapproved entry\n");
    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    const prior = process.env.PAPERCLIP_DURABLE_AGENT_FILES;
    process.env.PAPERCLIP_DURABLE_AGENT_FILES = "true";
    try {
      await expect(db.transaction(tx => adoptAgentFiles(tx, router!)))
        .rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    } finally {
      if (prior === undefined) delete process.env.PAPERCLIP_DURABLE_AGENT_FILES;
      else process.env.PAPERCLIP_DURABLE_AGENT_FILES = prior;
    }
    expect(await currentEntry()).toBe("# Unapproved entry\n");
  });

  it.each([
    ["existing-marker durable", true, true],
    ["first-time durable", false, true],
    ["existing-marker non-durable", true, false],
    ["first-time non-durable", false, false],
  ])("%s local adoption publishes the validated snapshot when the entry changes concurrently", async (_name, existingMarker, durable) => {
    const markerRoot = path.join(path.dirname(root), "file-sync");
    await fs.rm(markerRoot, { recursive: true, force: true });
    if (existingMarker) {
      await fs.mkdir(markerRoot, { recursive: true });
      await fs.writeFile(path.join(markerRoot, "adopted.json"), JSON.stringify({ schema: AGENT_FILES_CONTRACT }));
    }
    await fs.writeFile(path.join(root, entryFile), APPROVED);
    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    const prior = process.env.PAPERCLIP_DURABLE_AGENT_FILES;
    if (durable) process.env.PAPERCLIP_DURABLE_AGENT_FILES = "true";
    else delete process.env.PAPERCLIP_DURABLE_AGENT_FILES;
    orderingHooks.adoptionMutationRoot = root;
    try {
      await expect(db.transaction(tx => adoptAgentFiles(tx, router!))).resolves.toBe(root);
    } finally {
      if (prior === undefined) delete process.env.PAPERCLIP_DURABLE_AGENT_FILES;
      else process.env.PAPERCLIP_DURABLE_AGENT_FILES = prior;
    }
    expect((await readInstructionBytes(root, entryFile))?.toString("utf8")).toBe(APPROVED);
    expect((await fs.stat(root)).mode & 0o7777).toBe(0o700);
  });

  it("bundle conversion validates exported entry bytes and leaves unlisted agents unaffected", async () => {
    await db.update(agents).set({ adapterConfig: { promptTemplate: `${APPROVED}legacy` } }).where(eq(agents.id, agentId));
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(path.join(path.dirname(root), "file-sync"), { recursive: true, force: true });
    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    await expect(agentInstructionsService(db).updateBundle(router!, { mode: "managed" }))
      .rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    expect(await readInstructionBytes(root, entryFile)).toBeNull();

    await db.update(agents).set({ adapterConfig: { promptTemplate: "# Plain legacy\n" } }).where(eq(agents.id, plainAgentId));
    await fs.rm(plainRoot, { recursive: true, force: true });
    await fs.rm(path.join(path.dirname(plainRoot), "file-sync"), { recursive: true, force: true });
    const [plain] = await db.select().from(agents).where(eq(agents.id, plainAgentId));
    const converted = await agentInstructionsService(db).updateBundle(plain!, { mode: "managed" });
    expect(converted.bundle.entryFile).toBe(entryFile);
    expect((await readInstructionBytes(plainRoot, entryFile))?.toString("utf8")).toBe("# Plain legacy");
  });

  it("built-in stock reconciliation refuses listed router bytes without partial writes", async () => {
    const oldFiles = { [entryFile]: APPROVED };
    await db.update(agents).set({
      metadata: withBuiltInAgentMarker(null, { key: "reflection-coach", featureKeys: ["reflection-coach"] }),
    }).where(eq(agents.id, agentId));
    await db.insert(builtInManagedResources).values({
      companyId,
      bundleKey: "reflection-coach",
      resourceKind: "instructions",
      resourceKey: entryFile,
      resourceId: agentId,
      stockVersion: "previous",
      stockHash: stockHash(oldFiles),
      defaultsJson: { entryFile, files: [entryFile] },
    });

    const builtIns = builtInAgentService(db);
    await expect(builtIns.ensure(companyId, "reflection-coach"))
      .rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    expect(await currentEntry()).toBe(oldFiles[entryFile]);
    const [refusedBinding] = await db.select().from(builtInManagedResources)
      .where(eq(builtInManagedResources.resourceId, agentId));
    expect(refusedBinding?.defaultsJson.pendingInstructionsUpdate).toBeUndefined();

    await fs.writeFile(fixtureSourcesPath, JSON.stringify({ version: 1, routers: [] }));
    const reconciled = await builtIns.ensure(companyId, "reflection-coach");
    expect(reconciled.agentId).toBe(agentId);
    expect(await currentEntry()).toContain("You are Reflection Coach");
  });

  function writeApproval(content: string) {
    const manifest = fixtureManifest(companyId, agentId);
    manifest.routers[0]!.sha256 = sha256(content);
    return fs.writeFile(fixtureManifestPath, JSON.stringify(manifest));
  }

  function changeApprovalAfterAdoption(content: string) {
    orderingHooks.afterAdoption = () => writeApproval(content);
  }

  it.each(["staged", "downloaded"] as const)("validates the %s durable entry before installing its projection", async (branch) => {
    const content = "# Entry stored in the durable head\n";
    const bytes = Buffer.from(content);
    const key = `${companyId}/agent-files/${agentId}/entry`;
    const generation = randomUUID();
    const staleGeneration = randomUUID();
    const marker = path.join(path.dirname(root), "file-sync", "durable-generation");
    const entry = { path: entryFile, kind: "file" as const, mode: 0o600, size: bytes.length, sha256: sha256(content), objectKey: key };
    const doctrine = { ...entry, path: "backlog-review-on-heartbeat.md" };
    const entries = [entry, doctrine];
    const [head] = await db.insert(agentFileRoots).values({ companyId, agentId, generation, entries }).returning();
    expect(head).toMatchObject({ generation, entries });
    durableFixture.object = { companyId, key, bytes };
    await fs.writeFile(marker, staleGeneration);
    expect(await currentEntry()).toBe(APPROVED);

    const restore = () => branch === "staged"
      ? files.read(companyId, agentId, entryFile, actor)
      : db.transaction(async tx => {
        const [router] = await tx.select().from(agents).where(eq(agents.id, agentId)).for("update");
        return readInstructionBytes(await adoptAgentFiles(tx, router!), entryFile);
      });

    await expect(restore()).rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    expect(await currentEntry()).toBe(APPROVED);
    expect(await fs.readFile(marker, "utf8")).toBe(staleGeneration);

    await writeApproval(content);
    await expect(withAgentsGid(null, restore)).resolves.toEqual(bytes);
    expect(await currentEntry()).toBe(content);
    expect(await fs.readFile(marker, "utf8")).toBe(generation);

    if (agentsGid !== undefined) {
      const filename = path.join(root, doctrine.path);
      expect((await fs.stat(filename)).gid).not.toBe(agentsGid);
      await fs.rm(root, { recursive: true });
      await expect(withAgentsGid(agentsGid, restore)).resolves.toEqual(bytes);
      const stat = await fs.stat(filename);
      expect({ uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o7777 })
        .toEqual({ uid: process.geteuid!(), gid: agentsGid, mode: 0o640 });
    }
  });

  it("write path writes only the checked copy when the caller buffer mutates after validation", async () => {
    const replacement = "# Newly approved entry\n";
    const buffer = Buffer.from(replacement);
    changeApprovalAfterAdoption(replacement);
    orderingHooks.beforeTempWrite = { root, run: () => { buffer[0] = 0x21; } };
    const result = await files.write(
      { companyId, agentId, path: entryFile, bytes: buffer, baseHash: sha256(APPROVED) },
      actor,
    );
    expect(result).toMatchObject({ changed: true, contentHash: sha256(replacement) });
    expect(buffer[0]).toBe(0x21);
    expect(await currentEntry()).toBe(replacement);
  });

  it("bulk materialization writes only the first-read checked entry", async () => {
    await renameRouter();
    const [renamed] = await db.select().from(agents).where(eq(agents.id, agentId));
    let reads = 0;
    const record: Record<string, string> = { "notes.md": "# Notes\n" };
    Object.defineProperty(record, entryFile, {
      enumerable: true,
      configurable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? APPROVED : "# Replacement after validation\n";
      },
    });
    orderingHooks.beforeTempWrite = { root, run: () => {
      Object.defineProperty(record, entryFile, { value: "# New value at write time\n" });
    } };
    await agentInstructionsService(db).materializeManagedBundle(renamed!, record, { entryFile, replaceExisting: true });
    expect(orderingHooks.beforeTempWrite).toBeNull();
    expect(reads).toBe(1);
    expect(await currentEntry()).toBe(APPROVED);
    expect(await fs.readFile(path.join(root, "notes.md"), "utf8")).toBe("# Notes\n");
  });

  it("bulk materialization with no entry refuses a listed router instead of writing an unchecked empty entry", async () => {
    await renameRouter();
    const [renamed] = await db.select().from(agents).where(eq(agents.id, agentId));
    await expect(agentInstructionsService(db).materializeManagedBundle(renamed!, {
      "notes.md": "# Notes\n",
    }, { entryFile, replaceExisting: true })).rejects.toMatchObject({
      status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH },
    });
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("bulk materialization writes an empty entry only when the empty digest is approved", async () => {
    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    changeApprovalAfterAdoption("");
    await fs.writeFile(path.join(root, entryFile), "");
    const promote = orderingHooks.afterAdoption!;
    orderingHooks.afterAdoption = null;
    await promote();
    orderingHooks.beforeTempWrite = { root, run: () => {} };
    await agentInstructionsService(db).materializeManagedBundle(router!, {}, { entryFile });
    expect(orderingHooks.beforeTempWrite).toBeNull();
    expect(await currentEntry()).toBe("");
  });

  it("workspace apply merges only the captured snapshot without a caller-supplied snapshot", async () => {
    const sourceDir = await fs.mkdtemp(path.join(fixtureDir, "apply-"));
    const baseline = await snapshotAgentFiles(root);
    const entry = path.join(sourceDir, entryFile);
    const approved = "# Newly approved workspace entry\n";
    await fs.writeFile(entry, approved);
    changeApprovalAfterAdoption(approved);
    const workspace = { entry, replacement: "# Changed during copy\n", scans: 0, copies: 0 };
    orderingHooks.workspace = workspace;
    await expect(files.apply({ companyId, agentId, sourceDir, baseline }, actor))
      .rejects.toMatchObject({ code: "DIRECTORY_MERGE_SOURCE_CHANGED", path: entryFile });
    expect(workspace.copies).toBeGreaterThan(0);
    expect(workspace.scans).toBe(1);
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("requires an entry-write policy for each export and service method", () => {
    expect(Object.keys(fileStoreExports).sort()).toEqual([
      "AGENT_FILES_CONTRACT", "AgentFileLimitError", "MAX_AGENT_DIRECTORY_BYTES", "MAX_AGENT_DIRECTORY_ENTRIES",
      "MAX_AGENT_FILE_BYTES", "adoptAgentFiles", "agentFilePath",
      "agentFileStore", "agentFileToken", "agentFileTokenFromHash", "agentStorageWarning",
      "fileHash", "inspectAgentDirectory",       "inspectAgentFile",
      "isAgentFilesMigrationRequired",
      "isAgentFileSaveRecorded",
      "readAgentFile", "snapshotAgentFiles",
    ].sort());
    expect(Object.keys(instructionsExports).sort()).toEqual([
      "ENTRY_KEY", "FILE_KEY", "MANAGED_INSTRUCTIONS_STORAGE_MESSAGE", "MODE_KEY", "ROOT_KEY",
      "agentInstructionsBundleMode", "agentInstructionsService", "asString", "assertEphemeralAgentInstructions",
      "deriveBundleState", "instructionLocationPaths", "permittedInstructionsRoot", "resolveManagedInstructionsRoot",
      "syncInstructionsBundleConfigFromFilePath",
    ].sort());
    const storeClassification: Record<string, string> = {
      locked: "boundary-adopts-and-authorizes",
      authorizeSave: "authorization-only",
      saveUnchanged: "delegates-to-locked",
      download: "reads-after-adoption",
      read: "reads-after-adoption",
      rename: "guarded",
      write: "guarded",
      apply: "guarded",
    };
    expect(Object.keys(files).sort()).toEqual(Object.keys(storeClassification).sort());
    const instructionsClassification: Record<string, string> = {
      getManagedEntryFingerprint: "read-only",
      getFileDates: "read-only",
      getBundleLocation: "reads-after-adoption",
      getBundle: "reads-after-adoption",
      readFile: "reads-after-adoption",
      updateBundle: "guarded",
      writeFile: "entry-refused-supporting-only",
      deleteFile: "entry-refused-supporting-only",
      exportFiles: "reads-after-adoption",
      ensureManagedBundle: "guarded-boundary",
      materializeManagedBundle: "guarded",
    };
    expect(Object.keys(agentInstructionsService(db)).sort())
      .toEqual(Object.keys(instructionsClassification).sort());
  });

  it("rename path writes only the checked copy when the caller buffer mutates after validation", async () => {
    const currentHash = fileHash((await readInstructionBytes(root, entryFile))!);
    const buffer = Buffer.from(APPROVED, "utf8");
    orderingHooks.beforeTempWrite = { root, run: () => { buffer[0] = 0x21; } };
    await files.rename(
      { companyId, agentId, path: entryFile, renameTo: "AGENTS-moved.md", bytes: buffer, baseHash: currentHash },
      actor,
    );
    expect(buffer[0]).toBe(0x21);
    expect((await readInstructionBytes(root, "AGENTS-moved.md"))?.toString("utf8")).toBe(APPROVED);
  });

  it.each(["commit", "plugin reset"] as const)("%s writes the approved revision at the atomic sink", async kind => {
    const approved = "# Newly approved revision\n";
    const content = Buffer.from(approved);
    const pluginActor = kind === "plugin reset" ? await bindPluginReset(agentId, "fixture-router") : null;
    const baseline = await baseRevisionId();
    changeApprovalAfterAdoption(approved);
    orderingHooks.beforeTempWrite = { root, run: () => { content[0] = 0x21; } };
    const input = { ...target(), entryFile, content, baseRevisionId: baseline };
    const receipt = pluginActor
      ? await revisions.commitPluginReset({ ...input, configuredEntryFile: entryFile }, pluginActor)
      : await revisions.commit({ ...input, source: "api" }, actor);
    expect(content[0]).toBe(0x21);
    expect(receipt).toMatchObject({ changed: true, revision: { contentHash: sha256(approved) } });
    expect(await currentEntry()).toBe(approved);
  });

  it("revision restore writes the approved historical bytes at the atomic sink", async () => {
    const revisionId = randomUUID();
    const approved = "# Newly approved historical entry\n";
    await db.insert(agentInstructionRevisions).values({
      id: revisionId, companyId, agentId, entryFile,
      contentBase64: Buffer.from(approved).toString("base64"), contentHash: sha256(approved),
      byteLength: Buffer.byteLength(approved), source: "board",
    });
    const baseRevisionId = (await revisions.readCurrent(target(), actor))!.revision.id;
    await expect(revisions.restore({ ...target(), entryFile, baseRevisionId, revisionId }, actor))
      .rejects.toMatchObject({ details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    expect(await currentEntry()).toBe(APPROVED);
    changeApprovalAfterAdoption(approved);
    orderingHooks.beforeTempWrite = { root, run: () => {} };
    const receipt = await revisions.restore({ ...target(), entryFile, baseRevisionId, revisionId }, actor);
    expect(orderingHooks.beforeTempWrite).toBeNull();
    expect(receipt).toMatchObject({ changed: true, revision: { contentHash: sha256(approved) } });
    expect(await currentEntry()).toBe(approved);
  });

  it("bundle conversion writes the captured entry even if the external source changes at the sink", async () => {
    const external = await fs.mkdtemp(path.join(fixtureDir, "conversion-"));
    const sourceEntry = path.join(external, entryFile);
    await fs.writeFile(sourceEntry, APPROVED);
    await fs.rm(root, { recursive: true, force: true });
    await db.update(agents).set({ adapterConfig: {
      instructionsBundleMode: "external", instructionsRootPath: external, instructionsEntryFile: entryFile,
    } }).where(eq(agents.id, agentId));
    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    const replacement = "# Different external text\n";
    orderingHooks.beforeTempWrite = { root, run: () => fs.writeFile(sourceEntry, replacement) };
    await agentInstructionsService(db).updateBundle(router!, { mode: "managed" });
    expect(await fs.readFile(sourceEntry, "utf8")).toBe(replacement);
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("selecting an existing supporting file as the entry validates its content", async () => {
    const currentHash = fileHash((await readInstructionBytes(root, entryFile))!);
    await files.write(
      { companyId, agentId, path: "new-entry.md", bytes: Buffer.from("# Unapproved entry\n"), baseHash: null },
      actor,
    );
    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    await expect(agentInstructionsService(db).updateBundle(router!, { entryFile: "new-entry.md" }))
      .rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    await files.write(
      { companyId, agentId, path: "approved-entry.md", bytes: Buffer.from(APPROVED), baseHash: null },
      actor,
    );
    const selected = await agentInstructionsService(db).updateBundle(router!, { entryFile: "approved-entry.md" });
    expect(selected.bundle.entryFile).toBe("approved-entry.md");
    expect(currentHash).not.toBeNull();
  });

  it("refuses a bundle root switch to an unapproved same-named entry", async () => {
    const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "routers-external-unapproved-"));
    await fs.writeFile(path.join(externalRoot, entryFile), `${APPROVED}x`);
    const [routerBefore] = await db.select().from(agents).where(eq(agents.id, agentId));
    await expect(agentInstructionsService(db).updateBundle(routerBefore!, {
      mode: "external", rootPath: externalRoot, requireExistingEntry: true,
    })).rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    const [routerAfter] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(routerAfter?.adapterConfig).toEqual(routerBefore?.adapterConfig);
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("accepts a bundle root switch to an approved same-named entry", async () => {
    const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "routers-external-approved-"));
    await fs.writeFile(path.join(externalRoot, entryFile), APPROVED);
    const [router] = await db.select().from(agents).where(eq(agents.id, agentId));
    const switched = await agentInstructionsService(db).updateBundle(router!, {
      mode: "external", rootPath: externalRoot, requireExistingEntry: true,
    });
    expect(switched.adapterConfig).toMatchObject({
      instructionsBundleMode: "external",
      instructionsRootPath: externalRoot,
      instructionsEntryFile: entryFile,
    });
    expect(switched.bundle.entryFile).toBe(entryFile);
  });

  it("legacy adoption uses a bounded lookup and materializes the selected owner's entry", async () => {
    const revisionId = randomUUID();
    await fs.rm(plainRoot, { recursive: true, force: true });
    await fs.rm(path.join(path.dirname(plainRoot), "file-sync"), { recursive: true, force: true });
    await db.insert(agentInstructionRevisions).values({
      id: revisionId, companyId, agentId: plainAgentId, entryFile,
      contentBase64: Buffer.from("# Legacy entry\n").toString("base64"), contentHash: sha256("# Legacy entry\n"),
      byteLength: Buffer.byteLength("# Legacy entry\n"), source: "board",
    });
    await db.insert(agentInstructionHeads).values({ companyId, agentId: plainAgentId, entryFile, revisionId });
    const [plain] = await db.select().from(agents).where(eq(agents.id, plainAgentId));
    const before = databaseStatementCount();
    await db.transaction(tx => adoptAgentFiles(tx, plain!));
    // The ordered legacy-heads select is one statement; adoption adds no
    // per-file queries. Pinned so a new query in this path is a review event.
    expect(databaseStatementCount() - before).toBe(3);
    expect((await readInstructionBytes(plainRoot, entryFile))?.toString("utf8")).toBe("# Legacy entry\n");

    await db.execute(sql`INSERT INTO ${agentInstructionRevisions}
      (id, company_id, agent_id, entry_file, content_base64, content_hash, byte_length, source)
      SELECT gen_random_uuid(), ${companyId}, ${agentId}, 'filler-' || i, '', ${sha256("")}, 0, 'board'
      FROM generate_series(1, 512) AS i`);
    await db.execute(sql`INSERT INTO ${agentInstructionHeads} (company_id, agent_id, entry_file, revision_id)
      SELECT company_id, agent_id, entry_file, id FROM ${agentInstructionRevisions}
      WHERE company_id = ${companyId} AND agent_id = ${agentId}`);
    await db.execute(sql`ANALYZE ${agentInstructionHeads}`);
    const plan = await db.execute(sql`EXPLAIN (FORMAT JSON)
      SELECT ${agentInstructionHeads.entryFile}, ${agentInstructionRevisions.contentBase64}
      FROM ${agentInstructionHeads}
      JOIN ${agentInstructionRevisions} ON ${agentInstructionHeads.revisionId} = ${agentInstructionRevisions.id}
      WHERE ${agentInstructionHeads.companyId} = ${companyId} AND ${agentInstructionHeads.agentId} = ${plainAgentId}
      ORDER BY ${agentInstructionHeads.entryFile}`);
    expect(JSON.stringify(plan)).toContain("agent_instruction_heads_identity_uq");
  });

  it("the guard adds no database statements", async () => {
    const before = databaseStatementCount();
    assertRoutersManifestEntryAllowed({ companyId, agentId, entryFile, content: Buffer.from(APPROVED) });
    expect(databaseStatementCount() - before).toBe(0);
  });

  it("shipped sources and manifest do not drift", async () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
    const sources = parseRoutersManifestSources(JSON.parse(await fs.readFile(path.join(repoRoot, "routers-manifest.sources.json"), "utf8")));
    const manifest = parseRoutersManifest(JSON.parse(await fs.readFile(path.join(repoRoot, "routers-manifest.json"), "utf8")));
    expect(sources).not.toBeNull();
    expect(manifest).not.toBeNull();
    const fromSources = sources!.routers.map((router) => `${router.companyId}:${router.agentId}:${router.sourcePath}`).sort();
    const fromManifest = manifest!.routers.map((router) => `${router.companyId}:${router.agentId}:${router.sourcePath}`).sort();
    expect(fromManifest).toEqual(fromSources);
    for (const router of manifest!.routers) {
      expect(router.entryFile).toBe(path.posix.basename(router.sourcePath));
    }
  });
});
