# Slice 6c coverage inventory

The declaration count uses the same lexical `it`/`test`/`describe` pattern as the review inventory. Runtime counts are observed Vitest results, not declaration counts.

| File | Cutoff/fork parent declarations | Previous head declarations | Final declarations | Observed runtime result |
|---|---:|---:|---:|---:|
| `server/src/services/native-runtime/status-arbiter.test.ts` | 34 at upstream `17da836589` | 33 | 34 | 35/35 tests pass |
| `server/src/services/heartbeat/run-control-reads.test.ts` | 3 at upstream `17da836589` | 0 | 3 | 6/6 tests pass |
| `server/src/services/heartbeat/workspace-preparation.test.ts` | 110 at fork parent `20c512713299` | 33 | 38 | 85/85 tests pass |

## Restored upstream cases

- `status-arbiter.test.ts:53` restores **completes a reviewer's done report from its own recorded final-stage approval**, including all six assertions. The merged arbiter reports `completion_contract_satisfied` rather than the old `execution_stage_approved` reason code for the same done transition; only that reason-code expectation changed.
- `run-control-reads.test.ts` restores the complete five-row authentication/configuration matrix and completed-identity case. The fork's in-file release does not delegate to `wakeQueue.releaseIssueExecution`, so the matrix asserts both admission classifiers against the actual narrow row. The release now projects only the settlement fields it reads: two narrow `heartbeat_runs` reads, less than 2 KB despite 128 KiB payload fields, no full `getRun`, and unchanged stored rows.
- The five project-primary/binding labels below are restored verbatim in `workspace-preparation.test.ts`.

## All 23 previously unmatched workspace labels

The first 18 are intentionally not restored. They are fork-only summary-workspace isolation assertions belonging to the hardening explicitly excluded by the slice 6b carry decision. This fold ships the unhardened upstream `summary-slot-workspace.ts` and does not re-add `summary-slot-workspace.test.ts`; claiming an equivalent committed test would be false. Each excluded assertion remains listed here rather than disappearing silently.

| Original label | Disposition and reason |
|---|---|
| restores a fresh non-git directory when an archived project summary workspace is gone | Excluded fork-only summary-isolation coverage; the unhardened upstream carry has no equivalent committed test. |
| does not promote or reclaim an unowned marked summary path | Excluded fork-only summary-ownership guard coverage; the unhardened upstream carry has no equivalent committed test. |
| reclaims a prepared summary workspace through the archive route | Excluded fork-only summary-reclaim coverage; the unhardened upstream carry has no equivalent committed test. |
| reclaims a cancelled summary through the archive route | Excluded fork-only cancelled-summary reclaim coverage; the unhardened upstream carry has no equivalent committed test. |
| keeps an active generated summary on the archive route | Excluded fork-only active-summary retention coverage; the unhardened upstream carry has no equivalent committed test. |
| keeps an active generated summary when the reclaim helper is called directly | Excluded fork-only direct-reclaim guard coverage; the unhardened upstream carry has no equivalent committed test. |
| keeps an in-namespace directory that has the runtime flag but no summary marker | Excluded fork-only summary-marker coverage; the unhardened upstream carry has no equivalent committed test. |
| keeps a non-summary runtime-created local directory outside the summary namespace | Excluded fork-only namespace coverage; the unhardened upstream carry has no equivalent committed test. |
| reclaims an already-archived summary workspace through the sweep | Excluded fork-only archived-summary sweep coverage; the unhardened upstream carry has no equivalent committed test. |
| does not reclaim an archived summary workspace restored before sweep cleanup | Excluded fork-only restored-summary sweep coverage; the unhardened upstream carry has no equivalent committed test. |
| reclaims an open non-git summary workspace through the record-only sweep path | Excluded fork-only record-only summary sweep coverage; the unhardened upstream carry has no equivalent committed test. |
| does not reclaim a non-summary local directory | Excluded fork-only non-summary preservation coverage; the unhardened upstream carry has no equivalent committed test. |
| refuses to reclaim a marked directory outside the summary temp namespace | Excluded fork-only temp-namespace guard coverage; the unhardened upstream carry has no equivalent committed test. |
| does not delete a marked in-namespace summary row when reclaim is not allowed | Excluded fork-only negative reclaim coverage; the unhardened upstream carry has no equivalent committed test. |
| restoring an archived unowned summary row keeps createdByRuntime false | Excluded fork-only ownership-provenance coverage; the unhardened upstream carry has no equivalent committed test. |
| restoring an owned summary row keeps createdByRuntime true and reclaims through the archive route | Excluded fork-only owned-summary provenance coverage; the unhardened upstream carry has no equivalent committed test. |
| deletes a marked in-namespace summary row when reclaim is allowed | Excluded fork-only positive reclaim coverage; the unhardened upstream carry has no equivalent committed test. |
| does not restore a project summary workspace deleted by lifecycle cleanup | Excluded fork-only lifecycle-cleanup coverage; the unhardened upstream carry has no equivalent committed test. |
| keeps an already bound local task workspace during reviewer repository admission | Restored at `server/src/services/heartbeat/workspace-preparation.test.ts:1517`. |
| does not bind a non-review workspace whose task binding must be preserved | Restored at `server/src/services/heartbeat/workspace-preparation.test.ts:1536`. |
| lets a queued run recover its retained archived workspace during environment selection | Restored at `server/src/services/heartbeat/workspace-preparation.test.ts:1549`. |
| prepares a plugin task workspace even when its project base fell back to agent home | Restored at `server/src/services/heartbeat/workspace-preparation.test.ts:1611`. |
| refuses an ordinary project_primary task before minting a workspace from agent-home fallback | Restored at `server/src/services/heartbeat/workspace-preparation.test.ts:1628`. |

No restored test is skipped. The 18 exclusions are product-scope decisions, not skips or renamed equivalents.
