# First-verdict admission mutation log

This log records the mutation run of the first-verdict admission (the "First formal verdict on a merged-first landing" section of [the preflight contract](approval-final-delivery-preflight.md)). The tests drive real Express routes and embedded PostgreSQL (`server/src/__tests__/issue-execution-decisions-routes.test.ts`) and pure helpers (`server/src/__tests__/first-verdict-seat-and-binding.test.ts`). The GitHub transport and the credential lookup are scripted.

The run was made on the tree of the commit that holds this log. The three production files it mutates are byte-identical to `837977f9728546f72ed90b842a10b5fad0ff31bc`; the line numbers below are those of that revision and of this commit.

## Method

- One mutant is one edit in one production file (table below). The edit is applied to a scratch copy. The copy is bind-mounted over the original inside a single-use container (image `node:24.22.3`, `--cpus 4 --memory 8g`, no network). The checkout is never modified; deleting the copy restores the original source.
- Selection: 70 tests, with `-t "SUP-24409|first verdict|merged-first gate|metadata-only linked PR|as no record"` on the two files above. The control (`C0`, an identical copy of `merge-arming.ts`) passed 70 of 70.
- A mutant is killed when at least one named assertion fails. A setup error, a timeout or an exception without a failed assertion does not count.
- Result: 20 mutants, 20 killed, 0 survived.

## Re-run one mutant

```sh
# 1. Apply the edit of one row to a scratch copy of the production file. Never edit the checkout.
# 2. Bind-mount the copy over the original and run the selection:
docker run --rm --network none --cpus 4 --memory 8g --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -e CI=1 -v "$PWD":/w \
  -v "$PWD/scratch/M2.merge-arming.ts":/w/server/src/services/merge-arming.ts:ro \
  -w /w/server node:24.22.3 node node_modules/vitest/vitest.mjs run \
  src/__tests__/issue-execution-decisions-routes.test.ts src/__tests__/first-verdict-seat-and-binding.test.ts \
  -t "SUP-24409|first verdict|merged-first gate|metadata-only linked PR|as no record" --reporter=json
```

Read the failed assertion names from the JSON report and compare them with the "Killing tests" column.

## Guards and mutants

A guard is one branch condition of the admission. Every mutant removes or weakens one guard.

