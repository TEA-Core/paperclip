import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { forbidden } from "../errors.js";

/**
 * Routers manifest check for instruction entry writes.
 *
 * `routers-manifest.sources.json` (repo root) lists router agents by immutable
 * company and agent UUID, with the repo-relative source file that holds their
 * approved main-tip bytes. The routers-manifest workflow hashes those files
 * into `routers-manifest.json`. An entry write for a listed router is refused
 * unless its bytes hash to the manifest digest. Agents not listed are
 * unaffected. With an empty list this check is a deliberate no-op.
 *
 * Fail-closed, with two distinct refusal codes so operators can tell a
 * missing or unreadable manifest from wrong bytes:
 * - `routers_manifest_unavailable`: sources or manifest missing, unreadable,
 *   or malformed, or the router has no manifest entry.
 * - `routers_manifest_digest_mismatch`: entry bytes do not match the digest.
 */

export const ROUTERS_MANIFEST_UNAVAILABLE = "routers_manifest_unavailable";
export const ROUTERS_MANIFEST_DIGEST_MISMATCH = "routers_manifest_digest_mismatch";

export type RoutersManifestSourceEntry = { companyId: string; agentId: string; label?: string; sourcePath: string };
export type RoutersManifestEntry = RoutersManifestSourceEntry & { entryFile: string; sha256: string };
export type RoutersManifest = {
  version: number;
  mainTip: string;
  updatedAt: string;
  updatedBy: string;
  routers: RoutersManifestEntry[];
};
export type RoutersManifestSources = { version: number; routers: RoutersManifestSourceEntry[] };

type GuardOptions = {
  sourcesPath?: string;
  manifestPath?: string;
};

const SHA256_HEX = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRoutersManifestSources(raw: unknown): RoutersManifestSources | null {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.routers)) return null;
  const routers: RoutersManifestSourceEntry[] = [];
  const identities = new Set<string>();
  for (const entry of raw.routers) {
    if (!isRecord(entry) || typeof entry.agentId !== "string" || !UUID.test(entry.agentId)
      || typeof entry.companyId !== "string" || !UUID.test(entry.companyId)
      || (entry.label !== undefined && typeof entry.label !== "string")
      || typeof entry.sourcePath !== "string" || !entry.sourcePath) return null;
    const companyId = entry.companyId.toLowerCase(), agentId = entry.agentId.toLowerCase();
    const identity = `${companyId}:${agentId}`;
    if (identities.has(identity)) return null;
    identities.add(identity);
    routers.push({ companyId, agentId,
      ...(entry.label === undefined ? {} : { label: entry.label }), sourcePath: entry.sourcePath });
  }
  return { version: 1, routers };
}

export function parseRoutersManifest(raw: unknown): RoutersManifest | null {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.routers)
    || typeof raw.mainTip !== "string" || typeof raw.updatedAt !== "string" || typeof raw.updatedBy !== "string") return null;
  const routers: RoutersManifestEntry[] = [];
  const identities = new Set<string>();
  for (const entry of raw.routers) {
    if (!isRecord(entry) || typeof entry.agentId !== "string" || !UUID.test(entry.agentId)
      || typeof entry.companyId !== "string" || !UUID.test(entry.companyId)
      || (entry.label !== undefined && typeof entry.label !== "string")
      || typeof entry.sourcePath !== "string" || !entry.sourcePath
      || typeof entry.entryFile !== "string" || !entry.entryFile
      || typeof entry.sha256 !== "string" || !SHA256_HEX.test(entry.sha256)) return null;
    const companyId = entry.companyId.toLowerCase(), agentId = entry.agentId.toLowerCase();
    const identity = `${companyId}:${agentId}`;
    if (identities.has(identity)) return null;
    identities.add(identity);
    routers.push({ companyId, agentId,
      ...(entry.label === undefined ? {} : { label: entry.label }), sourcePath: entry.sourcePath,
      entryFile: entry.entryFile, sha256: entry.sha256 });
  }
  return { version: 1, mainTip: raw.mainTip, updatedAt: raw.updatedAt, updatedBy: raw.updatedBy, routers };
}

