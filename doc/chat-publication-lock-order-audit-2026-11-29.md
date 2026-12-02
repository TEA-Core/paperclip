# Chat publication lock-order audit: November 29, 2026

This audit completes the lock-order audit of the chat publication writers
(endpoints, conversations, publications). It classifies by hand every ORM
`UPDATE`/`DELETE` of `chat_endpoints`, `chat_conversations`, and
`chat_publications` in the server sources, and every raw SQL row-lock
pattern. Line numbers are at base commit `4b00390bc7`.

The shared order is the one in `server/src/services/chat-publication-lock-order.ts`:
endpoints, then conversations, then publications, each class in ascending id
order (`lockPublicationScope` / `lockPublicationScopes`, "the helper").

## Method

The two hit lists come from these commands at the repository root:

```sh
SPEC=(-- 'server/src/**/*.ts' ':!server/src/**/__tests__/**' ':!*.test.ts')
# ORM DML: 120 hits
git grep -n -E '\.(update|delete)\((chatEndpoints|chatConversations|chatPublications)\)' HEAD "${SPEC[@]}"
# Raw lock patterns: 83 hits at f65c535b, 84 at 4b00390bc7
git grep -n -i -E '[^.]for (no key )?update|[^.]for (key )?share' HEAD "${SPEC[@]}"
```

The one raw hit added since `f65c535b` is the comment at
`server/src/services/workspace-runtime.ts:9690`.

Each hit was classified from the lock sequence of its enclosing transaction:
the explicit row locks (`.for(...)` and raw `FOR ...`), the `UPDATE`,
`INSERT`, and `DELETE` statements, and the functions that receive the
transaction. A hit outside a transaction body was classified with the callers
that pass it their transaction, or as a single autocommit statement.

Postgres row-lock modes matter here. An `UPDATE` that changes no key column
takes `FOR NO KEY UPDATE` (NKU). A foreign-key check on `INSERT` takes
`FOR KEY SHARE` on the referenced row. NKU does not conflict with KEY SHARE;
`FOR UPDATE` does. So a writer that holds an endpoint or conversation
`FOR UPDATE` blocks every insert of a row that references it.

### DML classes

| Class | Meaning |
| --- | --- |
| H | The transaction calls the helper before its first endpoint, conversation, or publication lock. |
| E | The transaction locks or writes only endpoint rows (single table; no cycle among the three tables). |
| P | The transaction writes only publication rows. |
| EC | The endpoint is locked first (explicit lock, `runtimeCallbackEndpoint`, or the first `UPDATE`), then conversations or publications: the helper's order. |
| EIC | Endpoint, then the issue row, then the conversation. |
| IC | The issue row, then the conversation (`UPDATE` only; no endpoint or publication lock). |
| CB | A function that receives the caller's transaction; the note names the callers and their order. |
| AC | One autocommit statement outside a transaction; it locks rows of one table only. |

### Raw-pattern classes

| Class | Meaning |
| --- | --- |
| N | Comment, doc comment, or string text. It takes no lock. |
| X | A row lock on a table that is not `chat_endpoints`, `chat_conversations`, or `chat_publications`. Its transaction locks or writes none of those rows; the callees that receive the transaction were checked (for example `authorizeFailedChatRunRetryWake` and `isRetiredExternalChatQuestionSource` only read chat tables). |

Result: no raw pattern locks a chat endpoint, conversation, or publication row.
Every DML transaction that locks more than one of the three tables takes the
endpoint first. After the endpoint, all of them take the conversation before
the publication, except the email delivery transaction
(`email-channels.ts:1221`). For a delivery event, it updates the publication
and then inserts retained messages that reference the conversation (KEY
SHARE). It holds the endpoint `FOR UPDATE` from its first row lock, so every
writer that uses the helper on that endpoint waits for it. KEY SHARE does
not conflict with the KEY SHARE that the terminal-interaction writer takes on
the conversation, so that writer cannot close a cycle with it.

## Findings

### F1: `slack-conversation-lifecycle.ts` locks the endpoint (corrected)

The PR audit listed `settleSlackConversation` as a conversation-only writer.
It is not. Its first statement joins the conversation and the endpoint and
locks `FOR UPDATE OF chat_endpoints`: the endpoint row, not the conversation.
The transaction then locks the issue `FOR UPDATE` and updates the
conversation. The order is endpoint, issue, conversation (class EIC).

The endpoint lock strength closed a cycle. Obsolete-policy and
automatic-completion reviews (`native-runtime/obsolete-policy-reviews.ts`,
`native-runtime/automatic-completion-reviews.ts`) hold the issue
`FOR UPDATE` and then call `enqueueTerminalIssueInteractionChatPublications`,
whose inserts take the endpoint by foreign key (KEY SHARE). Settlement held
the endpoint `FOR UPDATE` and waited for the issue; the review held the issue
and waited for the endpoint. Postgres aborted one with `40P01`.

Change: settlement now takes the endpoint `FOR NO KEY UPDATE`. That still
serializes it with endpoint status writes (revocation and close take NKU or
stronger), so a revoked connection is still not resurrected, and it no
longer blocks foreign-key inserts. The test "does not deadlock with a writer
that holds the task and queues a reply" in
`server/src/__tests__/slack-conversation-lifecycle.test.ts` forces this
interleave. It failed before the change with `deadlock detected`.

### F2 and F3: the same endpoint `FOR UPDATE` -> issue order (fixed)

