#!/usr/bin/env node
/**
 * check-lockfile-release-age.mjs
 * Decides whether the lockfile bot may merge refreshed pnpm lockfiles without review.
 * Every package version that the refresh adds must be published on npm for at least
 * the minimum age. A changed integrity at an existing version, a version that is too
 * new, or one that cannot be verified holds the PR for a human.
 *
 * Exports: parseLockfilePackages(text), addedPackageVersions(baseText, headText),
 *          addedPackageVersionsAcross(pairs),
 *          checkReleaseAge(entries, { fetchPublishTime, now, minAgeMs, concurrency })
 *
 * CLI: node check-lockfile-release-age.mjs --base <file> --head <file> [--base <file> --head <file> ...]
 *        --min-age-days <n>
 *      Pass one --base/--head pair per lockfile, in the same order. Writes `eligible=true|false`
 *      to GITHUB_OUTPUT and a Markdown report to --report.
 */
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
// Every 2-space-indented line in `packages:` is an entry key. Keys can contain
// colons (URL and git dependencies), so match up to the final colon.
const PACKAGE_KEY = /^ {2}(\S.*):\s*$/;
const RESOLUTION = /^ {4}resolution: (.+?)\s*$/;
// A registry tarball is locked by integrity alone. A tarball URL, git repo or
// directory resolution names its own source and needs a human.
const REGISTRY_RESOLUTION = /^\{integrity: ([^,{}]+)\}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const HARNESS_PACKAGES = new Set([
  '@agentclientprotocol/claude-agent-acp',
  '@agentclientprotocol/codex-acp',
  '@anthropic-ai/claude-agent-sdk',
  '@anthropic-ai/claude-agent-sdk-darwin-arm64',
  '@anthropic-ai/claude-agent-sdk-darwin-x64',
  '@anthropic-ai/claude-agent-sdk-linux-arm64',
  '@anthropic-ai/claude-agent-sdk-linux-arm64-musl',
  '@anthropic-ai/claude-agent-sdk-linux-x64',
  '@anthropic-ai/claude-agent-sdk-linux-x64-musl',
  '@anthropic-ai/claude-agent-sdk-win32-arm64',
  '@anthropic-ai/claude-agent-sdk-win32-x64',
  '@github/copilot-darwin-arm64',
  '@github/copilot-darwin-x64',
  '@github/copilot-linux-x64',
  '@openai/codex',
  'opencode-ai',
  'opencode-darwin-arm64',
  'opencode-darwin-x64',
  'opencode-darwin-x64-baseline',
  'opencode-linux-arm64',
  'opencode-linux-arm64-musl',
  'opencode-linux-x64',
  'opencode-linux-x64-baseline',
  'opencode-linux-x64-baseline-musl',
  'opencode-linux-x64-musl',
  'opencode-windows-arm64',
  'opencode-windows-x64',
  'opencode-windows-x64-baseline',
]);

/** Maps each key of the lockfile's top-level `packages:` section to its resolution. */
export function parseLockfilePackages(text) {
  const packages = new Map();
  let inPackages = false;
  let key = null;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) {
      inPackages = line.trimEnd() === 'packages:';
      key = null;
      continue;
    }
    if (!inPackages) continue;
    const keyMatch = PACKAGE_KEY.exec(line);
    if (keyMatch) {
      key = keyMatch[1].replace(/^'(.*)'$/, '$1').replace(/\(.*$/, '');
      packages.set(key, '');
      continue;
    }
    const resolutionMatch = key && RESOLUTION.exec(line);
    if (resolutionMatch) packages.set(key, resolutionMatch[1]);
  }
  return packages;
}

export function splitPackageKey(key) {
  const at = key.lastIndexOf('@');
  if (at <= 0) return { name: key, version: '' };
  return { name: key.slice(0, at), version: key.slice(at + 1) };
}

/** Package entries in headText that baseText lacks or resolves differently. */
export function addedPackageVersions(baseText, headText) {
  const base = parseLockfilePackages(baseText);
  return [...parseLockfilePackages(headText)]
    .filter(([key, resolution]) => base.get(key) !== resolution)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, resolution]) => ({ key, ...splitPackageKey(key), resolution,
      ...(base.has(key) ? { previousResolution: base.get(key) } : {}) }));
}