function findRepoFile(fileName: string): string | null {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(dir, fileName);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function resolvePackagedRoutersManifestPaths(
  moduleDirectory = path.dirname(fileURLToPath(import.meta.url)),
): { sourcesPath: string | null; manifestPath: string | null } {
  const assetRoot = path.resolve(moduleDirectory, "..");
  const sourcesPath = path.join(assetRoot, "routers-manifest.sources.json");
  const manifestPath = path.join(assetRoot, "routers-manifest.json");
  return {
    sourcesPath: fs.existsSync(sourcesPath) ? sourcesPath : null,
    manifestPath: fs.existsSync(manifestPath) ? manifestPath : null,
  };
}

function resolveSourcesPath(options: GuardOptions): string | null {
  return options.sourcesPath
    ?? resolvePackagedRoutersManifestPaths().sourcesPath
    ?? findRepoFile("routers-manifest.sources.json");
}

function resolveManifestPath(options: GuardOptions): string | null {
  return options.manifestPath
    ?? resolvePackagedRoutersManifestPaths().manifestPath
    ?? findRepoFile("routers-manifest.json");
}

function readJson(filePath: string | null): unknown {
  if (!filePath) return undefined;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function unavailable(message: string) {
  return forbidden(message, { code: ROUTERS_MANIFEST_UNAVAILABLE });
}

export function isRoutersManifestAgentListed(
  input: { companyId: string; agentId: string },
  options: GuardOptions = {},
): boolean {
  let sources: RoutersManifestSources | null;
  try {
    sources = parseRoutersManifestSources(readJson(resolveSourcesPath(options)));
  } catch {
    sources = null;
  }
  if (!sources) throw unavailable("Instruction write refused: the routers manifest sources are missing or unreadable.");
  const companyId = input.companyId.toLowerCase();
  const agentId = input.agentId.toLowerCase();
  return sources.routers.some((router) => router.companyId === companyId && router.agentId === agentId);
}

/**
 * Throws a 403 `HttpError` when the entry write must be refused. Returns
 * normally for non-router agents and for matching bytes. `entryFile` is the
 * caller's configured entry path; enforcement keys on the router list, so a
 * renamed entry cannot dodge the digest.
 */
export function assertRoutersManifestEntryAllowed(
  input: { companyId: string; agentId: string; entryFile: string; content: Buffer | Uint8Array },
  options: GuardOptions = {},
): void {
  let sources: RoutersManifestSources | null;
  try {
    sources = parseRoutersManifestSources(readJson(resolveSourcesPath(options)));
  } catch {
    sources = null;
  }
  if (!sources) {
    throw unavailable("Instruction write refused: the routers manifest sources are missing or unreadable.");
  }
  const companyId = input.companyId.toLowerCase();
  const agentId = input.agentId.toLowerCase();
  const source = sources.routers.find((router) => router.companyId === companyId && router.agentId === agentId);
  if (!source) return;

  let manifest: RoutersManifest | null;
  try {
    manifest = parseRoutersManifest(readJson(resolveManifestPath(options)));
  } catch {
    manifest = null;
  }
  if (!manifest) {
    throw unavailable("Instruction write refused: the routers manifest is missing or unreadable.");
  }
  const entry = manifest.routers.find((router) => router.companyId === companyId && router.agentId === agentId);
  if (!entry) {
    throw unavailable("Instruction write refused: the routers manifest has no digest for this router.");
  }
  if (entry.sourcePath !== source.sourcePath || entry.entryFile !== path.posix.basename(source.sourcePath)) {
    throw unavailable("Instruction write refused: the routers manifest does not match its sources.");
  }

  const digest = createHash("sha256").update(input.content).digest("hex");
  if (digest !== entry.sha256) {
    throw forbidden("Instruction write refused: entry content does not match the routers manifest digest for the approved main tip.", {
      code: ROUTERS_MANIFEST_DIGEST_MISMATCH,
    });
  }
}

/**
 * Immutable-bytes rule: copy the caller's bytes first, validate the copy,
 * and return it. Write paths must write only this returned copy, never the
 * caller's object, so a caller-owned buffer mutated after validation cannot
 * change what is stored. For non-router agents the copy is returned
 * unvalidated; it is still the owned bytes the write must use.
 */
export function checkedRoutersManifestBytes(
  input: { companyId: string; agentId: string; entryFile: string; content: Buffer | Uint8Array },
  options: GuardOptions = {},
): Buffer {
  const copy = Buffer.from(input.content);
  assertRoutersManifestEntryAllowed({ ...input, content: copy }, options);
  return copy;
}
