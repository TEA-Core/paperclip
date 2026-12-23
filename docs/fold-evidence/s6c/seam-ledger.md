# Slice 6c seam ledger

The **Original 213-path ledger** below covers the complete union of 122 original conflict paths and 91 then-present paths that differed from both parents and the automatic merge. That section is pinned to original fold head `7863a4248c06dfde9567b69fbeae83d73b1fba9a`, fork parent `20c512713299eea9fe725f0ac5fbc437567b838b`, and upstream cutoff `17da836589cf1cf19073615a496debb12a0c90bb`. The **Current-head addendum** is pinned to `c1fcb1d32487f12506df1e2749c53edc93af3041` and adds the ten later seam paths, for 223 rows total. The later carrier merge and RA coverage repairs do not erase these original seam decisions.

`manual-both-parents` records a textual conflict resolution. `repair` records a non-conflicted resolution-only or post-merge adjustment. `restamp` records migration renumbering/regeneration. `upstream-exact`, `fork-exact`, and `absent-at-head` include mode/object identity, not just text similarity. No `auto-clean` path belongs to this 213-path union; clean automatic paths are outside it by definition.

Original-section class counts: absent-at-head 11, fork-exact 3, manual-both-parents 102, repair 77, restamp 15, upstream-exact 5. The addendum adds ten `repair` rows, making current totals absent-at-head 11, fork-exact 3, manual-both-parents 102, repair 87, restamp 15, upstream-exact 5.

## Original 213-path ledger (pinned to `7863a4248c06dfde9567b69fbeae83d73b1fba9a`)

