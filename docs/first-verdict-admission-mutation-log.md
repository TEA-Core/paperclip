# First-verdict admission mutation log

Base: `fold/tea-patches-v2026.722.0` at `eb6370de63`, plus the first-verdict admission change. The tests drive real Express routes and embedded PostgreSQL (`issue-execution-decisions-routes.test.ts`) and pure helpers (`first-verdict-seat-and-binding.test.ts`). The GitHub transport and credential lookup are scripted.

Method: replace one named production expression in a scratch copy. Bind-mount only that copy over the original inside a single-use Docker container (image `node:24.22.3`, `--cpus 4 --memory 8g`, no network, one Vitest worker). The worktree is never modified; deleting the scratch copy restores the original source. Run `vitest run` on the two files with `-t "SUP-24409|first verdict|merged-first gate|metadata-only linked PR|as no record"` (59 tests). A named assertion failure counts as a kill. A setup error or a runtime exception alone does not.

Control `C0` (an identical copy of `merge-arming.ts`): 59 passed, 0 failed.

## Resolver (`server/src/services/merge-arming.ts`)

| ID | Guard | Mutation | Named tests and observed result |
| --- | --- | --- | --- |
| M1 | G1 | Keep the unconditional refusal when no reviewed head is recorded (`return refusal`). | 31 failures. The 7 success rows get 409 `approval_final_delivery_preflight` instead of 200/201. The 16 refusal rows get a different `landingProofRefusal` code (`merged_first_reviewed_head_unrecorded`). The 4 board-door rows and the seated-board-user row get a different refusal body. Two drift rows fail with a `TypeError` on the missing refusal body; these are not counted. |
| M2 | G2 | `products.length !== 1` becomes `products.length < 1`. | 1 failure: "refuses a first verdict when two pull_request work products are linked". The refusal code is still `merged_first_verdict_ambiguous_delivery`, but it now comes from the locked recheck (G6): the reason reads "2 pull_request work products at the verdict (…)". The kill is the reason assertion. The locked check still refuses. |
| M3 | G3 | A refused live per-PR check is treated as passed with a placeholder head. | 8 failures: the still-open, closed-unmerged, wrong-base, fork-head, wrong-repository, stale-record, not-on-base and unreadable rows. Example: still-open expects `merged_first_pr_not_merged`, gets `landing_proof_pr_not_merged` from the board landing proof. |
| M4 | G4 | A live head that is not a full 40-hex SHA is accepted as the head. | 1 failure: "refuses a first verdict when the live head is not a full 40-hex SHA". Expects `merged_first_verdict_head_unbound`, `deterministic: true`; gets `landing_proof_unverifiable`, `deterministic: false`. |
| M5 | G5 | A refused board landing proof is treated as passed. | 2 failures: "refuses a first verdict when the head differs between the proof's two live reads" (200 in the batch run; 422 in the single-test re-run) and "refuses a first verdict when only agent-written records tie the merged pull request to the card" (422, Tier 1 possession refusal), where each expects 409. |
| M6 | G6 | `rows.length !== 1` becomes `rows.length < 1` under the lock. | 1 failure: "refuses a first verdict when a second work product is added after the merge proof": 200 instead of 409. |
| M7 | G7 | The locked row's identity check uses `&&` instead of `||`. | 1 failure: "refuses a first verdict when the linked work product is changed to another merge commit after the merge proof": 200 instead of 409. |
| M8 | G8 | A refused locked live recheck returns `ok: true`. | 1 failure: "refuses a first verdict when the pull request is no longer merged at the verdict's lock": 200 instead of 409. |
| M9 | G9 | The head comparison under the lock never refuses. | 1 failure: "refuses a first verdict when the landed head moves between the merge proof and the verdict's lock": 200 instead of 409. |

## Seat helper and decision binding (`server/src/services/issue-execution-policy.ts`)

| ID | Guard | Mutation | Named tests and observed result |
| --- | --- | --- | --- |
| M10 | G10 | Drop `decision.stageId !== state.currentStageId`. | 2 failures, `seatedAgentStageReviewer`: "refuses when the decision is on another stage" and "refuses when the stage pointer moved off the stage": `true` instead of `false`. |
| M11 | G11 | Drop `participant.agentId !== actorAgentId`. | 2 failures: `seatedAgentStageReviewer` "refuses when the seated agent id equals the actor's in another letter case" (`true` instead of `false`), and the route drift row "when the seated participant's id is rewritten in another letter case" (200 instead of 409). |
| M12 | G12 | The policy membership check always returns `true`. | 3 failures, `seatedAgentStageReviewer`: "refuses when the policy seats another agent on the stage", "refuses when the policy has no such stage" and "refuses when the policy is missing": `true` instead of `false`. |
| M17 | G17 | The first-verdict tag no longer binds the decision row (`return binding`). | 8 failures: `certifiedExecutionDecisionBinding` "binds the decision to the verified landed head of its own first-verdict tag" (the round's recorded head is returned), and the 7 route success rows (`decisions[0]` lacks `deliveredHeadSha` = landed head). |

## Route admission (`server/src/routes/issues.ts`)

| ID | Guard | Mutation | Named tests and observed result |
| --- | --- | --- | --- |
| M13 | G13 + G14 | `seated` is always `true` (any actor, any door). | 7 failures: the 3 board stage-decision rows get 200 `{"outcome":"approved",…}` instead of 409; "refuses even the seated board user" gets 200; the 2 stage-drift rows "letter case" and "ladder no longer pending" get 200. The drift row "another agent is seated on the stage" still passes: the decision snapshot compare refuses it before the preflight. |
| M14 | G14 | The locked drift branch is removed (falls to the unrecorded-head refusal). | 2 failures: the drift rows "when the seated participant's id is rewritten in another letter case" and "when the ladder is no longer pending": `merged_first_reviewed_head_unrecorded` instead of `merged_first_verdict_stage_drift`. |
| M15 | G15 | The locked recheck refusal never throws. | 4 failures: the moved-head, no-longer-merged, added-work-product and changed-merge-commit rows: 200 instead of 409. |
| M16 | G16 | The first-verdict tag is written without `headSha`. | 7 failures: every success row; `finalDeliveryUncertified` has 3 keys instead of 4, and the decision row is not bound to the landed head. |
| M18a | G18 | The status PATCH door passes no agent (`verdictActorAgentId = null`). | 13 failures: the 6 PATCH success rows get 409 `approval_final_delivery_preflight`; the 4 locked-refusal rows and the 3 drift rows get a different refusal code. |
| M18b | G18 | The board stage-decision door passes the seated participant's agent id. | 4 failures: the 3 board stage-decision rows and "refuses the board's stage decision for the seated reviewer": 200 `{"outcome":"approved",…}` instead of 409. |
| M18c | G18 | The approval-comment door passes no agent. | 1 failure: "records the first verdict submitted as the seated participant's approval comment": 409 instead of 201. |

## Reading the results

- Every mutant is killed by at least one named assertion. No mutant survived.
- M2 shows the layered defence: without the proof-time length check, the locked recheck (G6) still refuses an ambiguous delivery. Only the refusal text moves.
- M3, M4 and M5 show that the board landing proof repeats most of the live checks. The per-PR check and the head-shape check are still observable: each has its own refusal code, and the proof's code differs.
- M13 removes the seat check in both the unlocked and the locked call. M14 removes only the locked drift branch, and M10 to M12 break one condition of the seat helper each.