These transactions took the endpoint `FOR UPDATE` and later wrote or locked
the issue row, so they formed the F1 cycle with the same review writers.
Line numbers in this list are at the audit's base commit.

- F2: `chat-channels.ts:16417` (`processMessage` task mutation) locked the
  endpoint `FOR UPDATE` (16425); `persistTaskMutation` then updates the issue
  and adds a comment (16219, 16261) and updates the conversation (16354).
- F3: `chat-channels.ts:26388` (`processSlackSessionStop`) locked the endpoint
  `FOR UPDATE` (26461) and the conversation `FOR UPDATE` (26476), then the
  issue `FOR UPDATE` (26544).

Change: both now take their scope through `lockPublicationScope` before the
issue, so the endpoint is held `FOR NO KEY UPDATE`. Neither locks the
conversation before the issue: an earlier conversation lock would invert the
order of the issue-then-conversation writers (class IC). F2 writes the
conversation after the issue. F3 never writes the conversation; it only
inserts rows that reference it by foreign key (KEY SHARE).

F3 had a second cycle with the class IC writers. It locked the conversation
(`FOR UPDATE`, and still at `FOR NO KEY UPDATE` in the first version of this
change) before the issue. An operator status change (`runUpdate` in
`issues.ts`) or a user comment (`addComment` -> `resumeSlackConversation` in
`slack-conversation-state.ts`) holds the issue `FOR UPDATE` and then updates
a waiting conversation. A row update conflicts with `FOR NO KEY UPDATE`, so
the weaker mode did not help: the stop held the conversation and waited for
the issue, the writer held the issue and waited for the conversation. F3 now
calls `lockPublicationScope` with no conversation and reads the conversation
without a lock. After it locks the issue it reads the conversation again
with the same filters (state `active` or `waiting`, the session generation)
and locks it `FOR SHARE`; if the row no longer matches it settles
`slack_session_stop_no_longer_authorized`.

The `FOR SHARE` lock closes a stale-read window. `processMessage` sets a
conversation to `completed` with one autocommit `UPDATE` (class AC) when the
task is done or cancelled; it takes no endpoint or issue lock. Without a
conversation lock, that close could commit after the stop's re-read, and the
stop then cancelled the target and staged its terminal reply from the stale
read. `FOR SHARE` conflicts with every `UPDATE` of the row, so the close
waits for the stop to commit. `FOR KEY SHARE` does not: it is compatible
with an `UPDATE` that changes no key column. The lock comes after the issue,
the same order as the class IC writers, and it does not block foreign-key
KEY SHARE inserts.

Tests in `server/src/__tests__/chat-channels.integration.test.ts` force each
interleave on embedded Postgres. With a writer that holds the task row and
then inserts a reply publication: "commits an inbound Slack message while a
writer holds its task and queues a reply" (F2) and "stops a Slack session run
while a writer holds its task and queues a reply" (F3). Each failed before
its change with `deadlock detected`; the F3 test also fails when only the
conversation keeps `FOR UPDATE`. With a writer that holds the task row and
then updates the waiting conversation: "stops a Slack session while a writer
holds its task and resumes the waiting conversation" (through
`resumeSlackConversation`; the stop proceeds) and "... closes the waiting
conversation" (the stop settles as no longer authorized). Both failed with
`deadlock detected` while F3 locked the conversation before the issue.
"makes a direct conversation close wait for a Slack session stop that
authorized against it" pauses a stop to a queued wake after its re-read and
runs the `completed` update. It failed while the re-read took no lock: the
close committed before the stop staged its terminal reply.

### F4: email delivery (not established)

`email-channels.ts:1221` (`processDelivery`) locks the endpoint `FOR UPDATE`
(1223) and later the issue `FOR UPDATE` (1369). A cycle needs a writer that
holds the issue and inserts a row for an email endpoint. The terminal
interaction writer inserts only for originals that carry a card; no such
email writer was found.

### Endpoint `FOR UPDATE` holders with no later issue or chat lock

These take no issue, conversation, or publication row after the endpoint, so
the KEY SHARE partner cannot close a cycle with them:
`chat-channels.ts` 7041, 7088, 9216, 9328, 9497 (then a conversation
`UPDATE` at NKU only), 9798, 14855, 15525, 17735, 24904;
`chat-github-management.ts:146`; `chat-github-registration.ts:94`;
`connectors/slack-writes.ts:381`; `email-channels.ts:2241`.

### Failure finalization guard

`finalizePublicationFailure` calls the helper only when the failure writes
the endpoint or the conversation (`writesEndpointOrConversation`). Without
the helper it updates the publication and then locks the endpoint, the
reverse of the shared order. Real-Postgres tests in
`chat-channels.integration.test.ts` now cover every branch of that guard:
`endpoint_attention`, `resource_unavailable`, and the attachment-failure
notice each settle while an endpoint-first writer waits for the publication,
and a retryable failure settles while another writer holds the endpoint.
Each of these mutants fails at least one test: the guard forced false,
negated, or true, and each of its three conditions removed.

### F5: conversation before issue (found by the guard; fixed)

The order is endpoint, issue, conversation. A writer that locks the
conversation first deadlocks with the class IC writers (`runUpdate`,
`resumeSlackConversation`), which hold the issue and then update the
conversation, and with the issue-then-`FOR SHARE` re-read of
`processSlackSessionStop` (F3). The review of F2 and F3 classified DML sites
only, so a writer that takes the conversation lock and no conversation `UPDATE`
was not in its tables. The guard below reads every row lock, and it reported two
writers that locked the conversation before the issue:

