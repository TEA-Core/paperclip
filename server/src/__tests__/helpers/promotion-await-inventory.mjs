import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";

const sourceUrl = new URL("../../services/heartbeat/run-control.ts", import.meta.url);
const outputUrl = new URL("../heartbeat-promotion-await-sites.md", import.meta.url);
const source = readFileSync(sourceUrl, "utf8");
const parsed = parseSync(fileURLToPath(sourceUrl), source);
if (parsed.errors.length) throw new Error(JSON.stringify(parsed.errors));
const parents = new Map();
const nodes = [];
function visit(node, parent) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const child of node) visit(child, parent); return; }
  if (!node.type) return;
  parents.set(node, parent);
  nodes.push(node);
  for (const [key, child] of Object.entries(node)) if (key !== "loc") visit(child, node);
}
visit(parsed.program, null);
const root = nodes.find(node => node.type === "FunctionDeclaration" && node.id?.name === "releaseIssueExecutionAndPromote");
if (!root) throw new Error("Missing releaseIssueExecutionAndPromote");
const inside = (node, owner) => node.start >= owner.start && node.end <= owner.end;
const local = nodes.filter(node => inside(node, root));
const text = node => source.slice(node.start, node.end);
const chain = node => {
  const result = [];
  for (let parent = parents.get(node); parent && inside(parent, root); parent = parents.get(parent)) result.push(parent);
  return result;
};
const isFunction = node => ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type);
const owner = node => chain(node).find(isFunction);
const unwrap = node => ["TSAsExpression", "TSNonNullExpression", "ChainExpression", "ParenthesizedExpression"].includes(node?.type) ? unwrap(node.expression) : node;
const property = node => node?.type === "MemberExpression" && !node.computed ? node.property.name : null;
const name = node => {
  node = unwrap(node);
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "MemberExpression") return `${name(node.object)}.${property(node) ?? "[]"}`;
  if (node?.type === "CallExpression") return name(node.callee);
  return node?.type ?? "none";
};
const declarations = new Map(local.filter(node => node.type === "VariableDeclarator" && node.id.type === "Identifier")
  .map(node => [node.id.name, node]));
const transaction = unwrap(declarations.get("releaseTransaction")?.init)?.body?.arguments?.[0];
if (!isFunction(transaction ?? {})) throw new Error("Unsupported transaction factory");
const unknown = Symbol("unknown"), openStatus = Symbol("open status");
const constants = new Map([["promotionOnly", true], ["siblingIssueIds", undefined], ["reopenedActivity", null]]);
for (const variable of ["promotionOnly", "siblingIssueIds", "reopenedActivity", "sourceHandoff",
  "recoveryAgent", "recoveryAgentInvokable", "recoverySessionBefore", "preAdapterSetupFailureStreak",
  "workspaceValidationFailedRelease", "shouldReopenDeferredCommentWake", "terminalContinuationBlocked"]) {
  if (local.filter(node => node.type === "VariableDeclarator" && node.id.name === variable).length !== 1)
    throw new Error(`Ambiguous reachability binding ${variable}`);
}
if (declarations.get("siblingIssueIds")?.init !== null) throw new Error("Sibling collection initializer changed");
const reopenedInitializer = unwrap(declarations.get("reopenedActivity")?.init);
if (reopenedInitializer?.type !== "Literal" || reopenedInitializer.value !== null)
  throw new Error("Reopened activity initializer changed");
