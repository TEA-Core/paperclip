# Fold slice 6b evidence

This folder contains public-safe, reviewable evidence for the fold through
upstream `3b91d7efcb`. It changes no runtime behavior and contains no private
paths, hosts, internal finding identifiers, or deployment instructions.

| Area | Evidence | Regeneration |
| --- | --- | --- |
| C2/F1 committer timing | [`f1-counterfactuals.md`](f1-counterfactuals.md) and the unposted [`f1-upstream-issue-draft.md`](f1-upstream-issue-draft.md) | Exact base/head, upstream parent/child and two lock counterfactual results, full-file comparison, and isolated repetitions are recorded in the document. |
| C3 interval audit | [`c3.md`](c3.md), `c3-interval-audit.mjs`, `c3-interval-evidence.tar.gz` | Extract the bundle and run the script as shown in `c3.md`; it regenerates and byte-compares all 7,276 rows. |
| C4 fork-invariant roster | [`roster.md`](roster.md) | Run each listed file separately with `pnpm exec vitest run --project @paperclipai/server --maxWorkers 1 <file>` at base and head. |

The summary workspace ships as the unhardened upstream carry at `e91f2cdc41`.
The fork-added summary test is absent at that carry and is not part of the
reduced fold or its roster.

The fold still has the documented shared base/head failures listed in the F1
record. They are not presented as passes or as new regressions.