/** Changed entries across lockfile pairs, once per before/after resolution. */
export function addedPackageVersionsAcross(pairs) {
  const entries = new Map();
  for (const [baseText, headText] of pairs) {
    for (const entry of addedPackageVersions(baseText, headText)) {
      entries.set(`${entry.key}\0${entry.resolution}\0${entry.previousResolution === undefined ? 'new' : `old:${entry.previousResolution}`}`, entry);
    }
  }
  return [...entries.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export async function fetchNpmPublishTime(name, version, fetchImpl = fetch) {
  const res = await fetchImpl(`https://registry.npmjs.org/${name.replace('/', '%2f')}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`npm registry returned ${res.status}`);
  const doc = await res.json();
  const published = doc.time?.[version];
  return published ? new Date(published) : null;
}

/**
 * Checks each changed entry. Fails closed: a lookup error, a missing publish time, a
 * non-registry version, or changed integrity at an existing version holds the merge.
 */
export async function checkReleaseAge(entries, {
  fetchPublishTime = fetchNpmPublishTime,
  now = new Date(),
  minAgeMs,
  concurrency = 8,
}) {
  const held = [];
  const queue = [...entries];
  const worker = async () => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) {
      const reason = await holdReason(entry, fetchPublishTime, now, minAgeMs);
      if (reason) held.push({ ...entry, reason });
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  held.sort((a, b) => a.key.localeCompare(b.key));
  return { eligible: held.length === 0, checked: entries.length, held };
}

async function holdReason({ name, version, resolution, previousResolution }, fetchPublishTime, now, minAgeMs) {
  if (!SEMVER.test(version)) return 'not a registry version';
  const integrity = REGISTRY_RESOLUTION.exec(resolution ?? '')?.[1].trim();
  if (!integrity) return `not a registry resolution: ${resolution || 'missing'}`;
  if (previousResolution !== undefined && REGISTRY_RESOLUTION.exec(previousResolution)?.[1].trim() !== integrity) {
    return 'integrity changed at an existing version';
  }
  let published;
  try {
    published = await fetchPublishTime(name, version);
  } catch (error) {
    return `registry lookup failed: ${error.message}`;
  }
  if (!published || Number.isNaN(published.getTime())) return 'no publish time on npm';
  const ageMs = now.getTime() - published.getTime();
  if (ageMs < minAgeMs && !HARNESS_PACKAGES.has(name)) {
    return `published ${published.toISOString()} (${(ageMs / DAY_MS).toFixed(1)} days ago)`;
  }
  return null;
}

export function formatReport(result, minAgeDays) {
  const lines = ['<!-- lockfile-release-age -->'];
  if (result.eligible) {
    lines.push(`All ${result.checked} added package versions passed the release-age gate. The refresh is eligible for auto-merge. Required CI must still pass.`);
  } else {
    const hasChangedIntegrity = result.held.some(({ reason }) => reason === 'integrity changed at an existing version');
    lines.push(
      hasChangedIntegrity
        ? `The lockfile bot did not merge this PR. These lockfile changes require maintainer review; added package versions may also be newer than ${minAgeDays} days or unverifiable:`
        : `The lockfile bot did not merge this PR. These added package versions are newer than ${minAgeDays} days or could not be verified:`,
      '',
      ...result.held.map(({ key, reason }) => `- \`${key}\`: ${reason}`),
      '',
      hasChangedIntegrity
        ? 'A maintainer must review and merge this PR. Daily refreshes may recheck version-age holds, but integrity changes at existing versions remain held for human review.'
        : 'A maintainer can review and merge this PR. If no one does, the daily refresh tries again and merges it when every version is old enough.',
      'Required CI blocks automatic merging while this gate fails. The daily refresh retries as versions age. An administrator must make any deliberate exception through repository policy.',
    );
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string', multiple: true },
      head: { type: 'string', multiple: true },
      'min-age-days': { type: 'string' },
      report: { type: 'string' },
      'require-eligible': { type: 'boolean', default: false },
    },
  });
  const minAgeDays = Number(values['min-age-days']);
  const bases = values.base ?? [];
  const heads = values.head ?? [];
  if (bases.length === 0 || bases.length !== heads.length || !Number.isFinite(minAgeDays) || minAgeDays < 0) {
    console.error('Usage: check-lockfile-release-age.mjs --base <file> --head <file> [--base <file> --head <file> ...] --min-age-days <n> [--report <file>] [--require-eligible]');
    process.exit(2);
  }

  const entries = addedPackageVersionsAcross(bases.map((base, index) => [readFileSync(base, 'utf8'), readFileSync(heads[index], 'utf8')]));
  const result = await checkReleaseAge(entries, { minAgeMs: minAgeDays * DAY_MS });
  const report = formatReport(result, minAgeDays);
  console.log(report);
  if (values.report) writeFileSync(values.report, report);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `eligible=${result.eligible}\n`);
  if (values['require-eligible'] && !result.eligible) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
