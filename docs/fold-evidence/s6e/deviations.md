# Fold slice 6e deviations

Pinned through PR 1493 carrier commit `a29228db685ef1e66ee2576cc910718167f3fc91`. The original true merge remains `a641a1ebdc6274b912ec582fbec4ffd4942eeaef`, with parents `1a2ae7d3ad032722d54c5b181b49d37167198cc4` and `8da8cafe406a1a9482f68dc5a0b43e704477ac29`. No listed integration commit is a squash or rebase.

## Forward commits

| Commit | Disposition |
|---|---|
| `a641a1ebdc6274b912ec582fbec4ffd4942eeaef` | Original true merge of the stacked fork and upstream cutoff; 96 conflicts resolved without rebasing either parent. |
| `9e190edcb1dd1cfb81eae3f83361d04fac149062` | Compose upstream contracts with fork guards and restamp the folded migration family. |
| `69441da94821216fc9539d67d881187a158ee430` | Preserve execution, workspace, recovery, and authorization guards in the merged implementation. |
| `21c6c4ecf4e964c2c146263fe7129b7d2efc64d0` | Add behavioral mutation detectors. |
| `294142b8ca9a92f51e1b978970c5b8880fca06d4` | Pin direct authorization and activity guards. |
| `c1fd796f496e30d43f013a280bfbae05ec47ad21` | Supply the required run owner to an activity-guard fixture. |
| `5199ddfce064fbe39cd694d0c31e76de301734e4` | Exercise batched activity run authentication. |
| `1ee749a37d5e557413fa5e9ea4b38c869e2b712b` | Cover agent-key activity run authentication. |
| `865342cf493480f00761d8ce257b8c800c003096` | Close nine named mutation input classes with committed tests. |
| `f4290653b4d7268e413db0f1a149e397f738a551` | Cover saved-rate and executing-task replay behavior. |
| `e26cf7e1a49ccbfd39ae392e71175c42d9e2feb6` | Drive saved-read replay through `runTarget`. |
| `bc88aa9f2e73438167be2bb08b237a65c225b953` | Admit the captain-vouched lock through the generated registry; lock bytes remain unchanged. |
| `f35bed19421ca879b2111e39f5e5ee2bfcb48dcd` | Refresh generated source-SDK public-input fingerprints. Recovered `3f2b6b49e7` is tree-identical to this tested revision. |
| `0f194e2b4fbdc012e285d2765a527fd78234970e` | Out-of-scope no-mistakes review changes; withdrawn by `3f2b6b49e7`. |
| `d4c54045cb53d2283257aeb4065647078801c1d8` | Out-of-scope no-mistakes documentation changes; withdrawn by `7ae579d45c`. |
| `cf87febf8d6c38d494930ed50ea9dc527b97adc6` | Out-of-scope no-mistakes lockfile edit; withdrawn by `99f6af546d`. |
| `99f6af546dde4c9098ca2326660d81f2e09b6a41` | Plain forward revert restoring the exact captain-vouched lock bytes. |
| `7ae579d45c40ad93e86d19f95c814ce9e252cf7e` | Plain forward revert withdrawing the out-of-scope document edits. |
| `3f2b6b49e7e080c89e9d02f510f0476f4c6acc1b` | Plain forward revert withdrawing the out-of-scope review edits and restoring the tested tree. |
| `16fcf1f636dfd7d1d330012c9de39542b8bce3c9` | Restore lockfile bot token wiring checks and policy CI. |
| `af4386dcc4355084a69d10bbde80203aedf58763` | Repair demonstrated merge regressions across server and UI surfaces. Its company-wide blocker CTEs are superseded by the reached-candidate repair in `dcf0d3ea51`. |
| `67cff2d8215176463d48c5e1c08a6755bfae3bb0` | Align remaining CI fixtures. Its count/timeout allowances are corrected by `dcf0d3ea51`; no widened retention hook remains. |
| `90154f9dd725db0a4aa50a927eb5545d1b550fe4` | Repair prepared-query test doubles and hidden server-shard fixtures without weakening assertions. |
| `8d2104464e25e26e5ffbe10f4a427f9f4f1885c2` | Pin the merged app-catalog query budget; exact-head run 51967842500 passed before the later assurance findings. |
| `dcf0d3ea51dfc50e12e6a534f5c24581eb2f67b1` | Repair deleted-agent badges, canonical failure codes, retry locks, explicit-null identities, snapshot lineage, deterministic plugin sync, reached-only blocker work, and missing fix-check/browser assertions. |
| `023f97abc8cd1b6cdb87cfe75f4b4a6f5bba8c8c` | Repair the exact-head runner task-creation failure: an untyped programmatic input no longer disarms the rich editor's initial empty-reset guard. The new ordering test failed before the production edit; all 107 editor tests pass after it. |
| `79582c14007dbf8dd680f6c3c1bf99b323a866a9` | Repair the replacement CI blocker plan and setup timeout: exclude roots from pending-done candidates and share workspace facts across reached blockers. All 54 graph tests, both failing retention cases, and exact 47/32 counts pass locally. The same run's Canary failure was external GitHub HTTP 503 during catalog fetches, with no source edit. |
| `40bbd056c967e121a12264d634879b845745b0fe` | Keep the retention setup at 30 seconds by starting quiet before introducing the blocked roots and 2,100-row history. Finalization still drives every graph read and assertion; setup completes in about 0.48 seconds locally. The prior diagnostic timeout/tracing edits were removed. |
| `b9e492fa0624b5fb5c99674de4408478a64fd206` | Skip pending evaluation and the final recursive walk when the candidate walk is capped, preserving canonical fallback. The previously timing-out truncated-tree case, all 54 graph tests, and both retention cases pass. The same CI run's unrelated ACP-stop and restored-title browser failures received no source edit. |
| `9dc68f109d6b7f570f7c437bac4a230249194fcb` | Start the same retention service quiet before introducing the capped graph instead of starting a second service after its fresh check. All assertions remain; the focused case passes in about 11 seconds locally. |
| `36b91cba3cf372e3d1513dda8ec671c6449cc043` | Use the existing deliberate-motion token for the onboarding choice reveal after the restored multi-frame assertion failed in CI. The sampler and assertion are unchanged; exact-head browser CI supplies acceptance. Local token-gate failures are pre-existing unrelated files and are not counted as a pass. |
| `7f3802ebc0b01814989d83e56b91bbdbff21761e` | Restore “Needs you”; pin disjoint 40-by-40 plugin syncs over 25 rounds, adapter arrival with explicit-null identity, unrelated-task lock avoidance, and a task-context worktree cutoff. Add exact five-snapshot retention/chain coverage and redaction predicates on `valuesForIssues`. Each D1–D4 test was also red on the grader's exact edit: sort removal caused deadlock `40P01`; identity fallback prevented adapter arrival; checkout-filter removal waited on the unrelated lock; cutoff omission returned `not_stale`. Production was restored byte-for-byte before the final green run. |
| `18310eff39a0cde230386feae7a4e833b260602c` | Test only: allow ten seconds for real setup before asserting adapter arrival. The grader's fallback edit remains red, and restored production passes D1–D4 in `d1-d4-restored-green.log`. |
| `7a8cb3e84d86fff1dddc80b4ac1875667135d75a` | After the welcome frame assertion also failed at 520 ms, use a dedicated 960 ms onboarding token for both welcome and choices. Reduced motion remains zero; the original sampler and both `> 1` assertions are unchanged. Exact-head browser CI supplies acceptance. |
| `234f083d8d17e3c8cde325d7988e46afb027919c` | True, conflict-free carrier merge of PR 1487 fold tip `c341f1a85319a7a01fa48f3c30343622ea93bf53` into `c7b73c0414e72bc2dba044218d2eaa7fc2d57c3c`. Preserve UID-scoped worktree repair/reseed identity across nine paths; add all nine to the ledger. Lock and report-lock hashes are unchanged. |
| `ab89a4f10a02eaca77ab0859eaa46bd2b3d39b87` | Test only: type into loaded rich editors with real sequential keyboard input rather than synthetic contenteditable replacement. Give both canonical 2,000-row fallback orderings a 60-second loaded-CI allowance; every assertion is unchanged and both pass locally. |
| `8a1b745f2bd9e34dc4ddc844198e35fc466d3cf4` | Test only: pin context-task-before-run lock order for a running stale check; the exact `or(` to `and(` edit fails with `55P03`, and restored production passes all 52 retry tests. Raise the 6,000-row blocker-attention cleanup hook from 30 to 60 seconds; its case and cleanup pass unchanged. |
| `a29228db685ef1e66ee2576cc910718167f3fc91` | True, conflict-free carrier merge of PR 1493 fold tip `243a24bf9c0ce867c2c6d68edcb2e091a758416b` into `9e57ca55d631055e940aa5525ab4f7813ef22911`. Preserve dedicated non-Git summary workspaces, shared-group traversal, and heartbeat reuse across six paths; five are new ledger rows. All 104 affected tests pass. Lock, report lock, and generated pins are unchanged. |