| Path | Class | Reason |
|---|---|---|
| `.github/workflows/docker.yml` | manual-both-parents | Keep fork image-label/source-proof and publish gates with upstream admit/architecture/token changes; owner-pinned actionlint 1.7.12 passes. |
| `Dockerfile` | manual-both-parents | Combine upstream Node/base and build layout with fork agent-uid, capability, CA, git and provisioning packages. |
| `cli/src/__tests__/open.test.ts` | repair | Upstream removed the fork env loader; only its stale test import/call was removed while the remaining CLI assertions stayed intact. |
| `cli/src/commands/run.ts` | manual-both-parents | Combine upstream runtime command behavior with fork operational and fold-safety options. |
| `cli/src/index.ts` | manual-both-parents | Combine upstream runtime command behavior with fork operational and fold-safety options. |
| `doc/DEPLOYMENT-MODES.md` | manual-both-parents | Carry upstream deployment modes while retaining fork Main-owned policy and dispatch restrictions. |
| `doc/spec/agent-runs.md` | manual-both-parents | Carry upstream run protocol and retain fork recovery/ownership semantics. |
| `packages/adapter-utils/src/execution-target.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `packages/adapters/claude-local/src/server/execute.test.ts` | repair | The fork-only suite mocks the merged adapterExecutionTargetSetupEnv dependency; upstream has no corresponding test file. |
| `packages/adapters/claude-local/src/server/execute.ts` | manual-both-parents | Keep fork authentication/version/environment guards with upstream adapter behavior. |
| `packages/adapters/hermes/src/gateway/server/execute.ts` | manual-both-parents | Keep fork authentication/version/environment guards with upstream adapter behavior. |
| `packages/adapters/opencode-local/src/server/execute-db-guard.test.ts` | repair | The fixture now runs under the same root-owned test environment as the merged Docker/OpenCode guard. |
| `packages/adapters/opencode-local/src/server/execute.ts` | manual-both-parents | Keep fork authentication/version/environment guards with upstream adapter behavior. |
| `packages/adapters/opencode-local/src/server/models.ts` | manual-both-parents | Keep fork authentication/version/environment guards with upstream adapter behavior. |
| `packages/adapters/opencode-local/src/server/test.ts` | manual-both-parents | Keep fork authentication/version/environment guards with upstream adapter behavior. |
| `packages/db/src/client-options.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `packages/db/src/client.ts` | manual-both-parents | Merge client options and tests across upstream drivers and fork migration/connection behavior. |
| `packages/db/src/migrations/0574_yielding_havok.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0575_equal_junta.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0576_even_stature.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0577_equal_hitman.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0578_lovely_omega_flight.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0579_flowery_nekra.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0580_mean_inertia.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0581_woozy_proteus.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0582_free_stone_men.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0583_massive_virginia_dare.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0584_abnormal_namor.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0585_mature_corsair.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/0586_lovely_morgan_stark.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/meta/0533_snapshot.json` | absent-at-head | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0534_snapshot.json` | absent-at-head | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0536_snapshot.json` | absent-at-head | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0537_snapshot.json` | absent-at-head | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0546_snapshot.json` | absent-at-head | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0547_snapshot.json` | absent-at-head | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0548_snapshot.json` | absent-at-head | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0549_snapshot.json` | absent-at-head | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0555_snapshot.json` | absent-at-head | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0567_snapshot.json` | absent-at-head | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0568_snapshot.json` | absent-at-head | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0569_snapshot.json` | manual-both-parents | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0571_snapshot.json` | manual-both-parents | Discard superseded upstream snapshot arrangement; generate merged `0586_snapshot.json` from current schema, chained to 0573, with empty drift diff. |
| `packages/db/src/migrations/meta/0586_snapshot.json` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and latest snapshot are regenerated above fork 0573. |
| `packages/db/src/migrations/meta/_journal.json` | restamp | Restamp 13 upstream entries to 0574–0586 above every fork `when`; 585 entries, idx 0–584. |
| `packages/db/src/schema/environment_leases.ts` | manual-both-parents | Merge client options and tests across upstream drivers and fork migration/connection behavior. |
| `packages/paperclip-runner/generated/capability/semantic-tool-contracts.json` | manual-both-parents | Take/regenerate the current upstream generated contract; do not hand-fork generated bytes. |
| `packages/paperclip-runner/protocol/fixtures/evals/native-execution-seeded.json` | manual-both-parents | Take/regenerate the current upstream generated contract; do not hand-fork generated bytes. |
| `packages/paperclip-runner/protocol/manifest.json` | manual-both-parents | Take/regenerate the current upstream generated contract; do not hand-fork generated bytes. |
| `packages/plugins/sandbox-providers/daytona/pnpm-lock.yaml` | upstream-exact | Take the resolved upstream lock graph; root frozen lockfile install passes. |
| `packages/shared/src/index.ts` | manual-both-parents | Union shared exports/validators and preserve fork issue contracts with upstream additions. |
| `packages/shared/src/validators/index.ts` | manual-both-parents | Union shared exports/validators and preserve fork issue contracts with upstream additions. |
| `scripts/__tests__/dockerfile-app-root-owned.test.mjs` | repair | Fork root-owned production-stage assertions were consolidated around the merged Dockerfile layout. |
| `scripts/__tests__/dockerfile-mcp-server-build.test.mjs` | repair | The root-owned build assertion follows the merged MCP build stage rather than the displaced upstream stage text. |
| `scripts/general-server-shard-durations.json` | manual-both-parents | Take current generated shard timing data; no hand-maintained duplicate convention. |
| `server/src/__tests__/access-service.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/activity-routes.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/activity-service.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. The 100-run EXPLAIN also disables hash and merge joins so the pkey/source-index assertions stay deterministic under CI statistics. |
| `server/src/__tests__/agent-auth-middleware.test.ts` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `server/src/__tests__/agent-avatars.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/agent-instructions-routes.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/agent-instructions-service.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/agent-timer-deadlines.test.ts` | fork-exact | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/agent-verification-command-environment.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/assets-content-cache.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/attention-budget-partial-indexes.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/attention-retention-work.test.ts` | repair | The fork-only 2,100-row finalization case asserts fresh terminal evidence and uses bounded archive/coordinator windows for the merged graph workload. |
| `server/src/__tests__/attention-service-blockers-and-feed.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/attention-summary-counts.test.ts` | repair | Merged set-based summary planning is pinned by non-growth and cold-feed constancy checks with the summary cache disabled. |
| `server/src/__tests__/auth-middleware-floor.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/budgets-overview-fast-path.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/chat-channels.integration.test.ts` | repair | Recovery fixtures follow ordinary-first provider-action ordering and assert wrapped drain errors without replaying provider effects. |
| `server/src/__tests__/costs-service.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/deferred-execution-receipt-work.test.ts` | upstream-exact | Take upstream harness/suite refactor and add only the fixture fields required by fork contracts; old duplicated setup is not retained. |
| `server/src/__tests__/docker-image-layer-reuse.test.ts` | upstream-exact | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/execution-workspaces-routes.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/fork-github-host-gate-guard.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/git-workspace-expiration.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/heartbeat-native-restart-suspension.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/heartbeat-process-recovery.helper.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/__tests__/heartbeat-retry-scheduling.test.ts` | fork-exact | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/heartbeat-run-privacy-routes.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/host-process-inventory.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/idle-completed-history.test.ts` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `server/src/__tests__/inbox-mine-candidates.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/ingress-queue-db-perf.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/issue-agent-mutation-ownership-routes.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/issue-blocker-attention.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/issue-comment-wakeup-overlap-routes.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/issue-execution-policy-routes.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/issue-priority-candidates.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/issue-recovery-actions.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/issue-review-attention.test.ts` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `server/src/__tests__/issue-runs-read-cost.test.ts` | repair | The merged run-history query is pinned by bounded statement and bind counts across selected and full pages. |
| `server/src/__tests__/issues-service.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/live-recovery-work.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/maintenance-server-routes.test.ts` | upstream-exact | Take upstream harness/suite refactor and add only the fixture fields required by fork contracts; old duplicated setup is not retained. |
| `server/src/__tests__/managed-sandbox-host-execution-routes.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/managed-sandbox-run-placement.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/mcp-apps.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/native-harness-backup-expiration.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/no-tx-identity-discriminator.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/openapi-routes.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/plugin-workspaces.integration.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/__tests__/project-shortname-resolution.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/routers-manifest-guard.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/routines-e2e.test.ts` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `server/src/__tests__/routines-service.test.ts` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `server/src/__tests__/support-session-route-sweep.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/tool-effective-assignments.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/tool-gateway-service.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/touched-issues-candidates-perf.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/warm-direct-dispatch-perf.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/warm-turn-prepare-cache.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/__tests__/workspace-runtime.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/app.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/config.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/index.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/middleware/auth.ts` | manual-both-parents | Enforce read-only board-key writes and project `boardKeyScope` alongside new scoped key actor fields. |
| `server/src/modules/wake-queue/adapters/queued-comment-postgres.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/realtime/live-events-ws.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/routes/activity.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/routes/board-api-key-threading.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/routes/chat-channels.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/routes/company-skills.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/routes/coordination.ts` | repair | server/src/routes/coordination.ts:142 preserves fork board-key audit attribution by passing boardApiKeyId into every coordination activity write. |
| `server/src/routes/execution-workspaces.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/routes/health.ts` | repair | server/src/routes/health.ts:420-508 starts the privileged secrets-directory reads with the other probes and settles them in the same allSettled gate; this preserves fork observability without adding a serial health-probe tail. |
| `server/src/routes/issues.ts` | manual-both-parents | Preserve fork done/approval/wiki/assurance/recovery/seat guards. Port responsible-user/personal-project, requester, access and transaction changes; remove displaced duplicate PATCH setup. Guard and issue-service suites pass. |
| `server/src/routes/muse.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/routes/tool-gateway.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/activity-issue-queries.ts` | repair | Unselected run-history pages remain bounded to 100 rows while selected-ID reads retain their filters. |
| `server/src/services/activity-log.ts` | manual-both-parents | Keep owned-transaction retry behavior and import Drizzle `is` for PgTransaction detection. |
| `server/src/services/activity.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/agent-directory-working-copies.ts` | repair | server/src/services/agent-directory-working-copies.ts:512,535 uses stagedBaseline for checkpoint fallback, the same staged bytes used to canonicalize the captured manifest. |
| `server/src/services/agent-instructions.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/agents.ts` | manual-both-parents | Keep fork terminated/deleted filtering and hydrate upstream monthly spend with numeric cents; typecheck passes. |
| `server/src/services/attention-exhausted-runs.ts` | manual-both-parents | Keep fork deleted/terminated exclusion and failed/timed-out filter with required Drizzle array operators. |
| `server/src/services/attention-source-lanes.ts` | manual-both-parents | Carry recovery-lane projection including `wakePolicyType` for parked workspace validation classification. |
| `server/src/services/attention.ts` | manual-both-parents | Use new summary-enrichment/count path once, retain fork obligation/badge behavior, add board-key scope projection, and remove obsolete second count pass. Attention suites pass. |
| `server/src/services/authorization.ts` | manual-both-parents | Expose batched decision wrapper options already supported by implementation, preserving workspace timing. |
| `server/src/services/board-auth.ts` | manual-both-parents | Merge new client scopes with persisted legacy `scope`; authentication projects both so read-only board-key guards survive. |
| `server/src/services/built-in-agents.ts` | manual-both-parents | Keep built-in routine bundle lifecycle, non-null bundle routine and requester-aware actor. |
| `server/src/services/chat-channels.ts` | repair | server/src/services/chat-channels.ts:3527 starts provider-action/reaction recovery after the ordinary inbound drain so recovery latency cannot block delivery and ordinary drain errors retain precedence; merged integration tests cover both gates. |
| `server/src/services/chat-channels/github/app-setup.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/chat-channels/slack/setup-services.ts` | repair | server/src/services/chat-channels/slack/setup-services.ts:97 preserves the fork management authorization context while adding the upstream requester actor. |
| `server/src/services/chat-github-management.ts` | manual-both-parents | Keep requester-aware observed identity linking and milestone work behavior; legacy tests pass null at provider/server boundary. |
| `server/src/services/companies.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/connection-intents.ts` | repair | server/src/services/connection-intents.ts:797 intentionally retains a 50-row capability window so the fork's expanded app catalog does not crowd out complementary matches. |
| `server/src/services/connectors/datadog/index.test.ts` | repair | Only the two line-scoped synthetic fixture waivers accompany the otherwise upstream-identical Datadog bytes. |
| `server/src/services/connectors/ntfy/index.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/services/connectors/slack/setup/registration.ts` | manual-both-parents | Carry support-session requester actor contract and Slack registration projection. |
| `server/src/services/decision-queues.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/email-connections.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/execution-control-work.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/execution-projection-read-retry.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/services/execution-workspaces.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/heartbeat.ts` | manual-both-parents | Keep non-conversation reset shape complete and push preflight boolean gate explicit. |
| `server/src/services/heartbeat/__tests__/workspace-preparation-harness.ts` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `server/src/services/heartbeat/environment-selection.test.ts` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `server/src/services/heartbeat/environment-selection.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/heartbeat/execution-configuration.ts` | manual-both-parents | Restore `input.policy.trustPreset` required by warm-cache, GitHub auth and secret resolution. |
| `server/src/services/heartbeat/queue.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/heartbeat/run-completion.ts` | manual-both-parents | Preserve fork workspace-update wait scheduling alongside upstream setup-failure retry/broadcast flow. |
| `server/src/services/heartbeat/run-state.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/heartbeat/runtime-selection.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/heartbeat/session-preparation.test.ts` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `server/src/services/heartbeat/task-context.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/heartbeat/workspace-preparation-part-2.test.ts` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `server/src/services/heartbeat/workspace-preparation-perf.test.ts` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `server/src/services/heartbeat/workspace-preparation.test.ts` | manual-both-parents | Take upstream harness/suite refactor and add only the fixture fields required by fork contracts; old duplicated setup is not retained. |
| `server/src/services/heartbeat/workspace-preparation.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/heartbeat/workspaces.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/issue-review-attention-queries.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/issue-review-attention.ts` | manual-both-parents | Restore config grace windows and terminal recovery-action helper for graph liveness classification. |
| `server/src/services/issue-thread-interactions.ts` | manual-both-parents | Preserve fork approval/interaction identity guards while carrying upstream interaction behavior; wiki and approval-id suites pass. |
| `server/src/services/issues.ts` | manual-both-parents | Preserve fork checkout/status/adoption invariants and port upstream responsible-user checkout result. Remove duplicate fallback and add creator to read-access projections; issue-service and recovery suites pass. |
| `server/src/services/legacy-execution-recovery.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/native-runtime/__tests__/external-chat-wait-harness.ts` | repair | The automatic-tree-to-head diff deletes only one blank line after `finishReviewResponse`; no dependency provisioning change is claimed. |
| `server/src/services/native-runtime/external-chat-wait.integration.test.ts` | manual-both-parents | Merge fixtures and keep applicable fork and upstream cases; update only merged contract inputs, never delete a fork guard assertion. |
| `server/src/services/native-runtime/native-run-finalizer.ts` | manual-both-parents | Carry durable execution-stage approval fact into final status arbitration. |
| `server/src/services/native-runtime/status-arbiter.ts` | repair | server/src/services/native-runtime/status-arbiter.ts:598-611 restores the fork final-stage approval completion authority; the restored six-assertion arbiter regression now covers it. |
| `server/src/services/plugin-job-coordinator.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/services/plugin-job-coordinator.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/plugin-job-scheduler.ts` | manual-both-parents | Keep upstream web-role dispatch guard and fork settlement semantics; remove duplicated unguarded scan block. Singleton scheduler tests pass. |
| `server/src/services/recovery/issue-graph-liveness.ts` | repair | server/src/services/recovery/issue-graph-liveness.ts:760 resolves owner candidates for the reviewed issue itself, preserving fork recovery-owner fallback rather than reusing another node's candidates. |
| `server/src/services/recovery/service.ts` | manual-both-parents | Preserve fork recovery ownership, sweep and notice guards; accept normalized null parent-link kind at the type boundary. Recovery suite passes. |
| `server/src/services/recovery/stranded-notice.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/services/recovery/stranded-notice.ts` | manual-both-parents | Keep fork notice redaction and recovery attribution while carrying upstream changes. |
| `server/src/services/routines.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/run-secret-redaction.ts` | manual-both-parents | Batch both current and legacy issue-ID arrays while retaining registered-secret redaction filtering; redaction suite passes. |
| `server/src/services/singleton-leader-lease.test.ts` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `server/src/services/skill-version-cache.ts` | upstream-exact | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/tool-access-policy.ts` | repair | server/src/services/tool-access-policy.ts:633 preserves the legacy empty-object arguments hash for undefined/null/empty input, keeping fork audit and dedup fingerprints stable. |
| `server/src/services/tool-access/oauth/authorization-start.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/tool-gateway.ts` | manual-both-parents | Three-way integration: keep fork-specific guards and behavior, port the upstream delta in the same owning module, and remove displaced duplicate blocks. |
| `server/src/services/workspace-runtime.ts` | manual-both-parents | Keep fork workspace operation recorder and host/managed-sandbox guards on upstream provisioning; remove duplicate logger import and nested recorder wrapper. Workspace-runtime suite passes. |
| `tests/e2e/acp-stop-continuation.spec.ts` | repair | The upstream ACP journey now supplies fork credential/delivery prerequisites and waits for actual UI readiness before asserting resume. |
| `tests/e2e/apps-dark-mode-shots.spec.ts` | repair | The fork-only browser journey retains its credential destination and waits for the saved-input path rather than racing navigation. |
| `tests/runner-e2e/report-lock.json` | manual-both-parents | Regenerated Runner evidence metadata records the admitted lock bytes and fold scope. |
| `tests/runner-e2e/report-lock.patch` | fork-exact | The generated Runner report-lock patch follows the admitted upstream contract. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | manual-both-parents | Generated SDK public-input provenance follows the merged Runner protocol contract. |
| `ui/public/brands/apps/typebot.svg` | repair | The automatic-tree-to-head diff removes only trailing spaces after the already-present closing `</svg>` element. |
| `ui/src/components/CoordinatorSidebar.test.tsx` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `ui/src/components/IssueRunLedger.test.tsx` | manual-both-parents | Combine isolated React harness with fork ledger assertions and upstream retry-fold diagnostics coverage. |
| `ui/src/components/IssuesList.test.tsx` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `ui/src/components/RoutineRunVariablesDialog.test.tsx` | manual-both-parents | Extend existing render helper for project options and add upstream project-popover regression case. |
| `ui/src/lib/issueDetailCache.ts` | repair | A complete issuePrefetch snapshot seeds synchronous quicklooks; partial navigation seeds still fetch detail. |
| `ui/src/pages/AgentDetail.plugin-views.test.tsx` | repair | Post-merge CI repair adapted the merged fixtures/assertions to current contracts while retaining fork guards and upstream behavior coverage. |
| `ui/src/pages/IssueDetail.requestBudget.test.tsx` | repair | The fork-only request-budget fixture controls the stale embed response explicitly so navigation must abort it. |
| `ui/src/pages/IssueDetail.test.tsx` | repair | Fork-only Classic/chat fixtures account for upstream post-paint reads, compact mention pools, and AbortSignal request options. |
| `ui/src/pages/ProjectDetail.performance.test.tsx` | repair | The original merge combined fork-only coverage with the upstream suite refactor and retained both parents' applicable assertions and fixtures. |
| `ui/src/pages/Projects.test.tsx` | manual-both-parents | Keep fork project fixtures and append upstream execution-policy coverage. |

## Current-head addendum (pinned to `c1fcb1d32487f12506df1e2749c53edc93af3041`)

These ten paths were not present in the original 213-path union. Together with the original section they account for 223 seam paths.

| Path | Class | Reason |
|---|---|---|
| `docs/fold-evidence/s6c/README.md` | repair | Documents the evidence scope, restored coverage, verification rosters, and explicit review residuals. |
| `docs/fold-evidence/s6c/coverage-inventory.md` | repair | Records declaration counts and the disposition of every one of the 23 workspace test labels; all are restored. |
| `docs/fold-evidence/s6c/seam-ledger.md` | repair | Records the original 213-path accounting plus this ten-path current-head addendum and verified reason corrections. |
| `docs/fold-evidence/s6c/typecheck-server-tests.md` | repair | Binds the canonical hosted `typecheck:server-tests` result and independent local static check. |
| `docs/fold-evidence/s6c/verification-rosters.md` | repair | Names the exact 16 fork-guard, 10 targeted-server, and 6 targeted-UI files behind the recorded test totals. |
| `server/src/services/heartbeat/run-control.ts` | repair | Restores upstream cutoff-read parity: Slack settlement reads only company/status/native issue ID plus projected issue/task IDs instead of full `getRun`; RA verified the measured row shrink from 1,181,916 to 277 bytes. |
| `server/src/services/heartbeat/run-control-reads.test.ts` | repair | Restores the six-case narrow-release matrix and adapts its seams to the fork release implementation, retaining the two-read, sub-2 KB, no-full-`getRun` contract. |
| `server/src/services/heartbeat/workspace-preparation-summary.test.ts` | repair | Restores all 18 summary-workspace tests byte-for-byte from the fork parent; no test body required merged-source adaptation. |
| `server/src/services/native-runtime/status-arbiter.test.ts` | repair | Restores the deleted final-stage approval case with its merged success reason `completion_contract_satisfied`. |
| `server/src/__tests__/helpers/issue-queued-comments-harness.ts` | repair | Preserves cascading test cleanup, uses unique company/issue prefixes, and retries only PostgreSQL deadlock code `40P01` to avoid truncate/background-lock cycles. |