| ID | Guard | Site | Edit |
| --- | --- | --- | --- |
| M1 | G1: with no recorded reviewed head, the resolver returns a first-verdict landing, not a refusal | `server/src/services/merge-arming.ts:4203-4208` | `return resolveFirstVerdictLanding(…)` becomes `return refusal` |
| M2 | G2: exactly one `pull_request` work product at the proof | `merge-arming.ts:4317-4318` | `products.length !== 1` becomes `products.length < 1` |
| M3 | G3: the live per-pull-request check must pass | `merge-arming.ts:4327-4328` | a refused `checkMergedPullRequestClaimLive` result is replaced by a passing result with a placeholder head (`0` × 40) |
| M4 | G4: the live head is a full 40-hex SHA | `merge-arming.ts:4336-4337` | `readFullSha(checked.live.headSha)` becomes `readFullSha(…) ?? checked.live.headSha` |
| M5 | G5: the board landing proof must pass | `merge-arming.ts:4346-4347` | a refused `verifyBoardLandingProof` result is replaced by a passing proof |
| M6 | G6: exactly one `pull_request` work product under the row lock | `merge-arming.ts:4486-4489` | `rows.length !== 1` becomes `rows.length < 1` |
| M7 | G7: under the lock, the row names the same pull request at the same merge commit | `merge-arming.ts:4504` | `!namesSamePullRequest \|\| … !== firstVerdict.mergeCommitSha` becomes `… && …` |
| M8 | G8: under the lock, the live check of that pull request must pass | `merge-arming.ts:4518-4520` | `if (!checked.ok) return { ok: false, code, reason }` becomes `return { ok: true, latestMergedAtMs: null }` |
| M9 | G9: under the lock, the pull request is still at the bound head | `merge-arming.ts:4520` | `liveHead !== firstVerdict.headSha` becomes `liveHead !== firstVerdict.headSha && false` |
| M10 | G10: the decision approves the pending stage | `server/src/services/issue-execution-policy.ts:3357` | drop `\|\| decision.stageId !== state.currentStageId` |
| M11 | G11: the current participant is exactly the actor | `issue-execution-policy.ts:3359` | drop `\|\| participant.agentId !== actorAgentId` |
| M12 | G12: the policy seats the actor on the stage | `issue-execution-policy.ts:3360-3361` | `return (policy?.stages ?? []).some(…)` becomes `return true \|\| …` |
| M13 | G13: the actor is the seated agent reviewer (unlocked and locked call) | `server/src/routes/issues.ts:5416-5421` | `const seated = seatedAgentStageReviewer(…)` becomes `const seated = true` |
| M14 | G14: under the lock, a moved seat refuses as stage drift | `issues.ts:5424-5425` | the `else if (… firstVerdictSeatedAgentId === options.actorAgentId)` branch becomes `else if (false)` |
| M15 | G15: a refused locked recheck refuses the verdict | `issues.ts:5484-5485` | `if (!recheck.ok)` becomes `if (!recheck.ok && recheck.code === "no_such_code")` |
| M16 | G16: the tag carries the bound head | `issues.ts:5542-5544` | delete `headSha: firstVerdict.headSha` from `finalDeliveryUncertified` |
| M17 | G17: the decision row is bound by its own tag | `issue-execution-policy.ts:3333-3335` | `return { ...binding, deliveredHeadSha: headSha }` becomes `return binding` |
| M18a | G18: the status PATCH passes the agent behind the request | `issues.ts:23897-23898` | `verdictActorAgentId` becomes `null` |
| M18b | G18: the board stage decision does not impersonate the seat | `issues.ts:15743-15749` | the locked call of the board stage decision passes `actorAgentId` = the locked row's `currentParticipant.agentId` |
| M18c | G18: the approval comment passes the agent behind the request | `issues.ts:32296-32297` | `verdictActorAgentId` becomes `null` |

## Results

"Failed" counts the selected tests that fail under the mutant; the M1 row separates failed assertions from the two rows that fail with an exception. Every mutant is killed by at least one named assertion, so no mutant is equivalent to the original: each one changes at least one observable answer (a status, a refusal code, a refusal reason, a bound head, or a helper result). The last column says what a survivor of that mutant would mean.

