import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const workflow = readFileSync(path.join(repoRoot, ".github/workflows/refresh-lockfile.yml"), "utf8");
const refreshPrScript = readFileSync(path.join(repoRoot, ".github/scripts/lockfile-refresh-pr.mjs"), "utf8");
const refreshCiScript = readFileSync(path.join(repoRoot, ".github/scripts/lockfile-refresh-ci.mjs"), "utf8");
const trustScript = readFileSync(path.join(repoRoot, ".github/scripts/lockfile-trust.mjs"), "utf8");

// `Refresh Lockfile` authenticates both its branch push and its PR creation with the
// generated commitperclip app installation token (from TEA_CORE_APP_PRIVATE_KEY),
// not the default `GITHUB_TOKEN`. The Node publisher owns lease and failure behavior;
// `.github/scripts/tests/lockfile-refresh-pr.test.mjs` exercises those paths.

const lines = workflow.split("\n");

function stepBody(stepName) {
  const start = lines.findIndex(line => line.trim() === `- name: ${stepName}`);
  assert.notEqual(start, -1, `refresh-lockfile.yml must keep the \`${stepName}\` step`);
  const indent = lines[start].indexOf("-");
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].indexOf("- name:") === indent) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end);
}

test("the workflow generates a commitperclip bot token from TEA_CORE_APP_PRIVATE_KEY", () => {
  const body = stepBody("Generate commitperclip token").join("\n");
  assert.match(body, /node \.github\/scripts\/get-bot-token\.mjs/, "must invoke the bot-token generator");
  assert.match(body, /secrets\.TEA_CORE_APP_PRIVATE_KEY/, "must read the app private key secret");
});

test("the PR step uses the bot token, not the blocked GITHUB_TOKEN", () => {
  const body = stepBody("Create or update pull request").join("\n");
  assert.match(body, /GH_TOKEN:\s*\${{ steps\.bot-token\.outputs\.token }}/, "must use the generated bot token");
  assert.doesNotMatch(body, /GH_TOKEN:\s*\${{ github\.token }}/, "must not create the PR with GITHUB_TOKEN");
});

test("the generated lockfile PR includes the required review sections", () => {
  const body = stepBody("Prepare lockfile commit").join("\n");
  for (const section of ["## Thinking Path", "## What Changed", "## Verification", "## Risks", "## Model Used"]) {
    assert.match(body, new RegExp(section.replace(/[.*+?^${}()|[\\]\\]/g, "\\\\$&")), `generated PR body must include ${section}`);
  }
});

// The branch update uses the app token through Git's gh credential helper.
test("checkout does not persist the default GitHub token", () => {
  const body = stepBody("Checkout repository").join("\n");
  assert.match(body, /persist-credentials:\s*false/, "checkout must not persist GITHUB_TOKEN");
});

// The refresh PR must target the branch the workflow ran on (GITHUB_REF_NAME),
// not a hardcoded `master`: this fork has no `master` branch, so creation
// failed and lookup/reuse filtered out the real PR.
test("the refresh PR base is the branch the workflow ran on", async () => {
  const { publishRefresh } = await import("../../.github/scripts/lockfile-refresh-pr.mjs");
  const prepared = "a".repeat(40);
  for (const baseRef of ["fold/tea-patches-v2026.722.0", "master"]) {
    const calls = [];
    const gh = (args) => {
      calls.push(["gh", ...args]);
      if (args[0] === "api") return JSON.stringify([[]]);
      if (args[1] === "create") return "https://github.com/TEA-Core/paperclip/pull/9";
      return "";
    };
    const git = (args) => {
      calls.push(["git", ...args]);
      if (args[0] === "rev-parse") return prepared;
      return "";
    };
    const result = publishRefresh({ repository: "TEA-Core/paperclip", headSha: prepared, bodyFile: "/body.md", baseRef, gh, git });
    assert.equal(result.prUrl, "https://github.com/TEA-Core/paperclip/pull/9");
    assert.ok(calls.some((args) => args.includes(`base=${baseRef}`)), `lookup must filter by literal base ${baseRef}`);
    const create = calls.find((args) => args[0] === "gh" && args[2] === "create");
    assert.ok(create, "a new refresh PR must be created");
    assert.equal(create[create.indexOf("--base") + 1], baseRef, `creation must use literal base ${baseRef}`);
  }
});

test("the refresh scripts read their base from GITHUB_REF_NAME and never hardcode master as the PR base", () => {
  assert.match(refreshPrScript, /baseRef:\s*process\.env\.GITHUB_REF_NAME/, "publisher entrypoint must pass GITHUB_REF_NAME as the base");
  assert.doesNotMatch(refreshPrScript, /base=master/, "lookup must not hardcode base=master");
  assert.doesNotMatch(refreshPrScript, /'--base', 'master'/, "creation must not hardcode --base master");
  assert.match(refreshCiScript, /baseRef:\s*process\.env\.GITHUB_REF_NAME/, "retry entrypoint must pass GITHUB_REF_NAME as the base");
  assert.match(trustScript, /process\.env\.GITHUB_REF_NAME/, "merged-lock check must use the branch the workflow ran on");
});

test("the workflow looks up held refresh runs on the branch it ran on", () => {
  const body = stepBody("Reuse versions from a held refresh").join("\n");
  assert.match(body, /gh run list --workflow refresh-lockfile\.yml --branch "\$GITHUB_REF_NAME"/, "held-run lookup must use GITHUB_REF_NAME");
  assert.doesNotMatch(body, /--branch master/, "held-run lookup must not hardcode master");
});
