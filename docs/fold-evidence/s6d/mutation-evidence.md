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

## Baseline-qualified accounting

The earlier **45 detected / two equivalent / zero open** accounting is withdrawn: the prior runner treated every nonzero exit as detection. The current runner first executes a pristine named-test baseline once per suite/test selection. A red, refused, timed-out, spawned-failed or otherwise unusable baseline disqualifies the dependent rows. A mutant is **detected** only when Vitest JSON reports at least one named failed assertion. Timeout, spawn failure, refusal, non-assertion exit and invalid roster/suite outcomes remain separate and unusable.

D6 is explicitly mapped to `allows an ordinary same-agent write when the actor run belongs to another issue`: clean code permits the ordinary HTTP write, while the conjunction mutation refuses it with 409. M4 uses the named conversation-receipt suite rather than a non-test typecheck exit.

The strict closing-round rerun completed all 47 rows with green pristine baselines. [`mutation-results.json`](mutation-results.json) records every outcome and detector name: **44 detected, three source-equivalent survivors, zero unusable outcomes, and zero open survivors**. The focused result validator also requires D6's new test name and rejects any other accounting.

- `B7-inbox-redundant-deps`: selected suite green; source-equivalent because memoized `queryKey` already changes with company/user identity, while `active` and `client` remain dependencies.
- `E1-websocket-origin-direction`: selected suite green; source-equivalent because the preceding check rejects nonmissing untrusted origins, the retained later check rejects missing origins, and trusted origins pass both forms.
- `M4-receipt-remove-created-by-agent`: named receipt baseline and mutation green; source-equivalent because the extra selected field is absent from the authorized conversation type and has no consumer in the service.
- The G2 cycle candidate has a real embedded-PostgreSQL cycle detector; only its closing-round named assertion result counts in the new accounting.

The six automatic-history Retry cases in `server/src/__tests__/task-retry-automatic-history.test.ts` reconcile the changed Retry outcomes with real PostgreSQL and a listening loopback endpoint. They are additional regression coverage, not extra mutation-roster rows or claimed equivalents.
