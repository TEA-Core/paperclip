import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const data = process.argv[2] ?? fileURLToPath(new URL(".", import.meta.url));
const readTsv = (file) => readFileSync(join(data, file), "utf8").trimEnd().split("\n").slice(1).map((row) => row.split("\t"));
const key = (path, hunk) => `${path}\t${hunk}`;
const explicit = new Map(readTsv("ra-hunk-behavioral-overrides.tsv").map((row) => [key(...row), row.slice(2)]));
const prior = new Map(
  readTsv("ra-manual-prior-cut-verdicts.tsv")
    .filter((row) => row[3] === "PRIOR_CUT_THREE_WAY_EXACT")
    .map((row) => [key(...row), row[2]]),
);
const verifiedKinds = new Set([
  "AUTOMATIC_3WAY_BYTE_PRESERVED",
  "PARENT_EXACT_OTHER_SIDE_UNCHANGED_IN_RANGE",
  "PRIOR_CUT_THREE_WAY_EXACT",
]);
const rows = [];
const counts = new Map();
for (const row of readTsv("ra-combined-hunk-index.tsv")) {
  const [path, population, hunk, forkRange, upstreamRange, mergeRange, origin, , , byteRule] = row;
  const id = key(path, hunk);
  let verdict;
  let evidence;
  if (explicit.has(id)) {
    [verdict, evidence] = explicit.get(id);
    explicit.delete(id);
  } else if (prior.has(id)) {
    verdict = "PRIOR_CUT_THREE_WAY_EXACT";
    evidence = `Reviewed range ${prior.get(id)} equals independent prior-cut composition; exact byte evidence, not an end-to-end runtime claim.`;
  } else if (byteRule === "AUTOMATIC_3WAY_BYTE_PRESERVED") {
    verdict = byteRule;
    evidence = `The original ${origin} projection is unchanged from the mechanical three-way interval and remains unchanged on the review tree.`;
  } else if (byteRule === "PARENT_EXACT_OTHER_SIDE_UNCHANGED_IN_RANGE") {
    verdict = byteRule;
    evidence = `Exact ${origin} projection; opposite parent has no prior-cut edit touching this interval.`;
  } else if (path === "pnpm-lock.yaml") {
    verdict = "FROZEN_INSTALL_GRAPH_ACCEPTED_OWNERSHIP_NOT_PROVEN";
    evidence = "Frozen install succeeded on this repaired dependency tree; this verifies synchronized importers and resolution, not every selection against both parents.";
  } else {
    verdict = "SEMANTIC_PRESERVATION_UNRESOLVED";
    evidence = `${byteRule}: requires explicit interpretation of the selected behavior or equivalent owned coverage; no byte-proof rule applies.`;
  }
  rows.push([path, population, hunk, forkRange, upstreamRange, mergeRange, verdict, evidence].join("\t"));
  counts.set(verdict, (counts.get(verdict) ?? 0) + 1);
}
if (explicit.size) throw new Error(`Override refers to a missing interval: ${[...explicit.keys()].join(", ")}`);
if (new Set(rows.map((row) => row.split("\t").filter((_, index) => index === 0 || index === 2).join("\t"))).size !== rows.length) {
  throw new Error("Repeated path/interval key");
}
const header = "path\tpopulation\thunk\tfork_range\tupstream_range\tmerge_range\tverdict\tevidence_scope";
const manifest = `${[header, ...rows].join("\n")}\n`;
writeFileSync(join(data, "c3-interval-manifest.tsv"), manifest);
const original = readFileSync(join(data, "ra-combined-hunk-verdicts.tsv"), "utf8");
if (manifest !== original) throw new Error("Regenerated manifest differs from the reviewed interval manifest");
const byKind = Object.fromEntries([...counts].sort());
const summary = {
  intervals: rows.length,
  verified: [...counts].reduce((total, [kind, count]) => total + (verifiedKinds.has(kind) ? count : 0), 0),
  byKind,
};
if (summary.intervals !== 7276 || summary.verified !== 6679) {
  throw new Error(`Unexpected interval totals: ${JSON.stringify(summary)}`);
}
writeFileSync(join(data, "c3-interval-counts.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
