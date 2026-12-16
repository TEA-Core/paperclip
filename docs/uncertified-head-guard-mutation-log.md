# Uncertified-head guard mutation log

Base: `fold/tea-patches-v2026.722.0` at `67174b3fe1`. Production code is unchanged. The tests drive real Express routes and embedded PostgreSQL. The GitHub transport and credential lookup are scripted.

Method: replace one named production expression in a scratch copy. Mount only that file over its original inside a single-use Docker container. Run the named Vitest selection with one worker, Node 24.24.0, four CPUs, 8 GiB of memory, and no network. Remove the container to restore the original source. A named assertion failure counts as a kill; a setup error or a runtime exception alone does not.

## No-PR guards

`Decisions` is `issue-execution-decisions-routes.test.ts`; `Republish` is `merge-arming-republish.test.ts`; `Reconciler` is `approval-status-reconciler.test.ts`. Three failures in a door-parametrized Decisions test means one each on PATCH, approval comment and board stage decision.

| ID | Mutation | Named test and observed result |
| --- | --- | --- |
| W5 | Narrow the reconciler guard to anchored cards | Reconciler: “skips an uncertified no-pr decision with no anchored head and never stamps its later-linked PR”; 1 failure, one republication instead of zero. |
| W6 | Narrow the republish guard to decisions without a delivery binding | Republish: “refuses a tagged decision that later recorded a delivery binding without stamping”; 1 failure, 200/armed instead of 409. |
| A5 / N9 | Drop the prior `approvalStatus` spread from the tag write | Decisions: “keeps a prior approvalStatus when tagging an uncertified no-pr decision”; 3 failures, previous published head lost. |
| G1 / M16 | Drop `!ladderIsTerminallyApproved` from the final-delivery preflight gate | Decisions: “admits a mid-ladder approve over a draft delivery without a delivery verdict”; 3 failures, draft refusal instead of stage advance. |
| W1 | Disable the republish tag guard | Republish: “refuses to stamp a later-linked PR for an uncertified no-pr decision”; 1 failure, 200/armed instead of 409. |
| W2 | Disable the reconciler tag guard | Decisions: “end to end, a later-linked ready PR is stamped by neither republish nor a reconciler tick”; 3 failures, each with one unexpected status POST. Each tick reports one backfill, one republication and no skip, not a different refusal. |
| H1 | Disable the post-commit hook's tag guard | Decisions: “never stamps a PR linked between a no-pr preflight and the post-commit hook”; 3 failures on unexpected writes. |
| RD1 | Drop the shared reader's decision-ID match | Republish: “still republishes when the uncertified tag belongs to an earlier decision”; 1 failure, 409 instead of 200. |
| A1 | Drop the admit path's `no-pr:` requirement | Decisions: “still refuses a stage-1 approve over a draft delivery”; 3 failures, draft stage admitted. |
| A3 | Drop the requirement to leave a later stage pending | Decisions: “still refuses the final-stage approve when the own PR is closed unmerged”; 3 failures, terminal approval admitted. |
| A6 | Do not write the tag | Decisions: “records a stage-1 approve over a card with no own PR and advances to the post_merge stage”; 3 failures, no `head_uncertified` skip. |
| Disarm-only | Copy prior heads and candidates but omit `autoMergeDisarm` | Decisions: “keeps a prior approvalStatus when tagging an uncertified no-pr decision”; 3 failures only at the pending-disarm assertion. The earlier assertion-removal control passed under this mutant. |
| RD3 | Drop the shared reader's `reason`-key requirement | Survived; 3 selected republish cases passed. All current tag-write paths always include a string reason. A hand-written tag with no reason differs; this is not a claim of global equivalence. |
| A2 | Drop the admit path's decision-ID presence check | Survived; 9 selected approval cases passed. Real stage approval writes a decision ID before the admit check; the exercised doors do not reach it with a missing ID. |

W5, W6, A5/N9 and G1/M16 already fail focused tests on the fold base; this change does not duplicate those tests. The new disarm assertion retains a record the later retry sweep and release guard read. The later-link test uses a real no-PR approval, then adds an open PR and a ready receipt. Its force-push timeline and clean head status let the unanchored first-publish branch proceed when W2 is applied. On pristine source both later writers refuse, and the receipt remains ready.

