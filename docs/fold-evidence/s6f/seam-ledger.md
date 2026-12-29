# Fold slice 6f seam ledger

The true merge stacks upstream `2c7d793433385310af5d12965a6a709d71938777` on fork head `8d2104464e25e26e5ffbe10f4a427f9f4f1885c2`.
The measured range contains 339 first-parent commits, 1,568 upstream-changed files, seven migrations, and 76 conflict paths.
Every conflict was resolved in the merge commit.
No rebase or squash was used.

## Generated and protected artifacts

| Path | Resolution |
| --- | --- |
| `packages/db/src/migrations/meta/_journal.json` | Preserved the 604-entry fork prefix, appended upstream `0570`-`0576` as `0606`-`0612`, and assigned monotonic stamps above the fork maximum. |
| `packages/db/src/migrations/meta/*_snapshot.json` | Restored the fork's valid chain, generated `0610_snapshot.json` from the merged schema with the owning restamp tool, and retained exactly five snapshots. |
| `packages/db/src/client.ts` | Kept the fork's restamped migration registry and `scopeOrigins`, and adopted upstream's lazy private-pool refactor. |
| `pnpm-lock.yaml` | Regenerated from all 36 merged workspace manifests with pnpm 9.15.4 in Node 24.22.3 Docker. It was never hand-merged. |
| `tests/runner-e2e/report-lock.json` | Kept the fork's trusted receipt unchanged. Lock admission requires the captain's vouch for the new lock hash. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Kept the preimage unchanged pending the owning generator and the lock-attestation gate. |
| `packages/paperclip-runner/spec/capability/mcp-tool-map.yaml` | Took upstream's generated decision-view contract; subsequent generator checks own any anchor refresh. |

## Container, workflow, and dependency seams

| Path | Resolution |
| --- | --- |
| `Dockerfile` | Kept the pinned OpenCode/supabase install and binary assertions, added upstream cache cleanup, and kept every `/app` copy root-owned with `go-w` while adopting upstream's separate provider-assets and `/out` build-input paths. |
| `.github/workflows/refresh-lockfile.yml` | Kept the fork's commitperclip token generator instead of upstream's token action. |
| `.github/workflows/docker.yml` | Combined lowercase image slugs, tiny-base prewarming, no-pull PID 1 probing, verified-tag promotion, and the fork's single-source `--prefer-index=false` manifest guard. |
| `.github/scripts/tests/docker-pid1-prewarm.test.mjs` | Kept YAML-parsed workflow assertions and updated them to the final no-pull probe contract. |
| `server/package.json` | Took upstream's AWS SDK version. |
| `ui/package.json` | Took upstream Storybook, Vite, React plugin, and `oxc-parser` dependencies. |
| `docs/docs.json` | Kept the fork approval/delivery pages and added upstream low-trust-agent guidance. |

## Authorization, activity, and identity guards

| Path | Resolution |
| --- | --- |
| `server/src/services/authorization.ts` | Kept creator-agent projections, default-closed visible-write policy, and memoized reads while adding upstream prepared/seeded reads, run policy, source trust, and privacy fields. |
| `server/src/services/issue-summaries.ts` | Added creator-agent authorization fields to prepared and fallback projections. |
| `server/src/services/execution-identity.ts` | Kept the canonical UUID SQL guard and added upstream's TypeScript UUID predicate. |
| `server/src/services/tool-access-policy.ts` | Kept UUID canonicalization and added upstream unique-violation handling. |
| `server/src/services/source-trust.ts` | Took upstream parallel prepared reads with company-scoped predicates intact. |
| `server/src/services/public-mcp/oauth.ts` | Kept deleted-agent tombstone refusal, transactional activity attribution, and current Muse authority checks while adding upstream retry/read-cache support. |
| `server/src/modules/external-agents/muse.ts` | Kept in-transaction activity logging and added upstream privacy/read helpers. |
| `server/src/services/native-runtime/paperclip-runner-tool-authority.ts` | Kept the Muse human-authorization filter and added upstream script-preview budget handling. |
| `server/src/services/ai-provider-plugin.ts` | Kept loopback and in-transaction activity guards while adding upstream exhaustion signals. |
| `server/src/services/connection-intents.ts` | Kept the denylist reason and added upstream saved-AI connection reporting. |
| `server/src/services/agent-directory-working-copies.ts` | Kept instruction-file ownership/GID helpers and added upstream read authorization and shared projection reads. |
| `server/src/services/connectors/slack/setup/manager-grants.ts` | Kept board API-key attribution and added upstream broker-pinned revoke behavior. |
| `server/src/services/connectors/slack/setup/manager-grants.test.ts` | Kept pre-pool Cloud behavior and added upstream plugin broker and revoke-transaction coverage. |
| `server/src/services/native-runtime/native-harness-backup-storage.ts` | Kept best-effort transaction activity logging and added upstream restore diagnostics. |
| `server/src/services/native-runtime/runtime-skill-preservation.ts` | Kept best-effort activity logging and adopted upstream skill-pin/cache modules. |
| `server/src/services/work-products.ts` | Combined query imports and kept prepared read support. |

## Heartbeat, recovery, and workspace guards

