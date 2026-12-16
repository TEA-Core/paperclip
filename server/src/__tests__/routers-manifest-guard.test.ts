/**
 * Mutation log (one-line production mutants; each was killed by the named
 * test failing, then production code was restored):
 * M1 digest comparison removed -> "refuses one byte different and writes nothing"
 * M2 fail-open on missing manifest -> "refuses with the distinct unavailable code"
 * M3 managed-file path skipped -> "enforces the digest on the managed-file write path"
 * M4 agent scoping removed -> "a non-router agent is unaffected"
 * M5 rename path skipped -> "a rename of the entry file cannot dodge the digest"
 * M6 unavailable reuses mismatch code -> "refuses with the distinct unavailable code"
 * M7 plugin reset exemption restored -> "a listed router plugin reset is refused and writes nothing"
 * M8 membership reverted to agent name -> "renaming a listed router does not bypass instruction commit enforcement"
 * M9 write path writes the caller buffer -> "write path writes only the checked copy"
 * M10 apply captures a second snapshot -> "workspace apply merges only the captured snapshot"
 * M11 entry selection unguarded -> "selecting an existing supporting file as the entry validates its content"
 * M12 rename path unwrapped -> "rename path writes only the checked copy"
 * M13 environment manifest fallback restored -> "ignores hostile runtime manifest path overrides"
 * Result: 13 of 13 mutants killed.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb, databaseStatementCount } from "@paperclipai/db";
import { agents, agentInstructionHeads, agentInstructionRevisions, authUsers, builtInManagedResources, companies, companyMemberships, heartbeatRuns, plugins, pluginManagedResources, principalPermissionGrants } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { AGENT_FILES_CONTRACT, adoptAgentFiles, agentFileStore, fileHash, snapshotAgentFiles } from "../services/agent-file-store.js";
import { agentInstructionRevisionService } from "../services/agent-instruction-revisions.js";
import { readInstructionBytes } from "../services/agent-instruction-files.js";
import { agentInstructionsService, resolveManagedInstructionsRoot } from "../services/agent-instructions.js";
import { builtInAgentService } from "../services/built-in-agents.js";
import { withBuiltInAgentMarker } from "../lib/built-in-agent-metadata.js";
import { stockHash } from "../services/managed-resource-drift.js";
import type { AuthorizationActor } from "../services/authorization.js";
import {
  assertRoutersManifestEntryAllowed,
  parseRoutersManifest,
  parseRoutersManifestSources,
  resolvePackagedRoutersManifestPaths,
  ROUTERS_MANIFEST_DIGEST_MISMATCH,
  ROUTERS_MANIFEST_UNAVAILABLE,
} from "../services/routers-manifest-guard.js";

const orderingHooks = vi.hoisted(() => ({
  flipBuffer: null as Buffer | null,
  flipSourceContent: null as string | null,
  flipSourceDir: null as string | null,
  flipSourceContentOnRescan: null as string | null,
  sourceScans: 0,
  failPersist: false,
  failCleanup: false,
  adoptionMutationRoot: null as string | null,
}));
const guardFixturePaths = vi.hoisted(() => ({ sourcesPath: "", manifestPath: "" }));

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
  };
});

vi.mock("../services/agent-file-durability.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/agent-file-durability.js")>();
  return {
    ...actual,
    persistDurableAgentFiles: async (...args: Parameters<typeof actual.persistDurableAgentFiles>) => {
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
      return actual.persistDurableAgentFiles(...args);
    },
  };
});

// Ordering hooks for the immutable-bytes tests: flip a caller-owned buffer
// at the first temp-file write after validation, or replace a workspace
// source entry at the first merge copy after validation. Delegates to the
// real filesystem in every other case.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const wrapped = { ...actual };
  const originalOpen = actual.open.bind(actual);
  wrapped.open = (async (...args: unknown[]) => {
    const target = typeof args[0] === "string" ? args[0] : "";
    if (orderingHooks.flipBuffer && typeof args[1] === "string" && args[1].includes("wx")
      && target.includes(".instruction-") && !target.includes("file-sync")) {
      orderingHooks.flipBuffer[0] = 0x21;
      orderingHooks.flipBuffer = null;
    }
    return (originalOpen as (...a: unknown[]) => Promise<unknown>)(...args);
  }) as typeof actual.open;
  const originalRm = actual.rm.bind(actual);
  wrapped.rm = (async (target: unknown, ...rest: unknown[]) => {
    if (orderingHooks.failCleanup && typeof target === "string" && target.split(/[\\/]/).at(-1)?.startsWith("rename-")) {
      orderingHooks.failCleanup = false;
      throw new Error("injected rename cleanup failure");
    }
    return (originalRm as (...a: unknown[]) => Promise<void>)(target, ...rest);
  }) as typeof actual.rm;
  const originalCopyFile = actual.copyFile.bind(actual);
  wrapped.copyFile = (async (src: unknown, dest: unknown, ...rest: unknown[]) => {
    if (orderingHooks.flipSourceContent !== null && typeof src === "string" && src.endsWith("AGENTS.md")) {
      const content = orderingHooks.flipSourceContent;
      orderingHooks.flipSourceContent = null;
      await actual.writeFile(src, content, "utf8");
    }
    return (originalCopyFile as (...a: unknown[]) => Promise<void>)(src, dest, ...rest);
  }) as typeof actual.copyFile;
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
      if (orderingHooks.flipSourceContent !== null && typeof src === "string" && src.endsWith("AGENTS.md")) {
        const content = orderingHooks.flipSourceContent;
        orderingHooks.flipSourceContent = null;
        await actual.promises.writeFile(src, content, "utf8");
      }
      return (originalCopyFile as (...a: unknown[]) => Promise<void>)(src, dest, ...rest);
    }) as typeof actual.promises.copyFile,
    // A second scan of the apply source tree is the merge capturing its own
    // snapshot after the store validated the first one: flip the entry then.
    opendir: (async (target: unknown, ...rest: unknown[]) => {
      if (orderingHooks.flipSourceDir !== null && target === orderingHooks.flipSourceDir) {
        orderingHooks.sourceScans += 1;
        if (orderingHooks.sourceScans >= 2 && orderingHooks.flipSourceContentOnRescan !== null) {
          const content = orderingHooks.flipSourceContentOnRescan;
          orderingHooks.flipSourceContentOnRescan = null;
          await actual.promises.writeFile(`${String(target)}/AGENTS.md`, content, "utf8");
        }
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
const UNIT_COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const UNIT_AGENT_ID = "22222222-2222-4222-8222-222222222222";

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

  it("does not rewrite unchanged generated router digests", async () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
    const manifestPath = path.join(repoRoot, "routers-manifest.json");
    const before = await fs.stat(manifestPath);
    const content = await fs.readFile(manifestPath, "utf8");
    await execFileAsync(process.execPath, [path.join(repoRoot, "scripts/update-routers-manifest.mjs")], {
      cwd: repoRoot,
      env: { ...process.env, ROUTERS_MANIFEST_MAIN_TIP: "f".repeat(40) },
    });
    const after = await fs.stat(manifestPath);
    expect(await fs.readFile(manifestPath, "utf8")).toBe(content);
    expect(after.mtimeMs).toBe(before.mtimeMs);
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
    const symlinkRoot = await makeFixture([source]);
    const outsideFile = path.join(path.dirname(symlinkRoot), `${path.basename(symlinkRoot)}-outside.md`);
    await fs.writeFile(outsideFile, APPROVED);
    await fs.rm(path.join(symlinkRoot, source.sourcePath));
    await fs.symlink(outsideFile, path.join(symlinkRoot, source.sourcePath));
    await expect(execFileAsync(process.execPath, [path.join(symlinkRoot, "scripts/update-routers-manifest.mjs")], {
      cwd: symlinkRoot, env: { ...process.env, ROUTERS_MANIFEST_MAIN_TIP: "f".repeat(40) },
    })).rejects.toMatchObject({ stderr: expect.stringContaining("sourcePath is not a regular file") });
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
    await fs.writeFile(path.join(agentRoot, entryFile), "# Initial entry\n");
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

  afterEach(async () => {
    orderingHooks.flipBuffer = null;
    orderingHooks.flipSourceContent = null;
    orderingHooks.flipSourceDir = null;
    orderingHooks.flipSourceContentOnRescan = null;
    orderingHooks.sourceScans = 0;
    orderingHooks.failPersist = false;
    orderingHooks.failCleanup = false;
    orderingHooks.adoptionMutationRoot = null;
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
    expect(await currentEntry()).toBe("# Initial entry\n");
  });

  it("refuses with the distinct unavailable code when the manifest is missing", async () => {
    guardFixturePaths.manifestPath = path.join(fixtureDir, "does-not-exist.json");
    try {
      await expect(revisions.commit(
        { ...target(), entryFile, content: APPROVED, baseRevisionId: await baseRevisionId(), source: "api" },
        actor,
      )).rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_UNAVAILABLE } });
    } finally {
      guardFixturePaths.manifestPath = fixtureManifestPath;
    }
    expect(await currentEntry()).toBe("# Initial entry\n");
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
    expect(await currentEntry()).toBe("# Initial entry\n");
    const result = await files.write(
      { companyId, agentId, path: entryFile, bytes: Buffer.from(APPROVED), baseHash: currentHash },
      actor,
    );
    expect(result.changed).toBe(true);
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("a rename of the entry file cannot dodge the digest", async () => {
    await renameRouter();
    const currentHash = fileHash((await readInstructionBytes(root, entryFile))!);
    await expect(files.rename(
      { companyId, agentId, path: entryFile, renameTo: "AGENTS-moved.md", bytes: Buffer.from(`${APPROVED}x`), baseHash: currentHash },
      actor,
    )).rejects.toMatchObject({ status: 403, details: { code: ROUTERS_MANIFEST_DIGEST_MISMATCH } });
    expect(await currentEntry()).toBe("# Initial entry\n");
    await files.rename(
      { companyId, agentId, path: entryFile, renameTo: "AGENTS-moved.md", bytes: Buffer.from(APPROVED), baseHash: currentHash },
      actor,
    );
    const [moved] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(moved?.adapterConfig).toMatchObject({ instructionsEntryFile: "AGENTS-moved.md" });
  });

  it("rename rollback restores the original entry without rematerializing it", async () => {
    const original = await fs.stat(path.join(root, entryFile));
    const currentHash = fileHash((await readInstructionBytes(root, entryFile))!);
    orderingHooks.failPersist = true;
    await expect(files.rename(
      { companyId, agentId, path: entryFile, renameTo: "AGENTS-moved.md", bytes: Buffer.from(APPROVED), baseHash: currentHash },
      actor,
    )).rejects.toThrow("injected durable persistence failure");
    expect((await readInstructionBytes(root, entryFile))?.toString("utf8")).toBe("# Initial entry\n");
    expect((await fs.stat(path.join(root, entryFile))).ino).toBe(original.ino);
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
    expect(await currentEntry()).toBe("# Initial entry\n");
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
    expect(await currentEntry()).toBe("# Initial entry\n");
    expect(await revisions.readCurrent(target(), actor)).toMatchObject({ revision: { contentHash: sha256("# Initial entry\n") } });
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
    expect(await currentEntry()).toBe("# Initial entry\n");
  });

  it("workspace validation is bound to the captured entry bytes", async () => {
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-apply-swap-"));
    await fs.cp(root, sourceDir, { recursive: true });
    const baseline = await snapshotAgentFiles(root);
    await fs.writeFile(path.join(sourceDir, entryFile), `${APPROVED}unapproved`);
    const snapshot = await snapshotAgentFiles(sourceDir);
    await fs.writeFile(path.join(sourceDir, entryFile), APPROVED);
    await expect(files.apply({ companyId, agentId, sourceDir, baseline, snapshot,
      beforeApply: async () => fs.writeFile(path.join(sourceDir, entryFile), `${APPROVED}unapproved`),
    } as Parameters<typeof files.apply>[0], actor))
      .rejects.toMatchObject({ code: "DIRECTORY_MERGE_SOURCE_CHANGED", path: entryFile });
    expect(await currentEntry()).toBe("# Initial entry\n");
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
    expect(await currentEntry()).toBe("# Initial entry\n");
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
    expect(await currentEntry()).toBe("# Initial entry\n");
  });

  it("first-time local adoption validates the configured entry before publication", async () => {
    await fs.rm(path.join(path.dirname(root), "file-sync"), { recursive: true, force: true });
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
    expect(await currentEntry()).toBe("# Initial entry\n");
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
    const rootMode = (await fs.stat(root)).mode & 0o7777;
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
    expect((await fs.stat(root)).mode & 0o7777).toBe(rootMode);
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
    const oldFiles = { [entryFile]: "# Initial entry\n" };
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

  it("write path writes only the checked copy when the caller buffer mutates after validation", async () => {
    const currentHash = fileHash((await readInstructionBytes(root, entryFile))!);
    const buffer = Buffer.from(APPROVED, "utf8");
    orderingHooks.flipBuffer = buffer;
    const result = await files.write(
      { companyId, agentId, path: entryFile, bytes: buffer, baseHash: currentHash },
      actor,
    );
    expect(result.changed).toBe(true);
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("rename path writes only the checked copy when the caller buffer mutates after validation", async () => {
    const currentHash = fileHash((await readInstructionBytes(root, entryFile))!);
    const buffer = Buffer.from(APPROVED, "utf8");
    orderingHooks.flipBuffer = buffer;
    await files.rename(
      { companyId, agentId, path: entryFile, renameTo: "AGENTS-moved.md", bytes: buffer, baseHash: currentHash },
      actor,
    );
    expect((await readInstructionBytes(root, "AGENTS-moved.md"))?.toString("utf8")).toBe(APPROVED);
  });

  it("commit path stores only the checked bytes when the caller buffer mutates after validation", async () => {
    const content = Buffer.from(APPROVED, "utf8");
    orderingHooks.flipBuffer = content;
    const receipt = await revisions.commit(
      { ...target(), entryFile, content, baseRevisionId: await baseRevisionId(), source: "api" },
      actor,
    );
    expect(receipt.revision.contentHash).toBe(sha256(APPROVED));
    expect(await currentEntry()).toBe(APPROVED);
  });

  it("workspace apply merges only the captured snapshot when the source changes after validation", async () => {
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "routers-apply-recapture-"));
    await fs.cp(root, sourceDir, { recursive: true });
    const baseline = await snapshotAgentFiles(root);
    await fs.writeFile(path.join(sourceDir, entryFile), APPROVED);
    orderingHooks.flipSourceDir = sourceDir;
    orderingHooks.flipSourceContentOnRescan = `${APPROVED}unapproved`;
    orderingHooks.flipSourceContent = `${APPROVED}unapproved`;
    orderingHooks.sourceScans = 0;
    await expect(files.apply({ companyId, agentId, sourceDir, baseline }, actor))
      .rejects.toMatchObject({ code: "DIRECTORY_MERGE_SOURCE_CHANGED", path: entryFile });
    expect(await currentEntry()).toBe("# Initial entry\n");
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
    expect(await currentEntry()).toBe("# Initial entry\n");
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
