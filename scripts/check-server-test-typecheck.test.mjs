import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BASELINE_RELATIVE_PATH,
  SHARD_COUNT,
  compareAgainstBaseline,
  extractTypeErrors,
  findUncoveredRoots,
  parseBaseline,
  renderBaseline,
  runCheck,
  selectTestRoots,
  splitIntoShards,
} from "./check-server-test-typecheck.mjs";

const TSC_OUTPUT = [
  "server/src/__tests__/alpha.test.ts(10,5): error TS2345: Argument of type 'string' is not assignable.",
  "  Type 'string' is not assignable to type 'number'.",
  "server/src/__tests__/alpha.test.ts(10,5): error TS2345: Argument of type 'string' is not assignable.",
  "server/src/__tests__/beta.test.ts(2,11): error TS2741: Property 'envVars' is missing.",
  "",
  "Found 2 errors in 2 files.",
].join("\n");

const SHARD_B_OUTPUT = [
  "server/src/__tests__/gamma.test.ts(4,2): error TS2322: Type 'number' is not assignable to type 'string'.",
  "",
  "Found 1 error in 1 file.",
].join("\n");

function withTempRepo(fn) {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), "server-test-typecheck-"));
  try {
    return fn(repoRoot);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

function writeBaseline(repoRoot, entries) {
  const file = path.join(repoRoot, BASELINE_RELATIVE_PATH);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, renderBaseline(entries), "utf8");
  return file;
}

function testFile(repoRoot, name) {
  return path.join(repoRoot, "server/src/__tests__", name);
}

/**
 * Route spawn calls the way runCheck makes them: `--listFilesOnly` lists the
 * program, every other call is a shard tsc run served from `outputs` in order.
 */
function fakeShardSpawn(repoRoot, names, outputs) {
  let shardCalls = 0;
  return (execPath, args) => {
    assert.ok(execPath === process.execPath);
    if (args.includes("--listFilesOnly")) {
      return { status: 0, stdout: `${names.map((name) => testFile(repoRoot, name)).join("\n")}\n`, stderr: "" };
    }
    const out = outputs[Math.min(shardCalls, outputs.length - 1)] ?? { status: 1, stdout: "", stderr: "" };
    shardCalls += 1;
    return out;
  };
}

test("extractTypeErrors keeps location and code, drops messages and duplicates", () => {
  assert.deepEqual(extractTypeErrors(TSC_OUTPUT), [
    "server/src/__tests__/alpha.test.ts(10,5): TS2345",
    "server/src/__tests__/beta.test.ts(2,11): TS2741",
  ]);
});

test("extractTypeErrors captures config-level diagnostics on non-.ts files", () => {
  const output = "server/src/__tests__/tsconfig.json(5,5): error TS5096: Option needs noEmit.";
  assert.deepEqual(extractTypeErrors(output), [
    "server/src/__tests__/tsconfig.json(5,5): TS5096",
  ]);
});

test("parseBaseline ignores comments and blank lines", () => {
  const parsed = parseBaseline("# comment\n\nserver/src/__tests__/a.test.ts(1,1): TS1\n  \n");
  assert.deepEqual([...parsed], ["server/src/__tests__/a.test.ts(1,1): TS1"]);
});

test("compareAgainstBaseline classifies new and stale entries", () => {
  const baseline = new Set(["a(1,1): TS1", "b(2,2): TS2"]);
  const { newErrors, staleEntries } = compareAgainstBaseline(["a(1,1): TS1", "c(3,3): TS3"], baseline);
  assert.deepEqual(newErrors, ["c(3,3): TS3"]);
  assert.deepEqual(staleEntries, ["b(2,2): TS2"]);
});

test("renderBaseline writes a comment header and every entry", () => {
  const rendered = renderBaseline(["a(1,1): TS1"]);
  assert.match(rendered, /^# Recorded type errors/);
  assert.ok(rendered.endsWith("a(1,1): TS1\n"));
});

test("selectTestRoots keeps only __tests__ files, sorted and deduplicated", () => {
  withTempRepo((repoRoot) => {
    const files = [
      testFile(repoRoot, "b.test.ts"),
      path.join(repoRoot, "server/src/other.ts"),
      path.join(repoRoot, "node_modules/pkg/index.d.ts"),
      testFile(repoRoot, "a.test.ts"),
      testFile(repoRoot, "a.test.ts"),
    ];
    assert.deepEqual(selectTestRoots(files, { repoRoot }), [
      "server/src/__tests__/a.test.ts",
      "server/src/__tests__/b.test.ts",
    ]);
  });
});

test("splitIntoShards covers every root exactly once in order", () => {
  const roots = ["a", "b", "c", "d", "e"];
  const shards = splitIntoShards(roots, 2);
  assert.deepEqual(shards, [["a", "b", "c"], ["d", "e"]]);
  assert.deepEqual(findUncoveredRoots(roots, shards), []);
  assert.equal(SHARD_COUNT, 2);
});

test("findUncoveredRoots names test files that land in no shard", () => {
  assert.deepEqual(findUncoveredRoots(["a", "b", "c"], [["a"], ["b"]]), ["c"]);
});

test("runCheck unions shard diagnostics and passes when all are baselined", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, [...extractTypeErrors(TSC_OUTPUT), ...extractTypeErrors(SHARD_B_OUTPUT)]);
    const logs = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeShardSpawn(
        repoRoot,
        ["alpha.test.ts", "beta.test.ts", "gamma.test.ts", "delta.test.ts"],
        [{ status: 0, stdout: TSC_OUTPUT, stderr: "" }, { status: 0, stdout: SHARD_B_OUTPUT, stderr: "" }],
      ),
      log: (line) => logs.push(line),
      error: () => {},
    });
    assert.equal(code, 0);
    assert.ok(logs.some((line) => line.includes("No new server-test type errors")));
  });
});

