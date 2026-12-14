import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function readWorkflow(name) {
  return readFileSync(path.join(repoRoot, ".github/workflows", name), "utf8");
}

// The deployed fold branch merges through a GitHub merge queue. A queue entry is
// a `merge_group` event, and a required check that does not run for that event
// can never report on the entry -- so requiring it parks every queued pull
// request until the queue times it out. These tests pin the wiring that makes
// the queue able to gate, because each piece fails silently rather than loudly
// if it is removed.

test("pr.yml runs for merge_group, so queue entries can report the required checks", () => {
  const pr = readWorkflow("pr.yml");

  assert.match(pr, /^on:\n(?:.*\n)*?\s{2}merge_group:/m, "pr.yml must trigger on merge_group");

  // Same branch coverage as pull_request, or a queue entry on a fold branch
  // produces no run at all.
  const mergeGroupBlock = pr.match(/\n {2}merge_group:\n((?: {4}.*\n|\n)*)/);
  assert.ok(mergeGroupBlock, "merge_group trigger block should be readable");
  assert.match(mergeGroupBlock[1], /branches:/);
  assert.match(mergeGroupBlock[1], /'fold\/\*\*'/);
});

test("the concurrency group distinguishes queue entries from each other", () => {
  const pr = readWorkflow("pr.yml");
  const concurrency = pr.match(/\nconcurrency:\n((?: {2}.*\n)*)/);
  assert.ok(concurrency, "pr.yml should declare a concurrency block");

  // `github.event.pull_request.number` is empty on merge_group. Keyed on that
  // alone, every queue entry shares one group -- and with cancel-in-progress
  // each new entry cancels the entry ahead of it, so the queue eats itself.
  assert.match(
    concurrency[1],
    /github\.event\.merge_group\.head_ref|github\.ref/,
    "concurrency.group must fall back to a merge_group-specific key",
  );
});

test("the policy job resolves base/head SHAs for both event shapes", () => {
  const pr = readWorkflow("pr.yml");

  // An absent SHA does not yield an empty diff -- `git diff "$A...$B"` with a
  // missing ref is a hard error, so the policy job fails on every queue entry.
  assert.match(pr, /BASE_SHA:\s*\$\{\{\s*github\.event\.pull_request\.base\.sha\s*\|\|\s*github\.event\.merge_group\.base_sha\s*\}\}/);
  assert.match(pr, /HEAD_SHA:\s*\$\{\{\s*github\.event\.pull_request\.head\.sha\s*\|\|\s*github\.event\.merge_group\.head_sha\s*\}\}/);

  // Every diff-based step must read the resolved variables, never the raw
  // pull_request payload.
  const diffCalls = pr.match(/git diff --name-only "[^"]*"/g) ?? [];
  assert.ok(diffCalls.length > 0, "expected diff-based policy steps");
  for (const call of diffCalls) {
    assert.match(
      call,
      /\$BASE_SHA\.\.\.\$HEAD_SHA/,
      `diff step must use the resolved SHAs, found: ${call}`,
    );
  }
});

test("the stale-merge-base check does not run for merge_group", () => {
  const pr = readWorkflow("pr.yml");
  const step = pr.match(/- name: Reject stale merge base\n((?: {8}.*\n|\n)*)/);
  assert.ok(step, "the stale merge base step should exist");

  // A queue entry is built on the current base by construction, so there is no
  // stale base to reject. Worse, the check measures the merge-base commit's age,
  // so on a quiet base branch it would fail the queue for a current PR.
  assert.match(step[1], /if: github\.event_name == 'pull_request'/);
});

test("the e2e shards build the plugin SDK before starting the server", () => {
  const pr = readWorkflow("pr.yml");
  const e2e = pr.split("\n  e2e_shards:\n")[1]?.split("\n  e2e:\n")[0];
  assert.ok(e2e, "e2e shard job should exist");
  const install = e2e.indexOf("run: pnpm install --frozen-lockfile");
  const build = e2e.indexOf("run: pnpm --filter @paperclipai/plugin-sdk build");
  const tests = e2e.indexOf("name: Run e2e tests");
  assert.ok(install >= 0 && build > install && tests > build,
    "plugin SDK exports must exist before the e2e webServer imports server modules");
});

