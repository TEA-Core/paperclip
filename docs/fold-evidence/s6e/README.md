# Fold slice 6e evidence

Public evidence for the true merge `a641a1ebdc6274b912ec582fbec4ffd4942eeaef` and forward repairs through `7a8cb3e84d86fff1dddc80b4ac1875667135d75a`, plus the true PR 1487 carrier merge `234f083d8d17e3c8cde325d7988e46afb027919c` and test-only repairs `ab89a4f10a02eaca77ab0859eaa46bd2b3d39b87` and `8a1b745f2bd9e34dc4ddc844198e35fc466d3cf4`, followed by the true PR 1493 carrier merge `a29228db685ef1e66ee2576cc910718167f3fc91`. The merge retains fork parent `1a2ae7d3ad032722d54c5b181b49d37167198cc4` and upstream cutoff `8da8cafe406a1a9482f68dc5a0b43e704477ac29`.

| Area | Evidence | Contents |
|---|---|---|
| Complete seam accounting | [`seam-ledger.md`](seam-ledger.md) | All 183 historical paths differing from the plain merge—92 conflicted and 91 unmatched-present—plus 28 later repair/carrier paths, with current relation, anchor, reason, and coverage. |
| Integration deviations | [`deviations.md`](deviations.md) | Every first-parent integration commit, forward reverts, previously undeclared production changes, and their final dispositions. |
| Fork behavior | Focused server tests named by the ledger | Lifecycle badges, canonical retry classification, checkout/task-key locks, identity null preservation, workspace reset/reopen, secret transaction fate, and board-key reset attribution. |
| Blocker performance | `server/src/__tests__/issue-blocker-attention.test.ts`, `attention-retention-work.test.ts`, and `attention-summary-counts.test.ts` | Reached-candidate finalization, 6,000 unrelated completed tasks, exact buffer bounds, 54 graph cases, and the restored 30-second setup bound. |
| Migration integrity | `packages/db/src/check-migration-numbering.test.ts` and `migration-snapshot-drift.test.ts` | Numbering, exact five-snapshot count, unbroken id/prevId chain, and schema drift. The retention case fails on either deleted parents or a sixth retained snapshot; SQL and journal bytes are unchanged. |

The final snapshot set is exactly `0573`, `0586`, `0591`, `0593`, and `0603`. The twelve folded SQL migrations retain their fork numbers `0594`–`0605` with byte-identical SQL under the upstream filename mapping.

The protected lock SHA-256 is `a56866132ae23404814ff67b2686f4b160ba08b6f2dd99ba4a7303e7c65e8398`; the trusted report-lock SHA-256 is `504ef72ab9f87a64e6f754b0659931baea2147beee531b424e7b36b208e85d76`.

Coverage links identify pinning tests, not a fresh execution claim for every file. Final exact-head CI is recorded on the replacement pull request. No merge, deployment, production migration, or experimental-feature enablement is claimed here.
