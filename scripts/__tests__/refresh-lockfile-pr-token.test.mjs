import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const workflow = readFileSync(path.join(repoRoot, ".github/workflows/refresh-lockfile.yml"), "utf8");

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
  assert.match(body, /^\s*GH_TOKEN:\s*\${{ steps\.bot-token\.outputs\.token }}/m, "must use the generated bot token");
  assert.doesNotMatch(body, /^\s*GH_TOKEN:\s*\${{ github\.token }}/m, "must not create the PR with GITHUB_TOKEN");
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