let closedGate, promotionExit;
let resultKinds;
function evaluate(input) {
  const node = unwrap(input);
  if (!node) return unknown;
  if (node.type === "Literal") return node.value;
  if (node.type === "Identifier") {
    if (node.name === "undefined") return undefined;
    return constants.has(node.name) ? constants.get(node.name) : unknown;
  }
  if (node.type === "MemberExpression") {
    if (name(node) === "issue.status" && closedGate && node.start > closedGate.end) return openStatus;
    if (name(node) === "promotionResult.kind" && resultKinds) return resultKinds;
    if (name(node) === "promotionResult.reopenedActivity" && resultKinds) return null;
    return unknown;
  }
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const value = evaluate(node.argument);
    return value === unknown ? unknown : !value;
  }
  if (node.type === "ConditionalExpression") {
    const condition = evaluate(node.test);
    return condition === unknown ? unknown : evaluate(condition ? node.consequent : node.alternate);
  }
  if (node.type === "LogicalExpression") {
    const left = evaluate(node.left), right = evaluate(node.right);
    if (node.operator === "&&") {
      if (left !== unknown && !left) return left;
      if (right !== unknown && !right) return right;
      return left === unknown ? unknown : right;
    }
    if (node.operator === "||") {
      if (left !== unknown && left) return left;
      if (right !== unknown && right) return right;
      return left === unknown ? unknown : right;
    }
    if (node.operator === "??") return left === unknown ? unknown : left == null ? right : left;
  }
  if (node.type === "BinaryExpression") {
    const left = evaluate(node.left), right = evaluate(node.right);
    if (left === unknown || right === unknown) return unknown;
    if (["===", "!=="].includes(node.operator)) {
      let equal;
      if (left === openStatus || right === openStatus) {
        const other = left === openStatus ? right : left;
        if (!["done", "cancelled"].includes(other)) return unknown;
        equal = false;
      } else if (left instanceof Set || right instanceof Set) {
        const values = left instanceof Set ? left : right, other = left instanceof Set ? right : left;
        if (values.has(other)) return unknown;
        equal = false;
      } else equal = left === right;
      return node.operator === "===" ? equal : !equal;
    }
  }
  return unknown;
}
const promotionDeclaration = declarations.get("promotionOnly");
if (name(promotionDeclaration?.init?.left) !== "promotionIssueId" || promotionDeclaration?.init?.operator !== "!=="
  || name(promotionDeclaration.init.right) !== "undefined") throw new Error("Promotion entry assumption changed");
closedGate = transaction.body.body.find(node => node.type === "IfStatement" && node.test.type === "LogicalExpression"
  && node.test.operator === "&&" && name(node.test.left) === "promotionOnly"
  && text(unwrap(node.test.right)).replace(/\s/g, "") === 'issue.status==="done"||issue.status==="cancelled"'
  && node.consequent.body?.[0]?.type === "ReturnStatement" && node.consequent.body[0].argument?.value === null);
if (!closedGate) throw new Error("Missing promotion closed-card rejection");
for (let pass = 0; pass < declarations.size; pass++) {
  let changed = false;
  for (const key of ["sourceHandoff", "recoveryAgent", "recoveryAgentInvokable", "recoverySessionBefore",
    "preAdapterSetupFailureStreak", "workspaceValidationFailedRelease", "shouldReopenDeferredCommentWake", "terminalContinuationBlocked"]) {
    if (constants.has(key)) continue;
    const value = evaluate(declarations.get(key)?.init);
    if (value !== unknown) { constants.set(key, value); changed = true; }
  }
  if (!changed) break;
}
promotionExit = transaction.body.body.find(node => node.type === "IfStatement" && evaluate(node.test) === true
  && node.consequent.type === "ReturnStatement" && node.consequent.argument?.type === "ObjectExpression");
if (!promotionExit) throw new Error("Missing unconditional promotion recovery exit");
const rules = {
  E_PRIMARY: "With promotionIssueId supplied, promotionOnly is true. A false promotion guard, short-circuit operand or derived-null recovery-agent branch never executes.",
  E_CLOSED: "The AST-validated closed-card return dominates the promotion loop; issue cannot become done/cancelled in that loop. Closed-card continuation/reopen branches never execute.",
  E_RECOVERY: "The AST-validated unconditional promotionOnly return terminates the transaction before primary recovery. Later statements cannot execute in a promotion visit.",
  E_NOT_CALLED: "Every direct call of this local async helper is excluded by the other reachability rules. Its declaration does not execute its body; no reference escapes.",
  E_RESULT: "Reachable transaction returns are only null, released or promoted. Other post-commit result arms cannot execute; reopenedActivity stays null because the closed-card branch is excluded.",
};
function conditionReason(node) {
  for (const ancestor of chain(node)) {
    let condition, excluded = false;
    if (ancestor.type === "IfStatement" || ancestor.type === "ConditionalExpression") {
      condition = ancestor.test;
      const value = evaluate(condition);
      if (value !== unknown) excluded = inside(node, ancestor.consequent) ? !value
        : ancestor.alternate && inside(node, ancestor.alternate) ? Boolean(value) : false;
    } else if (ancestor.type === "LogicalExpression" && inside(node, ancestor.right)) {
      condition = ancestor.left;
      const value = evaluate(condition);
      if (value !== unknown) excluded = ancestor.operator === "&&" ? !value
        : ancestor.operator === "||" ? Boolean(value) : value !== null && value !== undefined;
    }
    if (excluded) {
      if (resultKinds && (text(condition).includes("promotionResult") || text(condition).includes("reopenedActivity"))) return "E_RESULT";
      if (text(condition).includes("issue.status") || text(condition).includes("shouldReopenDeferredCommentWake") || text(condition).includes("terminalContinuationBlocked")) return "E_CLOSED";
      return "E_PRIMARY";
    }
  }
  return null;
}
function exclusion(node) {
  const condition = conditionReason(node);
  if (condition) return condition;
  if (inside(node, transaction) && node.start > promotionExit.end) return "E_RECOVERY";
  return null;
}
for (const variable of ["siblingIssueIds", "reopenedActivity", "issue"]) {
  for (const assignment of local.filter(node => node.type === "AssignmentExpression" && name(node.left) === variable)) {
    if (!exclusion(assignment)) throw new Error(`Reachable ${variable} mutation invalidates reachability assumptions`);
  }
}
resultKinds = new Set();
for (const node of local.filter(node => node.type === "ReturnStatement" && owner(node) === transaction && !exclusion(node))) {
  const argument = unwrap(node.argument);
  if (argument?.type === "Literal" && argument.value === null) continue;
  const kind = argument?.type === "ObjectExpression" ? argument.properties.find(item => item.key?.name === "kind") : null;
  const value = unwrap(kind?.value)?.value;
  if (typeof value !== "string" || !["released", "promoted"].includes(value)) throw new Error(`Unsupported reachable transaction return: ${text(node)}`);
  resultKinds.add(value);
}
const asyncHelpers = local.filter(node => isFunction(node) && node.async && node !== root && node !== transaction
  && parents.get(node)?.type === "VariableDeclarator");
