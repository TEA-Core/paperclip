import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.env.REPO_ROOT ?? "/work";
const evidence = process.env.EVIDENCE_ROOT ?? "/evidence";
const output = process.env.RESULTS_DIR
  ? path.join(evidence, process.env.RESULTS_DIR)
  : path.join(evidence, "mutation-results");
const rosterPath = path.join(evidence, "mutation-roster.json");
const roster = JSON.parse(readFileSync(rosterPath, "utf8"));
mkdirSync(output, { recursive: true });

const server = (files, testName) => [
  "--filter", "@paperclipai/server", "exec", "vitest", "run", "--maxWorkers", "1",
  ...files,
  ...(testName ? ["-t", testName] : []),
];
const ui = (files, testName) => [
  "--filter", "@paperclipai/ui", "exec", "vitest", "run", "--maxWorkers", "1",
  ...files,
  ...(testName ? ["-t", testName] : []),
];
const suites = {
  "agent-cache": ui([
    "src/pages/AgentDetail.canonical-redirect.test.tsx",
    "src/pages/agent-detail/AgentDetailDedup.test.tsx",
  ]),
  "inbox-identity": ui(
    ["src/pages/Inbox.test.tsx"],
    "cannot reuse another account|holds the initial reveal|keeps aggregate context|refreshes a fresh cached Mine list",
  ),
  "issues-cache": ui(["src/pages/Issues.perf.test.tsx"]),
  "cross-issue": server(
    ["src/__tests__/canonical-issue-structured-parity.test.ts"],
    "enforces resultSchemaRef",
  ),
  "duplicate-run": server(["src/__tests__/issue-duplicate-run-write-refusal.test.ts"]),
  "websocket-origin": server(
    ["src/__tests__/live-events-ws.test.ts"],
    "blocks Cross-Site WebSocket Hijacking",
  ),
  "websocket-orphan": server(
    ["src/__tests__/issue-activity-broadcast-visibility.test.ts"],
    "rejects a key without a responsible user",
  ),
  "hosted-recovery": server([
    "src/__tests__/hosted-saved-folder.test.ts",
    "src/__tests__/heartbeat-same-run-retry-release.test.ts",
  ]),
  "tree-cycle": server([
    "src/__tests__/issue-tree-control-service.test.ts",
    "src/__tests__/issue-tree-control-service-unit.test.ts",
    "src/__tests__/issue-tree-control-routes.test.ts",
  ]),
  "activity-guard": server(["src/__tests__/activity-log-transaction-guard.test.ts"]),
  "terminal-sample": server(
    ["src/__tests__/issue-summaries-routes.test.ts"],
    "short-circuits plain blocked tasks",
  ),
  publication: server(
    ["src/__tests__/publication-close-eligibility-routes.test.ts"],
    "sets only deliveryIdentity|performs zero writes",
  ),
  "interaction-kinds": server(
    ["src/__tests__/built-in-agents.test.ts"],
    "pending .* gate|still refuses the assignee",
  ),
  "personal-responsibility": server(["src/__tests__/issue-agent-mutation-ownership-routes.test.ts"]),
  "queued-comments": server(["src/__tests__/issue-queued-comments-routes.test.ts"]),
  "conversation-receipts": server(["src/__tests__/conversation-decision-receipts-perf.test.ts"]),
  "gemini-skills": [
    "--filter", "@paperclipai/adapter-gemini-local", "exec", "vitest", "run", "--maxWorkers", "1",
    "src/server/skills-dir.test.ts",
  ],
};

function assertionReport(jsonPath) {
  try {
    const report = JSON.parse(readFileSync(jsonPath, "utf8"));
    const testResults = Array.isArray(report.testResults) ? report.testResults : [];
    const assertions = testResults.flatMap((test) => Array.isArray(test.assertionResults) ? test.assertionResults : []);
    const failed = assertions.filter((assertion) => assertion.status === "failed")
      .map((assertion) => assertion.fullName ?? assertion.title)
      .filter((name) => typeof name === "string" && name.length > 0);
    const total = Number.isFinite(report.numTotalTests)
      ? report.numTotalTests
      : assertions.length;
    return { total, failed };
  } catch {
    return null;
  }
}

