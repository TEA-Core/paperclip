# Local board admission — class repair mutation evidence

- Pull request: https://github.com/TEA-Core/paperclip/pull/1442. Fold merge base: `67174b3fe1940252b1f42f348d4afdbc71d3d742`. First-grade head: `7146e847cd54a8567c77905b838009e29e1a8983`. Exact tested oracle commit: `c1c9afae8b2a326bfb98072a3c67fd453a74f1a9`.
- The evidence-only follow-up commit does not change production or test sources. The paired runs use Node v24.22.3, Vitest 5.1.2, one test worker and Linux Docker `--cpus=4 --memory=8g --network none`. One exact operator was applied in a disposable file bind, then restored, before moving to the next. No mutant was applied to the branch.
- Pristine controls: 138/138 across the two production caller suites and three boundary suites. Canonical `node scripts/check-server-test-typecheck.mjs` completed exit 0 in 4-CPU/12-GiB Docker. The inventory is `local-board-admission.mutation-inventory.md`. Each row has the same unmodified test selection as a valid control. No assertion is inferred from skipped cases or a test timeout.

## Pilot record

- First grade: 26 survivors: 9 boundary, 4 masked oracle, 7 fixture, 5 unenumerated path, 1 equivalent. Round: first and only class repair; rounds to GO not yet observed. F1 same family and F5 external provider startup failures require independent disposition; do not claim them repaired by tests.
- Eight worker operators, all 26 reported survivors, the prior N12 timeout case, and three previously killed deadline/concurrency probes give **38 distinct rows**. Disposition: **36 killed by assertion, 1 equivalent, 1 unresolved survivor, 0 not-run/error**. Worker mutation execution: 6.06 minutes (controls included).
- The changed-path case where unread WebSocket data delays EOF is explicitly a pre-existing residual; the independent raw WebSocket test also proves the untouched pre-proof ping yields 101 plus pong after proof. No full product or live macOS validation was run in this class repair round.

