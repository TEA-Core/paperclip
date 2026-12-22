# Fold slice 6c evidence

Public, reviewable evidence for the true merge through upstream `17da836589cf1cf19073615a496debb12a0c90bb`. The original merge has parents `20c512713299eea9fe725f0ac5fbc437567b838b` and the exact cutoff. A later plain carrier merge brings fold tip `d8ae8b86ab8a18fb22bd33473a5625d8b64dcfbf` forward without rebasing the original merge.

| Area | Evidence | Contents |
|---|---|---|
| Complete seam accounting | [`seam-ledger.md`](seam-ledger.md) | The original 213-path ledger plus a ten-path current-head addendum, totaling 223 rows with per-path class and reason. The nine production anchors called out by review are explained at their code lines. |
| Regression coverage | [`coverage-inventory.md`](coverage-inventory.md) | Before/after declaration counts, restored arbiter/run-control cases, and all 23 workspace labels restored with no exclusions. |
| Verification rosters | [`verification-rosters.md`](verification-rosters.md) | Exact file lists behind the 1,302 fork-guard, 1,045 targeted-server, and 57 targeted-UI results. |
| Server-test typecheck | [`typecheck-server-tests.md`](typecheck-server-tests.md) | Canonical hosted job and independent local static-check result. |

Current seam class counts: 102 `manual-both-parents`, 87 `repair`, 15 `restamp`, 11 `absent-at-head`, 5 `upstream-exact`, and 3 `fork-exact`, totaling 223. Clean automatic merges are outside this union; no `auto-clean` row is omitted from the ledger.

Review residuals remain explicit: some production anchors are not line-pinned, 166 original rows retain generic reasons, and the CI repair agents' model families are undisclosed. A semantic read of every parent diff is **not claimed**; this ledger is a path-level accounting with the verified exceptions documented in its rows.

Restored coverage runs green with no skips:

```sh
pnpm exec vitest run --project @paperclipai/server --maxWorkers 1 \
  server/src/services/native-runtime/status-arbiter.test.ts \
  server/src/services/heartbeat/run-control-reads.test.ts \
  server/src/services/heartbeat/workspace-preparation.test.ts \
  server/src/services/heartbeat/workspace-preparation-summary.test.ts
```

Observed results: 35/35 status-arbiter tests, 6/6 run-control tests, 85/85 workspace-preparation tests, and 18/18 summary-workspace tests. The run-control restoration also carries the upstream narrow-read behavior into the fork release path: only two narrow `heartbeat_runs` reads are used for the release classification and Slack settlement identity.

Thirteen upstream SQL migrations remain byte-identical after renumbering to fork `0574`–`0586`. All 18 summary-workspace assertions are restored in `workspace-preparation-summary.test.ts`; the old `summary-slot-workspace.test.ts` is not recreated, and no workspace label remains excluded.
