#!/usr/bin/env node
/**
 * check-server-test-typecheck.mjs
 *
 * Baseline-aware type-check gate for the server test suite.
 *
 * `server/tsconfig.json` excludes `src/__tests__`, and the root `pnpm
 * typecheck` chain stops at the runner cargo build before it reaches the
 * server workspace, so the server test files were never type-checked by CI.
 * This check type-checks the test program directly (TypeScript only, no
 * cargo) and compares the diagnostics against a recorded baseline.
 *
 * The suite carries pre-existing upstream type errors (recorded in
 * `server/src/__tests__/typecheck-baseline.txt`, see SUP-16604). The gate
 * fails only on diagnostics that are NOT in that baseline, so it protects the
 * fork-owned tests from new type errors without freezing every merge on the
 * upstream debt. Diagnostics are compared as `file(line,column): TScode`
 * with the message text stripped, so a reworded message does not trip the gate.
 *
 * The test program is too large to check at once: a single tsc run peaks at
 * about 15 GB (native TypeScript 7 binary; Node heap flags do not apply, see
 * scripts/run-tsc.mjs). The check therefore splits the program's test roots
 * into sequential shards, one tsc process at a time so memory is freed
 * between shards. Every shard runs with `--singleThreaded`, the same flag
 * `PAPERCLIP_TYPECHECK_LOW_MEMORY=1` selects: multi-threaded checking
 * duplicates type data per checker and is the dominant peak driver here.
 * Measured in docker (--cpus=4): unsplit 17.6 GB, unsplit single-threaded
 * 11.4 GB, plain half-shards ~14 GB each, single-threaded half-shards
 * ~9 GB each, so the split alone does not fit and the flag alone is close
 * but over; the combination keeps every part under 10 GB.
 *
 * Re-record the baseline after intentionally changing the error set:
 *   node scripts/check-server-test-typecheck.mjs --update
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const TSCONFIG_RELATIVE_PATH = "server/src/__tests__/tsconfig.json";
export const BASELINE_RELATIVE_PATH = "server/src/__tests__/typecheck-baseline.txt";
export const TSC_RELATIVE_PATH = "node_modules/typescript/bin/tsc";
export const TESTS_RELATIVE_DIR = "server/src/__tests__";
export const TYPES_GLOB_RELATIVE_PATH = "server/src/types/*.d.ts";

/** Sequential shards: one tsc process at a time, memory freed between them. */
export const SHARD_COUNT = 2;

/**
 * Extra tsc flags for every shard run. `--singleThreaded` is the same low
 * memory mode scripts/run-tsc.mjs selects via PAPERCLIP_TYPECHECK_LOW_MEMORY;
 * it changes checking parallelism, not the reported diagnostics.
 */
export const SHARD_TSC_FLAGS = ["--singleThreaded"];

const ERROR_LINE_PATTERN = /^(.+?)\((\d+),(\d+)\): error (TS\d+):/;
const MAX_LISTED = 40;

/**
 * Reduce raw tsc output to the sorted set of `file(line,column): TScode`
 * entries. The diagnostic message is dropped and continuation lines (which
 * are indented and carry no location) are ignored.
 */
export function extractTypeErrors(tscOutput) {
  const entries = new Set();
  for (const rawLine of tscOutput.split(/\r?\n/)) {
    const match = ERROR_LINE_PATTERN.exec(rawLine);
    if (!match) continue;
    const [, file, line, column, code] = match;
    entries.add(`${file}(${line},${column}): ${code}`);
  }
  return [...entries].sort();
}

/** Parse a baseline file: blank lines and `#` comments are ignored. */
export function parseBaseline(text) {
  const entries = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    entries.add(line);
  }
  return entries;
}

export function compareAgainstBaseline(actual, baseline) {
  const actualSet = new Set(actual);
  const baselineSet = baseline instanceof Set ? new Set(baseline) : new Set(baseline);
  return {
    newErrors: actual.filter((entry) => !baselineSet.has(entry)),
    staleEntries: [...baselineSet].filter((entry) => !actualSet.has(entry)),
  };
}