| ID | First-grade survivor class | Unmodified control | Mutated result |
| --- | --- | --- | --- |
| W01 | — | 2 pass, exit 0 | killed-by-assertion; 0 pass, 2 fail, exit 1 |
| W02 | — | 2 pass, exit 0 | killed-by-assertion; 0 pass, 2 fail, exit 1 |
| W03 | — | 1 pass, exit 0 | killed-by-assertion; 0 pass, 1 fail, exit 1 |
| W04 | — | 1 pass, exit 0 | killed-by-assertion; 0 pass, 1 fail, exit 1 |
| W05 | — | 4 pass, exit 0 | killed-by-assertion; 0 pass, 4 fail, exit 1 |
| W06 | — | 2 pass, exit 0 | killed-by-assertion; 0 pass, 2 fail, exit 1 |
| W07 | — | 10 pass, exit 0 | killed-by-assertion; 2 pass, 8 fail, exit 1 |
| W08 | — | 2 pass, exit 0 | killed-by-assertion; 1 pass, 1 fail, exit 1 |
| N01 | E | 4 pass, exit 0 | equivalent; 4 pass, 0 fail, exit 0 |
| N02 | — | 4 pass, exit 0 | killed-by-assertion; 0 pass, 4 fail, exit 1 |
| N03 | — | 4 pass, exit 0 | killed-by-assertion; 0 pass, 4 fail, exit 1 |
| N04 | B | 10 pass, exit 0 | killed-by-assertion; 8 pass, 2 fail, exit 1 |
| N05 | B | 10 pass, exit 0 | killed-by-assertion; 8 pass, 2 fail, exit 1 |
| N06 | — | 10 pass, exit 0 | killed-by-assertion; 6 pass, 4 fail, exit 1 |
| N07 | B | 10 pass, exit 0 | killed-by-assertion; 6 pass, 4 fail, exit 1 |
| N08 | B | 8 pass, exit 0 | killed-by-assertion; 6 pass, 2 fail, exit 1 |
| N09 | M | 8 pass, exit 0 | killed-by-assertion; 2 pass, 6 fail, exit 1 |
| N10 | M | 3 pass, exit 0 | killed-by-assertion; 2 pass, 1 fail, exit 1 |
| N11 | B | 3 pass, exit 0 | killed-by-assertion; 2 pass, 1 fail, exit 1 |
| N12 | — | 1 pass, exit 0 | killed-by-assertion; 0 pass, 1 fail, exit 1 |
| N14 | B | 3 pass, exit 0 | killed-by-assertion; 0 pass, 3 fail, exit 1 |
| N16 | U | 1 pass, exit 0 | killed-by-assertion; 0 pass, 1 fail, exit 1 |
| N17 | U | 1 pass, exit 0 | killed-by-assertion; 0 pass, 1 fail, exit 1 |
| N18 | F | 1 pass, exit 0 | killed-by-assertion; 0 pass, 1 fail, exit 1 |
| N19 | M | 1 pass, exit 0 | killed-by-assertion; 0 pass, 1 fail, exit 1 |
| N21 | U | 3 pass, exit 0 | killed-by-assertion; 2 pass, 1 fail, exit 1 |
| N24 | B | 4 pass, exit 0 | killed-by-assertion; 0 pass, 4 fail, exit 1 |
| N28 | F | 1 pass, exit 0 | killed-by-assertion; 0 pass, 1 fail, exit 1 |
| N30 | M | 10 pass, exit 0 | killed-by-assertion; 8 pass, 2 fail, exit 1 |
| N31 | F | 4 pass, exit 0 | killed-by-assertion; 2 pass, 2 fail, exit 1 |
| N32 | F | 4 pass, exit 0 | killed-by-assertion; 2 pass, 2 fail, exit 1 |
| N33 | F | 3 pass, exit 0 | killed-by-assertion; 2 pass, 1 fail, exit 1 |
| N34 | F | 3 pass, exit 0 | killed-by-assertion; 2 pass, 1 fail, exit 1 |
| N37 | B | 1 pass, exit 0 | killed-by-assertion; 0 pass, 1 fail, exit 1 |
| N38 | U | 4 pass, exit 0 | unresolved survivor; 4 pass, 0 fail, exit 0 |
| N39 | B | 4 pass, exit 0 | killed-by-assertion; 2 pass, 2 fail, exit 1 |
| N40 | U | 4 pass, exit 0 | killed-by-assertion; 3 pass, 1 fail, exit 1 |
| T08 | F | 16 pass, exit 0 | killed-by-assertion; 8 pass, 0 fail, exit 1 |

## Exact operators and assertions

### W01 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'enforces scan_timeout'`. Paired control `control-1`: 2 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-return result === LocalPeerClassification.operator || result === LocalPeerClassification.unsupported;
+return result === LocalPeerClassification.operator || result === LocalPeerClassification.unsupported || result === LocalPeerClassification.scanTimeout;
```
- local board admission via http enforces scan_timeout — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via websocket enforces scan_timeout — AssertionError: expected 101 to be 403 // Object.is equality

### W02 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'enforces owner_unproven'`. Paired control `control-2`: 2 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-new WeakMap<LocalPeerSocket, Promise<LocalPeerClassification>>()
+new Map<string | null | undefined, Promise<LocalPeerClassification>>()
```
`server/src/middleware/local-agent-process-boundary.ts`
```diff
-classifications.get(socket)
+classifications.get(socket.remoteAddress)
```
`server/src/middleware/local-agent-process-boundary.ts`
```diff
-classifications.set(socket, pending)
+classifications.set(socket.remoteAddress, pending)
```
- local board admission via http enforces owner_unproven — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via websocket enforces owner_unproven — AssertionError: expected 101 to be 403 // Object.is equality

### W03 — killed-by-assertion

Selection: `server/src/__tests__/local-agent-process-boundary.test.ts`, `-t 'finds the client socket in a Linux TCP table'`. Paired control `control-3`: 1 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-decodeProcNetAddress(localHex) !== peer.address ||
+
```
- local process identification finds the client socket in a Linux TCP table — AssertionError: expected { inode: '555', uid: 1000 } to deeply equal { inode: '222', uid: 1000 }

