import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishRefresh } from '../lockfile-refresh-pr.mjs';

const repository = 'paperclipai/paperclip';
const prepared = 'a'.repeat(40);
const previous = 'b'.repeat(40);
const branch = 'refs/heads/chore/refresh-lockfile';
const url = 'https://github.com/paperclipai/paperclip/pull/123';
const pull = (overrides = {}) => ({ url, author: { login: 'paperclip-lockfile-bot[bot]' },
  headRepositoryOwner: { login: 'paperclipai' }, isCrossRepository: false, headRefOid: previous,
  autoMergeRequest: { enabledAt: '2020-01-01' }, ...overrides });
const apiPull = (pr) => ({ html_url: pr.url, user: pr.author, auto_merge: pr.autoMergeRequest,
  head: { ref: 'chore/refresh-lockfile', sha: pr.headRefOid, repo: { full_name: `${pr.headRepositoryOwner.login}/paperclip` } },
  base: { ref: 'master', repo: { full_name: repository } } });

function fixture({ prs = [], remoteHead = prs[0]?.headRefOid ?? '', changed = false,
  files = [{ path: 'pnpm-lock.yaml' }], changedFiles = files.length, snapshotHead = remoteHead,
  diffStatus = 1, pushError, createdUrl = url } = {}) {
  const calls = [];
  const gh = (args) => {
    calls.push(['gh', ...args]);
    if (args[0] === 'api') return JSON.stringify([prs.map(apiPull)]);
    if (args[1] === 'view') return JSON.stringify({ headRefOid: snapshotHead, files, changedFiles });
    if (args[1] === 'create') return createdUrl;
    return '';
  };
  const git = (args) => {
    calls.push(['git', ...args]);
    if (args[0] === 'rev-parse') return prepared;
    if (args[0] === 'ls-remote') return remoteHead ? `${remoteHead}\t${branch}` : '';
    if (args[0] === 'diff' && changed) throw Object.assign(new Error('diff'), { status: diffStatus });
    if (args[0] === 'push' && pushError) throw pushError;
    return '';
  };
  return { calls, run: (overrides = {}) => publishRefresh({ repository, headSha: prepared, baseRef: 'master',
    bodyFile: '/body.md', gh, git, ...overrides }) };
}

test('publishes a new refresh with a branch lease and leaves merging to the age gate', () => {
  const f = fixture();
  assert.deepEqual(f.run(), { prUrl: url, headSha: prepared, reused: false });
  assert.deepEqual(f.calls.find((args) => args[1] === 'push'),
    ['git', 'push', `--force-with-lease=${branch}:`, 'origin', `${prepared}:${branch}`]);
  assert.equal(f.calls.some((args) => args[0] === 'gh' && args[2] === 'merge'), false);
});

test('preserves running CI when a later master push produces the same refresh files', () => {
  const f = fixture({ prs: [pull()] });
  assert.deepEqual(f.run(), { prUrl: url, headSha: previous, reused: true });
  assert.equal(f.calls.some((args) => args[1] === 'push'), false);
  assert.ok(f.calls.some((args) => args.includes('--disable-auto')));
});

test('disables a prior auto-merge before replacing its head, then guards the observed branch', () => {
  const f = fixture({ prs: [pull()], changed: true });
  assert.equal(f.run().headSha, prepared);
  const disable = f.calls.findIndex((args) => args.includes('--disable-auto'));
  const push = f.calls.findIndex((args) => args[1] === 'push');
  assert.ok(disable >= 0 && disable < push);
  assert.ok(f.calls[push].includes(`--force-with-lease=${branch}:${previous}`));
});

test('stops an obsolete auto-merge when master no longer needs a refresh', () => {
  const f = fixture({ prs: [pull()] });
  assert.deepEqual(f.run({ headSha: '' }), { prUrl: '', headSha: '', reused: false });
  assert.equal(f.calls.some((args) => args[0] === 'git'), false);
  assert.ok(f.calls.some((args) => args.includes('--disable-auto')));
});

test('a fork with the same branch name is not reused or modified', () => {
  const f = fixture({ prs: [pull({ isCrossRepository: true, headRepositoryOwner: { login: 'someone' } })], remoteHead: '' });
  assert.equal(f.run().reused, false);
  assert.ok(f.calls.some((args) => args[0] === 'gh' && args[2] === 'create'));
  assert.equal(f.calls.some((args) => args.includes('--disable-auto')), false);
});

test('replaces an identical legacy PR once so App-authenticated creation starts CI', () => {
  const createdUrl = 'https://github.com/paperclipai/paperclip/pull/124';
  for (const headRefOid of [previous, prepared]) {
    const f = fixture({ prs: [pull({ author: { login: 'github-actions[bot]' }, autoMergeRequest: null, headRefOid })], createdUrl });
    assert.deepEqual(f.run(), { prUrl: createdUrl, headSha: prepared, reused: false });
    const close = f.calls.findIndex((args) => args[0] === 'gh' && args[2] === 'close');
    const push = f.calls.findIndex((args) => args[0] === 'git' && args[1] === 'push');
    const create = f.calls.findIndex((args) => args[0] === 'gh' && args[2] === 'create');
    assert.ok(close >= 0 && close < push && push < create);
    assert.equal(f.calls[close][3], url);
    assert.equal(f.calls.some((args) => args[0] === 'gh' && args[2] === 'edit'), false);
  }
});