// Read a step's `if:` folded scalar (`if: >-`) and join its lines the way YAML
// folds them, so the expression is judged as the runner sees it.
function stepIfExpression(workflow, stepName) {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.ok(start >= 0, `step "${stepName}" should exist`);
  const stepIndent = lines[start].indexOf("-");
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= stepIndent) break;
    const match = line.match(/^\s+if:\s*(.*)$/);
    if (!match) continue;
    if (match[1] !== ">-") return match[1].trim();
    const body = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (next.trim() !== "" && next.length - next.trimStart().length <= indent) break;
      body.push(next.trim());
    }
    return body.filter(Boolean).join(" ");
  }
  assert.fail(`step "${stepName}" has no if: expression`);
}

// Evaluate an `&&`-joined GitHub Actions expression of `==`/`!=` comparisons
// and `startsWith` calls. Anything outside that grammar throws, so an `||`, a
// parenthesised group, or an unknown context reference fails the test instead
// of being silently misread.
function evaluateConjunction(expression, context) {
  assert.doesNotMatch(expression, /\|\|/, "expected a pure && conjunction");
  const literal = (raw) => {
    const m = raw.match(/^'([^']*)'$/);
    assert.ok(m, `expected a string literal, got: ${raw}`);
    return m[1];
  };
  const read = (ref) => {
    assert.ok(Object.hasOwn(context, ref), `unknown context reference: ${ref}`);
    return context[ref];
  };
  // The one parenthesised group allowed: a negated startsWith && contains pair
  // (owner-card fold stamp branch). Extracted whole so its inner && does not
  // split; evaluated by hand.
  const groupRe =
    /!\(\s*startsWith\(\s*([\w.]+)\s*,\s*('[^']*')\s*\)\s*&&\s*contains\(\s*([\w.]+)\s*,\s*('[^']*')\s*\)\s*\)/;
  const group = expression.match(groupRe);
  if (group) {
    const excluded =
      String(read(group[1])).startsWith(literal(group[2])) &&
      String(read(group[3])).includes(literal(group[4]));
    if (excluded) return false;
    expression = expression.replace(groupRe, "");
  }
  return expression.split("&&").filter((t) => t.trim() !== "").every((rawTerm) => {
    const term = rawTerm.trim();
    const call = term.match(/^(!?)startsWith\(\s*([\w.]+)\s*,\s*('[^']*')\s*\)$/);
    if (call) {
      const result = String(read(call[2])).startsWith(literal(call[3]));
      return call[1] ? !result : result;
    }
    const cmp = term.match(/^([\w.]+)\s*(==|!=)\s*('[^']*')$/);
    assert.ok(cmp, `unsupported expression term: ${term}`);
    const equal = read(cmp[1]) === literal(cmp[3]);
    return cmp[2] === "==" ? equal : !equal;
  });
}

test("the manual-lockfile-edit guard runs only for non-exempt pull_request heads", () => {
  const expression = stepIfExpression(readWorkflow("pr.yml"), "Block manual lockfile edits");
  const guardRuns = ({ event = "pull_request", headRef = "", author = "someone" }) =>
    evaluateConjunction(expression, {
      "github.event_name": event,
      "github.head_ref": headRef,
      "github.event.pull_request.user.login": author,
    });

  // Exempt heads: the stamp-able fold landing branch (the delivery guard
  // refuses `fold-sync/`, so a fold that can earn `paperclip/approved` arrives
  // as `land/fold-*`), the CI-passing fold branch, and the lockfile bot.
  for (const headRef of [
    "land/fold-s3c-2026-11-28",
    "fold-sync/x",
    "SUP-25754-stamp-merge-fold-upstream-through-03cf6a6e-nightly-v2026-1007-0-1315",
    "chore/refresh-lockfile-x",
  ]) {
    assert.equal(guardRuns({ headRef }), false, `guard should skip ${headRef}`);
  }
  assert.equal(guardRuns({ headRef: "deps/bump", author: "dependabot[bot]" }), false);

  // `github.head_ref` is empty on merge_group, so every `startsWith` exemption
  // would be judged against "" and the guard would fail a queue entry whose own
  // pull_request run passed. The guard must not run there at all.
  assert.equal(guardRuns({ event: "merge_group", headRef: "" }), false);

  // Ordinary pull_request heads keep the guard, including `land/` heads that
  // are not folds.
  for (const headRef of ["land/feature-x", "fix/bug", "SUP-1-fix-thing", "x-stamp-merge-fold-y"]) {
    assert.equal(guardRuns({ headRef }), true, `guard should run for ${headRef}`);
  }
});
