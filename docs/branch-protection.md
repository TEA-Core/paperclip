# Branch protection on the fold branch

SUP-13629 (disposition of the approval gap; parent SUP-13589). The merge gate
on `TEA-Core/paperclip` `fold/tea-patches-v2026.722.0` — the deployed line of
this repo, which is a vendor fold of upstream paperclip carrying TEA patches.

Prior state (measured live 2026-08-21): the fold had **no approval-bearing
gate at all**. Ruleset `20756420` required only `verify` and `e2e`;
`required_approving_review_count` was `0`; and `bypass_actors` listed the
repository **admin** (`RepositoryRole` `5`, `bypass_mode: pull_request`) — so
an admin could merge any PR, with no approval and no merge queue, by walking
through the ruleset. A gate an admin can walk through is not a gate.

## What is enforced today

One ruleset (`20756420` "fold merge queue", `target: branch`, include
`refs/heads/fold/tea-patches-v2026.722.0`) — there is **no** classic branch
protection on the fold branch (`GET /branches/fold/.../protection` answers
404). The ruleset is the whole gate:

| rule | value |
|---|---|
| `required_status_checks` | `verify`, `e2e`, `paperclip-approved-enforcer` |
| `merge_queue` | required, `SQUASH`, `ALLGREEN` |
| `pull_request` | `required_approving_review_count: 0` — deliberately: see below |
| `bypass_actors` | `[]` — empty (admin bypass removed by SUP-13629) |

Because the merge queue is required, every landing commit is re-checked on
`merge_group` — that is the enforcement point, and it is why the approval
guard is written to be *enforcing on `merge_group`* rather than only on
`pull_request`.

A second ruleset is active on this repository, `28410275`, which restricts
fold-shaped branch *names* at creation. It does not target the fold branch, so
it is not part of the merge gate above — see "Fold-shaped branch creation
restriction (SUP-25784)".

## Which mechanism was chosen, and why

A GitHub-native `required_pull_request_reviews` requirement is unsatisfiable by
this fleet: every agent pushes and merges as the single shared machine identity
`kronik187`, and GitHub forbids approving your own PR, so a native review
requirement would route every autonomous PR through one human — not a gate, a
stoppage. Instead the gate is the **`paperclip-approved-enforcer` required
status check** (`.github/workflows/paperclip-approved.yml` +
`scripts/ci/check-paperclip-approved.sh`), which reads the approval decision
from the control plane, where reviewer ≠ assignee is structurally enforced.
The non-pusher approval is real; it is recorded one layer up from GitHub.

### The consume-contract (pinned)

- On the current PR head, `paperclip/approved = success` from the control-plane
  App remains the normal path. The alternative is
  `release-assurance/approved = success` from the same App (creator user ID
  `317012809`), with description `released by release-assurance for <40-hex-head>`.
  The RA status target must be HTTPS
  `/api/issues/<card-uuid>/release-decisions?repo=<URI-encoded-owner/repo>&pr=<number>&head=<40-hex-head>&decision=<decision-uuid>&evidence=<64-hex-digest>`.
  The enforcer reads the latest entry in each context from the paginated
  `/commits/<head>/statuses` list, which includes creator attribution.
  Empty status fields are mapped to a `-` placeholder before parsing: a missing or null
  creator cannot inherit a description or target URL as its App identity.
  An array or object in a projected status field rejects the entire response
  rather than being coerced into a string or bypassed as an unrelated row.
  A present RA HOLD/NO-GO, untrusted producer, stale head or malformed target
  blocks both approval alternatives and both cardless waivers/override.
- The RA producer remains **shadow-only**: it records decisions and plans
  statuses but does not write to GitHub. Its current generic planned target is
  not an admitting RA stamp; a future publisher must emit the bound target
  above and its separate App-pinned `release-assurance/go` veto check before
  production enrollment can be enabled. This CI change publishes neither.
- Normal `paperclip/approved` is produced by `publishApprovalStatus` only when
  the card has an approved review stage and exactly one linked open PR. Nothing
  in this CI job writes either approval context.
- By event, `pull_request` is advisory (exit 0), `merge_group` fails closed
  (missing/pending/failed/unresolvable/API-error block), and `push` is a no-op.
  Both `.github/workflows/paperclip-approved.yml` and the early `Approval
  precondition` in `.github/workflows/pr.yml` invoke the same shell script on
  merge groups.
