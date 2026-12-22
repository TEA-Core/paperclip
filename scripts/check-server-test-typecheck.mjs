#!/usr/bin/env node
/**
 * check-server-test-typecheck.mjs
 *
 * Baseline-aware type-check gate for the server test suite.
 *
 * `server/tsconfig.json` excludes `src/__tests__`, and the root `pnpm
 * typecheck` chain stops at the runner cargo build before it reaches the
 * server workspace, so the server test files were never type-checked by CI.
 * This check runs `tsc --noEmit -p server/src/__tests__/tsconfig.json`
 * directly (TypeScript only, no cargo) and compares the diagnostics against a
 * recorded baseline.
 *
 * The suite carries pre-existing upstream type errors (recorded in
 * `server/src/__tests__/typecheck-baseline.txt`, see SUP-16604). The gate
 * fails only on diagnostics that are NOT in that baseline, so it protects the
 * fork-owned tests from new type errors without freezing every merge on the
 * upstream debt. Diagnostics are compared as `file(line,column): TScode`
 * with the message text stripped, so a reworded message does not trip the gate.
 *
 * The check runs ONE compiler program on the real tsconfig: separate
 * per-shard programs silently lose cross-file diagnostics (conflicting global
 * declarations pass) and invent false ones (a global declared in one file and
 * used in another fails). The single program runs with `--singleThreaded`,
 * the same low-memory mode `PAPERCLIP_TYPECHECK_LOW_MEMORY=1` selects in
 * scripts/run-tsc.mjs: multi-threaded checking duplicates type data per
 * checker and is the dominant peak driver here. TypeScript 7 is a native
 * binary, so Node heap flags cannot limit it.
 *
 * The check also reports its own resource context, so the CI job is a single
 * script call with no shell conditionals: `free -m` and `nproc` before the
 * run, the tsc run under `/usr/bin/time -v` (with a plain unmeasured fallback
 * that says so when the binary is absent), and `free -m` again afterwards,
 * even when the gate itself fails. A tsc killed by a signal, or a tsc that
 * cannot start at all, fails the gate.
 *
 * Re-record the baseline after intentionally changing the error set:
 *   node scripts/check-server-test-typecheck.mjs --update
 */

import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const TSCONFIG_RELATIVE_PATH = "server/src/__tests__/tsconfig.json";
export const BASELINE_RELATIVE_PATH = "server/src/__tests__/typecheck-baseline.txt";
export const TSC_RELATIVE_PATH = "node_modules/typescript/bin/tsc";
export const TIME_PATH = "/usr/bin/time";

/**
 * Extra tsc flags for the check. `--singleThreaded` is the same low-memory
 * mode scripts/run-tsc.mjs selects via PAPERCLIP_TYPECHECK_LOW_MEMORY; it
 * changes checking parallelism, not the reported diagnostics.
 */
export const TSC_FLAGS = ["--singleThreaded"];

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
  const baselineSet = baseline instanceof Set ? baseline : new Set(baseline);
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

function splitLines(text) {
  return `${text ?? ""}`.split("\n").filter((line) => line.length > 0);
}

function defaultExec(cmd, args) {
  return spawnSync(cmd, args, { encoding: "utf8" });
}

/**
 * Capture one host snapshot: `free -m` and `nproc` output lines. The CI job
 * used to run these as separate steps; they live here so the workflow holds
 * no shell logic of its own.
 */
export function snapshotHost({ exec = defaultExec } = {}) {
  const lines = [];
  for (const [cmd, args] of [["free", ["-m"]], ["nproc", []]]) {
    lines.push(...splitLines(exec(cmd, args).stdout));
  }
  return lines;
}

function defaultTimeExists() {
  return existsSync(TIME_PATH);
}

/**
 * Run tsc under `/usr/bin/time -v` when it exists so the log reports peak
 * memory, otherwise run tsc directly and say so. Returns whether the run was
 * measured plus the raw spawn result.
 */