- `stageSlackSessionStop` (`chat-channels.ts`): conversation `FOR UPDATE`,
  principal `FOR UPDATE`, then issue `FOR UPDATE`. This is the stage side of
  the Slack stop that F3 fixed in `processSlackSessionStop`.
- `handleDiscordNativeCommand` (`chat-channels.ts`): conversation
  `FOR UPDATE`, then issue `FOR SHARE`.

Not reported: the Teams direct-message resolver (`chat-channels.ts`, after the
`toolConnections` lock) takes the conversation `FOR UPDATE` with `noWait` and
then the issue `FOR SHARE` with `noWait`. Neither lock waits, so it cannot
close a cycle.

Fix: both writers now read the conversation without a lock to find its issue,
lock the issue (`FOR UPDATE` in the stage, `FOR SHARE` in the command), and
then lock the conversation `FOR UPDATE` through `lockPublicationScopes` and
re-read it. The stage keeps the principal lock before the issue, the order
of `processSlackSessionStop`. The command authorizes against the locked
re-read, so a conversation that changed between the two reads is checked in
its current state. The lock strengths are unchanged.

Tests in `server/src/__tests__/chat-channels.integration.test.ts` hold the
issue `FOR UPDATE` and then queue a reply on the conversation, which takes
the conversation by foreign key (KEY SHARE): "stages a Slack session stop
while a writer holds its task and queues a reply" and "records a close while
a writer holds its task and queues a reply". Each failed with
`deadlock detected` (40P01) on the old order. The guard now allows no
exception.

## Guard

`server/src/__tests__/chat-publication-lock-order-guard.test.ts` scans every
non-test source under `server/src` with `helpers/chat-lock-order-scan.ts` and
fails when a function body locks a conversation before it locks an issue that
can wait. It counts three kinds of conversation lock: a drizzle `.for(...)` on
`chatConversations` (also through a local `const query = () => ...` builder),
a `lockPublicationScope` or `lockPublicationScopes` call that passes a
conversation id, and a raw `FOR ...` clause on `chat_conversations`. Issue
locks are the same shapes on `issues`. An issue lock whose options are a
literal `{ noWait: true }` object (or a raw `NOWAIT` right after its `FOR`
clause) does not wait and is not reported as the later issue lock; any other
`noWait` value can wait and is reported.

Tests in the same file run the scanner on synthetic writers: each wrong-order
shape is reported, and the documented order is not (the endpoint through the
helper, the issue, then the `FOR SHARE` conversation re-read; a join that
locks only the endpoint through `of: chatEndpoints`). Run on the source from
before the F3 change, the scanner also reports `processSlackSessionStop`.

Limits: the scan is lexical and per function body. It does not follow a call
into a helper that takes the conversation lock before the caller's issue lock,
and two locks on different branches of one body read as one sequence. It
backs the by-hand classification above; it does not replace it.

## DML sites (120)

