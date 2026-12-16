# Local board admission mutation inventory

## Public consumers

The production calls to `grantsImplicitBoard` are:

- HTTP without bearer credentials: `server/src/middleware/auth.ts` actor middleware, before the company route receives its actor.
- WebSocket without bearer credentials: `server/src/realtime/live-events-ws.ts` live events upgrade, before it can return HTTP 101.

`local-board-admission.test.ts` records which real consumer ran each selected outcome and checks it against a separate literal list of both consumers. The test owns its outcome table; a missing production classification export cannot remove cases. The authenticated member is a separate company-control fixture, because local operators intentionally have instance administration authority.

## Required behaviors and controls

| Behavior | Primary fixture and paired control | Independent effect |
| --- | --- | --- |
| Deadline applies to each socket, including queue wait; a late proof cannot bypass it | Hold valid proof under a fake clock; sample just before, at, and after the deadline. Supply the same valid proof with and without the monotonic deadline reached but without running timer callbacks. | Pending at 4,999 ms, denied at 5,000/5,001/9,999 ms. Proof completed before 5,000 ms admits; late proof denies. Next distinct socket still needs its own proof. |
| Classified peers are grouped, but evidence is not shared | Ask for distinct known loopback peers in one turn; pair an owner PID with missing proof, and a complete result array with a missing result. Compare queued and active close cases with their live-peer controls. | Same-turn peers share one lookup. The missing result, closed socket, and wrong owner never inherit the other peer's access. An active sibling remains admitted. |
| Admission resources are removed exactly once | Compare never-started, active, and already-proven sockets. Close before, during, and after waiting; keep a valid sibling or request as a control. | No scan starts for an already-destroyed socket; closed leases do not grant; settled timers and listeners are released; shutdown of a batch waits for its last live peer. |
| File reads have bounded concurrency; errors are not support fallbacks | Use real Linux table/FD reads with measured concurrent links, or controlled table and descriptor errors; a real subsequent peer with unobstructed proof must succeed. | No more than 32 in flight when work exceeds 32. Unexpected EIO/EACCES denies even with one usable table; ENOENT for one family is allowed, not for both. FD EIO denies without poisoning the next peer. |
| Linux hidden owners require current tuple, inode and UID | Real Linux inspector with controlled proc tables and same-user hidden process ancestry. Pair a stable inode and server UID with each one-field change. | Hidden fallback only when the same endpoint tuple and inode still correspond to the server UID and all hidden candidates pass the existing ancestry proof. |
| Genuine whole-scan unsupported is distinct from a proved operator and errors | Same lookup path with a supported operator, unavailable inspection, and scan error. | Unsupported fallback grants as before but does not claim a validated operator result. Errors and unknown ownership do not grant. |
| Pending WebSockets do not consume protocol bytes or gain access before proof | Send a six-byte masked ping on a raw pending upgrade, then complete valid proof; compare empty disconnect and buffered half-close. | Ping remains buffered before proof, then HTTP 101 plus pong. Empty EOF cancels. Buffered EOF is a pre-existing limitation: unread bytes remain buffered until proof settles or the deadline refuses; this is not a prompt-discard claim. |

Each replay records a named assertion, exact patch, and same-selection unmodified control in the mutation evidence file. An assertion failure, equivalent behavior, and test timeout are different results.
