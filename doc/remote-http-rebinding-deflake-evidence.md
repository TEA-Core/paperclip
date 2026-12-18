# Remote HTTP slow-header test evidence

Base: `36a6d6cc0b10dc852302aae4d45ac226c1439971`.

The change is test-only. The production guard and its consumers are unchanged. Upstream has the same fixture and response-ordering failure; see [upstream paperclipai/paperclip PR #24369](https://github.com/paperclipai/paperclip/pull/24369).

## Oracle rows

Each timing row used a fresh Vitest process with retries disabled. Each Docker run used Node 24, `--cpus 4`, `--memory 8g`, the host UID/GID, six CPU-busy workers, and four 768-MiB memory-touching workers. Only one container ran at a time.

| Runtime and peer | Runs | Observed result |
| --- | ---: | --- |
| 24.22.3; immediate status and complete 18-byte header lines | 50 | 50 passed |
| 24.24.0; immediate status and complete 18-byte header lines | 50 | 50 failed with `ECONNRESET` |
| 24.24.0; original bytes, but response starts after request data | 8 | 8 passed |
| 24.24.0; immediate unfinished header and one-byte trickle | 10 | 10 failed with `ECONNRESET` |
| 24.24.0; request-ordered unfinished header and one-byte trickle | 50 | 50 passed |
| 24.24.0; final full `remote-http-rebinding.test.ts` file | 60 | 60 passed; 27 tests per process |
| 24.22.3; immediate one-byte candidate, full file | 20 | 20 passed; 27 tests per process |

The original complete-header shape needs at least 910 intervals, or about 22.75 seconds, to reach the default 16-KiB header limit. The guard deadline is 150 ms. The one-byte immediate fixture cannot approach that limit before the deadline, but still resets. Deferring the original response until request data removes the reset. The cause is therefore response-before-request ordering in Node 24.24.0, not parser header growth.

The final peer sends a 24-byte prefix and at most six one-byte writes before the configured deadline. The resulting 30 bytes are 16,354 bytes below the default limit. The test also requires the typed `remote_http_response_timeout`, the `connection_timeout` classification, elapsed time below one second, nonzero response traffic below 1 KiB, and socket destruction.

The reported separate peer-address-check race did not reproduce in these 80 full-file processes. No peer-address assertion failed. This negative result does not establish another production race, so that code is unchanged.

## Mutation log

Each mutant was a scratch copy mounted over the production module for one real focused run. The fixed test was mounted separately. The worktree production file remained byte-identical to base.

| Mutant | Named-test result |
| --- | --- |
| Header deadline changed from 150 ms to 2,000 ms | Killed: elapsed 2,011 ms failed the `< 1,000 ms` assertion |
| Request destruction removed from the header deadline | Killed: `TestTimeoutError` after 30,000 ms |
| Guard resolves a synthetic successful `IncomingMessage` while the peer remains unfinished | Killed: received `Response` failed the typed-error assertion |
| Original immediate complete-header fixture | Rejected by the 50/50 `ECONNRESET` baseline |

## Static checks

- `node scripts/check-test-budget.mjs --files server/src/__tests__/remote-http-rebinding.test.ts`: passed; 113 nightly-suite entries validated and one changed test checked.
- CI-equivalent `@paperclipai/plugin-sdk` and `@paperclipai/paperclip-runner` TypeScript prerequisite builds: passed.
- `node scripts/link-plugin-dev-sdk.mjs`: linked the SDK into ten excluded plugins, matching root postinstall setup.
- `NODE_OPTIONS=--max-old-space-size=4096 node scripts/check-server-test-typecheck.mjs` on Node 24.24.0 in the 8-GiB container: passed with zero new server-test type errors.
- `git diff --check`: passed on the completed change set.

Raw logs and the scratch harness are retained outside the repository in the task evidence directory. No production code, workflow, retry, skip, quarantine, schema, or deployment configuration is changed.
