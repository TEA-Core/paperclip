# Promotion retry mutation inventory

This inventory covers every executable statement and boolean branch of the
`promotionResult` retry closure in `heartbeat/run-control.ts`: the outer await,
loop initialization, continuation and increment, transaction await and return,
catch normalization, both error-code paths, every exit guard, error identity,
and the awaited backoff. It also covers the transaction safety prerequisites
that the retry must repeat (issue-row lock, fresh candidate read, and both
closed-state gates), and the awaited sibling/linked dispatch paths that call it.
It does not claim mutation coverage of unrelated recovery policies in the same
large release function.

Mutants change one site at a time. Product files are read-only Docker overlays;
the tracked product source is not edited. Each row names its killing test in
`heartbeat-lock-release-on-reassignment.test.ts`, except the notification row,
whose test is in `status-card-evaluation-work.test.ts`.

Run limits: one container at a time, Node 24, `--cpus=4 --memory=8g
--memory-swap=8g --network=none`, Vitest `--maxWorkers=1`. All 42 catalog
variants use four CPUs. All databases are disposable embedded PostgreSQL.
Each of the 44 owned retry/notification cases passes 50 repetitions at one
CPU and 50 at four CPUs, with the same memory cap. Temporary test overlays
retain ordinary per-test teardown. Each CPU profile uses five ten-repeat
batches, `--sequence.shuffle`, and seeds 1400 through 1404. Raw JSON reports
and per-case counts are independently audited; each profile has 2200 passes.

## Statement and branch mutants

| ID | Site and mutation | Named killing test |
| --- | --- | --- |
| R01 | Loop starts at 1 instead of 0 | retries a promotion-only release after exactly 25 ms and then 50 ms |
| R02 | Loop starts at -1 instead of 0 | retries a promotion-only release after exactly 25 ms and then 50 ms |
| R03 | Remove the attempt increment | does not sleep after the third deadlocked promotion attempt and throws that attempt's error |
| R04 | Increment attempts by 2 | retries a promotion-only release after exactly 25 ms and then 50 ms |
| R05 | Execute the loop only once | retries a promotion-only release after exactly 25 ms and then 50 ms |
| R06 | Remove the transaction await from `return await releaseTransaction()` | retries a promotion-only release after exactly 25 ms and then 50 ms |
| R07 | Await the transaction but discard its returned promotion result | dispatches the committed promotion result after a retry |
| R08 | Replace parsed error with an empty object | recognizes a direct deadlock without a cause |
| R09 | Remove direct `40P01` recognition | recognizes a direct deadlock without a cause |
| R10 | Remove immediate-cause `40P01` recognition | retries a promotion-only transaction when only the immediate cause is a deadlock |
| R11 | Require both direct and cause codes instead of either | recognizes a direct deadlock without a cause |
| R12 | Treat every error as a deadlock | throws the last synthetic error identity after a deadlock then a serialization failure |
| R13 | Recognize direct serialization failure instead of deadlock | recognizes a direct deadlock without a cause |
| R14 | Recognize cause serialization failure instead of deadlock | retries a promotion-only transaction when only the immediate cause is a deadlock |
| R15 | Also recognize a depth-two deadlock | does not retry when a deadlock is only at cause depth two |
| R16 | Remove the promotion-only guard | does not retry the primary release transaction on a deadlock |
| R17 | Invert the promotion-only guard | recognizes a direct deadlock without a cause |
| R18 | Remove the non-deadlock exit guard | throws the last synthetic error identity after a deadlock then a serialization failure |
| R19 | Stop after two attempts instead of three | retries a promotion-only release after exactly 25 ms and then 50 ms |
| R20 | Allow a fourth attempt | does not sleep after the third deadlocked promotion attempt and throws that attempt's error |
| R21 | Use `attempt > 2` instead of `attempt >= 2` | does not sleep after the third deadlocked promotion attempt and throws that attempt's error |
| R22 | Swallow the final error | throws the last synthetic error identity after a deadlock then a serialization failure |
| R23 | Throw a replacement error instead of the caught object | throws the last synthetic error identity after a deadlock then a serialization failure |
| R24 | Sleep zero milliseconds | retries a promotion-only release after exactly 25 ms and then 50 ms |
| R25 | Sleep a constant 25 ms | retries a promotion-only release after exactly 25 ms and then 50 ms |
| R26 | Sleep 75 ms then 100 ms | retries a promotion-only release after exactly 25 ms and then 50 ms |
| R27 | Start the backoff without awaiting it | does not start the next promotion attempt before the matching backoff sleep resolves |
| R28 | Leave an unref'd 60 s timer after each backoff | leaves no pending timer from the promotion retry after settlement |
| R29 | Remove the issue-row lock statement | waits for the issue row before reading a concurrent close on a retry |
| R30 | Do not await the lazy issue-row lock query | waits for the issue row before reading a concurrent close on a retry |
| R31 | Remove `FOR UPDATE` from the promotion lock | waits for the issue row before reading a concurrent close on a retry |
| R32 | Cache candidate rows across transaction attempts | applies the closed-issue gate on a retry after a deadlock |
| R33 | Remove the closed-issue admission gate | applies the closed-issue gate on a retry after a deadlock |
| R34 | Remove only the `done` branch of that gate | applies the closed-issue gate on a retry after a deadlock |
| R35 | Remove only the `cancelled` branch of that gate | applies the cancelled-issue gate on a retry after a deadlock |
| R36 | Raise notification coalescing from 1000 ms to 3000 ms | runs a notification-only hint after the coalesce window without a saved deadline |
| R37 | Do not await the outer retry closure | dispatches the committed promotion result after a retry |
| R38 | Read the caught value directly without object normalization | preserves the retry outcome and error identity for a null error |
| R39 | Read cause directly without object normalization | preserves the retry outcome and error identity for a missing code |
| R40 | Do not await a sibling promotion retry | awaits sibling retry settlement before completing the primary release |
| R41 | Do not await a linked-card promotion retry | awaits linked retry settlement before completing the primary release |
| R42 | Do not await linked-card enumeration | awaits linked retry settlement before completing the primary release |

