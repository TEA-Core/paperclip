# Slice 6c coverage inventory

The declaration count uses the same lexical `it`/`test`/`describe` pattern as the review inventory. Runtime counts are observed Vitest results, not declaration counts.

| File | Cutoff/fork parent declarations | Previous head declarations | Final declarations | Observed runtime result |
|---|---:|---:|---:|---:|
| `server/src/services/native-runtime/status-arbiter.test.ts` | 34 at upstream `17da836589` | 33 | 34 | 35/35 tests pass |
| `server/src/services/heartbeat/run-control-reads.test.ts` | 3 at upstream `17da836589` | 0 | 3 | 6/6 tests pass |
| `server/src/services/heartbeat/workspace-preparation.test.ts` | 110 at fork parent `20c512713299` | 33 | 38 | 85/85 tests pass |
| `server/src/services/heartbeat/workspace-preparation-summary.test.ts` | 0 (new restoration file) | 0 | 19 | 18/18 tests pass |

The two workspace files now contain 57 declarations. Forty-two other fork-parent labels had already relocated to other committed suites; all 23 previously unmatched labels are now restored. No label is excluded and no restored test is skipped.

## Restored upstream cases

- `status-arbiter.test.ts:53` restores **completes a reviewer's done report from its own recorded final-stage approval**, including all six assertions. The merged arbiter reports `completion_contract_satisfied` rather than the old `execution_stage_approved` reason code for the same done transition; only that reason-code expectation changed.
- `run-control-reads.test.ts` restores the complete five-row authentication/configuration matrix and completed-identity case. The fork's in-file release does not delegate to `wakeQueue.releaseIssueExecution`, so the matrix asserts both admission classifiers against the actual narrow row. The release now projects only the settlement fields it reads: two narrow `heartbeat_runs` reads, less than 2 KB despite 128 KiB payload fields, no full `getRun`, and unchanged stored rows.
- The five project-primary/binding labels below are restored verbatim in `workspace-preparation.test.ts`.
- The 18 summary labels are restored verbatim in `workspace-preparation-summary.test.ts`, using the existing workspace-preparation harness. Their production symbols are present in the head, including `summary-non-git-path.ts`, `summary-slot-workspace.ts`, and the execution-workspace archive/reclaim routes. The old `summary-slot-workspace.test.ts` remains absent; these restorations do not depend on recreating that file.

## All 23 previously unmatched workspace labels

| Original label | Restored location |
|---|---|
| restores a fresh non-git directory when an archived project summary workspace is gone | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:178` |
| does not promote or reclaim an unowned marked summary path | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:274` |
| reclaims a prepared summary workspace through the archive route | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:320` |
| reclaims a cancelled summary through the archive route | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:334` |
| keeps an active generated summary on the archive route | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:347` |
| keeps an active generated summary when the reclaim helper is called directly | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:360` |
| keeps an in-namespace directory that has the runtime flag but no summary marker | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:370` |
| keeps a non-summary runtime-created local directory outside the summary namespace | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:409` |
| reclaims an already-archived summary workspace through the sweep | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:446` |
| does not reclaim an archived summary workspace restored before sweep cleanup | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:458` |
| reclaims an open non-git summary workspace through the record-only sweep path | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:498` |
| does not reclaim a non-summary local directory | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:509` |
| refuses to reclaim a marked directory outside the summary temp namespace | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:534` |
| does not delete a marked in-namespace summary row when reclaim is not allowed | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:558` |
| restoring an archived unowned summary row keeps createdByRuntime false | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:569` |
| restoring an owned summary row keeps createdByRuntime true and reclaims through the archive route | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:587` |
| deletes a marked in-namespace summary row when reclaim is allowed | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:601` |
| does not restore a project summary workspace deleted by lifecycle cleanup | `server/src/services/heartbeat/workspace-preparation-summary.test.ts:611` |
| keeps an already bound local task workspace during reviewer repository admission | `server/src/services/heartbeat/workspace-preparation.test.ts:1517` |
| does not bind a non-review workspace whose task binding must be preserved | `server/src/services/heartbeat/workspace-preparation.test.ts:1536` |
| lets a queued run recover its retained archived workspace during environment selection | `server/src/services/heartbeat/workspace-preparation.test.ts:1549` |
| prepares a plugin task workspace even when its project base fell back to agent home | `server/src/services/heartbeat/workspace-preparation.test.ts:1611` |
| refuses an ordinary project_primary task before minting a workspace from agent-home fallback | `server/src/services/heartbeat/workspace-preparation.test.ts:1628` |

All 18 summary test bodies are byte-identical to the fork-parent declarations; only their surrounding imports and shared-harness setup moved. No merged-source adaptation was required for those tests to pass.