| Site | Function | Transaction | Class | Lock order |
| --- | --- | --- | --- | --- |
| `services/chat-channels.ts:4787` | `finalizeProviderEffectFailure` | tx 4722 | E | endpoint (`runtimeCallbackEndpoint`, NKU) -> UPDATE endpoint |
| `services/chat-channels.ts:5406` | `processClaimedEffect` | tx 5357 | EC | endpoint (`runtimeCallbackEndpoint`, NKU) -> UPDATE conversation -> UPDATE endpoint |
| `services/chat-channels.ts:5441` | `processClaimedEffect` | tx 5357 | EC | endpoint (`runtimeCallbackEndpoint`, NKU) -> UPDATE conversation -> UPDATE endpoint |
| `services/chat-channels.ts:5738` | `processDiscordGatewayEvent` | tx 5721 | EC | endpoint (`runtimeCallbackEndpoint`, NKU) -> UPDATE endpoint -> UPDATE conversation |
| `services/chat-channels.ts:5766` | `processDiscordGatewayEvent` | tx 5721 | EC | endpoint (`runtimeCallbackEndpoint`, NKU) -> UPDATE endpoint -> UPDATE conversation |
| `services/chat-channels.ts:5800` | `processDiscordGatewayEvent` | tx 5721 | EC | endpoint (`runtimeCallbackEndpoint`, NKU) -> UPDATE endpoint -> UPDATE conversation |
| `services/chat-channels.ts:5844` | `processDiscordGatewayEvent` | tx 5721 | EC | endpoint (`runtimeCallbackEndpoint`, NKU) -> UPDATE endpoint -> UPDATE conversation |
| `services/chat-channels.ts:6138` | `update` | tx 6135 | E | UPDATE endpoint |
| `services/chat-channels.ts:7045` | `generateSetupSecret` | tx 7035 | E | endpoint FOR UPDATE -> UPDATE endpoint; no later row lock |
| `services/chat-channels.ts:7092` | `generateSetupSecret` | tx 7082 | E | endpoint FOR UPDATE -> UPDATE endpoint; no later row lock |
| `services/chat-channels.ts:7326` | `upsertProviderResourceRow` | - | CB | `upsertProviderResourceRow(tx)`; callers 7409 and 7450 take the helper first |
| `services/chat-channels.ts:7424` | `reconcileGitHubWebhookRepository` | tx 7409 | H | helper (endpoint) -> `upsertProviderResourceRow` -> UPDATE conversation |
| `services/chat-channels.ts:7463` | `reconcileProviderResourceRows` | tx 7450 | H | helper (endpoint) -> `upsertProviderResourceRow` -> UPDATE conversation |
| `services/chat-channels.ts:7496` | `reconcileProviderResourceRows` | tx 7450 | H | helper (endpoint) -> `upsertProviderResourceRow` -> UPDATE conversation |
| `services/chat-channels.ts:7780` | `setCapability` | - | CB | `setCapability(tx)`; callers lock the endpoint first (`authorize`, NKU) and write only the endpoint |
| `services/chat-channels.ts:8007` | `onPhotonAssertOwned` | tx 8002 | E | endpoint (`runtimeCallbackEndpoint`, NKU) -> UPDATE endpoint |
| `services/chat-channels.ts:8240` | `reconcileProviderRuntimes` | tx 8201 | E | endpoint (NKU) -> tool connection -> UPDATE endpoint |
| `services/chat-channels.ts:8352` | `handlePhotonFailure` | tx 8344 | E | endpoint (NKU) -> UPDATE endpoint |
| `services/chat-channels.ts:9224` | `configureWithCredentialLease` | tx 9209 | E | endpoint FOR UPDATE -> UPDATE endpoint; no later row lock |
| `services/chat-channels.ts:9358` | `configureWithCredentialLease` | tx 9321 | E | endpoint FOR UPDATE -> UPDATE endpoint; no later row lock |
| `services/chat-channels.ts:9404` | `configureWithCredentialLease` | tx 9401 | E | UPDATE endpoint |
| `services/chat-channels.ts:9505` | `configureWithCredentialLease` | tx 9491 | EC | endpoint FOR UPDATE -> UPDATE endpoint -> UPDATE conversation (NKU); no issue lock |
| `services/chat-channels.ts:9517` | `configureWithCredentialLease` | tx 9491 | EC | endpoint FOR UPDATE -> UPDATE endpoint -> UPDATE conversation (NKU); no issue lock |
| `services/chat-channels.ts:9727` | `configureWithCredentialLease` | tx 9724 | E | UPDATE endpoint |
| `services/chat-channels.ts:9768` | `configureWithCredentialLease` | - | AC | single UPDATE of one endpoint |
| `services/chat-channels.ts:9802` | `configureWithCredentialLease` | tx 9792 | E | endpoint FOR UPDATE -> UPDATE endpoint; no later row lock |
| `services/chat-channels.ts:9983` | `configureWithCredentialLease` | tx 9980 | E | UPDATE endpoint |
| `services/chat-channels.ts:10239` | `test` | tx 10230 | E | identity link and membership locks -> UPDATE endpoint |
| `services/chat-channels.ts:11535` | `admitDiscordRootMention` | tx 11356 | E | endpoint (NKU) -> resource, membership locks -> UPDATE endpoint |
| `services/chat-channels.ts:15205` | `processMessage` | tx 14845 | E | endpoint FOR UPDATE -> resource, delivery locks -> UPDATE endpoint; no conversation, publication, or issue row |
| `services/chat-channels.ts:15636` | `processMessage` | - | AC | single UPDATE of one conversation |
| `services/chat-channels.ts:15903` | `processMessage` | tx 15901 | EC | UPDATE endpoint -> `stageAuthorizedTaskControlPublication` (publication insert: conversation KEY SHARE) |
| `services/chat-channels.ts:16010` | `processMessage` | tx 16008 | EC | UPDATE endpoint -> `stageAuthorizedTaskControlPublication` (publication insert: conversation KEY SHARE) |
| `services/chat-channels.ts:16245` | `persistTaskMutation` | - | CB | `persistTaskMutation(taskTx)`; caller 16417 took the endpoint FOR UPDATE first, then the issue (finding F2, fixed: the caller now takes the endpoint through the helper) |
| `services/chat-channels.ts:16354` | `persistTaskMutation` | - | CB | `persistTaskMutation(taskTx)`; endpoint -> issue -> UPDATE conversation (finding F2, fixed: endpoint NKU through the helper) |
| `services/chat-channels.ts:16838` | `reconcileDiscordRootThread` | tx 16800 | EC | endpoint (NKU) -> resource FOR UPDATE -> UPDATE conversation |
| `services/chat-channels.ts:19374` | `recordModalOpenFailure` | tx 19301 | H | helper -> endpoint re-read -> UPDATE endpoint -> provider effect insert |
| `services/chat-channels.ts:20515` | `handleAction` | tx 20473 | H | helper (with publication) -> UPDATE publication |
| `services/chat-channels.ts:22191` | `finalizeSlackTaskStartFailure` | tx 22150 | E | UPDATE endpoint |
| `services/chat-channels.ts:23930` | `applyProviderLifecycleEffect` | tx 23889 | EC | endpoint (NKU) -> UPDATE endpoint -> UPDATE conversation |
| `services/chat-channels.ts:23965` | `applyProviderLifecycleEffect` | tx 23889 | EC | endpoint (NKU) -> UPDATE endpoint -> UPDATE conversation |
| `services/chat-channels.ts:24028` | `applyProviderLifecycleEffect` | tx 24025 | E | UPDATE endpoint |
| `services/chat-channels.ts:24078` | `applyProviderLifecycleEffect` | tx 24074 | E | UPDATE endpoint (twice) |
| `services/chat-channels.ts:24099` | `applyProviderLifecycleEffect` | tx 24074 | E | UPDATE endpoint (twice) |
| `services/chat-channels.ts:24178` | `applyProviderLifecycleEffect` | tx 24175 | EC | UPDATE endpoint -> UPDATE conversation |
| `services/chat-channels.ts:24218` | `applyProviderLifecycleEffect` | tx 24175 | EC | UPDATE endpoint -> UPDATE conversation |
| `services/chat-channels.ts:24278` | `applyProviderLifecycleEffect` | tx 24270 | EC | UPDATE endpoint -> resource FOR UPDATE -> UPDATE conversation / endpoint |
| `services/chat-channels.ts:24403` | `applyProviderLifecycleEffect` | tx 24270 | EC | UPDATE endpoint -> resource FOR UPDATE -> UPDATE conversation / endpoint |
| `services/chat-channels.ts:24434` | `applyProviderLifecycleEffect` | tx 24270 | EC | UPDATE endpoint -> resource FOR UPDATE -> UPDATE conversation / endpoint |
| `services/chat-channels.ts:24454` | `applyProviderLifecycleEffect` | tx 24270 | EC | UPDATE endpoint -> resource FOR UPDATE -> UPDATE conversation / endpoint |
| `services/chat-channels.ts:24474` | `applyProviderLifecycleEffect` | tx 24270 | EC | UPDATE endpoint -> resource FOR UPDATE -> UPDATE conversation / endpoint |
| `services/chat-channels.ts:24501` | `applyProviderLifecycleEffect` | tx 24270 | EC | UPDATE endpoint -> resource FOR UPDATE -> UPDATE conversation / endpoint |
| `services/chat-channels.ts:24541` | `applyProviderLifecycleEffect` | tx 24270 | EC | UPDATE endpoint -> resource FOR UPDATE -> UPDATE conversation / endpoint |
| `services/chat-channels.ts:27097` | `handleWebhook` | tx 27091 | E | UPDATE endpoint |
| `services/chat-channels.ts:27396` | `handleWebhook` | tx 27385 | E | endpoint (NKU) -> UPDATE endpoint |
| `services/chat-channels.ts:27833` | `cancelWork` | - | H | `cancelWork` runs in `lease.commit(tx)` after the helper |
| `services/chat-channels.ts:29333` | `replayPublication` | tx 29288 | H | helper (with publication) -> UPDATE publication |
| `services/chat-channels.ts:29562` | `resolvePublication` | tx 29373 | H | helper (conversation FOR UPDATE, publication and cancelled siblings) -> UPDATE publication -> UPDATE endpoint -> `commitTaskControlCompletion` |
| `services/chat-channels.ts:29688` | `resolvePublication` | tx 29373 | H | helper (conversation FOR UPDATE, publication and cancelled siblings) -> UPDATE publication -> UPDATE endpoint -> `commitTaskControlCompletion` |
| `services/chat-channels.ts:29990` | `resolveProviderEffect` | tx 29874 | EC | action, delivery locks -> UPDATE endpoint -> UPDATE conversation |
| `services/chat-channels.ts:29995` | `resolveProviderEffect` | tx 29874 | EC | action, delivery locks -> UPDATE endpoint -> UPDATE conversation |
| `services/chat-channels.ts:32647` | `stageSlackFilePublicationSuccess` | - | CB | `stageSlackFilePublicationSuccess(tx)`; callers 36740 and 37931 take the helper first |
| `services/chat-channels.ts:33116` | `handleTelegramGenerationStopped` | tx 33000 | H | helper (conversation FOR UPDATE, publication) -> UPDATE publication |
| `services/chat-channels.ts:34279` | `claimPublicationTransportAuthorization` | tx 34020 | H | helper (conversation FOR UPDATE, publication) -> UPDATE publication |
| `services/chat-channels.ts:35515` | `commitTaskControlCompletion` | - | CB | `commitTaskControlCompletion(tx)`; callers 29373 and 37931 take the helper first, conversation FOR UPDATE |
| `services/chat-channels.ts:35530` | `commitTaskControlCompletion` | - | CB | `commitTaskControlCompletion(tx)`; the cancelled siblings are locked by the callers' helper call |
| `services/chat-channels.ts:35624` | `finalizePublicationFailure` | tx 35606 | H | helper only when the failure writes the endpoint or the conversation (`writesEndpointOrConversation`); otherwise only the publication row (P) |
| `services/chat-channels.ts:35693` | `finalizePublicationFailure` | tx 35606 | H | helper only when the failure writes the endpoint or the conversation (`writesEndpointOrConversation`); otherwise only the publication row (P) |
| `services/chat-channels.ts:35724` | `finalizePublicationFailure` | tx 35606 | H | helper only when the failure writes the endpoint or the conversation (`writesEndpointOrConversation`); otherwise only the publication row (P) |
| `services/chat-channels.ts:35919` | `ensureDurablePublicationTransport` | tx 35866 | H | helper (conversation KEY SHARE, publication) -> UPDATE publication -> part inserts |
| `services/chat-channels.ts:36001` | `ensureDurablePublicationTransport` | tx 35957 | H | helper (conversation KEY SHARE, publication) -> UPDATE publication -> part insert |
| `services/chat-channels.ts:36014` | `ensureDurablePublicationTransport` | tx 35957 | H | helper (conversation KEY SHARE, publication) -> UPDATE publication -> part insert |
| `services/chat-channels.ts:36104` | `ensureDurablePublicationTransport` | tx 36059 | H | helper (conversation KEY SHARE, publication) -> UPDATE publication -> part insert |
| `services/chat-channels.ts:36117` | `ensureDurablePublicationTransport` | tx 36059 | H | helper (conversation KEY SHARE, publication) -> UPDATE publication -> part insert |
| `services/chat-channels.ts:36185` | `ensureDurablePublicationTransport` | tx 36144 | H | helper (conversation KEY SHARE, publication) -> UPDATE publication -> part inserts |
| `services/chat-channels.ts:36238` | `settlePublicationPreparationFailure` | tx 36230 | H | helper (with publication) -> UPDATE publication |
| `services/chat-channels.ts:36838` | `processPendingSlackFileUploadReceipts` | tx 36740 | H | `lockSlackFileReceiptAuthorization` calls the helper -> UPDATE publication -> `stageSlackFilePublicationSuccess` |
| `services/chat-channels.ts:36877` | `processPendingSlackFileUploadReceipts` | tx 36740 | H | `lockSlackFileReceiptAuthorization` calls the helper -> UPDATE publication -> `stageSlackFilePublicationSuccess` |
| `services/chat-channels.ts:37356` | `withPublicationAttemptLease` | tx 37319 | H | helper (with publication) -> UPDATE publication |
| `services/chat-channels.ts:37474` | `processSelectedPublication` | - | AC | single compare-and-set UPDATE of one publication |
| `services/chat-channels.ts:37565` | `processSelectedPublication` | - | AC | single compare-and-set UPDATE of one publication |
| `services/chat-channels.ts:37595` | `processSelectedPublication` | - | AC | single compare-and-set UPDATE of one publication |
| `services/chat-channels.ts:37616` | `processSelectedPublication` | - | AC | single compare-and-set UPDATE of one publication |
| `services/chat-channels.ts:37648` | `processSelectedPublication` | - | AC | single compare-and-set UPDATE of one publication |
| `services/chat-channels.ts:37684` | `processSelectedPublication` | - | AC | single compare-and-set UPDATE of one publication |
| `services/chat-channels.ts:37713` | `processSelectedPublication` | - | AC | single compare-and-set UPDATE of one publication |
| `services/chat-channels.ts:37788` | `processSelectedPublication` | tx 37779 | H | helper (with publication) -> UPDATE publication |
| `services/chat-channels.ts:37946` | `processSelectedPublication` | tx 37931 | H | helper (conversation FOR UPDATE for /close and /new, publication and cancelled siblings) -> UPDATE publication -> UPDATE endpoint -> `commitTaskControlCompletion` |
| `services/chat-channels.ts:38064` | `processSelectedPublication` | tx 37931 | H | helper (conversation FOR UPDATE for /close and /new, publication and cancelled siblings) -> UPDATE publication -> UPDATE endpoint -> `commitTaskControlCompletion` |
| `services/chat-channels.ts:38220` | `processPendingPublications` | tx 38211 | H | helper (publications only, ascending id) -> UPDATE publications |
| `services/chat-channels.ts:38549` | `storeGitHubApp` | tx 38547 | E | UPDATE endpoint |
| `services/chat-channels.ts:38562` | `storeGitHubApp` | tx 38560 | E | UPDATE endpoint |
| `services/chat-channels.ts:38603` | `refreshGitHubRepositories` | - | AC | single UPDATE of one endpoint |
| `services/chat-channels.ts:38714` | `saveGitHubSetupProgress` | - | AC | single UPDATE of one endpoint |
| `services/chat-github-management.ts:179` | `saveConfiguration` | tx 145 | E | endpoint FOR UPDATE -> GitHub configuration -> UPDATE endpoint; no later chat or issue row |
| `services/chat-interaction-publications.ts:583` | `enqueueTerminalIssueInteractionChatPublications` | - | H | `db` is the caller's transaction; helper (conversations KEY SHARE, publications) first; omits endpoints because callers can hold the issue |
| `services/chat-interaction-publications.ts:809` | `cancelPendingIssueInteractionChatPublications` | - | H | `db` is the caller's transaction; helper (publications, ascending id) first |
| `services/chat-teams-file-publication.ts:387` | `projectTeamsFilePublication` | - | H | `projectTeamsFilePublication(tx)` calls the helper first |
| `services/chat-teams-file-publication.ts:407` | `projectTeamsFilePublication` | - | H | `projectTeamsFilePublication(tx)` calls the helper first |
| `services/email-channels.ts:825` | `setup` | - | AC | single UPDATE of one endpoint |
| `services/email-channels.ts:895` | `setup` | tx 885 | E | UPDATE endpoint |
| `services/email-channels.ts:936` | `admit` | - | AC | single UPDATE of one endpoint |
| `services/email-channels.ts:1090` | `bindSentThread` | - | H | `bindSentThread(tx)` calls the helper (line 1080) first |
| `services/email-channels.ts:1099` | `bindSentThread` | - | H | `bindSentThread(tx)` calls the helper (line 1080) first |
| `services/email-channels.ts:1279` | `processDelivery` | tx 1221 | EC | advisory lock -> endpoint FOR UPDATE -> `bindSentThread` (helper). Delivery event: UPDATE publication -> retained-message insert (conversation KEY SHARE). Received message: conversation insert -> issue FOR UPDATE -> UPDATE conversation (finding F4) |
| `services/email-channels.ts:1405` | `processDelivery` | tx 1221 | EC | advisory lock -> endpoint FOR UPDATE -> `bindSentThread` (helper). Delivery event: UPDATE publication -> retained-message insert (conversation KEY SHARE). Received message: conversation insert -> issue FOR UPDATE -> UPDATE conversation (finding F4) |
| `services/email-channels.ts:1644` | `processSend` | - | AC | single UPDATE of one publication |
| `services/email-channels.ts:1722` | `processSend` | - | AC | single UPDATE of one publication |
| `services/email-channels.ts:1777` | `processSend` | tx 1768 | H | advisory lock -> helper (conversation NKU, publication) -> UPDATE conversation -> UPDATE publication |
| `services/email-channels.ts:1785` | `processSend` | tx 1768 | H | advisory lock -> helper (conversation NKU, publication) -> UPDATE conversation -> UPDATE publication |
| `services/email-channels.ts:1812` | `processSend` | - | AC | single UPDATE of one endpoint |
| `services/email-channels.ts:1836` | `processSend` | - | AC | single UPDATE of one publication |
| `services/email-channels.ts:1919` | `catchUp` | - | AC | single UPDATE of one endpoint |
| `services/email-channels.ts:2038` | `markError` | - | AC | single UPDATE of one endpoint |
| `services/email-channels.ts:2260` | `stopEndpoint` | tx 2240 | E | endpoint FOR UPDATE -> UPDATE endpoint -> tool connection |
| `services/email-channels.ts:2342` | `control` | tx 2340 | E | UPDATE endpoint |
| `services/email-channels.ts:2504` | `resolveUncertain` | tx 2498 | P | UPDATE email send -> UPDATE publication |
| `services/issues.ts:12967` | `runUpdate` | - | IC | issue UPDATE -> UPDATE conversation (operator status change) |
| `services/slack-conversation-lifecycle.ts:87` | `settleSlackConversation` | tx 9 | EIC | endpoint FOR NO KEY UPDATE (`for(..., { of: chatEndpoints })`; was FOR UPDATE) -> issue FOR UPDATE -> UPDATE conversation (finding F1, corrected) |
| `services/slack-conversation-state.ts:51` | `resumeSlackConversation` | - | IC | `resumeSlackConversation(tx)`: issue UPDATE -> UPDATE conversation; callers hold the issue |

