# Issue monitor scheduling

Paperclip reconstructs monitor deadlines from saved issue rows at server startup.
While running, supported issue, execution, company, and native-run services
notify the monitor worker when their database transactions commit. The worker
uses those notifications to re-read durable state. It does not depend on a
process-local queue count for correctness.

Notifications are batched for up to the configured heartbeat interval (normally
30 seconds). This bounds global monitor scans during frequent task edits. An
already-known monitor deadline can fire earlier than the batching window.
After all work settles, no periodic monitor scan remains. Pending claims and
failed admissions retain bounded deadlines. A deferred admission behind an
unchanged execution-reconciliation hold is parked until that hold changes when
no maximum attempt count is configured. Recovery-action mutations notify the
monitor worker after commit. Other temporary deferrals retry with exponential
backoff from 30 seconds to 60 minutes. Scheduled deferrals consume the monitor
attempt budget, including refusals caused by disabled on-demand wakes or blocked
dependencies. The card activity names the refusal. Replacement of the saved
monitor schedule invalidates its prior deferral state. Configured maximum
attempt counts and timeout deadlines still reach the selected recovery policy.
If recovery cannot wake the owner, clearing the monitor atomically transfers
unfinished work to a board-owned recovery action, or preserves an existing
active recovery owner. The terminal card comment names that action and the
classified refusal. Recovery completion retries retain the exact refusal
without requesting another wake. Recovery does not bypass admission controls.

Without either limit, a disabled on-demand wake clears the monitor with the exact
reason `heartbeat.wakeOnDemand.disabled` in the card activity and a comment.
This clear also transfers recovery ownership in the same transaction. Re-enabling
wakes does not remove that responsibility: the recovery owner must restore an
authorized execution or waiting path. Other unlimited monitors retain the
existing retry and recovery-hold parking policy.

A verified ordinary monitor can wake its owner on a blocked task even when task
dependencies are unfinished. The saved monitor, owner, claim, and wake receipt
must match. This exception does not bypass budgets, pause, authority, or
execution-reconciliation holds. It does not make a blocked task eligible for
monitor-result settlement, and it does not apply to provider-quota recovery.

A monitor deadline is the earliest time for a check. An active native run or an
unfinished finalization holds the check until the prior work settles. The task
banner and composer monitor notice stay hidden while a task-linked run is queued
or running. A saved follow-up schedule does not mean the active agent is waiting.
Once the run clears, a retained monitor shows its countdown and Check now again.
Finalization notifications restore monitor scheduling from the saved rows; they
do not bypass execution admission.

Both idle drains and ordinary maintenance drains pause monitor dispatch. The
worker retains its pending request without repeatedly reading monitor tables.
After an explicit drain stop or TTL expiry, a bounded in-memory retry resumes
that request. Shutdown cancels local timers; restart reconstructs durable work.

## Supported writers

Use Paperclip's API and services to create or change monitor work. These writers
share the serving process's database-work notification scope, including nested
transactions and uncertain commit reconciliation. Supported import paths also
use these service boundaries or startup reconstruction.

Independent SQL clients, other service processes, and additional server replicas
do not publish into that process-local scope. Their direct writes are not
supported live monitor producers. Restart reconstructs saved rows, but that is
not a live cross-process delivery guarantee. Such integrations need an explicit
ingress or durable notification contract before they can rely on monitor wakes.
There is no unconditional recovery poll for unsupported writers.

## Scope of the sleep claim

An idle monitor worker can stop its SQL activity. This alone does not prove that
the host or database will suspend. Cloud's existing external alarm and sleep
safety checks remain in place; an in-process timer cannot wake a suspended host.