### W04 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'drops disconnected peers'`. Paired control `control-4`: 1 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-queued.delete(entry);
+void entry;
```
- drops disconnected peers from the next scan and admits the waiting fresh burst — AssertionError: expected [ 33422, 33430, 33436, 33440, …(10) ] to not include 33430

### W05 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'bounds FD reads'`. Paired control `control-5`: 4 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-const MAX_CONCURRENT_FD_READS = 32;
+const MAX_CONCURRENT_FD_READS = 9999;
```
- bounds FD reads for HTTP and WebSocket with 31 extra descriptors — AssertionError: expected 60 to be less than or equal to 32
- bounds FD reads for HTTP and WebSocket with 32 extra descriptors — AssertionError: expected 61 to be less than or equal to 32
- bounds FD reads for HTTP and WebSocket with 33 extra descriptors — AssertionError: expected 62 to be less than or equal to 32
- bounds FD reads for HTTP and WebSocket with 96 extra descriptors — AssertionError: expected 125 to be less than or equal to 32

### W06 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'enforces agent_run'`. Paired control `control-6`: 2 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-!chainBelongsToAgentRun(chain, serverEnvironment)
+true
```
- local board admission via http enforces agent_run — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via websocket enforces agent_run — AssertionError: expected 101 to be 403 // Object.is equality

### W07 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'checks Linux table error'`. Paired control `control-7`: 10 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-const tables = await readProcNetTables(signal);
+const tables = await readProcNetTables(signal).catch(() => null); if (!tables) return "unsupported";
```
- local board admission via http checks Linux table error EIO on [ '/proc/net/tcp6' ] without losing fresh admission — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via http checks Linux table error EACCES on [ '/proc/net/tcp6' ] without losing fresh admission — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via http checks Linux table error ENOENT on [ '/proc/net/tcp', '/proc/net/tcp6' ] without losing fresh admission — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via http checks Linux table error EIO on [ '/proc/net/tcp', '/proc/net/tcp6' ] without losing fresh admission — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via websocket checks Linux table error EIO on [ '/proc/net/tcp6' ] without losing fresh admission — AssertionError: expected 101 to be 403 // Object.is equality
- local board admission via websocket checks Linux table error EACCES on [ '/proc/net/tcp6' ] without losing fresh admission — AssertionError: expected 101 to be 403 // Object.is equality
- local board admission via websocket checks Linux table error ENOENT on [ '/proc/net/tcp', '/proc/net/tcp6' ] without losing fresh admission — AssertionError: expected 101 to be 403 // Object.is equality
- local board admission via websocket checks Linux table error EIO on [ '/proc/net/tcp', '/proc/net/tcp6' ] without losing fresh admission — AssertionError: expected 101 to be 403 // Object.is equality

### W08 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'enforces closed_socket'`. Paired control `control-8`: 2 passed, exit 0.

`server/src/realtime/live-events-ws.ts`
```diff
-const closeOnUpgradeEof = () => { socket.destroy(); };
+const closeOnUpgradeEof = () => {};
```
- local board admission via websocket enforces closed_socket — AssertionError: closed peer must not wait for its deadline: expected false to be true // Object.is equality

### N01 — equivalent

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'bounds FD reads'`. Paired control `control-5`: 4 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-const MAX_CONCURRENT_FD_READS = 32;
+const MAX_CONCURRENT_FD_READS = 31;
```
31 is still bounded and concurrent. The contract imposes a maximum of 32 in flight, not a minimum throughput or an exact window size.

