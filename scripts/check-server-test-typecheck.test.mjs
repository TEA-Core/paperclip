import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BASELINE_RELATIVE_PATH,
  TSCONFIG_RELATIVE_PATH,
  TSC_FLAGS,
  TSC_RELATIVE_PATH,
  compareAgainstBaseline,
  extractTypeErrors,
  parseBaseline,
  renderBaseline,
  runCheck,
  runTsc,
} from "./check-server-test-typecheck.mjs";

const TSC_OUTPUT = [
  "server/src/__tests__/alpha.test.ts(10,5): error TS2345: Argument of type 'string' is not assignable.",
  "  Type 'string' is not assignable to type 'number'.",
  "server/src/__tests__/alpha.test.ts(10,5): error TS2345: Argument of type 'string' is not assignable.",
  "server/src/__tests__/beta.test.ts(2,11): error TS2741: Property 'envVars' is missing.",
  "",
  "Found 2 errors in 2 files.",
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

function fakeSpawn({ status = 1, stdout = "", stderr = "", signal = undefined } = {}) {
  return () => ({ status, stdout, stderr, signal });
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

test("runTsc checks the real tsconfig with --noEmit --singleThreaded", () => {
  withTempRepo((repoRoot) => {
    let seen = null;
    runTsc({
      repoRoot,
      spawn: (execPath, args, options) => {
        seen = { execPath, args, options };
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(seen.execPath, process.execPath);
    assert.deepEqual(seen.args, [
      path.join(repoRoot, TSC_RELATIVE_PATH),
      "--noEmit",
      ...TSC_FLAGS,
      "-p",
      TSCONFIG_RELATIVE_PATH,
    ]);
    assert.equal(seen.options.cwd, repoRoot);
  });
});

test("runCheck passes on nonzero tsc status when every diagnostic is baselined", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, extractTypeErrors(TSC_OUTPUT));
    const logs = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeSpawn({ status: 1, stdout: TSC_OUTPUT }),
      log: (line) => logs.push(line),
      error: () => {},
    });
    assert.equal(code, 0);
    assert.ok(logs.some((line) => line.includes("No new server-test type errors")));
  });
});

test("runCheck fails and names an unbaselined diagnostic", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, ["server/src/__tests__/alpha.test.ts(10,5): TS2345"]);
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeSpawn({ status: 1, stdout: TSC_OUTPUT }),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("1 new server-test type error")));
    assert.ok(errors.some((line) => line.includes("beta.test.ts(2,11): TS2741")));
  });
});

test("runCheck fails when tsc is killed by a signal, even after baselined output", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, extractTypeErrors(TSC_OUTPUT));
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeSpawn({ status: null, signal: "SIGKILL", stdout: TSC_OUTPUT }),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("terminated by SIGKILL")));
  });
});

test("runCheck keeps partial stdout AND stderr of a signal-killed tsc", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, []);
    const partialOut = "server/src/__tests__/a.test.ts(1,1): error TS2322: bad stdout";
    const partialErr = "server/src/__tests__/b.test.ts(2,2): error TS2322: bad stderr";
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeSpawn({ status: null, signal: "SIGKILL", stdout: `${partialOut}\n`, stderr: `${partialErr}\n` }),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("a.test.ts(1,1)") && line.includes("bad stdout")));
    assert.ok(errors.some((line) => line.includes("b.test.ts(2,2)") && line.includes("bad stderr")));
  });
});

test("runCheck still fails closed when tsc exits 0 but carries a kill signal", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, []);
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeSpawn({ status: 0, signal: "SIGKILL", stdout: "", stderr: "" }),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("terminated by SIGKILL")));
  });
});

test("runCheck fails closed on a null tsc status with no signal", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, []);
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeSpawn({ status: null, stdout: "", stderr: "" }),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("terminated by an unknown signal")));
  });
});

test("runCheck keeps the spawn error cause in the message", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, []);
    const errors = [];
    const spawnError = new Error("spawn node_modules/typescript/bin/tsc ENOBUFS");
    spawnError.code = "ENOBUFS";
    const code = runCheck({
      repoRoot,
      spawn: () => ({ error: spawnError }),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("ENOBUFS")));
  });
});