test('a legacy PR with no remaining refresh has its auto-merge disabled without replacement', () => {
  const f = fixture({ prs: [pull({ author: { login: 'github-actions[bot]' } })] });
  assert.equal(f.run({ headSha: '' }).prUrl, '');
  assert.ok(f.calls.some((args) => args.includes('--disable-auto')));
  assert.equal(f.calls.some((args) => args[0] === 'gh' && ['close', 'create'].includes(args[2])), false);
});

test('does not take over another author or ambiguous refresh pull requests', () => {
  for (const prs of [[pull({ author: { login: 'someone' } })], [pull(), pull()]]) {
    const f = fixture({ prs });
    assert.throws(() => f.run(), /unexpected author|More than one/);
    assert.equal(f.calls.length, 1);
  }
});

test('rejects extra or incomplete file evidence rather than reusing an altered refresh', () => {
  for (const author of ['paperclip-lockfile-bot[bot]', 'github-actions[bot]']) {
    for (const extra of [{ files: [{ path: 'server/src/index.ts' }] }, { changedFiles: 101 }]) {
      const f = fixture({ prs: [pull({ author: { login: author } })], ...extra });
      assert.throws(() => f.run(), /unexpected files/);
      assert.equal(f.calls.some((args) => args[1] === 'push' || args[2] === 'close'), false);
    }
  }
});

test('a moved branch, changed inspection, or failed comparison cannot publish', () => {
  for (const extra of [
    { remoteHead: prepared }, { snapshotHead: prepared }, { changed: true, diffStatus: 128 },
  ]) {
    const f = fixture({ prs: [pull()], ...extra });
    assert.throws(() => f.run(), /changed|diff/);
    assert.equal(f.calls.some((args) => args[1] === 'push'), false);
  }
});

test('a lease failure cannot create or edit a PR', () => {
  const f = fixture({ pushError: new Error('stale lease') });
  assert.throws(() => f.run(), /stale lease/);
  assert.equal(f.calls.some((args) => args[0] === 'gh' && ['create', 'edit'].includes(args[2])), false);
});