### N02 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'bounds FD reads'`. Paired control `control-5`: 4 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-const MAX_CONCURRENT_FD_READS = 32;
+const MAX_CONCURRENT_FD_READS = 33;
```
- bounds FD reads for HTTP and WebSocket with 31 extra descriptors — AssertionError: expected 33 to be less than or equal to 32
- bounds FD reads for HTTP and WebSocket with 32 extra descriptors — AssertionError: expected 33 to be less than or equal to 32
- bounds FD reads for HTTP and WebSocket with 33 extra descriptors — AssertionError: expected 33 to be less than or equal to 32
- bounds FD reads for HTTP and WebSocket with 96 extra descriptors — AssertionError: expected 33 to be less than or equal to 32

### N03 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'bounds FD reads'`. Paired control `control-5`: 4 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-const MAX_CONCURRENT_FD_READS = 32;
+const MAX_CONCURRENT_FD_READS = 1;
```
- bounds FD reads for HTTP and WebSocket with 31 extra descriptors — AssertionError: expected 1 to be greater than 1
- bounds FD reads for HTTP and WebSocket with 32 extra descriptors — AssertionError: expected 1 to be greater than 1
- bounds FD reads for HTTP and WebSocket with 33 extra descriptors — AssertionError: expected 1 to be greater than 1
- bounds FD reads for HTTP and WebSocket with 96 extra descriptors — AssertionError: expected 1 to be greater than 1

### N04 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'sticks to the admission timer|after three seconds'`. Paired control `control-9`: 10 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-const ADMISSION_TIMEOUT_MS = 5_000;
+const ADMISSION_TIMEOUT_MS = 4_999;
```
- local board admission via http sticks to the admission timer at 4999 ms — AssertionError: expected 'scan_timeout' to be undefined // Object.is equality
- local board admission via websocket sticks to the admission timer at 4999 ms — AssertionError: expected 'scan_timeout' to be undefined // Object.is equality

### N05 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'sticks to the admission timer|after three seconds'`. Paired control `control-9`: 10 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-const ADMISSION_TIMEOUT_MS = 5_000;
+const ADMISSION_TIMEOUT_MS = 5_001;
```
- local board admission via http sticks to the admission timer at 5000 ms — AssertionError: expected undefined to be 'scan_timeout' // Object.is equality
- local board admission via websocket sticks to the admission timer at 5000 ms — AssertionError: expected undefined to be 'scan_timeout' // Object.is equality

### N06 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'sticks to the admission timer|after three seconds'`. Paired control `control-9`: 10 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-const ADMISSION_TIMEOUT_MS = 5_000;
+const ADMISSION_TIMEOUT_MS = 3_000;
```
- local board admission via http admits an operator whose ownership proof completes after three seconds — AssertionError: expected 401 to be 204 // Object.is equality
- local board admission via http sticks to the admission timer at 4999 ms — AssertionError: expected 'scan_timeout' to be undefined // Object.is equality
- local board admission via websocket admits an operator whose ownership proof completes after three seconds — AssertionError: expected 403 to be 101 // Object.is equality
- local board admission via websocket sticks to the admission timer at 4999 ms — AssertionError: expected 'scan_timeout' to be undefined // Object.is equality

### N07 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'sticks to the admission timer|after three seconds'`. Paired control `control-9`: 10 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-const ADMISSION_TIMEOUT_MS = 5_000;
+const ADMISSION_TIMEOUT_MS = 9_999;
```
- local board admission via http sticks to the admission timer at 5000 ms — AssertionError: expected undefined to be 'scan_timeout' // Object.is equality
- local board admission via http sticks to the admission timer at 5001 ms — AssertionError: expected undefined to be 'scan_timeout' // Object.is equality
- local board admission via websocket sticks to the admission timer at 5000 ms — AssertionError: expected undefined to be 'scan_timeout' // Object.is equality
- local board admission via websocket sticks to the admission timer at 5001 ms — AssertionError: expected undefined to be 'scan_timeout' // Object.is equality

### N08 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'checks the monotonic time'`. Paired control `control-10`: 8 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-performance.now() >= deadline
+performance.now() > deadline
```
- local board admission via http checks the monotonic time of proof at 5000 ms without timer dispatch — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via websocket checks the monotonic time of proof at 5000 ms without timer dispatch — AssertionError: expected 101 to be 403 // Object.is equality

### N09 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'checks the monotonic time'`. Paired control `control-10`: 8 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-else if (performance.now() >= deadline) resolve(LocalPeerClassification.scanTimeout);
+else if (false) resolve(LocalPeerClassification.scanTimeout);
```
- local board admission via http checks the monotonic time of proof at 5000 ms without timer dispatch — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via http checks the monotonic time of proof at 5001 ms without timer dispatch — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via http checks the monotonic time of proof at 9999 ms without timer dispatch — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via websocket checks the monotonic time of proof at 5000 ms without timer dispatch — AssertionError: expected 101 to be 403 // Object.is equality
- local board admission via websocket checks the monotonic time of proof at 5001 ms without timer dispatch — AssertionError: expected 101 to be 403 // Object.is equality
- local board admission via websocket checks the monotonic time of proof at 9999 ms without timer dispatch — AssertionError: expected 101 to be 403 // Object.is equality

### N10 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'groups independent same-turn socket owners'`. Paired control `control-11`: 3 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-if (finished) return;
+if (false) return;
```
- groups independent same-turn socket owners: first closes active — AssertionError: expected [ …(2) ] to have a length of 1 but got 2

### N11 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'groups independent same-turn socket owners'`. Paired control `control-11`: 3 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-if (--entry.batch.remaining === 0) entry.batch.controller.abort();
+if (--entry.batch.remaining <= 1) entry.batch.controller.abort();
```
- groups independent same-turn socket owners: first closes active — AssertionError: the second peer still needs its scan: expected true to be false // Object.is equality

### N12 — killed-by-assertion

Selection: `server/src/__tests__/local-agent-process-proof.test.ts`, `-t 'aborts the inspection when no peer remains'`. Paired control `control-12`: 1 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-if (--entry.batch.remaining === 0) entry.batch.controller.abort();
+if (--entry.batch.remaining === 0) void entry;
```
- socket ownership proof lifetime aborts the inspection when no peer remains at the deadline — AssertionError: expected false to be true // Object.is equality

