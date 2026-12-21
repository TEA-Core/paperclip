# C4 fork-invariant roster

Each file ran in its own Vitest invocation with `--maxWorkers 1` under Node
24.22.3, four CPUs and capped memory. Exact trees:

- Base: `a65f0dc43c85e8f89b2dc7ba58b4affb0e28c0d4`.
- New code head: `0da8bee3deb18333b2e9fd240dffbc1bb5f23a16`.

| Test file | Base pass | Head pass | Failed | Skipped |
| --- | ---: | ---: | ---: | ---: |
| `server/src/__tests__/recovery-sweep-isolation-coverage.test.ts` | 43 | 43 | 0 | 0 |
| `server/src/__tests__/recovery-sweep-isolation-lookalikes.test.ts` | 28 | 28 | 0 | 0 |
| `server/src/__tests__/recovery-sweep-log-hygiene.test.ts` | 25 | 25 | 0 | 0 |
| `server/src/__tests__/recovery-sweep-wake-candidacy.test.ts` | 5 | 5 | 0 | 0 |
| `server/src/__tests__/release-assurance-policy.test.ts` | 11 | 11 | 0 | 0 |
| `server/src/__tests__/release-assurance.test.ts` | 37 | 37 | 0 | 0 |
| `server/src/services/done-transition-guard.test.ts` | 877 | 877 | 0 | 0 |
| `server/src/services/done-transition-guard-branch-absent-repeat.test.ts` | 29 | 29 | 0 | 0 |
| `server/src/services/done-transition-guard-ladder-refusal-repeat.test.ts` | 19 | 19 | 0 | 0 |
| `server/src/services/done-transition-guard-legacy-worktree-probes.test.ts` | 31 | 31 | 0 | 0 |
| `server/src/services/laddered-child-eligibility.test.ts` | 12 | 12 | 0 | 0 |
| `server/src/services/adr072-close-ladder-escalation-sweep.test.ts` | 23 | 23 | 0 | 0 |
| **Total, 12 files** | **1,140** | **1,140** | **0** | **0** |

The fork-added summary workspace test is absent at the faithful carry and has
no roster row. The evidence-only amendment adds this table and the folder
index. It does not change any roster test or production blob from the tested
new code head.

Regenerate one row with the same selection at either tree:

```sh
pnpm exec vitest run --project @paperclipai/server --maxWorkers 1 <test-file>
```

Run all 12 rows separately; do not infer a file's result from an aggregate or
an interrupted run.
