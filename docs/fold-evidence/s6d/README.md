# Fold slice 6d evidence

Public, reviewable evidence for the true merge through upstream `e0649ffc3e679a3915c73adb6ac0adc39fd1595d`. The original merge is `48f006035d59e01fa9f2803df776896df2df56fc`, with stacked fork parent `112c1fc423af7403e7f91645cddacc381c559ce1` and the exact upstream cutoff as its two parents. Later true carrier merges bring landed slice 6c and subsequent fold tips forward without rebasing or squashing.

| Area | Evidence | Contents |
|---|---|---|
| Complete production seam accounting | [`seam-ledger.md`](seam-ledger.md) | All 251 production seams from the fold-tip diff: 244 head/upstream blob deltas plus seven mapped SQL restamps, each with a current line anchor, reason, and pinning tests or explicit `no test`. |
| Integration deviations | [`deviations.md`](deviations.md) | Every s6d first-parent repair/carrier disposition, including reverted out-of-scope edits and retained test-only CI repairs. |
| Mutation coverage | [`mutation-evidence.md`](mutation-evidence.md), [`mutation-roster.json`](mutation-roster.json) | Release-assurance scoped accounting only: 22 named detections, three selected survivors, 22 unqualified/not-run; no author runner/results or full-roster/zero-open claim. |
| Default-off deployment monitor | [`feature-monitor.mjs`](feature-monitor.mjs), [`feature-monitor.test.mjs`](feature-monitor.test.mjs) | Read-only behavior probes; returned/printed flags and probes pinned for all-on and each flag-off; loopback 404 and CLI exit-1 proof. |
| Retry behavior | `server/src/__tests__/task-retry-automatic-history.test.ts` | Six real-PostgreSQL/loopback cases for automatic versus deliberate successor retirement and coalescing source attribution. |

The production ledger contains 244 `repair` rows and seven `restamp` rows. Clean upstream-identical paths are excluded. Test paths identify the exact coverage files; their presence is not a fresh execution claim. `deviations.md` separately retains the original merge and post-merge commit audit, including reverted out-of-scope edits.

Seven upstream SQL migrations are byte-identical after renumbering to fork `0587`–`0593`. The final snapshot set is exactly `0572`, `0573`, `0586`, `0591`, and `0593`. Migration `0589` retains its captain-approved conditional scope: Main must capture the preimage, record a full pre-deploy database dump, and prove restore before deployment.

The landed report-lock proof remains byte-identical. No reporting-policy admission, live production migration, deployment, enablement of an experimental switch, or deliberately broken-feature monitor is claimed by this evidence.