### N14 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'groups independent same-turn socket owners'`. Paired control `control-11`: 3 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-setImmediate(() => void drain(activeInspector));
+void drain(activeInspector);
```
- groups independent same-turn socket owners: both live — AssertionError: expected Set{ 60598 } to deeply equal Set{ 60598, 60610 }
- groups independent same-turn socket owners: first closes active — AssertionError: expected Set{ 57710 } to deeply equal Set{ 57710, 57716 }
- groups independent same-turn socket owners: second has no proof result — AssertionError: expected Set{ 52734 } to deeply equal Set{ 52734, 52744 }

### N16 — killed-by-assertion

Selection: `server/src/__tests__/local-agent-process-proof.test.ts`, `-t 'releases the deadline timer and close listener'`. Paired control `control-13`: 1 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-socket.off?.("close", onClose);
+void onClose;
```
- socket ownership proof lifetime releases the deadline timer and close listener when a peer settles — AssertionError: expected 1 to be +0 // Object.is equality

### N17 — killed-by-assertion

Selection: `server/src/__tests__/local-agent-process-proof.test.ts`, `-t 'releases the deadline timer and close listener'`. Paired control `control-13`: 1 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-clearTimeout(timeout);
+void timeout;
```
- socket ownership proof lifetime releases the deadline timer and close listener when a peer settles — AssertionError: expected 1 to be +0 // Object.is equality

### N18 — killed-by-assertion

Selection: `server/src/__tests__/local-agent-process-proof.test.ts`, `-t 'does not start proof for a peer already destroyed'`. Paired control `control-14`: 1 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`, first occurrence
```diff
-if (socket.destroyed) return LocalPeerClassification.closedSocket;
+if (false) return LocalPeerClassification.closedSocket;
```
- socket ownership proof lifetime does not start proof for a peer already destroyed — AssertionError: expected "vi.fn()" to not be called at all, but actually been called 1 times

### N19 — killed-by-assertion

