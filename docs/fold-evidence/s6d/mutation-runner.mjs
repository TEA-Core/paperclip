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
  "server-typecheck": ["--filter", "@paperclipai/server", "typecheck"],
  "gemini-skills": [
    "--filter", "@paperclipai/adapter-gemini-local", "exec", "vitest", "run", "--maxWorkers", "1",
    "src/server/skills-dir.test.ts",
  ],
};

function run(id, args) {
  return new Promise((resolve) => {
    const child = spawn(process.env.PNPM_BIN ?? "pnpm", args, {
      cwd: root,
      env: { ...process.env, CI: "1", NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      chunks.push(Buffer.from(String(error)));
      writeFileSync(path.join(output, `${id}.log`), Buffer.concat(chunks));
      resolve(-1);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      chunks.push(Buffer.from(`\nMUTANT_EXIT code=${code} signal=${signal}\n`));
      writeFileSync(path.join(output, `${id}.log`), Buffer.concat(chunks));
      resolve(code ?? -1);
    });
  });
}

const selectedRoster = process.env.ONLY
  ? roster.filter((mutation) => mutation.id === process.env.ONLY)
  : roster;
if (process.env.ONLY && selectedRoster.length !== 1) throw new Error(`Unknown ONLY mutation: ${process.env.ONLY}`);
const results = [];
for (const mutation of selectedRoster) {
  const file = path.join(root, mutation.file);
  const original = readFileSync(file, "utf8");
  const occurrences = original.split(mutation.old).length - 1;
  if (occurrences !== 1) {
    results.push({ id: mutation.id, status: "invalid-roster", occurrences });
    continue;
  }
  let code = -1;
  try {
    writeFileSync(file, original.replace(mutation.old, mutation.new));
    code = await run(mutation.id, suites[mutation.suite]);
  } finally {
    writeFileSync(file, original);
    if (readFileSync(file, "utf8") !== original) throw new Error(`restore failed: ${mutation.id}`);
  }
  results.push({
    id: mutation.id,
    file: mutation.file,
    suite: mutation.suite,
    status: code === 0 ? "survivor" : "detected",
    exitCode: code,
    expected: mutation.expected ?? null,
  });
  writeFileSync(path.join(output, "results.json"), JSON.stringify(results, null, 2) + "\n");
  console.log(`${mutation.id}: ${code === 0 ? "SURVIVOR" : "DETECTED"}`);
}
writeFileSync(path.join(output, "results.json"), JSON.stringify(results, null, 2) + "\n");
console.log(`MUTATION_TOTAL=${results.length}`);
console.log(`MUTATION_SURVIVORS=${results.filter((result) => result.status === "survivor").length}`);