## Raw lock-pattern sites (84)

| Site | Function | Class | Locked table or text |
| --- | --- | --- | --- |
| `services/chat-channels.ts:5549` | `runtimeCallbackEndpoint` | N | comment (endpoint lock strength in `runtimeCallbackEndpoint`) |
| `services/issues.ts:8468` | `syncBlockedByIssueIds` | X | issues |
| `services/issues.ts:8576` | `adoptStaleCheckoutRun` | X | heartbeat_runs |
| `services/issues.ts:8579` | `adoptStaleCheckoutRun` | X | heartbeat_runs |
| `services/issues.ts:8682` | `adoptUnownedCheckoutRun` | X | heartbeat_runs |
| `services/issues.ts:8743` | `clearExecutionRunIfTerminal` | X | issues |
| `services/issues.ts:8753` | `clearExecutionRunIfTerminal` | X | heartbeat_runs |
| `services/issues.ts:8795` | `clearCheckoutRunIfTerminal` | X | issues |
| `services/issues.ts:8810` | `clearCheckoutRunIfTerminal` | X | heartbeat_runs |
| `services/issues.ts:8827` | `clearCheckoutRunIfTerminal` | X | heartbeat_runs |
| `services/issues.ts:10599` | `decomposeAcceptedPlan` | X | issues |
| `services/issues.ts:10701` | `decomposeAcceptedPlan` | X | issue_plan_decompositions |
| `services/issues.ts:14148` | `release` | X | issues |
| `services/issues.ts:14227` | `adminForceRelease` | X | issues |
| `modules/wake-queue/adapters/postgres.ts:1047` | `withIssueExecutionLock` | X | issues |
| `modules/wake-queue/adapters/postgres.ts:1054` | `withIssueExecutionLock` | X | issues |
| `routes/company-skills.ts:1287` | `companySkillRoutes` | X | company_skills |
| `routes/issues.ts:5075` | `preflightTerminalApproval` | N | comment |
| `routes/issues.ts:14970` | `issueRoutes` | N | comment |
| `routes/openapi.ts:2786` | `(module)` | N | OpenAPI description string ("for update" is prose) |
| `services/access.ts:509` | `updateMemberAndPermissions` | X | company_memberships |
| `services/access.ts:662` | `archiveMember` | X | company_memberships |
| `services/access.ts:1076` | `updateMember` | X | company_memberships |
| `services/agents.ts:596` | `agentService` | N | doc comment |
| `services/board-auth.ts:377` | `approveCliAuthChallenge` | X | cli_auth_challenges |
| `services/chat-publication-lock-order.ts:29` | `(module)` | N | doc comment of the shared helper |
| `services/company-skills.ts:3637` | `persist` | X | company_skills |
| `services/company-skills.ts:4649` | `withSkillFileMutation` | X | company_skills |
| `services/document-annotations.ts:423` | `createThread` | X | documents (`for update of`) |
| `services/document-annotations.ts:510` | `createRoutineThread` | X | documents (`for update of`) |
| `services/document-annotations.ts:598` | `createCaseThread` | X | documents (`for update of`) |
| `services/done-transition-guard.ts:3347` | `(module)` | N | doc comment |
| `services/done-transition-guard.ts:4808` | `(module)` | N | doc comment |
| `services/done-transition-guard.ts:5736` | `(module)` | N | doc comment |
| `services/environments.ts:1469` | `acquireLease` | N | comment |
| `services/environments.ts:1664` | `environmentService` | N | doc comment |
| `services/execution-control-reconciliation.ts:445` | `reapStrandedSummaryGenerationIssues` | N | comment |
| `services/execution-workspaces.ts:2249` | `write` | X | issues (`for share skip locked`) |
| `services/execution-workspaces.ts:4568` | `reopenClosedIsolatedExecutionWorkspaceForIssue` | N | comment |
| `services/execution-workspaces.ts:4578` | `reopenClosedIsolatedExecutionWorkspaceForIssue` | X | issues (`for share`) |
| `services/heartbeat.ts:16329` | `enqueueMissingIssueCommentRetry` | X | issues |
| `services/heartbeat.ts:17908` | `scheduleBoundedRetryForRun` | X | issues |
| `services/heartbeat.ts:17919` | `scheduleBoundedRetryForRun` | X | issues |
| `services/heartbeat.ts:17922` | `scheduleBoundedRetryForRun` | X | heartbeat_runs |
| `services/heartbeat.ts:17973` | `scheduleBoundedRetryForRun` | X | issues |
| `services/heartbeat.ts:17977` | `scheduleBoundedRetryForRun` | X | heartbeat_runs |
| `services/heartbeat.ts:18040` | `scheduleBoundedRetryForRun` | X | issues |
| `services/heartbeat.ts:18044` | `scheduleBoundedRetryForRun` | X | heartbeat_runs |
| `services/heartbeat.ts:26644` | `executeRun` | N | comment |
| `services/heartbeat.ts:32026` | `releaseIssueExecutionAndPromote` | N | comment |
| `services/heartbeat.ts:32047` | `releaseIssueExecutionAndPromote` | X | issues; Slack settlement runs after this transaction commits |
| `services/heartbeat.ts:32058` | `releaseIssueExecutionAndPromote` | X | issues |
| `services/heartbeat.ts:32065` | `releaseIssueExecutionAndPromote` | X | issues |
| `services/heartbeat.ts:32093` | `releaseIssueExecutionAndPromote` | N | comment |
| `services/heartbeat.ts:33892` | `enqueueWakeup` | N | comment |
| `services/heartbeat.ts:33941` | `writeSkippedRequest` | X | issues |
| `services/heartbeat.ts:34065` | `recordWait` | X | issues |
| `services/heartbeat.ts:34447` | `enqueueWakeup` | X | issues |
| `services/heartbeat.ts:36132` | `enqueueWakeup` | X | heartbeat_runs |
| `services/heartbeat.ts:36195` | `enqueueWakeup` | X | agents |
| `services/issue-thread-interactions.ts:1759` | `getIssueDocumentTargetSnapshot` | N | comment |
| `services/issue-thread-interactions.ts:3659` | `create` | N | comment |
| `services/merge-arming.ts:4231` | `(module)` | N | doc comment |
| `services/merged-operator-merge-cards.ts:391` | `sweepMergedOperatorMergeCards` | N | comment |
| `services/parent-edge-close-ladder-gate.ts:24` | `(module)` | N | doc comment |
| `services/pipelines.ts:1555` | `getCaseWithStageForUpdateOrThrow` | X | pipeline_cases |
| `services/pipelines.ts:3732` | `updateStageAutomationEnv` | X | routines |
| `services/recovery/completed-run-strand-sweep.ts:419` | `(module)` | N | comment |
| `services/recovery/host-restart-strand-sweep.ts:597` | `(module)` | N | comment |
| `services/review-entry-precondition.ts:405` | `(module)` | N | doc comment |
| `services/routines.ts:1749` | `recordSuppressedAutomaticRun` | X | routines |
| `services/routines.ts:2254` | `dispatchRoutineRun` | X | routines |
| `services/routines.ts:2863` | `update` | X | routines |
| `services/routines.ts:3040` | `createTrigger` | X | routines |
| `services/routines.ts:3114` | `updateTrigger` | X | routines |
| `services/routines.ts:3153` | `deleteTrigger` | X | routines |
| `services/routines.ts:3193` | `rotateTriggerSecret` | X | routines |
| `services/routines.ts:3278` | `restoreRevision` | X | routines |
| `services/routines.ts:3517` | `firePublicTrigger` | X | routines |
| `services/run-identity.ts:64` | `(module)` | N | doc comment |
| `services/shared-group-ownership.ts:284` | `ensureSharedGroupOwnership` | N | error message string ("for shared-group") |
| `services/tool-gateway.ts:1884` | `writeAudit` | X | tool_mcp_gateway_tokens (`for key share` sub-select inside an INSERT) |
| `services/workspace-runtime-leases.ts:161` | `workspaceRuntimeLeaseService` | N | doc comment |
| `services/workspace-runtime.ts:9690` | `spawnLocalRuntimeService` | N | comment (new since f65c535b) |
