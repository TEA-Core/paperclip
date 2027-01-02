# Execution Policy: Review & Approval Workflows

Paperclip's execution policy system ensures tasks are completed with the right level of oversight. Instead of relying on agents to remember to hand off work for review, the **runtime enforces** review and approval stages automatically.

## Overview

An execution policy is an optional structured object on any issue that defines what must happen after the executor finishes their work. It supports three layers of enforcement:

| Layer | Purpose | Scope |
|---|---|---|
| **Comment required** | Every agent run must post a comment back to the issue | Runtime invariant (always on) |
| **Review stage** | A reviewer checks quality/correctness and can request changes | Per-issue, optional |
| **Approval stage** | A manager/stakeholder gives final sign-off | Per-issue, optional |

These layers compose. An issue can have review only, approval only, both in sequence, or neither (just the comment-required backstop).

## Data Model

### Execution Policy (issue field: `executionPolicy`)

```ts
interface IssueExecutionPolicy {
  mode: "normal" | "auto";
  commentRequired: boolean;       // always true, enforced by runtime
  stages: IssueExecutionStage[];  // ordered list of review/approval stages
}

interface IssueExecutionStage {
  id: string;                                 // auto-generated UUID
  type: "review" | "approval";                // stage kind
  phase?: "pre_merge" | "post_merge";         // default pre_merge; see doc/execution-semantics.md
  approvalsNeeded: 1;                         // multi-approval is not supported yet
  participants: IssueExecutionStageParticipant[];
}

interface IssueExecutionStageParticipant {
  id: string;
  type: "agent" | "user";
  agentId?: string | null;    // set when type is "agent"
  userId?: string | null;     // set when type is "user"
}
```

Participants can be either agents or users. Each stage can have multiple participants; the runtime selects the first eligible participant, preferring any explicitly requested assignee while excluding the original executor.

Saving reviewers or approvers retains the existing order of the stage types.
Newly added stage types follow the retained stages.

### Execution State (issue field: `executionState`)

A full execution state tracks where the issue currently sits in its policy workflow:

```ts
interface IssueExecutionState {
  status: "idle" | "pending" | "changes_requested" | "completed";
  currentStageId: string | null;
  currentStageIndex: number | null;
  currentStageType: "review" | "approval" | null;
  currentParticipant: IssueExecutionStagePrincipal | null;
  returnAssignee: IssueExecutionStagePrincipal | null;
  completedStageIds: string[];
  lastDecisionId: string | null;
  lastDecisionOutcome: "approved" | "changes_requested" | null;
}
```