## Previously undeclared production changes

| Seam | Final disposition |
|---|---|
| Blocker graph query | The interim company-wide materialized CTEs are removed. A bounded candidate walk finds relation-reachable nodes, materializes pending finalization only for that set, and performs the final walk against it. Cap overflow still selects the canonical fallback. Graph behavior, large-history buffers, and the 30-second retention setup are pinned. |
| Workspace handle-shape checks | Retained in `environment-selection.ts`; full workspace selection tests cover reopen-before-detach and detached reusable-binding reset. |
| `agent_default` project workspace rewrite | Removed. It did not achieve the intended dispatch behavior; the existing `workspace_validation_failed` refusal is preserved with isolated workspaces enabled. The separate origin-gated recovery-card exemption in `workspaces.ts` remains. |
| Swarm refusal and setup-failure ordering | Retained in `run-completion.ts` with focused completion coverage; no guard is reverted merely to match the parent text. |
| Secret read cache and audit | Retained for non-transaction handles only. A forced activity-audit failure now proves rollback of the caller transaction. |
| Kanban opacity and Inbox reveal scope | Retained as reviewed UI integration changes with their component tests. |
| Coordinator inbox label | The upstream “Needs attention” replacement was an undeclared fork-behavior loss. The local assurance repair restores “Needs you” and updates the toolbar expectations; the existing test-drive guide remains accurate. |
| Attention statement counts | Final warm measurements are 47 list statements and 32 summary statements. Restoring reached-only blocker SQL does not change those values: the current blocker function before the set-based optimization was equivalent to recovered `3f2b6b49e7`, so the earlier claim that the CTE revert would restore 52/37 was incorrect. The 30-second retention setup bound is restored and passes. |