## First-publish SHA boundary

The Decisions `certified head identity at first publish` matrix runs all nine cases for each of PATCH, approval comment and board stage decision. The valid case publishes at the exact reviewed SHA, sends one head-bound auto-merge request and consumes the receipt. Each nonempty mismatch reports `head_moved` and makes no status or arm write, leaves the original receipt ready, and creates no uncertified tag. An empty live head cannot reach the SHA equality check: the PR response parser reports `head.sha missing from response`. It leaves the same receipt and external-write state untouched.

| ID | Change to cached-mention publisher or its reader | Named matrix rows that fail |
| --- | --- | --- |
| H-drop | Disable expected-head guard | All seven nonempty mismatch rows, 21 failures. |
| H-invert | Reject equality rather than inequality | Exact match and all seven nonempty mismatch rows, 24 failures. |
| N17 | Ignore the final character of each SHA | Last character differs, 3 failures. |
| H-first | Ignore the first character of each SHA | First character differs, 3 failures. |
| N18 | Compare lowercased SHAs | Upper case, 3 failures. |
| N19 | Trim both SHAs before comparison | Leading and trailing whitespace, 6 failures. |
| H-ltrim | Trim leading whitespace from live SHA | Leading whitespace, 3 failures. |
| H-rtrim | Trim trailing whitespace from live SHA | Trailing whitespace, 3 failures. |
| H-short | Accept a live SHA that prefixes the expected SHA | Prefix only, 3 failures. |
| H-long | Accept a live SHA that starts with the expected SHA | Longer and trailing whitespace, 6 failures. |
| N20 | Use the expected SHA in place of the live SHA | All seven nonempty mismatch rows, 21 failures on unexpected external writes. |
| H-empty | Permit an empty SHA in the remote reader | Empty, 3 failures; wrong publication result instead of the missing-head failure. |

The N17, N18 and N19 replays failed at the receipt comparison, before the refusal-reason assertion. The mismatched head reached the receipt path even though the later receipt check still stopped the write. N20 reached external writes instead. These are distinct effects.

## Adjacent publisher checks

| Mutation | Selected result |
| --- | --- |
| Drop the live `merged`, `state !== "open"`, or `draft` refusal, individually | Decisions `checks live eligibility at first publish`: the corresponding merged, closed or draft case writes a status (one assertion failure per mutant). |
| Drop the live `state !== null` allowance | The unavailable-state case in the same table fails because a valid publication is refused. |
| Remove the expected-head presence check | `merge-arming.test.ts`: “publishApprovalStatus stamps the bound PR on an AS-05 record with zero mentions” throws in the production refusal message. Runtime exception, not counted as a named assertion kill. |
| Drop the recorded binding's second head comparison | 35 selected bound-delivery cases pass; they do not replay a push between the two bound-PR reads. No kill claimed. |
| Drop the expected-PR identity comparison | Republish: both “refuses a retargeted failed first publish without status writes” variants return 500, not 409. This is a refusal-contract failure, not evidence that a status was written. |
| Do not require a delivery receipt in the claim | Republish: both receipt-absent rows of “requires a board receipt” return 500, not 409. No publication claim. |
| Skip receipt consumption after a successful write | Decisions: the exact-match controls fail in all three doors; the receipt does not become consumed. |
| Drop the cached-mention read's auth, 404, 429, or network-error classification branch, individually | Selected tests pass (12, 7, 3 and 2 cases respectively). No coverage claim for these response classifications. |

## Clean run and limits

- Decisions: 275 passed with pristine production source.
- Republish and Reconciler: 20 selected guard cases passed. The initial combined full-file run timed out at 100 seconds without a result; it is not counted as a pass.
- Local `node scripts/check-server-test-typecheck.mjs`: the initial Docker attempt timed out at 180 seconds without a compiler result; the named capped Docker rerun completed with zero new and zero baseline errors.
- This sweep does not establish that arbitrary guard changes fail tests. Live product validation was not run; the host uses Node 22 and the test containers use Node 24. Rollback: revert the test-only commits.
