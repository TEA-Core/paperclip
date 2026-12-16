# Uncertified-head guard mutation log

Scope: the guards that keep a stage approval admitted over a card with no
open PR from ever stamping a head its final-delivery preflight did not
certify. Production code is unchanged by the change that adds this log; the
log records a mutant sweep run against the tests.

Base: `fold/tea-patches-v2026.722.0` at `67174b3fe1`. Method: apply exactly
one mutant to one production file, run the named test with
`npx vitest run <file> -t <filter> --maxWorkers=1` on the embedded-Postgres
harness, restore the file with `git checkout`, and verify the tree is clean.
A mutant is killed when the named test fails with it applied. Every row
below was executed in this sweep; no kill is claimed without a run.

| Mutant | Guard it breaks | Killing test | Result |
| --- | --- | --- | --- |
| W5: reconciler tag guard narrowed to anchored cards | reconciler skip for a tagged decision | `approval-status-reconciler.test.ts`: "skips an uncertified no-pr decision with no anchored head and never stamps its later-linked PR (SUP-24556 W5)" | killed, 1 failed |
| W6: republish tag guard narrowed to cards with no recorded delivery binding | republish refusal for a tagged decision | `merge-arming-republish.test.ts`: "refuses a tagged decision that later recorded a delivery binding without stamping (SUP-24556 W6)" | killed, 1 failed |
| A5 (round-2 N9): the tag write drops `...prior` | prior `approvalStatus` preservation | `issue-execution-decisions-routes.test.ts`: "keeps a prior approvalStatus when tagging an uncertified no-pr decision (SUP-24556 N9)", 3 doors | killed, 3 failed |
| G1 (round-2 M16): the preflight gate drops `!ladderIsTerminallyApproved` | no delivery verdict for a non-terminal ladder | `issue-execution-decisions-routes.test.ts`: "admits a mid-ladder approve over a draft delivery without a delivery verdict (SUP-24556 M16)", 3 doors | killed, 3 failed |
| W1: republish tag guard disabled | republish refusal | the end-to-end test below and the guard table below | killed in both files |
| W2: reconciler tag guard disabled | reconciler skip | the end-to-end test below | killed |
| H1: post-commit hook tag guard disabled | hook skip | "never stamps a PR linked between a no-pr preflight and the post-commit hook", 3 doors | killed, 3 failed |
| RD1: the shared reader drops the decision-id match | a stale tag has no effect | "still republishes when the uncertified tag belongs to an earlier decision" and the guard table's stale row | killed in both files |
| A1: the admit drops the `no-pr:` check | only a `no-pr` verdict is admitted | "still refuses a stage-1 approve over a draft delivery", 3 doors | killed, 3 failed |
| A6: the tag is not written | the tag itself | "records a stage-1 approve over a card with no own PR and advances to the post_merge stage", 3 doors | killed, 3 failed |
| RD3: the shared reader drops the `"reason" in` requirement | a tag with a decision id but no reason key | no test | survived, stated residual below |

New coverage in the same change:

- End to end, per stage door (PATCH, approval comment, board stage
  decision): a real `no-pr` stage approve writes the tag through the
  preflight, PR #42 is linked afterwards with a ready receipt, then the
  republish route answers 409 `head_uncertified` and a reconciler tick
  skips `head_uncertified` once; no status is written and the receipt stays
  ready. File: `issue-execution-decisions-routes.test.ts`, filter
  `SUP-24814`.
- A four-row table over one seeded setup in `merge-arming-republish.test.ts`
  (filter `SUP-24814`): a current tag with no binding, a current tag with a
  recorded delivery binding, a current tag whose reason is not a string,
  and a tag left by an earlier decision. Each row reads back the decision id
  match, the reason shape, and the binding presence before the call, then
  asserts the HTTP answer, the GitHub call count, the receipt state, and
  the published head.
- The N9 fixture now also seeds a pending `autoMergeDisarm` record and
  asserts it survives the tag write. The retry sweep selects cards on that
  record's presence and a release refuses while it is unsettled, so losing
  it is consumer-visible.

Residual RD3: `readUncertifiedFinalDelivery` in
`server/src/services/merge-arming.ts` returns `undefined` for a tag object
that carries a `decisionId` but no `reason` key, while a non-string reason
refuses. The shape is unreachable through the only writers, which always
write a string reason: the `no-pr` admit, the zero-delta admit, and the
merged-before-verdict admit in `preflightTerminalApproval`
(`server/src/routes/issues.ts`). No production change is made for it; the
mutant that drops the `"reason" in` check stays survived by design and is
recorded here instead of being pinned by a test of unreachable state.

Live validation was not run: the tests above ran on the host harness, and
no deployment, migration, or credential change is part of this change.
Rollback is a revert of the test-only commits.