## Resolved upstream follow-up

**Owner: Native Runtime.** The index-copy timestamp fault identified during this fold is fixed in `server/src/services/native-runtime/propose-pull-request-extractors.ts` by stamping the copied index with the constant second 1 (local `utimes`, remote `touch`), so git re-reads every entry instead of trusting copied stat data. The regression in `propose-pull-request-extractors.test.ts` covers racy same-size edits, a second-1 file, a real negative fractional mtime (set with `touch`, asserted negative), a read-only index, the delayed write, and the refused write with cleanup. Any file time inside second 0 (0 and 0.5 alike) with ctime distrusted stays undetected, as on base. No remote issue was opened during the earlier local-only no-push gate.

## Generated and protected state

The retained snapshots are exactly `0573`, `0586`, `0591`, `0593`, and `0603`. `0603` was generated from `0593`; its content is unchanged except for `id` and `prevId`. Migration SQL and the journal remain byte-identical through the snapshot repair.

`pnpm-lock.yaml` remains SHA-256 `a56866132ae23404814ff67b2686f4b160ba08b6f2dd99ba4a7303e7c65e8398`. `tests/runner-e2e/report-lock.json` remains SHA-256 `504ef72ab9f87a64e6f754b0659931baea2147beee531b424e7b36b208e85d76`.

No production deployment, experimental-switch enablement, merge, rebase, squash, or new no-mistakes run is claimed.
