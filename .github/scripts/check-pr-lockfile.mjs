#!/usr/bin/env node
/**
 * check-pr-lockfile.mjs
 * Advisory check that lock content was not edited by hand. `pr-trusted.yml` enforces the
 * same rule with `lockfile-trust.mjs`, which also verifies Dependabot commit signatures.
 * Export: checkLockfile(files, prAuthor, prBranch) → { passed, failures }
 */
import { fileURLToPath } from 'node:url';
import { DEPENDABOT_LOGIN, isRefreshPrAuthor, LOCKFILES, REPORT_LOCK_FILES } from './lockfile-trust.mjs';

// Mirrors the `Block manual lockfile edits` step in pr.yml, which is the gate
// that actually enforces this policy and exempts branches by name alone. Keying
// off the author too made this gate reject a human-pushed lockfile refresh on
// the refresh branch while quoting pr.yml as the reason — advice pr.yml itself
// contradicts. Fork branches deploy from a ref the refresh bot never runs on, so
// those refreshes have to be pushed by hand. The prefixes match pr.yml's
// `startsWith` checks: refresh-lockfile.yml pushes
// `chore/refresh-lockfile-<sanitized base ref>`, not the bare branch name.
const REFRESH_BRANCH_PREFIX = 'chore/refresh-lockfile';
// A fold sync imports upstream's resolved lockfile wholesale rather than
// hand-editing resolutions, and pr.yml exempts it for that reason: the folded
// manifests name packages the pre-fold lockfile has never heard of, so a tree
// without the folded lockfile cannot satisfy the Dockerfile's frozen install.
// Advising a fold author to drop the file is advice pr.yml no longer agrees with.
const FOLD_SYNC_BRANCH_PREFIX = 'fold-sync/';
// `land/fold-` is the same fold on the branch name the delivery guard accepts
// (it refuses the protected `fold-sync/` prefix, so only this one can be
// stamped). pr.yml exempts each fold branch shape; so must this mirror.
const FOLD_LAND_BRANCH_PREFIX = 'land/fold-';
// An owner-card fold stamp branch (`SUP-<n>-stamp-merge-fold-...`) is the same
// fold again: the final-delivery preflight requires the delivery PR to come
// from the stamp card's own branch. Both the prefix and the infix are required.
const OWNER_CARD_PREFIX = 'SUP-';
const OWNER_CARD_FOLD_INFIX = '-stamp-merge-fold-';

export function checkLockfile(files, prAuthor, prBranch) {
  const changed = files.map(f => f.filename);
  const lockfilesChanged = changed.filter(f => LOCKFILES.includes(f));
  const proofChanged = changed.filter(f => REPORT_LOCK_FILES.includes(f));
  if (lockfilesChanged.length === 0 && proofChanged.length === 0) return { passed: true, failures: [] };

  const isRefreshBranch = prBranch.startsWith(REFRESH_BRANCH_PREFIX);
  if (isRefreshPrAuthor(prAuthor) && isRefreshBranch) return { passed: true, failures: [] };
  if (prAuthor === DEPENDABOT_LOGIN && proofChanged.length === 0) return { passed: true, failures: [] };

  const exempt =
    (isRefreshBranch && !prAuthor.endsWith('[bot]')) ||
    prBranch.startsWith(FOLD_SYNC_BRANCH_PREFIX) ||
    prBranch.startsWith(FOLD_LAND_BRANCH_PREFIX) ||
    (prBranch.startsWith(OWNER_CARD_PREFIX) && prBranch.includes(OWNER_CARD_FOLD_INFIX));

  const edited = [...lockfilesChanged, ...proofChanged].map(f => `\`${f}\``).join(', ');
  return {
    passed: exempt,
    failures: exempt ? [] : [
      `You have changes to ${edited} — \`pr.yml\` will hard-fail this PR because only the lockfile refresh workflow and Dependabot may change lock content. ` +
      'To fix: run `pnpm install` locally, exclude the lockfile from your commit, push again. ' +
      'The refresh bot regenerates every managed lockfile after your PR merges.',
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = JSON.parse(process.env.PR_FILES ?? '[]');
  const result = checkLockfile(files, process.env.PR_AUTHOR ?? '', process.env.PR_BRANCH ?? '');
  console.log(JSON.stringify(result));
  process.exit(result.passed ? 0 : 1);
}