const unreachableHelpers = new Set();
for (const helper of asyncHelpers) {
  const identifier = parents.get(helper).id.name;
  const references = local.filter(node => node.type === "Identifier" && node.name === identifier
    && node !== parents.get(helper).id);
  if (references.some(node => parents.get(node)?.type !== "CallExpression" || parents.get(node).callee !== node)) {
    throw new Error(`Unsupported escaping async helper ${identifier}`);
  }
  if (references.every(node => exclusion(node))) unreachableHelpers.add(helper);
}
function canonical(node) {
  if (Array.isArray(node)) return node.map(canonical);
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(Object.keys(node).sort().filter(key => !["start", "end", "loc", "raw"].includes(key))
    .map(key => [key, canonical(node[key])]));
}
const heartbeatTests = "server/src/__tests__/heartbeat-lock-release-on-reassignment.test.ts";
const policy = scenario => `settles promotion policy for ${scenario} before returning its durable outcome`;
const coverage = [
  { file: heartbeatTests, test: "dispatches the committed promotion result after a retry", sites: [
    "f5f6bb189b4e", "976ba685fa83", "0aecbb003f6f", "359cd6d95088", "7da34ace2ebd", "d990d4316b38",
    "53587558943e", "d19e9aa7637b", "75cd11d577b7", "f17f098c1d2c", "7f4eac984f47",
    "1c74354e4d47", "2098fbdb7536", "8116856923c5", "606ce3cf80b1",
  ] },
  { file: heartbeatTests, test: policy("hydrated source"), sites: ["ee584e53cc7b"] },
  { file: heartbeatTests, test: policy("finalized native source"), sites: ["436b9475edd6", "79a9edf54fb3", "406d3a78250f"] },
  { file: heartbeatTests, test: policy("queue interrupt"), sites: ["90d460e2110c", "ac3c8031cf33"] },
  { file: heartbeatTests, test: policy("terminated recipient"), sites: ["6432d27407f5"] },
  { file: heartbeatTests, test: policy("subtree pause"), sites: ["3203d38c907e", "3303c5ea542f"] },
  { file: heartbeatTests, test: policy("mixed live comments"), sites: ["f927ea431123", "757f44246ed8", "10a10610ef24", "8e29040ecdc0"] },
  { file: heartbeatTests, test: policy("consumed comment"), sites: ["84ea87ed6eb3", "020507257c6b"] },
  { file: heartbeatTests, test: policy("routine owner"), sites: ["937b83a6b03f"] },
  { file: heartbeatTests, test: "waits for the issue row before reading a concurrent close on a retry", sites: ["41cb4f3d0595"] },
  { file: heartbeatTests, test: "does not start the next promotion attempt before the matching backoff sleep resolves", sites: ["9dc653ccd194"] },
  { file: heartbeatTests, test: "keeps a deferred successor behind the live issuer when an older run finalizes", sites: [
    "78a4ae571577", "4c993fc9ce5d",
  ] },
  { file: heartbeatTests, test: "revalidates a saved wake when a deadlock at execution blocker precedes a new no-replay hold",
    sites: ["bd4765679e5a"] },
  { file: heartbeatTests, test: "revalidates a saved wake when a deadlock at native review provenance precedes a new no-replay hold",
    sites: ["f8b5ab03a76b"] },
  { file: "server/src/__tests__/durable-chat-wakeup.test.ts",
    test: "cancels a revoked deferred retry without reopening its batch", sites: ["494b211310f6", "1175f924abe9"] },
  { file: "server/src/__tests__/heartbeat-issue-rewake-throttle.test.ts",
    test: "still disposes of a stale queued wake while a no-replay disposition holds the issue", sites: ["06ae37601154"] },
  { file: "server/src/__tests__/heartbeat-issue-rewake-throttle.test.ts",
    test: "drains a deferred wake on a blocked card with an unresolved blocker that is not board input", sites: ["20ab65b001cd", "45f6508b951e"] },
  { file: "server/src/__tests__/heartbeat-issue-rewake-throttle.test.ts",
    test: "damps a no-progress self-loop promotion: the deferred wake is skipped, no run re-armed",
    sites: ["f5c17c346cd3", "226c01aff1f0", "87aedc5a7fb8"] },
  { file: "server/src/__tests__/heartbeat-issue-rewake-throttle.test.ts",
    test: "lets a promotion through when genuine new user input arrived after the last run", sites: ["57c17fbe66b5"] },
];
const covered = new Map(coverage.flatMap(bucket => bucket.sites.map(site => [site, bucket])));
if (covered.size !== coverage.reduce((sum, bucket) => sum + bucket.sites.length, 0)) throw new Error("Duplicate killed-site claim");
const lineStarts = [0];
for (let offset = 0; offset < source.length; offset++) if (source.charCodeAt(offset) === 10) lineStarts.push(offset + 1);
function lineAt(offset) {
  let low = 0, high = lineStarts.length;
  while (low + 1 < high) { const middle = (low + high) >>> 1; if (lineStarts[middle] <= offset) low = middle; else high = middle; }
  return low + 1;
}
const sites = local.filter(node => node.type === "AwaitExpression").map(node => {
  const key = createHash("sha256").update(JSON.stringify(canonical(node.argument))).digest("hex").slice(0, 12);
  const excluded = exclusion(node) ?? (chain(node).some(parent => unreachableHelpers.has(parent)) ? "E_NOT_CALLED" : null);
  const binding = chain(node).find(parent => parent.type === "VariableDeclarator")?.id;
  return { key, line: lineAt(node.start), start: node.start, end: node.end, argumentStart: node.argument.start,
    label: `${binding?.name ?? "effect"}: ${name(node.argument)}`, rule: excluded, coverage: covered.get(key) ?? null };
});
const unmatched = sites.filter(site => !site.rule && !site.coverage);
if (process.argv.includes("--inventory")) console.log(JSON.stringify({ lexical: sites.length,
  reachable: sites.filter(site => !site.rule).length, resultKinds: [...resultKinds], sites }, null, 2));
