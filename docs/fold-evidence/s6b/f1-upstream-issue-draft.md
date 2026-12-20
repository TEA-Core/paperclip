# Upstream issue draft — not posted

## Title

Commit timing assertion changes at 0338fba68c when agent runtime reads switch to KEY SHARE

## Affected test

`server/src/services/native-runtime/external-chat-wait.integration.test.ts`

Case: `serializes an actual connection disable against the final status committer proof`.

## Reproduction

Run each revision in a clean checkout with its own dependencies. The test uses embedded PostgreSQL.

```sh
git clone https://github.com/paperclipai/paperclip.git
cd paperclip
git checkout 8e7bc46db252782221a4d9326f16d77da8aae860
corepack pnpm install --frozen-lockfile
node scripts/ensure-workspace-package-links.mjs
node scripts/ensure-plugin-build-deps.mjs
corepack pnpm exec vitest run \
  --project @paperclipai/server \
  --maxWorkers 1 \
  --reporter=default \
  server/src/services/native-runtime/external-chat-wait.integration.test.ts \
  -t 'serializes an actual connection disable against the final status committer proof'
```

Repeat the same commands after:

```sh
git checkout 0338fba68c03c4cf4b8521408ea5361d1be4f723
```

For a constrained local run, use Node 24.22.3, no more than four CPUs, and an explicit memory limit. Run one instance at a time.

## Observed and expected results

- Parent `8e7bc46db252782221a4d9326f16d77da8aae860`: the selected case passes.
- Commit `0338fba68c03c4cf4b8521408ea5361d1be4f723`: the selected case fails because `expect(serialized).toBe(true)` receives `false`.
- Expected: the final-status proof reads while the actual connection-disable writer is still waiting for the final status committer.
- Observed at the first-red commit: the writer can finish before the proof reads its lock wait, so the timing assertion observes no serialization.

The case has a normal completed Vitest result. This is not a timeout, an import failure, or a skipped test.

## Mechanism and counterfactuals

Commit `0338fba68c` adds `packages/db/src/migrations/0535_agent_runtime_key_share_locks.sql`. Its runtime-invalidation reads on `agents` use `FOR KEY SHARE` instead of `FOR NO KEY UPDATE`. The commit also adds a per-agent advisory lock.

Two isolated variants at `0338fba68c` distinguish those changes:

1. Restore `FOR NO KEY UPDATE` and retain the new advisory lock: the unchanged selected case passes.
2. Retain `FOR KEY SHARE` and remove only the new advisory lock: the unchanged selected case fails with the same assertion.

The `FOR KEY SHARE` row-lock mode is therefore the measured timing boundary. It permits the connection-disable writer's non-key agent update to proceed concurrently with runtime invalidation. The writer can commit before the test samples the lock-wait state. The added advisory lock does not restore the former observation order.

This report identifies a test-timing change. It does not claim a production lock-safety defect or prescribe a production lock-mode change.