Selection: `server/src/__tests__/local-agent-process-proof.test.ts`, `-t 'refuses a peer destroyed while awaiting'`. Paired control `control-15`: 1 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`, second occurrence
```diff
-if (socket.destroyed) return LocalPeerClassification.closedSocket;
+if (false) return LocalPeerClassification.closedSocket;
```
- socket ownership proof lifetime refuses a peer destroyed while awaiting its cached positive proof — AssertionError: expected true to be false // Object.is equality

### N21 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'groups independent same-turn socket owners'`. Paired control `control-11`: 3 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-entries.forEach((entry, index) => entry.finish(results[index] ?? LocalPeerClassification.scanError));
+entries.forEach((entry, index) => entry.finish(results[index] ?? LocalPeerClassification.operator));
```
- groups independent same-turn socket owners: second has no proof result — AssertionError: expected 101 to be 403 // Object.is equality

### N24 — killed-by-assertion

Selection: `server/src/__tests__/local-agent-process-proof.test.ts`, `-t 'refuses incomplete endpoint'`. Paired control `control-16`: 4 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-if (!remoteAddress || !remotePort || !localAddress || !localPort) return Promise.resolve(LocalPeerClassification.ownerUnproven);
+if (!remoteAddress || !remotePort || !localAddress || !localPort) return Promise.resolve(LocalPeerClassification.operator);
```
- socket ownership proof lifetime refuses incomplete endpoint remoteAddress without an owner lookup — AssertionError: expected true to be false // Object.is equality
- socket ownership proof lifetime refuses incomplete endpoint remotePort without an owner lookup — AssertionError: expected true to be false // Object.is equality
- socket ownership proof lifetime refuses incomplete endpoint localAddress without an owner lookup — AssertionError: expected true to be false // Object.is equality
- socket ownership proof lifetime refuses incomplete endpoint localPort without an owner lookup — AssertionError: expected true to be false // Object.is equality

### N28 — killed-by-assertion

Selection: `server/src/__tests__/local-agent-process-proof.test.ts`, `-t 'distinguishes a whole-scan unsupported result'`. Paired control `control-17`: 1 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-if (owners === "unsupported") return sockets.map(() => LocalPeerClassification.unsupported);
+if (owners === "unsupported") return sockets.map(() => LocalPeerClassification.operator);
```
- socket ownership proof lifetime distinguishes a whole-scan unsupported result from proven ownership — AssertionError: expected 'operator' to be 'unsupported' // Object.is equality

### N30 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'checks Linux table error'`. Paired control `control-7`: 10 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-if (error.code === "ENOENT") return null;
+if (error.code === "ENOENT" || error.code === "EIO") return null;
```
- local board admission via http checks Linux table error EIO on [ '/proc/net/tcp6' ] without losing fresh admission — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via websocket checks Linux table error EIO on [ '/proc/net/tcp6' ] without losing fresh admission — AssertionError: expected 101 to be 403 // Object.is equality

### N31 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'checks Linux FD readlink'`. Paired control `control-18`: 4 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-if (failure) throw failure;
+if (false) throw failure;
```
- local board admission via http checks Linux FD readlink EIO and allows a healthy fresh peer — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via websocket checks Linux FD readlink EIO and allows a healthy fresh peer — AssertionError: expected 101 to be 403 // Object.is equality

### N32 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'checks Linux FD readlink'`. Paired control `control-18`: 4 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-failure ??= error;
+void error;
```
- local board admission via http checks Linux FD readlink EIO and allows a healthy fresh peer — AssertionError: expected 204 to be 401 // Object.is equality
- local board admission via websocket checks Linux FD readlink EIO and allows a healthy fresh peer — AssertionError: expected 101 to be 403 // Object.is equality

### N33 — killed-by-assertion

Selection: `server/src/__tests__/local-agent-process-proof.test.ts`, `-t 'revalidates the hidden process case'`. Paired control `control-19`: 3 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-current.inode !== entry.inode
+false
```
- revalidates the hidden process case: inode changed — AssertionError: expected true to be false // Object.is equality