if (unmatched.length) {
  console.error(`Unbucketed awaits: ${unmatched.map(site => `${site.key}@${site.line} ${site.label}`).join("\n")}`);
  process.exitCode = 1;
} else {
  for (const key of covered.keys()) if (!sites.some(site => site.key === key && !site.rule)) throw new Error(`Stale killed-site claim ${key}`);
  const escape = value => String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
  const rows = sites.map(site => `| ${site.key} | ${site.line} | ${escape(site.label)} | ${site.rule ? `equivalent-by-rule: ${site.rule}` : `killed: A-${site.key}`} | ${escape(site.rule ?? `${site.coverage.file}: ${site.coverage.test}`)} |`);
  const output = `# Promotion release await inventory\n\nGenerated by \`node server/src/__tests__/helpers/promotion-await-inventory.mjs --write\`.\nSource SHA-256: \`${createHash("sha256").update(source).digest("hex")}\`.\n\n${sites.length} lexical awaits; ${sites.filter(site => !site.rule).length} promotion-reachable awaits.\nA mutant removes only the corresponding await token from an isolated source overlay.\n\n## Equivalence rules\n\n${Object.entries(rules).map(([key, rule]) => `- **${key}**: ${rule}`).join("\n")}\n\n## All lexical sites\n\n| Site | Source line | Binding / callee | Bucket / mutant | Named test or rule |\n|---|---:|---|---|---|\n${rows.join("\n")}\n`;
  if (process.argv.includes("--write")) writeFileSync(outputUrl, output);
  else if (!process.argv.includes("--inventory") && readFileSync(outputUrl, "utf8") !== output) throw new Error("Await inventory table is stale; run --write");
}