- **Override label** (SUP-20897): `override:paperclip-approval` lets a person
  approve one PR when the reviewer pipeline cannot publish the stamp. See
  [Override label](#override-label-sup-20897).
- The job lives in its **own workflow** so a `push` to the fold runs only the
  lightweight enforcer, not the full `pr.yml` suite.
- Fold adaptation: the merge-queue ref embeds the base branch, which itself
  contains slashes — `gh-readonly-queue/fold/tea-patches-v2026.722.0/pr-<N>-<sha>`.
  The queue-ref regex is `^gh-readonly-queue/.+/pr-([0-9]+)-[0-9a-f]+$`; the
  single-component agent-tools pattern would never resolve a fold queue entry
   and would deadlock the fold merge queue.

### First-publish recovery surface (SUP-14748)

The first `publishApprovalStatus` call can skip for reasons only a human
understands — a PR that was hand-merged or closed, a coordinating card that
merely cited a PR rather than delivering it, a head that moved between the
approval decision and the publish. The stamp cannot be manufactured by hand:
the enforcer rejects it, and a locally-written `paperclip/approved` would be a
contract violation (fake approval). For a skipped first publish, use the
**operator-invocable re-arm** route:

- `POST /api/issues/:issueId/merge-arming/republish` — board owner/admin only.
  An agent caller is refused (403) before any GitHub read or write. It is the
  sanctioned recovery for a skipped first publish; hand-writing the status on
  the PR head is still forbidden.
- It re-runs `publishApprovalStatus` **verbatim** — pinned to the decision-time
  head and with delivery identity enforced — rather than re-deriving anything.
  It is idempotent: if `executionState.approvalStatus.publishedHeadSha` is
  already set it returns `200 already_published` with no GitHub I/O; otherwise
  it resolves the decision head, re-publishes to the pinned head, and persists
  the certified head back to `executionState.approvalStatus` (so the reconciler
  and enforcer can verify it).
- It fails closed: `409` with a verbatim refusal when the card has no recorded
  `approved` decision, when ADR-073 stage-integrity (Guard B) does not hold,
  when the decision head cannot be positively resolved, or when the head moved
  between resolve and publish. Nothing is stamped in the failure case.
- **Delivery identity depends on who owns the workspace branch.** A card that
  owns its execution workspace is authorized against an exact match: the PR head
  ref must equal the branch recorded on that workspace. A card whose workspace
  row is a `shared_workspace` owned by a different issue has no branch of its
  own on that row — the recorded branch is the owner's — so it is authorized
  against its own identifier prefix on the PR head ref instead (`SUP-123-...`
  for card `SUP-123`). The repo half is identical in both cases: a PR in another
  repo is always refused (ADR-091 D5). A shared-workspace card whose head ref is
  unreadable, or which carries another card's prefix, is still refused.

For a reviewed head change **after the card is done**, use
`GET /api/issues/:issueId/merge-arming/head-review` and
`POST /api/issues/:issueId/merge-arming/approve-head`. Board owner/admin authority
is required; all non-board actors are refused. The decision shows the Guard A
delta, records the actor/head/reason, and stamps exactly the submitted SHA without
reopening stages. Equivalent tree/patch changes can be re-stamped automatically.
See [Approval-status reconciliation](approval-reconciliation.md) for the request
and refusal contract.


### Merge-queue ejection surface (SUP-15375)

A merge-queue ejection is otherwise invisible to agent tokens: the entry is
pulled, `autoMergeRequest`/`isInMergeQueue` revert to their never-queued state,
and the failing `merge_group` run lives on a `gh-readonly-queue/…` ref that
agents do not think to query (while `GET /branches/{b}/protection` is 403 for
the platform token). The compound case — `paperclip-approved-enforcer` reading
**green on the head** (advisory on `pull_request`) while the entry is not
approved — reads as "all checks green, mysteriously evicted."

When a required `merge_group` check fails a queue entry, a **trusted observer
workflow** — `paperclip-ejection-surface.yml`, triggered by `workflow_run` on
completion of the `PR` and `Paperclip Approval Enforcer` workflows — reacts to
the failed `merge_group` run and posts/updates a PR comment
(`scripts/ci/surface-merge-queue-ejection-react.sh`, which delegates the
post/update to `scripts/ci/surface-merge-queue-ejection.sh`). The artefact
names the failing required check and quotes the reason (a bounded tail of the
genuinely failed job's own log, read through the read-only actions API):

- a failed `Paperclip Approval Enforcer` run names
  `paperclip-approved-enforcer`;
- a failed `PR` run names the first failing **required** context (`verify` →
  `e2e`). A run that collapsed on the internal `Approval precondition` fast-gate
  (approval absent, so the required contexts never genuinely ran) posts nothing
  — the enforcer workflow's artefact owns that story — so a non-required check
  is never named as the ejected check
  (`merge-group-required-check-attribution`).

Each artefact:

- **Per-check marker** `<!-- paperclip:merge-queue-ejection:<check-name> -->` —
  re-queueing updates the right check's existing comment in place (PATCH)
  rather than stacking a new one, and a comment for one failing check is never
  clobbered by another's.
- **Names the failing check** and **quotes the reason** (a bounded tail of the
  genuinely-failed job's own log).
- **Reachable with the standard platform agent token** — it reads/writes PR
  comments via `gh api …/issues/{n}/comments`; no `checks:read`/admin.
- **Not on the enforcement path.** The gating workflows are unchanged: each
  required `merge_group` check still fails closed exactly as before, and this
  surface runs only after a run has already failed.

**Security boundary (merge-group-comment-token-executes-pr-code).** A
`merge_group`-triggered workflow is loaded from the `gh-readonly-queue` ref —
a tree the queued PR controls (it can rewrite `.github/workflows/*` itself) —
so ANY inline `run:` code in a `merge_group` job, and any token granted to it,
executes code a queued PR can edit. Rounds 5-8 tried to make the posting safe
inside those files (base-pinned fetch-and-run, then removing the inline
fallback) — but the invoking wrapper itself was still PR-controlled, so the
finding recurred. The write-capable token is therefore **never granted to
`pr.yml` or `paperclip-approved.yml` at all** (they are read-only gates), and
the posting implementation lives exclusively in `paperclip-ejection-surface.yml`
+ `scripts/ci/surface-merge-queue-ejection{-react,}.sh`:

- `workflow_run` reactors are loaded by GitHub from the **protected default
  branch**, which a queued PR cannot modify — the executed code is trusted fold
  content, not the triggering run's tree. This is GitHub's documented pattern
  for "an unprivileged run, then a privileged reaction".
- The reactor never checks out or executes anything from the triggering run
  (pwn-request guard): it consumes only GitHub's event metadata (re-verified
  via the API) and the run's jobs/logs through the read-only actions API. A
  queued PR can at most make its own run fail; the artefact it can influence is
  a truthful statement about that run on its own PR thread.

**Rollout.** The reactor workflow and both scripts land on the fold in this one
merge; there is no pre-rollout window where PR-controlled files carry a
write-capable fallback, because they never do. The reactor itself cannot fire
until it is on the protected default branch (the `workflow_run` trigger only
honours default-branch files), so the first real ejection after this PR merges
is also the first live exercise of the wiring.

### ADR-091 D1 delivery-identity evidence order (SUP-14824)

When resolving a card's delivery identity (`resolveDeliveryIdentity`), the
control plane consults evidence in strict priority order:

1. **Recorded delivery identity** (`issues.execution_state.delivery`) —
   written only through the write path below (the lease-holding run entering
   `in_review`, or a board refresh of a card already `in_review`). Contains
   `{ repo: { owner, repo }, branch, headSha, recordedByRunId, recordedAt }`
   plus an optional PR binding (`prNumber`, `prUrl`, `sourceIssueId`). When
   present and repo-resolvable (non-empty `repo.owner`, `repo.repo`, `branch`,
   and `headSha`), the D1 gate compares the linked PR's head against the
   **recorded** branch; the execution-workspace row is not consulted for the
   branch half.
2. **Execution-workspace row** — when no recorded identity exists, the
   delivery identity falls back to the card's `execution_workspaces` row
   (`branchName` + `repoUrl`). This is the pre-D1 behavior, preserved
   byte-identically for cards that have not yet been assigned a recorded
   identity.
3. **SUP-14783 shared-workspace fallbacks** — only reachable via the
   execution-workspace row when the workspace is shared (multiple cards on
   one branch). The `branchIsOwn` predicate (identifier-prefix match on the
   branch name) is **never** entered when a recorded identity is present.

**Fail-closed rule:** a recorded identity that is present but unusable
(missing `repo.owner`/`repo.repo`/`branch`/`headSha`, any of them empty, or a
`branch` that is not a valid git branch name, as a legacy record written before
the write-side check can be)
produces a named `delivery_identity_unresolved` refusal and never falls back
to the execution-workspace row. The named reason identifies which field is
missing so an operator can diagnose the write path.

**Write path (control-plane consume-contract):** the `PATCH /issues/:id`
route accepts a `deliveryIdentity` field. It is recorded only when either:
- the actor is an agent run holding the issue's lease (`executionRunId` or
  `checkoutRunId` matches) and the transition is **into** `in_review` (prior
  status was not `in_review`), or
- the actor is a **board** member and the card is **already** `in_review`
  (board refresh: re-record `branch`/`headSha`/`prNumber` after a redo push
  moved the PR head or the workspace drifted, instead of a database write).

Any other actor or transition is rejected with `422 delivery_identity_write_rejected`
and no partial write occurs. A board refresh that also changes `status` in the
same `PATCH` is refused the same way, because the final-delivery preflight and
the done-transition guards read the stored record, not the one in the request:
refresh the record first, then issue the verdict in a second `PATCH`.
`recordedByRunId` and `recordedAt` are server-owned (set from the actor
context), never client-supplied.

The board refresh path applies the anchoring rule, including the
identifier-prefix check: the recorded branch binds this card only when anchored
to it. It must equal the card's control-plane delivery branch
(or a legitimate ADR-083 carrier owner's branch), else `422
delivery_identity_branch_write_rejected`. The lease-holding agent path that
enters review does not apply that rule: it keeps its existing behaviour and can
still stamp an unanchored branch (including a lowercase-prefixed one such as
`sup-22-work`), because that path does not use the identifier-prefix helper.
A board refresh also needs the card's
identifier prefix on `branch` to stamp it onto this card's own `project_primary`
row that has no branch, or to record a card with **no** execution workspace
(that record must also bind a PR, `prNumber` and `prUrl`). A board refresh may
also record the exact branch of an ADR-083 carrier whose owner is already
done/cancelled (a terminal carrier), provided the record binds a PR (`prNumber`
and `prUrl`); approval later accepts it only as a merged delivery (see below).
A board refresh naming a non-terminal ancestor carrier's branch records a
child carrier claim under the same live proof as the executor's write (see
[Delivery identity](delivery-identity.md)).
Board attestation alone never turns an unanchored branch into the card's own
branch. Workspace provisioning applies the same anchor when it carries the
recorded branch onto a freshly minted or restored workspace row: the recorded
branch must carry the card's identifier prefix in every case, and equality with
the branch of the bound workspace row is not enough. The carry also never lands
on a restored row another issue owns (for example an ancestor-owned
`shared_workspace` row): that row keeps its own branch, so the card's recorded
branch is never read back as a legitimate carrier branch. Fresh rows and rows
the card owns are carried normally.

On both paths `branch` must also be a name git itself would accept as a branch
(`git check-ref-format --branch` rules: no empty name, lone `@`, leading dash or
the exact name `HEAD`; no control character or NUL, space, `~^:?*[\`, `..`,
`@{`, lone UTF-16 surrogate, doubled or edge slashes, trailing dot, or a
component that starts with `.` or ends in `.lock`). A name that is invalid, or that becomes invalid
after its well-formed `%HH` escapes are decoded (a bounded number of passes),
is refused with `422 delivery_identity_branch_write_rejected`; a lone `%` is an
ordinary character. Provisioning skips the branch carry for such a name.

On both paths `headSha` must be a full git commit sha (40 or 64 hex digits,
either case; surrounding whitespace is trimmed). The request schema refuses any
other value with `400`, on every card. A legacy record that holds another
non-empty value stays usable under the fail-closed rule above. The review
stall trigger that reads this head is described in
[Execution policy](guides/execution-policy.md).

A card's delivery branch can also be recorded only on one of its own earlier
workspace rows (for example by a board `PATCH` of the row's `branchName`). While
the card is `in_review`, and when neither the realized workspace nor the recorded
identity supplies a branch, provisioning carries that branch onto the fresh or
restored branchless row. A re-provisioned reviewer wake then keeps it, and the
final verdict is not refused with `delivery_identity_unresolved`.
The carry reads only the newest non-archived row whose source issue is this
card, in the same company and with the same repository URL, as stored before the
wake; a row the wake restores counts too. That row is
authoritative: when it records no branch, nothing is carried, and a refusal on
it never falls back to an older row. So after a wake outside `in_review` mints a
branchless row, the branch must be recorded again on the card's current row. The
carry reads only a source row whose mode is a valid execution-workspace mode
(`shared_workspace`, `isolated_workspace`, `operator_branch`, `adapter_managed`,
`cloud_sandbox`) and refuses `project_primary` or unknown modes. It skips a full
ref name (`refs/...`), a protected branch (`main`, `master`, `release/*`,
`releases/*`, `hotfix/*`, `fold/*`, `fold-sync/*`, or a base or default ref of
the row or project), and a name git would refuse. It runs only in a local
environment, and only when the realized checkout is already on exactly that
branch: a detached HEAD, another branch, or an unreadable repository refuses.
The carry records the branch identity on the row only; it never moves a
checkout.

When only that checkout match refuses, the wake logs a run warning and notes
`deliveryBranchCarryRefusal` (`recordedBranch`, `checkoutBranch` or `null`, `at`)
in the saved row's metadata. While the card has no recorded delivery identity and
its bound row has no branch, a `delivery_identity_unresolved` refusal that the
missing branch already causes then says, in place of "no delivery branch recorded
on this card's execution workspace": "the recorded delivery branch '<recordedBranch>' was not carried onto this
card's re-provisioned execution workspace because the project checkout is on
'<checkoutBranch>'" (or "is detached or unreadable"), "not on that branch; record
'<recordedBranch>' on the card's current execution workspace row and have the
project checkout on that branch before any further reviewer wake (otherwise the
next wake saves another branchless row and refuses again), then submit the final
verdict again". The note is wording only: it changes no verdict (a card with no
open linked PR still resolves `no-pr:` or `head_draft:`), never resolves an
identity and never feeds a later carry. The refused wake's branchless row stays
authoritative, so after it the branch must be recorded on the current row;
putting the checkout on the branch helps only if done before that wake. A later
wake that refuses nothing leaves no note on the row it saves.

The branch is written after the row is saved, in one transaction under
a lock keyed on the company and the branch, and only when no other workspace row
in the company records the same branch (case-insensitive, with any `refs/heads/`
prefix removed, in any status): a row of another issue, or a row with no source
issue. Two carries of one branch are serialized by that lock. Other writers of a
row's branch (for example the branch `PATCH`) do not take it. The carry never
lands on a restored row another issue owns. A card with no such row still refuses.

A `deliveryIdentity` write is validated against the workspace the card holds at
the time of the request, so a `PATCH` that carries `deliveryIdentity` and also
changes `executionWorkspaceId` is refused in every case (agent or board, own
branch, `project_primary` stamp, no-workspace record, or terminal-carrier
record) with `422 delivery_identity_branch_write_rejected`. Do the two as
separate `PATCH`es, rebind first, but only where the rebind actually binds (the
gates listed under the terminal-carrier arm below). Under the default
configuration (`enableIsolatedWorkspaces` off) a rebind is silently dropped, so
rebind-first does not work in the `project_primary` arm: the stamp is written
onto the `project_primary` row the card already holds, with no rebind. With
`enableIsolatedWorkspaces` on and a project policy that sets
`executionWorkspacePolicy.allowIssueOverride` to `false`, a `project_primary`
stamp that writes the branch onto the card's branchless row is accepted: the
route re-supplies the stored workspace id on that write, and the policy check
does not count an `executionWorkspaceId` equal to the one the card already
holds as an override. This applies to the board refresh and to the agent's
entry-into-review write alike. With the flag off the id is dropped from the
patch before that policy check and the stamp proceeds on the row the card
already holds. When the
rebind does bind, the record is validated against (and, for a `project_primary`
stamp, written onto) the workspace the card will hold at approval. Recording first and rebinding second is not refused at write time, but
a rebind does not revalidate a stored record, so it can leave a record the
approval resolver refuses with `delivery_identity_unresolved` ("recorded delivery
identity's branch does not match this card's control-plane delivery branch").
In the `project_primary` arm the stamp lands on the old row, so a rebind to a row
with a null or different branch leaves the record unresolvable. In the orphan
arm (no execution workspace) the record is accepted as a merged-only delivery
only while the card has no workspace; after a rebind the record must equal the
new row's branch, so it resolves only if that branch happens to match. The
terminal-carrier arm is narrower still: the record is accepted only while the
card is bound to the terminal carrier row. A record sent before the card is
bound to that row is refused with `422` `delivery_identity_branch_write_rejected`.
Whether a rebind onto the carrier row binds depends on
three gates. (1) The `enableIsolatedWorkspaces` experimental flag: with it off,
the rebind is silently dropped (`200`, the old pointer is cleared, so the
workspace pointer is null) and an identity `PATCH` sent after it is refused with
`422` `delivery_identity_branch_write_rejected`, because the card then has no
execution-workspace delivery branch; with it on, the pointer keeps the row id.
(2) The binding coherence check on an explicit rebind: a row that is neither a
`shared_workspace` row nor sourced by the card itself is refused with `422`
`workspace_cross_source_binding`. An `isolated_workspace` ADR-083 carrier is
sourced by an ancestor card, so a rebind onto it is refused and the only route
is to record while the card still holds the carrier row; a `shared_workspace`
carrier passes this check. (3) The project policy: with
`executionWorkspacePolicy.allowIssueOverride` set to `false` (and the flag on),
any explicit `executionWorkspaceId` other than the one the card already holds
is refused with `422` `workspace_issue_override_disallowed`. When all three pass, the rebind binds
and an identity `PATCH` sent after it returns `200`. Rebinding away from the
carrier row after the record is written returns `200` and leaves the record in
place, but the approval-time resolver then refuses it. So write the record while
the card is bound to the carrier row and do not rebind afterwards.

The provisioning carry also applies only while the card's status is `in_review`
at provisioning time. Once a card leaves `in_review` (a bounced redo wake, a
reopened follow-up), the fresh or restored row keeps a null branch in the
shapes where the realized branch is null (a `project_primary` or
local-filesystem row), exactly as before the carry existed, so a later write
into `in_review` with a new anchored branch is stamped normally. A
`git_worktree` realization is different: its row keeps the realized worktree
branch, which takes precedence over the recorded branch, so the null-branch
statement does not hold for that shape. A card that stays `in_review` and re-delivers on a
different branch than the one carried onto its row still gets `422
delivery_identity_branch_write_rejected`; that case is unchanged and not covered
by this carry.

**Merged-only bindings:** when the control plane cannot back the record with a
live delivery branch, `resolveDeliveryIdentity` still returns the binding but
marks it `requireMerged`. This covers a card with no execution workspace (anchored
by identifier prefix) and an ADR-083 carrier whose owner is already done/cancelled.
`resolveExactBoundPullRequest` then accepts it only as a completed delivery: the
bound PR must be merged, its head repository must be present and equal the
recorded repository (a fork head, or an absent head repository, is refused), and
its merge commit must be proven on the card's own control-plane base, never the
PR's self-reported base. The base depends on the
shape. When the card has an execution workspace row (the terminal-carrier shape)
it is that row's `baseRef`, and a null `baseRef` does not fall back to the project
default: the proof is refused (a terminal carrier whose `baseRef` is
`release/other` arms a PR merged on `release/other`). A card with no execution
workspace has no such row, so the base falls through to the project workspace:
its `defaultRef`, else its `repoRef` (the card's own project workspace, else the
project's primary one). The base must be a live branch: `origin/<b>`,
`refs/remotes/origin/<b>` and `refs/heads/<b>` all denote `<b>`, which is then
resolved under `refs/heads/*` on GitHub. A tag, any other `refs/*` form, a commit
SHA, or a name that is not a live branch is refused, because containment against
a non-branch base proves nothing about the control-plane branch. A card that
resolves no base is refused. Ordinary bindings keep proving a merged PR against
the PR's own base branch. An open PR on a dead carrier stays refused
(SUP-16896). A merged-only
binding is never a release target (`resolveReleaseDeliveryTarget`) and never
feeds release-assurance.

### Guard B actor-resolution order (ADR-092 D3, SUP-14826)

Guard B forbids a completed stage's decision from being cast by the card's
delivery principal (the "return assignee"). The principal is resolved in
strict priority order:

1. `executionPolicy.returnAssigneeAgentId` — explicitly declared at card
   creation or delivery.
2. `executionState.returnAssignee` — recorded in the execution state at stage
   completion.
3. `executionState.deliveryAuthor` — the ADR-091 D1 delivery identity, recorded
   at delivery by `issue-execution-policy`.
4. `issues.createdByAgentId` — the card's creator, a stable, non-rewritten
   proxy for the deliverer.

If none of the four tiers resolves an actor, the card is refused under the
distinct reason `guard-b:return-assignee-unresolved` — "unprovable" is
legible as itself and never conflated with a proven integrity violation
(`guard-b:decision-by-return-assignee`). The current `assigneeAgentId` /
`assigneeUserId` is **never** consulted: under ADR-072 a review stage
transfers assignment to the reviewer and never hands it back, so at check
time the assignee is the last decider, not the deliverer.

### Waiving a cardless PR

The fold's own changes are TEA-authored deliveries with Paperclip cards, so
they carry `paperclip/approved` once their card is approved. Any PR with **no**
Paperclip card (doctrine sync, rescue, upstream-patch experiment, the lockfile
refresh bot) must declare either the PR-body line
`Paperclip-Approved-Waiver: <reason>` (non-empty) or the exact label
`no-paperclip-card`. A waived run exits 0 and logs `waived:` with the declared
reason or label. The lockfile refresh bot's PR body already carries the waiver
(`.github/workflows/refresh-lockfile.yml`, SUP-13629) so its auto-merge is not
stranded by the required context.

## Override label (SUP-20897)

The label is spelled exactly `override:paperclip-approval`. It mirrors the label
of the same name in Trading-Signal-Platform and has the same meaning: a person
approves this one PR in place of the control-plane stamp. It is **not** created
by any PR. A maintainer creates it once in the repository:

```bash
gh label create "override:paperclip-approval" --repo TEA-Core/paperclip \
  --description "Person-approved PR: replaces the paperclip/approved stamp" --color B60205
```

The enforcer consults the label only when the head has no valid
`paperclip/approved` stamp and no RA status. A forged board stamp still fails;
the waivers (`Paperclip-Approved-Waiver`, `no-paperclip-card`) remain available
on normal-lane PRs and are checked first (card-bound heads lose them once
`PAPERCLIP_CARD_WAIVER_RETIRED=1`, see below), but neither waiver nor override
bypasses an RA HOLD/NO-GO. The override is honored only when **all** of these
hold, and the enforcer fails closed (merge_group exit 1, pull_request advisory)
on any doubt:

- **Authority.** The most recent `labeled` event for the label has an actor of
  type `User` (the machine-identity rejection the fold countersignature applies
  through `user.type`) whose role on this repository is `admin`, `maintain` or
  `write` (the OWNER / MEMBER / COLLABORATOR standing the countersignature
  requires; the role is read from `collaborators/{login}/permission` because
  issue events carry no `author_association`). A bot, an App, or a triage/read
  collaborator is refused. The PR author is *not* excluded, because every fleet
  PR is opened as the shared operator identity that also holds the lever.
- **Head binding.** The PR head is in this repository (forks are refused), and the
  newest activity on the PR's head branch is a push of exactly the PR head SHA,
  recorded strictly before the label event. The activity timestamp is set by
  GitHub, so a head pushed, force-pushed or fast-forwarded after the label,
  including a commit pre-built and backdated elsewhere, voids the override.
  Re-apply the label after the last push.
- **No check runs.** The binding reads issue events and branch activity only.
  Check runs are deliberately unused: on `merge_group` they carry no PR
  association, and a check-run-bound override ejects a labeled, green PR from the
  queue. The PR number comes from the queue ref, so the same logic serves
  `pull_request` and `merge_group`.
- **No branch-name input.** Nothing reads the head ref name as a signal, so card-bound
  work cannot override itself by how its branch is named.

Every honored override logs `OVERRIDE HONORED: ... applied by @<actor> at <time>`,
writes a workflow warning annotation and a job summary naming the labeler and
head SHA. A refusal logs `override NOT honored: <reason>` and repeats the reason
in the failure. The override is read-only: it writes no status.

**Residual risk.** Whoever can use the operator identity can apply the label, so
the gate proves a write-access *person's account*, not a second human. The head
binding still stops a label from covering work pushed after it.

**Card-bound PRs do not use a waiver (SUP-20772).** Anyone with
`pull_requests:write` can write either waiver line, and every fleet agent has it.
With the repository variable `PAPERCLIP_CARD_WAIVER_RETIRED=1`, the enforcer
ignores both waiver forms on a head named `SUP-<n>-...` and falls through to the
status check, so the PR lands on a real stamp or on the board's head-bound release
(`POST /api/issues/:issueId/merge-arming/release`, see
[Approval-status reconciliation](approval-reconciliation.md)). Cardless heads keep
both waivers, but only when the PR author is a person (`user.type == User`),
`github-actions[bot]` or the control-plane App `tea-core[bot]` (the identity the
lockfile refresh opens its PR as); any other App-authored PR cannot self-waive. The variable
ships **unset** so merging the change cannot freeze a merge before the release route
is deployed. Deploying the control plane and confirming the route answers is necessary,
not sufficient: do not set the variable until the known residual bypass below is closed.
Unsetting it is the rollback.

**A board release counts in CI only with its confirmation marker (SUP-20772).**
The control plane writes a release as `paperclip/approved` = success with a description
starting `released by `, and, only after the release is confirmed in its database, a
second status `paperclip/release-confirmed` whose description is `confirms status <id of
that success>`, both as `tea-core[bot]`. The enforcer, with `PAPERCLIP_CARD_WAIVER_RETIRED`
ON or OFF, accepts a release-described success only beside such a marker from that
creator; without one it logs `UNCONFIRMED RELEASE` and treats the head as not approved (a
success the control plane voided, never confirmed, could not confirm, or that landed late
after the release had answered `failed` is therefore no approval). That description is
written only by the release route, so with the switch OFF, the default, every other input
is read, judged and printed exactly as the fold's script does; the switch gates only the
waiver refusal, the release log line and the denial hint. `paperclip/release-confirmed` is read
by the script and is **not** a required status check: do not add it to the ruleset (this
document changes no ruleset).

**An unsettled auto-merge arm blocks the head in CI (SUP-20772).** Before the control plane
asks GitHub to arm auto-merge for a head it writes `paperclip/arm-gate` = failure on that
head, and it writes `paperclip/arm-gate` = success only once the arm is settled (taken back
and confirmed off, or standing with its authority). The enforcer, with
`PAPERCLIP_CARD_WAIVER_RETIRED` ON or OFF, refuses a head whose newest `tea-core[bot]`
`paperclip/arm-gate` status is not a success (`ARM GATE OPEN`, non-zero exit on
`merge_group`, whatever stamp, release, waiver or override label the head carries; the
advisory `pull_request` leg reports it and stays green). A status of that context from any
other creator is ignored, so none can clear it. A head with no such status is judged as
before. The point is the case in which GitHub refuses the control plane's take-back and
every later write: the gate was written while GitHub still answered, so it is still there.
It relies on `Paperclip Approval Enforcer` being a required check on the base branch (it
already is for the fold); `paperclip/arm-gate` itself is read by the script and is **not**
a required status check: do not add it to the ruleset (this document changes no ruleset).

**Known residual bypass — do not set `PAPERCLIP_CARD_WAIVER_RETIRED` until it is
closed.** The enforcer reads GitHub only and has no control-plane credential, so it
cannot ask which card owns a PR. Both inputs to the refusal are chosen by the PR
author: card binding comes from the head ref (`SUP-<n>...`), and "person" comes from
GitHub's `user.type`. With the switch on, a card work item pushed to a branch that does
not start `SUP-<n>` still reads as cardless and keeps its waiver, and a machine token
that is a GitHub `User` (the fleet's shared operator token is one) reads as a person. The
switch therefore only closes the honest mistake and the `SUP-` branch path; it does not
stop an agent that renames its branch or pushes as a `User`. Closing it needs the card's
recorded delivery PR/branch passed to this check over a path the author cannot write, and
a fleet token that is not a `User`. Until then the shipped default (unset) is the safe
state, and every waiver honoured with the switch on is logged `UNVERIFIED`. The tests in
`scripts/__tests__/paperclip-approved-card-waiver.test.mjs` pin this behaviour so it
cannot change unnoticed.

## Admin bypass — decision (SUP-13629)

The pre-existing `bypass_actors` entry (admin, `bypass_mode: pull_request`) was
**removed** — `bypass_actors: []`. Rationale: the fold is a deployment target
of production TEA infrastructure and the gate exists to stop an unapproved
merge; retaining a bypass an admin can walk through recreates the incident
SUP-13589 was filed against. The risk that originally motivated keeping it (an
in-flight fold process stranding on the gate) is handled instead by the
**waiver mechanism** above — a fold-sync/cardless import declares a waiver,
which is reviewable in the PR body/labels, rather than by a blanket role
bypass. The gate is probed live rather than read from the settings object:
a PR with no control-plane approval and no waiver is observed failing at the
merge boundary and not landing (the probe evidence and failing log line are
recorded on SUP-13629). **No admin bypass is retained.**

## Fold-shaped branch creation restriction (SUP-25784)

PR #1335 exempted owner-card fold stamp branches from the lockfile-edit block,
so a fold-shaped head ref carries a guard exemption. Anyone who opened a pull
request from a branch with one of those names could inherit it. Restricting
*creation* of the names closes that path for actors without the configured
bypass. The ruleset applies to matching refs, but its repository `admin`-role
bypass allows any repository admin to create them; it is not limited to the
identity that lands a fold.

Applied 2026-11-30 on the captain's approval. Ruleset `28410275` "restrict
fold-shaped branch creation" (re-measured live, `updated_at:
2026-11-30T17:08:54Z`):

| field | value |
|---|---|
| `target` | `branch` |
| `enforcement` | `active` |
| `rules` | `creation` only |
| `conditions.ref_name.include` | `refs/heads/SUP-*-stamp-merge-fold-*`, `refs/heads/land/fold-*`, `refs/heads/fold-sync/**` |
| `conditions.ref_name.exclude` | `[]` |
| `bypass_actors` | one actor: `RepositoryRole` `5` (admin), `bypass_mode: always` |

Scope: one rule, `creation`. Updating or deleting an existing fold branch is
not evaluated, and no include pattern matches
`refs/heads/fold/tea-patches-v2026.722.0`, so the merge gate above is
unaffected — re-read after the change, `20756420` still reports
`updated_at: 2026-11-30T06:25:57Z`.

Why admin is the only bypass: every fold-shaped branch in this repository's
history (`fold-sync/*`, `land/fold-*`, `SUP-*-stamp-merge-fold-*`) was created
by the landing account, which holds the repository admin role; no bot or app
ever created one. The same entry is the break-glass path.

The bypass is the item to re-check after any change here, and the fleet seat
cannot read it. The REST payload for a ruleset carries no `bypass_actors` key
at all; only GraphQL reports the list, and it resolves the count but not a
repository-role actor:

```bash
gh api graphql -f query='query($o:String!,$n:String!,$d:Int!){repository(owner:$o,name:$n){
  ruleset(databaseId:$d){name enforcement
    bypassActors(first:10){totalCount nodes{__typename}}}}}' \
  -f o=TEA-Core -f n=paperclip -F d=28410275
# 28410275 -> totalCount: 1, nodes: [null]  (actor type not resolvable here)
# 20756420 -> totalCount: 0, nodes: []      (matches "bypass_actors: []" above)
```

`current_user_can_bypass` answers `never` for the fleet identity on both
rulesets, so the seat that runs this repository's deliveries is not that bypass
actor.

Verification: rules evaluation, recorded on SUP-25784 and re-verified in review
— `fold-sync/2026-12-01-probe`, `land/fold-probe` and
`SUP-1-stamp-merge-fold-probe` evaluate to `creation@28410275`; an ordinary
card branch (`SUP-25842-refused-vet-classifier`) matches no rule; the fold
branch itself matches only `20756420`.

Residual: the rule applies to matching refs, with a bypass for the repository
`admin` role (`bypass_mode: always`); any repository admin can create those
refs, not only the fold landing identity. The refusal for a non-admin is shown
by rules evaluation, **not** by a live push. No test branch was created,
because the only identity available to this fleet bypasses the rule, so a push
from it would prove nothing about the rule. An independent non-admin creation
refusal has never been observed. Re-read the two commands above after any edit
to this ruleset, and record the result on the card that made the edit.

## Residual risk

The `paperclip/approved` commit status is the approval signal, and any token
with `statuses: write` on this repository — which every admin has — could in
principle post that context by hand. Nothing in this repository may create,
mock or write it; a local write is a policy boundary, not a mechanical one,
and cannot be closed with repository settings alone. Recorded here rather than
papered over.

## Changing the gate

Adding or removing a required context is a `PUT` on the ruleset — **not** a
`PATCH`, which 404s on this repository:

```bash
gh api repos/TEA-Core/paperclip/rulesets/20756420 > pre.json   # keep the pre-image
# edit rules[].parameters.required_status_checks, then:
gh api -X PUT repos/TEA-Core/paperclip/rulesets/20756420 --input new.json
gh api repos/TEA-Core/paperclip/rulesets/20756420 \
  --jq '.rules[]|select(.type=="required_status_checks")|.parameters.required_status_checks[].context'
```

A context is only safe to require if its job reports `success` (never
`skipped`) on `merge_group` **and** `push` — otherwise the merge queue
deadlocks.

## Fold durability note

This repo is a vendor fold: upstream paperclip releases are folded in under
`fold/tea-patches-v2026.722.0` by the fold process. The approval gate lives in
repo files (`.github/workflows/paperclip-approved.yml`,
`scripts/ci/check-paperclip-approved.sh`, this doc) so a future fold carries
it forward; the rulesets themselves (`20756420`, `28410275`) are settings
objects that the fold process does not touch, which is why both are recorded
here. Any fold that rewrites `pr.yml` must keep this workflow and its
required context intact, or the fold merge queue deadlocks.