### N34 — killed-by-assertion

Selection: `server/src/__tests__/local-agent-process-proof.test.ts`, `-t 'revalidates the hidden process case'`. Paired control `control-19`: 3 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-entry.uid !== process.getuid?.()
+false
```
- revalidates the hidden process case: UID differs — AssertionError: expected true to be false // Object.is equality

### N37 — killed-by-assertion

Selection: `server/src/__tests__/local-agent-process-boundary.test.ts`, `-t 'finds the client socket in a Linux TCP table'`. Paired control `control-3`: 1 passed, exit 0.

`server/src/middleware/local-agent-process-boundary.ts`
```diff
-Number.parseInt(localPortHex, 16) !== peer.port
+false
```
- local process identification finds the client socket in a Linux TCP table — AssertionError: expected { inode: '888', uid: 1000 } to deeply equal { inode: '222', uid: 1000 }

### N38 — unresolved survivor

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'keeps pending upgrade bytes intact|enforces closed_socket'`. Paired control `control-20`: 4 passed, exit 0.

`server/src/realtime/live-events-ws.ts`
```diff
-socket.on("readable", readUpgradeEof);
+void readUpgradeEof;
```
The exact N38 mutation remains an unresolved survivor. In a supplementary real loopback test named `closes an empty raw upgrade on graceful FIN while proof is held`, run in Linux Docker on Node 24.22.3 with 4 CPUs and 8 GiB, the unmodified control passed 1 test with exit 0 and removing only the `readable` watcher also passed 1 test with exit 0. Removing only `socket.once("end", closeOnUpgradeEof)` while preserving the `readable` watcher failed 1 test with exit 1: `server closes the empty upgrade after FIN and before proof resolves: expected false to be true`. This discriminator is not an N38 kill or an additional inventory row.

### N39 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'keeps pending upgrade bytes intact|enforces closed_socket'`. Paired control `control-20`: 4 passed, exit 0.

`server/src/realtime/live-events-ws.ts`
```diff
-const readUpgradeEof = () => { socket.read(0); };
+const readUpgradeEof = () => { socket.read(); };
```
- keeps pending upgrade bytes intact: valid proof — AssertionError: expected +0 to be 6 // Object.is equality
- keeps pending upgrade bytes intact: buffered EOF waits for admission deadli… — AssertionError: expected +0 to be 6 // Object.is equality

### N40 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'keeps pending upgrade bytes intact|enforces closed_socket'`. Paired control `control-20`: 4 passed, exit 0.

`server/src/realtime/live-events-ws.ts`
```diff
-socket.off("readable", readUpgradeEof);
+void readUpgradeEof;
```
- keeps pending upgrade bytes intact: valid proof — AssertionError: the pending handshake must not retain a reader: expected 1 to be +0 // Object.is equality

### T08 — killed-by-assertion

Selection: `server/src/__tests__/local-board-admission.test.ts`, `-t 'enforces'`. Paired control `control-1`: 16 passed, exit 0.

`server/src/__tests__/local-board-admission.test.ts`
```diff
-describe.each(Object.keys(callers) as Caller[])
+describe.each(["http"] as Caller[])
```
- file outcome census (afterAll) — operator exercised both documented consumers: expected [ 'http' ] to deeply equal [ 'http', 'websocket' ]

## Superseded attempts retained

- T08: not-run/error, exit 1; no intended assertion recorded. Only the final observed row counts.

## Oracle input SHA-256

- `c08b481c99c3aa17e55237eeea88a96f87faf2fdedf8f71d11cdced012cb89fd` `server/src/middleware/local-agent-process-boundary.ts`
- `e51c2ad622ae01f973a3325e9889f5bbd57f26cc4a7fd9c600db47297092df60` `server/src/realtime/live-events-ws.ts`
- `b5a3fd9f8b15fed95730f4df98fa8285bab60f761c3fa8233309a7b65c823659` `server/src/__tests__/local-board-admission.test.ts`