export function renderBaseline(entries) {
  const header = [
    "# Recorded type errors for server/src/__tests__/tsconfig.json (baseline).",
    "#",
    "# Each line is `<file>(<line>,<column>): <TS code>` with the diagnostic",
    "# message stripped, so the baseline reacts to an error appearing, moving or",
    "# disappearing, not to a reworded message.",
    "#",
    "# These are pre-existing upstream test-type errors, not fork regressions;",
    "# see SUP-16604. Any error that is NOT listed here fails",
    "# `pnpm run check:server-test-typecheck`.",
    "#",
    "# Regenerate from the repository root:",
    "#   node scripts/check-server-test-typecheck.mjs --update",
  ].join("\n");
  return `${header}\n${entries.join("\n")}\n`;
}

/**
 * List every file in the test program exactly as the base tsconfig includes
 * it, via `tsc --listFilesOnly`. Returns absolute paths in tsc's order.
 */
export function listProgramFiles({ repoRoot, spawn = spawnSync } = {}) {
  const result = spawn(
    process.execPath,
    [path.join(repoRoot, TSC_RELATIVE_PATH), "-p", TSCONFIG_RELATIVE_PATH, "--listFilesOnly"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) {
    throw new Error(`could not list program files: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`could not list program files (exit ${result.status}):\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  }
  return `${result.stdout ?? ""}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/**
 * Keep the program files that are test roots: everything tsc includes from
 * under the __tests__ directory, as POSIX paths relative to the repo root,
 * sorted for a deterministic split. Library, dependency, and server-source
 * files stay out: each shard pulls them back in through imports.
 */
export function selectTestRoots(absoluteFiles, { repoRoot } = {}) {
  const testsDir = path.join(repoRoot ?? process.cwd(), TESTS_RELATIVE_DIR) + path.sep;
  const roots = [];
  for (const file of absoluteFiles) {
    if (file.startsWith(testsDir)) {
      roots.push(path.relative(repoRoot ?? process.cwd(), file).split(path.sep).join("/"));
    }
  }
  return [...new Set(roots)].sort();
}

/**
 * Split test roots into sequential shards (first half, second half, ...).
 * Every root lands in exactly one shard.
 */
export function splitIntoShards(roots, shardCount = SHARD_COUNT) {
  const shards = Array.from({ length: shardCount }, () => []);
  const perShard = Math.ceil(roots.length / shardCount);
  roots.forEach((root, index) => {
    shards[Math.min(Math.floor(index / perShard), shardCount - 1)].push(root);
  });
  return shards;
}

/**
 * Coverage guard: every test root must be checked by at least one shard.
 * A new test file that lands in no shard fails the gate instead of going
 * silently unchecked.
 */
export function findUncoveredRoots(roots, shards) {
  const covered = new Set(shards.flat());
  return roots.filter((root) => !covered.has(root));
}

function writeShardTsconfig({ repoRoot, dir, index, roots }) {
  const configPath = path.join(dir, `tsconfig.shard-${index}.json`);
  const include = [
    ...roots.map((root) => path.join(repoRoot, root)),
    path.join(repoRoot, TYPES_GLOB_RELATIVE_PATH),
  ];
  // The shard config lives in the OS temp dir, so tsc would resolve the
  // default typeRoots by walking up from there and find nothing. Pin them to
  // server/node_modules/@types: the same directory the base tsconfig resolves
  // by walking up from server/src/__tests__ (pnpm keeps @types per workspace,
  // so the repo root has none).
  const compilerOptions = { typeRoots: [path.join(repoRoot, "server", "node_modules", "@types")] };
  writeFileSync(
    configPath,
    `${JSON.stringify({ extends: path.join(repoRoot, TSCONFIG_RELATIVE_PATH), compilerOptions, include }, null, 2)}\n`,
    "utf8",
  );
  return configPath;
}

export function runTscShard({ repoRoot, configPath, spawn = spawnSync } = {}) {
  return spawn(
    process.execPath,
    [path.join(repoRoot, TSC_RELATIVE_PATH), "--noEmit", ...SHARD_TSC_FLAGS, "-p", configPath],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
}

export function runCheck({
  repoRoot = process.cwd(),
  update = false,
  log = console.log,
  error = console.error,
  spawn = spawnSync,
} = {}) {
  const baselinePath = path.join(repoRoot, BASELINE_RELATIVE_PATH);

  let programFiles;
  try {
    programFiles = listProgramFiles({ repoRoot, spawn });
  } catch (err) {
    error(`ERROR: ${err.message}`);
    return 1;
  }
  const roots = selectTestRoots(programFiles, { repoRoot });
  if (roots.length === 0) {
    error("ERROR: the test program lists no test roots (configuration problem).");
    return 1;
  }
  const shards = splitIntoShards(roots);
  const uncovered = findUncoveredRoots(roots, shards);
  if (uncovered.length > 0) {
    error(`ERROR: ${uncovered.length} test file(s) are in no typecheck shard and would go unchecked:`);
    for (const root of uncovered.slice(0, MAX_LISTED)) error(`  ${root}`);
    if (uncovered.length > MAX_LISTED) error(`  ... and ${uncovered.length - MAX_LISTED} more.`);
    return 1;
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "server-test-typecheck-"));
  try {
    const actual = new Set();
    for (let index = 0; index < shards.length; index += 1) {
      log(`  checking shard ${index + 1}/${shards.length} (${shards[index].length} files)...`);
      const configPath = writeShardTsconfig({ repoRoot, dir: tmpDir, index, roots: shards[index] });
      const tscResult = runTscShard({ repoRoot, configPath, spawn });
      if (tscResult.error) {
        error(`ERROR: could not run tsc for shard ${index + 1}: ${tscResult.error.message}`);
        return 1;
      }
      const output = `${tscResult.stdout ?? ""}${tscResult.stderr ?? ""}`;
      if (tscResult.signal || tscResult.status === null) {
        error(`ERROR: tsc for shard ${index + 1} was terminated by ${tscResult.signal ?? "an unknown signal"}:\n`);
        error(output.trim() || "(no output)");
        return 1;
      }
      const shardErrors = extractTypeErrors(output);
      if (tscResult.status !== 0 && shardErrors.length === 0) {
        error(`ERROR: tsc failed for shard ${index + 1} without reporting a located type error (configuration problem or crash):\n`);
        error(output.trim() || "(no output)");
        return 1;
      }
      for (const entry of shardErrors) actual.add(entry);
    }

    const sorted = [...actual].sort();
    if (update) {
      mkdirSync(path.dirname(baselinePath), { recursive: true });
      writeFileSync(baselinePath, renderBaseline(sorted), "utf8");
      log(`  ✓  Recorded ${sorted.length} server-test type error(s) to ${BASELINE_RELATIVE_PATH}.`);
      return 0;
    }

    let baseline;
    try {
      baseline = parseBaseline(readFileSync(baselinePath, "utf8"));
    } catch {
      error(`ERROR: baseline file not found: ${BASELINE_RELATIVE_PATH}`);
      error("Record it from the repository root with: node scripts/check-server-test-typecheck.mjs --update");
      return 1;
    }

    const { newErrors, staleEntries } = compareAgainstBaseline(sorted, baseline);

    if (newErrors.length > 0) {
      error(`ERROR: ${newErrors.length} new server-test type error(s) not in ${BASELINE_RELATIVE_PATH}:`);
      for (const entry of newErrors.slice(0, MAX_LISTED)) error(`  ${entry}`);
      if (newErrors.length > MAX_LISTED) error(`  ... and ${newErrors.length - MAX_LISTED} more.`);
      error("");
      error("Fix the new errors. If they are genuinely pre-existing upstream debt,");
      error("re-record the baseline with: node scripts/check-server-test-typecheck.mjs --update");
      return 1;
    }

    log(
      `  ✓  No new server-test type errors (${sorted.length} known baseline error(s) recorded).`,
    );
    if (staleEntries.length > 0) {
      log(
        `  … ${staleEntries.length} baseline entr${staleEntries.length === 1 ? "y" : "ies"} no longer reported; refresh with --update when convenient.`,
      );
    }
    return 0;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function isMainModule() {
  return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  process.exit(runCheck({ repoRoot: process.cwd(), update: process.argv.includes("--update") }));
}