test("runCheck fails on a tsc configuration failure with no located errors", () => {
  withTempRepo((repoRoot) => {
    writeBaseline(repoRoot, []);
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeSpawn({ status: 2, stderr: "error TS5096: Option 'allowImportingTsExtensions' requires noEmit." }),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("without reporting a located type error")));
  });
});

test("runCheck fails when the baseline file is missing", () => {
  withTempRepo((repoRoot) => {
    const errors = [];
    const code = runCheck({
      repoRoot,
      spawn: fakeSpawn({ status: 1, stdout: TSC_OUTPUT }),
      log: () => {},
      error: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    assert.ok(errors.some((line) => line.includes("baseline file not found")));
  });
});

test("runCheck --update records the current diagnostics", () => {
  withTempRepo((repoRoot) => {
    const code = runCheck({
      repoRoot,
      update: true,
      spawn: fakeSpawn({ status: 1, stdout: TSC_OUTPUT }),
      log: () => {},
      error: () => {},
    });
    assert.equal(code, 0);
    const written = readFileSync(path.join(repoRoot, BASELINE_RELATIVE_PATH), "utf8");
    assert.deepEqual(parseBaseline(written), new Set(extractTypeErrors(TSC_OUTPUT)));
  });
});

/**
 * F1/F2 real-compiler regressions: one compiler program must see both files
 * at once. The fixture inherits nothing from the repository program except
 * the real tsc binary (via a node_modules symlink); the tsconfig is minimal
 * and self-contained so the two files decide the outcome alone.
 */
function withRealCompilerFixture(files, fn) {
  withTempRepo((repoRoot) => {
    const testsDir = path.join(repoRoot, "server", "src", "__tests__");
    mkdirSync(testsDir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(path.join(testsDir, name), `${content}\n`, "utf8");
    }
    writeFileSync(
      path.join(testsDir, "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            noEmit: true,
            strict: true,
            lib: ["ES2023", "DOM"],
            types: [],
            rootDir: ".",
          },
          include: ["."],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    symlinkSync(
      path.join(process.cwd(), "node_modules"),
      path.join(repoRoot, "node_modules"),
    );
    return fn(repoRoot);
  });
}

test("F1: conflicting global declarations across files fail one program", () => {
  withRealCompilerFixture(
    {
      "a.test.ts": "export {}; declare global { interface RAReleaseContract { value: string; } }",
      "b.test.ts": "export {}; declare global { interface RAReleaseContract { value: number; } }",
    },
    (repoRoot) => {
      writeBaseline(repoRoot, []);
      const errors = [];
      const code = runCheck({
        repoRoot,
        log: () => {},
        error: (line) => errors.push(line),
      });
      assert.equal(code, 1);
      assert.ok(errors.some((line) => line.includes("b.test.ts") && line.includes("TS2717")));
    },
  );
});

test("F1b: a strict-null violation fails the gate", () => {
  withRealCompilerFixture(
    {
      "a.test.ts": "export const a: number = null;",
    },
    (repoRoot) => {
      writeBaseline(repoRoot, []);
      const errors = [];
      const code = runCheck({
        repoRoot,
        log: () => {},
        error: (line) => errors.push(line),
      });
      assert.equal(code, 1);
      assert.ok(errors.some((line) => line.includes("a.test.ts(1,14): TS2322")));
    },
  );
});

test("F1c: an implicit-any parameter fails the gate", () => {
  withRealCompilerFixture(
    {
      "a.test.ts": "export function f(x) { return x; }",
    },
    (repoRoot) => {
      writeBaseline(repoRoot, []);
      const errors = [];
      const code = runCheck({
        repoRoot,
        log: () => {},
        error: (line) => errors.push(line),
      });
      assert.equal(code, 1);
      assert.ok(errors.some((line) => line.includes("a.test.ts(1,19): TS7006")));
    },
  );
});

test("F2: a global declared in one file and used in another passes", () => {
  withRealCompilerFixture(
    {
      "a.test.ts": "export {}; declare global { const raShared: number; }",
      "b.test.ts": "export const result: number = raShared;",
    },
    (repoRoot) => {
      writeBaseline(repoRoot, []);
      const errors = [];
      const logs = [];
      const code = runCheck({
        repoRoot,
        log: (line) => logs.push(line),
        error: (line) => errors.push(line),
      });
      assert.equal(code, 0);
      assert.ok(logs.some((line) => line.includes("No new server-test type errors")));
    },
  );
});