| ID | Failed of 70 | Killing tests | What a survivor would mean |
| --- | --- | --- | --- |
| M1 | 39 | 37 failed assertions: the 7 success rows (409 instead of 200 or 201), the replay rows (2), the reviewer/author rows (2), the company/card-scope rows (2), the statement-count rows (2), the 16 table-driven refusal rows (another refusal code), the 2 actor-bound rows, the stage-drift row "another agent is seated on the stage", and the 3 board-door rows. The other 2 stage-drift rows fail with a `TypeError` on the missing refusal body; they are not counted | the suite could not tell an admitted first verdict from a refused one |
| M2 | 1 | refusal row "two pull_request work products are linked" (the refusal reason now comes from the lock) | the proof-time check and the locked check (G6) refuse with the same text; that is a duplicated refusal, not an admission |
| M3 | 8 | refusal rows: still open, closed without merging, another base branch, a fork head, another repository, a stale merge-commit record, merge commit not on the base branch, GitHub cannot read the pull request | every refusal of the per-pull-request check is repeated by the board landing proof with the same code |
| M4 | 1 | refusal row "the live head is not a full 40-hex SHA" (`merged_first_verdict_head_unbound`, not `landing_proof_unverifiable`) | the proof refuses a non-SHA head with the same code as the head check |
| M5 | 2 | refusal rows "the head differs between the proof's two live reads" and "only agent-written records tie the merged pull request to the card" | the verdict refuses without the board proof exactly as it refuses with it |
| M6 | 1 | refusal row "a second work product is added after the merge proof" (200 instead of 409) | an ambiguous delivery is admitted under the lock |
| M7 | 1 | refusal row "the linked work product is changed to another merge commit after the merge proof" (200) | a changed delivery is admitted under the lock |
| M8 | 1 | refusal row "the pull request is no longer merged at the verdict's lock" (200) | an unmerged pull request is admitted under the lock |
| M9 | 1 | refusal row "the landed head moves between the merge proof and the verdict's lock" (200) | a moved head is bound |
| M10 | 2 | unit rows "refuses when the decision is on another stage" and "refuses when the stage pointer moved off the stage" | a decision on another stage could count as the pending stage's verdict; no route row reaches this condition, because the engine's seat check refuses such a request before the preflight |
| M11 | 2 | unit row "refuses when the seated agent id equals the actor's in another letter case", and stage-drift row "the seated participant's id is rewritten in another letter case" (200) | an id that differs by letter case is admitted |
| M12 | 3 | unit rows "refuses when the policy seats another agent on the stage", "… has no such stage", "… is missing" | an actor who is the current participant but not a participant of the policy is admitted; no route row reaches this condition, because the engine already requires policy membership |
| M13 | 7 | the 3 board-door rows and the actor-bound rows "refuses the board's stage decision for the seated reviewer" and "refuses even the seated board user" (200 instead of 409); stage-drift rows "letter case" and "the ladder is no longer pending" (200) | the board, a user seat or any agent submits the reviewer's first verdict. The stage-drift row "another agent is seated on the stage" still passes: the engine's seat check refuses it before the preflight |
| M14 | 2 | stage-drift rows "letter case" and "the ladder is no longer pending" (`merged_first_reviewed_head_unrecorded`, not `merged_first_verdict_stage_drift`) | a moved seat refuses with the unrecorded-head code and remedy instead of the drift code |
| M15 | 4 | refusal rows "a second work product is added after the merge proof", "… changed to another merge commit …", "… no longer merged at the verdict's lock", "the landed head moves between the merge proof and the verdict's lock" (200) | a refused locked recheck is ignored |
| M16 | 13 | the 7 success rows, the replay rows (2), the reviewer/author rows (2) and the company/card-scope rows (2): the tag has 3 keys, not 4 | the verdict is recorded without the head it is bound to |
| M17 | 14 | unit row "binds the decision to the verified landed head of its own first-verdict tag", and the same 13 route rows as M16 (`deliveredHeadSha` is not the landed head) | the decision row and the tag can name different heads |
| M18a | 19 | every row that submits through the status PATCH and needs the admission: the 6 PATCH success rows (409), the replay row, the reviewer/author rows (2), the company/card-scope rows (2), the 4 locked-refusal rows and the 3 stage-drift rows (another refusal code), and the statement-count row (409) | the status PATCH cannot submit a first verdict at all |
| M18b | 4 | the 3 board-door rows and the actor-bound row "refuses the board's stage decision for the seated reviewer" (200) | the board stage decision records the reviewer's first verdict |
| M18c | 3 | "records the first verdict submitted as the seated participant's approval comment", the replay row "approval comment", and the statement-count row "approval comment" (409) | the approval comment cannot submit a first verdict |

### Reading the results

- M2, M3, M4 and M5 show the layering. The board landing proof repeats the merged, base, repository and merge-commit checks, and the locked recheck repeats the single-product check. A mutant that removes one layer still refuses, with another code or reason. Each mutant is killed by that difference, so no layer is silently redundant in its observable answer.
- M10, M11 and M12 each remove one condition of the seat helper. Two of the three are killed by unit rows only. The route suite cannot reach the removed condition, because the engine's own seat check refuses the request earlier; the helper is defense in depth for the preflight.
- M13 removes the seat check at both calls. M14 removes only the locked drift refusal. M18b shows the board door impersonating the seat.

### The 8 authority replays

The release-assurance report asked for these eight author entries to be replayed on the final tree: M6, M7, M8, M9 (the locked delivery identity and head), M10, M11, M12 (the seat helper) and M18b (the board door). All eight are in the run above and all eight are killed.
