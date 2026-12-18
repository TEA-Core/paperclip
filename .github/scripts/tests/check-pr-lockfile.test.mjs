import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkLockfile } from '../check-pr-lockfile.mjs';

const makeFiles = (filenames) => filenames.map(f => ({ filename: f, status: 'modified' }));

test('passes when lockfile is not changed', () => {
  assert.equal(checkLockfile(makeFiles(['src/foo.ts']), 'someuser', 'fix/bug').passed, true);
});

test('passes when lockfile changed by refresh bot on correct branch', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml']),
    'github-actions[bot]',
    'chore/refresh-lockfile'
  );
  assert.equal(result.passed, true);
});

// pr.yml exempts `chore/refresh-lockfile` by branch alone, so a human pushing a
// refresh there (the only option on fork branches the refresh bot never runs on)
// must not be told that pr.yml is about to hard-fail the PR.
test('passes when lockfile changed by a human on the refresh branch', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml']),
    'someuser',
    'chore/refresh-lockfile'
  );
  assert.equal(result.passed, true);
  assert.deepEqual(result.failures, []);
});

// refresh-lockfile.yml pushes `chore/refresh-lockfile-<sanitized base ref>`, so
// an exact-match exemption missed the refresh bot's own PR on every base but one.
test('passes for the refresh bot branch on a non-master base', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml']),
    'github-actions[bot]',
    'chore/refresh-lockfile-fold-tea-patches-v2026.722.0',
  );
  assert.equal(result.passed, true);
});

// A fold imports upstream's resolved lockfile wholesale; pr.yml exempts it, so
// this gate must not tell the fold author to strip the file.
test('passes when a fold sync carries the folded lockfile', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml', 'package.json']),
    'someuser',
    'fold-sync/backlog-2026-08-14',
  );
  assert.equal(result.passed, true);
  assert.deepEqual(result.failures, []);
});

test('passes for an owner-card fold stamp branch but not other SUP- branches', () => {
  const files = makeFiles(['pnpm-lock.yaml']);
  const fold = 'SUP-25754-stamp-merge-fold-upstream-through-03cf6a6e-nightly-v2026-1007-0-1315';
  assert.equal(checkLockfile(files, 'someuser', fold).passed, true);
  assert.equal(checkLockfile(files, 'someuser', 'SUP-1-fix-thing').passed, false);
  assert.equal(checkLockfile(files, 'someuser', 'x-stamp-merge-fold-y').passed, false);
});

// The delivery guard refuses `fold-sync/*` as a stamp-card branch, so a stamped
// fold lands from `land/fold-*` and needs the same exemption.
test('passes when a stamp-able land/fold- branch carries the folded lockfile', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml', 'package.json']),
    'someuser',
    'land/fold-s3c-2026-11-28',
  );
  assert.equal(result.passed, true);
  assert.deepEqual(result.failures, []);
});

test('fails when lockfile changed on a land/ branch that is not a fold', () => {
  const result = checkLockfile(makeFiles(['pnpm-lock.yaml']), 'someuser', 'land/feature-x');
  assert.equal(result.passed, false);
});

test('the dedicated refresh app has the same branch restriction as the legacy writer', () => {
  const files = makeFiles(['pnpm-lock.yaml', 'tests/runner-e2e/report-lock.patch']);
  assert.equal(checkLockfile(files, 'paperclip-lockfile-bot[bot]', 'chore/refresh-lockfile').passed, true);
  assert.equal(checkLockfile(files, 'paperclip-lockfile-bot[bot]', 'fix/other').passed, false);
  assert.equal(checkLockfile(files, 'another-app[bot]', 'chore/refresh-lockfile').passed, false);
});

test('fails when lockfile changed by regular user', () => {
  const result = checkLockfile(makeFiles(['pnpm-lock.yaml']), 'someuser', 'fix/bug');
  assert.equal(result.passed, false);
  assert.ok(result.failures[0].includes('pnpm-lock.yaml'));
});

test('fails when lockfile changed by bot on wrong branch', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml']),
    'github-actions[bot]',
    'fix/something-else'
  );
  assert.equal(result.passed, false);
});

test('passes when Dependabot changes the lockfile', () => {
  assert.equal(checkLockfile(makeFiles(['pnpm-lock.yaml', 'package.json']), 'dependabot[bot]', 'dependabot/npm_and_yarn/zod-4.6.6').passed, true);
});

test('fails when Dependabot changes the reporting-lock proof', () => {
  const result = checkLockfile(makeFiles(['pnpm-lock.yaml', 'tests/runner-e2e/report-lock.json']), 'dependabot[bot]', 'dependabot/npm_and_yarn/zod-4.6.6');
  assert.equal(result.passed, false);
  assert.ok(result.failures[0].includes('report-lock.json'));
});

test('fails when a regular user changes the reporting-lock proof', () => {
  const result = checkLockfile(makeFiles(['tests/runner-e2e/report-lock.patch']), 'someuser', 'fix/bug');
  assert.equal(result.passed, false);
  assert.ok(result.failures[0].includes('report-lock.patch'));
});

test('fails when a regular user changes a sandbox provider lockfile', () => {
  for (const file of ['scripts/typecheck-sandbox-providers/pnpm-lock.yaml', 'packages/plugins/sandbox-providers/daytona/pnpm-lock.yaml']) {
    const result = checkLockfile(makeFiles([file]), 'someuser', 'fix/bug');
    assert.equal(result.passed, false, file);
    assert.ok(result.failures[0].includes(file));
  }
});

test('passes when Dependabot changes a sandbox provider lockfile', () => {
  const files = makeFiles(['packages/plugins/sandbox-providers/daytona/package.json', 'packages/plugins/sandbox-providers/daytona/pnpm-lock.yaml']);
  assert.equal(checkLockfile(files, 'dependabot[bot]', 'dependabot/npm_and_yarn/packages/plugins/sandbox-providers/daytona/zod-4.6.6').passed, true);
});
