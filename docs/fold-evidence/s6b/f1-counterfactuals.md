# F1 committer timing counterfactuals

The maintained case is `serializes an actual connection disable against the
final status committer proof` in
`server/src/services/native-runtime/external-chat-wait.integration.test.ts`.
All runs used real PostgreSQL in disposable archives, Node 24.22.3, four CPUs
and capped memory. No runtime lock or migration 0570 was edited in the PR.

## Unmodified assertion: first-red boundary

| Exact tree or scratch-only counterfactual | Result |
| --- | --- |
| Fold base `a65f0dc43c85e8f89b2dc7ba58b4affb0e28c0d4` | PASS; writer waited on the committer |
| Head `5c76aaf0ce799f7257d7c3f085506d6d61b492eb` | FAIL only at `expect(serialized).toBe(true)`; writer completed before a lock wait was observed |
| Upstream parent `8e7bc46db252782221a4d9326f16d77da8aae860` | PASS |
| Upstream child `0338fba68c03c4cf4b8521408ea5361d1be4f723` | FAIL at the same assertion |
| Child with `FOR NO KEY UPDATE` restored and advisory lock retained | PASS |
| Child with KEY SHARE retained and only the advisory lock removed | FAIL at the same assertion |

Upstream migration 0535, restamped as fork 0570, changes agent runtime reads
from `FOR NO KEY UPDATE` to `FOR KEY SHARE`. The counterfactuals isolate that
row-lock mode as the timing boundary; the added advisory lock does not restore
the former observation order. This is not evidence of a fold-created production
lock defect.

## Approved test-observation update

The PR makes a test-observation-only deviation from upstream's test. It records
whether the normal writer completed before the committer's lock-wait read and
accepts either that observation or the original blocked-writer observation. The
blocker-PID assertion still runs whenever the writer waits. Final `in_review`,
disabled-connection and zero-wakeup assertions are unchanged. The assertion
does not use post-`await writer` state.

With that update, the selected case passes at all six rows: base, head, upstream
parent, upstream child, restored NO KEY UPDATE, and KEY SHARE without the
advisory lock. As a wrong-outcome control, replacing the connection-disable
writer with an immediately resolved promise still fails the final
`enabled: false` assertion. The updated test is therefore not vacuous.

The related upstream report remains unposted:
[`f1-upstream-issue-draft.md`](f1-upstream-issue-draft.md).

## Full-file floor and shared pre-existing failures

| Full file, same harness | Passed | Failed | Total |
| --- | ---: | ---: | ---: |
| Original base | 317 | 6 | 323 |
| Original head | 333 | 7 | 340 |
| Head with the observation update | 334 | 6 | 340 |
| Reduced code head `0da8bee3deb18333b2e9fd240dffbc1bb5f23a16` | 334 | 6 | 340 |

The reduced-head run has zero pending cases. Its retained serialization case
passes, and its six failed titles exactly match the approved shared residual
set above. The summary workspace test is absent at the faithful carry and does
not run in this reduced tree.

The update fixes exactly the retained serialization case and introduces zero
new failed titles. The six remaining failures are also red at exact base with
the same assertions. Each fails three out of three isolated head runs, so none
is a load-only pass in this harness.

| Shared pre-existing test | Base/head assertion | Isolated head |
| --- | --- | ---: |
| `keeps the response wait when a contended finalization is retried after the execution released` | Expected `external_chat_response_waiting`, received `external_chat_response_wait_authorization_lost` | 3/3 red |
| `keeps the response wait when a contended finalization is retried after the run settled and execution released` | Same reason-code mismatch | 3/3 red |
| `continues a settled task whose response wait was lost while chat access is still allowed` | Expected one wakeup call, observed zero | 3/3 red |
| `authorizes a settled run's lost wait only with no other owner` | Expected `authorized`, received `revoked` | 3/3 red |
| `queues one continuation for a lost wait when recovery passes overlap through the real queue` | Expected two wakeup calls, observed zero | 3/3 red |
| `re-derives a published review wait when its contended finalization is retried after the run settled and released` | Expected `external_chat_response_waiting`, received `external_chat_response_wait_authorization_lost` | 3/3 red |

These six are documented residuals, not passes and not new fold failures. No
production edit is made for them in this slice.