function run(label, args) {
  return new Promise((resolve) => {
    const jsonPath = path.join(output, `${label}.json`);
    const logPath = path.join(output, `${label}.log`);
    const child = spawn(process.env.PNPM_BIN ?? "pnpm", [
      ...args,
      "--testTimeout", "120000",
      "--hookTimeout", "120000",
      "--fsModuleCache",
      "--reporter=json",
      `--outputFile=${jsonPath}`,
    ], {
      cwd: root,
      env: { ...process.env, CI: "1", NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    let timedOut = false;
    let spawnFailed = false;
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, Number(process.env.MUTATION_TIMEOUT_MS ?? 300_000));
    child.on("error", (error) => {
      spawnFailed = true;
      clearTimeout(timer);
      chunks.push(Buffer.from(String(error)));
      writeFileSync(logPath, Buffer.concat(chunks));
      resolve({ code: -1, signal: null, timedOut, spawnFailed, jsonPath, logPath });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      chunks.push(Buffer.from(`\nMUTANT_EXIT code=${code} signal=${signal} timedOut=${timedOut}\n`));
      writeFileSync(logPath, Buffer.concat(chunks));
      resolve({ code, signal, timedOut, spawnFailed, jsonPath, logPath });
    });
  });
}

function baselineOutcome(execution) {
  if (execution.spawnFailed) return { status: "baseline-spawn-failure", usable: false };
  if (execution.timedOut) return { status: "baseline-timeout", usable: false };
  const report = assertionReport(execution.jsonPath);
  if (!report) return { status: "baseline-unusable", usable: false };
  if (report.total === 0) return { status: "baseline-refused", usable: false };
  if (report.failed.length > 0) return { status: "baseline-red", usable: false, failed: report.failed };
  if (execution.code !== 0) return { status: "baseline-unusable", usable: false };
  return { status: "baseline-green", usable: true, total: report.total };
}

function mutationOutcome(execution) {
  if (execution.spawnFailed) return { status: "spawn-failure" };
  if (execution.timedOut) return { status: "timeout" };
  const report = assertionReport(execution.jsonPath);
  if (!report) return { status: "unusable" };
  if (report.total === 0) return { status: "refused" };
  if (report.failed.length > 0) return { status: "detected", detectors: report.failed };
  if (execution.code === 0) return { status: "survivor" };
  return { status: "non-assertion-exit", exitCode: execution.code, signal: execution.signal };
}

const selectedRoster = process.env.ONLY
  ? roster.filter((mutation) => mutation.id === process.env.ONLY)
  : roster;
if (process.env.ONLY && selectedRoster.length !== 1) throw new Error(`Unknown ONLY mutation: ${process.env.ONLY}`);
const results = [];
const baselines = new Map();
for (const mutation of selectedRoster) {
  const file = path.join(root, mutation.file);
  const original = readFileSync(file, "utf8");
  const occurrences = original.split(mutation.old).length - 1;
  if (occurrences !== 1) {
    results.push({ id: mutation.id, status: "invalid-roster", occurrences });
    writeFileSync(path.join(output, "results.json"), JSON.stringify(results, null, 2) + "\n");
    continue;
  }
  const suite = suites[mutation.suite];
  if (!suite) {
    results.push({ id: mutation.id, status: "invalid-suite", suite: mutation.suite });
    writeFileSync(path.join(output, "results.json"), JSON.stringify(results, null, 2) + "\n");
    continue;
  }
  const args = [...suite, ...(mutation.testName ? ["-t", mutation.testName] : [])];
  const baselineKey = `${mutation.suite}:${mutation.testName ?? ""}`;
  if (!baselines.has(baselineKey)) {
    const label = `baseline-${baselineKey.replace(/[^A-Za-z0-9_.-]+/g, "-")}`;
    const execution = await run(label, args);
    const outcome = baselineOutcome(execution);
    baselines.set(baselineKey, outcome);
    console.log(`${label}: ${outcome.status.toUpperCase()}`);
  }
  const baseline = baselines.get(baselineKey);
  if (!baseline.usable) {
    results.push({
      id: mutation.id,
      file: mutation.file,
      suite: mutation.suite,
      testName: mutation.testName ?? null,
      status: baseline.status,
      baseline,
      expected: mutation.expected ?? null,
    });
    writeFileSync(path.join(output, "results.json"), JSON.stringify(results, null, 2) + "\n");
    console.log(`${mutation.id}: ${baseline.status.toUpperCase()}`);
    continue;
  }

  let execution;
  try {
    writeFileSync(file, original.replace(mutation.old, mutation.new));
    execution = await run(mutation.id, args);
  } finally {
    writeFileSync(file, original);
    if (readFileSync(file, "utf8") !== original) throw new Error(`restore failed: ${mutation.id}`);
  }
  const outcome = mutationOutcome(execution);
  results.push({
    id: mutation.id,
    file: mutation.file,
    suite: mutation.suite,
    testName: mutation.testName ?? null,
    ...outcome,
    exitCode: execution.code,
    baseline,
    expected: mutation.expected ?? null,
  });
  writeFileSync(path.join(output, "results.json"), JSON.stringify(results, null, 2) + "\n");
  console.log(`${mutation.id}: ${outcome.status.toUpperCase()}${outcome.detectors ? ` — ${outcome.detectors[0]}` : ""}`);
}
writeFileSync(path.join(output, "results.json"), JSON.stringify(results, null, 2) + "\n");
console.log(`MUTATION_TOTAL=${results.length}`);
console.log(`MUTATION_DETECTED=${results.filter((result) => result.status === "detected").length}`);
console.log(`MUTATION_SURVIVORS=${results.filter((result) => result.status === "survivor").length}`);
console.log(`MUTATION_UNUSABLE=${results.filter((result) => !["detected", "survivor"].includes(result.status)).length}`);