A workflow reset clears the active state. If the card has recorded delivery
agents, the reset keeps only `deliveredByAgentIds` so the [self-approval
guard](../branch-protection.md#delivery-self-approval-and-guard-b) still
recognizes them. A state with that sole key is equivalent to absent state for
review availability and background scheduling and recovery. An empty object
does not qualify as a reset.

### Execution Decisions (table: `issue_execution_decisions`)

An audit trail of every review/approval action:

```ts
interface IssueExecutionDecision {
  id: string;
  companyId: string;
  issueId: string;
  stageId: string;
  stageType: "review" | "approval";
  actorAgentId: string | null;
  actorUserId: string | null;
  outcome: "approved" | "changes_requested";
  body: string;              // required comment explaining the decision
  createdByRunId: string | null;
  deliveredHeadSha: string | null;    // delivered head the decision was made on; for the decision that stamps finalDelivery, the head its preflight certified
  reviewRoundStartedAt: Date | null;  // review round (stage pendingSince) it was made in
  createdAt: Date;
}
```

## Workflow

### Happy Path: Review + Approval

```
┌──────────┐    executor     ┌───────────┐   reviewer    ┌───────────┐   approver    ┌──────┐
│  todo     │───completes───▶│ in_review  │───approves───▶│ in_review │───approves───▶│ done │
│ (Coder)  │    work         │ (QA)      │               │ (CTO)     │               │      │
└──────────┘                 └───────────┘               └───────────┘               └──────┘
```

1. **Issue created** with `executionPolicy` specifying a review stage (e.g., QA) and an approval stage (e.g., CTO).
2. **Executor works** on the issue in `in_progress` status.
3. **Executor transitions to `done`** — the runtime intercepts this:
   - Status changes to `in_review` (not `done`)
   - Issue is reassigned to the first reviewer
   - `executionState` enters `pending` on the review stage
4. **Reviewer reviews** and transitions to `done` with a comment:
   - A decision record is created: `{ outcome: "approved" }`
   - Issue stays `in_review`, reassigned to the approver
   - `executionState` advances to the approval stage
5. **Approver approves** and transitions to `done` with a comment:
   - A decision record is created: `{ outcome: "approved" }`
   - `executionState.status` becomes `completed`
   - Issue reaches actual `done` status

### Changes Requested Flow

```
┌───────────┐   reviewer requests   ┌─────────────┐   executor    ┌───────────┐
│ in_review  │───changes────────────▶│ in_progress  │───resubmits──▶│ in_review │
│ (QA)      │                       │ (Coder)      │               │ (QA)      │
└───────────┘                       └──────────────┘               └───────────┘
```

1. **Reviewer requests changes** by transitioning to any status other than `done` (typically `in_progress`), with a comment explaining what needs to change.
2. Runtime automatically:
   - Sets status to `in_progress`
   - Reassigns to the original executor (stored in `returnAssignee`)
   - Sets `executionState.status` to `changes_requested`
3. **Executor makes changes** and transitions to `done` again.
4. Runtime routes back to the **same review stage** (not the beginning), with the same reviewer.
5. This loop continues until the reviewer approves.

### Durable Approvals Across a Reopen

Each stage decision is also stored as a row in `issue_execution_decisions`. A reopen (`done` or `cancelled` back to an open status) resets a non-completed [execution state](#execution-state-issue-field-executionstate). It keeps any completed projection and the decision rows. A `done` request on a card with no active stage (`PATCH /api/issues/:id`, or a recovery-action resolve to `done`) reads these rows. For that request, a stage is decided when its latest decision row is `approved` and that row still holds under the current policy:

- The row's stage type is the stage's current type.
- The decider is a current participant of the stage. For a board stage decision, the participant that the board decided for must still be a participant of the stage. This membership compare is exact, as for the other membership compares (see the case-fold boundary below): an agent id that matches a participant only by letter case is not a participant.
- The decider is neither a [delivery principal](../branch-protection.md#delivery-self-approval-and-guard-b), the current assignee, nor the user or agent that requests the `done`. The same exclusions apply to the participant represented by a board stage decision. This check compares agent IDs case-insensitively.
- No decision row exists for a stage that the policy no longer has. One such row cancels every approval.

A later `changes_requested` row cancels the approval. If a row does not hold, the stage is not decided, and the `done` request arms review again.

- When every stage is decided, the runtime does not change the status to `in_review`. The `done` closes on the recorded approvals, under the head rule below.
- Head rule. A `done` can close on approvals that are already recorded: a `done` that records no decision of its own (a `done` after a reopen when every stage is decided, a board `done` on a card whose `executionState` is `pending` (it closes through the guard's recovery from decision rows) or `completed`, a board `approve` on `POST /api/issues/:id/stalled-review-decision` that cannot record the pending stage's decision and closes the card directly, or the assignee's `done` on a completed ladder), or a final-stage approval (on `PATCH`, an approval comment, a review-escalation accept or a recovery-action resolve) that completes the ladder on the approvals of other stages. The rule applies to a card that has any row in `issue_execution_decisions` and records a delivery: a recorded delivery branch, a recorded delivery identity (`executionState.delivery`, also when the execution-workspace pointer is cleared), a `pull_request` work product, or a delivery receipt. On such a card, the close holds only when the delivered head is proven and every recorded approval that the close rests on was made on that head. A recorded delivery identity only marks the card as a delivery card; it does not prove a head. A `done` that records no decision of its own is held to the rule whenever the card has a decision row, even when it rests on no approved stage. Only a final-stage approval that rests on no other stage's recorded approval is exempt. A review ladder that records no delivery of any kind (a doc, plan or `record_only` card) closes as before, on a final-stage approval and on a `done` that records no decision of its own. Anything that is not known refuses the close:
  - The delivered head is the live full 40-hex head of the card's recorded delivery branch (the execution workspace branch on the project's GitHub repository). When the card records no delivery branch (it never branched, or workspace cleanup cleared the issue's execution-workspace pointer), or GitHub answers `404` for the branch, Paperclip first looks for a head in the card's merged delivery records in the database. That is the head of each `consumed` delivery receipt of the card (its approval status was published on exactly that head), for a `pull_request` work product of the card whose merge the merge sweep recorded (status `merged` and an `issue.work_product_updated` activity row of the `pr-delivery` system actor) and that only the merge sweep wrote. The work product's own `headSha` is the head the pull request was opened or posted at, not the head it merged at, so it does not count. Nor does a `ready` or `claimed` receipt, whose head was read while the pull request was open, or an `invalidated` one. If these records name exactly one head, that is the delivered head. When there are zero recorded merge heads and GitHub answers `404` for the delivery branch, the card's certified final delivery (`executionState.approvalStatus.finalDelivery`, recorded for the current decision) can prove the delivered head. The certificate must name a pull request in the recorded branch's repository. Repository owner and name comparisons ignore letter case. GitHub must report that exact pull request merged at the certified head, with the PR's head ref and repository matching the recorded delivery branch. When the card's recorded delivery base resolves to a branch name, the pull request must also have merged into that branch. If no branch name can be resolved, the remaining certificate checks still apply. After confirming the merge, Paperclip uses the same credential to confirm that the recorded branch ref returns `404` and then reads the branch's closed pull requests. Before accepting the certificate, Paperclip reads the branch ref once more with the same credential and requires another `404`. The fallback requires a readable merge time for the certified PR and a complete, readable list. It refuses if another PR from the same branch merged at a different head with a timestamp equal to or later than the certified merge time. Each closing-head proof, including a recheck under the issue row lock, gives GitHub reads and credential resolution a shared 10-second deadline. With no recorded delivery branch and no recorded merge head, the close is refused with `409 durable_approval_head_unproven` and `reason` `no_recorded_delivery_branch`. When the branch head cannot be read (a refused credential or a server error, or a deleted branch with neither a recorded merge head nor a qualifying certified PR), the `reason` is `delivery_head_unreadable`. When the records name two different heads, the `reason` is `recorded_merge_heads_conflict`.
  - The latest decision row of every stage that the close rests on must record exactly that head (`deliveredHeadSha`). After a reopen when every stage is decided, these are all the policy stages. Otherwise they are the stages that the state lists as completed or whose latest decision row is `approved`, and that are not skipped; a final-stage approval does not count its own stage. A row with another head, an abbreviated head, or no head (a legacy row) refuses the close with `409 durable_approval_head_mismatch`. The details name the closing head and each stage whose approval is not bound to it. The card stays open, and a review of the current head (status `in_review`) records new approvals.
  - The rule does not read `deliveryRequirement`: a `record_only` card that records a delivery is held to it too. A card with no decision row, or with no delivery record of any kind, closes as before. The board's `POST /api/issues/:id/record-only-disposition` is a separate disposition that does not apply this rule (see "Board record-only disposition" in `doc/SPEC-implementation.md`).
  - `PATCH /api/issues/:id`, an approval comment, a review-escalation accept, a recovery-action resolve and the stalled-review `approve` that closes directly check the rule before the write: a `done` that records no decision of its own before the done-transition guard, and a final-stage approval after the guard and the final delivery preflight, so their refusals come first. Each door checks the rule again under the issue row lock, where the delivered-head proof is read again from the live branch, the recorded merge head, or the certified merged PR. For a certified PR, the proof includes the delivery branch and PR number, so a change to either invalidates the proof even if the head SHA stays the same. A decision row on a card that had none, a changed or lost proof, or an approval on another head refuses the close with `409 durable_approval_close_conflict`. The stalled-review route has no override; the board uses `PATCH /api/issues/:id` with `durableApprovalCloseOverride`.
- Board override. `PATCH /api/issues/:id` accepts `durableApprovalCloseOverride: { "reason": "...", "issueId": "...", "headSha": "..." }`. The reason must have 10 to 2000 characters (otherwise `400`). `issueId` is the card's id. `headSha` is the head that the close was refused on: the `closingHeadSha` of a `durable_approval_head_mismatch` refusal, or `null` when no head is proven. Only a board user can send it; any other actor, a board MCP session included, gets `403 durable_approval_close_override_board_only`. The override is explicit and single use:
  - Another card, a card that is already closed, or a request that the head rule does not refuse gets `409 durable_approval_close_override_not_applicable`.
  - A `headSha` other than the refused head gets `409 durable_approval_close_override_head_mismatch`. Under the issue row lock, the head is read again; if it moved, the close gets `409 durable_approval_close_conflict`.
  - A reason that is already on an `issue.durable_approval_close_override` row of the company gets `409 durable_approval_close_override_consumed`. Write a new reason for each override.
  - The close then goes on without the proof and writes no completed `executionState`. In the same transaction, it records an `issue.durable_approval_close_override` activity row with the reason, the head and the refusal that it waived. The override waives only the head rule: the done-transition guard still applies. An approval comment, a review-escalation accept and a recovery-action resolve have no override.
- A close that holds goes to the done-transition guard. The guard reads the same decision rows and writes an `issue.done_transition_ladder_recovered_from_decisions` activity row, or it refuses the close for its own reason (for example a missing tier declaration or an unlanded delivery).
- Close-audit timing is path-dependent. On the normal close path the terminal status transition and the `issue.record_only_disposition` row for a `record_only` review-decision close must commit together. See [record-only Tier 2 probe outcomes](../approval-final-delivery-preflight.md#record-only-tier-2-probe-outcomes) for the failed-probe audit and notice. Other allowed-close tier rows are attempted best-effort inside that transaction, and the delivery-guard skip row is a post-commit write, so a rolled-back close leaves none of them. Exception: the preserved early board-bypass path writes its tier-skip and guard-skip rows immediately, so a rolled-back ordinary board close can leave both rows behind.
- The automatic row on a `record_only` review-decision close is an `issue.record_only_disposition` activity with detail `disposition: "close_record_only"` and `afterStatus: "done"`. No production code counts that row; the external board census reads it. The automatic row does not replace or invoke the board-only disposition route.
- A close after a reopen when every stage is decided, on a proven head, writes a completed `executionState`: `status` is `completed`, `completedStageIds` holds the policy's stages, and `lastDecisionOutcome` is `approved`. So the head review, the delivery-receipt recovery and merge arming read a completed ladder. The close does not restore `approvalStatus`. The head review refuses until a certified approval head is recorded again.
- `POST /api/issues/:id/delivery-receipt-recovery` refuses a `headSha` that is not the head that every approval was made on. If the latest decision row of a completed stage does not record exactly the requested full 40-hex head (another head, an abbreviated head, or no head), the request gets `409 approval_head_mismatch` before any GitHub read. A card that records no delivery branch gets `409 receipt_delivery_head_unproven` (`reason` `no_recorded_delivery_branch`) before any GitHub read. A ladder with an auto-skipped stage, a completed stage that is not in the policy, or a completed stage without a decision row is refused earlier by the stage-integrity check (`409` with `reason` `guard-b:skipped-stage`, `guard-b:stage-not-in-policy` or `guard-b:stage-without-decision`), so the head check only reads stages that were decided. The refusals that compare the request with the live pull request are also typed: `422 receipt_repository_mismatch`, and `409` with `receipt_pr_not_open`, `receipt_head_repository_mismatch`, `receipt_head_branch_unavailable`, `receipt_head_mismatch`, `receipt_delivery_branch_mismatch` or `receipt_idempotency_conflict`. A failed GitHub read of the pull request returns `502 receipt_pr_read_failed` with the upstream status in `upstreamStatus`.
- For `PATCH /api/issues/:id`, the runtime reads the policy, the execution state and the decision rows again under the issue row lock before it writes the close. If a change was committed after the first read (for example a review that was armed again, a `changes_requested` decision, or a policy edit), the runtime refuses the close with `409 durable_approval_close_conflict` and keeps that change. A recovery-action resolve makes this decision under the issue row lock from the start.
- A `done` on `PATCH /api/issues/:id` also compares the issue's `statusVersion` under the issue row lock. Every status write increments it, and so does an assignee change. If the status changed after the first read, also when it changed back to the same value (for example a concurrent close and then a reopen to `in_progress`), the runtime refuses the close with `409 done_close_status_conflict` and keeps the reopen. Exactly one increment with the same status and a changed assignee is an assignment write alone, and this comparison does not refuse it, unless that status is `blocked`: there one write can both reassign the card and record a new blocked decision, so the close is refused.
- When a `done` request on `PATCH /api/issues/:id` auto-skips a stage in the same request, the done-transition guard counts that stage as skipped. It trusts only a skip that the stored policy and the stored assignee would also produce, so a request that rewrites the policy or the participants cannot create a skip. When the stored execution state is absent or contains only delivery history, the done-transition guard also excludes completions that came from untrusted skips. If the policy, the assignee or the execution state changed after the first read and the stage is no longer skipped under the issue row lock, the runtime refuses the close with `409 execution_skip_close_conflict`. If the stored `executionState` is `pending` with a null `currentStageId`, or with a `currentStageId` that the policy does not have, no stage can be named as pending, so a `done` request that auto-skips a stage is refused with `409 execution_ladder_unresolvable` for any actor, the board included, on the first read and again under the issue row lock. Re-arm the execution policy, or have the board decide the stage through `POST /api/issues/:id/execution-stage/board-decision`, before closing. A `done` request that auto-skips no stage is not refused by this check.
- `POST /api/issues/:id/delivery-receipt-recovery` checks the decision rows, the recorded delivery branch and its live head again under the issue row lock, after its GitHub reads and before it writes the receipt. If the ladder is no longer terminally approved, the request gets `409 receipt_approval_changed`. If a stage decision on another head was recorded during those reads, it gets `409 approval_head_mismatch`. If the delivery branch was cleared or changed, or its head moved off the requested head or cannot be read, it gets `409 receipt_delivery_head_unproven` (`reason` `no_recorded_delivery_branch`, `delivery_branch_changed`, `delivery_head_changed` or `delivery_head_unreadable`). No receipt is written.
- The rules above apply only to those doors. The backstop sweep closes cards through the guard's recovery from decision rows, which counts every stage whose latest decision row is `approved`; it has the same behavior as before the rules were added.
- An approval given before a reopen counts for the close after the reopen only while the delivery branch head is still the head that approval was made on. After new commits are pushed, the close is refused until the new head is reviewed.
- The rows and the current policy cannot show two policy edits: removing a stage that had no decision, and changing the order of approved stages. After these edits, the approvals that remain still count.
- A board `done` or `cancelled` on a completed workflow keeps `executionState` (`completedStageIds` and `approvalStatus`). A board `backlog`, `todo`, `in_progress` or `blocked`, or a board assignee change, including a reassignment to a person, on a completed workflow also keeps that projection. It does not clear it. A patch that was computed before that projection committed, and that would set `executionState` to null, is checked again on the locked issue row. The clear is dropped when a fresh transition would keep the projection. A board `in_review` on that card is refused (`422`, "cannot move this issue to in_review"): the completed workflow has no active stage to re-arm, so the status write cannot skip the recorded review or start a new one. A further review is `PATCH /api/issues/:id` with `rearmExecutionPolicy: true` and a replacement `executionPolicy` in the same body. The re-arm seats the first stage that is not already in `completedStageIds`. A policy that only repeats the completed stage ids changes nothing. A replacement stage is pending, is not completed, and a `done` before that stage is decided does not close the card.

### Round Ceiling and Stall Escalation

Consecutive agent `changes_requested` decisions on one stage are counted in `executionState.changesRequestedCount`; a human decision resets the count. When the count reaches the round ceiling, the stage stays pending and is handed to the issue's responsible human instead of the implementer. The ceiling is `maxReviewRounds` when set; otherwise **10** for a policy that carries `stallEscalation` and **3** for a policy that does not, so the raised ceiling never applies without a stall arbiter.

A loop that stops making progress is caught earlier by the optional `stallEscalation`:

```json
{
  "stages": [
    { "type": "review", "participants": [{ "type": "agent", "agentId": "code-reviewer-agent-id" }] }
  ],
  "stallEscalation": { "afterRounds": 2, "toAgentId": "arbiter-agent-id" }
}
```

- On an agent `changes_requested` decision on a **review** stage, once the round count reaches `afterRounds`, the runtime checks for a stall signal:
  - **same head re-bounced**: the head delivered for this round (`executionState.deliveredHeadSha`, recorded from `deliveryIdentity.headSha` on the `in_review` transition) is the head the previous decision already bounced (`executionState.bouncedHeadSha`). `deliveryIdentity.headSha` must be a full git commit sha (40 or 64 hex digits, either case; surrounding whitespace is trimmed); a delivery that records no head, or a stored value that is not a full sha, never counts as the same head. The head is recorded only for a policy that carries `stallEscalation`; a policy without it keeps its execution state unchanged. Every delivery write, on any card with or without `stallEscalation`, refuses a `deliveryIdentity.headSha` that is not a full git sha (40 or 64 hex digits) with 400.
  - **code acceptable**: the reviewer's decision comment has a line that is exactly `Code acceptable: yes` (case-insensitive; it may be a list item or quote and may bold the key or the answer), meaning the remaining finding is not something the implementer can change. Prose that mentions the phrase, a line that adds text after `yes`, or a marker line inside a fenced code block (```` ``` ```` or `~~~`) does not count.
- With a stall signal, the stage stays pending on the same issue and is handed once to `toAgentId` (recorded in `executionState.stallHandoff` and as an `issue.review_stall_escalated` activity, both in the transaction that records the reviewer's decision). The reviewer's decision is still recorded and the round count keeps running, so the ceiling still escalates to the human afterwards. On a card whose policy carries `stallEscalation`, every stage decision (with or without a stall signal) re-reads the issue under its row lock. When another decision was recorded or a hand-off record appeared since the request read the card, the request gets `409 review_stall_handoff_conflict`, so concurrent decisions are serialised and a plain bounce can never erase a hand-off. When the delivered head (`executionState.deliveredHeadSha`), the round ceiling, the stall policy or the stages changed since the read, the request gets `409 review_stall_policy_changed`, so a decision computed against a refreshed delivery or a lowered ceiling is never recorded. Either refusal writes no decision row, hand-off record or stage state.
- Every execution decision written by `PATCH /api/issues/:id`, by an approval comment (`## Review: APPROVED`) on `POST /api/issues/:id/comments`, or by accepting or rejecting a review round-cap escalation (`POST /api/issues/:id/interactions/:interactionId/accept` and `.../reject`), including one on a plain card that has neither `stallEscalation` nor a hand-off record, re-reads the issue under its row lock before the decision is written. When the round ceiling or any other stall-hold control, `executionState.currentStageId`, `executionState.currentParticipant` (agent ids compared case-insensitively; user ids compared case-sensitively), `executionState.delivery.prNumber`, `delivery.prUrl` or `delivery.headSha`, `executionState.deliveredHeadSha`, `executionState.lastDecisionId`, `executionState.changesRequestedCount` (a decrease is refused the same way as an increase), or the issue status differs from the snapshot the decision was computed from, the shared snapshot check returns `409 review_stall_policy_changed`. On the `PATCH /api/issues/:id` door, a stall card's changed `lastDecisionId` or `stallHandoff` instead returns `409 review_stall_handoff_conflict` before that snapshot check. API clients must handle both conflict codes. The refused request writes no decision row, comment, status change, wake or thread-interaction resolution (on the comment door that includes the comment itself; on the escalation accept and reject doors the decision commits in the interaction's own transaction, so the interaction stays pending and can be retried after re-reading the card). On `PATCH /api/issues/:id`, a decision that would reassign or close the card checks and, when needed, stops the current assignee's runner goal only after this lock-time compare has passed. Run cancellation follows a separate path: the matching issuer of a non-final workflow hand-off is not cancelled by its own hand-off PATCH; every other reassignment cancellation, including the issuer of a terminal approval, is attempted only after the issue update commits. An unconfirmed cancellation does not undo the committed update, so a terminal approval stays committed. See the active-lock lifecycle in `doc/execution-semantics.md` for the execution hold and failed cancellations. The goal stop polls for up to 30 seconds, so it cannot run while the issue row lock is held: the route compares, releases the lock, stops, then compares again inside the write transaction. A refusal whose snapshot is already stale at the first compare does not stop the goal or cancel the run. A snapshot that moves after that compare passes and before the write locks the row is still refused, and any goal stop or pre-write cancellation already authorized by the first compare is not rolled back. The shared final-delivery preflight folds agent-id case on every door that runs it (`PATCH /api/issues/:id`, the board stage decision, recovery resolution, the escalation accept and the approval comment): when it compares the execution policy it read before the external check with the policy under the row lock, agent ids in the stage participant lists and `stallEscalation.toAgentId` compare case-insensitively. The `PATCH` pre-certificate card compare folds the seated participant's agent id and the policy's agent ids the same way. User ids stay case-sensitive, and assignee-column ids are not folded. A case-only rewrite of an agent id is therefore the same agent; a user id that differs only in letter case is a different principal and is refused with `409`. The board `interrupt: true` option on `PATCH /api/issues/:id` and on the comment door is a separate path: it cancels the active run on an explicit board instruction before any execution-decision compare, so a board decision sent with `interrupt` and a stale snapshot cancels the run and then answers `409`. Allowed-close tier-skip rows are attempted best-effort inside the terminal transaction, while the repeat-capped delivery-guard skip row is attempted only after a successful commit; a refused or rolled-back close leaves neither row behind. A same-head refresh that adds only the pull-request number, or only the pull-request URL, is refused the same way. A `PATCH` close to `done` that records no decision (every stage holds a durable approval, or the card has no review ladder) takes the same lock-time snapshot compare and gets the same `409 review_stall_policy_changed` body. A measured no-repository close takes it after its own landing compare-and-set. The hand-off conflict (`409 review_stall_handoff_conflict`) is limited to stall cards.
- **Case-fold boundary.** The agent-id case folds above are stale-snapshot compares: they decide only whether the card changed between the request's read and the row lock. They never decide who may act. Three compares stay exact for agent and user ids: actor versus seat (the actor must be the seated `currentParticipant`), the approval-comment auto-approval gate on `POST /api/issues/:id/comments` (the commenting actor must be that seat), and stage membership (the seat must be a configured stage participant). An agent whose id matches the seat only by letter case cannot decide the stage. A seat whose agent id matches a configured participant only by letter case is not a member, so the next transition re-seats the configured participant and records no decision. Folding these compares would let a different principal string act on a stage, so they stay exact. The stall-arbiter identity checks below compare agent ids case-insensitively, and this boundary does not change them. A decision is computed from the request's unlocked read. A case-only rewrite of the seat or a participant agent id that lands between that read and the lock passes the folded compare, so the decision commits even though a fresh read would re-seat the stage first.
- `POST /api/issues/:id/recovery-actions/resolve` recomputes its decision from the locked row and can return `200` without recording one, for example when the resolving agent matches the seat only by letter case and the stage is re-seated instead. Its response carries `executionDecision`: the recorded decision (`id`, `stageId`, `stageType`, `outcome`), or `null` when the resolution recorded none. An idempotent replay of an already settled resolution omits the field. A `200` alone does not mean a decision was recorded.
- When two accepts or rejects of the same round-cap escalation race, the one that locks the card second gets `409 review_stall_policy_changed`. The message says that a concurrent decision on the stage also causes this refusal, and that the caller should not repeat a decision that is already recorded. A request that arrives after the escalation is already resolved gets `409 interaction_already_resolved` instead.
- The arbiter **advises only**: it can request changes with a directive (the issue returns to the implementer and the next delivery goes back to the stage reviewer) or park the issue `blocked`. An approval by the agent the stage-run's hand-off record names is refused (`422 stall_arbiter_cannot_approve`), even if a later policy edit lists it on the stage or names another arbiter.
- While it holds the stage, the arbiter may not write the issue's `executionPolicy` or `reviewPolicy` at all (stages, participants, ceiling, `stallEscalation`, or any other policy field): such a PATCH is refused with `403 stall_arbiter_policy_edit_refused` before the body is validated, so a malformed policy body gets the same refusal. A board operator owns policy changes during the hold.
- A stage-run is handed to the arbiter at most once. The arbiter is never the issue's return assignee or delivery author, and never a review-stage participant. Agent ids are compared case-insensitively and `toAgentId` is stored lowercase.
- An arbiter that cannot take work when the stall happens (paused, terminated, pending approval, or no longer in the company) gets no hand-off: the round falls through to the ordinary ceiling behaviour.
- Validation: `afterRounds` is a positive integer no greater than the round ceiling (10 unless `maxReviewRounds` is set); `toAgentId` must be an assignable agent in the issue's company and not paused when the policy write names it; routine dispatch re-applies the routine's stored policy without that availability check, so a routine whose arbiter was paused after it was saved still creates its card (the hand-off then falls back to the ceiling). At `afterRounds` equal to the ceiling, a responsible human receives the stage first; the arbiter acts at that round only when the issue has no responsible human. Without `stallEscalation` the loop keeps the ceiling of 3.
- Known limitation (SUP-23065): `stallEscalation` is an API-only policy field, like `maxReviewRounds`, `returnAssigneeAgentId` and `baseRef`. A board UI policy edit (reviewer change, monitor) and a PATCH that sends only `stages` replace the stored policy and drop the field. The card then returns to the ceiling of 3 with the human escalation; the required reviewer is never skipped. Set and maintain the field through the API.
- Rollback: a plain binary revert is unsafe. With the pre-R20 code a card whose stored policy carries `stallEscalation` still reads (`GET` 200), but its title, comment and stages PATCHes return 422 until the new code is back, because the old policy schema is strict and rejects the key; a policy replacement through the old API cannot clear it either. Before reverting the build, remove the field with this migration-free cleanup, in one transaction against the instance database:

  ```sql
  BEGIN;
  UPDATE issues SET execution_policy = execution_policy - 'stallEscalation' WHERE execution_policy ? 'stallEscalation';
  UPDATE projects SET default_execution_policy = default_execution_policy - 'stallEscalation' WHERE default_execution_policy ? 'stallEscalation';
  UPDATE companies SET default_execution_policy = default_execution_policy - 'stallEscalation' WHERE default_execution_policy ? 'stallEscalation';
  UPDATE routines SET execution_policy = execution_policy - 'stallEscalation' WHERE execution_policy ? 'stallEscalation';
  UPDATE routine_revisions SET snapshot = snapshot #- '{routine,executionPolicy,stallEscalation}' WHERE snapshot #> '{routine,executionPolicy}' ? 'stallEscalation';
  COMMIT;
  ```

  Then confirm each `SELECT count(*) FROM <table> WHERE <column> ? 'stallEscalation'` (and `snapshot #> '{routine,executionPolicy}' ? 'stallEscalation'` for `routine_revisions`) returns 0, and only then revert the build. A card held by its arbiter goes back to a configured reviewer on its next transition under either build. The execution-state keys (`deliveredHeadSha`, `bouncedHeadSha`, `stallHandoff`) need no cleanup: the pre-R20 state schema drops unknown keys.

### Policy Variants

**Review only** (no approval stage):
```json
{
  "stages": [
    { "type": "review", "participants": [{ "type": "agent", "agentId": "qa-agent-id" }] }
  ]
}
```
Executor finishes → reviewer approves → done.

**Approval only** (no review stage):
```json
{
  "stages": [
    { "type": "approval", "participants": [{ "type": "user", "userId": "manager-user-id" }] }
  ]
}
```
Executor finishes → approver signs off → done.

**Multiple reviewers/approvers:**
Each stage supports multiple participants. The runtime selects one to act, excluding the original executor to prevent self-review.

The server also refuses a write that seats the issue's creator agent or assignee agent as a reviewer or approver (`422 execution_policy_seat_conflict`). See `doc/execution-semantics.md` for the write paths judged and the repair limits.

## Comment Required Backstop

Independent of review stages, every issue-bound agent run must leave a comment. This is enforced at the runtime level:

1. **Run completes** — runtime checks if the agent posted a comment for this run.
2. **If no comment**: `issueCommentStatus` is set to `retry_queued`, and the agent is woken once more with reason `missing_issue_comment`.
3. **If still no comment after retry**: `issueCommentStatus` is set to `retry_exhausted`. No further retries. The failure is recorded.
4. **If comment posted**: `issueCommentStatus` is set to `satisfied` and linked to the comment ID.

This prevents silent completions where an agent finishes work but leaves no trace of what happened.

### Run-level tracking fields

| Field | Description |
|---|---|
| `issueCommentStatus` | `satisfied`, `retry_queued`, or `retry_exhausted` |
| `issueCommentSatisfiedByCommentId` | Links to the comment that fulfilled the requirement |
| `issueCommentRetryQueuedAt` | Timestamp when the retry wake was scheduled |

## Access Control

- Only the **active reviewer/approver** (the `currentParticipant` in execution state) can advance or reject the current stage.
- Non-participants who attempt to transition the issue receive a `422 Unprocessable Entity` error.
- Both approvals and change requests **require a comment** — empty or whitespace-only comments are rejected.
- The decision comment must be included in the same `PATCH /api/issues/{issueId}` request that changes the status. A prior `POST /api/issues/{issueId}/comments` entry remains normal discussion and does not satisfy the review/approval decision guard.
- Board stage override (`POST /api/issues/{issueId}/execution-stage/board-decision`, flag-gated by `PAPERCLIP_BOARD_STAGE_OVERRIDE`, board owner/admin only): when the decided stage is still `pending` on its `currentParticipant` (agent or user), the request must carry a non-empty `displacementReason` (at most 2000 characters; whitespace-only counts as missing). Without one the route returns `409` with `reason: "displacement_reason_required"` and writes nothing. With one, the `issue.board_stage_override` activity row also records `pendingState` (stage id, index, type, participant, `pendingSince`) and `reason`. The seated user participant deciding its own pending stage is recording its own verdict, not displacing anyone: no reason is required and no `pendingState` is recorded. An override that displaces nobody, or a participant that already decided, is unchanged. The displaced participant's later comment stays a plain comment.

## API Usage

### Recording review or approval decisions

```bash
PATCH /api/issues/{issueId}
{ "status": "done", "comment": "Reviewer decision: approve - implementation and tests look good." }
```

To request changes, send the target non-`done` status and the explanation together:

```bash
PATCH /api/issues/{issueId}
{ "status": "in_progress", "comment": "Reviewer decision: request changes - cover the retry edge case." }
```

Do not split a decision into `POST /comments` followed by a status-only `PATCH`; the runtime only records the decision from the `comment` field on the same status update.

### Setting an execution policy on issue creation

```bash
POST /api/companies/{companyId}/issues
{
  "title": "Implement feature X",
  "assigneeAgentId": "coder-agent-id",
  "executionPolicy": {
    "mode": "normal",
    "commentRequired": true,
    "stages": [
      {
        "type": "review",
        "participants": [
          { "type": "agent", "agentId": "qa-agent-id" }
        ]
      },
      {
        "type": "approval",
        "participants": [
          { "type": "user", "userId": "cto-user-id" }
        ]
      }
    ]
  }
}
```

Stage IDs and participant IDs are auto-generated if omitted. Duplicate participants within a stage are automatically deduplicated. Stages with no valid participants are removed. If no valid stages remain, the policy is set to `null`.

### Updating execution policy on an existing issue

```bash
PATCH /api/issues/{issueId}
{
  "executionPolicy": { ... }
}
```

If the policy is removed (`null`) while a review is in progress, the execution state is cleared and the issue is returned to the original executor.

### Advancing a stage (reviewer/approver approves)

The active reviewer or approver transitions the issue to `done` with a comment:

```bash
PATCH /api/issues/{issueId}
{
  "status": "done",
  "comment": "Reviewed — implementation looks correct, tests pass."
}
```

The runtime determines whether this completes the workflow or advances to the next stage.

### Requesting changes

The active reviewer transitions to any non-`done` status with a comment:

```bash
PATCH /api/issues/{issueId}
{
  "status": "in_progress",
  "comment": "Button alignment is off on mobile. Please fix the flex container."
}
```

The runtime reassigns to the original executor automatically.

## UI

### New Issue Dialog

When creating a new issue, **Reviewer** and **Approver** buttons appear alongside the assignee selector. Clicking either opens a participant picker with:
- "No reviewer" / "No approver" (to clear)
- "Me" (current user)
- Full list of agents and users

Selections build the `executionPolicy.stages` array automatically.

### Issue Properties Pane

For existing issues, the properties panel shows editable **Reviewer** and **Approver** fields. Multiple participants can be added per stage. Changes persist to the issue's `executionPolicy` via the API.

## Design Principles

1. **Runtime-enforced, not prompt-dependent.** Agents don't need to remember to hand off work. The runtime intercepts status transitions and routes accordingly.
2. **Iterative, not terminal.** Review is a loop (request changes → revise → re-review), not a one-shot gate. The system returns to the same stage on re-submission.
3. **Flexible roles.** Participants can be agents or users. Not every organization has "QA" — the reviewer/approver pattern is generic enough for peer review, manager sign-off, compliance checks, or any multi-party workflow.
4. **Auditable.** Every decision is recorded with actor, outcome, comment, and run ID. The full review history is queryable per issue.
5. **Single execution invariant preserved.** Review wakes and comment retries respect the existing constraint that only one agent run can be active per issue at a time.
