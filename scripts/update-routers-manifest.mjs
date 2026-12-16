#!/usr/bin/env node
// Regenerates routers-manifest.json from routers-manifest.sources.json by
// hashing each listed router's source file at the current checkout (the
// main tip in the workflow). Run by .github/workflows/routers-manifest.yml
// on every push to the fold main branch; also runnable by hand:
//   node scripts/update-routers-manifest.mjs           # rewrite manifest
//   node scripts/update-routers-manifest.mjs --check   # fail if stale
// Generation converges on version and router rows: provenance metadata is
// refreshed only when that stable content changes, and --check uses the same rule.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const sourcesPath = path.join(root, "routers-manifest.sources.json");
const manifestPath = path.join(root, "routers-manifest.json");
const checkOnly = process.argv.includes("--check");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const sources = JSON.parse(fs.readFileSync(sourcesPath, "utf8"));
if (sources.version !== 1 || !Array.isArray(sources.routers)) {
  console.error("routers-manifest.sources.json: expected {version: 1, routers: [...]}");
  process.exit(1);
}

let mainTip = process.env.ROUTERS_MANIFEST_MAIN_TIP ?? "";
if (!mainTip) {
  try {
    mainTip = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    mainTip = "";
  }
}

function escapesRepository(filename) {
  const relative = path.relative(root, filename);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

const identities = new Set();
const routers = sources.routers.map((entry) => {
  if (typeof entry?.agentId !== "string" || !uuid.test(entry.agentId)
    || typeof entry?.companyId !== "string" || !uuid.test(entry.companyId)
    || (entry.label !== undefined && typeof entry.label !== "string")
    || typeof entry?.sourcePath !== "string" || !entry.sourcePath) {
    console.error(`routers-manifest.sources.json: bad router entry: ${JSON.stringify(entry)}`);
    process.exit(1);
  }
  const companyId = entry.companyId.toLowerCase(), agentId = entry.agentId.toLowerCase();
  const identity = `${companyId}:${agentId}`;
  if (identities.has(identity)) {
    console.error(`routers-manifest.sources.json: duplicate router identity: ${identity}`);
    process.exit(1);
  }
  identities.add(identity);
  const normalizedSourcePath = entry.sourcePath.replaceAll("\\", "/");
  const sourceFile = path.resolve(root, normalizedSourcePath);
  if (path.posix.isAbsolute(normalizedSourcePath) || path.win32.isAbsolute(entry.sourcePath) || escapesRepository(sourceFile)) {
    console.error(`routers-manifest.sources.json: sourcePath escapes repository: ${entry.sourcePath}`);
    process.exit(1);
  }
  let realSourceFile, sourceInfo;
  try {
    realSourceFile = fs.realpathSync(sourceFile);
    sourceInfo = fs.lstatSync(sourceFile);
  } catch {
    sourceInfo = null;
  }
  if (realSourceFile && escapesRepository(realSourceFile)) {
    console.error(`routers-manifest.sources.json: sourcePath escapes repository: ${entry.sourcePath}`);
    process.exit(1);
  }
  if (!sourceInfo?.isFile()) {
    console.error(`routers-manifest.sources.json: sourcePath is not a regular file: ${entry.sourcePath}`);
    process.exit(1);
  }
  const bytes = fs.readFileSync(realSourceFile);
  return {
    companyId: entry.companyId,
    agentId: entry.agentId,
    ...(entry.label === undefined ? {} : { label: entry.label }),
    sourcePath: entry.sourcePath,
    entryFile: path.posix.basename(entry.sourcePath.replaceAll("\\", "/")),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
});

const manifest = {
  version: 1,
  mainTip,
  updatedAt: new Date().toISOString(),
  updatedBy: "routers-manifest workflow",
  routers,
};
const rendered = `${JSON.stringify(manifest, null, 2)}\n`;
const stable = (text) => {
  try {
    const parsed = JSON.parse(text);
    return JSON.stringify({ version: parsed.version, routers: parsed.routers });
  } catch {
    return "";
  }
};
const current = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : "";

if (checkOnly) {
  if (stable(current) !== stable(rendered)) {
    console.error("routers-manifest.json is stale; run: node scripts/update-routers-manifest.mjs");
    process.exit(1);
  }
  console.log("routers-manifest.json is up to date.");
} else if (stable(current) !== stable(rendered)) {
  fs.writeFileSync(manifestPath, rendered);
  console.log(`Wrote routers-manifest.json (${routers.length} router(s), mainTip ${mainTip || "unknown"}).`);
} else {
  console.log("routers-manifest.json is unchanged.");
}