test("runCheck deduplicates diagnostics reported by more than one shard", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, extractTypeErrors(TSC_OUTPUT));
    const logs = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeShardSpawn(
        repoRoot,
        ["alpha.test.ts", "beta.test.ts"],
        [
          { status: 0, stdout: TSC_OUTPUT, stderr: "" },
          { status: 0, stdout: TSC_OUTPUT, stderr: "" },
        ],
      ),
      log: (line) => logs.push(line),
      error: () => {},
    });
    assert.equal(code, 0);
    assert.ok(logs.some((line) => line.includes("No new server-test type errors")));
  });
});

test("runCheck fails and names an unbaselined diagnostic from any shard", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, ["server/src/__tests__/alpha.test.ts(10,5): TS2345"]);
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeShardSpawn(
        repoRoot,
        ["alpha.test.ts", "beta.test.ts", "gamma.test.ts", "delta.test.ts"],
        [{ status: 0, stdout: TSC_OUTPUT, stderr: "" }, { status: 0, stdout: SHARD_B_OUTPUT, stderr: "" }],
      ),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("2 new server-test type error")));
    assert.ok(errors.some((line) => line.includes("beta.test.ts(2,11): TS2741")));
    assert.ok(errors.some((line) => line.includes("gamma.test.ts(4,2): TS2322")));
  });
});

test("runCheck fails when a shard crashes without located errors", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, []);
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeShardSpawn(
        repoRoot,
        ["alpha.test.ts", "beta.test.ts"],
        [
          { status: 0, stdout: "", stderr: "" },
          { status: 1, stdout: "", stderr: "" },
        ],
      ),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("without reporting a located type error")));
  });
});

test("runCheck fails when a shard is killed after reporting a baselined error", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, extractTypeErrors(TSC_OUTPUT));
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeShardSpawn(
        repoRoot,
        ["alpha.test.ts", "beta.test.ts"],
        [
          { status: 0, stdout: "", stderr: "" },
          { status: null, signal: "SIGKILL", stdout: TSC_OUTPUT, stderr: "" },
        ],
      ),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("terminated by SIGKILL")));
  });
});

test("runCheck pins shard typeRoots to the repo so @types resolve", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, []);
    const seen = [];
    const code = runCheck({
      repoRoot,
      spawn: (execPath, args) => {
        if (args.includes("--listFilesOnly")) {
          return { status: 0, stdout: `${testFile(repoRoot, "a.test.ts")}\n`, stderr: "" };
        }
        const configPath = args[args.indexOf("-p") + 1];
        const config = JSON.parse(readFileSync(configPath, "utf8"));
        assert.deepEqual(config.compilerOptions.typeRoots, [path.join(repoRoot, "server", "node_modules", "@types")]);
        seen.push(...config.include);
        return { status: 0, stdout: "", stderr: "" };
      },
      log: () => {},
      error: () => {},
    });
    assert.equal(code, 0);
    assert.ok(seen.some((entry) => entry === testFile(repoRoot, "a.test.ts")));
  });
});

test("runCheck fails when the program lists no test roots", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, []);
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeShardSpawn(repoRoot, [], []),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("no test roots")));
  });
});

test("runCheck fails when the baseline file is missing", () => {
  withTempRepo((repoRoot) => {
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeShardSpawn(repoRoot, ["alpha.test.ts"], [{ status: 0, stdout: "", stderr: "" }]),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("baseline file not found")));
  });
});

test("runCheck --update records the unioned shard diagnostics", () => {
  withTempRepo((repoRoot) => {
    const code = runCheck({
      repoRoot,
      update: true,
      spawn: fakeShardSpawn(
        repoRoot,
        ["alpha.test.ts", "beta.test.ts", "gamma.test.ts", "delta.test.ts"],
        [{ status: 0, stdout: TSC_OUTPUT, stderr: "" }, { status: 0, stdout: SHARD_B_OUTPUT, stderr: "" }],
      ),
      log: () => {},
      error: () => {},
    });
    assert.equal(code, 0);
    const written = readFileSync(path.join(repoRoot, BASELINE_RELATIVE_PATH), "utf8");
    assert.deepEqual(
      parseBaseline(written),
      new Set([...extractTypeErrors(TSC_OUTPUT), ...extractTypeErrors(SHARD_B_OUTPUT)]),
    );
  });
});
