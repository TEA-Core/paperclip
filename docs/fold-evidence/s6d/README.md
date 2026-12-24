# Fold slice 6d evidence

Public, reviewable evidence for the true merge through upstream `e0649ffc3e679a3915c73adb6ac0adc39fd1595d`. The original merge is `48f006035d59e01fa9f2803df776896df2df56fc`, with stacked fork parent `112c1fc423af7403e7f91645cddacc381c559ce1` and the exact upstream cutoff as its two parents. Later true carrier merges bring landed slice 6c and subsequent fold tips forward without rebasing or squashing.

| Area | Evidence | Contents |
|---|---|---|
| Complete seam accounting | [`seam-ledger.md`](seam-ledger.md) | Original 126-path object-pinned ledger plus 95 s6d-only post-merge/carrier/evidence rows, totaling 221 rows. Landed 6c history is not recounted. |
| Integration deviations | [`deviations.md`](deviations.md) | Every s6d first-parent repair/carrier disposition, including reverted out-of-scope edits and retained test-only CI repairs. |
| Mutation coverage | [`mutation-evidence.md`](mutation-evidence.md), [`mutation-roster.json`](mutation-roster.json), [`mutation-runner.mjs`](mutation-runner.mjs) | Fixed 47-row roster, portable harness, reproduction command, 45 detections, two input-class equivalence proofs and G2 closure. |
| Retry behavior | `server/src/__tests__/task-retry-automatic-history.test.ts` | Six real-PostgreSQL/loopback cases for automatic versus deliberate successor retirement and coalescing source attribution. |

Original seam classes: 96 `manual-both-parents`, nine `absent-at-head`, nine `restamp`, six `fork-exact`, five `repair`, and one `upstream-exact`. Clean automatic merges are outside the original union. The addendum records post-merge and carrier paths even when their final bytes match a parent after a forward revert; it is an audit trail, not a claim of 95 production behavior changes.

Seven upstream SQL migrations are byte-identical after renumbering to fork `0587`–`0593`. The final snapshot set is exactly `0572`, `0573`, `0586`, `0591`, and `0593`. Migration `0589` retains its captain-approved conditional scope: Main must capture the preimage, record a full pre-deploy database dump, and prove restore before deployment.

The landed report-lock proof remains byte-identical. No reporting-policy admission, live production migration, deployment, enablement of an experimental switch, or deliberately broken-feature monitor is claimed by this evidence.
