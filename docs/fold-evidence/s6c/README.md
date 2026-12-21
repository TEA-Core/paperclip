# Fold slice 6c evidence

Public, reviewable evidence for the true merge through upstream `17da836589cf1cf19073615a496debb12a0c90bb`. The original merge has parents `20c512713299eea9fe725f0ac5fbc437567b838b` and the exact cutoff. A later plain carrier merge brings fold tip `d8ae8b86ab8a18fb22bd33473a5625d8b64dcfbf` forward without rebasing the original merge.

| Area | Evidence | Contents |
|---|---|---|
| Complete seam accounting | [`seam-ledger.md`](seam-ledger.md) | All 122 conflict paths plus all 91 non-conflicted unmatched paths, with per-path class and reason. The nine production anchors called out by review are explained at their code lines. |
| Regression coverage | [`coverage-inventory.md`](coverage-inventory.md) | Before/after declaration counts, restored arbiter/run-control cases, all 23 workspace labels, and the explicit 6b summary-isolation exclusions. |

Seam class counts: 102 `manual-both-parents`, 77 `repair`, 15 `restamp`, 11 `absent-at-head`, 5 `upstream-exact`, and 3 `fork-exact`, totaling 213. Clean automatic merges are outside this union; no `auto-clean` row is omitted from the ledger.

Restored coverage runs green with no skips:

```sh
pnpm exec vitest run --project @paperclipai/server --maxWorkers 1 \
  server/src/services/native-runtime/status-arbiter.test.ts \
  server/src/services/heartbeat/run-control-reads.test.ts \
  server/src/services/heartbeat/workspace-preparation.test.ts
```

Observed results: 35/35 status-arbiter tests, 6/6 run-control tests, and 85/85 workspace-preparation tests. The run-control restoration also carries the upstream narrow-read behavior into the fork release path: only two narrow `heartbeat_runs` reads are used for the release classification and Slack settlement identity.

Thirteen upstream SQL migrations remain byte-identical after renumbering to fork `0574`–`0586`. The summary-workspace hardening remains excluded under the slice 6b carry decision; the 18 affected fork-only assertions are named individually in the coverage inventory rather than represented as relocated tests.