export function runTsc({ repoRoot, spawn = spawnSync, timeExists = defaultTimeExists } = {}) {
  const tscArgs = [path.join(repoRoot, TSC_RELATIVE_PATH), "--noEmit", ...TSC_FLAGS, "-p", TSCONFIG_RELATIVE_PATH];
  const options = { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
  if (timeExists()) {
    return { measured: true, result: spawn(TIME_PATH, ["-v", process.execPath, ...tscArgs], options) };
  }
  return { measured: false, result: spawn(process.execPath, tscArgs, options) };
}

export function runCheck({
  repoRoot = process.cwd(),
  update = false,
  log = console.log,
  error = console.error,
  spawn = spawnSync,
  exec = defaultExec,
  timeExists = defaultTimeExists,
} = {}) {
  const baselinePath = path.join(repoRoot, BASELINE_RELATIVE_PATH);

  for (const line of snapshotHost({ exec })) log(line);

  const finish = (code) => {
    for (const line of snapshotHost({ exec })) log(line);
    return code;
  };

  const { measured, result: tscResult } = runTsc({ repoRoot, spawn, timeExists });
  if (!measured) {
    log("/usr/bin/time not found; running without resource measurement");
  }
  for (const line of splitLines(tscResult.stderr)) log(line);

  if (tscResult.error) {
    error(`ERROR: could not run tsc: ${tscResult.error.message}`);
    return finish(1);
  }
  const wrappedSignal = measured && tscResult.status >= 128 ? `signal ${tscResult.status - 128}` : undefined;
  if (tscResult.signal || tscResult.status === null || wrappedSignal) {
    error(`ERROR: tsc was terminated by ${tscResult.signal ?? wrappedSignal ?? "an unknown signal"}; failing closed:\n`);
    error(`${tscResult.stdout ?? ""}${tscResult.stderr ?? ""}`.trim() || "(no output)");
    return finish(1);
  }

  const output = `${tscResult.stdout ?? ""}${tscResult.stderr ?? ""}`;
  const actual = extractTypeErrors(output);

  if (update) {
    mkdirSync(path.dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, renderBaseline(actual), "utf8");
    log(`  ✓  Recorded ${actual.length} server-test type error(s) to ${BASELINE_RELATIVE_PATH}.`);
    return finish(0);
  }

  if (tscResult.status !== 0 && actual.length === 0) {
    error("ERROR: tsc failed without reporting a located type error (configuration problem or crash):\n");
    error(output.trim() || "(no output)");
    return finish(1);
  }

  let baseline;
  try {
    baseline = parseBaseline(readFileSync(baselinePath, "utf8"));
  } catch {
    error(`ERROR: baseline file not found: ${BASELINE_RELATIVE_PATH}`);
    error("Record it from the repository root with: node scripts/check-server-test-typecheck.mjs --update");
    return finish(1);
  }

  const { newErrors, staleEntries } = compareAgainstBaseline(actual, baseline);

  if (newErrors.length > 0) {
    error(`ERROR: ${newErrors.length} new server-test type error(s) not in ${BASELINE_RELATIVE_PATH}:`);
    for (const entry of newErrors.slice(0, MAX_LISTED)) error(`  ${entry}`);
    if (newErrors.length > MAX_LISTED) error(`  ... and ${newErrors.length - MAX_LISTED} more.`);
    error("");
    error("Fix the new errors. If they are genuinely pre-existing upstream debt,");
    error("re-record the baseline with: node scripts/check-server-test-typecheck.mjs --update");
    return finish(1);
  }

  log(
    `  ✓  No new server-test type errors (${actual.length} known baseline error(s) recorded).`,
  );
  if (staleEntries.length > 0) {
    log(
      `  … ${staleEntries.length} baseline entr${staleEntries.length === 1 ? "y" : "ies"} no longer reported; refresh with --update when convenient.`,
    );
  }
  return finish(0);
}

function isMainModule() {
  return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  process.exit(runCheck({ repoRoot: process.cwd(), update: process.argv.includes("--update") }));
}
