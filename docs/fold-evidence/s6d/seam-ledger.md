# Slice 6d seam ledger

The **Original 126-path ledger** covers the complete union of 118 original conflict paths and 8 then-present paths that differed from both parents and the automatic merge. It is pinned to true merge `48f006035d59e01fa9f2803df776896df2df56fc`, stacked fork parent `112c1fc423af7403e7f91645cddacc381c559ce1`, and upstream cutoff `e0649ffc3e679a3915c73adb6ac0adc39fd1595d`.

`manual-both-parents` records a textual conflict resolution. `repair` records a non-conflicted resolution-only or post-merge adjustment. `restamp` records migration renumbering/regeneration. `upstream-exact`, `fork-exact`, and `absent-at-head` include object identity, not just text similarity. Clean automatic paths are outside this union by definition.

Original-section class counts: absent-at-head 9, fork-exact 6, manual-both-parents 96, repair 5, restamp 9, upstream-exact 1. The current-head addendum adds 95 s6d-only post-merge/carrier/evidence paths; landed slice 6c history is not recounted.

## Original 126-path ledger

| Path | Class | Reason |
|---|---|---|
| `docs/api/agents.md` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `docs/api/issues.md` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `packages/adapter-utils/src/acpx-engine/execute.ts` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `packages/adapter-utils/src/execution-target.ts` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `packages/adapter-utils/src/server-utils.ts` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `packages/adapter-utils/src/workspace-restore-merge.ts` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `packages/adapters/cursor-cloud/src/server/execute.ts` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `packages/adapters/gemini-local/src/server/execute.ts` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `packages/adapters/gemini-local/src/server/skills.ts` | repair | Keep upstream bundled-skill directory accessibility checks inside the fork skill-loading behavior. |
| `packages/adapters/opencode-local/src/server/execute.ts` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `packages/db/src/client.ts` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `packages/db/src/migrations/0587_regular_puck.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and generated snapshot chain advance above the landed fork migrations. |
| `packages/db/src/migrations/0588_opposite_sabretooth.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and generated snapshot chain advance above the landed fork migrations. |
| `packages/db/src/migrations/0589_fold_default_project_workspace_into_primary.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and generated snapshot chain advance above the landed fork migrations. |
| `packages/db/src/migrations/0590_conscious_zaran.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and generated snapshot chain advance above the landed fork migrations. |
| `packages/db/src/migrations/0591_jazzy_carnage.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and generated snapshot chain advance above the landed fork migrations. |
| `packages/db/src/migrations/0592_silky_maestro.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and generated snapshot chain advance above the landed fork migrations. |
| `packages/db/src/migrations/0593_tearful_star_brand.sql` | restamp | Upstream SQL is byte-identical under the next fork migration number; the journal and generated snapshot chain advance above the landed fork migrations. |
| `packages/db/src/migrations/meta/0551_snapshot.json` | absent-at-head | Discard the superseded parent snapshot arrangement; the generated fork snapshot chain replaces this path. |
| `packages/db/src/migrations/meta/0552_snapshot.json` | absent-at-head | Discard the superseded parent snapshot arrangement; the generated fork snapshot chain replaces this path. |
| `packages/db/src/migrations/meta/0553_snapshot.json` | absent-at-head | Discard the superseded parent snapshot arrangement; the generated fork snapshot chain replaces this path. |
| `packages/db/src/migrations/meta/0554_snapshot.json` | absent-at-head | Discard the superseded parent snapshot arrangement; the generated fork snapshot chain replaces this path. |
| `packages/db/src/migrations/meta/0555_snapshot.json` | absent-at-head | Discard the superseded parent snapshot arrangement; the generated fork snapshot chain replaces this path. |
| `packages/db/src/migrations/meta/0556_snapshot.json` | absent-at-head | Discard the superseded parent snapshot arrangement; the generated fork snapshot chain replaces this path. |
| `packages/db/src/migrations/meta/0557_snapshot.json` | absent-at-head | Discard the superseded parent snapshot arrangement; the generated fork snapshot chain replaces this path. |
| `packages/db/src/migrations/meta/0567_snapshot.json` | absent-at-head | Discard the superseded parent snapshot arrangement; the generated fork snapshot chain replaces this path. |
| `packages/db/src/migrations/meta/0568_snapshot.json` | absent-at-head | Discard the superseded parent snapshot arrangement; the generated fork snapshot chain replaces this path. |
| `packages/db/src/migrations/meta/0591_snapshot.json` | restamp | Regenerate the migration journal/snapshot chain from the merged schema; do not retain upstream-numbered snapshots as a parallel convention. |
| `packages/db/src/migrations/meta/_journal.json` | restamp | Regenerate the migration journal/snapshot chain from the merged schema; do not retain upstream-numbered snapshots as a parallel convention. |
| `packages/mcp-server/src/tools.test.ts` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `packages/mcp-server/src/tools.ts` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `packages/paperclip-runner/docs/capability-contract.md` | manual-both-parents | Regenerate or compose Runner protocol/capability contracts from merged inputs; generated bytes are not hand-forked. |
| `packages/paperclip-runner/generated/capability/capabilities.yaml` | manual-both-parents | Regenerate or compose Runner protocol/capability contracts from merged inputs; generated bytes are not hand-forked. |
| `packages/paperclip-runner/generated/capability/capability-contract.md` | manual-both-parents | Regenerate or compose Runner protocol/capability contracts from merged inputs; generated bytes are not hand-forked. |
| `packages/paperclip-runner/generated/capability/downstream-handoff.md` | manual-both-parents | Regenerate or compose Runner protocol/capability contracts from merged inputs; generated bytes are not hand-forked. |
| `packages/paperclip-runner/generated/capability/mcp-tool-map.yaml` | manual-both-parents | Regenerate or compose Runner protocol/capability contracts from merged inputs; generated bytes are not hand-forked. |
| `packages/paperclip-runner/scripts/check-capability-inventory.test.mjs` | fork-exact | The merged object is byte-identical to the fork parent, preserving the fork-only contract. |
| `packages/paperclip-runner/scripts/generate-capability-contract.mjs` | fork-exact | The merged object is byte-identical to the fork parent, preserving the fork-only contract. |
| `packages/paperclip-runner/scripts/lib/capability-inventory.mjs` | manual-both-parents | Regenerate or compose Runner protocol/capability contracts from merged inputs; generated bytes are not hand-forked. |
| `packages/paperclip-runner/spec/capability/capabilities.yaml` | manual-both-parents | Regenerate or compose Runner protocol/capability contracts from merged inputs; generated bytes are not hand-forked. |
| `packages/paperclip-runner/spec/capability/eval-traceability.yaml` | repair | Regenerate capability traceability from the merged inventory rather than retaining a stale parent artifact. |
| `packages/paperclip-runner/spec/capability/mcp-tool-map.yaml` | manual-both-parents | Regenerate or compose Runner protocol/capability contracts from merged inputs; generated bytes are not hand-forked. |
| `packages/paperclip-runner/spec/capability/source-contract.json` | manual-both-parents | Regenerate or compose Runner protocol/capability contracts from merged inputs; generated bytes are not hand-forked. |
| `packages/paperclip-runner/src/drivers/re2-schema-patterns.test.ts` | manual-both-parents | Regenerate or compose Runner protocol/capability contracts from merged inputs; generated bytes are not hand-forked. |
| `packages/paperclip-runner/src/generated/capability-contract.ts` | manual-both-parents | Regenerate or compose Runner protocol/capability contracts from merged inputs; generated bytes are not hand-forked. |
| `packages/shared/src/index.ts` | manual-both-parents | Union shared types, exports and validators while retaining fork issue and interaction contracts. |
| `packages/shared/src/issue-thread-interactions.test.ts` | manual-both-parents | Union upstream interaction behavior with every fork approval and interaction-kind guard. |
| `packages/shared/src/types/index.ts` | manual-both-parents | Union shared types, exports and validators while retaining fork issue and interaction contracts. |
| `packages/shared/src/types/issue.ts` | manual-both-parents | Union shared types, exports and validators while retaining fork issue and interaction contracts. |
| `packages/shared/src/validators/index.ts` | manual-both-parents | Union shared types, exports and validators while retaining fork issue and interaction contracts. |
| `packages/shared/src/validators/issue.ts` | manual-both-parents | Union shared types, exports and validators while retaining fork issue and interaction contracts. |
| `scripts/general-server-shard-durations.json` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `server/src/__tests__/agent-instructions-routes.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/__tests__/agent-skills-routes.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/__tests__/attention-service-confirmations.test.ts` | upstream-exact | The merged object is byte-identical to the upstream cutoff; no fork delta is present at this path. |
| `server/src/__tests__/completed-turn-cleanup-hold-settle.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/__tests__/costs-service.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/__tests__/heartbeat-retry-scheduling.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/__tests__/issue-attachment-routes.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/__tests__/issue-queued-comments-routes.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/__tests__/issue-thread-interaction-routes.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/__tests__/live-events-ws.test.ts` | manual-both-parents | Combine upstream realtime changes with fork origin, key, membership and responsible-user authorization guards. |
| `server/src/__tests__/paperclip-semantic-conformance.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/__tests__/subscription-routes.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/__tests__/tool-events-and-records-query-plans.test.ts` | repair | Point migration references at the restamped fork files while preserving the query-plan assertions. |
| `server/src/__tests__/workspace-runtime.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/modules/run-dispatch/adapters/postgres.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/realtime/live-events-ws.ts` | manual-both-parents | Combine upstream realtime changes with fork origin, key, membership and responsible-user authorization guards. |
| `server/src/routes/adapters.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/routes/agents.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/routes/issues.ts` | manual-both-parents | Three-way integration preserves fork ownership, approval, recovery and done-transition guards while carrying upstream issue behavior. |
| `server/src/routes/mcp-skills.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/routes/records.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/activity.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/agent-directory-working-copies.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/agent-file-store.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/agent-instructions.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/agents.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/attention-exhausted-runs.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/attention-source-eligibility.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/attention-source-lanes.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/attention-summary-cache.ts` | repair | Combine upstream expiry/data changes with the fork company and board-key cache scope. |
| `server/src/services/attention.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/connectors/slack-search-oauth.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/execution-projection-read-retry.test.ts` | fork-exact | The merged object is byte-identical to the fork parent, preserving the fork-only contract. |
| `server/src/services/execution-workspaces.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/fresh-continuation-fallback.test.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/heartbeat.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/heartbeat/environment-selection.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/heartbeat/queue.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/heartbeat/recovery.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/heartbeat/run-preparation.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/heartbeat/task-context.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/heartbeat/workspace-preparation.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/heartbeat/workspaces.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/issue-interaction-kinds.ts` | repair | Register upstream request_decision_view while retaining every fork-only interaction kind. |
| `server/src/services/issue-review-attention-queries.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/issue-thread-interactions.ts` | manual-both-parents | Union upstream interaction behavior with every fork approval and interaction-kind guard. |
| `server/src/services/issue-tree-control.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/issues.ts` | manual-both-parents | Three-way integration preserves fork ownership, approval, recovery and done-transition guards while carrying upstream issue behavior. |
| `server/src/services/legacy-execution-recovery.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/managed-repository-checkout.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/native-runtime/status-decision-committer.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/plugin-host-services.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/plugin-registry.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/queued-comment-delivery.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/skill-package-store.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `server/src/services/workspace-runtime.ts` | manual-both-parents | Three-way integration: retain fork guards and ownership semantics while carrying the upstream delta in its owning module. |
| `skills/paperclip/SKILL.md` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `skills/paperclip/references/api-reference.md` | manual-both-parents | Resolve both parents' changes in the owning module; no squash, rebase or duplicate convention is used. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | fork-exact | The merged object is byte-identical to the fork parent, preserving the fork-only contract. |
| `ui/src/components/CommandPalette.tsx` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/components/IssueRunLedger.test.tsx` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/components/IssueThreadInteractionCard.tsx` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/components/SidebarNavItem.tsx` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/components/coordinator/CoordinatorNeedsYou.toolbar.test.tsx` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/components/useSummaryDraftStream.test.tsx` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/components/useSummaryDraftStream.ts` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/context/LiveUpdatesProvider.recovery.test.tsx` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/context/LiveUpdatesProvider.test.ts` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/pages/AgentDetail.tsx` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/pages/CompanySettings.test.tsx` | fork-exact | The merged object is byte-identical to the fork parent, preserving the fork-only contract. |
| `ui/src/pages/DesignGuide.tsx` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/pages/IssueDetail.tsx` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/pages/Issues.tsx` | manual-both-parents | Compose upstream UI behavior with fork cache, ownership, retry and interaction coverage. |
| `ui/src/pages/Routines.test.tsx` | fork-exact | The merged object is byte-identical to the fork parent, preserving the fork-only contract. |

## Current-head addendum (through `b88770d5383b4c136bf63b6a545ce97624983706`)

These 95 paths are the s6d-only post-merge and carrier seam additions not already present in the original union. They include test-only CI repairs and generated/evidence files; their presence is not a claim that every path changed production behavior.

| Path | Class | Reason |
|---|---|---|
| `.github/workflows/docker.yml` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `cli/src/__tests__/open.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `doc/workspace-storage.md` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `docs/fold-evidence/s6d/README.md` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `docs/fold-evidence/s6d/deviations.md` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `docs/fold-evidence/s6d/mutation-evidence.md` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `docs/fold-evidence/s6d/mutation-roster.json` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `docs/fold-evidence/s6d/mutation-runner.mjs` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `docs/fold-evidence/s6d/seam-ledger.md` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `packages/adapter-utils/src/ssh-export-stream.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `packages/adapters/gemini-local/src/server/skills-dir.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `packages/db/src/migrations/meta/0584_snapshot.json` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `packages/db/src/migrations/meta/0586_snapshot.json` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `packages/db/src/migrations/meta/0593_snapshot.json` | restamp | Regenerate the final journal-tip snapshot above 0591; five newest snapshots remain after pruning. |
| `packages/paperclip-runner/generated/capability/semantic-tool-contracts.json` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `packages/paperclip-runner/protocol/fixtures/evals/native-execution-seeded.json` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `packages/paperclip-runner/protocol/manifest.json` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `packages/paperclip-runner/src/cli/acpx-runtime-sidecar.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `pnpm-lock.yaml` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `scripts/__tests__/release-verify-workflow.test.mjs` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `scripts/application-node-policy.test.mjs` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/activity-routes.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/assets-thumbnail-resize.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/attachment-thumbnail.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/attention-summary-cache.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/attention-summary-counts.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/blocked-inbox-query-scope.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/canonical-issue-structured-parity.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/chat-channels/github-review-publications.integration.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/chats-subendpoints-r33-perf.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/cli-invocation-safety.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/coordinator-handoff.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/environment-capabilities-recovery.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/execution-workspaces-list-perf.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/heartbeat-run-detail-cold-open-perf.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/heartbeat-run-reads-perf.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/heartbeat-same-run-retry-release.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/host-process-inventory.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/hosted-saved-folder.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/issue-activity-broadcast-visibility.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/issue-agent-mutation-ownership-routes.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/issue-agent-participation-candidates-perf.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/issue-blocker-attention.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/issue-duplicate-run-write-refusal.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/issue-execution-decisions-routes.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/issue-routes-board-api-key.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/issue-self-assigned-live-run-ownership.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/issue-summaries-routes.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/issue-thread-interactions-service.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/issue-tree-control-service.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/local-board-admission.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/oauth-callback-and-preview-security.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/prepare-before-chain-perf.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/projects-list-perf.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/prompt-injection-prevention-models-route.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/publication-close-eligibility-routes.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/routines-detail-perf.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/secrets-coverage-batch.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/server-git-inventory.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/storage-local-provider.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/task-retry-automatic-history.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/touched-issues-candidates-perf.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/__tests__/warm-turn-prepare-cache.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/__tests__/tool-access-audit-tx.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/ai-provider-plugin.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/company-skills.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/conversation-decision-receipts.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/issue-blocker-attention-probe.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/issue-queued-comment-queue.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/public-mcp/expanded-capabilities.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/recovery/completed-run-strand-sweep.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/recovery/host-restart-strand-sweep.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/recovery/strand-skip.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/task-retry.test.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/services/task-retry.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `server/src/storage/local-disk-provider.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `tests/e2e/disconnect-resilience-state.spec.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `tests/e2e/new-task-picker-touch.spec.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `tests/runner-e2e/report-lock.json` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `tests/runner-e2e/report-lock.patch` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/components/CommandPalette.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/components/IssueChatThread.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/components/IssueProperties.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/components/IssuesList.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/hooks/useInboxMineIssues.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/lib/agent-detail-query.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/lib/in-flight-query.ts` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/pages/Inbox.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/pages/IssueDetail.activityDedupe.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/pages/IssueDetail.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/pages/Issues.perf.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/pages/ProjectDetail.board-perf.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/pages/ProjectDetail.workspaces-cache.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/pages/ProjectDetail.workspaces-perf.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |
| `ui/src/pages/agent-detail/AgentDetailDedup.test.tsx` | repair | Post-merge integration, carrier or CI repair; the exact commit disposition is recorded in deviations.md. |

## Snapshot pruning addendum

The final migration snapshot set is exactly `0572`, `0573`, `0586`, `0591`, and `0593`. Upstream-numbered and superseded fork snapshots are absent. The seven folded SQL bodies and the report-lock proof are unchanged by this evidence/pruning repair.