test('real git reuses identical files across different base commits and pushes changed lock content', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'refresh-publish-'));
  try {
    const checkout = path.join(root, 'checkout');
    const remote = path.join(root, 'remote.git');
    mkdirSync(checkout);
    const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const commit = (message) => {
      git('add', '.');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    git('init', '--bare', '-q', remote);
    git('remote', 'add', 'origin', remote);
    writeFileSync(path.join(checkout, 'pnpm-lock.yaml'), 'old\n');
    const base = commit('base');
    writeFileSync(path.join(checkout, 'pnpm-lock.yaml'), 'new\n');
    const oldHead = commit('refresh');
    git('push', '-q', 'origin', `HEAD:${branch}`);
    git('checkout', '-q', '--detach', base);
    writeFileSync(path.join(checkout, 'README.md'), 'advanced master\n');
    commit('master advance');
    writeFileSync(path.join(checkout, 'pnpm-lock.yaml'), 'new\n');
    const newHead = commit('same refresh');
    const execute = (headSha) => publishRefresh({ repository, headSha, bodyFile: '/body.md', baseRef: 'master', gh: (args) => {
      if (args[1] === 'view') return JSON.stringify({ headRefOid: oldHead, changedFiles: 1, files: [{ path: 'pnpm-lock.yaml' }] });
      return args[0] === 'api' ? JSON.stringify([[apiPull(pull({ headRefOid: oldHead }))]]) : '';
    }, git: (args) => git(...args) });
    assert.equal(execute(newHead).headSha, oldHead);
    assert.equal(git('ls-remote', 'origin', branch).split(/\s+/)[0], oldHead);
    writeFileSync(path.join(checkout, 'pnpm-lock.yaml'), 'newer\n');
    const changedHead = commit('changed refresh');
    assert.equal(execute(changedHead).headSha, changedHead);
    assert.equal(git('ls-remote', 'origin', branch).split(/\s+/)[0], changedHead);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('targets the literal fold base branch the workflow ran on', () => {
  const f = fixture();
  assert.deepEqual(f.run({ baseRef: 'fold/tea-patches-v2026.722.0' }), { prUrl: url, headSha: prepared, reused: false });
  assert.ok(f.calls.some((args) => args.includes('base=fold/tea-patches-v2026.722.0')));
  const create = f.calls.find((args) => args[0] === 'gh' && args[2] === 'create');
  assert.equal(create[create.indexOf('--base') + 1], 'fold/tea-patches-v2026.722.0');
});

test('rejects an invalid refresh base branch', () => {
  const f = fixture();
  assert.throws(() => f.run({ baseRef: '--bad' }), /Invalid refresh base branch/);
});

// Drive the real CLI entry point with stub `gh`/`git` executables, so the
// GITHUB_REF_NAME -> baseRef handoff (not just the function argument) is pinned.
function runPublisherCli({ existing, ref }) {
  const root = mkdtempSync(path.join(tmpdir(), 'refresh-publish-cli-'));
  try {
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    const log = path.join(root, 'calls.jsonl');
    const ghStub = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(['gh', ...args]) + String.fromCharCode(10));
const repo = process.env.GITHUB_REPOSITORY;
const prev = 'b'.repeat(40);
const pr = { html_url: 'https://github.com/TEA-Core/paperclip/pull/123', user: { login: 'paperclip-lockfile-bot[bot]' }, auto_merge: null,
  head: { ref: 'chore/refresh-lockfile', sha: prev, repo: { full_name: repo } },
  base: { ref: process.env.GITHUB_REF_NAME, repo: { full_name: repo } } };
if (args[0] === 'api') process.stdout.write(JSON.stringify([process.env.STUB_EXISTING === '1' ? [pr] : []]));
else if (args[0] === 'pr' && args[1] === 'view') process.stdout.write(JSON.stringify({ headRefOid: prev, changedFiles: 1, files: [{ path: 'pnpm-lock.yaml' }] }));
else if (args[0] === 'pr' && args[1] === 'create') process.stdout.write('https://github.com/TEA-Core/paperclip/pull/124');
`;
    const gitStub = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
while (args[0] === '-c') args.splice(0, 2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(['git', ...args]) + String.fromCharCode(10));
if (args[0] === 'rev-parse') process.stdout.write('a'.repeat(40));
else if (args[0] === 'ls-remote' && process.env.STUB_EXISTING === '1') process.stdout.write('b'.repeat(40) + '\trefs/heads/chore/refresh-lockfile');
`;
    writeFileSync(path.join(bin, 'gh'), ghStub);
    writeFileSync(path.join(bin, 'git'), gitStub);
    chmodSync(path.join(bin, 'gh'), 0o755);
    chmodSync(path.join(bin, 'git'), 0o755);
    const output = path.join(root, 'github-output.txt');
    writeFileSync(output, '');
    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lockfile-refresh-pr.mjs');
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, STUB_EXISTING: existing ? '1' : '0',
      GITHUB_REPOSITORY: 'TEA-Core/paperclip',
      PREPARED_HEAD_SHA: 'a'.repeat(40), RUNNER_TEMP: root, GITHUB_OUTPUT: output };
    if (ref) env.GITHUB_REF_NAME = ref; else delete env.GITHUB_REF_NAME;
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8', env });
    let calls = [];
    try {
      calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    } catch { /* a missing-branch failure happens before any stub runs */ }
    return { result, output: readFileSync(output, 'utf8'), calls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// One table for every branch shape the CLI must handle, including a
// plus-bearing name and the missing-branch failure.
const CLI_BASE_CASES = [
  { ref: 'master' },
  { ref: 'fold/tea-patches-v2026.722.0' },
  { ref: 'fold/release+stable' },
  { ref: '--bad' },
  { ref: null },
];

test('CLI publisher uses the base branch from GITHUB_REF_NAME', () => {
  for (const { ref } of CLI_BASE_CASES) {
    if (!ref || ref.startsWith('-')) {
      const { result, calls } = runPublisherCli({ existing: true, ref });
      assert.notEqual(result.status, 0, 'a missing base branch must fail');
      assert.match(result.stderr, /GITHUB_REF_NAME must name the refresh base branch/);
      assert.equal(calls.length, 0, 'a missing base branch must fail before any gh or git call');
      continue;
    }
    const reused = runPublisherCli({ existing: true, ref });
    assert.equal(reused.result.status, 0, reused.result.stderr);
    assert.match(reused.output, /^pr_url=https:\/\/github\.com\/TEA-Core\/paperclip\/pull\/123$/m);
    assert.match(reused.output, /^reused=true$/m);
    assert.ok(reused.calls.some((args) => args.includes(`base=${ref}`)), `lookup must use base ${ref}`);
    assert.equal(reused.calls.some((args) => args[0] === 'git' && args[1] === 'push'), false, 'reuse must not push a new head');
    assert.equal(reused.calls.some((args) => args[0] === 'gh' && args[2] === 'create'), false, 'reuse must not create another request');

    const created = runPublisherCli({ existing: false, ref });
    assert.equal(created.result.status, 0, created.result.stderr);
    assert.match(created.output, /^pr_url=https:\/\/github\.com\/TEA-Core\/paperclip\/pull\/124$/m);
    const create = created.calls.find((args) => args[0] === 'gh' && args[2] === 'create');
    assert.ok(create, 'a new refresh request must be created');
    assert.equal(create[create.indexOf('--base') + 1], ref, `creation must use base ${ref}`);
  }
});
