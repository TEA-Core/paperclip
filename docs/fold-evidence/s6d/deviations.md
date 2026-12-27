# Fold slice 6d deviations

This list is pinned through reviewed head `b88770d5383b4c136bf63b6a545ce97624983706`; the current evidence, Retry-test and snapshot-pruning repair follows it without rewriting history. The original true merge remains `48f006035d59e01fa9f2803df776896df2df56fc`. No listed merge is a squash or rebase.

## Merge and carrier commits

| Commit | Disposition |
|---|---|
| `48f006035d59e01fa9f2803df776896df2df56fc` | Original true merge: stacked 6c `112c1fc423af7403e7f91645cddacc381c559ce1` plus upstream `e0649ffc3e679a3915c73adb6ac0adc39fd1595d`; all 118 conflicts resolved here. |
| `7fcbbd11381d782831282f47beadf88ffcc5f43c` | Carrier of landed 6c/fold tip `ac9f0e76302a851a5a4e00570734d0428ded38a1`; 15 conflicts resolved in the merge. |
| `bf95be2c9d30266c822d00e39d4b2e31cfdde939` | Carrier of `0eea8444e3d1426ae264ce1543e1c4e3740b63d2`; merge-tree reproduction had zero conflicts and one GitHub review-publication test changed. |
| `356263255b873f162497dc97070ba620e5e4bdc2` | Carrier of `0afdc9708ca344270b4af3d868351c3cb5d540f8`; generated source-SDK registry resolved to the merged constants blob. |
| `f384ceabf4d462fb0c45425d67ec43384f29f8ec` | Carrier of test-only fold tip `f3622a07ddf1599e4814eee1f9d0cbaf2ef87114`; recovery suite and server typecheck rerun. |

## Integration and generated repairs

| Commit | Disposition |
|---|---|
| `90aad7c1b1d193af77a61544e5917f877d0022eb` | Compose upstream contracts with fork `issue:mutate`, personal-responsibility, done-tier/delivery evidence, checkout/workspace and schema fixtures. |
| `cb703853a338553a733fd0c103dd10bda748ac34` | Bound workflow assertions to the correct production stage/job and configure the required Docker Hub mirror; owner-pinned actionlint passed. |
| `3de19271ca97fb6c26007eb8497435c8fad7b342` | Regenerate 63 stale source-SDK public-input fingerprints; lock/runtime pins unchanged. |
| `a39dad0fa7cbf011a275876444336ce411435418` | Regenerate Runner semantic contracts and manifest; restore the reviewed lockfile byte-for-byte after the earlier pipeline rollback. |
| `d34b84206aac80d171ac03fa1d6581ffcdc6bb1e` | Test Cursor events through the executable sidecar protocol rather than an internal shortcut. |
| `3bba36bbe147e71a66b9208a37670463c92ba77a` | Align UI/activity tests with merged compact-query and participant-order contracts without deleting fork guards. |
| `3480bff28142e712c2757194194ca7e0fb1cac51` | Preserve execution and UI contracts after review; generate final 0593 snapshot and reconcile registry inputs. |
| `b6a13fb98bdf1570d5ece591578ecaf6b9e24276` | Pin SDK registry to the reviewed lock blob while leaving the trusted report-lock proof unchanged. |
| `7daa3781492c75fd28f915d56476f85012fde352` | Add detectors for mutation-roster survivors; no surviving mutant is relabeled equivalent without input-class reasoning. |
| `7ec7cd5b79fbb93870a84a4d5fa0c4467279b0d2` | Add the real cyclic pause-hold ancestry detector that closes G2. |
| `29ab962e5769293820a5d43ad8f96271b6b64e8f` | Repair slice-owned ancestry, runner-goal, Retry, duplicate-run, WebSocket, storage and UI/E2E integration regressions. |
| `76a3bc53107c123a974fd8719ad20a6336f0c54e` | Close hosted regressions in board ownership, participant ordering, cache identity, read counts, plan bootstrap and AbortSignal handling. |
| `6e60f78bac8929aad46abd90e424b7541d76e05e` | Limit automatic-successor exemption to source-proven `recoveryActionId`; add deliberate-successor `previousRunId + taskRetryRequestId` evidence. |
| `fc3b7bdf10a5f5c501de54be74358b99d57e3ad3` | Restore board-key attribution, duplicate-run issue-scope proof and bounded Git-inventory caching. |

## Pipeline outliers and forward corrections

| Commit(s) | Disposition |
|---|---|
| `7e0e35d8e7601211d6f0621b37b402e88c850af4` | Raised the Node policy output buffer but incorrectly rolled back the fold lockfile. The buffer repair remains; `a39dad0fa7` restored the exact reviewed lock bytes. |
| `53220294468416000cf290bd85de4af890ef1b9f`, `59a2ba8e9829c488f00acf0c118d9053e0c79576` | Out-of-scope workspace-storage documentation link correction and its plain forward revert; zero net documentation change. |
| `0b9f3b88ed6a96efc73aaaa1e58bbca05ace08e0` | Retained test-only mobile touch compositor-settling wait. It is outside the upstream fold range and disclosed rather than hidden as upstream work. |
| `7727500f7a354dd70a80839bacc9e7f8987bf3af` | Retained test-only disconnect-resilience route interception for current chat-bootstrap and issue reads; no production route changed. |
| `a9b8f134f68a5c9d27e8144ea1e723de0e114e79` | Retained test-only 30-second SSH export drain timeout for the two slow CI variants; the assertions remain intact. |
| `76d1a56d1930cc7357c09acbf773202abbb9578f`, `b88770d5383b4c136bf63b6a545ce97624983706` | Unauthorized report-lock refresh and its plain forward revert. Final report-lock bytes match the landed trusted proof; admission remains deferred. |

The `3e3090512c` repair added public evidence, six Retry integration cases, and deletion of superseded snapshots `0569` and `0571`. It did not edit migration SQL, the journal, report-lock files, production Retry code, workflow files, shell files, or Python files. The closing round adds a test-only D6 detector, strict mutation-result accounting, the regenerated production ledger, and executable deployment-monitor evidence; report-lock files remain untouched.
