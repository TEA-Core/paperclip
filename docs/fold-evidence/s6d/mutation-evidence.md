# Fold slice 6d mutation evidence

The fixed pre-result roster is [`mutation-roster.json`](mutation-roster.json): 47 explicit one-line or one-block mutations across hand-integrated cache, identity, authorization, WebSocket, recovery, pause-hold, interaction, query-projection and adapter filesystem logic. [`mutation-runner.mjs`](mutation-runner.mjs) is the harness that executed that roster; its path overrides are environment variables only and do not change mutation or test selection semantics.

## Reproduction

Use a disposable checkout. The runner writes one mutant at a time and restores the original bytes in `finally`, but an interrupted process can leave the checkout modified. Do not point it at a live worktree.

```sh
git clone --no-hardlinks . /tmp/paperclip-s6d-mutation
evidence="$(mktemp -d)"
cp docs/fold-evidence/s6d/mutation-roster.json "$evidence/mutation-roster.json"
docker run --rm --cpus=4 --memory=8g \
  -v /tmp/paperclip-s6d-mutation:/work \
  -v "$evidence:/evidence" \
  node:24.22.3-trixie \
  bash -lc 'corepack enable && pnpm --dir /work install --frozen-lockfile && node /evidence/mutation-runner.mjs'
```

The harness serializes all 47 mutants in that one container, writes one log per mutant, and writes `mutation-results/results.json` after every case. `ONLY=<id>` selects exactly one roster row; `RESULTS_DIR=<name>` selects a separate output directory. `REPO_ROOT`, `EVIDENCE_ROOT`, and `PNPM_BIN` override the default `/work`, `/evidence`, and `pnpm` locations. Each test command has a 300-second timeout and uses one Vitest worker.

The database-backed cases require the embedded-PostgreSQL prerequisites used by the server test suite. Dependency installation and any required binary download are setup, not green test evidence.

## Observed accounting

- **47 tried; 45 detected; two equivalent; zero open survivors.**
- `B7-inbox-redundant-deps` is equivalent for same-identity, account/company switch, switchback and inactive/active inputs: `queryKey` already contains company/user identity, while `active` and `client` remain dependencies.
- `E1-websocket-origin-direction` is equivalent for missing, untrusted and trusted origins: both forms reject missing and untrusted origins and admit trusted origins.
- `G2-pause-list-remove-cycle-guard` initially survived. A real embedded-PostgreSQL cycle detector was added; its service suite passed 8/8 and the focused mutant rerun detected G2. The final 45/two accounting includes that closure.
- Exit 1 from an expected assertion is detection. Harness failures, invalid roster matches and timeouts are not counted as detections.

The six automatic-history Retry cases in `server/src/__tests__/task-retry-automatic-history.test.ts` reconcile the changed Retry outcomes with real PostgreSQL and a listening loopback endpoint. They are additional regression coverage, not extra mutation-roster rows or claimed equivalents.