| Path | Resolution |
| --- | --- |
| `server/src/services/heartbeat-run-events.ts` | Adopted upstream unsafe/prepared SQL paths and restored the fork's `error` column in every ordinary, native-batch, unsafe, and Drizzle insert path. |
| `server/src/services/heartbeat.ts` | Kept external-pull tracking, workspace-preparation-only early return, post-attach session freshness, workspace validation, and runtime services while adding upstream prewarm and endpoint prefetch behavior. |
| `server/src/services/heartbeat/execution-configuration.ts` | Kept workspace-only secret suppression and host-scoped push credentials while adding synthetic-prewarm fingerprints and nullable prewarm identities. |
| `server/src/services/heartbeat/run-completion.ts` | Kept responsible-user denial, truncation, controller-lease, and process-cap failure precedence while adding upstream AI/trial exhaustion codes. |
| `server/src/services/heartbeat/run-state.ts` | Kept transaction-executor reads for resumable workspace checks. |
| `server/src/services/heartbeat/run-preparation.ts` | Kept transaction-executor responsible-user resolution and adopted upstream reader parameters and prewarm attribution. |
| `server/src/services/heartbeat/queue.ts` | Kept live-run caps, holder deferral, already-held issue guards, host boot identity, responsible-user resolution, execution-blocker/staleness policy, and claimed-execution stamping while adopting upstream candidate/dispatch/direct-claim helpers where compatible. |
| `server/src/modules/run-dispatch/adapters/postgres.ts` | Kept task-key and checkout-issue locking, malformed-ID cancellation, stale-run rules, deleted-agent refusal, and retained budget scopes while adopting upstream pipelined admission. |
| `server/src/services/execution-workspaces.ts` | Kept detach/post-commit activity behavior and adopted upstream lifecycle transactions without dropping reopen-pending or cleanup guards. |
| `server/src/services/workspace-source-lock.ts` | Kept opaque database-handle identity tokens and added upstream transaction-pool/session advisory lock tracking. |
| `server/src/services/skill-package-store.ts` | Kept exact-handle cache identity and added upstream cancellable archive scopes and receipt prefetching. |
| `server/src/services/company-skills.ts` | Kept transaction-handle publisher selection and added upstream linked-local installation. |
| `server/src/services/routines.ts` | Kept workspace-preference validation and added upstream expected-revision conflicts. |
| `server/src/services/issues.ts` | Kept creator identity, stillborn lock recovery, origin-run immutability, blocker edge kinds/caps, and checkout guards while adopting upstream prepared graphs, stale-lock adoption, and revision helpers. |
| `server/src/routes/issues.ts` | Kept default-closed mutation boundaries, verdict/assurance/done-transition guards, merge arming, source attribution, recovery behavior, and wake-withholding while adding upstream redaction, prepared reads, and comment/reopen helpers. |
| `server/src/routes/routine-revision-activity.ts` | Kept board API-key attribution in the shared routine-revision logger. |

## Routes and application composition

| Path | Resolution |
| --- | --- |
| `server/src/app.ts` | Moved fork routes onto upstream `apiDispatch` and preserved agent GitHub tokens, diagnostics, dispatch quiesce, work sessions, and release decisions alongside upstream headless routes. |
| `server/src/index.ts` | Kept live-cap poller, sweep-liveness, and skill-retention shutdown handling. |
| `server/src/routes/health.ts` | Kept secrets-directory health and sweep-liveness details while adding upstream experimental-feature health. |
| `server/src/routes/openapi.ts` | Combined fork schema/operation metadata with upstream Foundry and GitHub App schemas. |
| `server/src/routes/routines.ts` | Used the shared revision logger with board attribution and added upstream restore authorization. |
| `server/src/routes/tool-gateway.ts` | Kept board API-key attribution and added upstream formal-approval capability. |
| `server/src/services/tool-gateway.ts` | Kept run UUID checks and board attribution while adding upstream responsible-user prewarm, GitHub App credentials, and approval capabilities. |
| `packages/mcp-server/src/index.ts` | Kept strict issue input schemas and added upstream health-driven interactive decision views. |
| `packages/mcp-server/src/tools.test.ts` | Kept API path regressions and updated the decision-view health test without duplicate visibility fields. |
| `packages/paperclip-runner/src/live/runnerd-codex-transport.ts` | Adopted overlapped checkpoint flush and endpoint prefetch while restoring the fork's process-admission gate on launch and resume. |

## Test and UI seams

| Path | Resolution |
| --- | --- |
| `server/src/__tests__/agent-cross-tenant-authz-routes.test.ts` | Combined setup imports and retained unexpected-route diagnostics. |
| `server/src/__tests__/connection-intents-service.test.ts` | Added GitHub App expectations and retained denylist isolation. |
| `server/src/__tests__/interrupted-preparation-hold-settle.test.ts` | Combined quiescence draining with complete deadlock-retried cleanup. |
| `server/src/__tests__/openapi-routes.test.ts` | Combined Foundry and public-MCP mount exceptions. |
| `server/src/__tests__/routines-e2e.test.ts` | Kept workspace-policy cases and restored upstream actor/revision cases. |
| `server/src/__tests__/warm-direct-dispatch-perf.test.ts` | Combined claim-phase and record-attempt gates. |
| `tests/e2e/disconnect-resilience.spec.ts` | Added upstream outage/cache journeys. |
| `ui/src/components/MarkdownEditor.test.tsx` | Took upstream timer-aware ref synchronization. |
| `ui/src/pages/IssueDetail.tsx` | Kept recovery-carrier park support and added upstream viewport binding. |

## Verification obligation

The fold is not accepted until the final-head fork-only audit shows every literal fork-only path unchanged or explicitly classified, every guard-named suite passes, and all import consumers of the paths above have been included in the targeted server/UI rosters.
The lock hash reported for captain review is `a64d5d8aa73797a1e1b3241b7e265648cb5c160b9dbf603fa7854dfb869fab57`.
