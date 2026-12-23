# Slice 6c verification rosters

These are the file lists behind the historical 1,302 fork-guard, 1,045 targeted-server, and 57 targeted-UI results cited in the PR. They make the sampled scopes independently comparable; they are not claims of a full repository suite.

## Fork guards — 16 files, 1,302 tests

- `server/src/__tests__/recovery-sweep-isolation-coverage.test.ts`
- `server/src/__tests__/recovery-sweep-isolation-lookalikes.test.ts`
- `server/src/__tests__/recovery-sweep-log-hygiene.test.ts`
- `server/src/__tests__/recovery-sweep-wake-candidacy.test.ts`
- `server/src/__tests__/release-assurance-policy.test.ts`
- `server/src/__tests__/release-assurance.test.ts`
- `server/src/services/done-transition-guard.test.ts`
- `server/src/services/done-transition-guard-branch-absent-repeat.test.ts`
- `server/src/services/done-transition-guard-ladder-refusal-repeat.test.ts`
- `server/src/services/done-transition-guard-legacy-worktree-probes.test.ts`
- `server/src/services/laddered-child-eligibility.test.ts`
- `server/src/services/adr072-close-ladder-escalation-sweep.test.ts`
- `server/src/__tests__/wiki-handoff-canonical-maintainer-routes.test.ts`
- `server/src/__tests__/recovery-startup-wiki-handoff-isolation.test.ts`
- `server/src/__tests__/wiki-handoff-unassigned-cancel-routes.test.ts`
- `server/src/__tests__/approvals-routes-id-validation.test.ts`

The no-replay review-stage path also passed in `server/src/__tests__/issue-recovery-actions.test.ts`; that file is part of the targeted-server roster below, not an additional guard-roster file.

## Targeted server integration — 10 files, 1,045 tests

- `server/src/__tests__/issue-recovery-actions.test.ts`
- `server/src/__tests__/issue-review-attention.test.ts`
- `server/src/__tests__/attention-summary-counts.test.ts`
- `server/src/__tests__/agent-auth-middleware.test.ts`
- `server/src/__tests__/workspace-runtime.test.ts`
- `server/src/__tests__/issues-service.test.ts`
- `server/src/__tests__/routines-service.test.ts`
- `server/src/__tests__/plugin-workspaces.integration.test.ts`
- `server/src/__tests__/costs-service.test.ts`
- `server/src/__tests__/deferred-execution-receipt-work.test.ts`

The historical run repaired all 1,045 tests, including running the Darwin adoption case separately in capped Node 24.22.3 Docker. A later roster-confirmation run on the expanded head executed the same ten files: 1,167 tests passed and the only failure was the known Darwin host inspection case. The larger current total reflects subsequently restored coverage; it does not change the roster or convert the host-only failure into a pass.

## Targeted UI — 6 files, 57 tests

- `ui/src/components/RoutineRunVariablesDialog.test.tsx`
- `ui/src/components/IssueRunLedger.test.tsx`
- `ui/src/pages/Projects.test.tsx`
- `ui/src/pages/ProjectDetail.performance.test.tsx`
- `ui/src/pages/IssueDetail.requestBudget.test.tsx`
- `ui/src/components/CoordinatorSidebar.test.tsx`