## Negative inputs and interleavings

The error matrix also pins conflicting direct/cause codes, serialization errors,
missing codes, null, primitive and array errors, arrays with code properties,
null/array causes, and partial-code strings. These are rejection/identity cases,
not an invitation to traverse arbitrary cause depth.

The row-lock test holds an uncommitted close on another connection. It waits for
PostgreSQL to report the promotion connection blocked by that closer, then
commits the close. It checks the consumer-visible outcome: the card stays closed,
the saved wake stays deferred, and no successor run is created. A later UPDATE
lock is insufficient: without the earlier SELECT lock, the promotion reads the
old open state and queues a successor after the close commits.

The notification test injects a manual scheduler and freezes only the application
clock. An explicit coordinator pass-completion signal and event-loop phase
barrier await SQL reconciliation; there is no wall-clock arrival budget.
The test pins no evaluation at 999 ms, one scoped evaluation at 1000 ms,
completed reconciliation and no remaining deadline.

## Timer ownership and equivalent mutations

The retry has one timer site: awaited `node:timers/promises.setTimeout`. Node
owns that timer's cleanup; this closure has no separate `clearTimeout` statement.
R28 detects an added pending timer with fake timers after a synthetic committed
transaction result. Real SQL runs outside that clock; no fixed sleeps or
async-resource destruction-turn budget are needed.
No surviving mutant is classified as equivalent. Algebraic rewrites with the
same delays (for example, `attempt === 0 ? 25 : 50` within the permitted two
sleeps) are equivalent and are not counted as mutation proofs.

## Complete release-function awaits

The generated [full await inventory](heartbeat-promotion-await-sites.md) parses
every lexical await in `releaseIssueExecutionAndPromote`. It validates the
promotion-only and closed-card gates before excluding primary recovery paths.
Each reachable site has a one-token await mutant and a named consumer test.
Run `node server/src/__tests__/helpers/promotion-await-inventory.mjs --write`
to regenerate it; an unclassified await is an error.
